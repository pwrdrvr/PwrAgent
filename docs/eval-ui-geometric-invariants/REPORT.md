# Evaluation Report: Geometric & Interaction Property Tests for the PwrAgent Desktop UI

## Executive Summary

**Verdict: Strongly Adopt — standardize on a shared two-tier Universal UI Invariant Kit built on PwrAgent's existing headless Chromium `renderer-layout` harness + Vitest/jsdom.**

PwrAgent already has an unusually strong foundation: [`apps/desktop/renderer-layout/`](../../apps/desktop/renderer-layout/playwright.config.ts) runs **98 headless Chromium layout tests across 15 spec files in 84 seconds** (no Electron, no macOS VM, no binary goldens) on every PR's required Linux `Test` job ([`.github/workflows/ci.yml`](../../.github/workflows/ci.yml#L510)). Yet UI layout, focus, scroll, docking, and interaction regressions still account for **28.4% of product bugs (75/264)**.

The root gap is **not missing infrastructure — it is that existing layout tests are written reactively as bespoke, single-bug regression scripts** (~7,000 lines across 15 files, including 2,022 lines in `transcript.spec.ts`), and `a11y.spec.ts` is skipped on PRs by default (running only post-merge on `main`). As a result, a fix to one surface rarely protects sibling surfaces against the same geometric or interaction law.

Our working prototype demonstrates that a **reusable, parameterized UI Invariant Kit** across `Sidebar`, `ThreadView`/`TranscriptList`, and `Composer`:
- Runs a **4-viewport matrix (`650px`–`1440px`), live-append scroll stability, popover dismissal/focus, dark+light `axe-core` WCAG 2.2 AA, and 5 injected historical regressions in 7.8 seconds** in headless Chromium.
- Achieves **25/25 passes (0 flakes, <100ms timing variance)** across 5 consecutive repeats (`--repeat-each=5`).
- Runs pure-interaction & WCAG 2.5.3 jsdom invariants in **101 ms** (`609 ms` wall clock including Vitest startup).
- **Caught a real, previously undetected WCAG 2.5.3 (`label-content-name-mismatch`) bug on its very first run** against `main` (`#5176`): [`ThreadMarkdown.tsx`](../../apps/desktop/src/renderer/src/features/thread-detail/ThreadMarkdown.tsx#L481-L505) renders `.transcript-message__inline-code` with `aria-label="Copy inline code"`, omitting the visible code text.

---

## 1. Catalog of Recurring UI Failure Modes → 10 Universal UI Laws

Audit of the 10 target renderer fixes (`#5182`, `#5177`, `#5166`, `#5140`, `#5139`, `#5117`, `#5115`, `#5107`, `#5106`, `#5043`) reveals that almost every bug violates one of **10 universal, surface-agnostic UI invariants**:

| # | Universal UI Law | Recurring PRs | Root Failure Mechanism | Primary Layer |
|---|---|---|---|---|
| **L1** | **Zero Unintended Horizontal Overflow & Control Clipping** | `#5139`, `#5043` | Unshrinkable flex/grid tracks (`auto` instead of `minmax(0, 1fr)`), `nowrap` rows pushing switches/buttons past narrow column bounds (`<= 650px` or `240px` rail). | Chromium `renderer-layout` |
| **L2** | **Unobscured Interactive Control Hit-Testing (`elementFromPoint`)** | `#5166`, `#5140`, `#5117` | Sticky pseudo-elements (`::before` reaching `-4px` above rest box) or higher-`z-index` siblings intercepting pointer hits on `Copy`, `Rewind`, or floating controls. | Chromium `renderer-layout` |
| **L3** | **Hidden Hover-Reveal Controls Never Pin & Steal Pointers** | `#5140` | Opacity-0 `position: sticky` action bar stays pinned over prose and intercepts clicks/selections over message text. | Chromium `renderer-layout` |
| **L4** | **Sticky Header/Divider Non-Occlusion & Stacking Hierarchy** | `#5177`, `#5117`, `#5166` | Shared stacking context inversion (`z-index` 4–6 sticky headers painting over jump-to-latest button at `z-index: 3`); bottom-stuck dividers colliding with or shifting docked selection cards; nested sticky table headers ignoring scroller padding. | Chromium `renderer-layout` + CSS contract |
| **L5** | **Scroll-Anchor Stability Under Live Appends & Streaming** | `#5115` | Appending entries or crossing virtualization thresholds while scrolled up mutates `scrollTop` or shifts the anchored reading row's viewport `top`. | Both (jsdom state model + Chromium real scroll) |
| **L6** | **Critical Layout Box Preservation Across Same-Frame Transitions** | `#5182` | Chromium size-container layout collapse when sibling rows mount/unmount in the same commit (`.composer__input-wrap` collapsing to `0×0` after `@` project pick). | Chromium `renderer-layout` |
| **L7** | **Focus-Ring Containment & Non-Clipping** | `#5166` | Outset focus outlines extending across row boundaries and getting sliced by adjacent opaque sticky headers or `overflow: hidden` clips. | Chromium `renderer-layout` |
| **L8** | **Popover Viewport Containment, Box Stability, Outside-Click Dismissal, & Focus Restoration** | `#5106`, `pickers.spec.ts` | Dropdowns ignoring outside `pointerdown`, shrinking/jumping upward while filtering, escaping viewport edges, or dropping keyboard focus on `Escape`. | Both (jsdom dismissal/focus + Chromium geometry) |
| **L9** | **WCAG 2.2 AA, Label-Content-Name Match (2.5.3), & Landmark Integrity** | `#5107`, `#5043`, **new finding in `ThreadMarkdown.tsx`** | Explicit `aria-label` omitting visible button/option text (`label-content-name-mismatch`), `<main>` nested inside named `<section>`, contrast regressions in light/alternate themes. | Both (jsdom name/nesting + Chromium `axe-core`) |
| **L10** | **Priority Truncation Monotonicity** | `#5043`, `#5139`, `layout.spec.ts` | Secondary metadata (folder path, repo prefix, timestamps) surviving while high-priority primary identity (file name, PR `#1234`, thread title) truncates or disappears at narrow widths. | Chromium `renderer-layout` |

---

## 2. Execution Layer Comparison: Vitest/jsdom vs. Headless Chromium vs. Electron E2E & Visual Goldens

| Dimension | Layer A: Vitest + jsdom (`desktop-renderer`) | Layer B: Headless Chromium (`renderer-layout`) | Layer C: Electron E2E & `a11y.spec.ts` / Visual Goldens |
|---|---|---|---|
| **What it models faithfully** | React state transitions, `useDismissableLayer`, outside `pointerdown` / `Escape` dismissal, `document.activeElement` focus restoration, ARIA roles/attributes, WCAG 2.5.3 text-vs-`aria-label`, `nested-interactive`, CSS rule/z-index static contracts, pure scroll/dock math models (`fc.commands`). | **Real Blink layout, CSS cascade (`app.css`), flexbox/grid wrapping, container queries (`#5182`), `getBoundingClientRect()`, `scrollWidth/clientWidth`, `position: sticky`, `elementFromPoint()` hit-testing, focus ring geometry, live scroll anchoring, bundled Geist fonts, real `axe-core` contrast & WCAG 2.2 AA.** | Real Electron BrowserWindow chrome, native macOS/Windows menus & full-screen Spaces (`#5043`), real IPC + SQLite replay fixtures, OS scrollbars, native pixel rasterization (`visual-regression.spec.ts`). |
| **What it CANNOT catch** | Any CSS layout/paint bug (`0×0` rects in jsdom): overflow (`#5139`), `elementFromPoint` occlusion (`#5166`, `#5117`), `position: sticky` collisions (`#5177`), container-query collapse (`#5182`), color contrast. | Native Electron window placement (`#5043` full-screen Space), real main-process IPC races, macOS-specific WebKit/Cocoa scrollbar gutter differences. | Overkill for pure CSS/DOM geometry; visual goldens only run on macOS/ARM64 (`test.skip` elsewhere), drift by 8px antialiasing between lab VM and CI, cause Git binary merge conflicts, and only cover static 1440×900 snapshots. |
| **Measured speed (this repo)** | **~100 ms** test time (**0.6–0.7s** wall clock per file). | **~0.85s/test** (**7.8s** for our full 5-test workbench + 5 mutations; **84s** for all 98 existing tests). | **Minutes** (requires `pnpm build` + Electron launch + replay seeding; `a11y.spec.ts` runs across 2 CI shards and is skipped on PRs by default; visual goldens require macOS Tart VM / `macos-26`). |
| **Flake resistance** | Deterministic (no timers/layout async). | **100% (25/25 in `--repeat-each=5`)** with `reducedMotion: "reduce"`, `document.fonts.ready`, and `requestAnimationFrame` settling. | Sensitive to Electron shutdown timing, VM viewer attachment (`macos-vm-e2e-lab`), antialiasing noise floor (`VISUAL_MAX_DIFF_PIXELS = 20`). |
| **Failure diagnostics** | Exact failing element + rule name + expected/received strings. | Structured `InvariantViolation` JSON (`invariant`, `surface`, `target`, pixel coordinates, `hitElement` class/aria-label) — **diagnoses root cause in seconds without viewing an image**. | Pixel diff PNG requires manual human inspection to distinguish real regressions from antialiasing/font/spacing shifts. |

### Key Architectural Insight
> **Headless Chromium (`renderer-layout`) is the sweet spot for ~85% of PwrAgent's recurring UI bugs.** It runs real `app.css` + real React components + real Blink layout/hit-testing + real `axe-core` at **~10×–30× the speed of Electron E2E**, runs on **Linux PR CI without a macOS VM**, and produces **deterministic, text-mergeable, self-diagnosing failures**.

---

## 3. Working Prototype Built in This Worktree

We built and verified both layers of the Universal UI Invariant Kit without modifying any product code:

### Layer B — Headless Chromium Geometric & Interaction Kit (`renderer-layout/`)
1. **[`apps/desktop/renderer-layout/ui-invariants.ts`](../../apps/desktop/renderer-layout/ui-invariants.ts)** — Reusable browser-side invariant library exporting 8 structured checks (`InvariantViolation[]`):
   - `checkNoHorizontalOverflow` (L1: lanes + control bounds + clipping ancestors)
   - `checkInteractiveHitTests` (L2: center + inset-corner `elementFromPoint` probes)
   - `checkHiddenControlsTakeNoPointer` (L3: opacity-0 pinned/overlay pointer leaks)
   - `checkStickyNonOcclusion` (L4: sticky band ownership + floating chrome priority)
   - `captureScrollAnchor` / `checkScrollAnchorStability` (L5: `scrollTop` + anchored row `top` delta)
   - `checkLayoutBoxPreserved` (L6: non-collapsed critical regions)
   - `checkFocusRingContainment` (L7: `:focus-visible` outline reach vs. clip + next-sibling barrier)
   - `checkPopoverViewportBounds` (L8: viewport containment + filter box stability)
2. **[`apps/desktop/renderer-layout/ui-invariants-workbench.html`](../../apps/desktop/renderer-layout/ui-invariants-workbench.html)** & **[`apps/desktop/renderer-layout/ui-invariants-workbench-fixture.tsx`](../../apps/desktop/renderer-layout/ui-invariants-workbench-fixture.tsx)** — Mounts the **real** `FixtureSidebar`, `TranscriptList` (windowed via `useTranscriptWindow`), and `Composer` with real `app.css` and `fonts.css`, plus live-append and reversible fault-injection hooks.
3. **[`apps/desktop/renderer-layout/ui-invariants.spec.ts`](../../apps/desktop/renderer-layout/ui-invariants.spec.ts)** — Parameterized across **`650px`, `900px`, `1200px`, `1440px`**, `dark` & `light` themes, `minimal` & `compact` densities, live transcript appends, Access popover interactions, headless Chromium `axe-core` WCAG 2.2 AA, and **5 explicit mutation-kill tests**.

### Layer A — Fast Vitest/jsdom Interaction Kit (`src/renderer/src/test/`)
4. **[`apps/desktop/src/renderer/src/test/ui-interaction-invariants.ts`](../../apps/desktop/src/renderer/src/test/ui-interaction-invariants.ts)** — Zero-browser reusable assertions: `checkPopoverDismissalContract`, `checkLabelContentNameMatch` (WCAG 2.5.3), and `checkNoNestedInteractive`.
5. **[`apps/desktop/src/renderer/src/test/__tests__/ui-interaction-invariants.test.tsx`](../../apps/desktop/src/renderer/src/test/__tests__/ui-interaction-invariants.test.tsx)** — Verified against real `BranchPicker` and `FactoryViewBar` + 3 mutation-kill tests (`#5106`, `#5107`, nested interactive).

---

## 4. Measured Speed, Reliability, Mutation Kills & Real Bug Discovery

### Benchmark Results (macOS host, local worktree)

| Suite / Command | Scope | Wall Clock | Per-Test Time | Repeatability |
|---|---|---|---|---|
| **Vitest jsdom prototype** (`ui-interaction-invariants.test.tsx`) | 3 tests (`BranchPicker`, `FactoryViewBar`, 3 mutations) | **0.61s** | **101 ms** total (76ms / 18ms / 6ms) | 100% deterministic |
| **Playwright Chromium prototype** (`ui-invariants.spec.ts`) | 5 tests (4 viewports, 8 live appends, 2 popover cycles, dark+light axe, 5 mutations) | **7.8s** (incl. Vite + Chromium launch) | 0.85s–2.1s | **25/25 passed (0 flakes)** in `--repeat-each=5` (35.6s) |
| **Existing `test:renderer-layout` baseline** | 98 passing tests across 15 spec files | **84.0s** (1.4m) | **~0.85s/test** | 98/98 passed (1 skipped) |
| **Repo verification gates** (`oxlint`, `oxlint:typed`, `lint:boundaries`, `lint:property-budget`, `desktop typecheck`) | Full workspace | All passed with **0 errors** | — | — |

### Mutation-Kill Verification Matrix (8/8 Injected Regressions Caught)

| Injected Regression | Historical PR | Layer | Invariant Triggered | Diagnostic Example |
|---|---|---|---|---|
| Unshrinkable pill pushes controls past narrow column | `#5139` | Chromium | `control-clipped` / `no-horizontal-overflow` | `Control escapes composer horizontal bounds by 142.0px` |
| Size-contained `.composer__input-wrap` collapses to `0px` | `#5182` | Chromium | `layout-box-preserved` | `Box collapsed or hidden (visible=true, 586.0x0.0px, min=180x36px)` |
| Live append mutates `scrollTop` by `+64px` while scrolled up | `#5115` | Chromium | `scroll-anchor-stability` | `Scrolled-up viewport jumped by 64.0px (before=..., after=...)` |
| Opacity-0 `.transcript-message__answer-actions` stays `sticky` | `#5140` | Chromium | `hidden-control-pointer` | `Opacity-0 sticky control intercepted pointer hit at (x,y)` |
| Expanded sticky work header outranks jump-to-latest button | `#5117` | Chromium | `sticky-non-occlusion` | `Floating chrome occluded by div.transcript-work-phase-group__header` |
| `aria-label` omits visible button label | `#5107` / `#5043` | jsdom | `label-content-name-mismatch` | `Visible label "PwrAgent" is not contained in accessible name "Scope filter"` |
| Interactive button nested inside `role="button"` | a11y | jsdom | `nested-interactive` | `Interactive div[role="button"] contains nested interactive descendant button` |
| Dropdown ignores outside `pointerdown` | `#5106` | jsdom | `popover-outside-dismiss` | `Popover stayed open after outside pointerdown/mousedown` |

### Bonus Real Bug Uncovered During Prototyping
On its first run against `main`, Test 4's 2.1s headless Chromium `axe-core` scan immediately failed on **`.transcript-message__inline-code`** (`ThreadMarkdown.tsx:481-505`), which renders inline code with `aria-label="Copy inline code"` while showing the code snippet text — violating WCAG 2.5.3 (`label-content-name-mismatch`). Electron's `e2e/a11y.spec.ts` had missed it because its replay transcript fixture lacked inline code and does not run on PRs. We filed PwrAgent to-do card **`fix-inline-code-label-content-name-mismatch`** so this real accessibility defect is tracked separately.

---

## 5. Recommended CI Placement & Prioritized Rollout Plan

### Where Each Check Belongs

| Tier | Trigger | Cost Budget | What Runs Here |
|---|---|---|---|
| **Tier 1: PR Fast Gate — Vitest/jsdom** (`pnpm test`, existing Linux/macOS/Windows `Test` job) | Every PR | **< 200 ms / file** | `ui-interaction-invariants.ts` helpers applied to every popover, menu, dialog, and toolbar component (`checkPopoverDismissalContract`, `checkLabelContentNameMatch`, `checkNoNestedInteractive`), plus pure state/math property models (like `SelectedThreadDock` and `useTranscriptWindow` models). |
| **Tier 2: PR Required Gate — Headless Chromium `renderer-layout`** (`pnpm --filter @pwragent/desktop test:renderer-layout`, existing Linux `Test` job) | Every PR touching desktop/renderer | **+10–25s total** (parallelizable to `workers: 2` in CI to keep total under 60s) | Shared `ui-invariants.ts` workbench sweeps across `650px`–`1440px` + `dark`/`light` themes + `minimal`/`compact`/`mission-control` densities for the top 6 churn surfaces, **including fast `axe-core` WCAG 2.2 AA + `label-content-name-mismatch` + landmark checks** (closing the post-merge PR gap that caused `#5107` and `#5043`!). |
| **Tier 3: Main / Nightly / VM E2E** (Electron E2E, `a11y.spec.ts` 11-theme contrast sweep, macOS Tart VM `visual-regression.spec.ts`) | `main` merges, nightly, `ci:a11y` / `ci:full`, or visual-golden PRs | Minutes (2 Linux shards / macOS-26 / Tart VM) | Keep **strictly for what Chromium cannot verify**: 11-theme contrast sweep (`a11y.spec.ts`), real Electron IPC + SQLite replay hydration, native macOS window chrome/full-screen Spaces (`#5043`), and scoped macOS visual goldens for intentional aesthetic baselines. |

### Prioritized Rollout Plan for the Top 6 Churn UI Files

Total footprint of the top 6 churn files: **113,318 lines** (`app.css` 72,270; `Composer.tsx` 19,052; `Sidebar.tsx` 7,172; `App.tsx` 6,201; `ThreadView.tsx` 5,609; `FactoryWindow.tsx` 3,014).

1. **Priority 1 — `styles/app.css` (51 fixes) + Shared `ui-invariants.ts` Kit (Week 1)**
   - Promote `renderer-layout/ui-invariants.ts` and `src/renderer/src/test/ui-interaction-invariants.ts` as the canonical invariant kits; add a short section in `apps/desktop/AGENTS.md` / `docs/development-checks.md` directing UI bug fixes to add a parameterized invariant or reuse these checks instead of writing bespoke 200-line `page.evaluate` blocks.
   - Add a `playwright.config.ts` CI worker setting (`workers: process.env.CI ? 2 : 1`) so expanding `renderer-layout` stays well under 60s on Linux PR CI.
2. **Priority 2 — `Composer.tsx` (24 fixes) (Week 1–2)**
   - Expand the workbench to cover **all composer state transitions** across `650px`–`1440px`: `@` project picker → Referenced folders row (`#5182`), `/review` panel open/close, docked MCPs panel (`#5139`), dictation band, and every composer popover (`Access`, `Environment`, `Branch`, `Model settings`, `Thread options`) using `checkPopoverDismissalContract` + `checkPopoverViewportBounds` + `checkLayoutBoxPreserved`.
3. **Priority 3 — `FactoryWindow.tsx` (16 fixes) (Week 2)**
   - Wire `ui-invariants.ts` + fast Chromium `axe-core` (dark + light, including `label-content-name-mismatch`) into `renderer-layout/factory-v3-1.spec.ts` across `420px` (Factory's `minWidth`), `720px`, `1200px`, and `1440px`, plus `checkPopoverDismissalContract` on all Factory dropdowns (scope filter, merge method, snooze, triage) to eliminate `#5106`/`#5107` class regressions on PRs before merge.
4. **Priority 4 — `ThreadView.tsx` / `TranscriptList.tsx` (11 fixes) (Week 2–3)**
   - Consolidate recurring assertions from `transcript.spec.ts` onto `ui-invariants.ts`: sticky work-phase/activity headers vs. jump-to-latest button (`#5117`), hovered `Copy`/`Rewind` hit-testing + focus ring containment under expanded work groups (`#5166`), opacity-0 answer action non-interception (`#5140`), and windowed live-append scroll stability (`#5115`). Fix the discovered `.transcript-message__inline-code` WCAG 2.5.3 violation.
5. **Priority 5 — `Sidebar.tsx` / `SelectedThreadDock.tsx` (11 fixes) (Week 3)**
   - Extend the workbench with real `SelectedThreadDock` scroll sweeps across top-stuck headers and bottom-stuck Unpinned/Snoozed/Settled dividers (`#5177`), verifying zero dock-vs-divider overlap and zero single-frame flicker across all 3 densities and `210px`–`408px` sidebar widths.
6. **Priority 6 — `App.tsx` (13 fixes) (Week 3–4)**
   - Add a shell-level responsive invariant spec covering `.app-shell` transitions across the `1100px` and `820px` breakpoints, `data-sidebar-hidden="true"`, pinned context rail + resize handle geometry, and modal/overlay z-index stacking (Settings layer, command palette, toasts, update banner).
