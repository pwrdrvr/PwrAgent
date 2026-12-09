// CPACE-X25519-SHA512 implementation following draft-irtf-cfrg-cpace-21
// (Sections 5, 6.3, 7.2, 8.1, 8.2, and Appendix A.5).
//
// Primitives:
// - X25519 scalar multiplication: Node's audited OpenSSL `diffieHellman`.
// - Hash function H: Node's audited OpenSSL `SHA-512` (s_in_bytes = 128).
// - Elligator 2 map-to-curve over GF(2^255 - 19): constant-time 16-limb
//   field arithmetic (no secret-dependent branches or BigInt variable-time limbs).

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export const CPACE255_DSI = Buffer.from("CPace255", "ascii");
export const CPACE255_DSI_ISK = Buffer.from("CPace255_ISK", "ascii");
export const CPACE255_FIELD_SIZE_BYTES = 32;
export const CPACE255_HASH_BLOCK_BYTES = 128; // SHA-512 input block size

const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const ZERO_32 = Buffer.alloc(32);

// Curve25519 Montgomery parameter A = 486662 = 7 * 65536 + 27910.
// In GF(2^255 - 19), A / 2 = 243331 = 3 * 65536 + 46723.
const CURVE25519_A_LO = 27910;
const CURVE25519_A_HI = 7;
const CURVE25519_HALF_A_LO = 46723;
const CURVE25519_HALF_A_HI = 3;

/**
 * LEB128 length-prefix encoding (`prepend_len` from draft-irtf-cfrg-cpace-21
 * Section 6.3).
 */
export function prependLen(data: Buffer): Buffer {
  const bytes: number[] = [];
  let len = data.length;
  while (true) {
    if (len < 128) {
      bytes.push(len);
      break;
    }
    bytes.push((len & 0x7f) | 0x80);
    len = Math.floor(len / 128);
  }
  return Buffer.concat([Buffer.from(bytes), data]);
}

/**
 * Unambiguous length-value concatenation (`lv_cat` from
 * draft-irtf-cfrg-cpace-21 Section 6.3).
 */
export function lvCat(...chunks: readonly Buffer[]): Buffer {
  return Buffer.concat(chunks.map((chunk) => prependLen(chunk)));
}

/**
 * Computes `generator_string(DSI, PRS, CI, sid, s_in_bytes)` per
 * draft-irtf-cfrg-cpace-21 Section 8.1.
 */
export function buildCpaceGeneratorString(params: {
  dsi?: Buffer;
  prs: Buffer;
  ci: Buffer;
  sid: Buffer;
  blockSizeBytes?: number;
}): Buffer {
  const dsi = params.dsi ?? CPACE255_DSI;
  const blockSizeBytes = params.blockSizeBytes ?? CPACE255_HASH_BLOCK_BYTES;
  const dsiEncoded = prependLen(dsi);
  const prsEncoded = prependLen(params.prs);
  const lenZpad = Math.max(
    0,
    blockSizeBytes - prsEncoded.length - dsiEncoded.length - 1,
  );
  const zpad = Buffer.alloc(lenZpad);
  return Buffer.concat([
    dsiEncoded,
    prsEncoded,
    prependLen(zpad),
    prependLen(params.ci),
    prependLen(params.sid),
  ]);
}

// ---------------------------------------------------------------------------
// Constant-time GF(2^255 - 19) field arithmetic (16 x 16-bit limbs in Float64)
// ---------------------------------------------------------------------------

type FieldElement = Float64Array;

function feZero(): FieldElement {
  return new Float64Array(16);
}

function feFromSmall(lo: number, hi = 0): FieldElement {
  const o = feZero();
  o[0] = lo;
  o[1] = hi;
  return o;
}

function feCarry(o: FieldElement): void {
  for (let i = 0; i < 16; i += 1) {
    o[i] = o[i]! + 65536;
    const c = Math.floor(o[i]! / 65536);
    if (i < 15) {
      o[i + 1] = o[i + 1]! + (c - 1);
    } else {
      o[0] = o[0]! + 38 * (c - 1);
    }
    o[i] = o[i]! - c * 65536;
  }
}

function feAdd(o: FieldElement, a: FieldElement, b: FieldElement): void {
  for (let i = 0; i < 16; i += 1) {
    o[i] = a[i]! + b[i]!;
  }
}

function feSub(o: FieldElement, a: FieldElement, b: FieldElement): void {
  for (let i = 0; i < 16; i += 1) {
    o[i] = a[i]! - b[i]!;
  }
}

function feMul(o: FieldElement, a: FieldElement, b: FieldElement): void {
  const t = new Float64Array(31);
  for (let i = 0; i < 16; i += 1) {
    const ai = a[i]!;
    for (let j = 0; j < 16; j += 1) {
      t[i + j] = t[i + j]! + ai * b[j]!;
    }
  }
  for (let i = 0; i < 15; i += 1) {
    t[i] = t[i]! + 38 * t[i + 16]!;
  }
  for (let i = 0; i < 16; i += 1) {
    o[i] = t[i]!;
  }
  feCarry(o);
  feCarry(o);
}

function feSq(o: FieldElement, a: FieldElement): void {
  feMul(o, a, a);
}

function feCswap(p: FieldElement, q: FieldElement, swapBit: number): void {
  const mask = ~(swapBit - 1);
  for (let i = 0; i < 16; i += 1) {
    const t = mask & ((p[i]! | 0) ^ (q[i]! | 0));
    p[i] = (p[i]! | 0) ^ t;
    q[i] = (q[i]! | 0) ^ t;
  }
}

/**
 * Decodes a 32-byte little-endian u-coordinate per RFC 7748 `decodeUCoordinate`
 * (clears bit #255).
 */
function feUnpack255(bytes: Buffer): FieldElement {
  const o = feZero();
  for (let i = 0; i < 16; i += 1) {
    o[i] = bytes[2 * i]! + (bytes[2 * i + 1]! << 8);
  }
  o[15] = o[15]! & 0x7fff;
  return o;
}

/**
 * Canonically encodes a field element mod (2^255 - 19) to 32-byte little-endian
 * in constant time (TweetNaCl `pack25519`).
 */
function fePack255(n: FieldElement): Buffer {
  const t = new Float64Array(n);
  const m = feZero();
  feCarry(t);
  feCarry(t);
  feCarry(t);
  for (let j = 0; j < 2; j += 1) {
    m[0] = t[0]! - 0xffed;
    for (let i = 1; i < 15; i += 1) {
      m[i] = t[i]! - 0xffff - ((m[i - 1]! >> 16) & 1);
      m[i - 1] = m[i - 1]! & 0xffff;
    }
    m[15] = t[15]! - 0x7fff - ((m[14]! >> 16) & 1);
    const borrow = (m[15]! >> 16) & 1;
    m[14] = m[14]! & 0xffff;
    feCswap(t, m, 1 - borrow);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 16; i += 1) {
    out[2 * i] = t[i]! & 0xff;
    out[2 * i + 1] = (t[i]! >> 8) & 0xff;
  }
  return out;
}

/**
 * Computes `a^(2^255 - 21) = a^(-1) mod p` in constant time.
 */
function feInv(o: FieldElement, input: FieldElement): void {
  const c = new Float64Array(input);
  // Exponent p - 2 = 2^255 - 21: bits 0..254 are all 1 except bits 2 and 4.
  for (let a = 253; a >= 0; a -= 1) {
    feSq(c, c);
    if (a !== 2 && a !== 4) {
      feMul(c, c, input);
    }
  }
  for (let i = 0; i < 16; i += 1) {
    o[i] = c[i]!;
  }
}

/**
 * Computes the Legendre symbol `a^((p - 1) / 2) = a^(2^254 - 10) mod p` in
 * constant time. Returns +1 if `a` is a nonzero square, -1 (i.e. p - 1) if
 * non-square, or 0 if `a === 0`.
 */
function feLegendre(o: FieldElement, input: FieldElement): void {
  const c = new Float64Array(input);
  // Exponent (p - 1) / 2 = 2^254 - 10 = 0x3fff...fff6.
  // Bit 253 is 1 (initial value `c = input`), bits 252..0 are all 1 except
  // bits 0 and 3 (since 0x6 = 0b0110 has 0 at bit 0 and bit 3).
  for (let a = 252; a >= 0; a -= 1) {
    feSq(c, c);
    if (a !== 0 && a !== 3) {
      feMul(c, c, input);
    }
  }
  for (let i = 0; i < 16; i += 1) {
    o[i] = c[i]!;
  }
}

/**
 * Elligator 2 map onto Curve25519 Montgomery u-coordinate per
 * draft-irtf-cfrg-cpace-21 Section 8.2 and Appendix A.5 (`Z = 2`, `A = 486662`,
 * `q = 2^255 - 19`). Constant-time.
 */
export function elligator2Curve25519(uBytes: Buffer): Buffer {
  if (uBytes.length !== CPACE255_FIELD_SIZE_BYTES) {
    throw new Error("Elligator 2 input must be 32 bytes.");
  }
  const r = feUnpack255(uBytes);
  const one = feFromSmall(1);
  const A = feFromSmall(CURVE25519_A_LO, CURVE25519_A_HI);
  const halfA = feFromSmall(CURVE25519_HALF_A_LO, CURVE25519_HALF_A_HI);
  const zero = feZero();

  // denom = 1 + 2 * r^2 (never 0 in GF(2^255 - 19) since -1/2 is non-square).
  const r2 = feZero();
  feSq(r2, r);
  const twoR2 = feZero();
  feAdd(twoR2, r2, r2);
  const denom = feZero();
  feAdd(denom, one, twoR2);
  feCarry(denom);

  // v = -A / (1 + 2 * r^2)
  const negA = feZero();
  feSub(negA, zero, A);
  feCarry(negA);
  const invDenom = feZero();
  feInv(invDenom, denom);
  const v = feZero();
  feMul(v, negA, invDenom);

  // rhs = v^3 + A * v^2 + v
  const v2 = feZero();
  feSq(v2, v);
  const v3 = feZero();
  feMul(v3, v2, v);
  const av2 = feZero();
  feMul(av2, A, v2);
  const rhs = feZero();
  feAdd(rhs, v3, av2);
  feAdd(rhs, rhs, v);
  feCarry(rhs);

  // epsilon = rhs^((p - 1) / 2) in {+1, -1}
  const eps = feZero();
  feLegendre(eps, rhs);

  // x = epsilon * v - (1 - epsilon) * (A / 2)
  const epsV = feZero();
  feMul(epsV, eps, v);
  const oneMinusEps = feZero();
  feSub(oneMinusEps, one, eps);
  feCarry(oneMinusEps);
  const shift = feZero();
  feMul(shift, oneMinusEps, halfA);
  const x = feZero();
  feSub(x, epsV, shift);
  return fePack255(x);
}

/**
 * Computes `G_X25519.calculate_generator(SHA-512, PRS, CI, sid)` per
 * draft-irtf-cfrg-cpace-21 Section 8.2.
 */
export function calculateCpace255Generator(params: {
  prs: Buffer;
  ci: Buffer;
  sid: Buffer;
}): Buffer {
  const genStr = buildCpaceGeneratorString({
    dsi: CPACE255_DSI,
    prs: params.prs,
    ci: params.ci,
    sid: params.sid,
    blockSizeBytes: CPACE255_HASH_BLOCK_BYTES,
  });
  let digest: Buffer | undefined;
  try {
    digest = createHash("sha512").update(genStr).digest();
    return elligator2Curve25519(digest.subarray(0, CPACE255_FIELD_SIZE_BYTES));
  } finally {
    genStr.fill(0);
    digest?.fill(0);
  }
}

export function sampleCpace255Scalar(): Buffer {
  return randomBytes(CPACE255_FIELD_SIZE_BYTES);
}

/**
 * Computes `G_X25519.scalar_mult_vfy(scalar, point) = X25519(scalar, point)`
 * using Node's audited OpenSSL X25519 implementation.
 *
 * Returns `null` when the output is the all-zero neutral element (abort
 * condition for low-order points per draft-irtf-cfrg-cpace-21 Section 8.2.1).
 */
export function cpace255ScalarMultVfy(
  scalar: Buffer,
  point: Buffer,
): Buffer | null {
  if (
    scalar.length !== CPACE255_FIELD_SIZE_BYTES
    || point.length !== CPACE255_FIELD_SIZE_BYTES
  ) {
    return null;
  }
  const pkcs8Der = Buffer.concat([X25519_PKCS8_PREFIX, scalar]);
  try {
    const privateKey = createPrivateKey({
      key: pkcs8Der,
      format: "der",
      type: "pkcs8",
    });
    const publicKey = createPublicKey({
      key: Buffer.concat([X25519_SPKI_PREFIX, point]),
      format: "der",
      type: "spki",
    });
    const out = diffieHellman({ privateKey, publicKey });
    if (out.length !== CPACE255_FIELD_SIZE_BYTES || timingSafeEqual(out, ZERO_32)) {
      return null;
    }
    return out;
  } catch {
    return null;
  } finally {
    pkcs8Der.fill(0);
  }
}

/**
 * Computes `transcript_ir(Ya, ADa, Yb, ADb) = lv_cat(Ya, ADa, Yb, ADb)` and
 * `ISK = SHA-512(lv_cat("CPace255_ISK", sid, K) || transcript_ir(Ya, ADa, Yb, ADb))`
 * per draft-irtf-cfrg-cpace-21 Section 7.2 (initiator/responder mode).
 */
export function deriveCpace255Isk(params: {
  sid: Buffer;
  k: Buffer;
  ya: Buffer;
  ada: Buffer;
  yb: Buffer;
  adb: Buffer;
}): Buffer {
  const transcriptIr = lvCat(params.ya, params.ada, params.yb, params.adb);
  const header = lvCat(CPACE255_DSI_ISK, params.sid, params.k);
  const iskInput = Buffer.concat([header, transcriptIr]);
  try {
    return createHash("sha512").update(iskInput).digest();
  } finally {
    header.fill(0);
    iskInput.fill(0);
  }
}
