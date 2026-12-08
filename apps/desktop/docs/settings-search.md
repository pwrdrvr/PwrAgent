# Settings search

The search field under Exit Settings finds a page, a card or a single
setting, opens its page, and brings the setting into view: its card opens if
it was collapsed, it scrolls under the card's pinned header, its control takes
focus, and it is outlined for a moment (the same outline as a revealed
connection row on Plugins & MCPs).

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
  a bare `focus` every agent's page.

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

## Props a field can add

Both are read from the source by the generator; nothing reads them at
runtime.

- `searchKeywords={["dark mode", "light mode"]}`: words that find the setting
  besides its label, its card and page, and its `sub` and `help` text.
- `searchRequires="linear-connection"`: something that has to exist before
  the setting shows. `settingsSearchRequirements` in `SettingsScreen.tsx`
  decides whether it holds and where to fix it. While it does not, the result
  says so ("Connect Linear first") and opens that place instead. A
  `searchRequires` on a card applies to every setting in it. Add a new
  requirement to `SettingsSearchRequirement` and to that function together.

## Keyboard and accessibility

⌘F / Ctrl+F (the Find chord, through `App`'s single `useFindHotkeys` owner)
and `/` outside a text field focus the search. The field is an ARIA combobox
over a `listbox`: focus stays in the field, the arrows move
`aria-activedescendant`, Enter opens the active result, and Escape clears the
query. The results take the section list's place in its lane, so the lane is
their fixed box and the field never moves (`renderer-layout/settings-nav.spec.ts`).
The lane and its options are `tabIndex={-1}`, as `Select`'s list is: never Tab
stops, since the field's arrows reach and scroll to every option.
`e2e/a11y.spec.ts` audits the results and a revealed setting.
