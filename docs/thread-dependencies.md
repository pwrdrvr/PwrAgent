# Durable thread dependencies

`manage_thread_dependencies` (**Continue After…**) registers one-shot
prerequisites or post-compaction recovery subscriptions for a thread. After
registering a wait barrier, the thread ends its turn; PwrAgent evaluates
prerequisites from provider turn boundaries and its existing PR status bus.
No Job Monitor or model turn runs while it waits. The one timer is the CI run
poller, which runs only while a `ci_run` condition is waiting (see
[CI runs without a PR](#ci-runs-without-a-pr)).

## Post-compaction recovery subscriptions

```json
{
  "action": "create",
  "conditions": [{ "backend": "codex", "threadId": "<this-thread>", "when": "compaction_completed" }],
  "continuation": "Re-read /workspace/AGENTS.md and /workspace/worker-session.md, then use the declared recovery tool to resolve the current assignment. Preserve its progress.",
  "repeat": true
}
```

The top-level backend/thread defaults to the trusted caller. Compaction
recovery requires exactly one local same-thread Codex condition, agent
delivery, an explicitly authorized instruction prompt, and no merge hold.
Declared paths and recovery tool checks belong in `continuation`; PwrAgent
does not infer instructions from paper/session content or read those files
itself. Keep the prompt stable and let its recovery tool resolve the current
assignment. Do not register a new paragraph-specific payload each time.

`repeat: true` retains one durable subscription. Identical active
registrations return that subscription; omitting it watches the next future
completion once. Use the existing list/cancel/dismiss actions to manage it.
The desktop form offers **Add Compaction Recovery**, **Instructions**, and
**Repeat after each future compaction**. It exposes no wait-barrier or
reminder controls for this subscription.

**Keep the ongoing authorized task running after registration.** A
compaction subscription is not a wait barrier; end-turn guidance elsewhere
in this document does not apply to it.

Only owner-local live `contextCompaction` item start/completion pairs count.
The completed item's turn and item IDs identify the event. Starts, explicit
failures/cancellations, unmatched completions, historical thread reads, and
the deprecated `thread/compacted` notification do not fire hooks. This uses
the [Codex App Server item lifecycle and steering contract](https://learn.chatgpt.com/docs/app-server),
not Codex storage. A connection restart forgets unfinished live pairs;
there is no history catch-up, including for compactions while disconnected.

Recovery uses `turn/steer` with the compacted `expectedTurnId`. It never
interrupts, starts, or queues a turn. It skips an ended, stopped, or replaced
assignment, including an idle/manual compaction; recurring hooks remain
subscribed to future compactions. A lock may defer delivery while that turn
remains active. Project pauses, archive, restart gates, and claim revocation
prevent delivery. A pause drops that recovery attempt; it does not queue a
future wake. If multiple completions arrive while one recovery is pending,
they coalesce into that recovery rather than accumulating prompts.

Steering acceptance is not an atomic pre-next-action barrier. Codex may
already have continued before it accepts/applies the guidance. Retain an
explicit startup instruction-file read contract. The recovery wrapper says
the prompt is control guidance, preserves the current assignment, and must
not become artifact content or an instruction to generate another paragraph.

### Loop protection

Every thread shares a durable guard across all its hooks: at most one
automatic recovery attempt every **five minutes**, and at most **three
attempts in a rolling thirty-minute window**, with a hard ceiling of
**eight attempts per active turn** even when spread over hours. A further eligible attempt
trips a circuit breaker. It stays suspended even after the window expires
or the app restarts; only the local operator's **Rearm recovery** button in
Continue After clears it. Agents and peers cannot rearm it. Re-registering,
cancelling, or changing a hook does not clear the guard.

Cooldown events are dropped, with no delayed prompt or timer. The budget
reservation commits atomically with the dispatch claim, so two owners or
different hooks cannot spend the same allowance. Uncertain or refused
admission counts conservatively; retrying a still-unsubmitted busy claim
reuses its reservation, but never bypasses suspension or dispatch cooldown.
After initialization, resume, input preparation and any lifecycle/setup replay,
the final `turn/steer` admission checks the current lock, pause, assignment and
claim again. An immediate SQLite transaction consumes the reservation just
before RPC admission. It anchors the rolling window and cooldown to actual
dispatch time, so unlocking multiple pending hooks cannot send a burst.
Clock rollback cannot open the cooldown early.
The guard stores at most three reservation keys/timestamps and submission bits,
the current turn's counter, and its last attempt, dispatch and suspension times in a PwrAgent-owned row per thread. This
bounds automatic recovery injection; it is not an account-wide token budget
for the worker's independently authorized work.

Each hook retains only its latest completion, consumed item IDs within that
turn, and the existing claim/evidence fields. A compare-and-swap claim
arbitrates owners; per-event message-origin receipts distinguish recurring
deliveries. After a crash, a receipt rearms the recurring hook; an uncertain
claim requires review instead of retrying a possibly accepted steer.

The checked-in `compaction-recovery-eight-completions` budget measures 32
commits for eight eligible completions and 160 duplicate pairs: four
commits per completion, including atomic reservation and final RPC admission,
with zero start/duplicate or idle timer writes. Observed WAL was 267,800 bytes
(about 33,475 bytes/completion). At eight workers each compacting once per ten
minutes, 0.0533 commits/second × 8,369 bytes/commit × 86,400 seconds projects
to **38.6 MB/day**. This is the coordinator's incremental
write cost; existing steering/message-origin persistence keeps its own
budgets. Registration adds one transaction. Cooldown suppression adds zero
writes; a circuit trip plus an explicit operator rearm has its own budget.
Releasing two busy reservations costs four commits total: one dispatch and
one cooldown skip. Repeated availability notifications add no further writes.
The guard table is additive and introduces no timer.

## Choosing a wait

Use `watch_thread_pull_request` for CI or merge notifications on this thread's
attached PR. Follow `prAutomation.guidance` for Auto-fix PR coordination.
Use `manage_thread_dependencies` (**Continue After…**) when work should resume
after a local or peer turn ends, or after a local thread’s CI passes or its PR merges. Several
prerequisite PRs belong in one registration with `mode: "all"`. Start with
`search_threads` and `contentMode: "metadata"`. Confirm each candidate's PR
attachment with `get_thread_status`. If an owner is still unconfirmed, repeat
the search with `contentMode: "available"` and verify the attachment before
registering the wait.

For example, "after #9, #10, and #11 merge, rebase #12 and update its tests"
is a dependency on three owning threads with `when: "pr_merged"`, plus that
follow-up as `continuation`. Do not replace it with a Job Monitor running
`gh pr view` every fifteen minutes. Dependencies reuse PR status updates and
spend no model turns while waiting, even if merging takes days. They schedule
the follow-up, but do not merge the PRs or enforce their merge order.

A GitHub Actions run or GitLab pipeline that no PR check covers, such as a
tag-push release or a manual dispatch, is a `ci_run` condition. Do not start
a Job Monitor to poll `gh run view` or `glab ci status` for it.

Reserve `create_monitor_delegation` for long jobs that PR watches and local
thread dependencies cannot cover. Confirm a wait was registered, finish any
unrelated work, and end the turn.

## Waiting until work is done

A completed turn is a scheduling event; it does not establish that another
thread has finished its work. For work that is done only when someone says
so, use a `marked_done` condition. It names a thread on this instance, a
thread on a connected peer (`target: { scope: "remote", instanceId }`), or
work outside PwrAgent (`threadId: ""` with a `subject`). It is met only by
`action: "mark_done"`, from the operator's **Mark Done…** or an agent, with
an optional note. A finished turn, idle state, or disconnection never marks
it done. Settle and Archive do (see below). PR milestones stay on the
waiting thread's own instance.

### Waiting for a peer's turn

Use `turn_completed` with an explicit backend, thread ID and
`target: { scope: "remote", instanceId }` for a turn on a connected peer.
Supply `turnId` to watch an exact turn. Otherwise registration pins the
owner's active or latest turn, including a turn that finished before
registration. Failure, interruption and cancellation follow the same
failure policy as local turns. The worker has no sign-off step.
When `send_message_to_thread` returns `queueStatus: "queued"`, its ID
identifies the queue entry. Wait for the actual provider turn to start
before registering, or arrange explicit sign-off with `marked_done`.

The waiting owner subscribes to navigation for prerequisite threads and
their owner-local ancestors before checking the pinned turns again.
Ancestor settlement therefore reaches even a viewer with no sidebar open.
Settlements and parent changes recheck only watched threads in the
affected trays. A refresh retains known ancestor subscriptions if the
owner read fails. Terminal invalidations, reconnects and gaps in a
sequenced stream trigger a fresh `read_turn` through
`backend.manageThreadDependencies`. The owner answers with turn IDs and
statuses in provider order, the active ID, ancestor identities and any
settle or archive state. A recent terminal event can precede provider
replay. For rolling plans the requester supplies prior pins so the owner
can page back to compare their order.

The waiting owner restores subscriptions from durable waits at startup.
Catch-up combines queued hints and shares reads of each pin. Hints
arriving during a read start a new batch because the response may already
be stale. When a read reveals a new ancestor, only unresolved turns need
a second read after subscription. Up to four reads run per peer outside
the local event queue. The coordinator checks the stored wait again before
delivery. A failed pinned read gets one recovery attempt without polling.
The prerequisite owner must support `thread_dependency_turns_v1`, Continue
After, turn control, navigation and event subscriptions. An unavailable
owner prevents registration. A later disconnect leaves the wait intact.

### When a prerequisite thread is settled or archived

Settle and Archive are the operator saying a thread is finished, and no wait
keeps waiting on a thread that ended. Every condition naming a settled or
archived thread on this instance is decided at once:

| Condition | Decided as |
| --- | --- |
| `marked_done`, `turn_completed` | Met, with a note to check the outcome (`markedDoneBy: "settle"` or `"archive"`) |
| `ci_passed`, `pr_attached`, `pr_merged`, `pr_terminal` | By the PR this owner last saw, by its remembered URL: a merged PR whose head passed CI meets `ci_passed`. A PR short of the milestone, or no PR, fails with `Settled before its PR passed CI` (or `Archived …`) |
| `merge_build` | A merged PR keeps its build watched by URL; otherwise it fails as above |

The PR's own status decides even after archive drops the thread's PR
attachments, so a wait on merged, green PRs fires instead of reading
`Waiting for a primary-workspace PR`. A failure caused by the thread ending
is never one a CI repair can clear, so `onFailure: "wait"` does not keep it
open. The waiting thread's own conditions follow its own rules: archiving it
retires its waits, and Settle stops them. Peers' `marked_done` waits on a
settled or archived thread are marked done through the owner, including for
a peer that reconnects later. The owner checks archive and settle state
whenever it evaluates a wait, so a restart, an archive the provider reported
or a wait registered afterwards is decided the same way.

### Telling the prerequisite thread

A thread named by a `marked_done` condition does not see the wait unless
something tells it. An orchestrator that hands work to new threads and then
waits on them cannot rely on each worker loading the dependency tool. So the
owner of the prerequisite thread tells it once, in its own transcript, with
a notice labeled **PwrAgent System - Continue After**. Every waiting
registration naming the thread that it has not been told about goes into one
notice. Each line names the waiting thread and the exact
`manage_thread_dependencies` call to make (`mark_done` with `dependencyId`,
`conditionIndex`, `brief: true`, and `federationTarget` for a peer's wait),
and the notice asks for a short note and a one-sentence reply.

- **What it costs.** The notice starts a turn on the prerequisite thread, and
  every request of that turn replays the thread's context. Cached input is
  cheap; what counts is uncached input, which is the notice, the tool's
  answer and the reply, plus the whole context if the provider's prompt
  cache has gone cold. So the notice is short (about 250 tokens), `brief`
  makes `mark_done` answer with only the marked wait, and a thread is told
  only while its cache is warm: right after a completed turn, or within five
  minutes of it (`DEPENDENCY_NOTICE_WARM_MS`). A colder thread is told after
  its next turn. See [Notice cost](#notice-cost) for measurements.
- **When.** After the thread's turn completes, on an idle, unlock or queue
  event while it is still warm, and right after a registration names a
  thread that is idle and warm.
- **Only an idle thread whose latest turn completed.** A running turn, a lock,
  an archive, a workspace move, a closed restart gate, or a latest turn that
  failed or was interrupted answers busy, and nothing is recorded. A notice
  never joins a running turn, and an interrupted thread stays stopped until
  the operator resumes it. A paused project holds or drops the notice by its
  wake-up policy, as it does a Continue After wake, and either counts as told.
- **Once.** The notice is recorded as `notifiedAt` on that condition's
  evidence, one commit per wait and prerequisite. Later turns, including the
  turn the notice starts, tell nothing more. A wait that was marked done, and
  a thread waiting on itself, are never told. A crash between the notice and
  its record can tell the thread a second time.
- **A peer's wait.** A wait on another machine that names a thread here with
  `target` joins the same notice. The waiting machine asks this owner to
  check that thread when it registers the wait (`check_notices`), and this
  owner checks the waits a peer keeps on its threads when that peer
  reconnects, so a thread that already finished its turn, or a wait made
  while the machines were apart, is told if the thread is still warm. After
  that, this owner looks up peers only when such a thread completes a turn,
  from one listing per connected peer (the short-lived snapshot Settle and
  the windows use); a turn of a thread no peer wait names costs no listing.
  It then sends `record_notice` to the wait's owner, which records
  `notifiedAt` the same way. The record is sent after the notice, outside
  the coordinator's queue, and this owner also remembers in memory which
  peer notices it sent, so a record the peer refuses or never receives does
  not tell the thread again in this run. Only an owner that advertises
  `thread_dependency_notices_v1` is asked or asks, and only the machine a
  condition names may record its notice. A peer without the capability
  keeps its wait untold. A `subject` is never told.
- **A replaced wait.** A rolling re-registration that replaces a wait with
  the same plan on later turns carries each `marked_done` prerequisite's Mark
  Done, or else its notice, into the replacement in the registering
  transaction. A worker is not asked again for a judgement it made, and is
  not told again about a plan it was told about.

The dialog's activity lines read each prerequisite thread at most once per
ten seconds (`PREREQUISITE_ACTIVITY_TTL_MS`), sharing a read in flight, and
any event for that thread drops its entry. A wave of N workers marking done
while the dialog is open costs N reads, not one per worker per refresh.

The notice does not replace a handoff prompt that says when to mark done;
it covers the worker that was not told. A thread marks done only when its
work is finished, never to acknowledge the notice. The rule is a model test,
`thread-dependency-prerequisite-notice.property.test.ts`: once a named
thread's latest turn completed and it is idle, unlocked and warm, it has been
told about each waiting registration, and no registration tells it twice.
`thread-dependency-peer-notice.property.test.ts` states the same rule for a
peer's wait across registration, record loss, disconnects and reconnects,
and `thread-dependency-rolling-notice.property.test.ts` for a plan that a
rolling re-registration replaces, over the real SQLite store.

#### Notice cost

Measured on 2026-12-11 with read-only worker threads (about 28k tokens of
Codex context and 90k of Claude context), each told seconds after its task
turn ended, so its prompt cache was warm. Both workers marked the wait done
correctly every time. "Before" is the first notice: a longer text, and a
`mark_done` answer that listed every registration on the waiting thread with
its plan. "After" is the notice described above, sent by the owner itself.

| Notice turn | Model | Uncached input | Cached input | Output |
| --- | --- | ---: | ---: | ---: |
| Codex, before | gpt-6.1-terra | 17,357 | 129,792 | 254 |
| Codex, after | gpt-6.2-sol | 5,054 | 119,808 | 757 |
| Claude, before | Opus | 27,324 | 317,397 | 924 |
| Claude, after | Opus | 10,970 | 257,723 | 619 |

Claude Code loads PwrAgent's tools on demand, so a Claude thread first loads
the `manage_thread_dependencies` definition with `ToolSearch` (about 3.6k
tokens) before it can call `mark_done`. Codex lists its tools up front and
skips that load. About 1k of each turn is the end of the previous turn,
which the thread's next turn would pay anyway. A thread told after its cache
went cold would pay its whole context uncached, which is why a cold thread
waits for its next turn instead.

### Holding a wait open

A prerequisite thread that stops before its work is finished says why with
`action: "hold"`: the same `dependencyId`, `conditionIndex` and
`federationTarget` as `mark_done`, a required `note` of at most 500
characters, and `blockedOn: "operator"` when only the operator can unblock
it. Without it, the waiting thread and the operator see only "not marked
done", and a child waiting on a review only the operator may start, while
its parent waits on the child, deadlocks silently.

- **Stored on the condition's evidence** as `hold: { note, blockedOn?,
  heldBy, heldAt }`, beside `notifiedAt`. Re-evaluation keeps it; turn ends,
  availability and notices never rewrite it.
- **Never satisfies the wait.** A later hold replaces the earlier one; the
  same hold again writes nothing. A rolling re-registration of the same plan
  keeps the newest hold, as it keeps a notice record. `mark_done`, Settle and archive replace
  the waiting evidence, so the hold ends with it. A finished prerequisite
  or a wait no longer waiting refuses a hold.
- **Across machines.** A hold on a peer's wait crosses like `mark_done`,
  with `blockedOn` among the forwarded fields, but only to an owner that
  advertises `thread_dependency_holds_v1`; an older owner is never sent one.
- **Shown in Continue After** under the prerequisite's activity line: "Waiting
  on you since 10:46 AM: …" when only the operator can unblock it, "Held
  since 10:46 AM: …" otherwise.

#### Requests to the operator

A hold with `blockedOn: "operator"` asks the operator to act on the
prerequisite thread, so that thread shows the request. The waiting
thread shows it too, and each says whether it is blocking or blocked. Only the
prerequisite counts in Attention. The hold on the wait stays the only record. Every surface below reads it again and stores no copy,
so a changed or ended hold withdraws the request everywhere.

| Thread | Row | In the thread |
| --- | --- | --- |
| Prerequisite, which asks | `dependencyBlocked`: an Attention member, with a "Waiting on you" chip | "This thread is blocking …", the note, "Review…" and "Release wait…" |
| Waiting | A quiet "Blocked" chip | "This thread is blocked by …", the same note, "Open request" and "Release wait…" |

- **One request per note.** Several waits held with the same note on one
  thread are one request that names every thread it blocks. Different notes
  stay separate.
- **Releasing is its own action.** "Release wait…" confirms first, then marks
  the prerequisite done as the operator (`mark_done`). It does not do what the
  thread asked for. "Review…" opens the review panel and leaves the wait alone.
- **An optional notice.** While `general.operator_request_notices` is on (the
  default), a request the operator has not seen raises a notice in the
  corner. "Open request" opens the prerequisite thread. Opening or closing the
  notice records only that it was seen, in the viewer's
  `operator_seen_items`, so the request, the row mark and the wait stay. The
  key names the thread and `heldAt`: a restart does not raise the notice
  again, and a new hold does. Opening the prerequisite thread also counts as
  seeing it.
- **Across machines.** The wait stays with its owner. An owner that advertises
  `thread_dependency_requests_v1` reads the waits its peers keep on its
  threads, and marks its own rows from them. The waiting thread's owner sends
  it a `check_notices` when a hold changes, and it reads again when a peer
  connects. A reading is kept while its peer is away and dropped when the peer
  is revoked. Both calls go through `PeerCalls`: a burst of changes shares one
  call every 150 ms, since one listing covers them all, and a connected peer
  that does not answer is tried again for a few minutes, further apart each
  time. The last reading stays in place meanwhile. Shutdown ends these calls
  and retries before it stops the Federation runtime, since a failed call reads
  that runtime; peers read again on the next connection.
- **When the prerequisite cannot show it**, the waiting thread does. This
  covers a prerequisite that names a `subject` instead of a thread, and one
  whose owner lacks the capability or has not connected since this owner
  started. The waiting thread then wears `dependencyBlocked` and gets a
  Waiting on you card with the hold's note. The card's Release wait
  (`mark_dependency_done`) marks that prerequisite done; Dismiss only hides
  it. Each card names one hold
  (`marked-done-hold:<wait>:<condition>:<heldAt>`), so a dismissed card stays
  dismissed until the prerequisite holds on the operator again. A lifted hold,
  Mark Done, Settle, an ended wait, or an owner that can now show the request
  withdraws it. Agents can neither raise nor edit one, and messaging offers
  its Release wait under `message.reply`.

See [Attention lens](thread-navigation-rules.md#attention-lens).
`threadDependencyRequestShownOnPrerequisite` decides which thread shows a
request.

The rules are a model test, `thread-dependency-hold.property.test.ts`, over
holds, Mark Done, Settle, turn ends and cancels on waits of either mode, and
`thread-dependency-hold-cards.test.ts` for the cards.
`thread-dependency-operator-requests.model.test.ts` checks where a request
shows across two machines through repeated holds, several waiting threads,
restarts, disconnects and older peers. The
`thread-dependency-hold` write budget is one commit per changed hold, and
`thread-dependency-hold-card` one commit to raise a card and one to withdraw
it.

When supervising a local child investigation, register `mode: "any"` with
`marked_done` and `pr_terminal` on that child. After registration, check once for an explicit completion report
the child made before the wait existed. Record it with `mark_done` if the
wait is still waiting. Ask the parent to read the
child's report and verify outstanding work. One registration admits one
reassessment whether the child reports first or its PR ends first. A strict
sign-off stays on a separate `marked_done` wait, with its own merge hold if
required.

`holdMerge: true` refuses merging the waiting thread's PRs, and any PR
attached to it, while the wait is waiting or ready. Merge cards and the
`merge_pull_request` tool both check it just before the provider write.
Rebase, CI repair, review, and conversation continue. With
`deliver: "operator"`, `steps` (up to twelve) become the reminder card's
checklist. This replaced Wait Until Done (v1.3.13–14); waits made there were
not carried over.

A waiting thread on a peer is managed on its owner: the request carries
`federationTarget` and crosses as `backend.manageThreadDependencies`, gated
on the `thread_dependencies_v1` capability and `turn_control`. `list` also
returns `peerDependents`, the waits connected peers keep on this thread, so
the prerequisite's side can mark them done. Peers that do not answer are
left out.

## Registering a dependency

```json
{
  "action": "create",
  "conditions": [
    { "backend": "codex", "threadId": "foundation", "when": "ci_passed" }
  ],
  "mode": "all",
  "onFailure": "wait",
  "continuation": "When the foundation PR passes CI, rebase this branch onto its head and switch the upgrade to its new retry helper."
}
```

`continuation` is required on every create, from an agent or from the desktop
dialog. It is what the resumed turn should do, written for a reader without
the registering conversation, which may be compacted by then. The continuation
prompt leads with it on success. On failure the prompt asks for a failure
report and quotes the plan as work not to start. A registration saved before
the field was required has none; its prompt asks the thread to continue the
previously authorized work.

`backend` and `threadId` identify the waiting thread and default to the
trusted calling thread. `action: "list"` returns its registrations and
evidence, plus `dependents`: active registrations on other threads that wait
on this one. `action: "cancel"` requires `dependencyId` and cancels a
registration before admission. A condition may carry a display-only `title`
(at most 200 characters). It is excluded from deduplication, and the
continuation prompt names the prerequisite by it. When an agent omits it,
PwrAgent saves the thread's current title at registration.

The desktop uses the same service from **Continue After…** in a sidebar
thread's menu, beside **Lock Thread…**. It is offered only for threads this
window owns; a peer's thread is managed on its owner. The item shows the
thread's waiting count, and it opens a dialog on the thread's registrations,
or on the add form when there is nothing to show. In the form, searching
adds a prerequisite row per chosen thread, each with its own condition;
threads already waiting on this one are not offered. **Instructions** are
required. Active registrations show one line per prerequisite with its state
and the registered plan, and finished ones collapse under **History**. A
local `marked_done` prerequisite that is not yet marked done shows its
thread's activity. The dialog's `list` sets `includeActivity`, and only then
does the owner read those threads; the result is never stored. A peer's
prerequisite shows only `Not marked done · told at 10:42 PM` once its owner
has told it:
`Working · not marked done`, or `Idle since 10:41 PM · not marked done`,
followed by `told at 10:42 PM` once PwrAgent has told that thread about the
wait. An idle line means the work may be finished and not reported: use
**Mark Done…**, or Settle or archive the prerequisite thread. The
prerequisite thread lists its dependents under **Waiting on this thread**,
and every change notifies the waiting thread and each prerequisite thread.

A card whose prerequisites all show met but whose wait has not fired reads
**All N met · Not resumed yet**, or **Not reminded yet** for a reminder. Any
waiting or ready card says why its turn has not started: CI is being
rechecked, the thread is in a turn, a delivery needs review, PR watches or
background pull request status are off, a stack holds the PR, or PwrAgent is
still starting. The owner keeps
that reason in memory and adds it to list responses as `admission`; it is
never stored, and a change to it notifies windows without a database write.

Uncertain deliveries leave the card list for one **Delivery review** section
above it. Claims are grouped by exact error, and each group prints its error
once in full, with its count and time range. A disclosure lists every
registration in the group: its id, prerequisites, plan and time. The operator
selects groups, then **Dismiss N Reviewed…** opens an inline confirmation that
states what dismissal does: the claims move to History, a continuation that
did start keeps running, and nothing is cancelled or sent again. One request
(`action: "dismiss"` with `dependencyIds`) retires the selection in one
immediate transaction, all or none. Bulk dismissal is the operator's; the
agent tool keeps single `dependencyId` dismissal, and the owner refuses
`dependencyIds` from an agent. A wait replaced by a newer registration appears
in History as **Replaced**.

A sidebar row with active registrations carries a chip: progress such as
`1 of 2` for one registration, a count for several, and a red
**Check delivery** label when a delivery needs review, with a count when several
deliveries need review. This means admission could not be confirmed; it is not
ordinary waiting. While reviews exist, the tooltip groups them by exact error:
one clipped line per cause, at most three, with the remainder counted. Without
reviews it previews at most two registrations and three prerequisites each,
and reports omitted counts. Clicking the chip opens the dialog. The chip reads
`action: "active"` from the desktop window's IPC channel, which lists every
active registration without its continuation text; agents cannot call it. A
continuation turn is labeled **Continue after** in the transcript.

## Delivery target

`deliver` chooses who acts when the dependency fires:

| `deliver` | On delivery |
| --- | --- |
| `agent` (default) | Submits a continuation turn to the waiting thread. |
| `operator` | Raises a reminder to-do card on the waiting thread. No model turn starts. |

Agents should choose `operator` when only the human can do the follow-up. A
manual approval, a decision, a deploy the agent cannot run, and telling
someone are all examples. Registrations made before this field existed have
no `deliver` and resume the thread. The target is part of deduplication, so
the same prerequisites can both resume the thread and remind the operator.

The card's title joins the fired prerequisites and the continuation, such as
`#2999 merged: call mom and tell her I'm her hero again`. A PR prerequisite
is named by its PR number. Other prerequisites use their saved title, or the
thread id when no title exists. More than two fired prerequisites become
`3 prerequisites met`. The title is clipped to the 120-character to-do limit.
The detail lists every prerequisite with its state, reason and PR URL. When
the title was clipped, the detail starts with the whole continuation.
Without a continuation, the title is the prerequisites alone.

`handoff: true` (operator delivery only, and it requires a continuation)
gives the card a **Start thread** action whose prompt is the continuation, so
the operator can pass the work to an agent with one click. That card's kind
is `handoff` rather than `reminder`.

In the **Continue After** dialog, the form's **When met** choice switches
between **Resume this thread** and **Remind me**. **Remind me** relabels the
required text field **Reminder** and offers the Start thread option. Each card
names its target beside the status: **Resumes this thread** or **Reminds
you**. The sidebar chip's tooltip ends with "Then reminds you." for an
operator registration.

### Failures

Failure follows the same policy as agent delivery. `onFailure: "wait"` keeps
a CI failure or conflict waiting for its repair. A terminal failure, or any
failure under `notify`, raises the card once. Its title names the failure,
for example `#2999 failed: PR closed without merging`. The continuation
appears in the detail as `Not started: …`, the same contract the agent prompt
keeps: the plan is shown and not begun. A failure card never carries Start
thread, even with `handoff`, because one click must not start work whose
prerequisite failed.

### Exactly one card

The card insert and the dependency's `ready` → `delivered` compare-and-swap
commit in one immediate SQLite transaction. A process that loses the claim
rolls its card back with it. A crash leaves either both or neither. A turn
needs an uncertain `dispatching` state because backend admission has no
idempotency key. Operator delivery has no such state, so there is nothing
to review or dismiss afterwards. Async lookups (the waiting thread's
workspace and project, for Start thread) run before the transaction. A claim
that changes during them simply fails the swap.

Two keys identify the card. `key` is `dependency:<id>`, which follows the
to-do convention that re-adding a key updates the card in place. The open-key
index frees a key once its card is resolved, so the card also stores
`dependency_id`. That column's unique index (schema v78) holds even after the
operator resolves or dismisses the card, and raising again for the same
dependency returns the existing card unchanged. These cards skip the
twenty-open-card cap. The cap stops a looping turn calling `add_todo`.
A dependency fires once, after a prerequisite event, and a thread holds at
most thirty-two active registrations. Operator delivery does not wait for an
idle consumer, because it starts no turn.

## Conditions

| `when` | Readiness |
| --- | --- |
| `turn_completed` | The pinned turn completed successfully. Omitted `turnId` pins the current or latest turn during registration. Failed/cancelled turns report failure. |
| `pr_attached` | A reviewable primary-workspace PR exists. Drafts remain pending. |
| `ci_passed` | Fresh status for the current head reports passing checks with no checks still running, no conflict, and no draft. A merge alone does not prove CI passed. |
| `pr_merged` | The selected PR merged. Closure without merging reports failure. |
| `pr_terminal` | The selected primary-workspace PR merged or closed without merging. Either event satisfies the condition and its evidence identifies which occurred. The observation survives a reopen while delivery waits. |
| `marked_done` | Someone sent `mark_done` for this condition. Nothing else satisfies it. |
| `ci_run` | The run reached a milestone in `ciRun.on`: `approval_gate`, `job_failed` or `finished` (all three when omitted). A finished run always ends the wait. See below. |
| `merge_build` | The PR merged and every check on its merge commit, on the branch it merged into, finished. Any failed check fails it. May name the waiting thread itself. See [Merge builds](#merge-builds). |

A prerequisite can be registered before its PR exists. Omitted `prUrl`
selects the first unambiguous primary-workspace PR and retains that identity.
Multiple PRs require an explicit URL. Omitted `headSha` follows the current
head; an explicit head fails if superseded. All evidence is rechecked before
admission, so an earlier green head cannot release a busy consumer later.

`mode` is `all` by default; `any` releases on the first satisfied condition
and fails only when every alternative has failed. `onFailure: "notify"`
resumes once to report failure, with instructions to keep dependent work
blocked. `wait` tolerates CI failures/conflicts while repair proceeds, but a
closed PR or failed turn is terminal. The UI defaults to waiting through
repairs; the tool defaults to reporting failure.

## CI runs without a PR

A `ci_run` condition names one GitHub Actions run or one GitLab pipeline by
URL, with `threadId: ""` and the waiting thread's `backend`:

```json
{
  "action": "create",
  "conditions": [{
    "backend": "codex",
    "threadId": "",
    "when": "ci_run",
    "ciRun": {
      "url": "https://github.com/acme/app/actions/runs/8841207733",
      "on": ["approval_gate"],
      "environments": ["production"]
    }
  }],
  "continuation": "Report the gate and its reviewers to the operator."
}
```

- **Milestones.** `approval_gate` means the run waits on a deployment
  approval (GitHub's `pending_deployments`), optionally limited to the named
  environments. `job_failed` means a job in the latest attempt failed while
  others may still run. `finished` means the run concluded `success`.
- **A finished run always settles the wait.** Success satisfies `finished`.
  Any other conclusion, or a success when `finished` was not requested, fails
  the condition, because the milestone can no longer happen.
- **One-shot.** A wake after a gate does not keep watching. Register a new
  `ci_run` wait for the finish. An agent never approves a deployment; only
  the operator can, from the card (see
  [Approving a GitHub gate from its card](#approving-a-github-gate-from-its-card)).
- **Registration reads the run once.** A URL it cannot read is refused. A run
  already at a requested milestone fires at once. A re-run is followed through
  its latest attempt.
- **Host.** The URL must be one of:
  - `https://github.com/<owner>/<repo>/actions/runs/<id>`
  - `https://gitlab.com/<group>/<project>/-/pipelines/<id>`, with any depth
    of subgroups
  - the GitHub path on a GitHub Enterprise Server host the operator
    authorized (see [GitHub Enterprise hosts](#github-enterprise-hosts))

  github.com and gitlab.com are the same origins as automatic transcript PR
  reads. Self-managed GitLab hosts are not supported.
- **Wake context.** The continuation prompt lists the run, each pending gate
  with its reviewers, job counts for the latest attempt, and each failed job
  with its failed step and URL.

### GitLab pipelines

A pipeline is read through `glab api` and reported in the same terms as a
GitHub run, so one rule decides every wait (`evaluateCiRunCondition`).

| `ciRun.on` | GitLab |
| --- | --- |
| `approval_gate` | A deployment to a protected environment that is `blocked` on approval, named by its environment, with its approval rules as reviewers. Also a manual job that can be played now, named by the job. |
| `job_failed` | A job with status `failed`, unless it has `allow_failure`. Retried jobs are left out. |
| `finished` | The pipeline's final status: `success` or `skipped` passes, `failed` or `canceled` fails. |

- `ciRun.environments` matches a gate's name: the environment of a blocked
  deployment, or the name of a manual job.
- A pipeline can end `success` while an optional manual job still waits. A
  wait that asked for `finished` reports the finish. A wait that asked only
  for `approval_gate` reports the gate.
- An `allow_failure` job that fails is counted among failed jobs and wakes
  nothing, because its pipeline still passes.
- Each check reads the pipeline, its jobs, and the project's 100 newest
  blocked deployments. A manual trigger job is read only when the pipeline is
  `manual` and nothing else explains it. A project whose token cannot list
  deployments reports manual jobs only.
- Deployment approvals need GitLab Premium or Ultimate. Without them only
  manual jobs are gates.

### Approving a GitHub gate from its card

A delivered `approval_gate` raises a reminder card and an approval notice.
Both keep **Review on GitHub**. When the card's owner saved each gate's
environment id with the run's attempt and head commit, they also offer
**Approve**, which asks once more before it sends anything. No agent tool
reaches this action, and it calls GitHub's
[review pending deployments](https://docs.github.com/en/rest/actions/workflow-runs#review-pending-deployments-for-a-workflow-run)
endpoint only for a required-reviewer gate.

- **The owner acts.** The request goes to the card's owning instance, over
  `threadTodos.reviewCiDeployment` for a peer (`turn_control`), and uses
  that owner's `gh` sign-in through its forge client. A viewer's card from an
  owner that predates this has no environment ids and offers GitHub only.
- **What the operator saw.** The request carries the card's repository, run,
  attempt, head commit, environment names and ids. The owner refuses it
  unless its stored card says the same, then approves its own stored copy.
- **Fresh reads, gates first.** Immediately before writing, the owner reads
  the pending deployments, then the run. Pending deployments name no attempt,
  and a rerun keeps the environment ids, so the run read last proves the gates
  still belong to the reviewed attempt. The write happens only when the run is
  in the same repository, attempt and commit and still `waiting`, and every
  reviewed environment is pending with the same id and name and
  `current_user_can_approve: true`. Only those environment ids are approved.
- **Policy.** The click is the operator's consent, so `ask` and `auto` need
  no further card. Forge tools switched off, or **Approve and merge** set to
  Off, refuses the approval, and so does GitHub turned off in Settings → Git.
- **Refusals.** A refusal from the owner or GitHub stays on the card as its
  error, and the notice shows it. The card stays open, and **Approve**
  tries again. A request that no longer matches the card is refused before
  GitHub is asked, and the surface that sent it says so.
- **Reconciliation.** While an approval card is open, its owner keeps reading
  the run and its gates (no jobs) on the CI-wait schedule and gate. The card
  is marked done when the run finishes or none of its environments is still
  pending, however that happened: from PwrAgent, on GitHub, or by another
  reviewer. A rerun that stops at the same gate keeps the card open; its
  Approve then refuses the new attempt, and Review on GitHub shows it.
  A card that waits on two runs closes when both have settled. A check that
  still waits writes nothing; settling commits once.

### GitHub Enterprise hosts

An agent supplies the run URL, and a read sends the operator's `gh`
credentials for that host. A login alone is therefore not authorization. The
operator turns on **Allowed** for each server under **Settings → Git →
GitHub Enterprise hosts**. The list shows the servers GitHub CLI knows and the
hosts saved in the profile's `config.toml`. Sign in to other servers in Terminal
with `gh auth login --hostname <host>`, then click **Re-check**.

```toml
[git]
github_enterprise_hosts = ["github.example.com", "ghe.internal.example:8443"]
```

- An entry is one exact hostname, with its port when the server uses one. A
  run URL's host must equal an entry. There are no wildcards, and an entry
  never matches a subdomain.
- Entries that are not a bare hostname are ignored, and so is a name without
  a dot. `:443` is the default port and is dropped. At most 16 are read.
- The key takes effect at the next registration or check; no restart is
  needed. Removing a host stops reads of its waiting runs at once. Those
  waits then end with a failure after 24 hours.
- Reads use `https://<host>/api/v3` and the active GitHub CLI account by
  default. Choose a specific account to pin it. The pin is saved separately
  under `[[git.github_enterprise_accounts]]` as a `host` and `login`. A missing
  pinned sign-in fails the read. A deployment approval from a CI card
  uses the selected credential for both its preflight and approval.
  PwrAgent stores only the account name.
- An unpinned host can use `GH_ENTERPRISE_TOKEN` or `GITHUB_ENTERPRISE_TOKEN`
  when `GH_HOST` names that exact host. For a server on a nondefault port,
  include the port in `GH_HOST` in the environment that launches PwrAgent.
  Settings identifies an environment token by its variable name.
- The list authorizes `ci_run` reads only. It does not change automatic
  transcript PR reads, which stay on github.com and gitlab.com.

### Polling

Neither forge sends events for a run without an installed app or webhook, so
the main process polls. The poller keeps one timer for all waiting runs: every 30 seconds for
a run's first ten minutes, then every two minutes. Each GitHub check reads the run,
its latest-attempt jobs, and, while the run is waiting, its pending
deployments. Requests go through the forge client's admission and token
bucket. No model is involved.

The poller runs only while background PR polling is enabled and the waiting
thread's project allows PR watches, the same gate as PR conditions. With PR
polling off, registration is refused, as it is for a PR prerequisite.

A failed check keeps the last observation and marks it stale. A passing
failure, such as a rate limit, keeps the wait waiting. A run that is gone ends
the wait with a failure after three consecutive `not_found` checks. Any other
failure that lasts 24 hours does the same, so no wait polls forever. A gap of
more than 15 minutes between checks, such as sleep or a paused project, starts
the count again, so unchecked time never ends a wait. The count lives in
memory, so a restart also starts it again.

Windows hear about a changed check at once and an unchanged one at most every
2 minutes, because each announcement refreshes every window and peer.

A future PwrAgent GitHub App should replace this polling with `workflow_run`
and `deployment_review` webhooks.

### Storage

The latest observation lives in coordinator memory only. The stored evidence
for a waiting run is a fixed `Waiting for run <id>` line, so an unchanged
check writes nothing. `list` responses and the Waiting For panel are decorated
from memory with the run's status, job counts and check time. After a
restart, the first check restores them.

The renderer shows the wait in the Waiting For panel's **CI runs** group and
in Continue After, with the run's link and a Cancel action. An agent
registers these waits. The dialog does not offer a form for them.

## Merge builds

A PR that passes CI alone can still break its target branch once merged
beside others. A `merge_build` condition waits for a thread's PR to merge,
then for the build of the merge commit (the squash commit for a squash
merge) on the branch it merged into. Until the merge it reads exactly as
`pr_merged`. After it, the owner asks the forge once for the merge commit and
base branch (`PullRequestTerminalDetails`, cached per merge) and reads every
check on that commit from the main process every minute for ten minutes,
then every 2 min. GitHub reads the latest check runs
(up to 300) and the combined commit statuses; GitLab reads the pipelines for
the commit on the target branch, one check each.

GitHub can finish a workflow without starting or concluding some of its
jobs. Once the settlement window has elapsed, if only GitHub Actions checks
remain queued and nothing is running, the owner reads one page of up to 100
workflow runs for the observed SHA. Watches and report enrichment share
the listing and its index. To resolve queued checks, the listing request
must have started after every check page in that poll was fetched. A fresh
page therefore forces a refresh even if the older listing is still cached
or in flight. Concurrent watches can join the same refresh.

The current attempt must own the check suite on that SHA. Run and attempt
IDs in job links must agree. An active attempt of any workflow represented
by the checks keeps the wait open, even if its jobs still show an earlier
success. If an attempt number is missing, the owner retries instead of
assuming an older numbered attempt is current.

A completed workflow replaces its stale queued checks with one workflow
result. The notice links to the run and preserves any actual failed jobs.
A queued job alone provides no evidence of a failed step or a runner problem.
Other workflows and pending commit statuses still block settlement. A missing
or ambiguous owner, an unrecognized terminal result or an unavailable Actions
listing uses the existing unreadable-check retry window. A day of continuous
read failures reports a diagnostic. Time alone never resolves a queued job
as a success or failure.

The checks decide the outcome once none is queued or running:

- Any failed check (failure, timed out, startup failure, action required,
  error, or an unknown conclusion) fails the wait. The notice groups linked
  failed checks by GitHub Actions run when identified and lists checks whose
  workflow is unknown. A settled failure can read the same page of workflow
  runs to add names and trigger events. This optional lookup runs outside the
  serial polling loop and has 750 ms to enrich the report before it uses the
  available job and run links.
- The wake asks the agent to verify aggregate checks against their linked job
  evidence and report what failed in each run. If the PR head passed, the
  agent compares the relevant workflow on the head, the observed target-branch
  commit, and the previous target-branch build. It labels unconfirmed causes
  as hypotheses and repairs only in a new PR it was already authorized to make.
- Cancelled checks with nothing failed mean a newer push to the branch
  replaced the build. The owner then follows the build of the branch head,
  when that head contains the merge commit (GitHub's compare reports it
  `ahead`; GitLab's merge base is the merge commit). That build decides the
  same way, and the wake says its checks are from a later commit, which may
  carry the break. At most three cancelled builds are followed
  (`THREAD_DEPENDENCY_MERGE_BUILD_MAX_FOLLOWS`); a build still cancelled
  after that, or with no newer head that contains the merge, counts as a
  pass. Following costs a branch read and a compare only when a build was
  cancelled, then the same per-check reads on the followed commit, through
  the same poller. It never looks at other PRs.
- A finished build is believed only a minute after the merge, because a slow
  workflow can register its first check after a fast one finished. Without a
  merge time from the forge, these windows run from the first check, and a
  followed build's run from when it was followed.
- No check within 20 minutes of the merge, a closed PR, a merge commit the
  forge answers without for three reads, or a day of unreadable checks fails
  it. A merge details lookup that fails (a rate limit, a network error) is an
  unreadable check, not a missing commit.

Waiting evidence is constant (`PR merged; waiting for its merge build`), and
the latest check, including the commit followed so far, lives in memory and
decorates list responses and the windows' `active` list, as `ci_run` does, so
checks write nothing. A restart forgets a followed commit and starts again
from the merge commit, which costs one more follow. A merge build never holds a merge
(`holdMerge` is refused). A thread waiting on its own merge build adds no
wait-cycle edge; a wait on another thread's merge build is an edge, and lists
the waiting thread as that thread's dependent, as a merge wait does.

`wakeOn: "failure"` ends a wait quietly, as delivered with no turn, when its
prerequisites are met; only a failure wakes the thread. It applies to any
agent-delivered wait.

### Automatic merge build watches

`[git] watch_merge_builds` (Settings → Git → Watch merge builds, default on)
arms a failure-only `merge_build` wait on each local thread whose
primary-workspace PR the owner sees go from open to merged, within 6 hours of
the merge. A merge loaded from cache or rediscovered later has no transition
and arms nothing. It is skipped when the thread already has any `merge_build`
registration for that PR, including one the operator cancelled, so stopping a
watch also opts that PR out. The project's PR-watch switch and background PR
polling gate it like every PR wait, and the project's Forge Automation can
set Merge build watches to On or Off for its threads, beating the Git
setting either way (`mergeBuildWatches`; Default, or absent, follows it).

An active watch appears wherever the PR does:

- The composer's PR button opens a menu with Auto-fix PR and Watch merge
  build; choosing the latter registers an explicit wait that wakes on pass or
  fail, and unchecking it cancels the active one.
- The PR chip's right-click menu offers Watch Merge Build, or Stop Watching
  Merge Build with what wakes the thread, on a PR of the thread's primary
  repository that has not closed.
- The PR hover card's "Wakes this thread" lists a Merge build row, and the
  rail's Pull requests card lists it with Stop, merged PRs included. Both
  show whether it wakes on failure only or on pass or fail, then the latest
  build check while it runs. They read the windows' `active` list, so no
  surface asks for a thread's list to draw it.

## Persistence and admission

`thread_dependencies` stores the request, evidence, and lifecycle under the
PwrAgent profile's state database. Registration runs in an immediate SQLite
transaction: identical active requests deduplicate and new edges must not
create cycles. Dependencies are limited to sixteen conditions, thirty-two
active registrations per consumer, and 512 per profile. Completed edges no
longer constrain the graph. Only local thread conditions join the graph;
a peer's thread or a subject cannot form a cycle here.

Deduplication includes pinned turns and continuation text, but excludes display
titles and condition order. Each wait-barrier registration fires once, including
`mode: "any"`; later worker turns require a new wait after the previous
delivery completes.

A rolling orchestrator re-registers its wait as workers take new turns. A
registration supersedes an active `waiting` or `ready` one on the same thread
when the delivery, policy, continuation and prerequisite set match and only
pinned turns differ. Each differing turn must be later in its thread's provider
history. The older wait becomes `cancelled` with `supersededBy`, in the
registering transaction, and never fires. A claim being dispatched or reviewed
is never superseded. A different continuation, thread set, PR or delivery is
an independent wait and is kept.

The coordinator serializes local events and uses a SQLite compare-and-swap
to claim delivery across instances sharing a profile. Compatible wakes waiting
together share one steer into the running turn, or one new turn when the
provider cannot steer and the thread becomes idle. Each wait keeps its own
queue entry and receipt. CI wakes recheck their stack and evidence at dispatch.
If a head moves while queued, the owner withdraws just that member and
reevaluates its wait. A quiet restart also returns saved CI wakes to the
coordinator for validation because the queue cannot persist a live check.

An active worker's open PR counts for `ci_passed` only on status read in
the last minute. Archive stops polling the worker's PR. Admission rechecks
the archive decision against the last known status, including a failure if
the PR never passed. A restored worker again needs fresh status. A settled
worker's open PR still needs a fresh read to decide the wait.
PRs poll on their own cadences (150 s warm, 300 s cold, four times
longer while every window is hidden), so a PR event finds the other PRs'
reads older than that. When stale CI status is all that holds a wait the
stored evidence would release, the owner asks the PR poller to read every
`ci_passed` PR of that wait together, ahead of its cadence and even when
iceboxed. One evaluation then sees them all fresh. Each wait asks at most
once a minute. A hold on PR watches, owner startup or restart, or a
confirmed busy refusal defers that request until the gate clears. Each forced read spends the PR poller's normal token budget. Stack holds follow the PR that supplied
the evidence, including when another thread owns that PR. A held CI success
also leaves failure-only waits active. Dependencies leave unrelated manual
messages alone.
The specific Codex resume refusal about changing Token Miser activation during
an active turn is a confirmed busy result, before `turn/start`. It retains the
wait for an idle event. Transport errors and errors after sending `turn/start`
remain uncertain and are never automatically retried.

A busy refusal holds the consumer until its own
terminal or idle notification. The registry tracks only turns it started, so
an active turn started elsewhere can refuse admission and its idle notification
can be delayed or lost. The owner then confirms idle: the registry holds no
turn for the thread, the thread is not locked, and the provider's thread read
shows no turn in progress. The coordinator asks on a prerequisite's thread
event, on `list` (opening Continue After), and on reconcile. It does not poll.
After confirmation it reevaluates ready waits for the same queue.

Watching/ready registrations survive restart and reconcile through the
provider protocol. Runtime code never reads Codex storage. An admitted turn
carries `dependencyId` in its message origin. That durable receipt can settle
a claim left incomplete by a crash. A claim counts as in flight only while
another process holds it and it is under five minutes old. The admitting
PID is not trusted beyond that, because the OS reuses PIDs.

Backend turn admission has no idempotency key. If a crash or transport error
leaves admission uncertain and no receipt exists, PwrAgent retains a visible
delivery-review state and does **not** replay the continuation. New agent waits
and admission of other pending agent waits on that consumer are blocked until
review resolves the claim. Operator reminders can still be registered and
delivered. Inspect the consumer before registering another dependency.
`action: "dismiss"` (or
**Dismiss after review** in the UI) retires an uncertain claim after that
inspection; it does not cancel a potentially admitted turn. This provides at-most-once
automatic admission rather than claiming exactly-once delivery across an
unacknowledged backend request.
The refusal to register a replacement while review is pending makes zero
SQLite commits (0 MB/day), covered by its checked-in write budget. Dismissing
32 reviewed deliveries is one commit (about 21 KB of WAL), and only when the
operator confirms a review.

## SQLite write budget

The checked-in budgets cover dependency storage, excluding provider turn
setup: five boundary commits and approximately 49 KB of WAL for registration
through successful delivery (~4.9 MB/day at 100 dependencies). Operator
delivery costs four commits and approximately 62 KB for registration through
its card (~6.2 MB/day at 100 reminders). The card and the delivered claim
share one commit. A marked-done wait costs five commits and approximately
70 KB from registration through Mark Done and its card (~3.5 MB/day at 50
waits); only the operator's or an agent's Mark Done writes. Telling a
prerequisite thread about its wait is one more commit per wait and
prerequisite, about 8 KB of WAL, and a busy answer, later turns and idle
events write nothing (`thread-dependency-prerequisite-notice`; 300 told
prerequisites a day is about 2.5 MB/day). A peer's `record_notice` costs the
waiting thread's owner the same single commit, and a repeat writes nothing
(`thread-dependency-peer-notice-record`). Reading prerequisite activity for
the dialog writes nothing. A rolling
re-registration that supersedes its older wait costs the same two commits as
any registration: the insert and the retirement share one transaction
(about 25 KB of WAL; 300 worker turns a day is about 7 MB/day, with or without
supersession). Owner-confirmed idle reads the provider and writes nothing. One hundred
unchanged PR observations plus one hundred thread events make zero commits,
including when the consumer is busy. Evidence timestamps alone never cause
a write. No dependency means no per-turn persistence.

A `ci_run` wait costs five commits and approximately 49 KB of WAL from
registration through delivery, and zero commits per unchanged check
(`thread-dependency-ci-run-lifecycle`, `thread-dependency-ci-run-unchanged-checks`).
One release wait a day is about 0.05 MB/day.

An automatic merge build watch costs three commits and approximately 33 KB of
WAL from registration through a quiet pass, and zero commits per unchanged
check (`thread-dependency-merge-build-lifecycle`,
`thread-dependency-merge-build-unchanged-checks`). Twenty merges a day is
about 0.7 MB/day.
