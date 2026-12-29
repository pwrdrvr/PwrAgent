import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { type DetCbor, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import {
  authorizePwf3Operation, connectCallVersion, getPwf3Operation, PeerRole, pwf3Operations,
  validatePwf3Request, validatePwf3Response, validatePwf3StreamItem,
} from "@pwragent/shared/contracts/pwf3-registry";
import { tuple } from "../../pwf3-navigation/wire";
import { decodeCbor, encodeBytes } from "../../pwf3/cbor-values";
import { decodeNativeRequest } from "../native-rpc";
import type { Session } from "../session";
import { viewerCases, type ViewerCase } from "./viewer-wire-cases";

const device = "device-" + "v".repeat(43);
const native = 0x100n, relay = 0x80n, window = 0x1000n, services = 0x4000n;
const features = native | relay | window | services;
const profiles = new Map([[1, 5], [2, 5], [5, 2], [10, 1], [13, 18]]);

function roundTrip(value: DetCbor) {
  const bytes = encodeBytes(value);
  const parsed = decodeCbor(bytes);
  if (!parsed.ok) throw Error("Invalid fixture");
  expect(encodeBytes(parsed.value)).toEqual(bytes);
  return parsed.value;
}

function floor({ service }: ViewerCase) {
  switch (service) {
    case "files": case "decision": return [2, 2];
    case "terminal": return [10, 1];
    case "workspace": return [5, 2];
    case "seen": return [2, 5];
    case "window": return [2, 1];
  }
}

it.each(viewerCases)("checks the exact $service $method wire and domain admission %#", sample => {
  const { method, grant, reply, stream, service } = sample;
  const request = roundTrip(sample.request);
  validatePwf3Request(method, request);
  expect(() => validatePwf3Request(method, tuple())).toThrow();
  validatePwf3Response(method, request, roundTrip(reply), features);
  if (stream) validatePwf3StreamItem(method, request, roundTrip(stream), features);
  const [id, minimum] = floor(sample);
  const gate = (v: number, bits: bigint, rights: bigint) => authorizePwf3Operation(PeerRole.client, {
    profiles: new Map(profiles).set(id, v), coreFeatureBits: bits, authenticatedConnectIngress: true,
  }, rights, method, request);
  expect(gate(minimum, features, grant)).toBeUndefined();
  expect(gate(minimum - 1, features, grant)).toBe(E.ERR_PROFILE_UNSUPPORTED);
  expect(gate(minimum, features, grant & (grant - 1n))).toBe(E.ERR_SCOPE_DENIED);
  if (service === "window" || service === "decision") {
    expect(gate(minimum, features & ~(service === "window" ? window : services), grant)).toBe(E.ERR_PROFILE_UNSUPPORTED);
  }
});

function version({ service, method, request }: ViewerCase) {
  if (service === "seen" || (method === "events.subscribe" && request instanceof Map && request.get(2) === "command")) return;
  return service === "window" ? 5 : 17;
}

it("checks both legs of each added phone selector against the previous offer", () => {
  const covered = new Set<string>();
  for (const sample of viewerCases) {
    const { method, service, grant } = sample;
    const request = roundTrip(sample.request);
    const expected = version(sample);
    expect(connectCallVersion(method, request)).toBe(expected);
    if (expected !== 17) continue;
    const { variant } = getPwf3Operation(method)!.resolve(request);
    covered.add(variant === undefined ? method : method + "/" + variant);
    const required = service === "decision" ? 15n : grant | 7n;
    for (const owner of [false, true]) {
      const route = owner ? tuple("host", [device, "hub"], required, "phone:" + device) : tuple("host", [device], required);
      // An ordinary computer RPC must never be interpreted as an admitted
      // phone call when a leg, its role or its grant no longer qualifies.
      const invoke = (revision: number, bits: bigint, scopes: bigint, valid = true) => {
        const session: Partial<Session> = {
          localId: owner ? "host" : "hub", peer: owner ? "hub" : device, authenticatedConnectIngress: !owner && valid,
          role: owner ? PeerRole.owner : PeerRole.dual, peerRole: owner && valid ? PeerRole.gateway : PeerRole.client,
          receiveScopes: scopes, peerReceiveScopes: scopes, features: bits, profiles: new Map(profiles).set(13, revision),
        };
        const decoded = decodeNativeRequest(session as Session, "incoming", method, request, route);
        return decoded.ok ? decoded.value.connect : undefined;
      };
      const label = service + " " + method + " owner=" + owner;
      expect(invoke(17, features, required), label).toBe(owner ? "owner" : "phone");
      expect(invoke(17, features, required, false), label).toBeUndefined();
      expect(invoke(16, features, required), label).toBeUndefined();
      expect(invoke(17, features & ~services, required), label).toBeUndefined();
      for (let bit = 1n; bit <= required; bit <<= 1n) {
        if (!(required & bit) || (owner && bit === 8n)) continue; // Management belongs to pairing.
        expect(invoke(17, features, required & ~bit), label + " without " + bit).toBeUndefined();
      }
    }
  }
  const declared = pwf3Operations.filter(op => op.phoneRoute?.cases.some(rule => rule.version === 17));
  expect(covered).toEqual(new Set(declared.map(op => op.variant === undefined ? op.method : op.method + "/" + op.variant)));
});

it("pins the encoded viewer requests, replies and stream events independently of schema selection", () => {
  const entries = viewerCases.map(({ method, request, reply, stream }) => tuple(method, request, reply, stream));
  expect(createHash("sha256").update(encodeBytes(entries)).digest("base64")).toBe("ymoL77vZB63KRV854IxXIq7bZZosG0EWTQJEK/vISOU=");
});
