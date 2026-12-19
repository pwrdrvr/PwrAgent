# How Agent instructions reach the model

An operator gives an Agent a name and instructions. The instructions shape
every turn of the Agent's thread, on every backend, and an edit applies from the
next turn. This file states how each backend delivers them and why.

The text lives in the thread's overlay as `agent.instructions`
(`ThreadAgentMetadata` in `packages/shared/src/contracts/navigation.ts`).
`providerDeliveredAgentInstructions` in
`apps/desktop/src/shared/agent-instruction-delivery.ts` is the one place that
decides whether PwrAgent itself must send it.

## Per backend

| Backend | At thread start | On resume | After compaction | After an edit |
|---|---|---|---|---|
| Claude | Appended to the `claude_code` system prompt | The system prompt of the relaunched process | The system prompt is not compacted | The next turn relaunches the session with the new prompt |
| Codex | `developerInstructions` on `thread/start` | `developerInstructions` on every `thread/resume` | Codex re-sends the loaded session's developer instructions | The thread is reloaded with the new text, and one developer message announces it |
| ACP | A marked text block at the front of the first `session/prompt` | Nothing is sent: the block is in the session's history | The next `session/prompt` carries the block again, see [compaction](#acp-compaction) | The next `session/prompt` carries the new block |

### Claude

`startTurnNow` in `apps/desktop/src/main/app-server/backend-registry.ts`
passes the text to `ClaudeBackend.startTurn`, which sets
`systemPrompt: { type: "preset", preset: "claude_code", append }`. The system
prompt is fixed when the Claude process starts. A changed text makes the next
turn close the session and resume it in a new process. While a background task
runs, the change waits for the next launch. See
[claude-provider.md](claude-provider.md).

### Codex

The Codex App Server protocol accepts `developerInstructions` on
`thread/start` and `thread/resume`. Codex 0.164 treats it this way, read from
`codex-rs` at tag `rust-v0.164.0`:

- The text becomes part of the session's configuration when the thread is
  loaded. Codex does not store it with the thread, so a resume that loads the
  thread must carry it again.
- Codex shows it to the model as a developer message when it builds a full
  context: on the first turn, and after each compaction.
- A `thread/resume` that rejoins a thread already loaded ignores the field.
- Codex loads an idle thread again only when no connection is subscribed to it
  and the resume carries an override.

So the client sends the text in three places
(`packages/owner-core/src/codex-app-server/client.ts`):

1. `thread/start` carries it for a new Agent thread.
2. Every `thread/resume` carries it. The registry gives the client a resolver
   (`provideThreadDeveloperInstructions`) and the client fills the field in at
   its two request funnels. Any resume can be the one that loads a thread after
   a restart: a compaction, a rewind or a steer, not only a turn. One sent
   without the text would leave the session with no instructions to restore
   after its next compaction.
3. An edit is applied between turns by `replaceThreadDeveloperInstructions`.
   It unsubscribes, resumes with the new text so that Codex loads the thread
   again, and appends one developer message with the new text through
   `thread/inject_items`. The reload is what later compactions restore. The
   message is what the next turn reads, because a reload does not rebuild the
   context.

`setThreadAgent` queues a change behind an active Codex turn, so the running
turn keeps the text it started with. A thread that has not run its first turn
has no rollout to reload from. It gets the message at once and the reload
before its second turn.

The text takes the place of `developer_instructions` from Codex configuration
for that thread. Codex 0.164 resolves the field as
`developer_instructions.or(cfg.developer_instructions)`
(`codex-rs/core/src/config/mod.rs`), so a request value wins and the configured
value is dropped, whichever layer set it: user, profile, project or `-c` flag.
A thread without an Agent sends no override and keeps the configured text.
Managed `additional_developer_instructions` is a separate field and still
applies.

This is deliberate. An operator who wants configured text on an Agent thread
puts it in the Agent's instructions. Combining the two was considered:
`config/read` with the thread's `cwd` returns the configured value, so the
client could send it ahead of the Agent's text. It was not adopted, to keep
the Agent's instructions the one text that reaches the model.

Two other fields were considered and not used.
`collaborationMode.settings.developer_instructions` on `turn/start` is
experimental, replaces the built-in mode instructions, and is dropped without
notice for a model whose catalog entry supplies its own collaboration-mode
text. `additionalContext` on `turn/start` is experimental and is not restored
after compaction.

### ACP

The Agent Client Protocol has no instruction field. `session/new` accepts
`cwd`, `additionalDirectories`, `mcpServers` and `_meta`, and `_meta` carries
only vendor extensions. Every agent must accept text blocks in
`session/prompt`, so the instructions travel there.

`AcpAgentClient.startPrompt` (`apps/desktop/src/main/acp/acp-client.ts`) puts
one marked text block ahead of the operator's prompt when the agent session
has not been sent the current text:

- the first prompt after `session/new`;
- the first prompt after the text changes, including a removal. A prompt that
  is already running is not touched.

A `session/load` sends nothing. It follows an app restart and every idle
close, which happens after 10 minutes without activity, so a block per load
would repeat the instructions on most turns of a quiet thread. The block is
part of the session's history, and the agent restores that history on load.

The record of what a session was sent is `agentInstructionsDigest` on the
session's row in `acp_sessions`: a SHA-256 of the agent session id and the
text, not the text. A thread bound to a new agent session has no matching
digest and is sent the block. A prompt the agent rejects leaves the block due
again.

ACP agents echo each prompt back as a `user_message_chunk`. The transcript
filter (`stripAcpAgentInstructionChunk`, which follows a block across the
chunks of one echoed message) removes the block by its markers, the
way `stripManagedReviewContextBlock` removes a review artifact. Change a marker
in one place and the block renders as something the operator typed.

### ACP compaction

ACP has no compaction notification. All four supported agents compact a long
session on their own, and a summary may drop the block. PwrAgent cannot see
what a compacted context holds. A `session/load` replay is the transcript the
agent shows, not the context the model gets, and some harnesses encrypt the
compacted result. So the client acts only on what an agent reports live.

`AcpAgentClient` treats either of two live signals as a compaction:

- Grok's `auto_compact_completed` on `_x.ai/session_notification`, sent for
  its own compactions (at 85% of the context window by default) and for
  `/compact`.
- A `usage_update` whose `used` is below half of the last one the session
  reported. Kimi, Qwen and Gemini each report the current context fill there,
  and the fill only grows between compactions. Qwen sends no fill for a
  sub-agent. The last fill is kept in memory for the agent session that
  reported it, so a thread bound to a new agent session starts a new
  baseline, and a compaction in the first turn after an app restart goes
  unseen. Pruning old tool results (Qwen's microcompaction, Gemini's output
  masking) can also halve the fill; that costs one redundant block.

On either signal the client clears `agentInstructionsDigest`, so the next
prompt carries the block. If the compaction ran inside the prompt that
delivered the block, that delivery is not recorded. Signals that a
`session/load` replays are ignored, so loading a session still sends nothing.

Measured on 2026-11-18:

| Agent | Compacts on its own | What the client receives |
|---|---|---|
| Grok 1.0.89 | Yes, `[session] auto_compact_threshold_percent`, default 85 | `auto_compact_completed` with `tokens_before` and `tokens_after`. A `/compact` with nothing to shrink still sends one, with equal counts |
| Kimi Code 2.0.0 | Yes, when free context falls below `loop_control.reserved_context_size` | `agent_message_chunk` text: "Compacting conversation context", then "Compaction completed." with counts. `usage_update` after each turn with the current fill |
| Qwen Code 0.27.2 | Yes, thresholds computed from the model's context window | An `agent_message_chunk`: "IMPORTANT: This conversation approached the input token limit for <model>. A compressed context will be sent for future messages …". `usage_update` with the prompt's token count |
| Gemini CLI 0.68.0 | Yes, `model.compressionThreshold`, default 0.5 | No compaction update. `usage_update` after each model call, with prompt plus output tokens as `used` |

Kimi's, Qwen's and Gemini's rows come from their published ACP code. The Kimi
account used for the capture had no Kimi Code access (403), and Gemini and
Qwen were not installed. Kimi's compaction keeps user messages verbatim
while they fit its retention budget, oldest dropped first, and the block is
in the oldest one.

Whether a model still follows the block after a real compaction was not
measured. In a Grok capture, replies ended with a word the block asked for
before and after a `/compact`, but that compaction shrank nothing (19,202
tokens before and after). A longer session timed out before it compacted, and
two of its long replies had already dropped the word. The resend rests on
what the agents report, not on observed loss.

The reply text is not used: it is prose that can change between releases.

## Agents whose workspace holds the instructions

The Star Map manager and legacy Voice manager own their working directory
and keep their persona there in `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` and `QWEN.md`. Their
`agent` metadata carries `instructionsDelivery: "workspace-file"`, and
`providerDeliveredAgentInstructions` returns nothing for it. Each backend
therefore delivers a manager's persona once, from the file. See
[star-map-manager.md](star-map-manager.md#how-the-manager-gets-its-instructions).

The private Director voice worker receives `developerInstructions` once on
its ephemeral Codex `thread/start`.

Only an Agent that owns its working directory may use a workspace file. An
Agent working in a repository never has files written into that repository.

## PwrAgent capability orientation

Ordinary threads receive short guidance for delegation, Job Monitors, source
outlines and forge work according to their PwrAgent catalog. The forge hint
names available entry points (`get_pull_request`, `create_pull_request` and
`get_forge_status`) before an agent decides whether to run a shell command.
Search loads schemas on demand. The existing `read_tool_guide` tool serves
the detailed workflow, including where ordinary local Git commands fit.
The orientation ends with the bundled skill index: one line where the harness
loads PwrAgent's skills natively, a compact listing where it cannot. Before
changing bundled skills or how a harness receives them, read
[bundled-agent-skills.md](bundled-agent-skills.md).

Keep prompt discovery separate from access. `CAPABILITY_PROMPT_TOOLS` tracks
names for Codex and the narrow MCP lookup. `ORIENTED_PWRAGENT_TOOLS` also
controls the scoped stdio bridge. Adding forge tools there would broaden its
catalog. MCP instructions provide the forge hint when orientation is absent.
The preference applies to supported operations and never overrides a denial.

To evaluate adoption, compare fresh threads on the same model and settings
before and after a change. Use disposable fixtures for PR reads, creation,
edits, checks, review comments and stack inspection. Record the first tool
chosen, successful completion, searches, shell fallbacks and prompt size.
Count a search as discovery only. Check that a disabled tool stays hidden
and that an ordinary local diff still works. Test direct and deferred routes
separately. The catalog and ranking tests alone cannot measure agent choices.

| Route | Delivery | Discovery and invocation |
|---|---|---|
| Codex native and Codex with a third-party model | Keyed application context on `turn/start`, independent of developer instructions | Native `tool_search` and the returned tool. When using Code Mode, call `tools.tool_search` inside `exec` and invoke the selected callable. |
| Codex portable Code Mode (compatibility) | Same application context through the portable Responses adapter | Use `tools.tool_search` inside the bridged `exec`, then invoke the selected callable. |
| OpenCode ACP with Kimi K3 or DeepSeek | Marked first-prompt block in Chat Completions history | Use PwrAgent MCP `tool_search` and `call_pwragent_tool` for capabilities and `search_mcp_tools` and `call_mcp_tool` for managed connections. |
| Claude Agent SDK | Appended ahead of any Agent persona in the `claude_code` preset | Claude `ToolSearch` loads the named PwrAgent MCP tool when deferred. |
| Antigravity with negotiated system append | `session/new._meta.antigravity.systemPrompt.append` | Use the PwrAgent MCP `tool_search` and `call_pwragent_tool` over the registered HTTP or stdio route. |
| Gemini CLI, Grok, Kimi Code, Qwen Code and other ACP agents | Marked first-prompt block, also used for existing Antigravity sessions and agents without the extension | Use the same PwrAgent MCP search and call tools. Registered HTTP catalogs can offer direct calls when the discovery pair is unavailable. |

Antigravity retains the system append when the same process reopens an
idle session. Disabling monitor creation alone leaves its conditional advice
valid. A new client cannot rely on the stored system receipt. After restart
or a change to outline availability, the first eligible prompt carries
current guidance and records a prompt receipt. The live catalog governs
availability. When enabled, `file_outline` is listed directly over Antigravity HTTP
and requests per-tool eager loading for Claude without a server startup wait. Search hides disabled Job Monitor
creation, and a call based on an earlier result is rejected. The stdio
bridge exposes only its scoped catalog. A Job Monitor's own session exposes
its progress and completion calls through that bridge.

Codex registers the discovery catalog at thread creation and replaces it on
resume when the runtime advertises `dynamicToolsResumeField`. Older runtimes
keep their creation-time catalog, including any declarations it loaded
eagerly. Messaging-bound Codex threads with tool refresh intentionally load
`handoff_task` and the three Federation placement tools eagerly as part of
their messaging working set. When a saved messaging Agent has no recorded
native search tool and Codex cannot refresh its declarations, a messaging
turn uses a thread-bound owner MCP registration for the placement tools. The
registration does not require a selected MCP connection or change the
thread's saved transport. When the owner enables Federation resources and
a frozen native catalog lacks checkout tools, the same turn context points
to the scoped checkout MCP registration. The Voice manager has its own eager
working set.

The ACP fallback skips provider slash commands. A successful prompt records
the guidance and persona receipts in the existing terminal write. Live
compaction resets the prompt receipt, so the first eligible subsequent prompt
restores the hint.
The system-append receipt survives that reset.

Antigravity starts its pooled ACP process in a private temporary directory.
The thread's workspace travels with `session/new` and `session/load`, where
the harness discovers project instructions and skills. The personal sign-in
probe uses the private directory already allocated for that sign-in attempt.

Antigravity, Gemini CLI, Kimi Code, and OpenCode discover PwrAgent-managed MCP
connections through `search_mcp_tools` and invoke the selected connection
tool through `call_mcp_tool`. The gateway checks the current selection,
schema and approval on each call. It also exposes declared connection
resources through `read_mcp_context`.

## Writes

Delivery adds no SQLite write per turn. The Codex resolver reads the overlay.
The ACP client records successful prompt delivery in the turn's idle write
and clears the prompt receipts once per detected live compaction (budget
`acp-compaction-instruction-redelivery`). The context fill is kept in memory. A manager thread created before
`instructionsDelivery` existed gets the marker in one write the next time it is
opened.

## Tests

`apps/desktop/src/main/__tests__/agent-instruction-delivery.property.test.ts`
asserts all of this at the provider request boundary: the Codex JSON-RPC
frames, the ACP `session/new` and `session/prompt` frames, and the options the
Claude Agent SDK query starts with.

## Durable Agent memory

Open **Thread info → Agent → Memory** to read and edit the index and notes.
Use them to record progress, what has already been reported, and what has been
tried. Keep secrets, credentials, and tokens out. Memory is data and grants
no authority. The Agent uses the scoped `agent_memory` tool, including to
refresh the index if a provider compacts during a turn.

On the owning instance, memory lives under the PwrAgent root in
`profiles/<name>/state/agent-memory/<thread-identity-hash>/`. The directory
holds `index.md` and a `notes/` directory. The index holds up to 4 KiB of
UTF-8 text. Each of up to 128 notes holds up to 16 KiB. A save over a limit
leaves the previous file intact. The editor rejects stale revisions so an
operator can reload and reconcile a concurrent change. These files add no
SQLite writes for memory content. Changes require the existing profile thread-owner
lease. The lease can write to SQLite when first acquired. A secondary runtime can
read memory. Saves and deletions require ownership.

The owner fetches the index for each model-facing prompt, including the first
prompt on start or resume. Claude receives context through the Agent SDK
prompt hook. Codex receives a marked block in `turn/start` input. ACP receives
a marked block in `session/prompt`. An index edit takes effect on the next
prompt and requires no session reload. Provider memory remains independent.
A provider can retain supplied context in its own conversation history.

Memory stays with the thread through workspace moves, archive, and restore.
Forks and handoffs that create a new thread start with empty memory.
Permanent deletion removes the owning thread's files. Clearing the Agent
designation suspends memory access until the thread is designated again.
A federated settings viewer reads and saves through explicit requests to the
owner. The files are excluded from synchronization and handoff bundles.

### Shared role and project memory

The owner request can select `role` or `project`. Omitting the scope
keeps the thread-only behavior. Federated viewers use separate read and
write methods for shared memory. An older owner without these methods
rejects the request. The viewer never retries against private thread files.

A role is the assigned definition, independent
of the thread's display name. PwrAgent records the binding before starting
the assigned turn and checks it against the current definition on access.
A new isolated run shares the role's notes. A singleton keeps them on reuse.
Permanent thread deletion removes its assignment and leaves shared files
intact. Deleting and recreating a definition gives it a new identity.
Project memory and assigned role dispatch follow the committed workspace
handoff even while the provider reports the old checkout. Otherwise they
use the owner's project key, falling back to the primary checkout path.
Discovering a worktree's parent repository keeps that checkout's identity.

The active profile holds one Markdown snapshot under
`state/roles/<qualified-slug>/memory/index.md` or
`state/projects/<project-key-hash>/memory/index.md`. Role slugs include
a digest of the definition ID to separate same-named project overrides on
case-insensitive disks. The first section holds the index. Length-delimited
note and archive sections follow it so a rename can apply a plan atomically.
Edit through **Thread info → Agent → Memory** to preserve the section lengths.
Use `- note-id: description` or `* note-id: description` for index references.
The bullet and the space after the colon distinguish references from URLs
and plain labels during consolidation and startup recall.
At dispatch, each backend includes task-specific excerpts from the current
role and project alongside the private index. The complete encoded block
fits in 8 KiB, reserving half the payload for thread memory and a quarter
each for role and project memory. Threads without shared content retain the
original private envelope.

Use `agent_memory` with `{"scope":"project","action":"recall","query":"release staging"}`
to search one authorized scope. The owner ranks index lines and notes with
BM25, exact identifiers, recency, consultation frequency and pinned status.
Read the full note with `read_note`. Dispatch and default search run offline.

Selecting **Local** under Settings → AI Providers → Embeddings enables
semantic ranking for task dispatch and explicit shared memory searches.
Memory uses the owner service independently of the embedding tool grant.
Off and hosted configurations stay lexical. The owner never sends memory
to a hosted embedding provider. The private thread index is unchanged.

Each search compares a query vector with the eligible notes in one scope.
The owner encodes up to 16 documents per batch, using at most 2 KiB per
note including the document prefix. A search has one 1.5 second embedding
deadline. An unavailable encoder or a changed embedding space leaves the
lexical results intact. Completed batches are reusable on the next search.
The derived file `memory/vectors.json` contains document vectors keyed by
scope, exact embedding space and a digest of the encoded input. It contains
no query or note text. Treat this file as private. The owner ignores
unmatched entries and rebuilds missing vectors on demand. Removing it
does not affect Markdown, revisions, consolidation or undo.

The optional usage section stores counts and last timestamps for note reads
and selected excerpts. It contains no query text. Listing and previewing
never count as use. Only a runtime that already owns the profile records
hits. A passive read leaves the lease untouched. The owner batches hits
for up to 30 seconds, folds them into the next edit and flushes pending
batches before releasing ownership. A crash or failed eviction at the
64-scope limit can lose recent hits. Replacing a note resets its counters.

An assigned tool allowlist must include `agent_memory`. Agent writes to
shared memory require Full Access. The operator can protect a note by putting
`<!-- pinned -->` or `<!-- locked -->` on its first line. The same markers
protect individual index lines. Writes containing recognized credentials
are rejected. The owner redacts credentials from reads and previews. If a
file edited outside the app contains a credential, remove it before applying
a plan. The owner refuses to preserve a secret in an undo snapshot.

The built-in `memory-consolidate` script defaults to
`{"scope":"project","dryRun":true}`. A preview returns a revision, proposed
changes and similar entries for review. Applying a plan always requires
its revision and `"dryRun":false`. Only identical content after line-ending
normalization merges automatically. Case, spacing and punctuation variants
remain available for review. Unprotected notes with fewer than three
consultations expire 90 days after the latest edit, read or retrieval.
Their first lines become summaries in a rolling 16 KiB archive.

Before replacing the current file, the owner writes the full previous state
to one of three private slots under `memory/snapshots/`. Use **Undo last
consolidation** or send `rollback` with the returned `undoRevision` as
`revision` to restore the index, notes, archive and usage. Later edits
invalidate undo. An expired or altered backup cannot be restored.
The script calls no model and creates no thread. It skips the script history
journal so the plan stays out of SQLite.
