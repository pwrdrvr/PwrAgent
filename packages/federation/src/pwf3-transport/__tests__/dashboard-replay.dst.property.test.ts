import { setImmediate } from "node:timers/promises";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { Pwf3FrameType, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { CORE_NATIVE, dashboardPin, PeerRole, type DashboardChange } from "@pwragent/shared/contracts/pwf3-registry";
import type { Pwf3Frame } from "../../pwf3/codec";
import { NativeSubscriptionClient } from "../native-subscriptions-client";
import { NativeSubscriptionServer } from "../native-subscriptions-server";
import { ReplayLog } from "../replay-log";
import type { Session } from "../session";
import { eventFields, eventFrame, handleSubscriptionReply, NativeSubscriptions } from "../subscriptions";

const { EVENT_BATCH } = Pwf3FrameType.EventStream;
const actions = ["write", "write", "rotate", "resume", "step", "deliver", "duplicate", "drop", "gap"] as const;
type Action = typeof actions[number] | "revoke";

// Model the direct phone at the frame boundary. The gateway uses the real
// publisher, replay log and directional admission on both open and delivery.
async function replay(steps: readonly Action[], scheduler?: fc.Scheduler, owners = 1) {
  const targets = Array.from({ length: owners }, (_, i) => ({
    owner: "00000000-0000-4000-8000-" + String(i).padStart(12, "0"),
    key: Buffer.alloc(32, i).toString("base64url"),
  }));
  const target = { owner: "gateway", topic: "dashboard", scope: { kind: "gateway", projection: "summary", targets } };
  const log = new ReplayLog<DashboardChange, number[]>([], (s, e) => [...s, e.collectionRev[0]!], 4, 7n);
  const server = new NativeSubscriptionServer({ localId: target.owner, authorize: () => ({ caller: "phone", grants: 3n }) });
  const unregister = server.register("phone", target, log);
  const admission = new NativeSubscriptions();
  const queue: Pwf3Frame[] = [];
  const errors: unknown[] = [];
  const writes: number[] = [];
  const pending: Promise<unknown>[] = [];
  const delay = <T>(value: T, label: string) => scheduler?.schedule(Promise.resolve(value), label) ?? Promise.resolve(value);
  const common = { signal: new AbortController().signal, features: CORE_NATIVE, profiles: new Map([[1, 3], [13, 2]]) };
  function admit(frame: Pwf3Frame, sending: boolean) {
    const fields = eventFields(frame);
    return admission.admit(gateway, sending, frame.frameType, fields.get(1) as number, fields);
  }
  const gateway = {
    ...common, role: PeerRole.owner, peerRole: PeerRole.client, peer: "phone",
    receiveScopes: 3n, authenticatedConnectIngress: true,
    send(frame: Pwf3Frame) {
      if (admit(frame, true)?.signal) queue.push(frame);
    },
    async sendStream(frame: Pwf3Frame) {
      const signal = admit(frame, true)?.signal;
      if (!signal) throw new Error("rejected publisher frame");
      await delay(undefined, "write credit");
      if (!signal.aborted) queue.push(frame);
    },
  } as unknown as Session;
  const phone = {
    ...common, peer: target.owner,
    send(frame: Pwf3Frame) {
      const result = admit(frame, false);
      if (result === null) return; // A close can cross a reset.
      const signal = result?.signal;
      if (!signal) throw new Error("rejected subscriber frame");
      pending.push(server.handle(frame, signal, gateway));
    },
  } as unknown as Session;
  const client = new NativeSubscriptionClient<number[], DashboardChange>({
    ...target, caller: "phone",
    read: () => delay(log.snapshot(), "snapshot"),
    apply: (state, batch) => state.concat(batch.events.map(e => e.collectionRev[0]!)),
    failed: error => errors.push(error),
  });
  async function step() {
    if (scheduler?.count()) await scheduler.waitOne();
    await setImmediate();
  }
  async function drain() {
    do { await step(); } while (scheduler?.count());
  }
  const check = () => {
    const { state, cursor } = client.current!;
    expect(state).toEqual(writes.slice(0, state.length));
    // Each applied sequence represents exactly one write since rotation.
    if (cursor.epoch === log.current.epoch) {
      expect(writes.length - state.length).toBe(Number(log.current.seq - cursor.seq));
    }
  };
  try {
    pending.push(client.resume(phone));
    await drain();
    check();
    for (const action of steps) {
      switch (action) {
        case "write": {
          const seq = writes.push(writes.length + 1);
          log.append({
            collectionRev: new Uint8Array(32).fill(seq), order: [], upserts: [],
            metadata: { coverage: [{ owner: targets[0]!.owner, state: "included" }], graceSeconds: 90 },
          });
          break;
        }
        case "rotate": log.rotate(); break;
        case "resume": pending.push(client.resume(phone)); break;
        case "step": await step(); break;
        case "deliver": if (queue.length) handleSubscriptionReply(queue.pop()!, phone); break;
        case "duplicate": if (queue.length) handleSubscriptionReply(queue[0]!, phone); break;
        case "drop": queue.shift(); break;
        case "revoke": {
          // Frames already delivered to the link cannot be recalled. None
          // waiting for credit may reach it after the grant is narrowed.
          queue.length = 0;
          admission.revoke(true, 1n);
          await drain();
          expect(queue.map(f => f.frameType)).toEqual([Pwf3FrameType.EventStream.SUB_RESET]);
          handleSubscriptionReply(queue[0]!, phone);
          expect(errors).toEqual([E.ERR_SCOPE_DENIED]);
          expect(client.watching(phone)).toBe(false);
          await Promise.all(pending);
          return;
        }
        case "gap": {
          // A producer advances the watermark but omits the last change.
          const frame = queue.find(f => f.frameType === EVENT_BATCH);
          if (!frame) break;
          const fields = eventFields(frame);
          fields.set(3, Number(fields.get(3)) + 1);
          handleSubscriptionReply(eventFrame(EVENT_BATCH, fields), phone);
          break;
        }
      }
      check();
    }
    if (scheduler) pending.push(client.resume(phone));
    await drain();
    while (queue.length) {
      handleSubscriptionReply(queue.shift()!, phone);
      check();
      await drain();
    }
    await Promise.all(pending);
    expect(errors).toEqual([]);
    expect(client.current).toEqual({ state: writes, cursor: log.current });
  } finally {
    client.suspend();
    admission.close();
    unregister();
  }
}

it("never advances a dashboard cursor over an omitted change", () =>
  replay(["write", "step", "gap"]));

it("revokes a warm subscription while its next dashboard change waits for credit", () =>
  replay(["write", "step", "deliver", "write", "revoke"]));

it("commits a contiguous prefix through replay faults and racing snapshots", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.constantFrom(...actions), {
    minLength: 10, maxLength: 30, size: "max",
  }), (scheduler, steps) => replay(steps, scheduler)), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("does not reparse unchanged dashboard pins for each delivery", async () => {
  const parse = vi.spyOn(dashboardPin, "parse");
  try {
    await replay(["write", "step"], undefined, 5);
    const first = parse.mock.calls.length;
    expect(first).toBeGreaterThan(0);
    parse.mockClear();
    await replay(["write", "step", "write", "step"], undefined, 5);
    expect(parse.mock.calls.length).toBe(first);
  } finally {
    parse.mockRestore();
  }
});
