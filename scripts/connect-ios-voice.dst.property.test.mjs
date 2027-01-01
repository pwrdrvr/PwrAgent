import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LOST_MS, MUTED_END_MS, PhoneCall, SILENT_END_MS, VoiceBlocked } from "../apps/ios/voice-call";
import { encodeCbor } from "../packages/federation/src/pwf3/cbor";
import { voiceLine } from "../apps/ios/voice-line";
import { phoneSound, voiceFleet } from "./ios-voice-fixture.mjs";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const studio = "00000000-0000-4000-8000-000000000001";

function rig({ fleet: options, sound: heard, approvals = true, alwaysLaunch = false } = {}) {
  const fleet = voiceFleet([{ id: studio, name: "Studio" }], options), sound = phoneSound(heard);
  const state = { tones: [], hidden: false, approvals, blocked: undefined, dials: 0, opened: [], sockets: [], views: 0, wrong: undefined };
  const call = new PhoneCall({
    ...sound.platform, tones: notes => state.tones.push(notes), hidden: () => state.hidden, approvals: () => state.approvals, now: () => performance.now(),
    alwaysLaunch: () => alwaysLaunch,
    async dial(signal, lost) {
      state.dials++;
      await state.slow;
      if (state.blocked) throw new VoiceBlocked(state.blocked);
      const socket = Object.assign(new EventTarget(), { shut: false, close() { this.shut = true; this.dispatchEvent(new Event("close")); } });
      state.sockets.push(socket);
      // The app's own socket closes with the signal, whatever is still on its way.
      signal.addEventListener("abort", () => socket.close(), { once: true });
      const line = voiceLine(await fleet.openViewer({ id: studio }, { socket }, signal, () => {}, lost));
      state.line = line;
      return line;
    },
  }, view => {
    state.views++;
    if (view.message) (state.deliveryNotes ??= []).push(view.message.note);
    // Whoever looks at the phone must be told the truth about the microphone, at every moment.
    const open = sound.live > 0 && sound.track.enabled;
    if ((view.microphone === "on") !== open) state.wrong ??= `${view.state} says ${view.microphone} with ${sound.live} live`;
    if (view.state === "listening" && (!open || sound.peers[0]?.sent !== sound.track)) state.wrong ??= "Listening before audio";
  }, thread => state.opened.push(thread));
  return { fleet, line: fleet.line, sound, state, call };
}
async function running(options) {
  const it = rig(options);
  void it.call.start();
  await tick();
  it.line.tell({ kind: "answer", sdp: "v=0\r\n" }, { kind: "live" });
  await tick(100);
  expect(it.call.view).toMatchObject({ state: "listening", microphone: "on" });
  return it;
}
const said = (text, role = "assistant", done = true) => ({ kind: "said", role, text, ...(done && { done: true }) });

/** What the computer believes, from every change it was sent, in order. */
const believed = ({ pushes }) => Object.assign({}, ...pushes);

it("keeps automatic pending receipt checks silent in the transcript", async () => {
  const it = await running({ fleet: { version: 29 } });
  it.line.pendingText = true;
  it.call.sendText("Synthetic pending text");
  await tick(4_001);
  expect(it.line.tags.filter(tag => tag === "textStatus")).toHaveLength(2);
  expect(it.state.deliveryNotes.every(note => note === "Sending…")).toBe(true);
  it.call.end();
  await gone(it);
});

it("finishes a queued delivery check after an interruption without repeating its message", async () => {
  const it = await running({ fleet: { version: 29 } });
  it.call.mute(true);
  it.line.pendingText = true;
  it.call.sendText("Synthetic pending text");
  await tick();
  expect(it.call.view.message.state).toBe("pending");
  it.call.interrupt("phone", true);
  await tick(2_001);
  expect(it.line.tags).not.toContain("textStatus");
  it.line.pendingText = false;
  it.call.interrupt("phone", false);
  await tick();
  expect(it.call.view.message.state).toBe("accepted");
  expect(it.line.messages).toHaveLength(1);
  it.call.end();
  await gone(it);
});

it.each([40, 80, 160])("bounds a voice-only transcript after %i finished sentences", async size => {
  const it = await running();
  it.line.tell(...Array.from({ length: size }, (_, index) => said("Sentence " + index, "user")));
  await tick();
  expect(it.call.view.words.map(word => word.text)).toEqual(Array.from({ length: 40 }, (_, index) => "Sentence " + (size - 40 + index)));
  it.call.end();
  await gone(it);
});

it("does not apply an expired open from the prefix of a completed tool batch", async () => {
  const it = await running();
  it.line.tell({ kind: "tool", use: 1, tool: "open_thread", state: "running" },
    { kind: "open", thread: { backend: "codex", threadId: "old", title: "Old", computer: "Studio" } },
    { kind: "tool", use: 1, tool: "open_thread", state: "failed" });
  await tick();
  expect(it.state.opened).toEqual([]);
  expect(it.call.view.threads.rows[0].threadId).toBe("old");
  it.call.end();
  await gone(it);
});

it("checks an interrupted typed send with its original identity and never creates another session", async () => {
  const it = await running({ fleet: { version: 29 } });
  const { call, line, state } = it;
  expect(typeof call.sendText, "one typed instruction belongs to the live call").toBe("function");
  line.dropTextReply = true;
  call.sendText("Review https://example.invalid/typed");
  await tick();
  expect(call.view.message.state).toBe("unknown");
  expect(line.messages).toHaveLength(1);
  await tick(1_000);
  line.waiting?.();
  await tick();
  call.retryText();
  await tick();
  expect(call.view.message.state).toBe("accepted");
  expect(line.messages).toHaveLength(1);
  expect(state.dials).toBe(2);
  expect(line.tags.filter(tag => tag.startsWith("start"))).toHaveLength(1);
  expect(line.maxCalls).toBeLessThanOrEqual(4);
  call.end();
  await gone(it);
});
/** Everything that a call opened is closed, whatever happened in it. */
async function gone({ call, sound, line, state }, lost = call.view.state === "lost" || /connection to your computer/u.test(call.view.reason ?? "")) {
  await tick(2_500);
  expect(call.view).toMatchObject({ state: "ended", microphone: "off" });
  expect(sound.live).toBe(0);
  expect(sound.peers.every(({ connectionState }) => connectionState === "closed")).toBe(true);
  expect(sound.native.at(-1)).toBe("end");
  expect(line.open).toBe(0);
  expect(state.sockets.every(({ shut }) => shut)).toBe(true);
  // The paid session ends now, not when the computer gives the phone up.
  if (line.call && !line.refuse && !lost) expect(line.ended).toBe(true);
  const { views } = state;
  await tick(SILENT_END_MS * 2);
  // Nothing goes on in the background of a call that ended.
  expect(state.views).toBe(views);
  expect(vi.getTimerCount()).toBe(0);
}

const op = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("words"), who: fc.constantFrom("user", "assistant") }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constantFrom("cut", "mute", "hide", "track", "phone", "disconnected", "connected", "thinking") }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constantFrom("failed", "end", "ended", "unplugged", "offline") }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("sound"), side: fc.constantFrom("mic", "voice") }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("wait"), ms: fc.constantFrom(50, 400, 1_000, 5_100, 31_000) }) },
);

it("tells the truth about the microphone, loses no words, and leaves nothing open however a call goes", async () => {
  await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 25, size: "max" }), async list => {
    const it = await running(), { call, line, sound, state } = it;
    const told = [];
    let muted = false, hidden = false, thinking = false, disconnected = false;
    const held = new Set();
    for (const { kind, who, side, ms } of list) {
      // A terminal event can arrive while the next dial is backing off. Only
      // an open wire can deliver end. Take the observation before local teardown.
      if (!call.over) disconnected = line.open === 0;
      if (kind === "words") {
        const text = "Line " + told.length + ".";
        if (!call.over && !line.refuse) told.push(text);
        line.tell(said(text, who));
      } else if (kind === "cut") line.cut();
      else if (kind === "offline") { line.refuse = new Error("Offline"); line.cut(); }
      else if (kind === "mute") call.mute(muted = !muted);
      else if (kind === "hide") call.visible(!(hidden = !hidden));
      else if (kind === "track" || kind === "phone") {
        const on = !held.has(kind);
        if (on) held.add(kind); else held.delete(kind);
        call.interrupt(kind, on);
      } else if (kind === "disconnected" || kind === "connected" || kind === "failed") sound.peers[0].become(kind);
      else if (kind === "thinking") line.tell({ kind: "thinking", active: thinking = !thinking });
      else if (kind === "end") call.end();
      else if (kind === "ended") line.tell({ kind: "ended", reason: "backend" });
      else if (kind === "unplugged") { sound.track.stop(); sound.track.onended(); }
      else if (kind === "sound") sound[side] = sound[side] ? 0 : .3;
      else await tick(ms);
      await tick();
      expect(state.wrong).toBeUndefined();
      expect(sound.live).toBeLessThanOrEqual(1);
      expect(sound.opened).toBe(1);
      if (!call.over) {
        const heard = call.view.words.map(({ text }) => text);
        expect(heard).toEqual(told.slice(0, heard.length));
        // Nobody can be heard while the person muted, or while a phone call has the sound.
        expect(sound.track.enabled).toBe(!muted && !held.size);
      }
    }
    if (!call.over) {
      // A quiet moment. The computer then knows exactly what is true here.
      sound.mic = sound.voice = 0;
      await tick(4_000);
      if (!call.over && call.view.state !== "lost") {
        expect(believed(line)).toMatchObject({ speaking: false, hearing: false, muted, visible: !hidden });
        expect(call.view.words.map(({ text }) => text)).toEqual(told.slice(-40));
      }
      if (!call.over) disconnected = line.open === 0;
      call.end();
    }
    await gone(it, disconnected);
  }), { numRuns: Number(process.env.MBT_RUNS) || 40 });
}, process.env.MBT_RUNS ? 120_000 : undefined);

it("closes everything when the person ends it at any point of the start", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 0, max: 12 }), fc.constantFrom("granted", "denied"), async (s, steps, allow) => {
    const it = rig({ sound: { allow } }), { call, line, sound } = it;
    // Every answer from iOS and from the computer comes in any order.
    it.state.slow = s.schedule(Promise.resolve());
    sound.wait = s.schedule(Promise.resolve());
    sound.replacing = s.schedule(Promise.resolve());
    void call.start();
    line.tell({ kind: "answer", sdp: "v=0\r\n" }, { kind: "live" });
    for (let step = 0; step < steps; step++) {
      if (s.count()) await s.waitOne();
      await tick(10);
      if (line.call && !line.log.length && !line.seq) line.tell({ kind: "answer", sdp: "v=0\r\n" }, { kind: "live" });
    }
    call.end();
    while (s.count()) await s.waitOne();
    await gone(it);
    expect(it.state.wrong).toBeUndefined();
  }), { numRuns: Number(process.env.MBT_RUNS) || 40 });
}, process.env.MBT_RUNS ? 120_000 : undefined);

it("says why a call cannot start, and opens no microphone for it", async () => {
  for (const [options, reason] of [
    [{ fleet: { voice: false } }, "Update PwrAgent"],
    [{ fleet: { status: { state: "busy", detail: "Voice is in use on the computer." } } }, "Voice is in use"],
    [{ fleet: { status: { state: "old-codex", detail: "Update Codex on the computer." } } }, "Update Codex"],
    [{ fleet: { status: { state: "signed-out" } } }, "isn’t available"],
    [{ sound: { allow: "denied" } }, "Allow it in Settings"],
  ]) {
    const it = rig(options);
    void it.call.start();
    await tick();
    expect(it.call.view.reason).toContain(reason);
    expect(it.sound.opened).toBe(0);
    expect(it.line.tags).not.toContain("start");
    await gone(it);
  }
});

it("ends when the voice service never answers", async () => {
  const it = rig();
  void it.call.start();
  await tick(24_000);
  expect(it.call.view.state).toBe("connecting");
  await tick(2_000);
  expect(it.call.view.reason).toContain("didn’t connect");
  await gone(it);
});

// Gateway control and the four steps on the audio path can finish independently.
async function waitingFor(step, replacement = false) {
  const it = rig(), { call, sound, line } = it;
  const gate = Promise.withResolvers();
  if (step === "microphone") sound.wait = gate.promise;
  if (step === "replaceTrack") sound.replacing = gate.promise;
  void call.start(replacement);
  await tick();
  const peer = sound.peers[0], answer = { kind: "answer", sdp: "v=0\r\n" };
  if (step === "peer") peer.setRemoteDescription = async () => {
    peer.ontrack({ streams: [{ getTracks: () => [] }] });
    peer.become("connecting");
  };
  if (step !== "answer") line.tell(answer);
  line.tell({ kind: "live" });
  await tick(9_050);
  return { ...it, release() {
    if (step === "answer") line.tell(answer);
    else if (step === "peer") peer.become("connected");
    else gate.resolve();
  } };
}

const startup = ["answer", "peer", "microphone", "replaceTrack"];
it.each(startup)("waits for %s before listening and keeps the established call", async step => {
  const it = await waitingFor(step), { call, state, sound } = it;
  expect(call.view.state).toBe("connecting");
  expect(call.view.microphone).toBe(step === "replaceTrack" ? "on" : "off");
  it.release();
  await tick();
  expect(call.view).toMatchObject({ state: "listening", microphone: "on" });
  expect(state.wrong).toBeUndefined();
  expect(sound.opened).toBe(1);
  await tick(14_000);
  sound.peers[0].become("disconnected");
  await tick(3_000);
  expect(call.view.state).toBe("lost");
  call.end();
  await gone(it);
});

it.each(startup)("ends once at the original deadline even if %s completes late", async step => {
  const it = await waitingFor(step), { call, state, sound, line } = it;
  await tick(25_000 - 9_050 - 1);
  expect(call.over).toBe(false);
  await tick(1);
  expect(call.view.reason).toContain("didn’t connect");
  expect(call.view.dropped).toBeUndefined();
  expect(sound.live).toBe(0);
  const { views } = state;
  it.release();
  await gone(it);
  expect(state.views).toBe(views);
  expect(state.wrong).toBeUndefined();
  expect(line.tags.filter(tag => tag === "start" || tag === "end")).toEqual(["start", "end"]);
});

it("does not replace a failed peer that never carried microphone audio", async () => {
  const it = await waitingFor("peer");
  it.sound.peers[0].become("failed");
  expect(it.call.view.dropped).toBeUndefined();
  await gone(it);
});

it.each([true, false])("waits for attachment before confirming a replacement (hidden: %s)", async hidden => {
  const it = await waitingFor("replaceTrack", true), { call, state } = it;
  call.mute(true);
  expect(state.tones).toEqual([]);
  if (hidden) call.visible(false);
  it.release();
  await tick();
  expect(call.over).toBe(hidden);
  expect(state.tones).toEqual(hidden ? [] : [[440, 550, 660]]);
  call.end();
  await gone(it);
});

it("keeps mute and interruption in force through microphone attachment", async () => {
  const it = await waitingFor("replaceTrack"), { call, sound } = it;
  call.mute(true);
  expect(call.view).toMatchObject({ state: "muted", microphone: "muted" });
  call.interrupt("phone", true);
  it.release();
  await tick(17_000);
  expect(call.view).toMatchObject({ state: "paused", microphone: "muted" });
  call.interrupt("phone", false);
  expect(sound.track.enabled).toBe(false);
  call.mute(false);
  expect(call.view).toMatchObject({ state: "listening", microphone: "on" });
  call.end();
  await gone(it);
});

it("comes back to its call after a break, and gives up when the computer has", async () => {
  const it = await running(), { call, line, state } = it;
  line.tell(said("One."));
  await tick();
  const signal = Promise.withResolvers();
  state.slow = signal.promise;
  line.cut();
  await tick();
  expect(call.view).toMatchObject({ state: "lost", microphone: "on" });
  line.tell(said("Two."));
  signal.resolve();
  await tick(2_000);
  line.waiting?.();
  await tick();
  expect(call.view.state).toBe("listening");
  expect(call.view.words.map(({ text }) => text)).toEqual(["One.", "Two."]);
  expect(line.tags.filter(tag => tag === "start")).toHaveLength(1);
  line.refuse = new Error("Offline");
  line.cut();
  await tick(LOST_MS - 1_000);
  expect(call.view.state).toBe("lost");
  await tick(2_000);
  expect(call.view.reason).toContain("connection to your computer was lost");
  expect(state.dials).toBeLessThan(15);
  await gone(it);
});

it("gives up an attempt that hangs on the network it left, and tries again", async () => {
  const it = await running(), { call, line, state } = it;
  const stuck = Promise.withResolvers();
  state.slow = stuck.promise;
  line.cut();
  await tick(1_000);
  state.slow = undefined;
  await tick(8_000);
  line.waiting?.(); // An empty successful pull confirms this call.
  await tick();
  expect(call.view).toMatchObject({ state: "listening", microphone: "on" });
  // The first attempt answers late. It must not take the call over, or stay open.
  stuck.resolve();
  await tick();
  expect(line.open).toBe(1);
  line.tell(said("Still here."));
  await tick();
  expect(call.view.words.at(-1).text).toBe("Still here.");
  call.end();
  await gone(it);
});

it("keeps cancellation edges when a busy phone immediately restores its settings", async () => {
  const it = await running(), { call, line, state } = it;
  line.pushes.length = 0;
  const gate = Promise.withResolvers();
  const send = state.line.call;
  state.line.call = async request => {
    if (request.dismiss) await gate.promise;
    return send(request);
  };
  // Occupy both sends and leave another dismissal waiting behind them.
  for (const id of [1, 2, 3]) call.dismiss(id);
  for (let i = 0; i < 40; i++) {
    const on = i % 2 === 1;
    call.visible(on);
    call.mute(!on);
    state.approvals = on;
    await tick(300);
  }
  gate.resolve();
  await tick();
  expect(line.pushes).toEqual([
    { dismiss: 1 }, { dismiss: 2 },
    { visible: false }, { muted: true }, { approvals: false },
    { dismiss: 3 }, { visible: true }, { muted: false }, { approvals: true },
  ]);
  call.end();
  await gone(it);
});

it("tells the computer of a dismissal however often the line breaks", async () => {
  const it = await running(), { call, line } = it;
  line.drops = 2;
  call.dismiss(7);
  await tick(10_000);
  expect(line.drops).toBe(0);
  expect(line.pushes).toContainEqual({ dismiss: 7 });
  call.end();
  await gone(it);
});

it("never listens for hours: a muted, interrupted or silent call ends itself", async () => {
  for (const [quiet, reason, ms] of [[call => call.mute(true), "microphone was off", MUTED_END_MS], [call => call.interrupt("phone", true), "Another app", MUTED_END_MS], [() => {}, "five quiet minutes", SILENT_END_MS]]) {
    const it = await running(), { call, line } = it;
    quiet(call);
    // It still works for the person, so it waits.
    line.tell({ kind: "thinking", active: true });
    await tick(ms + 1_000);
    expect(call.over).toBe(false);
    line.tell({ kind: "thinking", active: false });
    await tick(ms - 1_000);
    expect(call.over).toBe(false);
    await tick(2_000);
    expect(call.view.reason).toContain(reason);
    await gone(it);
  }
});

it("stops a microphone that opens after the call ended", async () => {
  const it = rig(), { call, line, sound } = it;
  const opening = Promise.withResolvers();
  sound.wait = opening.promise;
  void call.start();
  await tick();
  line.tell({ kind: "answer", sdp: "v=0\r\n" }, { kind: "live" });
  await tick(100);
  call.end();
  opening.resolve();
  await gone(it);
  expect(sound.opened).toBe(1);
});

it("says when each side was heard, and not the pauses inside a sentence", async () => {
  const it = await running(), { call, line, sound } = it;
  const heard = name => line.pushes.slice(6).flatMap(push => name in push ? [push[name]] : []);
  sound.voice = .3;
  await tick(1_000);
  expect(call.view.state).toBe("speaking");
  sound.voice = 0;
  await tick(500);
  sound.voice = .3;
  await tick(500);
  expect(heard("speaking")).toEqual([true]);
  sound.voice = 0;
  await tick(1_000);
  sound.mic = .3;
  await tick(200);
  sound.mic = 0;
  await tick(500);
  expect(heard("speaking")).toEqual([true, false]);
  expect(heard("hearing")).toEqual([true, false]);
  call.end();
  await gone(it);
});

it("joins the pieces of a sentence, and applies an event that comes twice once", async () => {
  const it = await running(), { call, line } = it;
  line.tell(said("Two thr", "assistant", false));
  await tick();
  line.tell(said("eads", "assistant", false), said("Wait", "user"));
  await tick();
  expect(call.view.words.map(({ text }) => text)).toEqual(["Two threads", "Wait"]);
  line.repeats = 2;
  line.cut();
  await tick(1_000);
  line.tell(said("Two threads wait."), { kind: "ended", reason: "replaced" });
  await tick();
  expect(call.view.words.map(({ text, done }) => [text, done])).toEqual([["Two threads wait.", true], ["Wait", true]]);
  expect(call.view.reason).toContain("another call");
  await gone(it);
});

it.each([false, true])("signals a refused reconnect at once (action pending %s)", async pending => {
  const it = await running(), { call, line, state } = it;
  if (pending) {
    line.tell({ kind: "tool", use: 1, tool: "send_message_to_thread", state: "running" });
    await tick();
  }
  line.call = "another";
  line.cut();
  await tick(100);
  expect(state.tones).toEqual([[660, 440]]);
  if (pending) expect(call.view.reason).toContain("Check before asking again");
  else expect(call.view.reason).toBe("This call ended.");
  expect(call.view.dropped).toBeFalsy();
  line.call = undefined;
  await gone(it);
});

it("withdraws a question when a phone call cuts it off", async () => {
  const it = await running(), { call, line } = it;
  const ask = { ask: 3, computer: "Studio", backend: "codex", threadId: "t", title: "Tests", key: "k", question: "Approve it?", state: "reading" };
  line.tell({ kind: "ask", ask });
  await tick();
  call.interrupt("phone", true);
  await tick();
  expect(line.pushes).toContainEqual({ dismiss: 3 });
  call.interrupt("phone", false);
  call.end();
  await gone(it);
});

it("does not say that a microphone is on which iOS opened silenced", async () => {
  const it = rig(), { call, line, sound } = it;
  sound.silenced = true;
  void call.start();
  await tick();
  line.tell({ kind: "answer", sdp: "v=0\r\n" }, { kind: "live" });
  await tick(100);
  expect(call.view).toMatchObject({ state: "paused", microphone: "muted" });
  sound.track.onunmute();
  expect(call.view).toMatchObject({ state: "listening", microphone: "on" });
  call.end();
  await gone(it);
});

it("carries on in a new call only when the sound broke", async () => {
  const broken = await running();
  broken.sound.peers[0].become("disconnected");
  await tick(4_000);
  expect(broken.call.view.state).toBe("lost");
  broken.sound.peers[0].become("connected");
  await tick(5_000);
  expect(broken.call.view.state).toBe("listening");
  broken.sound.peers[0].become("disconnected");
  await tick(15_000);
  expect(broken.call.view).toMatchObject({ dropped: true, state: "ended" });
  await gone(broken);
  const over = await running();
  over.line.tell({ kind: "ended", reason: "service", detail: "Limit reached." });
  await tick();
  expect(over.call.view).toMatchObject({ reason: "Voice stopped: Limit reached." });
  expect(over.call.view.dropped).toBeUndefined();
  await gone(over);
});

it("never redials when the operator asked to end and the control line breaks during the summary", async () => {
  const { line, call, state } = await running({ fleet: { version: 19 } });
  line.tell(said("End the call", "user"), { kind: "closing", request: line.seq + 1, summary: "The work is running." });
  await tick();
  line.cut();
  await tick(2_000);
  expect(state.tones).toEqual([]);
  expect(state.dials).toBe(1);
  expect(call.over).toBe(false);
  expect(call.view.dropped).toBeFalsy();
  await tick(36_000);
  expect(call.over).toBe(true);
  expect(state.dials).toBe(1);
  expect(state.tones).toEqual([[880]]);
});

const summary = "The build is running. An approval is still in your inbox.";
function closing(line) {
  line.tell(said("End the call", "user"), { kind: "closing", request: line.seq + 1, summary });
}
function service(sound, type, id = "final", extra = {}) {
  sound.peers[0].channel.onmessage({ data: JSON.stringify({ type, response_id: id, ...extra }) });
}

it("cancels on fresh sustained speech while the gateway is still preparing the summary", async () => {
  const { line, sound, call, state } = await running({ fleet: { version: 19 } });
  const request = line.seq + 1;
  sound.mic = .3;
  await tick(100);
  line.tell(said("End the call", "user"));
  await tick(300); // The end of the original utterance is not an interruption.
  sound.mic = 0;
  await tick(400);
  sound.mic = .3;
  await tick(100);
  expect(line.resumed).toEqual([]);
  await tick(200);
  sound.mic = 0;
  await tick(400);
  line.tell({ kind: "closing", request, summary });
  await tick(36_000);
  expect(line.resumed).toEqual([request]);
  expect(call.over).toBe(false);
  expect(state.tones).toEqual([]);
  call.end();
});

it.each(["during", "after"])("rejects a delayed request with closing %s a phone interruption", async when => {
  const { line, call, state } = await running({ fleet: { version: 19 } });
  const request = line.seq + 1;
  call.interrupt("phone", true);
  line.tell(said("End the call", "user"));
  await tick(400);
  if (when === "after") call.interrupt("phone", false);
  line.tell({ kind: "closing", request, summary });
  await tick(400);
  if (when === "during") call.interrupt("phone", false);
  await tick(36_000);
  expect(line.resumed).toEqual([request]);
  expect(call.over).toBe(false);
  expect(state.tones).toEqual([]);
  call.end();
});

it("drains playback ahead of both gateway events but waits for both to authorize ending", async () => {
  const { line, sound, call, state } = await running({ fleet: { version: 19 } });
  service(sound, "output_audio_buffer.started");
  sound.voice = .3;
  await tick(400);
  sound.voice = 0;
  service(sound, "response.output_audio_transcript.done", "final", { transcript: summary });
  service(sound, "output_audio_buffer.stopped");
  await tick(3500);
  expect(call.over).toBe(false);
  const request = line.seq + 1;
  line.tell(said("End the call", "user"));
  await tick(3500);
  expect(state.tones).toEqual([]);
  line.tell({ kind: "closing", request, summary });
  await tick(3500);
  expect(call.over).toBe(true);
  expect(state.tones).toEqual([[880]]);
});

it.each(["mic", "vad", "earlier goodbye", "control"])("resolves early output after a delayed gateway batch: %s", async scenario => {
  const { line, sound, call, state } = await running({ fleet: { version: 19 } });
  service(sound, "output_audio_buffer.started");
  sound.voice = .3;
  await tick(800);
  sound.voice = 0;
  service(sound, "response.output_audio_transcript.done", "final", { transcript: summary });
  if (scenario === "mic") {
    sound.mic = .5;
    await tick(550);
    sound.mic = 0;
    await tick(400);
  }
  if (scenario === "vad") service(sound, "input_audio_buffer.speech_started");
  await tick(1200);
  const earlier = scenario === "earlier goodbye" ? [said("Goodbye.", "user")] : [];
  const request = line.seq + earlier.length + 1;
  line.tell(...earlier, said("End the call", "user"), { kind: "closing", request, summary });
  await tick(120);
  service(sound, "output_audio_buffer.stopped");
  const interrupted = scenario === "mic" || scenario === "vad";
  await tick(3500);
  const drained = call.over;
  await tick(35_000);
  expect({ drained, over: call.over, resumed: line.resumed, tones: state.tones }).toEqual({
    drained: !interrupted, over: !interrupted, resumed: interrupted ? [request] : [], tones: interrupted ? [] : [[880]],
  });
  call.end();
});

it.each(["before", "after"])("does not borrow identical words from a previous assistant turn reported %s the provider transcript", async when => {
  const { line, sound, call, state } = await running({ fleet: { version: 19 } });
  service(sound, "output_audio_buffer.started", "old");
  sound.voice = .3;
  await tick(800);
  sound.voice = 0;
  if (when === "before") {
    line.tell(said(summary));
    await tick();
  }
  service(sound, "response.output_audio_transcript.done", "old", { transcript: summary });
  service(sound, "output_audio_buffer.stopped", "old");
  if (when === "after") line.tell(said(summary));
  await tick(1200);
  closing(line);
  await tick(3500);
  expect(call.over).toBe(false);
  expect(state.tones).toEqual([]);
  service(sound, "output_audio_buffer.started");
  sound.voice = .3;
  await tick(400);
  sound.voice = 0;
  service(sound, "response.output_audio_transcript.done", "final", { transcript: summary });
  service(sound, "output_audio_buffer.stopped");
  await tick(3500);
  expect(state.tones).toEqual([[880]]);
  expect(call.over).toBe(true);
});

it("waits through a long pause and a stale stop, then plays one cue and ends once", async () => {
  const it = await running({ fleet: { version: 19 } });
  const { line, sound, call } = it;
  expect(line.tags).toContain("listen");
  closing(line);
  await tick();
  service(sound, "output_audio_buffer.started");
  sound.voice = .3;
  await tick(400);
  service(sound, "response.output_audio_transcript.done", "final", { transcript: summary });
  line.tell(said(summary));
  sound.voice = 0;
  service(sound, "output_audio_buffer.stopped", "previous");
  await tick(4500);
  expect(call.over).toBe(false);
  sound.voice = .3;
  service(sound, "output_audio_buffer.stopped");
  await tick(2100);
  sound.voice = 0;
  await tick(800);
  expect(call.over).toBe(false);
  await tick(3500);
  expect(call.over).toBe(true);
  expect(it.state.tones).toEqual([[880]]);
  expect(line.tags.filter(tag => tag === "end")).toHaveLength(1);
  await gone(it);
});

it.each(["user", "mic", "vad", "cleared"])("cancels the fallback and ignores late playback after %s", async source => {
  const { line, sound, call, state } = await running({ fleet: { version: 19 } });
  closing(line);
  await tick();
  service(sound, "output_audio_buffer.started");
  sound.voice = .3;
  await tick(200);
  if (source === "user") line.tell(said("Wait", "user"));
  if (source === "mic") sound.mic = .3;
  if (source === "vad") service(sound, "input_audio_buffer.speech_started");
  if (source === "cleared") service(sound, "output_audio_buffer.cleared");
  await tick(500);
  sound.mic = sound.voice = 0;
  service(sound, "response.output_audio_transcript.done", "final", { transcript: summary });
  service(sound, "output_audio_buffer.stopped");
  await tick(61_000);
  expect(call.over).toBe(false);
  expect(state.tones).toEqual([]);
  call.end();
});

it("has a deadline even without playback evidence, and no fresh call after a sound loss", async () => {
  const first = await running({ fleet: { version: 19 } });
  closing(first.line);
  await tick(12_000);
  expect(first.call.over).toBe(false);
  await tick(35_000);
  expect(first.call.over).toBe(true);
  expect(first.state.tones).toEqual([[880]]);
  const second = await running({ fleet: { version: 19 } });
  closing(second.line);
  await tick();
  second.line.cut();
  second.sound.peers[0].become("failed");
  await tick();
  expect(second.call.over).toBe(true);
  expect(second.call.view.dropped).toBeFalsy();
  expect(second.state.tones).toEqual([]);
});

it("resumes the line after a call interruption cancels a disconnected ending", async () => {
  const { line, call, state } = await running({ fleet: { version: 19 } });
  closing(line);
  await tick();
  line.cut();
  await tick(500);
  expect(call.over).toBe(false);
  call.interrupt("phone", true);
  await tick(500);
  expect(state.dials).toBe(2);
  line.tell(said("Still here."));
  await tick();
  expect(call.view.state).toBe("lost");
  line.waiting();
  await tick();
  expect(call.view.state).toBe("paused");
  call.interrupt("phone", false);
  await tick(36_000);
  expect(line.tags.filter(tag => tag === "resume")).toHaveLength(1);
  expect(line.maxCalls).toBeLessThanOrEqual(4);
  expect(state.dials).toBe(2);
  expect(state.tones).toEqual([]);
  expect(call.over).toBe(false);
  call.end();
});

it("replays cancellation if the line breaks before the gateway sees resume", async () => {
  const { line, call, state } = await running({ fleet: { version: 19 } });
  const request = line.seq + 1;
  closing(line);
  await tick();
  line.dropResume = true;
  call.interrupt("phone", true);
  await tick(500);
  call.interrupt("phone", false);
  expect(state.dials).toBe(2);
  expect(line.resumed).toEqual([request]);
  expect(line.maxCalls).toBeLessThanOrEqual(4);
  expect(state.tones).toEqual([]);
  // A later loss must not replay the now-acknowledged request.
  line.cut();
  await tick(500);
  expect(state.dials).toBe(3);
  expect(line.resumed).toEqual([request]);
  call.end();
});

// A real listen remains outstanding while both ordinary sends are delayed.
async function busyLaunch(alwaysLaunch = false) {
  const it = await running({ fleet: { version: 27 }, alwaysLaunch });
  const { call, line } = it, gate = Promise.withResolvers();
  const sent = [];
  line.hold = request => {
    if (request.tag === "push" && request.dismiss) return gate.promise;
    if (request.tag === "push") sent.push(request.visible);
    if (request.tag === "decideLaunch") sent.push(request.allow ? "allow" : "deny");
  };
  call.dismiss(1);
  call.dismiss(2);
  line.launch = { use: 1, request: "request-1", computer: "Studio", project: "Checkout" };
  line.tell({ kind: "tool", tool: "create_instance_thread", use: 1, state: "running" });
  return { ...it, gate, sent };
}

it("puts a brief lock ahead of a delayed automatic launch decision", async () => {
  const { call, line, gate, sent } = await busyLaunch(true);
  call.visible(false);
  call.visible(true);
  await tick();
  expect(sent).toEqual([]);
  gate.resolve();
  await tick();
  expect(sent[0]).toBe(false);
  expect(line.decisions.map(answer => answer.allow)).toEqual([false]);
  call.end();
});

it("waits for a lock already in flight before rejecting a delayed launch", async () => {
  const { call, line } = await running({ fleet: { version: 27 }, alwaysLaunch: true });
  const lock = Promise.withResolvers();
  line.hold = request => request.visible === false ? lock.promise : undefined;
  call.visible(false);
  call.visible(true);
  line.launch = { use: 1, request: "request-1", computer: "Studio", project: "Checkout" };
  line.tell({ kind: "tool", tool: "create_instance_thread", use: 1, state: "running" });
  await tick();
  expect(line.decisions).toEqual([]);
  lock.resolve();
  await tick();
  expect(line.decisions.map(answer => answer.allow)).toEqual([false]);
  call.end();
});

it("keeps a slot for End and discards an unsent launch answer when the call ends", async () => {
  const { call, line, gate, sent } = await busyLaunch();
  await tick();
  expect(call.view.launch).toEqual(line.launch);
  call.decideLaunch(call.view.launch, "once");
  call.end();
  gate.resolve();
  await tick();
  expect(line.ended).toBe(true);
  expect(line.maxCalls).toBe(4);
  expect(sent).toEqual([]);
});

it.each(["send", "lock", "disconnect"])("rechecks queued launch answers before sending (%s)", async action => {
  const { call, line, gate, sent } = await busyLaunch();
  await tick();
  expect(call.view.launch).toEqual(line.launch);
  call.decideLaunch(call.view.launch, "call");
  if (action === "lock") { call.visible(false); call.visible(true); }
  if (action === "disconnect") line.cut();
  expect(sent).toEqual([]);
  gate.resolve();
  await tick(500);
  expect(line.decisions.map(answer => answer.allow)).toEqual(action === "disconnect" ? [] : [action === "send"]);
  expect(!!call.view.launchForCall).toBe(action === "send");
  call.end();
});

it("keeps a voice slot for End while cancellation and phone changes are in flight", async () => {
  const { line, call } = await running({ fleet: { version: 19 } });
  closing(line);
  await tick();
  call.interrupt("phone", true);
  call.visible(false);
  call.mute(true);
  call.end();
  await tick();
  expect(line.maxCalls).toBeLessThanOrEqual(4);
  expect(line.ended).toBe(true);
});

it("keeps resume within the voice budget across disconnects and concurrent phone changes", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), fc.shuffledSubarray(["hide", "interrupt", "mute", "view"], { minLength: 4 }),
    async (lost, loseResume, actions) => {
      const { line, call } = await running({ fleet: { version: 19 } });
      const request = line.seq + 1;
      closing(line);
      await tick();
      if (lost) line.cut();
      line.dropResume = loseResume;
      for (const action of actions) {
        if (action === "interrupt") call.interrupt("phone", true);
        if (action === "mute") call.mute(true);
        if (action === "hide") call.visible(false);
        if (action === "view") call.viewing({});
      }
      await tick(500);
      expect(line.resumed).toEqual([request]);
      expect(line.maxCalls).toBeLessThanOrEqual(4);
      call.end();
      await tick();
    }), { numRuns: 12, examples: [[false, false, ["hide", "view", "mute", "interrupt"]]] });
});

it("doesn't assume playback support from a conflicting profile number", async () => {
  const it = rig({ fleet: { version: 19, noPlayback: true } });
  void it.call.start();
  await tick(500);
  expect(it.call.over).toBe(true);
  expect(it.line.tags).not.toContain("listen");
  expect(it.sound.opened).toBe(0);
  expect(it.state.dials).toBe(1);
  it.call.end();
});

it("gives every interruption its own full grace period, even across a lock and a line change", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(100, 2_000, 4_900, 10_000, 14_999), { minLength: 2, maxLength: 5, size: "max" }), async gaps => {
    const it = await running(), { sound, line, state, call } = it;
    for (const ms of gaps) {
      sound.peers[0].become("disconnected");
      call.visible(!(state.hidden = !state.hidden));
      line.cut();
      await tick(ms);
      line.waiting?.();
      await tick();
      expect(call.view.state).toBe("lost");
      sound.peers[0].become("connected");
      await tick(100);
      expect(call.view.state).toBe("listening");
    }
    expect(line.tags.filter(tag => tag === "start")).toHaveLength(1);
    expect(sound.opened).toBe(1);
    call.end();
    await gone(it);
  }), { numRuns: 5 });
});

it("does not let the timer from a healed gap end a second gap", async () => {
  const it = await running(), { sound, call } = it;
  const peer = sound.peers[0];
  peer.become("disconnected");
  await tick(2_000);
  peer.become("connected");
  await tick(2_900);
  peer.become("disconnected");
  await tick(14_999);
  expect(call.view.state).toBe("lost");
  await tick(1);
  expect(call.view.dropped).toBe(true);
  await gone(it);
});

// A tool can commit before its reply is lost. Only a delivered completion
// clears that uncertainty. Neither repeated events nor a new line convey consent.
it.each(["pending", "lost reply", "confirmed", "end", "locked", "interrupted"])(
  "fences replacement across a repeated tool event and media failure (%s)", async outcome => {
    const { call, state, sound, line } = await running();
    const tool = { kind: "tool", use: 1, tool: "send_message_to_thread" };
    line.tell(said("Send the update", "user"), { ...tool, state: "running" });
    await tick();
    const gate = Promise.withResolvers();
    state.slow = gate.promise;
    line.repeats = 2;
    line.cut();
    await tick();
    if (outcome !== "pending") line.tell({ ...tool, state: "done" });
    if (outcome === "end") call.end();
    if (outcome === "locked") {
      state.hidden = true;
      call.visible(false);
      state.blocked = "Unlock first";
    }
    if (outcome === "interrupted") call.interrupt("phone", true);
    if (outcome === "lost reply") sound.peers[0].become("failed");
    gate.resolve();
    await tick();
    sound.peers[0].become("failed");
    await tick(60_000);
    expect(call.over).toBe(true);
    expect(!!call.view.dropped).toBe(outcome === "confirmed");
    if (outcome === "pending" || outcome === "lost reply") expect(call.view.reason).toContain("Check");
    expect(call.view.words.map(word => word.text)).toEqual(["Send the update"]);
    expect(line.tags.filter(tag => tag === "start")).toHaveLength(1);
    expect(line.pushes.some(change => change.text !== undefined)).toBe(false);
    expect(state.dials).toBe(2);
    expect(sound.live).toBe(0);
    expect(sound.opened).toBe(1);
  },
);

it("stops dialing after one control outage even when every open fails immediately", async () => {
  const it = await running(), { line, state, call } = it;
  const before = state.dials;
  line.refuse = new Error("Offline");
  line.cut();
  await tick(19_999);
  expect(call.over).toBe(false);
  expect(state.dials - before).toBe(10);
  await tick(1);
  expect(call.over).toBe(true);
  await tick(40_000);
  expect(state.dials - before).toBe(10);
  expect(call.view.dropped).toBeFalsy();
  await gone(it, true);
});

it.each([32, 64, 128])("bounds a quiet reconnect after %i acknowledged sentences", async count => {
  const it = await running({ fleet: { version: 19 } });
  const { call, fleet, line, sound } = it;
  line.tell(...Array.from({ length: count }, (_, i) => said("Sentence " + i)));
  await tick();
  expect(call.view.words.at(-1).text).toBe("Sentence " + (count - 1));
  const open = fleet.openViewer;
  let requests = 0, replies = 0, bytes = 0;
  fleet.openViewer = async (...args) => {
    const viewer = await open(...args);
    return { ...viewer, async read(method, params, owner) {
      requests++;
      bytes += encodeCbor(params).length;
      const reply = await viewer.read(method, params, owner);
      replies++;
      bytes += encodeCbor(reply).length;
      return reply;
    } };
  };
  line.cut();
  await tick();
  line.waiting();
  await tick();
  expect(call.view.state).toBe("listening");
  expect(sound.opened).toBe(1);
  // Six current facts, the empty confirmation and the next outstanding listen.
  expect({ requests, replies }).toEqual({ requests: 8, replies: 7 });
  expect(bytes).toBeLessThanOrEqual(415);
  call.end();
  await gone(it);
});

it("survives a ten-second gap followed by two brief gaps in the same call", async () => {
  const it = await running(), { sound, line, call } = it;
  for (const duration of [10_000, 100, 100]) {
    sound.peers[0].become("disconnected");
    line.cut();
    await tick(duration);
    line.waiting?.();
    await tick();
    sound.peers[0].become("connected");
    await tick(100);
    expect(call.view.state).toBe("listening");
  }
  expect(call.diagnostics()).toContain("gaps 3, last recovery 100 ms");
  call.end();
  await gone(it);
});

it.each(["discarded", "ended", "live"])("waits for replay to finish on a reconnected line with a %s call", async outcome => {
  const it = await running(), { call, line, state } = it;
  const gate = Promise.withResolvers();
  state.slow = gate.promise;
  line.cut();
  await tick(2_000);
  if (outcome === "discarded") line.call = "another";
  if (outcome === "ended") line.tell({ kind: "ended", reason: "backend" });
  gate.resolve();
  await tick();
  expect(state.tones).toEqual([[660, 440]]);
  expect(call.diagnostics()).toContain("last recovery unknown");
  if (outcome === "live") {
    expect(call.view.state).toBe("lost");
    await tick(500);
    line.tell(said("Back."));
    await tick();
    expect(state.tones).toEqual([[660, 440]]);
    line.waiting?.();
    await tick();
    expect(state.tones).toEqual([[660, 440], [440, 660]]);
    expect(call.diagnostics()).toContain("last recovery 2500 ms");
    call.end();
  }
  expect(call.over).toBe(true);
  await gone(it, outcome !== "live");
});

it("allows an older gateway's eight-second quiet pull after a late reconnect", async () => {
  const it = await running(), { call, line } = it;
  line.refuse = new Error("Offline");
  line.cut();
  await tick(13_000);
  line.refuse = undefined;
  await tick(8_500);
  expect(call.view.state).toBe("lost");
  line.waiting?.();
  await tick();
  expect(call.view.state).toBe("listening");
  call.end();
  await gone(it);
});

it("does not renew the recovery deadline when an open viewer never confirms the call", async () => {
  const it = await running(), { call, line } = it;
  line.cut();
  await tick(LOST_MS);
  expect(call.over).toBe(true);
  expect(call.diagnostics()).toContain("last recovery unknown");
  await gone(it);
});

it("does not borrow the quiet pull allowance for another dial", async () => {
  const it = await running(), { call, line, state } = it;
  line.refuse = new Error("Offline");
  line.cut();
  await tick(13_000);
  line.refuse = undefined;
  await tick(LOST_MS - 13_000 + 100);
  expect(line.open).toBe(1);
  const { dials } = state;
  line.cut();
  await tick(100);
  expect(call.over).toBe(true);
  expect(state.dials).toBe(dials);
  await gone(it);
});

it("closes locally without another dial when audio fails between control attempts", async () => {
  const it = await running(), { line, sound, state } = it;
  line.cut();
  await tick();
  line.cut();
  await tick();
  expect(line.open).toBe(0);
  const { dials } = state;
  sound.peers[0].become("failed");
  await tick(50);
  await gone(it, true);
  expect(state.dials).toBe(dials);
  expect(line.tags).not.toContain("end");
});

it("releases the gap timers immediately on every healed disconnect", async () => {
  const it = await running(), { sound, call } = it;
  const timers = vi.getTimerCount();
  for (let i = 0; i < 100; i++) {
    sound.peers[0].become("disconnected");
    sound.peers[0].become("connected");
    expect(vi.getTimerCount()).toBe(timers);
  }
  call.end();
  await gone(it);
});

it("suppresses the loss cue and replacement when a pending hang-up meets a replay refusal", async () => {
  const { line, call, state } = await running({ fleet: { version: 19 } });
  line.tell(said("Hang up.", "user"));
  await tick();
  line.call = "another";
  line.cut();
  await tick(500);
  expect(call.over).toBe(true);
  expect(call.view.dropped).toBeFalsy();
  expect(state.tones).toEqual([]);
  expect(state.dials).toBe(2);
});

it("only reports recovery after an interrupted ending drains every replay batch", async () => {
  const { line, sound, call, state } = await running({ fleet: { version: 19 } });
  closing(line);
  await tick();
  line.cut();
  await tick(2_000);
  expect(state.tones).toEqual([]);
  expect(state.dials).toBe(1);
  const gate = Promise.withResolvers();
  state.slow = gate.promise;
  service(sound, "input_audio_buffer.speech_started");
  await tick(2_000);
  expect(state.tones).toEqual([[660, 440]]);
  line.tell(...Array.from({ length: 70 }, (_, n) => said("Replay " + n)));
  gate.resolve();
  await tick();
  expect(line.resumed).toHaveLength(1);
  expect(call.view.words.at(-1).text).toBe("Replay 69");
  expect(state.tones).toEqual([[660, 440]]);
  line.waiting?.();
  await tick();
  expect(state.tones).toEqual([[660, 440], [440, 660]]);
  await tick(36_000);
  expect(call.over).toBe(false);
  expect(state.dials).toBe(2);
  expect(line.maxCalls).toBeLessThanOrEqual(4);
  call.end();
});
