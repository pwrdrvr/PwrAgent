# PwrAgent Connect for iPhone

Connect links an installed iPhone app to a PwrAgent computer and, through it,
to the other computers in its Federation. A phone can also pair with several
computers that are not connected to each other.
Each computer uses its owner's existing Federation gateway and Cloudflare
Access application. Access authenticates the phone before the WebSocket
upgrade enters the tunnel. PWF3 then authenticates the approved device and
encrypts its session with the computer. Ad hoc Federation stays independent.

## Build for iOS

Run `pnpm install` at the repository root. Use Xcode 26 or newer to compile
the [shared app icon](../desktop/build/icon.icon) and its iOS 18 fallback.
The iOS Simulator builds from a clean checkout with a separate example
bundle ID and no Apple team.

For an iPhone, sign in to Xcode with your Apple account. Debug and Release
default to the PwrDrvr team (`T44CNHC4UH`) and bundle ID
`com.pwrdrvr.pwragent.mobile`. If you have signing access to that team,
you can build directly. Xcode manages provisioning automatically.

To build with another Apple team, run this once per checkout from the
repository root.

```sh
cp -n apps/ios/Signing.local.xcconfig.example apps/ios/Signing.local.xcconfig
```

Edit the ignored `Signing.local.xcconfig` file. Set `DEVELOPMENT_TEAM` to
your Apple team ID and `PRODUCT_BUNDLE_IDENTIFIER` to a unique reverse-DNS
identifier under your control. These overrides apply to both Debug and
Release device builds. Keep certificates and private keys in Keychain.

Keep the same team and bundle ID for updates. A different ID installs a
separate app that needs its own pairing. If another build handles the same
`pwragent-mobile` links, paste the pairing link into the intended build and
compare the code on the computer. Forks should use their own identity and
branding. See Apple's [bundle ID guidance](https://developer.apple.com/documentation/bundleresources/information-property-list/cfbundleidentifier)
and [Xcode configuration files](https://developer.apple.com/documentation/xcode/adding-a-build-configuration-file-to-your-project).

### Direct connections

Over PwrDrvr Connect the app can move from the relay to a direct QUIC link. That
needs [`link/`](link/), a small Rust library over `pwr-link`. The source of
`pwr-link` is in a repository that is not public yet, so a build has it only when
it asks:

1. Install [rustup](https://rustup.rs). It fetches the pinned toolchain and iPhone
   targets by itself.
2. Check that `git ls-remote ssh://git@github.com/pwrdrvr/dormer.git` answers.
3. Add `PWRAGENT_DIRECT_QUIC = YES` to `Signing.local.xcconfig`, or pass it to
   `xcodebuild`.

Every other build says nothing about direct links and stays on the relay.

The app then has the notices of about 90 libraries in `DirectLinkLicenses.txt`. Run
`link/notices.sh` after a change of `Cargo.lock`. One of them, `foldhash`, is under
Zlib, which is not on this repository's [licence list](../../docs/third-party-license-notices.md#changing-the-allowlist).
PwrDrvr LLC has to approve it before such a build goes to anyone else.

## Pair a phone directly over tailnet

1. Connect the computer and iPhone to the same tailnet. In desktop
   **Settings → Federation**, set Mode to **gateway** or **dual**, and turn on
   **Direct over tailnet** (or listen on `0.0.0.0` or the computer’s tailnet
   IPv4 address). Tailscale Serve, Funnel, Cloudflare, and PwrDrvr Connect are
   not required.
2. In **Settings → Federation → PwrAgent Connect**, choose **Pair iPhone
   directly over tailnet**. Scan the QR code with Camera, check the computer’s
   tailnet address and port, and tap **Pair directly over tailnet**. Computer
   pairing codes in the Tailscale section are for computers, not iPhones.
3. Compare the eight characters on both devices before granting access.
   Choose **Allow reading** or **Allow reading and sending**. Because Direct
   over tailnet connects straight to the gateway port without Tailscale Serve’s
   identity headers, the pinned key, code comparison, and explicit approval
   govern device access.

Direct over tailnet does not use Cloudflare or the PwrDrvr Connect relay.
An iOS build from before Direct over tailnet rejects the saved computer list if
it contains a Direct over tailnet pairing; keep the iOS app updated after
pairing over Direct over tailnet.

## Pair a phone over Tailscale Serve

1. Connect the computer and iPhone to the same tailnet. Use a signed-in
   iPhone with a user identity. In desktop Settings → Federation, enable
   the listener and Tailscale Serve for its port (default HTTPS port 443 or an
   alternate HTTPS Serve port such as 8443). Leave Funnel off.
2. In PwrAgent Connect choose **Pair iPhone with Tailscale Serve**. Scan with
   Camera, check the computer’s MagicDNS address (and port when non-default),
   and tap **Pair over Tailscale Serve**. The desktop federation QR is for other
   computers.
3. Compare the eight characters on both devices before granting access.
   Choose **Allow reading** or **Allow reading and sending**. Revoke a
   phone from the same panel, even while Tailscale Serve is offline. Keep
   Tailscale connected when using the app.

This route uses the existing HTTPS Serve mount at `/pwragent-federation`.
It does not use Cloudflare or the Connect relay. Each desktop profile has
one phone gateway. Unlinking it removes existing phone approvals and leaves
Federation, Tailscale Serve, and Cloudflare settings unchanged.

## Pair a phone through Cloudflare

1. Open [PwrAgent.xcodeproj](PwrAgent.xcodeproj) in Xcode. Select the PwrAgent
   scheme and an iPhone running iOS 18 or newer. Run the app.
   Xcode bundles the local TypeScript client using the worktree's esbuild.
   [Developer Mode](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device)
   is required for development builds.
2. Run the desktop from this branch on the computer that owns your threads.
   Under **Settings → Federation → PwrAgent Connect**, use an online gateway
   set up on this profile with **Sign in with an identity**. First-time users
   can choose **Set up PwrAgent Connect** and follow the guide.
   Keep Managed OAuth and the 127.0.0.1 callback enabled. The Access application
   must cover the whole hostname including `/v3/fed/ws`. Keep the gateway's
   validation service token active. The phone receives no service token.
3. In **PwrAgent Connect**, choose **Use protected gateway**. Once **Online**,
   choose **Pair iPhone**. Scan the QR with Camera or paste the link in the app.
   Check the hostname, tap **Sign in and pair** and sign in to Cloudflare Access
   with an allowed identity. Compare the eight characters on both devices.
   If they differ, cancel on the desktop and generate a new QR. Each invitation
   expires after five minutes and can approve one device.
4. Choose **Allow reading** or **Allow reading and sending** on the computer.
   Sending can start agent work with the existing thread's permissions and
   incur provider charges. Browse local threads, open one, load earlier messages
   and send plain text. The dashboard reconnects saved computers when reopened.
   Threads on computers connected to this one open through it, with the same
   access. They need no pairing of their own.
5. **Revoke** on the computer removes one phone's grant and closes its session.
   Already accepted work can continue. **Forget** on the phone clears its key,
   local Access grant and pending receipt. **Unlink this computer** removes all
   phone access and leaves the shared gateway, Access application and DNS intact.
   Keep the owner awake and online.

**Online** requires a successful check of the exact phone URL. For both
HTTPS and WebSocket upgrades, the gateway must observe the authenticated
control, and Cloudflare must refuse the anonymous control without it reaching
the gateway. OAuth discovery must also succeed. If a check fails, check the
gateway profile, Access policy, service token, Managed OAuth and secure
storage. A bare hostname, a client-only setup or a tunnel alone is insufficient.

An earlier prototype created a separate tunnel without Access. Those links
cannot reconnect. Unlink the old registration, remove only the matching
prototype DNS record and named tunnel in Cloudflare, then pair again. If the
owner key or Access application changes, verify the computer out of band,
forget the old entry and pair again.

## What the phone can do

Threads opens with all loaded work by recent activity. Each current owner
sorts its own inventory before paging. Older owners may return Attention
rows first. A page contains up to 50 rows. Scrolling near the end loads the next available pages, including while
filtering or searching, with up to four automatic reads at once.

Attention is a separate lens. The owner supplies membership, request kind,
unread and pinned flags, and a bounded summary of up to eight attached
reviews per thread. Filters and Reviews cover loaded pages only. Star a
thread to include it in the phone’s Watched filter. Switching tabs, opening
a thread, returning from the background or starting the app again keeps list
positions and filters. The thread key includes the pinned computer, backend and thread
ID. From each paired computer on CONNECT v3 or later, the phone requests
one recent dashboard from that gateway. Each authorized owner contributes
its own summaries over an authenticated link. The gateway can read the
summaries. A partial response is marked as catching up. Remote rows include
the federation instance ID, so they never open the gateway’s similarly named
threads, reviews, drafts or reply routes.

The dashboard can list 31 other computers through a gateway. With CONNECT
v25 on the phone and gateway, the live computer count stays visible above
the list. Tap it or focus it with the keyboard and press Return, then
choose **Other computers…** under the connection you want to use. Each tap
checks up to 16 more candidates. **Keep looking** checks the next batch.
A batch can be empty even when there are more batches to check. A short
code beside each name helps distinguish computers with the same name.
Match it with the code in Federation settings. The code is a display hint
only. It cannot verify identity or direct a request.

Choose a computer to see up to 25 of its threads at a time, including their
project names. Tap a thread to open it, or **New thread** to choose a project
and confirm a start on that computer if permitted. The picker leaves the
combined dashboard unchanged. It does not refresh in the background or add
these threads to saved lists. Use **Refresh** in a thread to see new messages.
To select a second thread, go back and tap the status again. The picker
rechecks the same computer. Use **Other computers** to start a new scan.
The picker supports reading, replies and new threads within the computer's
permissions. It does not offer terminal, file
transfer or attached review tools. If the connection passes through another
computer beyond the gateway, messages are text only. Pictures, uploads and
the activity details that travel with pictures are unavailable on that route.
Check again if the connection changes, a scan takes longer than two
minutes or the selected view expires after about 15
minutes. Keep **New thread** open until Start finishes. If the connection
drops, the computer may have started the thread. Check its list again
before sending the first message. Older phones and gateways keep the
existing dashboard.

The gateway verifies each candidate before returning its name. It checks
the selected route and access again on use. An unavailable computer cannot
be distinguished in the list from one that is not shared with this phone.
The continuation can reveal roughly how many candidates remain to check.
It gives neither their identities nor a count of accessible computers.

On CONNECT v5 a remote row opens its own thread through the gateway. Pairing
the phone is the only approval: Read only or Read and send applies to every
connected computer, within the access that computer already gives the
gateway. A row shows Summary only when either computer needs an update.
If the owner goes offline, the draft stays and the phone reads again when it
returns. An unconfirmed reply is looked up and never sent twice.

On CONNECT v7 the phone also lists and runs that computer’s to-dos, starts
threads on it and checks its reviews live. The work happens on the computer
that has the thread, with its own projects, providers and forge account. A
computer on an older version keeps threads and replies. Its reviews show the last
saved status, and the computers sheet asks for an update. The phone sends each
action once. After any failure, trying again repeats the same request.
To-dos of each computer refresh when one of its own threads changes, after an
action and when Attention opens, with at least five seconds between reads.

A link to another thread shows that thread’s title. Tap it for a card with the
thread’s state, project, computer, summary and reviews. Hold it, or tap **Open
thread** on the card, to open the thread at the message the link names if that is
among the newest messages. **Back** returns to where you were reading. A link that
names no computer means the computer that wrote it. When this iPhone cannot reach
the thread, the card says why.

On CONNECT v8, tap a `localhost` or `127.0.0.1` link in a thread to open the page
from the computer that runs the thread. This needs **Read and send**, and **Allow
port forwarding** on that computer. The thread must show the link or run the
server. The page opens in a sheet over the thread. Close the sheet, or leave the
app for long enough to disconnect, and the page stops. When a page cannot open,
the phone says why. Ports below 1024 do not open.

**New** opens one small composer. Its title names the project and the computer,
and is how to change them. One pill under the message holds the model, reasoning
level and speed. Below it are the access, workspace and environment; tap one to
change it. They open on
what New Chat on that computer last used, Full Access included. Switching computers
keeps your explicit provider settings and checks them against the destination.
An unanswered Start keeps its exact choices for retry on that computer.
If the destination lacks the selected reasoning level or speed, tap
**Reset unavailable settings** to use its defaults for those choices.
Projects, worktrees and environments belong to each computer. The computer
checks each choice again at Start. If one is gone, the sheet says so and waits for
another; it never picks one for you.

The pill opens the model picker. **Recent** lists up to six settings that threads
started with from this iPhone, on any paired computer, and leaves out those that the
selected computer does not offer. Tap one to use its model, level and speed as they
are. Each provider has its own tab, and a longer list has a search field. After you
tap a model the picker stays open, so you can set its level and speed at the bottom.
Recents are kept in the device Keychain with each computer's drafts, and forgetting
the computer removes them. Recents from the computer's own New Chat are not shown.

A project with environments in `.codex/environments` shows **Environment**, and its
setup runs in the new thread’s workspace before the first message goes out. That can
take minutes, so the sheet makes way for the thread’s page as soon as the computer has
accepted it. The page shows your message, how long it has taken and, from a computer on
CONNECT v18, each step: the worktree, the setup and the agent. Stay, and the page
becomes the thread and sends the message. Leave, and nothing opens by itself: the start
has a row at the top of every list and a ring over any other thread, in the place of
Refresh. Both lead back to it. When it has started, the message is sent and a notice
offers to open it. What you write on the page meanwhile is kept as your next draft.
You can lock the iPhone, and iOS can end the app: the next start of the app asks for
the same thread again. If setup fails, the thread opens with your message unsent and
the reason, or its row says so until you open it. If no thread could be started, the
page says why, and **Change and try again** brings back the sheet as it was. An
environment’s action does not start by itself; run
it from the computer. On a computer older than CONNECT v10 the sheet offers
its providers, starts threads on its defaults, and says that it needs an update.

On CONNECT v11 **Inbox** lists what waits for you on every connected computer:
approvals, app requests, questions and to-dos, whatever thread they belong to.
The newest comes first, by when its computer opened it. Later activity in the
thread moves nothing. Tap **Newest first** to turn the order around, or choose one
project. A project is its repository, so its clones and worktrees on every
computer count as one, and another repository with the same name does not.

Open **Inbox → Factory** to see what needs a decision, what is working,
what is queued and what is on hold. **Refresh** takes a new snapshot of
the computers this phone can reach. A project check can be older than
the snapshot. **Quiet** requires a recent successful check, complete
coverage and no active work. Missing computers can be absent entirely
if they were offline before the phone connected.

Open a work thread to inspect its progress or read the full Inbox item
before deciding. Each action stays on its original computer. If a laptop
goes offline, its work waits there. Other reachable computers can keep
working. The board requires CONNECT v26, NAVIGATION v5 and THREAD_TODOS
on the phone link and a compatible route to each owner. Older computers
keep the Inbox and Dreaming features they already support.

Open **Inbox → Dreaming** to compare computers or select a single computer and project. **Refresh** reads saved results. The phone refresh time is separate from each computer’s last scan. Only reviews still open from that exact scan count toward its total. A partial result can omit work the phone cannot see. A profile scan can span projects even when the repair targets a single project.

**To review** lists proposed repairs before corrections and guidance. A missing price means cost was unmeasured. **Review repair** opens the whole to-do. Check the project, computer, prompt, provider and access before confirming **Start repair** in a new worktree. Use Back to return to Dreaming. Read-only phones can inspect the card. Both links require CONNECT v20, NAVIGATION v5 and THREAD_TODOS. Older computers keep their existing Inbox and Attention actions.

**In progress** shows started fixes awaiting adoption. Choose **Open fix thread** to inspect the work or a recent setup failure on that computer. After adopting a fix, choose **Mark live** on its owner's desktop. **Measured change** compares recorded samples. For failure rates, a lower percentage of turns with failures, errors or retries is better. Run scans and manage **Schedules** on the owner’s desktop. With an older gateway, Dreaming can still show recent Factory workflow steps.

Tap an item to read all of it: the command, the changes, the questions, or the whole
prompt a to-do starts. Then answer it there. The phone sends what you read along
with your answer, so a computer refuses an answer to a request that changed. The
computer that has the thread decides and acts. A **Waiting on you** item is a request
from a thread that another thread waits on. Read it here and reply in its thread.
Releasing the wait instead is done on a computer. Leaving the app keeps the item
open and what you filled in, in memory only. So does going back to the list, or
to the item's thread. An answer stays only with the question it was given to, and
the phone says when the request changed meanwhile. Secrets are never kept.

The list never passes a computer over in silence. It names each one that is offline,
did not answer, does not let this iPhone in, or needs an update, and says nothing
waits only when every computer said so. A computer that takes no answers over
Federation says that approvals wait there without showing them. Inbox reads a
computer when that computer’s inbox changes, and only while the list is open.

On CONNECT v9 paste images into a reply or into the first message of a new
thread, or tap the photo button beside the message and choose from the iPhone’s own
picker. That picker needs no permission: the app sees only the photos you choose,
in the order you chose them. Paste or choose again to add more. A message holds up to
eight images, with or without text. Each one shows in the composer with a remove
button. Nothing leaves the iPhone until you send. The phone turns each image
upright, removes its metadata, and makes it at most as large as a provider reads.
The result is a PNG or a JPEG of up to 5 MB. A model that cannot read images is refused before a
thread starts or a message goes out, and the draft stays. Closing the sheet keeps an unsent new
thread until the app quits, and **Clear** empties it.

On CONNECT v13 the images of a message show in the thread, and an image that an
answer embeds shows in its place in the text. Each one loads shortly before it
scrolls into view, as a smaller copy where that saves enough. Tap it for the full
size, then tap or pinch to zoom. Reading the thread is enough to see them. A
computer on an older build still shows how many images a message has.

On CONNECT v15 tap the microphone over the list, or at the top of a thread, to talk.
The call runs on a paired computer that is signed in to Codex, and sound goes from
the iPhone to the voice service. Ask what needs your attention, and the threads it
names appear on the screen to tap. It can open a thread, read where it stands, reply,
steer, start a thread, answer an agent’s question and close a to-do. It can do only
what this iPhone’s pairing allows on each computer.

Ask to settle an idle thread by name or bring it back. New threads start at
Default Access unless you explicitly ask for Full Access. On an updated
phone and gateway, the first such request shows the computer and project.
When parked, choose **Allow once**, **Allow for this call**, **Always allow**
or **Don’t allow**. Always applies to Mobile Voice requests from this iPhone
on every computer it can manage, including future pairings. The iPhone keeps
this choice in a device-only Keychain item. **Settings → Voice → Ask before
Full Access** revokes either the current call’s permission or Always. If the
Keychain cannot delete the choice, it stays off for this run. Retry **Delete
saved permission** before restarting the app, or the choice can return.
Threads already started keep their access.
**Approve by voice** is independent. A spoken answer cannot grant this permission.

With multiple Macs paired, open **Settings → Voice → Start calls on**.
**Automatic** prefers a connected Mac with voice that can reach the most
other computers. Pick a directly paired Mac to keep calls there. If it
is offline, the phone tries only that Mac. A computer reached through
another Mac can own the work without hosting the call.

The Factory board shows where the next call would start. Use **Change**
to pick a different Mac and return to the same view. Check **Through**
on the call to see which Mac is hosting it. Changing the setting affects
the next call you start, including **Talk again**. Reconnecting or
recovering a call keeps the original Mac. Forgetting the selected Mac
returns the choice to **Automatic**.

Ask GPT Live “How’s Factory on my Mini?” or “What’s holding up Storefront?”
The answer covers the computers visible through the computer hosting the
call. A separate pairing can show more work on screen. Ask to read the
waiting item, or to steer the named thread on its own computer. Changes
to Factory automation, spending and grants stay on the computer.

Before leaving home, check the connection over cellular while parked.
Use a paired gateway that will stay online, with Codex signed in. A call
doesn't transfer to a different computer. When the control connection
changes, the app clears unanswered spoken prompts. Ask it to read the
item again. Check the outcome of a submitted action before repeating it.

The voice cannot approve anything itself. It reads one request out, and then your own
“yes” approves exactly that request. A request that cannot be read out whole, that
could be hard to undo, or that allows more than one action needs a tap. The request is on the
screen with the same buttons as in Inbox. Check that it is still pending before acting.

The page says **Microphone is on** only while it is. Hide the call and a strip keeps
its state and **End call** above every page. The call goes on while the iPhone is
locked or another app is in front, and it keeps the screen from locking by itself.
A locked iPhone cannot approve by voice or open a thread. It also cannot sign in again, so
a call whose connection breaks then ends. A phone call or Siri turns the microphone
off until it is over. A muted or interrupted call ends 30 seconds after its last
answer, and a silent one after five minutes.

Each WebRTC disconnect gets up to 15 seconds to heal. A failed peer ends that
wait immediately. The control line can reconnect to the same call for up to
20 seconds. Before signaling recovery, the phone waits for replay to finish
and the computer to confirm the call is still live. An older computer may take
another eight quiet seconds to confirm. When audio fails, the app can start
one new call per minute on the same computer while in front. It tries to open the line up to three
times within 20 seconds (at 0, 2 and 12 seconds if failures are immediate),
before sending a single start. Mute carries over. Old
words stay on the screen only. If an action or question was outstanding, check
the result before asking again. An unconfirmed tap blocks automatic replacement
even if the spoken question has closed. Leave a dropped call alone until parked.

With the call's audio context running, two falling tones signal a break, two
rising tones signal the same call returning, and three rising tones signal a
new call with no earlier conversation. iOS can silence these cues. A tone
doesn't confirm that a request went through.

### Finishing a voice call

With CONNECT v19 at both ends, say “end the call”, “hang up”, or “after this,
let’s end the call”. Goodbye alone does nothing. Speak again while the
summary is being prepared or spoken to stay on the line. Ending leaves work running and unanswered
approvals in Inbox. With an older phone or computer, wait until parked
before tapping **End call**.

The coordinator can call tools only before it gives the live voice its final
answer. Its last tool, `phone.end_call`, returns the one summary to read and
sends the phone a `closing` event tied to the numbered user transcript.
The phone sends the usual `end` after playback. Both peers must understand
the `startPlayback` offer. A legacy `start` always keeps manual hang-up,
even if a development build advertises the same CONNECT version.

The phone matches the WebRTC output transcript and buffer start and stop by
response ID. While waiting for the gateway, it keeps evidence for up to four
responses and the last unmatched assistant transcript in memory for up to
35 seconds. Replaying an earlier “Goodbye” cannot erase newer audio. The
phone excludes playback already accounted for by a previous assistant turn.
Only the finished user request and its matching `closing` authorize ending.
If speech interrupts early output, the phone cancels a delayed closing
that matches the interrupted response's words. An audio interruption also
cancels a request delivered while paused.
A server stop only means the server drained its buffer. The
phone also waits for audio on the incoming stream and a quiet interval that
includes the output route's reported latency. If that evidence never comes,
the phone ends 35 seconds after arming. A single short chime marks completion
on the existing audio context when available and uninterrupted. The phone
never activates a route to play the chime. A control-line break during the
summary does not trigger a redial. Speaking again cancels the ending and
allows recovery to resume.

When a computer connects or disconnects, only its rows come and go. The rest
of the list stays on screen. This needs CONNECT v6 on both the phone and the
gateway. With an older one, the list clears and loads again when a computer
leaves.

The phone is never told that a computer it cannot see exists. If one is
missing, the gateway’s PwrAgent Connect settings name it and say what to do.

A phone with several pairings merges their dashboards into one list. Each
thread shows once. Its own computer’s pairing comes first. Otherwise the
phone uses a live gateway that can do the most. **Filter by computer** lists
every computer, paired or not. If a pairing is away for more than 90 seconds,
its threads come back through another paired gateway that is connected to it.

Older gateways send only their own inventory. Neither path uses the desktop's
cached copies of federated rows.

Opening a review on a NAVIGATION v4 or newer owner checks just that attached PR or
MR using the owner's forge read policy and shared request budget. The list
and detail show the owner's observation time in the phone's local time zone.
The phone keeps up to 100 observations per owner while browsing the dashboard.
Use Check now to verify again. A failed check can show the prior observation.
Older owners and unchecked list entries show Last check unknown. Browsing
the list never polls individual reviews. An open review stays open. It checks
again when its pull request changes or the computer reconnects, and a merge
that waits for you is on it.

On WORKSPACE_GIT 4 and CONNECT 21, Git read permission adds individual
checks, comments, reviews, discussions and diff pages. Each page comes
from the attached review on its original computer. Refresh the review if
the branch or commit changed. Pages stay in memory only while reading.

With the additional merge permission, choose **Check merge options**, pick
one allowed method, check the owner, repository, branches and full revisions,
then confirm with Face ID, Touch ID or the device passcode. Queues and
trains that control the method stay on the owner. The phone saves up to 16
unresolved receipt identities per pairing in the device-only Keychain.
Reopening the original review checks its receipt. If the thread disappeared
or the review moved, open **Reviews → Pending merges** and choose **Check
merge receipt**. The phone checks only the selected request on its original
owner and thread.

While work is in progress, keep the receipt. If the owner has no receipt
or finished without confirming the outcome, choose **Verify current review**.
If the original target is unavailable, check the forge directly. Forgetting
a receipt stops tracking that request. It neither resends nor cancels the
merge, which may still take effect. Forgetting the pairing removes all its
pending receipt identities.

On NAVIGATION v5 owners with send access, the phone can start new threads
(in Scratch or any owner-listed local project) from the dock or Projects
drawer, and view and act on open PwrAgent To-do cards (Start review, Merge
PR with confirmation, Approve GitHub Actions deployment gates, Start thread
with Full Access confirmation, Send message, checklist steps, and Dismiss)
in Attention and inside each thread. Read-only phones can inspect open to-dos
without executing actions. Attention lists threads that need you before to-dos.

A thread shows what it waits for above its messages: each approval or question
is one tap from the thread, and answering it comes back to the thread. Its
to-dos are one line until you open them. A merge card says how its pull request
stands. What an action did shows at the bottom of whatever screen you are on.
**Undo** is there for six seconds after a Dismiss, with a bar for what is left. The
bar stops while VoiceOver or a finger is on it, under a sheet and while the app is
away, and moves in four steps with Reduce Motion. A second Dismiss goes on top, says
how many wait, and the earlier Undo comes back for at least four seconds after it. The
computer takes back only that dismissal, and says why if it cannot. This needs
CONNECT v16 on the paired computer and on the one with the to-do. Without it there is
no Undo.
A card keeps its question, its error and its command when the list draws again,
and a repeated command carries the same ID, so it runs at most once.

Leaving a thread right after Send, or a new thread before its first message is
out, with photos or without, still sends the message over the dashboard's connection. A thread with an
unsent reply is marked **Draft** in the list.

A line above the composer says whether the open thread is working, idle, waiting
for you or failed, and when it was last updated. It comes from the open thread
and from its row in the live list, so it stays hidden until the thread's computer
answers, and disappears when that computer is away. A snoozed or settled thread
shows only the time while no turn runs, because its row does not say whether other
work does.

The active screen refreshes on owner
invalidations, including renames and rewinds. A scrolled transcript requires
a refresh before sending when the owner reports changes. Updates arrive at
turn and item boundaries, without token streaming or background push. Paged
replay returns message text. Approvals are in Inbox. Terminal access and
file transfers have separate pairing grants and do not ride transcript reads.

On a verified CONNECT 17 route with Terminal access, the selected thread
shows **Terminal**. Nothing starts just from viewing a thread. The sheet
lists that phone's shells for the exact owner and thread. **New shell**
starts one on the owner. **Detach** or **Done** lets go of its stream.
**End** asks for confirmation. The phone neither offers a terminal service
nor sends a shell path. The owner's remote shell policy still applies.

The keyboard sends input immediately. Ctrl applies to the next character.
Paste accepts one line without control characters. A backgrounded sheet
releases the stream. On return it can resume the same session during the
owner's grace period. A dropped connection cannot replay keystrokes or
start another shell. Phone screens stay in memory only.
A phone can save 32 computers. Initial dashboard connections and reconnects
share four dial slots. Each owner allows up to 16 devices. Opening a thread
pushes over the mounted dashboard while dashboard subscriptions stay live
underneath.

Threads and lists that the phone has read stay on it, in SQLite. They open at
once, without a connection, at the message you left. The line under a thread's
title says whether you see a saved copy, what the computer has now, or a thread
that is working. New messages come in below. A lost connection deletes nothing.
**Forget** and the end of read access do. See
[Saved threads](../../docs/ios-saved-threads.md) for the rules and limits.

Every connection lasts through a background absence shorter than five seconds.
On return or a network path change,
the phone tests the encrypted session with one outstanding PING. A missing
PONG closes the session after three seconds. The first reconnect after a
path change can run immediately. Other transient failures use exponential
backoff with jitter, capped at 30 seconds. Ten seconds of stable service
reset the delay. So does a new network, unless the computer answered on it. The
gateway says something at least every 20 seconds. After 30 seconds without a
word the phone asks with a PING, because a dead zone ends a link without telling
anybody. The supervisor never submits a reply. Choose **Filters**
then **Recheck dashboard** to bypass the local delay. Requests share a result
until the refreshed range is applied, the attempt fails or the view closes.

When both ways are set up, the phone tries Cloudflare first and starts
PwrDrvr Connect beside it as soon as Cloudflare fails or asks for a sign-in, and
after 2.5 seconds in any case. The first that opens is used and the other is
closed. Both end at the same handshake with the paired key and give the same
rights. A Cloudflare address that failed goes second for five minutes. After
failures of the Connect service itself the phone leaves it alone for 15 seconds,
and for up to two minutes when they go on. A new network, **Recheck dashboard**
and a return after five seconds end these waits, and a try that began on the
last network starts again. A computer that refuses is asked again after 15
seconds, a minute and then every five minutes: one that is starting refuses
until its phone gateway is open.

The service allows 120 offers an hour and then refuses for the rest of that
hour. Each connection is one offer, and the list and an open thread have one
each. Swift keeps a budget for all computers and views: 60 at once, and one more
every 72 seconds. Nothing resets it, and it is saved for when iOS ends the app, so
a bumpy ride costs short waits and not the rest of the hour. A session does not move from the relay to Cloudflare. It stays until it ends.

A reply that lost its answer is never sent again by the phone. It asks for that
reply's receipt over whichever way is up, and holds the next one in the thread
until the computer has answered for the first.

Closing a session drops its authority immediately. Its rows stay as a saved
copy, and the phone requires a live authorized session to send. A refusal, identity
mismatch or loss of read permission removes affected rows immediately, on
screen and in storage. Failed
pages retry automatically with backoff. For an expired page or new activity,
refresh the affected computer to reload the browsed range. The phone replaces
those pages together only after they all load.

A late dashboard page does not by itself close the session shared with an
open thread. The page retries after a second, doubling the wait up to
30 seconds with jitter. A lost connection resumes the feed and checks
whether the partially read range still belongs to that revision. A thread
retries a timed-out title or history page separately, starting at two
seconds. A network change shortens local waits to at most a second.
**Recheck dashboard** skips the dashboard's local wait. Both respect a
longer wait requested by the owner. Refresh taps during the same read
share its result.

An approved sender can submit replies with up to 16 KiB of text. The phone
stores each ID and pending reply in the device Keychain before transmission.
It takes another reply in the same thread once the computer confirms every
earlier one there as queued. Each keeps its own receipt, and the computer keeps
their order. A reply whose delivery is unknown or failed blocks that thread's
composer until it is resolved. A lost connection, a computer that goes away and
an access change each end a queued answer, so the phone asks again before it
sends more. An app version from before this change cannot open a pairing that
holds two replies for one thread. It keeps them, and shows a storage error until
the app is updated again. Pending replies for a pairing share 128 KiB including
metadata. If a new reply would exceed that limit, the draft stays unsent. The
dashboard then lists every thread that holds replies, queued ones too, until one
of them starts or is resolved.
The computer validates the pinned device, grant and local thread,
constructs the turn itself and uses its durable request ledger. Only a confirmed
queue result shows **Queued on computer**. On ambiguous delivery, use **Check
delivery**. The phone checks the original receipt after reconnect and never
resubmits automatically. The dashboard asks the same way, after each refresh
and on return from a thread. It releases the receipts of replies that arrived
and says nothing about those the computer queued, also when that computer is slow
or away later. It lists the rest as **Reply
not confirmed**, or says that the turn failed, by machine and thread, and a tap
opens that thread. It asks about those again by itself, at most a minute apart.

For replies sent through **Other computers**, the dashboard also shows
**Reply queued**. Once the selection ends, automatic checks stop. Tap
**Find computer** and choose the same computer through the original gateway
to check the receipt. If the computer has moved onto that gateway's dashboard
and still allows replies, tap **Open thread** instead. Neither action resends
the reply.

**Resolve** stays available in the thread while a check runs or the computer is away.
A thread opened again while its reply is still being sent says **Sending…** and
offers it once that ends.
Only the matching composer waits for resolution. **Resolve** lets
you copy the original text or restore
it to an empty draft before clearing the receipt. A reply that the computer
queued can only be copied, because it can still run. Check the thread before
sending another copy. Clearing the receipt cannot cancel work on the computer.
While a thread is working, the composer offers **Steer** and **Queue**. Steer
is selected first and puts the reply into the running turn at its next step.
Queue holds it for a turn of its own. A steer sent after a queued reply waits
behind it. If the turn ends first, or the provider
cannot steer, a steered reply starts or waits for the next turn. Both choices
need CONNECT v12 on the phone, the thread's computer and any gateway between
them. Without it the phone queues every reply.

A thread shows the day and time where a conversation resumes after an hour or
on another day, and the time below each group of messages. While a turn runs,
the line above the composer counts its time, the latest steps stand below the
newest message, and thinking and answers appear as the computer writes them.
Afterwards one line says how long the turn worked and how many steps it took.
Tap it to load the steps with their commands and output. This needs CONNECT v14
on the phone, the thread's computer and any gateway between them. With an older
computer the thread shows its messages only.

Unsubmitted drafts and watches stay in a separate per-computer entry in
the unlocked-device-only Keychain. Forgetting the computer clears them.

### Settings

Open **Filters**, then **Settings**. Each paired computer has a page of
its own. It says only what the phone knows:

- **Connection**: whether there is an authenticated session now and since when,
  the route that carries it at this moment (**Cloudflare**, **Connect relay** or
  **Direct QUIC**, there with whether it goes over the same network), the
  address, and the last problem with what to do about it. **Reconnect**
  drops the session and dials again.
- **Cloudflare Access**: the team, whether this iPhone keeps a sign-in and when
  you made it. Without a session the page says **Saved**, not Signed in,
  because only Cloudflare knows whether it still holds. The phone cannot show
  when it ends for the same reason. **Sign out** deletes the saved sign-in and
  keeps the pairing, drafts and pending replies.
- **What this iPhone may do**: what the computer granted. To change it, choose
  **Revoke** for this iPhone’s ID on the computer and pair again.
- **Other computers through it**: which ones the gateway reaches, and which need
  an update for a phone feature. Computers do not tell the phone their app version.
- **Forget** lists what it deletes before it does.

**PwrDrvr Connect** signs this iPhone in to an account that your computers can
use too. When Cloudflare Access has signed the phone out, or cannot be reached,
the phone then goes through that service's relay. The computer has to be signed
in to the same account and have **Settings → Experimental → Direct connections →
iPhones without Cloudflare** on. Signing in pairs nothing and gives no access by itself: the
computer still asks for the key that it approved, and grants what it granted
before. [What this changes for you](../../docs/federation-quic-carrier.md#iphones-without-cloudflare)
is in plain words. **Sign out** ends these connections and leaves the
pairing and the Cloudflare sign-in alone.

**Saved threads** says how many threads are on the phone and how much space they take,
or that it could not read them. **Delete saved threads** asks first. It deletes what
is saved from every computer, and keeps pairings, sign-ins, drafts and stars. See
[Saved threads](../../docs/ios-saved-threads.md).

**Copy diagnostics** copies the states, addresses, versions and last problems.
It never holds a key, a token, a message or a draft.

For a parked test, copy diagnostics during a call and again after a break.
Record the network and lock state separately. The computer's **Route** is for
app data. The **Voice call** section shows its own control socket, the selected
WebRTC audio pair's candidate types and protocols, round-trip time, inbound
jitter and cumulative packet counts. WebRTC samples are up to five seconds
apart while running. Missing measurements stay unknown. An automatic replacement
also includes the previous call's snapshot at disconnect. The last iOS session
port types observed during capture don't prove which microphone WebKit used.
Share just the voice section for audio troubleshooting. The rest includes
computer names and addresses.

Ordinary preferences are saved in the app’s user defaults, which updates keep. Without a
saved choice, everything behaves as it did before Settings had them. They cover the
computer, model and access that a new thread starts on, Steer or Queue, what Return
does, a tab to open on instead of where you left off, text size, and where web links open. Full Access is not
offered as a default.

**Source commit** is written into the client by [bundle-client.sh](bundle-client.sh)
at build time, with “with local changes” when the sources differed from it.
The script’s output is declared to Xcode, so that every change of the client
also signs the app again.

The images of an unsent or unconfirmed reply are files in the app's private
storage. iOS encrypts them while the iPhone is locked and leaves them out of
backups. The phone deletes them once the computer has the message, when you
remove them, or when you forget the computer. Images go out before the message.
If one does not arrive, or you tap **Stop**, nothing was sent and the draft stays.

If Keychain is briefly unavailable, startup retries the read silently after
200 ms, 500 ms and 1 second. Returning to the app or regaining access to
protected data skips the wait. **Retry** appears only if the read keeps
failing or the saved list is malformed. Pairing and connections wait for
the whole list to load. The phone then checks any pending pairing link
against the saved identities and its expiration time.

## Security and protocol

* Cloudflare serves public login and OAuth discovery at the edge. The native
  client uses [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/),
  authorization code with S256 PKCE, random state and a temporary loopback
  callback. The browser dismissal link carries no code. Keychain stores the
  host-bound grant. Swift refreshes it before reconnecting and supplies the
  bearer on the WebSocket upgrade. WebKit never receives the tokens. Swift asks
  iOS for time to finish a refresh when the app leaves the screen, because the
  answer holds the only copy of the next refresh token. If the answer is lost on
  the network all the same, Cloudflare can ask for a new sign-in. PwrDrvr
  Connect does not depend on it.
* Through PwrDrvr Connect, the phone signs in by authorization code with S256
  PKCE and a DPoP key ([RFC 9449](https://www.rfc-editor.org/rfc/rfc9449)). The
  browser returns by the app's own scheme, which iOS hands to that one sign-in.
  The DPoP key, the refresh token and the pairing keys stay in the Keychain on
  this device. The access token stays in Swift's memory. WebKit never receives
  any of them, only whether somebody is signed in, the workspace's name and
  since when. The approved phone key signs the phone's Connect device in each
  offer. Swift builds those bytes itself, so the page cannot have others signed.
  The refresh token does not change when it is used, so an answer that is lost on
  a weak network does not end the sign-in.
* The Connect address is fixed in the app. Its default service is marked for
  testing. Only a Debug build in a Simulator takes another one, on 127.0.0.1.
* A direct link carries the same encrypted records as the relay, below the same
  session, so it can grant nothing. Its setup messages hold this iPhone's
  addresses and go only to the paired computer, inside the session. iOS asks for
  the local network at the first one. Without it the app still looks for a path
  over the internet, and otherwise stays on the relay.
* The gateway requires the configured hostname, a loopback connection from
  cloudflared and a signed Access assertion for its team and application
  audience. Only `pwragent-fed.v3` is accepted on `/v3/fed/ws`. The phone sends
  `X-PwrAgent-Device: 1` to select the separate device pins on that shared
  endpoint. Keep this header intact through the proxy. An identity
  admitted by Access can reach this route. It still needs owner approval to
  read or send. The encrypted phone registration contains the owner ID,
  private key, gateway identity and per-device keys and grants.
* The desktop checks edge enforcement on activation and restoration. Removing
  Access or adding a bypass later can allow anonymous traffic into the tunnel.
  Origin validation still blocks phone upgrades without a valid assertion.
  Access checks the upgrade. To disconnect an active phone, revoke it on
  the owner. Cloudflare terminates TLS and sees the login identity, hostname,
  network addresses, timing, sizes and public handshake metadata. No PwrAgent
  Worker or Durable Object receives phone traffic.
* The QR carries the owner ID, label, hostname, Access team, public key, random
  challenge and expiry. It cannot grant access. A verified phone signature
  only proposes a candidate. Authorization requires a matching local approval
  and a fresh handshake. iOS holds a different Ed25519 signing key per computer
  in the unlocked-device-only Keychain. Only a signed, app-bundled WebKit client
  can ask the native bridge to sign PWF3 client proofs. The app loads no hosted
  code. Protect both devices and the app signing and update process.
* PWF3 authenticates both endpoints with Ed25519 and uses ephemeral X25519
  and AES-GCM records between the phone and computer. Noise is absent from
  Connect. The network operator has no traffic keys or device approval role.
  Provider secrets, execution, authoritative transcripts and durable receipts
  remain on the owner. Each viewer gets an independent encrypted session.
  A future shared forwarding service could route by opaque recipient handles
  without decrypting records. Reusing one ciphertext across devices would
  need separate authenticated key wrapping and membership rotation.
* The phone offers NAVIGATION v4 and THREADS_CORE v1. It accepts v2 owners
  with the pairing label as a fallback. A v3 or newer inventory carries the owner's
  current federation display name once per page. The phone caches that name
  with local viewer state and distinguishes duplicates by pinned key prefix.
  The name never changes the pinned key, owner ID or Access endpoint. It requests
  the summary inventory via `collection.read` and the selected transcript
  via `thread.history`. Both include an owner cursor. A one-shot exact
  selection loads the title or the selected thread’s review details.
  The viewer follows that cursor with `events.subscribe` or `thread.subscribe`.
  The owner has changed-key notifications, so it sends `SUB_RESET` when
  a view changes and the phone refreshes the bounded snapshot. A paged
  private inventory keeps its current rows until the operator chooses to refresh.
* On a verified direct connection with CONNECT v3 the phone follows the
  gateway dashboard from the last applied epoch and sequence. It stages
  replay up to the acknowledged target before replacing the visible head.
  A new head shows at once and invalidates old continuations. The rows below
  it stay while the phone repairs the range it had loaded, and it waits longer
  each time another change interrupts that. An expired cursor starts a fresh
  read. A refusal purges
  the projection. The phone never replays a send during this process.
* `connect.link` carries the TCP connections of one localhost page. The computer
  that runs the thread decides which port may open, exactly as for a desktop
  viewer, and the phone cannot name another. A listener on the iPhone's
  `127.0.0.1` accepts the page's connections while the sheet is open. Another app
  on the iPhone could reach that port during that time. The page loads in its own
  web view, without the native bridge, saved cookies or the client's keys.
* Grant 3 allows reading. With grant 7 the phone can also issue
  `command.dispatch` and `command.receipt` for a `turn.start` with text and
  images on an authorized local thread. The owner checks the command hash and binds
  delivery to the approved device key. For a thread on another computer that
  owner binds delivery to the device key and the gateway together. Lookup keeps the same durable namespace
  across upgrades. CONNECT 30 adds existing-thread model/reasoning and access
  settings through the native owner commands. It requires the separate, opt-in
  `settings` paired-device permission as well as sending; Full Access needs an
  explicit confirmation for the selected thread. Running changes follow the
  provider's native live or safe-boundary policy, with saved and effective
  settings shown separately. See the [contributor contract](../../docs/connect-thread-settings-contract.md).
  The phone cannot impersonate another caller or migrate a thread's backend.
* `connect.image` carries a message's images in pieces named by their SHA-256.
  The owner of the thread checks the grant, the digest, the format, the size and the
  model again when the turn arrives. The [protocol](../../docs/rfc/pwragent-federation-protocol-v3.md)
  has the limits. The page reads the clipboard only from your own Paste. WebKit
  hands over no HEIC image, so during that Paste the page asks Swift whether the
  clipboard holds more images, and takes JPEGs of them all if it does.
  It also reads the images of a message, by a name that only their computer can
  make. Their bytes stay in the page's memory until you leave the thread.
* A tap on a file in a reply opens it in the iPhone's own viewer, where you can
  share or save it. Source code and other plain text open in the app's own text
  page, in a fixed-width font that follows both text size settings. It opens at the
  line that the link names and marks it, and can search, share and save the file
  under its own name. The line stays on the phone. The phone sends the link
  without it, and the computer opens the file only if one of its own replies in
  that thread has that link. Files of up to 32 MB open, and that computer does not
  need Allow file pull. The bytes stay in a temporary folder, which iOS encrypts
  while the iPhone is locked, until the viewer closes.
  Both the gateway and the thread's computer need CONNECT 28.
* Upgrade the owner and phone together. The shared endpoint uses the saved
  device pins and Access identity. An older phone requires an app update.
  There is no protocol downgrade.
* The listener caps connections at 32, sessions at 16 and concurrent requests
  at eight. Records are bounded at 65,559 bytes and RPC payloads at 256 KiB.
  The phone bounds queues and socket backlog, times out the handshake after
  15 seconds and requests after ten. Reconnection reauthenticates and reloads
  the active view. Oversized pages may fail.
* Saved threads are readable text on the phone while it is unlocked. iOS encrypts the
  file while the iPhone is locked, and backups leave it out. A computer that removed
  the phone while it was away says so at its next connection, and the phone then deletes
  its copy. A phone that never connects again keeps it for up to 30 days.

## Comparison and verification

[T3 Connect](https://t3.codes/docs/remote-access) offers account discovery and
a managed endpoint. Here each owner operates a protected gateway in their
own account and approves each phone. There is no central directory of users
or third-party provisioning in the developer's account. The separate
[managed directory experiment](../../packages/federation/relay/README.md)
records workerd tests and historical measurements for a different design.

From the repository root on macOS with Xcode, Node 24, OpenSSL and an iOS
Simulator runtime, run the following. Set `PHONE_TYPE` and `PHONE_RUNTIME`
to installed simulator identifiers if needed. The defaults are iPhone 17 Pro
and iOS 26.2.

```sh
mkdir -p .local
pnpm exec esbuild scripts/connect-iphone.test.ts --bundle --platform=node --format=cjs --outfile=.local/connect-iphone.cjs
node --test .local/connect-iphone.cjs
pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 \
  scripts/connect-ios \
  apps/desktop/src/main/__tests__/connect- \
  apps/desktop/src/renderer/src/features/settings/__tests__/ConnectSetup.test.tsx
```

The disposable simulator first injects a locked Keychain read and a separate
decode failure into its copy of the native bridge. It exercises the unlock
notification and **Retry**, then injects a transient failure that must
recover automatically before pairing. It uses an isolated CA and a local TLS fixture in
place of Cloudflare and the browser tap. It checks anonymous HTTP and
upgrade rejection with zero origin requests, a denied bearer, reauthentication,
PKCE, the loopback callback and token rotation. The app pairs with two PWF3
owners with colliding thread IDs. It checks the live count's touch target
and keyboard focus, the rows immediately below it and the bottom dock.
It opens the read-only copy first, then reads an automated message, recovers a refused submission, taps Send
twice and loses the connection after dispatch. The owner reopens the SQLite
ledger. The fixture models provisional and queued receipts before returning
the saved dispatch result. The phone receives an update, opens a localhost page through its own listener with
large transfers in both directions, and disconnects on revocation.
The simulator and CA are deleted. Live Managed OAuth, physical-device behavior
and public edge performance still need verification. A previous public test
used the retired tunnel without Access and cannot verify this flow.

`node scripts/ios-new-thread-geometry.mjs` measures the New thread sheet and the page of a thread that is starting in headless
Chromium at iPhone sizes and saves screenshots. The page is the real one; only the
computers are made up. Add `--webkit` to measure in Playwright's WebKit, which is
closer to the iPhone and finds overflow that Chromium does not.

`node scripts/ios-workflow-geometry.mjs` also checks that with an older
gateway the first row of a fully live list starts within five points of
the top. It checks the other workflows, including
the lists, a thread, its to-dos, an approval, questions, a review and a merge, with
larger text, a narrow phone and an open keyboard. It also takes `--webkit`, and
`--source` measures an older page to compare.

`scripts/connect-iphone-images.test.ts` runs the same way. It fills the
Simulator's clipboard, sends UIKit's Paste action to the app and checks the
decoded images that a local computer receives, their order and orientation, a
restart with an unsent draft, and that the files are gone afterwards. Its socket
is a local one, without Cloudflare Access. It also opens the system
photo picker, and hands the app photos as that picker would. It cannot tap inside
the picker, which is another process. It cannot cover the **Allow Paste**
prompt, the keyboard's **Paste from Screenshots** suggestion or a physical iPhone.

`scripts/connect-iphone-files.test.ts` runs the same way. It taps the files that a
reply links, compares the bytes that the viewer holds with the computer's file, and
checks that they are gone once the viewer closes and that a missing file says why.
For source code it reads which lines are on screen, changes the iPhone's text size, and
presses the text page's own Share, Search and Done.
It cannot tap Share or Save, which are other processes, or cover a locked iPhone.

`scripts/connect-iphone-saved.test.ts` runs the same way. It reads a thread, freezes the
app as iOS does when it suspends one, kills the page's process, ends the app and starts it
again without a network. Each time it checks the thread, the message in view, the draft and
what came in below, then the file on disk and that a removed iPhone deletes it. Set
`PHONE_SOURCE` to another checkout's `apps/ios` to time that build.
It cannot cover a locked iPhone, a real suspension or a mobile network.

`scripts/connect-iphone-settings.test.ts` runs the same way. It chooses
preferences, restarts the app and checks that they hold, reads the version from
the installed app and the copied diagnostics from the clipboard, and signs out of a
made-up sign-in in the real Keychain. It cannot cover a real Cloudflare sign-in.
`node scripts/ios-settings-geometry.mjs`, also with `--webkit`, measures
Settings in 25 states and saves screenshots.

`scripts/connect-iphone-thread-settings.test.ts` runs the real WKWebView on a
new disposable simulator with the actual mobile bundle and synthetic owners.
It checks model staging, Full Access confirmation focus, cancel behavior and
draft preservation, saving native screenshots at explicit checkpoints. Run it
with the same standalone bundling pattern above. `PHONE_RUNTIME`, `PHONE_TYPE`,
`PHONE_JOBS` and `PHONE_SHOTS` select an installed runtime, disposable device type,
build parallelism and evidence directory. It does not establish real-provider,
VoiceOver speech or physical-keyboard behavior; the encrypted owner tests and
browser geometry checks supply separate evidence.

`scripts/ios-connect.test.mjs` builds `Connect.swift` for this Mac and runs it
with the desktop's own Connect client, phone route and page client. The service is
a local fake that checks proofs and tokens. It covers sign-in, a removed device,
a wrong clock, a locked Keychain, revocation, and opens, closes and sign-outs in
random order, and numbered records both ways while a direct link comes up, fails
or is lost. The link is a stand-in over TCP. With `PWRAGENT_LINK` set to a folder
that has `libpwragent_link.a` for this Mac (`cargo build --release` in `link/`) and
`PWR_LINK_BIN` to the desktop's `pwr-link`, it is QUIC on both ends. `cargo test`
in `link/` checks the library alone. CI has no access to `pwr-link` and runs none
of this. `scripts/connect-iphone-relay.test.ts` runs like the other Simulator
tests, with the real app: no Cloudflare sign-in, a sign-in to Connect in Settings,
a thread, a cold start, a reply whose answer is lost with the relay, twelve seconds
in the background and a revocation. Only the browser step is replaced.
`scripts/connect-ios-recovery.dst.property.test.mjs` runs the whole page over a
network that fails in generated ways, with `MBT_RUNS` for more of them. Both Connect tests
also run against the real service: start `pnpm run connect:dev` in a PwrApps
checkout and set `PWRAPPS_CHECKOUT` to its path. With `PWR_LINK_BIN` the Simulator
test also moves the open thread to QUIC, on this Mac's loopback. They cannot cover the system's
sign-in sheet, a mobile network or a physical iPhone.

The owner storage test measured three
commits and 24,752 WAL bytes for one submission, one retry and two lookups.
At 140 such submissions per day that is 3.47 MB/day, excluding normal agent work.
Restoring a saved link with no gateway made zero writes across the initial
attempt and five retries. With a running gateway, five retries shared its
lease. Gateway startup and shutdown together cost two commits and 20,600 WAL
bytes, about 0.021 MB/day at one start and stop per day.
