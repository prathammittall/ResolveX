import { expect, it } from 'vitest';
import { assess, traceLink } from './assessment.js';
import type { Telemetry } from './prometheus.js';

const probe = { success: true, location: 'west', target: 'api', ageSeconds: 90, phasesMs: {}, statusCode: 200 };
const failed = { ...probe, success: false, location: 'east' };
const traffic = { requests: 100, failures: 5, p95Ms: 1000, ageSeconds: 1 };
const base: Telemetry = { enabled: true, traffic: null, probes: [], errors: [] };

it('distinguishes missing, stale and partial results from an outage', () => {
  expect(assess(base).state).toBe('unknown');
  expect(assess({ ...base, probes: [{ ...failed, ageSeconds: 91 }] }).state).toBe('unknown');
  expect(assess({ ...base, probes: [failed, probe] }).state).toBe('degraded');
  expect(assess({ ...base, probes: [failed], errors: ['timeout'] }).state).toBe('degraded');
  expect(assess({ ...base, probes: [failed] }).state).toBe('down');
});
it('detects real traffic degradation even when a probe returns 200', () => {
  const input = { ...base, probes: [probe], traffic };
  expect(assess(input).state).toBe('degraded');
  expect(assess({ ...input, traffic: { ...traffic, requests: 99 } }).state).toBe('healthy');
  expect(assess({ ...input, traffic: { ...traffic, failures: 0, p95Ms: 1001 } }).state).toBe('degraded');
  expect(assess({ ...input, traffic: { ...traffic, ageSeconds: 91 } }).state).toBe('unknown');
});
it('only returns scoped HTTP trace links', () => {
  expect(traceLink('https://example.org/{companyId}/{serviceId}', 1, 2)).toBe('https://example.org/1/2');
  expect(traceLink('javascript:alert({companyId}+{serviceId})', 1, 2)).toBeNull();
  expect(traceLink('https://example.org/{serviceId}', 1, 2)).toBeNull();
});
