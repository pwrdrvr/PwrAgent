import { inflateSync } from "node:zlib";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  bufferSliceReader,
  encodeRgbaPng,
  extractIcnsPng,
  extractIcoPng,
  extractPeIconPngFromReader,
  isIcoBuffer,
  isPngBuffer,
  type BinarySliceReader,
} from "../settings/local-app-icon-formats";

function makeSolidPng(width: number, height: number, rgba: [number, number, number, number] = [10, 20, 30, 255]): Buffer {
  const pixels = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    pixels[i * 4] = rgba[0];
    pixels[i * 4 + 1] = rgba[1];
    pixels[i * 4 + 2] = rgba[2];
    pixels[i * 4 + 3] = rgba[3];
  }
  return encodeRgbaPng(width, height, pixels);
}

function buildIco(entries: Array<{ width: number; height: number; bitCount: number; payload: Buffer }>): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);

  const dir = Buffer.alloc(entries.length * 16);
  let offset = 6 + entries.length * 16;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const base = i * 16;
    dir[base] = entry.width >= 256 ? 0 : entry.width;
    dir[base + 1] = entry.height >= 256 ? 0 : entry.height;
    dir[base + 2] = 0;
    dir[base + 3] = 0;
    dir.writeUInt16LE(1, base + 4);
    dir.writeUInt16LE(entry.bitCount, base + 6);
    dir.writeUInt32LE(entry.payload.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    offset += entry.payload.length;
  }
  return Buffer.concat([header, dir, ...entries.map((entry) => entry.payload)]);
}

function decodePngRgba(png: Buffer): { width: number; height: number; rgba: Buffer } {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const idatChunks: Buffer[] = [];
  let offset = 8;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === "IDAT") idatChunks.push(data);
    offset += 12 + length;
    if (type === "IEND") break;
  }
  const inflated = inflateSync(Buffer.concat(idatChunks));
  const stride = width * 4;
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    expect(inflated[y * (stride + 1)]).toBe(0); // filter None
    inflated.copy(rgba, y * stride, y * (stride + 1) + 1, (y + 1) * (stride + 1));
  }
  return { width, height, rgba };
}

function buildDib32(
  width: number,
  height: number,
  alphaByte: number,
  andMaskByte = 0x00,
): Buffer {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(width, 4);
  header.writeInt32LE(height * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16);

  const xorData = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    xorData[i * 4] = 200; // B
    xorData[i * 4 + 1] = 100; // G
    xorData[i * 4 + 2] = 50; // R
    xorData[i * 4 + 3] = alphaByte;
  }
  const andStride = Math.floor((width + 31) / 32) * 4;
  const andData = Buffer.alloc(andStride * height, andMaskByte);
  return Buffer.concat([header, xorData, andData]);
}

function buildDib24(width: number, height: number, andMaskByte = 0x00): Buffer {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(width, 4);
  header.writeInt32LE(height * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(24, 14);
  header.writeUInt32LE(0, 16);

  const xorStride = Math.floor((width * 24 + 31) / 32) * 4;
  const xorData = Buffer.alloc(xorStride * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = y * xorStride + x * 3;
      xorData[idx] = 10; // B
      xorData[idx + 1] = 20; // G
      xorData[idx + 2] = 30; // R
    }
  }
  const andStride = Math.floor((width + 31) / 32) * 4;
  const andData = Buffer.alloc(andStride * height, andMaskByte);
  return Buffer.concat([header, xorData, andData]);
}

function buildMinimalPeWithIcons(
  pePlus: boolean,
  icons: Array<{ id: number; width: number; height: number; bitCount: number; payload: Buffer }>,
): Buffer {
  const peOffset = 0x80;
  const optSize = pePlus ? 240 : 224;
  const dataDirOffsetInOpt = pePlus ? 112 : 96;
  const rvaCountOffsetInOpt = pePlus ? 108 : 92;
  const sectionTableOffset = peOffset + 24 + optSize;
  const rsrcRva = 0x2000;
  const rsrcRawOffset = 0x400;

  // Layout inside `.rsrc`:
  // 0x000: Root dir (2 entries: RT_ICON=3, RT_GROUP_ICON=14) -> 16 + 16 = 32 bytes
  // 0x020: Type 3 dir (icons.length entries) -> 16 + icons.length*8
  // Next:  Type 14 dir (1 entry: group ID 1) -> 16 + 8 = 24
  // Next:  For each icon: lang dir (24) + data entry (16) = 40 bytes
  // Next:  Group lang dir (24) + data entry (16) = 40 bytes
  // Next:  GRPICONDIR payload (6 + icons.length * 14)
  // Next:  Each icon payload
  const type3DirOff = 32;
  const type3DirSize = 16 + icons.length * 8;
  const type14DirOff = type3DirOff + type3DirSize;
  const type14DirSize = 24;
  const iconLeavesStart = type14DirOff + type14DirSize;
  const groupLeafStart = iconLeavesStart + icons.length * 40;
  const groupDataOff = groupLeafStart + 40;
  const groupDataSize = 6 + icons.length * 14;
  let payloadCursor = groupDataOff + groupDataSize;
  const iconDataOffsets: number[] = [];
  for (const icon of icons) {
    iconDataOffsets.push(payloadCursor);
    payloadCursor += icon.payload.length;
  }

  const rsrc = Buffer.alloc(payloadCursor);
  // Root directory
  rsrc.writeUInt16LE(2, 14); // idCount = 2
  rsrc.writeUInt32LE(3, 16);
  rsrc.writeUInt32LE((0x80000000 | type3DirOff) >>> 0, 20);
  rsrc.writeUInt32LE(14, 24);
  rsrc.writeUInt32LE((0x80000000 | type14DirOff) >>> 0, 28);

  // Type 3 (RT_ICON) directory
  rsrc.writeUInt16LE(icons.length, type3DirOff + 14);
  for (let i = 0; i < icons.length; i += 1) {
    const icon = icons[i]!;
    const leafBase = iconLeavesStart + i * 40;
    rsrc.writeUInt32LE(icon.id, type3DirOff + 16 + i * 8);
    rsrc.writeUInt32LE((0x80000000 | leafBase) >>> 0, type3DirOff + 16 + i * 8 + 4);

    // Language dir (1 entry -> data entry at leafBase + 24)
    rsrc.writeUInt16LE(1, leafBase + 14);
    rsrc.writeUInt32LE(1033, leafBase + 16);
    rsrc.writeUInt32LE(leafBase + 24, leafBase + 20);

    // IMAGE_RESOURCE_DATA_ENTRY
    rsrc.writeUInt32LE(rsrcRva + iconDataOffsets[i]!, leafBase + 24);
    rsrc.writeUInt32LE(icon.payload.length, leafBase + 28);
    icon.payload.copy(rsrc, iconDataOffsets[i]!);
  }

  // Type 14 (RT_GROUP_ICON) directory -> group ID 1
  rsrc.writeUInt16LE(1, type14DirOff + 14);
  rsrc.writeUInt32LE(1, type14DirOff + 16);
  rsrc.writeUInt32LE((0x80000000 | groupLeafStart) >>> 0, type14DirOff + 20);

  // Group language dir + data entry
  rsrc.writeUInt16LE(1, groupLeafStart + 14);
  rsrc.writeUInt32LE(1033, groupLeafStart + 16);
  rsrc.writeUInt32LE(groupLeafStart + 24, groupLeafStart + 20);
  rsrc.writeUInt32LE(rsrcRva + groupDataOff, groupLeafStart + 24);
  rsrc.writeUInt32LE(groupDataSize, groupLeafStart + 28);

  // GRPICONDIR
  rsrc.writeUInt16LE(0, groupDataOff);
  rsrc.writeUInt16LE(1, groupDataOff + 2);
  rsrc.writeUInt16LE(icons.length, groupDataOff + 4);
  for (let i = 0; i < icons.length; i += 1) {
    const icon = icons[i]!;
    const base = groupDataOff + 6 + i * 14;
    rsrc[base] = icon.width >= 256 ? 0 : icon.width;
    rsrc[base + 1] = icon.height >= 256 ? 0 : icon.height;
    rsrc.writeUInt16LE(1, base + 4);
    rsrc.writeUInt16LE(icon.bitCount, base + 6);
    rsrc.writeUInt32LE(icon.payload.length, base + 8);
    rsrc.writeUInt16LE(icon.id, base + 12);
  }

  const totalSize = rsrcRawOffset + rsrc.length;
  const pe = Buffer.alloc(totalSize);
  // DOS header
  pe[0] = 0x4d; // 'M'
  pe[1] = 0x5a; // 'Z'
  pe.writeUInt32LE(peOffset, 0x3c);

  // PE signature + COFF header
  pe.write("PE\0\0", peOffset, "latin1");
  pe.writeUInt16LE(1, peOffset + 6); // NumberOfSections
  pe.writeUInt16LE(optSize, peOffset + 20); // SizeOfOptionalHeader

  // Optional header
  const optOffset = peOffset + 24;
  pe.writeUInt16LE(pePlus ? 0x20b : 0x10b, optOffset);
  pe.writeUInt32LE(16, optOffset + rvaCountOffsetInOpt);
  pe.writeUInt32LE(rsrcRva, optOffset + dataDirOffsetInOpt + 16);
  pe.writeUInt32LE(rsrc.length, optOffset + dataDirOffsetInOpt + 20);

  // Section header for `.rsrc`
  pe.write(".rsrc\0\0\0", sectionTableOffset, "latin1");
  pe.writeUInt32LE(rsrc.length, sectionTableOffset + 8);
  pe.writeUInt32LE(rsrcRva, sectionTableOffset + 12);
  pe.writeUInt32LE(rsrc.length, sectionTableOffset + 16);
  pe.writeUInt32LE(rsrcRawOffset, sectionTableOffset + 20);

  rsrc.copy(pe, rsrcRawOffset);
  return pe;
}

describe("local-app-icon-formats", () => {
  it("encodes valid PNGs and extracts the crispest ICO entry across PNG and DIB payloads", () => {
    const png32 = makeSolidPng(32, 32);
    const png128 = makeSolidPng(128, 128);
    const png256 = makeSolidPng(256, 256);
    const ico = buildIco([
      { width: 32, height: 32, bitCount: 32, payload: png32 },
      { width: 256, height: 256, bitCount: 32, payload: png256 },
      { width: 128, height: 128, bitCount: 32, payload: png128 },
    ]);

    expect(isIcoBuffer(ico)).toBe(true);
    const extracted = extractIcoPng(ico, 96);
    expect(extracted).toBeDefined();
    expect(isPngBuffer(extracted!)).toBe(true);
    expect(extracted!.readUInt32BE(16)).toBe(128);
  });

  it("converts 32-bit BGRA (including legacy 0-alpha with AND mask) and 24-bit BGR ICO DIBs to PNG with exact RGBA pixels", () => {
    const dib32 = buildDib32(48, 48, 180);
    const ico32 = buildIco([{ width: 48, height: 48, bitCount: 32, payload: dib32 }]);
    const png32 = extractIcoPng(ico32);
    expect(png32).toBeDefined();
    expect(isPngBuffer(png32!)).toBe(true);
    const decoded32 = decodePngRgba(png32!);
    expect(decoded32.width).toBe(48);
    expect(decoded32.height).toBe(48);
    // BGRA (200, 100, 50, 180) -> RGBA (50, 100, 200, 180)
    expect([...decoded32.rgba.subarray(0, 4)]).toEqual([50, 100, 200, 180]);

    // Legacy 32-bit 0-alpha with non-uniform AND mask: 0b01010101 (0x55) makes
    // even x opaque (bit=0 -> alpha=255) and odd x transparent (bit=1 -> alpha=0).
    const dib32Legacy = buildDib32(32, 32, 0, 0x55);
    const icoLegacy = buildIco([{ width: 32, height: 32, bitCount: 32, payload: dib32Legacy }]);
    const pngLegacy = extractIcoPng(icoLegacy);
    expect(pngLegacy).toBeDefined();
    const decodedLegacy = decodePngRgba(pngLegacy!);
    expect(decodedLegacy.width).toBe(32);
    expect([...decodedLegacy.rgba.subarray(0, 4)]).toEqual([50, 100, 200, 255]);
    expect([...decodedLegacy.rgba.subarray(4, 8)]).toEqual([50, 100, 200, 0]);

    // 24-bit BGR (10, 20, 30) with non-uniform AND mask 0x55 -> RGBA (30, 20, 10, 255/0).
    const dib24 = buildDib24(16, 16, 0x55);
    const ico24 = buildIco([{ width: 16, height: 16, bitCount: 24, payload: dib24 }]);
    const png24 = extractIcoPng(ico24);
    expect(png24).toBeDefined();
    const decoded24 = decodePngRgba(png24!);
    expect(decoded24.width).toBe(16);
    expect([...decoded24.rgba.subarray(0, 4)]).toEqual([30, 20, 10, 255]);
    expect([...decoded24.rgba.subarray(4, 8)]).toEqual([30, 20, 10, 0]);
  });

  it.each([false, true])("extracts RT_GROUP_ICON -> RT_ICON from PE (pePlus=%s) using bounded slice reads", async (pePlus) => {
    const dib48 = buildDib32(48, 48, 255);
    const png128 = makeSolidPng(128, 128);
    const peBytes = buildMinimalPeWithIcons(pePlus, [
      { id: 1, width: 48, height: 48, bitCount: 32, payload: dib48 },
      { id: 2, width: 128, height: 128, bitCount: 32, payload: png128 },
    ]);
    // Pad the end with 2 MiB of zero bytes to confirm slice reads never load the whole binary.
    const padded = Buffer.concat([peBytes, Buffer.alloc(2 * 1024 * 1024)]);
    const baseReader = bufferSliceReader(padded);
    let totalBytesRead = 0;
    const countingReader: BinarySliceReader = {
      size: baseReader.size,
      async read(offset: number, length: number): Promise<Buffer> {
        const chunk = await baseReader.read(offset, length);
        totalBytesRead += chunk.length;
        return chunk;
      },
    };

    const extracted = await extractPeIconPngFromReader(countingReader, 96);
    expect(extracted).toBeDefined();
    expect(isPngBuffer(extracted!)).toBe(true);
    expect(extracted!.readUInt32BE(16)).toBe(128);
    expect(totalBytesRead).toBeLessThan(8192);
  });

  it("property: ICO extraction always selects the smallest PNG >= minWidth (or largest below) regardless of order", () => {
    const widthsArb = fc.uniqueArray(fc.constantFrom(16, 24, 32, 48, 64, 96, 128, 256), {
      minLength: 1,
      maxLength: 6,
    });
    fc.assert(
      fc.property(widthsArb, (widths) => {
        const minWidth = 96;
        const ico = buildIco(
          widths.map((w) => ({ width: w, height: w, bitCount: 32, payload: makeSolidPng(w, w) })),
        );
        const extracted = extractIcoPng(ico, minWidth);
        expect(extracted).toBeDefined();
        const above = widths.filter((w) => w >= minWidth).sort((a, b) => a - b);
        const expectedWidth = above[0] ?? Math.max(...widths);
        expect(extracted!.readUInt32BE(16)).toBe(expectedWidth);
      }),
      { numRuns: 40 },
    );
  });

  it("property: arbitrary/malformed buffers never throw in ICNS, ICO, or PE icon extractors", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ minLength: 0, maxLength: 512 }), async (raw) => {
        const buf = Buffer.from(raw);
        expect(() => extractIcnsPng(buf)).not.toThrow();
        expect(() => extractIcoPng(buf)).not.toThrow();
        await expect(extractPeIconPngFromReader(bufferSliceReader(buf))).resolves.toBeUndefined();
      }),
      { numRuns: 50 },
    );
  });
});
