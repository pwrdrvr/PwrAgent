# PR review readiness

PwrAgent offers to review a thread's pull request, and later to merge it, in
that order. It raises each offer as a to-do card. An agent does not have to
remember to.

## The rule

A pull request head is **reviewed** when a review covers its change. A review
covers two commits: the head it reviewed (`context.headCommit`) and the head
its findings were fixed through (`fixedThroughCommit`). A review of
uncommitted changes also covers the working tree it read
(`context.reviewedTree`). Another head is covered when it carries the **same
change** as any of them.

| Readiness | When | Offer |
| --- | --- | --- |
| `needs_review` | CI is green, no review covers the head, and the latest review has no unsettled findings. | **Review #N** (`start_review`) |
| `coverage_pending` | PwrAgent is still recording the fix commit or checking substantial coverage. | Wait for the result. |
| `status_changed` | A tool's PR snapshot and the polling registry disagree on the head, base or merge gates. | The snapshot cannot authorize an offer. |
| `findings_open` | The newest covering review has unsettled findings. Or no review covers the head while the latest review has unsettled findings: the new commits are its fixes. | None. The review offer is withdrawn. |
| `ready_to_merge` | The newest covering review is settled, and CI is green. | **Merge #N** (`merge_pull_request`) |
| `stack_parent_open` | A lower stack layer is still outstanding, the PR still targets a parent, or GitHub cannot verify stack order. | No new merge offer. |
| `ci_pending`, `ci_failing`, `ci_untested` | CI is running, failing, or skipped every check. | None. |
| `conflicting`, `draft`, `queued`, `no_head` | The PR cannot merge yet, or is already in a merge queue. | None. |
| `closed` | Merged or closed. | Any offer is withdrawn. |

A review counts as settled when its status is `handled` or `dismissed`. An
open review with no structured findings counts as one unsettled finding.
Reviews are matched to the PR by the PR they name. A review that ran before
the PR existed is matched by its branch. Reviews come from every thread
showing the PR, so a review run in a sub-thread counts for its parent. Only
the eight newest reviews are read.

### What does not reset "reviewed"

- **Rebasing onto the target branch, and merging the target branch in.**
  Change identity is `git patch-id --stable` of the head's whole diff
  against its merge base with the target, taken with `-U0`. Both operations
  keep the diff's changed lines. They change only the merge base and line
  numbers, and patch-id ignores line numbers. Without context lines, a target
  edit next to a changed line does not count as a change.
  `git range-diff` and `git cherry` use the same equivalence.
- **Review fixes.** When a review's last finding settles, PwrAgent reads the
  reviewed checkout's HEAD. It does this only on the reviewed branch, or for a
  detached review, from a descendant of the reviewed commit. It records that
  commit as `fixedThroughCommit`, once per settlement: `fixedThroughAt`
  holds the settlement time it was read for. Editing an already settled
  finding is not a settlement, so it never moves the commit. Reopening a
  finding and settling it again does. Commits made while findings were open are
  review fixes. While the latest review has unsettled findings, PwrAgent
  offers nothing for an uncovered head, even if CI turns green before the
  findings settle. Commit and push a fix **before** marking its finding
  `addressed`. A fix committed after settlement is a new change, so PwrAgent
  offers another review.
- **Clean results.** A review that reports no findings settles automatically.
  It covers the change it read. If the checkout advances while the review is
  running, the new commit still has to pass the usual coverage checks. An
  older automatic clean result's fix marker is ignored on read. Editing a
  note on a settled review does not record another fix. An explicit settlement
  after reopening a review still counts.

- **Committing reviewed uncommitted changes.** A review whose target is the
  checkout's uncommitted changes records the tree a commit of everything
  would hold: staged, unstaged, and untracked files that Git does not ignore.
  Claude Code's `/code-review` with no target at all, only a level and flags,
  reads the same changes and records them too. A review of a pull request, a
  branch, or a path does not, and neither does a base-branch review, whose
  `git diff <merge-base>` leaves untracked files out. The tree's change is
  its diff from the merge base of `headCommit`, so the commit that later
  records exactly that work, and any rebase of it, is covered. Any further
  edit is not.

What does reset it is any edit to the change itself, including resolving a
rebase conflict differently, unless substantial coverage (below) accepts the
edit.

### Substantial review coverage

Factory merge readiness and these offers share one evaluator
(`packages/owner-core/src/factory-review-coverage.ts`, run by
`apps/desktop/src/main/factory/factory-review-coverage-runtime.ts`), so the
Factory board and thread PR chips agree. It asks whether the newest handled
review still covers a moved head. A dismissed review never anchors
substantial coverage. In order:

1. **Hard gates fail closed.** No settled review, open findings, an
   unreadable or truncated diff, an always-human or policy-enforcement path
   (instruction files, workflows, `.pwragent/FACTORY.md`, `.pwragent/workflows/`, and the Factory
   policy, landing-risk, and coverage sources), a sensitive change (auth,
   secrets, payments, personal data, migrations), product logic outside the
   files the reviewed patch touched, or more than 600 changed logic lines or
   20 logic files all need a re-review. A Decision Model answer never
   overrides a gate.
2. **Strict mode** (`exact_head`) covers only the reviewed or fixed-through
   commit.
3. **Zero-cost passes** cover the exact head, a tree- or patch-equal rebase,
   and docs-only or tests-only changes. Test setup (`test-setup/`,
   `vitest*.ts`, `playwright*.config.*`) counts as tests. Text under a
   `src/` tree, any `SKILL.md`, and `requirements*.txt` ship as behavior and
   count as logic, never docs.
4. **Otherwise** the configured Decision Model answers
   `FACTORY_REVIEW_COVERAGE_DECISION_V1` from the review, the classified
   post-review files, a bounded interdiff (12,000 characters at most), and
   summaries of at most 12 post-review turns read through the owning
   backend's protocol. Coverage needs `coverage = covered`, a narrative that
   matches the diff, and residual risk at most medium. With no model
   configured, or on an error, the exact-head rule applies.

The delta is each head's PR patch against its own merge base, so a rebase
adds nothing. Only the verdict, its reason code, a reason of at most 280
characters, and the cache key are stored: one row per PR in
`factory_review_coverage_verdicts`, written once per Decision Model verdict
(budget `factory-review-coverage-verdicts`). The cache key covers the review,
fixed-through commit, head, merge base, evaluator version, policy and a
digest of the bounded decision input. A writer's timestamp tells the owner
when to refresh turn summaries. A status check alone does not change the
decision. A request or outcome describing a fix still counts. Concurrent
owners use the first stored answer for the same evidence. For different
evidence, the later evaluation start wins. If two processes start in the same
millisecond, an answer that considered post-review turns outranks one for the
same change without them, whichever finishes first. When a stored decision
outranks an owner's late answer, that owner reads the turn history again
before it answers, without another model call.

The strictest setting wins: Settings → Factory "Require review strictly on
the exact final commit" (`[factory] require_exact_head_review` in the
profile's `config.toml`, default `false`), or the repository's
`.pwragent/FACTORY.md` (`review.coverage: exact_head`) read from the
default branch.

### Known limits

- With `-U0`, moving an identical added line elsewhere in the same file
  keeps the identity.
- A diff over 32 MB, or a commit the checkout does not have, has no identity.
  Its head counts as reviewed only by an exact commit match.
- The target tip is the forge's `baseSha` when the checkout has it.
  Otherwise PwrAgent uses `upstream/<base>`, `origin/<base>`, or the local
  branch. A stale target ref can make a rebased head look new. That causes
  an extra review offer, never an early merge offer.
- A reviewed working tree is stored as unreachable Git objects, which
  `git gc` prunes after its grace period (two weeks by default). After that
  the tree has no identity, and only `headCommit` counts.
- Claude Code's review records its context when it reports findings. Edits
  made during the review, before that report, count as reviewed.
- Reviews recorded before this feature have no `fixedThroughCommit`. Their
  fix commits read as new changes once.

## Offers

Each PR has at most one offer card on its thread, keyed `pr-offer:<prKey>`.
The offer id is stored as the card's dependency id, which is unique:

- A review offer is per **change**: `pr-offer:review:<prKey>:patch:<id>`.
  Rebasing an unreviewed PR does not ask again.
- A merge offer is per **head**: `pr-offer:merge:<prKey>:sha:<sha>`. Each
  head needs its own green CI.

An offer the operator dismisses or runs stays closed. PwrAgent never raises
it again. An offer that PwrAgent withdraws itself can come back. For
example, a finding reopens and settles again at the same head. The withdrawn
card then reopens rather than adding a new one.

A merge offer is withdrawn when the head moves, a review stops covering it,
or the PR conflicts or becomes a draft. A newer review with unsettled
findings withdraws it too, even while CI is running or failing. A merge card whose merge is running
is left alone, and no other offer is raised beside it. The next event
reconciles again. A review offer survives CI runs and
failures, because the change still needs review. A covering review withdraws
it, however that review was started. An accepted review with a snapshot of
the same PR and exact head also suppresses new review offers and withdraws
an open one. PwrAgent reads its owner's live review registry, including
reviews from other threads and each frozen snapshot in a combined review.
A failed or cancelled review releases the hold, so an eligible offer can
return. Coverage and merge eligibility still come from recorded reviews.
Before dispatch the owner reserves each frozen PR head until the provider
accepts or refuses the start. Overlapping requests for a reserved head are
refused, including requests from a stale card or another thread. A terminal
received before acceptance is applied once the owner knows the child turn.

### Agents

`get_thread_status`, `get_forge_status` and `check_thread_pull_request_status` return
`prAutomation.reviewReadiness` for up to three primary PRs. They also add
one guidance sentence for each PR. An explicit forge refresh is read-only.
It cannot replace the polling registry or apply a cached verdict to another
head. When a review changes during an assessment, the status reader, offer
coordinator and merge-card check all read the evidence again. This includes
the moment Git finishes identifying the commit that settled the findings.
`add_todo` refuses a `merge_pull_request`
card for a head with no covering review, or one with unsettled findings,
even while CI is still running.
The direct `merge_pull_request` tool is not gated. It asks the operator to
approve, so an operator who says "merge it now" still can.

## Why offers were rare and backwards

Before this, PwrAgent had no notion of "reviewed". Review and merge cards
came only from an agent calling `add_todo`. The tool description said "Use
start_review when the work is ready for review" and "Use merge_pull_request
when the PR is green and ready to land." Nothing triggered either:

- A CI-success watch wake told the agent to "report that the watched PR
  checks succeeded and continue only if the operator's prior request
  requires another action". That suppresses both offers.
- Auto-fix turns start only for failures and conflicts.
- Watches exist only when an agent arms one.

When an agent did act on "green", merge was the instruction that matched,
so a merge card could appear before any review.

## Cost

PwrAgent uses the existing status poller and review events. There is no
separate poll or repository scan for merge offers.

- **Triggers.** A PR status transition that moves CI, the head, the base ref,
  lifecycle, mergeability, the merge queue, or draft state can trigger an
  evaluation. So can a change to one of the owning thread's reviews.
  Transitions come from polling and refreshes PwrAgent already performs, and
  only for PRs attached to threads. The first observation after a restart
  emits none. One already-polled green attached PR per batch can rebuild the
  reverse dependency index after restart or retry an unavailable forge read.
  That observation can also reopen a card withdrawn for a running review
  when the current change still needs review and the owner has no live
  review for that head. Recovery only reopens the exact existing offer.
  It can also withdraw an automatic merge offer for the same head when
  the coverage check confirms that the review no longer covers it. This
  creates no replacement, even when CI has stopped passing. Missing or
  pending evidence leaves the card alone. An unchanged green poll can
  retry unavailable coverage for that card at most once every five minutes.
  A tracked lower PR's lifecycle change reconciles only its indexed green
  children. If a held child has an unknown or unpolled lower layer, an
  unchanged child poll may recheck the hold at most once every five minutes.
  The in-memory index retains up to 128 children and 32 lower layers per child.
- **Stack evidence.** After CI and review coverage qualify the head, an
  offer checks stack order through the same GitHub guard as merge execution.
  An ordinary uncatalogued PR costs a PR read and one filtered timeline
  read. The evidence is limited to 16 retarget events, 16 head rewrites per PR,
  four branch lookups, four former-parent timelines, and eight commit
  comparisons. The offer leaves four shared request tokens
  available to the poller and foreground tools. A confirmed hold withdraws a merge offer.
  A transient read failure defers a new offer. A same-head card revalidates
  before executing, and a card for an older head is withdrawn.
- **History.** GitHub's retarget timeline provides ref names and timestamps.
  PwrAgent matches a same-repository PR whose lifetime overlaps that base
  window and checks commit ancestry before indexing its number. A fork or
  a PR that opened after the retarget cannot become the prior parent.
  For a standalone PR retargeted to trunk and rewritten, the guard compares
  the child's off-trunk commits with the former parent's current and
  pre-force-push tips. The parent's PR must cover the child's former base
  window, and the comparison includes parent rewrites after the retarget.
  Each comparison must return its complete range within one page of 64
  commits. This checks for parent commits while allowing the child to retain
  its own commits across an amend. A retarget alone cannot clear a plausible
  unmerged parent. A direct merge rechecks the base after proving detachment
  and uses the head checked by preflight.
  Truncated or inconsistent history, and a plausible parent whose ancestry
  cannot be resolved, hold the merge. On older GitHub Enterprise schemas,
  a bounded REST timeline can establish there was no retarget. It cannot
  establish old and new refs for a retarget, so that case holds the merge
  unless a local catalog establishes the ordering.
  For a historical layer merged into another branch, the guard follows its
  merge commit through the receiving layer until it can establish that the
  chain reached trunk. [GitHub timeline schema](https://docs.github.com/en/graphql/reference/pulls#baserefchangedevent)
- **Scope.** Each PR has one owning thread: the elected Auto-fix owner, or
  the first primary-attached thread. The thread must not be archived. Its
  project's forge activity must not be paused, and its Forge Automation
  must keep **Review and merge offers** on (`prOffers`, on unless the
  operator turns it off). Background polling must be on.
  `selectPrReviewOfferOwner` decides this for every offer path: raising
  cards, the merge-card gate, and readiness guidance. A thread outside its
  project's offers gets none of them. Turning offers off, like pausing,
  leaves an already-open card in place; it is not re-evaluated until offers
  come back on.
- **Never-merge projects.** A contribution fork sends its pull requests
  upstream and never merges them itself, so Forge Automation's **Never merge
  this project's pull requests** (`neverMerge`) keeps Review offers and drops
  everything that suggests a merge. The coordinator raises no merge offer,
  and every evaluation withdraws an open one with the result "Withdrawn: this
  project never merges its pull requests". `mergeOfferRefusal` refuses an
  agent's merge card, readiness guidance tells the agent not to merge, and
  `merge_pull_request` is refused before any forge call. The PR card and the
  chip menu offer no merge, and the owner refuses a card merge. Pausing does
  not change it.
- **Branches a never-merge project still merges into.** A fork can keep its
  own integration branch (such as `pwrdrvr`) and merge sets of changes there.
  `mergeBranches`, stored only with `neverMerge`, lists those exact base
  branch names, and every gate above decides per pull request: a PR merges
  exactly when its project merges or its `baseRefName` is listed
  (`projectMergesPullRequest`). The owner reads the base from its own PR
  status, never from the request, and a base it has not read counts as not
  listed. A base change re-evaluates the PR, as any readiness field does. An
  owner or window that predates the list ignores it and merges nothing.
- **Git.** Git runs only when CI is green, or to withdraw an open offer: a
  review offer, or a merge offer for the current head. Reviews are read newest first, and the first one covering the head
  ends the reads. It runs in the thread's own checkout, through the shared
  PR-metadata process pool (purpose `pr-review-coverage`).
  - A head costs three processes once: `merge-base`, `diff`, and `patch-id`.
  - Resolving the target costs one `cat-file` or `for-each-ref`.
  - Results are cached by target tip commit and head commit, with up to 256
    entries. A target branch that moves is read again.
  - A settlement costs one `rev-parse`, plus a `merge-base --is-ancestor` for
    a detached review.
  - A review that reads the working tree costs four more processes when it
    starts: `rev-parse` (HEAD and its tree in one read), `ls-files`, `add
    --all` into a scratch copy of the index under `GIT_INDEX_FILE`, and
    `write-tree`. The scratch index keeps Git's cached file stats, so only
    changed files are hashed. Before hashing, `ls-files` lists the untracked
    and changed files. Past 32 MB or 5,000 files nothing is recorded, since
    such a change has no identity anyway. The checkout's index, stash list,
    and refs are untouched (purpose `review-working-tree`).
  - The tree adds one field to the review row it is recorded with, so it
    adds no commit.
- **Concurrency.** Evaluations for the same thread and PR coalesce. An
  evaluation whose review inputs change during an asynchronous read refreshes
  its assessment before writing cards.
- **SQLite.** These budgets are recorded in
  `apps/desktop/src/main/__tests__/fixtures/sqlite-write-budgets.json`:

| Event | Commits | WAL |
| --- | --- | --- |
| Raise an offer (`pr-review-offer-raise`) | 1 | ~29 KB |
| Swap review offer for merge offer (`pr-review-offer-swap-to-merge`) | 1 | ~29 KB |
| Withdraw an offer at review acceptance (`pr-review-offer-active-withdrawal`) | 1 | ~12 KB |
| Reopen an eligible offer after a review fails or is cancelled (`pr-review-offer-active-reopen`) | 1 | ~12 KB |
| Reopen a suppressed offer after owner restart (`pr-review-offer-restart-reopen`) | 1 | ~12 KB |
| Duplicate wakeup during a review (`pr-review-offer-active-repeat`) | 0 | 0 |
| Mark the scheduled review's source offer done if already withdrawn (`pr-review-offer-active-consume`) | 1 | ~8 KB |
| Evaluation with nothing to change (`pr-review-offer-unchanged`) | 0 | 0 |
| Eligible stack child released by a base change or final lower-layer merge (`pr-review-stack-*-offer`) | 1 per child | ~29 KB |
| Repeat of the same stack event (`pr-review-stack-*-repeat`) | 0 | 0 |
| Unchanged child still held after a recheck (`pr-review-stack-uncovered-still-blocked`) | 0 | 0 |
| Recheck releases an eligible child (`pr-review-stack-uncovered-offer`) | 1 | ~29 KB |
| Old-head card withdrawn during a failed stack check (`pr-review-stack-stale-offer-unavailable`) | 1 | ~12 KB |
| Record the fixed-through commit (`pr-review-fixed-through`) | 1 | ~8 KB |

An early terminal reuses the normal managed review writes. Failure or
cancellation before the start acknowledgement uses two commits for the
start entry and the terminal sub-agent card. A completion also writes the result entry, for
three commits and about 62 KB of WAL. Redelivery adds no commits. At 100
early completions a day that would be about 6.2 MB of WAL.

At about 100 offers a day, this is about 3 MB of WAL a day. Each PR
typically sees two or three offers, so 100 offers is a very busy day.

## Code

- `apps/desktop/src/main/pr-status/pr-review-readiness.ts`: the pure rule
  and offer plan.
- `apps/desktop/src/main/pr-status/pr-change-identity.ts`: change
  identity, the target tip, and the reviewed branch's HEAD.
- `apps/desktop/src/main/pr-status/pr-review-offer-coordinator.ts`: events,
  coverage, and cards.
- `ThreadTodoService.reconcileOffer` and
  `ThreadReviewService.recordFixedThrough` handle the writes.
- The tests are `pr-review-readiness.property.test.ts` (properties),
  `pr-review-offer-coordinator.property.test.ts` (an `fc` model of pushes,
  rebases, CI, reviews, fixes, and operator actions), and
  `pr-change-identity.property.test.ts` (real Git as the oracle).
