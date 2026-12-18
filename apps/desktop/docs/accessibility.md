# Accessibility

Moved from [apps/desktop/AGENTS.md](../AGENTS.md), which keeps a summary and
says when to read this document. Relative links were updated for this location.

## Accessibility

The renderer is audited against WCAG 2.0 / 2.1 / 2.2 Level AA via
`apps/desktop/e2e/a11y.spec.ts`, which launches Electron under the
existing replay-fixture harness and runs `@axe-core/playwright`'s
`AxeBuilder` against each surface. On Linux, CI runs it in its own job,
`Linux Desktop a11y (lane N of 2)`, on every push to `main`; macOS and Windows
run it inside their Desktop E2E lanes. A pull request runs it only with the
`ci:a11y` or `ci:full` label, when it changes `a11y.spec.ts`, when a narrowed
test plan selects it, or when the cross-platform jobs run; see
[accessibility audit on PRs](../../.github/workflows/README.md#accessibility-audit-on-prs).
When you change an audited surface, a dialog, a menu, or theme tokens, add
`ci:a11y` or run the gate locally rather than leave a failure to `main`.

Things to know when extending the audit:

- **Surface coverage.** Each `test(...)` block drives the renderer to a
  state (open thread, settings overlay, settings → messaging, the
  dedicated Star Map window, the Star Map intake dialog) and then calls
  `runAxe(window)`. Add a new block per surface you want gated; go
  through `launchAuditApp()`, which emulates reduced motion and takes an
  optional `fixturePath` / `theme`. A surface in a secondary
  BrowserWindow is a different Playwright `Page`: pass THAT page to
  `runAxe`, and re-emulate reduced motion on it — `launchAuditApp` only
  configured the main window's page.
- **Seed the fixture so the surface is actually populated.** The smoke
  fixture's thread reaches no Star Map lane — `deriveInboxState` keeps a
  first-snapshot thread out of the inbox, and an idle thread with no PR
  and no unpushed commits matches no attention category — so auditing the
  map on it would scan chrome and no cards. `e2e/fixtures/star-map/` is a
  hand-written fixture (same class as `readme-recents-hero/`) whose
  threads are `threadStatus: "active"` for exactly that reason. Check
  what your surface renders before trusting a green run.
- **Some surfaces need seeded sqlite, not a richer fixture.** The active
  sub-agents strip only renders when a thread has a non-terminal sub-agent or
  an undismissed failure, and no replay fixture produces one — every producer
  persists a `ThreadSubAgentSummary` through `upsertThreadSubAgent` into the
  `thread_sub_agents` table. Seed those cards with the overlay store after
  `listThreads` has waited for startup reconciliation. Then reload the window
  so the renderer reads the cards. The audit checks the collapsed header,
  bulk-dismiss control, and each row state before passing those surfaces to axe.
- **Resources state comes from the checkout service, not a mock.**
  `e2e/fixtures/resource-checkout-seeding.ts` writes the authorities file and
  runs `DesktopResourceCheckoutService` from the test process on the app's own
  checkout stores, as a second profile would. Agent holds and queues go in before
  launch; a recovery-required job goes in after the operator's hold is
  released, and the app reads it on its next poll. Never feed the screen the
  preview fixtures.
- **Every surface is audited in every color theme.** Both the per-appearance
  loop and `registerSharedAudit` use `AUDIT_APPEARANCES`: the Tangerine
  dark and light pair, the other dark themes in the dark scheme, and the
  other light themes in the light scheme. This matters because contrast is the one rule class that is
  genuinely theme-dependent — roles, names, and focus order are not. The
  gate ran dark-only for its whole life, which is how three token-level
  light-theme contrast failures shipped unnoticed. Add a new color theme to
  `AUDIT_DARK_THEMES` or `AUDIT_LIGHT_THEMES`.
- **Share a launch when the surface survives theme changes.** Register the
  fixture with `registerSharedAudit` and call its `scan` callback while each
  surface is settled. The callback disables CSS transitions on the audited
  page and waits for the applied appearance before each scan. Set
  `PWRAGENT_E2E_A11Y_FRESH_FIXTURES=1` with the same selectors to audit
  each appearance in a fresh launch. The `axe:` attachments identify each
  scenario, surface, and appearance and retain each rule's outcome and
  ID-free structural targets.
- **Work that reads no color runs once.** A color theme sets color tokens
  only. Tangerine dark and light run the full WCAG AA tag set; the other
  color themes run only `COLOR_RULES` (`color-contrast`,
  `link-in-text-block`), through the loop's local `runAxe`. A block whose
  colors a unit test already measures in every theme (the composer
  autocomplete block, through `theme-contract.test.tsx`) runs outside the
  loop in the Tangerine pair, and behavior checks with no scan run only when
  `runsFunctionalChecks` is true (Tangerine dark). Put a new block like that
  in the same place; each Electron launch in the loop costs eleven.
- **`runAxe(window, { include })` narrows the scan to one subtree.** No
  block passes it today, and it is not a tool for silencing a failure —
  everything outside the scope stops being gated. Prefer a
  `KNOWN_VIOLATIONS` entry, which waives one selector for one rule and
  leaves the rest of the surface audited. (It exists because the
  celestial-watermark blocks once scoped to `.thread-view__primary` to
  avoid measuring window-wide light-theme debt; that debt is fixed, light
  theme is gated unscoped, and those blocks folded their
  watermark-is-painted assertion into "open thread view".)
- **Reduced motion has to reach the element that animates.** The gate
  emulates `prefers-reduced-motion: reduce` so it measures contrast at
  rest; a rule that zeroes the animation on the wrong selector leaves
  text mid-fade and axe reports a real-looking contrast miss. That is how
  the Star Map card rise was caught: the animation lives on
  `.star-map-card-shell`, the reduced-motion rule named `.star-map-card`.
  The notice toast's rise had no reduced-motion rule at all. A notice that a
  background check raised mid-scan put its muted detail at 3.88:1 against
  5.2:1 at rest. `reduced-motion-contract.test.ts` now requires every
  entrance that starts at `opacity: 0` to be settled by a `reduce` rule
  later in the file, unless its keyframes keep their motion frames under
  `no-preference`, which makes them a fade by design.
- **A control's visible text is its text nodes joined with nothing between.**
  `label-content-name-mismatch` (WCAG 2.5.3, Label in Name) requires that
  visible text, `aria-hidden` digits included, to appear as a run of whole
  words in the accessible name. Adjacent spans with no whitespace between
  them read as one word: the Updated lens's section headers read "Pinned1"
  until `{" "}` went between their pieces. Whitespace-only text renders
  nothing inside a flex or grid container. Open the `aria-label` with that
  run, then spell out what it means. `pinned-group.test.tsx` and the
  Directories header case in `sidebar.test.tsx` hold the oracle; the
  `updated-pinned-group` and `directories-header-counts` blocks gate it.
- **Keep runner state out of the audit.** A fixture with PRs reads a token
  from the runner's `gh`: at once when its thread is selected, and on the
  status poller's 15s ticks. Launch it with the forges off
  (`NO_FORGE_ACCESS`), or give it a
  stand-in `gh` through `PWRAGENT_GH_COMMAND` when the notice is the
  surface, as the notice-toast block does.
- **`setLegacyMode(true)` is required under Electron.** The default
  `AxeBuilder.analyze()` opens a worker page via
  `browserContext.newPage()` to scan cross-origin iframes; Electron's
  CDP target returns "Not supported" for that. The renderer is
  single-origin with no cross-origin iframes, so the legacy
  single-context path covers everything we ship.
- **`KNOWN_VIOLATIONS` is a baseline, not a permission slip.** Each
  entry waives one selector for one rule with a written reason. Fix
  the underlying issue, then delete the entry — axe will hold the
  line on it going forward.
- **No raw color literals outside the token blocks** (see [Implementation
  Notes](renderer-implementation-notes.md#implementation-notes)) — this is also what keeps the contrast pair audited by
  axe stable across theme + density variants.

To run the gate locally:

```bash
pnpm --filter @pwragent/desktop exec playwright test \
  -c playwright.config.ts e2e/a11y.spec.ts
```

(The package's `test:e2e` script checks the Electron runtime and runs a
Vite build first; the `playwright test` form above skips that when you've
already built once.)

### Modal dialogs and overlays

Every `aria-modal` dialog goes through
[`useModalDialog`](../src/renderer/src/lib/useModalDialog.ts). Put its ref on the
element that holds every control of the dialog. Focus then enters on open,
Tab and Shift+Tab stay inside (WCAG 2.1 SC 2.4.3), Escape closes only the
topmost layer, and focus goes back to the opener on close. Before it existed,
most dialogs here had no Escape and no trap, and Tab walked into the dimmed
app behind them.

- **Do not add your own Escape or Tab listener to a dialog.** It becomes a
  second owner of the key. Traps and layers resolve one owner per keypress
  (the one holding focus, deepest first, else the newest), and a private
  listener outside that stack is how one Escape used to close a dialog and
  the find bar behind it.
- **A popup inside a dialog registers with
  [`useDismissableLayer`](../src/renderer/src/lib/useDismissableLayer.ts),** or
  the dialog takes its Escape and both close. Move to Project's destination
  list (`ProjectDestinationCombobox`) is the example.
- **A popover portalled out of a dialog, with Tab stops of its own, passes
  `tabThrough` and its `triggerRef`.** The dialog's trap then leaves Tab to
  it while it holds focus (`tabThroughLayerHolds`): Tab walks its controls,
  and past either end it closes and moves on from the trigger. Without
  `tabThrough` the trap treats focus in the popover as stray and pulls it to
  the dialog's first control, leaving the popover open. The Messaging Routes
  surface picker inside the Settings sheet is the example.
- **A claimed Escape is prevented and stopped.** A window listener that closes
  something on Escape must check `defaultPrevented`, as `ThreadFindBar` and
  the composer autocomplete do. The stop is for React handlers in a tree the
  dialog portals out of: the Star Map layer drops the card selection on any
  Escape that reaches it.
- **A busy dialog refuses in `onClose`, and the key is still claimed.** Mirror
  the disabled Cancel button; do not let Escape through to what is behind.
- **The opener is captured during render,** because `autoFocus` moves focus
  before any effect can look. A dialog opened from a menu item returns focus
  to the menu's trigger (found through `aria-controls`, or an expanded
  `aria-haspopup` beside the menu). Pass `returnFocus` where nothing marks the
  trigger, as the sidebar's context menu does.
- **`tabIndex={-1}` on the dialog element** when it is the initial focus
  (`initialFocus: "dialog"`), or when every control in it can be disabled at
  once (the Codex login dialog while the login starts). Otherwise focus stays
  behind the scrim. Give such an element `:focus { outline: none }`.
- **Chromium makes an overflowing scroller with nothing focusable in it a Tab
  stop**, though its `tabIndex` reads -1. The trap counts those; a trap that
  cannot see them wraps past them.
- **A dialog with its own Tab order passes `ownTabOrder`.** The jump palette
  steps through the active row's PR chips only; the trap still owns the key
  against a dialog beneath it and fetches stray focus back in.

Test a new dialog with `tabEscapes(dialog)` from
[`src/renderer/src/test/tab-walk.ts`](../src/renderer/src/test/tab-walk.ts). It
walks 60 Tabs each way between sentinel buttons placed before and after the
page, and names every stop outside the dialog that focus reached. jsdom runs
no sequential focus navigation and has no layout, so the helper emulates the
walk and cannot see scroller stops. Check those in headless Chromium.

### Menus

A `role="menu"` goes through
[`useMenuNavigation`](../src/renderer/src/lib/useMenuNavigation.ts). The role
promises the ARIA menu keyboard, and a screen-reader user told "menu" reaches
for the arrows. Focus moves to the first item on open (except in a menu that
starts at its end, below), the arrows, Home and End move between items,
Escape closes and returns focus to the trigger, and Tab closes and moves on
from the trigger. The sidebar's menus said
`role="menu"` and did none of it: opening one left focus on the ⋮ button, and
the menu renders after the whole thread list, so Tab reached it only after
every later row.

- **The hook registers the menu with `useDismissableLayer`.** Do not add an
  Escape listener, and do not register the menu again.
- **Pass the trigger as `triggerRef`.** A menu opened by right-click has no
  button, so record whatever held focus as it opened, as `Sidebar` does with
  `rememberMenuOpener`. A dialog opened from the menu can use the same ref as
  its `returnFocus`.
- **Pass `open` only once the menu can take focus.** The sidebar's floating
  menus measure themselves at `visibility: hidden` before they are placed,
  and Chromium will not focus a hidden element. jsdom will, so only a
  headless-Chromium check catches a menu that opens too early.
- **Mark the trigger.** `aria-haspopup="menu"` plus `aria-expanded`. When the
  trigger sits in a memoized row, pass the row a boolean, not the open row's
  key, or every row re-renders on each open and close.
- **`tabIndex={-1}` on the menu** when every item in it can be disabled at
  once, as the profile menu's can. Focus then lands on the menu, where Escape
  and Tab still work.
- **A menu whose most-used rows are its last, beside the trigger, starts at
  its end.** A menu that opens upward puts those rows nearest the pointer.
  Call
  [`startMenuAtEnd`](../src/renderer/src/features/composer/composer-menu-start-at-end.ts)
  after the hook's first-row focus, or give `ComposerMenuCascade`
  `align="end"`. It scrolls the menu to its end and focuses the last usable
  checked row. Without one, it focuses the last usable radio or checkbox row,
  and only then the last usable row.
- **An action row never takes focus on open while a choice row can.** Enter
  on a focused row activates it. If a command's Run button held focus, Enter
  on open would run a command the user never chose. A choice row only
  changes a selection.

### Selects

A single choice from a list goes through
[`Select`](../src/renderer/src/components/Select.tsx), not a native `<select>`.
On macOS, Chromium hands a `<select>` to the system menu, which opens over
the control in the system font and blue highlight, and CSS cannot reach it.

- **It is the ARIA select-only combobox.** The trigger is a
  `<button role="combobox">` that keeps DOM focus while the list is open; the
  keyboard cursor is `aria-activedescendant`. A wrapping `<label>` names it,
  so `getByLabelText` still finds the field.
- **The list is portalled to `document.body`** at `z-index: 150`, above
  Settings and Automations, and registers with `useDismissableLayer`, so
  Escape inside a dialog closes the list alone. Do not add an Escape listener.
- **Tab closes without choosing.** The APG example commits on Tab. Here,
  arrowing past an option on the way out must not change the value.
- **The closed field's chrome comes from its surface,** through `className`
  or a descendant rule (`.automation-field .select-trigger`). The list cannot
  inherit type from the field, so a surface that needs it passes
  `listboxClassName`.
- **Tests drive it through [`test/select.ts`](../src/renderer/src/test/select.ts).**
  `fireEvent.change` does nothing to a button. Choose by label with
  `chooseSelectOption`, read the list with `selectOptionLabels`, and read the
  stored value from `data-value`. Options exist only while the list is open,
  so waiting for `getByRole("option")` to disappear from a closed field passes
  vacuously.

### Result lists without controls in their rows

A field-steered result list whose rows hold nothing focusable is a
`listbox` of `option`s. Settings search is the example
([settings-search.md](settings-search.md#keyboard-and-accessibility)): focus
stays in the combobox, and its arrows move `aria-activedescendant` and
scroll the active option into view. The scrolling lane and its options are
`tabIndex={-1}`, as `Select`'s list is. Otherwise Chromium makes the
overflowing lane a Tab stop, and axe's `scrollable-region-focusable` cannot
see that the field already reaches every option. Point `aria-controls` at
the listbox and set `aria-expanded` only while it renders; with no match,
show a sentence, not an empty listbox.

### Result lists with controls in their rows

A field-steered result list whose rows hold their own controls is a `grid`,
not a `listbox`. An `option`'s children are presentational, so a focusable
control inside one fails axe `nested-interactive` (WCAG 4.1.2), and moving
the control out of the option fails `aria-required-children` instead.

- **The jump palette (⌘K) and `ThreadSearchPicker` share this shape** through
  [`JumpPaletteThreadRow`](../src/renderer/src/features/navigation/JumpPaletteThreadRow.tsx):
  each result is a `row` with `aria-selected`; its title `gridcell` carries
  the id the field publishes as `aria-activedescendant`, and its PR chips
  sit in a sibling `gridcell`, which may hold widgets. Only the title cell is
  active, so it names that meta cell in `aria-describedby`; without it a
  screen reader hears the title alone, with no branch, project, age or PR.
  Project rows in the palette follow the same two-cell shape.
- **The field is an editable `combobox` with a grid popup.** It carries
  `aria-haspopup="grid"`, `aria-autocomplete="list"`, and `aria-expanded`,
  which is true only while the grid is in the DOM; `aria-controls` and
  `aria-activedescendant` are set under the same condition, so they never
  point at a missing element.
- **Focus stays in the field.** The arrows steer the active row, Enter opens
  it, and only the PR chips are tab stops. In the palette, Tab walks the
  active row's chips and then returns to the field.
- **Tests query the field as `combobox` and results as `row`, not
  `option`.** `renderer-layout/jump-palette.spec.ts` runs axe on both
  surfaces in Chromium, and
  `sidebar-ui-interaction-invariants.test.tsx` checks `nested-interactive`
  with no exemptions.
