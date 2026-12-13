import { open as openFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";

export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_MIN_ICON_WIDTH = 96;
const MAX_ICO_ENTRIES = 64;
const MAX_PE_SECTIONS = 96;
const MAX_RSRC_DIR_ENTRIES = 512;
const MAX_PE_ICON_BYTES = 1024 * 1024;
const MAX_DIB_DIMENSION = 512;

export interface BinarySliceReader {
  readonly size: number;
  read(offset: number, length: number): Promise<Buffer>;
}

export function bufferSliceReader(buffer: Buffer): BinarySliceReader {
  return {
    size: buffer.length,
    async read(offset: number, length: number): Promise<Buffer> {
      if (offset < 0 || length <= 0 || offset >= buffer.length) return Buffer.alloc(0);
      return buffer.subarray(offset, Math.min(buffer.length, offset + length));
    },
  };
}

/** True when `buffer` starts with the PNG signature. */
export function isPngBuffer(buffer: Buffer): boolean {
  return buffer.length >= 24 && buffer.subarray(0, 8).equals(PNG_MAGIC);
}

/** True when `buffer` is an Apple `.icns` icon container. */
export function isIcnsBuffer(buffer: Buffer): boolean {
  return buffer.length >= 8 && buffer.toString("latin1", 0, 4) === "icns";
}

/**
 * Pull a usable PNG out of an `.icns` container. The format is a flat list of
 * entries (4-byte OSType + 4-byte big-endian length-including-header + body);
 * modern icons store one PNG per size (type codes `ic07`..`ic14`). We pick the
 * smallest PNG that is still at least `minWidth` (default 2x 48px) so the
 * downscale stays crisp without decoding the 1024px entry, falling back to the
 * largest available. Returns `undefined` for legacy `.icns` that only carry
 * JPEG-2000 / raw bitmap entries.
 */
export function extractIcnsPng(
  buffer: Buffer,
  minWidth = DEFAULT_MIN_ICON_WIDTH,
): Buffer | undefined {
  const pngs: Array<{ data: Buffer; width: number }> = [];
  let offset = 8; // skip the "icns" magic + total-length header
  while (offset + 8 <= buffer.length) {
    const entryLength = buffer.readUInt32BE(offset + 4);
    if (entryLength < 8 || offset + entryLength > buffer.length) {
      break;
    }
    const body = buffer.subarray(offset + 8, offset + entryLength);
    // PNG IHDR width is the big-endian uint32 at byte 16 (8-byte signature +
    // 8-byte chunk length/type), so we need at least 24 bytes to read it.
    if (isPngBuffer(body)) {
      pngs.push({ data: body, width: body.readUInt32BE(16) });
    }
    offset += entryLength;
  }

  if (pngs.length === 0) {
    return undefined;
  }

  const crispEnough = pngs
    .filter((entry) => entry.width >= minWidth)
    .sort((a, b) => a.width - b.width);
  if (crispEnough.length > 0) {
    return crispEnough[0]!.data;
  }
  return pngs.sort((a, b) => b.width - a.width)[0]!.data;
}

/** True when `buffer` has a valid Windows `.ico` header. */
export function isIcoBuffer(buffer: Buffer): boolean {
  if (buffer.length < 22) return false;
  if (buffer.readUInt16LE(0) !== 0) return false;
  if (buffer.readUInt16LE(2) !== 1) return false;
  const count = buffer.readUInt16LE(4);
  return count >= 1 && count <= MAX_ICO_ENTRIES && buffer.length >= 6 + count * 16;
}

type RankedIconCandidate<T> = {
  value: T;
  width: number;
  bitCount: number;
  isPng: boolean;
};

function sortIconCandidates<T>(
  candidates: readonly RankedIconCandidate<T>[],
  minWidth: number,
): RankedIconCandidate<T>[] {
  return [...candidates].sort((left, right) => {
    const leftDepth = left.isPng ? Math.max(32, left.bitCount) : left.bitCount;
    const rightDepth = right.isPng ? Math.max(32, right.bitCount) : right.bitCount;
    if (leftDepth !== rightDepth) return rightDepth - leftDepth;

    const leftCrisp = left.width >= minWidth;
    const rightCrisp = right.width >= minWidth;
    if (leftCrisp !== rightCrisp) return leftCrisp ? -1 : 1;
    if (leftCrisp) return left.width - right.width;
    return right.width - left.width;
  });
}

/**
 * Extract the best icon entry from a Windows `.ico` buffer and return it as a
 * PNG buffer suitable for `imageCodec.createFromBuffer()`.
 */
export function extractIcoPng(
  buffer: Buffer,
  minWidth = DEFAULT_MIN_ICON_WIDTH,
): Buffer | undefined {
  if (!isIcoBuffer(buffer)) return undefined;
  const count = buffer.readUInt16LE(4);
  const headerEnd = 6 + count * 16;
  const candidates: Array<RankedIconCandidate<{ payload: Buffer; width: number; height: number }>> = [];

  for (let index = 0; index < count; index += 1) {
    const base = 6 + index * 16;
    const rawWidth = buffer[base]!;
    const rawHeight = buffer[base + 1]!;
    const width = rawWidth === 0 ? 256 : rawWidth;
    const height = rawHeight === 0 ? 256 : rawHeight;
    const bitCount = buffer.readUInt16LE(base + 6);
    const bytesInRes = buffer.readUInt32LE(base + 8);
    const imageOffset = buffer.readUInt32LE(base + 12);
    if (bytesInRes === 0 || imageOffset < headerEnd || imageOffset + bytesInRes > buffer.length) {
      continue;
    }
    const payload = buffer.subarray(imageOffset, imageOffset + bytesInRes);
    const png = isPngBuffer(payload);
    const effectiveWidth = png ? payload.readUInt32BE(16) : width;
    candidates.push({
      value: { payload, width, height },
      width: effectiveWidth,
      bitCount,
      isPng: png,
    });
  }

  for (const candidate of sortIconCandidates(candidates, minWidth)) {
    const converted = iconPayloadToPng(
      candidate.value.payload,
      candidate.value.width,
      candidate.value.height,
    );
    if (converted) return converted;
  }
  return undefined;
}

/**
 * Convert an `.ico` / PE `RT_ICON` payload (either an embedded PNG or a
 * Windows `BITMAPINFOHEADER` DIB with optional 1-bit AND mask) into a PNG.
 */
export function iconPayloadToPng(
  payload: Buffer,
  fallbackWidth?: number,
  fallbackHeight?: number,
): Buffer | undefined {
  if (isPngBuffer(payload)) return payload;
  return dibIconToPng(payload, fallbackWidth, fallbackHeight);
}

function dibIconToPng(
  dib: Buffer,
  fallbackWidth?: number,
  fallbackHeight?: number,
): Buffer | undefined {
  if (dib.length < 40) return undefined;
  const headerSize = dib.readUInt32LE(0);
  if (headerSize < 40 || headerSize > dib.length) return undefined;

  const rawWidth = dib.readInt32LE(4);
  const rawHeight = dib.readInt32LE(8);
  const planes = dib.readUInt16LE(12);
  const bitCount = dib.readUInt16LE(14);
  const compression = dib.readUInt32LE(16);
  const clrUsed = dib.readUInt32LE(32);

  if (planes !== 1) return undefined;
  if (compression !== 0 && !(compression === 3 && bitCount === 32)) return undefined;
  if (bitCount !== 32 && bitCount !== 24 && bitCount !== 8 && bitCount !== 4 && bitCount !== 1) {
    return undefined;
  }

  const width = rawWidth > 0 ? rawWidth : (fallbackWidth ?? 0);
  const absHeight = Math.abs(rawHeight);
  // Windows ICO/RT_ICON DIBs store biHeight as 2 * iconHeight (XOR + AND mask).
  const height = fallbackHeight && absHeight === fallbackHeight
    ? fallbackHeight
    : Math.floor(absHeight / 2);
  if (
    width < 1
    || width > MAX_DIB_DIMENSION
    || height < 1
    || height > MAX_DIB_DIMENSION
  ) {
    return undefined;
  }

  const maxPalette = bitCount <= 8 ? 1 << bitCount : 0;
  const paletteCount = bitCount <= 8
    ? (clrUsed > 0 ? Math.min(clrUsed, maxPalette) : maxPalette)
    : 0;
  const bitfieldsBytes = compression === 3 && headerSize === 40 ? 12 : 0;
  const paletteOffset = headerSize + bitfieldsBytes;
  const pixelOffset = paletteOffset + paletteCount * 4;
  const xorStride = Math.floor((width * bitCount + 31) / 32) * 4;
  const xorBytes = xorStride * height;
  if (pixelOffset + xorBytes > dib.length) return undefined;

  const andStride = Math.floor((width + 31) / 32) * 4;
  const andOffset = pixelOffset + xorBytes;
  const hasAndMask = andOffset + andStride * height <= dib.length;
  const topDown = rawHeight < 0;

  const rgba = Buffer.alloc(width * height * 4);
  let hasNonZeroAlpha = false;

  const readAndTransparent = (srcY: number, x: number): boolean => {
    if (!hasAndMask) return false;
    const byte = dib[andOffset + srcY * andStride + (x >> 3)]!;
    return ((byte >> (7 - (x & 7))) & 1) === 1;
  };

  for (let y = 0; y < height; y += 1) {
    const srcY = topDown ? y : height - 1 - y;
    const rowStart = pixelOffset + srcY * xorStride;
    for (let x = 0; x < width; x += 1) {
      const dst = (y * width + x) * 4;
      if (bitCount === 32) {
        const src = rowStart + x * 4;
        const b = dib[src]!;
        const g = dib[src + 1]!;
        const r = dib[src + 2]!;
        const a = dib[src + 3]!;
        if (a !== 0) hasNonZeroAlpha = true;
        rgba[dst] = r;
        rgba[dst + 1] = g;
        rgba[dst + 2] = b;
        rgba[dst + 3] = a;
      } else if (bitCount === 24) {
        const src = rowStart + x * 3;
        rgba[dst] = dib[src + 2]!;
        rgba[dst + 1] = dib[src + 1]!;
        rgba[dst + 2] = dib[src]!;
        rgba[dst + 3] = readAndTransparent(srcY, x) ? 0 : 255;
      } else {
        const paletteIndex = bitCount === 8
          ? dib[rowStart + x]!
          : bitCount === 4
            ? ((x & 1) === 0 ? (dib[rowStart + (x >> 1)]! >> 4) & 0x0f : dib[rowStart + (x >> 1)]! & 0x0f)
            : (dib[rowStart + (x >> 3)]! >> (7 - (x & 7))) & 1;
        const pal = paletteOffset + Math.min(paletteIndex, Math.max(0, paletteCount - 1)) * 4;
        rgba[dst] = paletteCount > 0 ? dib[pal + 2]! : 0;
        rgba[dst + 1] = paletteCount > 0 ? dib[pal + 1]! : 0;
        rgba[dst + 2] = paletteCount > 0 ? dib[pal]! : 0;
        rgba[dst + 3] = readAndTransparent(srcY, x) ? 0 : 255;
      }
    }
  }

  // Legacy 32-bit icons leave every alpha byte 0 and rely on the 1-bit AND mask.
  if (bitCount === 32 && !hasNonZeroAlpha) {
    for (let y = 0; y < height; y += 1) {
      const srcY = topDown ? y : height - 1 - y;
      for (let x = 0; x < width; x += 1) {
        rgba[(y * width + x) * 4 + 3] = readAndTransparent(srcY, x) ? 0 : 255;
      }
    }
  }

  return encodeRgbaPng(width, height, rgba);
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let bit = 0; bit < 8; bit += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

/** Encode an RGBA pixel buffer (width * height * 4 bytes) as a valid PNG. */
export function encodeRgbaPng(width: number, height: number, rgba: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = deflateSync(raw);

  return Buffer.concat([
    PNG_MAGIC,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

type PeSection = {
  virtualAddress: number;
  virtualSize: number;
  rawOffset: number;
  rawSize: number;
};

type PeResourceEntry = {
  idOrName: number;
  isNamed: boolean;
  isDirectory: boolean;
  offset: number;
};

async function readResourceDirectory(
  reader: BinarySliceReader,
  rsrcBaseOffset: number,
  dirRelativeOffset: number,
): Promise<PeResourceEntry[]> {
  const dirOffset = rsrcBaseOffset + dirRelativeOffset;
  const header = await reader.read(dirOffset, 16);
  if (header.length < 16) return [];
  const namedCount = header.readUInt16LE(12);
  const idCount = header.readUInt16LE(14);
  const total = Math.min(namedCount + idCount, MAX_RSRC_DIR_ENTRIES);
  if (total === 0) return [];
  const table = await reader.read(dirOffset + 16, total * 8);
  const count = Math.min(total, Math.floor(table.length / 8));
  const entries: PeResourceEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    const nameField = table.readUInt32LE(index * 8);
    const dataField = table.readUInt32LE(index * 8 + 4);
    entries.push({
      idOrName: nameField & 0x7fffffff,
      isNamed: (nameField & 0x80000000) !== 0,
      isDirectory: (dataField & 0x80000000) !== 0,
      offset: dataField & 0x7fffffff,
    });
  }
  return entries;
}

async function readResourceLeaf(
  reader: BinarySliceReader,
  rsrcBaseOffset: number,
  entry: PeResourceEntry,
): Promise<{ dataRva: number; dataSize: number } | undefined> {
  if (entry.isDirectory) return undefined;
  const dataEntry = await reader.read(rsrcBaseOffset + entry.offset, 16);
  if (dataEntry.length < 16) return undefined;
  return {
    dataRva: dataEntry.readUInt32LE(0),
    dataSize: dataEntry.readUInt32LE(4),
  };
}

/**
 * Extract the primary application icon (`RT_GROUP_ICON` -> `RT_ICON`) from a
 * Windows PE32 or PE32+ executable using bounded slice reads so large `.exe`
 * files are never loaded whole into memory.
 */
export async function extractPeIconPngFromReader(
  reader: BinarySliceReader,
  minWidth = DEFAULT_MIN_ICON_WIDTH,
): Promise<Buffer | undefined> {
  if (reader.size < 64) return undefined;
  const dosHeader = await reader.read(0, 64);
  if (dosHeader.length < 64 || dosHeader[0] !== 0x4d || dosHeader[1] !== 0x5a) {
    return undefined;
  }
  const peOffset = dosHeader.readUInt32LE(0x3c);
  if (peOffset < 64 || peOffset + 24 > reader.size) return undefined;

  const peHeader = await reader.read(peOffset, 24);
  if (
    peHeader.length < 24
    || peHeader[0] !== 0x50
    || peHeader[1] !== 0x45
    || peHeader[2] !== 0x00
    || peHeader[3] !== 0x00
  ) {
    return undefined;
  }

  const numberOfSections = peHeader.readUInt16LE(6);
  const sizeOfOptionalHeader = peHeader.readUInt16LE(20);
  if (
    numberOfSections < 1
    || numberOfSections > MAX_PE_SECTIONS
    || sizeOfOptionalHeader < 96
    || sizeOfOptionalHeader > 4096
  ) {
    return undefined;
  }

  const optOffset = peOffset + 24;
  const optHeader = await reader.read(optOffset, sizeOfOptionalHeader);
  if (optHeader.length < 96) return undefined;
  const magic = optHeader.readUInt16LE(0);
  const dataDirOffset = magic === 0x10b ? 96 : magic === 0x20b ? 112 : -1;
  const rvaCountOffset = magic === 0x10b ? 92 : magic === 0x20b ? 108 : -1;
  if (dataDirOffset < 0 || optHeader.length < dataDirOffset + 24) return undefined;
  const numberOfRvaAndSizes = optHeader.readUInt32LE(rvaCountOffset);
  if (numberOfRvaAndSizes <= 2) return undefined;

  // IMAGE_DIRECTORY_ENTRY_RESOURCE is DataDirectory[2].
  const rsrcRva = optHeader.readUInt32LE(dataDirOffset + 16);
  const rsrcSize = optHeader.readUInt32LE(dataDirOffset + 20);
  if (rsrcRva === 0 || rsrcSize === 0) return undefined;

  const sectionTableOffset = optOffset + sizeOfOptionalHeader;
  const sectionBytes = await reader.read(sectionTableOffset, numberOfSections * 40);
  if (sectionBytes.length < numberOfSections * 40) return undefined;

  const sections: PeSection[] = [];
  for (let index = 0; index < numberOfSections; index += 1) {
    const base = index * 40;
    sections.push({
      virtualSize: sectionBytes.readUInt32LE(base + 8),
      virtualAddress: sectionBytes.readUInt32LE(base + 12),
      rawSize: sectionBytes.readUInt32LE(base + 16),
      rawOffset: sectionBytes.readUInt32LE(base + 20),
    });
  }

  const rvaToFileOffset = (rva: number): number | undefined => {
    for (const section of sections) {
      const span = Math.max(section.virtualSize, section.rawSize);
      if (rva >= section.virtualAddress && rva < section.virtualAddress + span) {
        const offsetInSection = rva - section.virtualAddress;
        if (offsetInSection < section.rawSize) {
          return section.rawOffset + offsetInSection;
        }
      }
    }
    return undefined;
  };

  const rsrcBaseOffset = rvaToFileOffset(rsrcRva);
  if (rsrcBaseOffset === undefined) return undefined;

  const rootEntries = await readResourceDirectory(reader, rsrcBaseOffset, 0);
  const groupType = rootEntries.find((entry) => !entry.isNamed && entry.idOrName === 14 && entry.isDirectory);
  const iconType = rootEntries.find((entry) => !entry.isNamed && entry.idOrName === 3 && entry.isDirectory);
  if (!groupType || !iconType) return undefined;

  const groupEntries = await readResourceDirectory(reader, rsrcBaseOffset, groupType.offset);
  if (groupEntries.length === 0) return undefined;
  // Windows picks the lowest numeric icon group ID first, falling back to the first named group.
  const orderedGroups = [...groupEntries].sort((left, right) => {
    if (left.isNamed !== right.isNamed) return left.isNamed ? 1 : -1;
    return left.idOrName - right.idOrName;
  });

  const iconEntries = await readResourceDirectory(reader, rsrcBaseOffset, iconType.offset);
  const iconDirById = new Map<number, PeResourceEntry>();
  for (const entry of iconEntries) {
    if (!entry.isNamed && entry.isDirectory && !iconDirById.has(entry.idOrName)) {
      iconDirById.set(entry.idOrName, entry);
    }
  }

  for (const groupEntry of orderedGroups.slice(0, 4)) {
    if (!groupEntry.isDirectory) continue;
    const langEntries = await readResourceDirectory(reader, rsrcBaseOffset, groupEntry.offset);
    const groupLeaf = langEntries[0]
      ? await readResourceLeaf(reader, rsrcBaseOffset, langEntries[0])
      : undefined;
    if (!groupLeaf || groupLeaf.dataSize < 20 || groupLeaf.dataSize > 4096) continue;
    const groupFileOffset = rvaToFileOffset(groupLeaf.dataRva);
    if (groupFileOffset === undefined) continue;
    const groupBytes = await reader.read(groupFileOffset, groupLeaf.dataSize);
    if (groupBytes.length < 20) continue;
    if (groupBytes.readUInt16LE(0) !== 0 || groupBytes.readUInt16LE(2) !== 1) continue;

    const count = Math.min(groupBytes.readUInt16LE(4), MAX_ICO_ENTRIES);
    const candidates: Array<RankedIconCandidate<{ nId: number; width: number; height: number }>> = [];
    for (let index = 0; index < count; index += 1) {
      const base = 6 + index * 14;
      if (base + 14 > groupBytes.length) break;
      const rawWidth = groupBytes[base]!;
      const rawHeight = groupBytes[base + 1]!;
      const width = rawWidth === 0 ? 256 : rawWidth;
      const height = rawHeight === 0 ? 256 : rawHeight;
      const bitCount = groupBytes.readUInt16LE(base + 6);
      const nId = groupBytes.readUInt16LE(base + 12);
      candidates.push({
        value: { nId, width, height },
        width,
        bitCount,
        isPng: width >= 256,
      });
    }

    for (const candidate of sortIconCandidates(candidates, minWidth)) {
      const iconDir = iconDirById.get(candidate.value.nId);
      if (!iconDir) continue;
      const iconLangs = await readResourceDirectory(reader, rsrcBaseOffset, iconDir.offset);
      const iconLeaf = iconLangs[0]
        ? await readResourceLeaf(reader, rsrcBaseOffset, iconLangs[0])
        : undefined;
      if (!iconLeaf || iconLeaf.dataSize === 0 || iconLeaf.dataSize > MAX_PE_ICON_BYTES) continue;
      const iconFileOffset = rvaToFileOffset(iconLeaf.dataRva);
      if (iconFileOffset === undefined) continue;
      const iconBytes = await reader.read(iconFileOffset, iconLeaf.dataSize);
      if (iconBytes.length < iconLeaf.dataSize) continue;
      const png = iconPayloadToPng(iconBytes, candidate.value.width, candidate.value.height);
      if (png) return png;
    }
  }
  return undefined;
}

/** Extract the primary icon from a Windows PE executable on disk using bounded reads. */
export async function extractPeIconPngFromFile(
  filePath: string,
  minWidth = DEFAULT_MIN_ICON_WIDTH,
): Promise<Buffer | undefined> {
  const handle = await openFile(filePath, "r").catch(() => undefined);
  if (!handle) return undefined;
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile() || fileStat.size < 64) return undefined;
    const reader: BinarySliceReader = {
      size: fileStat.size,
      async read(offset: number, length: number): Promise<Buffer> {
        if (offset < 0 || length <= 0 || offset >= fileStat.size) return Buffer.alloc(0);
        const bounded = Math.min(length, fileStat.size - offset);
        const buf = Buffer.alloc(bounded);
        const { bytesRead } = await handle.read(buf, 0, bounded, offset);
        return bytesRead === bounded ? buf : buf.subarray(0, bytesRead);
      },
    };
    return await extractPeIconPngFromReader(reader, minWidth);
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}
