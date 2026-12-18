# Resource Checkouts UI

The Resources screen shows the operator every scarce resource PwrAgent
coordinates: one row per canonical capacity domain, its holder, queue,
readiness, instructions, authority, and cleanup or recovery state. Agents
check resources out; the operator watches, takes a manual hold, releases, and
recovers.

The product requirements are in the Linear PRD "Resource checkouts across
profiles and the Federation". The interactive design is the Claude Artifact
linked from the PR that added this screen.

This screen owns no allocation logic. It reads snapshots and sends typed
action requests through one data source. The allocator, the machine broker,
the Federation coordinator, provider adapters and their storage are separate
work.

## Files

| Path | Role |
|---|---|
| `packages/shared/src/contracts/resource-checkouts.ts` | The contract: snapshot DTOs, action requests, action results, change event. |
| `src/renderer/src/features/resources/resource-checkouts-source.ts` | `ResourceCheckoutsSource`, and the production factory over `desktopApi`. |
| `src/renderer/src/features/resources/resource-view-model.ts` | Presentation rules: conditions, gates, labels, filters. |
| `src/renderer/src/features/resources/useResourceCheckouts.ts` | Reads, follows change events, and sends actions. |
| `src/renderer/src/features/resources/ResourcesScreen.tsx` | The screen, mounted in the standalone `ResourcesWindow`. |
| `src/renderer/src/features/resources/preview/` | Invented fixtures, a simulated authority, and the dev-only preview window. |

## Entry points and gating

**View → Resources** appears once the owner serves resource checkouts; a
waiting thread's context rail, the Continue After dialog, and a transcript
checkout chip can open it on a specific resource through
`openResourceCheckoutsWindow({ resourceId })`. The transcript shares one catalog read across checkout chips and refreshes
while a popover is open. The recorded allocation and request identity come
from the saved continuation. The popout reads through these optional
`DesktopApi` methods (`lib/desktop-api.ts`):

```ts
readResourceCheckouts?: () => Promise<ResourceCheckoutsSnapshot>;
onResourceCheckoutsChanged?: (callback: (event: ResourceCheckoutsChangedEvent) => void) => () => void;
performResourceCheckoutAction?: (request: ResourceCheckoutActionRequest) => Promise<ResourceCheckoutActionResult>;
```

`createDesktopResourceCheckoutsSource` returns `null` when any of them is
missing. The menu row opens or focuses one native utility window without covering the thread
window. A stored view from the earlier in-window explorer opens the thread
view. Clicking a holder opens that thread in the primary window.

The popout shows the local instance's catalog, including external resources
it can see over Federation. Remote viewer windows have no checkout UI.
The popout shares the local owner's existing service and monitor.

The Resources window stays available when Settings → Federation →
Resource checkouts is off. Agents with outstanding checkouts can still check
status, release holds, and cancel queued requests. The snapshot's
`agentTools` reports that setting, and the screen shows
an **Agent checkouts off** strip while it is `disabled`, so an idle pool is
not mistaken for no demand. The service reads the setting on every
observation and includes it in the revision fingerprint, so a toggle reaches
an open window on the next 2-second poll.
`src/main/__tests__/resource-checkout-agent-tools-snapshot.property.test.ts`
holds this rule.

## Owner wiring

The owner starts the [resource checkout authority](resource-checkout-authority.md)
for an active profile and returns it to the Electron shell. The local main
and Resources windows expose the checkout preload methods through
`resource-checkout-ipc.ts`. The authority derives the operator identity
after the handler verifies the sender is the top frame of a permitted local
window. Only the popout subscribes to checkout change events.

Do not import the preview fixtures or `createPreviewResourceCheckoutsSource`
from production code. Production never shows invented availability or
simulated results.

## Snapshot semantics

- **One row per capacity domain.** Aliases, advertisements and execution
  routes belong to the resource; never send them as separate resources.
- **`revision` is monotonic per viewer.** The renderer ignores a snapshot
  whose revision is not higher than the one on screen, and ignores a change
  event whose revision it already has. Reads can land out of order.
- **The server decides `condition` and the action gates.** The renderer may
  only make them more conservative:
  - no bound authority, an ownership conflict, or an `unresolved` authority
    shows **Ownership unresolved** and blocks every action except
    `resolve_ownership`. The inspector shows `ownershipConflict.reason` and
    its `remedy`. When the conflict carries a `resolution`, the callout
    offers it under the resolution's label, and the dialog shows its
    `consequence` before sending. See
    [Ownership unresolved](resource-checkout-authority.md#ownership-unresolved);
  - an authority missing from `authorities`, or not `reachable`, shows
    **Authority unreachable** and blocks every action;
  - `available` with capacity fully held shows **Busy**;
  - `administrative_release` stays blocked until `recovery.fencing` is
    `verified`.

  `__tests__/resource-view-model.property.test.ts` holds these rules.
- **Absent gate means not offered.** A blocked gate is shown disabled, with
  its `detail` in the tooltip. Use `not_authorized` for permission and say
  what the viewer lacks.
- **Busy, unreachable, interactive prerequisite and ownership unresolved** each
  have their own glyph and wording, not only a color.
- **Instructions are untrusted shared content.** Send a bounded plain-text
  `excerpt`. The UI shows it as text and never as an instruction.
- **This machine needs positive evidence.** A `machine_broker` resource is
  listed under This machine only when an advertisement has `isViewer` or
  `onViewerMachine`. Set `onViewerMachine` only after both machine-ids
  resolve and match; an unresolved id leaves a peer's broker under
  Federation.
- **One canonical key rule.** A key is a lowercase scheme, a colon and an
  identifier, such as `device:bench-scope/usb-3`; `machine:` is reserved for
  this machine's capacity. The Register dialog checks it as the operator
  types with `canonicalResourceKeyProblem` from the shared contract, the
  same function the main process parses with, and keeps **Save draft**
  disabled while it reports a problem.

## Usage history

The inspector's **Last 30 minutes** chart stacks held units under waiting
units, one bar per 30 seconds, against a dashed capacity line. An exclusive
resource counts one unit per allocation and per queue entry. On this
machine's CPU pool a line shows the whole machine's busy CPUs, so capacity
that is held but idle stands out.

- **Busy CPUs.** `MachineLoadHistory` (`src/main/resource-checkouts/checkout-usage-report.ts`)
  samples `os.cpus()` counters on the same poll, in memory only. `read()`
  averages them into `usage.busy`, one value per 30-second bucket aligned
  to multiples of `RESOURCE_USAGE_BUCKET_MS`, the same buckets the bars
  use, and leaves out buckets without samples. The line breaks there. Like
  the rest of `usage`, it is attached after the fingerprint, and other
  resources and peers never carry it. Because it moves without a revision,
  the screen reads the snapshot again on each 30-second tick, and
  `acceptSnapshot` takes a same-revision snapshot observed later.

- **Memory only.** The checkout store keeps current grants and queues, not
  history, and the chart adds no SQLite reads or writes.
  `ResourceUsageRecorder` (`src/main/resource-checkouts/checkout-usage-history.ts`)
  watches the projection the service already reads on its 2-second poll and
  appends a point only when held or waiting units change. Each series keeps
  one point from before the window and at most `MAX_USAGE_POINTS`. A
  resource unseen for 30 minutes is dropped. A restart starts empty, and
  the chart says when recording began.
- **Unanswered reads are not observations.** An `unreachable` or
  `ownership_unresolved` resource, or one served from a last-known
  snapshot, adds no point. The first such read sets `unobservedSince`, and
  the chart draws everything from then on as not recorded instead of
  extending the last value. The condition change that brought that read
  publishes a revision, so the renderer learns of it at once; the next
  answered read clears it.
- **Out of the fingerprint.** `ResourceDomain.usage` is attached in `read()`
  after the revision fingerprint, so time passing never publishes a
  revision. The last point holds until the next revision, and the renderer
  extends it to now. Peers never send `usage`.
- **The snapshot's clock.** Main stamps the points and `observedAt` with a
  clock that never steps back, so after the wall clock does, main runs
  ahead of the renderer's `Date.now()`. `useResourceCheckouts` records
  `observedAt` and `performance.now()` when it accepts a snapshot. Each
  30-second tick reads `performance.now()` too, and the chart's clock is
  `observedAt` plus the monotonic time since then, never less than
  `observedAt`. An idle resource publishes no revision, so a wall-clock step
  while the screen is open must not move this clock. After a forward step
  past main's lead, main follows the wall clock and the chart trails it
  until the next snapshot; the newest point still bounds the chart.
  `usageChart` returns the `now` it drew to, and the readout and the
  recording note measure ages from it. `__tests__/ResourcesScreen.property.test.tsx` holds this rule.
- **One moment per bar.** `usageChart` (`resource-usage.ts`) draws each
  bucket's busiest moment, by held plus waiting then by held, so a bar's
  two segments come from the same instant. The heading's peaks are each
  series' own maximum over every observed moment, not the bars' maxima.
- **The current bar is live.** The bar holding now is still filling, so
  while reads are answered it shows the value in force now, marked `live`,
  and moves as revisions arrive; the readout calls it **Now** and agrees
  with the holder and queue beside it. An earlier, busier moment in the
  same 30 seconds must not stand in for now: a grant that moves units from
  waiting to held lowers the total, and the busiest-moment rule kept
  showing the pre-grant holder. When reads stopped inside the current
  bucket, the bar keeps its busiest observed moment and the readout says
  **Last seen**.
  `__tests__/resource-usage.property.test.ts` and
  `src/main/__tests__/resource-checkout-usage-history.property.test.ts`
  hold these rules.

## Action semantics

- Each operator intent carries one `idempotencyKey` (`rco-<uuid>`). A dialog
  reuses its key when the operator presses **Send again** after an `unknown`
  outcome, so a retry cannot double-apply. Separate steps and deliberate
  retries after confirmed rejections get fresh keys. Dialog-less actions (`extend`,
  `cancel_request`) keep one key per target (allocation and generation, or
  queue entry) until a definite outcome, so clicking again after `unknown`
  resends the same key.
- Several actions can be in flight at once. Each one's button stays busy
  until its own result arrives.
- Grant-scoped actions (`release`, `extend`, `fence`, `verify_cleanup`,
  `administrative_release`) carry the `allocationId` and `generation` the
  operator saw. Reject a stale generation with `stale_generation`.
- The authority supplies recovery evidence and gates for each failed
  allocation. The recovery dialog stays bound to the selected allocation
  even as other jobs enter or leave recovery.
- `request` comes from the operator, and its holder is the operator. It
  never names a thread as owner. On counted resources the operator selects
  the unit count. Agents request through their own tools.
- Results are reports, not state. After any result the renderer re-reads and
  shows what the snapshot says; it never applies a grant or queue entry
  locally. `rejected` keeps the dialog open with the message; `unknown` offers
  **Send again**. A dialog's failure is shown only in the dialog; the
  screen's notice reports successes and failures of dialog-less actions.
- `administrative_release` requires a non-empty `auditNote` and verified
  fencing. It must never erase an active owner.
- `register_definition` creates a `pending_registration` resource. It is not
  requestable and not visible to other instances until the registry confirms
  it.

## Preview

A development build serves the screen at `#resources-preview` (`main.tsx`),
over invented fixtures and a simulated authority with a role switch (Operator,
Member, Viewer). The screen shows a **Preview data** banner whenever its
source's `origin` is `"preview"`. `import.meta.env.DEV` removes the route and
its chunk from production builds.

## Persistence

The screen itself writes nothing. When the service persists allocations,
renewals or audit records, follow the SQLite write-budget rules in
[sqlite-write-volume.md](sqlite-write-volume.md#sqlite-write-volume-instrumentation).
