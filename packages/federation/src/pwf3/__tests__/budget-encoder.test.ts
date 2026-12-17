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
