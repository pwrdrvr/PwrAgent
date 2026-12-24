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
const scope = tuple("gateway", "summary");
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

it("discovers authorized owners at the gateway without phone-supplied pins or identities", () => {
  expect(admit(read, 2, 3n)).toBeUndefined();
  for (const extra of [[pin], [owner], owner, true]) {
    const supplied = tuple("gateway", "summary", extra);
    expect(admit(tuple(1, supplied), 2, 3n)).toBe(E.ERR_INVALID_REQUEST);
    expect(admit(tuple(1, "dashboard", supplied, cursor), 2, 3n, 3, "events.subscribe")).toBe(E.ERR_INVALID_REQUEST);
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

it("bounds access and names to other owners that can answer", () => {
  const other = "00000000-0000-4000-8000-000000000002";
  const admits = (state: string, access: number | undefined, name: string | undefined, id = other) => {
    const entry = tuple(id, state, access, name);
    const entries = id === other ? [tuple(owner, "included"), entry] : [entry];
    try {
      validatePwf3Response("collection.read", read, page([], tuple(entries, 90, owner)), CORE_NATIVE, 3);
      return true;
    } catch { return false; }
  };
  for (const state of ["included", "catching-up", "not-responding", "needs-update"]) {
    for (const access of [undefined, 1, 2, 3, 7, 15]) {
      const live = state === "included" || state === "catching-up";
      expect(admits(state, access, undefined)).toBe(access === undefined || live && (access === 3 || access === 7));
      if (access !== undefined) expect(admits(state, access, undefined, owner)).toBe(false);
    }
  }
  expect(admits("included", 7, "n".repeat(64))).toBe(true);
  expect(admits("included", 7, "n".repeat(65))).toBe(false);
});

it("allows a coverage-only event and rejects an upsert absent from the new order", () => {
  const apply = (rows: DetCbor[]) => validatePwf3StreamItem("events.subscribe", open,
    tuple(1, 1, 2, [tuple(rev, [], rows, coverage)], undefined, 17), CORE_NATIVE, 3);
  expect(apply([])).toMatchObject({ subId: 1 });
  expect(() => apply([qualified])).toThrow(SchemaError);
});

const second = "00000000-0000-4000-8000-000000000002";
const included = tuple([tuple(owner, "included"), tuple(second, "included")], 90);
type Row = [string, string, string, boolean, number];

function checkOrder(rows: Row[]) {
  // Model the display order as lexicographic ranks. No locale collation.
  const rank = ([machine, backend, thread, , time]: Row) =>
    [String(99 - time).padStart(2, "0"), machine, backend, thread].join("\0");
  const ranks = rows.map(rank);
  const valid = ranks.join("|") === [...ranks].sort().join("|");
  const items = rows.map(([machine, backend, thread, attention, time]) =>
    tuple(machine, new Map(summary).set(1, thread).set(8, time).set(17, backend).set(18, attention ? "review" : "recent")));
  const accept = () => validatePwf3Response("collection.read", read, page(items, included), CORE_NATIVE, 3);
  if (valid) expect(accept).not.toThrow();
  else expect(accept).toThrow(SchemaError);
}

it("places a newer Recent before an Attention row regardless of group", () => {
  checkOrder([[owner, "a", "t", false, 2], [second, "a", "t", true, 1]]);
  checkOrder([[second, "a", "t", true, 1], [owner, "a", "t", false, 2]]);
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

it("keeps owner IDs usable as federation peers on pages and subscriptions", () => {
  for (const machine of ["a".repeat(128), "é".repeat(64), "a".repeat(129), "é".repeat(65)]) {
    const item = tuple(machine, summary);
    const metadata = tuple([tuple(machine, "included")], 90);
    const change = tuple(rev, [tuple(machine, "codex", "same")], [item], metadata);
    for (const validate of [
      () => validatePwf3Response("collection.read", read, page([item], metadata), CORE_NATIVE, 3),
      () => validatePwf3StreamItem("events.subscribe", open, tuple(1, 1, 2, [change], undefined, 17), CORE_NATIVE, 3),
    ]) {
      if (Buffer.byteLength(machine) > 128) expect(validate).toThrow(SchemaError);
      else expect(validate).not.toThrow();
    }
  }
});

it("restricts the one-shot owner leg to a negotiated, read-authorized gateway", () => {
  const leg = tuple("connect-owner", "summary", owner, rev);
  const query = tuple(1, leg, undefined, 50);
  for (const role of Object.values(PeerRole)) {
    for (const version of [1, 2]) {
      const support = { profiles: new Map([[1, 1], [13, version]]), coreFeatureBits: CORE_NATIVE };
      for (let mask = 0; mask < 8; mask++) {
        const eligible = role === PeerRole.gateway || role === PeerRole.dual;
        const allowed = eligible && version === 2 && (mask & 3) === 3;
        expect(authorizePwf3Operation(role, support, BigInt(mask), "collection.read", query) === undefined).toBe(allowed);
        expect(authorizePwf3Operation(role, support, BigInt(mask), "events.subscribe", tuple(1, "collection", query, cursor))).toBeDefined();
      }
    }
  }
  const check = (params: DetCbor) => authorizePwf3Operation(PeerRole.dual,
    { profiles: new Map([[1, 4], [13, 2]]), coreFeatureBits: CORE_NATIVE }, 8191n, "collection.read", params);
  for (const bad of [tuple(1, leg, undefined, 51),
    tuple(1, tuple("connect-owner", "summary", owner)), tuple(1, tuple("connect-owner", "summary", owner, rev.slice(1)))]) {
    expect(check(bad)).toBe(E.ERR_INVALID_REQUEST);
  }
  const result = page([summary], tuple("complete"));
  expect(() => validatePwf3Response("collection.read", query, result, CORE_NATIVE, 1)).not.toThrow();
  expect(() => validatePwf3Response("collection.read", query, page([qualified], coverage), CORE_NATIVE, 1)).toThrow(SchemaError);
});

it("negotiates conditional summary heads only on the authorized v3 owner leg", () => {
  const leg = tuple("connect-owner", "summary", owner, rev);
  const query = tuple(1, leg, undefined, 50, undefined, rev);
  const support = (version: number) => ({ profiles: new Map([[1, 3], [13, version]]), coreFeatureBits: CORE_NATIVE });
  const check = (request: DetCbor, version = 3, mask = 3n) =>
    authorizePwf3Operation(PeerRole.dual, support(version), mask, "collection.read", request);
  expect(check(query, 2)).toBe(E.ERR_PROFILE_UNSUPPORTED);
  expect(check(query, 3, 1n)).toBe(E.ERR_SCOPE_DENIED);
  expect(check(query)).toBeUndefined();
  expect(check(new Map(query).set(3, rev))).toBe(E.ERR_INVALID_REQUEST);
  expect(check(new Map(read).set(6, rev))).toBe(E.ERR_INVALID_REQUEST);
  const same = tuple(1, rev, cursor).set(10, tuple("complete"));
  const validate = (request: DetCbor, response: DetCbor) =>
    validatePwf3Response("collection.read", request, response, CORE_NATIVE, 3);
  expect(() => validate(query, same)).not.toThrow();
  expect(() => validate(query, page([summary], tuple("complete")).set(2, rev.map(() => 1)))).not.toThrow();
  expect(() => validate(query, new Map(same).set(2, rev.map(() => 1)))).toThrow(SchemaError);
  expect(() => validate(query, tuple(1, rev, cursor))).toThrow(SchemaError);
  expect(() => validate(tuple(1, leg, undefined, 50), same)).toThrow(SchemaError);
});
