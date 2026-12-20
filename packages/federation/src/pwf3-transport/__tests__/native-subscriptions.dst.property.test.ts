import { setImmediate } from "node:timers/promises";
import fc from "fast-check";
import { expect, it } from "vitest";
import { Pwf3FrameType as Frame, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { CORE_NATIVE, PeerRole } from "@pwragent/shared/contracts/pwf3-registry";
import type { Pwf3Frame } from "../../pwf3/codec";
import { NativeSubscriptionClient } from "../native-subscriptions-client";
import { NativeSubscriptionServer } from "../native-subscriptions-server";
import { ReplayLog } from "../replay-log";
import type { Session } from "../session";
import {
  eventFields, eventFrame, handleSubscriptionReply, NativeSubscriptions, subscriptionReset,
} from "../subscriptions";

const { EVENT_BATCH, SUB_OPEN } = Frame.EventStream;
const actions = ["write", "write", "deliver", "duplicate", "drop", "rotate", "reset", "reconnect", "oldEpoch"] as const;
type Action = typeof actions[number];
const target = { owner: "A", topic: "thread", scope: { threadId: "t", backend: "b" } };
type Turn = { turnId: string; items: [] };

async function simulate(steps: readonly Action[]) {
  const log = new ReplayLog<Turn, string[]>([], (s, t) => [...s, t.turnId], 4, 7n);
  const router = new NativeSubscriptionServer({ localId: "A", authorize: () => ({ caller: "C", grants: 3n }) });
  router.register("C", target, log);
  const queue: Pwf3Frame[] = [];
  const expected: string[] = [];
  const errors: unknown[] = [];
  let subId = 0;
  let reads = 0;
  const view = new NativeSubscriptionClient<string[], Turn>({
    ...target, caller: "C",
    async read() {
      reads++;
      return log.snapshot();
    },
    apply: (state, batch) => state.concat(batch.events.map(t => t.turnId)),
    failed: error => errors.push(error),
  });
  const common = {
    signal: new AbortController().signal, profiles: new Map([[2, 1]]),
    features: CORE_NATIVE, receiveScopes: 3n, peerReceiveScopes: 3n,
  };
  const admission = new NativeSubscriptions();
  const owner = { ...common, role: PeerRole.owner, peerRole: PeerRole.client, peer: "C",
    send(frame: Pwf3Frame) { queue.push(frame); },
    async sendStream(frame: Pwf3Frame) { queue.push(frame); },
  } as unknown as Session;
  const viewer = { ...common, role: PeerRole.client, peerRole: PeerRole.owner, peer: "A",
    send(frame: Pwf3Frame) {
      const fields = eventFields(frame);
      const id = fields.get(1) as number;
      if (frame.frameType === SUB_OPEN) subId = id;
      const policy = admission.admit(owner, false, frame.frameType, id, fields);
      if (policy?.signal) void router.handle(frame, policy.signal, owner);
    },
  } as unknown as Session;
  const deliver = (frame: Pwf3Frame) => handleSubscriptionReply(frame, viewer);
  await view.resume(viewer);
  for (const action of steps) {
    const prior = view.current!;
    const beforeReads = reads;
    switch (action) {
      case "write":
        expected.push(String(expected.length));
        log.append({ turnId: expected.at(-1)!, items: [] });
        break;
      case "rotate": log.rotate(); break;
      case "reconnect": await view.resume(viewer); break;
      case "reset": deliver(subscriptionReset(subId, E.ERR_CURSOR_EXPIRED)); break;
      case "oldEpoch": {
        const fields = new Map(eventFields(subscriptionReset(subId, E.ERR_CURSOR_EXPIRED)));
        fields.set(2, 0).set(3, 1).set(4, [new Map<number, DetCbor>([[1, "stale"], [2, []]])]).set(6, 1);
        deliver(eventFrame(EVENT_BATCH, fields));
        expect(reads).toBe(beforeReads + 1);
        break;
      }
      case "drop": queue.shift(); break;
      case "duplicate": if (queue.length) deliver(queue[0]); break;
      case "deliver": if (queue.length) deliver(queue.pop()!); break;
    }
    await Promise.resolve();
    // Every observable commit is a prefix of independently recorded writes.
    // In the same incarnation each applied sequence adds exactly one turn.
    const now = view.current!;
    expect(now.state).toEqual(expected.slice(0, now.state.length));
    if (prior.cursor.epoch === now.cursor.epoch) {
      expect(now.state.length - prior.state.length).toBe(Number(now.cursor.seq - prior.cursor.seq));
    }
    expect(now.state.length).toBeGreaterThanOrEqual(prior.state.length);
  }
  // After a lost tail the next reliable reconnect must close the gap via
  // replay or an expired-cursor reset. In-window recovery must use replay.
  const before = reads;
  const cursor = view.cursor!;
  const current = log.current;
  await view.resume(viewer);
  // Sends on this in-memory transport complete through promises. Let the
  // replay producer finish its microtasks before treating the queue as idle.
  await setImmediate();
  while (queue.length) {
    deliver(queue.shift()!);
    // A reset can read a snapshot and enqueue a fresh subscription's ACK.
    await setImmediate();
  }
  expect(view.current).toEqual({ state: expected, cursor: current });
  expect(reads - before).toBe(cursor.epoch === current.epoch && current.seq - cursor.seq <= 4n ? 0 : 1);
  expect(errors).toEqual([]);
  view.suspend();
  admission.close();
}

it("checks epoch before deduplicating an already applied sequence", () =>
  simulate(["write", "deliver", "oldEpoch"]));

it("recovers independently from two stale epochs without a valid delivery between them", () =>
  simulate(["oldEpoch", "write", "write", "write", "write", "write", "write", "oldEpoch"]));

it("replays a dropped tail after duplicate deliveries", () =>
  simulate(["write", "duplicate", "write", "duplicate", "write", "write", "drop", "drop"]));

it("replays all remaining events after dropping the first queued frame", () =>
  simulate(["write", "drop", "deliver", "write", "write", "write", "write", "drop"]));

it("commits contiguous replay exactly once after faults and reconnects", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(...actions), {
    minLength: 8, maxLength: 36, size: "max",
  }), simulate), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});
