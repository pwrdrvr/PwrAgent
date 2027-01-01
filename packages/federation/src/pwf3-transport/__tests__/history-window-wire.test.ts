import { expect, it } from "vitest";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import {
  authorizePwf3Operation, connectCallVersion, getPwf3Operation, PeerRole, ProfileId, validatePwf3Request,
  validatePwf3Response, validatePwf3StreamItem,
} from "@pwragent/shared/contracts/pwf3-registry";
import { tuple } from "../../pwf3-navigation/wire";

const method = "thread.window";
const thread = tuple("t", "codex");
const support = { profiles: new Map([[ProfileId.THREADS_CORE, 1]]), coreFeatureBits: 0x1100n };

it("requires independent end-to-end support and read permission even on the existing phone route", () => {
  expect(getPwf3Operation(method)).toBeDefined();
  const wire = tuple(thread, "compact");
  expect(validatePwf3Request(method, wire)).toEqual({ thread: { threadId: "t", backend: "codex" }, screen: "compact" });
  expect(connectCallVersion(method, wire)).toBe(connectCallVersion("thread.history", tuple(thread, 1)));
  for (const role of [PeerRole.client, PeerRole.dual]) {
    expect(authorizePwf3Operation(role, support, 3n, method, wire)).toBeUndefined();
    expect(authorizePwf3Operation(role, support, 1n, method, wire)).toBe(E.ERR_SCOPE_DENIED);
    expect(authorizePwf3Operation(role, { ...support, coreFeatureBits: 0xfffn }, 3n, method, wire))
      .toBe(E.ERR_PROFILE_UNSUPPORTED);
    expect(authorizePwf3Operation(role, { ...support, coreFeatureBits: 0x100n }, 3n, "thread.history", tuple(thread, 1)))
      .toBeUndefined();
  }
});

it("rejects oversized inventories, duplicate fragment claims and unknown screen budgets on admission", () => {
  const digest = "a".repeat(43);
  const claim = tuple(digest, digest, 16384);
  const request = tuple(thread, "wide").set(4, [claim]);
  expect(authorizePwf3Operation(PeerRole.client, support, 3n, method, request)).toBeUndefined();
  const invalid = [
    tuple(thread, "gigantic"), tuple(thread, "wide").set(4, [claim, claim]),
    tuple(thread, "wide").set(4, [tuple(digest, digest, 16385)]),
    tuple(thread, "wide").set(4, Array.from({ length: 33 }, (_, i) => tuple(String(i).padStart(43, "a"), digest, 1))),
    tuple(thread, "wide").set(6, false), tuple(thread, "wide", "older").set(6, true), tuple(thread, "wide").set(7, true),
    tuple(thread, "compact").set(9, true), tuple(thread, "wide").set(6, true).set(9, true),
  ];
  for (const wire of invalid) {
    expect(authorizePwf3Operation(PeerRole.client, support, 3n, method, wire)).toBe(E.ERR_INVALID_REQUEST);
  }
  const withOrigins = tuple(thread, "wide").set(9, true);
  expect(authorizePwf3Operation(PeerRole.client, { ...support, profiles: new Map([[ProfileId.THREADS_CORE, 25]]) }, 3n, method, withOrigins))
    .toBe(E.ERR_PROFILE_UNSUPPORTED);
  expect(authorizePwf3Operation(PeerRole.client, { ...support, profiles: new Map([[ProfileId.THREADS_CORE, 26]]) }, 3n, method, withOrigins))
    .toBeUndefined();
});

it("keeps the old dashboard page and stream closed until both endpoints negotiate coverage", () => {
  const scope = tuple("gateway", "summary"), read = tuple(1, scope), open = tuple(8, "dashboard", scope, tuple(1, 0));
  const owner = tuple("remote", "included", 7, "Remote", 16);
  const metadata = tuple([owner], 90);
  const rev = new Uint8Array(32);
  const page = tuple(3, rev, tuple(1, 0), rev, new Uint8Array(16), []).set(10, metadata);
  const batch = tuple(8, 0, 1, [tuple(rev, [], [], metadata)], undefined, 1);
  for (const validate of [
    (features: bigint) => validatePwf3Response("collection.read", read, page, features),
    (features: bigint) => validatePwf3StreamItem("events.subscribe", open, batch, features),
  ]) {
    owner.delete(7);
    expect(validate(0x100n)).toBeDefined();
    expect(validate(0x1100n)).toBeDefined();
    owner.set(7, true);
    expect(() => validate(0x100n)).toThrow();
    expect(validate(0x1100n)).toBeDefined();
  }
});
