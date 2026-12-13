import { z } from 'zod';

export type Telemetry = {
  enabled: boolean;
  traffic: {
    requests: number;
    failures: number;
    p95Ms: number | null;
    ageSeconds: number;
  } | null;
  probes: Array<{
    location: string;
    target: string;
    success: boolean;
    ageSeconds: number;
    phasesMs: Record<string, number>;
    statusCode: number | null;
  }>;
  errors: string[];
};

const vectorResponse = z.object({
  status: z.literal('success'),
  data: z.object({
    resultType: z.literal('vector'),
    result: z.array(z.object({
      metric: z.record(z.string(), z.string()),
      value: z.tuple([z.number(), z.string()]),
    })),
  }),
});

type Sample = z.infer<typeof vectorResponse>['data']['result'][number];
const phaseNames = new Set(['resolve', 'connect', 'tls', 'processing', 'transfer', 'total']);

function sampleValue(sample: Sample | undefined): number | null {
  if (!sample?.value[1].trim()) return null;
  const value = Number(sample.value[1]);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function probeKey(sample: Sample): string {
  return JSON.stringify(Object.entries(sample.metric)
    .filter(([label]) => label !== '__name__' && label !== 'phase')
    .sort(([left], [right]) => left.localeCompare(right)));
}

export async function readTelemetry(companyId: number, serviceId: number): Promise<Telemetry> {
  const baseUrl = process.env['PROMETHEUS_URL']?.trim();
  const telemetry: Telemetry = { enabled: Boolean(baseUrl), traffic: null, probes: [], errors: [] };
  if (!baseUrl) return telemetry;

  let endpoint: URL;
  try {
    endpoint = new URL(baseUrl);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error('Invalid base URL');
    }
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/api/v1/query`;
  } catch {
    telemetry.errors.push('Prometheus URL is invalid');
    return telemetry;
  }
  if (!Number.isSafeInteger(companyId) || companyId <= 0 || !Number.isSafeInteger(serviceId) || serviceId <= 0) {
    telemetry.errors.push('Telemetry scope is invalid');
    return telemetry;
  }

  const time = String(Date.now() / 1_000);
  const signal = AbortSignal.timeout(4_000);
  const token = process.env['PROMETHEUS_TOKEN'];
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  async function query(promql: string): Promise<Sample[]> {
    const url = new URL(endpoint);
    url.search = new URLSearchParams({ query: promql, time }).toString();
    const response = await fetch(url, { signal, headers, redirect: 'error' });
    if (!response.ok) throw new Error('Prometheus query failed');
    return vectorResponse.parse(await response.json()).data.result;
  }

  const scope = `resolvex_company_id="${companyId}",resolvex_service_id="${serviceId}"`;
  const count = `http_server_request_duration_seconds_count{${scope}}`;
  const failedCount = `http_server_request_duration_seconds_count{${scope},http_response_status_code=~"5.."}`;
  const buckets = `http_server_request_duration_seconds_bucket{${scope}}`;
  const requestIncrease = `sum(increase(${count}[5m]))`;
  const probeSuccess = `probe_success{${scope}}`;
  const results = await Promise.allSettled([
    query(requestIncrease),
    query(`sum(increase(${failedCount}[5m])) or (0 * ${requestIncrease})`),
    query(`histogram_quantile(0.95, sum by (le) (rate(${buckets}[5m])))`),
    query(`time() - max(timestamp(${count}))`),
    query(probeSuccess),
    query(`time() - timestamp(${probeSuccess})`),
    query(`probe_http_duration_seconds{${scope}} or label_replace(probe_duration_seconds{${scope}}, "phase", "total", "instance", ".+")`),
    query(`probe_http_status_code{${scope}}`),
  ]);
  const queryNames = ['request count', 'request failure count', 'request p95', 'request sample age', 'probe result', 'probe sample age', 'probe phase durations', 'probe HTTP status'];
  const samples = results.map((result, index) => {
    if (result.status === 'fulfilled') return result.value;
    telemetry.errors.push(`Prometheus query failed for ${queryNames[index]}`);
    return [];
  });
  const [requestSamples, failureSamples, p95Samples, requestAges, successes, probeAges, phases, statuses] = samples;
  const requests = sampleValue(requestSamples?.[0]);
  const failures = sampleValue(failureSamples?.[0]);
  const ageSeconds = sampleValue(requestAges?.[0]);
  const p95 = sampleValue(p95Samples?.[0]);
  if (requests !== null && failures !== null && ageSeconds !== null) {
    telemetry.traffic = { requests, failures, p95Ms: requests > 0 && p95 !== null ? p95 * 1_000 : null, ageSeconds };
  }

  const ageByProbe = new Map(probeAges?.map((sample) => [probeKey(sample), sampleValue(sample)]));
  const statusByProbe = new Map(statuses?.map((sample) => [probeKey(sample), sampleValue(sample)]));
  const phasesByProbe = new Map<string, Record<string, number>>();
  for (const sample of phases ?? []) {
    const phase = sample.metric['phase'];
    const value = sampleValue(sample);
    if (!phase || !phaseNames.has(phase) || value === null || value === 0) continue;
    const key = probeKey(sample);
    const durations = phasesByProbe.get(key) ?? {};
    durations[phase] = value * 1_000;
    phasesByProbe.set(key, durations);
  }

  const probesByTarget = new Map<string, Telemetry['probes'][number]>();
  for (const sample of successes ?? []) {
    const location = sample.metric['location'];
    const target = sample.metric['instance'];
    if (!location || !target || sample.metric['resolvex_company_id'] !== String(companyId) || sample.metric['resolvex_service_id'] !== String(serviceId)) continue;
    const key = probeKey(sample);
    const age = ageByProbe.get(key);
    const success = sampleValue(sample);
    if (age == null || (success !== 0 && success !== 1)) continue;
    const targetKey = JSON.stringify([location, target]);
    const previous = probesByTarget.get(targetKey);
    if (previous && previous.ageSeconds <= age) continue;
    const status = statusByProbe.get(key);
    probesByTarget.set(targetKey, {
      location,
      target,
      success: success === 1,
      ageSeconds: age,
      phasesMs: phasesByProbe.get(key) ?? {},
      statusCode: status != null && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
    });
  }
  telemetry.probes = [...probesByTarget.values()].sort((left, right) =>
    left.location.localeCompare(right.location) || left.target.localeCompare(right.target));
  return telemetry;
}
