# Desktop and Outpost npm release contract

The desktop and the public npm **`pwragent`** Outpost CLI ship on one release
train. `apps/desktop/package.json` is the version authority.
`packages/pwragent/package.json` must have that **exact** version, including the
prerelease suffix. One protected `v<VERSION>` tag identifies the source commit
for both. `.github/workflows/release.yml` validates, packages and publishes both;
there is no CLI tag, separate version bump or CLI publish dispatch.
`publish-headless.yml` only validates PRs and ordinary branch pushes.

This replaces the former independent `0.1.0-alpha.1` / `pwragent-v*` policy.
The npm `0.0.0` placeholder is not a usable Outpost release. Synchronizing the
checked-in package with the desktop version does not publish it or backfill old
desktop tags. The first new desktop tag containing this implementation starts
the paired train. Shared/private workspace packages keep their own versions.

## Operator migration checklist — before the first paired tag

These are operator-only account/repository changes. Implementation and PR
validation do not authorize performing them. Pause release tagging until the
checklist is complete; missing prerequisites intentionally fail the release
before desktop builds/signing begin.

1. Confirm npm account **`huntharo`** owns the existing public `pwragent`
   package. Inspect public metadata with
   `npm view pwragent name dist-tags maintainers repository --json --registry=https://registry.npmjs.org`.
   Resolve any ownership conflict through npm; do not rename the package or
   bypass the ownership guard.
2. Keep the existing **`npm-pwragent`** GitHub Environment and required reviewer
   (currently `huntharo`), with **administrator bypass disabled**. Replace its
   former `main` branch-only deployment policy with exactly **one tag rule
   `v*`**, and no branch rules. The workflow checks those settings without
   editing them. Confirm the reviewer can approve a desktop-tag deployment.
   The former `main` rule cannot authorize a tag-triggered job.
3. Confirm protection/rulesets cover desktop **`v*` tags** against unauthorized
   creation, deletion and replacement. Preserve authorized maintainer exceptions
   and desktop signing protections; do not broaden bypass actors. The workflow
   requires `GITHUB_REF_PROTECTED=true` and rejects tags outside `main` or the
   matching `releases/<major>.<minor>` history. The old `pwragent-v*` rule alone
   does not protect the shared release tags.
4. As npm owner, configure a trusted publisher for organization **`pwrdrvr`**,
   repository **`PwrAgent`**, workflow filename **`release.yml`**, environment
   **`npm-pwragent`**, allowing direct **`npm publish`** and **Allow npm dist-tag**
   (`manageDistTags`). Direct publish submits the tested version, and the
   separate tag permission lets that job advance a lagging public `next`.
   The old `publish-headless.yml` trust does not authorize the
   new workflow. Follow npm's current UI for replacing/adding trust, verify near
   first use, and retire the obsolete publisher once the validation-only workflow
   is merged. Keep this OIDC setup free of a token fallback.
   npm's [trusted publisher documentation](https://docs.npmjs.com/trusted-publishers/)
   defines identity fields and supported hosted runners. Public registry
   metadata cannot verify the owner's private trust configuration; configuration
   can be accepted by npm's UI and still fail at publish time.
5. **Only after owner verification**, set repository Actions variable
   **`OUTPOST_NPM_RELEASE_READY=release.yml/npm-pwragent`**. This records the
   operator's migration acknowledgement, not proof of a successful npm login.
   Missing/incorrect values fail with the checklist link. Do not set it merely
   to bypass preflight. A later npm authentication error is an incomplete release.
6. Land the implementation and version metadata, confirm normal PR checks pass,
   then create the next authorized desktop release tag. Do not move/reuse a
   historical desktop tag to adopt this workflow. No new CLI tag or manual CLI
   dispatch is needed. Keep Apple/Windows environment approvals unchanged.

If code lands before configuration, future releases stop in `release-preflight`
and produce no new desktop assets. Complete the checklist and rerun the same
release run. If configuration is staged first, the new npm identity remains
unused until code is merged and a new protected desktop tag is released.
Existing historical tags still contain their historical workflows; do not use
them to claim that the paired train was exercised.

## Version preparation and npm channels

Use the [desktop release runbook](desktop-release-runbook.md) and release skill:

```sh
pnpm release:prepare 1.4.0-alpha.1
# Add the matching CHANGELOG.md heading, then:
RELEASE_TAG=v1.4.0-alpha.1 pnpm release:check
```

`release:prepare` updates only desktop/Outpost versions and Outpost's
`publishConfig.tag`, preserving adjacent formatting. With no argument it copies
the current desktop version into Outpost. Review and commit both packages and
the changelog together. The lockfile records dependency specifiers/resolutions,
not these workspace package versions; no lockfile change is required unless
dependencies change. `release:check`, CLI validation and tarball validation
reject version/channel drift. No build silently rewrites release versions.

| Desktop version | npm channel |
| --- | --- |
| `X.Y.Z` | `latest` |
| `X.Y.Z-alpha.N`, `-beta.N`, `-prerelease.N`, `-rc.N` | `next` |
| Older maintenance train `releases/X.Y`, when a newer train owns a global channel | `release-X.Y` or `release-X.Y-next` |

Every new version must advance its selected npm channel. Maintenance routing
requires validated ancestry on its matching maintenance branch and never moves
global `latest`/`next` backwards. A rollback within the same train fails closed.
Install an exact version when matching a desktop release, especially on a
maintenance train. The npm stable channel advances for a suffix-free tag during
the shared workflow; GitHub still initially marks every desktop release as
Pre-release. Later GitHub promotion controls desktop/Homebrew/Winget feeds and
does not perform a second npm publish. Review that timing before authorizing a
suffix-free tag. Use `-prerelease.N` when stable npm consumers must not advance.

### Public `next` after a stable release

The desired public `next` floor is the version pointed to by public `latest`.
Advance `next` to that version only when `latest` has strictly greater SemVer
precedence. An equal-precedence `next` or a newer one, including a prerelease of
a higher base version, needs no change. Maintenance tags are independent.

After submitting and retaining the attempt receipt, the protected `npm-pwragent`
job checks the public dist-tags endpoint while it still holds the shared npm
publication concurrency group. It requires a response that bypassed the public
edge cache and requires `latest` to reach at least the version from the receipt.
Once visible, it compares the two current tags and advances an older `next`
to the version public `latest` points to, including if a newer stable release
is already visible on a retry. It then independently reads the tags to confirm
the result. Prerelease, per-train maintenance and uncertain submissions do not
write `next`.

If `latest` still trails, the protected job leaves `next` untouched and exits
immediately. It stays red so that rerunning failed jobs includes the protected
writer. The summary shows the publication status and suggests checking again
in 20 minutes or at the receipt's cache deadline, whichever is later. This is
guidance for an off-runner check. No retry is scheduled and there is no npm
visibility guarantee. Check `npm dist-tag ls pwragent --registry https://registry.npmjs.org`
before retrying. Once `latest` reaches the accepted version or higher, rerun
failed jobs on the original run with the retained attempt and normal approval.
The writer rechecks both tags under the same queue and never republishes
accepted bytes. After a tag write it checks immediately and once more after
15 seconds if needed. Unconfirmed changes block completion.

npm's **Allow npm dist-tag** permission is disabled by default and covers all
tags on the package. The protected job selects a Node 24 build that bundles
npm with [OIDC dist-tag support](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing).
Because the CLI has no conditional tag write, send package publication and
automated tag writes through the same queue. Coordinate any manual npm changes
outside that queue with the release operator so they cannot race CI.

If a tag write is unconfirmed or lacks permission, retry the failed job after
addressing the cause. The original npm attempt is retained before the tag step.
The retry checks current tags and never republishes on the strength of a tag
failure. The independent completion job retains the `nextChannelDrift` field
as an observation of the public packument and cannot write to npm.

Live backfill requires separate npm maintainer authorization. Coordinate a
window with all package publishers and tag writers, confirm current `latest`
and `next` directly with npm before making any change, and verify the result
from npm afterward. Defer the update if the reads disagree, may still reflect
an in-flight publication, or another writer can race it. A retained receipt
or old release version is insufficient evidence for the target. A backfill
changes only `next` on an existing published version and keeps the existing
tarball and provenance. A historical tag cannot acquire this workflow change.

## Execution and security boundaries

1. **Preflight**, without npm credentials or OIDC permission, requires the
   upstream repository, a protected desktop tag, event SHA = checkout SHA = tag
   commit, matching package versions, approved release-branch ancestry and the
   operator prerequisites. Only protected tag pushes start this workflow. Resume
   a release by rerunning failed jobs on the original run. Historical release
   commits can be retried after a branch advances. Every desktop source
   checkout uses the event SHA.
2. **Outpost validation**, on GitHub-hosted Ubuntu with Node **24**, runs
   the mocked CLI/release tests and package checks before desktop setup. Build
   dependencies install from the frozen lockfile without lifecycle scripts.
   The package requires Node **>=24.0.0**. Release checks require the exact
   reviewed Node host runtime dependency set (`better-sqlite3`, `node-pty`,
   `@napi-rs/canvas`, `electron-log`, `pdfjs-dist`) and MIT metadata. The packed
   tarball ships the emitted ESM graph, workers, generated notices, the pinned
   Git manifest/notices and the MCP IPC relay source. It has no bundled
   dependencies and no build-host Git or relay binaries. `pack-check.mjs` then
   performs a clean global npm installation of the tarball outside the checkout,
   with an empty npm cache and user config and **lifecycle scripts enabled**.
   npm resolves native SQLite, PTY and canvas packages for the target. The
   installer builds the local relay with the C compiler and stages the
   desktop's pinned, verified Git with curl and tar. The installed startup
   graph, Git, relay, native PTY and mocked Codex/federation flows are exercised
   without credentials or model requests. Desktop notices retain their own
   dependency scope. The exact tarball and `pack.json` are retained for
   **90 days**.
   The validation job exports the SHA-512 integrity and retains it separately
   for the same period. The staged npm manifest contains `pwragentRelease: { tag, commit }` for source verification.
3. Existing **desktop build/test/signing and publication** jobs run with their
   existing environment approvals and permissions. Outpost cannot publish before
   all-platform desktop assets and changelog notes have been published.
4. **Outpost publication** always follows successful desktop publication. It is
   gated by `npm-pwragent` review, uses GitHub-hosted Ubuntu/Node 24, and alone
   receives job-scoped `id-token: write` (`contents: read`). It installs no
   dependencies and rebuilds nothing. It rechecks the remote tag SHA, source,
   independently recorded tarball integrity, packed manifest, public ownership
   and channel state. npm **>=11.5.1**, OIDC and `--provenance --ignore-scripts
   --access public --registry https://registry.npmjs.org` are required. The
   npm publish command disables its automatic fetch retries because a retryable
   response can follow a PUT that was already received. A protected tag push
   can submit on its first attempt, or on a rerun when GitHub Actions history
   confirms the npm job was skipped on every prior attempt of that run.
5. Submission and verification are separate jobs. Before invoking npm, the
   submission job writes `outpost-publication-attempt` with version, tag, source
   commit, tested integrity, channel and `publish-uncertain`. npm exit zero changes
   that receipt to `accepted`. The separate tag step uses the public dist-tags
   endpoint for a confirmed global `latest` submission. The packument check
   stays in the read-only completion job. npm acceptance alone never completes
   the shared release.
6. After prerequisites, Outpost validation, desktop publication and submission
   or recovery succeed, **Verify desktop and Outpost release completion** reads
   public npm metadata without publish credentials. It uploads
   `outpost-release-receipt` only after integrity, source, owner, SLSA provenance
   marker and channel checks pass. A missing version, provenance or channel
   advancement produces `verification-pending`. The job uploads
   `outpost-release-pending-<run attempt>` and reports the release as incomplete.
   Failed-job reruns resume this job independently of submission.

### Registry visibility and caching

[npm publish](https://docs.npmjs.com/cli/v11/commands/npm-publish/) documents that
name/version pairs cannot be reused, even after unpublish, and submits tarball
SHA-512 integrity. npm's [cache configuration](https://docs.npmjs.com/cli/v11/using-npm/config/#prefer-online)
only promises client staleness checks; neither it nor the
[registry API](https://github.com/npm/registry/blob/main/docs/REGISTRY-API.md)
provides a read-after-write deadline. There is no documented consistency SLA on
which to base a short post-publish poll. Cache-busting or revalidation is not
proof of freshness.

A pre-submit packument read can supply a cache deadline for the first
verification. The existing reads log their phase, observation time, HTTP status
and the public Age, Cache-Control and Retry-After headers when present. Each
completion attempt makes one verification read if the retained deadline is due.
If it is still in the future, the job emits a pending receipt and exits without
occupying a runner until the deadline. If the read still shows pending metadata,
the next check is due after at least 20 more minutes. `Cache-Control` shared/max
age minus `Age` and `Retry-After` can push that deadline later. Reruns restore the
latest retained deadline from the original run. Elapsed time never substitutes
for the actual integrity, source, owner, provenance and channel checks.

## Partial failures and retries

GitHub Releases and npm are independent services. There is **no cross-service
transaction**. Desktop publication comes first so a failed desktop build cannot
publish a usable Outpost version for an absent desktop. The tradeoff is that
desktop assets/notes can be visible while npm is awaiting approval or has failed.
That state is **incomplete**. An accepted npm submission may already have shipped
while public metadata is still stale; the shared release is not yet verified.
Do not promote the desktop release or report shared-release success until the completion job
and npm receipt are successful. A denied approval or authentication failure does
not automatically unpublish/delete either service's artifacts.

- If preflight fails, follow its named migration/source guard error before
  rerunning; do not weaken branch policies, permissions or ownership checks.
- If npm fails (including authentication rejection or an ambiguous network
  response), submission fails and retains its uncertain attempt when possible.
  Acceptance is not inferred from stdout, and no retry is attempted in that job.
- If verification remains pending, the submission job stays successful and the
  shared release stays incomplete. Wait until the receipt's `nextCheckAt`, then
  rerun the **failed jobs of the original release run**. Only the read-only
  completion job runs again, using the retained attempt receipt and tarball.
- When an upstream job fails and GitHub skips npm submission, rerun the failed
  jobs of the original release. After the upstream jobs succeed, the npm job
  checks each prior attempt's job history before making its first submission.
  The usual `npm-pwragent` approval still applies.
- When submission itself failed, a retry restores its attempt receipt from the
  same run and verifies uncertain submissions read-only. A prior npm job that was not
  skipped or an incomplete job history cannot authorize a publish, even if an
  attempt receipt is missing or expired. The verifier must
  find the exact tested version before completion can pass. This also covers an
  occupied version whose original response was lost. Original successful desktop
  jobs, tested tarball and independent integrity output are preserved. Any
  applicable submission environment approval still applies. An accepted or
  matching existing `latest` receipt can resume the protected `next` step
  using current tags without re-submitting the package.
- If a rerun cannot prove that every earlier submission job was skipped and
  read-only recovery cannot find the version, investigate the original run
  and plan a new paired version. A missing receipt or absent package snapshot
  cannot establish that submission never occurred.
- An occupied version is accepted only if registry **SHA-512 integrity**, packed
  source tag/commit metadata and npm's **SLSA provenance marker** match the tested
  release, with a valid channel at or ahead of it. This is an authenticated public
  registry comparison, not independent cryptographic verification of the Sigstore
  bundle. That retry reports `verified-existing` without resubmitting the version.
  The protected `next` step uses current public `latest` at or above the
  receipt's version and changes `next` only when it has lower precedence.
- Different bytes/source, invalid owner/provenance or an unavailable registry
  fail verification. Missing provenance or a lagging channel stays pending and
  blocks completion; missing/expired tested package artifacts also block recovery.
  Inspect the original run and restore its original tested artifact when possible;
  otherwise cut a new **desktop and Outpost** version together. Never overwrite
  an immutable npm version, move the release tag, delete a published version,
  rebuild-and-assume equivalence, change trust or use a token as automatic recovery.
  When package validation reruns, it restores the retained tarball and separate
  `headless-npm-integrity` artifact from the same run and checks the bytes against
  both records. Once desktop publication succeeds, rerun failed jobs only. See
  the [desktop recovery runbook](desktop-release-runbook.md#recovery-proposal-when-assets-were-published-before-a-job-timeout)
  if desktop assets exist but their publication job did not succeed. Same-tag
  runs and all npm publish jobs use
  [queued concurrency](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)
  (`queue: max`, no cancellation), preventing workflow publishes from racing npm
  channel guards. Authorize versions in order: a newer version published first
  makes an older unpublished version fail the channel guard, never roll it back.

After completion compare registry metadata with the receipt and retained pack:

```sh
npm view pwragent@1.4.0-alpha.1 version pwragentRelease dist.integrity dist.attestations --json
npm view pwragent dist-tags --json
```

Verify provenance links and a clean exact-version installation on the target
host, following [the package README](../packages/pwragent/README.md) for Node,
separate Codex authentication, explicit service provisioning and restart/update
behavior. This implementation does not provision an Outpost or authenticate Codex.
