import { describe, expect, it } from 'vitest';
import type { SafeResponse } from '../../lib/safe-http.js';
import { readDiagnostics } from './service-diagnostics.js';

function response(body: object | string, status = 200): SafeResponse {
  return { body: typeof body === 'string' ? body : JSON.stringify(body), status, headers: {}, latencyMs: 2, truncated: false, finalUrl: 'https://example.com/health' };
}

describe('service diagnostic formats', () => {
  it('normalizes NestJS Terminus checks without exposing indicator error details', () => {
    const result = readDiagnostics(response({ status: 'error', details: {
      db: { status: 'down', error: 'postgres://secret@example.com' }, redis: { status: 'up' },
    } }, 503), 'nestjs');
    expect(result.primary).toEqual({ status: 'DOWN', components: [{ path: 'db', status: 'DOWN' }, { path: 'redis', status: 'UP' }] });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('recognizes default ASP.NET output and structured health reports', () => {
    expect(readDiagnostics(response('Healthy'), 'dotnet').primary?.status).toBe('UP');
    const report = readDiagnostics(response({ status: 'Degraded', entries: { database: { status: 'Degraded', description: 'private' } } }), 'dotnet');
    expect(report.primary?.components).toEqual([{ path: 'database', status: 'DEGRADED' }]);
    expect(JSON.stringify(report)).not.toContain('private');
  });

  it('requires a versioned response and only retains supported numeric metrics', () => {
    expect(readDiagnostics(response({ status: 'up' }), 'diagnostics').primary).toBeNull();
    expect(readDiagnostics(response('login page'), 'diagnostics').primary).toBeNull();
    const result = readDiagnostics(response({ schemaVersion: 1, status: 'up', build: { version: 'v1.2', secret: 'ignored' },
      metrics: { 'process.cpu.usage': 2, 'db.pool.pending': 7, 'private.info': 123 } }), 'diagnostics');
    expect(result.build).toEqual({ version: 'v1.2' });
    expect(result.metrics.find(metric => metric.name === 'process.cpu.usage')?.value).toBeNull();
    expect(result.metrics.find(metric => metric.name === 'db.pool.pending')?.value).toBe(7);
    expect(result.metrics.some(metric => metric.name === 'private.info')).toBe(false);
  });
});
