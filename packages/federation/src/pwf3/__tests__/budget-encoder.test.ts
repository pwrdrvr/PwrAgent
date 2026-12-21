import { expect, it } from "vitest";
import { responseMap } from "../../pwf3-navigation/wire";
import { decodeCollectionResponse, encodeCollectionPage } from "../budget-encoder";
import { encodeCbor } from "../cbor";

const meta = { collection_rev: Buffer.alloc(32), resume_seq: 1n, range_rev: Buffer.alloc(32),
  baseline_token: Buffer.alloc(16) };

it.each([undefined, 0, 0xffffffff])("preserves Delta key 8 (%s) without RPC repair", total_hint => {
  const delta = { ...meta, kind: "Delta" as const, ops: [], total_hint };
  const result = decodeCollectionResponse(encodeCbor(responseMap(delta)));
  expect(result).toMatchObject({ ok: true, value: { kind: "Delta" } });
  if (total_hint !== undefined) expect(result).toMatchObject({ value: { total_hint } });
});

it.each([-1, 0x100000000, "1", null, 1n << 60n])("rejects invalid Page and Delta total %s", total => {
  for (const kind of ["Page", "Delta"] as const) {
    const map = responseMap({ ...meta, kind, items: [], ops: [] });
    map.set(8, total);
    expect(decodeCollectionResponse(encodeCbor(map)).ok).toBe(false);
  }
});

it.each([-1, 1.5, 0x100000000, NaN])("rejects invalid outbound total %s", total_hint => {
  expect(encodeCollectionPage([], () => ({ ...meta, total_hint })).ok).toBe(false);
});

it("reserves known projection metadata before admitting rows and finalizing the cursor", () => {
  const metadata = new Map([[1, Buffer.alloc(5000)]]);
  const room = 252 * 1024 - encodeCbor(metadata).length;
  function* items() {
    yield Buffer.alloc(room - 5);
    yield 0;
    throw new Error("read beyond the overflow row");
  }
  const page = encodeCollectionPage(items(), count => ({
    ...meta, metadata, next_cursor: Buffer.from([count]),
  }), 50, undefined, metadata);
  if (!page.ok) throw new Error("Expected a bounded page");
  expect(page.value.count).toBe(1);
  expect(page.value.bytes.length + 16 + 2).toBeLessThanOrEqual(256 * 1024);
  expect(decodeCollectionResponse(page.value.bytes)).toMatchObject({
    ok: true, value: { metadata, next_cursor: Buffer.from([1]) },
  });
});
