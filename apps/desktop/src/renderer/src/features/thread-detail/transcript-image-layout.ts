export const TRANSCRIPT_IMAGE_METADATA_CACHE_CAPACITY = 256;
export const TRANSCRIPT_IMAGE_IO_ROOT_MARGIN = "240px 0px";

export const SINGLE_IMAGE_FRAME_HEIGHT = 240;
export const SINGLE_IMAGE_MIN_WIDTH = 160;
export const SINGLE_IMAGE_MAX_WIDTH = 380;
export const SINGLE_IMAGE_DEFAULT_ASPECT_RATIO = 3 / 2;
export const SINGLE_IMAGE_DEFAULT_WIDTH = Math.round(
  SINGLE_IMAGE_FRAME_HEIGHT * SINGLE_IMAGE_DEFAULT_ASPECT_RATIO,
);
export const SINGLE_IMAGE_ULTRA_TALL_WIDTH = 180;
export const SINGLE_IMAGE_ULTRA_TALL_RATIO_MAX = 0.45;
export const SINGLE_IMAGE_ULTRA_WIDE_RATIO_MIN = 2.4;

export const GRID_TWO_COL_TILE_SIZE = 128;
export const GRID_THREE_COL_TILE_SIZE = 112;
export const GRID_TILE_GAP = 6;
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
  | "ultra-tall"
  | "ultra-wide";

export type SingleImageFrameLayout = {
  width: number;
  height: number;
  aspectClass: SingleImageAspectClass;
  objectFit: "contain" | "cover";
  intrinsicCentered: boolean;
};

export type TranscriptImageGridMode = "empty" | "single" | "grid-2" | "grid-3";

export type TranscriptImageGridLayout = {
  mode: TranscriptImageGridMode;
  columns: number;
  tileSize: number | undefined;
  rowCount: number;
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

export function classifySingleImageAspect(
  naturalWidth: number | undefined,
  naturalHeight: number | undefined,
): SingleImageAspectClass {
  if (
    typeof naturalWidth !== "number"
    || typeof naturalHeight !== "number"
    || !Number.isFinite(naturalWidth)
    || !Number.isFinite(naturalHeight)
    || naturalWidth <= 0
    || naturalHeight <= 0
  ) {
    return "unknown";
  }

  if (
    naturalWidth <= SINGLE_IMAGE_MAX_WIDTH
    && naturalHeight <= SINGLE_IMAGE_FRAME_HEIGHT
  ) {
    return "small";
  }

  const ratio = naturalWidth / naturalHeight;
  if (ratio < SINGLE_IMAGE_ULTRA_TALL_RATIO_MAX) {
    return "ultra-tall";
  }
  if (ratio > SINGLE_IMAGE_ULTRA_WIDE_RATIO_MIN) {
    return "ultra-wide";
  }
  return "normal";
}

export function computeSingleImageFrameLayout(
  metadata?: Pick<TranscriptImageMetadata, "naturalWidth" | "naturalHeight">,
): SingleImageFrameLayout {
  const aspectClass = classifySingleImageAspect(
    metadata?.naturalWidth,
    metadata?.naturalHeight,
  );

  switch (aspectClass) {
    case "unknown":
      return {
        width: SINGLE_IMAGE_DEFAULT_WIDTH,
        height: SINGLE_IMAGE_FRAME_HEIGHT,
        aspectClass,
        objectFit: "contain",
        intrinsicCentered: false,
      };
    case "small":
      return {
        width: clamp(
          Math.round(metadata!.naturalWidth),
          SINGLE_IMAGE_MIN_WIDTH,
          SINGLE_IMAGE_MAX_WIDTH,
        ),
        height: SINGLE_IMAGE_FRAME_HEIGHT,
        aspectClass,
        objectFit: "contain",
        intrinsicCentered: true,
      };
    case "ultra-tall":
      return {
        width: SINGLE_IMAGE_ULTRA_TALL_WIDTH,
        height: SINGLE_IMAGE_FRAME_HEIGHT,
        aspectClass,
        objectFit: "cover",
        intrinsicCentered: false,
      };
    case "ultra-wide":
      return {
        width: SINGLE_IMAGE_MAX_WIDTH,
        height: SINGLE_IMAGE_FRAME_HEIGHT,
        aspectClass,
        objectFit: "cover",
        intrinsicCentered: false,
      };
    case "normal": {
      const ratio = metadata!.naturalWidth / metadata!.naturalHeight;
      return {
        width: clamp(
          Math.round(SINGLE_IMAGE_FRAME_HEIGHT * ratio),
          SINGLE_IMAGE_MIN_WIDTH,
          SINGLE_IMAGE_MAX_WIDTH,
        ),
        height: SINGLE_IMAGE_FRAME_HEIGHT,
        aspectClass,
        objectFit: "contain",
        intrinsicCentered: false,
      };
    }
  }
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
      reservedHeight: SINGLE_IMAGE_FRAME_HEIGHT,
      maxWidth: SINGLE_IMAGE_MAX_WIDTH,
    };
  }

  if (normalizedCount === 2 || normalizedCount === 4) {
    const columns = 2;
    const tileSize = GRID_TWO_COL_TILE_SIZE;
    const rowCount = Math.ceil(normalizedCount / columns);
    return {
      mode: "grid-2",
      columns,
      tileSize,
      rowCount,
      reservedHeight: rowCount * tileSize + (rowCount - 1) * GRID_TILE_GAP,
      maxWidth: columns * tileSize + (columns - 1) * GRID_TILE_GAP,
    };
  }

  const columns = 3;
  const tileSize = GRID_THREE_COL_TILE_SIZE;
  const rowCount = Math.ceil(normalizedCount / columns);
  return {
    mode: "grid-3",
    columns,
    tileSize,
    rowCount,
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
  if (!src.startsWith("pwragent-image://")) {
    return src;
  }
  try {
    const parsed = new URL(src);
    const segments = parsed.pathname.replace(/^\//, "").split("/");
    if (parsed.hostname === "file" && segments.length === 1) {
      return decodeURIComponent(segments[0] ?? "");
    }
    if (parsed.hostname === "federation" && segments.length === 2) {
      return decodeURIComponent(segments[1] ?? "");
    }
  } catch {
    return src;
  }
  return src;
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
