---
name: ui-geometric-invariant-audit
description: >-
  Proactively audit and harden PwrAgent desktop UI surfaces with reusable
  geometric, scroll, sticky-stacking, hit-test, focus, popover, and fast
  accessibility invariants across narrow-to-wide viewports (650px-1440px) in
  headless Chromium (`renderer-layout`) and Vitest/jsdom. Use when auditing
  high-churn renderer files (`app.css`, `Composer.tsx`, `FactoryWindow.tsx`,
  `ThreadView.tsx`, `Sidebar.tsx`, `App.tsx`), fixing layout/scroll/focus/a11y
  regressions, or extending UI invariant coverage before merge.
---

# Desktop UI Geometric & Interaction Invariant Audit

Read [the geometric & interaction evaluation report](../../../docs/eval-ui-geometric-invariants/REPORT.md) for the evidence behind these rules, [desktop style guide](../../../docs/design/desktop-style-guide.md), [accessibility guidance](../../../apps/desktop/docs/accessibility.md), and [Chromium renderer layout check](../../../docs/development-checks.md#chromium-renderer-layout-check). Follow [local CPU checkout](../../../docs/local-cpu-checkout.md) before running tests.

Use this skill to catch layout, overflow, occlusion, scroll-anchoring, focus, popover-dismissal, and accessibility bugs **in fast PR checks** rather than discovering them post-merge or relying on brittle macOS pixel goldens.

## 1. Pick the highest-leverage UI surface

If the operator did not name a surface, rank recent renderer bug churn from Git history before choosing a target:

```sh
git log -n 150 --oneline --grep='^fix(desktop)' -- apps/desktop/src/renderer/
```

Prioritize the top-churn desktop UI surfaces:
1. **`styles/app.css` & shared responsive shell** (`@media (max-width: 1100px)` / `820px`, `data-sidebar-hidden`, context-rail gutters, modal/overlay stacking).
2. **`Composer.tsx` & pickers** (`@` project pick → Referenced folders row, `/review` panel, docked MCPs panel, dictation band, `Access` / `Environment` / `Branch` / `Model settings` / `Thread options` popovers).
3. **`FactoryWindow.tsx` & `FactoryViewBar.tsx`** (narrow `420px`–`1440px` sweep, sticky queue rail headers, scope/merge/snooze dropdowns, dark + light WCAG 2.2 AA & `label-content-name-mismatch`).
4. **`ThreadView.tsx` & `TranscriptList.tsx`** (sticky work-phase/activity headers vs. jump-to-latest button, hovered `Copy`/`Rewind` hit-testing & focus-ring containment, opacity-0 hover bars, windowed scroll anchoring during live appends/streaming).
5. **`Sidebar.tsx` & `SelectedThreadDock.tsx`** (all 5 lenses, 3 densities, `210px`–`408px` widths, top-stuck headers & bottom-stuck Unpinned/Snoozed/Settled dividers).
6. **`App.tsx` overlays & auxiliary windows** (Settings layer, command palette, toasts, update banner, Files/Resources/Research windows).

## 2. Choose the right execution layer

Never write a slow Electron E2E or binary visual golden when headless Chromium or jsdom can prove the rule faster and deterministically:

| Layer | Kit | Use for |
|---|---|---|
| **Layer A: Vitest/jsdom** (`< 200 ms`) | [ui-interaction-invariants.ts](../../../apps/desktop/src/renderer/src/test/ui-interaction-invariants.ts) | Popover outside-`pointerdown` & `Escape` dismissal, trigger focus restoration, WCAG 2.5.3 `label-content-name-mismatch`, `nested-interactive`, pure state/scroll/dock math models (`fc.commands`), CSS z-index/cascade static contracts. |
| **Layer B: Headless Chromium** (`renderer-layout`, ~0.85s/test, runs on Linux PR CI) | [ui-invariants.ts](../../../apps/desktop/renderer-layout/ui-invariants.ts) | Real `app.css` Blink layout across `650px`–`1440px`: horizontal overflow & clipped controls, `elementFromPoint` hit-testing, opacity-0 sticky/overlay pointer leaks, sticky header/divider non-occlusion, live-append scroll-anchor stability, size-container box preservation, focus-ring containment, popover viewport bounds, and fast `axe-core` WCAG 2.2 AA + landmark + `label-content-name-mismatch` in `dark` and `light` themes. |
| **Layer C: Electron E2E / Visual Goldens** | `e2e/a11y.spec.ts`, `e2e/visual-regression.spec.ts` | Strictly what headless Chromium cannot test: 11-theme contrast sweep, native OS window chrome/full-screen Spaces, real main-process IPC + SQLite replay hydration, and scoped macOS visual baselines. |

## 3. Apply the 10 universal UI laws using the shared kits

Reuse the existing helpers instead of writing ad-hoc `page.evaluate` blocks. Check every applicable law on the target surface:

1. **Zero horizontal overflow & clipped controls (`checkNoHorizontalOverflow`):** vertical lanes keep `scrollWidth <= clientWidth + 1.5px`; visible controls stay inside their surface and horizontally-clipping ancestors across narrow-to-wide viewports (mind `display: contents` wrappers like `.thread-view__composer-slot` — measure the real box inside).
2. **Unobscured interactive hit-tests (`checkInteractiveHitTests`):** visible enabled controls receive `document.elementFromPoint` at center (and inset corners for dense toolbars/action rows).
3. **Hidden hover-reveal controls never pin & steal pointers (`checkHiddenControlsTakeNoPointer`):** opacity-0 rows must not stay `sticky`/`fixed`/`absolute` with active pointer hits over prose.
4. **Sticky header/divider non-occlusion (`checkStickyNonOcclusion`):** stuck headers own hits over scrolled rows and never occlude higher-priority floating chrome (such as `.transcript-list__scroll-bottom`).
5. **Scroll-anchor stability under live updates (`captureScrollAnchor` / `checkScrollAnchorStability`):** when scrolled away from bottom, appending/streaming rows moves neither `scrollTop` nor the anchored visible row's viewport `top`.
6. **Critical layout box preservation (`checkLayoutBoxPreserved`):** key editors/panes never collapse to `0×0` across same-frame sibling mounts/unmounts (e.g., Chromium size-container regressions).
7. **Focus-ring containment (`checkFocusRingContainment`):** `:focus-visible` outline stays inside its clip container and never bleeds into an adjacent sticky barrier.
8. **Popover bounds, dismissal, & focus restoration (`checkPopoverViewportBounds` + `checkPopoverDismissalContract`):** popovers stay in viewport, hold stable geometry while filtering, dismiss on outside `pointerdown` and `Escape`, and return focus to the trigger.
9. **Fast PR-time accessibility (`runAxeAudit` + `checkLabelContentNameMatch` + `checkNoNestedInteractive`):** run WCAG 2.2 AA and the extra name, ARIA role, and landmark rules in both `dark` and `light` themes on the real rendered workbench.
10. **Priority truncation monotonicity:** primary identity (file name, PR `#1234`, thread title) stays readable until secondary metadata (folder path, repo prefix) yields.

Living exemplars:
- Chromium workbench & spec: [ui-invariants-workbench-fixture.tsx](../../../apps/desktop/renderer-layout/ui-invariants-workbench-fixture.tsx), [ui-invariants.spec.ts](../../../apps/desktop/renderer-layout/ui-invariants.spec.ts)
- Vitest/jsdom interaction spec: [ui-interaction-invariants.test.tsx](../../../apps/desktop/src/renderer/src/test/__tests__/ui-interaction-invariants.test.tsx)

### Run axe in two passes

Use [`runAxeAudit`](../../../apps/desktop/renderer-layout/axe-audit.ts) to scan the same surface with two fresh builders, sequentially.

1. Use `.withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])` to include `target-size`.
2. Use `.withRules([...])` for `label-content-name-mismatch`, `aria-allowed-role`, `aria-dialog-name`, `landmark-main-is-top-level`, `landmark-no-duplicate-main`, and `landmark-unique`. Apply the same include selector to both passes.

Never chain `.options(...)` after `.withTags(...)`. It replaces the options object, discards the tag filter, and silently drops `target-size` from the scan. Both `.withTags(...)` and `.withRules(...)` set `runOnly`, so each needs its own builder. Assert that `target-size` and every requested extra rule appear in their respective results, counting passes, violations, incomplete checks, and inapplicable rules. An inapplicable result means the rule found no matching elements in the scanned surface.

## 4. Prove non-vacuity, mutation kill power, and zero flakiness

1. **Assert non-empty measurements:** every sweep must assert that real controls/lanes/anchors were actually measured (e.g., `checkedControls > 0`, `anchorKey !== null`, visible landmark checks before `AxeBuilder`).
2. **Prove each new invariant catches its bug:** confirm it fails against pre-fix code or a reversible fault injection (e.g., injected `<style>` mutant or broken handler) with a clear `InvariantViolation` diagnostic naming the invariant, surface, and target.
3. **Eliminate flakes:** wait for `document.fonts.ready` and two `requestAnimationFrame` ticks after mount/scroll/state mutations; keep `reducedMotion: "reduce"` (already configured in `renderer-layout/playwright.config.ts`). Verify 100% pass rate with `--repeat-each=5` locally:
   ```sh
   pnpm --filter @pwragent/desktop test:renderer-layout <spec-file> --repeat-each=5
   ```
4. **Respect CI budgets:** keep jsdom tests under ~200 ms (`it.each` over viewports/states, never `fc.assert` around React `render()`), and keep `renderer-layout` specs fast (~1–3s per test) by reusing one page across viewport/theme/density steps.

## 5. Verification & follow-up reporting

Before committing an audit:
1. Focused Vitest run (`--maxWorkers=4`) + Playwright `test:renderer-layout <spec>` + `--repeat-each=5`.
2. `OXLINT_THREADS=4 pnpm lint:oxlint` (and `OXLINT_THREADS=2 GOMAXPROCS=2 pnpm lint:oxlint:typed` if touching production code).
3. `GOMAXPROCS=4 pnpm --filter @pwragent/desktop typecheck`.
4. `pnpm lint:property-budget` and `pnpm lint:boundaries`.
5. If the audit uncovers a pre-existing UI or a11y bug outside the current scope, file a standalone PwrAgent to-do card (`add_todo`) with exact file/line evidence and document any temporary narrow exclusion next to the test.
