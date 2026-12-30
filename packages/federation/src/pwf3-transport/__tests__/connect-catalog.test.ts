import { expect, it } from "vitest";
import { Pwf3ProfileId, pwf3Implementations, pwf3ProfileOffers } from "@pwragent/shared/contracts/pwf3";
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
      expect(version()).toBe(25);
      available.delete("computerCatalog");
      expect(version()).toBe(21);
      available.add("computerCatalog");
      available.delete("phoneReview");
      expect(version()).toBe(20);
    } else {
      expect(version()).toBe(leg === "desktop" ? 24 : undefined);
    }
  }
});

it("never routes catalog requests and requires a verified client with both read scopes", () => {
  for (const request of [scan, tuple("scan", token, token), threads, tuple("threads", token, "office", token)]) {
    expect(connectCallVersion(method, request)).toBeUndefined();
    for (const role of Object.values(PeerRole)) for (const authenticatedConnectIngress of [false, true]) {
      for (const version of [19, 21, 24, 25]) for (const scopes of [1n, 2n, 3n, 15n]) {
        const error = authorizePwf3Operation(role, {
          coreFeatureBits: CORE_NATIVE, authenticatedConnectIngress, profiles: new Map([[13, version], [1, 5]]),
        }, scopes, method, request);
        expect(error === undefined).toBe(role === PeerRole.client && authenticatedConnectIngress && version === 25 && scopes >= 3n);
      }
    }
  }
});

it("rejects partial continuations, oversized batches, duplicate identities and invented rights", () => {
  const row = tuple("office", "Office", 7, 16, "ABC12345");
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
