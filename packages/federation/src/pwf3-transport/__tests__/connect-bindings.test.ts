import { expect, it } from "vitest";
import {
  PWF3_CONNECT_DESKTOP_VERSION, PWF3_CONNECT_PHONE_VERSION, PWF3_CORE_FEATURE_MASK, pwf3ProfileHistory, WireErrorCode,
} from "@pwragent/shared/contracts/pwf3";
import { sample } from "@pwragent/shared/contracts/__tests__/pwf3-minimal-request";
import {
  authorizePwf3Operation, describePwf3Operation, getPwf3Operation, PeerRole, ProfileId, pwf3Operations, validatePwf3Response,
} from "@pwragent/shared/contracts/pwf3-registry";
import { tuple } from "../../pwf3-navigation/wire";
import {
  activityField, connectCallVersion, createdSetupFailureField, historyActivityField, historyImagesField,
  historyPicturesField, historyStepsField, historyWorkingField, lastPlainLaunchField, stepsField,
  launchFields, todoReopenField, turnImagesField, turnSteerField, workingField,
} from "../connect-route";

it("never offers a phone route for an unregistered variant, even in a CONNECT family", () => {
  for (const method of ["connect.inbox", "connect.image", "connect.voice", "command.dispatch", "command.receipt"]) {
    expect(connectCallVersion(method, tuple("future")), method).toBeUndefined();
  }
});

it("preserves the published CONNECT keys even if two optional fields swap order", () => {
  expect({ historyPicturesField, historyActivityField, historyStepsField, activityField, stepsField,
    historyImagesField, historyWorkingField, workingField, todoReopenField, turnImagesField, turnSteerField,
    lastPlainLaunchField, createdSetupFailureField, launchFields }).toEqual({
    historyPicturesField: 9, historyActivityField: 10, historyStepsField: 11, activityField: 6, stepsField: 7,
    historyImagesField: 6, historyWorkingField: 7, workingField: 5, todoReopenField: 3, turnImagesField: 23, turnSteerField: 25,
    lastPlainLaunchField: 4, createdSetupFailureField: 7,
    launchFields: { executionMode: 5, serviceTier: 6, reasoningEffort: 7, fastMode: 8, workMode: 14, environment: 22 },
  });
});

it("distinguishes phone ingress from a gateway reading owner inventory on the same collection", () => {
  const inventory = getPwf3Operation("collection.read", 1)!;
  const scope = tuple("connect-owner", "summary", "owner", new Uint8Array(32));
  const gateway = tuple(1, tuple("gateway", "summary"));
  expect(describePwf3Operation(inventory.resolve(gateway)).admission).toMatchObject({
    from: [1], grants: "3", minimum: 3, additional: [[13, 2]], connectIngress: true, connectOwner: false,
  });
  for (const known of [false, true]) {
    const request = tuple(1, scope);
    if (known) request.set(6, new Uint8Array(32));
    expect(describePwf3Operation(inventory.resolve(request)).admission).toMatchObject({
      from: [3, 4], grants: "3", additional: [[13, known ? 3 : 2]], connectIngress: false, connectOwner: true,
    });
    expect(connectCallVersion("collection.read", request)).toBeUndefined();
  }
});

it("rejects an older history reply when the phone requested running state", () => {
  const request = tuple(tuple("thread", "codex"), 10);
  const page = tuple([], undefined, undefined, tuple(77, 33));
  request.set(6, true);
  expect(connectCallVersion("thread.history", request)).toBe(9);
  expect(validatePwf3Response("thread.history", request, page)).toMatchObject({ turns: [] });
  request.set(7, true);
  expect(connectCallVersion("thread.history", request)).toBe(12);
  expect(() => validatePwf3Response("thread.history", request, page)).toThrow("working");
  expect(validatePwf3Response("thread.history", request, page.set(5, false))).toMatchObject({ working: false });
});

it("advertises the implemented CONNECT floors separately for desktop and verified phone links", () => {
  const floors = pwf3Operations.flatMap(op => op.phoneRoute?.cases.map(rule => rule.version) ?? []);
  expect(PWF3_CONNECT_DESKTOP_VERSION).toBe(29);
  expect(Math.max(...floors)).toBe(PWF3_CONNECT_DESKTOP_VERSION);
  const direct = pwf3Operations.filter(op => op.profileId === ProfileId.CONNECT && op.requiresConnectIngress);
  expect(PWF3_CONNECT_PHONE_VERSION).toBe(29);
  const desktop = new Set<number>(pwf3ProfileHistory.CONNECT.filter(([, leg]) => leg === "desktop").map(([v]) => v));
  const phone = [...floors, ...direct.map(op => op.profileVersion)].filter(version => !desktop.has(version));
  expect(Math.max(...phone)).toBe(PWF3_CONNECT_PHONE_VERSION);
});

it("only admits Undo from verified clients at CONNECT 16 and keeps dismissal at 7", () => {
  const method = "command.dispatch";
  const target = tuple("thread", tuple("task", "codex"));
  const input = tuple("card", new Uint8Array(16).fill(33));
  const request = tuple("todo.resolve", "owner", "request", 123, new Uint8Array(32), target, input);
  const gate = (version: number, verified: boolean, caller: PeerRole = PeerRole.client, grants = 8n) =>
    authorizePwf3Operation(caller, {
      coreFeatureBits: PWF3_CORE_FEATURE_MASK, authenticatedConnectIngress: verified,
      profiles: new Map([[ProfileId.THREAD_TODOS, 1], [ProfileId.CONNECT, version]]),
    }, grants, method, request);
  expect(connectCallVersion(method, request)).toBe(7);
  expect(gate(15, false)).toBeUndefined();
  input.set(3, true);
  expect(connectCallVersion(method, request)).toBe(16);
  expect(gate(15, true)).toBe(WireErrorCode.ERR_PROFILE_UNSUPPORTED);
  expect(gate(16, false)).toBe(WireErrorCode.ERR_SCOPE_DENIED);
  expect(gate(16, true, PeerRole.gateway)).toBe(WireErrorCode.ERR_SCOPE_DENIED);
  expect(gate(16, true, PeerRole.client, 7n)).toBe(WireErrorCode.ERR_SCOPE_DENIED);
  expect(gate(16, true)).toBeUndefined();
  input.set(3, false);
  expect(gate(16, true)).toBe(WireErrorCode.ERR_INVALID_REQUEST);
});

it.each(["status", "start", "pull", "push", "end"])("terminates voice %s only on verified v15 phone ingress", tag => {
  const method = "connect.voice";
  const request = sample(getPwf3Operation(method, tag)!.requestSchema.describe());
  const authorize = (version: number, grants: bigint, verified: boolean, caller: PeerRole = PeerRole.client) => authorizePwf3Operation(caller, {
    coreFeatureBits: PWF3_CORE_FEATURE_MASK, authenticatedConnectIngress: verified,
    profiles: new Map([[ProfileId.CONNECT, version]]),
  }, grants, method, request);
  expect(connectCallVersion(method, request)).toBeUndefined();
  expect(authorize(14, 3n, true)).toBe(WireErrorCode.ERR_PROFILE_UNSUPPORTED);
  expect(authorize(15, 3n, false)).toBe(WireErrorCode.ERR_SCOPE_DENIED);
  expect(authorize(15, 3n, true, PeerRole.gateway)).toBe(WireErrorCode.ERR_SCOPE_DENIED);
  expect(authorize(15, 1n, true)).toBe(WireErrorCode.ERR_SCOPE_DENIED);
  expect(authorize(15, 3n, true)).toBeUndefined();
});

const thread = tuple("thread", "codex");
it.each([
  ["working with pictures", "thread.history", tuple(thread, 10).set(7, true).set(9, true), 13, 3n],
  ["live activity", "thread.history", tuple(thread, 10).set(7, true).set(9, true).set(10, true), 14, 3n],
  ["prior steps", "thread.history", tuple(thread, 1, "earlier").set(11, true), 14, 3n],
  ["read picture", "connect.image", tuple("get", thread, "message", new Uint8Array(16), "full", 0), 13, 3n],
  ["open a linked file", "connect.image", tuple("file", thread, "/work/a.pdf", 0), 28, 3n],
  ["upload image", "connect.image", tuple("put", new Uint8Array(32), "image/png", 1, 0, Uint8Array.of(11)), 9, 7n],
] as const)("requires the negotiated route version and grant for %s", (_, method, request, floor, grant) => {
  const authorize = (version: number, scopes: bigint) => authorizePwf3Operation(PeerRole.client, {
    coreFeatureBits: PWF3_CORE_FEATURE_MASK, authenticatedConnectIngress: true,
    profiles: new Map([[ProfileId.THREADS_CORE, 1], [ProfileId.CONNECT, version]]),
  }, scopes, method, request);
  expect(connectCallVersion(method, request)).toBe(floor);
  expect(authorize(floor - 1, grant)).toBe(WireErrorCode.ERR_PROFILE_UNSUPPORTED);
  expect(authorize(floor, grant >> 1n)).toBe(WireErrorCode.ERR_SCOPE_DENIED);
  expect(authorize(floor, grant)).toBeUndefined();
});
