# Messaging Architecture

Scheduled messages use the shared main-process ownership model documented in
[Scheduled thread actions](scheduled-thread-actions.md). Messaging surfaces
create and manage the same durable records as the desktop composer; adapters do
not keep their own timers or queues for scheduled sends.

How the messaging system is layered, where types live, how messages flow, and how the capability-profile system lets providers declare their constraints without producers ever branching on platform names.

For setup and operator-facing commands see [`docs/messaging-platform-integration.md`](messaging-platform-integration.md). For the adapter contract that platform implementers must satisfy see [`docs/messaging-adapter-contract.md`](messaging-adapter-contract.md). For package boundary enforcement see [`packages/messaging/AGENTS.md`](../packages/messaging/AGENTS.md).

## Layers and separation of concerns

```mermaid
graph TB
    subgraph DesktopApp["apps/desktop — Electron main"]
        direction TB
        Runtime["DesktopMessagingRuntime<br/>1 controller per adapter"]
        Controller["MessagingController<br/>workflow logic, turn admission,<br/>browse sessions, callbacks"]
        Bridge["DesktopMessagingBackendBridge<br/>(thread, turn, navigation)"]
        Store["MessagingStore (sqlite)<br/>bindings, browse sessions,<br/>callback handles, audit"]
        BackendBridge["BackendRegistry<br/>Codex / Grok protocol"]
        Runtime --> Controller
        Controller --> Bridge
        Controller --> Store
        Bridge --> BackendBridge
    end

    subgraph Interface["packages/messaging/interface<br/>(@pwragent/messaging-interface)"]
        direction TB
        Types["Generic types:<br/>MessagingSurfaceIntent,<br/>MessagingInboundEvent,<br/>MessagingSurfaceAction,<br/>MessagingCapabilityProfile,<br/>MessagingChannelKind"]
        Helpers["Helpers:<br/>applyActionCapabilityLimits,<br/>truncateActionsByPriority,<br/>capabilityProfilePageSize,<br/>layoutMessagingActionRows"]
        TestingExport["./testing subpath:<br/>PERMISSIVE_CAPABILITY_PROFILE<br/>(test fixtures only)"]
    end

    subgraph Providers["packages/messaging/providers/*"]
        direction TB
        Telegram["telegram<br/>uses grammy"]
        Discord["discord<br/>uses discord.js"]
        Mattermost["mattermost<br/>uses @mattermost/client<br/>+ HTTP callback listener"]
        Slack["slack<br/>uses @slack/web-api<br/>+ @slack/socket-mode"]
        Feishu["feishu<br/>Feishu/Lark Open Platform REST<br/>+ SDK persistent connection"]
        Line["line<br/>uses @line/bot-sdk<br/>+ signed webhook listener"]
        Future["future:<br/>signal, matrix, …"]
    end

    subgraph Shared["packages/shared"]
        direction TB
        AppTypes["App-server / navigation types:<br/>AppServerBackendKind, ThreadIdentifier,<br/>NavigationSnapshot, …<br/>+ MessagingToolUpdateMode primitive"]
    end

    Controller -->|generic intents/events| Interface
    Telegram -->|implements adapter contract| Interface
    Discord -->|implements adapter contract| Interface
    Mattermost -->|implements adapter contract| Interface
    Slack -->|implements adapter contract| Interface
    Feishu -->|implements adapter contract| Interface
    Line -->|implements adapter contract| Interface
    Future -->|implements adapter contract| Interface
    Interface -->|imports app/nav types| Shared
    DesktopApp -->|imports messaging types| Interface
    DesktopApp -->|imports app/nav types| Shared
```

**Three packages, three jobs:**

| Layer | Package | Job |
|---|---|---|
| Generic contract | `@pwragent/messaging-interface` | Channel-neutral types, capability profile, layout helpers, runtime helpers like `applyActionCapabilityLimits`. **No provider names. No SDK imports.** |
| Provider adapters | `@pwragent/messaging-provider-{telegram,discord,…}` | Translate intents → platform messages, translate platform events → inbound events. **Each adapter is its own package; cannot import other providers, cannot import desktop or app-server code.** |
| Workflow orchestration | `apps/desktop/src/main/messaging/` | Turn admission, binding lifecycle, picker state machines, audit trails, sqlite persistence. **Speaks only the generic interface.** |

`@pwragent/shared` carries cross-package types that are not messaging-specific (app-server protocol enums, navigation snapshots, thread identifiers). It also holds one messaging primitive — `MessagingToolUpdateMode` — because desktop settings need it without depending on the messaging interface. Everything else messaging-related lives in `@pwragent/messaging-interface`.

The dependency direction is one-way: `interface → shared`, `providers → interface`, `desktop → interface (+ providers via the loader)`. Enforced by `pnpm lint:boundaries` (`.dependency-cruiser.cjs`).

## Retained request destinations

`get_current_messaging_surface` and `attach_thread_here` describe a live inbound
turn. A completion can retain a destination without becoming another inbound
human message. Telegram and Slack expose read-only retained-source authorization
and a stable bot account/workspace identity for this purpose. Providers without
those capabilities keep their existing live-origin behavior.

On an admitted human request, `SqliteMessagingRequestStore` records a bounded
routing snapshot and advances one actor/Agent/provider/workspace/connection
destination pointer in one transaction. It stores no message text or attachment
bytes. Bot messages, observed-only traffic, completion events and polling never
advance this projection. A duplicate event makes no writes to this projection
(`remember` in `packages/sqlite-storage/src/messaging-request-store.ts` returns
the stored request); that says nothing about turn admission. Profile-file
identity is part of the owner namespace, so copying a database into another
profile does not transfer attachment authority.

The generic SQL implementation lives in `@pwragent/sqlite-storage`. Desktop's
private storage specialization injects `messaging-request-projection`, which
owns event admission, credential scrubbing, the 16 KiB cap and destination
identity. The original `createMessagingRequestStorage` factory binds it when a
controller is constructed. Owner/application code keeps the existing generic
storage port; the SQLite package imports no messaging-interface contracts.

The host carries `causalMessagingSource` through handoffs, correspondence,
queues, monitors and dependency continuations. The immediate origin retains its
`agent`, `sub-agent` or `pwragent` kind. Delegation captures the source before
asynchronous setup; it does not reread a mutable parent destination on completion.
Grouped inputs with incompatible sources are marked ambiguous instead of granting
the last sender's authority. A restart resolves the source from the exact
persisted turn origin and request key.

Notices PwrAgent writes itself and steers into a running turn (a Job Monitor
suggestion, an auto-compaction, a handoff wrap-up, a quiet restart) bring no
request, so they leave the turn's source as it was. They are the frozen origins
in `host-notice-steer-origins.ts`, recognized by object and never by metadata.
Every other steer without the turn's contact still makes the turn ambiguous,
and it stays refused until a fresh turn.

A turn PwrAgent starts by itself to carry on an earlier turn's work takes that
turn's source, through `continuationMessageOrigin`. This covers a recovery, an
auto-compaction and its continuation, a quiet-restart continuation, a workspace
move, a Continue After notice to a prerequisite thread, and a handoff summary.
The source comes from the exact earlier turn, never from the thread's latest
message. Any new automatic turn start must do the same or name the source
captured when its work was registered: a turn without a source reads as the
local operator's and is unrestricted.

Work registered for later uses `registeredWorkContext`, or passes the
registering turn to `deliverOwnerWakeup` as `registeredIn`. A review carries it
as `StartReviewRequest.requestedBy`, which never crosses Federation. A turn the
provider starts by itself is bound by `SelfStartedTurnAuthority` in
`self-started-turn-authority.ts`, to the turns that scheduled it. A tool call
waits for that record. [Source retention across
wakes](messaging-rbac.md#source-retention-across-wakes) says who each one acts
for.

`list_messaging_surfaces` returns authorized candidates ordered by descending
human interaction time, with a separate causal recommendation, stable selectors,
revision, route, conversation hierarchy and operation capabilities. Newer traffic
in another channel does not change a request's causal destination.
`attach_thread_to_surface` uses that causal source by default or an explicit
selector. `selection: "sole_eligible"` requests bounded discovery and succeeds
only for a complete set containing exactly one eligible destination. Unknown
provider permissions make the count incomplete. Revoked routes never fall back
to an unrelated surface. Attachment claims retain their result; an uncertain
provider outcome requires reconciliation rather than another native creation.

The default attachment path performs indexed point reads, never transcript
replay, ancestry traversal, historical attachment rewrites or startup backfill.
Source snapshots are capped at 16 KiB and descendants carry a fixed-size
reference. Inspection uses keyset pages of at most 25 candidates plus one
sentinel. Slack membership checks are bounded to five pages in the selected
channel; missing scopes or an exhausted bound yield unknown authorization.
Request and attachment boundaries have checked-in SQLite commit budgets;
streamed output, passive delivery, polls and idle time add no provenance writes.
CI measured three commits and 32,960 WAL bytes for one request plus attachment
claim/outcome, two commits and 20,600 bytes for one attributed steer, and five
commits and 160,680 bytes for an attributed monitor's entire lifecycle. At 100
of each per day these are 3.30, 2.06 and 16.07 MB/day respectively. The monitor
baseline is four commits and 115,360 bytes, so attribution adds one commit and
4.53 MB/day at that rate. These are boundary costs, independent of history age
and streamed-event count. The added empty schema increases a full database
vacuum by eight pages (32,960 WAL bytes), with no additional vacuum commits.

Federated tools route to the messaging owner, which can differ from the target
thread owner. The `messaging_destinations` capability advertises protocol support;
the RPC requires `messaging_route` and `thread_navigation`. The source profile
rechecks provider admission, actor RBAC, route and remote-control authority.
An unavailable or older owner cannot be replaced by a matching local thread ID.

Lightweight outposts consume file/PDF tools through the `messaging_files`
capability without provider adapters. An outbound file is validated in the
active outpost workspace using the shared file policy, then its byte snapshot
is pushed through the shared federation transfer protocol. The provider owner
accepts only a completed receiver receipt bound to the authenticated source;
it consumes the receipt before loading bytes and validates checksum, MIME,
upload limits and retained actor/route permissions before delivery. A caller's
path is never resolved on that owner. Receipts expire and disappear on restart.
PDF tools use the owner's existing bounded PDF store and require the exact
remote execution identity, turn and human source recorded at intake. Rendered
pages return to the outpost as native image content; attachment bytes and
provider credentials stay on the owner. The existing outpost tool-call ledger
records outcomes at call boundaries and never replays an uncertain send.

The generic binding, default-Agent, observation, monitor/topic, pending-intent,
browse, callback and delivery SQL implementation also lives in sqlite-storage.
Its private desktop specialization injects channel/domain policy at the original
app-state construction site. The shared store retains the owner-core port and
all existing SQL/transaction boundaries; host migration, matching, merge and
privacy helpers remain outside it. The in-memory store remains independent and
shares only the pure async-questionnaire predicate.

## Data flow

### Received originals and previews

The controller's attachment processor retains each admitted download before
text extraction, image normalization or PDF rendering. The original-file store
is independent of the turn-scoped, in-memory PDF preview store. In particular,
rendering a one-page PDF does not discard its original. Telegram documents are
downloadable regardless of whether their MIME type supports a content preview;
other providers' existing available-file descriptors use the same core path.
Unsupported audio/video descriptors remain unsupported.

`list_messaging_attachments` returns bounded metadata (25 records per page).
`export_messaging_attachment` accepts only a scoped attachment ID and returns
a verified local copy plus filename, MIME, exact size, SHA-256 and expiry. It
does not return bytes to the model or inspect PDF contents. The agent then
copies that file to the user-selected destination with its backend's normal
filesystem tools, sandbox and approval policy. The export tool accepts no
destination path, cannot overwrite user files, and does not grant arbitrary
host writes. Guidance requires copying, safe destination filenames, rejecting
symlink destinations, and explicit user authorization for replacement.

Original IDs are deterministic hashes of the profile-local thread/provider
scope, actor/conversation scope, inbound event and provider attachment key.
Provider keys, tokens, URLs and original cache paths are not tool arguments or
manifest fields. Original names are bounded untrusted display data, never
filesystem paths. PDF preview IDs reuse the original ID where applicable, and
the original manifest remains in the normal text input/history alongside
previews, including single-page renders. Duplicate names have distinct IDs.
The shared messaging catalog advertises both tools through Codex dynamic tools,
Claude/ACP MCP and tool search. They are also on the dedicated PDF MCP surface
for existing Codex threads with catalog version 2; older threads without that
surface may need a new thread to receive newly advertised tools.

The production runtime injects one store under the active profile's
`state/messaging-original-attachments/`. Atomic record publication and an
exclusive, verified export retain the original separately. Records survive
owner restart for seven days, with earlier FIFO eviction at 256 originals or
256 MiB of original bytes per profile. At most one export (up to another
256 MiB total) is kept per original. Expired records and abandoned intake
directories are removed on cache access/intake; no polling or new SQLite
commits are introduced. The existing intake limit remains four files and
10 MiB per file. Old preview-only history cannot recover an original that was
never retained; missing, expired, oversized or evicted files require reattachment.

Tool scope comes from the authenticated host context, not tool arguments.
Local desktop turns can access their own thread's originals; messaging turns
are further restricted to their initiating actor and conversation and require
`message.reply`. Live actor provenance is preserved for ordinary Claude/ACP
threads as well as Codex. Retained messaging sources are reauthorized after
restart. When a provider cannot reauthorize a restarted messaging turn, access
fails closed and asks for a new message or a local desktop save request.
Cross-thread, cross-provider and cross-owner IDs cannot select a record.
Remote executions negotiate `messaging_original_attachments_v1` and use
`messaging.originals.v1`, with `messaging_route` and `thread_navigation` also
required. Missing or older owners fail closed without trying a local thread
with the same ID. The provider owner rechecks the persisted human source,
profile identity, actor RBAC, provider admission and current binding. That
binding must name the authenticated caller's exact backend/thread/instance,
even for a full peer. Original membership additionally matches provider,
execution instance, actor and conversation; source references alone grant no
access. The ordinary outbound file receipt cannot authorize reverse export.

The execution owner creates a five-minute, single-use pending receipt for its
local tool request. The provider owner reads a bounded, verified original
snapshot and sends it using the existing acknowledged `file.push` primitives
inside the scoped RPC. Every transfer step rechecks file-pull permission and
human authority; the receiver requires file-push permission, the expected peer
and receipt, original ID, size, SHA-256 and unexpired retention. The owner
rechecks membership and authority before completing the request. Provider
membership queries run at admission and final acknowledgment; each chunk
rechecks local provider admission, binding and RBAC without repeating paginated
membership queries. Restart
invalidates pending receipts; interrupted staging is discarded. No provider
cache path crosses the protocol or becomes a remote filesystem lookup.

Verified bytes are retained under the execution profile's separate
`state/messaging-attachment-exports/` bounded original-file store, preserving
the original expiry. Each owner permits at most four outgoing snapshots and
four incoming transfers of 10 MiB concurrently, with five-minute deadlines.
Completed copies use the same 256-record/256-MiB cache and seven-day retention
as local originals, with one verified generated export per record. Transfer
and receipt handling add no SQLite writes (0 MB/day). The returned path is
generated on the execution owner; its backend's normal filesystem sandbox and
approval policy control the final user-selected save. No save path is accepted
by the transfer RPC. Provider originals and existing previews are unchanged.

Telegram's adapter uses `getFile` followed by an authenticated download. The
[hosted Bot API](https://core.telegram.org/bots/api#getfile) permits downloads
up to 20 MB and guarantees the generated download link for at least an hour;
the application retains its tighter 10 MiB intake limit. Neither the Bot API
download URL nor the bot token is exposed to agents. `pdfAnalysisEnabled`
controls PDF preview/input handling; it was never an original-file saving
switch, and exporting a retained original needs no new setting.

### Inbound (user message arrives at the bot)

```mermaid
sequenceDiagram
    participant User
    participant Platform as Platform<br/>(Telegram/Discord)
    participant Adapter as Provider Adapter
    participant Controller as MessagingController
    participant Automation as Automation Service
    participant Bridge as Backend Bridge
    participant Backend as Codex / Grok

    User->>Platform: types message / taps button
    Platform->>Adapter: webhook / gateway event
    Note over Adapter: capture PwrAgent receipt time,<br/>normalize and dispatch immediately<br/>(text/command/callback/media/lifecycle)
    Adapter->>Controller: handleInboundEvent(event)
    Note over Adapter: optional REST breadcrumb<br/>enrichment runs off admission path
    Controller->>Automation: match inbound automation triggers
    Automation-->>Controller: matched or not matched
    Note over Controller: authorize actor,<br/>resolve binding,<br/>turn admission
    Controller->>Bridge: turn/start, turn/steer, etc.
    Bridge->>Backend: protocol call
```

The adapter's job ends at "I converted a platform-specific event into a `MessagingInboundEvent`". `MessagingController` routes events to workflow owners; `MessagingInboundTurns` owns text/media routing, input preparation and turn startup. Queueing behind a busy thread depends on the backend. The desktop bridge sets `ownsTurnQueue` (`apps/desktop/src/main/messaging/desktop-backend-bridge.ts`), so the inbound owner submits the turn and the thread owner's FIFO queues it, the same FIFO desktop viewers read. The inbound owner queues the input itself (`queuePreparedInput`) only for a backend without that flag. Adapters must not call `turn/start` themselves.

Before ordinary text/media routing, the controller offers the normalized event
to desktop automations. Enabled inbound-message automations match on provider,
conversation, sender/bot identity, text filter, and thread-reply policy. A match
starts an automation run for the automation's assigned Agent thread and records
bounded source metadata for the prompt and read-only inspection tools. The run
executes on a separate headless thread, not in the Agent thread's turn queue;
see [automation-scheduling.md](automation-scheduling.md). This path is
intentionally separate from bound-thread user input: a Datadog Slack post can
start or queue an automation run without requiring that Slack channel to be
bound to the thread as a normal conversation.

### Outbound (agent produces output)

```mermaid
sequenceDiagram
    participant Backend as Codex / Grok
    participant Bridge as Backend Bridge
    participant Controller as MessagingController
    participant Producer as Producer<br/>(buildBindingStatusIntent,<br/>buildResumeIntent, …)
    participant Adapter as Provider Adapter
    participant Platform as Platform

Backend->>Bridge: turn/completed, item/agentMessage/delta, …
Bridge->>Controller: AgentEvent
Controller->>Producer: build…Intent({ …, capabilityProfile })
    Note over Producer: applyActionCapabilityLimits<br/>(truncate by priority,<br/>cap labels to maxLabelLength)
    Producer-->>Controller: MessagingSurfaceIntent (channel-neutral)
    Controller->>Adapter: deliver(intent)
    Note over Adapter: render to platform-native<br/>(inline keyboard / components / …),<br/>defensive caps as safety net
Adapter->>Platform: send message / edit / pin
```

**Key invariant:** the producer never sees the adapter, the channel kind, or any provider name. It receives a `MessagingCapabilityProfile` describing what the destination supports and adapts content to fit. Producers thread through the controller's `this.capabilityProfile`, which the controller reads once at construction from `options.adapter.capabilityProfile`.

Codex message phases normalize to `commentary`, `partial` (wire
`partial_answer`), and `final` (wire `final_answer`). Commentary and partial
answers are interim prose: desktop shows them during the turn and folds them
with completed work; messaging delivers completed interim items through the
Working Updates setting. Their deltas never enter the live answer stream.
The Codex adapter carries each item's phase onto its phase-less deltas in
memory until the turn ends. Unphased messages retain legacy answer-stream
behavior. An item completing, including a final answer item, does not complete
the turn; turn lifecycle events remain authoritative.

Cross-thread work uses explicit message origins, independently of the queue's
`origin` scheduling category. Queue-start notifications carry a display-only
`incomingWork` summary built from each grouped contribution and its own sender;
direct starts (including handoffs) publish `thread/incomingWork`. These summaries
show at most three contributions with 240-character snippets and 80-character
thread labels. They never replace admitted input, persisted message provenance,
or the full expandable desktop correspondence card. Federation forwards them as
thread-detail events; navigation-only subscribers receive no message snippets.

The receiving binding gets one incoming-work notice per admitted delivery,
including a steer into existing work. This is an actionable start notice, like
an automation start, so it remains visible at Working Updates **None**. Ordinary
user starts add no notice. Sender-side delivery receipts use the existing
Working Updates dial and coalescing policy; failures and held deliveries remain
visible so the operator can act. Receipts are identified by their system origin,
not by matching assistant prose, and never count as final assistant responses.
Receipts for a source turn that is no longer running use self-contained flush
windows: the window delivers its pending batch and removes its policy state.
They do not reopen the completed turn's working card. A new handoff republishes
its start notice after successful child attachment, using the same delivery ID
so bindings that already saw it do not receive a duplicate.
Internal Continue-after and PR resumptions retain their existing output policy
but use their structured provenance for the start label; configured automations
retain the automation label and delivery behavior.

Automation output actions reuse the same delivery boundary. `agent_context`
stores the run artifact for the assigned Agent's dynamic inspection tools.
`source_message` asks the messaging controller to render a short result and
deliver it relative to the source inbound event. The provider still owns final
platform translation, including source-thread targeting and broadcast flags.

Agent turns can also use the scoped `send_private_response` messaging tool for
an explicitly private terminal reply. The controller resolves the active
turn's inbound actor, asks only that provider's optional
`resolvePrivateConversation` hook for a normalized `dm` target, and sends the
message through the ordinary intent/delivery-budget path. Only a successful
private delivery suppresses the source-conversation final response. Provider
user IDs and DM routing remain validated and opaque inside the adapter; the
Agent cannot select an arbitrary recipient.

The scoped `rename_current_messaging_conversation` tool lets an Agent rename
only the messaging conversation or thread that started its active turn. The
controller passes the normalized source channel and opaque routing state to
the adapter's existing `setConversationTitle` capability; the Agent receives
no provider token and cannot select another channel. This is distinct from
renaming the PwrAgent thread. A successful tool rename persists the returned
title on the active binding and notifies desktop surfaces immediately;
provider title-change events continue to reconcile changes made elsewhere.

`get_current_messaging_surface` exposes rename discovery as two independent
facts under `conversationCapabilities.rename`: `supported` comes from the
provider's current-surface predicate, while `allowed` reflects the initiating
actor's `thread.settings.name` permission. Keeping them separate distinguishes
a provider limitation from an RBAC denial before the Agent attempts the tool.

`send_messaging_file` is the opt-in companion for generated files that are not
already in the assistant response (rendered PDFs, zips, installers). Do not use
it for images the model will embed in the final reply; those already mirror to
the current messaging surface. After an image send, the controller claims the
same assistant-image delivery signature so a later transcript embed does not
post the photo twice. The model
must call it with an absolute local path. The controller realpath()s the file,
refuses Codex/PwrAgent private storage, and only reads from the bound thread's
workspace or a PwrAgent generated-output (scratch project) directory. It then
size/type-checks the loaded bytes against the provider's `outboundAttachments`
profile and delivers a `MessagingFilePart` or `MessagingImagePart` only to the
active messaging origin. `get_current_messaging_surface` reports the same
`outboundAttachments` limits so the model can size a file before sending it.
Delivery sets `requireAttachments`, which Discord, Feishu, Mattermost, and
Slack honor by failing the delivery rather than letting a post stand in for an
attachment that never uploaded. Slack posts its message before uploading, so a
failure there still fails the tool call but can leave the caption posted.
Telegram and LINE need no flag handling: an upload failure already rejects the
whole delivery. `private=true` reuses the private-conversation resolver but
does not suppress the source reply.

A successful send writes an `outbound` row to the messaging activity log
(`send_messaging_file` payload, filename, size, media kind, source path), which
is what the Activity window's **Sent** group shows. Ordinary assistant replies
still write only per-platform response freshness, so that group stays a record
of deliberate agent-initiated sends rather than a copy of every reply.

Because Codex fixes a thread's dynamic-tool catalog at thread creation, the
controller also recognizes explicit private-response requests as a compatibility
path for older threads. It suppresses source output from the start of the turn
and privately delivers the final answer to the recorded actor. A failed fallback
withholds that answer and emits only a generic source error; an explicit tool
attempt keeps the tool's normal success/failure semantics.

Private messages carry controller-generated Agent attribution rather than a
provider-specific sender-name override. When delivery returns a normalized
reply continuation, the controller persists that exact native thread as a
binding to the originating Agent. Thread replies then route back to that Agent;
top-level DMs deliberately keep their normal default-Agent routing instead of
using ambiguous "last Agent wins" state.

The continuation binding is internal routing state: creating it does not emit a
user-facing bound/unbound transcript transition, and its status presentation is
on demand so the first reply does not insert a full binding card. Its normalized
conversation retains whether it lives inside a 1:1 DM so replies bypass
shared-channel authorization and mention-only response policy.
If the Agent sets `awaitReply`, that binding becomes a 24-hour one-shot callback
route. Its stored completion instructions are prepended to the private reply,
working and streaming output are withheld, and the final answer is delivered
back to the original source binding. Admitting the first reply revokes the
callback binding before another reply can queue against it, while the admitted
turn retains the captured return route until its final delivery completes.
Terminal private delivery also clears provider activity on both the source and
continuation surfaces and
suppresses later work events from re-arming that activity. Before it reports
success, the controller cancels queued and in-flight source streams, prose, and
tool updates and retracts any surface returned after cancellation.

### Proposed plan review

A turn that ends with a proposed plan shows the plan on each bound
conversation, followed by a card with **Approve** and **Request changes**. A
proposed plan is a transcript `plan` entry with markdown: a Codex plan item,
Claude's ExitPlanMode plan, an ACP markdown plan, or Grok's plan, rebuilt from
its plan.md edits. A turn's events only signal a proposal: a plan item, an
explanation-only `turn/plan/updated`, or a live tool item marked
`proposesPlan` (Grok's `exit_plan_mode`). At the end of such a turn, the
controller reads the end of the transcript once through
`readThreadPendingPlan`. Turns without a signal cause no read. The pending
plan is found with `@pwragent/shared/plan-review`, the rules desktop's plan
card uses.

The card is a questionnaire intent with a `planReview` marker. The interface
helpers `formatMessagingQuestionnaireText` and `messagingQuestionnaireActions`
draw it, so every provider renders it without changes. **Request changes**
moves the card to a notes stage, where the operator's next text reply supplies
the notes. Providers without buttons map the replies `approve`,
`request changes`, and `back`. Any other reply in the decision stage is an
ordinary message to the thread.

The decisions send the replies in `@pwragent/shared/plan-review-replies`
through `startPreparedInput`, the same path as any reply from the
conversation. A revision is sent in Plan collaboration mode on backends that
support it (`PLAN_MODE_BACKENDS`). The transcript records the reply, so
desktop's card shows the same decision. Before sending, the controller reads
the transcript again and sends nothing if the plan is no longer pending. The
card closes when the thread starts another turn, whether the plan was answered
from desktop or elsewhere, or work continued past it.

Changes to one plan's cards run one at a time and re-read the card first, so a
tap never reopens a card a reply or a turn start retired. Only one decision per
plan is sent at a time, even from two conversations bound to the thread.
Request changes and Back also check that the plan is still pending. The
controller tracks open cards in memory, so after a restart a card closes on the
next turn only once an operator has used it; an untouched one closes when
tapped. `messaging-plan-review-workflow.property.test.ts` models these rules.

## 1:1 controller:adapter mapping

Each adapter gets its own controller. Backend events broadcast to all controllers in parallel; each one decides whether the event is relevant to any of its bindings and renders to its own adapter.

```mermaid
graph LR
    subgraph Runtime["DesktopMessagingRuntime"]
        BB[Backend Bridge]
    end

    subgraph TG["Telegram pipeline"]
        TGC["MessagingController<br/>(profile = Telegram)"]
        TGA[Telegram Adapter]
        TGC --> TGA
    end

    subgraph DC["Discord pipeline"]
        DCC["MessagingController<br/>(profile = Discord)"]
        DCA[Discord Adapter]
        DCC --> DCA
    end

    BB -.broadcast AgentEvent.-> TGC
    BB -.broadcast AgentEvent.-> DCC
```

Why this shape:
- Each controller owns one capability profile, so producers can adapt deterministically.
- A thread bound to both Telegram and Discord renders independently per channel — Discord users see Discord-native buttons, Telegram users see Telegram-native buttons. No cross-channel contamination.
- Shared state lives only in the sqlite `MessagingStore` (bindings, browse sessions, callback handles). Both controllers read/write the same store but never reach into each other's runtime state.

### Routing identity for multiple connections

`MessagingChannelRef.connectionId` identifies a configured connection within a profile and provider. A connection keeps its opaque ID across display name edits and credential rotation for the same verified provider account. The ID is separate from a thread's Federation owner and from the provider account ID that protects retained request sources. Each stored binding and callback resolves within its own connection. Parent conversation lookup preserves that connection. Legacy records omit the ID and retain their established routing and deduplication keys.

Telegram supports two configured bots in a profile. The profile's messaging lease holder owns every adapter. A named adapter must authenticate via Telegram `getMe` and match its configured bot account before the runtime admits its connection stamp. Messages, callbacks, observed surfaces, automation sources, and retained requests carry that identity. Adapter replacement, delivery, and recovery resolve within the same registration. Disabled, removed, or unverified connections are unavailable. Set up a different bot under a new ID and approve its audience separately.

The first explicit save verifies the bots and writes encrypted `telegramBotToken:<connectionId>` slots before publishing the TOML connection list. Retries reuse the reserved IDs. The original bot keeps its existing settings, credential slot, and unscoped routes for downgrade. A missing scoped credential prevents that connection from starting. Named bindings, callback handles, retained requests, pairing records, and attachments live under `state/messaging-connections/`. Named automation definitions place their routes in a separate payload field and are skipped by older readers. A configured automation source or destination must name an exact connection, and source deduplication retains the established singleton key format. The Automations editor's Bot pickers write that exact ID, and the original bot's choice leaves it absent. A removed or disabled bot stays selected and shows as unavailable, and its catalogs, topics, pairing codes, sender suggestions, and replays never fall back to the original bot.

### Telegram pairing grants

Telegram pairing codes use the bot account as their namespace. Approval checks the live adapter and rechecks the saved or environment-provided credential inside the profile database transaction that grants access and consumes the request. Both the active Settings writer and the bootstrap writer use that database for profile secrets.

The runtime loads grants for the bot account on the same credential it passes to Telegram. Rotating that bot's token keeps its grants. A different bot gets its own grant set. Settings can revoke a grant for its exact account, and manual allowlists retain their existing profile-wide behavior. Pairing grants are stored separately from those allowlists, so an older client does not load them as profile-wide access. Requests lacking account evidence require a fresh code before approval.

For a named Telegram connection, the pairing record and the grant are in that connection's store. Approval requires the running verified adapter and a matching configured credential. Approving a person grants the built-in Power User role within that connection. Approving a group allows the conversation while each interactive actor still needs access. Singleton RBAC attachments and its implicit Admin mode apply only to the original route.

## Callback delivery models

Different platforms deliver button clicks back to the bot through different transports. The interface is the same on PwrAgent's side (`MessagingInboundEvent.kind = "callback"`), but the adapter has to bridge whatever the platform does:

| Provider | Transport | Listener |
|---|---|---|
| Telegram | Long-poll callbacks via `grammy` | The same connection used for `posted`-style events. |
| Discord | Gateway component-interaction events via `discord.js` | The same gateway connection. |
| **Mattermost** | **Out-of-band HTTP POST** to a URL the bot supplies as `integration.url` on each rendered button | **A small HTTP listener bound to `127.0.0.1:<port>`** inside the adapter package. Production deployments expose it through Cloudflare Tunnel or Tailscale Funnel; the listener never binds to a public interface. HMAC-signed `integration.context` defends against forged callbacks (the platform doesn't sign them). |
| Slack | Socket Mode events via `@slack/socket-mode` | The outbound WebSocket carries message events, button clicks, slash-command payloads, and Agent Session stop/title events. No public callback URL is needed. Operators create a **customer-owned** Slack app from the versioned official manifest next to this provider (`packages/messaging/providers/slack/manifests/`). PwrAgent does not ship a shared Slack app or client secret. Events API inbound is not implemented; leftover `inboundMode=events` configs are coerced to Socket Mode. |
| Feishu / Lark | Persistent connection via `@larksuiteoapi/node-sdk` | The outbound SDK WebSocket carries message events and interactive-card callbacks by default. Webhook mode remains as a fallback for deployments that explicitly choose an HTTP callback URL. |
| LINE | Signed webhooks via `X-Line-Signature` | LINE is webhook-only. The adapter verifies the HMAC-SHA256 signature over the raw body before parsing, then normalizes message/postback/follow/join events. Production deployments expose the localhost listener through the same tunnel pattern as Mattermost. |

Inline-stream providers don't need a listener — clicks ride back over their existing connection. HTTP-callback providers need an authenticated, tunneled listener; Mattermost signs the intent, action and render time with a persistent deployment secret. Each one-shot button also carries a signed random nonce. After authorization the adapter atomically consumes that nonce in the handle store before dispatch. A retry gets the same HTTP acknowledgment even if dispatch failed. The controller can still resolve the handle to identify the original pending intent.

Mattermost accepts one-shot buttons for 15 minutes from rendering and allows up to one minute of forward clock skew. Older buttons without a nonce must be rendered again for one-shot actions. Explicit refresh and navigation controls remain reusable for 30 days. See [`docs/messaging-platform-integration.md`](messaging-platform-integration.md) for the recommended Cloudflare Tunnel + Zero Trust deployment posture and the Tailscale Funnel free-ish alternative.

Every provider persists callback handle records with the same delivery-scoped model: the platform payload contains a compact opaque handle, while the sqlite store record includes the semantic action, delivered conversation, full allowed actor set, and routed binding id (`intent.audit?.bindingId ?? intent.bindingId`). Callback handles use a long shared TTL so pinned/status buttons survive idle time and restarts; pending approvals, browse sessions, and other domain records enforce their own expiry after the handle resolves. This keeps restart, fan-out delivery, and rebind cleanup behavior consistent across Telegram, Discord, Slack, Mattermost, and LINE.

## Capability profile

Providers declare what they can render. Producers consume the declaration to adapt output. No producer ever branches on a channel name.

### What a profile declares

```typescript
type MessagingCapabilityProfile = {
  // omit `actions` for text-only providers (e.g., a future Signal adapter)
  actions?: {
    maxActions: number;          // Discord: 25, Telegram: 100
    maxActionsPerRow: number;    // Discord: 5, Telegram: 8
    maxRows?: number;            // Discord: 5, Telegram: unlimited
    maxLabelLength: number;      // Discord: 80, Telegram: 64
    supportsStyles: boolean;     // Discord: true, Telegram: false
    supportsDisabled: boolean;
    supportsLayoutHints: boolean;
    maxCallbackPayloadBytes: number;
  };
  text: {
    maxLength: number;
    encoding: "utf8-bytes" | "utf16-units" | "characters";
    markdownDialect: "plain" | "html" | "slack-mrkdwn" | "discord-markdown" | "markdown";
    supportsCodeBlocks: boolean;
    supportsBold: boolean;
    supportsItalic: boolean;
    supportsLinks: boolean;
    supportsInlineCode: boolean;
    maxCaptionLength?: number;
    supportsMessageEdit: boolean;
  };
  inboundAttachments?: { /* user-upload limits */ };
  outboundAttachments?: { /* file-delivery limits for artifacts and media */ };
};
```

Each provider declares its own profile literal at the top of its `*ProviderAdapter` class. Discord and Telegram declarations live at:
- `packages/messaging/providers/discord/src/discord-adapter.ts:236-265`
- `packages/messaging/providers/telegram/src/telegram-adapter.ts:339-372`

### What producers consume

```mermaid
graph LR
    Profile["adapter.capabilityProfile"] -->|construction| Controller["MessagingController.capabilityProfile"]
    Controller --> Producer["Producer<br/>(e.g. buildBindingStatusIntent)"]
    Producer --> Apply["applyActionCapabilityLimits(actions, profile)"]
    Apply --> Truncate["truncateActionsByPriority<br/>(drop lowest-priority)"]
    Apply --> Label["truncateMessagingLabel<br/>(cap to maxLabelLength)"]
    Truncate --> Result["Adapted MessagingSurfaceIntent"]
    Label --> Result
    Result --> Adapter["adapter.deliver(intent)"]
```

`applyActionCapabilityLimits(actions, profile)` does both action-count truncation (by priority) and label-length truncation in one pass. It returns `[]` when the profile declares no `actions` capability — the caller is then expected to render text-only.

`MessagingSurfaceAction` carries a `priority?: number` field. **Lower numbers are higher priority.** Actions without an explicit priority are treated as lowest (dropped first). Status card example:

```typescript
const actions = [
  { id: "status:model", label: "Model", priority: 4 },
  { id: "status:reasoning", label: "…", priority: 5 },
  // … 8 more …
  { id: "status:stop", label: "Stop", priority: 1 },     // always kept
  { id: "status:refresh", label: "Refresh", priority: 2 },
  { id: "status:detach", label: "Detach", priority: 3 },
];
```

On a hypothetical 5-button provider, `Stop` / `Refresh` / `Detach` / `Model` / `Reasoning` survive truncation; the rest drop and remain accessible via text-reply fallback.

### Page-size adaptation

The resume browser computes its page size from the profile rather than a constant:

```typescript
const pageSize = capabilityProfilePageSize(
  profile,             // adapter's declared profile
  navActionCount,      // 5 for Prev/Next/Projects/New/Cancel
  RESUME_BROWSER_MAX,  // soft cap of 8 to keep UX readable
);
```

For Discord (`maxActions: 25`) and Telegram (`maxActions: 100`) this resolves to the soft cap of 8 — preserving the established UX. A provider with tighter limits gets fewer items per page automatically. A text-only provider returns a larger page size (20) since there are no buttons to budget against.

The handoff branch picker uses the same helper with a two-pass calc: try `navActionCount = 3` first (Back/Refresh/Cancel only), and if branches don't all fit on one page, recompute with `navActionCount = 5` to leave room for `Previous` and `Next` on middle pages.

### Adapter-side defensive caps

Producers should already have applied all limits before the intent reaches the adapter. The adapter still enforces them as a safety net:

```typescript
// inside Discord buildDiscordComponents
const maxActions = profile?.actions?.maxActions ?? 25;
const maxLabelLength = profile?.actions?.maxLabelLength ?? 80;
const items = actions
  .filter((action) => !action.disabled)
  .slice(0, maxActions)
  .map((action) => ({
    component: { label: action.label.slice(0, maxLabelLength), ... },
  }));
```

If the producer respected the profile, the slices are no-ops. If the producer somehow emitted too much, the adapter clips it rather than letting the platform reject the request. The numbers come from the same profile the adapter declared, so producer and adapter caps stay in sync.

## Architectural principles

These rules exist to make adding the next ten messaging platforms a quiet, mechanical exercise. Every line of platform-branching code in the desktop or interface layer is a future bug; every direct DB import inside a provider is a future migration mess. Treat them as non-negotiable.

### Thread state ownership

- Messaging bindings store routing identity, authorization, surfaces,
  callbacks, pending intents, deliveries, and preferences.
- Messaging status resolves current thread facts from the desktop navigation
  snapshot and runtime activity state.
- Provider adapters receive semantic intents and never import desktop
  thread-state modules.

#### Bound-reply admission is targeted

An ordinary reply to an existing binding does not build a navigation snapshot.
`MessagingController` asks `DesktopMessagingBackendBridge` for one
`MessagingThreadAdmissionState`, which combines:

- the bound thread's durable overlay (execution mode, model, reasoning,
  service tier, fast mode, Agent/handoff origin);
- its last-observed thread-list summary — from the thread-list cache while that
  is warm, and otherwise from the thread information store, which every turn,
  status, and permission-mode notification would otherwise have emptied out
  from under a status card;
- the registry's per-thread active turn, queued permission mode, and queued
  turn projections; and
- the equivalent targeted owner read for a federated binding.

That projection is sufficient for permission/full-access policy, message
origin, occupancy, queue admission, and turn settings. It deliberately carries
no PR lookup, Git working-state probe, launchpad hydration, directory-fleet
walk, or connected-peer enumeration. The shared turn FIFO remains the final
race-safe admission authority if activity changes after the targeted read.

Every prepared input, including an async-question answer whose steer failed,
goes through the owning backend's `startTurn` admission. Messaging reports a
queued answer only after that owner accepts it into `ThreadTurnQueue`. A busy
refusal is a failed send; messaging does not create a second admission FIFO.
`MessagingTurnAdmission` only coalesces inbound events and tracks starts in
progress. `MessagingTurns` projects bus activity and reconciles late start
acknowledgements; it owns no dispatch timers.

If cancelling an owner queue entry succeeds but steering and replacement
admission both fail, `MessagingQueueRecoveries` holds that input for explicit
Retry, Steer or Cancel. Its per-entry reducer owns the exclusive retry receipt,
failed retry, terminal cleanup and late notice surface. Held inputs have no
ordering or automatic drain. Acceptance transfers the input to the owner FIFO;
shutdown retires the held records. No additional persistence is involved.

After routing and permission checks, an idle target gets a bounded typing
lease before the controller awaits backend startup. MCP preparation, a cold
provider, and the activity API response must not delay the first activity
request or prevent backend submission. This preparation lease does not invent
an active backend turn. Failed or queued attempts release it without stopping
another preparing attempt or a working turn. The accepted turn retains its
normal activity signal, including retrying a failed preparation request.

`messaging-first-typing.property.test.ts` checks the transport request boundary
with deferred startup and API responses, injected time, and a 100 ms budget
after admission with input debounce disabled. The configured 500 ms input
debounce is separate. Its provider model also requires a late failed response
to affect only the lease that issued it, never a replacement lease.

Full navigation remains appropriate for explicit browse, monitor, picker,
handoff, review, and on-demand rich status workflows. Automatic status-card
updates and thread-state bus fan-out reuse the targeted projection instead of
turning a single-thread notification into a fleet refresh.

#### Directory Git-status cache and refresh policy

Directory status has two cache layers with different jobs:

- `GitDirectoryService` keeps a 3-second in-memory per-path cache. It dedupes
  concurrent/repeated Git probes and branch-inventory reads. It is not the
  navigation freshness policy.
- The overlay store keeps the last successful directory projection. Broad
  snapshots serve this projection immediately and consider it fresh for five
  minutes. Five minutes is based on the product interaction boundary: an
  untouched directory is ambient navigation context, while focused and
  mutation-sensitive actions have targeted refresh paths.

A broad snapshot schedules at most four stale directories at once and never
awaits that batch. Registry scheduling coalesces each directory while its probe
is pending. Selecting a thread explicitly requests its directory keys; rapid
forced requests for the same key coalesce inside a 3-second post-completion
window. Launchpad materialization and branch-sensitive workspace operations
perform their own targeted fresh read, while turn completion, branch updates,
and Git-mutating commands refresh the affected thread/worktree/PR projections.

This policy is interaction-driven. It adds no polling timer and no timer-driven
SQLite writes; persistence changes only when a scheduled targeted or bounded
background probe completes.

#### Thread working-state refresh policy

Per-worktree working state (dirty files, unpushed commits, base-branch drift)
follows the same shape. A broad snapshot serves the durable per-worktree cache
and treats an entry as fresh for 30 seconds — shorter than the directory TTL,
because working state has to catch out-of-band terminal and IDE edits.

Each such snapshot schedules at most eight stale worktrees per round and never
awaits them. Never-probed worktrees are selected first, then the oldest probe
rotates forward, so a fleet larger than one round still converges. Registry
scheduling coalesces each worktree while its probe is pending, and in-flight
worktrees are excluded before the batch cap so a saturated round still reaches
the paths behind it. The cap bounds one round, not the process: concurrent
snapshots can each hold a round, and per-worktree coalescing is what keeps them
from probing the same path twice. `close()` drains the live rounds.

Two lanes drive this: the registry's background lane above, which serves
messaging commands and federated viewers, and the renderer's navigation lane in
`ipc/app-server.ts`, driven by the local window's snapshot polling and by
turn/commit events. They are separate schedulers on purpose — different clocks,
different triggers — but they are not allowed to disagree about what is stale,
so they share two things:

- **One policy.** `app-server/thread-working-state-refresh-policy.ts` owns the
  TTL, the batch size, the freshness predicate, and the selection order. Each
  lane keeps only what is genuinely its own: the registry resolves threads to
  worktree paths and applies the review picker's multi-project narrowing; the
  renderer decides whether a round is the capped automatic one or a focused
  single-worktree one.
- **One cache.** The registry owns the in-memory map, exposed read-only through
  `getThreadGitWorkingStateCache()`, and
  `rememberThreadGitWorkingStateCacheEntry` is the only writer. It stamps
  `fetchedAt` strictly above the entry it replaces — two lanes can land in the
  same millisecond, and the renderer ignores an update whose stamp does not
  advance — writes the durable row, and publishes
  `navigation/threadGitWorkingState/updated` so a probe from either lane
  reaches already-open surfaces instead of waiting for the next full snapshot.

The one seam left unshared is the in-flight set: each lane tracks its own
pending worktrees, so the two can briefly probe the same path at once. Whichever
lands first makes it fresh for the shared window, so the other lane's next round
skips it.

One caller does await the fleet, through
`hydrateThreadGitWorkingStates(..., { probeMissing: true })`: the messenger's
review picker. `findPreferredReviewWorkspaceCwd` and `buildReviewBranchOptions`
read `thread.gitWorkingState` to choose a workspace and infer a base branch, so
the picker cannot race the background refresh. Requests opt in with
`GetNavigationSnapshotRequest.probeWorkingStates`, and only that path narrows to
multi-project threads — a single-directory thread's review target needs no
working state to disambiguate it. The background lane covers every thread,
because it feeds the chips every thread shows.

### Single platform-agnostic detach pipeline

The detach flow — retire the channel's status surface, revoke the binding in the store, deliver a "Thread detached" confirmation — has exactly one implementation: `MessagingBindingService.runDetachPipeline`. `MessagingController` routes every detach origin (Discord `/detach`, Telegram `/detach`, the desktop right-click "Unbind" chip, future archive-on-delete flows, future "Unbind all") through this owner.

The pipeline is platform-agnostic because the only platform-shaped seam is `adapter.deliver(intent)`, which every adapter already implements as part of the inbound-message contract. **A new platform inherits detach for free** by registering as an adapter — no detach-specific code is required in any provider, controller, IPC handler, or runtime call site.

If you find yourself writing `if (binding.channel.channel === "discord") …` or wiring up a per-platform "tell platform X about detach" method, stop: the pipeline already does this through the generic adapter dispatch. Add the missing capability to the adapter contract instead.

### Bus-driven cross-layer coordination

Layers above the controller (Electron IPC handlers, desktop windowing code, future CLI / scheduled-task entry points) **must not import controller classes or call controller methods directly**. They emit events on the runtime bus; the runtime fans them out to whichever controller's adapter scopes the affected binding's channel.

Two reasons: it prevents circular references between IPC and controller modules (IPC imports runtime, runtime imports controller; controller never sees IPC), and it stops every new caller from learning the per-platform layout. The right-click "Unbind" handler does not look up `DiscordMessagingController`; it calls `runtime.requestBindingRevoke({ bindingId, thread, origin: "ui" })` and the runtime routes by binding metadata.

Available command-bus entry points today, all on `DesktopMessagingRuntime`:

| Method | Origin examples | Direction |
|---|---|---|
| `requestBindingRevoke(req)` | UI context-menu unbind (`ui`), a peer's Unbind (`peer-ui`), future archive flow on a single binding | caller → controllers |
| `requestBindingRevokeAllForThread(req)` | Future "Unbind all" context-menu item, implicit unbind on thread archive | caller → controllers |
| `notifyBindingsChanged()` | Controller mutations after bind/sync/detach | controllers → renderer |

**Direction-typed events.** Each topic flows in one direction only. `notifyBindingsChanged` is mutation-broadcast (controllers and the runtime fallback emit; renderer subscribes). The two `request*` methods are commands (callers emit; controllers handle). Do not invert either — a command that broadcasts to the renderer becomes a state-mutation race; a mutation event that controllers subscribe to becomes a re-entrancy footgun.

If no controller's scope matches a `request*` event (messaging is disabled, or the platform's adapter failed to start), the runtime falls back to a store-only revoke so the renderer chip clears regardless. Best-effort platform notification, guaranteed local cleanup.

A request that names a `thread` revokes the binding only while that thread shows it as its chip (`isBindingShownOnThread`, the same rule the navigation chip builder uses). A binding that belongs to another thread, or one that drives a peer's thread from here, is reported as not revoked and left alone.

### Unbinding a peer's thread

A binding chip on a thread owned by another machine is that machine's binding: the owner's messaging runtime holds it and posts the platform confirmation. The viewer never revokes it locally. When the operator picks **Unbind from <Platform>** on such a thread — in a local window's remote row or in a remote viewer window — `MESSAGING_UNBIND_THREAD_CHANNEL` forwards it to the owner over Federation as `backend.revokeThreadMessagingBindingV1` (`apps/desktop/src/main/messaging/thread-binding-revoke-federation.ts`). A request that names no thread stays on this machine in every window: it comes from Settings' route list, which shows this machine's routes.

- **Transport.** Over PWF3 the viewer sends the `messaging.unbind` command (MESSAGING v3, `DesktopRemoteBackend.revokeThreadMessagingBindingV1`); over legacy Federation it sends the RPC. Both call the same owner operation. The command requires the `turn_control` and `messaging_route` grants, and its receipt lets the viewer recover an answer lost with the connection instead of asking twice.
- **Fields.** `UNBIND_MESSAGING_THREAD_FIELD_POLICY` (`packages/shared/src/contracts/messaging-binding-revoke.ts`) classifies every field of the IPC request. The binding id, connection id, backend and thread id travel; the viewer's `federationTarget` never does. The viewer and the owner both read the request through `readFederationRevokeThreadMessagingBindingRequest`, so the RPC carries exactly the forwarded fields. A test holds the native command's schema to the same list.
- **Owner policy.** The router requires the `turn_control` grant (the grant that already lets a peer archive, which revokes the same bindings), contained peers are denied, and PWF3 checks that the named thread originates on the owner. The owner then runs the request through its own `requestBindingRevoke` with origin `peer-ui` and the thread scope above, so the platform-side "Thread detached" confirmation and `notifyBindingsChanged` behave exactly as a local unbind does. The viewer's navigation refresh picks up the change through the owner's bindings revision.
- **Capability.** The owner advertises `messaging_binding_revoke_v1`. The renderer offers the item only while the owner is connected and advertises both the capability and `turn_control` (`messagingUnbindOffered`); an older owner hides it instead of failing.
- **Failures.** The viewer reports an offline owner, an owner without the capability or grant, an outcome the owner did not confirm, and a binding that is already gone (`revoked: false`) as notices instead of silently doing nothing.

### New-thread backend selection is pre-thread state

`/new`, **New** from `/help`, and `/resume --new` all enter the same
new-thread browse session. Before rendering the project picker, the
controller asks the backend bridge for current backend summaries and
keeps only backends that are available, can create threads, and have at
least one available execution mode. If none qualify, the controller
returns a recoverable error instead of silently falling back to stale
launchpad defaults.

The selected backend lives on `MessagingBrowseSessionRecord`, not on
binding preferences. It is seeded from the desktop launchpad sticky
default when that backend is usable, otherwise from the shared backend
resolver's fallback. With one usable backend the Start Card shows no
provider control. With multiple usable backends it shows a **Provider**
action that opens a single-select picker. Changing Provider normalizes
pending model, reasoning, service-tier, and fast-mode choices against
that backend's advertised `launchpadOptions`, then re-renders the Start
Card with only supported controls.

Pending new-thread settings that mirror desktop launchpad settings
flow through `MessagingBackendBridge.updateDirectoryLaunchpad` with
`stickySettingsChanged: true`, so messaging and desktop launchpads share
the same sticky defaults. Existing bound-thread status-card changes do
not use this path; they remain thread-scoped mutations such as
`setThreadModelSettings`.

When the first prompt arrives, the controller revalidates the selected
backend before materializing or starting the thread. The resulting
binding stores the backend as immutable thread identity. After that,
there is no Provider button; the bound-thread status card only reports
which backend owns the thread.

Messaging's existing-thread, new-thread, and reviewer model pickers use
`buildModelMenu` through `messaging-model-menu.ts`, matching desktop catalog
order and superseded-model rules. **Other** (Claude: **Other Models**) opens
a second page with a **Back** button. New threads and reviewers offer Codex
model providers as named groups that open their own model pages; existing
Codex threads offer only their own provider's models. Each list paginates
within the adapter's action budget. Page navigation travels in callback
values, so the same menus work across providers without adapter branches.

### ACP runtime modes

- Messaging renders ACP runtime modes as a distinct action family, separate
  from permission controls.
- Runtime-mode choices come from advertised ACP modes or configuration options
  categorized as `mode`.
- Privileged ACP runtime selections use the existing Full Access warning before
  they are applied.

### Managed conversation lifecycle

- Channel monitoring subscriptions remain separate from thread-topic fanout.
- Managed conversation operations use normalized channel references and opaque
  routing state.
- Desktop messaging owns topic registries, thread-topic links, cleanup
  proposals, and approvals.
- Cleanup begins as a dry-run proposal and executes only explicitly approved
  items.
- Telegram topic management covers known or adopted topics because the Bot API
  cannot enumerate every historical topic.
- Telegram topic inventory is local and includes only owned, observed, linked,
  or explicitly adopted topics.
- Bots cannot list every historical forum topic through the Telegram Bot API.
- Deleting a topic requires approval for that specific proposal because
  Telegram deletes its messages.
- Monitor fanout is explicit and reuses one topic per thread within each
  supergroup.

### Permission-mode queue audit messages

When a user toggles a thread's permission mode (Default Access ↔ Full Access) while a turn is running, the registry queues the change at the resume boundary instead of applying it immediately. The messaging controller surfaces this lifecycle in the bound conversation as audit chat messages, so users on Telegram and Discord see the same story the desktop transcript tells:

```
⏳ Permissions queue: Default Access → Full Access.
   Will apply at end of current turn.   [Cancel]

(turn ends)

🔓 Permissions changed: Default Access → Full Access at 2:19 PM (submitted)
```

If the user clicks Cancel before the turn ends, the controller edits the queued message in place to:

```
✕ Cancelled queued permissions change (Default Access → Full Access)
```

The lifecycle uses three bus events from the registry:

- `thread/executionMode/queued` — controller posts a fresh audit message with a Cancel button. The button's `actionId` is `permissions:queue:cancel:${queueId}` so subsequent clicks route deterministically to `cancelThreadExecutionModeQueue` on the registry.
- `thread/executionMode/queueCleared { reason: "cancelled" | "applied" }` — controller edits the previously-posted message to the cancelled-or-submitted state. The `MessagingController.pendingQueueAuditMessages` map keyed by `${backend}:${threadId}` holds the message reference between post and edit.
- `thread/executionMode/updated` — fires immediately before `queueCleared { reason: "applied" }`. The controller's existing `refreshStatusSurfacesForThread` handler picks this up and re-renders the status card, which now shows the new applied mode (the queue is gone).

Edit-failure on Telegram/Discord falls back to posting a fresh message via the existing `delivery.fallback: "present_new"` policy on the `MessagingDeliveryIntent` shape — same pattern as approval surfaces and status cards.

The status card label adapts when a queue is pending: `Permissions: Default Access → Full Access (queued)` instead of just `Permissions: Default`. The label is computed from `MessagingResolvedThreadState.queuedExecutionMode`, which in turn is sourced from `NavigationThreadSummary.queuedExecutionMode` on the snapshot.

### Providers never touch persistence directly

Provider packages under `packages/messaging/providers/*` **must not** import any of:

- `apps/desktop/**` (any path)
- `better-sqlite3`, `drizzle`, or any DB driver
- The desktop store implementation (`apps/desktop/src/main/state/messaging-store-sqlite.ts`)
- Any module that exposes raw SQL or schema definitions

Providers receive persistent state only through opaque interfaces declared in `@pwragent/messaging-interface` — today that's `MessagingCallbackHandleStore` (`resolveCallbackHandle` / `upsertCallbackHandle`), and `MessagingAdapterState.opaque` for routing/surface state that the workflow layer echoes but never parses. New persistence needs become new interface methods, not new tables.

This is enforced by package boundaries (`pnpm lint:boundaries`) and reinforced in [`packages/messaging/AGENTS.md`](../packages/messaging/AGENTS.md). The reason matters as much as the rule: providers come and go, the schema is shared, and a provider that owns its own table effectively owns a piece of the desktop migration plan it has no business owning. Keep the seam at the interface, not the database.

## Canonical command catalog

The channel-neutral command surface — `resume`, `new`, `status`, `detach`, `monitor`, `p` (send a saved prompt), `help` and the rest — is defined in a single catalog at [`apps/desktop/src/main/messaging/core/messaging-command-catalog.ts`](../apps/desktop/src/main/messaging/core/messaging-command-catalog.ts).

Four things consume the catalog:

1. **The controller's `handleCommand` dispatch.** `matchMessagingCommandVerb` resolves an inbound `MessagingInboundCommandEvent.command` to a known verb (or `undefined` for unrecognized commands). Verbs in the catalog dispatch to typed handlers. Unknown slash text in a bound conversation routes to the bound thread.
2. **The user-facing `/help` body.** `formatMessagingCommandHelpBody` derives the plain-text command list from the catalog so adding or renaming a verb in one place updates the help text everywhere it's rendered. The body avoids Markdown markers because confirmation surfaces render as plain text on some providers.
3. **The `/help` action row.** `paginateHelpCatalog` + `buildHelpActions` render one `command:<verb>` button per catalog entry on the current page, with generic two-column row hints for providers that support compact button rows. Pages overflow with capability-aware Prev/Next/Cancel navigation when the catalog grows past the profile's action budget; for today's small catalog every button fits on one page and no nav row is rendered. The `Resume` button is styled primary to match the previous single-button shape; `New` jumps directly to the existing backend-aware new-thread browser mode; everything else is neutral. Pagination is **stateless** — the next/previous page index travels in `action.value.pageIndex` and comes back through `MessagingInboundCallbackEvent.value`, so the controller can re-render without persistent session state (unlike the resume browser which uses a `MessagingBrowseSessionRecord`).
4. **Provider adapters that register native slash commands.** Today each adapter maintains its own list (`packages/messaging/providers/discord/src/discord-commands.ts`, `packages/messaging/providers/mattermost/src/mattermost-commands.ts`). A future refactor can collapse those onto the shared catalog so a new verb only requires touching one file. Until then, adapter-side lists must stay in sync with the catalog by convention.

To add a new canonical verb:

1. Add an entry to `MESSAGING_COMMAND_CATALOG` with a stable `verb` string and a one-line description.
2. Bump the `MessagingCommandVerb` union type.
3. Wire a handler branch in `MessagingController.handleCommand` that calls `matchMessagingCommandVerb` and dispatches.
4. For each provider adapter that registers native slash commands, add the verb to its own canonical-bases array (Discord's `DISCORD_APPLICATION_COMMANDS`, Mattermost's `CANONICAL_COMMAND_BASES`, etc.).

The help surface and unknown-command fallback automatically pick up the new verb from the catalog — no string-list to update separately.

### Review command and tool routing

- Messaging owns only explicit control commands; unknown slash text routes to
  the bound thread.
- Bare `/review` opens a target picker instead of selecting a review target
  implicitly.
- The picker supports current changes, base branch, commit, and custom
  instruction targets.
- `/review --pr <url>` targets one attached pull request. `/review --pr 12 13`
  starts one combined review of two attached PRs. Use PR numbers, GitHub.com
  PR URLs, or a mix, separated by spaces or commas. A number must identify a
  single attachment. A combined review takes two to eight distinct PRs from one
  repository and uses the PwrAgent Sub Agent or Claude Code's `/code-review` on
  a Claude thread with a compatible owner. See [review targeting](review-targeting.md#reviewing-several-pull-requests-together).
- For a locally owned thread, a review request queues behind an active turn
  and starts after that turn completes successfully. A federated PR review
  submits to the bound thread's owner.
- `start_review` uses the shared Agent-tool catalog and rejects duplicate
  requests by call identity.

## How to add a provider

The full hands-on walkthrough — including a capability-profile workshop, the inbound/outbound translation tables, the callback-handle round-trip pattern, and the Cloudflare-Tunnel deployment guidance for HTTP-callback platforms — is in [`docs/messaging-adding-a-provider.md`](messaging-adding-a-provider.md). The formal contract every adapter must satisfy is in [`docs/messaging-adapter-contract.md`](messaging-adapter-contract.md). At a high level:

1. Create `packages/messaging/providers/<channel>/` with its own `package.json` and `tsconfig.json`. Depends only on `@pwragent/messaging-interface` and the channel's own SDK.
2. Implement the adapter shape: `start(listener)`, `stop()`, `deliver(intent)`, `downloadAttachment?`, `setConversationTitle?`.
3. Declare the `capabilityProfile` literal at the top of the class with real numbers researched from the platform's docs.
4. Translate inbound platform events into `MessagingInboundEvent`. Authorize on stable platform user IDs. Use compact opaque callback handles persisted in the messaging store with delivery-scoped record IDs.
5. Translate outbound `MessagingSurfaceIntent` into platform-native messages. Apply defensive caps from the profile. Stay channel-neutral — the workflow logic in `MessagingController` should not need any changes.
6. Add to `apps/desktop/src/main/messaging/provider-loader.ts` so the desktop runtime can load it.
7. Export `validateCredentials(config)` from the package barrel using the platform's real SDK in a non-disruptive smoke-check call (e.g. `grammy.Bot.api.getMe()` for Telegram, `discord.js.REST.get(Routes.oauth2CurrentApplication())` for Discord). Add a `<Channel>CredentialValidationConfig` type to `packages/messaging/interface/src/index.ts` and extend `CredentialValidationRequest` in `apps/desktop/src/main/messaging/messaging-runtime.ts` with the new channel branch. The desktop runtime dynamically imports the provider package on first Test click, so the Settings → Connection-test button stays decoupled from boot-time provider load. Full contract: [`docs/messaging-adapter-contract.md`](messaging-adapter-contract.md) § "Credential Validation".
8. Tests cover: command normalization, authorization, callbacks, markdown rendering, long-text chunking, inbound media handling, restart-safe binding behavior, capability-profile reads in the formatter, and `validateCredentials` ok / failed / unset paths.

## File map

| Path | What's there |
|---|---|
| `packages/messaging/interface/src/index.ts` | Generic types, `applyActionCapabilityLimits`, `truncateActionsByPriority`, `capabilityProfilePageSize`, `truncateMessagingLabel`, `layoutMessagingActionRows`, intent shapes, callback-handle store contract |
| `packages/messaging/interface/src/testing.ts` | `PERMISSIVE_CAPABILITY_PROFILE` for test mocks. Imported via `@pwragent/messaging-interface/testing`. **Production code must not import from this path.** |
| `packages/messaging/interface/AGENTS.md` | Package guidance |
| `packages/messaging/providers/<channel>/src/<channel>-adapter.ts` | The adapter class, capability profile declaration, inbound event translation, outbound intent rendering |
| `packages/messaging/providers/<channel>/src/<channel>-formatting.ts` | Pure formatters that turn intents into platform-native components/text. Reads the profile for layout caps. |
| `packages/messaging/providers/<channel>/src/validate-credentials.ts` | Top-level `validateCredentials(config)` exported from the package barrel. Stateless smoke check using the platform's real SDK (`grammy.Bot.api.getMe()`, `discord.js.REST.get(Routes.oauth2CurrentApplication())`, …). Driven by Settings → Connection-test via `DesktopMessagingRuntime.requestCredentialValidation`. Contract: [`docs/messaging-adapter-contract.md`](messaging-adapter-contract.md) § "Credential Validation". |
| `packages/messaging/providers/mattermost/src/mattermost-callback-server.ts` | (HTTP-callback providers only) Localhost-bound HTTP listener with HMAC verification — bridges out-of-band button clicks back into the controller. |
| `apps/desktop/src/main/messaging/messaging-runtime.ts` | Constructs one controller per adapter, wires backend events |
| `apps/desktop/src/main/messaging/core/messaging-controller.ts` | Workflow logic — turn admission, picker state, status card, handoff flow, audit |
| `apps/desktop/src/main/messaging/core/messaging-command-handlers.ts` | Command dispatch, schedule management, help, review entry, Claude continuation and monitor/default-agent command routing through lazy typed workflow ports |
| `apps/desktop/src/main/messaging/core/messaging-command-context.ts` | Narrow command store/backend collaborators and exact workflow port signatures; reads remain late bound |
| `apps/desktop/src/main/messaging/core/messaging-command-helpers.ts` | Pure command parsing and shared message-origin attribution used by command and inbound workflows |
| `apps/desktop/src/main/messaging/core/messaging-browse-workflow.ts` | Presents and retires resume, Agent and default Agent browse sessions. Owns render cancellation and shares the bounded query pool with the handoff picker. |
| `apps/desktop/src/main/messaging/core/messaging-handoff-workflow.ts` | Presents workspace handoff choices, validates confirmations against live binding and workspace facts, and coordinates migration and status updates. |
| `apps/desktop/src/main/messaging/core/messaging-thread-settings.ts` | Owns chat-based model, reasoning, execution, ACP runtime, and response settings. Uses the binding service for persistence and status surfaces and the owning backend for thread mutations. |
| `apps/desktop/src/main/messaging/core/messaging-review-workflow.ts` | Review picker, workspace/target/reviewer choices, capability checks, pending records and accepted-review confirmations; backend admission owns execution |
| `apps/desktop/src/main/messaging/core/messaging-review-context.ts` | Narrow review store/backend collaborators and six lazy host ports with preserved receiver and error boundaries |
| `apps/desktop/src/main/messaging/core/messaging-agent-tools.ts` | Agent tool dispatch, retained destinations, attachment/rename workflows, private responses and file/PDF tool orchestration; existing owners keep turn state, delivery and binding effects |
| `apps/desktop/src/main/messaging/core/messaging-agent-tool-context.ts` | Narrow store/backend/adapter collaborators and 27 lazy host ports, preserving current stores, optional getters and error boundaries |
| `apps/desktop/src/main/messaging/core/messaging-agent-tool-helpers.ts` | Pure origin/location projections, private-reply snapshots, image aliases and PDF tool validation shared with the facade |
| `apps/desktop/src/main/messaging/core/messaging-monitor-workflow.ts` | Bound and conversation monitors, timer resources, topic observation, cleanup proposals and per-thread fanout; turn state and the detach pipeline stay with their existing owners |
| `apps/desktop/src/main/messaging/core/messaging-monitor-context.ts` | Narrow store/backend/adapter ports, live turn-state and disposal reads, and seven lazy host ports |
| `apps/desktop/src/main/messaging/core/messaging-monitor-helpers.ts` | Pure monitor preferences, topic identities/proposal formatting, navigation identities and permanent-target classification |
| `apps/desktop/src/main/messaging/core/messaging-assistant-streams.ts` | Assistant stream buffering, serialized delivery per stream, terminal flush and private-response cancellation. The backend event router requests operations without accessing the stream collections. |
| `apps/desktop/src/main/messaging/core/messaging-outbound-delivery.ts` | Routes outbound intents, admits them through the provider budget and lane, selects the live adapter, and records delivery and permanent-target failures. |
| `apps/desktop/src/main/messaging/core/messaging-plan-review-workflow.ts` | Proposed plan review cards: presentation after a plan turn, Approve and Request changes replies, staleness check, closing on the next turn |
| `apps/desktop/src/main/messaging/core/messaging-pending-request-workflow.ts` | Pending-request presentation reservations, approvals, questionnaires and async answer settlement; canonical turn and admission effects use their existing owners |
| `apps/desktop/src/main/messaging/core/messaging-pending-request-context.ts` | Six store methods, three backend methods and 22 lazy host ports with original signatures, receivers and error boundaries |
| `apps/desktop/src/main/messaging/core/messaging-pending-request-helpers.ts` | Approval response context and questionnaire answer encoding |
| `apps/desktop/src/main/messaging/core/messaging-new-thread-workflow.ts` | Pre-thread backend selection, Start Card, launch options, sticky updates and permission/runtime gates; first-prompt admission remains in the inbound owner |
| `apps/desktop/src/main/messaging/core/messaging-new-thread-context.ts` | Narrow new-thread store/backend collaborators and eleven lazy host ports; current stores, clocks, settings and optional methods are read at call time |
| `apps/desktop/src/main/messaging/core/messaging-callback-handlers.ts` | Callback dispatch, approval identity, browse/help navigation, queue/status controls, risk confirmations, monitor actions and private replies |
| `apps/desktop/src/main/messaging/core/messaging-callback-context.ts` | Lazy callback collaborators and exact workflow/data ports; queue and private-response state remain in their existing owners |
| `apps/desktop/src/main/messaging/core/messaging-callback-helpers.ts` | Pure callback payload readers, surface/owner identity checks and provider-aware new-thread option normalization |
| `apps/desktop/src/main/messaging/core/messaging-binding-service.ts` | Binding creation, metadata, preferences, status surfaces and their render lock, name sync, binding audits and the single detach pipeline |
| `apps/desktop/src/main/messaging/core/messaging-binding-context.ts` | Narrow store/backend/adapter ports, lazy configuration and exact workflow collaborators for binding effects |
| `apps/desktop/src/main/messaging/core/messaging-binding-helpers.ts` | Targeted thread projection, conversation labels and workspace handoff context |
| `apps/desktop/src/main/messaging/core/messaging-inbound-turns.ts` | Text/media routing, default-Agent admission, input preparation, turn startup, pending prompt buffers and admission timing |
| `apps/desktop/src/main/messaging/core/messaging-inbound-context.ts` | Lazy store, backend, adapter, configuration and exact workflow ports for inbound effects |
| `apps/desktop/src/main/messaging/core/messaging-turn-state.ts` | Pure turn reducer, bus lifecycle projection and start-acceptance reconciliation; owner-core owns draining |
| `apps/desktop/src/main/messaging/core/messaging-queue-recoveries.ts` | Explicitly held failed recovery input, exclusive retry receipts and terminal cleanup; no admission FIFO |
| `apps/desktop/src/main/messaging/core/messaging-inbound-helpers.ts` | Command parsing, private-response request recognition, turn settings and launchpad/environment projections |
| `apps/desktop/src/main/messaging/core/messaging-access-control.ts` | Actor admission, capability and federation gates, retained-source authorization, dynamic-tool attribution, and Full Access policy/warnings |
| `apps/desktop/src/main/messaging/core/messaging-access-context.ts` | Lazy access-policy, store and adapter collaborators, plus exact delivery, pending-intent and origin-reading ports |
| `apps/desktop/src/main/messaging/core/messaging-access-helpers.ts` | Full Access defaults and warning presentation selection |
| `apps/desktop/src/main/messaging/core/messaging-command-catalog.ts` | Canonical command catalog (verb + description), `matchMessagingCommandVerb` for dispatch lookup, `formatMessagingCommandHelpBody` for `/help` body generation, `paginateHelpCatalog` + `buildHelpActions` for the paginated command-button row |
| `apps/desktop/src/main/messaging/core/messaging-renderer.ts` | Producers for thread picker, confirmation, questionnaire, error |
| `apps/desktop/src/main/messaging/core/messaging-status-card.ts` | Producers for status card, model picker, reasoning picker, handoff overview/branch-picker/confirmation |
| `apps/desktop/src/main/messaging/core/messaging-skills-browser.ts` | Producer/helpers for status-card skill browsing, search results, selected-skill confirmations, and skill-prefix formatting |
| `apps/desktop/src/main/messaging/core/messaging-resume-browser.ts` | Producer for resume browser (`/resume`) — picker pagination, project/thread filtering |
| `apps/desktop/src/main/messaging/core/messaging-approval-renderer.ts` | Producer for approval prompts |
| `apps/desktop/src/main/messaging/core/messaging-attachment-processor.ts` | Inbound attachment normalization (size caps, MIME sniffing, image conversion) |
| `apps/desktop/src/main/messaging/core/messaging-store.ts` | Persistence interface (bindings, browse sessions, callback handles, pending intents) |
| `apps/desktop/src/main/state/messaging-store-sqlite.ts` | Sqlite implementation of the store |

## Cross-references

- [`docs/messaging-rbac.md`](messaging-rbac.md) — the RBAC capability layer: permission catalog, built-in roles, resolution semantics, enforcement surfaces, audit
- [`docs/messaging-adding-a-provider.md`](messaging-adding-a-provider.md) — hands-on walkthrough for adding a new platform adapter
- [`docs/messaging-platform-integration.md`](messaging-platform-integration.md) — operator setup, command surface, button layout policy, Cloudflare-Tunnel / Tailscale-Funnel deployment for HTTP-callback providers
- [`docs/messaging-adapter-contract.md`](messaging-adapter-contract.md) — the formal contract for new platform adapters
- [`packages/messaging/AGENTS.md`](../packages/messaging/AGENTS.md) — package boundary rules and enforcement

## Blocked to-do starts

A blocked Start Thread card puts **Review blockers** ahead of navigation and
configuration controls, including on providers with a one-action budget. Each
blocker view shows the full requirement and offers Next blocker and Back / Refresh.
Start prerequisites can be explicitly acknowledged with **I completed this
prerequisite**, using `thread.control.organize`; inspection requires
`thread.status.view`. Other blocking items direct the operator to desktop To-dos.

Acknowledgement carries the shown item text and card revision. The workflow
re-reads the bound thread's open cards; the owner also checks the revision and
requirement inside the checkbox transaction. Stale acknowledgements refresh
without checking a replacement. Acknowledging completion never dispatches the
card: Start becomes available only after all prerequisites are checked, and
retains the existing new-thread, remote-scope and Full Access gates. Starting
and unknown-outcome launch records cannot be modified through blocker callbacks.
