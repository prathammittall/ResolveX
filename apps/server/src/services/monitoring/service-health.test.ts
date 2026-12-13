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
