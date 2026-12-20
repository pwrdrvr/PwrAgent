# App observability

Use configure_federation_observability with otlpEndpoint set to http://127.0.0.1:18889
(Aspire) or http://127.0.0.1:4318 (LGTM) and otlpEnabled true. Set otlpEnabled false
to stop collection. PWRAGENT_FEDERATION_OTLP_ENDPOINT supplies the startup default.
Keep the existing HTTP JSON transport and its loopback check, timeout and backoff.
One collector routes /v1/metrics, /v1/traces and /v1/logs. No SDK or local trace file.
The private refusal journal remains independent of export.

Use service.name pwragent.desktop or pwragent.headless. Main exports renderer
measurements on its connection. Use process.memory.usage and v8js.memory.heap.used
in By, pwragent.event_loop.lag in ms and pwragent.event_loop.stalls for delays
over two seconds. pwragent.operation.duration is a cumulative ms histogram.
Its count covers calls including failures. SQLite operations separate begin,
commit, rollback, checkpoint and busy failures. Busy elapsed time includes
execution because better-sqlite3 exposes no separate lock timer. A wrapped
transaction times entry and exit around the callback. Implicit writes include
statement time. No telemetry queries or writes. Refreshes report rows and bytes.
Renderer measurements cover commits, paint latency, long tasks and retained data.

Only fixed operation, trigger, result, process and error categories belong on
metrics. A random service.instance.id resource attribute distinguishes process
lifetimes. Keep application identifiers on spans only. Never include arguments, SQL, paths,
titles, text, error messages or credentials. Local refusal records retain the
existing peer and method plus a bounded router code. Correlate sampled owner work
through async context. Keep slow operations (10 ms or longer), stalls and errors,
sample fast routine spans at 1/256 and bound pending spans to 512. Use metrics
for totals. Disabling the exporter removes sampling timers and the recording sink.

## Cost check

On Node 24.22.1 on the development Mac, bundling the exporter alone with esbuild
(minified Node target, logger stubbed identically) grew from 11,730 to 13,083
bytes. Median warm module evaluation plus exporter construction over 301 runs
went from 39 to 45 microseconds. This isolates the transport change and does
not measure whole Electron startup. Disabled sessions skip exporter construction.
