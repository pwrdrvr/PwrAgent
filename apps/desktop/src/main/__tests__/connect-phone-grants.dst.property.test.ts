import fc from "fast-check";
import { expect, it } from "vitest";
import { Pwf3CoreFeature, Pwf3PeerRole, Pwf3ProfileId } from "@pwragent/shared/contracts/pwf3";
import { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const device = "device-" + "a".repeat(43);
const link = (peer: string) => ({
  peer, localId: "gateway", signal: new AbortController().signal, receiveScopes: 15n, peerReceiveScopes: 15n,
  profiles: new Map([[Pwf3ProfileId.CONNECT, 23], [Pwf3ProfileId.NAVIGATION, 5]]),
  role: Pwf3PeerRole.dual, peerRole: Pwf3PeerRole.dual, features: Pwf3CoreFeature.CORE_NATIVE,
  authenticatedConnectIngress: peer === device, onConnectNarrowed() {}, refresh() {},
}) as unknown as Session;
const unused = async () => { throw new Error("Unexpected owner read"); };

function chain(delay: () => Promise<void>) {
  const phone = link(device);
  const bridge = new ConnectBridge();
  let online = true, calls = 0, revision = 0;
  bridge.phone(phone);
  bridge.peer(link("hub"), () => 7, unused, async method => {
    if (method !== "connect.phoneGrant") throw Error(method);
    calls++;
    await delay();
    return { ok: true, value: tuple(15) };
  });
  bridge.setSiblingRoute(id => online && id === "owner"
    ? { via: "hub", version: 23, revision: String(revision), grant: 15 } : undefined);
  return {
    discover: (incomplete?: () => void) => bridge.discover(phone, "owner", incomplete),
    reader: () => bridge.summaryReader(phone, "owner"),
    owner: () => bridge.ownerThreads(phone, "owner"),
    calls: () => calls,
    change(next: boolean, replace = false) {
      online = next;
      if (replace) revision++;
      bridge.refresh();
    },
  };
}

it("a busy probe neither admits the new caller nor cancels a previously admitted read", async () => {
  let busy = false;
  const rig = chain(async () => { if (busy) throw Error("Busy"); });
  expect(await rig.discover()).toBe(true);
  const reader = rig.reader();
  busy = true;
  let incomplete = 0;
  const scan = () => rig.discover(() => { incomplete++; });
  expect(await Promise.all([scan(), scan()])).toEqual([false, false]);
  expect(incomplete).toBe(2);
  expect(rig.calls()).toBe(2);
  expect(rig.reader()).toBe(reader);
  rig.change(false);
  expect(rig.reader()).toBeUndefined();
});

it("retires an old phone reader even when a withdrawn grant returns on the same link", async () => {
  const rig = chain(async () => {});
  expect(await rig.discover()).toBe(true);
  const old = rig.reader();
  const owner = rig.owner();
  rig.change(false);
  rig.change(true);
  expect(rig.owner()).toBe("offline");
  expect(await rig.discover()).toBe(true);
  expect(rig.reader()).not.toBe(old);
  expect(typeof owner === "object" && owner.currentGrant?.()).toBe(0);
});

// Seed 224784845, path 29:1. The old grant reply arrived after an
// intervening withdrawal, once the same directory identity was back.
it("discards a grant reply after refresh, removal and reappearance", async () => {
  const pending = Promise.withResolvers<void>();
  const rig = chain(() => pending.promise);
  const reply = rig.discover();
  rig.change(true);
  rig.change(false);
  rig.change(true);
  pending.resolve();
  expect(await reply).toBe(false);
  expect(rig.reader()).toBeUndefined();
});

it("a grant probe cannot span withdrawal or replacement, including a coalesced second read", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.constantFrom("replace", "off", "on", "refresh"),
    { minLength: 1, maxLength: 8, size: "max" }), async (scheduler, events) => {
    const rig = chain(() => scheduler.schedule(Promise.resolve(), "grant reply"));
    let retired = false, online = true;
    const probe = Promise.all([rig.discover(), rig.discover()]);
    const changes = events.map(event => scheduler.schedule(Promise.resolve(), event).then(() => {
      if (event === "off" || event === "replace") retired = true;
      if (event === "off" || event === "on") online = event === "on";
      rig.change(online, event === "replace");
    }));
    let done = false;
    const finished = Promise.all([probe, ...changes]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    await finished;
    expect(rig.calls()).toBe(1);
    expect(Boolean(rig.reader())).toBe(!retired);
    expect(rig.owner() === "offline").toBe(retired);
  }), { numRuns: dstRunCount(8) });
});

it.each([32, 64, 128])("checks signed viewer membership without scanning every one of %i owners per request", count => {
  const phone = link(device);
  const bridge = new ConnectBridge();
  bridge.phone(phone);
  let probes = 0;
  for (let i = 0; i < count; i++) bridge.peer(link("direct-" + String(i).padStart(3, "0")), () => { probes++; return 7; }, unused, unused);
  for (let i = 0; i < count; i++) expect(bridge.listed(phone, "direct-" + String(i).padStart(3, "0"))).toBe(i < 31);
  expect(probes).toBeLessThanOrEqual(31 * count);
});
