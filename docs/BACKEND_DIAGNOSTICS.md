# Backend diagnostics in ResolveX

In **Monitors → New monitor**, choose your backend preset, enter the service base URL and apply it. Add the monitoring identity’s request headers, then click **Test**. The monitoring worker must be able to reach the route. An existing HTTP monitor can be upgraded by adding a **Service diagnostics** assertion and selecting the response format.

| Backend | What to point ResolveX at |
|---|---|
| Spring Boot | A selected Actuator health group. ResolveX reads sibling groups, build info and supported Actuator meters. |
| NestJS Terminus | An existing Terminus health route such as `/health`. ResolveX reads overall status and indicator status from `details`. |
| ASP.NET Core | A mapped Health Checks route. Plain text reports overall state. A JSON writer with `status` and `entries` also reports named checks. |
| Python, .NET, JS, PHP, Go | A route returning the ResolveX diagnostics format, suggested at `/health/diagnostics`. The route uses your application's actual dependency probes and runtime readings. |

## Diagnostics response

Serve this document as JSON with HTTP 200 for healthy results or 503 for unhealthy results. ResolveX still evaluates the JSON when HTTP is 200. Build, group and metric fields are optional. Set the top-level status from checks that matter for serving traffic. Include required dependencies under `components`, because any component that is not `up` fails the selected diagnostic check.

```json
{
  "schemaVersion": 1,
  "status": "down",
  "components": {
    "db": { "status": "down" },
    "redis": { "status": "up" }
  },
  "groups": { "liveness": "up", "readiness": "down" },
  "build": { "artifact": "orders", "version": "1.4.2", "commit": "ab8be22" },
  "metrics": {
    "process.memory.rss": 180355072,
    "process.cpu.usage": 0.64,
    "process.uptime": 2831,
    "disk.free": 8589934592,
    "db.pool.active": 8,
    "db.pool.capacity": 12,
    "db.pool.pending": 3
  }
}
```

Statuses are `up`, `down`, `degraded`, and `unknown`. Group statuses appear as context. Runtime limits are optional and apply to `process.cpu.usage` (fraction of CPU capacity, 0–1), `disk.free` (bytes), and `db.pool.pending` (count). Configure the limits in the monitor as CPU percent, free MiB, and waiting count. A missing reading for a configured limit fails the check. Additional supported measurements include RSS and runtime heap in bytes, uptime in seconds, runtime thread count, connection counts, and Go goroutines.

The monitor detail page shows the latest snapshot. Sustained failures open or update an incident with the component or runtime reason. Sustained recovery can mitigate the incident after the configured checks pass. Preserve existing application access controls and let the monitoring identity read only the endpoints it needs. Use short dependency timeouts and return states without exception messages or secrets. Operational metrics can be sampled or cached briefly to keep the endpoint inexpensive.

## Python with FastAPI

Pass a callable that checks your database using your existing client and a short deadline. The same payload works in Flask and Django.

```python
import shutil
import time
from fastapi.responses import JSONResponse

started_at = time.monotonic()

def install_diagnostics(app, database_healthy):
    @app.get("/health/diagnostics")
    async def diagnostics():
        try:
            ok = await database_healthy()
        except Exception:
            ok = False
        state = "up" if ok else "down"
        return JSONResponse({
            "schemaVersion": 1,
            "status": state,
            "components": {"db": {"status": state}},
            "metrics": {
                "process.uptime": time.monotonic() - started_at,
                "disk.free": shutil.disk_usage(".").free,
            },
        }, status_code=200 if ok else 503)
```

## C# with ASP.NET Core

This route reuses registered `IHealthCheck` implementations. Choose the **C# (.NET) · diagnostics** preset for this format.

```csharp
using Microsoft.Extensions.Diagnostics.HealthChecks;

static string State(HealthStatus status) => status switch
{
    HealthStatus.Healthy => "up",
    HealthStatus.Degraded => "degraded",
    _ => "down"
};

app.MapGet("/health/diagnostics", async (HealthCheckService checks, CancellationToken ct) =>
{
    var report = await checks.CheckHealthAsync(ct);
    var components = report.Entries.ToDictionary(
        pair => pair.Key, pair => new { status = State(pair.Value.Status) });
    return Results.Json(new {
        schemaVersion = 1,
        status = State(report.Status),
        components,
        metrics = new Dictionary<string, long> {
            ["process.memory.rss"] = Environment.WorkingSet,
            ["runtime.heap.used"] = GC.GetTotalMemory(false)
        }
    }, statusCode: report.Status == HealthStatus.Healthy ? 200 : 503);
}).RequireAuthorization();
```

Register the required dependency checks and configure the authorization policy for your monitoring identity. For the native preset, map `MapHealthChecks` and optionally add a JSON response writer that includes each report entry under `entries`, with enum values such as `Healthy`.

## JavaScript with Express

Pass your existing bounded database readiness function. Fastify and NestJS can serve the same response shape from their route or controller.

```js
export function installDiagnostics(app, databaseHealthy) {
  app.get('/health/diagnostics', async (_req, res) => {
    const ok = await Promise.resolve().then(databaseHealthy).catch(() => false);
    const status = ok ? 'up' : 'down';
    res.status(ok ? 200 : 503).json({
      schemaVersion: 1,
      status,
      components: { db: { status } },
      metrics: {
        'process.memory.rss': process.memoryUsage.rss(),
        'process.uptime': process.uptime(),
      },
    });
  });
}
```

## PHP with Laravel or Symfony

Register the handler below on your normal router. Pass a bounded readiness callable from your application. In Laravel return the body with `response()->json($body, $statusCode)`. In Symfony use `new JsonResponse($body, $statusCode)`.

```php
function diagnostics(callable $databaseHealthy): array {
    try {
        $ok = $databaseHealthy();
    } catch (Throwable $error) {
        $ok = false;
    }
    $status = $ok ? 'up' : 'down';
    $metrics = ['runtime.heap.used' => memory_get_usage()];
    $disk = disk_free_space(__DIR__);
    if ($disk !== false) {
        $metrics['disk.free'] = $disk;
    }
    return [$ok ? 200 : 503, [
        'schemaVersion' => 1,
        'status' => $status,
        'components' => ['db' => ['status' => $status]],
        'metrics' => $metrics,
    ]];
}
```

## Go with net/http

Supply a client readiness function that respects the context deadline, such as a SQL connection pool's `PingContext`. The handler also mounts in routers that accept `http.Handler`.

```go
import (
    "context"
    "encoding/json"
    "net/http"
    "runtime"
    "time"
)

func diagnostics(ping func(context.Context) error) http.HandlerFunc {
    return func(w http.ResponseWriter, r *http.Request) {
        ctx, cancel := context.WithTimeout(r.Context(), time.Second)
        defer cancel()
        status, code := "up", http.StatusOK
        if err := ping(ctx); err != nil {
            status, code = "down", http.StatusServiceUnavailable
        }
        var memory runtime.MemStats
        runtime.ReadMemStats(&memory)
        w.Header().Set("Content-Type", "application/json")
        w.WriteHeader(code)
        _ = json.NewEncoder(w).Encode(map[string]any{
            "schemaVersion": 1,
            "status": status,
            "components": map[string]any{"db": map[string]string{"status": status}},
            "metrics": map[string]any{
                "runtime.heap.used": memory.HeapAlloc,
                "runtime.goroutines": runtime.NumGoroutine(),
            },
        })
    }
}
```

Mount the handler at `/health/diagnostics` with your existing authorization middleware.

## Real request telemetry

The diagnostics response is a sample of service state. Keep sending request metrics and traces to the existing OTLP Collector for request volume, 5xx rate, latency percentiles and tracing. Configure instrumentation for your language and verify that its exported HTTP histogram and status labels match the [ResolveX monitoring guide](SERVICE_MONITORING.md). [OpenTelemetry language guides](https://opentelemetry.io/docs/languages/)
