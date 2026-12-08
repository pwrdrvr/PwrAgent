export const TRANSCRIPT_IMAGE_METADATA_CACHE_CAPACITY = 256;
export const TRANSCRIPT_IMAGE_IO_ROOT_MARGIN = "240px 0px";

// A single image sits in a row of fixed height whose width follows the
// image's own aspect ratio, so the frame always hugs the pixels: no letterbox
// or pillarbox bars. Before the first decode the row reserves this height at
// the default aspect; portrait, landscape up to the width cap, and ultra-tall
// images decode into that same height, so they never move the transcript.
export const SINGLE_IMAGE_FRAME_HEIGHT = 280;
export const SINGLE_IMAGE_MAX_WIDTH = 520;
export const SINGLE_IMAGE_DEFAULT_ASPECT_RATIO = 3 / 2;
export const SINGLE_IMAGE_DEFAULT_WIDTH = Math.round(
  SINGLE_IMAGE_FRAME_HEIGHT * SINGLE_IMAGE_DEFAULT_ASPECT_RATIO,
);
/** WCAG 2.5.8 pointer target floor for any image button. */
export const IMAGE_MIN_TARGET_SIZE = 44;
/** Below this fitted width a tall image is a strip: crop from its top. */
export const SINGLE_IMAGE_ULTRA_TALL_MIN_FIT_WIDTH = 72;
export const SINGLE_IMAGE_ULTRA_TALL_WIDTH = 160;
export const SINGLE_IMAGE_ULTRA_TALL_RATIO_MAX =
  SINGLE_IMAGE_ULTRA_TALL_MIN_FIT_WIDTH / SINGLE_IMAGE_FRAME_HEIGHT;
/** Below this fitted height a wide image is a strip: crop from its left. */
export const SINGLE_IMAGE_ULTRA_WIDE_MIN_FIT_HEIGHT = 64;
export const SINGLE_IMAGE_ULTRA_WIDE_MAX_HEIGHT = 96;
export const SINGLE_IMAGE_ULTRA_WIDE_RATIO_MIN =
  SINGLE_IMAGE_MAX_WIDTH / SINGLE_IMAGE_ULTRA_WIDE_MIN_FIT_HEIGHT;

// Two and four images share a 2-column mosaic; three and five or more share a
// 3-column one. Rows have a fixed height, and a short last row stretches its
// tiles across the full width so every gallery is a clean rectangle.
export const GRID_TWO_COL_TILE_SIZE = 180;
export const GRID_THREE_COL_TILE_SIZE = 128;
export const GRID_TILE_GAP = 4;
/** Column tracks in the mosaic grid: divisible by 1, 2 and 3 tiles a row. */
export const GRID_TRACK_COUNT = 6;
export const WORK_PHASE_STRIP_TILE_SIZE = 120;

export const ALPHA_PROBE_MAX_DIMENSION = 64;

export type TranscriptImageMetadata = {
  naturalWidth: number;
  naturalHeight: number;
  hasAlpha: boolean;
  /** True when synchronous canvas probe was tainted and async blob alpha probe has not yet resolved. */
  alphaPending?: boolean;
  /** True when pixel alpha could not be read (tainted canvas without fallback or failed async probe). */
  alphaUnverified?: boolean;
};

export type SingleImageAspectClass =
  | "unknown"
  | "small"
  | "normal"
  | "wide"
  | "ultra-tall"
  | "ultra-wide";

export type SingleImageFrameLayout = {
  width: number;
  height: number;
  aspectClass: SingleImageAspectClass;
  /**
   * `cover` fills a frame that already has the image's aspect ratio (a crop of
   * at most a rounding pixel) or, for strips, crops from `cropAnchor`.
   */
  objectFit: "contain" | "cover";
  cropAnchor: "center" | "top" | "left";
  /** The image renders at its natural size, centered in a 44px-minimum target. */
  intrinsicCentered: boolean;
};

export type TranscriptImageGridMode = "empty" | "single" | "grid-2" | "grid-3";

export type TranscriptImageGridLayout = {
  mode: TranscriptImageGridMode;
  columns: number;
  tileSize: number | undefined;
  rowCount: number;
  /** Tiles in each row, top to bottom. */
  rows: number[];
  /** Grid tracks each tile spans, in image order, out of `GRID_TRACK_COUNT`. */
  tileSpans: number[];
  reservedHeight: number;
  maxWidth: number;
};

export type AlphaProbeResult =
  | { status: "probed"; hasAlpha: boolean }
  | { status: "skipped"; hasAlpha: false }
  | { status: "tainted"; hasAlpha: false };

export type Canvas2DProbeContext = {
  clearRect: (x: number, y: number, width: number, height: number) => void;
  drawImage: (
    image: CanvasImageSource,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ) => void;
  getImageData: (
    sx: number,
    sy: number,
    sw: number,
    sh: number,
  ) => { data: Uint8ClampedArray | readonly number[] };
};

export type ProbeCanvasElement = {
  width: number;
  height: number;
  getContext: (
    contextId: "2d",
    options?: CanvasRenderingContext2DSettings,
  ) => Canvas2DProbeContext | null;
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function validDimensions(
  naturalWidth: number | undefined,
  naturalHeight: number | undefined,
): naturalWidth is number {
  return (
    typeof naturalWidth === "number"
    && typeof naturalHeight === "number"
    && Number.isFinite(naturalWidth)
    && Number.isFinite(naturalHeight)
    && naturalWidth > 0
    && naturalHeight > 0
  );
}

export function classifySingleImageAspect(
  naturalWidth: number | undefined,
  naturalHeight: number | undefined,
): SingleImageAspectClass {
  if (!validDimensions(naturalWidth, naturalHeight)) {
    return "unknown";
  }
  const height = naturalHeight as number;
  const ratio = naturalWidth / height;
  if (ratio < SINGLE_IMAGE_ULTRA_TALL_RATIO_MAX && height > SINGLE_IMAGE_FRAME_HEIGHT) {
    return "ultra-tall";
  }
  if (ratio > SINGLE_IMAGE_ULTRA_WIDE_RATIO_MIN && naturalWidth > SINGLE_IMAGE_MAX_WIDTH) {
    return "ultra-wide";
  }
  // Never upscale: an image that already fits shows at its own size.
  if (naturalWidth <= SINGLE_IMAGE_MAX_WIDTH && height <= SINGLE_IMAGE_FRAME_HEIGHT) {
    return "small";
  }
  return SINGLE_IMAGE_FRAME_HEIGHT * ratio <= SINGLE_IMAGE_MAX_WIDTH
    ? "normal"
    : "wide";
}

export function computeSingleImageFrameLayout(
  metadata?: Pick<TranscriptImageMetadata, "naturalWidth" | "naturalHeight">,
): SingleImageFrameLayout {
  const aspectClass = classifySingleImageAspect(
    metadata?.naturalWidth,
    metadata?.naturalHeight,
  );
  const naturalWidth = metadata?.naturalWidth ?? 0;
  const naturalHeight = metadata?.naturalHeight ?? 0;
  const frame = (
    width: number,
    height: number,
    overrides: Partial<SingleImageFrameLayout> = {},
  ): SingleImageFrameLayout => ({
    width,
    height,
    aspectClass,
    objectFit: "cover",
    cropAnchor: "center",
    intrinsicCentered: false,
    ...overrides,
  });

  switch (aspectClass) {
    case "unknown":
      return frame(SINGLE_IMAGE_DEFAULT_WIDTH, SINGLE_IMAGE_FRAME_HEIGHT);
    case "small":
      return frame(
        Math.max(IMAGE_MIN_TARGET_SIZE, Math.round(naturalWidth)),
        Math.max(IMAGE_MIN_TARGET_SIZE, Math.round(naturalHeight)),
        { objectFit: "contain", intrinsicCentered: true },
      );
    case "ultra-tall":
      return frame(
        clamp(
          Math.round(naturalWidth),
          IMAGE_MIN_TARGET_SIZE,
          SINGLE_IMAGE_ULTRA_TALL_WIDTH,
        ),
        SINGLE_IMAGE_FRAME_HEIGHT,
        { cropAnchor: "top" },
      );
    case "ultra-wide":
      return frame(
        SINGLE_IMAGE_MAX_WIDTH,
        clamp(
          Math.round(naturalHeight),
          IMAGE_MIN_TARGET_SIZE,
          SINGLE_IMAGE_ULTRA_WIDE_MAX_HEIGHT,
        ),
        { cropAnchor: "left" },
      );
    case "normal":
      return frame(
        Math.max(
          IMAGE_MIN_TARGET_SIZE,
          Math.round(SINGLE_IMAGE_FRAME_HEIGHT * (naturalWidth / naturalHeight)),
        ),
        SINGLE_IMAGE_FRAME_HEIGHT,
      );
    case "wide":
      return frame(
        SINGLE_IMAGE_MAX_WIDTH,
        Math.max(
          IMAGE_MIN_TARGET_SIZE,
          Math.round(SINGLE_IMAGE_MAX_WIDTH / (naturalWidth / naturalHeight)),
        ),
      );
  }
}

/**
 * Tiles per row for a gallery of `count` images: rows of three, with a
 * remainder of one folded into two rows of two so no tile sits alone.
 */
export function transcriptImageGridRows(count: number): number[] {
  if (count === 2 || count === 4) {
    return count === 2 ? [2] : [2, 2];
  }
  if (count === 3) {
    return [3];
  }
  const remainder = count % 3;
  const fullRows = remainder === 1 ? (count - 4) / 3 : Math.floor(count / 3);
  const rows = Array.from({ length: fullRows }, () => 3);
  if (remainder === 1) {
    rows.push(2, 2);
  } else if (remainder === 2) {
    rows.push(2);
  }
  return rows;
}

export function computeTranscriptImageGridLayout(
  count: number,
): TranscriptImageGridLayout {
  if (!Number.isFinite(count) || count <= 0) {
    return {
      mode: "empty",
      columns: 0,
      tileSize: undefined,
      rowCount: 0,
      rows: [],
      tileSpans: [],
      reservedHeight: 0,
      maxWidth: 0,
    };
  }

  const normalizedCount = Math.floor(count);
  if (normalizedCount === 1) {
    return {
      mode: "single",
      columns: 1,
      tileSize: undefined,
      rowCount: 1,
      rows: [1],
      tileSpans: [GRID_TRACK_COUNT],
      reservedHeight: SINGLE_IMAGE_FRAME_HEIGHT,
      maxWidth: SINGLE_IMAGE_MAX_WIDTH,
    };
  }

  const twoColumn = normalizedCount === 2 || normalizedCount === 4;
  const columns = twoColumn ? 2 : 3;
  const tileSize = twoColumn ? GRID_TWO_COL_TILE_SIZE : GRID_THREE_COL_TILE_SIZE;
  const rows = transcriptImageGridRows(normalizedCount);
  const rowCount = rows.length;
  return {
    mode: twoColumn ? "grid-2" : "grid-3",
    columns,
    tileSize,
    rowCount,
    rows,
    tileSpans: rows.flatMap((tiles) =>
      Array.from({ length: tiles }, () => GRID_TRACK_COUNT / tiles),
    ),
    reservedHeight: rowCount * tileSize + (rowCount - 1) * GRID_TILE_GAP,
    maxWidth: columns * tileSize + (columns - 1) * GRID_TILE_GAP,
  };
}

export function isSquareTileImageIntrinsic(
  metadata: Pick<TranscriptImageMetadata, "naturalWidth" | "naturalHeight"> | undefined,
  tileSize: number,
): boolean {
  if (!metadata || tileSize <= 0) {
    return false;
  }
  return (
    metadata.naturalWidth > 0
    && metadata.naturalHeight > 0
    && metadata.naturalWidth <= tileSize
    && metadata.naturalHeight <= tileSize
  );
}

export function formatImageDimensionsLabel(
  naturalWidth: number,
  naturalHeight: number,
): string {
  return `${Math.round(naturalWidth)}×${Math.round(naturalHeight)}`;
}

export class TranscriptImageMetadataCache {
  readonly capacity: number;
  private readonly entries = new Map<string, TranscriptImageMetadata>();

  constructor(capacity = TRANSCRIPT_IMAGE_METADATA_CACHE_CAPACITY) {
    this.capacity = Math.max(1, Math.floor(capacity));
  }

  get size(): number {
    return this.entries.size;
  }

  get(src: string): TranscriptImageMetadata | undefined {
    const existing = this.entries.get(src);
    if (!existing) {
      return undefined;
    }
    this.entries.delete(src);
    this.entries.set(src, existing);
    return existing;
  }

  peek(src: string): TranscriptImageMetadata | undefined {
    return this.entries.get(src);
  }

  set(src: string, metadata: TranscriptImageMetadata): void {
    if (this.entries.has(src)) {
      this.entries.delete(src);
    }
    this.entries.set(src, metadata);
    while (this.entries.size > this.capacity) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.entries.delete(oldestKey);
    }
  }

  delete(src: string): boolean {
    return this.entries.delete(src);
  }

  clear(): void {
    this.entries.clear();
  }
}

const transcriptImageMetadataCache = new TranscriptImageMetadataCache(
  TRANSCRIPT_IMAGE_METADATA_CACHE_CAPACITY,
);

export function getCachedTranscriptImageMetadata(
  src: string,
): TranscriptImageMetadata | undefined {
  return transcriptImageMetadataCache.get(src);
}

export function setCachedTranscriptImageMetadata(
  src: string,
  metadata: TranscriptImageMetadata,
): void {
  transcriptImageMetadataCache.set(src, metadata);
}

export function clearTranscriptImageMetadataCache(): void {
  transcriptImageMetadataCache.clear();
  transcriptImageAlphaProbeCoordinator.clear();
}

type AlphaProbeSubscriber = (metadata: TranscriptImageMetadata) => void;

type InFlightAlphaProbe = {
  controller: AbortController;
  naturalWidth: number;
  naturalHeight: number;
  subscribers: Set<AlphaProbeSubscriber>;
};

export type AsyncAlphaProbeRunner = (
  src: string,
  signal: AbortSignal,
) => Promise<boolean>;

/**
 * Coalesces concurrent async alpha probes for the same `src` into one in-flight
 * operation, fans out the resolved `hasAlpha` to every mounted subscriber, and
 * only aborts when the last subscriber detaches (leaving `alphaPending: true`
 * in the cache so future mounts retry rather than permanently poisoning it).
 */
export class AsyncAlphaProbeCoordinator {
  private readonly cache: TranscriptImageMetadataCache;
  private readonly inFlight = new Map<string, InFlightAlphaProbe>();

  constructor(cache: TranscriptImageMetadataCache) {
    this.cache = cache;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  subscribe(params: {
    src: string;
    naturalWidth: number;
    naturalHeight: number;
    runProbe: AsyncAlphaProbeRunner;
    onResolved: AlphaProbeSubscriber;
  }): () => void {
    const { src, naturalWidth, naturalHeight, runProbe, onResolved } = params;
    let entry = this.inFlight.get(src);
    if (!entry) {
      const controller = new AbortController();
      const created: InFlightAlphaProbe = {
        controller,
        naturalWidth,
        naturalHeight,
        subscribers: new Set<AlphaProbeSubscriber>(),
      };
      this.inFlight.set(src, created);
      entry = created;

      void runProbe(src, controller.signal)
        .then((hasAlpha) => {
          if (this.inFlight.get(src) !== created || controller.signal.aborted) {
            return;
          }
          this.inFlight.delete(src);
          const resolved: TranscriptImageMetadata = {
            naturalWidth: created.naturalWidth,
            naturalHeight: created.naturalHeight,
            hasAlpha,
            alphaPending: false,
            alphaUnverified: false,
          };
          const cached = this.cache.peek(src);
          if (
            !cached
            || (cached.naturalWidth === created.naturalWidth
              && cached.naturalHeight === created.naturalHeight)
          ) {
            this.cache.set(src, resolved);
          }
          for (const subscriber of created.subscribers) {
            subscriber(resolved);
          }
          created.subscribers.clear();
        })
        .catch(() => {
          if (this.inFlight.get(src) !== created) {
            return;
          }
          this.inFlight.delete(src);
          if (!controller.signal.aborted) {
            const settled: TranscriptImageMetadata = {
              naturalWidth: created.naturalWidth,
              naturalHeight: created.naturalHeight,
              hasAlpha: false,
              alphaPending: false,
              alphaUnverified: true,
            };
            const cached = this.cache.peek(src);
            if (
              cached
              && cached.alphaPending
              && cached.naturalWidth === created.naturalWidth
              && cached.naturalHeight === created.naturalHeight
            ) {
              this.cache.set(src, settled);
            }
            for (const subscriber of created.subscribers) {
              subscriber(settled);
            }
          }
          created.subscribers.clear();
        });
    }

    entry.subscribers.add(onResolved);
    const activeEntry = entry;
    return () => {
      activeEntry.subscribers.delete(onResolved);
      if (
        activeEntry.subscribers.size === 0
        && this.inFlight.get(src) === activeEntry
      ) {
        this.inFlight.delete(src);
        activeEntry.controller.abort();
      }
    };
  }

  clear(): void {
    for (const entry of this.inFlight.values()) {
      entry.subscribers.clear();
      entry.controller.abort();
    }
    this.inFlight.clear();
  }
}

export const transcriptImageAlphaProbeCoordinator = new AsyncAlphaProbeCoordinator(
  transcriptImageMetadataCache,
);

const OPAQUE_DATA_URL_MIME_PATTERN =
  /^data:image\/(?:jpe?g|bmp|x-ms-bmp)(?:[;,]|$)/i;
const OPAQUE_EXTENSION_PATTERN = /\.(?:jpe?g|jpe|jfif|bmp)$/i;

function unwrapProtocolImageSource(src: string): string {
  let current = src;
  // Federated URLs wrap a local `pwragent-image://file/...` URL, which itself wraps
  // the source `file://` URL. Unwrap iteratively with a small bound.
  for (let depth = 0; depth < 4 && current.startsWith("pwragent-image://"); depth += 1) {
    try {
      const parsed = new URL(current);
      const segments = parsed.pathname.replace(/^\//, "").split("/");
      let next: string | undefined;
      if (parsed.hostname === "file" && segments.length === 1) {
        next = decodeURIComponent(segments[0] ?? "");
      } else if (parsed.hostname === "federation" && segments.length === 2) {
        next = decodeURIComponent(segments[1] ?? "");
      }
      if (!next || next === current) {
        return current;
      }
      current = next;
    } catch {
      return current;
    }
  }
  return current;
}

export function shouldSkipAlphaProbe(src: string): boolean {
  const trimmed = src.trim();
  if (!trimmed) {
    return true;
  }
  if (OPAQUE_DATA_URL_MIME_PATTERN.test(trimmed)) {
    return true;
  }
  if (/^(?:data|blob):/i.test(trimmed)) {
    return false;
  }

  const candidate = unwrapProtocolImageSource(trimmed);
  let pathname = candidate;
  try {
    pathname = decodeURIComponent(new URL(candidate).pathname);
  } catch {
    const queryOrHash = candidate.search(/[?#]/);
    pathname = queryOrHash >= 0 ? candidate.slice(0, queryOrHash) : candidate;
  }

  return OPAQUE_EXTENSION_PATTERN.test(pathname);
}

export function computeAlphaProbeDimensions(
  naturalWidth: number,
  naturalHeight: number,
  maxDimension = ALPHA_PROBE_MAX_DIMENSION,
): { width: number; height: number } {
  const cap = Math.max(1, Math.floor(maxDimension));
  if (
    !Number.isFinite(naturalWidth)
    || !Number.isFinite(naturalHeight)
    || naturalWidth <= 0
    || naturalHeight <= 0
  ) {
    return { width: 1, height: 1 };
  }

  const scale = Math.min(1, cap / Math.max(naturalWidth, naturalHeight));
  return {
    width: Math.max(1, Math.min(cap, Math.round(naturalWidth * scale))),
    height: Math.max(1, Math.min(cap, Math.round(naturalHeight * scale))),
  };
}

export function scanImageDataForAlpha(
  data: Uint8ClampedArray | readonly number[],
): boolean {
  for (let index = 3; index < data.length; index += 4) {
    if ((data[index] ?? 255) < 255) {
      return true;
    }
  }
  return false;
}

function defaultCreateProbeCanvas(): ProbeCanvasElement | null {
  if (typeof document === "undefined") {
    return null;
  }
  return document.createElement("canvas");
}

export function probeImageSourceAlpha(
  source: CanvasImageSource,
  naturalWidth: number,
  naturalHeight: number,
  src: string,
  createCanvas: () => ProbeCanvasElement | null = defaultCreateProbeCanvas,
): AlphaProbeResult {
  if (shouldSkipAlphaProbe(src)) {
    return { status: "skipped", hasAlpha: false };
  }
  if (
    !Number.isFinite(naturalWidth)
    || !Number.isFinite(naturalHeight)
    || naturalWidth <= 0
    || naturalHeight <= 0
  ) {
    return { status: "probed", hasAlpha: false };
  }

  let canvas: ProbeCanvasElement | null = null;
  try {
    canvas = createCanvas();
    if (!canvas) {
      return { status: "probed", hasAlpha: false };
    }
    const { width, height } = computeAlphaProbeDimensions(
      naturalWidth,
      naturalHeight,
      ALPHA_PROBE_MAX_DIMENSION,
    );
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) {
      return { status: "probed", hasAlpha: false };
    }
    context.clearRect(0, 0, width, height);
    context.drawImage(source, 0, 0, width, height);
    const imageData = context.getImageData(0, 0, width, height);
    return {
      status: "probed",
      hasAlpha: scanImageDataForAlpha(imageData.data),
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "SecurityError") {
      return { status: "tainted", hasAlpha: false };
    }
    if (
      typeof error === "object"
      && error !== null
      && "name" in error
      && (error as { name?: unknown }).name === "SecurityError"
    ) {
      return { status: "tainted", hasAlpha: false };
    }
    return { status: "tainted", hasAlpha: false };
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

export function probeImageElementAlpha(
  image: HTMLImageElement,
  src: string,
  createCanvas: () => ProbeCanvasElement | null = defaultCreateProbeCanvas,
): AlphaProbeResult {
  return probeImageSourceAlpha(
    image,
    image.naturalWidth,
    image.naturalHeight,
    src,
    createCanvas,
  );
}

export async function probeImageBlobAlpha(
  blob: Blob,
  src: string,
  createCanvas: () => ProbeCanvasElement | null = defaultCreateProbeCanvas,
): Promise<boolean> {
  if (
    shouldSkipAlphaProbe(src)
    || OPAQUE_DATA_URL_MIME_PATTERN.test(`data:${blob.type},`)
  ) {
    return false;
  }

  if (
    blob.type !== "image/svg+xml"
    && typeof createImageBitmap === "function"
  ) {
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await createImageBitmap(blob);
      const result = probeImageSourceAlpha(
        bitmap,
        bitmap.width,
        bitmap.height,
        src,
        createCanvas,
      );
      return result.hasAlpha;
    } catch {
      // Fall through to object URL + Image decode below.
    } finally {
      bitmap?.close();
    }
  }

  if (
    typeof URL.createObjectURL !== "function"
    || typeof Image === "undefined"
  ) {
    return false;
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = objectUrl;
    if (typeof image.decode === "function") {
      await image.decode();
    } else {
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error("Image decode failed"));
      });
    }
    return probeImageElementAlpha(image, src, createCanvas).hasAlpha;
  } catch {
    return false;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
