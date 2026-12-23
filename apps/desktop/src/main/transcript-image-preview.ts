import { createHash } from "node:crypto";
import { transcriptImagePreviewSize } from "../shared/transcript-image-preview";
import { readImageDimensions, readJpegOrientation, type ImageByteSource } from "./image-dimensions";
import { imageCodec, type HostImage } from "./owner-host";

/** Below this the original costs about as much as a preview would. */
const PREVIEW_MIN_SOURCE_BYTES = 128 * 1024;
/** Decoding runs on the owner's main thread, so its cost has to be bounded. */
const PREVIEW_MAX_SOURCE_PIXELS = 40_000_000;
/** A preview must save at least this share, or the original is sent. */
const PREVIEW_MAX_SIZE_RATIO = 0.75;
const PREVIEW_JPEG_QUALITY = 90;
/** Far more chunks than a real file has before its pixels. */
const MAX_PNG_HEADER_CHUNKS = 1024;
const PREVIEW_CACHE_MAX_ENTRIES = 256;
const PREVIEW_CACHE_MAX_BYTES = 16 * 1024 * 1024;

type EncodedImage = { bytes: Buffer; mimeType: string };

type PreviewSize = { width: number; height: number };

/**
 * Encodes previews for every viewer of this owner. Decoding blocks the main
 * thread, so an image is decoded once however many viewers ask for it, and
 * one at a time with a turn of the event loop between images. The result is
 * kept by content, including that an image is not worth a preview.
 */
export function createTranscriptImagePreviewEncoder(options: {
  createImage?: (bytes: Buffer) => Promise<HostImage>;
} = {}): (source: EncodedImage) => Promise<EncodedImage | undefined> {
  const createImage = options.createImage ?? ((bytes: Buffer) => imageCodec.createFromBuffer(bytes));
  const cache = new Map<string, Promise<EncodedImage | undefined>>();
  const sizes = new Map<string, number>();
  let cachedBytes = 0;
  let queue: Promise<unknown> = Promise.resolve();

  const evict = (): void => {
    for (const key of cache.keys()) {
      if (cache.size <= PREVIEW_CACHE_MAX_ENTRIES && cachedBytes <= PREVIEW_CACHE_MAX_BYTES) return;
      // Still encoding: dropping it would let a second caller decode it again.
      if (!sizes.has(key)) continue;
      cachedBytes -= sizes.get(key)!;
      sizes.delete(key);
      cache.delete(key);
    }
  };

  return async (source) => {
    const plan = await planPreview(source);
    if (!plan) return undefined;
    const key = createHash("sha256").update(source.mimeType).update(source.bytes).digest("base64url");
    const known = cache.get(key);
    if (known) {
      cache.delete(key);
      cache.set(key, known);
      return await known;
    }
    const encoded = queue.then(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return await encodePreview(source, plan, createImage);
    });
    queue = encoded;
    cache.set(key, encoded);
    const preview = await encoded;
    sizes.set(key, preview?.bytes.byteLength ?? 0);
    cachedBytes += preview?.bytes.byteLength ?? 0;
    evict();
    return preview;
  };
}

/**
 * A copy of a PNG or JPEG scaled for the transcript's inline frame. Returns
 * undefined whenever the original has to be sent instead: a small image, one
 * a still would misrepresent (an animation, an EXIF-rotated photo), a format
 * the host codec does not read, or one that does not get smaller.
 */
export const encodeTranscriptImagePreview = createTranscriptImagePreviewEncoder();

/** Decides from the headers alone, before anything is hashed or decoded. */
async function planPreview(
  { bytes, mimeType }: EncodedImage,
): Promise<{ original: PreviewSize; preview: PreviewSize } | undefined> {
  if (bytes.byteLength < PREVIEW_MIN_SOURCE_BYTES) return undefined;
  const read: ImageByteSource = async (offset, length) => bytes.subarray(offset, offset + length);
  if (mimeType === "image/png") {
    if (isAnimatedPng(bytes)) return undefined;
  } else if (mimeType !== "image/jpeg" || await readJpegOrientation(read) !== 1) {
    return undefined;
  }
  const original = await readImageDimensions(read);
  if (!original || original.width * original.height > PREVIEW_MAX_SOURCE_PIXELS) return undefined;
  const preview = transcriptImagePreviewSize(original.width, original.height);
  return preview ? { original, preview } : undefined;
}

async function encodePreview(
  { bytes, mimeType }: EncodedImage,
  { original, preview: size }: { original: PreviewSize; preview: PreviewSize },
  createImage: (bytes: Buffer) => Promise<HostImage>,
): Promise<EncodedImage | undefined> {
  try {
    const decoded = await createImage(bytes);
    const decodedSize = decoded.getSize();
    if (
      decoded.isEmpty()
      || decodedSize.width !== original.width
      || decodedSize.height !== original.height
    ) {
      return undefined;
    }
    const scaled = decoded.resize({ ...size, quality: "best" });
    if (scaled.isEmpty()) return undefined;
    const preview = mimeType === "image/jpeg" || isOpaque(scaled.toBitmap())
      ? { bytes: scaled.toJPEG(PREVIEW_JPEG_QUALITY), mimeType: "image/jpeg" }
      : { bytes: scaled.toPNG(), mimeType: "image/png" };
    return preview.bytes.byteLength > 0
      && preview.bytes.byteLength <= bytes.byteLength * PREVIEW_MAX_SIZE_RATIO
      ? preview
      : undefined;
  } catch {
    // The original is still valid, and it is what the caller falls back to.
    return undefined;
  }
}

/** Four bytes a pixel with alpha last, in either host codec's channel order. */
function isOpaque(bitmap: Buffer): boolean {
  if (bitmap.byteLength === 0) return false;
  for (let index = 3; index < bitmap.byteLength; index += 4) {
    if (bitmap[index] !== 255) return false;
  }
  return true;
}

/** An animated PNG declares `acTL` before its first `IDAT`. */
function isAnimatedPng(bytes: Buffer): boolean {
  let offset = 8;
  for (let chunk = 0; chunk < MAX_PNG_HEADER_CHUNKS && offset + 8 <= bytes.byteLength; chunk += 1) {
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (type === "acTL") return true;
    if (type === "IDAT") return false;
    offset += 12 + bytes.readUInt32BE(offset);
  }
  return false;
}
