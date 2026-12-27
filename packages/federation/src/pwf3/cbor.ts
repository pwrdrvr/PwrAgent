import { createHash } from "node:crypto";
import type { DetCbor, Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { check, encodeBytes, failure, MAX_STREAMED_CBOR_BYTES } from "./cbor-values";

export {
  CborSizeError, DOMAIN_READ_CHUNK_BYTES, MAX_STREAMED_CBOR_BYTES,
  check, decodeCbor, decodeStreamedCbor, failure, isCanonicalCbor,
} from "./cbor-values";

export function revision(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest();
}

// Integer-only profile. Large integers retain all 64 bits through bigint.
export function encodeCbor(value: DetCbor): Buffer {
  return encodeBuffer(value, 0);
}

export function encodeStreamedCbor(value: DetCbor, budget = MAX_STREAMED_CBOR_BYTES, initialDepth = 0): Buffer {
  const data = encodeBytes(value, initialDepth, budget, MAX_STREAMED_CBOR_BYTES);
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

export function encodePageRow(value: DetCbor): Buffer {
  // The response map and items array each consume one nesting level.
  return encodeBuffer(value, 2);
}

export function encodeStringTable(ids: readonly string[], budget: number): Buffer {
  const bytes = encodeBuffer(ids, 1, budget);
  check(new Set(ids).size === ids.length);
  return bytes;
}

function encodeBuffer(value: DetCbor, initialDepth: number, budget?: number) {
  const data = encodeBytes(value, initialDepth, budget);
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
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
