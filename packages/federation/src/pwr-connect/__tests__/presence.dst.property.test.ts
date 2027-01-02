import { EventEmitter } from "node:events";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "../contract";
import { ConnectError } from "../errors";
import { DeviceKey } from "../key";
import { ConnectPresence, type PresenceState } from "../presence";

const key = DeviceKey.generate();

class Socket extends EventEmitter {
  silent = false;
  sent: string[] = [];
  closed = false;
  constructor(private readonly service: Service) {
    super();
  }
  resume() {
    this.say({ type: "hello", deviceId: key.id, contract: 1 });
  }
  say(event: unknown) {
    if (!this.closed && !this.silent) this.emit("message", Buffer.from(JSON.stringify(event)), false);
  }
  send(text: string) {
    this.sent.push(text);
    if (!this.silent) setTimeout(() => this.emit("message", Buffer.from("pong"), false), 5);
  }
  drop(code: number) {
    if (this.closed) return;
    this.closed = true;
    if (this.service.socket === this) this.service.socket = undefined;
    this.emit("close", code);
  }
  close() {
    this.closed = true;
    if (this.service.socket === this) this.service.socket = undefined;
  }
  terminate() {
    this.closed = true;
  }
}

/** The service: the truth about sessions, and one socket that hears about them. */
class Service {
  socket?: Socket;
  opened: number[] = [];
  refuse?: ConnectError;
  sessions = new Map<string, Session>();
  ended: string[] = [];
  /** How long the answer to an offer takes to arrive. */
  responseMs = 10;
  latest?: string;

  get client() {
    return {
      key, token: async () => "token",
      openSocket: async () => {
        this.opened.push(Date.now());
        if (this.refuse) throw this.refuse;
        return (this.socket = new Socket(this)) as never;
      },
      offer: async (deviceId: string) => {
        const id = "s" + this.sessions.size;
        const session = {
          id, role: "viewer", state: "pending", peer: { deviceId }, endedReason: null, expiresAt: Date.now() + 120_000,
        } as unknown as Session;
        this.sessions.set(id, session);
        this.latest = id;
        const answer = { ...session };
        await new Promise(resolve => setTimeout(resolve, this.responseMs));
        return answer;
      },
      session: async (id: string) => ({ ...this.sessions.get(id)! }),
      end: async (id: string) => {
        this.ended.push(id);
      },
    };
  }

  decide(accepted: boolean) {
    const session = this.sessions.get(this.latest ?? "");
    if (!session || session.state !== "pending" || Date.now() >= session.expiresAt) return;
    Object.assign(session, accepted ? { state: "accepted" } : { state: "ended", endedReason: "declined" });
    this.socket?.say(accepted ? { type: "accepted", session } : { type: "declined", sessionId: session.id });
  }
}

function setup() {
  const service = new Service();
  const states: PresenceState[] = [];
  const offered = vi.fn();
  const ended = vi.fn();
  const directory = vi.fn();
  const presence = new ConnectPresence({
    client: service.client, offered, ended, directory, state: state => states.push(state), random: () => 1,
  });
  return { service, presence, states, offered, ended, directory };
}
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("Connect device socket", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives every offer the service's own answer, whatever is lost or overtaken on the way", async () => {
    const step = fc.oneof(
      fc.record({ kind: fc.constant("offer" as const), responseMs: fc.integer({ min: 0, max: 5000 }) }),
      fc.record({ kind: fc.constant("decide" as const), accepted: fc.boolean() }),
      fc.record({ kind: fc.constantFrom("drop" as const, "silence" as const, "cancel" as const) }),
      fc.record({ kind: fc.constant("wait" as const), ms: fc.integer({ min: 1, max: 20_000 }) }),
    );
    await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 25 }), async steps => {
      // A failed run must not leave timers for the runs that shrink it.
      vi.clearAllTimers();
      const { service, presence } = setup();
      const offers: { id?: string; cancelled: boolean; outcome?: string; ms?: number; stop: AbortController }[] = [];
      presence.start();
      await tick(1);
      for (const item of steps) {
        if (item.kind === "offer") {
          // Reconnecting ends within the retry limit, and only then can an offer be made.
          while (presence.state !== "online") await tick(1000);
          const offer: (typeof offers)[number] = { cancelled: false, stop: new AbortController() };
          service.responseMs = item.responseMs;
          offers.push(offer);
          const from = Date.now() + item.responseMs;
          const settled = (outcome: string) => Object.assign(offer, { outcome, ms: Date.now() - from });
          presence.offer("target", ["federation"], offer.stop.signal).then(
            () => settled("accepted"), (error: unknown) => settled((error as ConnectError).code),
          );
          offer.id = service.latest;
        } else if (item.kind === "decide") service.decide(item.accepted);
        else if (item.kind === "drop") service.socket?.drop(1006);
        else if (item.kind === "silence") {
          if (service.socket) service.socket.silent = true;
        } else if (item.kind === "cancel") {
          const offer = offers.at(-1);
          if (offer && !offer.outcome) offer.cancelled = true;
          offer?.stop.abort();
        } else if (item.kind === "wait") await tick(item.ms);
        await tick(1);
      }
      await tick(200_000);
      for (const { id, outcome, ms, cancelled } of offers) {
        const truth = service.sessions.get(id!)!;
        const answer = truth.state === "accepted" ? "accepted" : truth.state === "ended" ? "declined" : "expired";
        // Later answers, and those a silent socket held back, find that the caller moved on.
        expect(outcome === "expired" ? ms : 0).toBe(outcome === "expired" ? 30_000 : 0);
        if (outcome !== "expired") expect(cancelled ? ["cancelled", answer] : [answer]).toContain(outcome);
        // Losing the socket loses no answer that came in time.
        else if (!steps.some(({ kind }) => kind === "silence" || kind === "wait")) expect(answer).toBe("expired");
        // Whatever nobody will use is given back, so that it does not count against the limit.
        expect(service.ended.includes(id!)).toBe(outcome !== "accepted" && outcome !== "declined");
      }
      presence.stop();
      await tick(3000);
      expect(vi.getTimerCount()).toBe(0);
    }), { numRuns: Number(process.env.MBT_RUNS ?? 100) });
  });

  it("hears an answer that was sent while it reconnected and its offer was still on its way", async () => {
    const { service, presence } = setup();
    presence.start();
    await tick(1);
    service.responseMs = 5000;
    const offer = presence.offer("target", ["federation"], new AbortController().signal);
    service.socket!.drop(1006);
    service.decide(true);
    await tick(5001);
    await expect(offer).resolves.toMatchObject({ id: "s0" });
    presence.stop();
  });

  it("notices a silent service within two pings and returns", async () => {
    const { service, presence, states } = setup();
    presence.start();
    await tick(100_000);
    expect(service.opened).toHaveLength(1);
    service.socket!.silent = true;
    await tick(61_000);
    expect(service.opened.length).toBeGreaterThan(1);
    expect(states.at(-1)).toBe("online");
    presence.stop();
  });

  it("spreads out its retries, and starts over only after a healthy socket", async () => {
    const { service, presence } = setup();
    service.refuse = new ConnectError("network");
    presence.start();
    await tick(400_000);
    const gaps = service.opened.slice(1).map((at, i) => at - service.opened[i]!);
    expect(gaps.slice(0, 7)).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000]);
    expect(new Set(gaps.slice(7))).toEqual(new Set([60_000]));
    service.refuse = new ConnectError("rate_limited", { status: 429, retryAfterMs: 90_000 });
    await tick(400_000);
    expect(service.opened.at(-1)! - service.opened.at(-2)!).toBe(90_000);
    presence.stop();
  });

  it("comes back by itself once a refusal by the account's plan is lifted", async () => {
    // A 402 used to end in "failed", which only another sign-in or a restart could leave.
    const refusal = fc.record({
      status: fc.constantFrom(402, 429), retryAfterMs: fc.option(fc.integer({ min: 0, max: 600_000 }), { nil: undefined }),
      code: fc.constantFrom("subscription_required", "limit_reached", "something_new"), ms: fc.integer({ min: 1, max: 900_000 }),
    });
    await fc.assert(fc.asyncProperty(fc.array(refusal, { minLength: 1, maxLength: 4 }), async refusals => {
      vi.clearAllTimers();
      const { service, presence, states } = setup();
      presence.start();
      await tick(1);
      for (const { code, ms, ...detail } of refusals) {
        service.refuse = new ConnectError(code, detail);
        service.socket?.drop(1006);
        await tick(ms);
      }
      service.refuse = undefined;
      await tick(600_001);
      expect(presence.state).toBe("online");
      expect(states).not.toContain("failed");
      presence.stop();
      await tick(3000);
    }), { numRuns: 50 });
  });

  it("stops when returning cannot help", async () => {
    const refused = (code: string, detail = {}) => new ConnectError(code, detail);
    const cases: [ConnectError, PresenceState][] = [
      [refused("signed_out"), "signed_out"],
      [refused("device_revoked", { status: 403 }), "device_revoked"],
      [refused("membership_required", { status: 403 }), "failed"],
      [refused("closed", { closeCode: 4409 }), "replaced"],
      [refused("closed", { closeCode: 4400 }), "failed"],
    ];
    for (const [error, state] of cases) {
      const { service, presence } = setup();
      service.refuse = error;
      presence.start();
      await tick(300_000);
      expect([error.code, presence.state, service.opened.length]).toEqual([error.code, state, 1]);
      presence.stop();
    }
    for (const error of [refused("http_error", { status: 403 }), refused("protocol"), refused("invalid_token", { status: 401 })]) {
      const { service, presence } = setup();
      service.refuse = error;
      presence.start();
      await tick(10_000);
      expect(service.opened.length).toBeGreaterThan(2);
      presence.stop();
    }
  });

  it("reads the directory once for a burst, and survives unknown events", async () => {
    const { service, presence, directory, offered, ended } = setup();
    presence.start();
    await tick(1);
    for (let i = 0; i < 20; i++) service.socket!.say({ type: "devices" });
    service.socket!.say({ type: "something_new" });
    service.socket!.say({ type: "offer", session: { id: "o1", peer: {} } });
    service.socket!.say({ type: "ended", sessionId: "o1", reason: "revoked" });
    await tick(2000);
    expect(directory).toHaveBeenCalledOnce();
    expect(offered).toHaveBeenCalledOnce();
    expect(ended).toHaveBeenCalledWith("o1");
    expect(presence.state).toBe("online");
    presence.stop();
  });
});
