import { expect, it } from "vitest";
import { Pwf3CoreFeature, Pwf3PeerRole, Pwf3ProfileId } from "@pwragent/shared/contracts/pwf3";
import { ConnectBridge } from "../connect-bridge";
import type { Session } from "../session";

it("keeps every unique native reader beyond the phone dashboard page", () => {
  const bridge = new ConnectBridge();
  const session = (peer: string, overrides: Partial<Session> = {}) => ({
    peer, signal: new AbortController().signal, receiveScopes: 3n, peerReceiveScopes: 3n,
    profiles: new Map([[Pwf3ProfileId.CONNECT, 2], [Pwf3ProfileId.NAVIGATION, 1]]),
    role: Pwf3PeerRole.dual, peerRole: Pwf3PeerRole.dual, features: Pwf3CoreFeature.CORE_NATIVE,
    onConnectNarrowed() {}, ...overrides,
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
  ids.sort();
  const eligible = bridge.summaryOwners(phone)!;
  expect([...eligible.keys()]).toEqual(ids);
  expect(eligible.get("current-1")?.supportsKnownRev).toBe(false);
  bridge.refresh();
  expect(bridge.remainingSummaryOwners(eligible)).toEqual(eligible);
  const replacement = new Map(eligible);
  replacement.set("current-1", async () => { throw new Error("Replaced link"); });
  expect([...bridge.remainingSummaryOwners(replacement)!.keys()]).toEqual(ids.filter(id => id !== "current-1"));
  // Two links for one computer withhold that computer alone.
  const second = new AbortController();
  bridge.peer(session("current-2", { signal: second.signal }), () => 3, reader);
  expect([...bridge.summaryOwners(phone)!.keys()]).toEqual(ids.filter(id => id !== "current-2"));
  second.abort();
  expect(bridge.summaryOwners(phone)).toEqual(eligible);
  bridge.peer(session("over-limit"), () => 3, reader);
  expect(bridge.remainingSummaryOwners(eligible)).toEqual(eligible);
  expect([...bridge.summaryOwners(phone)!.keys()]).toEqual([...ids, "over-limit"]);
});

it.each([[2, 2], [4, 2], [8, 2], [2, 4], [2, 8], [4, 4], [8, 8]])(
  "resolves %i owners by identity across %i targeted operations", (count, burst) => {
    const bridge = new ConnectBridge();
    const link = (peer: string, signal = new AbortController().signal) => ({
      peer, signal, receiveScopes: 7n, peerReceiveScopes: 7n,
      profiles: new Map([[Pwf3ProfileId.CONNECT, 18], [Pwf3ProfileId.NAVIGATION, 1]]),
      role: Pwf3PeerRole.dual, peerRole: Pwf3PeerRole.dual, features: Pwf3CoreFeature.CORE_NATIVE,
      authenticatedConnectIngress: peer === "phone", onConnectNarrowed() {},
    }) as unknown as Session;
    const phone = link("phone");
    bridge.phone(phone);
    let target = 0, unrelated = 0, scopes = 7;
    const unused = async () => { throw new Error("Resolution must not start a read"); };
    const selected = link("selected");
    bridge.peer(selected, () => { target++; return scopes; }, unused, unused);
    for (let i = 1; i < count; i++) bridge.peer(link("other-" + i), () => { unrelated++; return 7; }, unused, unused);
    for (let n = 0; n < burst; n++) {
      expect(bridge.ownerThreads(phone, "selected")).toMatchObject({ grant: 7, session: selected });
    }
    expect({ target, unrelated }).toEqual({ target: burst, unrelated: 0 });
    const old = bridge.ownerThreads(phone, "selected");
    if (typeof old === "string") throw new Error("Missing route");
    scopes = 0;
    expect(old.currentGrant?.()).toBe(0);
    expect(bridge.ownerThreads(phone, "selected")).toBe("offline");
    scopes = 7;
    const replacement = new AbortController();
    bridge.peer(link("selected", replacement.signal), () => 7, unused, unused);
    expect(old.currentGrant?.()).toBeUndefined();
    expect(bridge.ownerThreads(phone, "selected")).toBe("offline");
    replacement.abort();
    expect(bridge.ownerThreads(phone, "selected")).toMatchObject({ grant: 7 });
    for (let i = count; i < 32; i++) bridge.peer(link("other-" + i), () => 7, unused, unused);
    // The per-owner oracle is the link itself. Other owners never vote on access.
    unrelated = 0;
    expect(bridge.ownerThreads(phone, "selected")).toMatchObject({ grant: 7, session: selected });
    expect(unrelated).toBe(0);
    expect(bridge.threadAccess(phone).size).toBe(32);
    expect(bridge.ownerThreads(phone, "other-31")).toMatchObject({ grant: 7 });
  },
);
