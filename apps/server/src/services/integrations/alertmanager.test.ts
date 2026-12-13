import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../prisma/db.js';
import { processAlertWebhook } from '../incident-engine/process-alert.js';
import { createWebhookKey, revokeWebhookKey } from '../incident-engine/webhook-keys.js';
import { parseAlertmanagerWebhook, processAlertmanagerWebhook } from './alertmanager.js';

const startsAt = '2026-09-17T10:00:00.123456789Z';
const endsAt = '2026-09-17T10:05:00Z';

function alertFor(serviceId: number) {
  return {
    status: 'firing',
    fingerprint: 'b5913d91eb2f06f0',
    startsAt,
    labels: { resolvex_service_id: String(serviceId), alertname: 'EndpointDown', severity: 'critical' },
    annotations: { summary: 'Endpoint failed its probe' },
  };
}

function body(...alerts: object[]) {
  return JSON.stringify({ version: '4', status: 'firing', groupKey: 'group', alerts });
}

describe('parseAlertmanagerWebhook', () => {
  it('uses individual alert state and derives identity from fingerprint, start time and state', () => {
    const alert = alertFor(1);
    const firing = parseAlertmanagerWebhook(body(alert))[0]!;
    const [repeat, resolved, recurrence] = parseAlertmanagerWebhook(body(
      { ...alert, annotations: { summary: 'Updated text' } },
      { ...alert, status: 'resolved', endsAt },
      { ...alert, startsAt: endsAt },
    ));
    expect(firing).toMatchObject({
      serviceId: 1,
      severity: 'sev1',
      message: 'EndpointDown — Endpoint failed its probe',
      eventType: 'firing',
      occurredAt: startsAt,
    });
    expect(repeat?.eventId).toBe(firing.eventId);
    expect(resolved).toMatchObject({ eventType: 'recovery', occurredAt: endsAt });
    expect(new Set([firing.eventId, resolved?.eventId, recurrence?.eventId]).size).toBe(3);
  });

  it('rejects missing service labels and malformed resolution timestamps', () => {
    expect(() => parseAlertmanagerWebhook(body({ ...alertFor(1), labels: { alertname: 'EndpointDown' } })))
      .toThrow('Invalid Alertmanager webhook payload');
    expect(() => parseAlertmanagerWebhook(body({ ...alertFor(1), status: 'resolved', endsAt: 'bad date' })))
      .toThrow('Invalid Alertmanager webhook payload');
  });
});

describe('processAlertmanagerWebhook', () => {
  let companyId: number;
  let serviceId: number;
  let authorization: string;

  beforeAll(async () => {
    const name = `Alertmanager ${randomUUID()}`;
    companyId = (await db.orm.public.Company.create({ name })).id;
    serviceId = (await db.orm.public.Service.create({
      companyId, name, serviceType: 'api', environment: 'production', criticality: 'high',
    })).id;
    const key = await createWebhookKey(db, { companyId, serviceId, name });
    authorization = `Bearer ${key!.token}`;
  });

  afterAll(async () => {
    if (companyId) await db.orm.public.Company.where({ id: companyId }).delete();
    await db.close();
  });

  it('rejects a mixed-service group before processing any member', async () => {
    await expect(processAlertmanagerWebhook({
      rawBody: body(alertFor(serviceId), alertFor(serviceId + 1)), headers: { authorization }, db,
    })).rejects.toMatchObject({ status: 403 });
    expect(await db.orm.public.AlertEvent.where({ serviceId }).all()).toHaveLength(0);
  });

  it('rejects missing or revoked credentials', async () => {
    const key = await createWebhookKey(db, { companyId, serviceId, name: 'revocation test' });
    await revokeWebhookKey(db, { companyId, serviceId, keyId: key!.key.id });
    const rawBody = body(alertFor(serviceId));
    await expect(processAlertmanagerWebhook({ rawBody, headers: {}, db })).rejects.toMatchObject({ status: 401 });
    await expect(processAlertmanagerWebhook({ rawBody, headers: { authorization: `Bearer ${key!.token}` }, db }))
      .rejects.toMatchObject({ status: 401 });
  });

  it('groups firing alerts, deduplicates retries and treats resolved members as evidence', async () => {
    const critical = alertFor(serviceId);
    const warning = {
      ...critical,
      fingerprint: 'b5913d91eb2f06f1',
      labels: { ...critical.labels, severity: 'warning' },
    };
    const resolved = { ...critical, status: 'resolved', endsAt };
    const rawBody = body(critical, warning, resolved);
    const results = await processAlertmanagerWebhook({ rawBody, headers: { authorization }, db });
    expect(results.map((result) => result.outcome)).toEqual(['incident_created', 'incident_updated', 'recovery_recorded']);
    const incidentId = results[0]!.incidentId!;
    expect(results.every((result) => result.incidentId === incidentId)).toBe(true);
    expect(await db.orm.public.Incident.where({ id: incidentId }).first()).toMatchObject({ status: 'open', severity: 'sev1' });
    expect(await db.orm.public.Service.where({ id: serviceId }).first()).toMatchObject({ healthStatus: 'down' });
    const timeline = await db.orm.public.IncidentEvent.where({ incidentId }).all();
    expect(timeline).toEqual(expect.arrayContaining([expect.objectContaining({
      message: expect.stringContaining('Alertmanager resolved alert'),
    })]));

    const retry = await processAlertmanagerWebhook({ rawBody, headers: { authorization }, db });
    expect(retry.every((result) => result.duplicate)).toBe(true);
    expect(await db.orm.public.AlertEvent.where({ serviceId, provider: 'prometheus-alertmanager' }).all()).toHaveLength(3);
  });

  it('guards native recovery while an Alertmanager occurrence is still firing', async () => {
    const mixed = await db.orm.public.Service.create({
      companyId, name: 'Mixed recovery', serviceType: 'api', environment: 'production', criticality: 'high',
    });
    const key = await createWebhookKey(db, { companyId, serviceId: mixed.id, name: 'mixed recovery test' });
    const headers = { authorization: `Bearer ${key!.token}` };
    const firing = alertFor(mixed.id);
    const [initial] = await processAlertmanagerWebhook({ rawBody: body(firing), headers, db });
    const recovery = { serviceId: mixed.id, eventId: 'first', eventType: 'recovery', severity: 'sev4', message: 'Recovered' };
    await processAlertWebhook({ rawBody: JSON.stringify(recovery), headers, db });
    expect(await db.orm.public.Service.where({ id: mixed.id }).first()).toMatchObject({ healthStatus: 'down' });
    expect(await db.orm.public.Incident.where({ id: initial!.incidentId! }).first()).toMatchObject({ status: 'open' });

    await processAlertmanagerWebhook({ rawBody: body({ ...firing, status: 'resolved', endsAt }), headers, db });
    expect(await db.orm.public.Service.where({ id: mixed.id }).first()).toMatchObject({ healthStatus: 'down' });
    await processAlertWebhook({ rawBody: JSON.stringify({ ...recovery, eventId: 'second' }), headers, db });
    expect(await db.orm.public.Service.where({ id: mixed.id }).first()).toMatchObject({ healthStatus: 'healthy' });
    expect(await db.orm.public.Incident.where({ id: initial!.incidentId! }).first()).toMatchObject({
      status: 'mitigated', mitigatedAt: expect.any(String),
    });

    const [replay] = await processAlertmanagerWebhook({ rawBody: body(firing), headers, db });
    expect(replay?.duplicate).toBe(true);
    expect(await db.orm.public.Incident.where({ id: initial!.incidentId! }).first()).toMatchObject({ status: 'mitigated' });

    const recurrence = { ...firing, startsAt: '2026-09-17T10:15:00Z' };
    const [reopened] = await processAlertmanagerWebhook({ rawBody: body(recurrence), headers, db });
    expect(reopened).toMatchObject({ outcome: 'incident_updated', incidentId: initial!.incidentId });
    expect(await db.orm.public.Incident.where({ id: initial!.incidentId! }).first()).toMatchObject({
      status: 'open', mitigatedAt: null,
    });
  });

  it.each(['down', 'degraded'] as const)('blocks native recovery while an enabled monitor is %s', async (status) => {
    const monitored = await db.orm.public.Service.create({
      companyId, name: `Monitored recovery: ${status}`, serviceType: 'api', environment: 'production', criticality: 'high',
    });
    const key = await createWebhookKey(db, { companyId, serviceId: monitored.id, name: 'native recovery test' });
    await db.orm.public.Monitor.create({
      companyId, serviceId: monitored.id, name: 'Failing probe', url: 'https://example.com/health',
      expectedStatusCodes: [200], enabled: true, status,
    });
    const headers = { authorization: `Bearer ${key!.token}` };
    const firing = { serviceId: monitored.id, eventId: 'initial', eventType: 'firing', severity: 'sev1', message: 'Down' };
    const { incidentId } = await processAlertWebhook({ rawBody: JSON.stringify(firing), headers, db });
    const recovery = { ...firing, eventId: 'recovery', eventType: 'recovery', message: 'Recovered' };
    await processAlertWebhook({ rawBody: JSON.stringify(recovery), headers, db });
    expect(await db.orm.public.Service.where({ id: monitored.id }).first()).toMatchObject({ healthStatus: 'down' });
    expect(await db.orm.public.Incident.where({ id: incidentId! }).first()).toMatchObject({ status: 'open' });
  });
});
