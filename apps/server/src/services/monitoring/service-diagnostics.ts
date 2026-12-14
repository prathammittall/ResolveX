import { z } from 'zod';
import { safeRequest, type SafeResponse } from '../../lib/safe-http.js';
import { runtimeFailures, runtimeLimits, type DiagnosticEvidence } from './diagnostics.js';

export const serviceDiagnosticsSettings = z.object({
  type: z.literal('service_diagnostics'),
  format: z.enum(['diagnostics', 'nestjs', 'dotnet']),
  ...runtimeLimits,
}).strict();

export type ServiceDiagnosticsSettings = z.infer<typeof serviceDiagnosticsSettings>;

const portableStatus = z.enum(['up', 'down', 'degraded', 'unknown']);
const portable = z.object({
  schemaVersion: z.literal(1),
  status: portableStatus,
  components: z.record(z.string(), z.object({ status: portableStatus })).optional(),
  groups: z.object({ liveness: portableStatus.optional(), readiness: portableStatus.optional() }).optional(),
  build: z.unknown().optional(),
  metrics: z.record(z.string(), z.unknown()).optional(),
});
const buildMetadata = z.object({
    artifact: z.string().regex(/^[\w.@/+ -]{1,120}$/).optional(),
    version: z.string().regex(/^[\w.+-]{1,120}$/).optional(),
    commit: z.string().regex(/^[a-f0-9]{7,64}$/i).optional(),
});
const native = z.object({
  status: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
  entries: z.record(z.string(), z.unknown()).optional(),
});
const statusOfComponent = z.object({ status: z.string() });
const metricFields = [
  ['process.memory.rss', 'Process memory', 'bytes'],
  ['process.cpu.usage', 'Process CPU', 'ratio'],
  ['process.uptime', 'Process uptime', 'uptime'],
  ['disk.free', 'Free disk space', 'bytes'],
  ['db.pool.active', 'Active DB connections', 'connections'],
  ['db.pool.capacity', 'DB connection capacity', 'connections'],
  ['db.pool.pending', 'Waiting for DB connections', 'threads'],
  ['runtime.threads', 'Runtime threads', 'threads'],
  ['runtime.heap.used', 'Runtime heap used', 'bytes'],
  ['runtime.goroutines', 'Go goroutines', 'goroutines'],
] as const;
const statuses: Record<string, string> = {
  ok: 'UP', healthy: 'UP', up: 'UP',
  error: 'DOWN', unhealthy: 'DOWN', down: 'DOWN', 'shutting_down': 'DOWN',
  degraded: 'DEGRADED', unknown: 'UNKNOWN',
};

function normalized(status: string): string {
  return Object.hasOwn(statuses, status.toLowerCase()) ? statuses[status.toLowerCase()]! : 'UNKNOWN';
}

function components(entries: Record<string, unknown>) {
  return Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)).flatMap(([path, item]) => {
    if (!/^[a-z0-9_. -]{1,64}$/i.test(path)) return [];
    const check = statusOfComponent.safeParse(item);
    return check.success ? [{ path, status: normalized(check.data.status) }] : [];
  }).slice(0, 60);
}

function decode(response: SafeResponse): unknown {
  if (response.truncated) return null;
  try { return JSON.parse(response.body); } catch { return null; }
}

export function readDiagnostics(response: SafeResponse, format: ServiceDiagnosticsSettings['format']): DiagnosticEvidence {
  const evidence: DiagnosticEvidence = { source: format, primary: null, groups: [], build: null, metrics: [] };
  if (response.truncated || ![200, 503].includes(response.status)) return evidence;
  const json = decode(response);
  if (format === 'diagnostics') {
    const parsed = portable.safeParse(json);
    if (!parsed.success) return evidence;
    const data = parsed.data;
    evidence.primary = { status: normalized(data.status), components: components(data.components ?? {}) };
    evidence.groups = (['liveness', 'readiness'] as const).flatMap(name => {
      const status = data.groups?.[name];
      return status ? [{ name, status: normalized(status) }] : [];
    });
    evidence.build = buildMetadata.safeParse(data.build).data ?? null;
    evidence.metrics = metricFields.map(([name, label, unit]) => {
      const raw = Object.hasOwn(data.metrics ?? {}, name) ? data.metrics?.[name] : undefined;
      const value = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && (unit !== 'ratio' || raw <= 1) ? raw : null;
      return { name, label, unit, value };
    });
  } else {
    const parsed = native.safeParse(json);
    if (parsed.success) {
      if (format === 'nestjs' && !['ok', 'error', 'shutting_down'].includes(parsed.data.status)) return evidence;
      if (format === 'dotnet' && !['Healthy', 'Unhealthy', 'Degraded'].includes(parsed.data.status)) return evidence;
      const entries = format === 'nestjs' ? parsed.data.details : parsed.data.entries;
      evidence.primary = { status: normalized(parsed.data.status), components: components(entries ?? {}) };
    } else if (format === 'dotnet' && ['Healthy', 'Unhealthy', 'Degraded'].includes(response.body.trim())) {
      evidence.primary = { status: normalized(response.body.trim()), components: [] };
    }
  }
  return evidence;
}

export async function collectServiceDiagnostics(
  url: string,
  settings: ServiceDiagnosticsSettings,
  headers: Record<string, string>,
  timeoutMs: number,
) {
  const response = await safeRequest({ url, headers, method: 'GET', timeoutMs, maxRedirects: 0, maxBodyBytes: 96 * 1024 });
  const evidence = readDiagnostics(response, settings.format);
  const health = evidence.primary;
  if (!health) return { response, evidence, error: `Diagnostics unavailable or invalid (HTTP ${response.status}).` };
  const failed = health.components.filter(component => component.status !== 'UP');
  if (health.status !== 'UP' || failed.length) {
    const causes = failed.slice(0, 6).map(c => `${c.path} (${c.status})`).join(', ');
    return { response, evidence, error: `Service health ${health.status}${causes ? ', failing components: ' + causes : ''}.`.slice(0, 500) };
  }
  const breaches = runtimeFailures(evidence.metrics, settings, 'db.pool.pending');
  return { response, evidence, error: breaches.length ? 'Service runtime: ' + breaches.join(', ') + '.' : null };
}
