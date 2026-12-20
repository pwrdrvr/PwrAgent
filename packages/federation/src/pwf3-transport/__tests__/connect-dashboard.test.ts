import { expect, it } from "vitest";
import { Pwf3CoreFeature, Pwf3PeerRole, Pwf3ProfileId } from "@pwragent/shared/contracts/pwf3";
import { ConnectBridge } from "../connect-bridge";
import type { Session } from "../session";
import { tuple } from "../../pwf3-navigation/wire";
import { encodeBytes } from "../../pwf3/cbor-values";
import { unpackPacket } from "../connect-channel";

const gateway = { owner: "00000000-0000-4000-8000-000000000001", key: "A".repeat(43) };
const target = { owner: "00000000-0000-4000-8000-000000000002", key: "E".repeat(43) };
const device = "c".repeat(43);

it("keeps retired approval and monitor packets out of private circuits", () => {
  const pin = tuple(gateway.owner, gateway.key);
  const owner = tuple(target.owner, target.key);
  for (const message of [
    tuple(7, pin, device, true, 3, 7),
    tuple(8, 1, pin, device, owner, 50),
    tuple(9, 1, "included", new Uint8Array(32)),
    tuple(10, 1), tuple(11, 1), tuple(12, pin),
  ]) {
    expect(() => unpackPacket(encodeBytes(message))).toThrow();
  }
});

it("counts only native summary readers against the dashboard peer limit", () => {
  const bridge = new ConnectBridge();
  const session = (peer: string, overrides: Partial<Session> = {}) => ({
    peer, signal: new AbortController().signal, receiveScopes: 3n, peerReceiveScopes: 3n,
    profiles: new Map([[Pwf3ProfileId.CONNECT, 2], [Pwf3ProfileId.NAVIGATION, 1]]),
    role: Pwf3PeerRole.dual, peerRole: Pwf3PeerRole.dual, features: Pwf3CoreFeature.CORE_NATIVE,
    bindConnect() {}, send() {}, ...overrides,
  }) as unknown as Session;
  const phone = session("device", { authenticatedConnectIngress: true });
  bridge.phone(phone);
  const reader = async () => { throw new Error("Discovery must not read summaries"); };
  for (let i = 0; i < 32; i++) {
    bridge.peer(session("legacy-" + i, { profiles: new Map([[13, 1], [1, 1]]) }), () => 3, reader);
  }
  bridge.peer(session("no-nav", { profiles: new Map([[13, 2]]) }), () => 3, reader);
  bridge.peer(session("no-native", { features: 0n }), () => 3, reader);
  bridge.peer(session("client", { peerRole: Pwf3PeerRole.client }), () => 3, reader);
  expect(bridge.summaryOwners(phone)).toEqual(new Map());
  const ids: string[] = [];
  for (let i = 0; i < 31; i++) {
    const id = "current-" + i;
    bridge.peer(session(id), () => 3, reader);
    ids.push(id);
  }
  const eligible = bridge.summaryOwners(phone)!;
  expect([...eligible.keys()]).toEqual(ids);
  expect(eligible.get("current-1")?.supportsKnownRev).toBe(false);
  bridge.refresh();
  expect(bridge.retainsSummaryOwners(eligible)).toBe(true);
  const replacement = new Map(eligible);
  replacement.set("current-1", async () => { throw new Error("Replaced link"); });
  expect(bridge.retainsSummaryOwners(replacement)).toBe(false);
  bridge.peer(session("over-limit"), () => 3, reader);
  expect(bridge.retainsSummaryOwners(eligible)).toBe(false);
  expect(bridge.summaryOwners(phone)).toBeUndefined();
});
