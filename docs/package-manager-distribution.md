# Package-manager distribution

Homebrew publication is owned by `pwrdrvr/homebrew-tap`. Winget validation and
submission remain in PwrAgent. Both follow the suffix-free, explicitly promoted
GitHub Stable Latest release; prereleases do not publish either channel.

## Automatic Homebrew publication

The tap's `bump-pwragent.yml` calls its shared `sync.yml`, checks Latest every
15 minutes, and commits the validated cask directly to tap `main`. Routine
releases need no Homebrew PR or merge. PwrAgent's `homebrew.yml` synchronizes on
stable release events, manual dispatch, and a reconciliation schedule.

An optional `HOMEBREW_TAP_DISPATCH_TOKEN` enables immediate dispatch: a
fine-grained PAT scoped to `pwrdrvr/homebrew-tap` with Actions write permission.
Without it, synchronization waits for the tap schedule for up to 35 minutes.
The tap uses its own `GITHUB_TOKEN` for publication. Homebrew does not need
`DISTRIBUTION_TOKEN`, a Winget fork, CLA acceptance, or Microsoft review.

The cask selects arm64 on Apple Silicon. The Intel download is x64 for the
native release pair and Universal for older releases. The tap derives minimum
macOS from the tagged release configuration and preserves `~/.pwragent` on
uninstall. Tap validation uses isolated Intel/Apple Silicon runners for fresh
installation, upgrade from the published version, app identity/version/minimum
OS, architectures, Developer ID, Gatekeeper, stapled notarization, and uninstall.

## CI artifacts and download statistics

CI acquires signed installers and checksum manifests from **Actions build
artifacts**, never published release-download URLs. The shared Python resolver
requires a successful `release.yml` run for the exact stable tag commit and
rejects PRs, forks, preview workflows, failed runs and expired artifacts. Every
member must match the release metadata's SHA-256 and size. ZIP member ambiguity,
unsafe paths, corrupt bytes and moved tags fail explicitly. An assembled release
artifact can supply older Windows bytes when its platform artifact has expired.

Signed platform/assembled artifacts retain for 90 days. Exact byte caches are
independent of validator code, architecture, or current/previous role; restores
are verified again. Missing/expired original artifacts stop validation. Restore
the original build artifact instead of fetching release assets or rebuilding
published installers. Artifact archive acquisition is reused within a job.

Homebrew's actual URL-keyed cache is seeded from verified DMGs. Its CI curl
guard blocks PwrDrvr release-asset URLs/API downloads. The online audit excludes
only `url_https_availability`, which would probe the binary URL; URL identity and
availability of the published asset are checked through release metadata.
Remaining audits, package checksum verification and native checks still run.
WinGet's install-only manifests use loopback URLs serving verified EXEs; submitted
manifests retain production GitHub URLs, hashes, scopes and installer switches.

Already published tap versions make no installer requests, even after cache
expiry or validator changes. Identical successful unpublished validations reuse
trusted success records; changed inputs require fresh coverage using artifact
bytes. Missing caches never authorize release-download fallback.

On Dec 4, 2026 UTC, promoting v1.6.3 while its original run still awaited npm
verification triggered a Winget prepare failure. The installer archives were
already retained, but the run had yet to conclude successfully. Winget stopped
at artifact selection. The original run completed at 21:43 UTC, and the later
tap run used its DMGs and seeded the Homebrew caches.
[Winget prepare](https://github.com/pwrdrvr/PwrAgent/actions/runs/47426335721),
[original build](https://github.com/pwrdrvr/PwrAgent/actions/runs/47199018682),
[tap reconciliation](https://github.com/pwrdrvr/homebrew-tap/actions/runs/47433518008).

## Winget validation and submission

`package-manager-distribution.yml` is scoped to Winget. Preparation audits public
sources, resolves Stable Latest and the previous stable upgrade baseline,
generates manifests and selects native Windows checks. It does not open Homebrew
PRs. Windows coverage validates schema, SHA-256, Authenticode publisher,
unattended user/machine installs, installed executable/version/signature,
previous-stable upgrade and uninstall. Native success is keyed by immutable
assets, generated files, validator code, runner image, architecture and resolved
WinGet client. PR/other-branch success cannot authorize trusted submission.

Configure `WINGET_FORK_REPO` to the existing publisher-owned
`pwrdrvr/winget-pkgs` fork, and `DISTRIBUTION_TOKEN` to a dedicated identity that
can write that fork and open upstream Microsoft PRs. Missing submission
credentials report a named blocker after validation; they do not block Homebrew.
No automatic fork creation, CLA acceptance or upstream merge is performed.
Submission recognizes already published/pending versions and avoids duplicates.

Workflow public reads in `release.yml`, `homebrew.yml`, and
`package-manager-distribution.yml` use the built-in `github.token` directly so
desktop releases and channel reconciliation do not depend on an expiring PAT.
In `release.yml`, the Homebrew/Winget channel comparison is advisory (logging
diagnostics and a warning without blocking desktop publication); strict checks
remain in `package-manager-distribution.yml` and local CLI runs. Authentication,
throttling and incomplete search results are blockers for package-manager
submission, not evidence of package absence. Existing read-token retry budgets
remain unchanged.

## Read-only source audit

Run `pnpm release:channels --audit` to check published source metadata without
requesting release assets, including HEAD requests. The audit confirms public
repository identity and pins each source read/link to a default-branch commit.
It checks literal cask metadata and Winget installer YAML against each channel's
own published stable release: identity, architecture/scope, exact versioned URL,
unique release asset, positive size, and SHA-256 digest. A channel behind Latest
can still have valid source metadata. Same-version source drift is checked too.
Winget preparation and submission inspect only Winget; Homebrew publication
continues independently in the tap.

JSON `status: complete` means the requested metadata checks completed.
`status: blocked` retains findings marked `drift` or `unverifiable`; missing
digests and unsupported/dynamic source layouts cannot pass integrity checks.
`status: incomplete` means an API read, repository identity, or pagination check
failed. Blocked/incomplete CLI checks exit nonzero, and preparation retains
`preflight.json`. Cask parsing supports direct two-space declarations of literal
version/URL and arm/intel maps, plus the `url :url` / `strategy :github_latest`
livecheck block. Conditional/nested declarations, escaped strings and other
Ruby layouts remain unverifiable. URL interpolation applies only to
double-quoted Ruby strings; single-quoted expressions stay literal. Winget
parsing supports literal scalar mappings, including reordered/inherited fields,
and derives each installer's mapping column from its first key. Unrecognized
indentation cannot silently fall back to inherited fields. Neither parser
executes source code or resolves YAML tags.

Add `--discover` to `--audit` for optional name/homepage searches across the tap,
Winget, and official Homebrew cask/core repositories. Only actual package files
with matching product metadata become `discoveries` for ownership review;
documentation matches are ignored. Discoveries do not automatically block a
legitimate beta registration. Searches reject incomplete results, changing
counts, duplicate/missing pages, and results beyond GitHub's 1,000-result cap. Index lag means
even completed searches cannot prove exhaustive registry absence. Canonical
official Homebrew paths are probed directly without relying on search indexing.

Upgrade-baseline selection traverses up to 20 release pages, rejects duplicates,
rechecks the first page after multi-page traversal, and stops explicitly at the
limit. This prevents the first 100 releases from silently excluding a baseline;
it does not change Stable Latest promotion policy. An audit does not establish
downloaded-byte integrity, native install/upgrade success, or client discovery.

## Stable promotion and verification

1. Follow the [promotion preflight](desktop-release-runbook.md#promoting-a-release-to-latest)
   before promoting the authorized stable release. Keep product publication separate from
   package-manager repair. Events emitted by `GITHUB_TOKEN` may not start another
   workflow, so explicitly dispatch `homebrew.yml` if immediate follow-up is
   needed. The tap schedule independently reconciles missed events.
2. Require the tap's successful native validation and publication run. It
   rechecks Stable Latest, release asset identity, tag commit and the previous
   cask blob before writing, then verifies tap main. Publication failures create
   one tracking issue per outage with the failed run.
3. Refresh a clean Homebrew client with `brew update`, then inspect
   `brew info --cask pwrdrvr/tap/pwragent`. Repository publication and refreshed
   client discovery are separate checks. Install/upgrade smoke tests belong on
   isolated clients; never replace an operator's running app or remove profiles.
4. For Winget, inspect the validation/submission run and existing upstream PR.
   Resolve account-owned CLA/draft readiness and Microsoft review/indexing
   blockers, then use `winget source update --name winget` and
   `winget show --id PwrDrvr.PwrAgent --exact --source winget`.

Manual generation with `pnpm release:channels --out .local/distribution/current
--previous-out .local/distribution/previous --tag v<version>` uses the same
artifact-only acquisition. Never report a channel live solely because a PR
opened or a read-only audit passed.

## Official references

- [Homebrew tap maintenance](https://docs.brew.sh/How-to-Create-and-Maintain-a-Tap),
  [Cask Cookbook](https://docs.brew.sh/Cask-Cookbook), and
  [tap trust](https://docs.brew.sh/Tap-Trust).
- [WinGet manifest authoring](https://learn.microsoft.com/en-us/windows/package-manager/package/manifest)
  and [submission requirements](https://learn.microsoft.com/en-us/windows/package-manager/package/repository).
- [GitHub artifact retention](https://docs.github.com/en/actions/tutorials/store-and-share-data)
  and [workflow triggering](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow).
