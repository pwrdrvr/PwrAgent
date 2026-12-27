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
export const MAX_STREAMED_CBOR_BYTES = 32 * 1024 * 1024;
export const DOMAIN_READ_CHUNK_BYTES = 240 * 1024;
const maxDepth = 64;
const encoder = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class CborSizeError extends RangeError {}

export function encodeBytes(value: DetCbor, initialDepth = 0, budget = maxBytes, maxBudget = maxBytes) {
  check(Number.isSafeInteger(budget) && budget >= 0 && budget <= maxBudget && maxBudget <= MAX_STREAMED_CBOR_BYTES);
  function checkSize(size: number) {
    if (size > budget) throw new CborSizeError("CBOR byte limit exceeded");
  }

  // Payloads reach 256 KiB, so copy whole ranges. A number[] costs several
  // operations and eight bytes for each byte written.
  let bytes = new Uint8Array(256);
  let size = 0;
  function reserve(count: number) {
    if (size + count > bytes.length) {
      const grown = new Uint8Array(Math.max(size + count, bytes.length * 2));
      grown.set(bytes.subarray(0, size));
      bytes = grown;
    }
  }
  function push(byte: number) {
    reserve(1);
    bytes[size++] = byte;
  }
  function head(major: number, n: bigint) {
    check(n >= 0n && n <= 0xffffffffffffffffn);
    if (n < 24n) {
      push(major * 32 + Number(n));
      return;
    }
    const power = n <= 255n ? 0 : n <= 65535n ? 1 : n <= 0xffffffffn ? 2 : 3;
    push(major * 32 + 24 + power);
    for (let i = (1 << power) - 1; i >= 0; i--) {
      push(Number((n >> BigInt(i * 8)) & 255n));
    }
  }

  function write(item: DetCbor, depth: number) {
    check(depth <= maxDepth);
    checkSize(size + 1);
    if (item === null || typeof item === "boolean") {
      push(item === null ? 246 : item ? 245 : 244);
    } else if (typeof item === "number" || typeof item === "bigint") {
      check(typeof item === "bigint" || Number.isSafeInteger(item));
      const n = BigInt(item);
      if (n < 0n) head(1, -1n - n);
      else head(0, n);
    } else if (typeof item === "string" || item instanceof Uint8Array) {
      checkSize(size + item.length);
      const data = typeof item === "string" ? encoder.encode(item) : item;
      if (typeof item === "string") check(utf8.decode(data) === item);
      head(typeof item === "string" ? 3 : 2, BigInt(data.length));
      checkSize(size + data.length);
      reserve(data.length);
      bytes.set(data, size);
      size += data.length;
    } else if (Array.isArray(item)) {
      head(4, BigInt(item.length));
      for (const child of item) write(child, depth + 1);
    } else {
      check(item instanceof Map);
      checkSize(size + 2 * item.size);
      head(5, BigInt(item.size));
      for (const key of [...item.keys()].sort((a, b) => a - b)) {
        check(Number.isSafeInteger(key) && key > 0);
        head(0, BigInt(key));
        write(item.get(key), depth + 1);
      }
    }
    checkSize(size);
  }
  write(value, initialDepth);
  return bytes.slice(0, size);
}

export function decodeCbor(bytes: Uint8Array): Pwf3IpcResult<DetCbor> {
  return parseCbor(bytes, true, maxBytes, WireErrorCode.ERR_FRAME_TOO_LARGE);
}

export function decodeStreamedCbor(bytes: Uint8Array, budget = MAX_STREAMED_CBOR_BYTES): Pwf3IpcResult<DetCbor> {
  if (!Number.isSafeInteger(budget) || budget < 0 || budget > MAX_STREAMED_CBOR_BYTES) return failure();
  return parseCbor(bytes, true, budget, WireErrorCode.ERR_ITEM_TOO_LARGE);
}

// Raw frame handling only needs canonicality. Share all checks with the
// decoder while skipping the result tree and binary views.
export function isCanonicalCbor(bytes: Uint8Array): boolean {
  return parseCbor(bytes, false, maxBytes, WireErrorCode.ERR_FRAME_TOO_LARGE).ok;
}

function parseCbor(
  bytes: Uint8Array,
  materialize: boolean,
  limit = maxBytes,
  tooLarge: WireErrorCode = WireErrorCode.ERR_FRAME_TOO_LARGE,
): Pwf3IpcResult<DetCbor> {
  if (bytes.length > limit) return failure(tooLarge);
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
    let last = 0;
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
