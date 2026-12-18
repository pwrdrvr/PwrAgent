export type RasterImageMimeType =
  | "image/png"
  | "image/jpeg"
  | "image/gif"
  | "image/webp"
  | "image/bmp"
  | "image/avif";

/** Enough prefix bytes to identify raster headers including ISO-BMFF `ftyp` brands. */
export const RASTER_HEADER_PROBE_BYTES = 64;
/** Enough prefix bytes to skip XML declarations, comments, and DOCTYPE before `<svg`. */
export const SVG_HEADER_PROBE_BYTES = 4096;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff] as const;
const AVIF_BRANDS = new Set(["avif", "avis"]);
const AVIF_COMPATIBLE_CONTAINERS = new Set(["mif1", "msf1", "miaf"]);

function matchesBytes(buffer: Uint8Array, expected: readonly number[], offset = 0): boolean {
  if (buffer.length < offset + expected.length) {
    return false;
  }
  for (let index = 0; index < expected.length; index += 1) {
    if (buffer[offset + index] !== expected[index]) {
      return false;
    }
  }
  return true;
}

function asciiAt(buffer: Uint8Array, offset: number, length: number): string {
  if (offset < 0 || offset + length > buffer.length) {
    return "";
  }
  let output = "";
  for (let index = 0; index < length; index += 1) {
    output += String.fromCharCode(buffer[offset + index]!);
  }
  return output;
}

function uint32BE(buffer: Uint8Array, offset: number): number {
  return (
    buffer[offset]! * 0x1000000
    + ((buffer[offset + 1]! << 16) | (buffer[offset + 2]! << 8) | buffer[offset + 3]!)
  );
}

function uint32LE(buffer: Uint8Array, offset: number): number {
  return (
    (buffer[offset]! | (buffer[offset + 1]! << 8) | (buffer[offset + 2]! << 16))
    + buffer[offset + 3]! * 0x1000000
  );
}

function isAvifHeader(buffer: Uint8Array): boolean {
  // ISO-BMFF `ftyp` requires at least 16 bytes: size (4) + "ftyp" (4) +
  // major_brand (4) + minor_version (4). Reject `boxSize === 1` (64-bit
  // largesize shifts major_brand to offset 16 and is never needed for ftyp).
  if (buffer.length < 16 || asciiAt(buffer, 4, 4) !== "ftyp") {
    return false;
  }
  const boxSize = uint32BE(buffer, 0);
  if (boxSize !== 0 && boxSize < 16) {
    return false;
  }
  const majorBrand = asciiAt(buffer, 8, 4);
  if (AVIF_BRANDS.has(majorBrand)) {
    return true;
  }
  if (!AVIF_COMPATIBLE_CONTAINERS.has(majorBrand)) {
    return false;
  }
  const brandsEnd = boxSize >= 16 ? Math.min(boxSize, buffer.length) : buffer.length;
  for (let offset = 16; offset + 4 <= brandsEnd; offset += 4) {
    if (AVIF_BRANDS.has(asciiAt(buffer, offset, 4))) {
      return true;
    }
  }
  return false;
}

/**
 * Identify a supported raster image format from its magic-byte header.
 * Returns `undefined` for non-raster or disguised files.
 */
export function detectRasterImageMimeType(bytes: Uint8Array): RasterImageMimeType | undefined {
  if (matchesBytes(bytes, PNG_SIGNATURE)) {
    return "image/png";
  }
  if (matchesBytes(bytes, JPEG_SIGNATURE)) {
    return "image/jpeg";
  }
  const gifHeader = asciiAt(bytes, 0, 6);
  if (gifHeader === "GIF87a" || gifHeader === "GIF89a") {
    return "image/gif";
  }
  if (bytes.length >= 12 && asciiAt(bytes, 0, 4) === "RIFF" && asciiAt(bytes, 8, 4) === "WEBP") {
    return "image/webp";
  }
  // BMP files begin with "BM", have four zero reserved bytes at offset 6..9,
  // and store a pixel-array offset >= 14 at offset 10..13. Checking those
  // fields prevents plain text starting with "BM" from passing as BMP.
  if (
    bytes.length >= 14
    && asciiAt(bytes, 0, 2) === "BM"
    && matchesBytes(bytes, [0, 0, 0, 0], 6)
    && uint32LE(bytes, 10) >= 14
  ) {
    return "image/bmp";
  }
  if (isAvifHeader(bytes)) {
    return "image/avif";
  }
  return undefined;
}

/**
 * Verify that `bytes` looks like UTF-8 XML SVG markup (no NUL bytes, root
 * `<svg` element after optional BOM, whitespace, XML declarations, comments,
 * or DOCTYPE). Prevents renamed binaries, SQLite databases, or `.env` files
 * from being cached or served as `image/svg+xml`.
 */
export function isValidSvgContent(bytes: Uint8Array): boolean {
  if (bytes.length === 0) {
    return false;
  }
  const checkLength = Math.min(bytes.length, 65_536);
  for (let index = 0; index < checkLength; index += 1) {
    if (bytes[index] === 0) {
      return false;
    }
  }
  const prefix = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    Math.min(bytes.byteLength, SVG_HEADER_PROBE_BYTES),
  ).toString("utf8");
  let cursor = prefix.startsWith("\uFEFF") ? 1 : 0;
  for (let step = 0; step < 32; step += 1) {
    while (cursor < prefix.length && /\s/.test(prefix[cursor]!)) {
      cursor += 1;
    }
    if (prefix.startsWith("<?", cursor)) {
      const end = prefix.indexOf("?>", cursor + 2);
      if (end < 0) return false;
      cursor = end + 2;
      continue;
    }
    if (prefix.startsWith("<!--", cursor)) {
      const end = prefix.indexOf("-->", cursor + 4);
      if (end < 0) return false;
      cursor = end + 3;
      continue;
    }
    if (/^<!doctype\b/i.test(prefix.slice(cursor, cursor + 16))) {
      // Skip DOCTYPE, including an optional internal subset `[ ... ]`.
      let inBracket = false;
      let index = cursor + 9;
      let closed = false;
      while (index < prefix.length) {
        const ch = prefix[index];
        if (ch === "[") inBracket = true;
        else if (ch === "]") inBracket = false;
        else if (ch === ">" && !inBracket) {
          cursor = index + 1;
          closed = true;
          break;
        }
        index += 1;
      }
      if (!closed) return false;
      continue;
    }
    break;
  }
  if (!/^<svg[\s/>]/i.test(prefix.slice(cursor, cursor + 8))) {
    return false;
  }
  // Require a closing `>` for the opening `<svg ...>` tag unless the file
  // extends past the header probe window (e.g. long namespace attributes).
  return prefix.indexOf(">", cursor + 4) !== -1 || bytes.byteLength > SVG_HEADER_PROBE_BYTES;
}

/**
 * Validate that image bytes match the declared image MIME type:
 * - Raster types (`image/png`, `image/jpeg`, `image/gif`, `image/webp`,
 *   `image/bmp`, `image/avif`) must carry matching magic-byte headers.
 * - `image/svg+xml` must be NUL-free XML starting with `<svg`.
 */
export function isValidImageContentForMimeType(
  bytes: Uint8Array,
  mimeType: string,
): boolean {
  const normalized = mimeType.toLowerCase();
  if (normalized === "image/svg+xml") {
    return isValidSvgContent(bytes);
  }
  return detectRasterImageMimeType(bytes) === normalized;
}
