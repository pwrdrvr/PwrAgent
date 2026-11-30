import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  ALPHA_PROBE_MAX_DIMENSION,
  GRID_THREE_COL_TILE_SIZE,
  GRID_TILE_GAP,
  GRID_TWO_COL_TILE_SIZE,
  SINGLE_IMAGE_DEFAULT_WIDTH,
  SINGLE_IMAGE_FRAME_HEIGHT,
  SINGLE_IMAGE_MAX_WIDTH,
  SINGLE_IMAGE_MIN_WIDTH,
  SINGLE_IMAGE_ULTRA_TALL_RATIO_MAX,
  SINGLE_IMAGE_ULTRA_TALL_WIDTH,
  SINGLE_IMAGE_ULTRA_WIDE_RATIO_MIN,
  TRANSCRIPT_IMAGE_METADATA_CACHE_CAPACITY,
  TranscriptImageMetadataCache,
  classifySingleImageAspect,
  computeAlphaProbeDimensions,
  computeSingleImageFrameLayout,
  computeTranscriptImageGridLayout,
  probeImageSourceAlpha,
  scanImageDataForAlpha,
  shouldSkipAlphaProbe,
  type ProbeCanvasElement,
  type TranscriptImageMetadata,
} from "../transcript-image-layout";

describe("transcript image count-based grid layout", () => {
  it("deterministically maps every positive image count to fixed vertical geometry", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 60 }), (count) => {
        const layout = computeTranscriptImageGridLayout(count);
        if (count === 1) {
          expect(layout).toEqual({
            mode: "single",
            columns: 1,
            tileSize: undefined,
            rowCount: 1,
            reservedHeight: SINGLE_IMAGE_FRAME_HEIGHT,
            maxWidth: SINGLE_IMAGE_MAX_WIDTH,
          });
          return;
        }
        if (count === 2 || count === 4) {
          const rows = Math.ceil(count / 2);
          expect(layout).toEqual({
            mode: "grid-2",
            columns: 2,
            tileSize: GRID_TWO_COL_TILE_SIZE,
            rowCount: rows,
            reservedHeight: rows * GRID_TWO_COL_TILE_SIZE + (rows - 1) * GRID_TILE_GAP,
            maxWidth: 2 * GRID_TWO_COL_TILE_SIZE + GRID_TILE_GAP,
          });
          return;
        }
        const rows = Math.ceil(count / 3);
        expect(layout).toEqual({
          mode: "grid-3",
          columns: 3,
          tileSize: GRID_THREE_COL_TILE_SIZE,
          rowCount: rows,
          reservedHeight: rows * GRID_THREE_COL_TILE_SIZE + (rows - 1) * GRID_TILE_GAP,
          maxWidth: 3 * GRID_THREE_COL_TILE_SIZE + 2 * GRID_TILE_GAP,
        });
      }),
    );
  });

  it("handles zero and negative counts as empty", () => {
    expect(computeTranscriptImageGridLayout(0).mode).toBe("empty");
    expect(computeTranscriptImageGridLayout(-3).reservedHeight).toBe(0);
  });
});

describe("single-image zero-wiggle sizing and extreme aspect classification", () => {
  it("preserves exact 0px vertical height delta before and after decode for all natural dimensions", () => {
    const preDecode = computeSingleImageFrameLayout(undefined);
    expect(preDecode.height).toBe(SINGLE_IMAGE_FRAME_HEIGHT);
    expect(preDecode.width).toBe(SINGLE_IMAGE_DEFAULT_WIDTH);

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12_000 }),
        fc.integer({ min: 1, max: 12_000 }),
        (naturalWidth, naturalHeight) => {
          const postDecode = computeSingleImageFrameLayout({
            naturalWidth,
            naturalHeight,
          });
          expect(postDecode.height).toBe(preDecode.height);
          expect(postDecode.width).toBeGreaterThanOrEqual(SINGLE_IMAGE_MIN_WIDTH);
          expect(postDecode.width).toBeLessThanOrEqual(SINGLE_IMAGE_MAX_WIDTH);

          const isSmall =
            naturalWidth <= SINGLE_IMAGE_MAX_WIDTH
            && naturalHeight <= SINGLE_IMAGE_FRAME_HEIGHT;
          const ratio = naturalWidth / naturalHeight;

          if (isSmall) {
            expect(postDecode.aspectClass).toBe("small");
            expect(postDecode.intrinsicCentered).toBe(true);
            expect(postDecode.objectFit).toBe("contain");
          } else if (ratio < SINGLE_IMAGE_ULTRA_TALL_RATIO_MAX) {
            expect(postDecode.aspectClass).toBe("ultra-tall");
            expect(postDecode.width).toBe(SINGLE_IMAGE_ULTRA_TALL_WIDTH);
            expect(postDecode.objectFit).toBe("cover");
          } else if (ratio > SINGLE_IMAGE_ULTRA_WIDE_RATIO_MIN) {
            expect(postDecode.aspectClass).toBe("ultra-wide");
            expect(postDecode.width).toBe(SINGLE_IMAGE_MAX_WIDTH);
            expect(postDecode.objectFit).toBe("cover");
          } else {
            expect(postDecode.aspectClass).toBe("normal");
            expect(postDecode.objectFit).toBe("contain");
            expect(postDecode.intrinsicCentered).toBe(false);
          }
        },
      ),
    );
  });

  it("classifies canonical extreme-aspect and small examples accurately", () => {
    expect(computeSingleImageFrameLayout({ naturalWidth: 100, naturalHeight: 9000 })).toEqual({
      width: 180,
      height: 240,
      aspectClass: "ultra-tall",
      objectFit: "cover",
      intrinsicCentered: false,
    });
    expect(computeSingleImageFrameLayout({ naturalWidth: 4000, naturalHeight: 120 })).toEqual({
      width: 380,
      height: 240,
      aspectClass: "ultra-wide",
      objectFit: "cover",
      intrinsicCentered: false,
    });
    expect(computeSingleImageFrameLayout({ naturalWidth: 1200, naturalHeight: 800 })).toEqual({
      width: 360,
      height: 240,
      aspectClass: "normal",
      objectFit: "contain",
      intrinsicCentered: false,
    });
    expect(computeSingleImageFrameLayout({ naturalWidth: 80, naturalHeight: 40 })).toEqual({
      width: 160,
      height: 240,
      aspectClass: "small",
      objectFit: "contain",
      intrinsicCentered: true,
    });
    // Small portrait fits completely inside 380×240 without cropping.
    expect(classifySingleImageAspect(40, 120)).toBe("small");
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
});
