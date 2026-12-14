import { createHash } from 'node:crypto';
import { and } from '@prisma/orm-postgres/orm-client';
import { log } from '../../lib/logger.js';
import { db } from '../../prisma/db.js';
import { findActiveMaintenanceWindow } from '../incident-engine/escalation.js';
import { afterIncidentOpened, openIncidentInTransaction } from '../incident-engine/lifecycle.js';
import { emitEvent } from './webhooks.js';

type Signal = {
  companyId: number;
  serviceId: number;
  repository: string;
  kind: string;
  identity: string;
  stream: string;
  failed: boolean;
  severity: 'sev2' | 'sev3';
  state: string;
  title: string;
  url: string;
  author?: string;
  branch?: string;
  occurredAt: string;
  refs: string[];
};

// Only signed terminal events for the same service, repository and workflow/environment/alert
// can supersede each other. Persist older evidence but never page for a superseded failure.
export async function recordGithubSignal(signal: Signal) {
  const { companyId, serviceId, repository, kind, occurredAt, state, url, severity } = signal;
  const prefix =
    createHash('sha256')
      .update(JSON.stringify([serviceId, repository, kind, signal.stream]))
      .digest('hex') + ':';
  const externalId = prefix + signal.identity;
  const title = signal.title.slice(0, 500);
  const result = await db.transaction(async (tx) => {
    const service = await tx.orm.public.Service.where({ companyId, id: serviceId }).forNoKeyUpdate().first();
    if (!service) return;
    const events = tx.orm.public.GitHubEvent;
    if (await events.where({ companyId, kind, externalId }).first()) return;
    const previous = await events
      .where((e) => and(e.companyId.eq(companyId), e.kind.eq(kind), e.externalId.ilike(prefix + '%')))
      .orderBy((e) => e.occurredAt.desc())
      .limit(1)
      .first();
    const row = await events.create({
      companyId,
      repository,
      kind,
      externalId,
      title,
      state,
      url,
      branch: signal.branch ?? null,
      author: signal.author ?? null,
      taskRefs: signal.refs as never,
      occurredAt,
    });
    if (previous && Date.parse(previous.occurredAt) > Date.parse(occurredAt)) return;
    const description = [repository, title.slice(0, 180), state, signal.branch, url].filter(Boolean).join(' · ');
    const linkAlert = (incidentId: number) =>
      tx.orm.public.AlertEvent.create({
        serviceId,
        incidentId,
        provider: 'github',
        providerEventId: kind + ':' + row.id,
        processingStatus: 'processed',
        payload: {
          eventType: signal.failed ? 'firing' : 'recovery',
          message: description,
          occurredAt,
          url,
          state,
        } as never,
      });
    if (!signal.failed) {
      if (
        !previous ||
        !['failure', 'error', 'timed_out', 'action_required', 'startup_failure', 'open', 'reopened'].includes(
          previous.state ?? '',
        )
      )
        return;
      const incident = await tx.orm.public.Incident.where((i) =>
        and(i.companyId.eq(companyId), i.serviceId.eq(serviceId), i.status.neq('resolved')),
      ).first();
      if (
        !incident ||
        !(await tx.orm.public.AlertEvent.where({
          serviceId,
          incidentId: incident.id,
          provider: 'github',
          providerEventId: kind + ':' + previous.id,
        }).first())
      )
        return;
      await linkAlert(incident.id);
      await tx.orm.public.IncidentEvent.create({
        incidentId: incident.id,
        eventType: 'recovery',
        occurredAt,
        message: 'GitHub update · ' + description,
      });
      return { incidentId: incident.id, created: false, row, recovered: true };
    }
    if (await findActiveMaintenanceWindow(tx, { companyId, serviceId, severity, at: occurredAt })) return;
    const opened = await openIncidentInTransaction(tx, {
      companyId,
      serviceId,
      source: 'github',
      occurredAt,
      severity,
      title: 'GitHub · ' + repository + ' · ' + state + ' · ' + title,
      description,
    });
    await linkAlert(opened.incidentId);
    return { ...opened, row, recovered: false };
  });
  if (!result) return;
  if (result.created)
    await afterIncidentOpened(result.incidentId).catch(() =>
      log.error('github.routing_failed', { incidentId: result.incidentId }),
    );
  await emitEvent(companyId, result.recovered ? 'github.recovered' : 'github.failure', {
    serviceId,
    incidentId: result.incidentId,
    repository,
    kind,
    state,
    title,
    url,
    occurredAt,
    githubEventId: result.row.id,
  });
  return result.incidentId;
}
