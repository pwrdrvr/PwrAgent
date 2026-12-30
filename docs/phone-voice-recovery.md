# Phone voice under transport loss

**If a call goes quiet, leave it alone until parked.** Check the thread or
Inbox before asking again. Work may have finished even if the reply was lost.
Once parked and unlocked, start a new call if needed. A recovery sound says
nothing about the outcome of an action.

This is contributor evidence for [#5981](https://github.com/pwrdrvr/PwrAgent/issues/5981)
on December 29, 2026. Keep the current recovery windows and fresh-call limits.
A longer gateway wait alone cannot repair a failed media peer. The supported
interfaces reviewed here give us no way to move its live session.

## What can continue

The [phone](../apps/ios/voice-call.ts) creates a WebRTC peer with no configured
ICE servers. Its SDP travels over the paired voice control line to
[ConnectVoice](../apps/desktop/src/main/federation/connect-voice.ts).
[NativeVoiceSessionManager](../apps/desktop/src/main/codex-app-server/native-voice-session.ts)
starts a v3 Director session through the
[Codex client](../packages/owner-core/src/codex-app-server/client.ts).
The answer returns as an event. Media goes directly to the service. The
dashboard route cannot establish the control route or the selected audio pair.

| Mechanism | Evidence and limit |
| --- | --- |
| Keep the peer | ICE can select a usable pair from the existing negotiation. The [public Realtime create-call example](https://developers.openai.com/api/reference/resources/realtime/subresources/calls/methods/create/) shows passive TCP on 443. [ChatGPT Voice network guidance](https://help.openai.com/en/articles/9247338-network-recommendations-for-chatgpt-errors-on-web-and-apps) also describes TCP fallback. Neither promises this candidate on a particular Codex v3 call. No TURN configuration is needed to use a compatible host TCP candidate. |
| Restart ICE | [WebRTC restartIce](https://www.w3.org/TR/webrtc/#dom-rtcpeerconnection-restartice) requires a new offer and answer. Both source revisions below pin `@pwrdrvr/codex-app-server-protocol` 0.174.0. Its `ClientRequest` offers realtime start, stop, list, listVoices and appendAudio/Speech/Text. Only [start](../apps/desktop/src/main/codex-app-server/native-voice-session.ts) takes SDP. `ThreadRealtimeStartTransport.existingCall` takes the ID of an already negotiated call. There is no documented re-offer here. Repeating a retained device and call ID at the gateway skips negotiation. |
| Reattach control | A higher line number can recover unacknowledged events for the same call. CONNECT v19 `resume` cancels a particular spoken ending. It cannot move audio. A [public sideband](https://developers.openai.com/api/docs/guides/voice-server-controls) also leaves audio on the primary connection. [Standby](https://developers.openai.com/api/docs/guides/live-conversations) keeps WebRTC open while inference pauses. |
| Start with context | The pinned `ThreadRealtimeStartParams.initialItems` accepts v3 role-bearing text at startup, up to 128 items and 8,192 estimated tokens. The phone Director omits these and disables startup context. Text history carries neither delivery receipts nor authority. [GPT-Live fork](https://developers.openai.com/api/docs/guides/live-conversations#store-and-fork-a-session) requires a completed stored recording and gives the fork a new connection and ID. It is a separate public API with storage and consent implications. No such operation appears on this bridge. |

These conclusions concern the [App Server](https://learn.chatgpt.com/docs/app-server)
interface and pinned types. No account, service capture or live provider request
was used. A release tag does not identify the build installed on a phone.

## Reproduce the blocked UDP experiment

From a worktree with dependencies and Playwright Chromium installed, follow
[CPU checkout](local-cpu-checkout.md) and run
`GOMAXPROCS=4 node scripts/ios-voice-transport.mjs`. Set `CHROMIUM_PATH` to
a local Chromium headless shell if needed. The fixture uses a disposable
browser context with fake inputs, muted output and oscillator tracks.
It grants the context microphone permission for loopback ICE gathering.
It never requests device media. Control stays up in memory.

The [fixture](../scripts/ios-voice-transport.mjs) runs the actual phone call
class against another Chromium peer. It strips gathered candidates in both
directions, then advertises only chosen loopback routes in the answer. The
UDP sink counts and discards every datagram it receives. For the TCP case a
passive listener on an ephemeral port forwards [framed packets](https://www.rfc-editor.org/rfc/rfc6544.html#section-10)
to the answering peer over private loopback UDP. This blocks the phone's
offered UDP path at startup. It tests neither a system firewall nor a mid-call
transport switch. There is no gateway media relay.

One run with Chromium 153.0.8010.12 on macOS and phone code at `93d806eb5d`.
Time starts before `PhoneCall.start` and ends at listening or ended. Packet
deltas span two seconds after listening and data channel open. Loss, jitter
and RTT come from the phone's final sample.

| Answer | Selected pair | Time | Received phone / peer | Lost | Jitter / RTT | UDP discarded |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Reachable UDP | UDP / UDP | 252 ms | 100 / 100 | 0 | 3 / 0 ms | 0 |
| Blocked UDP plus passive TCP | TCP / TCP | 322 ms | 100 / 100 | 0 | 3 / 0 ms | 12 |
| Blocked UDP only | None observed | Ended at 15,449 ms | No capture opened | Unknown | Unknown | 243 |

All three sent one start. The last peer failed during setup. Its time is
independent of the established peer's disconnect grace. Timings and packet
counts vary. The assertions require bidirectional progress and the selected
protocol on success. These figures say nothing about intelligibility, WebKit,
car audio, cellular routing or whether a locked phone can reconnect. The
[parked checks](https://github.com/pwrdrvr/PwrAgent/issues/5985) still need
both builds, network and lock state, the selected pair and fresh packet
progress, voice control route, and what was heard. Keep raw diagnostics private.

## Recovery rules and cost

Compare `v1.6.47` (`2f2f1d4465`) with `93d806eb5d` in
[PhoneCall](../apps/ios/voice-call.ts) and [VoiceScreen](../apps/ios/voice-screen.ts).

- **Media.** The tag allowed five seconds disconnected. Main allows 15 per
  gap and cancels the timer on recovery. Failure can cut either wait short.
  The tag could request replacement once the service reported live. Main
  requires previous microphone attachment and checks visibility, interruption,
  outstanding actions, unanswered questions and pending endings.
- **Control.** Both use a 20-second dial window. With immediate failures
  on main the attempts fall at 0, 0.5, 1.5, 3, 5, 7.5, 10.5, 13.5, 16.5
  and 19.5 seconds. One uninterrupted outage gives ten opens and zero new
  starts. An opened line may still wait for confirmation, with at least
  8 + 6 seconds allowed for an old gateway's quiet pull and round trip.
  A reply clears that deadline. Recovery requires draining replay through an
  empty reply. The dial budget therefore does not bound total recovery time.
- **Fresh call.** The tag made one ordinary startup attempt. Main tries
  transport at most three times within 20 seconds (0, 2 and 12 seconds for
  fast failures, six-second per-attempt cap), then sends at most one start.
  The 25-second attachment timer starts after the start reply. The screen
  requires more than 60 seconds between automatic replacement attempts.
  Mute survives. Old words stay on screen. A locked phone cannot sign in
  again. Never assume a fresh call will start while hidden or interrupted.
- **Gateway.** One active voice slot. Without an active pull the gateway
  checks last use against 20 seconds on a one-second sweep. It also retains
  terminal state for 20 seconds. Extending that constant to 60 would add
  40 nominal slot-seconds per fully expired call and 40 seconds of terminal
  retention. At 30 such drops a day that is 20 extra slot-minutes per day,
  excluding scheduling and stop retries. Extending the phone window too
  would give 23 immediate-failure opens instead of ten at the same backoff.
  The gateway ends the call above 1,000 waiting events and batches up to
  64 per reply with a 40,000 JSON-character target that admits a first
  oversized event. Those counts do not bound bytes or service charges.
  This comparison holds work per call constant and assumes no early replacement.
  Public API rates would not establish the price of this Codex integration.
  The proposed design adds no retention, storage, service calls or tokens.

### Regression model

Run `pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 scripts/connect-ios-voice.dst.property.test.mjs scripts/connect-ios-voice.test.mjs`.
The [clocked model](../scripts/connect-ios-voice.dst.property.test.mjs)
delays a returning line after a running tool and varies the next event.
Pending and lost completion both prohibit replacement. A delivered completion
allows eligibility. End, a simulated lock blocking authentication and an
interruption each veto it. A duplicated user sentence appears once and never
becomes an outbound text push. Substituting only the tag's PhoneCall in the
current harness reproduced the two unsafe eligibility decisions for pending
and lost completion. The [screen tests](../scripts/connect-ios-voice.test.mjs)
also cover a lost tap reply after the owner acted and cancellation during startup.

For 32, 64 and 128 already acknowledged sentences, a quiet CONNECT v19
reconnect cost **415 bytes at each size**. This counts deterministic CBOR
parameters and replies from the new line through the next outstanding listen.
Six current-state pushes, one empty confirmation and that listen give eight
requests and seven replies. The fixture uses a 36-character call ID, second
line, no viewed thread, pending dismissal or new event. It excludes signaling
envelopes, authentication, encryption, framing and media. It is a regression
budget for that case only.

The phone knows only events it received. A missing or failed tool result
cannot prove a mutation had no effect. Event sequence deduplication applies
within a call. It cannot deduplicate a new model's decision across calls.
Preserve the original receipt identity where one exists and check the owner
before repeating anything. Never turn speech, approvals, tool arguments or
results into instructions for another call. Even a future context design
would need fresh consent, an authoritative outcome check and a way to fence
late starts against End, lock, interruption and grant loss. Until then,
recover the existing session when possible and keep every new call separate.
