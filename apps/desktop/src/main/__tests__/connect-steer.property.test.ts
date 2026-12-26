import { record, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { DurableRequestReceipt, DurableTurnRequestStorage } from "@pwragent/owner-core/durable-turn-request-storage";
import {
  durableFederationCallerScope, type DurableTurnReceipt, type GetDurableTurnRequest, type SubmitDurableTurnRequest,
} from "@pwragent/shared/contracts/durable-turn-requests";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { turnDispatch } from "../../../../../packages/federation/relay/viewer";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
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

/** A phone's reply path on its owner. Only the provider is made up. */
async function owner() {
  const client = new MockBackendClient({ initializeResult: { methods: ["turn/start", "turn/steer"] } });
  const delivered: { text: string; how: "start" | "steer"; turn: string }[] = [];
  const said = (input: readonly unknown[]) => (input[0] as { text: string }).text;
  let turns = 0, running: string | undefined;
  vi.spyOn(client, "startTurn").mockImplementation(async params => {
    expect(running, "one turn at a time").toBeUndefined();
    running = "turn-" + ++turns;
    delivered.push({ text: said(params.input), how: "start", turn: running });
    return { threadId: params.threadId, turnId: running } as never;
  });
  vi.spyOn(client, "steerTurn").mockImplementation(async params => {
    expect(params.expectedTurnId).toBe(running);
    delivered.push({ text: said(params.input), how: "steer", turn: params.expectedTurnId });
    return { threadId: params.threadId, turnId: params.expectedTurnId } as never;
  });
  const registry = createDesktopBackendRegistry({ codexClient: client, overlayStore: createOverlayStoreMock() });
  vi.spyOn(registry, "resolveThread").mockResolvedValue({} as never);
  const { service, unsubscribe } = bindOwnerTurnInbox(ownerId, registry, {} as never, new TurnInputViewers(),
    memoryStorage(), () => undefined);
  const scope = (caller: string) => durableFederationCallerScope(ownerId, caller);
  const port = {
    index: async () => ({ directories: [], threads: [
      { id: thread.threadId, source: thread.backend, title: "Thread", updatedAt: 1, linkedDirectories: [], inbox: { inInbox: false } }] }),
    read: async () => ({}),
    replies: {
      ownerId: () => ownerId,
      submit: (caller: string, request: SubmitDurableTurnRequest, digest: string) => service.submit(scope(caller), request, digest),
      get: (caller: string, lookup: GetDurableTurnRequest) => service.get(scope(caller), lookup),
    },
  } as unknown as ConnectThreadOwner;
  const created = Date.now(), target = tuple(thread.threadId, thread.backend);
  const call = (method: "command.dispatch" | "command.receipt", params: ReturnType<typeof tuple>) =>
    replyConnect(port, method, record(params), { owner: ownerId, receipts: "phone", allows: () => true }, new AbortController().signal);
  return {
    delivered,
    pause: (queueEntryId: string) => registry.setQueuedTurnPaused({ queueEntryId, paused: true }),
    send: async (n: number, steer: boolean) =>
      call("command.dispatch", await turnDispatch(ownerId, target, requestId(n), created, "reply " + n, [], steer)),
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
    // The phone holds one unconfirmed reply per thread. A steer that still
    // reads "queued" would block the next one until the turn ends.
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

it("keeps a queued reply out of the running turn", async () => {
  await run([{ kind: "send", steer: false }, { kind: "send", steer: false }, { kind: "send", steer: true }, { kind: "finish" }]);
});

it("delivers every reply once, in order, to the turn its choice names", async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 8 }), run), { numRuns: 25 });
});
