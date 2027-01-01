# Measuring PWF3 history reads

Use the same sequence of explicit reads before and after a history change.
The probe exercises the desktop remote backend, authorizing owner, history
projection and encrypted sessions in one process. A synthetic provider supplies
the rows. No installed device or account is involved.

Reserve [local CPU capacity](local-cpu-checkout.md), then run the probe from
the repository root.

```sh
PWRAGENT_MEASURE_HISTORY=1 pnpm exec vitest run --config vitest.workspace.mts \
  --maxWorkers=4 --silent=false --reporter=verbose pwf3-history-wire-measurement.test.ts
```

## CI history budgets

The Linux **Lint** job runs `node scripts/ci/pwf3-history-budget.mjs` once
on workspace PRs, independently of unit test selection. Run the same command
from the repository root with two CPUs checked out. The GitHub step summary
and local output show measured counts, with more checkpoints under **Other
checkpoints and verified reopens**. A missing phase or link fails the job.
The two-minute step timeout limits CI use. Only work counts determine the
performance verdict.

The desktop and phone must each return exactly 256 KiB, 512 KiB and 1 MiB
of cumulative message bodies at 16, 32 and 64 appends on both routes. A
direct full replay with repeated text supplies the quadratic control below.
The fixtures check the reconstructed screens against ordered source rows
and count bodies in decoded replies, including every full replay page.
Each viewport read costs one provider tail call and zero full reads.
Active and settled desktop reopens, promotion to a different relay and
the phone reopen all require zero body bytes.

The gate checks each read on each encrypted link in both directions and
reports cumulative totals. A 10 KiB desktop request followed by fifteen
2 KiB requests fails even though the total fits in 48 KiB. Counts include
credits and subscription changes after session setup. The phone waits for
each subscription acknowledgment and, during churn, for the owner to
release the subscription before sampling. The byte allowances cover
variable encoding and compression of metadata. Repeated text must fit
inside the compressed reply allowance where compression is enabled.

| Link | Toward owner per read | Toward viewer per read |
| --- | --- | --- |
| Desktop, either hop | 3 KiB, 2 writes | 1 KiB plus new variable text, 2 writes |
| Phone to gateway | 4 KiB, 4 writes | 1 KiB plus new text, 5 writes |
| Gateway to phone's owner | 4 KiB, 5 writes | 1 KiB, 5 writes |

Four phone opens and closes transfer one 16 KiB message in total. After
the owner releases interest, 64 one-byte live updates must cause zero
provider calls and zero traffic on either link. With fresh counters,
refocusing must display the original message followed by the live writer
and transfer only the 64 new bytes. This measures an open session with
its transcript closed, outside idle heartbeat intervals.

The [owner workload](#passive-owner-window) checks all six reader groups.
At 64 appends and one reopen each must have made 65 shared calls, visited
375 rows and hashed only 1 MiB. The gate also makes copies of the measured
results and verifies that it rejects full replay in place of a viewport,
resends, extra provider work, extra or missing link traffic and incomplete
reports. It never reruns the workload for those checks.

The other full replay variants, 1,024-row paging, giant bodies, prefix
scaling and wire probe for piece boundaries remain opt-in. Regular unit
tests still exercise phone and desktop window behavior. The gate uses
synthetic provider data and makes no latency or device claims.

## Reading the results

Each append adds one new 16 KiB assistant message to the same running turn
and triggers a read. The independent source list must match every returned
entry in order. The reports at 16, 32 and 64 are cumulative. The unchanged
reopen starts a fresh measurement. The settled run uses a separate graph.

* `newBytes` is the known input. The probe calculates `repeatedBytes` only
  for this append-only workload. Production telemetry never retains text,
  content hashes or inventories to estimate uniqueness.
* `viewerPayload` and `gatewayPayload` measure decoded Lane 2 success payloads
  received at each hop. `viewerRecords` and `ownerRecords` measure all
  return-direction writes at the encrypted transport after setup. On a
  direct link the probe reports that link once. Compare the repeated and
  variable ASCII runs to see how compression affects these counts.
* `lastReadMs` measures the last backend call through reconstruction. It does
  not measure screen paint, mobile radio delay or how often a UI refreshes.

## Encrypted viewport and full replay control

The same command runs the original full read as a comparison and selects
`thread.window` for an ordinary deferred desktop view. Look for
`"viewport":true` in the report. The test counts the returned text inside
decoded replies independently of owner counters. It also checks record
writes on each encrypted leg. A forwarded byte crosses two links.

| Workload | Cumulative full text | Cumulative viewport text |
| --- | ---: | ---: |
| 16 appends | 2.125 MiB | 256 KiB |
| 32 appends | 8.25 MiB | 512 KiB |
| 64 appends | 32.5 MiB | 1 MiB |
| Reopen the verified active or settled head | | 0 |

These bounds apply to message bodies. At 64 appends one variable ASCII
sample used 1,110,497 bytes of decoded Lane 2 payload and 913,243 encrypted
return bytes per link. Metadata and compression affect the totals. The
1,024-message case requests every hole explicitly. Its six-message first
screen takes one request and all 16 MiB take 171 pages. The 32 MiB item
case requests four consecutive 16 KiB pieces, then stops.

## Verified phone viewport

Run the following after checking out local CPU capacity.

```sh
pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 \
  pwf3-phone-window.test.ts scripts/connect-ios.test.mjs
```

The first fixture runs the shipped viewer, encrypted sessions, gateway
and owner with a synthetic provider. On both paths it checks 256 KiB,
512 KiB and 1 MiB of cumulative body bytes at 16, 32 and 64 appends,
one provider read per request and zero body bytes for the verified reopen.
It also checks an earlier page after the reopen, removal during a read,
new text during the final inventory check, a multibyte live writer, a
previous-generation owner and unverified ingress. The second fixture
checks the screen separately in a DOM. One explicit tap loads one page,
including when that page contains only work. Neither fixture measures
WebKit paint or cellular network performance.

## Sparse history and restart

`pwf3-viewer-window.dst.property.test.ts` holds only messages 1–25, 27,
57–100 and four 16 KiB pieces of message 103. The next open sends
16 KiB for an 80 KiB answer. It checks 27 independently, changes that item,
rewinds and attempts to publish a delayed reply. The 1,000-range case
restarts the owner cache around a live Claude index. Reading one, two or
four selected points visits one, two or four source rows. Requests stay
under 8 KiB and at most 32 hints. A lost private seek hint on a provider
without a matching row returns an expired position. The caller must leave
that region unconfirmed.

`pwf3-desktop-window.test.ts` and `pwf3-phone-window.test.ts` exercise
point reads through encrypted sessions. Neither moves the head. For a
fresh phone cache, 500 available saved rows produce at most one compact
screen of claims. The four-message example transfers 10 of 19 UTF-8
bytes after a six-byte edit and a four-byte append.

## Reuse across several views

A viewer keeps verified message text in memory per thread, screen, owner
and grant. Reuse depends on the bytes held, not on how many threads are open.
Only one transcript is subscribed at a time, and these reads add none.

Run the following after checking out local CPU capacity.

```sh
PWRAGENT_MEASURE_HISTORY=1 pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 \
  --silent=false pwf3-viewer-reuse pwf3-phone-window.test.ts
```

`pwf3-viewer-reuse.test.ts` reads one 16 KiB active message in each of 1,
4, 5 and 8 threads through the encrypted desktop graph, in order, twice.
`pwf3-phone-window.test.ts` does the same through the phone session. Both
count message text in decoded replies at the viewer, direct and routed.

| Body bytes on the next pass | Four views kept | Shared 8 MiB |
| --- | ---: | ---: |
| 1 or 4 threads | 0 | 0 |
| 5 threads | 81,920 | 0 |
| 8 threads | 131,072 | 0 |
| 8 threads after one 16 KiB edit | 131,072 | 16,384 |
| 8 threads after each gains 24 bytes | 131,264 | 192 |
| 5 threads after a relink, promotion or stream reset | 81,920 | 0 |
| 4 threads on each of two owners | 131,072 | 0 |
| 8 threads after access is withdrawn and restored | 131,072 | 131,072 |

The first three rows are the same on the phone. The rest are desktop
readings on the routed graph. The edit and growth rows match on a direct link.

A store holds at most 8 MiB of text, 8,192 pieces, 1,024 pages and 512
saved positions, which is what four full views held before. Each view is
still limited to 2 MiB. A view is charged its text or one 16 KiB piece,
whichever is larger, so a store has at most 512 views. Opening a view
within the limits accounts for that view alone. A replaced cursor can
cost an old position hint without displacing any text.

Under text pressure the store reclaims older pieces from the largest
histories outside the current view and its three most recent neighbours.
It spares each first screen, including the preceding piece when the last
piece is short. If those screens cannot fit, the oldest other view leaves
whole and an outstanding read of that view expires. Four views at the
full 2 MiB each use the entire budget, so repeatedly reading five such
views in order can still miss every time.

The 256 page hints can expire while the first screen still fits. The viewer
offers its surviving pieces on reopen and on a short tail’s continuation,
within the same 32 claims. The regression in
`pwf3-viewer-window.dst.property.test.ts` reads 256 older pages behind a
16 KiB message piece and its one-byte tail. Reopening those two pieces
transferred 16,385 body bytes before the fix and zero afterward.

The opt-in test in `pwf3-viewer-reuse.dst.property.test.ts` reads 64
messages of 16 KiB in each view and explicitly follows every gap. Eight
views reopen for zero body bytes. A ninth adds 1 MiB. Previously, reading
all nine in order again displaced each next view and resent 9 MiB. The
same pass now sends 2,048,000 bytes for earlier pages and zero for the
first screens. The test caps a full second traversal at 3 MiB. This is
decoded text in the owner and viewer fixture, before wire overhead.

Revocation, a changed grant and a lost listing drop every affected view at
once, whatever the count. A view is reused only for the same profile,
viewer, owner, grant, screen, summary mode and thread. The owner proves every piece
again on each read. A view whose grant changed without the client retiring
it can no longer be claimed. It used to leave after four further opens and
now stays until a limit needs its place.

`pwf3-viewer-reuse.dst.property.test.ts` compares the store with the
four-view rule over generated opens, gap reads, single-message checks,
edits, rewinds, grant changes and resets, against an independent replay.
It also runs whole first-screen reads against each other, with revocation,
a new grant, a stream reset and a newer selection scheduled between a
request and its commit.

## A message that ends just past a piece

The owner cuts a message over 16 KiB on a fixed grid from its start, so
that a growing tail keeps its key and sends only new bytes. The last piece
can then be one byte. Before this check, cold-opening one active
16,385-byte answer painted the single letter after the boundary under
**Load earlier**, on desktop and iPhone, direct and routed. The reply
validator in 1.6.47 allows one piece of an item in a newest page, so the
owner cannot add the piece before it to that reply.

The viewer reads on instead. While the screen starts inside a message and
holds less than one piece of text, it asks for the owner's own
continuation. That is one more request for ASCII and at most two when a
block of wide text also ends in a short piece. The owner charges those
requests to the same screen: a 32,767-byte answer below an 8-byte prompt
fills a phone screen with 32,767 bytes, where separate budgets sent
32,775. Every other gap stays explicit.

A writer that the provider page does not hold yet joins the newest page
at the owner. Its text counts toward the same screen. A 16,084-byte
writer above a one-byte tail and six full older rows sent 48,852 bytes to
a phone before that charge and 32,469 after. A writer of one piece or
more already makes the screen useful, so the tail under it stays above
its explicit gap in one request. After a restart the phone offers its
saved pieces to the continuation too, so the piece before the tail costs
no body bytes. Before that it resent 16,384.

`pwf3-first-screen.dst.property.test.ts` runs the shipping owner index,
projection and viewer store against the source rows as the oracle. It
covers one, two and three pieces minus one byte, exactly, and plus one;
two-byte, three-byte and paired characters on the boundary; growth;
rewinds; a joined live writer shorter and longer than a piece; and a
grant withdrawn between the two requests. Its model holds the byte ranges
the viewer already has, and a read may send only what its screen shows
outside them. One scheduler case races an append, rewind or withdrawal
against the provider's answers, and another races two reads of the same
view. A changed message leaves the tail alone above an explicit gap, a
withdrawn grant fails the read, and a read that a newer one replaced
fails instead of painting its tail. A link that drops between the two
requests ends the read as disconnected, so the desktop rereads the whole
screen on the new link, and an unverifiable continuation fails it as any
other unverifiable reply does.

| Case | Requests | Body bytes |
| --- | ---: | ---: |
| 16,385 bytes, cold, before | 1 | 1 |
| 16,385 bytes, cold | 2 | 16,385 |
| Unchanged reopen | 2 | 0 |
| One byte appended | 2 | 1 |
| 1, 64 or 1,024 pieces plus one byte, cold | 2 | 16,385 |

The encrypted cases in `pwf3-desktop-window.test.ts`,
`pwf3-phone-window.test.ts` and the `edge-cold` and `edge-warm` lines of
the wire measurement give the same counts on both routes. The largest
reply payload is 16,592 bytes cold and 263 bytes warm. A message of 1,024
pieces reads two provider pages and hashes 16,385 bytes, as a message of
one piece does.

An owner on 1.6.47 does not charge the continuation, so a first screen
from it can exceed the budget by less than one piece. Sending both pieces
in one reply needs a reply shape that 1.6.47 viewers reject, and so a
negotiated capability.

## One request for earlier history

One window holds at most 16 items on a desktop, every tool call is an item,
and a Codex owner also ends a window at each turn. A single window was
therefore one prompt and its reply, or only tool rows that the transcript
folds into a group already on screen. The desktop viewer now joins windows
from the owner's own cursors until the page holds five prompts. It stops
earlier at 12 windows, at the request's item limit (128 from the transcript),
after 3 seconds, or when the owner refuses a further window. It keeps the
windows that arrived, and the next request resumes at their cursor.

Scrolling up near the top of the transcript sends one request at a time. It
needs no pause between gestures. Opening a thread or resizing the window does
not read earlier history.

## Passive owner window

To measure the owner independently of the wire, reserve CPU as above and run

```sh
PWRAGENT_MEASURE_HISTORY=1 pnpm exec vitest run --config vitest.workspace.mts \
  --maxWorkers=4 --silent=false --reporter=verbose pwf3-owner-tail-measurement.test.ts
```

This fixture calls the owner index with a synthetic ordered replay. Each
request allows 32 items and 96 KiB of text. Six 16 KiB messages fill the
window. The test checks every visible ID, writer, offset and body against
the input, then reopens the same cut. See `pwf3-owner-tail.dst.property.test.ts`
for gap filling against an independent replay.

| Appends | Shared calls | Source rows visited | Text selected (bytes) | Pieces materialized | New text hashed (bytes) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 16 | 16 | 81 | 1,327,104 | 16 | 262,144 |
| 32 | 32 | 177 | 2,899,968 | 32 | 524,288 |
| 64 | 64 | 369 | 6,045,696 | 64 | 1,048,576 |

These counts held for one, two and four simultaneous viewers, including
four different identities with four requests each. A new flight revalidates
the bounded slice even on the same journal sequence. The unchanged reopen
made one more source call and hashed zero new body bytes. A warm first screen
visited six rows for 16, 32, 64, 512, 1,024 and 2,048 source messages.
A single 32 MiB answer returned a 16 KiB suffix and an earlier continuation.
An activity with 100,000 details permitted only a count lookup.

`pieceBytes` charges UTF-8 text, index keys and metadata. `cursorBytes`
charges serialized provider positions. The index is memory-only and bounds
both bytes and entry counts. These counters exclude JS object overhead and
the provider's own storage. A source call in this test is one replay lookup.
Use the encrypted viewport probe above to measure network bytes separately.

## A busy Codex owner

Run the following with a CPU checkout to count individual App Server calls
through the production Codex client and a controlled transport.

```sh
PWRAGENT_MEASURE_HISTORY=1 pnpm exec vitest run --config vitest.workspace.mts \
  --maxWorkers=2 codex-client.test.ts -t 'bounds Codex RPCs'
```

The fixture starts with 1,024 messages in one live turn and adds 256 after
each provider page is captured, before returning it to the owner. Each
message contains 16 KiB. On both direct and routed links, two attempts
issue two descending turn queries without items and two queries for the
newest 16 items. The first screen ends at message 1,791. After the burst,
one more query pair brings the screen to message 2,047. The first read
never claims the later completions. The fixture tests ordering and work
counts. It cannot measure the latency of a running App Server.

Run `pwf3-history-busy.test.ts` for the same race on the original history
operation, including simultaneous windows with different turn limits and
the cases where the owner must refuse the read.

## Busy viewport reads

Run the following with a CPU checkout to check the negotiated operation.

```sh
MBT_RUNS=500 pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=2 \
  history-window-retry.dst.property.test.ts pwf3-desktop-window.test.ts pwf3-phone-window.test.ts
```

A retryable 772 on `thread.window` allows up to three retries of the same
position. The next request waits at least the owner's hint and the current
backoff, starting at 250 ms and doubling with each retry. Jitter spreads
the requests. The desktop keeps one 30-second budget across route changes.
The phone sends the remaining portion of its 10-second request budget.
The client checks time, selection and authority before sending again.

The desktop case opens two windows, then requests one earlier page. With
one refusal for each page the owner sees four requests. The routed case
also delivers four to the gateway. The phone case checks both pages and
both routes. Neither client switches to full history on a busy response.

## Provider observations

On December 28, 2026 I exercised Codex App Server 0.180.0 with an isolated
home, an empty workspace and a synthetic loopback Responses provider. The
fixture completed one turn, then held the next turn at its last text delta.
It queried through App Server both before and after the final item completed.

* `thread/turns/list` with descending order, limit one and `itemsView` set
  to `notLoaded` returned the latest turn, an empty item array and an older
  cursor. `thread/items/list` scoped to that turn returned the newest stored
  items first. The unfinished final delta became a stored item at settlement.
  Keep the live feed for in-progress text.
* A descending limit of two with an item cursor pointing at the third
  fixture message returned the second and first messages in both states.
  A completed `printf` command included its output by default and omitted
  the fixture text with `deferOutput.commandExecution` enabled.
* An ephemeral thread reported paginated history in metadata. It refused
  both the turn list and a full read with -32600 and did not support the
  item list. The passive port reports unsupported and does no eager retry.

A fresh local Codex thread can have a confirmed start and no materialized
turns yet. The four-node fixture checks that subscribing at that point
works before the first turn. The owner uses the empty start result for a
head read only. Older positions expire, forks still read inherited items,
and an ephemeral start remains unsupported.

Codex limits the number of items. A single provider response can still
contain a large answer before the owner selects a piece. Claude seeks the
existing ordered index including memory-only sessions. A cold Claude store
may have to build that index. A separate SDK subagent reader is outside the
passive path. ACP selects from authorized replay with provider wake disabled.
Its cold replay can still materialize the whole source. The only positions
available to viewers are opaque, short-lived handles bound to the principal,
grant generation, session, thread, projection and revision.

### Passive ACP reads

The adapter reads an already running client or the PwrAgent-owned rollout.
It can select an explicitly tagged, time-ordered head from the client without
cloning the prefix. Turn inference, timestamp repair, workspace handoffs and
synthetic history can still require the full replay. The passive path reads
legacy directories in place and includes buffered text without flushing it.

Different windows share a cold file read at the same file identity, length
and timestamps. Cancellation stops the file read when its last reader leaves.
A same-process append can extend a normalized prefix. A replacement,
workspace change or a changed provisional chunk invalidates reuse. The
disposable normalizers represent at most four files, 8 MiB of input and 8,192
records in total. These limits describe source data, not JavaScript heap
usage. They do not create another disk store.

In a temporary Kimi fixture, each prompt was 16 KiB and each reader asked
for the head after every append. Across one, two and four readers, one
normalizer applied 16, 32 and 64 records respectively at the three append
checkpoints. Four independent full replays applied 544, 2,112 and 8,320
records cumulatively. Reopening the unchanged cut applied zero records.
After 64 prompts a buffered answer added one application across four readers,
then zero on another read. This does not measure provider latency. See
`pwf3-owner-tail-registry.test.ts` and `acp-rollout-store.model.property.test.ts`
for the cancellation, replacement, buffering and replay checks.

## Diagnosing a running host

Compare two snapshots of `get_federation_telemetry` with counters included.
`pwf3Counters.history` totals are process-wide, with zero counts omitted.
Use an isolated workload if you need attribution. Older hosts omit this group.

| Observation | Meaning |
| --- | --- |
| `viewer.latest`, `viewer.earlier`, `viewer.joined` | Desktop reads requested and callers that joined an existing read |
| `viewer.screen` | Continuations a desktop first screen added because it started inside a message with less than one piece of text |
| `viewer.warm`, `viewer.cold` | Presence of a latest-page entry on the current viewer session at read start. A hit still requires owner validation. |
| `viewer.install`, `viewer.reset` | First accepted snapshot for a native thread subscription and subsequent reinstalls on that subscription, even when the cursor stays the same |
| `viewer.legacyReset` | A previously established compatibility stream changed epoch. First and duplicate acknowledgements do not count. |
| `viewer.retry`, `viewer.reconnect` | Snapshot retry and retry on a re-resolved route |
| `viewer.disconnect`, `viewer.deadline` | Desktop read attempts returning 770 or 260 |
| `provider.calls`, `provider.rows` | Owner snapshot calls and rows in the accepted provider pages, before filtering, including lookbehind |
| `capture.live`, `capture.cached`, `capture.busy` | Live owner builds, satisfied index lookups and concurrent capture budget refusals |
| `window.latest`, `window.earlier`, `window.cut` | Bounded head, explicit hole and body-free subscription installs |
| `window.replace`, `window.delta`, `window.unchanged`, `window.kept` | Viewport outcomes and retained UTF-8 bytes proved by the owner |
| `window.items`, `window.indexed`, `window.replay` | Provider selection through a page, an ordered index or an existing replay |
| `head.*`, `earlier.*`, `gap.*` | Owner projection counts for latest, earlier and interior pages. `textBytes` counts UTF-8 content and `entryBytes` counts encoded entry metadata. These count selections before transport admission. |
| `tooLarge.*` | Local 1026 guard at provider, raw row reservation, entry header or record, turn index, page selection, response encoding, gap assembly, viewer accumulation or media |

The two endpoints can have different evidence. A viewer can see a 1026
reply before it receives a page. Check the owner counters to distinguish raw
capture from indexing. A cached owner projection can avoid a provider read
while still sending a full page. The counters create no durable writes.

### Locating a slow or refused owner read

`pwf3Counters.historyTiming` separates provider latency from time spent
constructing the owner result. Compare the owner's counters around an
isolated direct or routed read. The gateway and the viewer have their own
process totals. Each stage exposes `.started`, `.finished`, `.totalUs`
and `.maxUs`. Missing keys are zero on hosts with this group.

| Stage | Timed work |
| --- | --- |
| `snapshot` | One history provider page, including a rejected page |
| `capture` | A physical history build including its provider pages, reservation and indexing. Cache hits and shared waiters do not count again. |
| `tail` | A physical request to the bounded provider tail |
| `window` | One attempt to open the owner window, including selection, freshness checks and any shared tail wait |

Divide the difference in total microseconds by the difference in finished
attempts for the interval mean. The maximum is since reset. Durations nest
and can overlap. A cancelled caller can leave a provider running, so
`.started` may exceed `.finished`. Late finishes stay in the epoch that
started the work. No timing includes the return trip to the viewer.

During a burst of completions on the same active turn, the first strict read
can lose the race. The second may return a consistent earlier cut while the
stream catches up. A distinct turn, old-item edit, reset or permission change
invalidates that exception. Check `capture.busy` before attributing 772 to the
owner budget. A viewer's 772 alone cannot distinguish that from admission
on either hop.
