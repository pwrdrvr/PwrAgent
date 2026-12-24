import { createHash } from "node:crypto";
import { record, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { connectImagePiece } from "@pwragent/shared/contracts/pwf3-registry";
import type { DurableTurnReceipt, GetDurableTurnRequest, SubmitDurableTurnRequest } from "@pwragent/shared/contracts/durable-turn-requests";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { turnDispatch } from "../../../../../packages/federation/relay/viewer";
import { ConnectImages, type ConnectImagesPort } from "../federation/connect-images";
import { replyConnect, type ConnectThreadOwner } from "../federation/connect-threads";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

vi.mock("electron", () => ({ nativeImage: {} }));
beforeEach(() => { vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] }); });
afterEach(() => { vi.useRealTimers(); });

const ownerId = "00000000-0000-4000-8000-000000000001";
const pictures = [60, connectImagePiece + 1, 2 * connectImagePiece + 5].map((length, seed) => {
  const data = Buffer.alloc(length, seed + 1);
  data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  data.writeUInt32BE(40, 16);
  data.writeUInt32BE(30, 20);
  return { data, digest: createHash("sha256").update(data).digest(), type: "image/png" };
});

type Send = { phone: "a" | "b"; thread: "x" | "y"; pictures: number[]; repeats: number };
const send: fc.Arbitrary<Send> = fc.record({
  phone: fc.constantFrom("a" as const, "b" as const), thread: fc.constantFrom("x" as const, "y" as const),
  pictures: fc.uniqueArray(fc.nat({ max: pictures.length - 1 }), { minLength: 1 }), repeats: fc.integer({ min: 1, max: 2 }),
});

/**
 * One owner, with every await of an upload and of a turn in the scheduler's
 * hands. Each phone does only what the iPhone app does: it sends a message's
 * images until the owner has each one, then its turn, perhaps twice.
 */
async function replay(sends: Send[], scheduler: fc.Scheduler) {
  const step = <T>(label: string, value: () => T) => scheduler.schedule(Promise.resolve(), label).then(value);
  const receipts = new Map<string, DurableTurnReceipt>();
  const accepted = new Map<string, unknown[]>();
  const port: ConnectImagesPort = {
    refusal: () => step("model", () => undefined),
    stage: bytes => step("stage", () => ({ type: "localImage" as const, path: createHash("sha256").update(bytes).digest("hex") })),
  };
  vi.clearAllTimers();
  const images = new ConnectImages(port);
  const threads = ["x", "y"].map(id => ({ id, source: "codex", title: id, updatedAt: 1, linkedDirectories: [], inbox: { inInbox: false } }));
  const owner = {
    index: () => step("index", () => ({ threads, directories: [] })),
    read: async () => ({}),
    images: port,
    replies: {
      ownerId: () => ownerId,
      submit: (scope: string, { request, clientRequest }: SubmitDurableTurnRequest, digest: string) => step("accept", () => {
        const key = scope + clientRequest.id, saved = receipts.get(key);
        if (saved) {
          if (saved.payloadHash !== clientRequest.payloadHash) throw Object.assign(new Error("Conflict"), { code: "request_conflict" });
          return saved;
        }
        accepted.set(key, request.input as unknown[]);
        const receipt = { version: 1, id: clientRequest.id, ownerInstanceId: ownerId, backend: request.backend, threadId: request.threadId,
          payloadHash: clientRequest.payloadHash, nativePayloadHash: digest, state: "dispatched",
          acceptedAt: 1, updatedAt: 2, expiresAt: 3, result: { turnId: "turn" } } as unknown as DurableTurnReceipt;
        receipts.set(key, receipt);
        return receipt;
      }).then(receipt => step("started", () => receipt)),
      get: (scope: string, { id }: GetDurableTurnRequest) => step("receipt", () => receipts.get(scope + id) ?? null),
    },
  } as unknown as ConnectThreadOwner;

  const outcomes: Record<string, unknown>[] = [];
  // The phone's own digests run on another thread, so make them first.
  const ids = sends.map((_, index) => "00000000-0000-4000-8000-" + String(index + 10).padStart(12, "0"));
  const requests = await Promise.all(sends.map(({ thread, pictures: chosen }, index) =>
    turnDispatch(ownerId, tuple(thread, "codex"), ids[index]!, 1, "", chosen.map(i => pictures[i]!))));
  const run = async ({ phone, pictures: chosen, repeats }: Send, index: number) => {
    const caller = { owner: ownerId, receipts: phone, allows: () => true };
    for (const i of chosen) {
      const { data, digest, type } = pictures[i]!;
      let whole: unknown = false;
      for (let offset = 0; whole !== true && offset < data.length; offset += connectImagePiece) {
        await step("arrive", () => undefined);
        whole = (await images.call(tuple("put", digest, type, data.length, offset, data.subarray(offset, offset + connectImagePiece)),
          caller, async () => { throw new Error("No thread"); })).get(1);
      }
      expect(whole).toBe(true);
    }
    await Promise.all(Array.from({ length: repeats }, async (_, repeat) => {
      const outcome = await replyConnect(owner, "command.dispatch", record(requests[index]), caller, new AbortController().signal, images)
        .then(reply => reply.get(4), (error: Error) => "refused: " + error.message);
      outcomes.push({ index, repeat, outcome });
    }));
    expect(accepted.get(phone + ids[index])).toEqual(chosen.map(i => ({ type: "localImage", path: pictures[i]!.digest.toString("hex") })));
  };
  let settled = false;
  const all = Promise.allSettled(sends.map(run)).then(results => { settled = true; return results; });
  await drainSchedulerUntil(scheduler, () => settled);
  const failed = (await all).filter(result => result.status === "rejected");
  // Every message a phone sent completely is accepted, once, whatever the
  // phone sends to other threads meanwhile.
  expect(outcomes.filter(({ outcome }) => outcome !== "dispatched")).toEqual([]);
  expect(failed).toEqual([]);
  // The images do not stay behind.
  await vi.advanceTimersByTimeAsync(12 * 60_000);
  expect(vi.getTimerCount()).toBe(0);
  images.dispose();
}

it("accepts every complete message once, however uploads and turns interleave", async () => {
  await fc.assert(fc.asyncProperty(fc.array(send, { minLength: 1, maxLength: 4, size: "max" }), fc.scheduler(), replay),
    { numRuns: dstRunCount(5) });
});
