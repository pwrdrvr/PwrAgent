import { type Bytes, fixed } from "./errors";

// Constant-time GF(2^255 - 19) Elligator 2 map-to-curve for CPace255
// (draft-irtf-cfrg-cpace-17 §7.2, Appendix A.5).
//
// Uses fixed 16-limb radix-2^16 arithmetic in Float64Array (TweetNaCl gf style)
// with fixed public-exponent addition chains, branchless conditional selects,
// constant-time canonical reduction, and scratch-buffer zeroization. Zero BigInt
// operations or secret-dependent branches are used.

function gf(init?: readonly number[]): Float64Array {
  const r = new Float64Array(16);
  if (init) {
    for (let i = 0; i < init.length; i++) r[i] = init[i]!;
  }
  return r;
}

const FE_ONE = gf([1]);
// Montgomery curve constant A = 486662 = 0x076d06
const FE_A = gf([0x6d06, 0x0007]);
// -A mod (2^255 - 19) = p - 486662
const FE_NEG_A = gf([
  0x92e7, 0xfff8, 0xffff, 0xffff, 0xffff, 0xffff, 0xffff, 0xffff,
  0xffff, 0xffff, 0xffff, 0xffff, 0xffff, 0xffff, 0xffff, 0x7fff,
]);
// -(A / 2) mod (2^255 - 19) = p - 243331
const FE_NEG_HALF_A = gf([
  0x496a, 0xfffc, 0xffff, 0xffff, 0xffff, 0xffff, 0xffff, 0xffff,
  0xffff, 0xffff, 0xffff, 0xffff, 0xffff, 0xffff, 0xffff, 0x7fff,
]);

const ONE_BYTES = Buffer.alloc(32);
ONE_BYTES[0] = 1;

const P_MINUS_1_BYTES = Buffer.alloc(32, 0xff);
P_MINUS_1_BYTES[0] = 0xec;
P_MINUS_1_BYTES[31] = 0x7f;

function car25519(o: Float64Array): void {
  for (let i = 0; i < 16; i++) {
    o[i] = o[i]! + 65536;
    const c = Math.floor(o[i]! / 65536);
    const next = (i + 1) & 15;
    o[next] = o[next]! + (c - 1) + 37 * (c - 1) * (i === 15 ? 1 : 0);
    o[i] = o[i]! - c * 65536;
  }
}

function sel25519(p: Float64Array, q: Float64Array, b: number): void {
  const mask = -b;
  for (let i = 0; i < 16; i++) {
    const pi = p[i]! | 0;
    const qi = q[i]! | 0;
    const t = (pi ^ qi) & mask;
    p[i] = pi ^ t;
    q[i] = qi ^ t;
  }
}

function feCmov(dst: Float64Array, src: Float64Array, cond: number): void {
  const mask = -cond;
  for (let i = 0; i < 16; i++) {
    const di = dst[i]! | 0;
    const si = src[i]! | 0;
    dst[i] = (di & ~mask) | (si & mask);
  }
}

function ctEqual32(a: Bytes, b: Bytes): number {
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= a[i]! ^ b[i]!;
  return ((diff | -diff) >>> 31) ^ 1;
}

function unpack25519(o: Float64Array, n: Bytes): void {
  for (let i = 0; i < 16; i++) {
    o[i] = n[2 * i]! + (n[2 * i + 1]! << 8);
  }
  o[15] = o[15]! & 0x7fff;
}

function pack25519(o: Bytes, n: Float64Array): void {
  const m = gf();
  const t = gf();
  try {
    for (let i = 0; i < 16; i++) t[i] = n[i]!;
    car25519(t);
    car25519(t);
    car25519(t);
    for (let j = 0; j < 2; j++) {
      m[0] = t[0]! - 0xffed;
      for (let i = 1; i < 15; i++) {
        m[i] = t[i]! - 0xffff - ((m[i - 1]! >> 16) & 1);
        m[i - 1] = m[i - 1]! & 0xffff;
      }
      m[15] = t[15]! - 0x7fff - ((m[14]! >> 16) & 1);
      const b = (m[15]! >> 16) & 1;
      m[14] = m[14]! & 0xffff;
      sel25519(t, m, 1 - b);
    }
    for (let i = 0; i < 16; i++) {
      o[2 * i] = t[i]! & 0xff;
      o[2 * i + 1] = t[i]! >> 8;
    }
  } finally {
    m.fill(0);
    t.fill(0);
  }
}

function feAdd(o: Float64Array, a: Float64Array, b: Float64Array): void {
  for (let i = 0; i < 16; i++) o[i] = a[i]! + b[i]!;
}

function feSub(o: Float64Array, a: Float64Array, b: Float64Array): void {
  for (let i = 0; i < 16; i++) o[i] = a[i]! - b[i]!;
}

function feMul(o: Float64Array, a: Float64Array, b: Float64Array, scratch: Float64Array): void {
  scratch.fill(0);
  for (let i = 0; i < 16; i++) {
    const ai = a[i]!;
    for (let j = 0; j < 16; j++) {
      scratch[i + j] = scratch[i + j]! + ai * b[j]!;
    }
  }
  for (let i = 0; i < 15; i++) {
    scratch[i] = scratch[i]! + 38 * scratch[i + 16]!;
  }
  for (let i = 0; i < 16; i++) o[i] = scratch[i]!;
  car25519(o);
  car25519(o);
}

function feSq(o: Float64Array, a: Float64Array, scratch: Float64Array): void {
  feMul(o, a, a, scratch);
}

// Fixed-exponent inversion: a^(p - 2) where p - 2 = 2^255 - 21.
function feInv(o: Float64Array, input: Float64Array, scratch: Float64Array): void {
  const c = gf();
  try {
    for (let i = 0; i < 16; i++) c[i] = input[i]!;
    for (let bit = 253; bit >= 0; bit--) {
      feSq(c, c, scratch);
      if (bit !== 2 && bit !== 4) feMul(c, c, input, scratch);
    }
    for (let i = 0; i < 16; i++) o[i] = c[i]!;
  } finally {
    c.fill(0);
  }
}

// Fixed-exponent Legendre symbol: a^((p - 1) / 2) where (p - 1) / 2 = 2^254 - 10.
function feLegendre(o: Float64Array, input: Float64Array, scratch: Float64Array): void {
  const c = gf();
  try {
    for (let i = 0; i < 16; i++) c[i] = input[i]!;
    for (let bit = 252; bit >= 0; bit--) {
      feSq(c, c, scratch);
      if (bit !== 3 && bit !== 0) feMul(c, c, input, scratch);
    }
    for (let i = 0; i < 16; i++) o[i] = c[i]!;
  } finally {
    c.fill(0);
  }
}

/**
 * Constant-time Elligator 2 map from a 32-byte little-endian representative
 * (high bit masked to 0) to a Curve25519 Montgomery u-coordinate.
 */
export function elligator2MapToCurve(representative: Bytes): Buffer {
  fixed(representative, 32);
  const scratch = new Float64Array(31);
  const r = gf();
  const r2 = gf();
  const twoR2 = gf();
  const denom = gf();
  const invDenom = gf();
  const v = gf();
  const v2 = gf();
  const vPlusA = gf();
  const rhs = gf();
  const eps = gf();
  const negVMinusA = gf();
  const x = gf();
  const epsBytes = Buffer.alloc(32);
  const vBytes = Buffer.alloc(32);
  const negBytes = Buffer.alloc(32);
  const out = Buffer.alloc(32);

  try {
    unpack25519(r, representative);
    feSq(r2, r, scratch);
    feAdd(twoR2, r2, r2);
    feAdd(denom, FE_ONE, twoR2);
    feInv(invDenom, denom, scratch);
    feMul(v, FE_NEG_A, invDenom, scratch);
    feSq(v2, v, scratch);
    feAdd(vPlusA, v, FE_A);
    feMul(rhs, v2, vPlusA, scratch);
    feAdd(rhs, rhs, v);
    feLegendre(eps, rhs, scratch);

    pack25519(epsBytes, eps);
    pack25519(vBytes, v);
    unpack25519(v, vBytes);
    feSub(negVMinusA, FE_NEG_A, v);
    pack25519(negBytes, negVMinusA);
    unpack25519(negVMinusA, negBytes);

    for (let i = 0; i < 16; i++) x[i] = FE_NEG_HALF_A[i]!;
    const isSquare = ctEqual32(epsBytes, ONE_BYTES);
    const isNonSquare = ctEqual32(epsBytes, P_MINUS_1_BYTES);
    feCmov(x, v, isSquare);
    feCmov(x, negVMinusA, isNonSquare);
    pack25519(out, x);
    return out;
  } finally {
    scratch.fill(0);
    r.fill(0);
    r2.fill(0);
    twoR2.fill(0);
    denom.fill(0);
    invDenom.fill(0);
    v.fill(0);
    v2.fill(0);
    vPlusA.fill(0);
    rhs.fill(0);
    eps.fill(0);
    negVMinusA.fill(0);
    x.fill(0);
    epsBytes.fill(0);
    vBytes.fill(0);
    negBytes.fill(0);
  }
}
