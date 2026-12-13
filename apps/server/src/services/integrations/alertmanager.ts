import { createHash } from 'node:crypto';
import { z } from 'zod';
import { MAX_ALERT_MESSAGE_LENGTH } from '../incident-engine/constants.js';
import { AlertProcessingError } from '../incident-engine/errors.js';
import {
  ALERTMANAGER_PROVIDER,
  processAlertBatch,
  type ProcessAlertInput,
} from '../incident-engine/process-alert.js';
import type { AlertProcessResult, AlertWebhookPayload, IncidentSeverityValue } from '../incident-engine/types.js';
import { parseJsonBody } from '../incident-engine/validation.js';

const timestamp = z.iso.datetime({ offset: true }).refine((value) => Number.isFinite(Date.parse(value)));
const alert = z.object({
  status: z.enum(['firing', 'resolved']),
  fingerprint: z.string().regex(/^[a-f0-9]{1,16}$/i),
  startsAt: timestamp,
  endsAt: timestamp.optional(),
  labels: z.object({
    resolvex_service_id: z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(z.number().max(2_147_483_647)),
    alertname: z.string().trim().min(1),
    severity: z.string().trim().toLowerCase().optional(),
  }),
  annotations: z.object({
    summary: z.string().trim().optional(),
    description: z.string().trim().optional(),
  }).optional(),
}).refine((value) => value.status !== 'resolved' || (
  value.endsAt !== undefined && Date.parse(value.endsAt) >= Date.parse(value.startsAt)
));

const envelope = z.object({
  version: z.literal('4'),
  alerts: z.array(alert).min(1).max(100),
});

const severityByLabel = new Map<string, IncidentSeverityValue>([
  ['sev1', 'sev1'], ['critical', 'sev1'],
  ['sev2', 'sev2'], ['high', 'sev2'],
  ['sev3', 'sev3'], ['warning', 'sev3'],
  ['sev4', 'sev4'], ['info', 'sev4'],
]);

export function parseAlertmanagerWebhook(rawBody: string): AlertWebhookPayload[] {
  const parsed = envelope.safeParse(parseJsonBody(rawBody));
  if (!parsed.success) {
    throw new AlertProcessingError('VALIDATION_ERROR', 'Invalid Alertmanager webhook payload', 400);
  }

  return parsed.data.alerts.map(({ status, fingerprint, startsAt, endsAt, labels, annotations }) => {
    // Alertmanager repeats a fingerprint across occurrences. A new startsAt identifies a new occurrence.
    const occurrenceId = createHash('sha256').update(JSON.stringify([fingerprint.toLowerCase(), startsAt])).digest('hex');
    const eventId = `${status}:${occurrenceId}`;
    const message = [labels.alertname, annotations?.summary, annotations?.description].filter(Boolean).join(' — ');
    return {
      eventId,
      serviceId: labels.resolvex_service_id,
      severity: severityByLabel.get(labels.severity ?? '') ?? 'sev3',
      message: message.slice(0, MAX_ALERT_MESSAGE_LENGTH).trim(),
      eventType: status === 'firing' ? 'firing' : 'recovery',
      occurredAt: status === 'firing' ? startsAt : endsAt,
    };
  });
}

export function processAlertmanagerWebhook(
  input: ProcessAlertInput,
  onResult?: (result: AlertProcessResult) => void,
): Promise<AlertProcessResult[]> {
  return processAlertBatch(input, { provider: ALERTMANAGER_PROVIDER, parse: parseAlertmanagerWebhook, onResult });
}
