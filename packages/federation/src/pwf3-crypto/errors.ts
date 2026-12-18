import { createHash, timingSafeEqual } from "node:crypto";

export class Pwf3CryptoError extends Error {}

export function check(ok: unknown, reason = "authentication failed"): asserts ok {
  if (!ok) throw new Pwf3CryptoError(reason);
}

export type Bytes = Uint8Array;

export function fixed(value: Bytes, size = 32) {
  check(value.length === size, "invalid field size");
  return value;
}

export function join(...fields: (Bytes | string)[]) {
  return Buffer.concat(fields.map(field => typeof field === "string" ? Buffer.from(field) : field));
}

export function hash(...fields: (Bytes | string)[]) {
  const h = createHash("sha256");
  for (const field of fields) h.update(field);
  return h.digest();
}

export function u64(value: bigint) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(value);
  return bytes;
}

export function lp(value: string | Bytes) {
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  const size = Buffer.alloc(2);
  size.writeUInt16BE(bytes.length);
  return join(size, bytes);
}

export function equalSecret(a: Bytes, b: Bytes) {
  return a.length === b.length && timingSafeEqual(a, b);
}

export function once<T, R>(run: (input: T) => R) {
  let used = false;
  return (input: T) => {
    check(!used, "exchange consumed");
    used = true;
    return run(input);
  };
}
