import { readTelemetry, type Telemetry } from './prometheus.js';

const staleSeconds = 90;
type State = 'unknown' | 'healthy' | 'degraded' | 'down';

/** A point-in-time explanation only. Sustained alert decisions belong to Prometheus. */
export function assess({ traffic, probes, errors }: Telemetry) {
  const reasons: string[] = [];
  const result = (state: State) => ({ state, reasons, staleSeconds });
  const fresh = probes.filter(p => p.ageSeconds <= staleSeconds);
  const failed = fresh.filter(p => !p.success);
  const active = traffic && traffic.ageSeconds <= staleSeconds && traffic.requests > 0 ? traffic : null;
  if (traffic && traffic.ageSeconds > staleSeconds) reasons.push('Traffic data is stale.');
  if (fresh.length < probes.length) reasons.push('Stale probes were excluded.');
  if (failed.length) reasons.push(`${failed.length} of ${fresh.length} fresh probes failed.`);
  const highErrors = active && active.requests >= 100 && active.failures / active.requests >= 0.05;
  const slow = active && active.p95Ms !== null && active.p95Ms > 1000;
  if (highErrors) reasons.push('At least 5% of requests returned 5xx over five minutes (100+ requests).');
  if (slow) reasons.push('Five-minute p95 latency exceeds 1,000 ms.');
  if (failed.length && failed.length === probes.length && !errors.length) return result('down');
  if (failed.length || highErrors || slow) return result('degraded');
  if (!fresh.length && !active) reasons.push('No fresh probe results or request activity.');
  if (errors.length || reasons.length) return result('unknown');
  reasons.push(fresh.length && active ? 'Fresh probes passed and traffic is within thresholds.'
    : active ? 'Traffic is within thresholds. No probe results.' : 'Fresh probes passed. No request activity observed.');
  return result('healthy');
}

export function traceLink(template: string | undefined, companyId: number, serviceId: number) {
  if (!template?.includes('{companyId}') || !template.includes('{serviceId}')) return null;
  try {
    const url = new URL(template.replaceAll('{companyId}', String(companyId)).replaceAll('{serviceId}', String(serviceId)));
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export async function serviceTelemetry(companyId: number, serviceId: number) {
  const telemetry = await readTelemetry(companyId, serviceId);
  return { telemetry, assessment: assess(telemetry), traceUrl: traceLink(process.env['TRACE_URL_TEMPLATE'], companyId, serviceId) };
}
