import { createHash } from "node:crypto";
import {
  WireErrorCode, wireRetryable, type DetCbor, type Pwf3IpcResult,
} from "@pwragent/shared/contracts/pwf3";

export function failure(code: WireErrorCode = WireErrorCode.ERR_PROTOCOL_VIOLATION) {
  return { ok: false, error: { code, retryable: wireRetryable[code] } } as const;
}

export function check(condition: unknown): asserts condition {
  if (!condition) throw new RangeError("Invalid PWF3 value");
}

const maxBytes = 256 * 1024;
const maxDepth = 64;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function revision(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest();
}

export class CborSizeError extends RangeError {}

// Integer-only profile. Large integers retain all 64 bits through bigint.
export function encodeCbor(value: DetCbor): Buffer {
  return encodeAtDepth(value, 0);
}

export function encodePageRow(value: DetCbor): Buffer {
  // The response map and items array each consume one nesting level.
  return encodeAtDepth(value, 2);
}

export function encodeStringTable(ids: readonly string[], budget: number): Buffer {
  const bytes = encodeAtDepth(ids, 1, budget);
  check(new Set(ids).size === ids.length);
  return bytes;
}

function encodeAtDepth(value: DetCbor, initialDepth: number, budget = maxBytes): Buffer {
  check(Number.isSafeInteger(budget) && budget <= maxBytes);
  function checkSize(size: number) {
    if (size > budget) throw new CborSizeError("CBOR byte limit exceeded");
  }

  const bytes: number[] = [];
  function head(major: number, n: bigint) {
    check(n >= 0n && n <= 0xffffffffffffffffn);
    if (n < 24n) {
      bytes.push(major * 32 + Number(n));
      return;
    }
    const power = n <= 255n ? 0 : n <= 65535n ? 1 : n <= 0xffffffffn ? 2 : 3;
    bytes.push(major * 32 + 24 + power);
    for (let i = (1 << power) - 1; i >= 0; i--) {
      bytes.push(Number((n >> BigInt(i * 8)) & 255n));
    }
  }

  function write(item: DetCbor, depth: number) {
    check(depth <= maxDepth);
    checkSize(bytes.length + 1);
    if (item === null || typeof item === "boolean") {
      bytes.push(item === null ? 246 : item ? 245 : 244);
    } else if (typeof item === "number" || typeof item === "bigint") {
      check(typeof item === "bigint" || Number.isSafeInteger(item));
      const n = BigInt(item);
      if (n < 0n) head(1, -1n - n);
      else head(0, n);
    } else if (typeof item === "string" || item instanceof Uint8Array) {
      checkSize(bytes.length + item.length);
      const data = typeof item === "string" ? Buffer.from(item) : item;
      if (typeof item === "string") check(utf8.decode(data) === item);
      head(typeof item === "string" ? 3 : 2, BigInt(data.length));
      checkSize(bytes.length + data.length);
      for (const byte of data) bytes.push(byte);
    } else if (Array.isArray(item)) {
      head(4, BigInt(item.length));
      for (const child of item) write(child, depth + 1);
    } else {
      check(item instanceof Map);
      checkSize(bytes.length + 2 * item.size);
      head(5, BigInt(item.size));
      for (const key of [...item.keys()].sort((a, b) => a - b)) {
        check(Number.isSafeInteger(key) && key >= 0);
        head(0, BigInt(key));
        write(item.get(key), depth + 1);
      }
    }
    checkSize(bytes.length);
  }
  write(value, initialDepth);
  return Buffer.from(bytes);
}

export function decodeCbor(bytes: Uint8Array): Pwf3IpcResult<DetCbor> {
  return parseCbor(bytes, true);
}

// Raw frame handling only needs canonicality. Share all checks with the
// decoder while skipping the result tree and binary views.
export function isCanonicalCbor(bytes: Uint8Array): boolean {
  return parseCbor(bytes, false).ok;
}

function parseCbor(bytes: Uint8Array, materialize: boolean): Pwf3IpcResult<DetCbor> {
  if (bytes.length > maxBytes) return failure(WireErrorCode.ERR_FRAME_TOO_LARGE);
  let offset = 0;
  function read(depth: number): DetCbor {
    check(depth <= maxDepth && offset < bytes.length);
    const initial = bytes[offset++];
    if (initial === 244 || initial === 245) return initial === 245;
    if (initial === 246) return null;
    const major = initial >> 5;
    const info = initial & 31;
    check(major <= 5 && info <= 27);
    let value = BigInt(info);
    if (info >= 24) {
      const width = 1 << (info - 24);
      check(offset + width <= bytes.length);
      value = 0n;
      for (let i = 0; i < width; i++) value = value * 256n + BigInt(bytes[offset++]);
      check(value >= [24n, 256n, 65536n, 4294967296n][info - 24]);
    }
    if (major <= 1) {
      const signed = major === 0 ? value : -1n - value;
      return Number.isSafeInteger(Number(signed)) ? Number(signed) : signed;
    }
    // Every child consumes at least one byte. Never allocate from a claimed length.
    check(value <= BigInt(bytes.length - offset));
    const length = Number(value);
    if (major <= 3) {
      const start = offset;
      offset += length;
      if (major === 2 && !materialize) return null;
      const data = bytes.subarray(start, offset);
      return major === 2 ? data : utf8.decode(data);
    }
    if (major === 4) {
      const items: DetCbor[] | null = materialize ? [] : null;
      for (let i = 0; i < length; i++) {
        const item = read(depth + 1);
        items?.push(item);
      }
      return items;
    }
    const fields = materialize ? new Map<number, DetCbor>() : null;
    let last = -1;
    for (let i = 0; i < length; i++) {
      const key = read(depth + 1);
      check(typeof key === "number" && key > last);
      last = key;
      const item = read(depth + 1);
      fields?.set(key, item);
    }
    return fields;
  }
  try {
    const value = read(0);
    check(offset === bytes.length);
    return { ok: true, value };
  } catch {
    return failure();
  }
}

type Variants<T> = ReadonlyMap<number, (fields: ReadonlyMap<number, DetCbor>) => T>;

export function forwardCompatibleUnion<T>(item: DetCbor, variants: Variants<T>): Pwf3IpcResult<T | undefined> {
  try {
    check(item instanceof Map);
    const tag = item.get(1);
    check(Number.isSafeInteger(tag) && tag >= 0);
    const decode = variants.get(tag);
    if (!decode) return { ok: true, value: undefined };
    const value = decode(item);
    check(value !== undefined);
    return { ok: true, value };
  } catch {
    return failure();
  }
}

export function forwardCompatibleArray<T>(items: DetCbor, variants: Variants<T>): Pwf3IpcResult<T[]> {
  if (!Array.isArray(items)) return failure();
  const value: T[] = [];
  for (const item of items) {
    const result = forwardCompatibleUnion(item, variants);
    if (!result.ok) return result;
    if (result.value !== undefined) value.push(result.value);
  }
  return { ok: true, value };
}
