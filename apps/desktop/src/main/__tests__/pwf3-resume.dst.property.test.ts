import fc from "fast-check";
import { expect, it } from "vitest";
import { blobFrame } from "@pwragent/federation/pwf3-streams/bulk-blob";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3CoreFeature as Feature, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { PeerRole } from "@pwragent/shared/contracts/pwf3-registry";
import { BlobBridge } from "../federation/pwf3-blob-bridge";
import { ResourceRpc } from "../federation/pwf3-resource-rpc";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const chunk = 256 * 1024 - 24;

// Disconnect after each specified number of data ACKs. Writes can complete
// before or after their ACK, but a lane delivers ACKs in order. A disconnect
// drops the unacknowledged tail, which the next stream may have to send again.
async function replay(drops: number[], scheduler?: fc.Scheduler) {
  const clock = createSimulatedClock();
  const step = (label: string) => scheduler?.schedule(Promise.resolve(), label) ?? Promise.resolve();
  const length = (drops.reduce((n, count) => n + count, 0) + 1) * chunk + 17;
  const ref = { owner: "owner", transferId: "file", purpose: "filePush" as const, name: "file.bin",
    length: BigInt(length), digest: Buffer.alloc(32), mediaType: "application/octet-stream", lifetime: BigInt(clock.now() + 60000) };
  const blobs = new BlobBridge();
  let confirmed = 0;
  let repeated = 0;
  let releases = 0;
  let connections = 0;
  function connect() {
    const controller = new AbortController();
    const signal = controller.signal;
    const cut = drops[connections++];
    let count = 0;
    let acks = Promise.resolve();
    let offset = 0;
    const id = 0x40000001;
    const link = {
      peer: "owner", role: PeerRole.client, peerRole: PeerRole.owner, signal, peerReceiveScopes: 8191n,
      profiles: new Map([[2, 2]]), features: Feature.CORE_NATIVE | Feature.CORE_BULK_RESUME | Feature.CORE_BULK_WINDOW,
      get closeCode() { return signal.aborted ? E.ERR_PEER_DISCONNECTED : undefined; },
      allocateBulkId: () => id, allocateRpcId: () => 1,
      bindBulk: () => ({ signal, release() { releases++; } }),
      request(streamId: number, method: string, _budget: number, params: Map<number, bigint>) {
        expect(method).toBe("resource.open");
        offset = Number(params.get(4));
        expect(offset).toBeLessThanOrEqual(confirmed);
        const result = new Map<number, number | bigint>([[1, BigInt(offset)], [2, id]]);
        void step("open").then(() => rpc.handle(link, {
          lane: 2, streamId, flags: 0, frameType: 2, payload: fields(result),
        }, signal));
      },
      send() {},
      async sendStream(frame: ReturnType<typeof blobFrame>) {
        const data = frame.frameType === 2;
        if (data) {
          expect(Number(Buffer.from(frame.payload.buffer, frame.payload.byteOffset, 8).readBigUInt64BE())).toBe(offset);
          const size = frame.payload.length - 8;
          repeated += Math.max(0, Math.min(confirmed - offset, size));
          offset += size;
        } else expect(offset).toBe(length);
        const next = offset;
        acks = acks.then(async () => {
          await step("ack");
          if (signal.aborted) return;
          const ack = Buffer.alloc(8);
          ack.writeBigUInt64BE(BigInt(next));
          confirmed = Math.max(confirmed, next);
          await blobs.handle(blobFrame(id, 3, ack), signal, link);
          if (data && ++count === cut) controller.abort();
        });
        await step("carrier");
      },
    } as unknown as Session;
    return link;
  }
  let session = connect();
  const rpc = new ResourceRpc({
    session: () => session, full: () => true, capabilities: () => ["file_push"], permissions: () => ({ filePush: true }),
    routing: { local: "viewer", next: id => id, source: () => undefined, revoked: () => false },
  }, blobs);
  rpc.status = async () => {
    await step("status");
    return { state: "transferring", verifiedOffset: BigInt(confirmed) };
  };
  try {
    const result = rpc.upload(ref, {
      length, digest: ref.digest,
      async read(target) { await step("read"); target.fill(0); },
      async prefix() { await step("prefix"); return ref.digest; },
    }, 0, undefined, {
      progress() {},
      async reconnect() { await step("reconnect"); session = connect(); },
    });
    let settled = false;
    void result.then(() => { settled = true; }, () => { settled = true; });
    if (scheduler) await drainSchedulerUntil(scheduler, () => settled && !scheduler.count());
    await result;
    expect(confirmed).toBe(length);
    expect(connections).toBe(drops.length + 1);
    expect(releases).toBe(connections);
    return repeated;
  } finally {
    rpc.dispose();
    clock.restore();
  }
}

it("resumes even if the first disconnect follows just one chunk", async () => {
  expect(await replay([1])).toBe(0);
});

it("never resends already acknowledged bytes after repeated mid-MiB cuts", async () => {
  expect(await replay([5, 5])).toBe(0);
});

it("preserves the ACK frontier across read, write and disconnect races", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.integer({ min: 1, max: 6 }), {
    minLength: 1, maxLength: 3,
  }), async (scheduler, drops) => {
    expect(await replay(drops, scheduler)).toBe(0);
  }), { numRuns: dstRunCount(8) });
});
