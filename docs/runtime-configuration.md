# Desktop Runtime Configuration

Read this before changing desktop configuration, profiles, runtime storage, development environment variables, onboarding, secrets, update simulations, or profiling builds.

- Store all desktop configuration and state under `~/.pwragent/`.
- This directory is the **PwrAgent root**.
- For isolated E2E or development work, override the root with `PWRAGENT_HOME=/path/to/root`.
- Select a named profile with `PWRAGENT_PROFILE=<name>`.
- If the variable is not set, use the `default` profile.
- Store profile settings in `~/.pwragent/profiles/<name>/config.toml`.
- Store profile state in `~/.pwragent/profiles/<name>/state/state.db`.
- Before an incompatible TOML shape change, read [config-file-evolution.md](config-file-evolution.md).
- Apply all of these configuration evolution rules:
  - Read fallback.
  - Lazy conversion.
  - Legacy comment.
  - Dual write.
- Do not use `PWRAGNT_STATE_ROOT` or `PWRAGNT_CONFIG_PATH`.
- The application does not read those removed variables.
- Instances running the same PwrAgent version can share one profile database.
- Do not add a lock file for this database.

`PWRAGENT_HOME` selects PwrAgent state. Codex keeps its own home and thread
inventory. The unpackaged Electron app skips automatic checkout hibernation,
including when the profile enables hibernation. For development checks that
exercise hibernation, use a disposable Codex inventory and run **Sweep now** in
Worktrees or review the checkouts in **Thread Maintenance**. A **Sweep now**
request received during an automatic sweep runs after it finishes.

### Sharing a profile across versions

Quit every instance using a profile before opening it with a different
PwrAgent version. Use separate profiles to run versions side by side. An older
version's ability to open a profile after a downgrade covers sequential use.

SQLite WAL coordinates database access. It does not make different versions
follow the same dispatch protocol. For example, v1.4.12 can submit a queued
automation run before persisting that it started. A newer instance can recover
that row while the acknowledgement is still missing. The provider lease
serializes submissions, but a later lease transfer cannot tell whether the
old provider call already performed work. See [Automation Scheduling](automation-scheduling.md#run-history).

### Provider context configuration

New-thread defaults use `[[models.model_provider_defaults]]`. `provider` is
the provider-picker identity: `codex` for OpenAI,
`codex-provider:<id>` for a registered Codex endpoint, or another backend id.
Models remain qualified (`@<id>/<model>`) and execution still uses Codex.
Each row has independent model, per-model reasoning, and access preferences.

Older `[[models.provider_defaults]]` rows are read as a fallback when the
canonical key is absent or malformed: qualified models and
their reasoning memories belong to their endpoint; unqualified memories stay
with OpenAI. Legacy access applies to the represented providers, while explicit
endpoint rows take precedence. Reading does not rewrite the file. The next
defaults save writes the separated canonical rows through the path-based
editor and preserves unrelated keys and comments. If a recognized legacy
array exists, the writer keeps a backend-only projection with a
`pwragent-legacy-settings` marker for clients through 1.4.10. Its Codex row
prefers OpenAI's explicit model, otherwise the previously selected endpoint's
model; its reasoning map retains the qualified memories. That projection is
lossy because older clients have only one Codex access/model default. New
files use only the canonical key. Current clients prefer it over legacy edits.

Launchpad snapshots likewise separate `providerSettings` by picker identity.
An older `codex` bucket is split by its qualified model ids on read. The
existing state normalization persists converted sticky defaults once; directory
drafts persist the projection on their next save. `codexModelProviderId` retains
the endpoint when its selected model is unset. Existing-thread migrations are
also keyed by provider identity and only apply within that provider.

Codex model providers use independent App Server processes and private runtime
catalogs. Runtime preparation uses the same bounded, authenticated `/models`
discovery as the picker; it does not require a saved connection test. Fresh
serving limits supersede saved context observations. Saved verified tool
capabilities remain separate from discovery.

`meta.n_ctx` is llama-server's active slot limit and takes precedence over
`context_window` and `context_length`. `meta.n_ctx_train` is training capacity
and never supplies an execution limit. Invalid values are ignored individually;
accepted limits are integer token counts from 1,024 through 2,000,000.

The optional provider `contextWindowCap` is stored as `context_window_cap` on
its existing `models.codex.providers` row. This is additive; no legacy shape is
replaced. A cap never raises a discovered limit. Loopback, local, and Bonsai
providers default to 65,536 tokens. Remote providers use discovered limits,
falling back to the former 272,000-token unknown-model budget. Bonsai's adapter
still has a 65,536-token ceiling. Execution budgets never overwrite the saved
upstream metadata.

Each private catalog sets the effective context as both `context_window` and
`max_context_window`, with a 75% auto-compaction threshold. Process overrides
take precedence over inherited Codex context settings: the context override is
the largest model budget, clamped by Codex to each model's catalog maximum;
the compaction override is 75% of the smallest budget. This conservative
provider-wide threshold also covers model switches within one process. A
65,536-token local budget therefore compacts at 49,152 tokens. No generated
context setting is installed on the primary process or another provider, and
the local stream idle timeout remains 15 minutes.

### PwrAgent auto-compaction

By default, a `[[models.auto_compaction]]` rule uses only its context budget
and percentage. Registering a dependency wait, completing a turn, or nearing
prompt-cache expiry cannot lower that threshold. A provider may also manage
its own context independently.

Two optional rule fields enable earlier compaction independently.

- `pre_sleep_min_tokens` sets a token minimum for compaction when a thread
  enters a dependency wait. It has no default.
- `idle_before_cache_expiry = true` enables a warm-cache timer. Only this
  timer uses `idle_min_tokens`. Setting the timer does not opt into waits.

Older versions copied the Gemini default's five-minute TTL, two-minute lead,
and 150,000-token minimum into Antigravity `gemini-*` overrides on save.
PwrAgent treats this exact combination as inherited. To explicitly enable
that timer, omit the TTL and let PwrAgent infer it from Gemini.

### Network proxy

`[network.proxy]` in `config.toml` (Settings → Network & Proxy) sets the
outbound proxy for every process PwrAgent starts from the shared host spawn
environment: Codex, Claude, ACP agents, local MCP servers, terminals and setup
commands. The shared module is
[`packages/shared/src/network-proxy.ts`](../packages/shared/src/network-proxy.ts).

- `mode = "system"` (default) passes the login shell's proxy variables through.
  `"manual"` replaces them with `http_proxy`, `https_proxy` and `all_proxy`.
  `"none"` removes them.
- Whenever a proxy remains, `localhost`, `127.0.0.1` and `::1` lead `NO_PROXY`.
  PwrAgent's MCP gateway, IPC endpoint and same-machine Federation peers
  listen on loopback, so they are never proxied. Do not remove this merge.
- Variables are set in both casings, except on Windows, where names are
  case-insensitive and only the uppercase name is set.
- A URL keeps at most a user name. Its password is a secret
  (`networkHttpProxyPassword`, `networkHttpsProxyPassword`,
  `networkAllProxyPassword`) and is joined in only when the child environment
  is built. The writer refuses a URL that carries a password.
- The main logger, Codex and ACP stderr previews and Claude error messages
  pass through `redactUrlCredentials`.
- Running processes keep the environment they started with. The settings
  apply to processes started after a save.

The table is additive: no older shape exists, so there is no legacy key.

### Federation OTLP telemetry (opt-in)

The Federation switch controls app, renderer, SQLite and wire telemetry.
It exports content-free metrics, traces and session lifecycle logs to a local OpenTelemetry OTLP/HTTP JSON collector
(such as Aspire Dashboard, Grafana LGTM, or Jaeger v2) using Node's built-in
`fetch`. Export is disabled by default with zero timers or network overhead.

- `PWRAGENT_FEDERATION_OTLP_ENDPOINT` — Base OTLP/HTTP URL (for example
  `http://127.0.0.1:4318` or `http://127.0.0.1:18889`). Requests are sent to
  `<endpoint>/v1/metrics`, `<endpoint>/v1/traces` and `<endpoint>/v1/logs` with a short timeout and
  silent exponential backoff when the collector is offline. Embedded URL
  credentials, query strings, and fragments are rejected.
- `PWRAGENT_FEDERATION_OTLP_INTERVAL_MS` — Optional export interval in
  milliseconds (default `15000`, clamped to `1000`–`300000`).
- `PWRAGENT_FEDERATION_OTLP_ALLOW_REMOTE=1` — By default only loopback hosts
  (`localhost`, `127.0.0.1`, `::1`) are accepted. Set to `1` to allow a
  non-loopback `https://` collector endpoint.
- Runtime toggling via MCP: agents can inspect current settings or enable/disable
  loopback-only OTLP export on a running instance without restarting via
  `configure_federation_observability` (and read live wire telemetry via
  `get_federation_telemetry`). Runtime MCP configuration never allows remote
  non-loopback endpoints.
- Saved setting: Settings → Troubleshooting → Telemetry export writes the
  profile's `config.toml`:

  ```toml
  [observability]
  otlp_enabled = true
  otlp_endpoint = "http://127.0.0.1:4318"
  otlp_interval_ms = 15000
  ```

  Saved endpoints must be loopback; `PWRAGENT_FEDERATION_OTLP_ALLOW_REMOTE`
  does not apply to them. Turning export off removes `otlp_enabled` and keeps
  the collector for the next switch-on; the default interval removes
  `otlp_interval_ms`. A saved non-loopback collector is ignored, and the card
  says why. Changes apply immediately, without a restart.
- Precedence: an agent's session choice, then the environment variables (which
  lock the Settings card), then the saved setting, then off. Saving in Settings
  ends the agent's session choice. That choice survives a Federation stop/start
  but not an app quit. The table is additive: no older shape exists, so there is
  no legacy key.

### Dev-only env vars

These variables are for development only.

- A build is packaged when `app.isPackaged === true`.
- Production operators must not set these variables.
- A packaged build ignores each variable.
- If a packaged build finds one, startup writes a `mainLog.error` entry.
- The packaged build then treats the variable as unset.

`PWRAGENT_PROFILE_AUTO_CREATE=1`

- Skip the onboarding prompt when a named profile does not exist.
- Use this variable for E2E fixtures and replay harnesses that need a profile directory.
- Production launches must use the onboarding wizard.
- The wizard prevents an unrequested mapping to a Codex authentication profile.
- Issue #524 explains this requirement.

`PWRAGENT_DEV_DISABLE_SECRET_STORAGE=1`

- Skip all `safeStorage` operations.
- The wizard silently discards secrets that the operator enters.
- Secret pills on the Settings screen report `unavailable`.
- Use this workaround only for unsigned development builds on macOS.
- Those builds can show a `Keychain Not Found` dialog because they have no stable signing identity.
- Signed release builds do not have this problem.
- After development, enter the secrets again in **Settings → Models** on a signed build.

`PWRAGENT_E2E_EPHEMERAL_SECRET_STORAGE=1`

- E2E-only (`PWRAGENT_E2E=1`, unpackaged builds only): back desktop secret storage with a process-ephemeral in-memory AES-256-GCM cipher instead of OS `safeStorage` (never written to disk).
- Lets unsigned Electron E2E specs exercise encrypted production paths such as shipping PWF3 Federation without triggering macOS Keychain prompts or bundling a file-key encryptor into desktop.
- Packaged builds refuse, log, and unset this variable at startup.

`PWRAGENT_DEV_SQLITE_WRITE_METRICS=1`

- Count committed WAL frames and bytes, prepared DML attempts, and the logical
  write counters used by test budgets.
- Use `PWRAGENT_DEV_SQLITE_WRITE_METRICS=0` to opt out of desktop E2E collection.
- `StateDb.open` installs the metrics wrapper after schema setup.
- Set `PWRAGENT_DEV_SQLITE_WRITE_METRICS_FILE=<path>` to select an output file.
- The metrics file gets one JSON line of totals for each source.
- Read "Sqlite Write-Volume Instrumentation" in [apps/desktop/docs/sqlite-write-volume.md](../apps/desktop/docs/sqlite-write-volume.md#sqlite-write-volume-instrumentation).

`PWRAGENT_DEV_REACT_DEVTOOLS=1`

- Load the standalone React DevTools backend as the renderer's first `<head>` script.
- `PWRAGENT_DEV_REACT_DEVTOOLS_HOST` and `PWRAGENT_DEV_REACT_DEVTOOLS_PORT` select the endpoint.
- Default the endpoint to `localhost:8097`.
- Give each checkout its own port when profiling more than one at a time.
- This variable is read by [electron.vite.config.ts](../apps/desktop/electron.vite.config.ts) at build time, not by the app process.
- A build made with this variable set must never ship.
- `verify-asar-contents.mjs` fails packaging when renderer HTML loads a remote script.

`PWRAGENT_DEV_REACT_PROFILING=1`

- Alias `react-dom/client` to `react-dom/profiling` for `electron-vite build`.
- Use this variable only when an absolute millisecond number must be trustworthy.
- The dev server already serves a profilable `react-dom`, so this variable is a no-op there.
- Use the dev build to find re-render storms. It carries richer render attribution.
- Read "Profiling the Renderer with React DevTools" in [apps/desktop/docs/react-devtools-profiling.md](../apps/desktop/docs/react-devtools-profiling.md#profiling-the-renderer-with-react-devtools).

`PWRAGENT_DEV_FAKE_UPDATE=1`

- Walk a fake update check instead of answering `skipped` in development.
- Real auto-update runs in packaged builds only, so this is the only way to
  see the update progress card, its byte meter, and Cancel without cutting a
  release.
- The fake applies to operator-initiated checks only. Startup and periodic
  checks still answer `skipped`, so an opted-in dev launch raises nothing on
  its own.
- The offered version is `420.0.0`. Restart declines it; nothing was
  downloaded to install.
- Set `PWRAGENT_DEV_FAKE_UPDATE_STEP_MS=<ms>` to pace the walk. The default is
  300 ms per step. `e2e/update-check.spec.ts` slows it so the mid-download
  Cancel button is a target rather than a race.
- Read the [update feature guidance](../apps/desktop/docs/app-update-banner.md#the-dev-fake-is-the-only-way-to-see-any-of-this)
  for why the fake is opt-in here and not in PwrGit.
