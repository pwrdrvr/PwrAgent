import fc from "fast-check";
import { expect, it } from "vitest";
import { readAttachmentResponse } from "../attachment-download";

const errors = { http: "http", limit: "limit" };

it.each([undefined, "2"])("rejects without waiting for transport cleanup with length %s", async (length) => {
  let cancelled = false;
  const response = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(Uint8Array.of(1, 2));
    },
    cancel() {
      cancelled = true;
      return new Promise<void>(() => {});
    },
  }, { highWaterMark: 0 }), { headers: length ? { "content-length": length } : {} });
  const result = readAttachmentResponse(response, 1, errors).catch((error: Error) => error.message);
  expect(await Promise.race([result, new Promise((resolve) => setImmediate(resolve, "pending"))])).toBe("limit");
  expect(cancelled).toBe(true);
  expect(response.body?.locked).toBe(false);
});

it("matches the first overflowing prefix for arbitrary chunk boundaries and declared lengths", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.uint8Array({ maxLength: 12 }), { maxLength: 12 }),
    fc.integer({ min: 0, max: 32 }),
    fc.option(fc.integer({ min: 0, max: 32 })),
    async (chunks, limit, declared) => {
      const bytes = chunks.flatMap((chunk) => [...chunk]);
      const overflow = chunks.findIndex((_, index) =>
        chunks.slice(0, index + 1).reduce((sum, chunk) => sum + chunk.length, 0) > limit);
      const early = declared !== null && declared > limit;
      let reads = 0;
      let cancelled = false;
      const response = new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (reads === chunks.length) controller.close();
          else controller.enqueue(chunks[reads++]);
        },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 }), {
        headers: declared === null ? {} : { "content-length": String(declared) },
      });
      const result = readAttachmentResponse(response, limit, errors);
      if (early || bytes.length > limit) {
        await expect(result).rejects.toThrow("limit");
        expect(reads).toBe(early ? 0 : overflow + 1);
        expect(cancelled).toBe(true);
      } else {
        expect([...(await result)]).toEqual(bytes);
        expect(cancelled).toBe(false);
      }
      expect(response.body?.locked).toBe(false);
    },
  ), { numRuns: 40, seed: 13719 });
});
