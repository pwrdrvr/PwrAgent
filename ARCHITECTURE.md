# Architecture

This document is the engineer's first pass through PwrAgent. It covers the
process model, where data lives, how messaging is layered, and the
dependency rules that keep the codebase navigable. For the user-facing
pitch, see [README.md](README.md). For day-to-day development setup, see
[CONTRIBUTING.md](CONTRIBUTING.md).

Desktop and Outpost both call `startOwnerServices` in
[`apps/desktop/src/main/owner-services.ts`](apps/desktop/src/main/owner-services.ts).
This composition root constructs the backend registry, federation, messaging,
automations and other profile services, installs tool and peer handlers, and
defines their shutdown order. Owner getters throw before the root starts.
Each host supplies `OwnerHostServices` for presentation, broadcasts, secrets,
images and operating-system services. The shared root is Electron-free.

## Process model

Desktop's `src/main/index.ts` delegates to the Electron bootstrap in
[`src/main/shell/index.ts`](apps/desktop/src/main/shell/index.ts), which calls
`startOwnerServices(createDesktopOwnerHostServices(), ...)`. The React renderer
reaches owner services through the Electron IPC adapters in `shell/`. Outpost
runs the same owner services in a Node process with a Codex-only execution policy.

```mermaid
graph TB
    User[User]
    Renderer["Renderer<br/>React UI"]
    Main["Main process<br/>Electron"]
    CLI["Outpost CLI"]
    NodeHost["Outpost owner<br/>Node"]
    CodexProcess["Codex app-server<br/>managed process"]
    ACPAgents["ACP coding-agent CLIs<br/>Grok · Gemini · Kimi · Qwen"]
    Adapters["Messaging adapters<br/>Telegram / Discord / Mattermost / Slack"]

    User --> Renderer
    Renderer <-->|IPC bridge| Main
    CLI <-->|Local Unix socket| NodeHost
    Main <-->|JSON-RPC over stdio| CodexProcess
    NodeHost <-->|JSON-RPC over stdio| CodexProcess
    Main <-->|ACP over stdio| ACPAgents
    Main <-->|long-poll / WS / HTTP| Adapters
    NodeHost <-->|long-poll / WS / HTTP| Adapters
```

Each host runs its own process-local owner services and provider connections.
PR #3600 moved Outpost to the shared owner runtime.
[`packages/pwragent/scripts/build.mjs`](packages/pwragent/scripts/build.mjs)
calls `buildHeadless` from
[`apps/desktop/scripts/build-headless.mjs`](apps/desktop/scripts/build-headless.mjs)
in portable mode. The builder bundles
[`src/main/headless/index.ts`](apps/desktop/src/main/headless/index.ts) as
`packages/pwragent/dist/index.js`, with ESM chunks, worker entries and runtime
metadata alongside it. `pwragent serve` loads that entry from
[`packages/pwragent/src/daemon.js`](packages/pwragent/src/daemon.js). The daemon
handles the owner lock, Codex sandbox preflight, local socket and signals.
`startHeadlessHost` creates `OwnerHostServices` for Node and calls
`startOwnerServices` in active-profile mode. Socket requests go through
`handleOutpostCommand` to the shared registry and federation services.

**Local script boundary**

The desktop and headless owners launch a fresh `script-executor.js` worker per
run. QuickJS runs inside WebAssembly with a 16 MiB allocator limit and a
512 KiB stack. The owner enforces the wall deadline independently and terminates
the worker on every exit. There is no native execution fallback. Only the owner
holds the caller, authorization checks, revision, cursor and abort controller.

Protocol v1 uses JSON tuples. A request carries version, consecutive sequence
number starting at one, exact operation and payload. A reply carries version,
request sequence, outcome and data. Requests are limited to 64 KiB and replies
to 256 KiB. A run has at most 64 calls, including denied and invalid attempts,
eight decision calls and one prompt. The eighth validation error disconnects
the run. Invalid frames, unknown operations and that validation limit quarantine
the published revision. A permission denial never grants a retry extra rights.

Quarantine is local to the active profile. Each incident creates a separate
file under `state/script-quarantine/<revision>/active/<runId>.json`. The
owner checks for active markers before starting, dispatching and replying.
When an owner records a violation it also cancels its other live runs of
that revision in the same profile. The incident contains
identifiers and the violation category only. Recovery requires local profile
write authority and a reason. The maintenance command
`node scripts/recover-script-quarantine.mjs <profile-directory> <revision> <runId> "<reason>"`
archives that incident with the OS user and time before removing its block.
An incomplete marker is archived byte-for-byte as base64. If recovery stops
after archiving, retrying verifies the original audit against the active
incident before removing the marker. Other incidents remain active. Neither
the script SDK nor MCP exposes recovery. Fixture-only `script_test` runs
disconnect on violations without reading or changing live quarantine state.

A few invariants worth knowing up front:

- The renderer may only import `@pwragent/shared` from the workspace.
  Everything else is gated behind IPC.
- Coding-agent stdout is protocol-only. Child diagnostics go to stderr so
  they cannot corrupt Codex or ACP framing.
- One messaging adapter, one controller, one capability profile. See
  [Messaging layer](#messaging-layer) below.

Codex authentication remains Codex-owned. ACP agent authentication and
conversation storage remain owned by the installed CLI. PwrAgent persists the
session metadata and desktop overlay state needed to locate and present those
threads without duplicating full provider transcripts in sqlite.

Codex configuration overlays are process-local arguments on the profile's
single App Server connection. `models.codex.config_overrides` in PwrAgent TOML
maps to `models.codex.configOverrides` in settings patches/projections; the
settings resolver supplies its ordered `key=value` strings to
`buildCodexClientArgs` as individual `-c` arguments. Codex owns value parsing and
config precedence. PwrAgent validates the envelope and reserves its approval,
sandbox-mode, PATH and CODEX_HOME launch keys (including parent-table writes).
No overlay is written to the selected Codex home. Existing per-thread protocol
settings still override process defaults; overlays do not migrate saved thread
model selections or add model capability metadata.

Ephemeral Codex helpers share that App Server with interactive threads. Title
and structured-object generation (including data-only Token Miser helpers) and
Star Map intake compose their existing `thread/start.config` with
`features.hooks = false` and `notify = []` on both primary and legacy attempts.
The composer preserves the rest of each feature table and the helper's MCP and
execution restrictions. Ordinary start, resume, and fork requests retain their
configured hooks and notifications, including user-facing Agent/manager threads
and automation coding threads. Helper policy is scoped to the helper request.

Overlay changes enter the existing provider fingerprint/invalidation path and
reconnect Codex at an idle boundary, then resolve the current overlay again.
Invalid edits retain the config store's last-known-good snapshot; a cold start
with invalid config and no such snapshot cannot launch Codex using defaults.
The setting is additive, so there is no legacy field to migrate or dual-write.
Clearing it with an empty array restores ordinary launch arguments. Overrides
are plaintext configuration, including in process arguments; provider secrets
belong in environment variables referenced by Codex's `env_key` or
`env_http_headers`. No new periodic or per-turn persistence is introduced.

On macOS the desktop host prepares Computer Use's MCP launch configuration at
the thread request boundary, covering start, resume and fork. Codex's protocol
supplies plugin activation and the installed version; the adapter preserves
that version's manifest environment and tool restrictions. Only the stock
`cua_repl` launcher is adapted, with the plugin's own Node executable retained
as `node_repl`'s immediate parent for Sky's authentication. The override lives
in the thread request: no Codex config, plugin files, signatures or installed
helpers are changed. Disabled plugins, custom MCP commands, helper threads,
headless hosts and other platforms retain their existing launch behavior.

## Research runs

An optional Open Math Harness process adapter imports versioned swarm records or
dispatches execution through an explicitly configured, separately managed bridge.
The owner probes ordinary model functions before dispatch, journals intent before
effects, commits each bounded source page with its cursor, and retains unknown
outcomes without replay. Source identities and verdicts cannot create PwrAgent
threads or reviews. See [the process contract](docs/research-harness-adapter.md)
for capability separation, provenance, workspace confinement and measured budgets.

Research runs attach an objective, approaches, shared findings and submissions
to a coordinating thread. The owner composition root constructs
`ResearchService` from `packages/owner-core` with desktop execution ports and a
profile-scoped `ResearchStore`. Research is for every local backend: Codex,
Claude and ACP threads can coordinate a run. Workers are ordinary managed
handoffs in the coordinator's backend; their identities are journaled before
their first model turn starts. A worker's turns are recognised by the IDs its
provider reports. The one ID ignored is the registry's stand-in,
`pending:<threadId>`, for a turn its provider has not named yet; an ACP turn
keeps its own `pending:<session>:<time>` ID from start to end
(`researchTurnIsPlaceholder`). The
operator chooses how many workers run at once and which limits the run has: a
time limit for the run, a per-worker time limit, and a total worker time. A run
has none unless they set one, and an unset limit arms no timer and writes
nothing. The owner admits no more than that worker count and stops the run when
a limit they set is reached. Completed workers free slots for explicit item
assignments while the run is open. A research worker cannot create another
research run or delegate additional managed workers through `handoff_task`.

Every limit is counted on the wall clock. A worker's turn is timed from when it
is seen running until it is recorded ended, failed or stopped; the approach
record carries the running part's start, the time a restart cut off, and the
worker's finished time, so no read replays the journal (`researchWorkerTime`).
A turn cut off by a quit or crash counts until the next process takes the run
over, because nobody saw it end, and a resumed worker continues that turn. The
per-worker limit stops one worker with a note on its approach and the run goes
on; a cut-off worker already past it at takeover is stopped for that reason,
not offered for resume. Lowering the limit stops every worker already past it,
including one whose resume message is still queued or being sent: the message
is withdrawn, so the worker starts no further model turn. Total worker time
ends the run as a deadline does, with the reason `Total worker time reached`.
Only the operator changes a running run's bounds, from its card: one `bounds`
event holds all four as they now stand, and the header reads the latest one
through a partial index. The time limit counts from the run's start; a limit or
total already passed is refused.
Lowering the worker count stops nobody holding a slot and starts nobody new
until fewer than the new count hold one. A change is one commit (16,480 observed
WAL bytes); a worker stopped at its limit writes its own stop instead of its
turn's end, plus the run's exhaustion when it was the last. At twenty of each a
day that is about 0.8 MB/day. Timers write nothing until they fire.

The Research panel binds its exact objective, worker count, limits and
workspace choice to an in-memory request before submitting it to the
coordinator. That request is caller-scoped, single-use and expires after five
minutes without admission. It is neither persisted nor federated. The owner's
snapshot reports the caller's unexpired request so the panel can show it as
waiting to start, and the operator can withdraw it; a withdrawn, replaced or
expired request refuses a later `research_start`. Neither path writes. Research is
an opt-in, default-off experiment stored as `experimental.research_enabled`.
Its context-rail tab, MCP catalog, IPC and dispatch require only this flag, for
every local thread. Codex threads are offered the five ordinary functions
`research_start`, `research_read`, `research_update`, `research_search` and
`research_assign` through the on-demand catalog, with no eager exemption.
Claude and ACP threads receive the tools from the PwrAgent MCP server.
Codex models without native tool search can use portable Code Mode. Before
preparing a native Codex run, the owner checks for the recorded `research_start`
tool, the thread's PwrAgent MCP transport, or negotiated catalog refresh. A
frozen Codex thread without a record of the tool needs a new thread. Calls
require a live turn on the owning instance. Disabling Research fences
admissions immediately and stops owned active runs through the existing
cancellation lifecycle.
Retained evidence is preserved for re-enabling. Missing or malformed flags
remain off, and stale loaded schemas cannot bypass the live gate.
Disabling a three-worker run uses the existing five-commit stop budget,
127,720 WAL bytes (approximately 0.128 MB/day at one active disable per day).
Unchanged disabled settings and idle checks introduce no research writes.

The Research window lists every run on the profile, where the context-rail
panel shows only one thread's. It is one auxiliary window per app, opened from
the panel, and it reuses the panel's run card, views and item detail at full
width with an inspector for the selected item. It starts no runs: a run still
starts from its coordinating thread. Research IPC admits it as a local owner
window (`isLocalResearchWebContents`) for reads, review, stop, finish,
reconcile and evidence; a federation viewer is still refused, and starting or
importing a run stays with the main window. One owner read,
`ResearchService.profileRuns`, returns 50 run summaries a page, ordered by
attention group and then newest first, with each group's total and a keyset
cursor. The group is `researchRunAttention` in `packages/shared`: *needs you*
(an unknown or unconfirmed Harness outcome, or candidates awaiting review with
no worker running), *live*, or *retained*. The store ranks by the same rule in
SQL, and a differential property test over generated journals holds the two
together. The read writes nothing. Each run's contents are still read as its
coordinating thread through the member-checked per-run reads, so the window
adds no second authority. The main process labels each row with the thread's
last-observed title and first linked directory; that label is not ownership
proof. The window re-reads the list, as far as it was loaded, on any research
change event, because a run can move between groups.

`research_runs`, `research_events` and `research_workers` retain PwrAgent-owned
structured state, not provider transcripts. Each mutation compares the
journal revision and appends its command identity in one transaction. Reads
and duplicate deliveries write nothing. Worker start/end events, explicit
research operations and run boundaries write; streamed tokens do not. The
checked-in SQLite budgets cover those boundaries. Recovery validates the
owner's PID, runtime instance ID and start time against the existing profile
marker. A different live process retains authority.

A native run outlives its process. Quitting or crashing ends the worker turns
in flight and nothing else: `close` writes nothing for a native run, and the
next process to launch, or to record on the run, takes it over with one
`adopted` event. That event names the new holder and each worker that was
mid-flight; a worker with a thread becomes stopped and `interrupted`, and no
model work is replayed. The run stays running, and any time limit keeps
counting on the wall clock, so a limit that passed while nobody held the run
ends it at launch. `resume` is an operator or coordinator command: one
`resumed` event returns each named worker's slot, then each is messaged in its
own thread and is running again when its turn is seen to start. A turn the
operator starts in a worker's thread resumes it the same way. A run with
workers waiting to be resumed is not exhausted, unless their work has closed:
`researchApproachResumable` is the one rule, and resuming all workers skips the
closed ones. Taking a run over also ends any revision delivery whose turn the
gone process had started, so that worker's slot is free to resume. A resume
message the worker's queue still holds is withdrawn when the run stops. Taking
a run over is one commit per live run per launch (32,960 observed WAL bytes). A
resume of eight workers is nine commits (206,000 bytes): one that returns their
slots and one per worker for the turn its message started. That is about 2.4
MB/day at ten of each, on launch and operator action only. A Harness run still
becomes interrupted when its process ends, because its bridge ended with it.

Who may record on a run is `researchRunHeldBy` in `packages/owner-core`. The
process holding a run always may. A restart is a new process, so a later one
may once the holder is gone: the operator and coordinating thread are the
same, and nobody else could record on it. That covers reviewing candidates,
assigning, resuming, stopping and finishing a native run, and reviewing,
finishing or reconciling a retained Harness one. A live Harness run of a dead
process is not held by anyone until recovery at the next launch retires it. A
run that ended as interrupted or exhausted can be completed once a candidate
is accepted; that appends the outcome and stops nothing. Snapshots, change
pages and the run list report `writable` by the same function, reading
liveness once per distinct owner. A review plus a finish on a retained run is
two commits (41,200 observed WAL bytes), on operator action only: about 0.82
MB/day at twenty a day. Older journals without a process
start time cannot prove live ownership and are treated as a gone holder. Revision
queue receipts identify exactly which pending sends a
run may cancel. An unknown cancellation outcome keeps the run stopping.
Synthetic pending turn notifications do not establish worker identity. A
caught start error cannot establish non-admission: its worker stays unknown,
retaining capacity and deadline enforcement until trusted evidence arrives.

Revision requests reserve capacity before delivery. Pending, queued and
unresolved revisions retain their approach's slot even after its current
turn ends; exact queue admission and terminal receipts reconcile that work.
The reservation is projected with the approach in the journal transaction,
so reconstruction and focused headers enforce the same worker limit.
Overlapping revision requests for one worker are rejected until its prior
delivery settles. Cancelling a focused approach settles the selected item as
well as any source item awaiting that assignment's cancellation.

The journal is the source of truth and is append-only. Everything a read or
a command needs is projected in the same transaction as each journal event,
and nothing on a command, turn or read path replays the journal:

- `research_runs` holds each run's `status` and `reason`, written by the same
  `UPDATE`.
- `research_items` holds approaches, findings and candidates. `version` is the
  seq of an item's last change, indexed by `(run_id, version, item_id)`.
  Approaches also carry `occupies_slot` and their worker thread.
- `research_deliveries` holds the latest receipt of each revision delivery.
- `research_workers` holds membership.

`ResearchService` validates a command against these rows: the run header, the
items the command names, slot counts, and the open deliveries. Idempotency is
one indexed lookup of the command ID. `projectResearchRun` remains the
definition of what the projections must hold. Oracle tests compare the
stored reads against it: after every generated step, the reads of the run
that step changed, and at the end of each generated run, every record of
every run. A differential test runs each generated command through the
earlier replay-based service too.
Replay remains available as `ResearchService.read` for recovery and tests; no
command, observer or view calls it.

An existing item is updated by a statement that names only the indexed columns
that changed, because SQLite rewrites every index covering a column in a `SET`
list. A database that predates a projection gains it in one transaction at
schema initialization, with its backfill, so a projection is either absent or
complete. Reads never repair or write.

Search, summaries, board pages and single-item reads query these records.
Search pages share a SQLite read snapshot and use revision-bound cursors.
Search returns at most twenty compact IDs and excerpts. Single-item reads
include only the selected record, its source approach and focused assignment.
Mutations return compact receipts.

The coordinator can assign an open item to a new managed child. Its durable
intent reserves a worker slot, and membership is recorded before its first
turn. The child receives IDs and loads the item itself. Claims and progress
require the item's current version; stale updates cannot overwrite another
claim. Work completion leaves evidence and candidate review unchanged.
Cancellation remains requested until the exact assigned turn has ended or
acknowledged interruption; unknown starts or stops retain their slot. An
exhausted run can be explicitly continued within its original deadline.

The checked-in budgets measure one commit for a finding or progress update,
including its projections, and zero commits for reads, search or redelivery.
A small finding measured 41,200 observed WAL bytes: approximately 59.3 MB/day
at one aggregate finding per minute. A progress change measured 24,720 bytes
(35.6 MB/day at one per minute). No per-token or idle writes are introduced.
Actual WAL volume depends on payload size and page layout. A queued revision
measured three commits and 82,400 WAL bytes for review, intent and receipt;
its two exact queue boundaries add two commits and 57,680 bytes. At one
revision per ten minutes across all workers that is approximately
20.2 MB/day. Repeated or unrelated queue events write nothing.

The renderer reads research through IPC. It serves local threads of every
backend; federation viewers must use the owning instance. The owner
announces each change as `research:changed { backend, threadId, runId,
revision }`. A change that names no run (the operator's waiting request)
carries only the thread.

- `research:snapshot` returns the thread's run summaries in one query, the
  operator's waiting request and the runs the window may write. With a
  `runId` it returns that one summary.
- `research:changes { runId, sinceRevision }` returns the run's header state
  and only the items whose `version` is above `sinceRevision`, ordered by
  `(version, item_id)` in pages of at most 500. Its last page carries, for each
  approach that changed, its contribution count and newest six leaves for the
  Map. A caller ahead of the run is told to start again from nothing.
- `research:search` pages the unfiltered Findings list, newest first, twenty
  at a time. A filter reads nothing: the window's store holds every item, so
  the view matches the filter against what each finding's card shows (kind,
  text, approach title, evidence paths and the line for a related finding)
  and draws the matches twenty at a time.
- `research:events` pages Activity, at most 200 events, newest first, while
  the Activity view is open. Journal entries never change once appended, so a
  `beforeSeq` page stays valid while the run grows.

The window keeps one store per run on screen, keyed by item ID
(`ResearchRunStore` in `packages/shared`). `ResearchSync` applies a change to
the run on screen as one delta read, patches the run's summary from the
delta's header state, and reads one summary for a change to another listed
run. A change to a run it does not list reads the list, which the owner
bounds and orders. It
reads all pages of a sync before showing any of them, so the panel never
shows a run part way through. The first open of a run reads it in pages. A
failed read is retried by the next change event. All of these reads make zero
commits.

Graph edges represent recorded assignments and contributions, and finding relationships
identify their source explicitly. Review acceptance is a coordinator or
operator judgment, never formal verification. Open Math Harness execution
and Lean verification remain separate adapter milestones.

## Git information reads

Navigation Git information goes through main-process stores. Directory enrichment
is owned by `main/git-info/directory-store.ts`, shared by production Codex clients.
Its filesystem observation and Git subprocess implementation live under
`git-info/private/`; dependency-cruiser rejects imports of those probes from
outside the store layer. Renderer imports of main-process implementations,
`child_process`, Dugite, simple-git, and isomorphic-git are forbidden too.

`GitReadCache` owns admission before any I/O. Directory enrichment reuses confirmed
results for one second and negative or unconfirmed results for five seconds.
After that window, filesystem identity decides whether Git needs to run. External
branch changes therefore become visible on the next admitted read; missing paths
and failed probes retry after the negative window. No watcher or timer is required.
When a worktree's `.git` file names a missing `.git/worktrees/<name>`
directory, a non-directory, or an admin directory with no `HEAD` entry,
enrichment keeps the inferred repository path and skips Git. Later admitted
reads detect repairs. Git resolves symbolic `HEAD` entries whose filesystem
targets are missing. With Git discovery overrides, admitted reads use Git
to identify both the branch and the checkout.
`GitDirectoryService` and `GitWorkingStateService` use the same admission primitive
for their status reads, retaining their three-second default freshness windows.

Callers may report `userAction`, but cannot demand a bypass by deleting cached
status. The stores share one process-wide allowance of ten user refreshes,
refilling at one per second on a monotonic clock. In-flight reads coalesce before
spending a token. An exhausted allowance falls back to normal cache freshness;
cold or expired entries still load normally. Errors identify the caller and path,
rate-limited to one log per ten seconds with suppressed denials counted. Actual
mutation events may invalidate affected working state. Admission state is entirely
in memory and adds no SQLite writes.

Sidebar stack checkout discovery has its own Git-backed inventory cache in
`StackReader`. Cold paths and paths without a reusable filesystem witness
require live Git. The shared Git runner admits at most 32 sidebar checkout
starts per rolling two seconds across all observations and backend scopes.
Excess work waits in FIFO order before acquiring a PR metadata process slot.
A circuit warning identifies the observation, backend and checkout operations,
at most once per 30 seconds of pressure. Owner events cancel obsolete passes,
and Git admission checks the owner version for silent overlay changes. Current
passes keep their progress while waiting, including final relationship checks.

An admitted user refresh also refreshes branch/worktree inventory beneath the
directory status cache. Automatic forced scheduling carries no user intent and
does not spend the user allowance.

Startup and visible navigation build membership from cheap provider rows and
saved relationships. For raw Codex folders, the directory store uses bounded
filesystem reads to group ordinary checkouts and linked worktrees. It keeps the
provider folder when discovery is ambiguous and leaves branch verification to
selected-thread reads. Navigation can reuse completed Git-enriched lists.
Directory actions that require verified checkout membership request Git
enrichment in a separate index read. They take a new filesystem observation
before reusing verified directory facts and leave sidebar membership untouched.
Archive and Mark Read check that the displayed and verified memberships agree.
Group archive planning uses the shared index for thread ancestry.

## Thread state and lifecycle

### Runtime and refresh

- Navigation snapshots own thread summaries, ordering, unread state, and
  selection metadata.
- Selected-thread session state owns transcript history, active-turn state,
  approvals, and lazy skill state.
- Active selected threads consume thread events incrementally instead of
  rereading complete transcripts after each event.
- Cached inactive threads use summary freshness before full transcript
  hydration.
- Electron main normalizes provider events into stable transcript contracts
  before the renderer consumes them.
- Plan updates are first-class transcript entries rendered inline in
  conversation chronology.
- Questionnaire requests keep separate renderer state and return
  protocol-shaped answer maps.
- Thread history archival and worktree snapshot archival use distinct APIs and
  provider-specific restore paths.

### Archived worktree removal admission

Each cleanup queue batch builds one fleet index
(`apps/desktop/src/main/app-server/archive-cleanup-fleet-index.ts`) from one
complete read of active and archived identities and overlays across Codex,
Claude and ACP, without Git enrichment. Within the batch, every writer and
notification that already fences removal marks the identity it changed, and
only that identity is read again: Codex `thread/read`, the ACP session, the
Claude store and its overlay. A change that names no identity, or more changed
identities than a quarter of the fleet, requests another complete read. Marks
carry epochs, so a read that began before a newer change cannot settle it.

The index maps canonical paths to identities. Discovery and admission for a
checkout see only identities whose workspace is the checkout, inside it or
above it, plus every identity whose workspace or external marker cannot be
resolved, and only the paths of each that relate. Within a batch, preliminary
discovery for one checkout is shared until a row it covers changes or a row is
written near it. Otherwise scoped Git observations stay job-local. Broad repair
discovers candidates across all archived workspaces with one complete,
uncached read, then processes that candidate list through queued removals.
The serial empty-container pass retains its fleet index between candidates.
When admission reuses the index, it rechecks the candidate's archived
membership. Codex uses one archived page scoped to the provider cwd. If that
page has more results and does not contain the owner, admission reads the
complete fleet again. Claude and ACP recheck the owner by identity.
Adapters without paged archive discovery keep their aggregate read contract.
The fleet index is the only inventory shared within a batch.

Removal admission never uses preliminary evidence. Before each removal it
reads the Codex rows changed since the index's watermark, newest `updated_at`
first, five rows a page for at most twenty pages. It rereads the overlay of
every related identity. It compares two change tokens for writers outside this
process: SQLite `PRAGMA data_version` for the overlay store, and the Claude
session directory's inode and timestamps. It reads the complete fleet again
when a token moved, when the provider cannot order by `updated_at`, when the
changed rows exceed the pages, or when a path-scoped workspace write touched
the checkout. Archived siblings that share the checkout are resolved here,
while it exists; after removal a symlink to it dangles. The reservation, the
lifecycle fences and the assertions before `git worktree remove` are unchanged.

What the reservation serializes, and what it cannot:

- PwrAgent's own writers (`withArchiveWorkspaceWrite`,
  `withThreadWorkspaceMutation`, `withThreadLifecycleMutation`) register before
  their first await. A reserved removal refuses an intersecting controlled
  write; an observed change revokes the admission, and the final assertion
  keeps the checkout.
- A provider notification revokes an admission for its identity, but one that
  arrives after the final assertion cannot stop `git worktree remove`.
- A Codex thread another client starts in, or moves into, the checkout without
  notifying this process is seen only if it advanced `updated_at` before the
  admission's recency read. External `thread/unarchive` also advances it:
  protocol-only captures on 2026-11-05 with Codex 0.160.0 and 0.163.0 confirmed
  visibility from another App Server's `thread/list` with
  `sortKey: "updated_at"` and `useStateDbOnly: true`, both before and after
  restarting the restoring client. `thread/resume` by ID or archived path and
  `thread/fork` reject archived threads instead of reactivating them. Another
  process's overlay or Claude-session write is seen only if it committed
  before the token comparison.
- Not seen within a batch: a symlink retargeted after the batch's complete
  read, and direct filesystem or Git use of the checkout by something that is not a
  thread. The archive service still rechecks Git's lock immediately before
  removal. An unreported provider removal keeps the checkout protected until
  the next batch reads the fleet. The empty-container pass also detects a
  missing archived owner during its membership check and keeps the container.

Archive snapshot preparation and the final lock recheck resolve only the
target's Git admin directory. The checkout's `.git` file, the admin entry's
`gitdir` backlink and `commondir` must agree with the supplied repository;
the common directory itself is refused as a primary checkout. Neither check
lists sibling worktrees. The final check stays inside terminal teardown and
before Windows link cleanup. `worktree-archive-git.property.test.ts` measures
the real Git boundary while archiving 201 checkouts and uses Git as the
registration, branch and snapshot oracle across layouts and late mutations.

Git removal is serialized per common directory. On macOS, a queued archive or
hibernation can atomically move a top-level ignored `node_modules` directory
into the profile's archive dependency trash immediately before Git dispatch,
after the snapshot ref and final ownership checks. Parking requires the exact
directory spelling and exclusion from the live index and saved tree.
Cross-volume moves and full trash queues use Git's in-place removal. Successful
Git removal and an absent checkout make a parked entry eligible for deletion:
bounded background draining keeps large batches from hitting the cap, and
remaining entries purge serially after the queue drains. On failure or restart,
an unconfirmed entry can be restored to the original checkout when its
directory identity still matches and the destination is vacant. Recovery uses
each owner's PID and process start signature so a reused PID does not keep old
entries indefinitely.

A bulk archive or startup checkpoint replay beyond the queue's 256 slots
waits as intents and refills the queue as slots free. Quit checkpoints waiting
intents, including recovered claims whose deferred references are still loading.
Waiting references are indexed by blocker, checkout and supplied path, so a
release or a freed slot touches only its rows. The checkpoint stores one SQLite
row per intent and writes only rows that changed. A reference boundary writes
only when references were added, since recovery rereads every recovered row.
Quit always writes. These checks add no timer and no idle SQLite write. Exact
read and write budgets for archive-all of 1,000, 50 of 1,500, multiple
worktrees per thread, shared canonical checkouts and 300 released checkouts live
in `archive-cleanup-scaling.test.ts` and `archive-cleanup-scaling-budgets.json`.
The generated ownership, reference, restart and snapshot model lives in
`archive-cleanup-fleet.property.test.ts`; the index's oracle in
`archive-cleanup-fleet-index.property.test.ts`; adversarial interleavings in
`archive-cleanup-fleet.test.ts`. Earlier provider, pipeline and discovery suites
(`archive-cleanup-provider.test.ts`, `archive-cleanup-pipeline.test.ts`,
`archive-cleanup-discovery.property.test.ts`) still apply.

### Display reads and federation

- Native navigation pages, selected detail, queue projections and launchpad
  configuration use the same registered `backend.*` handlers and capability
  table as remote viewers. The in-process transport gives the local operator
  every capability without starting federation or acquiring its profile lease.
  IPC still owns window consumer cancellation and Attention view lifetimes.
  Only transport-owned local context admits viewer inventory; a remote request
  cannot read this machine's viewer inventory by claiming that context in its
  payload. Both paths retain the navigation pool's response byte budgets.
- Desktop transcripts use `readThread` with `display.resource = "transcript"`.
  The owning main process prepares completed-turn usage activities and compact
  pricing totals. It sends each transcript message once in `replay.entries`;
  the renderer derives its message list from those entries. Historical pricing
  lines, tool invocations, Code Mode observations, and duplicate last-message
  fields are absent from this response.
- Pricing and sub-agent panels request their own display resource when
  opened. The owner also serves the `tools` resource for older federated
  viewers. Pages contain up to 50 top-level rows (20 by default), with
  totals computed over the complete owner history. Sub-agent categories have
  independent pages and counts over their full history. Cursors are tied to a
  resource revision. A stale cursor requires a refresh; an open panel refreshes
  the number of pages the operator has already requested.
- The owning instance records composer dismissals for the failed attempts
  the viewer selected. A composer-only invalidation refreshes selected detail.
  Sub-agent history retains its cards, results, and pagination revision.
- A pricing row includes its displayed gate children and decision details.
  Transcript text and expanded panel details retain their content; a row-count
  limit is not a hard byte limit on an individual message or row.
- Pricing, tool-accounting, and sub-agent events invalidate display resources
  instead of pushing their complete histories. Spend and tool alerts retain
  their notification data. Loaded transcript turns request owner-prepared
  usage corrections through the `accounting` resource, without replaying the
  transcript. Inspection tools and the Tool Output Incident Explorer explicitly
  request accounting data through ordinary reads.
- Remote transcripts with event-subscription permission use the sequenced
  stream and catch up after stream acknowledgement or reconnection. Peers
  granting only thread-detail reads retain navigation-timestamp and idle-status
  snapshot recovery.
- These projections apply before both local renderer IPC and federation event
  delivery. Federation payload reduction comes from resource selection and
  projection; the transport does not compress the payload.

### Configuration and identity

- New chats remain launchpad state until first send, so provider selection
  stays editable before thread creation.
- After creation, backend identity is fixed to the thread.
- Model, reasoning, service-tier, and fast-mode defaults are persisted per
  thread for later turns.
- Composer controls render only capabilities advertised by the selected
  backend and model.
- Thread identity is the backend plus thread identifier.
- Thread titles expose explicit, derived, and fallback sources as distinct
  states.
- Explicit names prevent generated titles from replacing operator intent.

Thread naming lifecycle lives in `owner-core/thread-naming-lifecycle.ts`.
It serializes renames by backend and thread id, checks conditional renames
against the current provider name, and owns placeholder eligibility and active
title attempts. A successful explicit rename retains the owner's intent even
when its text matches the first prompt. Generated titles recheck eligibility
inside that same queue. Desktop supplies provider effects, Agent metadata
storage, cache invalidation and event delivery through host ports; the existing
provider storage sites and notification ordering stay with those effects.

Helper-title admission and completion live in
`owner-core/thread-title-lifecycle.ts`. It consumes prepared turn input from
lifecycle confirmation, admits one helper attempt per backend/thread identity,
and coordinates helper results through the naming lifecycle. Desktop supplies
helper execution, model resolution, diagnostics and the existing sub-agent and
usage persistence effects. Completion waits for all admitted work, including
work admitted by a preceding title event.

Outpost uses the same registry, title generation and thread creation and turn
start lifecycles for Codex. The shared title path retains the immediate prompt
fallback and admits one helper attempt after the first turn is accepted.
The naming lifecycle protects explicit renames while the ephemeral structured
helper runs. Outpost applies its provider and execution policy through its host
ports.

Steer-request admission lives in `owner-core/thread-steering-lifecycle.ts`.
It qualifies request ids by backend, thread and expected turn, fences changed
input/origin/delivery, and shares completion across concurrent retries. Provider
rejection permits another submission; an accepted provider result survives a
host completion failure so retry repeats only that completion. Provider terminal
events retire that turn's admissions. Desktop supplies provider execution and
causal-origin merging/persistence through host ports, retaining their existing
locks, storage sites and event order. The core does not infer active turns.

Outpost routes federation and local active-turn steering through the same
registry admission and submission path. Its local socket delegates interruption
to the registry's active-turn control method as well.

Interruption target coordination lives in
`owner-core/thread-interruption-lifecycle.ts`. It resolves the reviewer that
owns a visible parent turn before dispatching to a provider, including reviews
of Claude parents, and applies the host's native-review interrupt alias. Review
interrupts return the parent's identity and retain ownership until the provider
terminal event. Desktop supplies MCP cancellation, provider execution, ACP
prompt locking, runtime selection, logging and active-mode retirement through
host ports. Active-turn identity maps and persistence remain host-owned.

The production turn queue lives in `owner-core/thread-turn-queue.ts`.
Desktop's `BackendRegistry` constructs that class directly with its existing
start, steer, occupancy, restart-gate and lifecycle callbacks. The shared queue
owns FIFO admission, independent hold causes and revisions, paused entries,
grouped messages, early/duplicate terminals and dispatch suspension. Desktop
still owns provider/resource construction, durable project holds and restart
continuations, title generation, correspondence and event delivery. Closing
the queue cancels its pending drains at the same registry shutdown boundary.
The generated queue model runs against this shared implementation; desktop's
restart-gate model and actual registry construction/projection oracle exercise
its host wiring. Outpost uses that same registry and queue. Turns on separate
threads can overlap, and the registry admits new thread creation while other
turns run. The built Node concurrency oracle exercises both behaviors.
The queue also retains that acceptance when its started lifecycle publication
rejects. Buffered native terminals still settle ownership and install failure
holds; observer failures cannot restore accepted start or steering input.
Agent messages, monitor results and PwrAgent's own wakes
(`isSteerableAgentTraffic`) without requested settings or explicit `new_turn`
delivery use the same queue's individual `submitSteer` admission on both hosts.
Each accepted message keeps one immutable queue identity, including additional
input from the same sender, and nothing is appended to an earlier acceptance.
Cancel, replace and pause by id therefore touch exactly one message.

**Coordination receipts.** A queued `send_message_to_thread` or `steer_thread`
result reports admission. The legacy `turnId` then names the queue entry.
`queueEntryId`, one-based `position` and any known `queueBlocker` describe
that admission. When paused rows or internal goal activations sit ahead of a
message, `sendPosition` excludes them to match the composer. A protected review
Auto-fix blocks even explicit steers.
For current state, `get_thread_status` on the local recipient returns
`thread.pendingMessages` in FIFO order for the calling thread. This lookup
survives a new coordinator turn and uses the restored queue after a quiet
restart. Dispatch, cancellation and operator edits retire sender access.
To consolidate one pending instruction, pass its ID as `replaceQueueEntryId`
with the full prompt to `send_message_to_thread`. The new acceptance takes
the old FIFO and provider wait slots with a fresh ID. A checkpointed row
changes identity in one write before the old acceptance is retired. A stale
ID never appends work.

The receiving turn can page its own agent reports with
`list_pending_thread_messages`. The caller has no target selector.
`handle_pending_thread_messages` accepts selected IDs through the tool result
or dismisses reports already handled. Only unprotected agent rows in the
first compatible delivery qualify. The owner rechecks membership before
retiring any restored rows in one transaction, removes the selection before
publishing lifecycle events and leaves other IDs in order. An accepted
selection never calls the provider a second time.

A Codex context compaction inside a live turn gates FIFO steering until its
completion. A late rejection from the old attempt cannot close that gate
again. Compaction release, turn registration, approval resolution and
successful direct steering recheck waiting work. Provider acknowledgement
of one queued batch releases the next. A sender receipt for admission alone
does not establish that the model has seen the input.

**Combined deliveries.** Combining happens at dispatch, never at admission. When
the FIFO head is such a message, `planQueuedDeliveries` takes the contiguous run
behind it that shares its turn terms (requested settings and operator
approval), up to 20 messages or about 48K characters of text. The run goes out
as one delivery: one steer into the running turn, or one new turn when the
thread is idle or cannot steer. It stops at a human message, an explicit
`new_turn`, a settings override, a different approval, a paused or held row, or
the cap. Order never changes. Each member keeps its own lifecycle events and
correspondence receipt, and the dispatched entry lists them in
`deliveredEntryIds`. Operator, composer and messaging-app sends are never
combined: three queued operator messages start three turns. Continue After
and PR watch wakes enter the same way, through `submitTurnIfIdle` with
`joinRunningTurn`: a running turn no longer reads as busy, while a lock, an
archive, a handoff, a workspace move or a checkout restore still does. A
queued Continue After claim stays `dispatching` until its own `started` queue
event delivers it. Cancelling a queued wake ends it as `cancelled`. CI waits
revalidate each member after input preparation. The queue reports a withdrawal
with `recheck` when evidence changes or a quiet restart loses the in-memory
guard. The owner reevaluates that wait while valid siblings go through. A receipt for
crash recovery is any persisted message origin naming the dependency, alone or
inside a combined delivery's `deliveredMessages`. A
review's Auto-fix and a PR Auto-fix repair keep their own turns. A mutable batch
from an older build (#2530) can still come back through a quiet restart's
saved queue. It reads and dispatches as before, but no sender can replace part
of it: its id covers other senders' input.
Claude's background-task, loop and cron hooks also admit each distinct locked
prompt under its own immutable held identity. The existing attachment admission
reservation deduplicates matching prompts only while they still wait; a new wake
never changes another acceptance. Unlock preserves FIFO and independent review
holds, and shutdown never restores these transient prompts.
Explicit Retry also admits held, unclaimed individual guidance into a confirmed
running native turn when that same
steering path is eligible. It rechecks live owner/project/handoff gates and
the current queue entry before claiming the captured target. Occupied dispatch,
uncertainty and shutdown still refuse it. Shared release preserves review
holds behind a dispatch gate and cannot start work after queue close. The
active turn retains its identity. Accepted or uncertain guidance stays out of
the waiting FIFO.
The composer permits owner-backed Retry during a live turn and retains the
waiting row unless the owner reports acceptance. Scheduled Retry still waits
for the active turn to finish.
Outpost's registered pause/resume and ordering methods delegate to the same
queue operations desktop uses. Pause revisions and independent review holds
remain in that engine; typed state/order events invalidate the owner projection.
Local CLI controls use those same runtime methods. The changes stay in memory,
make no SQLite commits and cannot change accepted input or its fingerprint.
Desktop pause publication rereads the shared FIFO after the mutation settles.
A cancelled row emits no later pause update; a replaced row publishes its current
hold and pause revision. The response still acknowledges the original mutation.
Cleanup of a sent project wake-up's durable hold follows the completed pause,
even if a concurrent Resume is already live. Once paused, that ordinary waiting
message cannot return as a project hold after restart.
Outpost also serves the existing queued-input read through the shared
`thread_detail` capability. It returns a detached input/origin snapshot and its
content hash, including for editing. The existing viewer Edit flow cancels that
hash before restoring a viewer-local draft; changed input gets a new acceptance
identity. Reading never reserves or releases the FIFO and adds no persistence.

Desktop sender replacement also cancels the waiting identity before fresh
admission through that queue. Serialized controls recheck the live sender and
position; grouped contributions from other senders, independent holds and pause
revisions stay intact. An untouched grouped contribution retains its sender's
replacement handle until that contribution leaves or is replaced; retired queue
identities still refuse reads and controls. The sender retains its cancelled
correspondence input and initializes the replacement receipt before recipient
admission, so early lifecycle outcomes survive the response. A durable new-turn
receipt remains attached to its cancelled original identity, and cannot replay
or retarget changed input.

**Job Monitor wake circuit breaker.** Three automatic admissions in a rolling
thirty minutes trigger a review when another wake needs a slot. The owning
profile tracks the budget per parent backend, thread and wake kind. One
lightweight Codex helper reviews up to five of the thread's most recent
completed monitor setups. It receives bounded task and result excerpts,
durations, reported outcomes, and available recovery and wake provenance. The
helper runs in isolation without execution tools. Its input and answer add no
parent transcript messages. Explicit reports and synthesized fallbacks both
spend the allowance. A no-loop verdict makes room for three more admissions.
If the helper is unavailable, the ordinary rolling allowance remains in effect
and overflow wakes are withheld, with reviews cooled down for thirty minutes.
One leased claim coordinates competing submissions and prevents a stale
verdict from an earlier owner from opening the breaker.

A loop verdict suspends new Job Monitors and automatic Job Monitor deliveries
for the parent. Existing monitors can keep observing and human turns continue.
Results stay on the Sub-agents cards. The owner posts a message to bound
conversations and exposes one durable desktop toast. Acknowledge clears the
toast and leaves the breaker open. Rearm from the toast or **Waiting for** opens
a new generation without replaying results from the previous generation.

Like scheduled agent follow-ups, the owner checks and reserves the allowance in
an immediate SQLite transaction before starting or queueing a wake. Compaction
recovery also rechecks its reservation before steering. Job Monitor wakes
recheck at FIFO dispatch, before combining messages or calling a provider. An
unlock, project release or restart can only deliver an eligible reservation.
Dispatch renews its slot so an old hold cannot burst alongside fresh wakes.
A FIFO head that needs another review stays queued while the helper runs. The
owner rechecks the live queue and steering target before claiming delivery.
The immutable monitor ID deduplicates results across replay and restart. Rearm
opens a new generation for monitors created afterwards and retires earlier
automatic deliveries, including durable holds. A restored batch keeps unrelated
messages at their original FIFO position. Monitors from older generations stay
visible and stoppable without contributing to the pending wake count. A steer
claims delivery after capability discovery, and a definitive no-send releases
the dispatch owner so a saved wake can still run after restart. Sending a
project-held wake reports suppression when the guard already rules it out.
PR Auto-fix continues to use its
repair claim and refill budget. The ordinary lock, archive, workspace, handoff
and active-turn admission checks still apply to their respective turn paths.

The checked-in SQLite budget excludes existing monitor result and turn
bookkeeping. Pending and release checks use zero commits. A reservation and
dispatch claim use two commits and about 16.5 KB of WAL. Claiming and settling a
successful review uses two commits and about 8.2 KB. A loop verdict adds one
page in the same settling commit, for two commits and about 12.4 KB total.
After tripping, suppressed reports add no commits. Acknowledge and rearm each
use one commit. A definitive no-send can release its steer claim for one commit
and about 4.1 KB. At 144 wakes and 48 no-loop reviews per day, one parent adds
about 2.8 MB of WAL per day.

Both hosts use the federation runtime's `DurableTurnRequestService` from
owner-core. The profile binding supplies the FULL/immediate inbox storage port.
Authenticated caller namespaces and owner-bound payload hashes precede dispatch
through the registry. The Outpost CLI's `submit` and `receipt` commands use that
inbox with a local caller scope. For peers, the applicable durable feature grant
and `turn_control` are required. Nested messaging origins retain their additional
grant and origin authentication. Queue events reconcile receipts. Shutdown or a
missing live queue yields uncertainty without restoring input or reclaiming a
dispatch claim. Changing accepted input requires cancellation and a new UUID.
Durable steering uses the same inbox with a separate request namespace and the
caller's expected native turn. The receipt acknowledges the interjection's
acceptance independently of the eventual turn outcome.

Steer submission lives in `owner-core/thread-steer-submission-lifecycle.ts`.
It owns delivery refusal, restart-gate queue admission, native-review admission,
provider selection and response/effect sequencing. The existing steering
lifecycle records provider acceptance before Claude origin persistence or Codex
attachment retention. Failed host effects remain pending on that acceptance;
retries share their completion and never resend the accepted provider input.
Successful retention is not repeated if later causal-origin completion fails.
Desktop supplies attachment preparation, provider calls, ACP prompt locking,
pending-message context and persistence at their existing lifecycle sites.

Turn-start admission and optimistic Codex preparation live in
`owner-core/thread-turn-start-lifecycle.ts`. Pending starts are counted by
backend/thread before lifecycle mutation admission, so handoff, archive and
live-event checks see starts that are still waiting. The lifecycle checks the
current lock after admission, wakes the workspace, and releases each count
when that start settles. Codex preparation owns the synthetic start identity
and ordered input/context/title admission. Context staging finishes before
the optimistic start, so a rejection announces no turn and needs no synthetic
terminal persistence. Later announcement failures clean up the staged context;
reservation retirement still runs if terminal delivery fails. Desktop retains provider active-turn maps,
model/runtime/MCP/input preparation, workspace effects, notifications and
persistence through host ports. The shared lifecycle also coordinates Codex
submission failure retirement, optional recovery, and backend-qualified response
identity resolution from provider events. Retirement and retry disposal run even
if failure notification rejects. Synthetic start/failure share an observation
sequence, so a newer provider status retains authority through failure and
navigation projection. Accepted Codex finalization also lives in this lifecycle:
it binds origin/context/attachments and retry identity, hands over provider
ownership, selects model/execution persistence, and schedules replay and titles
in their established order. A rejected host effect is reported by stage and
does not reject the accepted provider response or prevent independent later
effects. Origin disposal and handover still run, with terminal ownership read
after origin persistence yields. This adds no request identity or retry state.
Provider calls, repair execution/registry, logging, attachment handling and all
persistence remain host effects at their existing lifecycle sites.

ACP turn starts use the same lifecycle for reservation, preparation, context
staging and submission. Once the provider accepts, origin binding, managed-review
context consumption, PDF/title/context coordination, origin persistence and
attachment retention run in their established order. Independent host failures
are reported without rejecting that accepted identity. Context/origin disposal
and reservation release are attempted independently on both acceptance and
rejection. The host retains ACP prompt locks, provider active-turn ownership,
runtime/model/environment setup and every existing storage site. This adds no
request identity, retry state or persistence.

Claude turn starts use the lifecycle for preparation-to-session grant ownership,
accepted origin binding/persistence and origin disposal. Before provider invocation,
failed preparation releases its MCP grants. Claude's existing session-close contract
consumes release on every invocation, including refusal while a session is live;
only that callback then revokes grants, once. Later origin or cleanup failures are
reported without replacing the provider outcome. Desktop retains Claude execution,
runtime/model/environment/MCP/input setup, active sessions and every storage site.

Thread creation acceptance and finalization live in
`owner-core/thread-creation-lifecycle.ts`. It selects the provider, limits
connection revocation and workspace rollback to rejected creation, and hands
accepted identities to binding, pending navigation, metadata, visibility and
notification ports in the established order. Independent finalization failures
are reported without rejecting a thread its provider already created. Parent
notification follows a successful relationship write; visibility uses that saved
relationship even if its notification fails. Codex owns its start event. Desktop
retains workspace/environment/model/MCP preparation, provider execution, pending
summary construction and all existing storage sites. No request identity or
retry state is introduced.

Creation preparation uses that lifecycle's invocation-local resource scope.
It owns the prepared workspace rollback and acquired connection grants until
provider creation takes ownership. A preparation refusal drains every admitted
branch, including work admitted before a synchronous host failure, then revokes
all acquired grants before rolling back the workspace once. Cleanup and reporting
failures do not replace the preparation refusal. Provider rejection uses the
existing creation cleanup; accepted threads retain their resources. Runtime,
environment, model and MCP construction remain desktop host effects. This
coordination adds no persistence.

### Transcript invariants

- Transcript order is canonical before grouping, collapsing, hydration, or
  role presentation.
- Observed live sequence outranks coarse hydrated timestamps when transcript
  entries merge.
- Grouping may contain only adjacent entries and may not cross intervening
  transcript content.
- When entry identity is ambiguous, preserve order before deduplicating.

### Thread search

- Thread search runs through a bounded main-process service rather than the
  sidebar filter.
- SQLite stores compact PwrAgent-owned thread projections, not provider
  transcripts.
- Provider content search uses supported capabilities and reports unavailable
  scopes explicitly.
- Semantic search remains disabled by default and limited to approved
  projections or excerpts.

## Storage layers

Persistent state is split across three categories. Each has its own
location, its own format, and its own concurrency story. The diagrams
below are layered separately so you can read each layer on its own.

### Profile state (SQLite WAL)

Local provider ownership is admitted independently of federation/messaging
service enablement. The production BackendRegistry receives the owner-core
`ThreadOwnerAdmission` port, whose PID-owned `thread_owner` claim retains the
existing profile-federation lease through provider shutdown. Service disable
cannot release that claim. Codex transport connection, Claude session queries,
ACP pooled/ephemeral startup and registry thread/turn/helper admissions share
the port. Passive readers remain unclaimed. The Outpost's existing acquisition
of the same lease excludes these desktop owners without a database lock file.

Both hosts open the profile's `state.db`, which holds messaging bindings,
thread overlays and encrypted secret blobs. SQLite WAL coordinates concurrent
database access. Instances sharing a profile must run the same PwrAgent version
because they share application-level ownership and dispatch state.
See [Sharing a profile across versions](docs/runtime-configuration.md#sharing-a-profile-across-versions).

Reading stored secrets still requires the original encryption backend and key.
When Outpost opens a Desktop profile, Desktop-encrypted federation private keys
remain unavailable. Outpost reports the mismatch and preserves the ciphertext,
so federation cannot use the profile's existing identity there.

`packages/sqlite-storage` owns the profile database opener, schema and migrations,
including the sub-agent and usage-activity table helpers and write instrumentation.
`startOwnerServices` opens the database through `main/storage` and `main/state`.
`AppRuntimeInstanceStore` implements the owner-core lease ports with injected
host liveness and PID-owned transactions. Outpost acquires both the federation
and messaging leases before writing startup configuration or starting providers
and listeners. Its `serve` command holds a separate exclusive headless lock and
passes the previous lock holders' instance IDs to the lease manager for crash
recovery. The shared shutdown path drains services and releases their leases
before the host closes profile state. Both hosts use the profile file heartbeat,
and the portable Outpost bundle loads its pinned native SQLite dependency at
runtime. Configured enablement and effective runtime ownership remain separate.

Host-owned Outpost model proxies (`OutpostModelProxyManager` /
`OutpostModelProxyListener`) run directly in-process inside
`DesktopFederationRuntime` under that same federation lease: host PwrAgent
reads the upstream API key (`outpost_model_proxy` feature in the API Key Vault)
and placeholder token from host Secure Storage, binds only explicit non-wildcard
host addresses, reconciles in-place on key/placeholder/peer updates without
restarting peer WebSocket sessions, enforces live Outpost peer enrollment and
revocation on every HTTP request and WebSocket upgrade, and stops listeners
before releasing the federation lease.

The earlier Outpost runtime's v81 migration added owner-job acceptance and
outcome metadata. It validated host identity, backed up legacy jobs and threads,
and imported both in one FULL-durability transaction before retiring the matching
JSON files. The committed manifest made partial retirement restartable without
reimport or replay, and active jobs became unknown. See the
[storage migration notes](packages/sqlite-storage/README.md#historical-outpost-storage-migrations)
for those boundaries. The Node owner uses the shared profile and durable request
inbox. Existing thread overlays remain the canonical metadata registry. SQLite
stores metadata and receipt state, with provider transcripts kept by providers.

Outpost schedules provider prewarm through the shared startup path. Navigation
refreshes provider inventory without writing unchanged snapshots. Provider
mutations fence older in-flight discoveries. Fresh provider archive membership
outranks an unstamped retained flag, while newer canonical archive/restore
timestamps still fence older retained inventory.
Complete discovery also atomically records retirement of previously confirmed
native Codex identities with its inventory replacement. Retained metadata cannot
resurrect those members after restart. Native creation retains confirmation in
its existing commit and fences older discoveries.
Incomplete or failed walks publish no retirement, and late events do not recreate
retired members. No schema change or SQLite timer is introduced.
Desktop and Outpost retain readable owner identities separately from that native
inventory. The shared retention storage port derives pending legacy identities
from the committed import manifest and byte-verified PwrAgent backup, and accepted
identities from the earlier Outpost runtime's durable job records. Both
hosts read live canonical titles, pins, parents, seen watermarks and settings.
These projections never enter provider inventories or start provider work.
Retained-only identities follow the same durable archive/restore observations,
including a zero archive-retention timestamp, as the current owning registry.
Desktop confirms a pending import on positive native evidence, even for an
unnamed fallback, through one atomic metadata boundary. A later retirement cannot
be overwritten by a late confirmation. Repeated observations and passive reads
make no commits. Native forks use the same confirmed-creation boundary as starts.
Both hosts project canonical title provenance against the last acknowledged
native name. Imported names without that acknowledgement stay visible. The
shared name-event pipeline retains native acknowledgements and title provenance.
A later differing native name wins over its old acknowledgement.
Retained profile reads qualify every identity by backend, including Claude and
ACP. Outpost reads actual active and archived ACP session metadata through the
shared storage port, including uninstalled agents, with the same pure summary
projection desktop uses. Hidden helpers stay private. Other provider execution
and transcripts remain unavailable on Outpost; discovery does not start them.
The actual ACP session store owns membership on both hosts. Desktop startup
hydration and provider-refresh publication replace retained ACP rows with local
session records, including backends without an installed agent. Outpost point,
list, navigation and archive reads cannot recover a deleted or hidden session
from retained inventories or overlays. Native session titles/provenance,
workspace, times and execution mode stay authoritative. Native archive state
applies in the absence of durable owner archive/restore observations; passive
stored sessions cannot supersede those observations. Overlays still supply
live pins, parents, seen watermarks and model settings. This projection
adds no SQLite writes and leaves Codex pending-owner/job identity rules intact.
Desktop native name events update already published non-Codex inventory rows
without changing membership freshness. Existing owner observation sequences
fence late lists, and startup hydration projects canonical Codex titles through
compact overlay batches before publishing retained rows.
Claude profile discovery reads PwrAgent's `state/claude/*.json` metadata
through the shared session store. Active and archived records need no retained
inventory. Native metadata owns Claude names/provenance, archive membership and
execution mode; shared overlays retain pins, parents, seen watermarks and model
overrides. Completed discovery supersedes older retained rows and excludes
deleted or ephemeral records. An absent metadata directory confirms an empty
Claude inventory. Histories, SDK identities and provider session files never enter the
Outpost read projection; only the SDK reads provider sessions. Discovery starts
no provider and adds no SQLite writes.
Shared `ThreadTodoStore` and `SqliteThreadReviewStorage` implement owner-core
ports through private desktop bindings at the existing runtime construction
sites. The model-settings-recents helper is shared by to-do dispatch and the
desktop recents service. Their SQL, immediate transactions and write counts
remain unchanged.
Shared `SqliteOverlayStore` implements the owner metadata registry and the
existing PR and remote-target storage ports, with its dependency, pin-order,
change-version and in-memory output closure. Desktop constructs it through a
private storage binding at the original app-state site; the application-facing
`desktop-overlay-store` adapter exposes its public API without its database or
caches. State compatibility exports resolve to the same implementation.
Shared `ThreadSearchStore` and `ProviderThreadSnapshotStore` own persisted search
projections and provider inventory, including FTS query construction and legacy
inventory scrubbing. Their private desktop bindings retain both runtime factory
sites and return owner-core ports; no database handle reaches application code.
Search refresh/prune transactions, retained usage titles and write counts stay
unchanged.
Shared `AutomationStore` owns persisted automation definitions, runs and
artifacts with existing pruning and reconciliation transactions. Its private
desktop binding injects the two existing warning sites and preserves app-state
construction. The pure transcript merge policy lives in owner-core and is
shared with desktop artifact rebuilding. No SQL or write count changes.
Shared `ScheduledThreadActionStore` retains its file/memory payload closure,
profile-adjacent immutable files, legacy payload migration, claims/recovery and
bounded projection cursors. Its private desktop bindings preserve app-state
construction and the owner-core storage port. SQL and transactions are unchanged.
Shared `SqliteDurableTurnRequestStore` implements the owner-core durable inbox
port through its private desktop binding and the original federation factory.
Synchronous FULL/immediate receipt and claim commits precede dispatch, then the
connection's original durability mode is restored. SQL and lifecycle sites stay
unchanged; the owner service never receives a database handle.
Shared `AcpSessionStore` and `AcpAvailableCommandsStore` implement owner-core
ACP metadata and command ports. Their private desktop bindings preserve the
explicit runtime factories and app-state construction sites. Legacy history
stripping, archive keyset pages, command filtering and SQL stay unchanged.
Shared `MessagingPairingStore` and `MessagingActivityLog` implement owner-core
pairing and activity ports through private desktop bindings. Their explicitly
typed factories retain app-state construction at the original lifecycle sites.
Profile-secret/HMAC identity, timing-safe comparison, expiry/approval transitions,
activity payloads/freshness, list/retention bounds and all SQL remain unchanged.
This storage boundary grants no messaging or federation access.
Shared `OperatorRequestStore` implements owner-local question and seen storage.
Its private concrete desktop binding and separate application factory preserve
service construction at the original lifecycle site. Pending question text is
retained only while open; closed rows keep identity and times. First-record and
first-seen identity, batched writes and open question/to-do/review seen retention
preserve every SQL statement and transaction. Live server requests remain owned
by the registry, rather than reconstructed from storage.
Shared generic `SqliteTokenMiserStorage` implements owner-core accounting ports
through a private desktop binding. The existing runtime factory still constructs
the host service at its original lifecycle site. Object/observation identities,
ordering, conditional updates, archive generations and immediate transactions
are unchanged. Safe content projection, legacy filesystem migration/cleanup,
original-output caches and buffered replay accounting remain with the service.
Shared generic `AcpAgentStore` implements the existing ACP agent port with only
scalar index constraints. Launch descriptors, capabilities and registry policy
stay host-owned. Its private desktop specialization retains the explicit factory
and both service/backend construction sites. Cache replacement, NOCASE ordering,
backend identity, JSON guards and every SQL statement/write count are unchanged.
Shared generic `SqliteMessagingRequestStore` owns immutable request provenance,
monotone latest-human pointers and idempotent attachment outcomes. Its private
desktop specialization injects host admission and routing privacy at the original
explicit factory. The storage package receives scalar identity fields and an
opaque bounded event, without importing messaging-interface. Profile-file
authority, hash/JSON semantics, SQL, transactions and write counts are unchanged.
Shared generic `SqliteMessagingStore` implements the existing owner-core messaging
port with scalar persistence constraints and injected host policy. The private
desktop specialization keeps original app-state construction and accessor lifetime.
Conversation/default-Agent policy, migrations, merges, matching, credential
scrubbing and snapshot versioning remain host-owned without database access.
The in-memory implementation shares only the pure questionnaire predicate.
Every SQL statement and transaction site is preserved.
Shared `FederationStore` implements the complete handle-free federation storage
port in shared, alongside its enrollment/audit records. Federation retains its
narrow transport contract and compatibility exports, keeping both sibling layers
independent. The private desktop binding retains the original explicit factory
and peer trust, profile HMACs, expiry, audit collapse and SQL/write behavior.
Shared `ThreadSandboxStore` implements the existing owner-core thread-resource
port. Its private desktop binding serves both the guarded event-time gateway
observer and the original per-call cleanup factory. First-creator ownership,
native unqualified grants, pending cleanup and stale outcomes retain the same
SQL and write counts. Viewer-local composer drafts remain a desktop application
concern and never enter owner projections.
Desktop's `main/storage/state-db.ts` binds the database implementation; state-internal
compatibility exports resolve to the same class and schema definitions. Only
state internals and storage adapters may import this package or its desktop
binding. Owner/application code continues to use storage ports. The package has
no host imports; each host supplies `better-sqlite3` for its own runtime through
the package's peer dependency. There is no shared native binary.

```mermaid
graph TB
    Shell["Main process / IPC"]
    MsgStore[SqliteMessagingStore]
    OvlStore[SqliteOverlayStore]
    SecStore[DbBackedSafeStorageSecretStore]
    ConfigTOML[(config.toml)]
    StateDB[("state.db<br/>sqlite WAL")]

    Shell --> MsgStore
    Shell --> OvlStore
    Shell --> SecStore
    Shell --> ConfigTOML
    MsgStore --> StateDB
    OvlStore --> StateDB
    SecStore --> StateDB
```

PwrAgent persists secrets such as bot tokens and API keys only as ciphertext
in SQLite. Desktop encrypts them with Electron
[`safeStorage`](https://www.electronjs.org/docs/latest/api/safe-storage).
On macOS, Electron backs `safeStorage` with Keychain Access, so decryption
requires the same OS/user/app Keychain context. Desktop refuses
to write secrets when Electron reports an unsafe or unavailable
`safeStorage` backend. Outpost encrypts secrets with a profile-local file key
stored at `state/headless-secret.key`.

### Usage and pricing ledger

- Usage facts and priced line items live in profile SQLite, separate from
  transcript activity rendering.
- Each usage line records the turn-scoped settings and pricing catalog version
  used for its cost.
- The main process normalizes live, hydrated, and monitor usage before writing
  ledger records.
- Pricing backfill uses app-server protocol data and never reads Codex-owned
  storage.

### Protocol captures (dev-only)

For replay tests and debugging, the desktop main process can record
protocol traffic from supported replay capture paths. Captures are
gated behind an environment variable and never run by default.

```mermaid
graph TB
    Observer["Protocol observer<br/>(opt-in)"]
    CaptureJSONL[("capture-*.jsonl")]
    CaptureIndex[("index.json")]

    Observer --> CaptureJSONL
    Observer --> CaptureIndex
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the recording / export /
fixture-derivation workflow.

### Where things live on disk

| Layer | Path | Purpose |
|---|---|---|
| Desktop state | `~/.pwragent/profiles/<name>/state/state.db` | Messaging bindings, thread overlay, encrypted secret blobs |
| Desktop config | `~/.pwragent/profiles/<name>/config.toml` | Desktop settings (messaging, models, worktrees) |
| Protocol captures | `~/.pwragent/profiles/<name>/state/protocol-captures/` | Dev-only JSON-RPC session recordings |

Override the PwrAgent root with `PWRAGENT_HOME=/path/to/root` (useful for
isolated E2E or dev-profile use). Select a named profile with
`PWRAGENT_PROFILE=<name>`. See [docs/state-layout.md](docs/state-layout.md)
for the full directory layout, environment-variable list, and migration
details.

## Messaging layer

PwrAgent's messaging system is provider-agnostic: producers of outbound
content (status cards, approval prompts, resume browsers) never branch on
platform names. Each provider declares a *capability profile* describing
what it can render; the workflow layer adapts content to fit. A new
platform is a new adapter, not a tree of `if (platform === "telegram")`
branches.

```mermaid
graph TB
    Interface["@pwragent/messaging-interface<br/>generic types, capability profile,<br/>layout helpers"]
    Providers["@pwragent/messaging-provider-*<br/>telegram · discord · mattermost · slack"]
    Desktop["apps/desktop messaging runtime<br/>workflow, sqlite store, IPC"]

    Providers -->|implements adapter contract| Interface
    Desktop -->|speaks generic intents| Interface
    Desktop -->|loads providers via loader| Providers
```

Three layers, three jobs:

- **Generic contract** (`@pwragent/messaging-interface`). Channel-neutral
  types, the capability-profile shape, and layout helpers. No provider
  names. No platform SDK imports.
- **Provider adapters** (`packages/messaging/providers/*`). Each adapter
  is its own package. It translates platform events into generic inbound
  events and renders generic intents into platform-native messages. It
  cannot import other providers or the desktop app.
- **Workflow orchestration** (`apps/desktop/src/main/messaging/`). Turn
  admission, binding lifecycle, picker state machines, audit trails,
  sqlite persistence. Speaks only the generic interface.

The dependency direction is one-way: `interface → shared`,
`providers → interface`, `desktop → interface (+ providers via the loader)`.

For the full layered story — data flow, callback delivery models, the
capability-profile system, and the canonical command catalog — see
[docs/messaging-architecture.md](docs/messaging-architecture.md). For the
adapter contract every provider must satisfy, see
[docs/messaging-adapter-contract.md](docs/messaging-adapter-contract.md).
For a hands-on walkthrough when adding a new platform, see
[docs/messaging-adding-a-provider.md](docs/messaging-adding-a-provider.md).

## Dependency boundaries

PwrAgent enforces a strict layered dependency architecture via
[`dependency-cruiser`](.dependency-cruiser.cjs). Solid arrows show workspace
imports. The dashed arrow shows the packaging script's build call.

```mermaid
graph TB
    DesktopApp["apps/desktop · Electron shell and Node host"]
    Outpost["packages/pwragent · CLI and serve wrapper"]
    OwnerCore["packages/owner-core"]
    SqliteStorage["packages/sqlite-storage"]
    Federation["packages/federation"]
    AgentTools["packages/agent-tools"]
    MsgProviders["packages/messaging/providers/*"]
    MsgInterface["packages/messaging/interface"]
    Shared["packages/shared"]

    DesktopApp --> MsgProviders
    DesktopApp --> MsgInterface
    DesktopApp --> Shared
    DesktopApp --> Federation
    DesktopApp --> AgentTools
    DesktopApp --> OwnerCore
    DesktopApp --> SqliteStorage
    DesktopApp --> CodexProto["@pwrdrvr/codex-app-server-protocol"]
    Outpost -.->|Packaging invokes headless build| DesktopApp
    OwnerCore --> Shared
    SqliteStorage --> Shared
    SqliteStorage --> OwnerCore
    Federation --> Shared
    AgentTools --> Shared
    MsgProviders --> MsgInterface
    MsgInterface --> Shared
```

The rules in [`.dependency-cruiser.cjs`](.dependency-cruiser.cjs) are
load-bearing and not negotiable. If a rule blocks a change, the change
is architecturally wrong — redesign it rather than loosen the rule. See
the "Dependency Boundary Enforcement" section of
[CLAUDE.md](CLAUDE.md) for the full policy.

Additional renderer constraint: code under
`apps/desktop/src/renderer/` may only import `@pwragent/shared`. All
other package access crosses the IPC bridge through the main process.
Run `pnpm lint:boundaries` locally before pushing; CI fails the build on
any violation.

Federation, agent-tools, the messaging interface and `@pwragent/owner-core`
each depend only on `@pwragent/shared` among workspace packages. Owner-core
contains host-independent services, policies and ports. These include navigation
projection and Attention ordering, thread creation, naming, turn and control
lifecycles, queueing, the durable request service, runtime lease management,
research, the Codex App Server client and storage contracts.

Runtime library and CLI source under `packages/*/src` and `packages/*/bin`
cannot import `apps/`. Outpost consumes its built `dist/index.js` and uses no
direct workspace package imports in `packages/pwragent/src`. The packaging
script invokes the headless builder as a build-time step outside that runtime
source boundary.

SQLite storage is below the hosts and may depend only on shared contracts and
owner-core ports among workspace packages. Storage adapters and state internals
in `apps/desktop/src/main` own raw profile database access for both hosts.
The Outpost CLI and serve wrapper cannot access raw SQLite.

## Workspace map

| Path | What's there |
|---|---|
| `apps/desktop` | Electron shell, renderer and IPC bridge, plus the shared owner composition root and headless Node entry |
| `packages/shared` | Cross-package types: app-server enums, navigation snapshots, thread identifiers |
| `packages/federation` | Owner contract, federation transport, enrollment, routing and RPC |
| `packages/agent-tools` | Agent tool definitions, routing and messaging tool contracts |
| `packages/owner-core` | Host-independent owner services, lifecycle policy, Codex App Server client, and storage ports (`@pwragent/owner-core`) |
| `packages/sqlite-storage` | Portable profile SQLite opening, schema, migrations, table helpers and write accounting |
| `packages/pwragent` | Outpost CLI, local socket wrapper, and distribution of the built Node owner |
| `packages/messaging/interface` | Generic messaging types, capability profile, layout helpers |
| `packages/messaging/providers/telegram` | Telegram adapter (`grammy`) |
| `packages/messaging/providers/discord` | Discord adapter (`discord.js`) |
| `packages/messaging/providers/mattermost` | Mattermost adapter (`@mattermost/client` + HTTP callback listener) |
| `packages/messaging/providers/slack` | Slack adapter (`@slack/web-api` + Socket Mode) |
| `packages/messaging/providers/feishu` | Feishu/Lark adapter |
| `packages/messaging/providers/line` | LINE adapter |

Codex App Server protocol bindings are consumed from
`@pwrdrvr/codex-app-server-protocol` on npm instead of checked into this
workspace. Workspace packages remain marked `private: true` for publishing control,
but the source in this repository is MIT-licensed.

### Local models through Codex

The Codex adapter accepts every non-hidden model advertised by `model/list`.
Known OpenAI models retain their picker order; other models retain their provider
labels and capability metadata. A custom provider can supply a Codex
`model_catalog_json` with its exact model IDs, context limits, modalities, reasoning
levels, and service tiers. PwrAgent reads capabilities through Codex's protocol;
the optional local launcher can discover server modalities as described below.
PwrAgent does not infer capabilities from model filenames. Unknown
models remain unpriced unless explicitly declared local. No-auth providers without an OpenAI account skip account
quota polling. Title generation prefers Luna when advertised, otherwise the catalog
default or first available model, using only its supported reasoning settings.

`models.codex.local_model_ids` (typed settings `localModelIds`) declares exact
model IDs with zero local API cost for this PwrAgent profile. It applies to
Codex turn and helper usage, including existing history, as a reversible read
projection. The raw ledger and token counts stay intact; clearing the declaration
restores ordinary catalog pricing. No periodic or per-event database writes are
added. Authentication state, loopback URLs, filenames, and unknown rate entries
do not imply free inference. Electricity and hardware costs are outside API
pricing. Pricing cards and model spend groups use the discovered catalog label;
absolute path IDs fall back to the filename if the catalog is unavailable. The
exact model ID remains the accounting key and is available on the card tooltip.

`scripts/codex-local-responses-bridge.mjs` is an optional Codex executable wrapper
for local Responses servers whose chat templates require one leading system message
and whose tool parser accepts only flat functions. It consolidates instructions,
flattens namespace tool names, and restores namespaces in streamed responses and
tool history. It rejects unsupported tool types instead of silently dropping them.
Its HTTP listener uses an ephemeral loopback port and lives with the wrapped Codex
process; the upstream must also use loopback. The wrapper accepts `--codex PATH`,
`--upstream http://127.0.0.1:PORT/v1`, `--provider NAME`, optionally
`--stream-idle-timeout-ms MS`, then `--` and Codex's arguments. It passes the
bridge URL as a process-local `-c` override and does not edit Codex
configuration, copy authentication, or log request bodies. The profile's catalog
must disable unsupported built-in tools such as freeform patching and hosted web
search. Shell-based file edits remain available.

With `--model-catalog TEMPLATE`, the launcher refreshes the single-model
template's input modalities from llama.cpp's `/v1/models` and `/props` before
starting Codex. The configured model ID must match both endpoints, and an
explicit `modalities.vision` boolean controls whether `image` is advertised.
Labels, instructions, reasoning levels, and tool settings remain in the template.
Generic `multimodal` metadata alone is not enough to distinguish images from audio.
The launcher writes a private temporary catalog, passes its path through
`-c model_catalog_json=...`, and removes it when Codex exits. Neither the template
nor shared Codex config is rewritten. Metadata requests stay on loopback, reject
redirects, and have five-second timeouts and 1 MiB response limits. Unavailable,
unknown, or mismatched metadata fails startup explicitly instead of advertising
stale capabilities. Version probes skip discovery. Restart the provider connection
after changing the loaded model's vision projector so Codex reloads the catalog.

Two timeouts can end a local model's stream while llama-server processes a long
uncached prompt, because it sends no bytes until the first token. Both default
to 300 s, and a prompt tail of about 50k tokens deep in a long context can take
longer. Each layer waits 15 minutes on a silent stream. That value is still
finite, so a hung server fails.

- Codex's per-provider `stream_idle_timeout_ms` ends the SSE stream with `idle
  timeout waiting for SSE` and retries up to `stream_max_retries` times. The
  wrapper passes `-c model_providers.<provider>.stream_idle_timeout_ms=...`, the
  Bonsai runtime passes the same override, and every PwrAgent provider with a
  loopback `base_url` gets it in its provider table
  (`LOCAL_CODEX_PROVIDER_STREAM_IDLE_TIMEOUT_MS`). An operator's own
  `model_providers.<id>.stream_idle_timeout_ms` override still wins for an
  ordinary provider, because provider tables come first.
- Node's global `fetch` uses undici, whose default dispatcher ends a response
  after 300 s without headers (`headersTimeout`) or body bytes (`bodyTimeout`).
  The bridge therefore posts upstream with `node:http`, which has no response
  deadline, and sets one socket idle timeout (`startBridge`'s `idleTimeoutMs`,
  default `DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS`). A timeout before headers
  answers 504, which Codex retries as a server error; a timeout mid-stream
  drops the stream. The `requestTimeout` of the bridge's own listener covers
  only receiving the request, so it does not end a long response.

The wrapper's `--stream-idle-timeout-ms MS` sets both layers to one value. Its
Codex override replaces a value from the profile's `config.toml`.

### Codex model providers

Settings → Codex → Model providers (`models.codex.providers` and
`models.codex.provider_rates`) lists OpenAI Responses-compatible endpoints that
Codex can run threads on beside its default provider: a
second API account, a hosted open-weight model, or a local server. Each becomes
a process-local `-c model_providers.<id>.*` override with
`wire_api = "responses"`. Its API key is a keychain secret
(`codexModelProviderKeys`) that reaches Codex only as
`PWRAGENT_CODEX_PROVIDER_<ID>_API_KEY` in the app-server environment, never
as a process argument or in `config.toml`. Codex passes `*KEY*` variables to
the commands a model runs by default (`ignore_default_excludes = true`), so a
`shell_environment_policy.set.<VAR>=""` override blanks each key for them. Changing a provider's endpoint or
key reconnects Codex when it is idle; ordinary provider model lists and rates
do not. An isolated provider's model or catalog path also changes its runtime
fingerprint, while executable discovery remains valid.

Ordinary providers share the primary App Server. `compatibility = "bonsai"`
selects a separate `CodexAppServerClient` and process through
`provider-runtime-client.ts`. That client owns its own initialization, running
turns, request IDs, restart policy and recovery barriers. Routing resolves
persisted provider identity with App Server reads; history remains readable
through the primary client while the local server is offline. Process-exit
notifications carry only that runtime's affected thread IDs. All clients use
the selected Codex home; PwrAgent does not inspect Codex session storage.

The Bonsai runtime starts the bundled `local-responses-bridge.mjs`, flattens
namespaced function tools, combines instructions and system/developer input
into one leading system message, and restores tool identities in JSON and
streamed responses. It gets a private model catalog, a 65536-token context,
a 49152-token compaction threshold, and disabled unsupported features and
inherited native MCP servers. Other runtimes receive none of those overrides.
An optional `catalog_path` preserves an imported single-model catalog's
instructions and supported capabilities. Without it, the built-in Bonsai
catalog supplies those settings. Earlier loopback imports naming a Bonsai
GGUF model acquire the preset on read; the normal settings writer saves it
when the provider is next edited.

When the section opens, it offers the providers that Codex config files
already define. The main process
(`apps/desktop/src/main/settings/codex-model-provider-import.ts`) reads
`config.toml` in the active Codex home and in each auth profile home that
Settings lists. It picks those paths itself, so the renderer cannot name a
file. Import prefills the add form with the name, the Codex key as the id,
`base_url`, the model each profile sets for it, and Runs locally for a
loopback URL. It never copies a key, bearer token or header from the file. It
skips a provider that PwrAgent cannot run, such as a `wire_api` other than
`responses`, and says why. A supported Bonsai import carries its compatibility
preset and catalog path; the scan validates that catalog before offering the
import. Conflicting catalogs or settings outside the supported preset block
the import with an explanation. A blocked endpoint cannot reappear under an
alias from another config home.

Connection tests exercise instructions, a developer message and a namespaced
function tool, and require completed text output. Bonsai tests use its bridge.
These checks do not replace a completed turn through PwrAgent.

Every PwrAgent surface names a provider model with a qualified id,
`@<provider>/<model>` (`packages/shared/src/codex-model-providers.ts`). Codex
ids never start with `@`. `CodexModelProviderTranslator` is the one place the
two forms meet: it wraps the Codex connection's `request`, turns a qualified
id into `model` plus `modelProvider` on `thread/start`, `thread/resume` and
`thread/fork`, and qualifies the models Codex reports for a thread whose
`modelProvider` is configured. Codex fixes a thread's provider when it
starts, so a turn or settings update that names another provider's model is
refused, and the composer and messaging pickers offer an existing thread only
its own provider's models. Because the id is an ordinary model string,
federation, messaging and the Agent tools carry it without a protocol change;
`BackendModelOption.providerId` and `providerLabel` are optional additions
that older peers ignore. `resolveModelOptionReference` lets an Agent name a
model as `Refuseless / GLM-5.3 abliterated` or by its bare id when only one
provider serves it.

`CodexModelProviderCatalog` adds each provider's listed models, plus those its
`GET /models` reports, to the Codex backend's model options. Discovery is
cached ten minutes per provider, bounded to one 1 MiB response with an
eight-second timeout and no redirects, and falls back to the listed ids.

Usage on a provider thread is never OpenAI usage. Every usage-line write
passes through `wrapCodexProviderUsageAttribution`, which records the line
under the provider's id, an account key hashed from the endpoint origin and
the API key (`codexModelProviderAccountKey`), and the qualified model. It is
priced at the rates entered in Settings (USD per 1M tokens), at zero for a
provider marked local, and otherwise left unpriced. The one exception is
`api.openai.com` with no rates, which keeps the OpenAI catalog price. The
attribution rewrites a line before its existing write and adds no SQLite
commits.

## Background PR status and Star Map

- The main process polls tracked pull requests with focused, warm, and cold
  cadences under a shared request-token budget.
- The transition seam persists changed statuses and publishes renderer deltas,
  while branch discovery attaches PRs through thread branches.
- The Star Map uses federation health, navigation snapshots, and per-card
  session state for local and remote thread surfaces.
- Star Map arrangements and celestial assignments persist in `state.db` and
  converge through gateway-mediated last-writer-wins synchronization.
- Star Map filters remain operator-local preferences and do not participate in
  federation synchronization.

## UI direction

For renderer UI work, follow the desktop style guide and UI theme
documents before inventing local styling:

- [docs/UI-THEME.md](docs/UI-THEME.md) — tokens and visual language.
- [docs/design/desktop-style-guide.md](docs/design/desktop-style-guide.md)
  — desktop UI direction.
- [docs/design/pwragent-v2/SOURCE.md](docs/design/pwragent-v2/SOURCE.md)
  — provenance and the "reference, not copy verbatim" policy for the
  PwrAgent v2 design source bundle.

## Releasing

The Mac release pipeline (signing, notarization, distribution,
auto-update) is documented in:

- [docs/desktop-release-runbook.md](docs/desktop-release-runbook.md) —
  how to cut a release.

PwrAgent is MIT-licensed, owned by PwrDrvr LLC. The repo-root `LICENSE`,
package `license: "MIT"` declarations, and third-party license
aggregation are load-bearing release metadata; see
[docs/third-party-license-notices.md](docs/third-party-license-notices.md)
for the Electron/Chromium runtime notice policy.

## Cross-references

- [README.md](README.md) — user-facing pitch and quick start
- [CONTRIBUTING.md](CONTRIBUTING.md) — development workflow, testing, and diagnostics
- [CLAUDE.md](CLAUDE.md) — repository conventions and the full
  dependency-boundary policy
- [docs/messaging-architecture.md](docs/messaging-architecture.md)
- [docs/messaging-adapter-contract.md](docs/messaging-adapter-contract.md)
- [docs/messaging-adding-a-provider.md](docs/messaging-adding-a-provider.md)
- [docs/messaging-platform-integration.md](docs/messaging-platform-integration.md)
- [docs/state-layout.md](docs/state-layout.md)
- [docs/config-file-evolution.md](docs/config-file-evolution.md)
