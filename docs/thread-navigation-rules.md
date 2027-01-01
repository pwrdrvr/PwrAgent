# Thread Navigation and Reply Rules

Read this before changing thread lenses, Attention membership/order, unread state, drafts, pins, thread/project drag or grouping, reply acceptance, queued sends, or owner/federation behavior that affects them. These rules apply across renderer, owner, and messaging paths.

### Thread model and lenses

- Threads are first-class and may exist without a directory.
- Attention, Drafts, Inbox, Recents, and Directories use one thread lens switch.
- Each lens tab contains only an icon or status indicators.
- Put the lens name in the `aria-label` and the tab's lens card.
- Every lens tab opens the same enterable lens card under the switch (`LensCard.tsx`): the lens name, one line on what it lists, the lens's own rows (Attention's scopes, Drafts' thread count), an Emoji section on Attention, Drafts, Updated and Created, and a closing line that opens the lens. A lens with no threads says "No threads yet" there instead. Directories' card has its description, its filter's state rows and an Emoji section ([Directories filter](#directories-filter)).
- The card lines up under its own tab, slid back inside the lens row. All five share the sidebar's hover-card bridge, so at most one card is up. The first card opens after the pointer rests 300 ms on a tab, so a pass over the switch opens none; with a card up, another tab's card takes over after the bridge's swap rest, so a sweep across the tabs does not open a card for each one. Focus opens a card at once, and a card opened from the keyboard stays while its tab holds that focus, though the pointer crosses the tab or the card. Focus leaving a tab does not close a card the pointer is on. `lens-card-hover.model.test.tsx` states these rules over random pointer, focus and clock sequences. The card's controls stay out of the Tab order.
- A thread can have links to multiple Git directories.
- The open thread's identity drives the transcript, the active row, and the dock. Keep the active row's accent on that thread during batch selection and while using another row's menu. A dashed border marks rows included in an explicit batch.

### History and unsubmitted composers

- Back and Forward can reopen a project's unsubmitted composer, including an empty one.
- Opening another destination appends it at the newest end of the complete history, including visits ahead of the cursor.
- Thus composer → Back to A → open B yields A → composer → B: Back opens the composer, then A.
- Back and Forward move through existing visits. Opening a destination returns to the newest end with Forward disabled.
- Selecting the destination already at the newest end does not duplicate it.
- Keep one entry per composer, keyed by project and owning instance.
- Submitting a composer replaces its entry with the starting thread, then the created thread.

### Attention lens

- Use Attention as the work queue.
- Include threads with a live turn.
- Include threads that wait for review.
- Include threads that wait on the operator outside a turn, even once read and through Snooze, as an approval is: a held message (`queueHeld`: held for retry, or paused by the owner with a reason), a Continue After delivery to review (`dependencyReview`: an admitted continuation whose delivery cannot be confirmed), or a request to the operator that holds up another thread (`dependencyBlocked`: this thread is a `marked_done` prerequisite and recorded a hold with `blockedOn: "operator"`). The mark goes on the thread that asks. The threads it blocks wear a quiet "Blocked" chip and do not join Attention for it, unless the asking thread cannot show the request (see [Requests to the operator](thread-dependencies.md#requests-to-the-operator)). Such a thread counts to review. A message the operator paused without a reason, or one waiting for a provider slot, is not held: it sends by itself.
- Use two count indicators instead of a tab icon:
  - A scanner for turns in progress.
  - An orange cookie for unread threads.
- Show zero for each empty count.
- Make an indicator grey when its count is zero.
- Do not hide a zero indicator. A missing indicator makes an idle tab appear broken.
- The tab's hover card is enterable. Each row with a count narrows the lens to that kind of member: in progress (here or elsewhere once peer work runs), to review, or — shown in the card only when non-zero, never on the tab itself — approval needed (including MCP approvals), input needed (questionnaires and MCP input), held messages, Continue After deliveries to review, requests waiting on you, open questions, unread turn failures, and waiting (an active Continue After registration, `dependencyWaiting`). Waiting adds no thread to Attention: it narrows to members that also wait. Each row's thread wears the matching row mark; an unread turn failure wears a Failed chip until the thread is read, the rule its count uses.
- A narrowed lens lists exactly the threads its card row counted. The owner filters with the count's own predicate (`navigationThreadInAttentionScope` in the shared navigation contract), so paging is unchanged. The viewer applies the same predicate to a page from an older owner that ignores the scope. Ranks still come from the whole queue, so narrowing never moves a thread.
- A narrowed lens is window-local and never persisted. Choosing any lens tab, or pressing its hotkey, shows the whole lens again, as does the strip's Show All.

### Emoji filter

- The lens cards of Attention, Drafts, Updated and Created offer the emoji their lens's threads carry, as chips (on Attention, under its scope rows). Directories' chips are part of its own filter ([Directories filter](#directories-filter)), counted with Updated's, since both cover every thread outside Settled.
- Each chip cycles neutral → include → exclude → neutral, like the Star Map chips. Includes OR together; an exclude always hides; nothing selected shows the whole lens. The card's Clear drops the selection, and Show All Attention drops it along with any scope. The rules live in `navigation-reaction-filter.ts` in the shared package; the owner, the viewer, and the chips all use them.
- A window holds one selection, for one lens. A chip works from any lens, like a scope row: it opens its card's lens with the selection. Unlike a scope row, it leaves the card open, so a selection can take several clicks. A card shows the selection only while its lens is the one shown. Each card shows its four most-used emoji, then `+N`; a selected emoji always keeps a chip, at 0 if no thread carries it.
- The counts are taken before any scope or emoji filter, so a click never changes a count:
  - Attention's ride the main sidebar's `directory-index` page (`attentionReactionFacets`), which every lens reads: each emoji's number of Attention members.
  - Updated and Created list the same threads, every ordinary thread outside Settled, so one set of counts serves both cards, on the same page (`lensReactionFacets`).
  - Drafts' threads are this machine's own, so the viewer counts them from the draft rows. It reads those rows on every lens: as the list on Drafts, and as `draft-reactions:` pages elsewhere, which the list never waits for. Only a draft counts, not an ancestor drawn for context.
  - An owner that predates a set of counts sends none; on that lens itself, the viewer counts what is loaded.
- The filter is part of the Attention, Updated and Created queries (`reactions`), on both the Pinned group and the list, so the owner filters before paging. The viewer applies the same rule to a page from an older owner that ignores the field, except to a row whose reaction list was truncated. Drafts reads exact rows, so the viewer filters them: a draft passes by its own emoji, and an ancestor drawn only for context drops out. No owner saw the whole list of a draft whose reactions were truncated, so on Drafts an emoji past the cut neither counts nor matches. A thread whose parent the filter leaves out is drawn as its own row.
- While a selection is active, a line over the list shows the selected chips and Clear, and the tab's name says it is filtered. The line is the keyboard's way to the filter, since the card's controls stay out of the Tab order.
- The selection is window-local and never persisted or federated. Choosing any lens tab, or pressing its hotkey, clears it, as it clears a scope. A start the filter excludes is hidden until the filter changes.
- An emoji with and without the variation selector (U+FE0F) is one emoji.

### Directories filter

- The Directories card offers three tri-state facets: State rows (In progress, To review, then Approval needed, Input needed, Held, Delivery to review, Waiting on you, Question, Failed and Waiting while each is non-zero), Working tree rows (Uncommitted changes, Unpushed commits), and Emoji chips. Clicking any row or chip cycles neutral → include → exclude → neutral without closing the card; pressing Escape or leaving the card dismisses it.
- Within a facet, includes OR together and any matching exclude vetoes the thread; across facets (and the All Machines window's machine subset), selections AND together (`navigation-tri-filter.ts` and `navigation-thread-filter.ts` in `packages/shared`; the owner, viewer, card, and search chips share them). Threads whose Git working state is unknown fail Working tree includes and pass Working tree excludes.
- Its counts cover every ordinary thread outside Settled, with no Attention membership test (`threadStates` and `threadGitStates` on the directory index), so Held, Waiting, and Working tree counts find quiet threads too.
- Under a filter, projects stay the grouping. The filter reads its own directory index (`directory-filter-index`), which lists only projects with a match (`threadFilterMatchCount`); the shared directory index, which every lens's counts and the app's project list read, never narrows. Each listed project opens for the view without saving its fold. The project rail narrows to matching projects with a collapsible `+N no match` footer. A project lists its matches as flat rows, pins first, with no tray and no Unpinned, Snoozed or Settled section; Settled threads never match, and a snoozed thread matches only through an Attention breakthrough. Pins do not reorder while a filter hides part of the project, and a start the filter would hide waits until it clears.
- An active filter strip over the list shows the match and project summary, `Show All`, facet clusters joined by `AND`, and a `+` button (`⌥⌘F` / `CmdOrCtrl+Alt+F`) that opens the keyboard filter dialog. The tab wears a dot and its name says what it shows. The card's footer and `Show All` clear the filter; choosing any lens tab or its hotkey clears it as well. The filter is window-local and never persisted or federated.
- A peer that lacks `navigation_thread_filter_v2` receives a v1-compatible `threadFilter` when the active filter can be represented as v1 (a single included state and optional reactions), or omits `threadFilter` when multi-state, state excludes, or Working tree filters are active, and the viewer applies the full v2 predicate locally on returned pages (approval and input pass through when the owner does not evaluate them).

### All Machines viewer window

- The consolidated All Machines viewer window (`CmdOrCtrl+Shift+M`, Profiles → Remote Instances → All Machines, or the Federation popover's `Open All Machines` CTA) fans out navigation queries across the local owner and every connected peer included in the window-local Machines filter (include-only; clearing the last checked machine returns to All). Switching lens tabs does not clear the Machines filter.
- Projects are consolidated across machines via `federation-project-consolidation.ts` reusing `federation-project-match.ts` rules (origin `repositoryKey`, shared fetch remotes `repositoryKeys`, fallback `directoryIdentityNames` only when repository metadata is absent without transitive bridging across distinct repositories, plus unified Workspaces and No linked directory groups).
- Every thread row carries its owning machine chip (`InstanceChip`), and selecting a thread routes detail reads and replies directly to its owning instance without switching windows; remote threads offer `Open in <Machine> window ↗`. Unsent drafts remain window-local and are never federated. Offline peers are omitted from the list with a footer summary; stale peers retain last-known rows and display a status banner in the thread view.

- Sub-threads nest under their parent whichever machine owns each, in every lens (`all-machines-thread-parents.ts`). A thread whose parent is not in the same list is its own row; it is never left out. A filtered Directories stays flat.
  - A chevron counts only the sub-threads the list draws. An owner's `ordinaryChildCount` also covers settled, other-project, and unloaded children, so it never draws a chevron here.
  - Links that cross machines can form a loop no owner can see. The loop's oldest thread becomes its root, so every member still shows. Owners' stored links are not changed.
  - A project's page discloses up to 100 parents, folded ones included, so folding only hides rows. A sub-thread's saved order is its owner's; a merged tray sorts newest first and does not reorder.

- An owner's events refresh only that owner, and only when `navigationQueryEventRequiresRefresh` says a row can change. An event that arrives during a read refreshes after it; replacing the read would leave a slow, busy peer's rows frozen. A refresh keeps the row objects it did not change.

### Attention order

- Order Attention by turn, not by activity.
- Inbox lists by `updatedAt` and Recents by `createdAt`, each below its Pinned group when pins are on top.
- Do not use `updatedAt` to order Attention.
- `updatedAt` changes for each streamed item, subagent call, and tool result.
- Activity ordering would move queue items while the operator uses the queue.
- Give each Attention member a rank when its turn starts.
- Keep that rank for the complete turn.
- A thread can move at most twice during one turn.
- The optional second move occurs when the turn ends.
- `general.attention_promote_on_turn_end` controls that move and defaults to on.
- When enabled, move a finished turn to the top for review.
- Apply this promotion to a turn that the current window observed.
- Also apply it to a turn that starts and finishes between polls.
- Messaging and peer-driven turns can use this case.
- For that case, treat an idle member with a newer `updatedAt` as a finished turn.
- Never use this detection path for a live turn.
- Use a monotonic counter for ranks. Do not use a clock.
- Do not call `Date.now()` from the render path.
- Do not create rank ties.
- Scope ranks to current Attention membership.
- If a thread leaves and returns, give it a new rank at the top.
- The reducer and design rationale are in [attention-order.ts](../apps/desktop/src/renderer/src/features/navigation/attention-order.ts).

### List choreography

- A sidebar list changes shape (which rows it holds, their order, their projects and pins) only through `list-choreography.ts`; row content (status, chips, times, unread) stays live. It applies to every lens, and matters most to the ones that filter: Attention and its narrowed scopes, Updated and Created under an emoji filter, and a filtered Directories list.
- While the operator is on the list (the pointer on a row, or keyboard focus the keyboard moved there) nothing structural changes, except that a departure already in flight finishes, since its row is already hidden. A keyboard focus hold ends when the pointer leaves the list or the focused row leaves the document. Arrivals still append, as before. A row that no longer belongs stays where it is, dimmed under a faint hatch, with a dashed chip naming where it went (→ In progress, Read, or Moved). The Directories filter holds its members and open projects with the rest of the snapshot (`HoverStableSidebarSnapshot.filter`).
- A leaving row departs once it has shown its chip for 0.9 s and 250 ms after the list was released. Its envelope (`list-departure-motion.ts`), drawn only for a row inside the visible list, folds the card, seals it, and flies it to the Attention tab's readouts when it started a turn, or off to the side otherwise; the list commits once the envelope has lifted (1.18 s), and the rows below slide up. A full departure lasts 2.8 s; the envelopes of one batch go 140 ms apart, the eighth and later together, so a bulk change never holds blank slots longer than about 2.2 s. A row that starts leaving while a departure is in flight stays, marked, through that commit and then departs on its own beat; a departed row that matches again (or is opened) mid-flight shows again when the departure commits. Changing lenses shows every hidden row again.
- The first project index takes its pin order immediately, even if thread rows or selected projects arrived first. A hold on visible rows stays in force. If the index would reorder projects already on screen during a hold, it waits for release. Later reorders follow ordinary list pacing.
- Any other structural change commits at most once per 2.5 s, so a burst of updates reads as one move. Moved rows slide from where they were (340 ms).
- The open thread is sticky: it never departs, even after the pointer leaves. It keeps its place and its chip until another thread is opened, then departs like any other.
- A command the operator chose (a pin, a reorder, a jump, Show more, a reveal) shows its result at once: `reveal` and an explicit `release` bypass the pace and the departure.
- Reduce Motion keeps the holds and the beat but drops the envelope and the slide. Calm motion folds and fades the envelope in place, with no flight.
- `list-choreography.model.test.ts` states the timing rules over random hover, update, selection and clock sequences; `useHoverStableSnapshot.choreography.test.tsx` holds the hook to them.

### Drafts lens

- Drafts is the second state lens.
- Use Drafts for threads that contain unsent composer text.
- Sort Drafts by recent activity.
- Store a draft on the machine where the operator writes it.
- Store the latest draft in `composer_draft_latest`.
- Restore that draft during the next application launch.
- Never federate draft text.
- A viewer can draft a reply to a thread from a peer instance.
- Show the Draft chip only to that viewer.
- Do not show that draft to the instance that owns the thread.
- This rule prevents publication of an operator's unsent text.
- Show the Draft chip in every lens.
- The current implementation has two intentional limits:
  - Draft storage is machine-wide, but each window reads it only during mount.
  - A second window does not update its Draft chips until it restarts.
  - Launchpad composer text has no thread row.
  - Therefore, the lens label uses `replies`.
  - Its empty state is `No unsent replies.`

### Inbox, Recents, and Directories

- The code names and the tab names differ: `inbox` is the **Updated**
  tab and `recents` is the **Created** tab. No tab is labelled Recents.
- Use Inbox as the default browsing lens.
- Sort Inbox by recent activity.
- Show all threads in Inbox.
- Show all threads in Recents.
- `general.pinned_threads_on_top` decides where pins go in both lenses.
  It defaults on, and it lives in **Settings → General → Pinned threads**.
  - On: Inbox and Recents share one collapsible **Pinned** group above
    their time-sorted list.
  - Off: both are pure sorts. Each pinned thread keeps its `updatedAt` or
    `createdAt` position, and neither lens shows pin-order controls.
  - Never re-sort pins by time inside the group. Pin order is the
    operator's own, and it must read the same on every tab.
  - Directories ignores the setting; each project keeps its pins on top.
- The Pinned group:
  - Holds every pinned root from every project, including threads with no
    directory and pinned peer threads. A root's sub-threads stay in its tray.
  - Order the group by the global pin rank (`comparePinnedThreads`).
    Reordering there and in a Directories project changes the same rank.
  - A thread renders once. A pinned root is never in the list. Unpinning
    returns it to its slot in the list's own order.
  - The collapsed header shows the pin, **Pinned**, the count, and the
    Attention tab's two indicators scoped to the group. Both stay visible
    and grey at zero, so collapsing never hides a live turn or unread work.
  - One collapsed state serves both lenses. Persist it per profile in the
    state DB, beside the selected lens. Never in `config.toml`. One commit
    per toggle.
  - Revealing a pinned thread from search or the jump palette opens a
    closed group. Pinning a thread opens it too.
  - The group pages separately (`lens-pins`, 100 rows) from the list
    (`lens`, 10 rows). An owner that predates the split ignores `roots`,
    so the renderer also filters each page by each root's own pin.
  - Draw no group when no pin exists or none matches the lens filter.
  - The list below the group keeps no pin-order controls.
  - While the group is drawn, the list sits in a section with the same header
    (caret, icon, count, collapsed readouts), so the operator can fold it and
    keep only the pins on screen. The header is the lens tab's own name and
    icon (**Updated** or **Created**), never "Recents"; the icon stays
    neutral. Its collapse is window-local view state, not persisted, and
    independent of the group's.
    A newly selected thread or a starting thread inside it reopens it.
    Removing the last pin drops the fold, so the next pin shows the list
    open; a lens switch, whose pins are still loading, keeps it.
- Offer visible pin ordering in Directories and in the Pinned group.
  Both use `useThreadPinOrdering`; do not fork it.
- The pin-order controls are:
  - Drag.
  - The `⌘⇧↑` and `⌘⇧↓` shortcuts.
  - **Move Up** and **Move Down** in the context menu.
- Within each directory, show pinned threads first.
- Pins have two tiers: pins kept at top, then ordinary pins.
  - The tier lives in the rank: kept pins use a band below
    `KEEP_AT_TOP_RANK_BOUNDARY` in `packages/shared/src/thread-pins.ts`.
    Every rank sort, store, and federation hop already orders it first.
  - A new pin, including an auto-pinned new thread, lands at the top of the
    ordinary pins and never above a kept pin.
  - A new root thread in a project with **Unpinned** collapsed is
    auto-pinned using the saved fold, even while navigation is loading.
    A project with pins and no roots in **Unpinned** also auto-pins new roots.
    The empty section is hidden and treated as folded, including when its
    former roots are in **Settled** or **Snoozed**.
    A child whose parent belongs to a peer is a root here unless this owner
    holds a remote pin of that parent, so a peer agent's
    `create_instance_thread` follows the same rule.
    Allocate the rank against the saved local and peer pins in the same
    transaction as the pin. Keep any pin the operator already gave the row.
  - Cross tiers only explicitly: the **Keep at Top** check item in the
    context menu, or a drag. Move Up, Move Down, and the shortcuts stay
    inside the pin's tier.
  - A pin drag shows a ghost Keep at top slot: above the pins while no pin
    is kept, else below the last kept pin. Only a drop inside the slot's own
    box keeps. The slot must not overlap a row.
  - A drop on a pin row adopts that row's tier. The line above the first
    ordinary pin is the top of the ordinary pins; the lower half of the
    last kept pin is the end of the kept pins.
  - The **Pinned** and **Keep at Top** check items toggle in place and keep
    the menu open. Return or a click outside closes it.
- Sort unpinned directory threads by thread creation time.
- A named project with unpinned threads shows the **Unpinned** divider
  when it has pins or has Unpinned folded. Without pins the unpinned rows
  are the project's whole list and sit under its header; a Snoozed or
  Settled section below them draws its own divider and is not a reason to
  label them. A saved open fold is not a reason either: it outlives the
  pins that needed the divider, and it reaches remote viewers with the
  owner's summary. Opening the section from its divider keeps that
  divider until the list remounts, so focus and scroll stay anchored.
  As the list's first item, the divider sits as far under the header as a
  first row does.
  The **No linked directory** bucket has no Unpinned fold preference.
  The divider opens and closes unpinned rows. It sticks under the
  project header while the unpinned rows scroll past, and to the bottom of
  the list while the project's pinned rows run past it, so in a project
  with hundreds of pins the section is one click away, open or closed.
  - The label (caret, name, count) toggles. Opening it from the bottom of
    the list scrolls the project to the section's start once the owner
    renders it open; otherwise the new rows would land out of sight below.
  - A pointer press on the bar beside the label scrolls to the section's
    start without toggling.
  - The selected thread's dock and row reveal treat rows behind the stuck
    divider as hidden, at the bottom as at the top.
- **Settle** files a thread and its tray away without archiving them. Any
  ordinary thread can be settled, a sub-thread or grandchild included; a
  provider's native sub-agent cannot. The owner holds `settledAt` beside
  `pinnedRank`; a profile that never settles stores and reads exactly what it
  did before.
  - A thread is pinned, settled, or neither. Settle clears the pin and marks
    the thread read in one commit, up to the update the operator saw.
    Pinning un-settles; archive and restore clear it.
  - Any turn start un-settles the working thread, wherever the turn came from,
    so a working thread is never filed away in Settled. Because settlement is
    stored per thread, unsettling the working thread brings it back to
    Attention and Unpinned without pulling finished settled ancestors or
    siblings out of Settled. The owner's registry does it as the harness
    reports the turn, in one commit. Nothing settles a thread on its own.
  - Settle is refused, never forced, while the thread or any thread in its
    tray works (a live turn, which is also where an approval waits, a
    running sub-agent or a background task) or has a queued send. The menu
    checks the loaded sub-threads; the owner checks the whole tray.
  - Settling a thread settles the thread and every local descendant in its
    tray in one SQLite commit (`settledAt` written, pin and snooze cleared,
    and marked read on each), releasing live sessions, messaging bindings,
    wakes, and dependent waits for the whole tray. Unsettling a thread
    unsettles that thread and its settled local descendants in one commit,
    while leaving any settled ancestors and siblings settled. A sub-thread
    whose settlement differs from its parent renders at the top of its own
    section (settled under an unsettled parent in Settled, or unsettled under
    a settled parent in Unpinned) without editing its parent link, so
    unsettling or re-settling returns them to the same tray. Unlinking a
    settled sub-thread from its parent preserves its `settledAt` so it stays
    in Settled.
  - While a thread or its tray is filed away, passive navigation serves
    saved PR summaries and uses observations that other active requests have
    already made. It does not validate attachments, refresh checkout status,
    or start polling or Auto-fix for the filed-away rows. Opening, expanding,
    or refreshing a specific thread can still read what that action needs.
  - Settle stops what would start a turn on the thread or its tray and so
    un-settle it: PR watches, Continue After waits, scheduled messages and
    reviews, and Job Monitor wakes, each through its own cancel path. Undo
    Settle does not bring them back. Settle already refused a queued send
    and a running task, the released session ends a backend's own
    schedules, and Auto-fix never runs on a settled thread. A wake
    registered after Settle, or an operator's or agent's message, starts a
    turn and un-settles as before.
  - Settle is the operator's judgement that the thread is finished, so every
    waiting `marked_done` prerequisite naming a thread in the settled tray on
    this machine is marked done with `markedDoneBy: "settle"`, and the
    waiting thread is told it was settled rather than marked done. A
    milestone on that thread, such as its PR merging, keeps watching.
    Settle Unpinned… and Undo of an Unsettle release the same way.
  - A connected peer's `marked_done` wait on a settled thread here ends the
    same way, through the Mark Done that peer already takes from this owner
    (`markedDoneBy: "peer:<owner>"`, with the settled reason). The owner
    lists each capable peer's active waits once per Settle, then sends one
    Mark Done per matching prerequisite. A peer that was offline catches up
    when it reconnects: the owner asks that peer alone and marks done its
    waits on threads that are still filed away. A peer that does not grant
    this owner turn control keeps its wait until someone marks it done.
  - A settled thread's checkout skips Hibernate idle checkouts' idle window
    ten minutes after Settle, so the next sweep can hibernate it. Because
    settling a parent sets `settledAt` on its local descendants too (and an
    upgrade backfill stamps existing live settled trays once), sub-threads in
    a settled tray qualify for the same ten-minute grace—both for their own
    checkouts and when they share the parent's worktree. When every
    non-archived thread using a worktree is settled past the ten-minute grace
    (including idle native sub-agents of a settled owner) and clear of every
    hibernation protection, the checkout hibernates once and records its
    recovery snapshot on every co-owner in a single SQLite commit; waking any
    co-owner restores the checkout and transitions all co-owners together.
    Every other hibernation protection still applies, and the restore-on-send
    setting brings it back.
  - The release runs after Settle answers. A thread an Undo, Unsettle or
    turn start has un-settled by then keeps its wakes and its dependents'
    waits. Settle keeps three kinds of wait. A compaction-recovery hook
    fires only after a compaction, which needs a turn that already
    un-settled the thread. A wait that holds the thread's merge is a guard
    the operator set; cancelling it would let the PR merge. A resource
    checkout continuation owns a queued request, and cancelling the wait
    would leave that request queued so its grant holds the resource unused.
  - Settle releases the harness's live session when it is safe to do so.
    Codex uses `thread/unsubscribe` on idle threads. ACP uses `session/close`
    when the runtime can reload the session, one close at a time per worker
    after in-flight operations finish. Claude keeps its normal grace period
    for background task follow-ups before closing its idle query.
    The thread stays available for the next turn. Settle never calls the
    harness's archive.
  - Settle revokes active messaging bindings (and pending intents) on the
    settled thread with `origin: "thread-settle"`, mirroring archive cleanup
    without permanent completion caching (an unsettled thread can be rebound
    and settled again). Revocation scopes to the thread's owner (local vs
    remote `federationTarget`), batches across `Settle Unpinned…`, and also
    revokes active remote bindings on peers subscribed to the owner's
    `thread/settled/updated` invalidations (`settled: true`).
  - Settle retires viewer remote mounts (`remote_thread_pins`) in one SQLite
    commit per pass with coalesced per-peer invalidations: settling a remote
    thread from a viewer's main window captures and removes its mount
    (restored on Undo after the owner un-settles), and `RemoteThreadSummaryCache`
    retires any mounted remote thread whose reachable owner reports
    `settledAt` (token-guarded like archive retirement) so a settled remote
    thread never stays pinned or mounted in another viewer's list. Sparse
    subscribers ignore `thread/settled/updated` for unrelated threads.
  - Each project draws each thread in exactly one section: pins,
    **Unpinned**, then **Settled**. Settled appears only while the project
    has settled threads, starts folded, and uses the Unpinned divider's sticky top and
    bottom; stuck together at the bottom, Unpinned sits above Settled and the
    band ends above both. Its fold is `settledCollapsed` (absent means
    folded), saved on the owner like the Unpinned fold.
  - An open Settled section folds itself, saved like a click, once none of
    its rows has been visible, and neither focus, the selected thread, nor
    its Archive Settled menu has been in it, for two minutes
    (`settled-auto-fold.ts`). Rows under the header, the stuck divider, or
    the selected-thread dock at the top of the list are not visible. It never
    folds mid-scroll, and a fold above the viewport holds the rows on screen
    in place. It never folds the selected thread's section: the selected row
    would move into the folded section's slot and scroll itself into view.
  - Settled rows page as their own resource (`directory-settled:<key>`,
    `settled: "only"`); Unpinned then asks `settled: "exclude"`, and so does
    each tray (`children` with `settled: "exclude"`), which leaves out the
    sub-threads settled apart from it. A row's `settledChildCount` says how
    many left its tray. A project with nothing settled asks exactly the old
    queries, and the row's unpinned counts still include settled threads
    (`settledUnpinnedRootCount` and `settledUnpinnedThreadCount` give their
    share), so an older viewer lists them where they were.
  - Only the project’s Settled section lists a filed thread and its tray.
    Attention, Drafts, Updated, and Created exclude them even when unread.
    Filing a thread preserves its local draft.
  - **Settle Unpinned…** on a project's menu (also on a right-click of its
    Unpinned divider) lists the idle Unpinned roots by title as the owner
    counts them, says how many busy ones stay, and settles exactly the
    confirmed list in one commit. The owner skips any that changed since.
  - **Hover card Settle split button**: the sidebar thread hover card offers
    a Settle split button whenever the thread's owner supports
    `thread_settle_snooze` + `thread_navigation` (absent on older peers,
    disconnected peers, and native sub-agents). The main half says **Settle**
    on an idle thread, **Settle** (disabled with the refusal reason) on an
    active/working thread, **Unsettle** on a settled thread, and **Wake** on a
    snoozed thread; the caret opens the Snooze choices inline inside the card.
  - **Archive Settled ▸**: the Settled section header offers an **Archive
    Settled ▸** menu (`Older than 7 days…`, `Older than 14 days…`,
    `Older than 30 days…`, and `All settled…`). Choosing an option discovers
    the project's complete matching settled roots (and their settled trays in
    descendant-first order) and confirms the exact list before invoking the
    existing PwrAgent archive (harness archive). Settle itself never archives,
    and there is no auto-settle or auto-archive.
  - **Thread maintenance**: Thread maintenance offers settled threads first as
    archive candidates (kept last under `keepPerProject` and listed first per
    project, oldest settled first).
  - A menu for several selected threads offers Settle and Unsettle beside
    Archive. A selected sub-thread whose selected parent is also settled goes
    with that parent's tray instead of being settled on its own, unless the
    owner refuses the parent, and a thread whose tray works is left alone;
    the menu labels count every selected thread settled or unsettled (including
    selected sub-threads carried by a selected ancestor's tray) alongside how
    many busy threads stay. Only the selection's first request clears the
    last settle notice, so a refusal stays shown while the rest settle.
  - Settle, Unsettle, Snooze, and Wake offer Undo after the owner records a
    change. One selection or project action gets one entry. Undo restores
    the previous pin, settlement, and still-live snooze only while the owner
    still has the resulting placement, and preserves any newer read
    watermark. A project Undo applies only to threads the owner changed.
    The toast and **Edit → Undo Thread Action** use the same window history.
    A focused text field keeps its editing Undo.
  - Federation: `thread_settle_snooze` plus a `thread_navigation` grant.
    Without both, a peer's rows offer no Settle and its projects draw no
    Settled section. Requests are new `backend.setThreadSettledV1` and
    `backend.settleDirectoryUnpinnedV1` methods; contained peers are denied.
- **Snooze** (`snoozedUntil` and `snoozedAt`, epoch ms) is owner-held per-thread
  metadata alongside `pinnedRank` and `settledAt`. Upgrade writes nothing.
  - Distinct from **Continue After** and **Waiting for** (which wait on events):
    Snooze hides a thread until a wall-clock time (`now >= snoozedUntil`).
  - **Pin kept and restored**: Snooze never clears `pinnedRank`. While snoozed
    (`now < snoozedUntil`), a pinned thread moves into the project's Snoozed
    section; on wake (`now >= snoozedUntil`) or explicit Unsnooze, it restores
    its exact `pinnedRank` slot. Settling a snoozed thread clears its snooze;
    snoozing a settled thread clears `settledAt`.
  - **Zero-write wake**: waking writes nothing to SQLite. A thread is awake once
    `now >= snoozedUntil`, and shows a **Woke** marker while `seenAt < snoozedUntil`
    (cleared when the operator views the thread or marks it read). One renderer
    clock (`useSnoozeWakeClock`) schedules at most one timer for the earliest
    upcoming wake across all projects and threads; no per-thread timers and no
    periodic database writes.
  - **Un-snooze**: only an operator reply (desktop or federation interactive
    reply, not an agent turn, approval, automation, scheduled action, or
    messaging event) un-snoozes early, along with any snoozed ancestor.
  - **Attention**: snoozed threads leave Attention except for approvals,
    questions, and turn failures that occurred during the snooze (`>= snoozedAt`
    and `> lastSeenAt`).
  - **Snoozed section**: per project, between **Unpinned** and **Settled**,
    drawn only when the project has actively snoozed threads, folded by default
    (viewer setting `snoozedCollapsed`, absent means folded). Uses the Unpinned
    divider primitive, sticks top and bottom (Unpinned above Snoozed above
    Settled), and displays the earliest upcoming wake time in its header.
    Pages as `directory-snoozed:<key>` (`snoozed: "only"`); pins, Unpinned,
    and child trays ask `snoozed: "exclude"` only when the project has snoozed
    threads.
  - **Federation**: shares `thread_settle_snooze` plus `thread_navigation`
    grant, using `backend.setThreadSnoozeV1` (contained peers denied).
- Project folders, sub-threads, and pins all use one pointer drag:
  a 4px lift, the tilted held card, the dimmed source, Escape to cancel.
  Never native HTML drag (see `pointer-reorder-drag.ts`).
  - Holding a project header folds Directories to one line per project
    (`.is-folding-directories`), so a drop is a choice between folders.
    It is a class on the list, never a disclosure change.
  - A pinned folder dropped below the **Directories** divider is unpinned.
  - Only a tray's direct children reorder, across providers. The owner
    resolves each child's provider from its own child list.
  - A thread dropped on another thread's row becomes its sub-thread
    (`thread-nest-drop.ts`). The row wears an accent ring and the held card
    says **Make sub-thread**. On a row that is also an order target (a pin
    in its scope, a sibling in the tray) only the middle third nests; the
    outer thirds keep the line, and an unpinned thread's edge drop still pins.
    The target's closed tray opens. Nesting unpins the thread, and its own
    sub-threads move with it.
  - Offer a nest only when the owner will keep it: both threads on one
    owner that can group, no provider sub-agents, not the current parent,
    and never one of the thread's own sub-threads. The owner refuses a
    loop in `setThreadParent` too, because a loop drops every member from
    every lens. Agents use `mutate_thread`'s `parentThreadId` and
    `detachFromParent`, for threads sharing an owner, including connected peers.

### Starting rows

- A thread that is still starting has a starting row in the slot its thread will take.
- A Windows starting row can match a checkout spelled with different separators. The owner uses the same filesystem-verified case aliases for pending starts and landed rows, including aliases of a group's secondary checkouts. If the owner cannot verify a case variant, the start stays unplaced.
- The thread's own row takes that slot once it renders (`selectUnlandedStartingThreads`). No frame shows both rows or neither.
- A renderer launchpad draws its own starting row in the window that sent it. The owner leaves that row to the renderer for local and peer submissions, including older peer requests without an operation ID or a message origin.
- The owner draws starting rows for to-do cards, prepared direct starts, and clean or fork-seeded handoffs that prepare a worktree or run setup.
- Agent tools, messaging, and Star Map intake also materialize launchpads on the owner. Their existing message origin identifies those launches. The owner starts reporting before workspace preparation and carries the same report through environment setup, thread creation, and any rollback.
- The owner reports such a start with `thread/start/pending`:
  - `starting` before the worktree is prepared.
  - `setup` with the latest environment setup progress, keyed to the start.
  - `landed` with the thread id once the provider creates it, before the owner announces the thread (its parent, pin, or `thread/started`). The owner holds provider `thread/started` notifications and newly read active Codex lists during a reported fork's provider request until the fork's row can identify its thread. See [the Codex start-order capture](../apps/desktop/docs/protocol-captures.md#codex-thread-start-and-navigation).
  - `ended` exactly once, last, after a refused start has rolled its worktree back.
- A refused start's row goes at `ended`. A landed start's row stays available until a collection in the displayed lens contains its thread, the thread is archived, or 15 seconds (`LANDED_START_COLLECTION_GRACE_MS`) pass after the window receives `ended`, whichever comes first. Thread-detail reads, hidden-lens arrivals, and empty, failed, or superseded refreshes leave the handoff in place within that bound. The bound covers a thread that lands where the view draws nothing (a collapsed **Unpinned** section or project, **Settled**, a filter), which no collection ever admits. The same bound applies to a renderer launchpad's landed row. A start the owner has not ended never expires.
- Attention hides a completed starting row once known thread state places it outside the current scope. Its handoff remains available in other lenses.
- Sidebar loading and provider checks keep starting rows and already admitted rows visible.
- The owner keeps in-flight reports in memory. Local windows subscribe to live reports before reading that snapshot. A terminal report wins over a late snapshot and the newest setup sequence wins over older output. Federation viewers see the created thread through regular navigation.
- Selecting a to-do start opens its submitted prompt, elapsed time, and live setup output. Completing the start opens the created thread. A refused owner start returns to its source when present and drops out of history. Only a refused renderer launchpad can restore a composer visit. Windows that see a created thread's setup fail retain the warning even when its start had no preview prompt. A thread waiting on a setup decision still offers Continue and cleanup. A handoff's row opens its local source while it is starting. A starting row with no view or thread to open is status-only until it lands.
- `thread-start-pending-row.property.test.ts`, `pending-thread-starts.test.ts`, and `pending-thread-start-collection.dst.property.test.ts` hold these rules.

### Group archive

- Prepare the complete archive list before removing any row. Discover viewer-mounted members and owner-listed descendants, including unloaded threads.
- Identify a target by owning instance, backend, and thread ID. Same IDs on different owners are different targets.
- Show the exact count, titles, and owning machines for confirmation. Execute that same identity snapshot after confirmation.
- Owner relationships determine descendant-first order. A viewer-mounted child remains selected when its owner names a different or unloaded intermediate parent.
- Parent changes after confirmation do not cancel an archive or remove a target from the list. Newly added children do not join the confirmed list.
- Attempt every confirmed target even if another target fails. Retain failed rows and report the failure; remove viewer pins only after the owner accepts the archive.
- The owner still preserves surviving children using its current relationships when archiving each individual thread.

### Unread behavior

- Show unread state as an orange cookie on thread rows in every lens.
- A fresh profile takes its initial read baseline from existing provider inventory. Threads created on the owner during startup are new work and become read through the same viewer actions used after startup.
- Reading a thread never changes it while the operator is still on it, in every lens and under every filter. Opening a thread writes nothing: the owner keeps it unread, so it keeps its cookie, its counts, and its place in Attention, a narrowed Attention, and a filtered Directories list. A read written on open would drop the thread being read out of any list that shows only unread threads, while the row elsewhere still drew a cookie.
- Leaving the thread writes its read (`releaseRetainedUnreadThread`). Leaving means selecting another thread or a composer, including through Back and Forward. Switching lenses, or opening another pane with the same thread selected, is not leaving. If another window, peer, or messaging surface already read the thread at or past the revision this window holds, nothing is written, even when later activity made it unread again: a single-thread write sets the watermark exactly and would move a newer one back.
- The read covers the newest revision this window showed while it was foreground and the thread view visible (`retainedUnreadThread` holds it). Activity that arrived while the window was away or the view was hidden stays unread after the operator leaves.
- A selection the operator did not make (launch restore, the fallback after an archive) writes nothing when it changes.
- Replying clears unread at once, while the thread is still selected. The composer reports accepted sends and steers through `onUserRepliedToThread`, which calls `markThreadsSeen`. So does a thread the operator just created here (a fork or a launchpad send).
- The operator can explicitly choose Mark Read for one thread or the selected set; it writes at once. Mark Unread on the open thread holds until the operator leaves and returns; it stops holding the thread before its write, so leaving during that write does not read it.
- For a selected set, mark only its unread threads that support the single-thread action.
- Remote threads support Mark Read from the main window when their peer is connected
  and grants `thread_navigation`; send the read watermark to each thread's owner.
- A read is not written when the window closes with the thread selected. The next launch restores that selection as an automatic one, so the thread stays unread until the operator opens it again and leaves it.
- `useThreadNavigation.unread-departure.model.test.tsx` states these rules over random select, activity, lens, and visibility sequences.

### Reply acceptance

- Report a reply only after the backend accepts it.
- Do not report a reply when the operator only attempts it.
- Call `onUserRepliedToThread` only after `startTurn` or `steerTurn` resolves.
- Apply the same rule when `useQueuedTurnRelease` sends a queued turn.
- When a queued dispatch is in flight, refuse a direct start on the same thread.
- While a direct start is in progress, hold newly dispatchable sends in the queue.
- If the send fails, keep the thread in Attention.
- Early reporting would remove a thread for a message that never left the machine.
