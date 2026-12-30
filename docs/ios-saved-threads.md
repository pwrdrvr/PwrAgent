# Saved threads on the iPhone

PwrAgent for iPhone keeps the threads and lists it has read in SQLite on the
phone. A thread opens from that copy at once. The computer that has the thread
then confirms it, and what is new comes in below. This page holds the rules and
the reasons for them.

## What the person sees

| The line under the title | What it means |
| --- | --- |
| Up to date · Encrypted · Studio | The computer answered on this connection, and the phone follows its changes. |
| Saved copy from 2:14 PM · Catching up… | The phone shows what it saved while it connects and reads. |
| Offline · Saved copy from 2:14 PM · Reconnecting… | There is no connection. The time is when the computer last confirmed the text. |
| Connecting… or Loading messages… | Nothing was saved for this thread yet. |

This line is about the text on screen, never about what the thread does. The line above
the message box says that, in [turn-state.ts](../apps/ios/turn-state.ts), and it is the only
one that does. It says **Working** when the open thread or its row in the thread list says
so. The thread knows of a turn first. The row also counts sub-agents and background tasks. A
turn that waits for an approval or an answer says that instead.

A saved copy never says that a thread works, or rests. Only the computer knows that, so the
line is hidden until the computer has answered on this connection. A row that is only a saved
one does not count either.

A lost connection, another app, a locked iPhone, a page that iOS ended and a new
start of the app all come back to the same screen, thread, message and draft. A tab
chosen under **Settings → Open the app on** replaces that only for a new start.

## One rule for the transcript

`ThreadCopy` in [thread-copy.ts](../apps/ios/thread-copy.ts) holds the messages of an
open thread, oldest first. From `fresh` down they are exact: the computer sent
them on this connection. Above it they are a saved copy.

A page joins the copy at the first message that both have. If the two are not
known to be neighbours, the lower message carries `gap`, and the phone says
**Messages are missing here**. With a verified compact history window, each tap on
**Load missing messages** or **Earlier messages** reads one page. **Load details**
requests the activity and pictures separately. A compatible older owner can
still use the previous reader, which reads up to ten pages to close a gap.
A row that did not change keeps its node, so nothing flashes and
the message in view stays where it is.

Saved messages above the newest page can be out of date. The older reader checks
them as they come into view. A message that was edited or removed above the newest page
while the thread is open and connected is corrected the next time the thread opens or
connects.

### Why there is no "newer than" read

The computer keeps no list of past edits that a phone could continue from after a
disconnect. For one connection it remembers two places to continue paging, above its newest page and above the
last older one. A read for "everything after this message" would miss edits and
removals, so the phone would have to read the newest page anyway. Joining pages by
message ID needs no change to the protocol, and works with every computer
that can already show a thread.

## Storage

[Saved.swift](../apps/ios/Saved.swift) owns the database and is the only code with SQL.
The page calls it with `saved` messages: `read`, `put`, `drop`, `forget`, `keep`,
`size` and `clear`. It is not IndexedDB, because the page's own storage is
never written to disk.

* The file has iOS's complete protection, so it cannot be read while the iPhone is
  locked. The app closes it then. It is left out of backups.
* Rows belong to one pairing: the computer, this iPhone's key for it, and the other
  computer behind it if there is one. A new pairing never finds what an old one left.
* It is a cache. The computer has every row. A damaged file, or one from another
  version of the app, is replaced by an empty one, and the phone reads again.
* It keeps at most 200 threads, 64 MB and 30 days since the computer last confirmed a
  copy. The thread that was open longest ago goes first. One thread keeps its newest
  500 messages or 2 MiB of UTF-8 text. A list keeps its newest 200 rows.
* Images, open Inbox items and answers, and to-do cards are not saved. A message still says how
  many images it has, when it was sent, and how many steps came before it. The steps are
  read from the computer when the person opens them.
* Thinking that is still being written is not saved, and leaves the screen with the
  connection. The same goes for the latest steps of a running turn. Only the computer
  knows what a turn does now.

### What deletes a copy

| What happened | What the phone deletes |
| --- | --- |
| The connection ended, for any reason | Nothing |
| The phone became read only | Nothing |
| Cloudflare wants a sign-in | Nothing |
| A computer refused one thread | That thread |
| A computer behind the gateway no longer lets this iPhone read it | What came from that computer |
| The phone lost read access, was removed, or the computer has another identity | Everything of that pairing |
| **Forget** | Everything of that computer, before its keys |
| **Settings → Delete saved threads** | Everything, for every computer. What is open is saved again as it changes |

A computer tells a removed iPhone so when it next connects, after the phone proved who
it is. The phone believes that only from the computer's pinned key. An older desktop
closes the connection without a reason, and a phone that never connects again hears
nothing. Its copy then goes after 30 days.

A computer whose Connect is stopping, or that cannot read its list of iPhones, only
closes the connection. It never says that a phone was removed.

## Verifying a compact window

On an authorized connection, up to eight nearby saved messages can supply
fresh hashes of the text on the phone. A hash alone conveys no position,
delivery or membership. The owner checks the prefix against its current
projection and returns the order, current metadata and missing bytes. The
phone validates the response before it can become a live page. A prompt
that has never been sent stays in the composer and supplies no hash.

Only the active process keeps the history proof cache. Forgetting a
pairing, losing access or clearing saved data drops the corresponding
proofs. Suspension clears them. The protected copy still follows the
existing age, space and lock rules. No cursor, bearer handle or new table
is written. Unchanged immutable messages reuse their measured byte size.

## Writes

A copy is written when the newest page arrives, at the end of a turn, when the thread
or the app is left, and at most every five seconds while an answer streams. A list is
written every 30 seconds at most, and when the app is left. Each write is one transaction with only the
rows that changed.

One minute of a streaming answer is at most 13 writes, which
`scripts/connect-ios.test.mjs` checks. In a thread with 500 messages, 12 writes
came to 97 KB of log for a short answer, 233 KB for 6,000 characters and 660 KB for
40,000, and SQLite writes it once more into the file. Two hours a day of watching
answers stream is about 25 to 55 MB.

## Coming back

A hidden app keeps its connections for five seconds, and its content always. After
that it lets them go and connects again on return. The first try is immediate. iOS can
stop the page between any two steps, so everything that matters is written when the
app is hidden, not later.

Older messages that arrive after the app was hidden are written at once. The five
second wait is only for an app on screen.

A long thread is drawn in steps: first the last 30 messages, or from just above the
place the person left, then 40 at a time. With 500 messages that shows the first one
after about 0.17 seconds in the Simulator, where drawing all of them took 0.27 to
0.46 seconds.

Whatever has its own socket, such as a voice call, is not part of this. Nothing here
closes every connection of a computer.

## Lists

A saved list has no place in the computer's feed, so the phone always reads it again.
The newest page goes over the saved rows as soon as it is live. The rows below stay
until the pages that replace them are read, so the list never gets shorter only because
it is still loading. A gateway that changes all the time can keep those rows a while.
They are saved like any others, and never count as complete.

During that catch-up, a timeout on one page leaves the feed and any open
thread connected. The phone waits before asking for the missing page again.
If the connection itself breaks, the phone resumes the feed first. It can
continue from the pages already checked against that same revision, even
during a refresh that started a new feed. If the reply was lost, the gateway
can read that page again, including the final page. It checks every contributing
computer again and returns the same next cursor. Using that next cursor retires
the previous one. Retrying a page cannot extend its original 90-second deadline.

An older gateway may have spent the cursor. The phone allows for a racing
feed update and rebuilds from the head after a second refusal. A change to
the head replaces the starting point. Losing the pairing or its read access
discards it. The phone never writes this position to disk.

The title and messages of an open thread can arrive separately. If only the
title times out, the messages stay live while the phone checks the title
again. A timeout while reading earlier messages retries that page on the
same connection, using the current compact history cursor if a refresh
replaced it. A new connection must confirm the newest messages before
it can go further back. None of these reads resubmits a reply.

## Checks

The gateway test cuts the link during the last page of a list that the
phone is checking after a restart. Each page contains three synthetic rows.
The phone reconnects to the same revision. The figures count the resume
cursor, collection read parameters and returned pages encoded as CBOR.
They exclude authentication, framing, encryption and lower network layers.

The fixture issues a fresh 32-byte continuation for each new page. Each
row below measures work after reconnect. A lost reply means the gateway
processed the request before the cut. A lost request never reached it.

| Pages in view | Lost reply at `93d806eb5d` | Lost request or reply with page replay | Nothing missing |
| --- | --- | --- | --- |
| 4 | 8 requests, 1,192 bytes | 2 requests, 278 bytes | 1 request, 5 bytes |
| 8 | 12 requests, 2,286 bytes | 2 requests, 278 bytes | 1 request, 5 bytes |
| 16 | 20 requests, 4,474 bytes | 2 requests, 278 bytes | 1 request, 5 bytes |

Before page replay, a lost request already cost 2 requests and 278 bytes.
The tests check both cuts and the unchanged budget at all three depths.
These counts cover the phone's list alone. An open thread verifies its text
separately. The fixture cannot measure cellular packet loss or behavior on
a locked device.

The desktop gateway keeps one checkpoint per history, up to eight histories.
It saves the last input cursor and range digest (32 bytes each), page limit,
expiry and one starting position per contributor. An owner cursor is at most
64 bytes. It stores no extra rows and makes no disk writes. A retry costs one
normal page read per contributor. In the desktop fixture with one local and
one remote contributor and a 32-byte remote cursor, V8 serialized the extra
replay state to 217 bytes at depths 4, 8 and 16. With 32 contributors each
holding a 32-byte cursor it took 2,231 bytes. These sizes include synthetic
owner names and exclude heap overhead.

* `connect-dashboard-resume.dst.test.ts` checks the desktop gateway across
  generated interruptions, expired inputs, refusals and owner page boundaries.
* `scripts/connect-ios-gateway.dst.property.test.mjs` restarts the app at any moment
  while the computers change.
* `scripts/connect-ios-saved.dst.property.test.mjs` runs the real page against a
  computer, a network and an iOS that do things in any order. The transcript ends equal
  to the computer's, and no absence takes a message off the screen.
* The same file counts work: how many messages are measured while text streams or the
  person scrolls, and how many pages are read into a gap. Neither may grow with the
  thread or with how busy it is.
* `scripts/connect-ios-screens.dst.property.test.mjs` moves through every list, thread,
  review and request on two computers, with drafts and replies, while the app is hidden,
  locked or ended and the network comes and goes. The screen, the list and the draft
  stay. Each reply arrives once at most, and is on the phone if it did not arrive.
* `scripts/connect-ios-saved.property.test.mjs` covers joining pages, and writes that fail.
* `scripts/ios-saved.test.mjs` compares Saved.swift with the model that those tests use.
* `scripts/connect-iphone-saved.test.ts` is the proof in the Simulator, with the real
  app, WebKit and SQLite. The Simulator never stops a hidden app, so the test freezes the
  processes. See the [app's README](../apps/ios/README.md#comparison-and-verification).

Time to the first readable message in that test, with 60 ms each way:

| | Before | With saved threads |
| --- | --- | --- |
| Opening a thread again | 702 ms | 48 ms |
| Coming back to the app | 704 ms | 0 ms |
| Starting the app again | 1,568 ms and a tap on the thread | 85 ms, in the thread, without a network |
