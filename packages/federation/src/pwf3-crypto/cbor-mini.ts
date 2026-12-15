import { type Bytes, check, join } from "./errors";

// Minimal fail-closed RFC 8949 §4.2 Deterministic CBOR codec for PWF3
// handshake envelopes (unsigned integers, byte strings, UTF-8 text strings,
// and strictly sorted integer-keyed maps).

const utf8Decoder = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });
const MAX_UINT64 = (1n << 64n) - 1n;

function encodeHead(major: number, value: number | bigint): Buffer {
  const n = typeof value === "bigint" ? value : BigInt(value);
  check(n >= 0n && n <= MAX_UINT64, "invalid CBOR integer");
  const prefix = major << 5;
  if (n < 24n) return Buffer.from([prefix | Number(n)]);
  if (n <= 0xffn) return Buffer.from([prefix | 24, Number(n)]);
  if (n <= 0xffffn) {
    const out = Buffer.alloc(3);
    out[0] = prefix | 25;
    out.writeUInt16BE(Number(n), 1);
    return out;
  }
  if (n <= 0xffffffffn) {
    const out = Buffer.alloc(5);
    out[0] = prefix | 26;
    out.writeUInt32BE(Number(n), 1);
    return out;
  }
  const out = Buffer.alloc(9);
  out[0] = prefix | 27;
  out.writeBigUInt64BE(n, 1);
  return out;
}

export function cborUint(value: number | bigint): Buffer {
  if (typeof value === "number") {
    check(Number.isSafeInteger(value) && value >= 0, "invalid CBOR uint");
  }
  return encodeHead(0, value);
}

export function cborBytes(value: Bytes): Buffer {
  return join(encodeHead(2, value.length), value);
}

export function cborText(value: string): Buffer {
  const bytes = Buffer.from(value, "utf8");
  return join(encodeHead(3, bytes.length), bytes);
}

export function cborUintMap(entries: readonly (readonly [number, Buffer])[]): Buffer {
  const sorted = [...entries].sort(([a], [b]) => a - b);
  const parts: Buffer[] = [encodeHead(5, sorted.length)];
  let previous = -1;
  for (const [key, encodedValue] of sorted) {
    check(Number.isSafeInteger(key) && key >= 0 && key > previous, "non-canonical CBOR map key");
    previous = key;
    parts.push(cborUint(key), encodedValue);
  }
  return Buffer.concat(parts);
}

export function cborProfileMap(profiles: ReadonlyMap<number, number>): Buffer {
  check(profiles.size <= 512, "too many profiles");
  const entries: [number, Buffer][] = [];
  for (const [id, version] of profiles) {
    check(Number.isInteger(id) && id >= 0 && id <= 0xffff, "invalid profile id");
    check(Number.isInteger(version) && version >= 0 && version <= 0xffff, "invalid profile version");
    entries.push([id, cborUint(version)]);
  }
  return cborUintMap(entries);
}

export class CborReader {
  private offset = 0;

  constructor(private readonly data: Buffer) {}

  private readHead(expectedMajor: number): bigint {
    check(this.offset < this.data.length, "truncated CBOR");
    const initial = this.data.readUInt8(this.offset++);
    const major = initial >> 5;
    const ai = initial & 0x1f;
    check(major === expectedMajor, "unexpected CBOR major type");
    if (ai < 24) return BigInt(ai);
    if (ai === 24) {
      check(this.offset + 1 <= this.data.length, "truncated CBOR");
      const value = this.data.readUInt8(this.offset++);
      check(value >= 24, "non-canonical CBOR length");
      return BigInt(value);
    }
    if (ai === 25) {
      check(this.offset + 2 <= this.data.length, "truncated CBOR");
      const value = this.data.readUInt16BE(this.offset);
      this.offset += 2;
      check(value >= 0x100, "non-canonical CBOR length");
      return BigInt(value);
    }
    if (ai === 26) {
      check(this.offset + 4 <= this.data.length, "truncated CBOR");
      const value = this.data.readUInt32BE(this.offset);
      this.offset += 4;
      check(value >= 0x10000, "non-canonical CBOR length");
      return BigInt(value);
    }
    if (ai === 27) {
      check(this.offset + 8 <= this.data.length, "truncated CBOR");
      const value = this.data.readBigUInt64BE(this.offset);
      this.offset += 8;
      check(value >= 0x100000000n, "non-canonical CBOR length");
      return value;
    }
    check(false, "unsupported CBOR additional info");
  }

  readUint64(): bigint {
    return this.readHead(0);
  }

  readSmallUint(max: number): number {
    const value = this.readHead(0);
    check(value <= BigInt(max), "CBOR integer out of range");
    return Number(value);
  }

  readBytes(maxLen = 65536): Buffer {
    const len = this.readHead(2);
    check(len <= BigInt(maxLen), "CBOR byte string too large");
    const size = Number(len);
    check(this.offset + size <= this.data.length, "truncated CBOR");
    const slice = this.data.subarray(this.offset, this.offset + size);
    this.offset += size;
    return Buffer.from(slice);
  }

  readText(maxLen = 128): string {
    const len = this.readHead(3);
    check(len <= BigInt(maxLen), "CBOR text string too large");
    const size = Number(len);
    check(this.offset + size <= this.data.length, "truncated CBOR");
    const slice = this.data.subarray(this.offset, this.offset + size);
    this.offset += size;
    try {
      return utf8Decoder.decode(slice);
    } catch {
      check(false, "invalid UTF-8");
    }
  }

  readMapHeader(maxEntries = 512): number {
    const len = this.readHead(5);
    check(len <= BigInt(maxEntries), "CBOR map too large");
    return Number(len);
  }

  readProfileMap(): Map<number, number> {
    const count = this.readMapHeader(512);
    const result = new Map<number, number>();
    let previous = -1;
    for (let i = 0; i < count; i++) {
      const id = this.readSmallUint(0xffff);
      check(id > previous, "non-canonical profile map order");
      previous = id;
      const version = this.readSmallUint(0xffff);
      result.set(id, version);
    }
    return result;
  }

  finish(): void {
    check(this.offset === this.data.length, "trailing CBOR bytes");
  }
}
