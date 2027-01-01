# Thread review tracking

Completed code reviews are attention records in the profile's `state.db`.
An open review appears alongside questions, approvals, and ordinary cards in
To-dos, including the thread and project counts. Review artifacts remain in
the transcript after resolution or dismissal.

Each record has a stable review id, source artifact key, owning backend and
thread, findings, status, creation and last-update timestamps, and optional
source URL and workspace/PR provenance. Findings have stable ids and their own
status, last update, and resolution. A resolution records its reason, optional
HTTP(S) evidence link, actor, and date. A deferred finding's resolution also
names the to-do card that tracks it, by id and its title at the time.

The stored text is capped excerpts kept so To-dos and the agent tools work
without the transcript. The transcript's review card renders from its own
entry and reads only state from this table. This is a documented exception to
[thread-history-persistence.md](thread-history-persistence.md#tracked-review-findings).

## Finding outcomes

One vocabulary names a finding's outcome in the agent tools, their results,
the transcript, the To-do card, and this document. Each name says what was
done:

| Status | Meaning | Requires | Label |
| --- | --- | --- | --- |
| `open` | Still waiting on work. | Nothing. | No label; **Select**, **Fix now**, **Decline**. |
| `addressed` | Fixed. | A note on what changed; a commit or PR link when there is one. | **Addressed** |
| `declined` | Will not be fixed. | A note giving the reason. | **Declined** |
| `deferred` | Left for later, on a to-do card. | The card's `todoId` from `add_todo`, and a note on why it waits. | **Deferred**, with the card's title |

A deferral must name a to-do card that the same thread raised; the tool
refuses any other id. That keeps the work on the operator's list after the
finding leaves it. The repository's "Deferred work" rule in `AGENTS.md` gives
such a card a `send_message` action when an existing thread owns the work,
or a `start_thread` action for new work. Both carry a prompt that stands
alone. A message proposal names `target: { backend, threadId }`, plus
`instanceId` for a remote owner and a `title` for the destination preview.
The operator can change the destination and inspect the prompt before
clicking **Send request**. Existing start-thread cards also offer
**Send to thread…** in their action menu; selecting a destination never sends.

A deferred `start_thread` card may propose a different coding provider through
`action.backend`. Discover registered backend ids and model options with
`list_instance_projects`; pair the backend with its model id or display name
and `reasoningEffort`. The owner validates the destination catalog and stores
the canonical model id in the action JSON. `update_todo` accepts `backend`,
`model`, and `reasoningEffort` at the top level to change that proposal. When
switching providers, set a valid model and effort together, or pass empty
strings for those fields to choose destination defaults. Empty `backend`
restores the source provider. Invalid updates leave the existing card intact.

An explicit provider proposal overrides the source thread's remembered
dispatch settings. The card displays the proposed provider, model and effort,
and an operator pick still takes precedence. Cards without `backend` retain
their existing inheritance. `workMode: "local"` shares the source checkout,
including an assigned worktree; `executionMode: "auto"` proposes Auto access
through the existing operator dispatch gate. The destination is revalidated
before launch. `handoff_task` and `create_instance_thread` already accept
provider overrides, but create threads immediately rather than configure a
card for later operator dispatch.

`placement` says where the started thread is filed. `sibling`, the
default, files it beside the raising thread, under that thread's parent, or
top-level when the raising thread has no parent. `sub_thread` files it under
the raising thread; use it only for work that belongs to that thread alone.
`top_level` starts a thread of its own in the project. A card for another
project, or a start on another machine, is always top-level, and an explicit
`sub_thread` there is refused. The operator can change the placement on the
card before starting it. A Federation viewer sends that pick only to an
owner that advertises `thread_todo_placement`, and offers Sibling only to an
owner that also advertises `thread_todo_placement_sibling`. An older owner
treats an unnamed placement as a sub-thread.

`update_review_item` also accepts other names. `dismissed` is the older name
for declined. Claude Code's code review reports `fixed`, `no_change_needed`,
and `skipped`, and treats all three as settled. `fixed` means addressed. The
other two mean declined: `skipped` is Claude Code's "real but not applied".
The tool keeps its name: a second name for the same tool would put two
entries in the catalog for one action.

Builds before this vocabulary stored a declined finding as `dismissed`. Each
open of the state database renames those in place, in its one schema
transaction; a profile with none left writes nothing. Reads also rename any
that an older build sharing the profile writes later. Over federation, a
peer's reviews are renamed as they arrive, and the Decline control sends
`dismissed` for a finding, which an owner of every version accepts. An older
viewer of a newer owner shows a declined or deferred finding as settled but
without its new label.

Reviews are `open`, `handled`, or `dismissed`. Settling the last open finding
automatically handles its review. An agent cannot mark a review handled while
findings are still open. It can then document the whole outcome with a final
note and link. Reopening a finding reopens the review. Whole-review dismissal
overrides its findings without overwriting their individually recorded
outcomes. The transcript labels the review and each of its findings
**Dismissed**, and reopening restores the findings that were still open.

## Agent tools

The shared dynamic-tool and MCP catalog exposes four thread-scoped tools:

| Tool | Purpose |
| --- | --- |
| `record_review` | Track external or manually written findings using a stable `sourceKey`. |
| `list_reviews` | Read reviews and findings with ids and resolutions; defaults to open. Use `status: "all"` to inspect dismissals. While a finding is open, the result carries `guidance`: work on findings only when the operator asks, and settle each one as addressed, declined, or deferred with `update_review_item`. |
| `update_review_item` | Settle a finding as `addressed`, `declined`, or `deferred` (with `todoId`), or reopen it, with a `note` and optional `url` documenting the outcome. |
| `update_review` | Dismiss, reopen, or document a handled review with a `note` and optional `url`. |

A review that names a pull request also decides when PwrAgent offers to
merge it. Settling the last finding records the reviewed checkout's HEAD as
the commit the findings were fixed through, so commit a fix before marking
it addressed. See [PR review readiness](pr-review-readiness.md).

The trusted calling context supplies backend and thread identity. An agent
cannot inspect or mutate another thread's review by passing its id. Reusing a
source key returns the existing record and never reopens settled findings.

### When an agent may start a review

An agent starts a review when the operator asks for one, or when project
instructions, a skill or the thread's task make review a step of the work. Such
a standing instruction is the operator's request, so the agent does not stop to
ask again. Without either, it leaves the review to the operator: a review costs
a full reviewer run, and the admission limits below bound repeats, not the
first one. The tool description carries this rule. The owner cannot tell why an
agent called the tool, so it enforces the limits whatever the reason.

To have reviews start by themselves in a project, say so as an instruction, for
example "Once the PR is open, start its review with auto-fix." A line that only
mentions a review, such as "mark the thread once review has run", does not ask
for one.

### Admission limits

The `start_review` tool admits one review request per turn. It refuses calls
from a merge-conflict repair or a turn fixing review findings. A review-fix
turn can start from Auto-fix or Fix, or become a repair when the agent records
a finding as addressed during another turn, such as a CI watch wake. A new
transition to addressed cancels an agent review already queued by that turn.
The `update_review_item` result includes `cancelledReview` with its pending
ID and reason. A review the operator queues separately still runs. PR review
readiness can still offer the operator a review for a materially changed patch.

When the operator requests another step after review, pass that instruction
as `continuation` on `start_review` and end the turn. For example, use
`afterReview: "auto-fix"` with `continuation: "Make a PR"`. The owner queues
a separate automation turn on the same thread after a successful review
with a result. When Auto-fix dispatches findings, the owner waits for that
specific fix turn to complete successfully. Finding dispositions can
still include declined or deferred items. With `wait`, findings remain for
the operator and the continuation follows the review itself. Failed or
cancelled turns stop the chain. Like Auto-fix, the handoff lives in the
running owner and does not survive a restart. No timer is needed.

The operator sets the same field with **Then** in the review panel or Star
Map's Start review card. It lasts for one review and is never remembered. A
queued or scheduled review keeps it in its payload, and **Edit** reopens the
panel with it. Several pull requests reviewed separately cannot have one,
because each review would run it. While the review runs, its card shows the
step beside the Auto-fix state, and one button stops both. The review's To-do
card names the step while the fix waits or runs. When the owner cannot send
the step, it raises a To-do card that explains why and sends it with one
click: the review reported no result, the fix failed or never ran, or the
provider requires manual dispatch. Stopping or cancelling the review or its
fix drops the step.

Federation carries **Then** when the viewer, every gateway and the owner
support THREADS_CORE 25. An older route still supports ordinary reviews.
The viewer keeps an already typed step visible if support disappears and
waits for the operator to clear it or reconnect. The limit is 32,768 UTF-8
bytes. A longer step saved before this limit stays on the owner. The remote
queue flags that review for editing on its owning computer.

**Edit** cancels a queued review before opening the panel. The viewer checks
the step against a fresh read first. A changed step refreshes the row and
leaves it queued. An older viewer cannot tell the owner whether a cancellation was
an edit or a deletion. If it cancels a review or turns off Auto-fix without
seeing a step, the updated owner returns that instruction on a **Send the
next step after review** card. The operator decides whether to send it.
The cancelled action records whether the cancelling viewer needed recovery.
A retry can then repair a missing card without reviving an intentional
discard. Disarm compares the displayed step with the armed one. If a
recovery card is needed and cannot be saved, the review stays armed.
The recovery card alone costs one SQLite commit (about 25 KB of WAL).
The full federated disarm command, including its receipt and card, costs
four commits (about 45 KB of WAL, or 0.45 MB per day at ten disarms).
Reads add no writes.

A repair turn locks further non-operator `start_review` calls in the thread's
admission record (`lockedAfterRepair`). For Codex, either the start response or
an earlier `turn/started` event can establish the lock. Pushes, scheduled
follow-ups, dependency notices, watch notifications and owner restarts leave
that lock in place.
Follow-ups scheduled with `schedule_follow_up` during a review-fix turn also
inherit `reviewFix: true` on their persisted turn payload.

For a migration spanning several PRs, a later automation turn can carry out an
operator's instruction to request the first review of a new PR. Target one
attached GitHub.com PR explicitly with `pullRequest`. The owner checks the
forge host, destination repository and PR number against every repair and
previous attempt, and checks the thread's review history across all heads.
Known repository renames apply to all three checks. The owner must have
observed each repaired PR merge. It uses the enabled GitHub integration and
the shared PR request budget to verify that the target is open and was
created strictly after all those merges. Before scheduling a review or creating
a manual-dispatch card, it checks that the PR is still attached and that
no earlier review or fix covers the head returned by GitHub.
This admission consumes the usual allowance and keeps the repair lock.
Provider approvals still apply. A merge notification never starts a review
by itself.

Settle findings before merging. A repair of a PR already observed as closed
or merged, a repair without reliable PR identity, and an older lock without
PR history all require a genuine non-review-fix operator turn to rearm the
thread. Missing or ambiguous merge evidence also blocks admission.
In addition, non-operator `start_review` calls are refused without writes when
recorded thread reviews already cover the requested commit or pull request
head, either as a reviewed `headCommit` or as a handled review's
`fixedThroughCommit`.

A matching retry returns the pending review. Across turns, the
owner refuses another agent review of the same full commit or captured PR diff,
and admits at most three agent requests on a thread between genuine
non-review-fix operator turns. New commits, CI wakes, review-fix turns and call
IDs do not reset the limit. The owner records the claim before scheduling it,
so a restart cannot replay that admission. Even a failed start counts as an
attempt. A new non-review-fix turn started by the operator clears used attempts
and any repair lock durably, independent of wall-clock ordering. If that turn
later addresses a finding, settling the finding restores the previous budget
and re-applies the repair lock in the same transaction. Recording a repair
lock or adding a repaired PR to it costs one commit (~8 KB WAL, about
0.82 MB/day at 100 changes/day). Repeating an unchanged lock writes nothing.
The operator can also start an individual review directly.

## Import and the queue

Final native and managed review events are imported automatically. Tracking
starts once per profile, with a persistent timestamp shared across instances
and restarts. Startup does not scan stored artifacts. Thread reads can recover
reviews dated at or after that boundary; older or undated history stays in the
transcript and does not become pending work. Undated live completions can be
tracked because the completion event establishes that they are new.

Records distinguish automatic imports from explicit `record_review` calls.
An automatic PR review appears in the active queue only while that exact PR
(host, organization, repository, and number) is attached to its owning thread.
A review of several PRs (`context.pullRequests`) stays while any of them is
attached. Detachment does not change its outcome or erase the artifact. Reattaching
restores eligible open work. Explicit records do not depend on attachments.

The To-dos list also checks the complete local owner navigation index for
every card. Archived and absent owners are excluded even if no archive event
was observed by this process. An overlay alone does not establish that a
thread is active. The same read projects the current owner title, so a valid
thread outside the sidebar's loaded window keeps its name. All cards share
one cached owner index read, and the projection makes no SQLite writes.
Provider discovery and authentication recovery refresh the full To-do list,
so eligible cards return when their owners become available without requiring
a separate card mutation.

Attachment filtering applies to queue reads. Full review status reads
(`status: "all"`) retain detached records for the transcript and agent tools,
including partial resolutions, evidence links, and remaining review controls.

The initial tracking implementation (#2685) imported historical reviews without
provenance or an observation timestamp. Untouched generic legacy imports are
excluded from lists, preserving their stored records and transcript artifacts.
Even their creation date cannot prove eligibility: undated artifacts used the
import time. Records with documented resolutions, explicit provenance, an
external source URL, or a custom title are preserved. An old explicit record
with the same generic title and no URL is indistinguishable from an import;
calling `record_review` with its source key explicitly enrolls it again,
preserving its finding ids and outcomes. No historical finding is declared
fixed or declined by this correction.

A valid structured report with an empty findings array is handled immediately.
When JSON parsing or finding validation fails, PwrAgent reads individually
delimited findings from the original text and validates each one. A **Partial
review** lists the verified findings for action and keeps the overall verdict
inconclusive. If only a location is damaged, the transcript preserves the
finding's title and body with **Invalid line location**. If a string or item
boundary becomes ambiguous, recovery stops there. A report with no recoverable
evidence shows **Review failed** and creates no queue card.
On replay, the full artifact can repair an untouched empty automatic card from
an older build. The repair takes one commit (about 8 KB of WAL in the measured
example, or 0.82 MB for 100 repairs in a day). Subsequent reads reuse the
recovered finding IDs without writing.
Plain-text reviews remain available for inspection and handling.
Archiving a thread dismisses its open reviews with a recorded system reason.

The renderer's `ThreadTodosPanel` accepts a `ThreadTodoFilter` through its
`filter` prop. It independently selects `questions`, `approvals`, `reviews`,
and `todos`; omitted categories remain visible. MCP input and questionnaires
are questions; MCP approvals are approvals. A card proposing **Start review**
is an ordinary To-do card; a completed review awaiting resolution is a review.
The same predicates filter scope counts and resolved rows. No filter picker
is introduced in this change.

## Claude Code reviews

PwrAgent sets `CLAUDE_CODE_REPORT_FINDINGS=1` for the Claude CLI. This
declares that the host renders typed findings. Claude Code then runs
`/code-review` inline and reports through its `ReportFindings` tool. Without
the variable, the CLI forks the review into a subagent and returns only a
rendered text list as `local_command_output`, and the SDK stream carries no
structured findings.

The Claude backend turns each `ReportFindings` call into a review entry, not a
tool row, and publishes it as `exitedReviewMode`, so the import above tracks it.
It waits for the call's tool result: the CLI validates the input first, and the
model retries a rejected call, so a rejected call stays a failed tool row and
only the accepted retry becomes the review.
A finding's short summary is its title. Its body holds the full summary, the
failure scenario, and the category and verdict when present. Claude reports
no priority, verdict, or confidence, so findings keep the reported order,
render as `P?`, and the card's verdict follows from whether any finding was
reported. Provenance resolves the way a native review's does: the workspace,
its checked-out branch, and the attached pull request on that branch.

After `--fix`, or when later work fixes findings, Claude reports the same
findings again with an `outcome` on each one. That re-report does not create a
second review. The backend pairs it with the latest Claude review in the thread
by location and title, then by location, then by position when both lists have
the same length. Position alone pairs only within the review's own turn; a
later turn's report must also match one finding's location. It publishes
`thread/review/outcomesReported`. Tracking marks `fixed` findings addressed
and `no_change_needed` and `skipped` findings declined, with the agent as the
actor, in one commit. That matches Claude Code, which counts all three as
settled. Each note names the reported word ("Addressed automatically: the code
review reported it `fixed`."), so an agent reading `list_reviews` can tell an
automatic outcome from one it recorded. A reported outcome never overrides an
outcome already recorded for that finding. An
outcome report that matches no earlier review is recorded as a new review with
those outcomes. A newly reported `fixed` outcome records the repaired PR in the
same transaction as the finding. The `thread-review-reported-outcomes` budget
measures one commit for a report with a repair (~21 KB WAL, about 2.06 MB/day
at 100 reports per day). Repeats make no commits.

A `skipped` finding is real, and the report gives no reason for it. A
`PostToolUse` hook on `ReportFindings` (`claudeReportFindingsHooks`) therefore
adds context to the tool result when a report has any. It lists them (ten at
most) and says they were recorded as declined with no reason. It tells the
agent how to defer one worth doing later to an `add_todo` card, or document a
decline, through `update_review_item`. A report without `skipped` findings
gets no added context.

## Controls

An open review's To-do card lists its findings, open ones first by priority,
four rows before **Show N more**. The head counts settled findings of the
total, the way a card with steps does, but a finding row has no box: a tick
there would read as "done" on one card and "include" on the other. A row
shows only its priority and title at rest. Hovering it, or moving focus into
it, raises its chips. An open row offers **Select**, **Fix now**, and
**Decline**; a settled row reads **Addressed**, **Declined**, or **Deferred**
and offers **Reopen**. Declining is a final outcome the agent can see in
`list_reviews`, not a hidden row. The head's dismiss control dismisses the
whole review, and the stack's **Undo** reopens it.

The footer button is a split button. Its label reads **Auto-fix** and sends
every open finding to the thread's own agent, which decides each one (see
[Auto-fix](#auto-fix)). Its menu offers **Fix all N**, which asks for every
open finding to be fixed. Selecting rows turns the label into **Fix N
selected**, and the menu then also offers **Auto-fix N selected**. **Fix
now** sends its one finding. Fix sends one reply to the review's thread:
"Fix these N findings from <review>", the findings by priority and title, and
one line pointing the agent at `list_reviews`. That result holds the details,
the ids, and how to record each fix, so no per-turn note repeats it. The
selection clears once the reply is sent. The card stays open until the last
finding is settled. A review with nothing left open offers **Mark handled**
instead.

Fix actions show a spinner and **Sending…** while the composer takes the
request, then **Working…** while the owning thread has an active turn. Both
the stack and panel disable duplicate Fix actions during either phase. A
failed submission keeps the selection, shows its error, and allows a retry;
ending or cancelling the turn re-enables fixes for findings that remain open.

The transcript review keeps the record. A status row under the verdict gives
the open count, or how the review was handled or dismissed. Each finding's
footer holds its two actions, or a resolution line naming the outcome, the
actor, the agent's note, the to-do card a deferral waits on, the evidence
link, and the time. An operator's own
click shows "by you" without its stock note. Status tone is carried on the
glyph and label only.

The card's title derives from the stored context with
`threadReviewDisplayTitle`: the pull request, then the branch, then the stored
title. An agent's own title for a recorded review is kept.

Review controls use `listThreadReviews`, `updateThreadReview`, and the existing
To-do change event. `threadReviewTodo` projects review metadata into the card
list without duplicating persisted card state. Status changes are atomic,
with one SQLite commit per new review or status mutation. Duplicate imports,
reads, unchanged statuses, and idle time make no commits. Starting tracking
costs one profile-wide commit (~8 KB WAL), with no recurring writes: 0 MB/day.
The checked-in `thread-review-tracking-start` budget verifies that restarts
and reads do not repeat it. Explicit legacy enrollment costs one commit
(~4 KB WAL), about 0.4 MB/day at 100 enrollments/day; repeated enrollment is a
no-op, covered by `thread-review-legacy-enrollment`. The checked-in
`thread-review-lifecycle` write budget measures a two-finding review and both
resolutions at three commits and about 29 KB WAL, approximately 2.9 MB/day at
100 such review lifecycles per day. Larger findings increase the payload cost.

## Auto-fix

The review panel's **Auto-fix findings** switch appears in the composer and
in Star Map. When it is on, the review's open findings go to the thread's own
agent as soon as the review lands, so nobody has to come back and click Fix.
The thread's agent runs the fix, with the thread's own provider, model and
reasoning, never the reviewer: it has the change's history, and a reviewer on
another provider cannot edit the checkout.

The switch starts at **Settings → General → Reviews → Start reviews with
Auto-fix on**, stored per profile as `general.auto_fix_reviews` in
`config.toml` and on when unset. Changing the switch in the panel lasts for
that one review, as a reviewer override does. A queued review keeps the
choice it was queued with, whatever the setting says later.

The request carries `afterReview: "auto-fix"`. An omitted value means
`"wait"`, so an owner never starts fixing for a viewer that did not ask. The
panel shows the switch only when the thread owner's backend advertises the
`reviewAutoFix` capability. A queued or scheduled review keeps the choice in
its payload.

Messaging `/review` offers the same **Auto-fix findings** toggle, on by
default when the owner advertises support. The configurator keeps the choice
through picker changes and pending-intent restoration. Review commands with
arguments also request Auto-fix by default when supported.

The owner arms the review in memory when the start is requested
(`review-auto-fix.ts`), and matches the landed review to its start by turn
id: a review runs as a turn of its own thread, and its artifact lands in that
turn, inline or from a sub-agent. A review that lands before its start
returns matches the thread's pending start. A refused start removes only
itself, so a running review keeps its own choice. A review PwrAgent did not
start, such as a typed `/code-review`, never fixes. A review in Claude Code
mode is never armed either: its Auto-fix is Claude Code's own `--fix`, which
the owner adds to the command and which settles the findings in the review's
own turn. The panel's and the messaging picker's command preview show it. A
bare `/code-review` typed in messaging stays bare. An app restart ends the
review's turn, so nothing needs to outlive it.
`review-auto-fix.property.test.ts` holds these rules against a model of the
reviews.

When an armed review lands with open findings, the owner reserves dispatch
while it validates and admits the fix. The fix goes to the front of the turn
queue and starts in its own turn once the review ends. Existing messages keep
their relative order. Queued messages and steering wait until the fix turn
ends. If fix admission fails, the reservation is released and the review
card shows the failure. A review result that arrives before its terminal
event is delivered first, even when the two deliveries overlap. The prompt
(`autoFixReviewFindingsPrompt`) lists the findings by priority and asks the
agent to settle each with `update_review_item`: fix a real problem in the
change; defer work that needs a new system or is well outside the change,
with a stand-alone `add_todo` card; decline a contrived case. It asks the
agent to weigh whether minor findings are worth a push, because each push
starts a CI run, and not to decline a correctness bug to avoid one. The
card's **Auto-fix** sends the same prompt. The transcript folds the message
to "Auto-fix started for <review>" with its finding count, from the
`reviewAutoFix` message origin. Managed ACP reviews keep their result in the
review card and make tracked findings available through `list_reviews`,
including through PwrAgent's stdio MCP bridge for ACP providers without HTTP MCP.

Arming and reserving dispatch write nothing to SQLite. The fix follows the
turn queue's existing lifecycle and hold rules.

### Auto-fix status

The owner tells its viewers what Auto-fix is doing. Both answers come from
the owner's memory, so a viewer never infers them.

- **Armed.** While an armed review runs, the transcript's review status row
  says **Auto-fix armed**: the thread's agent settles the findings when the
  review ends. **Don't auto-fix** turns it off for that one review. The
  setting and later reviews keep their own choice.
- **Run.** The review card shows a line under its head for the fix turn:
  **Auto-fixing** while the turn runs, **Auto-fix queued** while it waits
  behind a running turn, **Auto-fix waiting** with the owner's reason while
  a stack hold, such as a lower PR layer, keeps the send back, and
  **Auto-fix left N open** when the turn ends
  with findings still open. A cancelled fix turn shows nothing. When the
  send fails or the queue refuses the turn, the line says **Auto-fix could
  not start** with the reason. The failure goes away once an agent or the
  operator settles a finding or resolves the review, because someone has
  taken the findings on. A reviewer's own reported outcomes do not count. A
  fix sent from the card's own buttons hides the failure on that card at
  once, before any finding changes. A later failure shows again.

The run follows the owner's own `thread/turnQueue/updated` events for the
turn, matched by the review id in its `reviewAutoFix` message origin
(`nextReviewAutoFixRun`). The owner keeps the last 20 runs per thread.
`review-auto-fix-runs.property.test.ts` holds the phase table and that a
viewer is told exactly when a run's phase changes, so a queue position
update sends nothing.

Viewers read the state with the `readReviewAutoFix` thread operation and
disarm with `disarmReviewAutoFix`, through the same routes as the other
thread to-do operations. A peer reaches them as `threadReviews.readAutoFix`
(`thread_detail`) and `threadReviews.disarmAutoFix` (`turn_control`). A
change publishes the thread's to-do change event, and viewers read again. An
owner that predates these methods does not answer, and its reviews show no
Auto-fix state.

None of this writes to SQLite. An app restart ends the review's turn and its
fix turn, so the state has nothing to outlive.
