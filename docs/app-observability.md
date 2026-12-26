# App observability

Use configure_federation_observability with otlpEndpoint set to http://127.0.0.1:18889
(Aspire) or http://127.0.0.1:4318 (LGTM) and otlpEnabled true. Set otlpEnabled false
to stop collection. Operators use Settings → Troubleshooting → Telemetry export,
saved as `[observability]` in config.toml. Precedence is the agent's session choice,
then PWRAGENT_FEDERATION_OTLP_ENDPOINT (which locks the card), then the saved
setting, then off. A Settings change replaces an agent's choice. That choice survives
Federation restarts but not app quit. The tool reports the winner as `otlpSource`
(`runtime`, `env`, `settings` or `disabled`). This is local export to the operator's
own collector, not usage analytics or diagnostic sharing.
Keep the existing HTTP JSON transport and its loopback check, timeout and backoff.
One collector routes /v1/metrics, /v1/traces and /v1/logs via the minimal
OpenTelemetry JavaScript SDK (`@opentelemetry/sdk-metrics`, `@opentelemetry/sdk-trace`,
`@opentelemetry/sdk-logs`, `@opentelemetry/otlp-exporter-base`, and
`@opentelemetry/otlp-transformer`) with PwrAgent's own loopback-enforced fetch
transport (ignoring `OTEL_*` and proxy environment overrides) and no automatic
HTTP instrumentation or local trace file.
The private refusal journal remains independent of export.

Use service.name pwragent.desktop or pwragent.headless. Main exports renderer
measurements on its connection. Use process.memory.usage and v8js.memory.heap.used
in By, pwragent.event_loop.lag in ms and pwragent.event_loop.stalls for delays
over two seconds. pwragent.operation.duration is a cumulative ms histogram.
Its count includes failures. Bucket boundaries start at 0.001 ms (1 µs).
Quantiles interpolate within buckets. The separate Federation RPC histogram
keeps its original boundaries. Use `pwragent.refresh.rows` and
`pwragent.refresh.bytes` per operation and trigger. Nested layers each count
their JSON result, so adding the layers together overstates network volume.

## SQLite operation labels

| Operation | Measurement |
| --- | --- |
| `sqlite.begin` | Entry into the outer transaction callback |
| `sqlite.write.implicit` | Whole DML statement outside an explicit transaction, including autocommit |
| `sqlite.write` | DML statement within a transaction |
| `sqlite.commit` | Explicit transaction exit after the callback returns, including cleanup on failure |
| `sqlite.callback` | Elapsed callback time when the callback throws |
| `sqlite.rollback` | Driver cleanup after a throwing callback while the transaction is still open |
| `sqlite.checkpoint` | WAL checkpoint pragma |

A failed callback and a successful rollback are separate observations. SQLite
can also end the transaction itself before the driver attempts cleanup.
`result=busy` covers SQLite busy and locked errors. Duration includes execution
and any waiting. The driver exposes no separate lock timer. Iteration of
RETURNING includes caller time until exhaustion or early close. These are
operation counts, not a measure of durable writes. No telemetry queries or writes.

## Renderer and dashboard

Import [the dashboard](pwragent-grafana.json) with the LGTM Prometheus data
source. Service and process instance select `job` and `instance`. Every series
keeps its process identity. Renderer event counts and duration sums accumulate
across window closures. Live transcript, item and estimated byte gauges exclude
closed windows. Commit time runs from render start to layout effect. Paint
latency ends at the next frame callback. Long tasks cover the whole window.
Mean duration is the rate of elapsed milliseconds divided by the matching
event rate, and is undefined while idle.

For dashboards built against earlier snapshots, replace renderer suffixes
`commit_ms`, `paint_ms` and `long_task_ms` with `commit.duration`, `paint.duration`
and `long_task.duration` under `pwragent.renderer`. Prometheus adds
`_milliseconds_total`. Count gauges no longer have a misleading `_ratio`
suffix. The renderer IPC fields are unchanged.

## Attributes and sampling

Only fixed operation, trigger, result, process and error categories belong on
metrics. Each process sets `service.instance.id` to `<host>:<profile>:<run-id>`
(using the sanitized short hostname, active profile name, and an 8-hex-char
per-process random suffix, never the raw Federation `instanceId`) alongside
resource attributes `host.name`, `pwragent.profile`, `deployment.environment.name`,
`service.version`, `pwragent.build.*`, and `process.runtime.*` so multiple
profiles, machines, and restarts stay both isolated and identifiable in Aspire
and Grafana. Keep application identifiers on spans only. Never include arguments, SQL, paths,
titles, text, error messages or credentials. Local refusal records retain the
existing peer and method plus a bounded router code. Correlate sampled owner work
through async context. Keep slow operations (10 ms or longer), rollbacks, stalls and errors,
sample fast routine spans at 1/256 and bound pending spans to 512. Use metrics
for totals. Disabling the exporter removes sampling timers and the recording sink.

## Cost check

On Node 24.22.1 on the development Mac, warm `Pwf3OtlpExporter` construction
(including SDK `MeterProvider`, `TracerProvider`, `LoggerProvider`, and all 29
instruments) measured 42.6 microseconds median over 101 runs. Federation frame
recording measured 0.017 microseconds/frame with export disabled (zero SDK
construction) and 2.5 microseconds/frame (~400,000 frames/second) with export
enabled across 5 counters and 1 histogram per frame; full OTLP/HTTP JSON
metrics collection and serialization measured ~2 ms per flush. Disabled
sessions skip exporter construction.
