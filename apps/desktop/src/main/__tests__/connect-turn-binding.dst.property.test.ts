import fc from "fast-check";
import { expect, it } from "vitest";
import { decodeCbor, encodeCbor } from "@pwragent/federation/pwf3/cbor";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import type { DurableTurnReceipt } from "@pwragent/shared/contracts/durable-turn-requests";
import { validatePwf3Request } from "@pwragent/shared/contracts/pwf3-registry";
import { fields, lookupTurn, prepareTurn, tuple } from "../../../../../packages/federation/relay/viewer";
import { replyConnect, type ConnectThreadOwner } from "../federation/connect-threads";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount, SimulatedEnvelopeQueue } from "./helpers/dst-kit";

const owner = "00000000-0000-4000-8000-000000000001";
const target = { threadId: "distinct-thread", backend: "codex" };
const turn = (n: number) => ({
  owner, target, requestId: "10000000-0000-4000-8000-" + String(n).padStart(12, "0"),
  created: 103 + n, text: "Δ " + n, steer: n % 2 === 1,
});

function roundTrip(value: ReturnType<typeof tuple>) {
  const decoded = decodeCbor(encodeCbor(value));
  if (!decoded.ok) throw Error("CBOR");
  return fields(decoded.value);
}

const fault = fc.record({
  kind: fc.constantFrom("deliver", "drop", "duplicate", "reconnect"),
  pick: fc.nat(12), elapsed: fc.nat(90), jump: fc.nat(100),
});

// Only the leaf store and links are simulated. Keep crypto outside scheduled
// execution. A disconnect can lose a committed response, never its identity.
async function replay(scheduler: fc.Scheduler, faults: (typeof fault extends fc.Arbitrary<infer T> ? T : never)[]) {
  const calls = await Promise.all([0, 1, 2].map(n => prepareTurn(turn(n))));
  const queue = new SimulatedEnvelopeQueue<number>();
  for (const n of calls.keys()) queue.enqueue(n);
  const clock = createSimulatedClock();
  const receipts = new Map<string, DurableTurnReceipt>();
  const sent = new Set<number>();
  const leaf = (label: string) => scheduler.schedule(Promise.resolve(), label);
  const pending: Promise<void>[] = [];
  let generation = 0;
  const offline = Error("link replaced");
  const port: ConnectThreadOwner = {
    async index() {
      await leaf("index");
      return { directories: [], threads: [{ id: target.threadId, source: target.backend }] } as unknown as NavigationQueryIndex;
    },
    async read() { throw Error("unexpected history"); },
    replies: {
      ownerId: () => owner,
      async submit(_scope, { request, clientRequest }, digest) {
        await leaf("commit");
        const id = clientRequest.id;
        const n = Number(id.slice(-1));
        const expected = turn(n);
        expect(request).toEqual({ ...target, input: [{ type: "text", text: expected.text }],
          ...(expected.steer && { delivery: "steer" }) });
        const known = receipts.get(id);
        if (known) return known;
        const now = clock.monotonic();
        const receipt: DurableTurnReceipt = {
          id, ownerInstanceId: owner, version: 1, threadId: target.threadId, backend: "codex",
          queueEntryId: "q-" + n, payloadHash: clientRequest.payloadHash, nativePayloadHash: digest,
          state: "completed", acceptedAt: now, updatedAt: now, expiresAt: now + 500,
          outcome: n === 0 ? "completed" : n === 1 ? "failed" : "cancelled",
        };
        receipts.set(id, receipt);
        return receipt;
      },
      async get(_scope, { id }) { await leaf("lookup"); return receipts.get(id) ?? null; },
    },
  };
  const viewer: Parameters<typeof calls[number]>[0] = {
    async read(method, params) {
      const started = generation;
      await leaf("request");
      const wire = roundTrip(params);
      validatePwf3Request(method, wire);
      const reply = await replyConnect(port, method, wire,
        { owner, receipts: "device", allows: () => true }, new AbortController().signal);
      await leaf("response");
      if (started !== generation) throw offline;
      return roundTrip(reply);
    },
  };
  function deliver(n: number) {
    sent.add(n);
    pending.push(calls[n]!(viewer).then(result => {
      expect(result.requestId).toBe(turn(n).requestId);
      expect(result.outcome).toBe(receipts.get(result.requestId)?.outcome);
    }, error => { if (error !== offline) throw error; }));
  }
  try {
    const run = async () => {
      for (const { kind, pick, elapsed, jump } of faults) {
        clock.advance(elapsed);
        clock.jump(-jump);
        if (kind === "reconnect") generation++;
        else if (kind === "drop") queue.drop(pick);
        else {
          const n = kind === "duplicate" ? queue.peek(pick) : queue.take(pick);
          if (n !== undefined) deliver(n);
        }
        await leaf("next packet");
      }
      while (queue.size) deliver(queue.take(0)!);
      if (!sent.size) deliver(1);
      await Promise.all(pending);
      expect(receipts.size).toBe(sent.size);
      for (const n of sent) {
        const { requestId } = turn(n);
        const recovered = await lookupTurn(turn(n))(viewer);
        const expected = receipts.get(requestId)!;
        expect(recovered).toMatchObject({ owner, requestId, target, outcome: expected.outcome,
          state: expected.state, updatedAtMs: BigInt(expected.updatedAt) });
        expect(Buffer.from(recovered.payloadHash).toString("hex")).toBe(expected.nativePayloadHash);
      }
    };
    let done = false;
    const finished = run().finally(() => { done = true; });
    void finished.catch(() => {});
    await drainSchedulerUntil(scheduler, () => done);
    await finished;
  } finally { clock.restore(); }
}

it("recovers only the named owner's result across reordered, dropped and repeated replies", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fault, { minLength: 2, maxLength: 10, size: "max" }), replay),
    { numRuns: dstRunCount(5) });
});

it("rejects a late result from a different turn even across a structured clone", async () => {
  const send = await prepareTurn(turn(1));
  await expect(send({
    async read(_method, params) {
      return structuredClone(tuple(turn(0).requestId, owner, params.get(5), "completed", 1, 2, 3,
        undefined, undefined, "completed", "turn.start", params.get(6), tuple(8, 9)));
    },
  })).rejects.toThrow("matching command identity");
});
