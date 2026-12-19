import fc from "fast-check";
import { expect, it } from "vitest";
import { WireErrorCode as E, type DetCbor } from "../contracts/pwf3";
import { authorizePwf3Operation, CORE_NATIVE, PeerRole, validatePwf3Response, validatePwf3StreamItem } from "../contracts/pwf3-registry";
import { SchemaError } from "../contracts/pwf3-schema";

function tuple(...values: (DetCbor | undefined)[]) {
  const result = new Map<number, DetCbor>();
  values.forEach((value, index) => {
    if (value !== undefined) result.set(index + 1, value);
  });
  return result;
}

const owner = "00000000-0000-4000-8000-000000000001";
const pin = tuple(owner, "A".repeat(43));
const scope = tuple("gateway", "summary", [pin]);
const read = tuple(1, scope, undefined, 50);
const cursor = tuple(17, 1);
const open = tuple(1, "dashboard", scope, cursor);
const rev = new Uint8Array(32);
const summary = tuple("same", undefined, undefined, "Review", undefined, 1, undefined, 42)
  .set(17, "codex").set(18, "recent").set(19, true);
const qualified = tuple(owner, summary);
const coverage = tuple([tuple(owner, "included")], 90);
const page = (rows: DetCbor[], metadata?: DetCbor) =>
  tuple(3, rev, cursor, rev, new Uint8Array(16), rows, undefined, undefined, undefined, metadata);
const admit = (request: DetCbor, version: number, grants: bigint, nav = 3, method = "collection.read") =>
  authorizePwf3Operation(PeerRole.client, {
    profiles: new Map([[1, nav], [13, version]]), coreFeatureBits: CORE_NATIVE, authenticatedConnectIngress: true,
  }, grants, method, request);

it("requires independent profile support and both read grants for read and resume", () => {
  for (const nav of [1, 2, 3, 4]) {
    for (const version of [1, 2]) {
      for (let mask = 0; mask <= 7; mask++) {
        const expected = nav < 3 || version < 2 ? E.ERR_PROFILE_UNSUPPORTED
          : (mask & 3) === 3 ? undefined : E.ERR_SCOPE_DENIED;
        expect(admit(read, version, BigInt(mask), nav)).toBe(expected);
        expect(admit(open, version, BigInt(mask), nav, "events.subscribe")).toBe(expected);
      }
    }
  }
});

it("does not infer Connect ingress from a client role, profiles or full grants", () => {
  const support = { profiles: new Map([[1, 4], [13, 2]]), coreFeatureBits: CORE_NATIVE };
  expect(authorizePwf3Operation(PeerRole.client, support, 8191n, "collection.read", read)).toBe(E.ERR_SCOPE_DENIED);
  expect(authorizePwf3Operation(PeerRole.client, support, 8191n, "events.subscribe", open)).toBe(E.ERR_SCOPE_DENIED);
});

it("requires one canonical spelling per 32-byte public key before comparing owners", () => {
  const other = "00000000-0000-4000-8000-000000000002";
  const distinct = tuple(other, "E".repeat(43));
  expect(admit(tuple(1, tuple("gateway", "summary", [pin, distinct])), 2, 3n)).toBeUndefined();
  for (const last of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_") {
    const key = "A".repeat(42) + last;
    const canonical = Buffer.from(key, "base64url").toString("base64url");
    const candidate = tuple(other, key);
    const single = tuple(1, tuple("gateway", "summary", [candidate]));
    expect(admit(single, 2, 3n)).toBe(key === canonical ? undefined : E.ERR_INVALID_REQUEST);
    const duplicate = tuple(1, tuple("gateway", "summary", [tuple(owner, canonical), candidate]));
    expect(admit(duplicate, 2, 3n)).toBe(E.ERR_INVALID_REQUEST);
  }
});

it("does not expand a legacy inventory read or generic collection subscription", () => {
  expect(admit(read, 2, 3n)).toBeUndefined();
  expect(admit(read, 1, 7n)).toBe(E.ERR_PROFILE_UNSUPPORTED);
  expect(admit(tuple(1, "collection", read, cursor), 2, 7n, 3, "events.subscribe")).toBe(E.ERR_INVALID_REQUEST);
  expect(admit(tuple(1, scope, undefined, 51), 2, 7n)).toBe(E.ERR_INVALID_REQUEST);
  expect(admit(tuple(1, tuple("gateway", "summary", [pin, pin])), 2, 7n)).toBe(E.ERR_INVALID_REQUEST);
  expect(admit(tuple(1, tuple("lens", "summary", tuple("inventory"))), 1, 3n)).toBeUndefined();
});

it("accepts only unique owner-qualified rows under requested coverage", () => {
  const accept = (value: DetCbor) => validatePwf3Response("collection.read", read, value, CORE_NATIVE, 3);
  expect(accept(page([qualified], coverage))).toMatchObject({ items: [{ owner }] });
  for (const invalid of [page([summary], coverage), page([qualified]), page([qualified, qualified], coverage),
    page([qualified], tuple([], 90)), page([], tuple([tuple(owner, "private")], 90)),
    page([qualified], tuple([tuple(owner, "included")], 91))]) {
    expect(() => accept(invalid)).toThrow(SchemaError);
  }
});

it("allows a coverage-only event and rejects an upsert absent from the new order", () => {
  const apply = (rows: DetCbor[]) => validatePwf3StreamItem("events.subscribe", open,
    tuple(1, 1, 2, [tuple(rev, [], rows, coverage)], undefined, 17), CORE_NATIVE, 3);
  expect(apply([])).toMatchObject({ subId: 1 });
  expect(() => apply([qualified])).toThrow(SchemaError);
});

const second = "00000000-0000-4000-8000-000000000002";
const both = tuple(1, tuple("gateway", "summary", [pin, tuple(second, "E".repeat(43))]));
const included = tuple([tuple(owner, "included"), tuple(second, "included")], 90);
type Row = [string, string, string, boolean, number];

function checkOrder(rows: Row[]) {
  // Model the display order as lexicographic ranks. No locale collation.
  const rank = ([machine, backend, thread, attention, time]: Row) =>
    [attention ? "0" : "1", String(99 - time).padStart(2, "0"), machine, backend, thread].join("\0");
  const ranks = rows.map(rank);
  const valid = ranks.join("|") === [...ranks].sort().join("|");
  const items = rows.map(([machine, backend, thread, attention, time]) =>
    tuple(machine, new Map(summary).set(1, thread).set(8, time).set(17, backend).set(18, attention ? "review" : "recent")));
  const accept = () => validatePwf3Response("collection.read", both, page(items, included), CORE_NATIVE, 3);
  if (valid) expect(accept).not.toThrow();
  else expect(accept).toThrow(SchemaError);
}

it("rejects a page that places a newer Recent before an Attention row", () => {
  checkOrder([[owner, "a", "t", false, 2], [second, "a", "t", true, 1]]);
});

it("rejects a Recent page that puts an older update first", () => {
  checkOrder([[owner, "a", "a", false, 0], [owner, "a", "b", false, 1]]);
});

it("breaks equal-time ties by owner, backend and thread in ordinal order", () => {
  checkOrder([[second, "a", "t", true, 1], [owner, "a", "t", true, 1]]);
  checkOrder([[owner, "a", "t", true, 1], [owner, "Z", "t", true, 1]]);
  checkOrder([[owner, "a", "z", true, 1], [owner, "a", "a", true, 1]]);
});

it("matches the dashboard rank oracle on owner-qualified pages", () => {
  const row = fc.tuple(fc.constantFrom(owner, second), fc.constantFrom("a", "Z"),
    fc.constantFrom("a", "b", "z"), fc.boolean(), fc.nat(3));
  fc.assert(fc.property(fc.uniqueArray(row, {
    selector: r => r.slice(0, 3).join("/"), minLength: 2, maxLength: 6, size: "max",
  }), checkOrder), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("checks the relative rank of changed rows in head order, independent of upsert order", () => {
  const key = tuple(owner, "codex", "same");
  const newerKey = tuple(owner, "codex", "new");
  const newer = tuple(owner, new Map(summary).set(1, "new").set(8, 43));
  const apply = (order: DetCbor[]) => validatePwf3StreamItem("events.subscribe", open,
    tuple(1, 1, 2, [tuple(rev, order, [qualified, newer], coverage)], undefined, 17), CORE_NATIVE, 3);
  expect(() => apply([newerKey, key])).not.toThrow();
  expect(() => apply([key, newerKey])).toThrow(SchemaError);
});

it("requires one dashboard change per sequence in a multi-change batch", () => {
  const change = tuple(rev, [], [], coverage);
  const apply = (end: number) => validatePwf3StreamItem("events.subscribe", open,
    tuple(1, 1, end, [change, change], undefined, 17), CORE_NATIVE, 3);
  expect(() => apply(3)).not.toThrow();
  expect(() => apply(2)).toThrow(SchemaError);
  expect(() => apply(4)).toThrow(SchemaError);
});
