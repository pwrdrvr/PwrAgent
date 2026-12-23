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

type EncodedImage = { bytes: Buffer; mimeType: string };

/**
 * A copy of a PNG or JPEG scaled for the transcript's inline frame. Returns
 * undefined whenever the original has to be sent instead: a small image, one
 * a still would misrepresent (an animation, an EXIF-rotated photo), a format
 * the host codec does not read, or one that does not get smaller.
 */
export async function encodeTranscriptImagePreview(
  source: EncodedImage,
  options: { createImage?: (bytes: Buffer) => Promise<HostImage> } = {},
): Promise<EncodedImage | undefined> {
  const { bytes, mimeType } = source;
  if (bytes.byteLength < PREVIEW_MIN_SOURCE_BYTES) return undefined;
  const read: ImageByteSource = async (offset, length) => bytes.subarray(offset, offset + length);
  if (mimeType === "image/png") {
    if (isAnimatedPng(bytes)) return undefined;
  } else if (mimeType !== "image/jpeg" || await readJpegOrientation(read) !== 1) {
    return undefined;
  }
  const original = await readImageDimensions(read);
  if (!original || original.width * original.height > PREVIEW_MAX_SOURCE_PIXELS) return undefined;
  const size = transcriptImagePreviewSize(original.width, original.height);
  if (!size) return undefined;

  try {
    const decoded = await (options.createImage?.(bytes) ?? imageCodec.createFromBuffer(bytes));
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
  while (offset + 8 <= bytes.byteLength) {
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (type === "acTL") return true;
    if (type === "IDAT") return false;
    offset += 12 + bytes.readUInt32BE(offset);
  }
  return false;
}
