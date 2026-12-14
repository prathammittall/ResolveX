# Service health monitoring and integration

[Configure the stack](#enable-the-observability-stack) · [Connect Alertmanager](ALERTMANAGER.md)

## What ResolveX measures today

The service detail page calls `GET /api/services/:id/telemetry` with the existing service read permission. The server queries Prometheus with both tenant and service IDs. The response includes traffic, probe timings, sample ages, query errors, an assessment with reasons and an optional trace link. It refreshes every minute while enabled. Only the external trace backend can enforce trace access permissions. Configure it to require tenant-specific authorization.

The assessment is a snapshot. All returned probes failing with fresh data and complete queries shows down. Partial probe failures, high 5xx or slow p95 show degraded. Missing activity, stale samples and query errors can produce unknown. A successful probe alone can demonstrate reachability without any observed user traffic. Prometheus stores the history. Alertmanager sends sustained failures to the incident engine independently of whether the dashboard is open.

## Built-in HTTP monitors

ResolveX runs scheduled HTTP requests from its worker. A monitor can require an expected status, response text, a header or a JSON field. It can flag slow responses and retry a request before counting the check as failed. Consecutive check results drive state transitions. The worker saves the outcome, HTTP code, elapsed time, error text and final attempt number. The dashboard can derive synthetic availability and latency percentiles from stored checks. See the [monitor engine](../apps/server/src/services/monitoring/engine.ts) and the [HTTP client](../apps/server/src/lib/safe-http.ts).

That elapsed time covers the request and any redirects for an attempt. The worker performs network I/O, but history cannot tell an operator how much time was spent in DNS resolution, TCP connection, TLS negotiation or waiting for a response. It also has no denominator for real user requests. Three failed probes are evidence about those probes and their location.

## Signal selection and design goals

Pull a readiness endpoint, probe a representative user-facing operation, and accept independently collected request metrics. A backend can implement either integration using ordinary HTTPS and JSON. Services that already expose Prometheus or OpenTelemetry metrics can report through a collector or adapter. A service-local reporter can lose the ability to send updates during an outage, so a missed report becomes **stale**, with its last observation visible. External probes continue independently.

| Signal | Measurement | What to show |
|---|---|---|
| Network path | DNS result, TCP connection, TLS handshake for HTTPS, then time to first byte and total HTTP time | Probe region, measured phase times, first failing phase and error category, and last successful check |
| Readiness | Bounded checks of dependencies required to handle production traffic | Failing dependency aliases, readiness duration and age of the result |
| User journey | A safe read-only operation through the same hostname and gateway as users, with an assertion on the returned data | Expected and observed result, response time and explicit failure reason |
| Real requests | Per-window traffic volume, server errors, application timeouts and latency histogram from an SDK or gateway | Error numerator and denominator, p95 with sample count, time window and telemetry freshness |

A TCP connection tells us the listener responds. A valid TLS handshake tells us the secure connection can be established. A syntactically valid HTTP response tells us an HTTP server replied. A content assertion or safe test transaction provides evidence that a particular feature behaves as expected. TCP connection time and request timeouts cannot establish a packet-loss percentage. If a demonstration requires packet-loss data, measure it separately from an approved vantage point and distinguish it from HTTP failures.

Use the existing destination validation for network probes. Add phase timing to the actual request path where possible so the DNS resolution, connection and request describe the same attempt. Record skipped phases as absent, for example TLS on plain HTTP. Keep both the latest state and history. A probe from a second region can help distinguish regional reachability from a broad outage. For a private service, use an approved runner in the service network.

## Monitor presets

In ResolveX, open **Monitors → New monitor**, choose a preset, enter the service base URL and click **Apply preset**. Review the generated URL, add authentication headers if needed, and click **Test** before saving.

| Preset | Suggested endpoint | Passing response |
|---|---|---|
| Spring Boot Actuator readiness | `/actuator/health/readiness` | HTTP 200 and JSON `status: UP` |
| Spring Boot Actuator overall health | `/actuator/health` | HTTP 200 and JSON `status: UP` |
| NestJS Terminus | `/health` | Terminus reports `ok` and no component failures |
| ASP.NET Core | `/health/ready` | Health Checks reports `Healthy` and no component failures |
| Python, .NET, JavaScript, PHP or Go diagnostics | `/health/diagnostics` | Versioned diagnostics show healthy components and in-range configured metrics |
| Custom HTTP readiness | `/readyz` | HTTP 200, with optional body assertions |

These paths are editable. Each service must expose the chosen endpoint, and Spring Boot must enable readiness probes for its readiness group. The presets create ordinary HTTP monitors, so the same failure thresholds, incident workflow and recovery checks apply. Configure OTLP instrumentation and external probes independently when you also want real request metrics and network phase timings. See the [backend diagnostics guide](BACKEND_DIAGNOSTICS.md) for response formats and code examples.

## Pull integration available today

Configure a ResolveX HTTP monitor for `GET /resolvex/ready`, expect HTTP 200, and add a JSON equality assertion for `$.status` equal to `ready`. Require a short timeout. Keep this endpoint small. Return HTTP 503 when a critical dependency fails and expose only coarse dependency states. A separate process-only liveness check can report whether the application is running.

Express example. Mount the handler with the real dependency function supplied by the backend. The function must pass the abort signal to its client, or configure its own deadline if the client ignores that signal.

```js
export function registerResolveXReadiness(app, checkCriticalDependency) {
  app.get('/resolvex/ready', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      await checkCriticalDependency(AbortSignal.timeout(800));
      res.status(200).json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'unready' });
    }
  });
}
```

Use a cheap read with the same client and credentials as the application. For SQL this can be a bounded read-only query. Also configure a separate synthetic test of a meaningful response through the public gateway. A readiness endpoint alone can miss business logic defects and uneven failures across replicas.

## Push integration available today

An outside monitor, gateway or alerting pipeline can report an already-classified failure through `POST /api/webhooks/alerts`. Create a service webhook key in ResolveX and keep it in the reporter's secret store. Substitute your service ID below. Keep the event ID stable when retrying the same event. Use a different ID for a different event. The API returns 201 for a new alert and 200 for a processed duplicate. Send recovery from a reporter that has verified service-wide recovery, because the current recovery webhook directly updates service health.

```sh
curl --fail-with-body --max-time 5 \
  "$RESOLVEX_URL/api/webhooks/alerts" \
  -H "Authorization: Bearer $RESOLVEX_WEBHOOK_KEY" \
  -H 'Content-Type: application/json' \
  --data '{"serviceId":42,"eventId":"payments-2026-12-13T13:10Z-eu-west-firing","eventType":"firing","severity":"sev2","message":"EU probe failed three TCP connections in a row. Other probe locations are being checked."}'
```

Use this endpoint for incident signals. It does not accept arbitrary raw request metrics.

## Proposed metrics webhook contract

Add `POST /api/webhooks/service-health/v1` on **ResolveX**. The service, gateway or collector posts a completed aggregate window to it. Use HTTPS and a scoped, rotatable bearer credential. Validate that the caller owns the service ID. Register reporter identifiers per service, validate the window and bounds, and set a payload limit. Avoid URLs with query strings, request bodies, raw headers, customer IDs and stack traces.

```json
{
  "eventId": "gateway-eu:payments:2026-12-13T13:15:00Z",
  "serviceId": 42,
  "source": "gateway-eu",
  "windowStart": "2026-12-13T13:14:00Z",
  "windowEnd": "2026-12-13T13:15:00Z",
  "requests": 840,
  "failedRequests": 53,
  "latencyMs": {
    "bounds": [50, 100, 250, 500, 1000, 2500],
    "bucketCounts": [100, 200, 300, 130, 60, 40, 10]
  }
}
```

Count each request once at the chosen observation point. Define failure as a server-side 5xx, a service timeout or another documented service failure. Agree separately on treatment of retries and 429s. Use fixed, increasing histogram bounds and per-bucket counts with an overflow bucket. Bucket counts sum to requests, and failed requests are a subset of requests. Reject invalid data with 400, invalid credentials with 401, and mismatched scope with 403. Return 202 after durable acceptance and 200 on an identical retry. Return 409 for an event ID reused with different data. Retry 429, transient 5xx and connection failures with backoff and the same ID. Use the window end to recognize late data and the receive time to audit freshness. Keep late data for history without letting it overwrite a newer status. Select one authoritative measurement source per traffic path to avoid counting a gateway request again at a replica.

Python sender example for the **proposed** receiver. Call it from an exporter or periodic collector after closing a window. Keep retries outside request handling and reuse the same event object on retry.

```python
import json
import os
import urllib.request

def publish_health_window(window):
    url = os.environ["RESOLVEX_URL"].rstrip("/")
    key = os.environ["RESOLVEX_WEBHOOK_KEY"]
    request = urllib.request.Request(
        url + "/api/webhooks/service-health/v1",
        data=json.dumps(window).encode("utf-8"),
        headers={
            "Authorization": "Bearer " + key,
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=5) as response:
        return response.status
```

## Alternative demo settings for the proposed webhook

Start with a 30-second probe interval, three failed checks before opening an incident, and three successful service-wide checks before mitigation. Show a single-region error as suspected regional impact while another location is healthy. For one-minute telemetry windows, try a 5% failed-request rate with a minimum of 100 requests for three consecutive windows. Keep low-volume windows visible and mark missing telemetry stale after three missed windows. Use an agreed p95 objective and a recent baseline to describe latency changes. Keep latency-only deviations in a degraded state until the impact warrants incident escalation. These are demo settings. Production thresholds depend on traffic, acceptable detection delay and service objectives.

| Controlled demo | Expected timeline evidence |
|---|---|
| Stop the test service | Failed connection or timeout, probe location, consecutive count, deduplicated incident |
| Keep HTTP 200 and return the wrong JSON | TCP and HTTP succeeded, content assertion failed |
| Take the database out of a local demo | Process liveness stays up, readiness fails and shows dependency impact |
| Slow the normal route while readiness stays quick | Synthetic transaction slows, eligible real-traffic windows reveal p95 and sample size |
| Stop the metrics reporter | Last telemetry age increases and changes to stale, scheduled probes continue |
| Recover one of two required paths | Timeline shows partial recovery and retains the incident until service-wide verification |

## Recovery policy

An enabled monitor still down or degraded prevents a successful sibling from mitigating the incident. Only healthy checks count toward the recovery threshold. Monitor-only incidents move to mitigated when all enabled monitors are healthy. Mixed incidents with external alert evidence require separate confirmation. An Alertmanager resolution adds timeline evidence. Responders confirm final resolution.

References [Google SRE monitoring](https://sre.google/sre-book/monitoring-distributed-systems/) · [Prometheus Blackbox Exporter](https://github.com/prometheus/blackbox_exporter) · [OpenTelemetry HTTP metrics](https://opentelemetry.io/docs/specs/semconv/http/http-metrics/)

## Enable the observability stack

The optional Compose stack adds Prometheus, Blackbox Exporter, an OpenTelemetry Collector and Alertmanager. The API and worker use the internal Prometheus URL. The default Compose deployment continues to run scheduled HTTP monitors without these services.

1. Create a service in ResolveX and get its company ID and service ID. Replace the illustrative IDs `7` and `42` in the sample target files with the actual numeric IDs, keeping the quotes.
2. Set `RESOLVEX_OTLP_TOKEN` in the deployment `.env` to a random value from `openssl rand -hex 32`. Keep it separate from ResolveX webhook keys.
3. Copy `observability/targets/blackbox.example.yml` to `observability/targets/blackbox.yml` for external HTTP probes. Set the target to a stable, approved URL such as a public readiness or read-only user journey endpoint. The sample HTTP module uses GET, expects a 2xx response and leaves redirects disabled. The exporter performs a network request to each configured destination. Keep its endpoint private and restrict exporter egress to approved destinations in production. Use ResolveX HTTP monitor assertions when a response body check is required.
4. Copy `observability/targets/otlp.example.yml` to `observability/targets/otlp.yml` for request telemetry. The included Collector represents one service at one location. Give every other service or location its own authenticated OTLP listener and dedicated Prometheus scrape endpoint. Map each endpoint exactly once with the corresponding IDs and location. Prometheus attaches the deployment labels from the target file and prefers those labels over names supplied by metric producers.
5. Start the stack from the repository root, using both Compose files for later status and configuration commands.

```sh
docker compose -f docker-compose.yml -f docker-compose.observability.yml up -d --build
docker compose -f docker-compose.yml -f docker-compose.observability.yml ps
```

Probe and OTLP target files start empty and Prometheus discovers changes to them automatically. Provide a different `location` label and an `__probe_exporter` address for each remote probe location. The address must refer to an independently deployed Blackbox Exporter that Prometheus can reach privately. Each location reports its own result and HTTP phase timings. Use HTTPS for probes that should test TLS.

Prometheus, Alertmanager and Blackbox Exporter have no host port published. The authenticated OTLP HTTP receiver binds to host loopback on port 4318 for local onboarding. Use a protected private network and TLS for remote telemetry sources. Keep scrape endpoints and target files under operator control. For an existing Prometheus deployment, configure `PROMETHEUS_URL` and optionally `PROMETHEUS_TOKEN` on the API and worker directly. The external deployment must use the same trusted labels and metric names.

### Export HTTP server metrics

Enable the stable OpenTelemetry HTTP server instrumentation in the monitored app. Pick one server-side observation point for each request. A gateway and a backend can both count the same request. Configure cumulative, explicit-bucket histograms using seconds and ensure the instrument exports `http.server.request.duration` and the `http.response.status_code` attribute. Prometheus exposes it as `http_server_request_duration_seconds_bucket`, `http_server_request_duration_seconds_count` and `http_server_request_duration_seconds_sum`, with `http_response_status_code` for status. Use consistent bucket bounds across replicas and a unique `service.instance.id` for each replica. Export at least every 30 seconds and synchronize host clocks.

For an SDK running on the Compose host, configure these variables before starting it. The SDK appends `/v1/metrics` to the base URL.

```sh
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20${RESOLVEX_OTLP_TOKEN}"
export OTEL_METRIC_EXPORT_INTERVAL=30000
export OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=cumulative
```

For an application container, join the approved private ingress network and use the Collector's service hostname instead of loopback.

Open the service detail page after several scrape intervals. The traffic panel shows requests, 5xx responses and histogram-derived p95 latency over five minutes. Samples older than 90 seconds are stale. The dashboard thresholds are at least 5% 5xx on at least 100 requests in five minutes and p95 above 1,000 ms. Synthetic probe failures and real-request 5xx rates measure separate signals. An empty traffic panel can persist through the first few intervals while Prometheus collects enough cumulative samples.

### Route alerts to the service

The bundled rules fire when a probe fails for two minutes or when the five-minute 5xx rate is at least 5% on at least 100 requests for two minutes. Alertmanager starts with an empty receiver. To deliver firing and resolved signals, create a service webhook key in ResolveX and store its value in a file readable by the Alertmanager container. Update `observability/alertmanager.example.yml` with the actual IDs, copy it to `observability/alertmanager.yml`, and mount the key at the configured `credentials_file` path. Use a distinct route, receiver and key for each service. Unmatched alerts stay in Alertmanager. A local Compose override can add the secret file mount.

```yaml
services:
  alertmanager:
    volumes:
      - /absolute/path/to/service-42-key:/run/secrets/resolvex_service_42:ro
```

Keep key files outside the repository. Add that override as the final `-f` argument and restart the stack. The webhook accepts an Alertmanager group for one service per request. Leave `send_resolved: true` to forward resolution events. See [Alertmanager webhook behavior](ALERTMANAGER.md).

### Forward traces to an external backend

Set `RESOLVEX_TRACES_ENDPOINT` to the backend's HTTPS OTLP base URL and optionally set `RESOLVEX_TRACES_AUTHORIZATION` to the full header value, such as `Bearer <token>`. Add `-f docker-compose.observability-traces.yml` after the main monitoring override. The Collector forwards trace exports from the same authenticated receiver. For example, set `TRACE_URL_TEMPLATE=https://traces.example.com/services/{companyId}/{serviceId}` to link the service page to its trace view. Adjust the URL to your backend's supported filters. Enable the SDK's trace exporter only when a trace pipeline is configured.

### Validate configuration

```sh
docker compose -f docker-compose.yml -f docker-compose.observability.yml config --quiet
docker compose -f docker-compose.yml -f docker-compose.observability.yml run --rm \
  --entrypoint /bin/promtool prometheus check config /etc/prometheus/prometheus.yml
docker compose -f docker-compose.yml -f docker-compose.observability.yml run --rm \
  --entrypoint /bin/amtool alertmanager check-config /etc/alertmanager/alertmanager.yml
docker compose -f docker-compose.yml -f docker-compose.observability.yml run --rm \
  otel-collector validate --config=/etc/otelcol-contrib/config.yaml
```

## Spring Boot Actuator monitoring

Use a Spring Boot preset under **Monitors → New monitor**. For an existing Spring Boot monitor, edit it and replace the generic status assertion with **Spring Boot Actuator**. Use an HTTP GET URL ending in `/health` or `/health/<group>`. A custom management base path and port can be used. The same monitor credentials authorize the related read-only requests on that origin.

| Endpoint | How ResolveX uses it |
|---|---|
| Selected `/health` or health group | Reads aggregate status and nested component states. A failing selected group or a component explicitly reporting `DOWN` or `OUT_OF_SERVICE` fails the check. A 503 response can still provide dependency evidence. |
| Sibling `/health`, `/health/liveness`, `/health/readiness` | Shows context so responders can distinguish process health from traffic readiness. |
| `/info` | Reads build artifact, version, and commit ID when published. |
| `/metrics/{name}` | Shows selected JVM heap, GC, threads, process CPU and uptime, disk and HikariCP connection pool samples. Optional limits for CPU, free disk and DB waiting threads can fail a check. |

Apply the ResolveX database migration with `npm run db:migrate --workspace=server` before deploying the updated API and worker. The provided Docker Compose migration service applies it during startup.

On the Spring Boot side, a starting configuration is:

```properties
management.endpoints.web.exposure.include=health,info,metrics
management.endpoint.health.probes.enabled=true
management.endpoint.health.show-components=when-authorized
```

Grant the monitor identity read access using your Spring Security configuration. Configure the selected health group to include the dependencies you want it to check. If your management endpoint runs on a custom port, add that port to ResolveX’s `OUTBOUND_ALLOWED_PORTS`. ResolveX shows unavailable data for optional endpoints that the application does not expose. A runtime metric becomes required when a limit is configured for it. Recovery then requires a passing health check and in-range readings for all configured limits.

The monitor detail page shows the latest snapshot. Incident messages cite failing components or breached runtime limits and include build identifiers when available. Existing retries, failure and recovery thresholds, maintenance windows, and the service-wide recovery rules govern incident state. OpenTelemetry continues to supply production request rates, errors, latency and optional traces.

The worker reads a fixed set of endpoints and stores selected fields. Management endpoints such as `env`, `configprops`, `heapdump` and write operations are outside this integration.
