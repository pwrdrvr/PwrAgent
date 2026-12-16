# Research Harness process contract

Contributor reference for the optional Phase 2 adapter. Native research is still
the default. This adapter does not bundle or launch an Open Math OS deployment.
The investigated upstream revision is
`687f2a20dc6ff552d3c881e10910b46c13e84e2a` in `open-math-harness`.

## Ownership and scope

The local operator starts execution or imports an observed prefix from the
Research panel on a local coordinating thread of any backend. PwrAgent owns the request
identity, journal, review records, workspace binding, settings, deadline and
cancellation disposition. External members are source identities, never invented
PwrAgent worker threads. Native assignments and revision delivery are disabled
for source observations. Local acceptance/rejection remains available.

## Research panel

**New run** opens one form. When the adapter is available, a switch chooses
PwrAgent workers or Open Math Harness. The Harness form starts with a **Source**
block from the owner's status read. For the MathOS Platform it shows the
platform's address, the team id and whether the API key is stored; **Run a new
swarm** says the platform does not offer it, and **Snapshot a discovery run**
waits for a check that finds discovery reads. For a custom bridge it shows the
bridge executable's file name, the execution model and endpoint origin, and the
model-credential variable's name and whether it is set. Credential values never
reach the window. With nothing set up it offers **Open Harness settings** (and,
for a bridge, **Show config.toml**, which reveals the profile's own file; the
window supplies no path). A config error is shown as text.

**Check connection** (MathOS) or **Check bridge** is an explicit owner request:
it opens the configured source, sends `hello`, closes it, and reports the
capabilities. It makes no model call, creates no run and writes nothing. A
thread without a directory is checked from the temporary directory, because a
check binds no evidence.

The operator picks one of three operations: **Import swarm records** and
**Snapshot a discovery run** are read-only and need only source IDs and an
optional title; **Run a new swarm** adds the objective, member limit, deadline
and an itemized model-budget acknowledgement. An operation the checked bridge
cannot perform, or execution without a model, endpoint or set credential,
explains why on its own card. The form names the canonical workspace that will
bind evidence and blocks early when the thread has none. A request ID is derived
from the request content: an unchanged retry reuses it, and any edit takes a new
one. Errors show the owner's own message.

A Harness run's chip follows the Harness state, not the native status the owner
uses to retire it: *Observing*, *Imported*, *Snapshot*, *Starting*, *Running*,
*Stopping*, *Stop unconfirmed*, *Stopped*, *Source ended*, *Reconciling* and
*Outcome unknown*. Run summaries carry only that `{state, mode, source}` phase,
selected in SQL so a discovery snapshot is never read for a list. Imports show
when they were observed instead of a deadline. An unknown outcome is one callout
with **Reconcile from source**; an imported swarm offers **Import newer records**.
**Source details** holds the IDs, record cursor, model, reported usage, evidence
root and protocol revision. Items show a compact `From m1 · #4` source tag whose
tooltip and accessible text carry the full receipt and digest.

The discovery view shows the reported state, solved count and usage, a problems
table, a score-by-round plot and an indented ancestry outline. The plot and the
outline use the same recorded node and parent IDs; selecting a point opens the
node's detail. The outline is the keyboard and screen-reader path, pages 25 rows
at a time, and places every recorded node once: a node whose parent is missing
starts its own branch and says so, and a recorded parent loop cannot recurse.

Version 1 covers swarm records and read-only discovery status, problems and a
selected problem's bounded tree. Running Lean verification remains the next
milestone. A source `solved` outcome, verification report or accepted verdict never
creates a PwrAgent review or formal-verification result.

`research.harness` is an additive, optional profile configuration section. The
internal configuration has `command` (absolute executable), literal `args`, and
optional `endpoint`, `model`, `api_key_env` (an environment-variable name).
No existing setting changes shape; no conversion or dual write is needed. The
Settings form writes the same keys. `[research] harness_source` and
`[research.mathos]` are additive too; an unrecognized source or a non-string
MathOS value is ignored rather than invalidating the file, and the Platform key
adds no TOML key.
Configuration comes from the owner's watched config-store research domain and is
captured per connection. Invalid profile edits block new adapter use, including
when the store retains a last-known-good snapshot. A malformed argument list fails closed.
Neither model text nor a run request's IPC selects an executable, endpoint,
model or workspace; only the operator's Settings form or file edit does.
Execution requires the budget acknowledgement; imports and snapshots make no
model call and do not ask for it.
The form discloses the configured execution model and endpoint origin; the owner
retains that selection before paid probing, separately from any source model name.
Import never initializes or validates the model transport.
The bridge receives a minimal OS environment and no credential. Production
operator setup documentation belongs in
[`pwrdrvr/pwragent.ai/docs`](https://github.com/pwrdrvr/pwragent.ai/tree/main/docs).

## Settings

**Settings › Experimental › Open Math Harness**, directly under the Research
runs switch, is the one home for the Harness source and the MathOS Platform API
key. It is not under AI Providers: a `@mathos/…` model provider imported from
Codex keeps its own *model* key there, while the Platform key is a different
credential (the probe below used it for platform metadata and the runtime's
`whoami`, never against the model API).

One explicit-save form (`useSettingsDraft`, `useUnsavedSettingsChanges`) chooses
**Connect with**: **MathOS Platform** or **Custom bridge**, written as
`[research] harness_source`. Without that key, a profile that already configured
a bridge program keeps it and every other profile reads the MathOS Platform.

- **MathOS Platform** (the default): the API key, a **Team** found with **Find
  teams** (the platform's `orgs` for the stored key, on the saved address; a single
  team is chosen for you), and an optional **Platform address** that defaults to
  the hosted platform. Save writes `[research.mathos] team` and, only when it is not
  the hosted platform, `origin`. A team must be a MathOS team id; an address must be
  a plain HTTPS origin (HTTP only to this machine).
- **Custom bridge**: program (an absolute path, typed or chosen in the system file
  picker), arguments one per line, model endpoint, model, and the model key's
  variable name, written to `[research.harness]`. Save validates with
  `normalizeResearchHarnessConfig`, the same rules execution applies, and writes
  only those keys through the path-based config writer; blank optional fields
  delete their key, comments and other keys stay, and arguments the box cannot
  show are kept as stored until it is edited. **Remove bridge** deletes the
  bridge's keys; a table holding none of them reads as no bridge.

**Check connection** / **Check bridge** reuses the owner check (`hello` only,
from the temporary directory, nothing written). In MathOS mode the section also
states what the hosted platform offers today: importing swarm records works;
running, stopping and discovery reads are not offered (see the probe below).

The **MathOS Platform API key** is stored in the profile's encrypted secret store
as `mathosPlatformApiKey`, like the Boat key. Windows see presence only, read
without decrypting it. It is never written to `config.toml` and never given to an
agent, a model or a child process. Only the owner's MathOS client reads it.

## MathOS Platform client

PwrAgent reads the hosted platform itself; no bridge process is involved
(`apps/desktop/src/main/research/mathos-platform-connection.ts`). It speaks the
shapes the platform's own web client uses:

1. **Runtime version.** `open` names a runtime version, so the owner reads the
   version the platform's web app pins (`/` → `/app/assets/index-*.js` →
   `runtime` and `ipc`). Asking for the version the platform currently serves is
   what keeps this client from requesting a runtime change on the team's VM.
2. **Open.** HTTPS `POST /v1/open` with `Authorization: Bearer <key>` and
   `{version, ipc_version, wake: false, ticket: true, team}`. An asleep VM is
   reported, never woken; a preparing VM is polled for at most 30 seconds. A
   ready answer must name a valid environment, the requested version and IPC
   version, and a printable ticket.
3. **Runtime socket.** WebSocket `/v1/runtime/<environment>?ticket=<ticket>` with
   subprotocol `agent-vm-runtime-v1`. The first line is `{"nucleus_key": <key>}`;
   then binary UTF-8 JSON lines `{id, op, …}` are answered `{id, ok}` or
   `{id, error}`. Lines are bounded at 512,000 bytes, requests at 30 seconds and
   sixteen outstanding.
4. **Operations.** `hello` sends `whoami`: import needs a `swarm` handle with
   `records`; discovery needs a `discovery` handle *and* a recognized read-only
   `runs.list` (the deployed runtime held handles without `runs.*`). Execution,
   cancellation and research functions are never offered, so the owner never asks
   for them. `records` maps to `swarm.records` (at most fifty), `status` to
   `swarm.status`, and discovery reads to `runs.*`, as the reference bridge maps
   them. Every request is a read, so after the runtime closes the next request
   opens the VM again with a fresh ticket.

5. **Choosing a swarm.** The New run form lists the team's swarms instead of asking
   for IDs: every session on the VM (`sessions.list`, else `conversation.list`, at
   most 200), then each session's running or latest swarm from its read-only
   `swarm.status`, eight at a time. Sessions that started none are skipped; a VM
   with none says so, and a refusal is shown rather than an empty list. Choosing
   one fills the project, session and swarm and titles the run with its task.
   Older swarms of a session that started several are reachable by typing IDs.

A run records its source at admission (`sourceKey`: the platform origin and team,
or the bridge program). Reconcile refuses a connection from a different source,
since another deployment or team can hold the same project, session and swarm
names; older runs without a key are unaffected.

The key leaves the owner only in the `Authorization` header to the configured
origin and the runtime's first line. Errors carry the platform's own words,
bounded, never the key or a ticket.

## Wire contract

The installed bridge exchanges UTF-8 JSON-RPC 2.0 lines over stdio. Stdout is
protocol-only. Frames are bounded to 512,000 bytes; requests time out after
30 seconds, with at most sixteen outstanding. Bridge callbacks use string IDs;
owner requests use numeric IDs. Callback identities cannot be replayed within a
connection. Stderr is drained without copying it into the research journal.

| Owner method | Parameters / result |
| --- | --- |
| `hello` | `{version: 1, upstreamRevision}` → `{version: 1, upstreamRevision, import, execute, cancel, researchFunctions?}`. Versions and the upstream revision must match. Capabilities must be explicitly true. |
| `execute` | `{version: 1, runId, project, session, swarm, objective, workers, deadlineAt}`. The bridge must bind this identity and these limits before admission. A lost response is not retried. |
| `records` | `{project, session, swarm, after, limit: 50}` → the upstream `RecordsResponse`: `{swarm, records, next?}`. Records carry their original `seq` and `at_ms`. |
| `discovery.status`, `discovery.problems`, `discovery.tree` | `{project, run, problem?}` → upstream discovery v6 snapshots via UI `runs.status`, `runs.problems`, `runs.tree`. Explicit `discovery: true` capability is required; discovery execution is unavailable. |
| `cancel` | `{runId, project, session, swarm}` → `{runId, swarm, stopped: true}` only after the exact run's owned work stopped. A request being accepted, a disconnected socket or a bridge process exiting is insufficient. |

The bridge's `model_complete` callback accepts `{messages}`. PwrAgent selects the
endpoint and model and supplies only ordinary `research_read` and
`research_update` functions on every request. The bridge must implement those
functions against its authenticated run/member service; `researchFunctions: true`
asserts that dispatcher exists. `research_update` proposes a finding or candidate,
never a review or an ownership change. Never advertise this capability without a
dispatcher, or bypass Harness's service grants or member confinement.

Execution requires cancellation capability and two actual compatibility calls:
a nonce-bearing ordinary function call, then consumption of its tool result.
There is no model listing, native tool-search request, deferred schema loading,
implicit endpoint selection or assumed tool capability. Imports skip the model
adapter entirely. Probe calls spend model budget. The owner fences new model
calls at cancellation/deadline; remote cancellation still requires acknowledgement.
Tokens/dollars remain unknown, source call counts are partial observations, and
there is no hard spend cap. Provider billing may continue for an in-flight call.

`scripts/research-harness-ui-bridge.mjs` implements observation against an
explicitly authorized **unlabelled development UI socket**, using the actual
upstream `{id, op: "swarm.records", ...}` / `{id, ok}` envelope. It advertises
neither execute nor cancel. Labelled/platform links and authorized execution
require a separately installed bridge; the window API cannot start/stop/judge a
swarm. The full runtime still requires its Linux/bubblewrap/deployment environment.
The reference script is supplied in this repository, not installed as a packaged
runtime. The desktop ships the adapter and loads only an explicitly configured bridge.

The reference bridge also maps `status` to `swarm.status`, and discovery reads to
the actual UI `runs.*` operation names. A discovery import retains status, all
returned problem rows, and optionally one problem's tree. It makes no model call
and has no source start/stop control. The source tree's `truncated` flag is visible;
its missing suffix is never invented or treated as a continuation cursor.
Snapshot provenance explicitly identifies an owner observation ordinal/time,
because these APIs provide no source event sequence. Raw bounded responses and
their hashes are retained alongside normalized values in one transaction. The
graph and paged list use the same recorded node/parent identities. Source-reported
verification remains separate from a PwrAgent verification target or review.

## Normalization and recovery

The owner records schema version, upstream revision, project/session/swarm,
original sequence/time, member/direction and canonical-record SHA-256. Every
record has a retained observation, including unknown additive variants. Directions,
findings, submissions and member execution states also project into native items.
Source verdicts are observations, preserving independent local review history.
After local acceptance, the operator can explicitly complete a retained import
or ended execution. Completing an import does not request source cancellation.

A service page is at most fifty records and 256,000 JSON characters, with a
16,000-character record bound. The complete page is validated before one atomic
append of its normalized events and cursor. Gaps, conflicting duplicate records,
foreign origins, members the `started` record did not name, and escaping paths
are refused. Exact duplicate pages write nothing.

Members come from the source. The `started` record, always sequence 1, names every
member of the swarm, so the existing `records` reply carries the count and the
protocol version is unchanged. Execution declares the operator's member slots
before dispatch, because the bridge binds that limit, and refuses a `started`
record that names more. An import has read nothing when it is created, so it
declares no slots and a limit of `RESEARCH_MAX_WORKERS` (64). When `started`
arrives, each named member takes the next slot, `a1` onward, through one
`members` event in that page's commit; a source naming more than 64 is refused.
An import created before this rule declared eight slots and keeps that limit;
its unused slots are marked stopped, as before. Run summaries and replay read a
run's limit from its creation event through `researchWorkerLimit`. The run card
shows an import's member count without a limit, and execution's against the
operator's. A continuation cursor must match the observed prefix. The
native 100,000-event guard stops a runaway journal; receipts and cancellation remain
available at that guard. Empty polling does not persist state.

Evidence remains relative to the canonical local workspace captured by the owner
at admission. The main process rejects traversal, absolute paths, root replacement
and escaping symlinks. A remote path is never opened on the viewer's filesystem.
This does not fetch remote artifacts: the operator must have the originating
project mounted at that workspace.

Intent is durable before launching or dispatching. A timeout, lost execution
response, unknown cancellation, malformed page or owner loss retains an unknown
outcome. An unacknowledged cancellation is recorded as `unresolved: "cancel"` in
the Harness state, so it survives the owner rewriting the run's status on
restart. No execution or cancellation is blindly retried. Reopening never starts
the bridge or a model request. A late page cannot resurrect a stopped run.

A process that dies writes no unknown boundary. The next launch retires the run
as interrupted, but its last Harness state still says `pending` or `running`.
`researchHarnessEffectiveState` treats that pair as `unknown`: the run chip,
the outcome callout, the run list's attention group and reconcile eligibility
all read it, so a dead run never shows as running and can always be reconciled.

**Reconcile** is an explicit, read-only import into the same run from its stored
cursor. It applies to `unknown`, `stopping`, `imported` and stale `reconciling`
swarm runs; a discovery snapshot has no cursor and takes a new snapshot instead.
It is refused for a non-coordinator, while this process still holds the run's
connection, and for a run another process holds. Holding follows
`researchRunHeldBy`: a run's own process, or any later process once a Harness
run is no longer live and the process that started it is gone. A native
PwrAgent run is different: it outlives its process and is taken over, still
running, by the next one. The same rule lets the
operator review and finish a retained import or ended execution after a
restart; cancelling still needs the process that holds the bridge. The
`reconciling` intent commits before the bridge starts. The bridge must advertise
`import`; the owner sends only `hello` and `records`, never `execute` or
`cancel`. Each page commits with its cursor under the same validation as a live
page, at most twenty pages per reconcile. Only the source's own `ended` record
settles the outcome: it sets `ended`, clears `unresolved`, and turns a
still-`stopping` run into its requested terminal status. Otherwise an execution
stays `unknown` and an import returns to `imported`, with a note giving the
records read. A bridge failure or shutdown restores the prior outcome and keeps
the records already committed.
Shutdown aborts model calls, drains pending requests and awaits bounded termination
of the owned bridge process tree. This says nothing about remote work stopping.

## License review

The upstream repository is Apache-2.0; its full deployment includes separately
licensed dependencies and Codex notices. This change independently implements
public wire shapes and ships no upstream source, runtime, images, Rust crates,
model weights or new npm dependencies. First-party MIT and existing disclosures
remain intact. Vendoring or distributing any Harness material requires another
dependency/disclosure review; the upstream top-level license alone is insufficient.

`node scripts/research-harness-wire-oracle.mjs /path/to/pinned/checkout` is an
offline, development-only conformance check. It builds a temporary oracle using
the upstream interface crates and their existing MIT/Apache-2.0 serde dependencies,
and checks the contrived fixtures with the actual Rust deserializers. It neither
copies upstream source into this repository nor installs a shipped dependency.

## Verification and persistence budget

Generated lifecycle commands compare dispatch/cancel counts and lifecycle against
an independent model over real SQLite. Oracles exercise the actual process and
socket envelope, split frames, malformed frames, process exits, a loopback Chat
Completions server, the two-call probe and an external execution fixture. These
are contrived fixtures, not evidence of a deployed Open Math OS service or a paid
hosted-model run. Electron fixtures show source provenance, unconfirmed cancellation
and a source-accepted candidate still awaiting local review.

`research-harness-members.property.test.ts` generates source swarms of 1 to 64
members over real SQLite. An import admits exactly the members its source names
and attributes each record to its member's slot; execution keeps the operator's
limit; gaps, conflicting duplicates, foreign origins, escaping paths and unnamed
members are refused at every size. Before this rule it failed on its first run,
shrunk to a nine-member import.

`research-harness-settings.property.test.ts` drives random sequences of Settings
saves, Remove bridge, source choices and MathOS team/address edits over
hand-written files against a model, refuses invalid values before writing, and
round-trips the Platform key through the real settings service. Its first run
found a removal that left a hand-written table unreadable and a settings snapshot
that omitted the research section; both are fixed.

`mathos-platform-connection.oracle.test.ts` runs a fake platform with the web
client's shapes. A property imports generated swarms of 1–6 members and up to 120
findings through `ResearchHarnessService` over real SQLite while the runtime
splits every reply at arbitrary byte boundaries, and checks that the key appears
only in the Bearer header and the first line. Removing the client's partial-frame
buffering fails it. Other cases cover `wake: false`, asleep, preparing, refused
keys, runtime/version mismatches, invalid tickets, protocol mismatch, over-long
lines, reconnect with a fresh ticket and the discovery rule.
`research-harness-settings.spec.ts` drives the real app against a loopback fake
platform: store the key, find the team, save, check, and import a swarm from the
New run form.

The adapter follows the native incremental research contracts. Run summaries omit
source state; the selected run receives it with its change pages, and source item
provenance travels on the changed item. Admission, cancellation, model callbacks
and source redelivery checks read headers, bounded items and indexed source
receipts rather than replaying the journal. A real SQLite oracle forbids replay
on those paths and checks the source indexes across a 1,000-record journal.

Mutation checks removed each lifecycle fence independently. The late-record oracle
then observed `exhausted` instead of `stopped`; the late-probe oracle observed an
`execute` after cancellation. Both failed with exit 1 and pass with the guards
restored. The malformed-argument oracle also failed before the config parser was
made to reject unsupported Harness values instead of skipping them.

The checked-in SQLite budgets measure the feature after database setup:

| Boundary | Commits | Observed WAL bytes |
| --- | ---: | ---: |
| Eleven-record completed import | 4 | 156,592 |
| Sixty-four-member import: two pages and the ended boundary | 5 | 486,192 |
| Six-record source page and cursor | 1 | 70,040 |
| Fifty repeated pages | 0 | 0 |
| Confirmed cancellation | 2 | 78,280 |
| Execution admission with model provenance and an initial source page | 4 | 185,432 |
| Changed Harness configuration revision | 1 | 4,120 |
| One thousand adapter configuration reads | 0 | 0 |
| Discovery status/problems/three-node tree import | 3 | 98,912 |
| Repeated discovery request identity | 0 | 0 |
| Reconcile: intent, one seven-record page with cursor, settled outcome | 3 | 131,840 |
| Bridge capability check (`hello` only) | 0 | 0 |

At one six-record page per minute across the owner, the measured rate is
`(1/60 commits/s) × 70,040 bytes/commit × 86,400 s = 100.86 MB/day`,
or 8.40 MB over one run's maximum two hours. The source-state and source-receipt
indexes add WAL pages while preserving the commit, statement and row budgets.
Their two extra pages also add 8,240 bytes to the daily compaction fixture
(1,483,232 bytes total), with the same two commits: approximately 0.00824 MB/day
of additional maintenance WAL at one compaction per day.
Idle polling and token streaming add zero writes. Four imports/hour at the measured
size add approximately 15.03 MB/day. Declaring members adds rows, not commits:
the `members` event and one item per member ride in the page that carries
`started`. An eleven-record import has one more row than when it pre-declared its
slots, and a discovery snapshot one fewer, since it no longer declares an unused
slot. A 64-member import is 5 commits and 394 rows; four of those an hour add
`4 × 24 × 486,192 bytes ≈ 46.67 MB/day`. WAL bytes vary with payload/page layout and
are recorded, not asserted; commit/statement/row budgets fail in either direction.
Configuration reads add zero MB/day. Saving the Harness settings form is one
operator config write, already counted by the changed-configuration revision
above; storing or removing the Platform key is one secret-store commit per
operator action, with no per-turn, per-event or timer writes. One configuration edit/hour at the measured
commit size adds approximately 0.10 MB/day through the existing config snapshot.
Four explicit discovery imports/hour at the measured three-node fixture size add
approximately 9.50 MB/day; there is no background discovery polling or per-node
commit. Larger bounded snapshots cost more WAL bytes in the same three commits.
Reconcile is an operator action, not a timer: four per hour at the measured size
add `4 × 24 × 131,840 bytes ≈ 12.66 MB/day`, and each additional page adds one
commit. Bridge checks and status reads add zero. The `observedAt` and
`unresolved` fields ride in Harness state events that were already committed, so
no existing budget's commits, statements or rows changed. Run-list summaries read
the Harness phase through the existing indexed state subquery and write nothing.

## Milestone acceptance

`research-performance.spec.ts` measures native Electron navigation with 1,000
contributions across ten recorded worker identities over the lifetime of a run,
while retaining the eight-concurrent-worker admission limit. The initial checked
gate is 2,000 ms for opening Research, 2,000 ms for finding and opening the last
contribution, and 64 MiB of incremental renderer JS heap. Every run attaches its
measurements as JSON, including failures. These are fixture performance budgets;
deployed model execution and source-service compatibility require separate evidence.

The production authorized execution bridge and deployed Harness acceptance remain
outstanding. The authenticated MathOS Platform probe below establishes access to
the deployed runtime, but that deployment's window API does not expose the
execution/cancellation or discovery operations required for Phase 2 acceptance.
The read-only UI bridge cannot acquire those capabilities. Passing fixture tests
or upstream wire deserialization does not establish live execution, remote
cancellation, or hosted-model compatibility.

The opt-in `research-harness-live.integration.test.ts` accepts a private JSON
configuration path in `PWRAGENT_TEST_HARNESS_ACCEPTANCE_CONFIG`. It requires the
explicit bridge configuration, canonical workspace, persistent private state
directory and stable acknowledged request identity. Ordinary unit/CI runs skip it.
It runs the real process/model adapters, requests scoped stop after active
execution, and retains a digest-only result alongside the private journal. Reusing
the request identity never replays an unknown start. A failed or interrupted
acceptance run requires source reconciliation before any new identity is used.

### Authenticated Platform compatibility probe — 2026-11-17

The operator-supplied **MathOS Platform API Key** authenticated both platform
metadata and the runtime's `whoami` operation. This credential was never used
against the OpenAI-compatible model API. A contrived project named
`PwrAgent contrived Harness acceptance 2026-11-17` was created once, with a
durable local intent before dispatch and an HTTP 200 confirmation. There was no
retry of project creation. No model work was started.

The [sanitized probe evidence](research-harness-platform-compatibility-2026-11-17.json)
records runtime version `0.58.0`, IPC version `6`, and its reported bundle hash.
The deployed Git revision is unknown; the investigated upstream revision remains
the bridge contract pin, not a claim about the deployed bytes. The evidence omits
credentials, runtime tickets, account/team/project identifiers and private content.

Platform metadata uses HTTPS `POST /v1/<operation>`. Runtime operations instead
use the ticket returned by `open` over WebSocket
`/v1/runtime/<environment>?ticket=<ticket>`, subprotocol `agent-vm-runtime-v1`,
and binary UTF-8 JSON lines. The public web client's transport established this
distinction; HTTPS 404 responses for runtime operation names did not establish
their availability. The authenticated probe used the existing `ws` dependency;
no dependency or runtime was added to distribution. `open` used `wake: false`.

The probe then established these narrower facts:

- `swarm.status`, scoped to the contrived project/default session, was recognized
  and returned `invalid_input: this session has started no swarm`.
- `runs.list`, scoped to that project, was rejected as an unknown operation. The
  runtime's reported handles contained no discovery endpoint, and its parser's
  enumerated operations contained no `runs.*` operation.
- That same enumeration exposed only `swarm.status` and `swarm.records` for
  swarms. Although a reported swarm handle included `stop`, the window dispatcher
  exposed no `swarm.stop` or `swarm.start`. A handle alone is insufficient evidence
  of a callable operation. No mutation was attempted to test that absence.

PwrAgent's own MathOS client (above) implements the read path this probe
established: `open` with a ticket, the runtime socket, `whoami` and
`swarm.records`. Its tests use a fake platform with the web client's shapes; a
live import from a hosted project with a started swarm has not yet been run.

This is an authenticated compatibility result, not a successful live acceptance
run. There were no source records to import in the new project, and no hosted
function-calling, execution, reconnect or remote-cancellation acceptance was
performed. A conversation/session stop is not evidence that one exact swarm's
owned work has stopped. Starting an agent with prompt-only worker/deadline limits
would not satisfy the owner's admission contract either.

Completing Phase 2 requires an authorized deployment/service path that exposes
bounded execution, the small research-function dispatcher and exact-run stop
acknowledgement, plus a deployment exposing the required discovery reads. That
path must preserve the service grants and member confinement. A window credential
must not be relabelled or used to fabricate those grants. Once available, run the
existing opt-in acceptance scenario with explicit model configuration and a
stable request identity. Until then the PR remains a draft and Phase 2 remains
incomplete. The temporary credential file and in-memory probe processes were
removed after this probe.
