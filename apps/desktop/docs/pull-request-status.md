# Pull-Request Status

Moved from [apps/desktop/AGENTS.md](../AGENTS.md), which keeps a summary and
says when to read this document. Relative links were updated for this location.

## Shared request budget

Each forge host starts with 120 requests and refills continuously at 40 per
minute (one every 1.5 seconds). A five-PR investigation can use 25 requests
before opening job logs. This leaves room for concurrent threads and polling.
Local exhaustion is distinct from a provider cooldown.

GitHub PR detail and CI JSON reads revalidate cached responses when GitHub
supplies an ETag. Each revalidation reserves a token and counts as a provider
request. A validated 304 returns the token to the bucket that paid for it.
Failed authentication and cancelled dispatch checks also return the token.
Dispatched failures still cost a token. Cache-only status reads skip admission.

## GitHub merge preflight budget

When the operator runs a merge from a PR card or a to-do card, its stack checks
use an owner-local reserve of 20 requests that refills at 20 requests per minute.
When the reserve is empty, the preflight can also spend from the shared PR
request budget. The owner selects this route when it executes the operator's merge.
Polling, automated merge offers and agent forge tools keep using the shared
budget, including agent tool calls that require an approval. Both routes honor
the forge client's provider cooldown and concurrency limit. When all three
slots are active, requests wait in arrival order. A queued request checks
provider availability and cooldown again before spending a token. Each forge
admission queue holds up to 32 waiting requests.

## Pull-Request Status Source of Truth

There are two stores holding PR data, and they answer **different
questions**. Do not treat them as interchangeable:

- **Attachment list** — `ThreadOverlayState.prs` (sqlite `threads`
  overlay JSON, written by `setThreadPullRequests`). Authoritative for
  *which* PRs belong to a thread. The status fields on those rows are a
  cached projection and go stale by design: they are only rewritten when
  the attachment list itself is rewritten (a branch lookup).
- **Status** — the PR status registry in `DesktopAppServerService`
  (`prStatusRegistry`, durable via the `pr_status_cache` table).
  Authoritative for *what state* a PR is in. The background poller
  writes here and here only, then emits `pullRequest/status/updated`.
  It never writes back into the overlay.

For open GitHub PRs, the registry keeps the last confirmed mergeability
while the forge recalculates it for the same head and base refs and commits.
Branch discovery and by-number polling use the same rule. When a poll
confirms the same mergeability for a new base commit, the registry persists
the new baseline. A base-only update publishes a status event for an open
GitHub stack member, whose stack projection uses the exact base commit.

A complete GitHub stack response supplies the bottom-first position of every
member, keyed by repository and PR number. The owner updates existing registry
entries without advancing their freshness. Later observations and newly
attached PRs use the same in-memory index. A missing GraphQL stack field
cannot displace that list. A replacement list can reorder or remove members.
Polling and transcript reads share an in-flight request. Merge preflight
still verifies the live list independently. The cache orders observations by
request start, including the original registration when a tool needs a
readback. A late answer cannot replace a newer observation of the same stack.

Multiple threads can show a PR's position through verified automatic or
explicit attachments. Renames use the canonical repository key. A layer
without a unique repair owner still appears in the full detail collection
even beyond the compact preview. Displaying a position neither attaches
other PRs to the thread nor authorizes an operation on the stack. When this
owner does not monitor the PR, it invalidates the stack view without
broadcasting its local checks or lifecycle over a monitoring peer's status.

**Every path that serves PR chips to a client MUST canonicalize the
overlay rows through the status registry.** The seam is the injected
`ThreadPullRequestCanonicalizer` (`setThreadPullRequestCanonicalizer`,
backed by `canonicalizeStoredPullRequests`, which loads
`pr_status_cache` first so it works before any window has driven a
lookup). Use `canonicalizeNavigationThreadPullRequests` for a navigation
snapshot's threads.

Skipping it is not a cosmetic staleness bug. `collectPrPollTargets`
drops terminal PRs from the rotation, so once a PR merges the background
poller emits no further `pullRequest/status/updated` for it — a client
served an uncanonicalized snapshot shows that PR as open with checks
running until something else happens to refresh it. (An owner-side
branch lookup still republishes terminal PRs via
`thread/pullRequests/updated`, so the row can converge if the *owner*
opens that thread — but nothing the viewer does will fix it.) This is
exactly what federation remote viewers hit: their only snapshot source
is `DesktopMessagingBackendBridge.getNavigationSnapshot`, which did not
canonicalize, while the renderer's local path did.

Canonicalization failures degrade rather than propagate:
`canonicalizeNavigationThreadPullRequests` catches, logs, and serves the
overlay rows, because possibly-stale chips beat a failed snapshot (which
for a viewer means a disconnected window).

Compact navigation rows carry a preview of up to 16 PRs and the full count
when attachments exceed that preview. The preview retains the lead and the
PRs whose readiness determines the two rollup indicators. The shared
membership index carries stored attachments. A status observation can refresh a
page without rebuilding that index. Sidebar reads reuse checkout verification
for the same attachment binding and apply current registry status. A status
update or a new commit on the same PR branch keeps a verified attachment visible.
The owner validates automatic attachments
and applies canonical statuses before calculating the page's preview, attachment
count, and wire bytes. Cursor backing keeps compact row references and observed
previews. The owner reads full attachments only when the page demands them.
Directory index and archive planning reads use membership alone. Federated pins
and watched threads receive owner-validated previews. A continuation keeps the
same row offsets and reuses PR projections it already observed. A fresh read
reuses a cursor generation only if its baseline proves every retained PR
observation within the page work budget. Star Map facets and filtering use
validated PR membership across their inventory. Selected detail and bounded
pages take priority over those inventory checks.

Owner refresh seeds status polling from stored attachments and repository
observations. A PR that already has a repository identity can poll by number
without re-reading its checkout or default refs. The owner resolves an
origin when a primary workspace changes, an attachment lacks repository
identity, or a saved origin cannot identify any live attachment. Terminal
attachments need identity for status ownership too. Inconclusive reads can
retry after the remote cache expires. Branch discovery runs on turn completion,
branch adoption, selection, and in the existing slow rotation. That rotation
considers up to 100 threads with access in the last seven days, runs at most
three per tick, and excludes focused threads. Selection and the owner’s
seen timestamp can put a thread in that pool. A background inventory event
does not count as access.

Settled threads and their filed-away trays contribute no passive checkout
validation, implicit poll targets, or automatic repair demand. Saved PR rows
remain visible, with canonical status when the owner already has it. A PR
attached only to filed-away threads no longer claims local status authority
through those attachments. Active attachments can still own the same PR.
Persisted watches supply their own by-number demand and can wake the thread.
When a tray returns to active navigation, the owner reconciles its current
attachments before restoring ordinary polling and repair eligibility.

Watch creation and Auto-fix delivery check the attached PR against the current
primary checkout. Auto-fix validates candidates in election order before a
repair claim. Sandbox cleanup validates attachment membership before treating
terminal PRs as completion evidence. Forge project rules resolve the checkout
on demand. Stored polling identity supplies status ownership and poll targets.

New assigned workers start with Auto-fix off, even when the desktop default
is on. An isolated worker or a singleton can discover a PR from its checkout
without becoming a repair candidate. Reusing a singleton preserves its own
Auto-fix setting. Check that setting separately on existing workers because
disabling Auto-fix on the caller only removes the caller from the election.

The sidebar's PR disclosure and row menu request the owner's complete list through the paged
selected-detail collection, with one restart on an expired cursor. The owner
canonicalizes the overlay attachments before serving those pages. The
disclosure reconciles status events that arrive while pages are loading.
Individual copy actions can use the preview. Bulk actions wait for the
complete list.

### Which PRs a thread attaches automatically

A thread gets a PR without the operator asking from two sources only:

- **A branch lookup of its own branch and directories.** A default branch
  (`main`, the remote's `HEAD`) looks up nothing, so a thread on it
  attaches nothing automatically (`resolvePrLookupBranches`).
  The lookup uses the upstream's branch name when the branch tracks one.
  A branch with no remote upstream may have been pushed under another
  name, and that branch may be deleted after a merge. When its own name
  finds no PR, the lookup asks the forge for PRs on the tip commit and
  keeps only one whose head *is* the tip. It skips that step when a
  default branch already holds the tip, because the PR that landed the
  commit there belongs to another thread.
- **Its own history.** A PR the thread attached earlier, on another
  branch, stays attached after the checkout moves on.

**A thread never inherits another thread's PRs**, even when both are on
the same branch in the same checkout. The PR lookup registry
(`prLookupRegistry`, durable via `pr_lookup_cache`) is keyed by provider,
branch and directories, not by thread. Every thread on that branch and
checkout reads the same entry. It must therefore hold only what
`detectPullRequestsForThread` returned. Never seed it from a thread's
overlay `prs` or `detachedPrs`. That list is the thread's history.
Seeding it once attached four old merged PRs to every new thread in a
primary checkout on `main`. Detaching them on one thread did not stop the
next thread from getting them.
`app-server-ipc.test.ts` ("never shares one thread's PR history…") holds
this.

### Who owns a PR's status when two instances can see it

A window with no federation target shows local threads and pinned remote
rows together, so the same GitHub PR can appear twice — once monitored
by the local poller, once as a peer's observation. Two monitors writing
the same rows from slightly different points in time reads as the status
flickering. The rule is **local monitoring wins, and a peer only fills a
gap it alone can see**:

- `broadcastAgentEvent` drops a remote-stamped `pullRequest/status/updated`
  before it reaches any non-federation window when
  `registry.isPullRequestLocallyMonitored(prKey)` — the PR is attached to
  a local thread's primary workspace or covered by an eligible secondary
  merge-build wait. The resolver in `DesktopAppServerService` shares the
  poller's eligibility checks. Primary attachments retain authority after
  the PR becomes terminal. An explicitly attached secondary github.com PR
  retains authority through merge and build checks while its explicit
  `merge_build` wait remains active and polling is enabled. This grants
  no primary auto-dispatch eligibility.
- Federation windows always receive the event. The peer is their only
  source of truth, and their renderer-side target filter decides whether
  it belongs to the instance they front.
- When we *do* own the PR, the pinned remote row still updates — local
  `pullRequest/status/updated` matches by `prKey` across every thread in
  the snapshot, so the local observation lands on the remote row too.
  That is why dropping the peer's copy loses nothing.

`thread/pullRequests/updated` is **not** gated: a thread's *attachment
list* is owned by the instance the thread lives on, so a peer is always
authoritative for its own threads' lists. It is instead scoped by origin
in `applyThreadPullRequestsUpdate`, which matches the thread's
`federation.ref.target` against the event's, so a peer's event cannot
rewrite a local thread that happens to share an id. Do not "fix" the
asymmetry by adding this method to the gate — status and attachment
lists have different owners, and a test pins the distinction.

Two deliberate cases where we defer to the peer rather than claim
ownership, both because claiming it would assert a freshness we do not
have:

- **Non-primary attachments without an eligible merge-build wait.**
  Primary ownership follows the thread's *primary* repository. Fork
  contributions match their separate `sourceRepository`; an explicitly attached
  contribution also matches its destination repository. Use the shared
  `pullRequestMatchesRepositoryKey` predicate. Keep `explicitlyAttached` on the
  thread's attachment when applying shared provider status; never copy it into
  the status cache. Their status key still belongs
  to the destination repository. A PR
  attached to a local thread some other way is not polled by us either,
  so the peer's observation is the fresher one.
- **Before the first local snapshot.** `attachedPrsByThreadKey` is
  populated by the local navigation-snapshot path, so until it first
  runs every PR answers "not monitored" and peer observations flow
  through. The local poller corrects any row it owns on its next
  observation.

### Transcript PR fetch trust and status ownership

- Automatic transcript/composer PR reads admit only the exact HTTPS origins
  `github.com` and `gitlab.com` in the main process. A URL in authored text is
  not authorization to send inherited CLI credentials to its host. Never
  replace this origin allowlist with GitLab URL syntax or a hostname prefix.
- Self-hosted references can still display navigation status and use explicit
  attachments. Display-only parsing must not authorize automatic fetching.
- A `ci_run` Continue After wait reads an agent-supplied run URL. It admits
  github.com, gitlab.com, and the exact GitHub Enterprise hosts the operator
  listed in `[git] github_enterprise_hosts` (`parseCiRunUrl`). A CLI login is
  not authorization. Never match that list by pattern, suffix or subdomain.
- The renderer resolves status authority per PR across all navigation rows:
  local primary-workspace attachments win, then peer observations, then other
  local attachments. Use `pullRequestMatchesRepositoryKey` with main's
  `primaryGitRepository` for the local-primary check, including explicit fork
  contributions to that repository.
- Both transcript chips and composer hover cards use `useTranscriptPullRequest`.
  Peer observations suppress local subscription results in every window,
  including pinned peers in the main window. An ownership change must notify
  subscribers even if the visible PR metadata did not change.
- Review and merge offers consume `PrStatusTransition`s and never poll or ask
  the forge. They act only for the one live thread that owns the PR. Read
  [PR review readiness](../../docs/pr-review-readiness.md) before changing
  `PrReviewOfferCoordinator`, its triggers, or its Git work.
- A confirmed in-app merge updates the status registry and emits the merge
  transition on the owning instance. Reads that still report the PR as open
  cannot reopen it. A merge queue entry leaves the PR open until the forge
  reports a merge. Only one eligible thread gets the automatic merge-build
  watch. The thread that confirmed the merge gets first choice. Locked
  threads are ineligible, including when the lock lands during registration.

### Issue and stack chips, and numbers that are not PRs

GitHub numbers issues, PRs and stacks from one sequence per repository. A
transcript link to a github.com issue (`/issues/N`) or stack (`/stack/N`), or
to a gitlab.com issue (`/-/issues/N`, `/-/work_items/N`), renders as a chip
built from the PR chip's face and card (`ForgeReferenceChip`). The owner
serves its state through `TranscriptForgeReferences`, using the same window
interest model and exact-origin allowlist as transcript PRs. It reads each
number once, through the forge client's admission and the shared PR budget.
Visible answers refresh in batches (`REFRESH_BATCH_WINDOW_MS`), and nothing
is persisted.

- One `issueOrPullRequest` query per GitHub repository resolves a batch of
  numbers. NOT_FOUND under a repository that resolved means a stack or
  nothing, and only then does the owner read `GET /repos/…/stacks/N`. A stack
  read also feeds the status poll's stack cache.
- `ForgeNumberKinds` records what each number is. Issues, PRs and stacks are
  final. `not_pull_request` (NOT_FOUND from a PR poll) and `missing` expire
  after 30 minutes, because an unallocated number answers the same way. Agents
  link the next PR before they open it.
- A transcript `/pull/N` link whose number is not a PR leaves the PR poll and
  logs no provider outage. Its windows receive `notPullRequests`, and the chip
  resolves as a forge reference. If the number later turns out to be a PR, the
  link returns to polling.

### Hands-off pull requests

A project's Forge Automation can list hands-off rules: a destination
repository, optionally with a label pattern (`*` matches any text, case is
ignored). A thread in that project leaves a matching PR to its maintainers:
Auto-fix neither schedules nor sends a repair for it, and PwrAgent raises no
Review or Merge card. The rule is read at scheduling, at dispatch, and at turn
admission, so a label that lands while a repair waits cancels the repair, and
removing the label lets the next failing observation repair it. The thread's
automation status tells the agent the PR is hands-off.

Labels cost GraphQL rate-limit points, so the status poll and PR discovery ask
for them (`...PrLabels`) only for repositories that a label rule names
(`hands-off-label-repositories.ts`, kept in step by the Forge Automation
index). A PR whose labels were not read never matches a label rule. A
repository rule needs no labels. GitLab reads merge request labels under the
same rule: the REST detail carries them, and the GraphQL poll adds
`labels(first: 20)` only for those projects, on pages of four merge requests
so the label connection stays inside GitLab's default complexity budget.

The PR card's Changes section (lines added and removed, files, commits)
comes from GitHub's PR fields and from GitLab's `diffStatsSummary` and
`commitCount`. GitLab's REST detail has no line counts, so a merge request
observed through REST (a lone watched MR, an attach, a manual refresh, or a
poll node GraphQL cannot vouch for) reads them with one small GraphQL query,
after its status reads so it never spends their budget. The fetcher keeps
the result per merge request head, so a head costs one stats read however
often it is polled, and alternating poll and REST observations never drop
the section. The counts are all or nothing: GitLab answers null while it
prepares a new head's diff, and the card then shows the head's earlier
answer or no section. A diff still being prepared, as it is just after a
push, is asked again after a minute; a refused read waits ten minutes; a
read that is out of budget is asked again on the next observation. A host
whose schema refuses the fields is marked as having no usable GraphQL, as
the poll does. The property test is
`apps/desktop/src/main/__tests__/gitlab-diff-stats.property.test.ts`.

The sidebar's PR card lists a PR's labels when they were read, marking the
one a rule matched, and its Auto-fix row links to the project's Forge
Automation; so does the composer's Auto-fix menu. Both open the sidebar's
one dialog through `ThreadForgeAutomationProvider`, where the sidebar
publishes its opener (`usePublishForgeAutomationOpener`) for exactly the
projects its own project menu offers the dialog on.

Agents read the gates through `get_thread_status`
(`prAutomation.forgeAutomation`) and propose a rule with an add_todo
`add_forge_hands_off_rule` card; see
[forge agent tools](../../../docs/forge-agent-tools.md#forge-automation-gates).

### Auto-fix off for one pull request

A thread's Auto-fix can be switched off for one of its PRs while it stays on
for the rest: Skip This PR in the Pull requests panel, or the PR's row in the
composer's Auto-fix menu, which lists every PR Auto-fix covers and names a
hands-off one with its rule. The choice is thread-local intent stored on the
attachment row (`PrSummary.autoFixOff`, beside `explicitlyAttached`). Every
path that rebuilds a row from provider status carries both through
`pullRequestAttachmentIntent`, so a lookup or a status poll never clears it;
detaching the PR forgets it.

A switched-off PR leaves the thread's Auto-fix candidacy, so the election
hands it to another thread that holds it, or nobody repairs it; switching it
off cancels this thread's pending repair for it. The request is
`setThreadPrAutoDispatch` with a `prKey`. A peer owner must advertise
`thread_pull_request_auto_fix_v1`: an older one ignores `prKey` and would
toggle the whole thread, so the viewer refuses to send it and offers no
per-PR switch.

### Stack settlement and publishing

The shared gate projects a tracked stack bottom-first. A live layer settles
when its recorded replay base matches the parent tip, its local and PR heads
match, mergeability is known clear, and its repair turns and stack operations
have finished. Pending CI and any other still-running checks keep the gate
closed. Inconclusive status also waits for evidence. A merged layer stops
blocking once its operation finishes. Its immediate child becomes eligible
for sync. A PR closed without a merge requires an explicit stack change.

For a stack known only to GitHub, the reader can verify the PR's reported
base against the matching local head. An upper layer missing the confirmed
tip of its parent needs a restack. Mismatched parent evidence and ancestry
obscured by shallow history keep stacked-layer repairs on hold. After a
retarget, the reported base must match the observed trunk tip and be an
ancestor of the PR head. The reader checks local objects without triggering
a fetch. This proof supplies no local replay boundary for the stack publisher.

PR Auto-fix, review Auto-fix, watches, Continue After CI, and forge offers use
the same gate as the stack projection. The lowest unsettled layer supplies the
reason. A scheduled CI repair marks its own PR, even when several layers
share a thread. The owner and navigation resolve that repair's PR key the
same way, including after a repository rename. A review fix checks the gate
for the PRs it covers, including attachments that appear on its captured
branch and workspace while the review runs. The fix counts as a repair in
progress as soon as the queue admits its turn. This lets a review of
multiple layers wait for lower layers without becoming its own prerequisite.
Each review admission check shares one owner inventory and projects each
checkout scope once. The final admission guard reads fresh evidence. A stale
layer waits for its own new published head before dispatchers use its CI.
Held snapshots spend no repair attempts.
Inferred GitHub chains can hold automation, and adopting the chain gives the
operation engine a catalog and an exact replay boundary.
CI watches and Continue After retain evidence-dependent wakes until immediate
admission is possible. A saved merge-queue removal is reconsidered on a fresh
poll once its stack settles.

The owner advances at most one eligible layer per stack. A push can start CI,
so the next layer waits for the new head's result. A chain of *n* layers
therefore needs at most *n*−1 upper replays and pushes after a bottom fix that
settles without further repair. The stack publisher uses the normal Git
agent-tool policy under **Stack publishing**, which defaults to Ask and
supports repository and agent rules. Project Forge Automation can pause the
background publisher. Approval is bound to the current PR head. Once the
approval card is delivered, a timeout or publish failure suppresses repeat
requests until the evidence changes, such as the local branch tip. An explicit
decline applies to that PR head. Failures before approval delivery can retry
after a short cooldown. A local sync forecast reads the remote trunk tip and
requires that commit to be available locally. The publisher fetches it.

For GitLab, publishing an existing MR above an explicit parent verifies the
two source branches are in the same project and the upper thread owns its
worktree. The local catalog and replay receipt are written before the forge
mutation. If retargeting succeeds and the leased push fails, a retry can reuse
the journalled pre-replay tip. GitLab publication reads the MR back to verify
the pushed head and target. This path uses the existing stack-notice watermark
and preserves the stack's lead assignment.

Sync proves trunk contains the parent's merge commit and excludes the parent's
branch commits from the replay. If the child was already replayed on an earlier
integrated trunk, Git ancestry verifies that boundary. When the child still
descends from an earlier tip of the merged parent, Git verifies its recorded
base against both the child and the merged head. GitHub retargets bases
owned by its Stack API. For an unlinked stack, PwrAgent confirms the child PR's
trunk base before pushing. It leaves base branches in place. Each pushed ref
has an exact lease. A rewrite uses the journalled pre-replay local tip to prove
the observed remote history was already present. The proof and undo receipt
commit with the branch ref, so a failed replay keeps the prior proof and a
later replay can publish directly from the original remote boundary. Any new
remote work or a changed lease stops publication.

A held observation costs zero SQLite commits. Publishing reuses the
stack-notice unread watermark, which commits at most once for the moved
owner. The existing measured watermark cost is 12,360 bytes. At 100 previously
read layers moved per day, that is about 1.24 MB/day of WAL. The Git catalog,
journal and publish receipt live in the clone and do not use SQLite.
