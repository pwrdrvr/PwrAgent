import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  createCachedImageDimensionReader,
  readImageDimensions,
  readImageFileDimensions,
  type ImageDimensions,
} from "../image-dimensions";

// The oracle is Chromium: every fixture was encoded by Chromium's canvas (or
// built by hand for GIF and BMP) and its expected size is what Chromium
// decoded, `naturalWidth` and `naturalHeight`, EXIF orientation applied.
const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/image-dimensions");
const expectedSizes = JSON.parse(
  readFileSync(path.join(fixtureDir, "chromium-decoded-sizes.json"), "utf8"),
) as Record<string, ImageDimensions>;
const fixtures = Object.entries(expectedSizes).map(([name, size]) => ({
  name,
  size,
  bytes: new Uint8Array(readFileSync(path.join(fixtureDir, name))),
}));

function countingSource(bytes: Uint8Array) {
  const reads = { calls: 0, bytes: 0 };
  const source = async (offset: number, length: number) => {
    reads.calls += 1;
    const chunk = bytes.subarray(offset, offset + length);
    reads.bytes += chunk.length;
    return chunk;
  };
  return { reads, source };
}

describe("readImageDimensions", () => {
  it.each(fixtures)("reads $name at the size Chromium decodes", async ({ name, size }) => {
    await expect(readImageFileDimensions(path.join(fixtureDir, name))).resolves.toEqual(size);
  });

  it("returns either nothing or the right size for a truncated file", async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom(...fixtures),
      fc.nat(),
      async ({ bytes, size }, cut) => {
        const prefix = bytes.subarray(0, cut % (bytes.length + 1));
        const result = await readImageDimensions(countingSource(prefix).source);
        if (result !== undefined) expect(result).toEqual(size);
      },
    ));
  });

  it("never throws on arbitrary bytes and reports only plausible sizes", async () => {
    await fc.assert(fc.asyncProperty(
      fc.oneof(
        fc.uint8Array({ maxLength: 64 }),
        // Valid signatures with arbitrary bodies reach each format's parser.
        fc.tuple(
          fc.constantFrom(
            [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
            [0xff, 0xd8],
            [0x47, 0x49, 0x46, 0x38, 0x39, 0x61],
            [0x42, 0x4d],
            [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50],
          ),
          fc.uint8Array({ maxLength: 96 }),
        ).map(([signature, body]) => Uint8Array.from([...signature, ...body])),
      ),
      async (bytes) => {
        const result = await readImageDimensions(countingSource(bytes).source);
        if (result) {
          expect(Number.isSafeInteger(result.width) && result.width > 0 && result.width <= 100_000).toBe(true);
          expect(Number.isSafeInteger(result.height) && result.height > 0 && result.height <= 100_000).toBe(true);
        }
      },
    ));
  });

  it("walks a JPEG's segments without reading their payloads", async () => {
    const jpeg = fixtures.find((fixture) => fixture.name === "chromium.jpg")!;
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({
        marker: fc.constantFrom(0xe0, 0xe2, 0xec, 0xed, 0xee, 0xfe),
        length: fc.integer({ min: 0, max: 20_000 }),
        fill: fc.nat({ max: 3 }),
      }), { maxLength: 8 }),
      async (segments) => {
        // Large application segments and fill bytes ahead of the frame header.
        const insertedLength = segments.reduce((total, { length, fill }) => total + fill + 4 + length, 0);
        const bytes = new Uint8Array(jpeg.bytes.length + insertedLength);
        bytes.set(jpeg.bytes.subarray(0, 2));
        let at = 2;
        for (const { marker, length, fill } of segments) {
          bytes.fill(0xff, at, at + fill + 1);
          at += fill + 1;
          bytes.set([marker, (length + 2) >> 8, (length + 2) & 0xff], at);
          at += 3 + length;
        }
        bytes.set(jpeg.bytes.subarray(2), at);
        const { reads, source } = countingSource(bytes);
        await expect(readImageDimensions(source)).resolves.toEqual(jpeg.size);
        // Four bytes per marker, plus the head and the frame: never a payload.
        expect(reads.bytes).toBeLessThan(64 + 8 * (segments.length + 32));
      },
    ), { numRuns: 50 });
  });
});

describe("createCachedImageDimensionReader", () => {
  it("reads each file's header once across repeated thread reads", async () => {
    const readDimensions = vi.fn(async () => ({ width: 2, height: 1 }));
    const statFile = vi.fn(async () => ({ size: 10, mtimeMs: 1 }));
    const reader = createCachedImageDimensionReader({ readDimensions, statFile });
    for (const files of [8, 16, 32]) {
      readDimensions.mockClear();
      statFile.mockClear();
      const paths = Array.from({ length: files }, (_, index) => `/cache/${files}-${index}.png`);
      for (let read = 0; read < 4; read += 1) {
        await Promise.all(paths.map(reader));
      }
      expect(readDimensions).toHaveBeenCalledTimes(files);
      expect(statFile).toHaveBeenCalledTimes(files * 4);
    }
  });

  it("reads again when the file changes", async () => {
    let mtimeMs = 1;
    const readDimensions = vi.fn(async () => ({ width: mtimeMs, height: 1 }));
    const reader = createCachedImageDimensionReader({ readDimensions, statFile: async () => ({ size: 10, mtimeMs }) });
    await expect(reader("/cache/a.png")).resolves.toEqual({ width: 1, height: 1 });
    mtimeMs = 2;
    await expect(reader("/cache/a.png")).resolves.toEqual({ width: 2, height: 1 });
    expect(readDimensions).toHaveBeenCalledTimes(2);
  });

  it("keeps at most the configured number of header reads open", async () => {
    let open = 0;
    let peak = 0;
    const reader = createCachedImageDimensionReader({
      maxConcurrentReads: 3,
      statFile: async () => ({ size: 10, mtimeMs: 1 }),
      readDimensions: async () => {
        open += 1;
        peak = Math.max(peak, open);
        await new Promise((resolve) => setTimeout(resolve, 1));
        open -= 1;
        return { width: 1, height: 1 };
      },
    });
    const results = await Promise.all(Array.from({ length: 20 }, (_, index) => reader(`/cache/${index}.png`)));
    expect(results.every((result) => result?.width === 1)).toBe(true);
    expect(peak).toBe(3);
  });

  it("does not remember a read that failed", async () => {
    let fail = true;
    const readDimensions = vi.fn(async () => {
      if (fail) throw new Error("EIO");
      return { width: 4, height: 3 };
    });
    const reader = createCachedImageDimensionReader({ readDimensions, statFile: async () => ({ size: 10, mtimeMs: 1 }) });
    await expect(reader("/cache/flaky.png")).resolves.toBeUndefined();
    fail = false;
    await expect(reader("/cache/flaky.png")).resolves.toEqual({ width: 4, height: 3 });
    expect(readDimensions).toHaveBeenCalledTimes(2);
  });

  it("bounds open reads, settles every call and retries only failures under any interleaving", async () => {
    await fc.assert(fc.asyncProperty(
      fc.scheduler(),
      fc.integer({ min: 1, max: 4 }),
      // A late call starts while earlier reads complete, so it can race a
      // finishing read for the slot a waiting call is owed.
      fc.array(fc.record({ file: fc.integer({ min: 0, max: 5 }), fails: fc.boolean(), late: fc.boolean() }), { minLength: 1, maxLength: 16 }),
      async (scheduler, cap, calls) => {
        let open = 0;
        let peak = 0;
        const reads: number[] = [];
        // Whether the next read of a file fails, set by the call that starts it.
        const failNext = new Map<number, boolean>();
        const finishRead = scheduler.scheduleFunction(async (file: number) => file);
        const reader = createCachedImageDimensionReader({
          maxConcurrentReads: cap,
          statFile: async () => ({ size: 1, mtimeMs: 1 }),
          readDimensions: async (filePath) => {
            const file = Number(filePath.slice(1));
            const fails = failNext.get(file) ?? false;
            reads.push(file);
            open += 1;
            peak = Math.max(peak, open);
            try {
              await finishRead(file);
              if (fails) throw new Error("EIO");
              return { width: file + 1, height: 1 };
            } finally {
              open -= 1;
            }
          },
        });
        const results = calls.map(({ file, fails, late }) => {
          const start = () => {
            failNext.set(file, fails);
            return reader(`/${file}`);
          };
          return late ? scheduler.schedule(Promise.resolve(), `start /${file}`).then(start) : start();
        });
        const settled = await scheduler.waitFor(Promise.all(results));
        expect(peak).toBeLessThanOrEqual(cap);
        settled.forEach((result) => {
          if (result) expect(result.height).toBe(1);
        });
        // A file whose read succeeded is never read again; a failure is.
        const succeeded = new Set(calls.map(({ file }) => file).filter((file) => settled.some((result) => result?.width === file + 1)));
        failNext.clear();
        reads.length = 0;
        await scheduler.waitFor(Promise.all([...new Set(calls.map(({ file }) => file))].map((file) => reader(`/${file}`))));
        expect(new Set(reads)).toEqual(new Set(calls.map(({ file }) => file).filter((file) => !succeeded.has(file))));
      },
    ));
  });

  // A finishing read hands its slot to the call already waiting. Releasing the
  // slot instead lets a call whose stat lands in the same microtask drain take
  // it first, and the waiting call then starts too: two reads open with a cap
  // of one. Which hop offset races depends on the await depth, so every small
  // offset is tried.
  it.each(Array.from({ length: 9 }, (_, offset) => offset))(
    "hands a freed slot to the waiting read before a newly arrived one (offset %i)",
    async (offset) => {
      const deferred = <T,>() => {
        let resolve!: (value: T) => void;
        const promise = new Promise<T>((done) => { resolve = done; });
        return { promise, resolve };
      };
      const reads = new Map<string, ReturnType<typeof deferred<void>>>();
      const stats = new Map<string, ReturnType<typeof deferred<{ size: number; mtimeMs: number }>>>();
      let open = 0;
      let peak = 0;
      const reader = createCachedImageDimensionReader({
        maxConcurrentReads: 1,
        statFile: (filePath) => {
          const pending = deferred<{ size: number; mtimeMs: number }>();
          stats.set(filePath, pending);
          return pending.promise;
        },
        readDimensions: async (filePath) => {
          open += 1;
          peak = Math.max(peak, open);
          const pending = deferred<void>();
          reads.set(filePath, pending);
          await pending.promise;
          open -= 1;
          return { width: 1, height: 1 };
        },
      });
      const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
      const a = reader("/a");
      stats.get("/a")!.resolve({ size: 1, mtimeMs: 1 });
      await flush();
      const b = reader("/b");
      stats.get("/b")!.resolve({ size: 1, mtimeMs: 1 });
      await flush();
      const c = reader("/c");
      reads.get("/a")!.resolve();
      for (let hop = 0; hop < offset; hop += 1) await Promise.resolve();
      stats.get("/c")!.resolve({ size: 1, mtimeMs: 1 });
      await flush();
      for (let round = 0; round < 3; round += 1) {
        reads.get("/b")?.resolve();
        reads.get("/c")?.resolve();
        await flush();
      }
      await Promise.all([a, b, c]);
      expect(peak).toBe(1);
    },
  );

  it("returns nothing for a file it cannot stat", async () => {
    const readDimensions = vi.fn();
    const reader = createCachedImageDimensionReader({
      readDimensions,
      statFile: async () => { throw new Error("ENOENT"); },
    });
    await expect(reader("/cache/missing.png")).resolves.toBeUndefined();
    expect(readDimensions).not.toHaveBeenCalled();
  });
});
