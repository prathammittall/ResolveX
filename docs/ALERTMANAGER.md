# Send Prometheus alerts to ResolveX

ResolveX accepts Alertmanager v4 webhook notifications at `POST /api/webhooks/alertmanager`. The receiver is optional. Existing ResolveX alerts and monitors continue to work without Alertmanager.

## Configure one receiver per service

1. Create a webhook key for the destination service using `POST /api/services/:id/webhook-keys` with a JSON body such as `{"name":"Alertmanager"}`. Save the returned token in a secret file readable by Alertmanager.
2. Set the `resolvex_service_id` label on each relevant Prometheus rule to the numeric ResolveX service ID as a string, such as `"42"`.
3. Add a child route and a receiver to your existing Alertmanager configuration. Replace the sample service ID, hostname, and secret path. Keep the token in the secret file and use HTTPS for the webhook URL.

```yaml
route:
  receiver: existing-default
  routes:
    - receiver: resolvex-service-42
      matchers:
        - resolvex_service_id="42"
      group_by: [resolvex_service_id, alertname]

receivers:
  - name: existing-default
  - name: resolvex-service-42
    webhook_configs:
      - url: https://resolvex.example.com/api/webhooks/alertmanager
        send_resolved: true
        http_config:
          authorization:
            credentials_file: /etc/alertmanager/secrets/resolvex-service-42
```

Validate the configuration with `amtool check-config` before reloading Alertmanager. Keep batches within 100 alerts and 64,000 JSON characters. Add grouping labels if needed to keep batches below those limits. Alertmanager's `max_alerts` caps a notification by omitting excess alerts.

## Alert handling

Each alert must carry the same service ID as the bearer key. ResolveX rejects an entire group if any member is malformed or targets a different service. Firing alerts open or update the service's unresolved incident. ResolveX uses the individual alert status when a group contains both firing and resolved members.

A resolved alert records evidence and adds a timeline entry when the service has an unresolved incident. Service health and incident status stay as they were. An Alertmanager resolution reports the end of one condition, while other conditions or monitors may still be failing. A native recovery alert can restore service health only after the open incident has no active Alertmanager alert and no enabled monitor is down or degraded. A new firing alert reopens a mitigated incident.

ResolveX deduplicates notifications by service, alert fingerprint, start time, and state. A retry or group repeat is safe. A recurrence with a new start time is a new event. Alert content comes from the alert name, summary, and description, so keep credentials out of those fields.

| Alertmanager severity | ResolveX severity |
| --- | --- |
| `critical`, `sev1` | SEV1 |
| `high`, `sev2` | SEV2 |
| `warning`, `sev3`, missing, or unrecognized | SEV3 |
| `info`, `sev4` | SEV4 |

[Alertmanager configuration reference](https://prometheus.io/docs/alerting/latest/configuration/)
