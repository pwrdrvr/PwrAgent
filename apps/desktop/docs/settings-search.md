# Settings search

The search field under Exit Settings finds a page, a card or a single
setting, opens its page, and brings the setting into view: its card opens if
it was collapsed, it scrolls under the card's pinned header, its control takes
focus, and it is outlined for a moment (the same outline as a revealed
connection row on Plugins & MCPs). A setting whose control is disabled (a
parent switch is off) cannot take focus, so its row takes it instead. Focus
and the scroll wait until an opening card or group is no longer `inert` and
has finished opening, so one scroll lands in place.

A setting a pane renders late (rows that load) has its card revealed after
1.2 s, and takes the reveal over when it appears, for up to 5 s. That
lifecycle is `SettingsRevealController` (`settings-reveal-controller.ts`),
which takes its timers as an argument; `settings-reveal.dst.property.test.ts`
drives it on a virtual clock against an oracle of these promises, under any
order of results, loads and time.

## In the jump palette

⌘K lists Settings matches for a typed query as their own group, last: after
the threads (this instance's and other instances'), and after the projects.
A setting therefore never takes ↵ from a thread the query also finds. The
palette searches the same corpus with the same scoring
(`buildSettingsSearchCorpus` in `settings-search-corpus.ts`), so a result that
waits on a state shows the same reason, but it lists only the results the
query names: every word in the label, keywords or page path
(`settingsSearchNamesItem`). A description is long prose, so a common word
finds some setting there almost every time, and that match would take plain ↵
from the search of message content. It shows the first five and a "Show all N
Settings matches" row, which opens Settings searching for the query, where the
description matches are too. Nothing is listed for an empty query or one
narrowed with `@project`, and the group waits for the thread search to answer,
as trailing projects do, so it never becomes the row ↵ opens before a thread
could. While nothing else is listed it also waits for other instances to
answer; once any row leads, a slow peer delays nothing.
`jump-palette-rows.property.test.ts` states these rules.

Choosing a result opens Settings at its route with a `SettingsOpenRequest`
(`useSettingsRouteRequests`), and `SettingsScreen` issues the reveal once the
route opens, behind the same unsaved-changes prompt as any route change. Each
request has a new id, so choosing the same result twice reveals it twice. The
newest request wins: ⌘K opens over the prompt, so a result on the page already
showing drops a prompt still open for an earlier one, and answering it can no
longer carry the operator to a page they have moved past
(`settings-open-request.property.test.tsx` models this against the prompt).

The sections, categories and nav pages both surfaces need live in
`settings-nav.ts`, which imports no pane. The corpus module holds the
generated index (about 100 kB), so the palette imports it lazily on first open
and the index stays out of the window's first chunk; Settings shares the same
chunk.

## Where the index comes from

Nobody keeps a list of settings. `scripts/settings-search-index.mjs` reads the
settings panes' JSX and writes
`src/renderer/src/features/settings/settings-search-index.generated.ts`:

- every `SettingsField`, `ToggleField`, `SegmentedField` and standalone
  `SettingsSwitch` label, every `SettingsSection` and `SettingsSectionGroup`
  title, and the labels of components that pass their own `label` or `title`
  through to one of those (`SecretField`, `ApplicationSection`);
- the card a field sits in, from the nearest enclosing `SettingsSection`;
- the Settings section, from `SettingsSectionBody`'s `props.section === "…"`
  branches, followed down every component a pane renders;
- the page, in a pane that takes the route's sub as `focus` (AI Providers,
  Messaging): `focus === "telegram"` is Telegram's page, `!focus` the hub, and
  a bare `focus` every agent's page. Inside an agent's page,
  `entry.registryId === "kimi"` (directly or through a local constant) narrows
  it to that agent. Where neither reads, a literal `SettingsSectionStack`
  `paneId` of the form `<section>-<page>` (`models-decision-local`) names the
  page.

Settings inside a dialog (`role="dialog"`, `aria-modal`) are skipped: no route
opens them.

After adding, renaming or moving a setting, run:

```bash
pnpm --filter @pwragent/desktop settings-search:index
```

`settings-search-index.test.ts` rebuilds the index and fails when the
checked-in file is stale, or when the generator reports a problem:

- **A label computed from data** (`label={entry.name}`). Use a literal, or a
  `?:` between two literals, which indexes both. If the name really comes from
  data (an agent, a host, a project), add the component to
  `DATA_NAMED_COMPONENTS` with the reason.
- **A setting no page renders.** Render it from a pane, or add the component
  to `UNSEARCHED_COMPONENTS` with the reason (the environment editor opens
  from a row, not a route).
- **An exemption with nothing left to excuse.** Remove it.

`settings-search-render.test.tsx` then checks the routing against the real
panes. It renders every page the index names with the shared default
snapshot (`test/settings-snapshot.ts`) and looks for each entry there. Settings
that show only in another state (a signed-in connection, a loaded catalog)
are listed in `settings-search-render-baseline.json`. The test fails when an
entry newly fails to render, which is how a wrong page shows up, and when a
baseline line starts rendering. After checking the change is intended,
rewrite the baseline:

```bash
UPDATE_SETTINGS_SEARCH_RENDER_BASELINE=1 pnpm test \
  apps/desktop/src/renderer/src/features/settings/__tests__/settings-search-render.test.tsx
```

A setting that waits on a state should also say so with `searchRequires`.

## Props a field can add

Both are read from the source by the generator; nothing reads them at
runtime.

- `searchKeywords={["dark mode", "light mode"]}`: words that find the setting
  besides its label, its card and page, and its `sub` and `help` text.
- `searchRequires="linear-connection"`: something that has to exist before
  the setting shows. `settingsSearchRequirements` in `settings-search-corpus.ts`
  decides whether it holds and where to fix it. While it does not, the result
  says so ("Connect Linear first") and opens that place instead. A
  `searchRequires` on a card applies to every setting in it. Add a new
  requirement to `SettingsSearchRequirement` and to that function together.

## Keyboard and accessibility

⌘F / Ctrl+F (the Find chord, through `App`'s single `useFindHotkeys` owner)
and `/` outside a text field focus the search. The field is an ARIA combobox
over a `listbox`: focus stays in the field, the arrows move
`aria-activedescendant`, Enter opens the active result, and Escape clears the
query. Keys an input method is composing with are left to it, and the arrows
wrap at either end. Only the first 200 characters of a query are scored. The results take the section list's place in its lane, so the lane is
their fixed box and the field never moves (`renderer-layout/settings-nav.spec.ts`).
The lane and its options are `tabIndex={-1}`, as `Select`'s list is: never Tab
stops, since the field's arrows reach and scroll to every option.
`e2e/a11y.spec.ts` audits the results and a revealed setting.
