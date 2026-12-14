import { z } from 'zod';
import { safeRequest, type SafeResponse } from '../../lib/safe-http.js';

export const actuatorSettings = z.object({
  type: z.literal('actuator_health'),
  collectRuntime: z.boolean(),
  maxCpuPercent: z.number().min(0).max(100).optional(),
  minDiskFreeMiB: z.number().nonnegative().max(10_000_000).optional(),
  maxPoolPending: z.number().int().nonnegative().max(10_000).optional(),
}).strict();

export type ActuatorSettings = z.infer<typeof actuatorSettings>;
type Component = { path: string; status: string };
type Health = { status: string; components: Component[] };
const healthName = z.string().regex(/^[A-Z][A-Z0-9_ -]{0,31}$/);
const componentName = /^[a-z0-9_.-]{1,64}$/i;
const record = z.record(z.string(), z.unknown());
const metadata = z.object({
  build: z.object({ artifact: z.string().max(120).optional(), version: z.string().max(120).optional() }).optional(),
  git: z.object({ commit: z.object({ id: z.string().regex(/^[a-f0-9]{7,64}$/i) }).optional() }).optional(),
});
const measurement = z.object({ measurements: z.array(z.object({
  statistic: z.string(), value: z.number().finite(),
})).max(16) });

const runtimeMeters = [
  ['jvm.memory.used', 'Heap used', 'bytes', 'VALUE', 'area:heap'],
  ['jvm.gc.pause', 'GC pause max', 'seconds', 'MAX'],
  ['jvm.threads.live', 'Live threads', 'threads', 'VALUE'],
  ['process.cpu.usage', 'Process CPU', 'ratio', 'VALUE'],
  ['hikaricp.connections.active', 'Active DB connections', 'connections', 'VALUE'],
  ['hikaricp.connections.max', 'DB connection capacity', 'connections', 'VALUE'],
  ['hikaricp.connections.pending', 'Waiting for DB connections', 'threads', 'VALUE'],
  ['process.uptime', 'Process uptime', 'uptime', 'VALUE'],
  ['disk.free', 'Free disk space', 'bytes', 'VALUE'],
] as const;

export type ActuatorEvidence = {
  primary: Health | null;
  groups: Array<{ name: string; status: string | null }>;
  build: { artifact?: string; version?: string; commit?: string } | null;
  metrics: Array<{ name: string; label: string; unit: string; value: number | null }>;
};

export function actuatorRoot(rawUrl: string): URL | null {
  const url = new URL(rawUrl);
  const match = url.pathname.match(/^(.*)\/health(?:\/[\w.-]+)?\/?$/);
  if (!match || url.search || url.hash) return null;
  url.pathname = match[1] || '/';
  return url;
}

function endpoint(root: URL, path: string): URL {
  const url = new URL(root);
  url.pathname = url.pathname.replace(/\/$/, '') + '/' + path;
  return url;
}

function json(response: SafeResponse | null): unknown {
  if (!response || response.truncated) return null;
  try { return JSON.parse(response.body); } catch { return null; }
}

export function readHealth(response: SafeResponse | null): Health | null {
  const body = record.safeParse(json(response));
  if (!body.success || !response || ![200, 503].includes(response.status)) return null;
  const aggregate = healthName.safeParse(body.data.status);
  if (!aggregate.success) return null;

  const components: Component[] = [];
  function walk(raw: unknown, parent: string, depth: number) {
    if (depth > 5 || components.length >= 60) return;
    const mapped = record.safeParse(raw);
    if (!mapped.success) return;
    for (const [name, entry] of Object.entries(mapped.data).sort(([a], [b]) => a.localeCompare(b))) {
      if (components.length >= 60) break;
      if (!componentName.test(name)) continue;
      const child = record.safeParse(entry);
      if (!child.success) continue;
      const path = parent ? parent + '/' + name : name;
      const state = healthName.safeParse(child.data.status);
      if (!state.success) continue;
      components.push({ path, status: state.data });
      walk(child.data.components, path, depth + 1);
    }
  }
  walk(body.data.components, '', 1);
  return { status: aggregate.data, components };
}

/** Sample known read-only endpoints on the configured origin, in one timeout window. */
export async function collectActuator(
  rawUrl: string,
  settings: ActuatorSettings,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ response: SafeResponse; evidence: ActuatorEvidence; error: string | null }> {
  const root = actuatorRoot(rawUrl);
  if (!root) throw new Error('Actuator URL must point to /health or a health group.');

  const request = (url: string) => safeRequest({
    url, method: 'GET', headers, timeoutMs, maxRedirects: 0, maxBodyBytes: 96 * 1024,
  });
  const optional = (url: URL) => request(url.href).catch(() => null);
  const groupNames = ['health', 'health/liveness', 'health/readiness'];
  const primary = request(rawUrl).then(response => ({ response }), error => ({ response: null, error }));
  const [primaryResult, groups, info, metrics] = await Promise.all([
    primary,
    Promise.all(groupNames.map(async name => {
      const url = endpoint(root, name);
      const res = url.pathname === new URL(rawUrl).pathname.replace(/\/$/, '') ? (await primary).response ?? null : await optional(url);
      return { name, status: readHealth(res)?.status ?? null };
    })),
    settings.collectRuntime ? optional(endpoint(root, 'info')) : null,
    settings.collectRuntime ? Promise.all(runtimeMeters.map(async ([name, label, unit, statistic, tag]) => {
      const url = endpoint(root, 'metrics/' + name);
      if (tag) url.searchParams.set('tag', tag);
      const res = await optional(url);
      const data = measurement.safeParse(res?.status === 200 ? json(res) : null);
      const value = data.success ? data.data.measurements.find(m => m.statistic === statistic)?.value ?? null : null;
      return { name, label, unit, value: value !== null && value >= 0 ? value : null };
    })) : [],
  ]);

  if ('error' in primaryResult) throw primaryResult.error;
  const response = primaryResult.response;
  const health = readHealth(response);
  const infoContent = metadata.safeParse(info?.status === 200 ? json(info) : null);
  const build = infoContent.success ? {
    artifact: infoContent.data.build?.artifact,
    version: infoContent.data.build?.version,
    commit: infoContent.data.git?.commit?.id,
  } : null;
  const evidence = { primary: health, groups, build, metrics };

  if (!health) return { response, evidence, error: `Actuator health unavailable or invalid (HTTP ${response.status}).` };
  const failed = health.components.filter(c => ['DOWN', 'OUT_OF_SERVICE'].includes(c.status));
  if (health.status !== 'UP' || failed.length) {
    const causes = failed.slice(0, 6).map(c => `${c.path} (${c.status})`).join(', ');
    return { response, evidence, error: `Actuator health ${health.status}${causes ? ', failing components: ' + causes : ''}.`.slice(0, 500) };
  }
  const metricRules = [
    { name: 'hikaricp.connections.pending', label: 'DB waiting threads', limit: settings.maxPoolPending, direction: 'max', factor: 1, unit: 'threads' },
    { name: 'process.cpu.usage', label: 'Process CPU', limit: settings.maxCpuPercent, direction: 'max', factor: 100, unit: '%' },
    { name: 'disk.free', label: 'Free disk space', limit: settings.minDiskFreeMiB, direction: 'min', factor: 1 / 1024 ** 2, unit: 'MiB' },
  ];
  const breaches: string[] = [];
  for (const rule of metricRules) {
    if (rule.limit === undefined) continue;
    const reading = metrics.find(metric => metric.name === rule.name)?.value;
    if (reading == null) {
      breaches.push(`${rule.label} unavailable for configured threshold`);
    } else if (rule.direction === 'max' ? reading * rule.factor > rule.limit : reading * rule.factor < rule.limit) {
      const direction = rule.direction === 'max' ? 'above' : 'below';
      breaches.push(`${rule.label} ${direction} ${rule.limit} ${rule.unit}`);
    }
  }
  return { response, evidence, error: breaches.length ? 'Actuator runtime: ' + breaches.join(', ') + '.' : null };
}
