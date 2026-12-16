# PR Artifact chips, paged hover card, and preview shelf: build handoff

- Prototype: [`pr-artifact-presentation-v1.html`](pr-artifact-presentation-v1.html)
  (single file, with Dark/Light, Motion Normal/Calm/Reduce, and window width 650/900/1180/1440 controls) ·
  Claude Design page in the PwrAgent project:
  `https://claude.ai/artifact/68U2ooYTemuiKg7KpokyQg#page-PR-Artifact-Chips-and-Previews-UX-Review`
- Evidence: thread `01a27ce3-6634-7fe0-88cb-a8af6e2d3d4e`, PR `pwrdrvr/PwrAgent#5517`.
  An agent linked `…/pull/5517/artifacts/1` (generic Markdown) and
  `…/pull/5517/artifacts/2` (`embedded_html`). `parsePullRequestUrl` matches
  `/pull/<N>` and ignores the rest of the path, so `ThreadMarkdown.tsx` drew all
  three links as the same `● pwrdrvr/PwrAgent#5517` PR chip. The author's
  words disappeared, and so did the difference between the two artifacts.
- Branch: `feat/pr-artifact-chips-and-previews`. This is a design-only handoff:
  it changes no production code.

Hard constraints (from `apps/desktop/AGENTS.md` and
`packages/shared/src/contracts/pull-request-artifacts.ts`):

1. Never render an artifact body in the renderer: no iframe, no `srcdoc`, no
   HTML injection, no Markdown preview. Every artifact opens in the system
   browser through a validated HTTPS URL (`sanitizePullRequestArtifactUrl`, then
   main-process allowlist validation as for every external link).
2. Data comes only from the existing `listPullRequestArtifacts` IPC
   (`PULL_REQUEST_ARTIFACTS_LIST_CHANNEL`, `commitOid: "all"`), whose response
   never carries `body`. Use the main-side ETag/`304` cache. Add no background
   polling, no new IPC channel, and no SQLite writes.
3. Dark and light themes at 650–1440px windows, WCAG 2.2 AA (with 2.5.3 Label in
   Name and 2.5.8 Target Size), Reduce Motion and Calm motion.

---

## 1. Link classification

Add `parsePullRequestArtifactUrl(href)` to
`packages/shared/src/contracts/pull-request-artifacts.ts`, next to
`parseGithubPullRequestArtifactTarget`:

```ts
export type ParsedPullRequestArtifactLink =
  | { kind: "item"; pr: PullRequestArtifactTarget; artifactNumber: number; artifactsTabUrl: string; url: string }
  | { kind: "tab"; pr: PullRequestArtifactTarget; artifactsTabUrl: string; url: string };
```

- Item: `https://<github host>/<org>/<repo>/pull/<N>/artifacts/<K>`, with an
  optional trailing `/`, query, or fragment. `K` is a positive safe integer.
- Tab: `https://<github host>/<org>/<repo>/pull/<N>/artifacts`, with an optional
  trailing `/`, query, or fragment.
- Any other sub-path (`/files`, `/commits`, `/artifacts/1/extra`,
  `/artifacts/0`, `/artifacts/abc`) returns `undefined`. Those links keep
  today's PR chip.
- Use the same host rules as `parseGithubPullRequestArtifactTarget`: GitHub
  only, HTTPS only, no credentials, safe decoded segments. GitLab MRs never
  match.
- `url` is the canonical URL that `githubPullRequestArtifactItemUrl` or
  `githubPullRequestArtifactsUrl` builds. It is never the raw href.
- Identity is case-insensitive on `host/org/repo`. In the evidence thread one
  link used `pwrdrvr/pwragent` and another `pwrdrvr/PwrAgent`. Both must
  resolve to one store entry and one shelf card. The key is
  `lower(host)/lower(org)/lower(repo)#N` plus `/K` for an item.

**Routing order in `ThreadMarkdown.tsx`:** check `parsePullRequestArtifactUrl`
**before** `resolvePullRequestHref` / `PullRequestLinkChip`. An artifact link
must never reach the PR chip path, the forge-reference fallback, or
`PullRequestNumberLinkChip`. A rule-heavy parser needs a property test (see
§10): generate PR URLs with random sub-paths and assert the
item/tab/neither classification against an independent oracle.

---

## 2. Data: one shared, visibility-triggered fetch per PR

Add a renderer store, `usePullRequestArtifactsList(target, interest)`, in
`lib/pull-request-artifacts-store.ts`. It is shared by chips, hover cards, and
the shelf. It does not replace `PullRequestArtifactsSection`'s own state; that
section can adopt the store later.

| Rule | Value |
|---|---|
| Key | Canonical `artifactsTabUrl`, lowercased (§1) |
| Trigger | First time any chip or shelf card for that PR **becomes visible** (the `{ seen, visible }` interest pattern `PullRequestLinkChip` uses). Off-screen messages fetch nothing. |
| Dedupe | One in-flight request per key. Every consumer subscribes to the same promise and result. |
| Reuse | A result stays valid for the life of the window. Opening a hover card on a result older than **60 s** re-requests in the background (the main-side ETag makes it a `304`) and keeps showing the old data meanwhile. |
| Retry | Only on an explicit **Retry** in a card, or on reopening a card after an error. Never on a timer. |
| Scope | In-memory only. Nothing is persisted, so it adds no SQLite write budget. |
| Remote viewer | Federation viewer windows have no local IPC listing (`remoteViewer`). Chips render in the **link-only** state (§3.4) and no shelf renders (§5.1). |

Resolving one item from a list response:

- `K` is in `artifacts`: **ready**.
- `K` is missing and `hasMore === false`: **missing**. The chip falls back to
  the plain authored link (§3.4), and the shelf drops that card.
- `K` is missing and `hasMore === true`: **unknown**. The chip and card stay in
  the loading look with the link-only page 1. Never claim the artifact is gone.
- `ok: false`: map `unauthenticated` to **signed out**, and every other code
  (`rate_limited`, `unavailable`, `failed`, `forbidden`, `provider_disabled`,
  `not_found` for the PR) to **error**.

Freshness needs the PR head. Read `headSha` from the PR status registry
(`useTranscriptPullRequestState`, which the hover card's page 2 needs anyway).
If there is no head yet, show the short SHA without a freshness claim.

---

## 3. Inline PR Artifact chip

New component `PrArtifactLinkChip` in `features/pr-status/`. It renders a
`pr-chip pr-chip--artifact` span through a new `PrArtifactChipFace`, a sibling
of `PrChipFace` in the same `.pr-chip` family. It reuses
`.thread-markdown .pr-chip` selection behavior.

### 3.1 Anatomy (left to right)

| Part | Spec |
|---|---|
| Pill | Inherits `.pr-chip`: 22px tall, 999px radius, 1px `--border-subtle`, `--bg-panel-elevated`, hover/focus `--accent-border` + `--bg-panel-hover`, focus ring 2px `--focus-ring` offset 2px. Override: `gap: 5px; padding: 0 8px 0 7px; font-family: var(--font-sans); font-size: 12px; font-weight: var(--font-weight-medium)`. |
| Mark | In the dot's place. A 12×12 SVG, stroke 2 on a 24-unit viewBox, `color: var(--text-secondary)`. Its shape names the kind (table below). Loading, error, and link-only states use `--status-suspended`. |
| Label | `--font-sans` 12px/normal, `--text-primary`. `max-width: 34ch`, single line, `text-overflow: ellipsis`. It is the only part that shrinks (`min-width: 0; flex-shrink: 1`). |
| Count (tab only, after hydration) | `--font-mono` 11px `--text-muted`, `margin-left: -1px`. The number of artifacts, with `+` when `hasMore`. |
| Parent tag | `#N` in `--font-mono` 11px `--text-muted`, `tabular-nums`. 6px left padding behind a 1px `--border-strong` hairline (`::before`, inset 2px top and bottom), the same rule as `.pr-chip__layers::before`. It never truncates. No `org/repo` prefix: the card, the accessible name, and the shelf carry it. |

| Mark | Meaning | Glyph |
|---|---|---|
| `ArtifactPageIcon` (existing) | `type === "generic"` (Markdown) | page, header bar, two text lines |
| `ArtifactHtmlIcon` (new) | `type === "embedded_html"` | page, header bar, `< >` chevrons (`m10 12.5-2.25 2.25L10 17` / `m14 12.5 2.25 2.25L14 17`) |
| `ArtifactPendingIcon` (new) | type not known yet, error, link-only, or an unrecognized `type` | page outline, `stroke-dasharray="3 2.4"`, header bar only |
| `ArtifactStackIcon` (new) | tab link | two offset pages (`rect x=7 y=7 w=14 h=14 rx=2`, `M7 11.5h14`, `M3.5 16.5V5.5a2 2 0 0 1 2-2h11`) |

Shape carries the format, not color. Both formats use `--text-secondary`, so
the one-accent rule holds.

### 3.2 Label rule (the fix for the evidence bug)

1. **The author wrote words:** the label is the link's text content (Markdown
   emphasis and code flattened to text), **before and after hydration**. It is
   never replaced by the artifact's name. `GitHub created [artifact #1](…)`
   stays `artifact #1`.
2. **The link text is the URL itself** (autolink, bare URL, or text equal to
   the href ignoring a trailing `/`): the label is `name` once ready, and
   `Artifact #K` until then. For the tab it is `Artifacts`.
3. Because of rule 1, hydration changes only the mark (same 12px box), so an
   authored chip never reflows its line. Only a rule 2 chip changes width once,
   as a PR chip does.

### 3.3 Accessible name and roles

- `role="button"`, `tabIndex=0`, `aria-haspopup="menu"`, and
  `aria-describedby` → the card id while the card is up (as `PrChip` does).
- `aria-label` **starts with the full label text** (WCAG 2.5.3; when the label
  is visually truncated, the visible prefix is still contained):
  - item: `{label}, {Markdown|Interactive HTML }artifact {K} on {org}/{repo}#{N}. Opens in browser`
    (the format word appears only once it is known)
  - error or signed out: insert `, details unavailable` before `. Opens in browser`
  - tab: `{label}, artifacts tab, {count} artifacts, on {org}/{repo}#{N}. Opens in browser`.
    When the label is `Artifacts`, start with `Artifacts tab, `. Omit `artifacts tab, `
    when the label already says "artifacts".
- Marks, the hairline, and the count are `aria-hidden`.

### 3.4 States

| State | Mark | Label | Card page 1 |
|---|---|---|---|
| Loading / unknown | pending, `--status-suspended` | rule 1 or `Artifact #K` | skeleton (§4.3) |
| Ready | by type | rule 1 or `name` | full metadata |
| Signed out | pending, gray | unchanged | sign-in notice |
| Error | pending, gray | unchanged | error notice + Retry |
| Link-only (remote viewer) | pending, gray | unchanged | identity + "Details load on the machine that owns this thread." |
| Missing (`hasMore === false`, `K` absent) | — | — | No chip. Render the plain `transcript-message__link` with the authored text, like a PR number that names nothing. |

A stale commit does **not** mark the chip. The card and the shelf state it;
the chip stays calm.

### 3.5 Interactions

| Input | Result |
|---|---|
| Click, Enter, Space | Hide the card, blur, open the artifact (tab: the tab URL) through `openExternalUrl` |
| Hover 350 ms (`TOOLTIP_HOVER_DELAY_MS`) or keyboard focus | Show the card (§4). It uses the inline hover-card bridge (`cardPlacement="inline"`, `interactive: { bridge: true }`), so the pointer can cross the 6px gap. |
| Right-click | The card hides. Menu (built with `useMenuNavigation`): **Open Artifact in Browser · Copy Artifact URL** │ **Open Pull Request #N · Copy Pull Request URL · Open Artifacts Tab**. A tab chip's first group is **Open Artifacts Tab · Copy Artifacts Tab URL**. |
| Drag-select across the chip | Atomic selection (`user-select: all`). Copy writes `[label](url)` for a rule 1 chip and the bare `url` for a rule 2 chip, so pasting into the composer rehydrates the same chip. A mousedown inside the chip refuses the default, as the PR chip does. |
| Hover the chip | Its shelf card (§5) gets `.is-linked` (`--accent-border` + `--bg-panel-hover`). |

---

## 4. Hover card: two pages

One portal card on `document.body`, from `useViewportTooltip`, with the class
`pr-status-card pr-artifact-card`. It keeps `.pr-status-card`'s box: `position:
fixed; z-index: 140; width: 272px; max-width: calc(100vw - 32px); border: 1px
solid var(--border-strong); border-radius: 8px; background: var(--popover-bg);
box-shadow: 0 12px 28px var(--shadow-tint-soft)`. The two changes are
`padding: 0` (pages carry the padding) and `overflow: hidden`.

```
┌ card ───────────────────────────────┐
│ viewport (overflow hidden, height = │
│  active page height)                │
│ ┌ track 200% ───────────────────────┐│
│ │ page 1 (12px 14px 0) │ page 2     ││
│ └───────────────────────────────────┘│
│ pager row (4px 6px 6px)             │
└─────────────────────────────────────┘
```

### 4.1 Page 1: item artifact (always the page a card opens on)

| Row | Spec |
|---|---|
| Header | Left eyebrow `PR ARTIFACT` (10px/600, `0.08em`, uppercase, `--text-muted`, the existing `.pr-status-card__eyebrow`). Right format badge: 18px tall, 0 6px, 1px `--border-strong`, 4px radius, 10px/600 uppercase `0.06em` `--text-secondary`, 11px mark plus `MARKDOWN` or `HTML`. With an unknown `type`, show `type` verbatim. |
| Title | `name`, 13px/600, line-height 1.35, 2-line clamp, `overflow-wrap: anywhere`, 6px top margin (`.pr-status-card__title`) |
| Identity | `{org}/{repo}#{N} · artifact #{K}`, `--font-mono` 11px `--text-secondary`, 3px top margin |
| Metadata section | `.pr-status-card__section`, rows in a 62px key column and a fluid value column, 8px gap, 5px row gap. Keys 11px `--text-muted`; values 12px `--text-secondary`. |
| · Commit | `9f8e7d6` (`--font-mono` 11px `--text-primary`, first 7 chars of `commitOid`) `·` freshness: 6px dot + words. **Current head** (`--status-ok` dot) when `commitOid` starts with `headSha`. **Older commit** (`--status-warning` dot, text `--status-warning-text`) when they differ. **Not tied to a commit** (`--status-suspended` dot, no SHA) when `commitOid` is null or `""`. Head unknown: SHA only. |
| · Created by | `@{creator}`; omit the row when absent |
| · Updated | relative age of `updatedAt ?? createdAt` (`14m ago`). Exact local time in `title`. Omit when both are absent. |
| Stale notice | Only for **Older commit**: `Built from 3c4d5e6. The PR head is now 9f8e7d6.` A box with 1px `--warning-border`, `--warning-surface`, 6px radius, 7px 9px padding, 11.5px `--text-secondary`, SHAs in mono. |
| HTML caption | Only for `embedded_html`: `Interactive page. Opens in your browser; PwrAgent never runs artifact HTML.` 11px `--text-muted`, 8px top margin. |
| Actions | `.pr-status-card__actions` (right-aligned, top hairline, `margin: 10px -6px 0`). **Copy URL** (copy icon) then **Open artifact ↗** (`--text-primary`; the others `--text-secondary`). Buttons have a min height of 24px, `white-space: nowrap`, and the `.pr-status-card__action` hover. |

### 4.2 Page 1: tab link

Eyebrow `PR ARTIFACTS`. Title `{n} artifacts on #{N}` (`{n}+` when `hasMore`;
`No artifacts on #{N} yet` at 0). Identity `{org}/{repo}#{N}`. Then a list of
up to **4** rows: 28px min height, a `14px 1fr auto` grid, the type mark, an
ellipsized name, mono `#K`. Each row is a `<button>` that opens that artifact.
When there are more, add the caption `{rest} more on GitHub`. Actions:
**Copy URL · Open tab ↗**.

### 4.3 Page 1: loading, signed out, error

- Loading/unknown: title `Artifact #K` (or the authored label when it differs),
  identity, then a section with two static 10px skeleton bars (70% and 52%,
  `color-mix(in srgb, var(--text-primary) 8%, transparent)`, 4px radius).
  The section has `role="status"` and `aria-label="Loading artifact details"`.
  **No shimmer:** nothing loops, so nothing needs a Calm rule. Actions stay
  live, because the URL comes from the href and not from the response.
- Signed out: a notice with `role="alert"`, error tint (`--status-error` at 42%
  border and 10% fill): `Sign in to GitHub in Settings → Accounts to see this
  artifact's details.`
- Error: same box: `GitHub didn't answer. Details will load when you open this
  card again.` (`rate_limited`: `GitHub's rate limit was reached. Try again in a
  few minutes.`) A **Retry** action sits on the left of the actions row.

### 4.4 Page 2: parent pull request

Page 2 is the PR chip's own card body. Extract `PrStatusCard`'s content into a
`PrStatusCardBody` that both cards render. That makes title, branch, status
dot and words, diff meter, `PrCardMergeControl`, Watch CI, and Copy URL
identical in both places. Do not restate them. The same `merge`/`watch`
context comes from `useTranscriptPrContext(pr, key)`.
In the 256px usable width the merge row must not wrap: the pill names only the
action (`Merge`), and the method comes from its menu, as in the sidebar card.

### 4.5 Pager row

A `1fr auto 1fr` grid, always the card's last row:

- Left: on page 2, `‹ Artifact` (`‹ Artifacts` for a tab). Hidden (visibility
  only, so nothing shifts) on page 1.
- Center: `role="tablist" aria-label="Card pages"`. Two `role="tab"` buttons,
  each **24×24** (WCAG 2.5.8), showing a 6px dot: an inactive dot is a 1px
  `--text-muted` ring, the active dot is filled `--text-primary`, and hover
  turns the ring `--text-primary`. Names: `Artifact details` (`Artifacts
  list`) and `Pull request #N`. Roving tabindex: only the selected tab is
  tabbable. `aria-controls` points at each page, which has `role="tabpanel"`.
- Right: on page 1, `PR #N ›`. Hidden on page 2.
- Hint buttons: 11px `--text-muted`, 24px min height, hover/focus
  `--accent-soft` + `--text-primary`.

### 4.6 Paging input

| Input | Rule |
|---|---|
| Dot / hint click | Go to that page. A hint click moves focus to the selected dot. |
| `←` `→` | From anywhere inside the card: previous/next page, then focus the selected dot. `Home`/`End` on a dot: first/last. There is no wrap-around. |
| Trackpad | `wheel` with `|deltaX| > |deltaY|`: `preventDefault()` (this also stops Chromium's history swipe), accumulate `deltaX`, and turn **one** page at 40px. Lock until 160ms pass with no wheel events, so a single fling turns one page. Vertical wheel is never claimed. |
| Pointer drag | On the viewport, not starting on a button. It takes over after 6px of horizontal travel that exceeds vertical travel (`touch-action: pan-y`, `setPointerCapture`). The track follows 1:1 and resists past either end at 0.3. On release it commits when travel > 25% of the width or speed > 0.35px/ms; otherwise it springs back. |
| `Esc` | Close the card and return focus to the chip. The chip's focus must **not** reopen it. It stays closed until the next hover, or until focus leaves the chip and comes back. |
| Tab from the chip | Enters the card's first focusable control on the visible page (the card is a body portal, as the PR chip's inline card already is). Leaving the card by focus closes it. |
| Reopen | A card always opens on page 1. The last page is not remembered. |

**Focus rule:** when a page change hides the focused control, focus moves to
the selected dot before the page hides. Without this, focus falls to `<body>`
and the card closes (the prototype hit this bug). The hidden page gets
`aria-hidden="true"` and `visibility: hidden` once the transition ends, so Tab
never lands in it. It is visible only while a drag is in progress.

### 4.7 Motion

| Mode | Page change | Card height |
|---|---|---|
| Normal | `transform` 200ms `cubic-bezier(0.2, 0.7, 0.2, 1)` | `height` 160ms `ease` to the active page |
| Calm motion (`data-motion="calm"`) | Same as Normal. It is a one-shot, operator-started transition, not a loop, so the calm contract does not apply. | Same |
| Reduce Motion (`prefers-reduced-motion: reduce`) | Instant swap (`transition: none`). A drag still follows the finger, because that is direct manipulation, but the release snaps without animating. | Instant |

No loop is added anywhere, so `reduced-motion-contract.test.ts` and
`calm-motion-contract.test.ts` need no new entries.

---

## 5. Preview shelf under assistant messages

### 5.1 When it shows

Show the shelf only when **all** of these hold:

1. The message is an **assistant** message. User, system, and tool output get
   chips only.
2. The message item is **complete**. While text streams, chips render but no
   shelf, so nothing jumps under a reader. The shelf appears once, when the
   item completes.
3. The message links **at least one item artifact**, or a tab whose PR has no
   item link in the same message.
4. The window is not a remote viewer.

A message whose links all resolve **missing** renders no shelf. A shelf with
nothing left after removals unmounts.

### 5.2 What it lists

- One card per **distinct** artifact (case-insensitive key, §1), in order of
  first mention.
- A tab link adds a card **only** when the message links no item of that PR.
  Otherwise the item cards already cover it.
- Inline chips and shelf cards divide the work. The chip keeps the sentence
  readable and names the artifact in place. The shelf adds what the chip
  deliberately leaves out: format, freshness, creator, and age. It is one
  scannable list of everything the message published. Neither repeats the
  other's job.

### 5.3 Layout

- Placed after the message text: `margin-top: 12px`, same left edge as the
  text, inside the 760px transcript column.
- Header line: `PR ARTIFACTS` (10px/600 uppercase `0.08em` `--text-muted`),
  then `{count} · #5517, #5490` (mono 11px, PRs in first-mention order), 6px
  above the grid.
- Grid: `display: grid; gap: 8px; grid-template-columns: repeat(auto-fit,
  minmax(232px, 1fr)); max-width: 760px`. One card: `grid-template-columns:
  minmax(0, 420px)`, so it reads as an attachment, not a banner. This gives 3
  across at 760px, 2 across down to ~480px, and 1 below that. 2 cards share
  the row.
- Cap: at most **3** cards. With 4 or more, the 4th cell is a dashed
  `Show {rest} more` button (`aria-expanded="false"`) that expands the shelf
  in place. Expansion is per message and not persisted.

### 5.4 Card anatomy (one `<button>`, no nested controls)

| Part | Spec |
|---|---|
| Box | 78px min height, `10px 12px` padding, 1px `--border-subtle`, 8px radius, `--bg-panel-elevated`. Grid `36px minmax(0,1fr)`, 10px gap. Hover/focus/`.is-linked`: `--accent-border` + `--bg-panel-hover`. Focus ring 2px `--focus-ring`, offset 2px. |
| Thumb | 36×36, 6px radius, 1px `--border-subtle`, `color-mix(in srgb, var(--text-primary) 4%, var(--bg-panel))`, an 18px type mark in `--text-secondary` (`--status-suspended` while loading or on error). It is a glyph tile, **never** a rendered preview or a screenshot of the body. |
| Top line | Format badge (as in §4.1, without the mark), then mono 11px `--text-muted` `#N`. 16px right padding leaves room for the corner icon. |
| Name | 13px/600, 1 line, ellipsis. Full name in `title`. |
| Meta | 11px `--text-muted`, wraps (2px row gap, 8px column gap): mono SHA (`--text-secondary`), freshness dot + words (as in §4.1), `@creator · 14m ago`. |
| Corner | 12px popout icon at top 10px, right 10px, `--text-muted` at 0.7 opacity; `--text-primary` at 1 on hover/focus. |
| Tab card | Badge `TAB`, name `{n} artifacts`, meta `Latest updated {age}`, stack mark. |

States: **loading** shows the pending mark, the authored label or
`Artifact #K`, one static 60% skeleton bar, and `aria-busy="true"`. **Signed
out** shows `Sign in to GitHub to load details · Open on GitHub`. **Error**
shows `Details unavailable · Open on GitHub`. **Missing** removes the card.
Every state still opens the artifact.

### 5.5 Interaction and accessibility

- Click, Enter, or Space opens the artifact in the browser. Right-click opens
  the §3.5 menu. A card has **no hover card**: it already shows the metadata.
- Accessible name: `{name}, {Markdown|Interactive HTML}, {Current head|Older
  commit|No commit}, by {creator}, updated {age}. Opens in browser`. It starts
  with the visible name (2.5.3).
- The shelf is `role="group"` with `aria-label="Artifacts linked in this
  message"`.
- Linked emphasis: hovering a card gives every chip with the same key
  `.is-linked`, and hovering a chip does the same for its card. It is pointer
  only and adds no announcement.

---

## 6. Copy

| Where | String |
|---|---|
| Chip fallback label | `Artifact #K` · `Artifacts` |
| Card eyebrows | `PR ARTIFACT` · `PR ARTIFACTS` · `PULL REQUEST` |
| Format badges | `MARKDOWN` · `HTML` · `TAB` |
| Freshness | `Current head` · `Older commit` · `Not tied to a commit` (card and shelf meta) / `No commit` (shelf card accessible name) |
| Stale notice | `Built from {sha}. The PR head is now {head}.` |
| HTML caption | `Interactive page. Opens in your browser; PwrAgent never runs artifact HTML.` |
| Actions | `Copy URL` · `Open artifact` · `Open tab` · `Retry` |
| Pager | `PR #N ›` · `‹ Artifact` · `‹ Artifacts` |
| Errors | §4.3 and §5.4 |
| Menu | `Open Artifact in Browser` · `Copy Artifact URL` · `Open Pull Request #N` · `Copy Pull Request URL` · `Open Artifacts Tab` · `Copy Artifacts Tab URL` |

---

## 7. CSS deltas (all in `styles/app.css`, tokens only)

Add no new tokens and no raw colors. New classes: `.pr-chip--artifact`,
`.pr-artifact-chip__label`, `.pr-artifact-chip__ctx`,
`.pr-artifact-chip__count`, `.pr-artifact-card` (padding/overflow override),
`__viewport`, `__track`, `__page`, `__pager`, `__dot`, `__hint`,
`.pr-artifact-format`, `.pr-artifact-fresh` (`--current`, `--stale`),
`.artifact-shelf` (`__head`, `__grid`), and `.artifact-card` (`__thumb`,
`__body`, `__top`, `__name`, `__meta`, `__open`, `--more`). The prototype's
`<style>` block is the measured reference. Its class names differ
(`.pa-card*` = `.pr-artifact-card*`, `.fmt` = `.pr-artifact-format`, `.fresh` =
`.pr-artifact-fresh`).

Contrast: everything uses existing pairs that already pass AA in both themes
(`--text-muted` on `--bg-panel-elevated` is about 5.3:1 dark and light). Stale
text uses `--status-warning-text`, which the light theme floors at 5.0:1.

---

## 8. Edge cases

- **Mixed-case repos** (`pwragent` vs `PwrAgent`): one key, one card (§1).
- **The same artifact linked twice** in a message: two chips, one shelf card.
  Both chips light up from the card.
- **An item from a PR the thread never attached:** fully supported. The
  artifact list is per PR, not per thread. Page 2 shows that PR's card without
  thread merge controls, as `PullRequestLinkChip` already does for unattached
  PRs.
- **A PR that turns out to be an issue or stack number:** list returns
  `not_found` for the PR, so treat it as an error. Never hand an artifact link
  to `ForgeReferenceLinkChip`.
- **GitLab or non-GitHub hosts:** not artifact links (§1). Today's behavior
  stays.
- **Very long names:** chip 34ch ellipsis, card title 2-line clamp, shelf name
  1 line. Full text always in `aria-label` and `title`.
- **Narrow 650px window:** chips wrap with prose as atomic inline boxes, and the
  shelf goes 2-up and then 1-up. The card's `max-width: calc(100vw - 32px)`
  and viewport-edge placement keep it on screen. It flips above the chip when
  there is no room below.
- **Unknown `type` values from GitHub:** pending mark, badge shows the raw type
  uppercased, no HTML caption.
- **Artifact deleted after rendering:** the next list result marks it missing.
  The chip reverts to the authored link and its shelf card is removed.
- **Code spans:** a URL inside inline code or a code block stays text, as all
  links do.
- **Assistant message edited or regenerated:** the shelf derives from the
  current text. It holds no state of its own except Show more.

---

## 9. Files

| File | Change |
|---|---|
| `packages/shared/src/contracts/pull-request-artifacts.ts` | `parsePullRequestArtifactUrl`, `pullRequestArtifactKey` |
| `apps/desktop/src/renderer/src/lib/pull-request-artifacts-store.ts` (new) | shared list store (§2) |
| `features/pr-status/PrArtifactChipFace.tsx`, `PrArtifactLinkChip.tsx` (new) | chip (§3) |
| `features/pr-status/PrArtifactCard.tsx` (new) | paged card (§4). Uses `PrStatusCardBody` extracted from `PrStatusCard.tsx`. |
| `features/thread-detail/ArtifactPreviewShelf.tsx` (new) | shelf (§5) |
| `features/thread-detail/ThreadMarkdown.tsx` | artifact routing before PR routing. Collect the message's artifact links for the shelf. |
| `icons/ArtifactHtmlIcon.tsx`, `ArtifactPendingIcon.tsx`, `ArtifactStackIcon.tsx` (new) | marks |
| `styles/app.css` | §7 |

---

## 10. Verification

- [ ] **Property test** (failing on today's code): for generated GitHub PR URLs
      with random sub-paths, case, query, and fragment, `ThreadMarkdown`
      renders an artifact chip exactly when the independent oracle says
      item/tab, and the chip's label equals the authored text whenever that
      text differs from the href. The evidence thread's three links go in
      as committed examples.
- [ ] Two links to the same artifact with different repo case produce one IPC
      call and one shelf card.
- [ ] Off-screen messages make zero `listPullRequestArtifacts` calls. Scrolling
      one message with 3 links to one PR into view makes exactly one.
- [ ] No timer re-requests the list. Opening a card on a result older than
      60s makes one request.
- [ ] No `iframe`, `srcdoc`, `dangerouslySetInnerHTML`, or `webview` appears in
      any new file (grep in review).
- [ ] Keyboard: focus chip → card opens; `Tab` → first card button; `→` →
      page 2 with focus on the selected dot; `Esc` → card closed, focus on the
      chip, card stays closed.
- [ ] Trackpad: one horizontal fling turns exactly one page. A vertical scroll
      over the card never pages.
- [ ] Reduce Motion: page changes are instant. Calm motion behaves like Normal.
- [ ] axe (`e2e/a11y.spec.ts`, every color theme) passes with a transcript
      fixture holding chips, an open card on both pages, and a 3-card shelf.
      Every target is at least 24×24.
- [ ] Layout invariant (renderer-layout harness, 650/900/1180/1440): chips
      never overflow their line box, the shelf column count matches §5.3, and
      the open card stays inside the viewport.
- [ ] Light and dark screenshots: the evidence message, card page 1 (current,
      stale, HTML, signed out), card page 2, and the 1/2/3+ shelves.
