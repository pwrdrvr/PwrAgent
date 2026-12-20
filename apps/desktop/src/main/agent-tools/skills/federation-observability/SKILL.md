---
name: federation-observability
description: Use when checking app health, SQLite, renderer metrics or refresh traces, troubleshooting Federation or PWF3 traffic, bandwidth spikes, protocol versions, compression or resets, or enabling live OTLP charts in Aspire Dashboard or Grafana LGTM. Not when simply listing machines or delegating remote work.
---

# App health, refreshes and Federation traffic

PwrAgent exposes content-free Federation and PWF3 wire telemetry over MCP and
can enable a local OTLP/HTTP JSON exporter on a running instance with zero
restart. Never log or export prompt text, thread content, or credentials.

## 1. Immediate live inspection (no Docker or restart needed)

Call `get_federation_telemetry` first to diagnose traffic right away:

- `peers`: per-peer active protocol (`pwf3`, `legacy`, `relayed`, or
  `disconnected`), `protocolVersion`, `appVersion`, `zstdEnabled`,
  `pwf3Features`, `pwf3Profiles`, `uptimeMs`, `transfer` (wire bytes & frame
  totals), and `compression` (`wireBytesSent/Received`,
  `uncompressedBytesSent/Received`, `savedBytesSent/Received`).
- `recentTraffic60s.topTalkers`: rolling 60-second breakdown grouped by
  `peerId`, `protocol`, `direction`, `lane`, `frameType`, and `method`, sorted
  by `wireBytes` descending.
- `resetsAndRefusals`: `subResetsSent`, `subResetsReceived`,
  `subResetsByReason`, `refusalsTotal`, `refusalsByReason`.
- `otlpExporter`: whether OTLP export is currently active (`source`: `"env"`,
  `"runtime"`, or `"disabled"`), its `endpoint`, `intervalMs`, and batch counts.

Pass `peerId` to focus on one peer, `topTalkersLimit` (1-50) to bound rows, or
`includeCounters: false` for compact polling snapshots. If the operator wants a
quick chart without Docker, sample `get_federation_telemetry` a few times and
render Markdown tables or an SVG/HTML chart.

## 2. Turn on live OTLP charts without restarting PwrAgent

Start a local loopback OTLP collector, then call
`configure_federation_observability` on the running instance. Runtime MCP
enablement accepts **loopback URLs only** (`127.0.0.1`, `localhost`, `[::1]`)
and requires no PwrAgent restart.

### Option A: Aspire Dashboard (fastest lightweight live charts + logs)

```bash
docker run --rm -d --name pwragent-aspire \
  -p 127.0.0.1:18888:18888 -p 127.0.0.1:18889:18890 \
  -e DOTNET_DASHBOARD_UNSECURED_ALLOW_ANONYMOUS=true \
  mcr.microsoft.com/dotnet/aspire-dashboard:latest
```

Aspire uses container port `18890` for OTLP/HTTP and `18889` for OTLP/gRPC.

Then enable live export via MCP:

```json
{
  "otlpEnabled": true,
  "otlpEndpoint": "http://127.0.0.1:18889",
  "otlpIntervalMs": 5000,
  "flushNow": true
}
```

Open `http://127.0.0.1:18888` (Metrics -> `pwragent` and Structured Logs).

If `failedBatches` grows, run `docker port pwragent-aspire` and check that
`18890/tcp` maps to `127.0.0.1:18889`.

### Option B: Grafana LGTM (Prometheus + Loki + `mcp-grafana` queries)

```bash
docker run --rm -d --name pwragent-lgtm \
  -p 127.0.0.1:3000:3000 -p 127.0.0.1:4318:4318 \
  grafana/otel-lgtm:latest
```

Then enable live export via MCP:

```json
{
  "otlpEnabled": true,
  "otlpEndpoint": "http://127.0.0.1:4318",
  "otlpIntervalMs": 5000,
  "flushNow": true
}
```

Open `http://127.0.0.1:3000` (default login `admin` / `admin`, Explore ->
Prometheus / Loki) or query Prometheus/Loki directly if `mcp-grafana` is
configured.

## App health and traces

The same switch controls all three signals. For Aspire use the OTLP/HTTP base
http://127.0.0.1:18889 and view http://127.0.0.1:18888. For Grafana LGTM use
http://127.0.0.1:4318 and import docs/pwragent-grafana.json at http://127.0.0.1:3000.
Select the Prometheus data source. Inspect Tempo or Aspire traces for
`renderer.navigation` and follow nested IPC, navigation, owner and database work.
A remote call ends at the viewer's Federation span. The renderer start time comes
from preload and ends when main finishes dispatch.

- Compare `pwragent.operation.duration` count and latency by operation, trigger
  and result. Use `pwragent.refresh.rows` and `pwragent.refresh.bytes` for volume.
  SQLite busy durations include time spent executing the operation.
- Check `process.memory.usage`, `v8js.memory.heap.used` and
  `pwragent.event_loop.lag`. Delays over two seconds emit stall spans.
- Under `pwragent.renderer`, commits measure render start to layout effect.
  Paints count dirty frames and estimate latency to the next frame callback.
  Retained bytes estimate UTF-16 text and summary lengths from up to four
  entries per changed session plus 64 bytes per object. Nested details and
  attachments are excluded. Long tasks cover the whole window. Activity
  batches wait two seconds and coalesce while a prior IPC is outstanding.
- Read `resetsAndRefusals.refusalsByReason` for bounded router codes.
  Compare capability_denied, method_not_found, instance_shutting_down,
  target_unavailable and handler_failed. Use the local journal for peer and method.
  Historical records without a reason cannot distinguish these outcomes.

## 3. Exported OTLP metrics and useful queries

PwrAgent exports these bounded, content-free metrics to `/v1/metrics` and
session lifecycle / reset / refusal events to `/v1/logs`:

- `pwragent.federation.wire.bytes` (attributes: `protocol`, `direction`, `lane`, `frame.type`, `method`)
- `pwragent.federation.uncompressed.bytes` (same attributes; compare to wire bytes for zstd compression savings)
- `pwragent.federation.frames` (frame counts)
- `pwragent.federation.rpc.duration` (histogram in ms by `direction`, `method`)
- `pwragent.federation.rpc.errors` (by `direction`, `method`, `error.code`)
- `pwragent.federation.sub_resets` (by `direction`, `error.code`)
- `pwragent.federation.refusals` (by `surface`, `reason`)
- `pwragent.federation.connections.active` (gauge by `protocol`: `pwf3` or `legacy`)

PromQL top talkers (bytes/sec over 1 minute):

```promql
topk(10, sum by (direction, lane, frame_type, method) (rate(pwragent_federation_wire_bytes_total[1m])))
```

PromQL zstd wire savings ratio:

```promql
1 - (sum(rate(pwragent_federation_wire_bytes_total[1m])) / clamp_min(sum(rate(pwragent_federation_uncompressed_bytes_total[1m])), 1))
```

## 4. Inspecting current settings, startup env vars, and cleanup

- Call `configure_federation_observability` with `{}` to inspect current OTLP
  status, `otlpSource`, and startup environment variable names.
- Startup environment variables (for persistent or launch-time export):
  - `PWRAGENT_FEDERATION_OTLP_ENDPOINT` — loopback OTLP/HTTP base URL
  - `PWRAGENT_FEDERATION_OTLP_INTERVAL_MS` — export interval (`1000`-`300000`, default `15000`)
  - `PWRAGENT_FEDERATION_OTLP_ALLOW_REMOTE=1` — opt-in for non-loopback `https://` collectors at launch (never allowed via MCP)
- When finished troubleshooting, turn export back off so no background timers
  remain: call `configure_federation_observability` with `{"otlpEnabled": false}`
  and stop the local container (`docker stop pwragent-aspire` or
  `docker stop pwragent-lgtm`).
