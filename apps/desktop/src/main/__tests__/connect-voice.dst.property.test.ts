import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { encodeVoiceCall, type VoiceCall, type VoiceEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { fields } from "@pwragent/federation/pwf3-transport/session";
import { ConnectVoice, VOICE_GRACE_MS } from "../federation/connect-voice";
import type { PhoneReach } from "../native-voice/phone-voice-call";
import { dstRunCount } from "./helpers/dst-kit";
import { fakeVoice, offer } from "./helpers/phone-voice";
import { decodeCbor } from "@pwragent/federation/pwf3/cbor-values";
import { decodeVoiceReply } from "@pwragent/shared/contracts/pwf3-registry";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const nobody: PhoneReach = { local: () => "gateway", computers: () => [], access: () => 15, shares: async () => true, inbox: async () => { throw new Error("none"); }, todo: async () => {} };

/** One phone key with one connection at a time. A lost reply never reaches it. */
class Device {
  private abort = new AbortController();
  session!: Session;
  readonly words: string[] = [];
  call?: string;
  after = 0;
  private line = 0;
  ended = false;
  reason?: string;
  constructor(private readonly host: ConnectVoice, readonly id: string) { this.connect(); }
  connect() {
    this.line++;
    this.abort.abort();
    this.abort = new AbortController();
    const { signal } = this.abort;
    this.session = { peer: "device-" + this.id, scopes: 15n, signal, refresh() {}, send: (frame: { frameType: number; payload: Buffer }) => this.reply?.(frame) } as unknown as Session;
  }
  private reply?: (frame: { frameType: number; payload: Buffer }) => void;
  async send(call: VoiceCall, lose = false) {
    const { signal } = this.abort;
    let result: { frameType: number; payload: Buffer } | undefined;
    const session = { ...this.session, signal, refresh() {}, send: (frame: typeof result) => { if (!lose && !signal.aborted) result = frame; } } as unknown as Session;
    await this.host.handle({ streamId: 1, payload: fields("connect.voice", 10_000, encodeVoiceCall(call)) } as unknown as Parameters<ConnectVoice["handle"]>[0], signal, session);
    if (!result) return;
    const body = decodeCbor(result.payload);
    if (result.frameType !== 2 || !body.ok) return "refused" as const;
    return decodeVoiceReply(call.tag, (body.value as Map<number, never>).get(1)!) as { events?: { seq: number; event: VoiceEvent }[] };
  }
  async pull(lose: boolean) {
    const { call, after } = this;
    if (!call) return;
    const reply = await this.send({ tag: "pull", call, line: this.line, after }, lose);
    if (reply === "refused") {
      // The gateway forgot the call, so the phone knows that it is over.
      if (this.call === call) this.ended = true;
      return;
    }
    if (!reply || this.call !== call) return;
    for (const { seq, event } of reply.events ?? []) {
      if (seq <= this.after) continue;
      this.after = seq;
      if (event.kind === "said") this.words.push(event.text);
      if (event.kind === "ended") Object.assign(this, { ended: true, reason: event.reason });
    }
  }
}

type Step = { kind: "start" | "end" | "drop" | "away" | "words" | "service-closes" | "pull" | "lose-pull"; who: 0 | 1 } | { kind: "wait"; ms: number };
const steps = fc.array(fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constantFrom("start" as const, "end" as const, "drop" as const, "words" as const, "pull" as const, "pull" as const, "lose-pull" as const, "service-closes" as const), who: fc.constantFrom(0 as const, 0 as const, 1 as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(100, 3_000, 9_000, VOICE_GRACE_MS + 2_000) }) },
), { minLength: 1, maxLength: 20, size: "max" }) as fc.Arbitrary<Step[]>;

async function replay(list: Step[], failStops: number) {
  const voice = fakeVoice();
  voice.state.failStops = failStops;
  const host = new ConnectVoice(voice.port, () => nobody, () => Date.now());
  const devices = [new Device(host, "a"), new Device(host, "b")] as const;
  const said = new Map<string, string[]>();
  let calls = 0, spoken = 0;
  let holder: string | undefined;
  for (const step of list) {
    if (step.kind === "wait") await vi.advanceTimersByTimeAsync(step.ms);
    else {
      const device = devices[step.who];
      if (step.kind === "start") {
        const call = "call-0000" + ++calls;
        const reply = device.send({ tag: "start", call, sdp: offer });
        await vi.advanceTimersByTimeAsync(0);
        const settled = await Promise.race([reply, vi.advanceTimersByTimeAsync(1).then(() => "waiting" as const)]);
        if (settled !== "refused" && settled !== "waiting" && settled) {
          Object.assign(device, { call, after: 0, ended: false, words: [] });
          said.set(call, []);
          holder = call;
        } else if (settled === "waiting") void reply.catch(() => {});
      } else if (step.kind === "end" && device.call) await device.send({ tag: "end", call: device.call });
      else if (step.kind === "drop") device.connect();
      else if (step.kind === "words" && holder && voice.state.live) {
        const text = "Word " + ++spoken + ".";
        const before = voice.state.live;
        voice.said("assistant", text);
        if (before) said.get(holder)?.push(text);
      } else if (step.kind === "service-closes") voice.notify("closed", { reason: "done" });
      else if (step.kind === "pull" || step.kind === "lose-pull") {
        const pull = device.pull(step.kind === "lose-pull");
        await vi.advanceTimersByTimeAsync(8_001);
        await pull;
      }
      await vi.advanceTimersByTimeAsync(0);
    }
    // One person is billed for one session, whoever asked.
    expect(voice.state.live).toBeLessThanOrEqual(1);
    for (const device of devices) {
      if (!device.call) continue;
      // Words come in order, once, with none left out in the middle.
      const all = said.get(device.call)!;
      expect(device.words).toEqual(all.slice(0, device.words.length));
    }
  }
  return { voice, host, devices };
}

it("keeps one session, hands over every word in order, and always stops when the phones go away", async () => {
  await fc.assert(fc.asyncProperty(steps, fc.integer({ min: 0, max: 2 }), async (list, failStops) => {
    const { voice, host, devices } = await replay(list, failStops);
    for (const device of devices) device.connect();
    // Longer than the grace, and than the retries of a service that did not answer.
    await vi.advanceTimersByTimeAsync(VOICE_GRACE_MS * 2 + 20_000);
    expect(voice.state.live).toBe(0);
    expect(voice.sessions.active).toBe(false);
    host.dispose();
    expect(vi.getTimerCount()).toBe(0);
  }), { numRuns: dstRunCount(60) });
}, process.env.MBT_RUNS ? 120_000 : undefined);

it("still tells a phone that comes back in time how its call ended", async () => {
  const { host, devices: [device] } = await replay([{ kind: "start", who: 0 }, { kind: "drop", who: 0 }, { kind: "service-closes", who: 0 }, { kind: "wait", ms: 9_000 }, { kind: "pull", who: 0 }], 0);
  expect(device.reason).toBe("backend");
  host.dispose();
});

it("stops at once when the gateway closes its phone route", async () => {
  await fc.assert(fc.asyncProperty(steps, async list => {
    const { voice, host } = await replay(list, 0);
    host.dispose();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(voice.state.live).toBe(0);
  }), { numRuns: dstRunCount(30) });
}, process.env.MBT_RUNS ? 120_000 : undefined);
