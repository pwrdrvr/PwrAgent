import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { transcriptImagePreviewSize } from "../../../../../shared/transcript-image-preview";
import {
  ALPHA_PROBE_MAX_DIMENSION,
  AsyncAlphaProbeCoordinator,
  GRID_THREE_COL_TILE_SIZE,
  GRID_TILE_GAP,
  GRID_TRACK_COUNT,
  GRID_TWO_COL_TILE_SIZE,
  IMAGE_MIN_TARGET_SIZE,
  SINGLE_IMAGE_DEFAULT_WIDTH,
  SINGLE_IMAGE_FRAME_HEIGHT,
  SINGLE_IMAGE_MAX_WIDTH,
  TRANSCRIPT_IMAGE_METADATA_CACHE_CAPACITY,
  TranscriptImageMetadataCache,
  classifySingleImageAspect,
  computeAlphaProbeDimensions,
  computeSingleImageFrameLayout,
  computeTranscriptImageGridLayout,
  isSquareTileImageIntrinsic,
  probeImageSourceAlpha,
  scanImageDataForAlpha,
  shouldSkipAlphaProbe,
  transcriptImageGridRows,
  type ProbeCanvasElement,
  type TranscriptImageMetadata,
} from "../transcript-image-layout";

// Tiles per row: rows of three, a remainder of one folded into two rows of
// two; two and four are their own 2-column mosaics.
function oracleRows(count: number): number[] {
  if (count === 2) return [2];
  if (count === 4) return [2, 2];
  const rows: number[] = [];
  let left = count;
  while (left > 0) {
    if (left === 4) { rows.push(2, 2); break; }
    if (left === 2) { rows.push(2); break; }
    if (left === 1) { rows.push(1); break; }
    rows.push(3);
    left -= 3;
  }
  return rows;
}

describe("transcript image mosaic grid layout", () => {
  it("fills every row of a multi-image gallery edge to edge with fixed row heights", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 60 }), (count) => {
        const layout = computeTranscriptImageGridLayout(count);
        if (count === 1) {
          expect(layout).toMatchObject({
            mode: "single",
            rows: [1],
            tileSpans: [GRID_TRACK_COUNT],
            reservedHeight: SINGLE_IMAGE_FRAME_HEIGHT,
            maxWidth: SINGLE_IMAGE_MAX_WIDTH,
          });
          return;
        }
        const twoColumn = count === 2 || count === 4;
        const tileSize = twoColumn ? GRID_TWO_COL_TILE_SIZE : GRID_THREE_COL_TILE_SIZE;
        const columns = twoColumn ? 2 : 3;
        expect(layout.mode).toBe(twoColumn ? "grid-2" : "grid-3");
        expect(layout.rows).toEqual(oracleRows(count));
        // No tile ever sits alone on a row of a multi-image gallery.
        expect(layout.rows.every((tiles) => tiles >= 2 && tiles <= columns)).toBe(true);
        // Each row's tiles span every grid track: the gallery is a rectangle.
        let cursor = 0;
        for (const tiles of layout.rows) {
          const spans = layout.tileSpans.slice(cursor, cursor + tiles);
          expect(spans.reduce((total, span) => total + span, 0)).toBe(GRID_TRACK_COUNT);
          cursor += tiles;
        }
        expect(cursor).toBe(count);
        expect(layout.tileSpans).toHaveLength(count);
        expect(layout.reservedHeight).toBe(
          layout.rowCount * tileSize + (layout.rowCount - 1) * GRID_TILE_GAP,
        );
        expect(layout.maxWidth).toBe(columns * tileSize + (columns - 1) * GRID_TILE_GAP);
      }),
    );
  });

  it("handles zero and negative counts as empty", () => {
    expect(computeTranscriptImageGridLayout(0).mode).toBe("empty");
    expect(computeTranscriptImageGridLayout(-3).reservedHeight).toBe(0);
  });

  it("lays out the canonical gallery sizes", () => {
    expect(transcriptImageGridRows(3)).toEqual([3]);
    expect(transcriptImageGridRows(5)).toEqual([3, 2]);
    expect(transcriptImageGridRows(7)).toEqual([3, 2, 2]);
    expect(computeTranscriptImageGridLayout(5).tileSpans).toEqual([2, 2, 2, 3, 3]);
  });
});

describe("single-image frames hug their image", () => {
  const dimension = fc.integer({ min: 1, max: 12_000 });

  it("never shows letterbox or pillarbox bars and never upscales a picture", () => {
    fc.assert(
      fc.property(dimension, dimension, (naturalWidth, naturalHeight) => {
        const frame = computeSingleImageFrameLayout({ naturalWidth, naturalHeight });
        const ratio = naturalWidth / naturalHeight;

        expect(frame.width).toBeLessThanOrEqual(SINGLE_IMAGE_MAX_WIDTH);
        expect(frame.height).toBeLessThanOrEqual(SINGLE_IMAGE_FRAME_HEIGHT);
        expect(frame.width).toBeGreaterThanOrEqual(IMAGE_MIN_TARGET_SIZE);
        expect(frame.height).toBeGreaterThanOrEqual(IMAGE_MIN_TARGET_SIZE);

        if (frame.aspectClass === "ultra-tall" || frame.aspectClass === "ultra-wide") {
          // A strip too extreme to fit is cropped from its start, never boxed.
          expect(frame.objectFit).toBe("cover");
          expect(frame.cropAnchor).toBe(frame.aspectClass === "ultra-tall" ? "top" : "left");
          return;
        }
        if (frame.intrinsicCentered) {
          // A picture that already fits shows at its own size; only the 44px
          // pointer target can be larger than it.
          expect(naturalWidth).toBeLessThanOrEqual(SINGLE_IMAGE_MAX_WIDTH);
          expect(naturalHeight).toBeLessThanOrEqual(SINGLE_IMAGE_FRAME_HEIGHT);
          expect(frame.width).toBe(Math.max(IMAGE_MIN_TARGET_SIZE, naturalWidth));
          expect(frame.height).toBe(Math.max(IMAGE_MIN_TARGET_SIZE, naturalHeight));
          return;
        }
        // Otherwise the frame has the picture's own aspect ratio, to within
        // the half pixel each side rounds by, and the picture fills it.
        expect(Math.abs(frame.width - frame.height * ratio)).toBeLessThanOrEqual(
          0.5 + 0.5 * ratio,
        );
        expect(frame.objectFit).toBe("cover");
        expect(frame.cropAnchor).toBe("center");
        expect(frame.width).toBeLessThanOrEqual(naturalWidth);
        expect(frame.height).toBeLessThanOrEqual(naturalHeight);
      }),
    );
  });

  it("decodes portrait, landscape, and tall strips into the height reserved before load", () => {
    const reserved = computeSingleImageFrameLayout(undefined);
    expect(reserved).toMatchObject({
      width: SINGLE_IMAGE_DEFAULT_WIDTH,
      height: SINGLE_IMAGE_FRAME_HEIGHT,
      aspectClass: "unknown",
    });
    fc.assert(
      fc.property(dimension, dimension, (naturalWidth, naturalHeight) => {
        const frame = computeSingleImageFrameLayout({ naturalWidth, naturalHeight });
        const fitsReservedRow =
          naturalHeight > SINGLE_IMAGE_FRAME_HEIGHT
          && SINGLE_IMAGE_FRAME_HEIGHT * (naturalWidth / naturalHeight)
            <= SINGLE_IMAGE_MAX_WIDTH;
        if (fitsReservedRow) {
          expect(frame.height).toBe(reserved.height);
        }
        // Anything else can only settle shorter, never taller.
        expect(frame.height).toBeLessThanOrEqual(reserved.height);
      }),
    );
  });

  it("classifies the shapes operators actually paste", () => {
    // iPhone portrait: the 1.6.0-prerelease.2 regression framed this
    // 1179×2556 capture in a 160×240 box with bars on both sides.
    expect(computeSingleImageFrameLayout({ naturalWidth: 1179, naturalHeight: 2556 })).toEqual({
      width: 129,
      height: 280,
      aspectClass: "normal",
      objectFit: "cover",
      cropAnchor: "center",
      intrinsicCentered: false,
    });
    expect(computeSingleImageFrameLayout({ naturalWidth: 2880, naturalHeight: 1800 })).toMatchObject({
      width: 448,
      height: 280,
      aspectClass: "normal",
    });
    expect(computeSingleImageFrameLayout({ naturalWidth: 2400, naturalHeight: 1000 })).toMatchObject({
      width: 520,
      height: 217,
      aspectClass: "wide",
    });
    expect(computeSingleImageFrameLayout({ naturalWidth: 100, naturalHeight: 9000 })).toMatchObject({
      width: 100,
      height: 280,
      aspectClass: "ultra-tall",
      cropAnchor: "top",
    });
    expect(computeSingleImageFrameLayout({ naturalWidth: 4000, naturalHeight: 120 })).toMatchObject({
      width: 520,
      height: 96,
      aspectClass: "ultra-wide",
      cropAnchor: "left",
    });
    expect(computeSingleImageFrameLayout({ naturalWidth: 32, naturalHeight: 32 })).toMatchObject({
      width: 44,
      height: 44,
      aspectClass: "small",
      intrinsicCentered: true,
    });
    expect(classifySingleImageAspect(40, 120)).toBe("small");
    // Pre-fix counterexample: drawn at 380×240 with 195px of bars.
    expect(computeSingleImageFrameLayout({ naturalWidth: 381, naturalHeight: 159 })).toMatchObject({
      width: 381,
      height: 159,
      aspectClass: "small",
      intrinsicCentered: true,
    });
  });
});

describe("bounded metadata LRU cache model", () => {
  type CacheOp =
    | { kind: "set"; key: string; value: TranscriptImageMetadata }
    | { kind: "get"; key: string }
    | { kind: "delete"; key: string }
    | { kind: "clear" };

  it("matches an independent LRU oracle and never exceeds its capacity", () => {
    const keyArb = fc.constantFrom(
      "img:0", "img:1", "img:2", "img:3", "img:4", "img:5",
      "img:6", "img:7", "img:8", "img:9", "img:10", "img:11",
    );
    const valueArb = fc.record({
      naturalWidth: fc.integer({ min: 1, max: 4000 }),
      naturalHeight: fc.integer({ min: 1, max: 9000 }),
      hasAlpha: fc.boolean(),
    });
    const opArb: fc.Arbitrary<CacheOp> = fc.oneof(
      fc.record({ kind: fc.constant("set" as const), key: keyArb, value: valueArb }),
      fc.record({ kind: fc.constant("get" as const), key: keyArb }),
      fc.record({ kind: fc.constant("delete" as const), key: keyArb }),
      fc.constant({ kind: "clear" as const }),
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 6 }),
        fc.array(opArb, { minLength: 1, maxLength: 40, size: "max" }),
        (capacity, ops) => {
          const cache = new TranscriptImageMetadataCache(capacity);
          // Simple reference oracle: array ordered oldest -> newest.
          const oracle: Array<{ key: string; value: TranscriptImageMetadata }> = [];

          for (const op of ops) {
            if (op.kind === "set") {
              cache.set(op.key, op.value);
              const existingIndex = oracle.findIndex((entry) => entry.key === op.key);
              if (existingIndex >= 0) oracle.splice(existingIndex, 1);
              oracle.push({ key: op.key, value: op.value });
              while (oracle.length > capacity) oracle.shift();
            } else if (op.kind === "get") {
              const actual = cache.get(op.key);
              const existingIndex = oracle.findIndex((entry) => entry.key === op.key);
              const expected = existingIndex >= 0 ? oracle.splice(existingIndex, 1)[0]!.value : undefined;
              if (expected !== undefined) oracle.push({ key: op.key, value: expected });
              expect(actual).toEqual(expected);
            } else if (op.kind === "delete") {
              const actual = cache.delete(op.key);
              const existingIndex = oracle.findIndex((entry) => entry.key === op.key);
              const expected = existingIndex >= 0;
              if (existingIndex >= 0) oracle.splice(existingIndex, 1);
              expect(actual).toBe(expected);
            } else {
              cache.clear();
              oracle.length = 0;
            }

            expect(cache.size).toBe(oracle.length);
            expect(cache.size).toBeLessThanOrEqual(capacity);
            for (const entry of oracle) {
              expect(cache.peek(entry.key)).toEqual(entry.value);
            }
          }
        },
      ),
    );
  });

  it("caps the default cache at 256 entries and evicts least-recently-used keys", () => {
    const cache = new TranscriptImageMetadataCache();
    expect(cache.capacity).toBe(TRANSCRIPT_IMAGE_METADATA_CACHE_CAPACITY);
    for (let index = 0; index < 300; index += 1) {
      cache.set(`pwragent-image://file/img-${index}.png`, {
        naturalWidth: 100 + index,
        naturalHeight: 100,
        hasAlpha: index % 2 === 0,
      });
    }
    expect(cache.size).toBe(256);
    expect(cache.peek("pwragent-image://file/img-0.png")).toBeUndefined();
    expect(cache.peek("pwragent-image://file/img-43.png")).toBeUndefined();
    expect(cache.peek("pwragent-image://file/img-44.png")).toBeDefined();
    expect(cache.peek("pwragent-image://file/img-299.png")).toBeDefined();
  });
});

describe("pure-renderer alpha probe", () => {
  it("fast-skips non-alpha formats and never skips alpha-capable formats", () => {
    for (const opaqueSrc of [
      "data:image/jpeg;base64,AAAA",
      "data:image/jpg;base64,AAAA",
      "data:image/bmp;base64,AAAA",
      "https://example.test/photo.JPG?w=400#hash",
      "pwragent-image://file/" + encodeURIComponent("file:///tmp/capture.jpeg"),
      "pwragent-image://federation/peer-1/" + encodeURIComponent("file:///tmp/bitmap.bmp"),
    ]) {
      expect(shouldSkipAlphaProbe(opaqueSrc), opaqueSrc).toBe(true);
    }

    for (const alphaCapableSrc of [
      "data:image/png;base64,AAAA",
      "data:image/webp;base64,AAAA",
      "data:image/gif;base64,AAAA",
      "data:image/svg+xml,<svg/>",
      "blob:http://localhost/1234",
      "pwragent-image://file/" + encodeURIComponent("file:///tmp/logo.png"),
      "pwragent-image://file/" + encodeURIComponent("file:///tmp/anim.webp"),
      "https://example.test/icon.avif",
      "https://example.test/dynamic-image",
    ]) {
      expect(shouldSkipAlphaProbe(alphaCapableSrc), alphaCapableSrc).toBe(false);
    }
  });

  it("gives identical shouldSkipAlphaProbe results for raw file URLs, local protocol URLs, and double-wrapped federated URLs", () => {
    fc.assert(
      fc.property(
        fc.record({
          prefix: fc.constantFrom("file:///tmp/", "file:///C:/Users/pat/"),
          name: fc.constantFrom("photo", "icon-1", "shot (v2)", "diagram"),
          ext: fc.constantFrom(".png", ".webp", ".gif", ".svg", ".jpg", ".jpeg", ".bmp", ".JPG"),
          query: fc.constantFrom("", "?v=1", "?alt=thumb.png", "?alt=thumb.jpg"),
          hash: fc.constantFrom("", "#top", "#preview.jpg", "#preview.png"),
          peerId: fc.constantFrom("peer-1", "owner_one"),
        }),
        ({ prefix, name, ext, query, hash, peerId }) => {
          const rawFileUrl = `${prefix}${encodeURIComponent(name)}${ext}${query}${hash}`;
          const localUrl = `pwragent-image://file/${encodeURIComponent(rawFileUrl)}`;
          const federatedUrl = `pwragent-image://federation/${encodeURIComponent(peerId)}/${encodeURIComponent(localUrl)}`;
          const expected = shouldSkipAlphaProbe(rawFileUrl);
          expect(shouldSkipAlphaProbe(localUrl)).toBe(expected);
          expect(shouldSkipAlphaProbe(federatedUrl)).toBe(expected);
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 60) },
    );
  });

  // Shrunk counterexamples pinned from model-based bug hunt.
  it("pinned: unwraps double-wrapped federated URLs with query or hash suffixes before checking opaque extensions", () => {
    const pngWithJpgHash = "file:///tmp/photo.png#preview.jpg";
    const jpgWithQuery = "file:///tmp/photo.jpg?v=1";
    const wrapFederated = (raw: string) =>
      `pwragent-image://federation/peer-1/${encodeURIComponent(`pwragent-image://file/${encodeURIComponent(raw)}`)}`;

    expect(shouldSkipAlphaProbe(wrapFederated(pngWithJpgHash))).toBe(false);
    expect(shouldSkipAlphaProbe(wrapFederated(jpgWithQuery))).toBe(true);
  });

  it("keeps downsampled probe dimensions bounded within [1, 64] for any positive image size", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 20_000 }),
        fc.integer({ min: 1, max: 20_000 }),
        (width, height) => {
          const probe = computeAlphaProbeDimensions(width, height, ALPHA_PROBE_MAX_DIMENSION);
          expect(probe.width).toBeGreaterThanOrEqual(1);
          expect(probe.width).toBeLessThanOrEqual(ALPHA_PROBE_MAX_DIMENSION);
          expect(probe.height).toBeGreaterThanOrEqual(1);
          expect(probe.height).toBeLessThanOrEqual(ALPHA_PROBE_MAX_DIMENSION);
        },
      ),
    );
  });

  it("detects alpha if and only if at least one pixel has alpha < 255", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(
            fc.integer({ min: 0, max: 255 }),
            fc.integer({ min: 0, max: 255 }),
            fc.integer({ min: 0, max: 255 }),
            fc.integer({ min: 0, max: 255 }),
          ),
          { minLength: 1, maxLength: 64 },
        ),
        (pixels) => {
          const buffer = new Uint8ClampedArray(pixels.length * 4);
          pixels.forEach(([r, g, b, a], index) => {
            buffer[index * 4] = r;
            buffer[index * 4 + 1] = g;
            buffer[index * 4 + 2] = b;
            buffer[index * 4 + 3] = a;
          });
          const expected = pixels.some(([, , , a]) => a < 255);
          expect(scanImageDataForAlpha(buffer)).toBe(expected);
        },
      ),
    );
  });

  it("distinguishes opaque RGBA, transparent PNG, skipped JPEG, and tainted canvas fallback", () => {
    const fakeSource = {} as CanvasImageSource;
    const makeCanvas = (pixels: number[] | Error): ProbeCanvasElement => ({
      width: 0,
      height: 0,
      getContext: () => ({
        clearRect: vi.fn(),
        drawImage: vi.fn(),
        getImageData: () => {
          if (pixels instanceof Error) {
            throw pixels;
          }
          return { data: new Uint8ClampedArray(pixels) };
        },
      }),
    });

    // Opaque macOS RGBA screenshot -> hasAlpha: false
    expect(
      probeImageSourceAlpha(
        fakeSource,
        1440,
        900,
        "pwragent-image://file/screenshot.png",
        () => makeCanvas([12, 34, 56, 255, 78, 90, 12, 255]),
      ),
    ).toEqual({ status: "probed", hasAlpha: false });

    // Transparent PNG -> hasAlpha: true
    expect(
      probeImageSourceAlpha(
        fakeSource,
        256,
        256,
        "pwragent-image://file/logo.png",
        () => makeCanvas([12, 34, 56, 255, 78, 90, 12, 0]),
      ),
    ).toEqual({ status: "probed", hasAlpha: true });

    // JPEG fast-skip -> never allocates canvas
    const createCanvasSpy = vi.fn(() => makeCanvas([0, 0, 0, 0]));
    expect(
      probeImageSourceAlpha(fakeSource, 1200, 800, "https://example.test/photo.jpg", createCanvasSpy),
    ).toEqual({ status: "skipped", hasAlpha: false });
    expect(createCanvasSpy).not.toHaveBeenCalled();

    // Tainted canvas -> fails safely to false without throwing
    const securityError = new DOMException("Tainted canvas", "SecurityError");
    expect(
      probeImageSourceAlpha(
        fakeSource,
        640,
        480,
        "https://remote.example/cross-origin.png",
        () => makeCanvas(securityError),
      ),
    ).toEqual({ status: "tainted", hasAlpha: false });
  });

  it("never skips uppercase DATA: or BLOB: schemes even when parameters or paths end with .jpg/.bmp", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("DATA:", "Data:", "dAtA:"),
        fc.constantFrom("image/png", "image/webp", "image/gif", "image/svg+xml"),
        fc.constantFrom("", ";name=photo.jpg", ";filename=clip.bmp"),
        (scheme, mime, param) => {
          expect(shouldSkipAlphaProbe(`${scheme}${mime}${param};base64,AAAA`)).toBe(false);
        },
      ),
    );
    expect(shouldSkipAlphaProbe("BLOB:https://example.test/photo.jpg")).toBe(false);
  });
});

describe("coalesced async alpha probe coordinator model", () => {
  type ProbeOp =
    | { kind: "mount"; tileId: number; srcIndex: number }
    | { kind: "unmount"; tileId: number }
    | { kind: "resolve"; srcIndex: number }
    | { kind: "reject"; srcIndex: number }
    | { kind: "evict" };

  type PendingDeferred = {
    signal: AbortSignal;
    resolve: (hasAlpha: boolean) => void;
    reject: (error: Error) => void;
  };

  async function flushMicrotasks(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }

  async function replayCoordinator(params: {
    capacity: number;
    truthAlpha: boolean[];
    ops: ProbeOp[];
  }): Promise<{ probeStartsBySrc: number[] }> {
    const cache = new TranscriptImageMetadataCache(params.capacity);
    const coordinator = new AsyncAlphaProbeCoordinator(cache);
    const srcs = params.truthAlpha.map((_, index) => `pwragent-image://file/img-${index}.png`);
    const probeStartsBySrc = params.truthAlpha.map(() => 0);
    const pendingBySrc = new Map<string, PendingDeferred[]>();
    const activeTiles = new Map<
      number,
      { src: string; srcIndex: number; unsubscribe?: () => void; reported?: TranscriptImageMetadata }
    >();

    const runProbe = (src: string, signal: AbortSignal): Promise<boolean> => {
      const srcIndex = srcs.indexOf(src);
      probeStartsBySrc[srcIndex] += 1;
      return new Promise<boolean>((resolve, reject) => {
        const list = pendingBySrc.get(src) ?? [];
        list.push({ signal, resolve, reject });
        pendingBySrc.set(src, list);
      });
    };

    const mountTile = (tileId: number, srcIndex: number) => {
      const existing = activeTiles.get(tileId);
      if (existing) {
        existing.unsubscribe?.();
        activeTiles.delete(tileId);
      }
      const src = srcs[srcIndex]!;
      const width = 100 + srcIndex * 10;
      const height = 100;
      const cached = cache.get(src);
      const tileState: {
        src: string;
        srcIndex: number;
        unsubscribe?: () => void;
        reported?: TranscriptImageMetadata;
      } = { src, srcIndex };
      activeTiles.set(tileId, tileState);

      if (cached && cached.naturalWidth === width && cached.naturalHeight === height) {
        tileState.reported = cached;
        if (!cached.alphaPending) {
          return;
        }
      } else {
        const initial: TranscriptImageMetadata = {
          naturalWidth: width,
          naturalHeight: height,
          hasAlpha: false,
          alphaPending: true,
        };
        cache.set(src, initial);
        tileState.reported = initial;
      }

      const startsBefore = probeStartsBySrc[srcIndex]!;
      const hadLivePending = (pendingBySrc.get(src) ?? []).some((item) => !item.signal.aborted);
      tileState.unsubscribe = coordinator.subscribe({
        src,
        naturalWidth: width,
        naturalHeight: height,
        runProbe,
        onResolved: (metadata) => {
          // Detached tiles must never receive late updates.
          expect(activeTiles.get(tileId)).toBe(tileState);
          tileState.reported = metadata;
        },
      });
      if (hadLivePending) {
        // Coalescing invariant: joining an active probe starts 0 extra IPC calls.
        expect(probeStartsBySrc[srcIndex]).toBe(startsBefore);
      }
    };

    for (const op of params.ops) {
      if (op.kind === "mount") {
        mountTile(op.tileId, op.srcIndex);
      } else if (op.kind === "unmount") {
        const existing = activeTiles.get(op.tileId);
        if (!existing) continue;
        existing.unsubscribe?.();
        activeTiles.delete(op.tileId);
      } else if (op.kind === "resolve") {
        const src = srcs[op.srcIndex]!;
        const deferred = pendingBySrc.get(src)?.shift();
        if (!deferred) continue;
        deferred.resolve(params.truthAlpha[op.srcIndex]!);
        await flushMicrotasks();
      } else if (op.kind === "reject") {
        const src = srcs[op.srcIndex]!;
        const deferred = pendingBySrc.get(src)?.shift();
        if (!deferred) continue;
        deferred.reject(new Error("IPC read failed"));
        await flushMicrotasks();
      } else if (op.kind === "evict") {
        for (let i = 0; i < params.capacity; i += 1) {
          cache.set(`pwragent-image://file/evict-${i}.png`, {
            naturalWidth: 10,
            naturalHeight: 10,
            hasAlpha: false,
          });
        }
      }

      const livePendingCount = Array.from(pendingBySrc.values()).filter((list) =>
        list.some((item) => !item.signal.aborted),
      ).length;
      expect(coordinator.inFlightCount).toBe(livePendingCount);
    }

    // Drain any remaining live probes with ground truth and verify convergence.
    for (const [src, list] of pendingBySrc.entries()) {
      const srcIndex = srcs.indexOf(src);
      while (list.length > 0) {
        const deferred = list.shift()!;
        deferred.resolve(params.truthAlpha[srcIndex]!);
      }
    }
    await flushMicrotasks();
    expect(coordinator.inFlightCount).toBe(0);

    // Every currently mounted tile whose probe succeeded (or was not rejected) must
    // have settled with alphaPending !== true, and any resolved cache entry must
    // never be left pending.
    for (const tile of activeTiles.values()) {
      const cached = cache.peek(tile.src);
      if (cached && cached.alphaPending === false) {
        expect(tile.reported?.alphaPending).not.toBe(true);
      }
    }

    return { probeStartsBySrc };
  }

  it("retries instead of poisoning the cache when the sole subscriber unmounts before resolution", async () => {
    const result = await replayCoordinator({
      capacity: 4,
      truthAlpha: [true],
      ops: [
        { kind: "mount", tileId: 1, srcIndex: 0 },
        { kind: "unmount", tileId: 1 },
        { kind: "resolve", srcIndex: 0 }, // late resolution of aborted probe
        { kind: "mount", tileId: 2, srcIndex: 0 },
        { kind: "resolve", srcIndex: 0 },
      ],
    });
    expect(result.probeStartsBySrc).toEqual([2]);
  });

  it("coalesces concurrent subscribers to 1 IPC and keeps the probe alive if only one detaches", async () => {
    const cache = new TranscriptImageMetadataCache(4);
    const coordinator = new AsyncAlphaProbeCoordinator(cache);
    const src = "pwragent-image://file/shared.png";
    let starts = 0;
    let resolveProbe!: (hasAlpha: boolean) => void;
    let observedSignal!: AbortSignal;
    const runProbe = (_s: string, signal: AbortSignal) => {
      starts += 1;
      observedSignal = signal;
      return new Promise<boolean>((resolve) => {
        resolveProbe = resolve;
      });
    };

    cache.set(src, { naturalWidth: 200, naturalHeight: 200, hasAlpha: false, alphaPending: true });
    const received1: TranscriptImageMetadata[] = [];
    const received2: TranscriptImageMetadata[] = [];
    const unsub1 = coordinator.subscribe({
      src,
      naturalWidth: 200,
      naturalHeight: 200,
      runProbe,
      onResolved: (m) => received1.push(m),
    });
    const unsub2 = coordinator.subscribe({
      src,
      naturalWidth: 200,
      naturalHeight: 200,
      runProbe,
      onResolved: (m) => received2.push(m),
    });
    expect(starts).toBe(1);

    // Tile 1 unmounts while Tile 2 is still watching: must NOT abort.
    unsub1();
    expect(observedSignal.aborted).toBe(false);

    resolveProbe(true);
    await flushMicrotasks();

    expect(received1).toEqual([]);
    expect(received2).toEqual([
      {
        naturalWidth: 200,
        naturalHeight: 200,
        hasAlpha: true,
        alphaPending: false,
        alphaUnverified: false,
      },
    ]);
    expect(cache.peek(src)).toEqual({
      naturalWidth: 200,
      naturalHeight: 200,
      hasAlpha: true,
      alphaPending: false,
      alphaUnverified: false,
    });
    unsub2();
  });

  // Shrunk MBT counterexample: non-abort rejection must settle both cache and
  // active subscribers to `{ hasAlpha: false, alphaPending: false }`.
  it("settles active subscribers and cache when an async probe rejects without abort", async () => {
    await replayCoordinator({
      capacity: 1,
      truthAlpha: [false, false, false],
      ops: [
        { kind: "mount", tileId: 0, srcIndex: 2 },
        { kind: "reject", srcIndex: 2 },
      ],
    });
  });

  it("preserves coalescing, abort-safety, and convergence across arbitrary interleaved operations", async () => {
    const opArb: fc.Arbitrary<ProbeOp> = fc.oneof(
      fc.record({
        kind: fc.constant("mount" as const),
        tileId: fc.integer({ min: 0, max: 3 }),
        srcIndex: fc.integer({ min: 0, max: 2 }),
      }),
      fc.record({
        kind: fc.constant("unmount" as const),
        tileId: fc.integer({ min: 0, max: 3 }),
      }),
      fc.record({
        kind: fc.constant("resolve" as const),
        srcIndex: fc.integer({ min: 0, max: 2 }),
      }),
      fc.record({
        kind: fc.constant("reject" as const),
        srcIndex: fc.integer({ min: 0, max: 2 }),
      }),
      fc.constant({ kind: "evict" as const }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.tuple(fc.boolean(), fc.boolean(), fc.boolean()),
        fc.array(opArb, { minLength: 1, maxLength: 32, size: "max" }),
        async (capacity, truthAlpha, ops) => {
          await replayCoordinator({ capacity, truthAlpha, ops });
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 40) },
    );
  });
});

it("frames a preview exactly as it frames the original", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 8000 }), fc.integer({ min: 1, max: 8000 }), (width, height) => {
    const size = transcriptImagePreviewSize(width, height);
    if (!size) return;
    const original = computeSingleImageFrameLayout({ naturalWidth: width, naturalHeight: height });
    const preview = computeSingleImageFrameLayout({ naturalWidth: size.width, naturalHeight: size.height });
    // Rounding the preview's sides moves its ratio by less than a pixel or two.
    expect(Math.abs(preview.width - original.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(preview.height - original.height)).toBeLessThanOrEqual(2);
    expect(preview.objectFit).toBe(original.objectFit);
    expect(preview.cropAnchor).toBe(original.cropAnchor);
    for (const tile of [GRID_TWO_COL_TILE_SIZE, GRID_THREE_COL_TILE_SIZE]) {
      expect(isSquareTileImageIntrinsic({ naturalWidth: size.width, naturalHeight: size.height }, tile)).toBe(false);
    }
  }));
});
