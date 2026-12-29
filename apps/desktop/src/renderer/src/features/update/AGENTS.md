# features/update

- Keep `AppUpdateBanner`'s status and check-result channels separate. Only a
  menu check raises the live card. Background downloads stay silent.
- `available` is in progress. The status channel carries the download to
  completion. Keep `settle()` reachable from both channels.
- Keep the progress card outside the notice stack, without a countdown.
  Only settled outcomes use `showNotice`.
- End the action row with Cancel, or with Restart followed by Dismiss.
- Publish offers, runs and results as `UpdateItem`s to the Updates tray, never
  as notices. `cardOwnsOffer` keeps a menu check's offer on its card only.
- End every tray row with Dismiss, Cancel or nothing. Update all runs only
  `update` actions, never Restart.
- Change rows through `updates-store.ts`, so they hold still under the
  pointer. Background events never move the toast stack.
- In `auto-updater.ts`, register `activeDownload` before `checkForUpdates()`.
  Use `activeDownload.canceled` to report cancellations as `canceled`.
- Render each version with `ReleaseNotesLink` using `releaseNotesUrl`.
- Draw the live card's progress with the shared `ProgressStrip` and the
  byte meter with `formatDownloadMeter`; no second progress layout.
- Draw every tray run as a `ProgressStrip`.
- Enable the dev fake only with `PWRAGENT_DEV_FAKE_UPDATE=1`.

Read [the update banner guide](../../../../../docs/app-update-banner.md) before
changing the banner, the Updates tray, updater status, release-notes links, or
dev fake.
