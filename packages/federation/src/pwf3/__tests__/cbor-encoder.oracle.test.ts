import fc from "fast-check";
import type { DetCbor } from "@pwragent/shared/contracts/pwf3";
import { expect, it } from "vitest";
import { CborSizeError, encodeBytes } from "../cbor-values";

// RFC 8949 section 4.2.1, written for clarity: one array per item.
function reference(value: DetCbor): number[] {
  const head = (major: number, n: bigint) => {
    if (n < 24n) return [major * 32 + Number(n)];
    const width = n < 1n << 8n ? 1 : n < 1n << 16n ? 2 : n < 1n << 32n ? 4 : 8;
    const digits = n.toString(16).padStart(width * 2, "0").match(/../g)!.map(pair => parseInt(pair, 16));
    return [major * 32 + { 1: 24, 2: 25, 4: 26, 8: 27 }[width]!, ...digits];
  };
  if (value === null) return [0xf6];
  if (typeof value === "boolean") return [value ? 0xf5 : 0xf4];
  if (typeof value === "number" || typeof value === "bigint") {
    return BigInt(value) < 0n ? head(1, -1n - BigInt(value)) : head(0, BigInt(value));
  }
  if (typeof value === "string") return [...head(3, BigInt(Buffer.byteLength(value))), ...Buffer.from(value)];
  if (value instanceof Uint8Array) return [...head(2, BigInt(value.length)), ...value];
  if (Array.isArray(value)) return [...head(4, BigInt(value.length)), ...value.flatMap(reference)];
  const map = value as ReadonlyMap<number, DetCbor>;
  return [...head(5, BigInt(map.size)), ...[...map].sort(([a], [b]) => a - b)
    .flatMap(([key, item]) => [...head(0, BigInt(key)), ...reference(item)])];
}

const { value } = fc.letrec<{ value: DetCbor }>(tie => ({
  value: fc.oneof({ depthSize: "small" },
    fc.constant(null), fc.boolean(), fc.maxSafeInteger(), fc.bigInt({ min: -(1n << 64n), max: (1n << 64n) - 1n }),
    fc.string({ unit: "grapheme", maxLength: 300 }), fc.uint8Array({ maxLength: 700 }),
    fc.array(tie("value"), { maxLength: 5 }),
    fc.uniqueArray(fc.tuple(fc.integer({ min: 1, max: 70000 }), tie("value")), { maxLength: 5, selector: ([key]) => key })
      .map(entries => new Map(entries)),
  ),
}));

it("writes the reference encoding, and refuses exactly the budgets below its size", () => {
  fc.assert(fc.property(value, fc.integer({ min: 1, max: 40 }), (item, short) => {
    const expected = reference(item);
    const bytes = encodeBytes(item, 0, expected.length);
    expect([...bytes]).toEqual(expected);
    // A view into a larger buffer would keep that memory alive.
    expect(bytes.buffer.byteLength).toBe(bytes.length);
    expect(() => encodeBytes(item, 0, Math.max(0, expected.length - short))).toThrow(CborSizeError);
  }), { numRuns: 100 });
});

it("copies the largest payload whole", () => {
  const data = Uint8Array.from({ length: 256 * 1024 - 5 }, (_, index) => index * 31);
  expect(Buffer.from(encodeBytes(data)).subarray(5).equals(data)).toBe(true);
  expect(() => encodeBytes(new Uint8Array(256 * 1024 - 4))).toThrow(CborSizeError);
});
