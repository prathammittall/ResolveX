import { and } from '@prisma/orm-postgres/orm-client';
import { emitEvent } from '../integrations/webhooks.js';
import { db as defaultDb } from '../../prisma/db.js';
import type { WebhookAuthHeaders } from './auth.js';
import { authenticateWebhookKey } from './webhook-keys.js';
import {
  ALERT_WEBHOOK_PROVIDER,
  AUTO_RESOLVE_ON_RECOVERY,
} from './constants.js';
import { AlertProcessingError, isUniqueViolation } from './errors.js';
import type { AlertProcessResult, AlertWebhookPayload, IncidentSeverityValue } from './types.js';
import { parseAlertWebhookPayload, parseJsonBody } from './validation.js';
import { initializeIncidentEscalation } from './escalation.js';

type DbClient = typeof defaultDb;

export type ProcessAlertInput = {
  rawBody: string;
  headers: WebhookAuthHeaders;
  /** Override for tests */
  db?: DbClient;
};

/**
 * Ingest a monitoring alert:
 * 1) Authenticate the per-service webhook key (only its hash is stored; never logged).
 * 2) Validate payload with Zod.
 * 3) Claim AlertEvent via unique (serviceId, provider, providerEventId).
 * 4) Group firing alerts by unresolved incident for the same service.
 * 5) Recovery updates health + timeline; does not auto-resolve incidents.
 *
 * Service health = monitoring signal.
 * Incident.status = responder workflow (manual resolve unless policy says otherwise).
 */
export async function processAlertWebhook(input: ProcessAlertInput): Promise<AlertProcessResult> {
  const [result] = await processAlertBatch(input, {
    provider: ALERT_WEBHOOK_PROVIDER,
    parse: (rawBody) => [parseAlertWebhookPayload(parseJsonBody(rawBody))],
  });
  return result!;
}

export const ALERTMANAGER_PROVIDER = 'prometheus-alertmanager';

type AlertProvider = typeof ALERT_WEBHOOK_PROVIDER | typeof ALERTMANAGER_PROVIDER;

/** Authenticate once and validate group ownership before processing any alert. */
export async function processAlertBatch(
  input: ProcessAlertInput,
  options: {
    provider: AlertProvider;
    parse: (rawBody: string) => AlertWebhookPayload[];
    onResult?: (result: AlertProcessResult) => void;
  },
): Promise<AlertProcessResult[]> {
  const client = input.db ?? defaultDb;
  const key = await authenticateWebhookKey(client, input.headers.authorization);
  const payloads = options.parse(input.rawBody);

  if (payloads.some((payload) => payload.serviceId !== key.serviceId)) {
    throw new AlertProcessingError('FORBIDDEN', 'This webhook key is not valid for the requested service', 403);
  }

  const service = await client.orm.public.Service.where({ id: key.serviceId }).first();
  if (!service || service.companyId !== key.companyId) {
    throw new AlertProcessingError('SERVICE_NOT_FOUND', 'Service not found', 404);
  }

  const results: AlertProcessResult[] = [];
  for (const payload of payloads) {
    const result = await processVerifiedAlert(client, payload, service, options.provider);
    results.push(result);
    options.onResult?.(result);
  }
  return results;
}

async function processVerifiedAlert(
  client: DbClient,
  payload: AlertWebhookPayload,
  service: { id: number; companyId: number },
  provider: AlertProvider,
): Promise<AlertProcessResult> {
  const claimed = await claimAlertEvent(client, payload, provider);
  if (claimed.duplicate && claimed.alert.processingStatus === 'processed') {
    return {
      ok: true,
      duplicate: true,
      outcome: 'already_processed',
      alertEventId: claimed.alert.id,
      incidentId: claimed.alert.incidentId,
      serviceId: service.id,
      companyId: service.companyId,
    };
  }

  return finalizeAlert(client, {
    alertId: claimed.alert.id,
    companyId: service.companyId,
    provider,
    payload,
  });
}

async function claimAlertEvent(client: DbClient, payload: AlertWebhookPayload, provider: AlertProvider) {
  try {
    const alert = await client.orm.public.AlertEvent.create({
      serviceId: payload.serviceId,
      provider,
      providerEventId: payload.eventId,
      payload: payload as any,
      processingStatus: 'pending',
      receivedAt: new Date().toISOString(),
    });
    return { duplicate: false as const, alert };
  } catch (error) {
    if (!isUniqueViolation(error)) {
      throw error;
    }
    const existing = await client.orm.public.AlertEvent.where({
      serviceId: payload.serviceId,
      provider,
      providerEventId: payload.eventId,
    }).first();

    if (!existing) {
      throw new AlertProcessingError(
        'INTERNAL',
        'Duplicate alert detected but record was not found',
        500,
      );
    }
    return { duplicate: true as const, alert: existing };
  }
}

async function finalizeAlert(
  client: DbClient,
  args: { alertId: number; companyId: number; provider: AlertProvider; payload: AlertWebhookPayload },
): Promise<AlertProcessResult> {
  try {
    let change: { service: { id: number; name: string; healthStatus: string; previous: string } } | undefined;
    let statusChange: { incident: { id: number; title: string; status: string } } | undefined;
    const result = await client.transaction(async (tx) => {
      const service = await tx.orm.public.Service.where({ id: args.payload.serviceId })
        .forNoKeyUpdate()
        .first();
      if (!service || service.companyId !== args.companyId) {
        throw new AlertProcessingError('SERVICE_NOT_FOUND', 'Service not found', 404);
      }

      const alert = await tx.orm.public.AlertEvent.where({ id: args.alertId }).forUpdate().first();
      if (!alert) {
        throw new AlertProcessingError('INTERNAL', 'Alert event missing during processing', 500);
      }

      if (alert.processingStatus === 'processed') {
        return {
          ok: true as const,
          duplicate: true,
          outcome: 'already_processed' as const,
          alertEventId: alert.id,
          incidentId: alert.incidentId,
          serviceId: service.id,
          companyId: service.companyId,
        };
      }

      const occurredAt = args.payload.occurredAt ?? new Date().toISOString();

      const before = await tx.orm.public.Incident.where(i => and(i.serviceId.eq(service.id), i.status.neq('resolved'))).first();
      const input = { alert, service, companyId: service.companyId, payload: args.payload, occurredAt };
      const processed = args.payload.eventType === 'recovery'
        ? await handleRecovery(tx, { ...input, evidenceOnly: args.provider === ALERTMANAGER_PROVIDER })
        : await handleFiring(tx, input);
      const current = await tx.orm.public.Service.where({ id: service.id }).first();
      if (current && current.healthStatus !== service.healthStatus) {
        change = { service: { id: service.id, name: service.name, healthStatus: current.healthStatus, previous: service.healthStatus } };
      }
      if (before) {
        const after = await tx.orm.public.Incident.where({ id: before.id }).first();
        if (after && after.status !== before.status) statusChange = { incident: { id: after.id, title: after.title, status: after.status } };
      }
      return processed;
    });
    if (change) await emitEvent(args.companyId, 'service.health_changed', { ...change, incidentId: result.incidentId });
    if (statusChange) await emitEvent(args.companyId, 'incident.status_changed', statusChange);
    return result;
  } catch (error) {
    if (error instanceof AlertProcessingError) {
      throw error;
    }
    // Mark failed outside the rolled-back transaction when possible.
    try {
      await client.orm.public.AlertEvent.where((alert) =>
        and(alert.id.eq(args.alertId), alert.processingStatus.neq('processed')),
      ).update({ processingStatus: 'failed' });
    } catch {
      // Avoid masking the original failure.
    }
    throw error;
  }
}

type Tx = Parameters<Parameters<DbClient['transaction']>[0]>[0];

async function handleFiring(
  tx: Tx,
  args: {
    alert: { id: number; provider?: string };
    service: { id: number; companyId: number; name: string };
    companyId: number;
    payload: AlertWebhookPayload;
    occurredAt: string;
  },
): Promise<AlertProcessResult> {
  let incident = await tx.orm.public.Incident.where((i) =>
    and(i.serviceId.eq(args.service.id), i.status.neq('resolved')),
  ).first();

  let outcome: AlertProcessResult['outcome'] = 'incident_updated';

  if (!incident) {
    try {
      incident = await tx.orm.public.Incident.create({
        companyId: args.companyId,
        serviceId: args.service.id,
        title: `${args.service.name}: ${truncate(args.payload.message, 120)}`,
        description: args.payload.message,
        severity: args.payload.severity,
        status: 'open',
        source: args.alert.provider ?? 'webhook',
        detectedAt: args.occurredAt,
      });
      outcome = 'incident_created';

      await tx.orm.public.IncidentEvent.create({
        incidentId: incident.id,
        eventType: 'created',
        message: `Incident opened from alert ${args.payload.eventId}: ${args.payload.message}`,
        occurredAt: args.occurredAt,
      });
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
      // Concurrent create for the same unresolved service — attach to the winner.
      incident = await tx.orm.public.Incident.where((i) =>
        and(i.serviceId.eq(args.service.id), i.status.neq('resolved')),
      ).first();
      if (!incident) {
        throw new AlertProcessingError(
          'INTERNAL',
          'Failed to locate grouped incident after concurrent create',
          500,
        );
      }
      outcome = 'incident_updated';
      await tx.orm.public.IncidentEvent.create({
        incidentId: incident.id,
        eventType: 'system',
        message: `Additional alert ${args.payload.eventId}: ${args.payload.message}`,
        occurredAt: args.occurredAt,
      });
    }
  } else {
    // Escalate severity if the new alert is worse (sev1 is highest).
    if (severityRank(args.payload.severity) < severityRank(incident.severity as IncidentSeverityValue)) {
      await tx.orm.public.Incident.where({ id: incident.id }).update({
        severity: args.payload.severity,
      });
    }
    if (incident.status === 'mitigated') {
      await tx.orm.public.Incident.where({ id: incident.id }).update({ status: 'open', mitigatedAt: null });
      await tx.orm.public.IncidentEvent.create({
        incidentId: incident.id,
        eventType: 'status_change',
        message: 'Status set to open after a new firing alert',
        occurredAt: args.occurredAt,
      });
    }
    await tx.orm.public.IncidentEvent.create({
      incidentId: incident.id,
      eventType: 'system',
      message: `Additional alert ${args.payload.eventId}: ${args.payload.message}`,
      occurredAt: args.occurredAt,
    });
  }

  await tx.orm.public.Service.where({ id: args.service.id }).update({
    healthStatus: healthFromSeverity(
      severityRank(args.payload.severity) < severityRank(incident.severity) ? args.payload.severity : incident.severity,
    ),
  });

  if (outcome === 'incident_created') {
    await initializeIncidentEscalation(tx, {
      incidentId: incident.id,
      companyId: args.companyId,
      serviceId: args.service.id,
      severity: args.payload.severity,
      occurredAt: args.occurredAt,
    });
  }

  await tx.orm.public.AlertEvent.where({ id: args.alert.id }).update({
    processingStatus: 'processed',
    incidentId: incident.id,
  });

  return {
    ok: true,
    duplicate: false,
    outcome,
    alertEventId: args.alert.id,
    incidentId: incident.id,
    serviceId: args.service.id,
    companyId: args.companyId,
  };
}

async function handleRecovery(
  tx: Tx,
  args: {
    evidenceOnly: boolean;
    alert: { id: number; provider?: string };
    service: { id: number; companyId: number };
    companyId: number;
    payload: AlertWebhookPayload;
    occurredAt: string;
  },
): Promise<AlertProcessResult> {
  const incident = await tx.orm.public.Incident.where((i) =>
    and(i.serviceId.eq(args.service.id), i.status.neq('resolved')),
  ).first();

  const blockingMonitor = args.evidenceOnly ? null : await tx.orm.public.Monitor.where((monitor) => and(
    monitor.serviceId.eq(args.service.id),
    monitor.companyId.eq(args.companyId),
    monitor.enabled.eq(true),
    monitor.status.in(['down', 'degraded']),
  )).first();
  const verifiedRecovery = !args.evidenceOnly && !blockingMonitor &&
    (!incident || !await hasActiveAlertmanagerSignal(tx, args.service.id, incident.id));
  if (verifiedRecovery) {
    await tx.orm.public.Service.where({ id: args.service.id }).update({ healthStatus: 'healthy' });
  }

  if (incident) {
    await tx.orm.public.IncidentEvent.create({
      incidentId: incident.id,
      eventType: 'system',
      message: `${args.evidenceOnly ? 'Alertmanager resolved alert' : 'Recovery alert'} ${args.payload.eventId}: ${args.payload.message}`,
      occurredAt: args.occurredAt,
    });

    // Move toward mitigated when still early in the workflow, but never auto-resolve in v1.
    if (
      verifiedRecovery && incident.source !== 'github' &&
      !AUTO_RESOLVE_ON_RECOVERY &&
      (incident.status === 'open' ||
        incident.status === 'acknowledged' ||
        incident.status === 'investigating')
    ) {
      await tx.orm.public.Incident.where({ id: incident.id }).update({
        status: 'mitigated',
        mitigatedAt: args.occurredAt,
      });
      await tx.orm.public.IncidentEvent.create({
        incidentId: incident.id,
        eventType: 'status_change',
        message: 'Status set to mitigated after recovery (manual resolve still required)',
        occurredAt: args.occurredAt,
      });
    }
  }

  await tx.orm.public.AlertEvent.where({ id: args.alert.id }).update({
    processingStatus: 'processed',
    incidentId: incident?.id ?? null,
  });

  return {
    ok: true,
    duplicate: false,
    outcome: 'recovery_recorded',
    alertEventId: args.alert.id,
    incidentId: incident?.id ?? null,
    serviceId: args.service.id,
    companyId: args.companyId,
  };
}

/** A native recovery is independent of any active Alertmanager condition. */
async function hasActiveAlertmanagerSignal(tx: Tx, serviceId: number, incidentId: number): Promise<boolean> {
  const incidentAlerts = await tx.orm.public.AlertEvent.where({
    serviceId, incidentId, provider: ALERTMANAGER_PROVIDER, processingStatus: 'processed',
  }).select('providerEventId').all();
  const resolutionIds = incidentAlerts
    .map((alert) => alert.providerEventId)
    .filter((eventId) => eventId.startsWith('firing:'))
    .map((eventId) => eventId.replace(/^firing:/, 'resolved:'));
  if (resolutionIds.length === 0) return false;

  // A resolution can arrive before its firing event and may have no incident attached.
  const resolutions = await tx.orm.public.AlertEvent.where((alert) => and(
    alert.serviceId.eq(serviceId), alert.provider.eq(ALERTMANAGER_PROVIDER),
    alert.processingStatus.eq('processed'), alert.providerEventId.in(resolutionIds),
  )).select('providerEventId').all();
  return resolutions.length < resolutionIds.length;
}

function healthFromSeverity(severity: IncidentSeverityValue): 'down' | 'degraded' {
  return severity === 'sev1' || severity === 'sev2' ? 'down' : 'degraded';
}

function severityRank(severity: IncidentSeverityValue): number {
  switch (severity) {
    case 'sev1':
      return 1;
    case 'sev2':
      return 2;
    case 'sev3':
      return 3;
    case 'sev4':
      return 4;
  }
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
