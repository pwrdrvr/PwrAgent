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

- `localAppVersion` and `localBuild`: this instance's startup version and build
  diagnostics (`kind`: `"packaged"` or `"development"`, plus startup `commitSha`
  and optional `branch` or `detachedHead` for development builds, captured once
  at startup without local paths).
- `peers`: per-peer active protocol (`pwf3`, `legacy`, `relayed`, or
  `disconnected`), `protocolVersion`, `appVersion`, `build` (sanitized remote
  startup build identity when advertised), `zstdEnabled`, `pwf3Features`,
  `pwf3Profiles`, `pwf3Carrier` (`websocket` or `quic`), `pwf3Path` (QUIC path
  kind, RTT and path changes, without addresses), `uptimeMs`, `transfer` (wire bytes & frame totals), and
  `compression` (`wireBytesSent/Received`, `uncompressedBytesSent/Received`,
  `savedBytesSent/Received`).
- `recentTraffic60s.topTalkers`: rolling 60-second breakdown grouped by
  `peerId`, `protocol`, `direction`, `lane`, `frameType`, and `method`, sorted
  by `wireBytes` descending.
- `recentTraffic60s.navigation`: every legacy `backend.getNavigationQueryPage`
  RPC in the same window, not a trace sample. Groups carry `peer` (the opaque
  alias `peers[].otlpPeer` shows while OTLP export is on; otherwise pass
  `peerId` to attribute one peer), `role` (`outbound` sent, `inbound` served), `route`
  (`relay` when this gateway only forwarded it), `query` kind, `trigger` (the
  invalidating event or refresh caller, else the read reason), and `page`
  (`first` or `continuation`). Counts are `requests`, request and reply wire
  bytes, `rows`, reply shapes (`full`, `delta`, `emptyDelta`, `unchanged`,
  `rangeUnchanged`, `errors`), `duplicateRefreshes` (the same read, meaning
  query, cursor, page size, anchor, range and bases, after an answer that
  changed nothing or is still pending) and `staleRetries` (after an answer that
  did). It holds no identities, fingerprints or row content. PWF3
  links are not included.
- `resetsAndRefusals`: `subResetsSent`, `subResetsReceived`,
  `subResetsByReason`, `refusalsTotal`, `refusalsByReason`.
- `otlpExporter`: whether OTLP export is currently active (`source`: `"runtime"`
  for an agent's session choice, `"env"`, `"settings"` for the operator's saved
  Settings choice, or `"disabled"`), its `endpoint`, `intervalMs`, batch counts,
  `consecutiveFailures` (0 while the collector accepts exports), and after a
  failed export `lastErrorKind` (`"rejected"` with `lastErrorStatus`,
  `"timeout"`, or `"unreachable"`).

Pass `peerId` to focus on one peer, `topTalkersLimit` (1-50) to bound rows, or
`includeCounters: false` for compact polling snapshots. If the operator wants a
quick chart without Docker, sample `get_federation_telemetry` a few times and
render Markdown tables or an SVG/HTML chart.

## 2. Turn on live OTLP charts without restarting PwrAgent

Start a local loopback OTLP collector, then call
`configure_federation_observability` on the running instance. Runtime MCP
enablement accepts **loopback URLs only** (`127.0.0.1`, `localhost`, `[::1]`)
and requires no PwrAgent restart. It survives a Federation stop/start but not
an app quit. For export that persists, point the operator to Settings →
Troubleshooting → Telemetry export. Any change they save there replaces your
session choice.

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

Open `http://127.0.0.1:18888`. In Metrics, choose `pwragent.desktop` or
`pwragent.headless`. Use Structured Logs for Federation events.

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
Select the Prometheus data source, then **Service** and **Process instance**.
These map to Prometheus `job` and `instance`. Each process restart creates a
new instance. Use a rate window covering at least four export intervals.
For a slow page, inspect Tempo or Aspire traces for
`renderer.navigation` and follow nested IPC, navigation, owner and database work.
A remote call ends at the viewer's Federation span. The renderer start time comes
from preload and ends when main finishes dispatch.

- Compare `pwragent.operation.duration` count and latency by operation, trigger
  and result. Use `pwragent.refresh.rows` and `pwragent.refresh.bytes` for volume.
  A page can appear at several layers. Compare a single operation at a time.
  Use wire bytes for network cost. Refresh bytes measure JSON result size.
- Compare `sqlite.write.implicit` (whole statement including autocommit) with
  `sqlite.write` (inside a transaction) and `sqlite.commit` (explicit commit).
  A failed `sqlite.callback` followed by `sqlite.rollback` with result `ok`
  means cleanup succeeded. A busy duration includes execution. The driver
  does not expose isolated lock wait time.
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

### Renderer queries

The exporter sends cumulative event counts and duration sums in milliseconds.
For example, `pwragent.renderer.commit.duration` divided by
`pwragent.renderer.commits` gives a lifetime mean. To diagnose a recent
slowdown, divide rates over the same window. These PromQL queries keep
processes separate and leave gaps when there are no events.

```promql
rate(pwragent_renderer_commit_duration_milliseconds_total[1m])
  / (rate(pwragent_renderer_commits_total[1m]) > 0)
```

```promql
rate(pwragent_renderer_paint_duration_milliseconds_total[1m])
  / (rate(pwragent_renderer_paints_total[1m]) > 0)
```

```promql
rate(pwragent_renderer_long_task_duration_milliseconds_total[1m])
  / (rate(pwragent_renderer_long_tasks_total[1m]) > 0)
```

Compare `pwragent_renderer_items` and `pwragent_renderer_transcripts` with
`pwragent_renderer_retained_bytes`. These gauges sum live windows. Compare
their trend with RSS before attributing memory growth to transcripts.

## 3. Exported OTLP metrics and useful queries

PwrAgent exports these bounded, content-free metrics to `/v1/metrics` and
session lifecycle / reset / refusal events to `/v1/logs`:

- `pwragent.federation.wire.bytes` (attributes: `protocol`, `direction`, `lane`, `frame.type`)
- `pwragent.federation.uncompressed.bytes` (by `protocol`, `direction`, `lane`)
- `pwragent.federation.frames` (wire byte attributes plus `compressed`)
- `pwragent.federation.rpc.duration` (histogram in ms by `method`, `outcome`)
- `pwragent.federation.rpc.errors` (by `method`, `error.code`)
- `pwragent.federation.sub_resets` (by `direction`, `error.code`)
- `pwragent.federation.refusals` (by `surface`, `reason`)
- `pwragent.federation.connections.active` (gauge by `protocol`: `pwf3` or `legacy`)

For attribution, select one process instance and match `peers[].otlpPeer` in
`get_federation_telemetry` to the chart labels. The first 64 machines receive
opaque aliases for that process lifetime. Additional peers share `other`.

Build diagnostics in OTLP stay strictly low-cardinality and privacy-bounded:

- Exported resource attributes on `/v1/metrics`, `/v1/logs`, and `/v1/traces`
  carry local startup identity: `service.name`, `service.instance.id`
  (`<host>:<profile>:<8-hex-run-id>` so multiple profiles, machines, and
  restarts stay separate and identifiable), `host.name`, `pwragent.profile`,
  `deployment.environment.name` (`development` or `production`),
  `process.runtime.*`, `service.version`, `pwragent.build.kind`
  (`packaged` or `development`), and for development builds
  `pwragent.build.commit` and `pwragent.build.detached_head`.
- Connection lifecycle log events (`federation.pwf3.session.*`,
  `federation.legacy.session.*`, and `federation.peer.identity`) carry the
  opaque `peer` alias alongside `peer.version`, `peer.build.kind`,
  `peer.build.commit`, and `peer.build.detached_head`.
- Local paths, branch names, raw peer IDs, and per-frame build labels are never
  exported to OTLP. Use `get_federation_telemetry` or local diagnostics when
  you need sanitized development branch names.

- `pwragent.federation.peer.wire.bytes` and `pwragent.federation.peer.frames`
  break down the existing totals by physical `peer`, `protocol` and `direction`.
  Adding them to the original totals would double count traffic.
- `pwragent.federation.requests` and sampled `federation.request` spans cover
  inbound routed envelopes. Compare `peer` (the link), `origin` (the verified
  viewer), `owner` (destination), `method`, `mode` and `route`. A relay records
  forwarding, while the owner records handling. Refused requests have unknown
  origin and owner. Native frames outside this router have link counters only.
  For navigation bursts, group sampled request spans by `navigation.query`
  and `navigation.trigger` (event or read reason). Owner responses also show
  `navigation.reply` (full, delta or unchanged) and `navigation.metadata`
  (inline, reused or none). These labels do not split the request counters.
- On the viewer, group `pwragent.operator.queue.operations` and
  `pwragent.operator.queue.scopes` by `owner`, `operation` and `mode`.
  Each shared `refresh` counts once per affected owner. Scopes count distinct
  mounted backend/thread pairs. Window-wide reads have zero explicit scopes.
  Compare `list` and `listPending` RPCs with their attempted scope totals.
  `complete` confirms a batch, `fallback` indicates a plain reply to a batch,
  and `split` indicates a request to divide the batch into smaller reads.

PromQL top talkers (bytes/sec over 1 minute):

```promql
topk(10, sum by (job, instance, direction, lane, frame_type) (rate(pwragent_federation_wire_bytes_total[1m])))
```

PromQL zstd wire savings ratio:

```promql
1 - sum by (job, instance) (rate(pwragent_federation_wire_bytes_total[1m]))
  / (sum by (job, instance) (rate(pwragent_federation_uncompressed_bytes_total[1m])) > 0)
```

## 4. Inspecting current settings, startup env vars, and cleanup

- Call `configure_federation_observability` with `{}` to inspect current OTLP
  status, `otlpSource`, and startup environment variable names.
- Persistent export: the operator's Settings → Troubleshooting → Telemetry
  export card, saved as `[observability]` in the profile's `config.toml`.
- Startup environment variables (launch-time export; they override and lock the
  Settings card):
  - `PWRAGENT_FEDERATION_OTLP_ENDPOINT` — loopback OTLP/HTTP base URL
  - `PWRAGENT_FEDERATION_OTLP_INTERVAL_MS` — export interval (`1000`-`300000`, default `15000`)
  - `PWRAGENT_FEDERATION_OTLP_ALLOW_REMOTE=1` — opt-in for non-loopback `https://` collectors at launch (never allowed via MCP)
- When finished troubleshooting, turn export back off so no background timers
  remain: call `configure_federation_observability` with `{"otlpEnabled": false}`
  and stop the local container (`docker stop pwragent-aspire` or
  `docker stop pwragent-lgtm`).
