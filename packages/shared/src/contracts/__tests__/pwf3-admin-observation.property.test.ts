/// <reference types="node" />

import fc from "fast-check";
import { expect, it } from "vitest";
import { PWF3_CORE_FEATURE_MASK, Pwf3GrantScope, WireErrorCode as E } from "../pwf3";
import { authorizePwf3Operation, getPwf3Operation, PeerRole, ProfileId } from "../pwf3-registry";
import { encodeValue } from "../pwf3-schema";

const ALL_PROFILES = new Map(Object.values(ProfileId).map(id => [
  id,
  id === ProfileId.NAVIGATION ? 4
    : id === ProfileId.CONNECT ? 9
      : id === ProfileId.THREADS_CORE ? 6
        : id === ProfileId.REALTIME_TCP ? 3
          : 2,
]));

function supportWithThreadsVersion(threadsVersion: number) {
  const profiles = new Map(ALL_PROFILES);
  profiles.set(ProfileId.THREADS_CORE, threadsVersion);
  return { coreFeatureBits: PWF3_CORE_FEATURE_MASK, profiles };
}

function encodeRead(tag: string, selector: Record<string, unknown>) {
  const op = getPwf3Operation("domain.read", tag);
  if (!op) throw new Error(`Missing domain.read/${tag}`);
  return encodeValue(op.requestSchema, { tag, selector });
}

it("admits viewer-scoped admin.capture and admin.load observations on THREADS_CORE v6 without SCOPE_PEER_ADMIN", () => {
  fc.assert(fc.property(
    fc.constantFrom("admin.capture" as const, "admin.load" as const),
    fc.bigInt({ min: 0n, max: 8191n }),
    fc.integer({ min: 1, max: 7 }),
    fc.constantFrom(PeerRole.client, PeerRole.owner, PeerRole.dual),
    fc.constantFrom(PeerRole.owner, PeerRole.gateway, PeerRole.dual),
    (tag, grants, threadsVersion, caller, responder) => {
      const request = encodeRead(tag, { observation: true, viewer: true });
      const requiredScope = tag === "admin.capture"
        ? Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_TRANSCRIPT_READ
        : Pwf3GrantScope.SCOPE_NAV_READ;
      const expected = threadsVersion < 6
        ? E.ERR_PROFILE_UNSUPPORTED
        : (requiredScope & ~grants) !== 0n
          ? E.ERR_SCOPE_DENIED
          : undefined;
      expect(
        authorizePwf3Operation(caller, supportWithThreadsVersion(threadsVersion), grants, "domain.read", request, responder),
      ).toBe(expected);
    },
  ));
});

it("keeps frozen v1.6.32, v1.6.38 observation, and admin.applications/workspace gated on SCOPE_PEER_ADMIN", () => {
  fc.assert(fc.property(
    fc.bigInt({ min: 0n, max: 8191n }),
    fc.integer({ min: 1, max: 6 }),
    (grants, threadsVersion) => {
      const hasAdmin = (grants & Pwf3GrantScope.SCOPE_PEER_ADMIN) === Pwf3GrantScope.SCOPE_PEER_ADMIN;
      const support = supportWithThreadsVersion(threadsVersion);

      for (const [tag, selector, minThreadsVersion] of [
        ["admin.capture", {}, 1],
        ["admin.capture", { observation: true }, 5],
        ["admin.load", {}, 1],
        ["admin.load", { observation: true }, 5],
        ["admin.applications", {}, 1],
        ["admin.applications", { observation: true }, 5],
        ["admin.workspace", { dirId: "/repo" }, 1],
      ] as const) {
        const request = encodeRead(tag, selector);
        const expected = threadsVersion < minThreadsVersion
          ? E.ERR_PROFILE_UNSUPPORTED
          : hasAdmin
            ? undefined
            : E.ERR_SCOPE_DENIED;
        expect(
          authorizePwf3Operation(PeerRole.client, support, grants, "domain.read", request, PeerRole.owner),
          `${tag} ${JSON.stringify(selector)} v${threadsVersion} grants=${grants}`,
        ).toBe(expected);
      }
    },
  ));
});

it("rejects viewer: true without observation: true as ERR_INVALID_REQUEST", () => {
  for (const tag of ["admin.capture", "admin.load"] as const) {
    const request = encodeRead(tag, { viewer: true });
    expect(
      authorizePwf3Operation(PeerRole.client, supportWithThreadsVersion(6), 8191n, "domain.read", request, PeerRole.owner),
    ).toBe(E.ERR_INVALID_REQUEST);
  }
});

it("named counterexample: normal paired full peer (4095n) without SCOPE_PEER_ADMIN can observe capture/load on v6 but not admin.applications/workspace", () => {
  const normalFullPeerGrants = 4095n;
  const v6 = supportWithThreadsVersion(6);
  const v5 = supportWithThreadsVersion(5);

  expect(authorizePwf3Operation(PeerRole.client, v6, normalFullPeerGrants, "domain.read",
    encodeRead("admin.capture", { observation: true, viewer: true }), PeerRole.owner)).toBeUndefined();
  expect(authorizePwf3Operation(PeerRole.client, v6, normalFullPeerGrants, "domain.read",
    encodeRead("admin.load", { observation: true, viewer: true }), PeerRole.owner)).toBeUndefined();
  // Contained peer (1n) is denied wire-level for admin.capture viewer observation.
  expect(authorizePwf3Operation(PeerRole.client, v6, Pwf3GrantScope.SCOPE_NAV_READ, "domain.read",
    encodeRead("admin.capture", { observation: true, viewer: true }), PeerRole.owner)).toBe(E.ERR_SCOPE_DENIED);
  // v5 peers cannot accept viewer observation (protocol-safe gate).
  expect(authorizePwf3Operation(PeerRole.client, v5, normalFullPeerGrants, "domain.read",
    encodeRead("admin.capture", { observation: true, viewer: true }), PeerRole.owner)).toBe(E.ERR_PROFILE_UNSUPPORTED);
  expect(authorizePwf3Operation(PeerRole.client, v5, normalFullPeerGrants, "domain.read",
    encodeRead("admin.load", { observation: true, viewer: true }), PeerRole.owner)).toBe(E.ERR_PROFILE_UNSUPPORTED);
  // admin.applications and admin.workspace stay behind SCOPE_PEER_ADMIN.
  expect(authorizePwf3Operation(PeerRole.client, v6, normalFullPeerGrants, "domain.read",
    encodeRead("admin.applications", { observation: true }), PeerRole.owner)).toBe(E.ERR_SCOPE_DENIED);
  expect(authorizePwf3Operation(PeerRole.client, v6, normalFullPeerGrants, "domain.read",
    encodeRead("admin.workspace", { dirId: "/repo" }), PeerRole.owner)).toBe(E.ERR_SCOPE_DENIED);
});
