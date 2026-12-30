import { expect, it, vi } from "vitest";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import * as placement from "../federation/connect-placement";
import { phonePlacement } from "../federation/connect-placement";
import { Pwf3ConnectVersion } from "@pwragent/shared/contracts/pwf3";
import { placementReport, type PlacementReport } from "@pwragent/shared/contracts/pwf3-phone-placement";
import { connectPhone } from "./helpers/connect-phone";
import { gatewayId, link, ownerIds, topology } from "./helpers/connect-topology";
import { desk, fakeVoice, talk } from "./helpers/phone-voice";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));
vi.mock("../app-server/navigation-query-source", () => ({ loadLocalNavigationQueryIndex: async () => ({ threads: [], directories: [] }) }));

const [modern, older] = ownerIds;
const cpu = (granted: number) => ({ capacity: 8, granted, queued: 0 });

async function fleet(scopes = 15n, grant: 3 | 7 = 7, routed?: { first: number; last: number }) {
  const voice = fakeVoice();
  const reads = vi.fn(async (id: string): Promise<PlacementReport> => ({
    sampledAt: Date.now(), cpu: cpu(id === gatewayId ? 8 : 1), connection: "wired",
  }));
  const consent = { sharePhoneCapacity: true, sharePhoneConnection: true };
  const t = await topology(gatewayId, ownerIds, id => ({
    inbox: desk().inbox, placement: { read: () => reads(id), consent: () => consent },
  }), { voice: voice.port, ownerName: () => "Gateway" }, ["Twin", "Twin"], true);
  let far: Awaited<ReturnType<typeof link>> | undefined;
  if (routed) {
    const hub = t.owners[0]!, remote = t.owners[1]!;
    const peers = [t.gateway, hub, remote];
    for (const a of peers) for (const b of peers) if (a !== b) a.grants.set(b.id, grant);
    await link(t.gateway, hub, routed.first);
    far = await link(hub, remote, routed.last);
    t.gateway.routes.set(remote.id, { via: hub.id, version: routed.last, revision: "out" });
    remote.routes.set(gatewayId, { via: hub.id, version: routed.first, revision: "in" });
  } else {
    for (const owner of t.owners) {
      t.gateway.grants.set(owner.id, grant);
      owner.grants.set(gatewayId, grant);
      await link(t.gateway, owner, owner.id === modern ? Pwf3ConnectVersion.placement : Pwf3ConnectVersion.admission);
    }
  }
  // A phone pairs with a host UUID independent of the federation gateway ID.
  const pairing = "00000000-0000-4000-8000-000000000099";
  const phone = await connectPhone({ ...t.gateway, id: pairing, identity: { ...t.gateway.identity, id: pairing } },
    t.reads, scopes, undefined, true, 20);
  expect(phone.session.localId).toBe(pairing);
  await talk(phone);
  const list = async (ids: readonly string[] = [gatewayId, ...ownerIds], cursor?: string, nextCursor?: string) => {
    const instances = ids.map(instanceId => ({
      instanceId, isLocal: instanceId === gatewayId, notes: "private", status: "connected",
      host: { machineId: "mach_" + instanceId, platform: "darwin", cpuCount: 8 },
      capabilities: ["thread_navigation", "turn_control", "launchpad_metadata"],
    }));
    const { value, ok } = await voice.tool("list_federation_instances", { includeLoad: true, cursor }, async () => ({
      success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ instances, nextCursor }) }],
    }));
    expect(ok).toBe(true);
    expect(JSON.stringify(value)).not.toContain("private");
    return value;
  };
  return { ...t, phone, voice, list, reads, consent, far };
}

it("#5988 recommends room before unknown before reserved over an existing phone session", async () => {
  const t = await fleet();
  const page = await t.list();
  expect(page.suggestedInstanceIds).toEqual([modern, older, gatewayId]);
  expect(page.placements).toMatchObject([
    { representativeInstanceId: modern, machine: { reservations: { ...cpu(1), available: 7 } } },
    { representativeInstanceId: older, machine: { reservations: null } },
    { representativeInstanceId: gatewayId, machine: { reservations: { ...cpu(8), available: 0 } } },
  ]);
  expect(t.reads).toHaveBeenCalledTimes(2);
  expect(t.reads).not.toHaveBeenCalledWith(older);
  await t.voice.tool("set_computer_use", { instanceId: modern, use: "exclude" });
  expect((await t.list()).suggestedInstanceIds).toEqual([older, gatewayId]);
});

it("#5989 refreshes each report, drops opted-out facts and leaves older peers usable", async () => {
  const t = await fleet();
  for (const connection of ["wifi", "metered", undefined] as const) {
    t.reads.mockImplementation(async () => ({ sampledAt: Date.now(), ...connection ? { connection } : {} }));
    const page = await t.list([modern, older]);
    expect(page.instances[0].placement.connectionClass).toBe(connection ?? null);
    expect(page.instances[1].placement.connectionClass).toBeNull();
    expect(page.suggestedInstanceIds).toContain(older);
  }
});

it.each([[3n, 7], [7n, 7], [15n, 3]] as const)("withholds facts outside the start grant (%s, %i)", async (scopes, grant) => {
  const t = await fleet(scopes, grant);
  const page = await t.list();
  expect(page.instances[1].placement).toMatchObject({ reservations: null, connectionClass: null });
  expect(t.reads.mock.calls).toEqual(scopes === 15n ? [[gatewayId]] : []);
});

it("rechecks the owner grant across pages and after a deferred reply", async () => {
  const t = await fleet();
  await t.list([modern], undefined, "next");
  expect(t.reads).not.toHaveBeenCalled();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<PlacementReport>();
  t.reads.mockImplementation(async () => { started.resolve(); return release.promise; });
  const last = t.list([older], "next");
  await started.promise;
  t.owners[0]!.grants.set(gatewayId, 3);
  release.resolve({ sampledAt: Date.now(), cpu: cpu(0) });
  const page = await last;
  expect(JSON.stringify(page)).not.toContain('"capacity"');
  expect(page.suggestedInstanceIds).toEqual([older]);
});

it.each([[23, 24], [24, 23], [24, 24]])("requires both desktop legs and the exact paired phone (%i, %i)", async (first, last) => {
  const t = await fleet(15n, 7, { first, last });
  const remote = t.owners[1]!;
  const key = gatewayId + "/" + t.phone.user.id;
  remote.phoneGrants.set(t.phone.session.localId + "/" + t.phone.user.id, 15);
  expect((await t.list([older])).instances).toEqual([]);
  remote.phoneGrants.set(key, 15);
  const page = await t.list([older]);
  expect(page.suggestedInstanceIds).toEqual([older]);
  if (Math.min(first, last) < Pwf3ConnectVersion.placement) {
    expect(page.instances[0].placement).toMatchObject({ reservations: null, connectionClass: null });
    expect(t.reads).not.toHaveBeenCalled();
    return;
  }
  expect(t.reads.mock.calls).toEqual([[older]]);
  expect(page.instances[0].placement).toMatchObject({ reservations: cpu(1), connectionClass: "wired" });
  t.reads.mockImplementation(async () => {
    remote.phoneGrants.set(key, 3);
    return { sampledAt: Date.now(), cpu: cpu(1), connection: "wifi" };
  });
  const result = JSON.stringify(await t.list([older]));
  expect(result).not.toContain('"capacity"');
  expect(result).not.toContain('"wifi"');
});

it("rejects changes behind a still-connected transit at reply and at the final join", async () => {
  const t = await fleet();
  const direct = t.gateway.connectBridge.ownerThreads(t.phone.session, modern);
  if (typeof direct === "string") throw Error("Missing transit");
  const session = direct.session;
  const original = { ...direct, via: modern as string, routeRevision: "one", ownerVersion: Number(Pwf3ConnectVersion.placement) };
  for (const stage of ["reply", "join"]) {
    for (const change of ["via", "route", "grant", "floor", "prior", "offline"]) {
      let prior = 15;
      const pending = Promise.withResolvers<void>();
      const start = Promise.withResolvers<void>();
      const route = {
        ...original,
        currentGrant: () => prior,
        call: vi.fn(async (method: string) => {
          if (method === "connect.phoneGrant") return { ok: true as const, value: new Map([[1, 15]]) };
          start.resolve();
          await pending.promise;
          return { ok: true as const, value: encodeValue(placementReport, { sampledAt: Date.now(), connection: "wifi" }) };
        }),
      };
      let active: typeof route | "offline" = route;
      const rebind = () => {
        if (change === "prior") prior = 0;
        active = change === "offline" ? "offline" : {
          ...route, session, currentGrant: () => change === "grant" ? 3 : 15,
          via: change === "via" ? "another" : modern,
          routeRevision: change === "route" ? "two" : "one",
          ownerVersion: change === "floor" ? 23 : Pwf3ConnectVersion.placement,
        };
      };
      const gateway = {
        local: () => gatewayId,
        owners: () => new Map(),
        discover: async (_phone: Session, id: string) => id === older,
        threads: (_phone: Session, owner: string) => owner === older ? active : "offline" as const,
      };
      const read = phonePlacement(() => t.phone.session, gateway,
        () => ({ allows: () => true, owner: gatewayId, receipts: "fixture" }), undefined, older, new AbortController().signal);
      await start.promise;
      expect(route.call).toHaveBeenCalledWith("connect.placement", new Map(), expect.any(Number), expect.anything(),
        expect.objectContaining({ destination: older, path: [t.phone.user.id, gatewayId], effectiveScopeMask: 15n }));
      if (stage === "reply") rebind();
      pending.resolve();
      const result = await read;
      if (stage === "reply") expect(result, change).toBeUndefined();
      else {
        expect(result?.(), change).toBeUndefined();
        await result?.confirm?.(500);
        expect(result?.(), change).toMatchObject({ connection: "wifi" });
        rebind();
        expect(result?.(), change).toBeUndefined();
      }
    }
  }
});

it.each(["capacity", "connection"])("honors local %s opt-out while a second owner is pending", async field => {
  const t = await fleet();
  const started = Promise.withResolvers<void>();
  const last = Promise.withResolvers<PlacementReport>();
  t.reads.mockImplementation(async id => {
    if (id !== gatewayId) {
      started.resolve();
      return last.promise;
    }
    return { sampledAt: Date.now(), availability: "draining", cpu: cpu(1), connection: "wifi" };
  });
  const listing = t.list([gatewayId, modern]);
  await started.promise;
  t.consent.sharePhoneCapacity = field !== "capacity";
  t.consent.sharePhoneConnection = field !== "connection";
  last.resolve({ sampledAt: Date.now() });
  const page = await listing;
  expect(page.instances[0].placement).toMatchObject(field === "capacity"
    ? { reservations: null, availability: null, connectionClass: "wifi" }
    : { reservations: cpu(1), availability: "draining", connectionClass: null });
});

async function routedReading() {
  const t = await fleet(15n, 7, { first: 24, last: 24 });
  const key = gatewayId + "/" + t.phone.user.id;
  const grants = t.owners[1]!.phoneGrants;
  grants.set(key, 15);
  const bridge = t.gateway.connectBridge;
  const phone = t.phone.session;
  expect(await bridge.discover(phone, older)).toBe(true);
  const link = bridge.ownerThreads(phone, older);
  if (typeof link === "string") throw Error("Missing transit");
  const call = vi.fn(link.call);
  const discover = vi.fn(bridge.discover.bind(bridge));
  const gateway = { local: () => gatewayId, owners: () => new Map(), discover, threads: () => ({ ...link, call }) };
  const line = new AbortController();
  const sample = () => phonePlacement(() => phone, gateway,
    () => ({ allows: () => true, owner: gatewayId, receipts: "fixture" }), undefined, older, line.signal);
  return { sample, discover, call, line, reads: t.reads };
}

it.each(["delete", "narrow", "close", "stable"])("joins a completed transit report after another reply (%s)", async change => {
  const t = await fleet(15n, 7, { first: 24, last: 24 });
  const grants = t.owners[1]!.phoneGrants;
  const key = gatewayId + "/" + t.phone.user.id;
  grants.set(key, 15);
  const ready = Promise.withResolvers<void>();
  const direct = Promise.withResolvers<PlacementReport>();
  t.reads.mockImplementation(async id => id === modern ? direct.promise
    : { sampledAt: Date.now(), cpu: cpu(1), connection: "wifi" });
  const original = placement.phonePlacement;
  const probe = vi.spyOn(placement, "phonePlacement").mockImplementation(async (...args) => {
    const result = await original(...args);
    if (args[4] === older) ready.resolve();
    return result;
  });
  try {
    const listing = t.list([older, modern]);
    await ready.promise;
    if (change === "delete") grants.delete(key);
    if (change === "narrow") grants.set(key, 3);
    if (change === "close") t.far!.close();
    direct.resolve({ sampledAt: Date.now() });
    const page = await listing;
    expect(JSON.stringify(page).includes('"capacity"')).toBe(change === "stable");
    expect(JSON.stringify(page).includes('"connectionClass":"wifi"')).toBe(change === "stable");
    expect(page.suggestedInstanceIds.includes(older)).toBe(change === "stable");
  } finally {
    direct.resolve({ sampledAt: Date.now() });
    probe.mockRestore();
  }
});

it("uses the remaining placement budget and cancellation without taking a discovery slot", async () => {
  const t = await routedReading();
  const sample = await t.sample();
  await sample?.confirm?.(318);
  expect(sample?.()).toMatchObject({ connection: "wired" });
  expect(t.discover).not.toHaveBeenCalled();
  const grant = t.call.mock.calls.find(([method]) => method === "connect.phoneGrant");
  expect(grant?.[2]).toBe(318);
  t.line.abort();
  expect(grant?.[3].aborted).toBe(true);
});

it("rejects a future observation even if the clock catches up before joining", async () => {
  const t = await routedReading();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    t.reads.mockResolvedValue({ sampledAt: now + 1_000, availability: "draining" });
    const sample = await t.sample();
    clock.mockReturnValue(now + 2_000);
    await sample?.confirm?.(500);
    expect(sample?.()).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});
