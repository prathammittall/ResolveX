# Service health monitoring and integration

## What ResolveX measures today

ResolveX runs scheduled HTTP requests from its worker. A monitor can require an expected status, response text, a header or a JSON field. It can flag slow responses and retry a request before counting the check as failed. Consecutive check results drive state transitions. The worker saves the outcome, HTTP code, elapsed time, error text and final attempt number. The dashboard can derive synthetic availability and latency percentiles from stored checks. See the [monitor engine](../apps/server/src/services/monitoring/engine.ts) and the [HTTP client](../apps/server/src/lib/safe-http.ts).

That elapsed time covers the request and any redirects for an attempt. The worker performs network I/O, but history cannot tell an operator how much time was spent in DNS resolution, TCP connection, TLS negotiation or waiting for a response. It also has no denominator for real user requests. Three failed probes are evidence about those probes and their location.

## Proposed design

Pull a readiness endpoint, probe a representative user-facing operation, and accept independently collected request metrics. A backend can implement either integration using ordinary HTTPS and JSON. Services that already expose Prometheus or OpenTelemetry metrics can report through a collector or adapter. A service-local reporter can lose the ability to send updates during an outage, so a missed report becomes **stale**, with its last observation visible. External probes continue independently.

| Signal | Measurement | What to show |
|---|---|---|
| Network path | DNS result, TCP connection, TLS handshake for HTTPS, then time to first byte and total HTTP time | Probe region, measured phase times, first failing phase and error category, and last successful check |
| Readiness | Bounded checks of dependencies required to handle production traffic | Failing dependency aliases, readiness duration and age of the result |
| User journey | A safe read-only operation through the same hostname and gateway as users, with an assertion on the returned data | Expected and observed result, response time and explicit failure reason |
| Real requests | Per-window traffic volume, server errors, application timeouts and latency histogram from an SDK or gateway | Error numerator and denominator, p95 with sample count, time window and telemetry freshness |

A TCP connection tells us the listener responds. A valid TLS handshake tells us the secure connection can be established. A syntactically valid HTTP response tells us an HTTP server replied. A content assertion or safe test transaction provides evidence that a particular feature behaves as expected. TCP connection time and request timeouts cannot establish a packet-loss percentage. If a demonstration requires packet-loss data, measure it separately from an approved vantage point and distinguish it from HTTP failures.

Use the existing destination validation for network probes. Add phase timing to the actual request path where possible so the DNS resolution, connection and request describe the same attempt. Record skipped phases as absent, for example TLS on plain HTTP. Keep both the latest state and history. A probe from a second region can help distinguish regional reachability from a broad outage. For a private service, use an approved runner in the service network.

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

## Initial decision rules and demo

Start with a 30-second probe interval, three failed checks before opening an incident, and three successful service-wide checks before mitigation. Show a single-region error as suspected regional impact while another location is healthy. For one-minute telemetry windows, try a 5% failed-request rate with a minimum of 100 requests for three consecutive windows. Keep low-volume windows visible and mark missing telemetry stale after three missed windows. Use an agreed p95 objective and a recent baseline to describe latency changes. Keep latency-only deviations in a degraded state until the impact warrants incident escalation. These are demo settings. Production thresholds depend on traffic, acceptable detection delay and service objectives.

| Controlled demo | Expected timeline evidence |
|---|---|
| Stop the test service | Failed connection or timeout, probe location, consecutive count, deduplicated incident |
| Keep HTTP 200 and return the wrong JSON | TCP and HTTP succeeded, content assertion failed |
| Take the database out of a local demo | Process liveness stays up, readiness fails and shows dependency impact |
| Slow the normal route while readiness stays quick | Synthetic transaction slows, eligible real-traffic windows reveal p95 and sample size |
| Stop the metrics reporter | Last telemetry age increases and changes to stale, scheduled probes continue |
| Recover one of two required paths | Timeline shows partial recovery and retains the incident until service-wide verification |

## Implementation order

1. Fix aggregate recovery and make manual and scheduled checks share a lease. Verify overlapping monitors cannot clear an active failure independently.
2. Write phase evidence and a separate error category into check history. Record threshold and source in incident events. Keep check failure rates separate from real-request failure rates in the UI.
3. Add the versioned metrics receiver, rate limits and replay handling, then dashboards for freshness, traffic, error rate and latency. Verify low-volume, missing and late windows.
4. Add a second probe vantage point, a controlled demonstration with representative failure cases, and checks for worker queue health. Report detection and recovery delays observed during that demonstration.

References [Google SRE monitoring](https://sre.google/sre-book/monitoring-distributed-systems/) · [Prometheus Blackbox Exporter](https://github.com/prometheus/blackbox_exporter) · [OpenTelemetry HTTP metrics](https://opentelemetry.io/docs/specs/semconv/http/http-metrics/)
