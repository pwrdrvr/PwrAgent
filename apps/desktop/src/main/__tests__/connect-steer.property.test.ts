import { record, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { DurableRequestReceipt, DurableTurnRequestStorage } from "@pwragent/owner-core/durable-turn-request-storage";
import {
  durableFederationCallerScope, type DurableTurnReceipt, type GetDurableTurnRequest, type SubmitDurableTurnRequest,
} from "@pwragent/shared/contracts/durable-turn-requests";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { turnDispatch } from "../../../../../packages/federation/relay/viewer";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { localEngine, ownerCapabilities } from "../app-server/owner-capabilities";
import { replyConnect, type ConnectThreadOwner } from "../federation/connect-threads";
import { bindOwnerTurnInbox } from "../federation/owner-turn-inbox";
import { TurnInputViewers } from "../federation/turn-input-viewers";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";

const ownerId = "00000000-0000-4000-8000-000000000001";
const thread = { backend: "codex" as const, threadId: "phone-thread" };
const requestId = (n: number) => "10000000-0000-4000-8000-" + String(n).padStart(12, "0");

function memoryStorage(): DurableTurnRequestStorage {
  const rows = new Map<string, { scope: string; receipt: DurableRequestReceipt }>();
  const queued = (id: string) => [...rows.values()].find(({ receipt }) => receipt.queueEntryId === id) as
    { scope: string; receipt: DurableTurnReceipt } | undefined;
  const write = (scope: string, receipt: DurableRequestReceipt) => { rows.set(scope + receipt.id, { scope, receipt }); };
  return {
    transaction: work => work(), read: (scope, id) => rows.get(scope + id)?.receipt, write, insert: write,
    pruneExpired: () => undefined, count: () => rows.size,
    readQueueReceipt: id => queued(id)?.receipt, findQueueReceipt: queued,
  };
}

/** What a test makes of each provider call. Nothing: it is taken at once. */
interface Provider {
  before?: (call: "start" | "steer") => Promise<void>;
  resolve?: () => void;
  allowed?: () => boolean;
  /** Refuses input for now, or fails and leaves unknown what became of it. */
  refuses?: (call: "start" | "steer", text: string) => boolean | "throws";
  after?: (call: "start" | "steer", text: string) => Promise<void>;
  /** The owner's own work between queueing a message and answering for it. */
  queued?: () => Promise<void>;
}
/** A phone's reply path on its owner. Only the provider is made up. */
async function owner(provider: Provider = {}) {
  const client = new MockBackendClient({ initializeResult: { methods: ["turn/start", "turn/steer"] } });
  const delivered: { text: string; how: "start" | "steer"; turn: string }[] = [];
  const said = (input: readonly unknown[]) => (input[0] as { text: string }).text;
  let turns = 0, running: string | undefined;
  vi.spyOn(client, "startTurn").mockImplementation(async params => {
    await provider.before?.("start");
    expect(running, "one turn at a time").toBeUndefined();
    if (provider.refuses?.("start", said(params.input)) === "throws") throw new Error("The connection closed");
    running = "turn-" + ++turns;
    const turnId = running;
    delivered.push({ text: said(params.input), how: "start", turn: turnId });
    await provider.after?.("start", said(params.input));
    return { threadId: params.threadId, turnId } as never;
  });
  vi.spyOn(client, "steerTurn").mockImplementation(async params => {
    await provider.before?.("steer");
    // A turn that ended, or one that takes no input now, refuses it unsent.
    const refusal = params.expectedTurnId !== running || provider.refuses?.("steer", said(params.input));
    if (refusal === "throws") throw new Error("The connection closed");
    if (refusal) {
      throw new Error(`Thread ${params.threadId} has no active turn to steer`);
    }
    delivered.push({ text: said(params.input), how: "steer", turn: params.expectedTurnId });
    await provider.after?.("steer", said(params.input));
    return { threadId: params.threadId, turnId: params.expectedTurnId } as never;
  });
  const registry = createDesktopBackendRegistry({ codexClient: client, overlayStore: createOverlayStoreMock() });
  vi.spyOn(registry, "resolveThread").mockImplementation(async () => {
    provider.resolve?.();
    return {} as never;
  });
  const submitTurn = registry.submitTurn.bind(registry);
  vi.spyOn(registry, "submitTurn").mockImplementation(async (...args) => {
    const result = await submitTurn(...args);
    await provider.queued?.();
    return result;
  });
  const { service, unsubscribe } = bindOwnerTurnInbox(ownerId, registry, {} as never, new TurnInputViewers(),
    memoryStorage(), () => undefined);
  const scope = (caller: string) => durableFederationCallerScope(ownerId, caller);
  const port = {
    index: async () => ({ directories: [], threads: [
      { id: thread.threadId, source: thread.backend, title: "Thread", updatedAt: 1, linkedDirectories: [], inbox: { inInbox: false } }] }),
    read: async () => ({}),
    replies: {
      ownerId: () => ownerId,
      submit: (caller: string, request: SubmitDurableTurnRequest, digest: string, current: () => boolean) =>
        localEngine(ownerId, ownerCapabilities(registry), undefined, { inbox: service, nativePayloadHash: digest, current })
          .turns.submit({ ...request, callerScope: caller }),
      get: (caller: string, lookup: GetDurableTurnRequest) => service.get(scope(caller), lookup),
    },
  } as unknown as ConnectThreadOwner;
  const created = Date.now(), target = tuple(thread.threadId, thread.backend);
  const call = (method: "command.dispatch" | "command.receipt", params: ReturnType<typeof tuple>) =>
    replyConnect(port, method, record(params), { owner: ownerId, receipts: "phone", allows: provider.allowed ?? (() => true) },
      new AbortController().signal);
  return {
    delivered,
    pause: (queueEntryId: string, paused = true) => registry.setQueuedTurnPaused({ queueEntryId, paused }),
    cancel: (queueEntryId: string) => registry.cancelQueuedTurn(queueEntryId),
    /** How many waiting messages the owner summarizes while it does this. */
    async summaries(work: () => Promise<unknown>) {
      let read = 0;
      const each = registry.iterateQueuedTurnSummaries.bind(registry);
      const spy = vi.spyOn(registry, "iterateQueuedTurnSummaries").mockImplementation(function* (ref) {
        for (const entry of each(ref)) { read++; yield entry; }
      });
      try { await work(); } finally { spy.mockRestore(); }
      return read;
    },
    running: () => running,
    entries: () => registry.getQueuedTurnsForThread(thread),
    /** Hashing leaves this thread. What it gives back sends without that wait. */
    async write(n: number, steer: boolean) {
      const params = await turnDispatch(ownerId, target, requestId(n), created, "reply " + n, [], steer);
      return () => call("command.dispatch", params);
    },
    async send(n: number, steer: boolean) { return (await this.write(n, steer))(); },
    look: (n: number) => call("command.receipt", tuple("turn.start", ownerId, requestId(n), target)),
    async finish() {
      const turnId = running!;
      running = undefined;
      await registry.publishLocalEvent({ backend: "codex", notification: { method: "turn/completed", params: {
        threadId: thread.threadId, turnId, turn: { id: turnId, status: "completed", output: [] } } } });
    },
    async close() { unsubscribe(); await registry.close(); },
  };
}

const step = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("send" as const), steer: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("again" as const) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("finish" as const) }) },
);
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

/**
 * The rule, without the queue's code. Replies go out in order. A steer joins
 * the running turn as soon as nothing waits ahead of it. Any other reply gets
 * a turn of its own.
 */
async function run(steps: readonly Step[]) {
  const phone = await owner();
  try {
    const expected: { text: string; how: "start" | "steer"; turn: string }[] = [];
    const waiting: { n: number; steer: boolean }[] = [], sent: { n: number; steer: boolean }[] = [];
    let turns = 0, running = false;
    const drain = () => {
      while (waiting.length && (!running || waiting[0]!.steer)) {
        const { n } = waiting.shift()!;
        expected.push({ text: "reply " + n, how: running ? "steer" : "start", turn: "turn-" + (running ? turns : ++turns) });
        running = true;
      }
    };
    for (const action of steps) {
      if (action.kind === "send") {
        const reply = { n: sent.length + 1, steer: action.steer };
        sent.push(reply);
        waiting.push(reply);
        await phone.send(reply.n, reply.steer);
      } else if (action.kind === "again") {
        const last = sent.at(-1);
        // A lost answer: the same request must not become a second message.
        if (last) await phone.send(last.n, last.steer);
      } else if (running) {
        running = false;
        await phone.finish();
      }
      drain();
      await vi.waitFor(() => expect(phone.delivered).toEqual(expected), { timeout: 1000, interval: 1 });
      for (const { n } of sent) {
        const at = expected.find(({ text }) => text === "reply " + n);
        await vi.waitFor(async () => {
          const receipt = await phone.look(n);
          // A delivered reply is confirmed and names its turn. A waiting one
          // still says it is queued.
          expect([receipt.get(4) === "accepted", receipt.has(8)]).toEqual(at ? [false, false] : [true, true]);
          if (at) expect((receipt.get(9) as Map<number, unknown>).get(1)).toBe(at.turn);
        }, { timeout: 1000, interval: 1 });
      }
    }
  } finally { await phone.close(); }
}

it("steers a phone's reply into the running turn and confirms it at once", async () => {
  const phone = await owner();
  try {
    await phone.send(1, false);
    const receipt = await phone.send(2, true);
    expect(phone.delivered).toEqual([
      { text: "reply 1", how: "start", turn: "turn-1" }, { text: "reply 2", how: "steer", turn: "turn-1" }]);
    // The phone keeps a receipt that reads "queued" until it changes. A steer
    // that joined the turn is delivered, and its receipt says so at once.
    expect(receipt.get(4)).toBe("dispatched");
  } finally { await phone.close(); }
});

it("confirms a steer that passes a paused message", async () => {
  const phone = await owner();
  try {
    await phone.send(1, false);
    const waiting = await phone.send(2, false);
    await phone.pause(waiting.get(8) as string);
    const receipt = await phone.send(3, true);
    expect(phone.delivered.at(-1)).toEqual({ text: "reply 3", how: "steer", turn: "turn-1" });
    expect(receipt.get(4)).toBe("dispatched");
  } finally { await phone.close(); }
});

it("reads one waiting message to answer a steer, however long the queue is", async () => {
  const phone = await owner();
  try {
    await phone.send(1, false);
    const reads: number[] = [];
    for (let waiting = 1, n = 2; waiting <= 40; waiting *= 2) {
      while (phone.entries().length < waiting) await phone.send(n++, false);
      reads.push(await phone.summaries(() => phone.send(n++, true)));
    }
    expect(Math.max(...reads)).toBeLessThanOrEqual(1);
  } finally { await phone.close(); }
});

it("holds a steer's answer while it is on its way, whatever joins the queue behind it", async () => {
  const gate = Promise.withResolvers<void>(), work = Promise.withResolvers<void>();
  let slow = false;
  const phone = await owner({
    before: async call => { if (call === "steer") await gate.promise; },
    queued: async () => { if (slow) { slow = false; await work.promise; } },
  });
  try {
    await phone.send(1, false);
    slow = true;
    let answered = false;
    const steer = phone.send(2, true).finally(() => { answered = true; });
    await vi.waitFor(() => expect(slow).toBe(false), { timeout: 1000, interval: 1 });
    await phone.send(3, false);
    expect(phone.entries()).toHaveLength(1);
    work.resolve();
    await new Promise(done => setTimeout(done, 20));
    expect(answered).toBe(false);
    gate.resolve();
    expect((await steer).get(4)).toBe("dispatched");
  } finally { work.resolve(); gate.resolve(); await phone.close(); }
});

it("answers a steer at once when the queue holds for its operator", async () => {
  const phone = await owner({ before: async call => { if (call === "steer") throw new Error("The provider refused this message"); } });
  try {
    await phone.send(1, false);
    const paused = await phone.send(2, false);
    await phone.pause(paused.get(8) as string);
    // The refusal holds everything, the paused message too. It outlives reply 3.
    const refused = await phone.send(3, true);
    phone.cancel(refused.get(8) as string);
    const start = performance.now();
    const receipt = await phone.send(4, true);
    expect(phone.entries()).toMatchObject([{ paused: true }, { queueEntryId: receipt.get(8), manualReleaseRequired: true }]);
    // Nothing can take it until someone releases it, so there is nothing to wait for.
    expect(performance.now() - start).toBeLessThan(1_000);
  } finally { await phone.close(); }
});

it.each(["queued reply", "steer"])("says a %s's delivery is unknown when the provider fails on it", async kind => {
  const phone = await owner({ refuses: (_call, text) => text === "reply 2" && "throws" });
  try {
    await phone.send(1, false);
    await phone.send(2, kind === "steer");
    await phone.finish();
    await vi.waitFor(() => expect(phone.entries()).toMatchObject([{ manualReleaseRequired: true }]), { timeout: 1000, interval: 1 });
    // The first look comes after the failure. It must not depend on an earlier one.
    expect((await phone.look(2)).get(4)).toBe("uncertain");
    // What waits behind it was never tried.
    await phone.send(3, false);
    expect((await phone.look(3)).get(4)).toBe("accepted");
    expect(phone.delivered.map(({ text }) => text)).toEqual(["reply 1"]);
  } finally { await phone.close(); }
});

it("never calls a queued reply delivered when its release fails, and holds the steer behind it", async () => {
  const phone = await owner({ refuses: (_call, text) => text === "reply 2" && "throws" });
  try {
    await phone.send(1, false);
    const queued = [await phone.send(2, false), await phone.send(3, true)];
    expect(queued.map(receipt => [receipt.get(1), receipt.get(4), receipt.has(8)]))
      .toEqual([[requestId(2), "accepted", true], [requestId(3), "accepted", true]]);
    await phone.finish();
    await vi.waitFor(async () => {
      const [failed, steered] = [await phone.look(2), await phone.look(3)];
      // The provider may have taken it before it threw. The owner does not
      // guess, and holds its queue until someone retries that turn.
      expect([failed.get(1), failed.get(4)]).toEqual([requestId(2), "uncertain"]);
      expect([steered.get(1), steered.get(4)]).toEqual([requestId(3), "accepted"]);
    }, { timeout: 1000, interval: 1 });
    expect(phone.delivered.map(({ text }) => text)).toEqual(["reply 1"]);
  } finally { await phone.close(); }
});

it("keeps a queued reply out of the running turn", async () => {
  await run([{ kind: "send", steer: false }, { kind: "send", steer: false }, { kind: "send", steer: true }, { kind: "finish" }]);
});

it("delivers every reply once, in order, to the turn its choice names", async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 8 }), run), { numRuns: 25 });
});

it("does not call a waiting reply lost while it is on its way to the provider", async () => {
  const gate = Promise.withResolvers<void>();
  let held = false;
  const phone = await owner({ before: async () => { if (held) await gate.promise; } });
  try {
    await phone.send(1, false);
    expect((await phone.send(2, false)).get(4)).toBe("accepted");
    held = true;
    const finished = phone.finish();
    await vi.waitFor(() => expect(phone.entries()).toEqual([]), { timeout: 1000, interval: 1 });
    // Neither waiting nor taken yet. "uncertain" would outlive the answer.
    expect((await phone.look(2)).get(4)).toBe("accepted");
    gate.resolve();
    await finished;
    await vi.waitFor(async () => expect((await phone.look(2)).get(4)).toBe("dispatched"), { timeout: 1000, interval: 1 });
  } finally { gate.resolve(); await phone.close(); }
});

// DST: provider calls settle in any order. A steer can be refused or fail, its
// turn can end under it, sends overlap and repeat, and the owner pauses or
// cancels what waits. Promises: a message reaches the provider at most once; Queue always
// gets a turn of its own; every send is answered; no answer calls a message
// waiting that the provider has taken, or a new steer that is on its way; and
// once quiet each receipt says what happened to its own message.
const seam = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("send" as const), steer: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("again" as const), nth: fc.nat(5) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("finish" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("refuse" as const), on: fc.constantFrom(false, true, true, "throws" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("pause" as const), nth: fc.nat(3), on: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("cancel" as const), nth: fc.nat(3) }) },
  { weight: 8, arbitrary: fc.record({ kind: fc.constant("step" as const) }) },
);
type Seam = typeof seam extends fc.Arbitrary<infer T> ? T : never;
async function interleave(steps: readonly Seam[], scheduler: fc.Scheduler) {
  let refusing: boolean | "throws" = false;
  const failed = new Set<string>();
  const phone = await owner({
    before: call => scheduler.schedule(Promise.resolve(), call),
    refuses: (_call, text) => {
      if (refusing === "throws") failed.add(text);
      return refusing;
    },
    after: async (call, text) => {
      await scheduler.schedule(Promise.resolve(), call + " answer");
      acknowledged.add(text);
    },
  });
  const turnOf = async () => { for (let i = 0; i < 6; i++) await new Promise<void>(done => setImmediate(done)); };
  const sent: boolean[] = [], answers: Promise<unknown>[] = [], acts: Promise<unknown>[] = [], stale: number[] = [];
  // Messages the provider had acknowledged before the current step.
  let taken = new Set<string>();
  const acknowledged = new Set<string>();
  let open = 0, late = false;
  const send = async (n: number, first = false) => {
    const dispatch = await phone.write(n, sent[n - 1]!);
    open++;
    answers.push(dispatch().then(receipt => {
      const waits = () => phone.entries().some(entry => entry.queueEntryId === receipt.get(8));
      if (receipt.get(4) === "accepted" && (taken.has("reply " + n) || first && sent[n - 1] && !late && !waits())) stale.push(n);
    }).finally(() => { open--; }));
  };
  const quiet = async () => {
    for (let idle = 0; idle < 3;) {
      await turnOf();
      if (scheduler.count()) await scheduler.waitOne();
      else idle++;
    }
  };
  try {
    for (const action of steps) {
      taken = new Set(acknowledged);
      if (action.kind === "send") await send(sent.push(action.steer), true);
      else if (action.kind === "again" && sent.length) await send(action.nth % sent.length + 1);
      else if (action.kind === "finish" && phone.running()) acts.push(phone.finish());
      else if (action.kind === "refuse") refusing = action.on;
      else if (action.kind === "step" && scheduler.count()) await scheduler.waitOne();
      else if (action.kind === "pause" || action.kind === "cancel") {
        const entry = phone.entries()[action.nth];
        // Resuming a message can wait for the provider, so nothing here waits for it.
        if (entry && action.kind === "pause") acts.push(phone.pause(entry.queueEntryId, action.on));
        else if (entry) phone.cancel(entry.queueEntryId);
      }
      await turnOf();
    }
    await quiet();
    // A steer that nothing takes is answered once its wait is over.
    late = true;
    if (open) await vi.advanceTimersByTimeAsync(2_000);
    await quiet();
    expect({ open, stale }).toEqual({ open: 0, stale: [] });
    await Promise.all([...answers, ...acts]);
    const texts = phone.delivered.map(({ text }) => text);
    expect(texts).toEqual([...new Set(texts)]);
    for (const [i, steer] of sent.entries()) {
      const at = phone.delivered.find(({ text }) => text === "reply " + (i + 1));
      if (at && !steer) expect({ n: i + 1, how: at.how }).toEqual({ n: i + 1, how: "start" });
      const receipt = await phone.look(i + 1);
      const waits = phone.entries().some(entry => entry.queueEntryId === receipt.get(8));
      const state = String(receipt.get(4)), cancelled = receipt.get(10) === "cancelled";
      if (at) expect({ n: i + 1, state, waits }).toEqual({ n: i + 1, state: expect.stringMatching(/^(dispatched|completed)$/), waits: false });
      // One that failed when sent never joined the queue. One released from it is back there.
      else if (failed.has("reply " + (i + 1)) && !cancelled) expect({ n: i + 1, state }).toEqual({ n: i + 1, state: "uncertain" });
      else expect({ n: i + 1, state, waits }).toEqual({ n: i + 1, state: cancelled ? "completed" : "accepted", waits: !cancelled });
      if (at) expect((receipt.get(9) as Map<number, unknown>).get(1)).toBe(at.turn);
    }
  } finally { await phone.close(); }
}
it("answers every send and tells the truth about it while the provider answers late, refuses and ends turns", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await fc.assert(fc.asyncProperty(fc.array(seam, { minLength: 4, maxLength: 20, size: "max" }), fc.scheduler(), interleave),
      { numRuns: Number(process.env.MBT_RUNS ?? 5) });
  } finally { vi.useRealTimers(); }
});

it("fences a phone join when access ends inside owner admission before the durable claim", async () => {
  let granted = true;
  const phone = await owner({ allowed: () => granted, resolve: () => { granted = false; } });
  try {
    await expect(phone.send(5, true)).rejects.toThrow();
    expect(phone.delivered).toEqual([]);
    expect(phone.entries()).toEqual([]);
    granted = true;
    await expect(phone.look(5)).rejects.toThrow();
  } finally { await phone.close(); }
});
