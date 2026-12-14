# ResolveX service integrations

Reviewed 14 December 2026 on feature/service-observability. This review follows the service, repository, alert, incident and delivery paths. A configured deployment still needs the acceptance checks below.

## What a service owner sees

Open Services → select a service → GitHub Actions & security. This uses the explicit repository link. A repository URL in service metadata alone cannot authenticate a webhook. The summary shows up to 20 recent events per category across the linked repositories and refreshes every minute while visible. Activity pages through the webhook history. Actions queries GitHub directly. Open CVEs queries open Dependabot alerts, including GHSA-only advisories, affected packages, manifests and available fixes. An access error means coverage is unknown.

| Source | Evidence and decision | Where to investigate |
|---|---|---|
| GitHub Actions | Failed default-branch push, scheduled or manually dispatched workflows open or join SEV3. Timeouts, startup errors and action-required conclusions count. PR and feature-branch failures notify owners without opening incidents. Jobs and checks provide context. | Service → Workflows or Jobs & checks → GitHub run |
| Dependency scanning | The optional Trivy workflow fails on high or critical findings. A failed workflow can also indicate setup or runner problems. The integration does not parse Trivy logs. | Actions → scan run for Trivy. Open CVEs for Dependabot. |
| Dependabot and code scanning | Open high alerts create SEV3 and critical alerts SEV2. Other open alerts notify. Fixed or dismissed results add evidence to the matching active incident. | Service → Security, Alerts, incident timeline |
| Deployments | GitHub environments named prod or production trigger SEV2 on failure. A successful update promotes the version only for a matching service environment. Generic deployment webhooks record changes and do not independently page. | Service → Deployments, incident timeline |
| HTTP monitors and diagnostics | The worker checks configured thresholds, retries and maintenance. Failing checks open incidents. Healthy checks can mitigate monitor incidents subject to other evidence. | Service → Monitors, incident timeline, [diagnostics](BACKEND_DIAGNOSTICS.md) |
| OpenTelemetry and blackbox | Prometheus supplies the dashboard. Sustained probe failures and high 5xx rates require Alertmanager routing for incidents. Dashboard p95 warnings alone do not page. Traces open in the configured external viewer. | Service → Service telemetry, [monitoring](SERVICE_MONITORING.md) |
| Alertmanager and custom alerts | Service-scoped bearer keys authenticate incoming events. Alertmanager resolutions are evidence. Generic recovery can mitigate when no blocking monitor or active Alertmanager signal prevents it. | Service → Webhook keys, Alerts, [routing](ALERTMANAGER.md) |
| Incident response | One unresolved incident per service. New evidence can raise severity. Routing, escalation, linked tasks for eligible new incidents and notifications run through the existing incident engine. | Incidents → timeline and delivery history, service project, Notifications |
| Outbound integrations | Signed queued deliveries include github.failure, github.recovered and deployment.updated. Disabled destinations reject test and retry. The worker retries failed requests up to eight attempts. | Integrations → Webhooks → delivery history |

GitHub signals alone preserve runtime health. GitHub-origin incident titles are excluded from public status pages. Matching successes append recovery evidence. A responder confirms resolution because a service may have other active causes. GitHub failure handling honors maintenance windows and severity bypass rules. Stale or repeated terminal events are retained or deduplicated without re-opening the same incident. GitHub incident creation requires incoming events. Opening live history never imports old incidents.

## Deployment acceptance checks

1. Configure GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, a stable SECRETS_ENCRYPTION_KEY and a reachable HTTPS PUBLIC_API_URL. Connect GitHub under Integrations, link the repository to a service and choose Actions → Set up tracking and alerts. Verify the webhook deliveries in GitHub. Existing manual hooks should use the same event selection without duplicate subscriptions.
2. Verify that the connected account has Actions and security alert access. Merge the optional scanner setup PR if needed. Check a known advisory and compare its ID, package and patch against GitHub. Verify a denied request displays an error.
3. In a test repository, fail a default-branch workflow, redeliver it and then run it successfully. Expect one incident, a matching alert and a recovery timeline entry. Verify that a PR failure alone has no incident. Check the service health independently.
4. Set PROMETHEUS_URL, label metrics with the company and service IDs and install the route from Webhook keys. The bundled unconfigured receiver drops alerts. Mount each service key as a secret and verify a test firing and resolution from Alertmanager.
5. Keep the embedded worker enabled or run a dedicated worker. Configure SMTP for real email. Subscribe an outbound test destination to the desired events and verify delivery signatures, retry history and responder routing. Native Slack or Discord message formatting requires a compatible adapter.

## Remaining limitations

The review did not exercise production OAuth, third-party delivery or an authenticated browser session. The repository link targets one service. Missed GitHub webhook deliveries require replay. Outbound jobs are queued after incident commit, so a process crash between those steps can lose a notification. A transactional outbox and a reconciliation worker are the next reliability improvements. Severity increases on an existing incident do not automatically rebuild its escalation plan. The GitHub feed follows current repository links and can show history from before a relink.
