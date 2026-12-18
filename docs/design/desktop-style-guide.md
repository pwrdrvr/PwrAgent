# PwrAgent Desktop Style Guide

This guide defines the visual language for the PwrAgent desktop app. It exists to keep the product from drifting into generic Electron-dark-dashboard styling as more UI gets built.

For exact theme tokens, palette usage, and Tangerine Terminal visual rules, use [docs/UI-THEME.md](../UI-THEME.md).

## Product Tone

PwrAgent should feel like a serious operator tool:

- dense enough for real work
- calm enough to keep long sessions readable
- opinionated enough to look like a product, not a scaffold

The visual direction is:

- **editorial, not ornamental**
- **tool-like, not marketing-like**
- **compact, not cramped**
- **high-signal, not chrome-heavy**

## Core Principles

1. **Threads are the product**
   Navigation, hierarchy, emphasis, and empty states should reinforce that threads are the primary object. Directory views are a lens, not the center of gravity.

2. **Information before decoration**
   Use spacing, typography, and contrast before reaching for borders, shadows, gradients, or cards.

3. **Sidebar is an information surface**
   The left rail is not a stack of generic boxes. It should read like an active operating queue with sections, row states, metadata, and hierarchy.

4. **One accent color**
   Most of the interface should rely on neutral surfaces. Use one accent color to indicate action, focus, and active state. Do not spread multiple loud accents across the shell.

5. **Density with legibility**
   This is a desktop app, not a landing page. We want compact navigation and rich rows, but never at the cost of scanability.

## Visual Thesis

Use a **Tangerine Terminal** aesthetic:

- absolute black foundation
- near-black structural surfaces
- crisp warm-white primary text
- neutral gray metadata
- sparse tangerine signal
- crisp typography
- subtle separators
- minimal elevation
- state communicated by emphasis, badges, and row treatment rather than giant colored panels

Avoid the default “blue-black Electron app with random rounded panels” look, and avoid turning the product into an orange novelty terminal. The goal is a serious black-first workstation with a small amount of high-confidence signal.

## Typography

### Typeface System

Use at most two families:

- **Primary sans:** Geist Sans, bundled, with an `SF Pro` fallback stack
- **Utility mono:** Geist Mono, bundled, for branch names, commit-ish text, paths, and machine state

The renderer bundles both faces (`styles/fonts.css`), and the tokens in `styles/app.css` lead with the family names the bundle registers:

```css
--font-sans: "Geist Sans", "Geist", "SF Pro Text", "Inter", system-ui, sans-serif;
--font-mono: "Geist Mono", "SF Mono", "JetBrains Mono", Consolas, monospace;
```

Read the stacks through `var(--font-sans)` and `var(--font-mono)`. See [UI-THEME.md](../UI-THEME.md) for why the sans is named `Geist Sans`.

The operator can replace the sans with any installed family, and pick a separate editor family, under Settings → General → Appearance. Design against the default stack, and never hard-code a family: a rule that names one ignores that choice. Writing surfaces read `var(--font-editor)`. See [UI-THEME.md](../UI-THEME.md#operator-fonts).

### Type Scale

Use a restrained desktop scale:

- App title / page title: `40px / 700`
- Section title: `24px / 650`
- Thread row primary text: `13px / 600` (user-adjustable ±2px via Settings → General → Appearance → Sidebar text size; directory labels ride 1px below the thread title)
- Body text: `14px / 400` (transcript body is user-adjustable ±2px via Settings → General → Appearance → Transcript text size; read `--transcript-text-size` in new transcript surfaces instead of hardcoding 14px)
- Editor text: `14px / 400` (user-adjustable ±2px and to 600 via Settings → General → Appearance; read `--editor-text-size` and `--editor-font-weight`, and derive heights from the size rather than fixing them)
- Menu, select-list and popover text: tuned per role, `10px`–`14px` (user-adjustable ±2px via Settings → General → Appearance → Menu text size; write `calc(12px + var(--menu-text-offset))` and add `--menu-row-offset` to row heights)
- Secondary metadata: `12px / 500`
- Labels / caps / tiny status: `11px / 600`

Write the 400 and 500 weights as `var(--font-weight-regular)` and `var(--font-weight-medium)`. The operator's Bold interface weight moves those tokens; see [UI-THEME.md](../UI-THEME.md#operator-fonts).

Rules:

- no viewport-scaled type
- no negative letter spacing
- no giant headings inside utility panels
- long lists should use smaller metadata, not smaller primary labels

## Color System

### Neutral Base

Start from absolute black and near-black neutrals, not saturated navy, slate, or charcoal-heavy gray-on-gray.

Suggested palette:

- `--bg-app: #000000`
- `--bg-sidebar: #050505`
- `--bg-panel: #0a0a0a`
- `--bg-panel-hover: #101010`
- `--bg-row-active: #120800`
- `--border-subtle: rgba(247, 243, 235, 0.1)`
- `--border-strong: rgba(247, 243, 235, 0.2)`
- `--text-primary: #f7f3eb`
- `--text-secondary: #b8b0a5`
- `--text-muted: #8c857a`

### Accent

Use one accent only. Recommended direction:

- **tangerine** for action, focus, selected state, important command labels, and live emphasis

Suggested accent tokens:

- `--accent: #ff8a1f`
- `--accent-strong: #ffa33d`
- `--accent-soft: rgba(255, 138, 31, 0.12)`
- `--accent-border: rgba(255, 138, 31, 0.42)`

Tangerine is a precision signal, not the main reading color. Use it for focus rings, primary action states, selected-row cues, important labels, and small live indicators. Do not use large orange panels, orange page backgrounds, or orange as the default body text color.

### Status Colors

Keep status colors muted and functional:

- info: desaturated blue
- warning: amber
- danger: red-orange
- success: muted green

Status colors should appear mostly in badges, dots, and subtle row indicators, not full-panel fills.

Critical workflow states should not rely on color alone. Pair status color with text, iconography, placement, shape, or another non-color cue when the state changes what the user should do next.

## Spacing and Rhythm

Use an 8px base rhythm:

- 4px for tight UI adjustments only
- 8px, 12px, 16px, 24px, 32px as the main scale

Desktop shell guidance:

- sidebar section padding: `16px`
- thread row vertical padding: `10-12px`
- page content padding: `24-32px`
- section gaps: `20-24px`

Rules:

- do not let the app breathe like a marketing site
- do not compress rows until metadata overlaps or wraps badly
- prefer consistent vertical rhythm over ad hoc nudging

## Shell Layout

### Overall Structure

The shell should feel like:

- a fixed left operating rail
- a primary work surface
- optional right-side secondary context later

The main shell should not look like stacked floating cards on a dark background.

### Sidebar

The sidebar is a structured queue. It should contain:

1. top-level global actions
2. Attention / Inbox / Recents / Directories thread lens switch
3. thread or project lists
4. utility footer items

Rules:

- lens tabs are icon-only and 26px tall; the lens name lives in `aria-label`
  and the tab's lens card, never as visible text
- every lens tab opens the same lens card (`LensCard.tsx`) under the switch,
  never a line of text above it, where it would cover the masthead's pickers.
  The card lines up under its own tab, slid back inside the lens row: the
  lens name as eyebrow, one line on what it lists, the lens's own rows
  (Attention's scopes, Drafts' count), an Emoji section on Attention, Drafts,
  Updated and Created, and a closing "Show <Lens>" line. A lens with no
  threads says "No threads yet" there instead. The first card waits 300 ms,
  so a pointer passing over the switch opens nothing
- Attention leads the switch and is the only tab that reports state: two
  indicators with counts, both grey at zero, zeros always shown
- once a peer's turn is visible, the turn readout splits into a stacked
  column: accent scanner for turns on this machine (quitting interrupts
  them), neutral scanner under it for turns on other instances (quitting
  leaves them running). The same neutral beam marks a peer's live turn on
  its thread row and on the transcript's pending line. A window fronting a
  peer never splits — every row there is that peer's work
- the Star Map's Attention chip is the same control: the tab's readouts and
  column, the tab's hover card, and no visible word (the name lives in the
  `aria-label` and the card). See `AttentionSignals.tsx`
- **one mark-and-number everywhere.** Any surface saying "this many, and here
  is what kind" uses `SignalCount` (`.signal-count`): the mark first, then the
  digits, mono and tabular, no border and no fill. Tone says where the work is
  — accent `--active` here, neutral `--remote-active` elsewhere, secondary
  `--idle` for a number with nothing running behind it. It covers the Attention
  tab, the Star Map's Attention chip, the directory header counts and the
  sub-agent / automation strips; the strips' bordered count pill and the
  directory rail's count-then-mark order are gone. A zero is greyed, never
  hidden
- Inbox is the default thread lens, sorted by recent activity
- Recents sorts by thread creation time
- Inbox and Recents share one collapsible Pinned group on top, holding every
  pin across projects in the global pin order; every other thread lists by
  the lens's own time below it. Settings → General → Pinned threads turns the
  group off, and both lenses become pure time sorts. Directories pins at the
  top of each project
- unread work is a row-local state shown with the orange cookie marker
- section headers should be quiet, compact, and utility-first
- rows should carry metadata inline
- active row state should be obvious without being loud
- avoid separate card containers for every section unless the section is a true tool surface

### Main Content

The primary content area should not be an empty dark field with a floating panel dropped in it.

Rules:

- use a stronger content grid
- anchor page titles to a consistent top inset
- empty states should feel intentional, not absent
- inspector-style panels should align to a layout system, not random width blocks

## Component Rules

### Cards and Panels

Cards are allowed only when they genuinely frame a unit of interaction or context.

Allowed:

- inspector panel
- modal
- repeated thread row item if it is interactive
- grouped settings surface

Not allowed:

- wrapping every sidebar section in a generic bordered rectangle
- putting a card inside another card
- using cards as a substitute for layout

Radius:

- maximum `8px`

Shadows:

- minimal to none
- rely on contrast and border tone first

### Buttons

Buttons should feel integrated into the product, not browser-default.

Rules:

- no unstyled HTML default buttons in product UI
- compact height
- clear primary / secondary / ghost hierarchy
- strong focus ring
- one accent-driven primary action style

### Thread Rows

Thread rows are one of the most important components in the system.

Each row should be able to carry:

- thread title
- secondary context snippet
- linked directories
- state markers
- recency
- optional branch / PR information

Rules:

- title line must remain scannable
- metadata should wrap or truncate gracefully
- active/selected state should be visible through background + border + accent cue
- unread / blocked / running / ready-for-review states should be distinguishable at a glance
- the open thread stays on screen: when its row scrolls out of the list, a compact card docks at the top or bottom edge, names the row's project, and scrolls back to the row on click. See [UI-THEME.md](../UI-THEME.md#thread-rows)

### Badges and Pills

Badges should be compact and information-dense.

Use for:

- mode (`Guarded`, `Full access`)
- runtime status (`Running`, `Blocked`, `Ready`)
- branch / PR counts

Rules:

- small radius
- subtle fills
- avoid rainbow badge collections
- no oversized marketing-style pills

## Motion

Motion should be subtle and structural:

- row hover easing
- panel/content fade on selection
- lens switch transition
- loading shimmer or pulse only where it helps orientation

Avoid:

- big springy motion
- theatrical page entrances
- decorative parallax or float effects

One exception: the Star Map sky parallaxes behind the map as the operator
pans it. That is a direct-manipulation depth cue, not decoration — it only
moves when the map moves, by a tenth as far, and it is pinned under
`prefers-reduced-motion`. Do not extend it to other surfaces.

A second exception: when a row leaves a filtered sidebar list, it folds into
an envelope, is sealed, and flies to the readout of where it went
([list choreography](../thread-navigation-rules.md#list-choreography)). It
plays once per departing row, never loops, and tells the operator where the
thread went; Reduce Motion drops it and Calm motion keeps it in place. Do not
reuse it for other removals.

### Reduced motion

Every looping animation needs a decision under
`prefers-reduced-motion: reduce`, and
[reduced-motion-contract.test.ts](../../apps/desktop/src/renderer/src/styles/__tests__/reduced-motion-contract.test.ts)
fails until one is made. There are three answers:

- **Stop it.** The default, for motion that decorates a state something else
  already states — the `status-blink` dot pulse, the Star Map card rise.
- **Hold it.** For a mark that is the *only* thing saying a state is live. Do
  not switch it off; park it in a still pose that still reads as that state.
  The thinking scanner's beam holds frame 50% of its own sweep — centred, full
  opacity — because its idle counterpart is an empty track of the same size,
  and a beam switched off would make "running" and "idle" identical pixels.
- **Let it run.** Only when the motion is the sole signal of progress and has
  no still alternative — the composer's Run-button ring, which replaces the
  play glyph with a bare spinner. Give a standalone ring a text or `aria-busy`
  companion and it stops belonging in this category.

Prefer "hold it" to "let it run": a still pose that carries the meaning is
almost always available, and reaching for the exemption is how eight beams
ended up sweeping through a preference that asked them not to.

One trap in both "stop it" and "hold it": the query **cancels** a running
animation rather than pausing it, so turning the preference back off builds a
new one starting at the moment of the flip. Any animation whose phase is
synchronized across elements — the thinking scanner pins every beam to one
document-timeline epoch — has to re-synchronize on that change, or the marks
already on screen drift permanently against the ones mounted afterwards.
`ThinkingScanner.tsx` is the worked example.

### Calm motion

**Calm motion** (Settings → General → Appearance, off by default) sets
`data-motion="calm"` on `<html>`. Each looping animation then runs twice from
when it starts and rests. The motion still says "this just started", but it
stops waking the compositor on every display refresh for as long as the work
lasts. It is not Reduce Motion: that preference stops the motion outright, and
its rules keep winning, because every calm rule sits under
`prefers-reduced-motion: no-preference`.

- **CSS loops** get `animation-iteration-count: 2`. Rest in the reduced-motion
  pose. Where the base style is not that pose, add a zero-length `forwards`
  animation that starts as the second run ends.
- **Script-paced pulses** count their own runs. `lib/status-pulse.ts` gives
  each dot two dips, and a dot that starts pulsing again gets two more.
- **Epoch-pinned animations** must not pin under Calm motion. A beam pinned to
  the timeline's origin is two sweeps past its start the moment it mounts.
  Re-pin when Calm motion turns off.

[calm-motion-contract.test.ts](../../apps/desktop/src/renderer/src/styles/__tests__/calm-motion-contract.test.ts)
fails until a new infinite animation has a calm rule or a written exemption.

## Copy Rules

PwrAgent UI copy should sound like product UI, not demo narration.

Good:

- `Recents`
- `Needs review`
- `2 linked repos`
- `Blocked on approval`
- `Running in worktree`

Bad:

- `Electron shell is wired`
- `The next units will fill in...`
- `Desktop bridge`
- explanatory scaffold text that talks about implementation progress

Never ship implementation narration in the UI.

## States and Empty States

Every core surface needs explicit states:

- default
- hover
- selected
- active/running
- blocked
- empty
- loading
- error

Empty states should:

- explain what belongs here
- provide one clear next action
- still feel visually designed

They should not read like placeholder dev text.

## Anti-Patterns

Avoid all of the following:

- browser-default buttons
- giant empty dark surfaces
- every section boxed in the same bordered card
- saturated blue-on-black default Electron look
- orange-dominant terminal cosplay
- heavy gradients
- purple accents
- oversized radii
- explanatory placeholder copy
- randomly mixed font styles
- panel-heavy layouts with no row hierarchy

## Implementation Guidance

When styling the app:

- centralize tokens in CSS variables before scaling the interface
- define typography, color, spacing, border, and focus tokens first
- build the sidebar row component early; many later surfaces will depend on it
- prefer reusable shell primitives over one-off page styling

Recommended early primitives:

- `AppShell`
- `SidebarSection`
- `ThreadRow`
- `StatusBadge`
- `Panel`
- `SegmentedControl`

## Design Acceptance Criteria

A UI pass is on track when:

- the app no longer looks like a scaffold
- the sidebar reads as a working queue, not two stacked boxes
- the main area has structure even in empty states
- the color system feels restrained and intentional
- typography does most of the hierarchy work
- a screenshot looks like a product with a point of view

## Near-Term Priority

Before building deeper product surfaces, the next design pass should establish:

1. shell tokens
2. sidebar section structure
3. thread row design
4. button and badge system
5. one intentional empty state for the main panel

That should become the visual foundation for Units 2 through 4.
