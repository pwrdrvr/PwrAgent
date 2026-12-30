import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { decodeCbor } from "../packages/federation/src/pwf3/cbor-values";
import { fields } from "../packages/federation/src/pwf3-transport/session";
import { decodeVoiceReply, encodeVoiceCall } from "../packages/shared/src/contracts/pwf3-registry";
import { ConnectVoice, VOICE_GRACE_MS } from "../apps/desktop/src/main/federation/connect-voice";
import { fakeVoice } from "../apps/desktop/src/main/__tests__/helpers/phone-voice";
import { PhoneCall, VoiceRefused } from "../apps/ios/voice-call";
import { phoneSound } from "./ios-voice-fixture.mjs";

vi.mock("../apps/desktop/src/main/app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../apps/desktop/src/main/storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const reach = () => ({ local: () => "gateway", computers: () => [], access: () => 15, shares: async () => true, inbox: async () => { throw new Error("none"); }, todo: async () => {} });

/**
 * The shipped phone engine and the shipped gateway, with a network between
 * them. Each line keeps its order. A line can be slow, and can break for the
 * phone long before the gateway hears of it, with calls still on their way.
 */
function rig(canEnd = false) {
  const voice = fakeVoice(), sound = phoneSound();
  const host = new ConnectVoice(voice.port, reach, () => Date.now());
  const net = { delay: 20, down: false, lines: [], tones: [] };
  const call = new PhoneCall({
    ...sound.platform, tones: notes => net.tones.push(notes), hidden: () => false, approvals: () => true, now: () => performance.now(),
    async dial(signal, lost) {
      await new Promise(resolve => setTimeout(resolve, 50));
      if (net.down) throw new Error("Offline");
      const gone = new AbortController(), waiting = new Map();
      const fail = () => { for (const { reject } of waiting.values()) reject(new Error("Disconnected")); waiting.clear(); };
      // Each direction of a line is slow, but in order.
      const line = { open: true, delay: net.delay, arrives: 0, returns: 0, cut(lag) {
        if (!this.open) return;
        this.open = false;
        fail();
        setTimeout(() => gone.abort(), lag);
        lost();
      } };
      const at = side => { line[side] = Math.max(line[side], Date.now() + line.delay); return line[side] - Date.now(); };
      const session = { profiles: new Map([[13, canEnd ? 19 : 18]]), peer: "device-a", scopes: 15n, signal: gone.signal, refresh() {}, send({ streamId, frameType, payload }) {
        setTimeout(() => {
          const call = waiting.get(streamId);
          if (!line.open || !call) return;
          waiting.delete(streamId);
          if (frameType !== 2) return call.reject(new VoiceRefused("Refused"));
          call.resolve(decodeVoiceReply(call.tag, decodeCbor(payload).value.get(1)));
        }, at("returns"));
      } };
      net.lines.push(line);
      const close = () => {
        if (!line.open) return;
        line.open = false;
        fail();
        setTimeout(() => gone.abort(), line.delay);
      };
      signal.addEventListener("abort", close, { once: true });
      let streams = 0;
      return {
        voice: true, canEnd, close, inbox: async () => { throw new Error("none"); },
        call: request => new Promise((resolve, reject) => {
          if (!line.open) return reject(new Error("Disconnected"));
          const streamId = ++streams;
          waiting.set(streamId, { tag: request.tag, resolve, reject });
          setTimeout(() => {
            if (!gone.signal.aborted) void host.handle({ streamId, payload: fields("connect.voice", 10_000, encodeVoiceCall(request)) }, gone.signal, session);
          }, at("arrives"));
        }),
      };
    },
  }, () => {}, () => {});
  return { voice, sound, host, net, call };
}

const op = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("words"), who: fc.constantFrom("user", "assistant") }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("piece") }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constantFrom("mute", "hide", "mic", "voice") }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("cut"), lag: fc.constantFrom(0, 500, 5_000, 30_000) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("delay"), ms: fc.constantFrom(20, 400, 3_000) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("down"), ms: fc.constantFrom(2_000, 12_000) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("wait"), ms: fc.constantFrom(30, 150, 700, 2_500, 9_000) }) },
);

const tick = ms => vi.advanceTimersByTimeAsync(ms);

async function drive(list, restore = true) {
  vi.clearAllTimers();
  const it = rig(), { voice, sound, net, call } = it;
  void call.start();
  await tick(1_000);
  expect(call.view.state).toBe("listening");
  // Each side's sentences. The two can talk at once, so only each one's own order is fixed.
  const told = { user: [], assistant: [] };
  const heard = () => Object.fromEntries(["user", "assistant"].map(who => [who, call.view.words.filter(({ role, done }) => done && role === who).map(({ text }) => text)]));
  let muted = false, hidden = false, open = "", lines = 0;
  for (const { kind, who, lag, ms } of list) {
    if (kind === "words") {
      const text = (who === "assistant" ? open : "") + "Line " + ++lines + ".";
      if (!voice.state.live) continue;
      told[who].push(text);
      voice.said(who, text);
      if (who === "assistant") open = "";
    } else if (kind === "piece") {
      const delta = "piece " + open.length + " ";
      if (voice.state.live) { open += delta; voice.notify("transcript/delta", { role: "assistant", delta }); }
    } else if (kind === "mute") call.mute(muted = !muted);
    else if (kind === "hide") call.visible(!(hidden = !hidden));
    else if (kind === "mic" || kind === "voice") sound[kind] = sound[kind] ? 0 : .3;
    else if (kind === "cut") net.lines.at(-1).cut(lag);
    else if (kind === "delay") net.delay = ms;
    else if (kind === "down") { net.down = true; net.lines.at(-1).cut(30_000); await tick(ms); net.down = false; }
    else await tick(ms);
    await tick(0);
    if (call.over) break;
    for (const [who, words] of Object.entries(heard())) expect(words).toEqual(told[who].slice(0, words.length));
  }

  if (restore) {
    // Restore the active line as well as future dials. Its arrival and return
    // times still keep new traffic behind messages already in flight.
    net.delay = 20;
    net.lines.at(-1).delay = net.delay;
  }
  sound.mic = sound.voice = 0;
  return { ...it, muted, hidden, heard, told, open };
}

async function replay(list) {
  const it = await drive(list);
  const { voice, call, muted, hidden, heard, told, open } = it;
  // The network is good again, and both sides have time to agree.
  await tick(26_000);
  if (!call.over) {
    expect(call.view.state).toBe(muted ? "muted" : "listening");
    expect(heard()).toEqual(told);
    // A sentence that goes on shows all of its pieces, once.
    expect(call.view.words.filter(({ done }) => !done).map(({ text }) => text).join("")).toBe(open);
    expect([...it.host.calls.values()].at(-1).brain.sound).toEqual({ speaking: false, hearing: false, visible: !hidden, working: false });
  }
  const { over } = call;
  call.end();
  await tick(8_000);
  // The person ended it, so it stops at once and not when the gateway misses the phone.
  if (!over) expect(voice.state.live).toBe(0);
  await tick(VOICE_GRACE_MS + 25_000);
  // Nobody pays for a session that no phone is in.
  expect(voice.state.live).toBe(0);
  expect(voice.sessions.active).toBe(false);
  it.host.dispose();
  await tick(1_000);
  expect(vi.getTimerCount()).toBe(0);
  return over;
}

it.each([13_000, 16_000])("confirms a quiet live call promptly after a %i ms outage", async outage => {
  const { net, call, host } = rig();
  void call.start();
  await vi.advanceTimersByTimeAsync(1_000);
  net.down = true;
  net.lines.at(-1).cut(0);
  await vi.advanceTimersByTimeAsync(outage);
  net.down = false;
  await vi.advanceTimersByTimeAsync(VOICE_GRACE_MS + 500 - outage);
  expect(call.view.state).toBe("listening");
  expect(net.tones).toEqual([[660, 440], [440, 660]]);
  call.end();
  host.dispose();
});

// Both the event count and the encoded length can split replay before the end.
it.each([[65, 5, true], [14, 3_500, true], [65, 5, false]])("confirms only live calls after replay of %i words of length %i (ended %s)", async (count, length, ended) => {
  const { net, call, host, voice } = rig();
  void call.start();
  await vi.advanceTimersByTimeAsync(1_000);
  net.down = true;
  net.lines.at(-1).cut(0);
  await vi.advanceTimersByTimeAsync(2_000);
  for (let i = 0; i < count; i++) voice.said("assistant", "a".repeat(length) + i);
  if (ended) voice.notify("closed", { reason: "done" });
  net.down = false;
  await vi.advanceTimersByTimeAsync(3_000);
  expect(call.over).toBe(ended);
  expect(call.view.words.at(-1).text).toBe("a".repeat(length) + (count - 1));
  expect(net.tones).toEqual(ended ? [[660, 440]] : [[660, 440], [440, 660]]);
  if (ended) expect(call.diagnostics()).toContain("last recovery unknown");
  call.end();
  host.dispose();
});

it("believes the new connection, not what an old one still delivers", async () => {
  // The computer thought that the phone was in sight for the rest of the call.
  expect(await replay([{ kind: "delay", ms: 3_000 }, { kind: "cut", lag: 0 }, { kind: "wait", ms: 2_500 }, { kind: "hide" }, { kind: "delay", ms: 20 }, { kind: "cut", lag: 5_000 }])).toBe(false);
});

it("tells the computer at once that the phone was locked, however often the person muted before", async () => {
  vi.clearAllTimers();
  const { net, call, host } = rig();
  void call.start();
  await vi.advanceTimersByTimeAsync(1_000);
  net.lines.at(-1).delay = 2_000;
  // Each change took its own turn on a slow line, so the lock arrived a minute late.
  for (let i = 1; i <= 40; i++) call.mute(i % 2 === 1);
  call.visible(false);
  await vi.advanceTimersByTimeAsync(9_000);
  expect([...host.calls.values()].at(-1).brain.sound.visible).toBe(false);
  call.end();
  host.dispose();
});

it("delivers the quiet edge after a slow reconnection recovers without another dial", async () => {
  expect(await replay([
    { kind: "voice" }, { kind: "delay", ms: 3_000 }, { kind: "down", ms: 12_000 },
    { kind: "wait", ms: 2_500 }, { kind: "hide" }, { kind: "hide" },
    { kind: "words", who: "user" }, { kind: "words", who: "user" },
  ])).toBe(false);
});

it.each(["restored", "slow"])("delivers the last sound edge on the existing %s line", async mode => {
  const { sound, host, net, call } = await drive([
    { kind: "mute" }, { kind: "cut", lag: 0 }, { kind: "voice" }, { kind: "mute" },
    { kind: "delay", ms: 3_000 }, { kind: "wait", ms: 30 }, { kind: "mic" }, { kind: "wait", ms: 700 },
  ], mode === "restored");
  const line = net.lines.at(-1);
  // At 730 ms from the cut, the first two pushes are already in flight.
  // Two slots carry six current facts, hearing on/off and speaking off.
  // First arrival at 50 + 3,000 ms, then four round trips to the ninth push.
  const oneWay = mode === "restored" ? 20 : 3_000;
  const remaining = 50 + 3_000 + 4 * 2 * oneWay - 730;
  const { brain } = [...host.calls.values()].at(-1);
  await tick(remaining - 1);
  expect(brain.sound).toMatchObject({ hearing: false, speaking: true });
  await tick(1);
  expect(brain.sound).toMatchObject({ hearing: false, speaking: false });
  expect(call.view.state).toBe("listening");
  expect(net.lines.at(-1)).toBe(line);
  call.end();
  host.dispose();
});

it("keeps the phone and its computer agreed over a slow line that breaks", async () => {
  let kept = 0;
  await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 2, maxLength: 25, size: "max" }), async list => { if (!await replay(list)) kept++; }),
    { numRuns: Number(process.env.MBT_RUNS) || 8 });
  if (process.env.MBT_RUNS) console.warn({ kept });
  expect(kept).toBeGreaterThan(0);
}, process.env.MBT_RUNS ? 120_000 : undefined);

it("drains the single requested live response before stopping the session on both ends", async () => {
  const { voice, sound, host, call, net } = rig(true);
  void call.start();
  await tick(500);
  voice.said("user", "End this call.");
  const { ok, value } = await voice.tool("end_call", { summary: "The task was sent." });
  expect(ok).toBe(true);
  await tick(150);
  const reply = type => sound.peers[0].channel.onmessage({ data: JSON.stringify({ type, response_id: "one", transcript: value.say }) });
  reply("output_audio_buffer.started");
  voice.said("assistant", value.say);
  sound.voice = .3;
  await tick(2000);
  sound.voice = 0;
  await tick(3000);
  expect(voice.state.live).toBe(1);
  reply("response.output_audio_transcript.done");
  reply("output_audio_buffer.stopped");
  await tick(4000);
  expect(voice.state).toMatchObject({ live: 0, stopped: 1 });
  expect(net.tones).toEqual([[880]]);
  expect(call.view.dropped).toBeFalsy();
  expect(voice.speak).not.toHaveBeenCalled();
  host.dispose();
});

it("plays only the completion chime when a replay ends with a requested summary", async () => {
  const { voice, net, host, call } = rig(true);
  void call.start();
  await tick(500);
  voice.said("user", "End this call.");
  await tick(200);
  net.down = true;
  net.lines.at(-1).cut(0);
  await tick(2_000);
  for (let i = 0; i < 65; i++) voice.said("assistant", "Buffered " + i);
  const { ok } = await voice.tool("end_call", { summary: "The task was sent." });
  expect(ok).toBe(true);
  net.down = false;
  await tick(3_000);
  expect(net.tones).toEqual([]);
  await tick(36_000);
  expect(call.over).toBe(true);
  expect(net.tones).toEqual([[880]]);
  expect(call.view.dropped).toBeFalsy();
  host.dispose();
});
