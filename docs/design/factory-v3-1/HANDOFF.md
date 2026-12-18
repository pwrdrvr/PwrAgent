# Factory v3.1 — real-world usability fixes: build handoff

- Prototype: [`factory-v3-1.html`](factory-v3-1.html) (single file, light/dark
  toggle) · Artifact `https://claude.ai/artifact/JBpKYkehnMY17eVSJFrydQ`
- Base spec: [`../factory-v3/HANDOFF.md`](../factory-v3/HANDOFF.md). Everything
  not listed here is unchanged. Section numbers such as `v3 §2.1` point into it.
- Evidence: a Computer Use audit of the live `PwrAgnt` profile on 5 Dec 2026
  (screens `01-launch`, `02-factory-open`, `02b-projects`,
  `04-proof-expanded`, `05-queue-tabs`).
- Owner: Neon 4 builds the frontend. GPT-6.2-Astra owns the routing and
  classification backend (§9). Both ship in one PR.

The audit found 16 rows in `Needs you` and 0 in `Ready to land`. A 4-day-old
Dependabot PR sat above a 5-minute-old human PR. Six-week-old drafts
claimed `agent finished`. The CI tile showed a `✓` on a failed run. Lint
showed `Logic 2` for a lockfile. `Clean revert` sat beside `Rollback medium`.
The scope menu hid about 18 sidebar repos. Every fix below targets one of
those failures.

---

## 1. Ready to land: risk routing

A PR enters `Ready to land` when it is open, not a draft, mergeable, has every
required check green **at its current head**, and has **one** of these routes:

| Route | Pill (success tokens, dot glyph) | Line 2 copy | Rule |
|---|---|---|---|
| `approved` | `Approved` | `CI green · @jlee approved head` | A GitHub `APPROVED` review on the head SHA, and no newer `CHANGES_REQUESTED` |
| `reviewed` | `Reviewed` | `CI green · managed review, 0 open findings` | The managed review covers the head (exact or substantial-coverage verdict from #5045/#5055/#5056), and 0 findings are open |
| `low_risk` | `Low-risk` | `CI green · docs only, 3 files` | Every changed path is in the `docs` or `tests` group (§3.2), **and** Low-risk fast path is on for the project (§6). The default is **on**. |

- Sort order inside the section: oldest green first (as in v3).
- The `Merge all ready (N)` header button appears when N ≥ 2 open rows. The
  prototype shows 3: `#1700` docs, `#5084` approved, and `#5085` reviewed.
- When the fast path is off, a `low_risk` PR drops to Needs you as
  `Needs review` with the reason `CI green · fast path off`. The prototype
  shows this when you turn the toggle off in Autopilot.
- The decision card for a ready row says which route qualified it, for example
  `Squash-merges #1700 into main. Route: low-risk fast path (docs only, CI green).`
- The Merge all sheet re-checks the head and the route for each PR. A PR whose
  head moved is held, not merged (this keeps the v3 §4 held behaviour).

## 2. Needs you: ordering, bots, drafts, quiet rows

**Sort key** (replaces v3 §2.1 Sort for Needs you):
`[isBot, reasonRank (cant_undo 0 · blocked 1 · needs_review 2), lastActivityAge ascending]`.
- Bots go after every human or agent row in the section. A bot is a PR author of
  type `Bot`, or a login ending in `[bot]` (`dependabot`, `renovate`,
  `github-actions`).
- Within a reason, the **freshest activity comes first**. Activity is the latest
  of a head push, a review, a CI completion, or an owning-thread turn. In the
  audit, oldest-wait-first floated stale items over live work.
- Keep the v3 stability rule: a refresh never reorders rows above the selection.

**Bot badge**: on row line 2, before the age, show `bot` at 10.5px in a
dashed `--border-strong` 999px pill with `--text-muted`. The tooltip is
`Opened by dependabot`. The bot row title uses weight 550 and
`--text-secondary`. The drawer header line 2 adds `bot · dependabot`.

**Hide bots**: when the section contains at least one bot, the `Needs you` header
gets a right-aligned checkbox labelled `Hide bots (N)`. Its state persists per
project in `factory-view-preferences` and defaults to off. Hidden bots leave the
Queue count.

**Drafts**: a draft PR enters Needs you **only** when an owning PwrAgent thread
is active **and** its last turn finished within **72h**. The pill is
`Draft ready` (dashed ring glyph, neutral tokens). Line 2 reads
`CI green · agent finished 20m ago`, and the primary action is
`Mark ready & start review`. Every other draft goes to the pacing footer
button `Drafts (N)`. That button opens a popover (356px, above the footer) with
rows `#2791 title`, `Draft · no thread · last push Oct 27`, and an `Adopt`
button. The popover footer explains the rule:
`A draft enters Needs you only when its thread finished in the last 72h.`
**Never** show `agent finished` without a thread turn in that window.

**Quiet rows**: a non-bot Needs-you row with no activity for **10+ days**
collapses into one toggle row at the bottom of the section:
`▸ Quiet 10d+ · 3 with no activity` (12px muted, full width). Expanding it
lists the rows in the same format. Quiet rows are excluded from the Queue
count and from `N waiting on you`.

**Pacing**: `5 waiting on you · 2 active in background · Drafts (4)`.

## 3. Rail rows and drawer header

### 3.1 Two-line titles
- `--factory-rail-row-h: 82px` (was 60). `--factory-rail-w: 380px` (was 360;
  still 320 at ≤1080px).
- Row: `display:grid; grid-template-rows: 36px 20px; row-gap: 6px;
  padding: 10px 12px 0 14px`.
  - Title block: 13px/600, line-height 18px, `-webkit-line-clamp: 2`,
    `overflow-wrap: anywhere`. It starts with an inline `#4255` (12px mono,
    `--text-muted`), then the title text. `FactoryPrChip` stays on the
    drawer header. In the rail the number is plain text, so the clamp wraps
    cleanly. Right-click on the row still opens the PR menu.
  - Line 2: reason pill · reason text (ellipsis) · `bot` badge · age.
- **Repo pill** (10.5px, 4px radius, inline before `#n`) renders **only when
  the visible PRs span more than 1 repo**. The scope does not decide it. Apply
  the same rule to the drawer header's repo pill. In the prototype, tracking
  PwrSnap shows the pills.
- Drawer title: also 2-line clamp (16px/650, line-height 22px).

### 3.2 Decision card actions
- Hide `Open thread` when there is no owning thread. Never render it disabled.
  The `o` shortcut is then a no-op.
- For bot PRs that are not ready, add a ghost `Close PR` action.
- When Autopilot is Off for the PR's project, add one muted line under the
  actions: `Autopilot is off for PwrAgnt.` followed by a ghost
  `Set up Semi-auto` button that opens §6.

## 4. Proof strip fixes (`FactoryProofStrip`)

### 4.1 CI tile glyph is tone-driven
| Tone | Glyph | Example value |
|---|---|---|
| ok | `✓` | `34/34 passed` |
| bad | `✕` | `1 failed · Lint` |
| warn/info (running, none) | `◌` | `20/34 · running` |
The glyph comes **from the tone**, never a constant. The audit showed `✓ CI`
on a failed run. Also apply this to the Evidence & CI tab rows and the prchip
dot.

### 4.2 File groups add `Deps / Config`
The groups are `Logic` · `Tests` · `Docs` · `Deps / Config`. Classification
is ordered; the first match wins:
1. **Deps / Config**: lockfiles (`pnpm-lock.yaml`, `package-lock.json`,
   `yarn.lock`, `Cargo.lock`, `go.sum`, `uv.lock`, `poetry.lock`,
   `Gemfile.lock`), manifests (`package.json`, `Cargo.toml`, `go.mod`,
   `pyproject.toml`, `requirements*.txt`, `Gemfile`), and config files (`*.toml`,
   `*.yaml`/`*.yml` outside `docs/`, `.github/**`, `tsconfig*.json`,
   `*.config.{js,ts,mjs,cjs}`, `.npmrc`, `Dockerfile*`).
2. **Tests**: `**/__tests__/**`, `*.test.*`, `*.spec.*`, `e2e/**`, and fixtures.
3. **Docs**: `docs/**`, `*.md`, `*.mdx`.
4. **Logic**: everything else.
Zero-count chips render at 55% opacity and are disabled (as in v3). A
`package.json` plus `pnpm-lock.yaml` change gives `Deps / Config 2`, never
`Logic 2`.

### 4.3 One rollback-and-risk story
- Rename the tile `Rollback` to **`Rollback & risk`**. Its tone, value and sub
  line come from **the same assessment** that feeds Overview → Landing risk.
  No second, independent "clean revert" heuristic may exist.
| Condition (first match) | Tone | Value | Sub (example) |
|---|---|---|---|
| Irreversible (schema migration, data deletion, external publish) | bad | `Careful · Migration` / `Can't undo` | `Migration 0042 drops a column` |
| Runtime dependency major bump, or a runtime dependency added or removed | warn | `Careful · Deps` | `Major bump; revert restores the lockfile` |
| Dev-only or minor dependency change | ok | `Low · Deps` | `Dev-only; lockfile revert` |
| Otherwise | ok | `Clean revert` | `No migrations or deps` |
- Blast radius tile: when Deps / Config is non-empty, the area line reads
  `Deps / Config · runtime dep` or `· dev only`. Its tone becomes warn for a
  runtime major bump.
- **Overview → Landing risk**: one headline word (`Low` / `Careful` / `High`)
  that matches the tile tone (ok / warn / bad), the tile value in muted text,
  then a bullet list of at most 4 human reasons. Example for #4255:
  `Major version bump of a runtime dependency (mermaid 11 → 12)`,
  `Lint fails at this head`, `Lockfile rewrites 92 lines`.
  - **Remove** the `Impact / Verification / Rollback` score table and the
    Low–High range bar.
  - **Never render a row whose value is `not assessed`.** Drop the row. If
    no reason survives, show `Reasons appear once evidence for this head is
    collected.`
  - The numeric score (`2.27–2.80 of 3`) moves to the Evidence & CI tab as one
    11.5px muted line: `Model landing score 2.27–2.80 of 3 (raw evidence; the
    Rollback & risk tile is the decision surface).`

## 5. Honest project scope picker (`FactoryScopeMenu`)

- Button label: `All tracked · 2` (or a single project name, or `2 of 3 tracked`)
  followed by a muted 11.5px hint `+10 untracked`. The hint counts sidebar repos
  that have a GitHub remote and are not tracked. Max width 300px.
- Popover (380px, max height 620px, `role="dialog"`, focus moves to the filter):
  1. Filter input, which matches the name and `owner/repo`.
  2. `☑ Show all tracked projects` with the total PR count.
  3. Group **`Tracked · N`**, `shown in Queue`: a checkbox row per project
     showing the name and `N PRs`. The checkbox toggles visibility in the
     current scope. Unchecking the last one re-checks the selected PR's
     project.
  4. Group **`In sidebar · not tracked · N`**, `check to track`: every
     sidebar directory with a GitHub remote that is not tracked. The row shows
     the name, the mono `owner/repo`, and an open-PR count (from the same
     forge-status cache; `—` while loading). **Checking it tracks the project
     immediately**: it is saved to the profile and added to the scope, and the
     row moves to Tracked on the next render.
  5. Group **`Can't track · N`**: disabled rows with a reason (`No GitHub
     remote`, `Not a Git repository`).
  6. Footer: `Tracking saves to this profile.` and `Add project…` (the
     existing form, for directories that are not in the sidebar).
- Data source: the union of Factory-tracked projects and **all sidebar
  project directories**. Nothing that is in the sidebar may be absent from
  this list. The audit listed only `PwrAgnt` and `mathathon` while about
  18 repos sat in the sidebar.

## 6. Autopilot: local-first slide-over

The Autopilot pill opens the 480px slide-over (v3 §3.3) with **one panel and
no tabs**. Delivery loop moves to Backlog (§7). The Observe ledger becomes a link
in the footer.

| Field | Control | Notes |
|---|---|---|
| Project | `<select>` of tracked projects | Defaults to **the selected PR's project**, or the single scoped project. Never fall back to the first project in the list. Help line: `Defaults to the selected PR’s project (#4255).` |
| Mode | 3-segment radio `Off · Observe · Semi-auto` | Help copy per mode: Off `Factory only shows proof. Nothing runs without you.` · Observe `Agents propose fixes and reviews in the Observe ledger. Nothing is pushed.` · Semi-auto `Agents fix CI, start reviews and push to their own branches. Merging always stays with you.` |
| Review policy | select: `Managed review on every PR` · `Managed review unless low-risk` (default) · `GitHub approval only` | |
| Low-risk fast path | switch, default **on** | `Docs- or tests-only PRs with green CI go straight to Ready to land.` |
| Backend | select of available harness and host pairs | `Codex · this Mac` and so on, from the existing backend inventory |
| Daily budget | read-only line | Shown only when Mode ≠ Off |

- **Every change saves immediately** to the local profile config
  (`profiles/<name>/config.toml`, `[factory.projects."<key>"]`; read
  [runtime-configuration](../../runtime-configuration.md)). There is no Save
  button, no PR, and no `.pwragent/factory.toml` gate. The footer shows
  `✓ Saved to profile · PwrAgnt` after a write, and otherwise
  `Changes save to this profile immediately.`
- The secondary footer action `Export .pwragent/factory.toml…` writes a
  repo file for an optional team override. When a repo file exists,
  precedence is **repo file > profile**, and the drawer shows the line
  `Team override in .pwragent/factory.toml` with the overridden fields
  read-only.
- Titlebar: **hide `Today $X of $Y` when every tracked project is Off.** The
  pill label is the mode of the selected PR's project.

## 7. Backlog absorbs the Delivery loop (`FactoryBacklogView`)

The Backlog view is a single scroll column (padding `16px 20px`, gap 16px):

1. **Delivery loop card** (`data-testid="factory-delivery-loop"`, bordered
   8px):
   - Head row (wraps): `Delivery loop` (13.5px/650) · Linear team `<select>`
     (`Linear · PWR (PwrAgent)`) · `Enrolled` switch · `WIP cap` stepper
     (1–9; the bound is the operator's) · right-aligned
     `2 of 2 in pipeline`.
   - Enrolled: pipeline rows with a `82px | 1fr | auto` grid showing the mono
     issue ID, the title, and `In review · #5085 · <thread name>`. The PR
     number jumps to the Queue with that PR selected.
   - Not enrolled: `Not enrolled. Linear issues stay in Linear until you
     dispatch them below.`
   - Controls write through the existing `FactoryDeliveryLoopPanel` IPC.
     Delete that panel's standalone shell.
2. **Intake header**: `Intake N` · source filter `All · To-dos · Linear ·
   GitHub`.
3. **Intake rows**: the v3 §3.2 format, plus one rule. When the loop is
   enrolled, the WIP cap is full, and the row comes from Linear, the meta line
   adds `Loop picks this up when a WIP slot opens`. The primary action then
   becomes the secondary `Dispatch now`, a manual override.
- Remove the `Delivery loop settings` button and the Autopilot
  `Delivery loop` tab.

## 8. Copy and token deltas

- New tokens: `--factory-rail-row-h: 82px` and `--factory-rail-w: 380px`
  (both are value changes). Add no new colours. The bot and draft pills use
  `--border-strong` and `--text-muted`.
- Copy that is removed: `Clean revert` when deps are present, `not assessed`,
  `agent finished` without a thread, the disabled `Open thread`, and
  `Today $0.00 of $60` while Off.
- Test IDs added: `factory-scope-menu`, `factory-hide-bots`,
  `factory-quiet-toggle`, `factory-drafts`, `factory-delivery-loop`,
  `factory-risk-tile`.

## 9. Backend contract (GPT-6.2-Astra)

Pure helpers go in `packages/shared/src/factory-queue/`. Each needs property
or oracle tests that fail on pre-fix code (see CLAUDE.md):
- `classifyChangedPath(path) → "deps_config" | "tests" | "docs" | "logic"`
  (§4.2). Oracle: `package.json` and `pnpm-lock.yaml` → `deps_config`.
- `routeReady(pr, policy) → { route: "approved" | "reviewed" | "low_risk" } | null`
  (§1). Property: never returns a route when the head checks are not all green
  or the PR is a draft.
- `assessRollbackRisk(files, depDiff, migrations) → { tone, value, sub, reasons[] }`
  (§4.3), the **single** source for the tile and Overview. Property: tone
  `ok` together with `Clean revert` is impossible when `deps_config`
  contains a runtime major bump.
- `sortNeedsYou(rows, now)` (§2). Property: no bot precedes a non-bot, and
  within a reason, a row with fresher activity precedes an older one.
- `isDraftActionable(pr, thread, now)`: true only when the thread is active and
  its last turn finished within 72h.
- Snapshot additions: `author.isBot`, `lastActivityAt`, `owningThread
  {id, active, lastTurnFinishedAt}`, `githubApprovedHead: boolean`, and
  `depDiff[] {name, from, to, runtime}`.
- Scope: `readFactoryAllProjects` returns `{ tracked[], sidebarUntracked[] {key,
  ghRepo|null, reason?} }`. `trackFactoryProject(key)` persists to the
  profile.
- Autopilot: `writeFactoryProjectPolicy(key, patch)` writes the profile
  config immediately. `exportFactoryToml(key)` is the optional export.
  Precedence is repo file > profile.

## 10. Verification

Run every check below on the **live-shaped fixture** (the prototype data), not
on happy-path mocks:
- [ ] Ready to land = 3 and `Merge all ready (3)` is visible. Turning the fast
      path off moves #1700 to Needs review.
- [ ] #5083 (5m) sorts above #4255 (4d, bot). `Hide bots (2)` removes both bots
      and lowers the Queue count by 2.
- [ ] No draft without an active thread inside 72h appears in Needs you.
      `Drafts (4)` lists the four drafts.
- [ ] #4255: the CI tile shows `✕`, the groups show `Deps / Config 2`, the risk
      tile shows `Careful · Deps`, Overview shows `Careful` plus three
      reasons, and no score table and no `not assessed` row appear.
- [ ] The rail titles wrap to two lines at 380px. The repo pill is absent when
      only PwrAgnt has PRs, and present after tracking PwrSnap.
- [ ] No disabled `Open thread`. The spend is hidden while every project is Off.
- [ ] The scope popover lists every sidebar GitHub repo. Checking PwrSnap
      tracks it and keeps it after a reload.
- [ ] An Autopilot change persists to `config.toml` with no PR or file in the
      repo. The project defaults to the selected PR's repo in All projects.
- [ ] Backlog shows the Delivery loop card. Enroll, the WIP cap and the team
      change are saved. Autopilot has no Delivery loop tab.
- [ ] Light and dark screenshots of Queue (#4255 selected), the scope popover,
      Autopilot, and Backlog.
