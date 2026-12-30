# App Update Banner

Moved from [apps/desktop/src/renderer/src/features/update/AGENTS.md](../src/renderer/src/features/update/AGENTS.md),
which keeps a summary and says when to read this document. Relative links
were updated for this location.

## Two channels, and they are not redundant

`AppUpdateBanner` subscribes to both `onAppUpdateStatus` and
`onAppUpdateCheckResult`, and collapsing them into one breaks the feature:

- **`app:update-status-event`** carries *what the updater is doing* —
  checking, available, downloading (with percent and bytes), downloaded,
  canceled, error. Every check moves it, including the hourly background ones.
- **`app:update-check-result-event`** is emitted from exactly one trigger —
  `checkForAppUpdatesNow("menu")`, i.e. Check for Updates… in the menu bar
  (the PwrAgent menu on macOS, Help elsewhere). It is the
  only thing that distinguishes "the operator is waiting for this answer" from
  "the hour hand looked again". Settings → Updates deliberately does
  not emit it: that surface reports its `manual` result inline beside the
  button, and a card repeating the answer next to it would say the same thing
  twice. Neither does the app-management agent tool, which answers the agent
  that called it.

So the live progress card is gated on having seen a `checking` tick on the
*result* channel, and is then driven by the *status* channel. A background
download must raise nothing: the operator did not ask. When it finishes, its
offer goes to [the Updates tray](#the-updates-tray), not to a card.

## The Updates tray

Every update nobody asked for is a row in one tray at the sidebar's foot
([UpdatesTray.tsx](../src/renderer/src/features/update/UpdatesTray.tsx)):
PwrAgent, Codex, Grok and Antigravity, always in that order. Its run and its
result show in the same row. The notice stack is for things that need an
answer now, such as an approval. Offers used to share its pager, so an
approval could be page 1 behind a Grok release on page 2.

With the sidebar hidden, `UpdatesButton` beside the bell lists the same rows.
A federation viewer window shows neither, because updates act on this
machine.

**One store, many producers.** `AppUpdateBanner`, `CodexUpdateSource`,
`GrokUpdateSource` and `AntigravityUpdateSource` each publish at most one typed
`UpdateItem` to [updates-store.ts](../src/renderer/src/features/update/updates-store.ts).
The store lives outside React, so a download's progress re-renders the tray and
not `App`. Codex has two things to say, a newer release and a version too old
for the newest models, and `buildCodexUpdateItem` makes them one row with one
action.

**Exactly one surface owns PwrAgent's offer.** A menu check gives it to the
card, where the operator is watching (`cardOwnsOffer`). The card keeps it until
Dismiss, Restart, or a background check replaces the release. Every other offer
is the tray's. Dismissal is shared, so putting one away never makes the other
ask.

**Rows hold still.** While the pointer is on the rows, or visible keyboard focus
is in them, nothing in the background adds, removes or reorders one. A gone
offer's row stays with its action off. Use `:focus-visible`, not focus: the
focus a click leaves behind would freeze the tray. React sends no blur for a
control its own commit removes, so `useUpdatesHold` also checks after each
commit that focus is still inside. If focus fell to `<body>`, it moves to the
row, the summary or the popover.

**A failure is never left below the fold.** The rows scroll at 320px or 40vh.
The store names the row to `reveal`: one the operator just started, or a new
failure, once the rows are released. A list that opens with a failure opens at
it, and an edge fades while rows continue past it.

**The last column is the way out.** It holds Dismiss, Cancel, or nothing, in
every state, for the reason the card's action row ends with Dismiss. Rows open
above the summary, so the control just clicked does not move.

**Update all** runs only offers whose own button says Update. Restart, Install,
Check, Copy and Try again each do something its label does not say.

**The stack makes room, but not under the operator's pointer.** Its lowest card
sits 8px above the tray (`useToastStackLift`). That lift changes only while the
stack is empty, or for something the operator did: they used the tray, or
brought it back by closing Settings or showing the sidebar. A producer
publishes a run after the click, so the store remembers which rows the operator
`press`ed. An offer that arrives beside
an approval may sit under it until it closes.

**One announcer.** `UpdatesAnnouncer` mounts with the producers, because the tray can
be hidden or covered. It says each arrival, success and failure once, and never
a phase or a percentage.

`updates-store.property.test.ts` models the row rules, and
`renderer-layout/updates-tray.spec.ts` measures the geometry.

## `available` is the middle of the work here, not the end of it

This is where PwrAgent differs from PwrGit, which this feature was ported
from. PwrGit's menu check `await`s the whole `downloadPromise` and returns
`downloaded`. PwrAgent's `runAppUpdateCheck` returns as soon as
`autoUpdater.checkForUpdates()` resolves — at `available` — and lets the
updater's own `download-progress` / `update-downloaded` / `update-cancelled`
events carry the rest.

So `available` arriving on the *result* channel is not an outcome. The card
stays up and the status channel carries the download to its end;
`isUpdateCheckInProgress` is what both sides agree on. Treating it as an
outcome would take the card down for the entire download it just started,
which is the bug this feature exists to fix.

It also means the *status* channel is where a watched download finishes,
fails, or stops — `settle()` is reachable from both subscriptions for that
reason. Do not move the hand-off to the result channel alone.

## In-flight gets a progress track; finished gets the countdown

`AppNoticeToast` auto-dismisses a transient notice after 9s and paints
`.app-notice-toast__timer` draining toward it. That is right for a notice that
has finished talking and wrong for work still running — a real download is
minutes.

So: while a check the operator asked for is working, this component renders
its own card (progress track, byte meter, Cancel) outside the notice stack,
with no countdown. Only when the check settles does the outcome go to the
stack, through `showNotice`, where the countdown is correct. Don't move the
in-flight card into a notice.

## One card layout for checking, downloading, and ready

The live card and the offer card are one layout. Every phase is the full
stack width. The rows run eyebrow and message, then the track, then the
meter, then the action row. Nothing sits beside the track. In
v1.1.0-beta.3 the live card put Cancel and Release notes in a column beside
the content, whose 236px `min-width` then overflowed under Cancel. The card
was also 266px, 420px and 303px wide across one check.

The live card's height holds steady too. Its progress is the shared
`ProgressStrip` (`src/renderer/src/components/ProgressStrip.tsx`), the
same strip the managed builds' downloads use: state line with the version
as its tag, a status line holding the message or the byte meter, the
track, and a Check, Download, Restart step rail. The status line holds
every line the card can show from `checking` on, and `checking` holds the
action row's space with a hidden, disabled Cancel. Before, the card grew a
row at `available` and another at the first byte report, and each one
lifted the card's top. The byte meter is `formatDownloadMeter`
(`src/renderer/src/lib/download-meter.ts`), shared with every download.

In the action row, `Release notes` leads, the buttons trail, and **the
dismissing button is last**: Cancel on the live card, Dismiss on the offer,
with Restart before it. That last slot is a safety rule, not a style
choice. The stack is bottom-anchored, so both cards' rows cover the same
pixels. A download can finish between the operator aiming at Cancel and
clicking. Whatever replaces Cancel under the pointer must be Dismiss.
Putting Restart there installs the update the click was meant to stop.
`update-check.spec.ts` measures this, and the review is
`Update Banner Phases UX Review` in the PwrAgent Claude Design project.

## Cancel is offered from `available`, so main must be ready by then

`updateProgressCopy` turns Cancel on as soon as the status reaches
`available` — before any bytes have moved. `auto-updater.ts` therefore
registers its `activeDownload` before it calls `autoUpdater.checkForUpdates()`
(which emits `update-available` from inside itself), with an empty `cancel`
slot that electron-updater's token fills in once it exists, and honors a flag
that was already set (`applyPendingUpdateCancel`). Register it any later and
there is a window where the button is on screen and does nothing: the click
marks the renderer `canceling`, main finds no download, and the update
installs anyway.

## A cancel is not an error

`{ status: "canceled" }` is its own status on purpose. `available` would
promise a download that is no longer running, and `error` would put a failure
in front of someone who got exactly what they asked for. electron-updater
agrees: it deliberately does **not** dispatch its `error` event for a
cancellation, and emits `update-cancelled` instead.

The download promise's rejection is byte-identical to a network failure's, so
`auto-updater.ts` remembers that *it* asked (`activeDownload.canceled`) rather
than sniffing the error. Keep that flag the discriminator. That handler is
also the only thing observing `downloadPromise` at all — without it a cancel
would be an unhandled rejection in main.

## A newer release replaces a downloaded one

A downloaded update does not end the check. Main still reads the feed, and
when the selected track has a release newer than the held download, it
downloads that release and moves the Restart offer to it. Before this, someone
who left the app open across two releases restarted into the older one and was
offered the newer one straight away. So the status can move `downloaded` →
`available` → `downloading` → `downloaded` for a higher version. The banner
keys dismissal on the version, so the newer `downloaded` brings back an offer
the operator dismissed for the older one.

What can be installed while that runs depends on the platform. Main owns that
(`supersedingDownload` in
[auto-updater.ts](../src/main/shell/auto-updater.ts)), and the renderer only
follows the status:

- **macOS** shows the newer build as ready only after Squirrel.Mac has staged
  it, because until then `quitAndInstall` still installs the older build. If
  the newer download fails or is canceled, or Squirrel does not stage it
  within five minutes, the older offer comes back.
- **Windows and Linux** drop the older offer when the newer download starts,
  because electron-updater deletes the older installer at that point. A
  failed newer download does not bring it back.

A held switch back (`direction: "downgrade"`) is never replaced this way, and
neither is a held version that does not parse as semver.

## A Linux install waits for the package manager, never on the main process

Native Linux packages install through the system package manager under a
privilege prompt. electron-updater does this with `spawnSync` from a
synchronous `install()`, which froze PwrAgent for the whole password prompt
and install. Its Debian path also ran `dpkg -i`, which fails at once while
Ubuntu's unattended-upgrades holds the dpkg lock (usually just after boot or
resume, when an update has just downloaded). It then ran a second elevated
`apt-get install -f`, which prompted again and did not wait either. The
operator saw "pkexec exited with code 127" and no reason.

[linux-package-updater.ts](../src/main/shell/linux-package-updater.ts) runs
one elevated command asynchronously instead: for a `.deb`, one
`/usr/bin/pkexec /usr/bin/apt-get install` that resolves dependencies and
waits on the lock (`DPkg::Lock::Timeout`). It runs with only `LC_ALL=C`:
polkit supplies its own environment, and the C locale keeps apt's lock-wait
line readable. Before asking for a password, `auto-updater.ts`
waits, cancelably, until
[linux-package-locks.ts](../src/main/shell/linux-package-locks.ts) finds no
holder of the dpkg locks in `/proc/locks`, which needs no privileges. The
quit manager accepts a `beforeQuit` that returns a promise and keeps the quit
decision open until the install settles.

Progress goes out on `app:update-install-progress-event`, not on the status
channel. A window that mounts mid-install reads the current phase from
`app:read-update-install-progress`, and an event newer than that read wins.
The offer's card or tray row shows it whichever surface started the install,
and names the lock holder. While the install waits before the password prompt,
the card's last slot is Cancel, and canceling is not an error. Once
authorization is requested, the root package manager owns the install and
Dismiss returns to that slot, disabled.

The app stays usable during the install, so work can start after the quit
manager found none. When an idle quit's install finishes, the quit manager
decides again without repeating the install: still idle restarts at once, and
new work gets the ordinary confirmation. A confirmed quit decides again too,
when work it did not show started during the install. If the operator keeps
that work, the
package is already on disk. The install answers `canceled` and `installed`,
and the card and Settings show "vX is installed. Restart PwrAgent to finish
updating." as a note, not an error. The next Restart finds the package
installed and skips both the lock wait and the password prompt.

apt can wait on the lock, get it, and then fail for another reason. The
failure says "stayed locked" only when apt's final error is the lock;
otherwise it reports that error. Output lines are scanned only up to 4 KiB, so
a long line arriving in many chunks is not rescanned per chunk.

## The dev fake is the only way to see any of this

Real auto-update runs in packaged production builds only, so
`simulateDevUpdateCheck` walks the whole machine — checking → available → a
ramp of download percents → downloaded — for a check the operator initiated.
It ramps rather than emitting one sample because a meter cannot be judged
against a single frozen percent, and it honors Cancel for the same reason.

Unlike PwrGit's, it is opt-in behind `PWRAGENT_DEV_FAKE_UPDATE=1` rather than
running in any unpackaged build. Settings → Updates is a real diagnostic
surface in `pnpm dev` (release matrix, channel/train selection) that a fake
v420.0.0 would sit on top of, and `checkForAppUpdatesNow("manual")` is
reachable from the app-management agent tool, which would otherwise report a
fabricated update to the user as fact. `PWRAGENT_DEV_FAKE_UPDATE_STEP_MS`
paces it so `e2e/update-check.spec.ts` can click a button that only exists
mid-download.

Because the opt-in is checked inside the `!productionUpdatesEnabled()` branch,
which comes *before* the portable Linux fallback, the fake reaches every
platform. Native DEB, RPM, and pacman builds use the production updater;
portable tar.gz builds answer `skipped`.

## A version this app names, it must also be able to describe

Every update surface prints a version number the operator has never seen and
could not look up from inside the app. Settings → About's **Open changelog**
reads the `CHANGELOG.md` that shipped *inside the running build*, so by
construction it says nothing about the build being offered — a v1.0.6 install
cannot carry v1.1.0's notes. Before this, the four-slot matrix, the
`Update ready: v1.1.0. Restart to install.` line, the banner's cards and the
settled-check notice all named a version with no way out to what is in it.

So: **any surface that renders a version renders a
[`ReleaseNotesLink`](../src/renderer/src/features/update/ReleaseNotesLink.tsx) beside it**, and the URL comes
from `releaseNotesUrl` in
[packages/shared/src/release-notes.ts](../../../packages/shared/src/release-notes.ts)
— never composed at the call site.

| Surface | Control |
|---|---|
| Settings → Updates, all four slot tiles | `Release notes` under each tile |
| Settings → Updates, the status line and `Downloaded version:` | `Release notes` inline, scoped to the version that line names |
| Banner live card (`available` / `downloading`) | `Release notes` leading the action row, Cancel trailing |
| Banner offer card (`downloaded`) | `Release notes` leading the action row, Restart then Dismiss trailing |
| Updates tray, PwrAgent row | `Release notes` in the fact line, or leading the action row under a strip. Restart then Dismiss trailing |
| Settled-check notice (`no-update` / `canceled`) | `Release notes` as a notice action |
| Settings → About, Build → Version | `Release notes` beside the version |
| Settings → About, Changelog | `Open release notes` beside `Open changelog` |

Five things about that are load-bearing:

- **The URL is DERIVED from the version, not read from the feed.**
  `AppUpdateReleaseInfo.url` carries GitHub's `html_url` for the four
  published slots, but the STATUS surfaces have no feed record at all —
  `AppUpdateStatus` carries a bare version through every transition,
  including the ones electron-updater raises, which never saw
  `readAppUpdateReleaseVersions`' GitHub read. One composer that takes a
  version is the only thing all eight surfaces can share. Deriving is exact
  because the release tag is `v` + the version, which `auto-updater.ts`
  already assumes when it strips that `v` off `tag_name`.
- **No URL means no control.** `releaseNotesUrl` answers `undefined` for
  anything that is not semver-shaped — the `"unknown"` an updater answer
  without `updateInfo` produces, the slot matrix's `Loading…` and
  `Unavailable` headlines — and `ReleaseNotesLink` renders `null` for it.
  A link onto a 404 is worse than none. What it deliberately does NOT catch
  is a semver-shaped version that was never tagged; catching that would mean
  asking GitHub per surface, which is the feed read the first point rejects.
- **It is a `<button>`, never an `<a href>`.** PwrAgent is not PwrSnap here:
  `applyWindowSecurityHardening` installs both a `will-navigate` block and a
  `setWindowOpenHandler`, so an anchor would be safe. The button is chosen
  for what it is — an action that hands a URL to the OS, which is what every
  other renderer-side external open in this app already does — and for not
  depending on that guard to be correct. Settings → About's two
  `<a target="_blank">` rows do; don't add more. Pinned by
  `ReleaseNotesLink.test.tsx`.
- **Settings → Updates hangs it OUTSIDE the tile.** The slot tile is a
  `role="radio"`, and an interactive element nested in one is neither valid
  HTML nor reachable by this matrix's roving tabindex — hence
  `.settings-release-slots__cell` wrapping the two. All four slots get a
  link, not just the selected one: picking a slot rewrites which build
  PwrAgent installs, so reading the notes has to be possible without picking.
- **The notice is the one surface that does not render the component.**
  `AppNoticeToastNotice.actions` owns its own button markup, so the outcome
  notice carries the link as an action and shares `openReleaseNotes` instead.
  Adding a second way to open a release page is what that export exists to
  prevent.

Two surfaces deliberately carry NO link: the `checking` card, which has no
version yet, and the `skipped` / `error` outcomes, which name none.

The renderer half and the main half are pinned separately, because they live
in different packages and could drift:
`apps/desktop/src/main/__tests__/window-external-open-release-notes.test.ts`
runs the **real** `applyWindowSecurityHardening` over composed URLs — with a
positive control, so the passing cases cannot pass against a guard that opens
anything — rather than re-stating its rule.
