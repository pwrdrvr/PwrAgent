/// <reference types="node" />

import fc from "fast-check";
import { expect, it } from "vitest";
import { PWF3_CORE_FEATURE_MASK, Pwf3GrantScope, WireErrorCode as E } from "../pwf3";
import { authorizePwf3Operation, getPwf3Operation, PeerRole, ProfileId } from "../pwf3-registry";
import { encodeValue } from "../pwf3-schema";

const ALL_PROFILES = new Map(Object.values(ProfileId).map(id => [
  id,
  id === ProfileId.NAVIGATION ? 4
    : id === ProfileId.CONNECT ? 10
      : id === ProfileId.THREADS_CORE ? 11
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

function encodeDispatch(tag: string, target: Record<string, unknown>, typedInput: Record<string, unknown>) {
  const op = getPwf3Operation("command.dispatch", tag);
  if (!op) throw new Error(`Missing command.dispatch/${tag}`);
  return encodeValue(op.requestSchema, {
    tag, owner: "owner", requestId: "req-1", createdAtMs: 1n, payloadHash: new Uint8Array(32), target, typedInput,
  });
}

function encodeReceipt(tag: string, target: Record<string, unknown>) {
  const op = getPwf3Operation("command.receipt", tag);
  if (!op) throw new Error(`Missing command.receipt/${tag}`);
  return encodeValue(op.requestSchema, { tag, owner: "owner", requestId: "req-1", target });
}

it("admits viewer-scoped admin.capture, admin.load (v6+), admin.applications, and admin.workspace (v11+) without SCOPE_PEER_ADMIN", () => {
  fc.assert(fc.property(
    fc.constantFrom("admin.capture" as const, "admin.load" as const, "admin.applications" as const, "admin.workspace" as const),
    fc.bigInt({ min: 0n, max: 8191n }),
    fc.integer({ min: 1, max: 12 }),
    fc.constantFrom(PeerRole.client, PeerRole.owner, PeerRole.dual),
    fc.constantFrom(PeerRole.owner, PeerRole.gateway, PeerRole.dual),
    (tag, grants, threadsVersion, caller, responder) => {
      const selector = tag === "admin.workspace"
        ? { dirId: "/repo", viewer: true }
        : { observation: true, viewer: true };
      const request = encodeRead(tag, selector);
      const minVersion = tag === "admin.applications" || tag === "admin.workspace" ? 11 : 6;
      const requiredScope = tag === "admin.load"
        ? Pwf3GrantScope.SCOPE_NAV_READ
        : Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_TRANSCRIPT_READ;
      const expected = threadsVersion < minVersion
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

it("admits viewer-scoped desktop admin commands and receipts on THREADS_CORE v11 without SCOPE_PEER_ADMIN", () => {
  const commandCases = [
    {
      tag: "admin.launch" as const,
      typedInput: { applicationId: "vscode", launch: { kind: "editor", targetPath: "/repo" } },
      scope: Pwf3GrantScope.SCOPE_THREAD_OPERATE,
    },
    {
      tag: "admin.reloadMcp" as const,
      typedInput: { reloadThread: { backend: "codex", threadId: "t" } },
      scope: Pwf3GrantScope.SCOPE_THREAD_OPERATE,
    },
    {
      tag: "admin.icon" as const,
      typedInput: { icon: "auto", assignment: { instanceId: "owner", clear: true } },
      scope: Pwf3GrantScope.SCOPE_THREAD_OPERATE,
    },
    {
      tag: "admin.name" as const,
      typedInput: { shortName: "mac", assignment: { instanceId: "owner", clear: false } },
      scope: Pwf3GrantScope.SCOPE_THREAD_OPERATE,
    },
    {
      tag: "admin.intake" as const,
      typedInput: { peerId: "owner", intake: { requestId: "intake-1", request: "hello" } },
      scope: Pwf3GrantScope.SCOPE_THREAD_OPERATE,
    },
  ];
  fc.assert(fc.property(
    fc.constantFrom(...commandCases),
    fc.bigInt({ min: 0n, max: 8191n }),
    fc.integer({ min: 1, max: 12 }),
    (entry, grants, threadsVersion) => {
      const target = { owner: "owner", viewer: true };
      const support = supportWithThreadsVersion(threadsVersion);
      const expected = threadsVersion < 11
        ? E.ERR_PROFILE_UNSUPPORTED
        : (entry.scope & ~grants) !== 0n
          ? E.ERR_SCOPE_DENIED
          : undefined;
      expect(authorizePwf3Operation(
        PeerRole.client, support, grants, "command.dispatch", encodeDispatch(entry.tag, target, entry.typedInput), PeerRole.owner,
      )).toBe(expected);
      expect(authorizePwf3Operation(
        PeerRole.client, support, grants, "command.receipt", encodeReceipt(entry.tag, target), PeerRole.owner,
      )).toBe(expected);
    },
  ));
});

it("keeps frozen v1.6.32, non-viewer admin reads/commands, and privileged admin.trust gated on SCOPE_PEER_ADMIN", () => {
  fc.assert(fc.property(
    fc.bigInt({ min: 0n, max: 8191n }),
    fc.integer({ min: 1, max: 11 }),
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

      const trustReq = encodeDispatch("admin.trust", { kind: "project", projectKey: "/repo" }, { enabled: true, trust: {} });
      const expectedTrust = threadsVersion < 5 ? E.ERR_PROFILE_UNSUPPORTED : hasAdmin ? undefined : E.ERR_SCOPE_DENIED;
      expect(authorizePwf3Operation(PeerRole.client, support, grants, "command.dispatch", trustReq, PeerRole.owner))
        .toBe(expectedTrust);
    },
  ));
});

it("rejects viewer: true without observation: true or desktop payload as ERR_INVALID_REQUEST", () => {
  const v11 = supportWithThreadsVersion(11);
  for (const tag of ["admin.capture", "admin.load", "admin.applications"] as const) {
    const request = encodeRead(tag, { viewer: true });
    expect(
      authorizePwf3Operation(PeerRole.client, v11, 8191n, "domain.read", request, PeerRole.owner),
    ).toBe(E.ERR_INVALID_REQUEST);
  }
  for (const [tag, typedInput] of [
    ["admin.launch", { applicationId: "vscode" }],
    ["admin.reloadMcp", {}],
    ["admin.icon", { icon: "auto" }],
    ["admin.name", { shortName: "mac" }],
    ["admin.intake", { peerId: "owner" }],
  ] as const) {
    expect(authorizePwf3Operation(
      PeerRole.client, v11, 8191n, "command.dispatch", encodeDispatch(tag, { owner: "owner", viewer: true }, typedInput), PeerRole.owner,
    )).toBe(E.ERR_INVALID_REQUEST);
  }
});

it("named counterexample: normal paired full peer (4095n) without SCOPE_PEER_ADMIN can run viewer desktop ops on v11 while contained peer (1n) is denied", () => {
  const normalFullPeerGrants = 4095n;
  const v11 = supportWithThreadsVersion(11);
  const v10 = supportWithThreadsVersion(10);

  expect(authorizePwf3Operation(PeerRole.client, v11, normalFullPeerGrants, "domain.read",
    encodeRead("admin.applications", { observation: true, viewer: true }), PeerRole.owner)).toBeUndefined();
  expect(authorizePwf3Operation(PeerRole.client, v11, normalFullPeerGrants, "domain.read",
    encodeRead("admin.workspace", { dirId: "/repo", viewer: true }), PeerRole.owner)).toBeUndefined();
  expect(authorizePwf3Operation(PeerRole.client, v11, normalFullPeerGrants, "command.dispatch",
    encodeDispatch("admin.launch", { owner: "owner", viewer: true }, { applicationId: "vscode", launch: { kind: "editor", targetPath: "/repo" } }),
    PeerRole.owner)).toBeUndefined();
  // Contained peer (1n) is denied wire-level for applications, workspace, and launch.
  expect(authorizePwf3Operation(PeerRole.client, v11, Pwf3GrantScope.SCOPE_NAV_READ, "domain.read",
    encodeRead("admin.applications", { observation: true, viewer: true }), PeerRole.owner)).toBe(E.ERR_SCOPE_DENIED);
  expect(authorizePwf3Operation(PeerRole.client, v11, Pwf3GrantScope.SCOPE_NAV_READ, "domain.read",
    encodeRead("admin.workspace", { dirId: "/repo", viewer: true }), PeerRole.owner)).toBe(E.ERR_SCOPE_DENIED);
  expect(authorizePwf3Operation(PeerRole.client, v11, Pwf3GrantScope.SCOPE_NAV_READ, "command.dispatch",
    encodeDispatch("admin.launch", { owner: "owner", viewer: true }, { applicationId: "vscode", launch: { kind: "editor", targetPath: "/repo" } }),
    PeerRole.owner)).toBe(E.ERR_SCOPE_DENIED);
  // v10 peers reject v11 viewer operations with ERR_PROFILE_UNSUPPORTED.
  expect(authorizePwf3Operation(PeerRole.client, v10, normalFullPeerGrants, "domain.read",
    encodeRead("admin.applications", { observation: true, viewer: true }), PeerRole.owner)).toBe(E.ERR_PROFILE_UNSUPPORTED);
  expect(authorizePwf3Operation(PeerRole.client, v10, normalFullPeerGrants, "domain.read",
    encodeRead("admin.workspace", { dirId: "/repo", viewer: true }), PeerRole.owner)).toBe(E.ERR_PROFILE_UNSUPPORTED);
  // Non-viewer selectors still require SCOPE_PEER_ADMIN.
  expect(authorizePwf3Operation(PeerRole.client, v11, normalFullPeerGrants, "domain.read",
    encodeRead("admin.applications", { observation: true }), PeerRole.owner)).toBe(E.ERR_SCOPE_DENIED);
  expect(authorizePwf3Operation(PeerRole.client, v11, normalFullPeerGrants, "domain.read",
    encodeRead("admin.workspace", { dirId: "/repo" }), PeerRole.owner)).toBe(E.ERR_SCOPE_DENIED);
});
