import { expect, it } from "vitest";
import { Pwf3CoreFeature, Pwf3ProfileId, pwf3Implementations, pwf3ProfileOffers, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import {
  authorizePwf3Operation, connectCallVersion, CORE_NATIVE, PeerRole, validatePwf3Request, validatePwf3Response,
} from "@pwragent/shared/contracts/pwf3-registry";
import { tuple } from "../../pwf3-navigation/wire";

const method = "connect.computers";
const token = new Uint8Array(16);
const scan = tuple("scan");
const threads = tuple("threads", token, "office");

it("negotiates computer browsing independently on verified phone links", () => {
  for (const leg of ["services", "gateway", "desktop", "local", "viewer", "relay"] as const) {
    const available = new Set(pwf3Implementations[leg]);
    const version = () => pwf3ProfileOffers(leg, available).get(Pwf3ProfileId.CONNECT);
    if (leg === "gateway" || leg === "services") {
      expect(version()).toBe(30);
      available.delete("threadSettings");
      expect(version()).toBe(29);
      available.delete("voiceText");
      expect(version()).toBe(28);
      available.delete("replyFiles");
      expect(version()).toBe(27);
      available.delete("voiceLaunch");
      expect(version()).toBe(26);
      available.add("voiceLaunch");
      available.delete("factoryBoard");
      expect(version()).toBe(25);
      available.add("factoryBoard");
      available.delete("computerCatalog");
      expect(version()).toBe(21);
      available.add("computerCatalog");
      available.delete("phoneReview");
      expect(version()).toBe(20);
    } else {
      expect(version()).toBe(leg === "desktop" ? 30 : undefined);
      available.delete("replyFiles");
      expect(version()).toBe(leg === "desktop" ? 26 : undefined);
      available.delete("factoryBoard");
      expect(version()).toBe(leg === "desktop" ? 24 : undefined);
    }
  }
});

it("never routes catalog requests and requires a verified client with both read scopes", () => {
  for (const request of [scan, tuple("scan", token, token), threads, tuple("threads", token, "office", token)]) {
    expect(connectCallVersion(method, request)).toBeUndefined();
    for (const role of Object.values(PeerRole)) for (const authenticatedConnectIngress of [false, true]) {
      for (const version of [19, 21, 24, 25, 26, 27, 28]) for (const scopes of [1n, 2n, 3n, 15n]) {
        const error = authorizePwf3Operation(role, {
          coreFeatureBits: CORE_NATIVE, authenticatedConnectIngress, profiles: new Map([[13, version], [1, 5]]),
        }, scopes, method, request);
        expect(error === undefined).toBe(role === PeerRole.client && authenticatedConnectIngress && version >= 25 && scopes >= 3n);
      }
    }
  }
});

it("rejects partial continuations, oversized batches, duplicate identities and invented rights", () => {
  const row = tuple("office", "Office", 7, 16, "ABC12345", true);
  const page = tuple(token, [row]);
  expect(() => validatePwf3Response(method, scan, page)).not.toThrow();
  for (const bad of [tuple("scan", token), tuple("scan", undefined, token), tuple("scan", token, new Uint8Array(17)),
    tuple("threads", token), tuple("threads", token, "office", token, "other")]) {
    expect(() => validatePwf3Request(method, bad)).toThrow();
  }
  for (const bad of [tuple(token, [row, row]), tuple(token, [new Map(row).set(3, 1)]),
    tuple(token, Array.from({ length: 17 }, (_, i) => new Map(row).set(1, "office" + i))),
    tuple(token, [], new Uint8Array(17))]) {
    expect(() => validatePwf3Response(method, scan, bad)).toThrow();
  }
});

it.each([19, 20, 21, 22, 23, 24, 25, 26, 27, 28])("does not grant desktop revisions on a phone offering CONNECT %i", version => {
  const call = (method: string, params: ReturnType<typeof tuple>) => authorizePwf3Operation(PeerRole.client, {
    profiles: pwf3ProfileOffers("services").set(Pwf3ProfileId.CONNECT, version), coreFeatureBits: CORE_NATIVE, authenticatedConnectIngress: true,
  }, 15n, method, params);
  expect(call("connect.inbox", tuple("item", "x"))).toBeUndefined();
  expect(call("connect.inbox", tuple("item", "x", true))).toBe(E.ERR_PROFILE_UNSUPPORTED);
  expect(call("connect.checkStart", tuple("x"))).toBe(E.ERR_PROFILE_UNSUPPORTED);
  expect(call("connect.phoneGrant", tuple())).toBe(E.ERR_SCOPE_DENIED);
  expect(call("connect.placement", tuple())).toBe(E.ERR_SCOPE_DENIED);
  const target = tuple("thread", tuple("x", "codex"));
  const command = (input: ReturnType<typeof tuple>) =>
    call("command.dispatch", tuple("todo.action", "owner", "request", 1, new Uint8Array(32), target, input));
  const proposal = tuple("card", new Uint8Array(16), "start_thread", tuple("default", "daybreakBlue", new Uint8Array(32), "default"));
  expect(command(proposal)).toBeUndefined();
  expect(command(proposal.set(5, tuple("x", "x", "x", "x", "x", "x")))).toBe(E.ERR_PROFILE_UNSUPPORTED);
});

it.each([PeerRole.gateway, PeerRole.dual])("preserves desktop grant and placement reads on role %i", role => {
  for (const version of [21, 22, 23, 24, 26]) {
    const call = (method: string, params = tuple()) => authorizePwf3Operation(role, {
      profiles: pwf3ProfileOffers("desktop").set(Pwf3ProfileId.CONNECT, version), coreFeatureBits: CORE_NATIVE | Pwf3CoreFeature.CORE_PHONE_OPERATIONS,
    }, 15n, method, params);
    expect(call("connect.computers", scan)).toBe(E.ERR_SCOPE_DENIED);
    expect(call("connect.phoneGrant")).toBe(version >= 23 ? undefined : E.ERR_PROFILE_UNSUPPORTED);
    expect(call("connect.placement")).toBe(version >= 24 ? undefined : E.ERR_PROFILE_UNSUPPORTED);
  }
});
