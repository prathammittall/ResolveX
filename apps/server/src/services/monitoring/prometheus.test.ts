import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readTelemetry } from './prometheus.js';

const scope = { resolvex_company_id: '3', resolvex_service_id: '42' };
const east = { ...scope, location: 'east', instance: 'https://example.test/ready', job: 'blackbox-east' };
const west = { ...east, location: 'west', job: 'blackbox-west' };

function sample(value: string, metric = {}) {
  return { metric, value: [1_800_000_000, value] };
}

function vector(...result: ReturnType<typeof sample>[]) {
  return Response.json({ status: 'success', data: { resultType: 'vector', result } });
}

function stubPrometheus(reply: (query: string) => Response) {
  const fetchMock = vi.fn(async (url: URL, _init: RequestInit) => reply(url.searchParams.get('query') ?? ''));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('readTelemetry', () => {
  beforeEach(() => {
    vi.stubEnv('PROMETHEUS_URL', 'https://prometheus.test/metrics/');
    vi.stubEnv('PROMETHEUS_TOKEN', 'token');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('skips queries when disabled or given an invalid telemetry scope', async () => {
    const fetchMock = stubPrometheus(() => vector());
    expect((await readTelemetry(3, Number.NaN)).errors).toEqual(['Telemetry scope is invalid']);
    vi.stubEnv('PROMETHEUS_URL', undefined);
    expect(await readTelemetry(3, 42)).toEqual({ enabled: false, traffic: null, probes: [], errors: [] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads scoped five-minute traffic and correlates independent probe observations', async () => {
    const fetchMock = stubPrometheus((query) => {
      if (query.startsWith('time() - max(')) return vector(sample('140'));
      if (query.includes('http_response_status_code')) return vector(sample('2.5'));
      if (query.startsWith('sum(increase(')) return vector(sample('120'));
      if (query.startsWith('histogram_quantile')) return vector(sample('0.3'));
      if (query.startsWith('time() - timestamp(')) return vector(sample('10', east), sample('100', west));
      if (query.startsWith('probe_success')) return vector(sample('0', west), sample('1', east));
      if (query.startsWith('probe_http_duration_seconds')) {
        return vector(sample('0.015', { ...east, phase: 'tls' }), sample('0', { ...west, phase: 'tls' }),
          sample('0.2', { ...east, phase: 'total' }), sample('0.35', { ...west, phase: 'total' }));
      }
      return vector(sample('200', east), sample('0', west));
    });

    expect(await readTelemetry(3, 42)).toEqual({
      enabled: true,
      traffic: { requests: 120, failures: 2.5, ageSeconds: 140, p95Ms: 300 },
      probes: [
        { location: 'east', target: east.instance, success: true, ageSeconds: 10, phasesMs: { tls: 15, total: 200 }, statusCode: 200 },
        { location: 'west', target: west.instance, success: false, ageSeconds: 100, phasesMs: { total: 350 }, statusCode: null },
      ],
      errors: [],
    });
    expect(fetchMock).toHaveBeenCalledTimes(8);
    const evaluationTimes = new Set<string | null>();
    for (const [url, options] of fetchMock.mock.calls) {
      expect(url.pathname).toBe('/metrics/api/v1/query');
      expect(url.searchParams.get('query')).toContain('resolvex_company_id="3",resolvex_service_id="42"');
      expect(new Headers(options.headers).get('Authorization')).toBe('Bearer token');
      expect(options.redirect).toBe('error');
      evaluationTimes.add(url.searchParams.get('time'));
    }
    expect(evaluationTimes.size).toBe(1);
  });

  it('keeps probe observations when traffic queries fail and omits internal error details', async () => {
    stubPrometheus((query) => {
      if (query.includes('http_server_request_duration')) {
        return Response.json({ status: 'error', error: 'internal hostname' }, { status: 503 });
      }
      if (query.startsWith('probe_success')) return vector(sample('0', east));
      if (query.startsWith('time() - timestamp(')) return vector(sample('5', east));
      return vector();
    });

    const telemetry = await readTelemetry(3, 42);
    expect(telemetry.traffic).toBeNull();
    expect(telemetry.probes).toHaveLength(1);
    expect(telemetry.errors).toHaveLength(4);
    expect(telemetry.errors.join()).not.toContain('internal hostname');
  });

  it('distinguishes missing samples from a zero-request window without a quantile', async () => {
    stubPrometheus(() => vector());
    expect(await readTelemetry(3, 42)).toEqual({ enabled: true, traffic: null, probes: [], errors: [] });
    stubPrometheus((query) => {
      if (query.startsWith('histogram_quantile')) return vector(sample('NaN'));
      if (query.startsWith('sum(increase(') || query.startsWith('time() - max(')) return vector(sample('0'));
      return vector();
    });
    expect((await readTelemetry(3, 42)).traffic).toEqual({ requests: 0, failures: 0, ageSeconds: 0, p95Ms: null });
  });
});
