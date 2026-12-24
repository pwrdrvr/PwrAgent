/**
 * How large an inline preview of a peer's transcript image must be. An inline
 * frame is at most 520x280 CSS pixels and a mosaic tile at most 194 wide (see
 * the renderer's `transcript-image-layout.ts`), so twice that is sharp on a
 * Retina display.
 */
const PREVIEW_FRAME_WIDTH = 1040;
const PREVIEW_FRAME_HEIGHT = 560;
/** Mosaic tiles crop to fill, so the shorter side has to cover the tile. */
const PREVIEW_MIN_SIDE = 390;
/** Strips are cropped at their own pixel size, so scaling one would blur it. */
const PREVIEW_MIN_ASPECT_RATIO = 0.3;
const PREVIEW_MAX_ASPECT_RATIO = 8;
/** Closer to the original than this, a second encode saves too little. */
const PREVIEW_MAX_SCALE = 0.75;

/** The preview's pixel size, or undefined when the original should be sent. */
export function transcriptImagePreviewSize(
  width: number,
  height: number,
): { width: number; height: number } | undefined {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    return undefined;
  }
  const ratio = width / height;
  if (ratio < PREVIEW_MIN_ASPECT_RATIO || ratio > PREVIEW_MAX_ASPECT_RATIO) return undefined;
  const scale = Math.max(
    Math.min(PREVIEW_FRAME_WIDTH / width, PREVIEW_FRAME_HEIGHT / height),
    PREVIEW_MIN_SIDE / Math.min(width, height),
  );
  if (scale > PREVIEW_MAX_SCALE) return undefined;
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}
