import { stat } from "node:fs/promises";
import { openSafeRegularFile } from "./host-path-safety";

/**
 * An image's size as a browser reports it (`naturalWidth`/`naturalHeight`).
 * A JPEG's EXIF orientation is applied, as Chromium applies it.
 */
export type ImageDimensions = { width: number; height: number };

/** Returns up to `length` bytes at `offset`; fewer at the end of the file. */
export type ImageByteSource = (offset: number, length: number) => Promise<Uint8Array>;

const MAX_DIMENSION = 100_000;
const HEAD_BYTES = 32;
const MAX_JPEG_SEGMENTS = 256;
const MAX_EXIF_BYTES = 64 * 1024;

/**
 * Reads an image's pixel size from its header without decoding it: PNG, GIF,
 * BMP, WebP (VP8, VP8L, VP8X) and JPEG. A JPEG is walked segment by segment
 * to its frame header, so the bytes read stay small however large the file.
 * Returns undefined for any other format (SVG, AVIF) and for damaged input.
 */
export async function readImageDimensions(
  read: ImageByteSource,
): Promise<ImageDimensions | undefined> {
  const head = await read(0, HEAD_BYTES);
  const dimensions = head[0] === 0xff && head[1] === 0xd8
    ? await readJpegDimensions(read)
    : headerDimensions(head);
  return dimensions && isPlausible(dimensions) ? dimensions : undefined;
}

function headerDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    if (bytes.length < 24 || ascii(bytes, 12, 4) !== "IHDR") return undefined;
    return { width: u32be(bytes, 16), height: u32be(bytes, 20) };
  }
  const gif = ascii(bytes, 0, 6);
  if (gif === "GIF87a" || gif === "GIF89a") {
    if (bytes.length < 10) return undefined;
    return { width: u16le(bytes, 6), height: u16le(bytes, 8) };
  }
  if (ascii(bytes, 0, 2) === "BM") {
    if (bytes.length < 26) return undefined;
    const headerSize = u32le(bytes, 14);
    if (headerSize === 12) return { width: u16le(bytes, 18), height: u16le(bytes, 20) };
    if (headerSize < 40) return undefined;
    // A negative height marks a top-down bitmap; the image is the same size.
    return { width: i32le(bytes, 18), height: Math.abs(i32le(bytes, 22)) };
  }
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    return webpDimensions(bytes);
  }
  return undefined;
}

function webpDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 30) return undefined;
  switch (ascii(bytes, 12, 4)) {
    case "VP8 ":
      // A lossy key frame's start code precedes two 14-bit sizes.
      if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return undefined;
      return { width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
    case "VP8L": {
      if (bytes[20] !== 0x2f) return undefined;
      const [b0, b1, b2, b3] = [bytes[21], bytes[22], bytes[23], bytes[24]];
      return {
        width: 1 + (((b1 & 0x3f) << 8) | b0),
        height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
      };
    }
    case "VP8X":
      return { width: 1 + u24le(bytes, 24), height: 1 + u24le(bytes, 27) };
    default:
      return undefined;
  }
}

/** A JPEG's EXIF orientation: 1 when upright, undefined for damaged input. */
export async function readJpegOrientation(read: ImageByteSource): Promise<number | undefined> {
  return (await readJpegFrame(read))?.orientation;
}

async function readJpegDimensions(read: ImageByteSource): Promise<ImageDimensions | undefined> {
  const frame = await readJpegFrame(read);
  if (!frame) return undefined;
  const { width, height, orientation } = frame;
  return orientation >= 5 && orientation <= 8
    ? { width: height, height: width }
    : { width, height };
}

/** The stored frame size, before orientation, and the EXIF orientation. */
async function readJpegFrame(
  read: ImageByteSource,
): Promise<(ImageDimensions & { orientation: number }) | undefined> {
  let offset = 2;
  let orientation = 1;
  for (let segment = 0; segment < MAX_JPEG_SEGMENTS; segment += 1) {
    const marker = await read(offset, 4);
    if (marker.length < 2 || marker[0] !== 0xff) return undefined;
    const code = marker[1];
    if (code === 0xff) {
      // Fill byte before a marker.
      offset += 1;
      continue;
    }
    if (code === 0x01 || (code >= 0xd0 && code <= 0xd8)) {
      offset += 2;
      continue;
    }
    // End of image or start of scan: no frame header came first.
    if (code === 0xd9 || code === 0xda || marker.length < 4) return undefined;
    const length = u16be(marker, 2);
    if (length < 2) return undefined;
    if (isStartOfFrame(code)) {
      const frame = await read(offset + 4, 5);
      if (frame.length < 5) return undefined;
      return { width: u16be(frame, 3), height: u16be(frame, 1), orientation };
    }
    if (code === 0xe1 && orientation === 1) {
      const data = await read(offset + 4, Math.min(length - 2, MAX_EXIF_BYTES));
      orientation = exifOrientation(data) ?? orientation;
    }
    offset += 2 + length;
  }
  return undefined;
}

function isStartOfFrame(code: number): boolean {
  // SOF0–SOF15, except DHT (C4), JPG (C8) and DAC (CC).
  return code >= 0xc0 && code <= 0xcf && code !== 0xc4 && code !== 0xc8 && code !== 0xcc;
}

/** The orientation tag (0x0112) of an APP1 Exif segment's first IFD. */
function exifOrientation(data: Uint8Array): number | undefined {
  if (ascii(data, 0, 6) !== "Exif\0\0") return undefined;
  const tiff = 6;
  const order = ascii(data, tiff, 2);
  if (order !== "II" && order !== "MM") return undefined;
  const little = order === "II";
  const u16 = (at: number) => (little ? u16le(data, at) : u16be(data, at));
  const u32 = (at: number) => (little ? u32le(data, at) : u32be(data, at));
  if (data.length < tiff + 8 || u16(tiff + 2) !== 42) return undefined;
  const ifd = tiff + u32(tiff + 4);
  if (ifd + 2 > data.length) return undefined;
  const entries = u16(ifd);
  for (let index = 0; index < entries; index += 1) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > data.length) return undefined;
    if (u16(entry) === 0x0112) {
      const value = u16(entry + 8);
      return value >= 1 && value <= 8 ? value : undefined;
    }
  }
  return undefined;
}

function isPlausible(dimensions: ImageDimensions): boolean {
  return [dimensions.width, dimensions.height].every(
    (value) => Number.isSafeInteger(value) && value > 0 && value <= MAX_DIMENSION,
  );
}

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return bytes.length >= prefix.length && prefix.every((value, index) => bytes[index] === value);
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  if (offset + length > bytes.length) return "";
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function u16le(bytes: Uint8Array, at: number): number {
  return bytes[at] | (bytes[at + 1] << 8);
}

function u16be(bytes: Uint8Array, at: number): number {
  return (bytes[at] << 8) | bytes[at + 1];
}

function u24le(bytes: Uint8Array, at: number): number {
  return bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
}

function u32le(bytes: Uint8Array, at: number): number {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16)) + bytes[at + 3] * 0x1000000;
}

function u32be(bytes: Uint8Array, at: number): number {
  return bytes[at] * 0x1000000 + ((bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]);
}

function i32le(bytes: Uint8Array, at: number): number {
  return bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24);
}

/**
 * Reads a file's dimensions through a bounded number of small reads. Returns
 * undefined for a format it does not read; rejects when the file cannot be
 * opened or read, so a cache does not keep a transient failure.
 */
export async function readImageFileDimensions(filePath: string): Promise<ImageDimensions | undefined> {
  const { handle } = await openSafeRegularFile(filePath);
  try {
    return await readImageDimensions(async (offset, length) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    });
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export type ImageDimensionReader = (filePath: string) => Promise<ImageDimensions | undefined>;

/**
 * Remembers each file's dimensions by path, size and modification time, so a
 * thread read costs one `stat` per image and a file's header is read once.
 * At most `maxConcurrentReads` files are open at a time, however many images
 * a thread holds, and a read that fails is not remembered.
 */
export function createCachedImageDimensionReader(options: {
  capacity?: number;
  maxConcurrentReads?: number;
  readDimensions?: ImageDimensionReader;
  statFile?: (filePath: string) => Promise<{ size: number; mtimeMs: number }>;
} = {}): ImageDimensionReader {
  const capacity = options.capacity ?? 1024;
  const maxConcurrentReads = options.maxConcurrentReads ?? 8;
  const readDimensions = options.readDimensions ?? readImageFileDimensions;
  const statFile = options.statFile ?? stat;
  const cache = new Map<string, Promise<ImageDimensions | undefined>>();
  let activeReads = 0;
  const waiting: Array<() => void> = [];
  const limitedRead = async (filePath: string): Promise<ImageDimensions | undefined> => {
    if (activeReads >= maxConcurrentReads) {
      // A finishing read hands its slot straight to the next waiter.
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      activeReads += 1;
    }
    try {
      return await readDimensions(filePath);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else activeReads -= 1;
    }
  };
  return async (filePath) => {
    let key: string;
    try {
      const fileStat = await statFile(filePath);
      key = `${filePath}\0${fileStat.size}\0${fileStat.mtimeMs}`;
    } catch {
      return undefined;
    }
    let pending = cache.get(key);
    if (pending) {
      // Most recently used moves to the end.
      cache.delete(key);
    } else {
      const read = limitedRead(filePath);
      pending = read;
      read.catch(() => {
        if (cache.get(key) === read) cache.delete(key);
      });
    }
    cache.set(key, pending);
    if (cache.size > capacity) {
      cache.delete(cache.keys().next().value!);
    }
    try {
      return await pending;
    } catch {
      return undefined;
    }
  };
}
