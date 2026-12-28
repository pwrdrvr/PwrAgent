import { expect, it } from "vitest";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import {
  authorizePwf3Operation, connectCallVersion, getPwf3Operation, PeerRole, ProfileId, validatePwf3Request,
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
  ];
  for (const wire of invalid) {
    expect(authorizePwf3Operation(PeerRole.client, support, 3n, method, wire)).toBe(E.ERR_INVALID_REQUEST);
  }
});
