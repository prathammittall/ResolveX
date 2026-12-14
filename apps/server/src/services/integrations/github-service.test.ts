import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { renderStatusPage } from '../api/modules/ops.js';
import { createApp } from '../../app.js';
import { db } from '../../prisma/db.js';
import { withTenant } from '../../prisma/tenant.js';
import { register } from '../auth/controller.js';
import { encryptSecret, hmacSha256Hex } from '../../lib/crypto.js';

const accounts: Awaited<ReturnType<typeof register>>[] = [];
const api = createServer(createApp({ allowedOrigins: [] }));
const secret = randomUUID();
const repository = { full_name: 'org/' + randomUUID(), default_branch: 'main' };
let companyId: number, serviceId: number, base: string;
beforeAll(async () => {
  for (const companyName of ['Checkout', 'Other'])
    accounts.push(
      await register({ companyName, email: randomUUID() + '@example.org', password: 'SecurePassword123!' }),
    );
  companyId = accounts[0]!.user.companyId;
  serviceId = (
    await db.orm.public.Service.create({
      companyId,
      name: 'Checkout',
      serviceType: 'api',
      environment: 'production',
      criticality: 'high',
      healthStatus: 'healthy',
    })
  ).id;
  await db.orm.public.RepositoryLink.create({
    companyId,
    serviceId,
    fullName: repository.full_name,
    defaultBranch: 'main',
    webhookSecretEncrypted: encryptSecret(secret),
  });
  await db.orm.public.WebhookEndpoint.create({
    companyId,
    name: 'Test',
    url: 'https://example.org',
    secretEncrypted: encryptSecret(secret),
    secretPrefix: 'test',
    events: ['*'] as never,
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  base = 'http://127.0.0.1:' + (api.address() as AddressInfo).port;
});
afterAll(async () => {
  api.close();
  for (const { user } of accounts) {
    await withTenant(user.orgId, (tx) => tx.orm.public.Organization.where({ id: user.orgId }).delete());
    await db.orm.public.Company.where({ id: user.companyId }).delete();
  }
  await db.close();
});
async function send(event: string, payload: object) {
  const body = JSON.stringify({ repository, ...payload });
  const response = await fetch(base + '/api/webhooks/github', {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-hub-signature-256': 'sha256=' + hmacSha256Hex(secret, body),
    },
  });
  expect(response.status, await response.text()).toBe(200);
}
const read = (i: number) =>
  fetch(base + '/api/services/' + serviceId + '/github', {
    headers: { Authorization: 'Bearer ' + accounts[i]!.tokens.accessToken },
  });
it('routes signed events, suppresses repeats and stale failures, and isolates service feeds', async () => {
  const run = (id: number, conclusion: string, head_branch = 'main', time = id) =>
    send('workflow_run', {
      action: 'completed',
      workflow_run: {
        id,
        workflow_id: 23,
        event: 'push',
        name: 'Build',
        run_number: id,
        head_branch,
        conclusion,
        updated_at: new Date(Date.now() - 60000 + time * 1000).toISOString(),
      },
    });
  await run(1, 'failure', 'feature');
  expect(await db.orm.public.Incident.where({ serviceId }).first()).toBeFalsy();
  await Promise.all([run(2, 'failure'), run(2, 'failure')]);
  const incident = await db.orm.public.Incident.where({ serviceId }).first();
  expect(incident).toMatchObject({ source: 'github', severity: 'sev3', status: 'open' });
  await run(4, 'success');
  await run(3, 'failure');
  const events = await db.orm.public.IncidentEvent.where({ incidentId: incident!.id }).all();
  expect(events.filter((e) => e.eventType === 'recovery')).toHaveLength(1);
  expect(events.filter((e) => e.eventType === 'alert')).toHaveLength(0);
  await send('dependabot_alert', {
    alert: {
      number: 4,
      state: 'open',
      security_advisory: { severity: 'critical', cve_id: 'CVE-2026-12345', summary: 'Example' },
      dependency: { package: { name: 'example' } },
    },
  });
  expect(await db.orm.public.Incident.where({ serviceId }).all()).toMatchObject([
    { id: incident!.id, severity: 'sev2', status: 'open' },
  ]);
  expect(await db.orm.public.Service.where({ id: serviceId }).first()).toMatchObject({ healthStatus: 'healthy' });
  expect((await read(1)).status).toBe(404);
  const response = await read(0);
  expect(response.status).toBe(200);
  const data = JSON.stringify(await response.json());
  expect(data).toContain('CVE-2026-12345');
  expect(data).toContain('Build #4');
  expect(data).not.toContain('webhookSecret');
  expect(
    await db.orm.public.AlertEvent.where({ serviceId, provider: 'github', incidentId: incident!.id }).all(),
  ).toHaveLength(3);
  const queued = await db.orm.public.WebhookDelivery.where({ companyId }).all();
  expect(queued.map((d) => d.event).sort()).toEqual([
    'github.failure',
    'github.failure',
    'github.recovered',
    'incident.created',
  ]);
  const page = await db.orm.public.StatusPage.create({ companyId, name: 'Public', slug: randomUUID() });
  await db.orm.public.StatusPageService.create({ statusPageId: page.id, serviceId });
  expect((await renderStatusPage(page)).activeIncidents).toHaveLength(0);
});
it('promotes a pending deployment once and updates the service version', async () => {
  for (const [id, state] of [
    [1, 'pending'],
    [2, 'success'],
    [2, 'success'],
  ] as const)
    await send('deployment_status', {
      deployment: { id: 99, environment: 'production', ref: 'v2' },
      deployment_status: { id, state },
    });
  expect(await db.orm.public.Deployment.where({ serviceId }).all()).toMatchObject([{ status: 'succeeded' }]);
  expect(await db.orm.public.Service.where({ id: serviceId }).first()).toMatchObject({ currentVersion: 'v2' });
});

it('syncs Dependabot pages once across concurrent requests, then records recovery for a fixed advisory', async () => {
  const service = await db.orm.public.Service.create({
    companyId,
    name: 'CVEs',
    serviceType: 'api',
    environment: 'production',
    criticality: 'high',
    healthStatus: 'healthy',
  });
  const link = await db.orm.public.RepositoryLink.where({ companyId, fullName: repository.full_name }).first();
  await db.orm.public.RepositoryLink.where({ id: link!.id }).update({ serviceId: service.id });
  await db.orm.public.GitHubConnection.create({
    companyId,
    accountLogin: 'fixture',
    accessTokenEncrypted: encryptSecret('fixture'),
  });
  const realFetch = globalThis.fetch;
  const github = vi.fn();
  const token = Buffer.from('next cursor').toString('base64');
  const advisory = (state: string) => ({
    number: 44,
    state,
    updated_at: state === 'open' ? '2026-12-13T00:00:00Z' : '2026-12-14T00:00:00Z',
    html_url: 'https://github.com/' + repository.full_name + '/security/dependabot/44',
    dependency: { package: { name: 'fixture' }, manifest_path: 'package-lock.json' },
    security_advisory: {
      cve_id: 'CVE-2026-12345',
      ghsa_id: 'GHSA-fixture',
      severity: 'critical',
      summary: 'Fixture advisory',
    },
  });
  let status = 'open';
  let finishClosed!: (response: Response) => void;
  const closedFirstSync = new Promise<Response>((resolve) => {
    finishClosed = resolve;
  });
  vi.stubGlobal('fetch', (input: string, options?: RequestInit) => {
    if (!String(input).startsWith('https://api.github.com/')) return realFetch(input, options);
    github(input);
    const url = new URL(input);
    if (url.searchParams.get('state')?.includes('fixed')) {
      return status === 'fixed' ? Promise.resolve(Response.json([advisory(status)])) : closedFirstSync;
    }
    if (status === 'fixed') return Promise.resolve(Response.json([]));
    if (url.searchParams.get('after') === token) return Promise.resolve(Response.json([advisory(status)]));
    url.searchParams.set('after', token);
    return Promise.resolve(Response.json([], { headers: { link: '<' + url.href + '>; rel="next"' } }));
  });
  const headers = { Authorization: 'Bearer ' + accounts[0]!.tokens.accessToken };
  const endpoint = base + '/api/vulnerabilities';
  try {
    const sync = () => realFetch(endpoint, { method: 'POST', headers });
    const read = async () => (await realFetch(endpoint, { headers })).json();
    for (const response of await Promise.all([sync(), sync()])) expect(response.status).toBe(202);
    await expect.poll(async () => (await read()).findings[0]?.state).toBe('open');
    await expect.poll(async () => (await read()).repositories[0].syncing).toBe(true);
    await expect.poll(() => github.mock.calls.length).toBe(3);
    await expect.poll(async () => (await read()).findings[0].incidentId).toBeTypeOf('number');
    const incidentId = (await read()).findings[0].incidentId;
    finishClosed(Response.json([]));
    await expect.poll(async () => (await read()).repositories[0].syncing).toBe(false);
    expect(incidentId).toBeTypeOf('number');
    const incidents = await (await realFetch(base + '/api/incidents', { headers })).json();
    expect(incidents.incidents).toContainEqual(
      expect.objectContaining({ id: incidentId, hasCve: true, severity: 'sev2' }),
    );
    await send('dependabot_alert', { alert: advisory('open') });
    expect(await db.orm.public.AlertEvent.where({ incidentId, provider: 'github' }).all()).toHaveLength(1);
    status = 'fixed';
    await db.orm.public.RepositoryLink.where({ id: link!.id }).update({ cveAttemptedAt: null });
    expect((await sync()).status).toBe(202);
    await expect.poll(async () => (await read()).findings[0]).toMatchObject({ state: 'fixed', incidentId });
    expect(await db.orm.public.IncidentEvent.where({ incidentId, eventType: 'recovery' }).all()).toHaveLength(1);
    expect((await db.orm.public.Incident.where({ id: incidentId }).first())?.status).toBe('open');

    // Repository findings must also finish syncing without a linked service.
    status = 'open';
    await db.orm.public.RepositoryLink.where({ id: link!.id }).update({
      serviceId: null,
      cveAttemptedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
      cveLockedUntil: new Date(Date.now() + 7 * 60_000).toISOString(),
    });
    expect((await sync()).status).toBe(202);
    await expect.poll(async () => (await read()).findings[0]).toMatchObject({ state: 'open', incidentId: null });
    await expect.poll(async () => (await read()).repositories[0].syncing).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});
