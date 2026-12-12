# Codex App Server Adapter Guidance

Moved from [apps/desktop/src/main/codex-app-server/AGENTS.md](../src/main/codex-app-server/AGENTS.md),
which keeps a summary and says when to read this document. Relative links
were updated for this location.

The Codex App Server wire protocol types come from `@pwrdrvr/codex-app-server-protocol`. Do not add desktop-local protocol mirrors here.

Use the stable surface by default. Only pass `--experimental` when the desktop client intentionally opts into experimental App Server APIs during `initialize`.

The published types model the Codex wire protocol. Keep desktop-facing contracts in `@pwragent/shared` normalized to PwrAgent concepts, and do Codex-specific alias handling only at this adapter boundary.

## Stopping the App Server

A stopped stdio `codex app-server` sends no `turn/completed` for the turns it was running, so every client-side record of them (renderer, messaging, the usage ledger) is left showing a live turn. Never stop the process while another turn runs on it. `recoverInvalidPersistedResponseMessageIds` asks Codex under the lifecycle barrier (`thread/loaded/list`, then `thread/read` status) and waits on turn and status notifications, not a clock, until nothing is running. Per-thread unload (`thread/unsubscribe` → `thread/closed`) is not a substitute: Codex unloads an unsubscribed thread only after an idle delay, a fixed 30 minutes in 0.153.

## Releasing Idle Threads

Codex keeps a thread loaded, with its MCP servers running, while it is active or any connection is subscribed to it. `thread/start`, `thread/fork` and `thread/resume` subscribe this connection; only `thread/unsubscribe` ends that. Before `unsubscribeIdleThreads`, every thread a long-lived app server touched stayed loaded until the server stopped: after 25 hours, one server held about 570 MCP children and 1,700 pipes.

`unsubscribeIdleThreads` releases a thread after 10 minutes without a request or event, unless this client or the registry (`codexThreadNeedsLiveEvents`) tracks work for it, or Codex reports it active. Sub-agent threads stay subscribed: Codex 0.153 idle unload removes the child from the thread manager used by the parent's `send_input` and `wait`; only `resume_agent` explicitly reloads it. Cache the sub-agent classification so later sweeps do not re-read it, and forget it on `thread/closed`, unsubscribe, or server reset. Every thread operation resumes its thread before acting, and an operation in flight when its thread unloads (released here, or `thread/closed`) replays its resume and settings before its next request, as it does after a restart.

## Replacing the App Server After an Upgrade

A package manager can replace Codex under a running app server. Homebrew repoints `/opt/homebrew/bin/codex` and deletes the old Caskroom version, companion helpers such as `codex-code-mode-host` included. The old process keeps running, but every helper it spawns from beside its deleted executable fails, so Code Mode fails closed. Keeping the process alive cannot bring the helpers back; only a new launch can.

`app-server-generation-pool.ts` wraps each runtime's client in generations. The transport records the launched file (`executable-identity.ts`); a check before new work and once a minute compares it with what the same command names now (`decideCodexInstallationChange`). On a change, a new generation must finish its handshake before it takes work; a failed start leaves the old one serving and retries with backoff.

New threads and every thread without process-bound work go to the current generation, which resumes them from their history. A thread stays on a replaced generation only while `threadDependsOnAppServer`, `codexThreadBoundToAppServer`, or a pool call in flight holds it. A reserved start or queued input is not process-bound. The replaced generation retires through `retireAppServerWhenIdle` once nothing it owns is busy by `codexThreadNeedsLiveEvents`, rechecked under the lifecycle barrier with Codex's own active list. A retired client never starts Codex again. Events for a thread come only from the generation that owns it; approval request IDs from later generations are prefixed `g<n>:`.

## Switching to Another Codex

A selection change (a Settings path, a managed runtime switched on, off or updated, or a model provider key or config override change) takes the same route without the installation comparison. `CodexRuntimeSupervisor.requestCodexRuntimeSwitch` starts it and returns without waiting for the new generation's handshake, so a Settings write or managed discovery never stalls on a starting process; the pool holds new work until the change settles, even while it waits behind another rollover, and a selection requested during a switch runs as soon as that switch settles. `maybeRestartCodexForManagedRuntimeChange` asks every runtime for `rolloverAppServer({ selection })`; each pool starts a generation from the command now selected, promotes it after its handshake, and drains the old one. It does not wait for every Codex thread to go idle. A runtime with no process running just closes, so the next request starts the new selection, and a settings write still launches nothing that was not running. `selection` increases with each change: a runtime that already moved answers `current` when another runtime's failed start is retried, and a start that failed for that selection is `deferred` until its backoff ends. A newer selection is tried at once.

The switch's follow-up work runs at promotion, not at the old generation's retirement: the breaker reset applies to the clients that serve the new selection, Token Miser capabilities and preparation describe the server that takes new turns, and completing a managed switch only updates Settings. The old managed build stays on disk while this process's `.pwragent-use-<pid>` marker names it. A failed start keeps the change requested and the old generation serving; later Codex activity asks again. A client without generations (replay and test doubles) still switches only at an idle boundary.

## Keeping the first-party model catalog current

The owner rechecks a successful OpenAI model catalog one hour after its last
successful read. The running Codex generation's existing minute heartbeat
checks the deadline. Each due check sends one `model/list` to the live process
and keeps the previous list available to readers until the response arrives.
The request does not count as foreground activity, start Codex, contact
configured third-party endpoints, or write to profile storage. An offline or
disabled first-party runtime sends no request.

Background failures retry after 5, 10, 20, 40, and then 60 minutes. A failed
explicit refresh of a verified catalog leaves defaults and admission on the
published list and keeps its background deadline. A provider-only fallback
updates the saved provider rows in both the summary and admission cache
without changing the time of the last successful OpenAI read.

An explicit refresh or generation change supersedes an outstanding background
read. If the account or plan changes during the read, the owner and helper
cache discard the reply. A failure from that read cannot delay the next
heartbeat. The owner publishes only changes to the model options, and
selection still follows the saved preferences and existing defaults. Codex
and the signed-in account determine which models are available to advertise.

## Model Routing Notices

Codex reports three different things about a running turn, and the client aliases each to its own PwrAgent notification (`normalizeModelRoutingNotification`):

- `model/safetyBuffering/updated` becomes `turn/safetyBuffering/updated`. Output is held for a safety review while `buffering` is true; the thread shows "Safety review in progress" until the hold ends, model text streams, or the turn ends. `fasterModel` is a hint only: PwrAgent never switches the thread's model or retries the turn because of it.
- `model/rerouted` becomes `turn/modelRerouted`. A different model answered than the one requested. The turn gets a transcript row naming both models; the thread's selected model is unchanged.
- `model/verification` becomes `turn/verificationRequested`. The account is asked to complete a verification such as Trusted Access for Cyber. The turn gets a row and the owner a sticky notice; nothing in the turn waits on it.

These notices are live only. `thread/read` has no record of them, so they do not survive a reload.

A response withheld until the account signs in again with a hardware key has no typed signal. Codex 0.164 fails the turn with `codexErrorInfo: "cyberPolicy"` and the provider's instruction as the message. `isCodexHardwareKeyReauthenticationRequired` requires both, tags the `turn/failed` with `recovery: "codexHardwareKeySignIn"`, and the owner's notice offers **Sign in again**. That opens the profile login dialog, which waits for confirmation because `codex login` revokes the current session before starting a new one. A completed sign-in is reported as ordinary account authentication: neither the protocol nor `codex login` says which method the provider accepted. This is not a logged-out account, so it does not latch `codexAuthState`.
