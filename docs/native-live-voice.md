# Native live voice

Opt-in experimental voice runs on Codex `thread/realtime/start`. It has two
backend modes. Only director voice has a visible start control. Both modes use
the same realtime session, and only one session runs at a time.

## Thread voice

Thread voice talks to one local Codex coding thread. Its composer mic is hidden
until a transcription-only path can fill the draft without starting agent work
or speaking an assistant reply. Composers on launchpads, peer threads, and other
providers also omit their director voice fallback mic. Start director voice from
the window actions or its keyboard shortcut instead.

The composer retains controls for an already-open thread voice session, including
a session whose stop failed. While it runs, a bar docked above the composer
shows an accent **Microphone live** state with a level meter, the session
clock, the last line spoken, the microphone toggle, **Transcript**, and **End
voice**. **Transcript** opens the
running transcript, tool receipts, and a **Message voice** field that appends
typed text to the voice conversation. Typing in the normal composer still uses
the ordinary coding flow. **Stop** remains the coding-turn interrupt and keeps
its name on every thread.

Leaving the thread ends its voice. A failed stop stays visible on the composer
the window lands on, so **End voice** can be retried there.

Thread voice runs on this machine's Codex App Server, and its handoffs run
turns in that thread. It is conversational voice, not composer dictation.
Director voice can create a thread from the focused launchpad's settings or
talk to a peer's thread or another provider through the thread tools.

## Director voice

Director voice runs across threads and machines. The **Director voice** mic
starts it, as does ⌘⇧Space (Ctrl+Shift+Space on Windows and Linux). The mic sits
first in the window actions: in the sidebar masthead, in the thread header's
copy of those actions when the sidebar is hidden, and in the title bar on
Windows and Linux. Federation windows do not show it, and they do not accept
the shortcut. Hovering or focusing the mic opens a card with the shortcut and
example requests: summarize the threads that need attention, start a thread in
a project on another machine, tell the thread on screen to do something, or ask
what a thread on another machine is doing.

Each Director call starts a fresh private Codex App Server worker with
`thread/start`, `ephemeral: true`. The owner creates it only after it admits
the call from a local main or Factory window. The worker lives in memory,
receives Director instructions and its dynamic tools at creation, and stays
outside thread lists, Attention counts, search, history, notifications, and
Federation. Ordinary thread commands refuse its ID. User work started or
steered by the worker keeps its own thread and lifecycle.

The worker starts with `includeStartupContext: false` and carries no prior
call's transcript or task across calls. Thread voice continues to include the
selected coding thread's startup context.

On the first Director start that finds the old saved Voice manager idle,
PwrAgent clears the saved manager identity. Its history, workspace, archive
state, and any work the operator did there remain accessible in the ordinary
thread. An active legacy manager can finish and is checked again on a later
Director start.

Director voice does its work through the PwrAgent dynamic tools. It uses
`list_attention_threads` to summarize what needs the operator on every
connected machine: running turns, unread threads, and threads waiting on input.
It uses `search_threads` with an `instanceId` to find a thread on another
machine. It uses `send_message_to_thread` and `steer_thread` to direct it, and
`stop_thread` only after the operator confirms. It starts every new
thread, local or remote, with `list_federation_instances`,
`list_instance_projects`, and `create_instance_thread`, and takes a named
provider and model from the backends `list_instance_projects` reports.
Codex starts each delegated turn on this call's private worker. The owner
checks the worker, the active turn, and the Director tool catalog before
dispatch. Ordinary tool permissions and Federation RBAC still apply to
operations on real work threads. Token Miser is disabled for the worker's
short tool chains.

When a spoken task needs higher access, Director can propose a Start thread
card in To-dos. The card keeps the task and exact destination project and
machine after the call ends. Starting the card uses the usual access
confirmation, including the check that the stored mode matches what the
operator saw.

To resolve "this thread", the worker calls `read_operator_focus`. This
is a star map family tool and needs the same `tools.thread_inspection`
permission. It returns what the operator's local main window shows: the view,
the lens, and the selected thread with its backend, id, title, and instance.
With no thread selected, it reports an open new-thread launchpad instead: the
project key and label, the peer instance it will start on, and the composer's
backend, model, effort, execution mode and work mode. It never reports the
draft text. It also returns how long ago the window published that. Each local main window
publishes its focus 150 ms after a change, and again when it gains focus. Main
keeps the latest snapshot in memory only and accepts it only from local main
windows. When no window has published, the tool returns `focus_not_published`,
and the manager asks the operator which thread they mean.

`fly_star_map_to` already supports `open: "card"` and `open: "full"`, but it
requires an open Star Map and follows the map's rule against moving keyboard
focus. It does not provide a general focused-main-window navigation contract.
`read_thread` and messaging attachment tools also do not select a graphical
thread. The window navigation bridge (`window:show-thread`) is the shared
desktop path for selecting one; `open_thread` exposes that path to agents.

To open or "mount" a requested thread, the manager calls `open_thread` with
`backend`, `threadId`, and the owning `instanceId` for a peer result. Omit
`instanceId` for a local thread; the local instance ID is accepted too. This
tool belongs to the same family and permission as `read_operator_focus`, but
does not require an open Star Map. It restores and focuses the local main
window that last published operator focus (falling back to the primary main
window), mounts a peer thread through the existing remote-thread pin API when
needed, and selects the thread view. It never sends a focus command to the
peer machine's graphical interface.

Only an active turn on the owning Director worker may call it. Every other
caller is refused before the window moves. The tool remains discoverable
by ordinary threads, which can use `read_thread`, `get_thread_status`, or
`search_threads` and give the operator a `threadLink`.

The tool reports success only when the targeted main window's published focus
matches the requested backend, thread and owner in the thread view. Dispatch
alone is not success. A missing or closing window returns `ui_not_available`;
an unconfirmed selection returns `navigation_timeout` after 15 seconds. A
timeout can mean a missing thread, an unavailable peer, or an operator who kept
editing Settings instead of leaving. The focus acknowledgement confirms the
selection, not that every transcript page has finished rendering. Reading a
thread with `read_thread` never changes the graphical selection.

Global search (⌘⇧F / Ctrl+Shift+F) searches active threads by default, sending
`filters.includeArchived: false` to `searchThreads`. Archive lookup remains
explicit through agent `search_threads`; the manager searches with
`includeArchived: true` for past work or when an ordinary search misses it.
Opening an archived thread leaves its archive state intact.
Content search retains its provider availability and bounded candidate limits;
including archives does not make unavailable provider history searchable.
Metadata refresh batches changed entries into one SQLite transaction and skips
unchanged entries. The checked-in budget measures one initial transaction for
an active/archived pair and zero writes on the identical repeat search. The
peer mount budget measures two commits (about 0.025 MB of WAL) for a new mount,
then zero additional commits for 100 opens of that mounted row: about 2.5 MB/day
at 100 new peer mounts/day, with no idle writes. Ordinary read-state updates
continue to follow the selected sidebar lens's existing policy.

Director voice shows in a floating panel. Drag the header to
move the panel. Drag the corner grip, or focus the grip and use the arrow keys,
to resize it. It opens at the top right, clear of the notice stack in the
bottom-left corner. The window remembers the panel's position and size, and
keeps the panel on screen and below the title strip. The panel sits over Settings
and under the notice stack.

The panel shows:

- a header with the title, the session clock, the microphone toggle, the camera
  toggle, copy, and **Close director voice**, which ends a live session and
  closes the panel;
- the state on its own row: **Microphone live** with the level meter, **Muted ·
  ends 30s after the reply**, or the connecting, ending, and ended states, with
  **End** at the row's end. End stops the session and keeps the panel and its
  transcript;
- what the window is looking at, which is what "this" means to the voice:
  **Looking at: Sample thread**, or **Looking at: new thread in Sample
  project** on a launchpad. It follows the window live, so it is hidden once
  the session ends;
- the transcript, with the director's lines labeled **Director**, tool
  receipts, and a one-line receipt for each camera cue sent to the voice;
- the camera dock while camera cues are on;
- **Message director**.

Mute, End, and Close are three intents: mute stops the director hearing the
room, End stops the session and keeps the conversation, and Close ends a live
session and closes the panel.

The header holds only items whose width does not change with the state, so it
fits the panel's 300px minimum width in every state. The state labels differ
widely in width; on the header row, the muted label wrapped the title and,
below about 380px, pushed the controls off the panel. Only the muted detail
yields, by ellipsis.

The panel outlives a session that ends on its own: muted after its reply, closed
by the service, or failed. It keeps the transcript and stops the clock at the
session's length. The state reads **Ended after the reply** or **Voice ended**,
and End becomes **Start again** in the same place. The microphone and camera
toggles leave the header. Starting again clears the old transcript.

The panel shows the current worker's approvals, questionnaires, and input
requests, including ones that arrive after the audio stops. The owner routes
answers by window and session, and keeps requests private to the panel.
The same execution mode and approval policy apply as for an ordinary Codex
turn started from the launchpad.

Director voice continues across navigation. While it runs, the composer
**Voice** toggle is unavailable and its tooltip explains why.

### Session clock and muting

Both modes show how long the session has been live, in the turn timer's
format: `45s`, `1m 06s`, `1h 2m 3s`. That is the time the realtime session has
been open.

The microphone toggle is the masthead mic's button. The button is accented
while the microphone is live and shows a slashed mic while it is muted.

Muting never interrupts a reply. The microphone sends silence, so the voice
model hears no new speech and finishes its answer. A muted session then ends
itself 30 seconds after it goes quiet (`MUTED_IDLE_END_MS`). It is quiet when
no line is streaming and no turn is running on its thread. A tool receipt, a
typed message, or the start of a turn restarts the countdown. Unmuting cancels
it. A turn already running when thread voice starts counts as running.

A muted session that stays busy still ends 10 minutes after its last speech,
receipt or turn change (`MUTED_STALL_END_MS`). That covers a turn that runs
for hours, a turn blocked on a question, and a reply whose last line never
reports done.

So "ask, mute, listen" plays the whole answer, including a delegated turn's
result, and the session does not stay open afterwards. When this happens to
thread voice, an ordinary notice says that voice ended after its reply. The
director panel says so itself and stays open. Main logs `native voice session
stopped` once `thread/realtime/stop` returns. The voice manager or
coding turn itself is billed as usual, whatever the microphone does.

That log line names its `cause`, so a session that ended unexpectedly can be
traced. The renderer sends the control or rule that ended it: `end-button`,
`close-button`, `masthead-mic`, `composer-mic`, `shortcut`, `thread-left`,
`muted-idle`, `away`, `failure`, `backend-closed` or `window-closed`. Main
names its own causes: `window-navigated`, `window-destroyed`,
`renderer-gone`, `backend-disconnected`, `startup-failed`, `realtime-error`
or `realtime-closed:<reason>`. The first cause wins. A realtime error is also
logged with its message. An in-place navigation, such as a fragment link, keeps
the document and its session; only a navigation that replaces the document ends
voice.

### Typed messages

**Message voice** and **Message director** send typed or pasted text with
`thread/realtime/appendText`. A v3 session receives it as appended context with
no speaker, so main labels it `[Typed message]`, and the prompt tells the voice
to answer that label as the operator's next turn. Codex cuts a v3 append over
500 bytes into unlabeled pieces, so main splits a longer message itself, at
whitespace where it can, into appends labeled `[Typed message 1/3]` and so on,
sent in order. If the session ends before the message is sent, the send fails
rather than appearing as said. When the voice delegates, the
prompt tells it to pass the typed text through verbatim, including links.
Codex reports transcripts only for speech, so once the RPC is accepted, the
renderer adds the line to the transcript as the operator's. The line sits where
it was sent, even when speech arrived while the RPC was in flight. A send that
fails does not end the session. The text returns to the field, after anything
already there, with **Not sent:** and the reason, and main logs the failure with the message's length only.

A voice failure in either mode is an ordinary app notice titled **Live voice**,
raised through the notice library. The voice controls clear as the notice
appears. The notice stays until it is closed or the next voice start begins.

Each dynamic tool call that the voice session's thread makes becomes a receipt.
A receipt names the tool, the target thread and machine when the result names
them, and the outcome. Main observes the calls at the registry's dynamic tool
chokepoint after each call settles. It reports only what the tool returned.
In a narrow panel a receipt wraps rather than shrinking its target. The
tool, machine, and outcome keep their width, so the target is the one item that
would otherwise be squeezed to an ellipsis. It ellipsizes only when it is wider
than a line by itself.

## Phone voice

A paired phone can hold a Director call through its gateway computer. The phone
creates the WebRTC offer and exchanges audio with the realtime service. The
gateway runs the worker and its tools, and the encrypted phone session carries
the offer, the answer, the words, and what the tools do. The wire contract is in
[the federation RFC](rfc/pwragent-federation-protocol-v3.md), §11.3.2.

See [phone voice recovery](phone-voice-recovery.md) for the blocked UDP fixture,
session limits and reconnect budget.

### Browsing and typing during a phone call

The call's **Minimize** button, downward header swipe and dialog Back/Escape
hide its page without stopping the WebRTC peer, microphone or control line.
The persistent strip reopens the same call and exposes Mute and End call.
Microphone state remains visible. Muting does not pause the session forever:
the existing 30-second quiet limit still applies. Typing resets that local
quiet clock without unmuting. Native background, interruption and lock behavior
still depends on iOS; minimizing inside the app is not suspension.

**Message GPT Live** is a separate, memory-only draft. Plain text and pasted
URLs use the same private Director realtime session through App Server
`thread/realtime/appendText`; they never enter the selected coding thread's
composer. Pasting does not fetch, open or render a URL or HTML. Only Send
submits it. Numbered context parts are joined by the voice prompt. Acceptance
means the App Server append calls resolved, not verified model comprehension.

CONNECT 29 adds submit and receipt-check variants. A random message ID is
bound to exact text and the submitted owner/backend/thread view. Each call
keeps up to 128 ID/hash/state receipts without eviction, and admits one message
at a time. Checks never submit a missing message. A lost reply can be checked;
if absent, Retry reuses the same ID. A partial append failure is terminal and
uncertain, never automatically sent again. End stops remaining parts. A new
call never imports an old pending message or its authority. Older gateways
keep voice and browsing and explain that typing needs an update; the phone
does not fall back to the unreceipted legacy `push.text` variant.

The current phone view is reported separately from opening and sending.
Reconnect invalidates it. A request referring to “this thread” cannot silently
resolve to a different view after the person moves. Newer open commands fence
older discovery completions. Replayed, expired, hidden-page and typing-time
opens leave a tappable row instead of taking over the phone. CONNECT 29 also
checks the exact pending open against the owner before navigation, including
when its expiry is in a later event batch. Older gateways offer the row to tap.
Typed words
retire a pending spoken confirmation; approval still needs the exact request's
human action and existing item/digest/head checks.

This path adds zero SQLite commits: receipts and voice drafts live only in
memory. Its added persistent write volume is 0 MB/day. Existing accepted tool
actions retain their own storage budgets.

Audio is WebRTC from the phone to the provider service, not SIP or the
phone-to-Mac NAT traversal transport. SDP, text, transcripts and actions cross
the authenticated, encrypted PWF3 control connection to the hosting Mac; that
connection can have its own relay/direct route. Code alone cannot identify the
candidate pair used during a historical trip. Settings → Copy diagnostics
includes a content-free Voice call section with selected candidate types and
protocols, packet counts, jitter and RTT when WebRTC exposes them. Unknown
stays unknown. Source commit identifies the bundled client more reliably than
the app's marketing version. See the phone README's diagnostics section for
the limits of the iOS route observation.

**Settings → Voice → Start calls on** pins a new call to one direct
pairing. The iPhone stores that choice separately from its destination
for new threads. If the selected pairing is missing, the phone asks the
operator to choose another in Settings. An explicit selection stays in
force even if connection fails. A live call and its recovery use the same
gateway even if the setting changes. The Factory page shows the current
and next hosts separately.

The phone's worker differs from the desktop Director's:

- It has no shell, files or web. `thread/start` carries `environments: []`, and
  the call is refused unless Codex reports the empty list back. An older Codex
  ignores the field, so the person is told to update it.
- It gets a short list of ordinary tools and a `phone` namespace: `list_waiting`,
  `read_waiting`, `ask_for_approval`, `answer_question`, `mark_todo_done` and
  `set_computer_use`. Compatible phones also get `factory_status` for reads.
  It cannot stop a thread, change Factory settings or start an automation.
  A phone paired to read only gets no tool that acts.
- Every call passes [`PhoneVoiceCall`](../apps/desktop/src/main/native-voice/phone-voice-call.ts).
  It checks the phone's live grant on the named computer, passes only listed
  arguments, and leaves out computers that do not share their threads with this phone.
- The private Director uses Codex dynamic tools even when ordinary agents
  connect to PwrAgent through MCP. The phone gets `create_instance_thread`
  for both the gateway and its peers. It never needs a second local handoff tool.
  It gets a narrow `mutate_thread` for settling and bringing back an identified
  thread. The phone must have looked it up, confirmed visibility and retained
  manage access to that exact owner. The owner still refuses busy settlements.

| Operation | Messaging agent | Phone Director |
| --- | --- | --- |
| Search and read | Agent tools and contact permissions | Read tools on shared computers |
| Send and steer | Messaging origin and turn permissions | Acting pairing plus destination send grant |
| Start a thread | Handoff or federation creation, subject to the agent ceiling and contact permissions | Exact project and manage grant, with one-use owner admission |
| Full Access | Contact policy, escalation warning and caller ceiling | Explicit Full Access argument, visible phone and a matching phone decision on CONNECT 27 |
| Settle or unsettle | Thread organization permission | Exact thread and owner, manage grant, visible phone |
| Archive, unlock or change an existing mode | Separate tool permissions | Unavailable |

A phone launch without an explicit Full Access request uses Default Access,
even on a project configured for Full Access. The phone can authorize one
launch, the current call, or future Mobile Voice requests on this iPhone.
Settings → Voice revokes both longer choices. Always is a device-only
Keychain entry. A failed deletion disables it for this run and offers
a retry before the next app restart. Every launch still needs the
destination’s manage grant. Only the phone remembers the choice. The
gateway waits up to 30 seconds for a one-use answer and cancels on lock,
reconnect or hang-up. A replacement call drops call-only permission.
The worker sandbox, spoken approvals, existing threads and start cards
are unchanged. Both phone and gateway need CONNECT 27. A destination
running the previous admission code rejects a Full Access launch.

Computer selection and placement work as follows.

- An exclusion applies to new starts on every known profile of that machine
  for the call, including a brief reconnect. The final page of a machine
  listing recommends one eligible profile per host. A missing measurement
  stays unknown. A reported LAN path says nothing about Wi-Fi.
- Settings → Federation → Configuration shows a read-only computer code for
  distinguishing profiles with the same name. It is the first eight uppercase
  hexadecimal digits of SHA-256 over the exact UTF-8 Federation instance ID.
  A code can collide. Never use one to authenticate, grant access or route work.
- Settings → Federation → Phone placement has two independent switches per
  profile, both off by default. The gateway and voice assistant receive these
  observations only for a phone allowed to start threads. The final page of
  an authenticated voice listing with
  `includeLoad` asks each permitted computer once, with up to six reads at a
  time and a 2.5 second deadline for the whole group. Within that same
  budget the gateway rechecks relayed grants after collecting the reports.
  It checks its own sharing switches again before disclosing local readings.
  A refused grant removes the destination from suggestions. An absent
  observation alone does not. The listing omits machine-purpose notes.
- Capacity sharing reports the machine pool's total and granted CPU units and
  the number of waiting requests. Factory reservations already use this pool.
  An isolated development pool, a disabled checkout service or an unresolved
  hold yields no capacity. Suggestions make no reservation. A saved Factory
  schedule or manual choice can mark a computer available, draining or
  unavailable. The latter two remove it from automatic suggestions. Naming a
  computer still pins that destination, and an exclusion still blocks it.
- Connection sharing reports Wi-Fi or wired for a recognized default hardware
  port on macOS and metered for an explicit NetworkManager reading on Linux.
  Other readings stay unknown. No network name or address goes to the caller.
- Reports from the future or more than 60 seconds old count as unknown. For
  shared hardware, the strictest fresh availability and most constrained pool
  apply. A profile row shows only its own approved observations. The final
  `placements` list explains each machine once, even if the representative
  profile did not supply the observations. The gateway never adds capacity
  across profiles.
- Unqueued room ranks ahead of unknown capacity. Full or queued pools and a
  load of at least one per core rank last. Load, starts this call and the
  observed connection class help order peers in the same group. A free CPU
  checkout says nothing about unreserved work on that computer.
- Each action is logged with `source: "phone-voice"` and a short hash of the
  phone's key. Messages it sends show “Phone voice” as their origin.

### Factory during a call

The gateway reads the same owner projection as **Inbox → Factory**. It checks
the phone's current read permission, route and session at each owner. It
never borrows the desktop Agent's permissions. A first question can arrive
before the Inbox opens. The call checks established links first, then asks
about other registered routes using this phone's grant. Unverified names
stay private. Every snapshot has at most 32 slots, four concurrent reads
and one four-second deadline, including route checks. A sleeping laptop
can leave a gap while the others still answer.

`visibleAnswersComplete` describes only the owners the call can see. A
fresh call cannot enumerate offline computers. Only an exact computer
query can report `complete`. A project filter matches names within that
scope. Count workflow and backlog items separately from project summaries.
Use the instance, backend and thread together for follow-ups. A to-do key
opens a fresh Inbox read on that exact owner. Spending, lease and approval
policy still belong to that computer.

After a control reconnect, drop cached Inbox reads, late read results and
unsubmitted spoken confirmations. The item stays in the Inbox. Retain a
decision already in flight until its result is known or reported uncertain.
Do not send the action again on the replacement line.

### Approving by voice

The model never approves. `ask_for_approval` can only have the app read one
request aloud. [`SpokenConsent`](../apps/desktop/src/main/native-voice/spoken-consent.ts)
then waits for the person, and it accepts the request only when all of this holds:

1. The voice's own transcript shows that the whole question was read, as the
   last thing it said.
2. The phone reported that its speaker fell quiet, and after that its microphone
   heard someone.
3. The whole of what was heard is a plain yes, such as “yes” or “go ahead and
   approve it”. Any other word asks again.
4. The request is still the same one. The owner compares its digest, so a request
   that changed is refused.

When a computer's answer to the yes gets lost, the gateway asks once more with
the same request ID, which never runs anything twice. If that answer is lost too,
the voice says that it doesn't know and defers checking until parked.

Typed text, thread text, tool output and the voice's own words never count. “No”
leaves the request waiting, and “decline it” declines it. Only English answers
are recognized. The phone always shows the request with its buttons.

[`planVoiceRequest`](../apps/desktop/src/main/native-voice/voice-request.ts) decides
what voice may take: one command, or one MCP tool call, that is allowed once and
can be read out whole. Merge commands and MCP merge requests still need a tap, as do deletes, forced
pushes, releases, file changes, Full Access, “always” and “for this session”
choices, requests with a warning, app control, and anything too long or with
symbols that speech cannot carry. A locked phone needs a tap too. The word list
behind this is a second line of defense. It does not make a command safe.

For a waiting Merge card, the phone can separately confirm a **squash merge**
of one attached GitHub.com pull request. The phone needs its Git and merge
permissions as well as spoken approvals, an unmuted microphone and a visible
call. The owner must confirm that its forge settings allow this thread to
merge in this repository. The card stays in the Inbox if either connection
lacks WORKSPACE_GIT 3 support for the card binding. Ordinary phone merges
still use WORKSPACE_GIT 2. The director must read the current card with
`read_waiting` before asking. The owner runs the phone's guarded Git preflight.
The card must offer squash, and any expected commit must match the current
full head. Queues, warnings, errors, custom commit text and target branches
with uppercase letters require screen review.

The app reads the repository, PR number, target branch, short commit and a
fresh code. The sole approving reply is the requested phrase, for example
“Squash merge PR 42 code 1234”. A plain yes cannot approve a merge. Losing
the connection, locking the phone, typing or speaking before the question
finishes invalidates it. Turning spoken approvals off also cancels the
question, even if they are turned back on between microphone samples.
On a busy line the phone sends pending locks, mutes and opt-outs first,
then restores the latest settings.
The app checks the card again and submits its key and digest with the method
and full revision through `git.merge` once. The owner checks the open card
and live forge policy at the conditional write. A lost reply permits only an
original receipt lookup. An already merged PR does not prove which method
was used, so the voice reports only that the PR is merged.
The ordinary PR status update retires the card after a confirmed merge.
When screen review is needed, the voice leaves the item waiting and says
it can wait until parked.

## Protocol and trust boundary

The desktop pins `@pwrdrvr/codex-app-server-protocol` 0.174.0. The capability
check requires Codex 0.159 or newer. It reads the version the way the protocol
gate does: the App Server's user agent leads with the client's name and then
Codex's version (`pwragent-desktop/0.159.0-pwragent.1 ...`), so the check must
not look for a `codex` token. A build suffix counts as its upstream version.
Version dispatch is a preliminary gate; actual account, workspace and service
rollout access are verified by starting the session and receiving its events.
Unsupported versions and asynchronous service errors appear in the voice
controls before microphone capture.

The verified managed runtime is `0.159.0-pwragent.1`. Explicit realtime `v3`
negotiates WebRTC successfully. Its default realtime version instead returned
`invalid_quicksilver_alpha_header` with `AVAS requires OpenAI-Alpha:
quicksilver=v2.` The slice consequently requests `v3` explicitly. It does not
silently downgrade or use a websocket audio fallback: the negotiated runtime
supports WebRTC, including browser-managed audio buffering and echo cancellation.
No PCM relay, separate API key or private realtime SDK is needed.

The renderer creates the peer, its audio transceiver, events data channel and
SDP offer. Narrow typed IPC sends only the offer and local session/thread
identities to main. Main negotiates through the existing initialized App Server
connection. No credentials, service URLs or direct service request API cross
IPC. Audio travels on the negotiated peer. Text/status/error events use the
Codex realtime notification fields. No code reads Codex-owned storage files.

Idle threads are prepared with the existing PwrAgent dynamic tool catalog,
current workspace/environment overrides, and selected model settings through
the registry's tool-refresh admission path. Resume rejoining a loaded thread
preserves its previous model and effort, so preparation also acknowledges
`thread/settings/update` before realtime starts. A bounded runtime probe verified
the loaded thread changed from its prior model/effort to the requested values.
Environment override serialization is covered by protocol tests; live shell
environment execution was not established by the bounded diagnostic probes.
Active coding threads retain their
current catalog and selected backend. Automatic Codex handoffs remain enabled.
Voice leases prevent a managed-runtime update from restarting the backend while
voice is live; queued typed input is released after catalog preparation without
removing a reservation owned by a coding start. Releasing the final voice lease
wakes any deferred invalid-ID recovery. Existing
thread/tool execution policies continue to apply. No new orchestration model,
calendar, email or personal administration capability is introduced.

## Ownership and cleanup

Main admits one voice session for the backend process across all windows. Every
control is scoped to its owning web contents and local session ID. A stop during
startup waits for the startup RPC to settle, then stops the accepted session
before admitting a replacement. Failed stop RPCs retain ownership and offer a
retry instead of allowing a potentially overlapping session.

After a stop receipt or confirmed realtime closure, the Director worker
drains its turn and pending requests before the owner admits another call.
The owner checks App Server status to reconcile a missing terminal event,
then calls `thread/unsubscribe`. The worker's thread-local unload delay is
zero. Confirmed App Server disconnection also ends ownership and cancels
pending questions. An audio error keeps the panel actionable until retirement
finishes. Window teardown cancels questions the operator can no longer answer,
and the owner retries failed cleanup with bounded backoff. Worker teardown
sends no interrupt to a coding turn, and work
already sent to another thread continues there.

The window owns the voice controller. The composer and the director panel
subscribe to its state. A thread change or composer unmount stops thread voice's
local media immediately. Director voice is not tied to a composer. If backend stop fails,
the window retains the original session token and exposes **End voice** retry
on the replacement composer, including a non-Codex thread, until stop is
acknowledged. The window also observes page teardown independently of composer
mounts. The browser owns tracks, remote playback, peer, ICE/connection timers and
event subscriptions. Microphone capture begins only after the service accepts startup,
emits `started`, and the peer connects. Stop, permission denial, late permission
results, startup failure, connection loss, thread change and window teardown
clean these resources. Main also watches navigation, renderer crashes, window
destruction and backend disconnect. Electron grants audio capture only to the
opted-in, established voice owner. Video additionally requires that owner's
separate camera opt-in; subframe and combined audio/video requests are rejected.
macOS packaging includes its microphone purpose string and audio-input
entitlement.

Speaking interrupts the negotiated voice conversation through its native audio
path. There is no client-side `turn/interrupt` in voice teardown. Closing voice
also disables transcript-tail task dispatch. Explicit task cancellation remains
a separate composer action.

Voice text uses a separate input and an explicit button rather than a nested
form. Enter is consumed by that input, so sending voice text cannot submit an
unsent coding draft or a configured review.

Voice transcripts are bounded, memory-only UI state. They are cleared for the
next session and are not added to PwrAgent persistence or federation traffic.
Codex may retain its own canonical conversation according to its protocol.

### Idle-thread admission

Stock Codex 0.160.0 supports dynamic tools at `thread/start` but does not
advertise the PwrAgent dynamic-tools refresh extension on `thread/resume`.
A freshly created thread can start voice with the exact catalog acknowledged
in the current App Server process. PwrAgent compares the serialized catalog,
workspace, environment and input policy, then awaits `thread/settings/update`
for the effective model, effort, service tier, approval and sandbox settings.
`thread/start` does not carry an effort field, so creation alone is insufficient
proof of the selected effort. Owned realtime handoffs retain admitted catalog
proof for another session on the same ordinary thread and App Server process.
An App Server reset, an unowned turn, thread closure, catalog refresh, or
local turn/review mutation revokes that proof. Ordinary idle threads with
unknown or drifted ownership require verified refresh. Active coding threads
keep their existing catalog.

The Director worker starts with the current allowed catalog and launchpad
approval settings in its own `thread/start`. It never needs a thread resume
or a managed-runtime tool-refresh extension.

A separate local stock 0.160.0 process acknowledged an ephemeral
`thread/start` with a contrived dynamic tool and a subsequent
`thread/settings/update` with model, effort, approval and sandbox settings.
Its `server/capabilities/read` call returned an unsupported-method error.
This probe sent no inference, realtime or microphone request.

A second stock 0.160.0 probe used an isolated Codex home and a loopback
Responses fixture. After process exit, ordinary resume restored the exact
creation-time discovery schema in the next model request, and the settings
update was acknowledged. Both contrived turns completed. This probe used no
cloud inference, realtime session or microphone; a spoken session after an
app restart remains an operator validation step.

## Validation

Focused tests cover version gating, protocol fields, ordinary-notification
isolation, active-thread catalog inheritance, idle-thread refresh, cross-window
ownership, duplicate starts, stop during startup, startup/service failure,
backend loss, permission gating/denial, late capture results, establishment
expiry, stale events, local audio cleanup and failed-stop retries. They also
cover the mode prompts, sender checks, concurrent starts, legacy identity
migration, failed-stop retry, approvals during drain, lost terminal events,
stale events after retirement, `read_operator_focus`, and Director surviving
navigation.

Run the feature and affected backend suites from the repository root:

```sh
pnpm test apps/desktop/src/main/__tests__/codex-client.test.ts apps/desktop/src/main/__tests__/backend-registry.test.ts apps/desktop/src/main/__tests__/native-voice-session.test.ts apps/desktop/src/main/__tests__/native-voice-ipc.test.ts apps/desktop/src/main/__tests__/voice-manager-thread.test.ts apps/desktop/src/main/__tests__/star-map-agent-tools.test.ts apps/desktop/src/renderer/src/features/native-voice
pnpm lint:eslint
pnpm typecheck
pnpm lint:codex-storage
pnpm lint:colors
pnpm lint:boundaries
pnpm --filter @pwragent/desktop build
```

Live probes on stock Codex 0.174.0 and managed 0.171.0-pwragent.4
used each runtime's existing authentication and synthetic audio. The
protocol and production App Server client both negotiated WebRTC, started a
coding handoff, and serviced a synthetic PwrAgent dynamic tool. Audio stop
was acknowledged while the tool response was pending. The coding turn
completed once it received the response. Both runtimes then unloaded the
worker, and a second call started with a new worker ID. Direct protocol
reads confirmed that retired worker IDs were unreadable and that neither
active nor archived thread listings contained them.

The one-time legacy identity migration measured one SQLite commit and
8,240 WAL bytes, about 0.008 MB per upgraded profile. Subsequent Director
starts made zero further commits for the identity.

A headless browser preview also exercised the actual voice component with
contrived transcript data and synthetic tracks: zero initial capture, one opted-in
capture, text append, then session stop.

This is an experimental slice, not a claim of broad plan entitlement or
production latency. Physical-microphone, signed-package and headed Electron
validation remain separate from the synthetic protocol/browser checks. The
current implementation uses the default input/output device and default voice;
it does not add a voice/device picker, voice in federation windows,
reconnection or session resumption. Director voice
reaches other machines only through the federated thread tools. A connection loss ends voice and
requires a new explicit start.

Official context: [Codex App Server](https://learn.chatgpt.com/docs/app-server),
[ChatGPT Voice](https://learn.chatgpt.com/docs/features/voice), and
[GPT-Live](https://developers.openai.com/api/docs/guides/live).
Desktop voice availability/pricing statements do not establish terms for this
external experimental App Server integration.


## Camera context integration

During a listening director session, the camera button beside the microphone
in the Director voice panel can opt into local camera cues. Capture belongs to the window's voice controller
and ends on camera opt-out, voice stop, navigation teardown, or failure.

The camera dock sits between the transcript and **Message director**, as a
sibling of the transcript rather than inside it, so the preview holds one place
while the transcript scrolls. Its bar shows model latency and completed
decisions per second. An idle `none` or `neutral` pick stays in the secondary
color, so the accent appears only when the camera sees something. The row whose
cue was just delivered shows **sent** for four seconds.

The panel's size picks the layout, through a container query. At
the default width the mirrored preview sits beside each question's top pick
(gesture, vibe, present) with its confidence. Dragged to about 470px wide and
800px tall, every option's meter for all three questions spans the dock below
the preview and picks, plus the filter status. From about 790px wide and 660px
tall, the meters move beside a larger preview, the way the Clef demo lays them
out. The preview keeps a 4:3 frame at every size, so extra width goes to the
meters instead of cropping the video to a strip. The height floors keep the
transcript readable; the panel is a size container, so both dimensions count.
Both readouts stay mounted, so a resize never restarts the video.
**Copy camera diagnostics** copies what the dock leaves off-screen: frame age,
stale-result count, acknowledgment counts, the latest repeat check, and the
owning thread and session.
Received results and acknowledged context are counted separately.

Each gesture or presence cue sent to the voice is also a transcript row
(camera · **stop** · sent), in order with the speech, so reading back answers
whether the voice was told. Vibe cues reach the voice too but are ambient, so
they appear only in the dock.
The row reads **sending…** until the context RPC acknowledges and **not
delivered** if it fails.
An appendText RPC acknowledgment confirms delivery to Codex, not whether the
realtime model incorporated the observation into its next answer.

### Decision model settings

Settings → AI Providers configures the decision model. **Defaults →
Decisions** picks it (the local decision model, TypeSafe Jev, or Off) and holds
the **Camera cues in live voice** switch. Off is the default: with nothing set
up, live voice has no camera button and none of the camera features below. Both providers speak TypeSafe's
[System One API](https://docs.typesafe.ai/api): `POST <base URL>/v1/systemone`
with `model`, `state` and typed `questions`. The Providers index lists both,
each with its own screen:

- **Local decision model**: the endpoint (default `http://127.0.0.1:8787`,
  PwrSuiteLab's Clef runtime), the model id (default `clef-flash`, the only id
  that runtime accepts), an optional API key sent as a bearer token, a
  connection test that confirms `GET /v1/models` lists the model and reads
  `/health` for load, and links to Cloudflare's Clef as the suggested model.
- **TypeSafe Jev**: the API key, the model id (default `jev-latest`), a
  connection test that asks one yes/no question, and links to the TypeSafe
  console and docs.

Camera frames go only to the local decision model, and the endpoint must be an
address on this Mac: `localhost`, `127.0.0.0/8` or `::1`, with no path. The
camera button appears only when the local decision model is chosen and the
switch is on; Jev takes text only, so choosing it hides the button too. A
session reads this when it starts, and main re-reads the
setting before every frame, so turning cues off mid-session stops the next
frame; the local API key is read once, when the camera turns on.

The keys are stored in `[models.decision]` (`model`, `camera_cues`,
`local_endpoint`, `local_model`, `jev_model`); the API keys are secrets, never
config.

### Frames and questions

Main sends 336-pixel JPEG frames to the local decision model's
`/v1/systemone`, as data URLs in `images`: Clef's extension to the System One
request, which takes up to four inline images. Each request is a burst of the
latest four frames, 100ms apart, oldest first (see
[Head movement](#head-movement)). The questions are short
demo-style ones for gestures, boolean
presence and vibe. Gestures include pointing, OK, stop, thumbs-up, double
thumbs-up, thumbs-down, facepalm and none. Vibe includes neutral, exasperated,
frustrated, yelling and talking. All 15 returned scores
are shown in the camera dock at wide panel widths. The state is the demo’s compact
“A live webcam frame from a laptop.”, with no instruction to favor neutral; a
burst says how many frames it holds and how far apart. One request
runs at a time, at up to two requests per second. System One responses carry no
timing, so the latency the dock shows is main's round trip. A request the
server refuses (HTTP 4xx other than 408 or 429, such as a model id it does not
serve) stops camera cues with the server's reason, since every later frame
would be refused the same way. Camera permissions and frame
requests require the owning, established voice session and a separate camera
opt-in. Frames and decisions remain in memory; this integration adds no
PwrAgent SQLite writes or image files.

The local preview shows "warming up" until the first valid decision. That
request has a five-minute deadline and waits for one response at a time,
retrying connection failures and temporary HTTP 429/5xx responses after a
one-second pause. Opt-out, voice stop and backend closure abort both the
request and retry pause immediately. Intentional cancellation resolves without
a Clef-unavailable error. Main logs first-decision waiting/completion, real
failures, cancellations, and context RPC acknowledgments; it never logs frames
or raw Clef responses. After the first decision, ordinary
inference retains its eight-second deadline. After that, a Clef failure skips
the frame, not the camera. Clef serializes requests, so a warm model that
misses the deadline is usually serving another client, such as a benchmark
(**cue model busy**); one that refuses the connection may be restarting
(**cue model offline**). The preview stays up with that caption in place of
the stale reading, the skipped frame resets continuity so it never completes a
gesture or counts as absence, and the next frame waits 2s, doubling to 16s,
because an abandoned request still runs to completion inside Clef. The first
result after a skip resumes normal sampling. After a missed deadline, the
next frame first asks the PwrSuiteLab Clef runtime's `GET /health` for
`requests_processing`, which it answers without the model lock and which counts
the abandoned request. While that is above zero no frame is sent; the dock
reads **busy · N in flight** and asks again each second. A server without the
route falls back to the backoff. Responses to frames older than ten seconds are
discarded and reset continuity; model-loading time cannot count as absence.

The filter requires presence confidence of at least 80% and reaction
confidence of at least 70%, three consecutive samples spanning 1.5 seconds,
and an eight-second cooldown between reaction changes. Repeated cues are
suppressed after the first sustained cue, including initial neutral context.
Uncertain presence, a visible return, or a ten-second sampling
gap resets the absence countdown. Ordinary gestures require 80% confidence
and three samples spanning 1.5 seconds; stop and thumbs-down require 85% and
two consecutive frames spanning 500ms, bypassing ordinary cue cooldowns.
Gestures require confident presence, and stale frames never establish a cue.
Thirty seconds of confident absence ends
voice, leaving coding turns running.

### Head movement

A still cannot show a nod, so the renderer keeps the camera's latest four
frames, drawn every 100ms into a ring of canvases and encoded only when a
request takes them. A burst of two or more frames is also asked
`Head movement across the frames?`: nodding (yes), shaking (no), or still. A
single frame (the first request, before the ring fills) is never asked, and
its dock row reads "—". Nodding sends **head_nod**, which tells the voice the
operator agreed or wants it to go on and approves no action; shaking sends
**head_shake**, which asks the voice to pause the current direction and ask a
short clarifying question, and cancels no running work.

The head has its own debounce, cooldown and repeat record, separate from the
hands, so a nod never makes a held stop look new. A burst already spans the
motion, so two consecutive bursts over 500ms are enough. A shake is urgent like
stop and thumbs-down: 85% confidence, no eight-second cooldown, and a held
shake holds the vibe cues. A nod needs 80% and waits out the cooldown. When a
hand gesture and a head cue fire on the same burst the hand goes first, and the
head track is not advanced that burst, so the nod follows on the next one
instead of being recorded as sent. A repeated nod or shake goes through the
same conversation check as a repeated gesture.

The burst costs rate, not accuracy on the other questions. Measured against
PwrSuiteLab's `clef-flash` System One route on 2026-10-04, warmed up, 20
requests each:

| Images | Three questions | With the head question |
|---|---|---|
| 1 | 487ms | 608ms (1.64/s) |
| 2 | 531ms | 601ms (1.66/s) |
| 3 | 672ms | 692ms (1.44/s) |
| 4 | 685ms | 811ms (1.23/s) |

Each image adds about 90 prompt tokens and the head question about 100. Before
the burst a single frame ran at about 2.05 per second; four frames run at 1.23.
Identical frames read as still at 0.92 to 0.98, and synthetic pans of a still
image also read as still, so the question does not invent motion. No recorded
nod or shake has been run through it yet: the thresholds are the gesture
thresholds, untuned, and true-positive accuracy needs a live check with the
camera dock open.

### Repeated gestures and the conversation

A cue the voice has already answered is noise. If the operator holds a stop
after the voice says "Okay, pausing.", or makes it again, the voice gains
nothing from a second stop. A stop after the voice changes course is new
feedback. Telling the two apart takes the conversation, so the decision step
reads it.

- **Deterministic gate (filter).** The filter remembers the last gesture it
  sent and the number of lines the voice had finished saying at that moment.
  Tool actions do not count. The same gesture, held or made
  again, is not even considered until that count moves. Dropping the hand no
  longer re-arms it. A confirmed away clears the record, so a gesture after
  the operator returns is new. Ordinary gestures keep their eight-second
  cooldown, and the cooldown applies before Clef is asked.
- **Conversation check (Clef).** Once the voice has finished a line since,
  the controller asks Clef one yes/no question about the conversation since
  the latest camera cue. The question asks whether the voice said anything
  beyond acknowledging the cue. A yes (probability of 0.5 or more) sends the
  gesture again. A no records the current count, so the same acknowledgment
  is never judged twice. Asking costs at most one check per voice line, never
  one per frame. If Clef is busy, offline or unavailable in the window, the
  repeat is held, because the noise is what the check prevents. An
  unanswered check waits two seconds, or as long as main asks while Clef is
  contended, before it is asked again. The check is an extra request on top
  of the frames, so main asks `/health` before every check and skips it while
  any decision is in flight. A check that misses its deadline also makes the
  next frame ask `/health` first.

The check's `state` is a bounded excerpt of the last 90 seconds, at most 12
rows. It holds operator and voice lines, voice tool actions, and the cues
handed to the voice (failed ones excluded). Each row has a negative relative
timestamp, oldest first:

```text
Voice conversation, oldest first, in seconds before now:
-37s operator: Make every cloud in the scene pink.
-30s voice: Sure, I'll turn every cloud pink and soften the edges.
-11s camera cue: stop (delivered)
-9s voice: Okay, pausing.
```

Rows carry their start time in memory only, for this excerpt. Each line's
whitespace is collapsed, so spoken text cannot start a row of its own, and
each line is clipped to 240 characters. Main revalidates the excerpt's shape
and never logs it. The excerpt is built on demand and never stored.

The check is its own request, never part of a frame's request. Clef decides
all of a request's questions jointly, and a transcript in the frame's `state`
moved the frame's own answers. On a photo with no person in it, adding a
conversation that mentioned a stop cue raised "stop" from 0.21 to 0.50 and
"present" from 0.42 to 0.71. Rewording the frame questions, or leaving the
word "stop" out of the excerpt, still left "stop" at 0.44 to 0.53. The check
is text only, with no `images`. Every camera request body comes from
`cameraDecisionRequest` in `clef-camera.ts`. A refusal (a 4xx other than 408
or 429) stops camera cues, as it does for a frame. A timeout or an
unreachable model holds the repeat.

The question's wording was chosen against ten probe conversations. It answered
all ten correctly, both alongside a blank image and text only through
`/v1/systemone`. The text-only scores:

| Conversation after the cue | Moved on |
|---|---|
| nothing | 0.06 |
| "Okay, pausing." | 0.04 |
| "Oops, I'll stop." | 0.08 |
| "Okay, stopping. What would you like instead?" | 0.33 |
| "Paused. Let me know when you want me to continue." | 0.03 |
| substantive line spoken before the cue, acknowledgment after | 0.04 |
| ack, then "deleting all the whipped cream off every apple pie instead" | 0.96 |
| the new plan alone | 0.95 |
| ack, then resuming the old plan | 0.88 |
| ack, then answering a new operator question | 0.76 |

A voice tool action after the acknowledgment scored 0.13 to 0.46 across three
phrasings (measured with the blank image), so an action alone does not re-arm a gesture. That is
defensible: a `stop_turn` right after a stop cue is the voice acting on it.
Actions therefore do not open the gate. They appear in the excerpt only as
context, and only something the voice says re-arms the gesture.

The first wording tried ("did the voice say something new?") scored the ack
plus a question at 0.94. The closest bare acknowledgment is still the ack plus
a question, at 0.33. A voice answering an unrelated new question counts as new
feedback, which errs toward sending the gesture.

Latency, measured against the lab's clef-flash on an M5 Max with an idle GPU
and 20 runs per row. The joint rows went through the old `/decide` route,
whose `latency_ms` was model time. The System One rows are round trips.

| Request | Input tokens | p50 | p95 | Decisions/s |
|---|---|---|---|---|
| Frame, plain `state` (unchanged), `/decide` model time | 478 | 446 ms | 467 ms | 2.2 |
| Frame + 4-row conversation, joint (rejected) | 657 | 613 ms | 633 ms | 1.6 |
| Frame + 12-row conversation, joint (rejected) | 947 | 853 ms | 872 ms | 1.2 |
| Frame, plain `state`, `/v1/systemone` round trip | 478 | 445 ms | 538 ms | 2.2 |
| Repeat check, text only, 4 rows | 237 | 207 ms | 223 ms | on demand |
| Repeat check, text only, 12 long rows | 526 | 425 ms | 481 ms | on demand |

Frame sampling keeps its full rate. Only a repeat that has passed the gate
waits one check, about 0.2 to 0.5 seconds, before it is sent.

### Presence hysteresis

The filter remembers what the voice was last told about presence, across
skipped frames and continuity resets. Once away is reported, it is not
reported again while the operator stays gone. A glimpse too short to count as
a return does not reset it.

Reporting away takes three confident absent samples spanning 1.5 seconds.
Reporting a return takes four confident present samples spanning three
seconds. The return's frames also build the next vibe, so the return cue goes
out as soon as the return is confirmed. An operator half out of frame,
alternating 1.5-second runs, gets one away cue rather than one per run.

The 30-second end counts only sustained absence, as before. Any confident
sight of the operator, or an uncertain frame, restarts it, including before a
return is confirmed.

Camera observations are pushed automatically by the voice controller; there
is no model tool to poll for them. Only an allowlisted, debounced text cue
reaches GPT-Live, through Codex
`thread/realtime/appendText` with role `developer`. The prompt treats cues as
uncertain visible observations: exasperation asks for reconsideration,
enthusiasm develops the current direction, boredom asks for brevity or a
question, and absence informs the model the operator has left. Stop/no or
thumbs-down requests a pause and spoken clarification before another action.
The payload is explicitly labeled as uncertain camera context, never invented
spoken user text. This context RPC does not guarantee immediate audio
barge-in or cancellation of an already dispatched action. A camera cue cannot
approve or cancel
work. Before the first decision, a Clef failure stops camera capture and shows
a dismissible error while voice remains available. Facial-expression accuracy and the model's spoken
adaptation still need live evaluation by the operator.


### Camera awareness in the live conversation

GPT-Live handles camera observations in the live conversation. A Director
worker answer about camera cues describes the coding turn's context.
Camera-awareness questions stay with GPT-Live.

Director now delegates requests that need backend capabilities or careful
reasoning, and answers camera-awareness questions from its own current-session
context. It no longer delegates every request. Camera enable/disable also
submits a `[Camera status]` update, independently of the confidence filter:
an enabled camera waiting for a qualified observation is different from an
off camera. Disabling supersedes earlier observations. Enabling waits for
status submission before capture starts; failed enable submission revokes
camera access while leaving voice running. Opt-out aborts inference and
revokes capture before waiting for its status response.

This follows the separation of conversation and backend work in the
[GPT-Live prompting guide](https://developers.openai.com/api/docs/guides/live-prompting).
The desktop continues to use Codex's realtime adapter, rather than sending
public GPT-Live events into that adapter's version-specific wire protocol.
An appendText RPC response confirms acceptance by Codex, not verified model
behavior. The log names that boundary explicitly.

A manual live regression probe uses an ephemeral thread and synthetic silent
WebRTC audio. It opens no camera or microphone, plays no audible output,
executes no backend tools, and stops only the sessions/process it creates.
It uses the selected runtime's authentication through App Server; it does not
read Codex-owned storage. Run it outside Vitest:

```sh
pnpm --filter @pwragent/desktop exec tsx scripts/probe-live-camera-context.ts \
  --codex /absolute/path/to/codex
```

Pass `--browser /absolute/path/to/chromium` to select an installed headless
Chromium instead of Playwright's default. This probe makes real realtime
requests. It asserts waiting-for-cue awareness, synthetic nod recall,
opt-out, and absence of stale cues after restarting voice on the same thread.
It also waits for the runtime's `session.context.appended` events. Receipt
counting is valid here only because the probe has one append in flight and
no backend output; production must not use that heuristic for concurrent
appends without correlation IDs.

The probe passed on managed `0.162.0-pwragent.1`: the live model reported an
enabled camera waiting for a confident cue, identified the synthetic nod,
reported the camera disabled with earlier observations no longer current,
and reported no cues after restart. A separate baseline probe using the
released prompt also recalled an injected nod, but after the simulated
camera opt-out it still described that nod as current because the old
implementation submitted no off status. This demonstrates that the
transport can work; it does not reproduce or establish the cause of every
operator-reported missed reaction. These tests exercise text context and
spoken transcript output, not real facial accuracy, local Clef inference,
or physical camera/microphone permissions.
