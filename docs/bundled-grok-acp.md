# Managed Grok ACP runtime

PwrAgent no longer embeds or maintains a custom `pwrdrvr/grok-build` fork.
Instead, it runs SpaceXAI's official Grok Build CLI (`@xai-official/grok`) and
offers one-click managed installation and in-app updates (matching Antigravity's
managed runtime flow).

## Managed runtime installation and updates

PwrAgent downloads SpaceXAI's official native binary from npm
(`@xai-official/grok` and the matching platform package
`@xai-official/grok-{darwin,linux,win32}-{arm64,x64}`), verifies npm's published
SHA-512 integrity digest, extracts and decompresses the brotli-packed binary
with strict path and size bounds, runs `grok --version` to verify startup, and
writes `~/.pwragent/agents/grok/active.json` atomically (under `PWRAGENT_HOME`
when set).

- The managed install lives under `~/.pwragent/agents/grok/versions/<version>-<hash>/`
  and is shared across profiles on the same machine.
- Activation PID markers retain versions in use by live PwrAgent processes while
  pruning old unused versions.
- Managed launch descriptors set `GROK_INSTALLER=pwragent`, keeping Grok's
  external updater quiet so PwrAgent handles update notices and in-app upgrades.
- A manual path override always wins. When the active binary is a separate
  PATH or manual install, PwrAgent preserves the vendor `grok update --check --json`
  advisory pointing to `x.ai/build`.

## ACP protocol integration

Official Grok Build (`1.0.70+`, verified on `1.0.92`) natively supports:

- **Images**: advertises `promptCapabilities.image: true` and accepts standard
  ACP `{ type: "image", mimeType, data }` blocks.
- **Mid-turn steering**: `_x.ai/interject` with `{ sessionId, text, content? }`
  (`content` omitted when there are no images), returning `{ status: "queued" }`.
- **Client metadata**: PwrAgent passes `_meta: { clientType: "extension" }` on
  `initialize` so Auto-mode classifier refusals prompt the operator instead of
  silently denying.
- **Multi-slot permission modes**: PwrAgent maintains separate resident Grok
  processes per permission mode:
  - `default`: `--permission-mode default agent stdio`
  - `auto`: `--permission-mode auto agent stdio`
  - `full-access`: `agent --always-approve stdio`
  Switching a thread's execution mode closes the session on the old slot via
  `session/close` and reloads it on the target slot via `session/load` (queued
  until active turns settle).

### Grok 1.0.104 notification coverage

A disposable stdio session ran `sleep 4; exit 7` as a background command.
The prompt returned before the command exited. The driver then closed and
reloaded the same session. Grok used three
different JSON-RPC routes for task starts, completions and replay. Its ACP
handshake also advertised session list, resume, close and load, image and
embedded-context prompts, and HTTP and SSE MCP servers. The run exercised standard
`session/new`, `session/prompt`, `session/close` and `session/load`.

| Wire method | What PwrAgent uses |
| --- | --- |
| `session/update` | Standard ACP messages, thoughts, tool calls, command advertisements and session metadata. Repository skill paths and descriptions come from Grok's command metadata. |
| `_x.ai/session_notification` | Live Grok session events including model selection, session summaries, folder trust changes, background task sets and turn completion. A terminal-only task set releases a waiting session transfer. |
| `_x.ai/task_backgrounded`, `_x.ai/task_completed` | One activity per session and task ID. The completion carries `task_snapshot`, including the exit code, signal or explicit kill. The activity keeps its launching turn when another turn is active. |
| `_x.ai/session/update` | Grok replays task and turn events through this envelope on `session/load`. Its `_meta.isReplay` and `agentTimestampMs` distinguish history from live delivery and preserve provider times. |
| `initialize`, `_x.ai/models/update` | Reads the initial model menu from Grok’s `_meta.modelState`. A subsequent push replaces the backend menu, including an explicit empty menu. A session's own model changes arrive separately. Identical menus produce no additional catalog write. |
| `_x.ai/mcp/server_status` | Routes each server's startup state and failure reason to the owning app thread. During creation, the latest state per server waits for Grok's session ID to bind to that thread. |
| `_x.ai/folder_trust/request`, `$/cancel_request` | The client advertises interactive folder trust, binds the request to the workspace and thread, and answers or withdraws the operator prompt. |

The local capture is
`apps/desktop/.local/protocol-captures/grok-skill-picker/wire-tasks-load.jsonl`.
The checked-in transport regressions use the same envelopes with fixture IDs.

### Native turns in Grok 1.0.104

A running native prompt on the parent session owns its own PwrAgent turn. The
owner uses the same ID for admission, streamed items, usage, cancellation and
completion. The launching operator turn keeps its PwrAgent ID and settles on
its own `session/prompt` reply. Grok's queue entries never enter PwrAgent's
outgoing queue.

| Capture | Observed wire order |
| --- | --- |
| Background command | The original prompt replied after launching `sleep 8`. Grok announced a running `task-completed-<task_id>`, then reported `task_completed` with `will_wake: true`. The earlier exit-7 capture delivered the result before the running announcement. |
| Native schedule | `scheduler_create` produced `scheduled_task_fired` on the parent. The scheduled child ran under a different session ID. The parent prompt replied, the child completed, and the parent received `subagent_finished` with `will_wake: true`. The subsequent parent queue snapshot identified `subagent-completed-<subagent_id>`. |
| Interjection | During a background wake, `_x.ai/interject` returned `status: queued`. Grok streamed the requested addition under the running wake's prompt ID. |
| Cancellation | Sending `session/cancel` after the wake's running announcement produced `turn_completed` with the same `prompt_id` and `stop_reason: cancelled`. |

For both completed wakes, standard chunks carried the parent prompt ID in
`_meta.promptId`. The signed `response_completed` reported model-call usage.
The vendor `turn_completed` supplied the turn total and `prompt_id`. No
second client prompt request was outstanding. A scheduler fire or a
`will_wake` result alone does not start an owner turn.

On `session/load`, Grok included a hidden synthetic user reminder and replayed
folded assistant chunks with the original prompt identity. That history
restores the answer without admitting another turn or recording more usage.
The two sanitized wire projections retain the observed ordering and relevant
fields in `apps/desktop/src/main/__tests__/fixtures/grok-native-wakes/`.
The raw recordings from the official CLI are under the ignored
`apps/desktop/.local/protocol-captures/grok-owner-wake/` directory in the
capture worktree.

The ACP session metadata budget is two SQLite commits per completed wake
(24,720 observed WAL bytes) and three when the connection drops mid-wake
(37,080 bytes). Ten completed wakes per day at that measured cost produce
about 0.25 MB of WAL. Repeated chunks add no commits. The separate budget for
a viewed wake includes the owner lifecycle, the flushed usage ledger and the
persisted transcript usage activity. It measures six commits and 148,320 WAL
bytes for one wake, or about 1.48 MB for ten such wakes per day.

### Shell execution and worktree PATH

PwrAgent leaves ACP client terminal support off for Grok so its native shell
tool handles execution. With terminal support advertised, Grok 1.0.92 and
1.0.96 sent the entire shell invocation in `terminal/create.command` and
omitted `args`. For example, Node tried to spawn
`/opt/homebrew/bin/bash -lc 'echo ok'` as one executable and returned
`ENOENT` even with Homebrew Bash installed. A longer command in the same field
returned `ENAMETOOLONG` on macOS. In the delegated path, Grok selected the
first Bash on `PATH` even with `SHELL=/bin/zsh`. With Homebrew removed from
`PATH`, it selected `/bin/bash`.

The same commands succeeded through Grok's native tool. Grok ran separate
login shells to capture startup state before running the non-login command shell.
It prepended the captured login `PATH` to the inherited worktree `PATH`, so a
login profile could still shadow a worktree executable. Both
`toolset.bash.login_shell_capture = false` and `GROK_LOGIN_ENV=0` disabled
function and alias replay in those builds while leaving the login `PATH`
capture active. Preserving the worktree's executable precedence requires a
Grok-side change.

## Legacy config keys

The former fork settings `[acp_agents.grok].managed_builds` and
`[acp_agents.grok].managed_build_channel` are registered in
`LEGACY_SETTINGS_RETIREMENTS` and no longer written.
