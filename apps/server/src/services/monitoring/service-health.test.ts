import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createApp } from '../../app.js';
import { db } from '../../prisma/db.js';
import { withTenant } from '../../prisma/tenant.js';
import { register } from '../auth/controller.js';
import { openOrAttachIncident, refreshServiceHealth } from '../incident-engine/lifecycle.js';

const accounts: Awaited<ReturnType<typeof register>>[] = [];
let companyId: number;
let serviceId: number;

beforeAll(async () => {
  for (const companyName of ['Monitoring', 'Other']) {
    accounts.push(await register({ companyName, email: `${randomUUID()}@example.com`, password: 'SecurePassword123!' }));
  }
  companyId = accounts[0]!.user.companyId;
  const service = await db.orm.public.Service.create({
    companyId, name: 'Checkout', serviceType: 'api', environment: 'production', criticality: 'high', healthStatus: 'down',
  });
  serviceId = service.id;
});

afterAll(async () => {
  for (const { user } of accounts) {
    await withTenant(user.orgId, tx => tx.orm.public.Organization.where({ id: user.orgId }).delete());
    await db.orm.public.Company.where({ id: user.companyId }).delete();
  }
  await db.close();
});

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

it('checks ownership before querying Prometheus and reports 5xx through the dashboard API', async () => {
  const queries: string[] = [];
  const prom = createServer((req, res) => {
    const query = new URL(req.url!, 'http://localhost').searchParams.get('query')!;
    queries.push(query);
    const value = query.startsWith('time()') ? '1' : query.includes('http_response_status_code') ? '12' : '100';
    const result = query.includes('probe_') ? [] : [{ metric: {}, value: [1, value] }];
    res.end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result } }));
  });
  const api = createServer(createApp({ allowedOrigins: [] }));
  try {
    vi.stubEnv('PROMETHEUS_URL', await listen(prom));
    const url = `${await listen(api)}/api/services/${serviceId}/telemetry`;
    const read = (index: number) => fetch(url, { headers: { Authorization: `Bearer ${accounts[index]!.tokens.accessToken}` } });
    expect((await read(1)).status).toBe(404);
    expect(queries).toHaveLength(0);
    const response = await read(0);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      telemetry: { traffic: { requests: 100, failures: 12 } }, assessment: { state: 'degraded' },
    });
    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) expect(query).toContain(`resolvex_company_id="${companyId}",resolvex_service_id="${serviceId}"`);
  } finally {
    vi.unstubAllEnvs();
    prom.close();
    api.close();
  }
});

it('waits for all monitors and records exactly one mitigation during concurrent recovery', async () => {
  const monitor = { companyId, serviceId, url: 'https://example.com', expectedStatusCodes: [200] };
  await db.orm.public.Monitor.create({ ...monitor, name: 'Ready', status: 'healthy' });
  const other = await db.orm.public.Monitor.create({ ...monitor, name: 'Checkout', status: 'down' });
  const incident = await db.orm.public.Incident.create({
    companyId, serviceId, title: 'Checkout', status: 'open', severity: 'sev2', source: 'monitor', detectedAt: new Date().toISOString(),
  });
  const refresh = () => refreshServiceHealth(companyId, serviceId, true);
  await refresh();
  expect((await db.orm.public.Service.where({ id: serviceId }).first())?.healthStatus).toBe('down');
  await db.orm.public.Monitor.where({ id: other.id }).update({ status: 'degraded' });
  await refresh();
  expect((await db.orm.public.Incident.where({ id: incident.id }).first())?.status).toBe('open');
  await db.orm.public.Monitor.where({ id: other.id }).update({ status: 'healthy' });
  await Promise.all([refresh(), refresh()]);
  expect((await db.orm.public.Incident.where({ id: incident.id }).first())?.status).toBe('mitigated');
  expect(await db.orm.public.IncidentEvent.where({ incidentId: incident.id, eventType: 'recovery' }).all()).toHaveLength(1);
  await db.orm.public.Monitor.where({ id: other.id }).update({ status: 'down' });
  await refreshServiceHealth(companyId, serviceId, false);
  await openOrAttachIncident({ companyId, serviceId, title: 'Failed again', severity: 'sev2', source: 'monitor' });
  expect((await db.orm.public.Incident.where({ id: incident.id }).first())?.status).toBe('open');
});

it('records Actuator component and runtime evidence, opens an incident and verifies recovery', async () => {
  const service = await db.orm.public.Service.create({
    companyId, name: 'Spring checkout', serviceType: 'api', environment: 'production', criticality: 'high',
  });
  const headers = { Authorization: `Bearer ${accounts[0]!.tokens.accessToken}`, 'Content-Type': 'application/json' };
  let databaseDown = true;
  let pending = 12;
  const fixture = createServer((req, res) => {
    const pathname = new URL(req.url!, 'http://localhost').pathname;
    const send = (status: number, body: object) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (req.headers.authorization !== 'Bearer fixture-token') return send(401, { error: 'Missing monitoring token' });
    if (pathname === '/manage/health/readiness') return send(databaseDown ? 503 : 200, {
      status: databaseDown ? 'DOWN' : 'UP',
      components: { db: { status: databaseDown ? 'DOWN' : 'UP', details: { password: 'never persist this' } } },
    });
    if (pathname === '/manage/health' || pathname === '/manage/health/liveness') return send(200, { status: 'UP' });
    if (pathname === '/manage/info') return send(200, { build: { artifact: 'checkout', version: '1.2.3', token: 'never persist this' } });
    if (pathname === '/manage/metrics/hikaricp.connections.pending') return send(200, { measurements: [{ statistic: 'VALUE', value: pending }] });
    return send(404, {});
  });
  const api = createServer(createApp({ allowedOrigins: [] }));
  try {
    vi.stubEnv('ALLOW_PRIVATE_NETWORK_TARGETS', 'true');
    const fixtureUrl = new URL(await listen(fixture));
    vi.stubEnv('OUTBOUND_ALLOWED_PORTS', fixtureUrl.port);
    const base = `${await listen(api)}/api/monitors`;
    const payload = {
      serviceId: service.id, name: 'Actuator', url: `${fixtureUrl.origin}/manage/health/readiness`,
      headers: { Authorization: 'Bearer fixture-token' }, retries: 0, failureThreshold: 1,
      recoveryThreshold: 2, autoCreateTask: false,
      assertions: [{ type: 'actuator_health', collectRuntime: true, maxPoolPending: 3 }],
    };
    const post = (path: string, body?: object) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
    const test = await post('/test', payload);
    expect(test.status).toBe(200);
    const sample = await test.json();
    expect(sample).toMatchObject({ result: {
      status: 'down', statusCode: 503, error: expect.stringContaining('db (DOWN)'),
      actuator: { primary: { status: 'DOWN', components: [{ path: 'db', status: 'DOWN' }] }, build: { artifact: 'checkout', version: '1.2.3' } },
    } });
    expect(JSON.stringify(sample)).not.toContain('never persist this');
    expect(await db.orm.public.Incident.where({ serviceId: service.id }).first()).toBeNull();

    const created = await post('', payload);
    expect(created.status).toBe(201);
    const { monitor } = await created.json();
    const run = async () => {
      const res = await post(`/${monitor.id}/run`);
      expect(res.status).toBe(200);
      return (await res.json()).monitor;
    };
    expect((await run()).status).toBe('down');
    const incident = await db.orm.public.Incident.where({ serviceId: service.id }).first();
    expect(incident).toMatchObject({ status: 'open', description: expect.stringContaining('db (DOWN)') });

    databaseDown = false;
    expect((await run()).lastError).toContain('DB waiting threads above 3 threads');
    const evidence = await (await fetch(`${base}/${monitor.id}`, { headers })).json();
    expect(evidence.latestCheck.actuator.metrics).toContainEqual(expect.objectContaining({ name: 'hikaricp.connections.pending', value: 12 }));
    expect((await db.orm.public.Incident.where({ id: incident!.id }).first())?.status).toBe('open');

    pending = 0;
    expect((await run()).status).toBe('down');
    expect((await run()).status).toBe('healthy');
    expect((await db.orm.public.Incident.where({ id: incident!.id }).first())?.status).toBe('mitigated');
  } finally {
    vi.unstubAllEnvs();
    fixture.close();
    api.close();
  }
});

it('uses portable component health and runtime data to open and mitigate a service incident', async () => {
  const service = await db.orm.public.Service.create({
    companyId, name: 'Inventory', serviceType: 'api', environment: 'production', criticality: 'high',
  });
  let databaseDown = true;
  let cpu = 0.92;
  const fixture = createServer((_req, res) => {
    res.end(JSON.stringify({
      schemaVersion: 1, status: 'up', components: { db: { status: databaseDown ? 'down' : 'up' } },
      build: { version: 'v2.1' }, metrics: { 'process.cpu.usage': cpu },
    }));
  });
  const api = createServer(createApp({ allowedOrigins: [] }));
  try {
    const target = new URL(await listen(fixture));
    vi.stubEnv('ALLOW_PRIVATE_NETWORK_TARGETS', 'true');
    vi.stubEnv('OUTBOUND_ALLOWED_PORTS', target.port);
    const base = `${await listen(api)}/api/monitors`;
    const headers = { Authorization: `Bearer ${accounts[0]!.tokens.accessToken}`, 'Content-Type': 'application/json' };
    const created = await fetch(base, { method: 'POST', headers, body: JSON.stringify({
      serviceId: service.id, name: 'Inventory diagnostics', url: `${target.origin}/health/diagnostics`,
      retries: 0, failureThreshold: 1, recoveryThreshold: 1, autoCreateTask: false,
      assertions: [{ type: 'service_diagnostics', format: 'diagnostics', maxCpuPercent: 80 }],
    }) });
    expect(created.status).toBe(201);
    const { monitor } = await created.json();
    const run = async () => {
      const res = await fetch(`${base}/${monitor.id}/run`, { method: 'POST', headers });
      expect(res.status).toBe(200);
      return (await res.json()).monitor;
    };
    expect((await run()).lastError).toContain('db (DOWN)');
    const incident = await db.orm.public.Incident.where({ serviceId: service.id }).first();
    expect(incident).toMatchObject({ status: 'open', description: expect.stringContaining('v2.1') });

    databaseDown = false;
    expect((await run()).lastError).toContain('Process CPU above 80');
    const detail = await (await fetch(`${base}/${monitor.id}`, { headers })).json();
    expect(detail.latestCheck.diagnostics).toMatchObject({
      source: 'diagnostics', primary: { status: 'UP' },
      metrics: expect.arrayContaining([expect.objectContaining({ name: 'process.cpu.usage', value: 0.92 })]),
    });
    expect((await db.orm.public.Incident.where({ id: incident!.id }).first())?.status).toBe('open');

    cpu = 0.2;
    expect((await run()).status).toBe('healthy');
    expect((await db.orm.public.Incident.where({ id: incident!.id }).first())?.status).toBe('mitigated');
  } finally {
    vi.unstubAllEnvs();
    fixture.close();
    api.close();
  }
});
