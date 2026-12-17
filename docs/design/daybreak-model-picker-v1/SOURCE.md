# Daybreak model picker design pages: where they came from

This directory holds a frozen copy of two pages from the private PwrAgent Claude
artifact. It lets agents and reviewers without artifact access read the design
and build from it.

## Source

- Artifact: PwrAgent project design, <https://claude.ai/artifact/68U2ooYTemuiKg7KpokyQg>
  (slug `29888ee8-32ac-404f-9a87-04afb074e9b5`, private)
- Version: `1797486500-c8c4`, saved 2026-12-17
- Copied from the artifact's `project/` folder. The files are byte-identical to
  that version.

## What's included

- `Daybreak Model Picker UX Review.html`: the interactive picker prototype. Start
  here. It covers:
  - the rules (section 03, rules 1–9)
  - cases A–D, including the plain picker for accounts without access
  - the refresh, revoke and unknown-access flow (section 07)
  - frames in both themes (section 08)
  - a build map
  - an in-page audit that writes its result to `#audit`
- `Daybreak Toggle UX Review.html`: the composer toggle review. Section 02,
  "Hidden unless this account can use it", draws the hidden states with generic
  Model A–H labels:
  - the closed picker and the expanded menu
  - Other models
  - speed controls
  - the stale-setting sequence
  - a table of what gets sent
- `daybreak-app.css`, `daybreak-review.css`, `daybreak-toggle-app.css`,
  `daybreak-toggle.css`: the stylesheets those pages load by relative path.

The artifact's `compat.json` is type metadata for the artifact viewer and is
left out. The pages load Geist and Geist Mono from Google Fonts. Without a
network connection they fall back to system fonts, but the layout stays the
same.

Open either page directly in a browser. Both are static and have no build step.

## The rule these pages specify

- Show Daybreak only when the account's access is `available` **and** the
  selected model offers a program other than Standard.
- Every other case renders a normal model picker with no hint that Daybreak
  exists. That covers no enrollment, unavailable access, unknown access, and a
  model without support. In those cases nothing about Daybreak appears in text,
  badges, tooltips, aria labels, empty sections or leftover gaps.
- **Sent ⇔ shown.** The program is sent only when its control is visible.
- **Refresh with a definitive negative.** When a refresh comes back unavailable,
  the saved program is deleted in the same write.
- **Refresh with an unknown result.** The saved setting is kept but hidden and
  not sent. Send waits behind "Loading models…".
- Speed and effort controls are unchanged.

## How to update this directory

Edit the pages in the artifact, then copy the changed files from its `project/`
folder over the ones here. Record the new version id above.
