import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Pwf3CollectionId as Id, WireErrorCode as E, type DetCbor } from "../contracts/pwf3";
import { authorizePwf3Operation, PeerRole, validatePwf3Response, validatePwf3StreamItem } from "../contracts/pwf3-registry";
import { SchemaError } from "../contracts/pwf3-schema";

// Wire maps as ConnectReads writes them: positional, undefined slots omitted.
type Slot = DetCbor | undefined;
function tuple(...values: Slot[]) {
  const result = new Map<number, DetCbor>();
  values.forEach((value, index) => {
    if (value !== undefined) result.set(index + 1, value);
  });
  return result;
}
// The owner's presentation cut (UTF-16 units, never splitting a pair).
function boundedText(text: string, limit: number) {
  if (text.length <= limit) return text;
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

const inventoryScope = tuple("lens", "summary", tuple("inventory"));
const exact = tuple("exact", "summary", tuple("thread-1", "codex"));
const read = (scope: Map<number, DetCbor>) => tuple(Id.THREAD_LIST, scope);
const digest = new Uint8Array(32);
const revision = new Uint8Array(16);
function page(items: DetCbor[], metadata?: DetCbor) {
  return tuple(3, digest, tuple(1, 7), digest, revision, items, undefined, items.length, undefined, metadata);
}
const accepts = (scope: Map<number, DetCbor>, response: DetCbor) =>
  validatePwf3Response("collection.read", read(scope), response);
const rejects = (scope: Map<number, DetCbor>, response: DetCbor) =>
  expect(() => accepts(scope, response)).toThrow(SchemaError);

function review(overrides: Record<number, Slot> = {}, detail = false) {
  const fields = tuple(
    "github.com", "pwrdrvr", "PwrAgnt", 5592, "Native PWF3 mobile migration",
    "skipped", "open", "ready_for_review",
    "main", "mobile/native-pwf3", "mergeable", "a".repeat(40),
    "github", true,
    "merge_queue", "queued", "checks_failed",
    12, 340, 56, 7, "b".repeat(40),
    ["squash", "rebase", "merge"], 3,
  );
  if (!detail) for (const k of [9, 10, 12, 15, 17, 18, 19, 20, 21, 22, 23, 24]) fields.delete(k);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) fields.delete(Number(key));
    else fields.set(Number(key), value);
  }
  return fields;
}
function inventoryRow(overrides: Record<number, Slot> = {}) {
  const row = tuple("thread-1", undefined, undefined, "Ship dashboard", undefined, 1, undefined, 1_765_000_000_000);
  row.set(17, "codex");
  row.set(18, "approval");
  row.set(19, true);
  row.set(20, "PwrAgnt");
  row.set(21, Array.from({ length: 8 }, () => review()));
  row.set(22, 11);
  row.set(23, "Waiting on the shared registry");
  row.set(25, true);
  row.set(27, 1_764_000_000_000);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) row.delete(Number(key));
    else row.set(Number(key), value);
  }
  return row;
}
const compactRow = () => tuple("thread-2", undefined, undefined, "Plain", undefined, 2, undefined, 1).set(17, "claude");

describe("THREAD_LIST inventory projection", () => {
  it("accepts every ConnectReads row field and the coverage metadata", () => {
    const result = accepts(inventoryScope, page([inventoryRow(), inventoryRow({ 17: "acp:gemini" })], tuple("degraded")));
    const { items } = result as { items: { reviews: unknown[] }[] };
    expect(result).toMatchObject({ kind: 3, metadata: { coverageState: "degraded" } });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      threadId: "thread-1", attention: "approval", inInbox: true, reviewCount: 11, pinned: true,
    });
    expect(items[0]!.reviews).toHaveLength(8);
    for (const state of ["checking", "complete"]) accepts(inventoryScope, page([], tuple(state)));
    accepts(inventoryScope, page([]));
    validatePwf3Response("collection.read", read(inventoryScope), page([], tuple("complete", "Studio")), 256n, 3);
    for (const name of ["", "a".repeat(65), "bad\u202ename"]) {
      expect(() => validatePwf3Response("collection.read", read(inventoryScope),
        page([], tuple("complete", name)), 256n, 3)).toThrow(SchemaError);
    }
  });

  it.each([undefined, 2, 3])("allows names only on direct v3 inventory reads and batches (version %s)", version => {
    const named = page([], tuple("complete", "Studio"));
    const batch = tuple(1, 2, 3, [named], undefined, 1);
    for (const scope of [inventoryScope, exact]) {
      const request = read(scope);
      const sub = tuple(1, "collection", request, tuple(1, 2));
      const response = () => validatePwf3Response("collection.read", request, named, 256n, version);
      const event = () => validatePwf3StreamItem("events.subscribe", sub, batch, 256n, version);
      if (version === 3 && scope === inventoryScope) {
        expect(response).not.toThrow();
        expect(event).not.toThrow();
      } else {
        expect(response).toThrow(SchemaError);
        expect(event).toThrow(SchemaError);
      }
      sub.set(5, tuple("owner", ["viewer"], 1));
      expect(event).toThrow(SchemaError);
    }
  });

  it("requires v4 for selected forge verification and rejects verification subscriptions", () => {
    const scope = new Map(exact).set(4, tuple("github.com", "pwrdrvr", "PwrAgnt", 5592));
    const request = tuple(Id.THREAD_LIST, scope, undefined, 1);
    const support = (v: number) => ({ profiles: new Map([[1, v]]), coreFeatureBits: 256n });
    expect(authorizePwf3Operation(PeerRole.client, support(3), 1n, "collection.read", request)).toBe(E.ERR_PROFILE_UNSUPPORTED);
    expect(authorizePwf3Operation(PeerRole.client, support(4), 1n, "collection.read", request)).toBeUndefined();
    expect(authorizePwf3Operation(PeerRole.client, support(4), 1n, "events.subscribe",
      tuple(1, "collection", request, tuple(1, 2)))).toBe(E.ERR_INVALID_REQUEST);
    const result = page([inventoryRow({ 21: [review()], 22: 1 })], tuple(123));
    validatePwf3Response("collection.read", request, result, 256n, 4);
    expect(() => validatePwf3Response("collection.read", request, result, 256n, 3)).toThrow(SchemaError);
    rejects(exact, result);
  });

  it("accepts minimal rows and reviews", () => {
    const minimal = tuple("thread-3", undefined, undefined, "", undefined, 3);
    minimal.set(17, "claude");
    minimal.set(18, "recent");
    minimal.set(19, false);
    accepts(inventoryScope, page([minimal]));
    const sparse = tuple("gitlab.com", "group", "repo", 1, undefined, "unknown", "merged");
    accepts(inventoryScope, page([inventoryRow({ 21: [sparse], 22: 1 })]));
  });

  it("keeps closed, bounded inventory fields", () => {
    const astral = "\u{1F600}".repeat(80);
    accepts(inventoryScope, page([inventoryRow({ 23: astral, 21: [review({ 5: astral })] })]));
    for (const overrides of [
      { 21: Array.from({ length: 9 }, () => review()) },
      { 21: [] },
      { 21: [review({ 5: "x".repeat(161) })] },
      { 20: "x".repeat(101) },
      { 23: "x".repeat(161) },
      { 26: "model" },
      { 18: "Paused" },
      { 19: undefined },
      { 18: undefined },
      { 22: undefined },
      { 22: 7 },
      { 21: undefined },
      { 24: true },
      { 25: false },
      { 28: "extra" },
      { 3: "root" },
      { 21: [review({ 25: "https://github.com/pwrdrvr/PwrAgnt/pull/5592" })] },
      { 21: [review({ 6: "neutral" })] },
      { 21: [review({ 24: 3 })] },
      { 21: [review({ 13: "bitbucket" })] },
      { 21: [review({ 23: ["fast-forward"] })] },
      { 21: [review({ 4: 0 })] },
    ] as Record<number, Slot>[]) {
      rejects(inventoryScope, page([inventoryRow(overrides)]));
    }
    rejects(inventoryScope, page([], tuple("partial")));
    rejects(inventoryScope, page([], tuple("degraded", 1)));
  });

  it("accepts every owner-cut presentation string and rejects overlong ones", () => {
    const fieldLimits = [[20, 100], [23, 160]] as const;
    // Lone surrogates are not text on the wire for any projection.
    const raw = fc.string({ unit: "binary", maxLength: 400, size: "max" })
      .filter(value => !/[\uD800-\uDFFF]/u.test(value));
    fc.assert(fc.property(raw, fc.constantFrom(...fieldLimits), (value, [field, limit]) => {
      accepts(inventoryScope, page([inventoryRow({ [field]: boundedText(value, limit) })]));
      accepts(inventoryScope, page([inventoryRow({ 21: [review({ 5: boundedText(value, 160) })] })]));
      if (value.length > limit) rejects(inventoryScope, page([inventoryRow({ [field]: value })]));
    }));
  });

  it("never overloads compact or enables summary on arbitrary lenses", () => {
    const row = inventoryRow();
    for (const scope of [
      tuple("lens", "compact", tuple("inventory")),
      tuple("lens", "summary", tuple("other")),
      tuple("lens", "summary", tuple("inventory", "filter")),
      tuple("lens", "compact", tuple("inbox")),
      tuple("lens", "full", tuple("inventory")),
      tuple("lens", "compact", tuple("inventory", "filter")),
      tuple("project", "compact", tuple("inventory")),
    ]) {
      rejects(scope, page([row]));
      rejects(scope, page([], tuple("degraded")));
    }
    rejects(inventoryScope, page([compactRow()]));
  });

  it("preserves compact rows and lens metadata elsewhere", () => {
    const lens = tuple("lens", "compact", tuple("inventory"));
    accepts(lens, page([compactRow()]));
    const counts = tuple(1, 1, undefined, undefined, 0, 0);
    accepts(lens, page([], tuple(counts, tuple("complete"))));
    rejects(inventoryScope, page([], tuple(counts, tuple("complete"))));
  });
});

it("keeps history closed and independent of navigation and authorization", () => {
  const request = tuple(tuple("thread-1", "codex"), 10);
  const window = tuple([], undefined, undefined, tuple(1, 2));
  validatePwf3Response("thread.history", request, window);
  for (const [key, value] of [[5, "title"], [6, true]] as const) {
    expect(() => validatePwf3Response("thread.history", request, new Map(window).set(key, value))).toThrow(SchemaError);
  }
});

it("requires NAVIGATION v2 on the read and the corresponding subscription", () => {
  for (const version of [1, 2]) {
    const support = { profiles: new Map([[1, version]]), coreFeatureBits: 256n };
    const expected = version === 1 ? E.ERR_PROFILE_UNSUPPORTED : undefined;
    const request = read(inventoryScope);
    expect(authorizePwf3Operation(PeerRole.client, support, 1n, "collection.read", request)).toBe(expected);
    expect(authorizePwf3Operation(PeerRole.client, support, 1n, "events.subscribe",
      tuple(1, "collection", request, tuple(1, 2)))).toBe(expected);
  }
});

it("keeps commit identities and change counts out of list pages", () => {
  const detail = inventoryRow({ 21: [review({}, true)], 22: 1 });
  rejects(inventoryScope, page([detail]));
  accepts(exact, page([detail]));
  rejects(exact, page([inventoryRow({ 17: "claude" })]));
});
