import { setImmediate } from "node:timers/promises";
import fc from "fast-check";
import { expect, it } from "vitest";
import { Pwf3FrameType, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { ResourceRef } from "@pwragent/shared/contracts/pwf3-registry";
import { ViewerBulk } from "../bulk";

const { BLOB_ACK, BLOB_CHUNK, BLOB_ABORT, STREAM_BARRIER } = Pwf3FrameType.BulkBlob;
const actions = ["consume", "consume", "hold", "cancel", "deny", "late", "badAck", "abort"] as const;
type Action = { pick: number; kind: typeof actions[number] };
type Packet = { current(): boolean; type: number; body: Uint8Array };
function ack(offset: number) {
  const value = new Uint8Array(8);
  new DataView(value.buffer).setBigUint64(0, BigInt(offset));
  return value;
}

async function simulate(sizes: number[], schedule: Action[]) {
  // Oracle: each receiver consumes exactly one prefix at a time. Neither
  // submitting a chunk nor consuming the last byte commits the barrier.
  const queued = new Map<number, Packet>();
  let peak = 0, writes = 0, bytes = 0;
  const bulk = new ViewerBulk((type, id, body, current) => {
    if (type === BLOB_ABORT) {
      queued.delete(id);
      return;
    }
    expect(queued.has(id)).toBe(false);
    queued.set(id, { type, body, current });
    if (type === BLOB_CHUNK) {
      writes++;
      bytes += body.length - 8;
    }
    peak = Math.max(peak, [...queued.values()].reduce((n, p) => n + p.body.length, 0));
  });
  const streams = sizes.map((size, i) => {
    const data = new Uint8Array(size).fill(31 + i);
    const ref: ResourceRef = { transferId: String(i), digest: new Uint8Array(32), purpose: "turnInput",
      length: BigInt(size), lifetime: 10000n, name: "proof.txt", mediaType: "text/plain", owner: "owner" };
    const controller = new AbortController();
    const model = { id: 0, read: 0, outcome: -1, progress: 0, settled: -1 };
    const result = bulk.push(ref, data, async input => {
      model.id = input.streamId;
      return { streamId: model.id, acceptedOffset: 0n };
    }, controller.signal, n => { model.progress = n; }).then(
      () => { model.settled = 0; }, (error: { code: number }) => { model.settled = error.code; },
    );
    return { model, size, data, result, controller };
  });
  await setImmediate();
  if (sizes.length === 2) {
    const ref = { length: 0n } as ResourceRef;
    await expect(bulk.push(ref, new Uint8Array(), async () => { throw Error("third open"); },
      new AbortController().signal)).rejects.toMatchObject({ code: E.ERR_OVERLOADED_BUSY });
  }
  const step = async ({ pick, kind }: Action) => {
    const { model, data, controller, size } = streams[pick % sizes.length]!;
    const { id, read } = model;
    const sent = queued.get(id);
    if (kind === "late" || model.outcome !== -1) {
      // Never recycle stream IDs after abort or allow a late reply to
      // advance a different upload.
      bulk.receive(BLOB_ACK, model.outcome === -1 ? id - 100 : id, ack(size));
    } else if (kind === "deny") {
      bulk.revoke();
      for (const flow of streams) if (flow.model.outcome === -1) flow.model.outcome = E.ERR_SCOPE_DENIED;
    } else if (kind === "cancel") {
      model.outcome = E.ERR_CANCELLED;
      controller.abort();
    } else if (kind === "abort") {
      model.outcome = E.ERR_RESOURCE_NOT_FOUND;
      bulk.receive(BLOB_ABORT, id, new Uint8Array());
    } else if (kind === "badAck") {
      model.outcome = E.ERR_CONFLICT;
      bulk.receive(BLOB_ACK, id, ack(size + 1));
    } else if (kind === "consume") {
      if (!sent) throw Error("No outstanding chunk");
      expect(sent.current()).toBe(true);
      if (read === size) {
        expect([sent.type, sent.body.length]).toEqual([STREAM_BARRIER, 0]);
        model.outcome = 0;
      } else {
        expect(sent.type).toBe(BLOB_CHUNK);
        expect(new DataView(sent.body.buffer, sent.body.byteOffset).getBigUint64(0)).toBe(BigInt(read));
        model.read = Math.min(read + 49152, size);
        expect(Buffer.from(sent.body.subarray(8)).equals(data.subarray(read, model.read))).toBe(true);
      }
      queued.delete(id);
      bulk.receive(BLOB_ACK, id, ack(model.read));
    }
    await setImmediate();
    for (const { model: m } of streams) {
      expect([m.settled, m.progress, queued.has(m.id)]).toEqual([m.outcome, m.read, m.outcome === -1]);
    }
    if (sent && sent !== queued.get(id)) expect(sent.current()).toBe(false);
  };
  for (const event of schedule) await step(event);
  for (let pick = 0; pick < streams.length; pick++) {
    while (streams[pick]!.model.outcome === -1) await step({ pick, kind: "consume" });
  }
  await Promise.all(streams.map(stream => stream.result));
  expect(peak).toBeLessThanOrEqual(sizes.length * (49152 + 8));
  return { peak, writes, bytes };
}

it("limits held credit under delayed, crossed and late acknowledgements", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 200000 }), { minLength: 1, maxLength: 2 }),
    fc.array(fc.record({ pick: fc.nat(5), kind: fc.constantFrom(...actions) }), {
      minLength: 2, maxLength: 12, size: "max",
    }), async (sizes, steps) => { await simulate(sizes, steps); }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("grows transmitted work only with source bytes and never with receiver delay", async () => {
  for (const size of [2, 4, 8]) for (const count of [1, 2]) for (const delay of [2, 4, 8]) {
    const measured = await simulate(Array<number>(count).fill(size * 49152), Array<Action>(delay).fill({ pick: 0, kind: "hold" }));
    expect(measured).toEqual({ peak: count * (49152 + 8), writes: count * size, bytes: count * size * 49152 });
  }
});
