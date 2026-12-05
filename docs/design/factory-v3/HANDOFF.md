# Factory v3 — Morning Decision Queue: build handoff

This is the build spec for one consolidated PR. Factory v3 turns the Factory
window into a short decision queue. It does not add another dashboard.
The interactive reference is `project/Factory v3.html` (serve the folder over
HTTP). The same build is published as a private Claude Artifact (link in
[SOURCE.md](SOURCE.md)). Hash routes: `#queue`, `#merge-all`, `#board`,
`#timeline`, `#backlog`, `#policy`, `#keys`, `#empty`.

Base: origin/main `1462de375` (v1.6.5). Every shipped piece listed in
“Reuse” below already exists there. Build on it; do not rewrite it.

Read first, as the repo requires: `apps/desktop/AGENTS.md`,
`docs/design/desktop-style-guide.md`, `docs/UI-THEME.md`,
`docs/desktop-chrome-tokens.md`, `apps/desktop/docs/accessibility.md`,
`docs/property-model-oracle-testing.md`.

---

## 0. The product in one paragraph

Each morning Harold opens Factory on **All projects** and sees **Queue**.
The queue has two parts: **Ready to land** (merge these) and **Needs you**
(one reason each: `Can't undo`, `Blocked`, `Needs review`). Selecting a row
opens its **proof strip** and **one decision** beside it, with no jump. Every
button names exactly what it will do and then does it. `j`/`k` moves through
the queue, `m m` merges, `r` reviews, `f` fixes. After each decision the
selection moves to the next open item. Work in progress stays out of the way
in **Board**. Intake waits in **Backlog**. Target: under 30 seconds per item,
and 15 PRs cleared in about 90 seconds.

---

## 1. Shell: two rows of chrome

| Row | Height | Contents |
|---|---|---|
| Titlebar (unchanged) | `--chrome-band-h` (38px) | `BrandLockup` + `FACTORY` eyebrow · spacer · `Today $X of $Y` · `Autopilot · Off/Observe/Semi` pill · Director Voice mic |
| Workspace bar (new, replaces toolbar + mode tabs + view toggles + walkthrough bar + column pills) | `--factory-viewbar-h` **44px** | Left: scope button · Center: `Queue N` / `Board` / `Backlog N` · Right: [`Kanban`/`Timeline` only on Board] `+ Brief` · freshness · refresh · `?` |

### Geometry (zero-CLS)
- `.factory-viewbar { display:grid; grid-template-columns: minmax(0,1fr) auto minmax(0,1fr); gap:12px; padding:0 12px; }`.
  The symmetric `1fr` sides keep the view switch centred. It must not move
  when the right cluster gains the Board sub-toggle, when the freshness text
  changes, or when the scope label changes. The Playwright check is in §9.
- View switch: the existing segmented-control styling, 30px tall, with 24px
  buttons. Counts use `tabular-nums` with `min-width: 2ch`. The Queue count
  uses `--accent` only while the Queue tab is selected and the count is above 0.
- Board sub-toggle: a small segmented control (26px tall, 20px buttons) that
  is the **first** item of the right cluster. The cluster is right-aligned,
  so adding the toggle moves nothing to its right.
- Freshness: `min-width: 11ch; text-align:right; tabular-nums`. Use
  `Updated 2m ago` or `Refreshing…`. Keep the existing `.factory-refresh-status`
  logic from #5003, and spin only the icon (`[data-busy] .icon { animation: spin }`).
- Scope button: 28px tall, `max-width: 240px`, ellipsis. Its menu is a
  `role="menu"` built with `useMenuNavigation`. It lists `All projects`
  (default), a separator, pinned and active projects with their item counts,
  a separator, and `Add project…` (the existing `FactoryProjectForm`).
- Under 640px container width: hide the freshness text and the titlebar spend,
  and collapse the bar columns to `auto 1fr auto`.

### Where every old mode goes (no capability is lost)

| Today | v3 home | Notes |
|---|---|---|
| `Board` task tab | **Board** view | Kanban, plus Timeline as a sub-toggle |
| `Kanban \| List \| Timeline` toggle | Board → `Kanban \| Timeline` | **List is retired.** Queue now covers decision triage and Kanban covers the full inventory. `readFactoryViewPreferences()` maps a stored `"list"` to `"kanban"` (read fallback; no config file is involved). |
| `Prepare` tab (`FactoryPreparation`) | **Queue** rows + the Board `Fix & review N unstarted…` action | Each Needs-you row's primary CTA is the per-PR prepare action. The batch dispatch moves to the Board bar and reuses `FactoryPreparation`'s batch logic inside a sheet. |
| `WALKTHROUGH` bar (`FactoryWalkthroughPanel`, `partitionWalkthroughQueues`) | **Queue** itself | `j`/`k` plus auto-advance are the walkthrough. `partitionWalkthroughQueues` feeds the classifier (§6.3). The walkthrough review-timing choice moves to Autopilot settings. |
| `To-dos` tab (`FactoryDecisionInbox`) | Split | Spec and commit approvals become **Queue → Needs you → Can't undo** items. `start_thread` and deferred to-dos go to **Backlog**. Any other to-do also lists in Backlog under the `To-dos` filter. |
| `Brief` tab (`FactoryProjectBrief`) | `+ Brief` slide-over (480px), shortcut `n` | `promoteBacklogToBrief` opens the same slide-over pre-filled from a Backlog row's `⋯` menu. |
| `Set up semi-auto` button | Autopilot pill → slide-over → `Autopilot` tab | The pill is the only entry point. |
| `Delivery Loop` tab (`FactoryDeliveryLoopPanel`) | Autopilot slide-over → `Delivery loop` tab, plus Backlog source rows | Backlog's `Delivery loop settings` button opens this tab directly. |
| `FactoryPolicyPanel` full-page view | Autopilot slide-over → `Autopilot` and `Observe ledger` tabs | Same component, hosted in the slide-over. Drop its `Back to board` button. Keep the `unsaved.confirmLeave` guard on close. |
| Column switcher pills | Removed | The column rail beside the drawer (#5004) stays and gets a small segmented column picker in the board bar. |
| Titlebar breadcrumb `› Delivery loop` | Removed | Slide-overs do not change the breadcrumb. |

---

## 2. Queue view (default home)

`.factory-split { display:grid; grid-template-columns: var(--factory-rail-w) minmax(0,1fr); }`
with `--factory-rail-w: 360px`. It becomes 320px at a container width of
1080px or less. At 760px or less it stacks: `grid-template-rows: 46% 1fr`.

### 2.1 Rail (`<aside class="factory-rail">`, `grid-template-rows: 1fr var(--factory-pacing-h)`)
- Background `--bg-sidebar`, right border `--border-subtle`.
- **Section header**: 32px, sticky, uppercase 11px/650 with 0.08em tracking,
  `--text-muted`. Shows the label and a count.
  - `Ready to land N`. When N ≥ 2 (counting open, non-tombstone rows), the
    header carries a `button--primary` 22px button, `Merge all ready (N)`,
    which opens §4. With N = 1, that row's own merge is the action and the
    button is hidden.
  - `Needs you N`.
- **Row**: fixed height **60px** (`--factory-rail-row-h`), with two 20px
  lines and 4px between them. Padding is `0 12px 0 14px`, with a bottom
  border. `role="option"` and roving `tabIndex`.
  - Line 1: [repo pill, only in All projects] `FactoryPrChip` (the real
    component: hover status card, right-click PR menu, click opens the forge),
    then the title at 13px/600 with ellipsis.
  - Line 2: reason pill, one-line reason at 12px `--text-secondary` with
    ellipsis, the host badge (only when remote or live), and the age
    right-aligned at 11px tabular.
  - Selected: `--bg-row-active`, plus a 2px `--accent` bar inset 8px top and
    bottom. Focus: `inset 0 0 0 2px var(--focus-ring)`.
- **Reason pills** pair a shape with a colour, so the reason never depends on
  colour alone (WCAG):
  | Reason | Label | Glyph | Tokens |
  |---|---|---|---|
  | `cant_undo` | `Can't undo` | diamond | `--danger-text` / `--danger-soft` / `--danger-border` |
  | `blocked` | `Blocked` | bar | `--status-warning-text` / `--warning-surface` / `--warning-border` (new alias, §8) |
  | `needs_review` | `Needs review` | ring | `--info-text` / `--info-soft` / `--info-border` |
  | ready | `Ready` | dot | `--success-text` / `--success-soft` / `--success-border` |
- **Sort**. Ready to land is ordered oldest-green first. Needs you is ordered
  `cant_undo` → `blocked` → `needs_review`, then oldest wait first within each
  reason. The order is stable across refreshes: a refresh never reorders rows
  above the selected row (§7).
- **Tombstones**. After a terminal action (merged, dispatched, snoozed, marked
  ready, approved), the row **stays in place**. Its title is struck through and
  line 2 reads `✓ Merged into main`, `Fix sent`, `Review started`, or
  `Snoozed until the head changes`. Tombstones disappear only on an explicit
  Refresh, a view switch, or a scope change. **A row never collapses under the
  pointer.**
- **Pacing strip** (36px, top border, 11.5px muted, single line):
  `N waiting on you · M active in background · K drafts`. The last two are
  ghost buttons: the first opens Board → Timeline, the second opens Board →
  Kanban.
- **Empty state** (`data-testid="factory-queue-empty"`): `Inbox zero`, then
  `9 pull requests are building in the background. Nothing needs you.`, then
  `View Board` (secondary) and `Timeline` (ghost). The drawer pane shows one
  muted line: `When something needs you, its proof and the one decision appear here.`

### 2.2 Decision drawer (`FactoryDecisionDrawer`, restructured)
- The drawer is always mounted beside the queue and shows the selected item.
  There is no open or close animation and no close button in Queue. In Board
  it keeps its close button and Escape dismissal (`useDismissableLayer`, as
  shipped).
- **Header** (padding `12px 20px 10px`, bottom border):
  - Line 1: `FactoryPrChip` · title at 16px/650 with ellipsis (`tabIndex=-1`,
    and it receives focus on selection change, as shipped) · tools: Copy link
    (`c`), Open on GitHub (`g`), Close (Board only). The tools are 28px ghost
    icon buttons.
  - Line 2 (11.5px muted): repo pill · `owner/repo` mono · `branch → base`
    mono · `@ 3359c1a` mono · host badge.
- **Scroll body**: padding `14px 20px 28px`, `display:grid; gap:14px`.
  Children in order: proof strip, decision card, tabs.

### 2.3 Proof strip (`data-testid="factory-proof-strip"`)
1. **Summary**: 14px/1.45, `max-width: 72ch`, one or two sentences on what
   changes for the user. Derived as described in §6.2. Never an LLM call at
   render time.
2. **File groups**: 22px toggle chips `Logic · 3` `Tests · 2` `Docs · 0`
   (zero-count chips render at 55% opacity, disabled). Clicking one expands an
   inline mono list (path, `+add −del`). The expansion is user-initiated, so
   it is not a CLS violation.
3. **Proof grid**: `repeat(4, minmax(0,1fr))`, with 2×2 under a 640px
   container width and 1 column under 640px window width (prototype). Each
   chip has `min-height: 58px`, 7px radius, padding `8px 10px`, a 10.5px
   uppercase label with an icon, and a 12.5px/600 value with an 11.5px
   secondary line.
   | Chip | Value examples | Tone |
   |---|---|---|
   | CI | `34/34 passed` · `3 failed · desktop-unit` (+ the other names) · `20/34 · running` · `No checks yet` | ok / bad / warn / info |
   | Review | `Covered · exact head` · `Covered` + `Scaling fixes landed inside reviewed files` · `Needs review` · `2 open findings` | from the substantial-coverage verdict (#5045/#5055/#5056) |
   | Blast radius | `5 files (+142 −18)` + area `desktop/renderer` + flags `MIGRATION` (bad), `ALWAYS-HUMAN` / `AUTH` (warn) | ok / warn / bad |
   | Rollback | `Clean revert` · `Schema migration — careful` · `Design decision` (spec) | ok / bad |
   Tone sets the border, and for warn and bad also a faint surface
   (`--warning-surface`, `--danger-surface`).
   **This replaces the opaque `1.80–2.33 of 3` risk score in the header.**
   The score moves to Overview → Landing risk as a detail line, or is removed
   if nothing else reads it.
4. Loading: render the same four chips with `—` values at the same
   min-heights. Never collapse the grid.

### 2.4 Decision card (`data-testid="factory-decision-card"`)
`min-height: 132px` (`--factory-decision-min-h`), padding `14px 16px`, 8px
radius, `--bg-panel-elevated`, `--border-strong`. Ready and Can't-undo items
use `--accent-border`. Every state below renders inside this box, so state
changes never move the tabs.

Layout: eyebrow (10.5px uppercase) → optional ack → row of [primary
`button--primary` 34px, optional method toggle] → **effect strip** (12px
secondary; `·`-separated; OIDs in mono `--text-primary`) → secondary ghost
buttons with `Kbd` hints.

| State (`kind`) | Eyebrow | Primary CTA (exact copy) | Effect strip | Secondary |
|---|---|---|---|---|
| Ready (`ready`) | `Ready to land` | `Squash merge #5022 into main` `M` (the method word follows the toggle: `Squash`/`Merge`/`Rebase`) | `Squash-merges 3359c1a into main · CI green · Review covered · Clean revert` | `Give feedback F` `Snooze S` `Open thread O` |
| Can't undo, mergeable (`cant_undo`) | `Can't undo · read before merging` | Same as Ready, **disabled until the ack checkbox is ticked**: `I read 0047-review-coverage.sql and accept that a revert keeps the column.` (names the risky file) | `Squash-merges e0c55a1 into main · Migration runs on every profile's next launch · Not cleanly revertable` (last item in `--danger-text`) | same |
| Spec / commit approval (`spec`) | `Spec approval · agent waiting` | `Approve spec` / `Approve commit` `⏎` | `“Outpost lease handback” on M5-Max starts implementing · New worktree · Stops at Human Review` | `Request changes` (opens feedback), `Open thread` |
| CI failed (`ci_failed`) | `Blocked · 3 checks failing` | `Fix desktop-unit` `F` | `Sends 3 failing logs to “Lazy Star Map shader” on M5-Max · Pinned to 51ab8e3 · Never merges` | `Rerun failed jobs` (`rerun_failed_ci_jobs`), `Open thread` |
| Conflicts (`conflicts`) | `Blocked · conflicts with main` | `Rebase onto main` `F` | `“Dedupe snapshots” on Mac Studio rebases 9e3d120 and pushes · Review re-runs on the new head · Never merges` | |
| Open findings (`findings`) | `Blocked · open review findings` | `Fix 2 findings` `F` | `Sends 2 open findings to “Drag reorder stack” on Mac Studio · Pinned to f7a1c3e · Never merges` | |
| CI green, no review (`needs_review`) | `CI green · needs review` | `Start managed review` `R` (native `api.startReview`, never a chat macro) | `Runs an independent read-only review on 2b8e6d4 · Never merges` | |
| Draft, agent done (`draft`) | `Draft · agent finished` | `Mark ready for review` `⏎` | `Converts #5047 from draft to ready on GitHub · Triggers review and required checks` | `Open thread` |
| No thread (`start_thread`) | `No owning thread` | `Start thread to fix…` (existing `start_thread` action) | `New worktree · <Repo> · <host> · Stops at Human Review` | |
| Running or already sent for this head | `In progress · nothing to decide` | **No CTA.** A live banner (34px, `--accent-soft`, scanner) shows `Fixing desktop-unit on M5-Max…` / `Managed review running on 33aa910…` / `Rebasing onto main on Mac Studio…` | `Pinned to <oid> · Returns here when it needs you` | `Open thread`, `Stop` |
| Autopilot run active (`autopilot`) | `Autopilot run · Mac Studio` | `Take over` (primary) + `Pause` (secondary) | `Take over: you own the workspace, the agent stops cleanly · Pause: agent keeps it and waits` | after Take over: owner line **“You own this workspace until you hand it back.”** + `Autopilot stopped after its current command.` + `Hand back to Autopilot`; after Pause: **“Paused.”** + `Autopilot keeps the workspace and continues when you resume.` + `Resume` |
| Merging | (same) | Disabled: `Merging 3359c1a…` | (same) | |
| Merged | `Landed` | — | Result bar (`--success-*`): `✓ Merged into main as 9af01c2` | `Next item J`, `Revert PR` (opens a revert brief pinned to the merge commit) |
| Refused / failed | `Not merged` | — | Result bar (`--danger-*`): server message, e.g. `Head moved to 4c1d2e9 after review. Nothing was merged.` · `Review and checks must cover the new head first` | `Re-check evidence`, `Open thread` |
| Merge queue | `Queued in merge queue` | — | `GitHub tests the merge group against main before landing` | |

Rules:
- The kind comes from `factoryPrNextAction` (extended, §6.3), never from local
  ad-hoc conditions. Its existing rules still hold: nothing is offered while a
  run is active, nothing already sent for the head is offered again, and
  nothing that is ready to land is offered preparation.
- **The dead-end copy at `FactoryDecisionDrawer.tsx:865`
  (`Ready for your final merge decision on GitHub or in Project to-dos`)
  is deleted.** Ready items always show the merge CTA. When the owner refuses
  the merge, the card shows why (§5.1).
- **Mouse**: on a Ready item one click merges (the effect strip is the
  confirmation). A Can't-undo item needs the ack, then a click.
  **Keyboard**: `m` arms (the label becomes `Press M again to merge 3359c1a`),
  then a second `m` or `⏎` confirms. `Esc`, selection change, or 4s idle
  disarms.
- Method toggle: a 34px ghost button `Squash ▾` opening a `role="menu"` of the
  methods the repository allows (from the PR summary or forge read). It
  defaults to the repo's default method. The prototype cycles; production uses
  a menu.
- **Auto-advance**: 700ms after a terminal result, the selection moves to the
  next **open** row below (wrapping), and the drawer re-renders in place.
- `Snooze` is window-local for this session: it hides the item until the head
  OID changes or the window reloads. Nothing persists, so no SQLite write
  budget is needed.

### 2.5 Drawer tabs
Below the decision card. Keep the shipped tab component and these three tabs:
- `Overview`: Changed files (all groups, mono list) and Landing risk (policy
  paths matched, rollback detail, base, and the old risk score if kept).
- `Evidence & CI`: checks at the head (failing first, passing collapsed into
  one row) and the shipped `FactoryReviewTriageSection` (two-tier triage,
  #5015).
- `Timeline & Threads`: the owning thread (one `Open thread`), host/harness
  badges, and the shipped run timeline with dwell.

---

## 3. Board and Backlog

### 3.1 Board (`2`)
- Board bar (40px): `N pull requests` muted. When unstarted fixable PRs
  exist, a right-aligned `button--secondary` reads
  `⚡ Fix & review N unstarted…`. It opens a sheet listing each PR with its
  exact action (`Fix desktop-unit`, `Rebase onto main`,
  `Start managed review`), each pinned to its head, with checkboxes. This
  reuses `FactoryPreparation`'s batch dispatch.
- Kanban: exactly 4 columns, `repeat(4, minmax(220px,1fr))`, gap 10px:
  `Needs you` (header in `--accent`) · `Draft / Building` · `Checks & Review` ·
  `Ready to land`. Map them with `factoryKanbanColumn`. Cards keep the shipped
  `FactoryKanbanView` markup, with a repo pill added in All projects.
- When the drawer is open, the shipped column rail (#5004) applies: a 360px
  single column on the left and the drawer on the right. The board bar swaps
  its contents for a small segmented column picker.
- `Timeline`: the shipped `FactoryTimelineView` unchanged (active-agents
  strip, dwell buckets, `--dwell-*`), fed the same scoped rows. `t` toggles.

### 3.2 Backlog (`3`)
- Bar (44px): source filter `All · To-dos · Linear · GitHub` (small
  segmented control) and a right-aligned ghost button
  `Delivery loop settings`.
- Row (`min-height: 68px`, two columns `1fr auto`):
  - Meta line: origin (`☑ To-do · M5-Max` for a federated deferred
    `start_thread`, `Linear PWR-301`, `Issue #455`) · repo pill (All projects)
    · age · dependency, either `Ready` (`--success-text`) or
    `Waiting on PR #5022` (`--status-warning-text`).
  - Title: 13px/600, ellipsis.
  - Stop line: `↪ New worktree · PwrAgent · Stops at Human Review`, or for a
    `send_message` to-do,
    `Message to thread “…” · Stops at its reply`.
  - Action: `Dispatch` (primary), or for an unmet dependency
    `Dispatch after #5022 merges` (secondary; registers the dependency through
    `manage_thread_dependencies` semantics). After dispatch the row shows
    `✓ Dispatched · in Board`.
  - A `⋯` menu holds `Promote to Brief`, `Dismiss` (`resolve_todo`), and
    `Open in Linear/GitHub`.
- Sources: `useFactoryFederationTodos` (already federated), the delivery-loop
  snapshot's issues (`FactoryDeliveryLoopPanel` read), and GitHub issues when
  the loop is connected to GitHub. Sort: Ready before Waiting, then oldest.

### 3.3 Slide-overs and sheets
| Overlay | Size | Trigger | Content |
|---|---|---|---|
| Autopilot & delivery | right slide-over, 480px, full height | Autopilot pill (`aria-haspopup="dialog"`, `aria-expanded`) | Tabs `Autopilot` (`FactoryPolicyPanel` body) · `Delivery loop` (`FactoryDeliveryLoopPanel` body) · `Observe ledger` |
| New brief | right slide-over, 480px | `+ Brief`, `n`, Backlog `Promote to Brief` | `FactoryProjectBrief` body, a project picker defaulting to the current scope (or the last project in All projects), and a stop-condition list: `New worktree · <Repo> · <harness> on <host>` / `Stops at Human Review — never merges`. Submit: `Start brief ⌘⏎`. |
| Merge all ready | centred sheet, 680px | header button, `⇧M` | §4 |
| Keyboard | centred sheet, 560px | `?` button, `?` | §7 table |

All of these use `useModalDialog` (focus trap, Escape, restore focus). Scrim:
`--scrim`. None of them changes the titlebar breadcrumb.

---

## 4. Merge all ready: batch sheet

- Title: `Merge N ready pull requests` → after the run, `Merged X of N`.
  Right of the title: `Each merge is pinned to the head shown`.
- **Held-back bar**, always present, one line (`--warning-surface`). Example:
  `ⓘ 3 held: #4206 conflicts · #4255 CI failed · #4991 migration (always-human)`.
  With nothing held it reads `Nothing held back.` in muted tokens.
- List rows (44px):
  `22px checkbox | repo pill | FactoryPrChip | title (ellipsis) | 64px headOid mono | 96px rollback | 150px status`.
  Unchecking a row marks it excluded: the title is struck through and the
  status reads `Excluded`.
- Footer: `Squash · into main · one at a time` | `Cancel` | `Merge N into main`
  (primary; N follows the checkboxes).
- Run: **sequential** merges, one IPC call per PR, each with
  `expectedHeadOid`. Row status goes `Will merge` → `Queued` → `Merging…` →
  `Merged ✓`, or `Skipped: head moved to 4c1d2e9`, or `Failed: <server message>`.
  Checkboxes lock while the run is going. A failure **never stops the
  remaining items** and **never hides**. When the run finishes, the footer
  shows `2 skipped stay in Needs you` and `Done`.
- The sheet can be closed during a run only with
  `Stop after current (N left)`, which finishes the in-flight merge and starts
  nothing new. Remaining rows read `Not started`.
- Merged rows become tombstones in the rail. Skipped rows become Needs you →
  Blocked items on the next read.
- Never double-merge: the owner keys in-flight merges by
  `repo#number@headOid` (§5.1), and the renderer disables a row once it has
  started.

---

## 5. Backend / engine / IPC contract (for GPT-6.2-Astra)

All new owner code goes in `packages/owner-core` and is wired through
`apps/desktop/src/main/shell/ipc/factory-ipc.ts` and the preload `desktopApi`.
Respect `.dependency-cruiser.cjs`.

> **Boundary correction.** The renderer may import only `@pwragent/shared`.
> Pure helpers the renderer calls (classifier, proof strip, batch plan) must
> therefore live in **`packages/shared/src/factory-queue/`**, not
> `owner-core`. `owner-core` imports them too (for MCP tools, Director Voice
> and messaging “what needs me”). Only the merge and mark-ready executors and
> the multi-project reader live in owner-core and main.

### 5.1 `mergeFactoryPullRequest`
```ts
// packages/shared/src/contracts/factory-tools.ts (extend)
interface FactoryMergeRequest {
  projectKey: string; repository: string; prNumber: number;
  expectedHeadOid: string;            // full or 7+ char; owner compares to live head
  method: FactoryMergeMethod;         // "squash" | "merge" | "rebase"
  acknowledgedRisks?: readonly ("migration" | "always_human" | "auth")[]; // required for cant_undo
}
type FactoryMergeResult =
  | { status: "merged"; mergeCommitOid: string }
  | { status: "queued" }                               // merge queue admission
  | { status: "refused"; code: "head_moved" | "checks_not_green" | "review_not_covering"
      | "conflicting" | "draft" | "not_open" | "policy_requires_ack" | "in_flight"
      | "forge_unavailable"; message: string; currentHeadOid?: string }
  | { status: "uncertain"; message: string };         // GitHub did not confirm; never retried automatically
```
- Implementation: reuse the `merge_factory_pr` path in
  `apps/desktop/src/main/factory/factory-agent-tools-service.ts` (~L1225–1265).
  That path calls `evaluateImmediateFactoryMergeGate` (owner-core
  `factory-conditional-merge.ts`) and then `deps.mergePullRequest({ headOid })`.
  Extract the shared core into one owner function so the MCP tool and the IPC
  call share the gate and pin. The UI adds no gate of its own.
- Pinning: pass `sha: expectedHeadOid` to GitHub's merge API so the forge
  itself refuses a moved head. Map 409 or "Head branch was modified" to
  `head_moved` with `currentHeadOid`.
- `policy_requires_ack`: a PR matching `alwaysHuman`, migration, or auth paths
  is refused unless `acknowledgedRisks` covers every matched class. An
  operator can still merge these from the UI. An agent tool can never pass the
  ack.
- Idempotence: an in-memory in-flight set keyed by
  `repository#prNumber@headOid` returns `in_flight`.
- Writes: no new SQLite writes. If the existing landing ledger records the
  outcome, measure it with `measureSqliteWrites` and add a budget line
  (`apps/desktop/docs/sqlite-write-volume.md`).
- Property test (`factory-merge-gate.property.test.ts`): for any generated
  PR state, `merged` implies the live head equals `expectedHeadOid` at
  dispatch, CI is green at that head, and review covers that head; a policy
  match without the ack is never merged. Confirm the test fails against a
  gate stub that skips the head comparison.

### 5.2 `markFactoryPullRequestReady`
```ts
interface FactoryMarkReadyRequest { projectKey: string; repository: string; prNumber: number; expectedHeadOid: string }
type FactoryMarkReadyResult = { status: "ready" } | { status: "refused"; code: "head_moved" | "not_draft" | "not_open" | "forge_unavailable"; message: string };
```
Use the GitHub GraphQL `markPullRequestReadyForReview` mutation through
`GithubPrFetcher`, using its existing auth path; do not add new credential
handling (see `docs/harness-and-provider-usage.md`). Afterwards, nudge the PR
status registry (the source of truth, see
`apps/desktop/docs/pull-request-status.md`) so the chip updates.

### 5.3 `readFactoryAllProjects`
```ts
interface FactoryAllProjectsRequest { projectKeys?: readonly string[] /* default: pinned ∪ active-in-24h */; force?: boolean }
interface FactoryAllProjectsResult {
  projects: readonly { projectKey: string; label: string; projection?: FactoryProjectProjection; error?: string; readAt: number }[];
}
```
- Fan out over the existing `readFactoryProject` with **bounded concurrency of
  3**. Return per-project errors and never fail the whole read. The renderer
  shows a failed project as one muted line at the bottom of the rail:
  `PwrDisk: could not read · Retry`.
- Rows carry `projectKey`, so the renderer can build repo pills and the
  classifier can run across projects.
- Scaling: run the `pwragent-scaling-audit` skill. The read must be
  O(projects × PRs). No per-row forge calls, and no per-project re-read when
  one PR status event arrives: status events patch rows through the existing
  `FactoryPrSummariesContext`.
- Freshness is the **oldest** `readAt` among the shown projects.

### 5.4 Pure helpers: `packages/shared/src/factory-queue/`
| Module | Export | Contract |
|---|---|---|
| `classify.ts` | `classifyFactoryQueueItem(state: FactoryPrState & { policyMatches, approvals, draft, lifecycle }): { section: "ready" \| "needs_you" \| "background"; reason?: "cant_undo" \| "blocked" \| "needs_review"; reasonLine: string; rank: number }` | ready ⇔ open ∧ ¬draft ∧ CI passed at head ∧ review covers head ∧ ¬conflicting ∧ no policy match. cant_undo ⇐ policy match (migration, always-human, auth) or pending spec/commit approval. blocked ⇐ CI failed ∨ conflicting ∨ open findings ∨ owning host offline. needs_review ⇐ CI green ∧ review missing, or draft with an idle agent. background ⇐ any run active ∨ sent for head ∨ CI pending. `rank` gives a stable ordering (§2.1). |
| `proof.ts` | `factoryProofStrip(input): { summary; fileGroups: Record<"Logic"\|"Tests"\|"Docs", File[]>; ci; review; blast; rollback }` | Summary: the first sentence of the PR body's `## Summary` section (or its first paragraph), stripped of markdown, at most 220 characters; otherwise the title. Grouping: `__tests__/`, `*.test.*`, `*.spec.*`, `e2e/` → Tests; `*.md`, `docs/` → Docs; everything else → Logic. |
| `blast-radius.ts` | `factoryBlastRadius(files, policy)` | Counts and dominant area (the longest common package or feature path). Flags: `migration` (`**/migrations/**`, `*.sql`, `**/schema*`), `always_human` (policy globs), `auth` (`**/auth/**`, `**/credentials*`, `**/keychain*`). |
| `rollback.ts` | `factoryRollbackClass(files, flags)` | `clean` unless migration, a persisted-format change (`config.toml` shape per `docs/config-file-evolution.md`), or release/packaging files → `careful` with a reason. |
| `batch-plan.ts` | `factoryBatchMergePlan(rows): { include: Row[]; held: { row; why: string }[] }` | include = exactly the rows classified `ready`. held = rows that were ready or nearly ready (green but blocked or Can't-undo), each with exactly one short reason. **Oracle test:** `include` must equal the rail's Ready section for the same input. |
| `factory-pr-next-action.ts` (renderer, extend) | add actions `merge`, `mark_ready`, `approve_spec`, `approve_commit` | Keep the existing property test. Add: ready ⇒ action `merge`; draft ∧ idle ⇒ `mark_ready`; never `merge` when `sentForHead` or a run is active. |

Bug-fix rule from `AGENTS.md`: the `:865` dead end is a bug. State it as a
property (“a PR the board calls ready to land always offers a merge action”)
and confirm the property fails on pre-fix code.

---

## 6. Frontend component contract (for Neon 4, one PR)

### 6.1 Files
| File | Change |
|---|---|
| `FactoryWindow.tsx` | Replace the toolbar, task tabs, view toggle, walkthrough mount and column pills with `<FactoryViewBar>`. Views: `queue \| board \| backlog`. Board sub-view: `kanban \| timeline`. Overlays: `policy \| brief \| mergeAll \| keys`. Keep `onRegisterCommandRunner` and Director Voice focus (`factory-voice-focus.ts`) working; map voice “go to queue” and similar commands to the new views. |
| `FactoryViewBar.tsx` (new) | §1 |
| `FactoryQueueView.tsx` (new) | Rail, sections, rows, pacing, empty state, keyboard (§7) |
| `FactoryDecisionDrawer.tsx` | New header, `FactoryProofStrip`, `FactoryDecisionCard`. Delete the `:865` copy. Tabs keep shipped content. |
| `FactoryProofStrip.tsx`, `FactoryDecisionCard.tsx` (new) | §2.3, §2.4 |
| `FactoryMergeAllSheet.tsx` (new) | §4 |
| `FactoryBacklogView.tsx` (new) | Wraps and replaces `FactoryBacklogLane` and `FactoryDecisionInbox` list usage (§3.2) |
| `FactorySlideover.tsx` (new) | Shared 480px right slide-over shell (`useModalDialog`) hosting the policy, delivery loop and brief bodies |
| `factory-view-preferences.ts` | `viewMode` "list" → "kanban". New `homeView` (default `queue`). Scope (`all` or a project key) persists in the same store. |
| `factory.css` | New classes below. Remove the dead toolbar, walkthrough-bar and column-pill rules in the same PR. |

### 6.2 Class names and geometry (copy from `project/factory-v3.css`)
`.factory-viewbar`, `.factory-viewbar__left/__right`, `.factory-scope`,
`.factory-freshness`, `.factory-split`, `.factory-rail`,
`.factory-rail__scroll`, `.rail-section__head`, `.rail-row` (+`__line`,
`__title`, `__reason`, `__age`, `[data-tombstone]`), `.factory-pacing`,
`.proof`, `.proof__summary`, `.proof__groups`, `.proof__grid`, `.proof-chip`
(`[data-tone]`), `.decision` (`[data-kind]`), `.decision__effect`,
`.decision__live`, `.decision__result`, `.decision__owner`, `.decision__ack`,
`.factory-merge-sheet` (`.mrow`), `.factory-slideover`, `.factory-backlog`
(`.brow`). Prefix the prototype's short names with `factory-` in production
(e.g. `.rail-row` → `.factory-rail-row`).

### 6.3 Test ids
`factory-window`, `factory-views`, `factory-scope`, `factory-autopilot-pill`,
`factory-new-brief`, `factory-queue-row`, `factory-merge-all`,
`factory-pacing`, `factory-queue-empty`, `factory-decision-drawer`,
`factory-proof-strip`, `factory-decision-card`, `factory-decision-primary`,
`factory-decision-effect`, `factory-merge-all-sheet`, `factory-merge-all-held`,
`factory-merge-all-confirm`, `factory-board-batch`, `factory-backlog`,
`factory-brief`, `factory-policy-slideover`.

---

## 7. Keyboard-first triage

Active when the Factory window has focus. **Input guard**: ignore the key when
`metaKey`, `ctrlKey` or `altKey` is held, when `event.isComposing`, or when
the target is an input, textarea, select, contenteditable, `[role=combobox]`
or `[role=textbox]`. While a modal overlay is open, only that overlay's own
keys and Escape apply (`useModalDialog` owns Escape; add no private listener).

| Key | Action | Scope |
|---|---|---|
| `j` / `↓`, `k` / `↑` | Next / previous row (roving focus, `scrollIntoView({block:"nearest"})`) | Queue rail; Board column rail when the drawer is open |
| `1` `2` `3` | Queue · Board · Backlog | global |
| `t` | Kanban ↔ Timeline | Board |
| `p` | Open the scope menu | global |
| `m` | Arm merge; `m` again or `⏎` confirms | Ready / acked Can't-undo |
| `⇧M` | Open Merge all ready | Queue with ≥2 ready |
| `r` | Start managed review | when that is the primary action |
| `f` | Primary fix action (fix CI, rebase, fix findings); otherwise open Give feedback | selected item |
| `⏎` | Run the primary action (not merge unless armed) | selected item |
| `s` | Snooze until the head changes | selected item |
| `o` | Open owning thread | selected item |
| `g` | Open PR on GitHub | selected item |
| `c` | Copy PR link | selected item |
| `n` | New brief | global |
| `Esc` | Close menu → disarm merge → close the Board drawer | layered |
| `?` | Keyboard sheet | global |

Focus ring: `--focus-ring` (2px), inset on rail rows. Selection and focus move
together. The drawer title takes focus only on pointer selection; keyboard
navigation keeps focus in the rail so `j` keeps working.

---

## 8. Tokens

Reuse `app.css` tokens. Add only these, in every theme block, with a row in
the `UI-THEME.md` token table:
- `--warning-surface` and `--warning-border` (as in the v2 bundle; skip if
  already shipped).
- Factory geometry tokens: `--factory-viewbar-h: 44px`,
  `--factory-rail-w: 360px`, `--factory-rail-row-h: 60px`,
  `--factory-rail-section-h: 32px`, `--factory-pacing-h: 36px`,
  `--factory-proof-chip-min-h: 58px`, `--factory-decision-min-h: 132px`,
  `--factory-sheet-w: 680px`, `--factory-slideover-w: 480px`.

Do not write raw colours outside the `:root` blocks. Keep radius at 8px or
less (chips 7px, pills 999px are already allowed). The titlebar chrome stays
on the `activity-titlebar__*` tokens; leave `theme-contract.test.tsx`
untouched.

---

## 9. Verification checklist

Unit and property tests (`pnpm --filter @pwragent/desktop test -- factory`,
plus shared and owner-core):
- [ ] classifier property and oracle tests (§5.4), batch-plan oracle,
      next-action property extensions, merge gate property (§5.1). Each one
      must fail on pre-fix code.
- [ ] `readFactoryAllProjects` bounded concurrency and per-project error isolation.

Playwright (`apps/desktop/e2e/factory-v3.spec.ts`; import `test` from
`e2e/fixtures/electron-test`; scope locators to test ids). Multi-spec headed
runs go to the macOS lab VM (PwrSuiteLab); a single launch for PR screenshots
is fine on the host.
- [ ] **CLS**: record `boundingBox()` of `factory-views` → switch to Board
      (sub-toggle appears) → Refresh → change scope. All four boxes are equal.
- [ ] **CLS**: record the boxes of `factory-decision-card` and the tabs →
      click merge → result renders. The tabs' `y` is unchanged.
- [ ] **CLS**: after a merge the row count and every row's `y` in the rail are
      unchanged (tombstone).
- [ ] Merge happy path (mock IPC `merged`), `head_moved` refusal shows the
      message and offers no retry CTA, and a Can't-undo item stays disabled
      until acked.
- [ ] Batch: 4 ready, 1 refused mid-run. The other 3 merge, the refused row
      says `Skipped: head moved to …`, and the footer counts are correct.
- [ ] Keyboard: `j j m m` merges the third row, auto-advance selects the next
      open row, `?` opens the sheet, and typing `m` in the Brief textarea does
      not arm a merge.
- [ ] a11y: `e2e/a11y.spec.ts` passes in every theme with Queue, the merge
      sheet, and the slide-over open.

Screenshots (dark **and** light, 1440×900, for the PR before/after per
`docs/pull-request-guidance.md`):
1. Queue · All projects · Ready item selected
2. Queue · Can't-undo item (ack unticked)
3. Queue · CI failed item
4. Queue · Running item (live banner)
5. Queue · Autopilot item after Take over (owner line)
6. Queue · Inbox zero
7. Merge all ready sheet before the run, and the same sheet after it with one skipped
8. Board Kanban, then Board with the drawer open (column rail)
9. Board Timeline
10. Backlog (All)
11. Autopilot slide-over, Delivery loop tab
12. Keyboard sheet

Gates before push: `pnpm lint:oxlint`, `pnpm lint:oxlint:typed`,
`pnpm typecheck`, `pnpm lint:boundaries`, `pnpm lint:agent-instructions` (if
any AGENTS.md changed).

---

## 10. Out of scope tonight (raise to-do cards, not PR notes)
- Persisting snooze across restarts (that needs a SQLite write budget).
- Director Voice “read the queue” (the fixture's PR #5047 is illustrative).
- A Revert PR action on merged tombstones beyond opening a pre-filled brief.
