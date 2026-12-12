import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createResourceCheckoutToolHandler } from "../agent-tools/pwragent-resource-checkout-agent-tools";
import { readExternalCheckoutBindings } from "../resource-checkouts/checkout-configuration";
import { DesktopResourceCheckoutService } from "../resource-checkouts/resource-checkout-service";
import { openFederationCheckoutStorage, openMachineCheckoutStorage } from "../storage/resource-checkout-storage";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

const resourceId = "gpu:m5-max-metal";
const gpu = {
  canonicalKey: resourceId, displayName: "M5 Max Metal", kindLabel: "GPU", authorityInstanceId: "owner",
  authorityMachineId: "host", capacity: 1, epoch: 1, queueOrder: "fifo", maxHoldMs: 14_400_000,
  revision: 2, updatedAt: 2, instructions: "Coordinate Blender renders.",
};
const context = { backend: "codex", threadId: "render", turnId: "one", transport: "codex_dynamic_tool" } as const;
const acquire = { purpose: "Blender", expectedDurationMs: 10_000, idempotencyKey: "render", resourceId };

function fixture(beforeCatalogRead?: () => Promise<void>) {
  const root = mkdtempSync(path.join(os.tmpdir(), "checkout-live-"));
  const save = (...domains: unknown[]) => writeFileSync(path.join(root, "resource-checkout-authorities.json"),
    JSON.stringify({ version: 1, allowAgentDrafts: false, domains }));
  const live = new Set<DesktopResourceCheckoutService>();
  const open = (): DesktopResourceCheckoutService => {
    const config = readExternalCheckoutBindings(root);
    const options = {
      ...config,
      viewer: { instanceId: "owner", machineId: "host", instanceLabel: "Owner", profile: "renders" },
      machineStore: openMachineCheckoutStorage(root, "identity"), machineCpuCount: 4,
      externalStore: config.bindings.length ? openFederationCheckoutStorage(root, "identity") : undefined,
      readBindings: () => readExternalCheckoutBindings(root).bindings,
      openExternalStore: () => openFederationCheckoutStorage(root, "identity"),
      checkoutPeers: () => new Map([["peer", "connected" as const]]),
      now: () => 10, warn: vi.fn(),
      requestPeer: async <T>(_id: string, request: unknown) => {
        await beforeCatalogRead?.();
        return peer.receivePeer("owner", request) as T;
      },
    };
    const service = new DesktopResourceCheckoutService(options);
    live.add(service);
    return service;
  };
  const owner = open();
  const peerRoot = mkdtempSync(path.join(root, "peer-"));
  const peer = new DesktopResourceCheckoutService({
    viewer: { instanceId: "peer", machineId: "client", instanceLabel: "Peer", profile: "studio" },
    readBindings: () => readExternalCheckoutBindings(peerRoot).bindings,
    openExternalStore: () => openFederationCheckoutStorage(peerRoot, "peer"),
    bindings: [], now: () => 10, warn: vi.fn(), checkoutPeers: () => new Map([["owner", "connected"]]),
    requestPeer: async <T>(_id: string, request: unknown) => owner.receivePeer("peer", request) as T,
  });
  live.add(peer);
  onTestFinished(async () => {
    for (const service of live) await service.close();
    rmSync(root, { recursive: true, force: true });
  });
  const handle = createResourceCheckoutToolHandler(owner);
  const publish = (revision = 2) => handle("resource_checkout_publish", { resourceId, revision }, context);
  const savePeer = () => writeFileSync(path.join(peerRoot, "resource-checkout-authorities.json"), JSON.stringify({
    version: 1, domains: [{ ...gpu, authorityInstanceId: "peer", authorityMachineId: "client" }],
  }));
  return { root, owner, peer, handle, save, savePeer, publish, open };
}

it("publishes an operator-saved M5 Max GPU on the first live apply and preserves both queues through updates", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const { owner, peer, handle, save, publish, open } = fixture();
  const viewer = peer.threadActor("codex", "peer-render");
  const discover = async () => (await peer.discover(viewer)).find(({ resource }) => resource.resourceId === resourceId)?.resource;
  expect(await discover()).toBeUndefined();
  const cpu = { ...acquire, kind: "request", resourceId: "machine:host:cpu", units: 4 };
  expect(await owner.perform(cpu)).toMatchObject({ outcome: "granted" });
  expect(await owner.perform(cpu, owner.threadActor("codex", "test"))).toMatchObject({ outcome: "queued" });
  const before = owner.read().resources[0];
  save(gpu);
  const { result, writes } = await measureSqliteWrites(() => publish());
  expect(result).toMatchObject({ outcome: "accepted", revision: 2 });
  expectSqliteWriteBudget({ scenario: "resource-checkout-publish", note: "Publish one operator binding on a running owner", writes });
  const replay = await measureSqliteWrites(() => publish());
  expect(replay.result).toEqual(result);
  expect(replay.writes.commits).toBe(0);
  expect(await handle("resource_checkout_discover", {}, context)).toContainEqual(expect.objectContaining({
    resource: expect.objectContaining({ resourceId, sharing: { mode: "exclusive" } }),
  }));
  expect(await discover()).toMatchObject({ policy: { maxHoldMs: 14_400_000, queueOrder: "fifo" } });
  const grant = await handle("resource_checkout_acquire", acquire, context) as { releaseAction: unknown };
  expect(grant).toMatchObject({ outcome: "granted" });
  expect(await peer.perform({ ...acquire, kind: "request" }, viewer)).toMatchObject({ outcome: "queued" });
  const held = await discover();
  save({ ...gpu, revision: 3, displayName: "Metal", instructions: "New instructions" });
  expect(await publish(3)).toMatchObject({ outcome: "accepted", revision: 3 });
  expect(await discover()).toMatchObject({ displayName: "Metal", allocations: held!.allocations, queue: held!.queue });
  expect(owner.read().resources[0]).toMatchObject({ allocations: before.allocations, queue: before.queue });
  expect(await handle("resource_checkout_action", { action: grant.releaseAction }, context)).toMatchObject({ outcome: "accepted" });
  expect(await handle("resource_checkout_status", acquire, context)).toMatchObject({ state: "ended" });
  expect(await peer.status(viewer, resourceId, "render")).toMatchObject({ state: "granted" });
  await owner.close();
  expect(open().read().resources.find((row) => row.resourceId === resourceId)).toMatchObject({
    definition: { revision: 3 }, allocations: [{ holder: { thread: { threadId: "peer-render" } } }],
  });
});

it("keeps the last good definition across malformed, stale, incompatible and foreign saves", async () => {
  const { root, save, publish, owner, handle } = fixture();
  save(gpu);
  await expect(publish()).resolves.toMatchObject({ outcome: "accepted" });
  const before = owner.read().resources;
  for (const change of [
    { revision: 1 }, { displayName: "unversioned" }, { epoch: 2 }, { capacity: 2 },
    { authorityInstanceId: "peer" }, { authorityMachineId: "copy" }, { queueOrder: "random" },
  ]) {
    const next = { ...gpu, revision: 3, ...change };
    if ("displayName" in change) next.revision = 2;
    save(next);
    await expect(publish(next.revision)).resolves.toMatchObject({ outcome: "rejected", message: expect.any(String) });
    expect(owner.read().resources).toEqual(before);
  }
  writeFileSync(path.join(root, "resource-checkout-authorities.json"), "{");
  await expect(publish(3)).resolves.toMatchObject({ outcome: "rejected", message: expect.stringContaining("JSON") });
  const next = { ...gpu, revision: 3, displayName: "New" };
  save(next, { ...gpu, canonicalKey: "gpu:bad", capacity: 0 });
  await expect(publish(3)).resolves.toMatchObject({ outcome: "rejected" });
  save(next, next);
  await expect(publish(3)).resolves.toMatchObject({ outcome: "rejected" });
  save(next);
  await expect(publish(2)).resolves.toMatchObject({ outcome: "rejected" });
  expect(owner.read().resources).toEqual(before);
  expect(() => owner.receivePeer("peer", { operation: "publish", resourceId, epoch: 1 })).toThrow();
  expect(() => owner.receivePeer("stranger", { operation: "catalog", offset: 0 })).toThrow();
  await expect(handle("resource_checkout_action", { action: { kind: "publish_definition", resourceId } }, context)).rejects.toThrow();
  await expect(publish(3)).resolves.toMatchObject({ outcome: "accepted" });
  await expect(publish(3)).resolves.toMatchObject({ outcome: "accepted" });
  expect(owner.read().resources.filter((row) => row.resourceId === resourceId)).toHaveLength(1);
});

it("requires a matching saved operator binding even when a caller supplies a complete definition", async () => {
  const { handle, save, publish } = fixture();
  for (const parameters of [{}, { definition: gpu }, { ...gpu, manage: true }]) {
    await expect(handle("resource_checkout_publish", { resourceId, revision: 2, ...parameters }, context))
      .resolves.toMatchObject({ outcome: "rejected" });
  }
  save({ ...gpu, authorityInstanceId: "remote" });
  await expect(publish()).resolves.toMatchObject({ outcome: "rejected" });
});

it("does not adopt a copied Federation store or disturb the local CPU ledger", async () => {
  const { root, save, publish, owner } = fixture();
  const before = owner.read().resources;
  openFederationCheckoutStorage(root, "other-host").close();
  save(gpu);
  expect(await publish()).toMatchObject({ outcome: "rejected", reason: "ownership_unresolved" });
  expect(owner.read().resources).toEqual(before);
  const original = openFederationCheckoutStorage(root, "other-host");
  try {
    expect(original.readAll()).toEqual([]);
  } finally {
    original.close();
  }
});

it("refuses a second authority even if both connected owners cached empty catalogs before publication", async () => {
  const { owner, peer, save, savePeer, publish } = fixture();
  await Promise.all([owner.refreshPeers(), peer.refreshPeers()]);
  save(gpu);
  savePeer();
  expect(await publish()).toMatchObject({ outcome: "accepted" });
  expect(await owner.perform({ ...acquire, kind: "request" })).toMatchObject({ outcome: "granted" });
  expect(await peer.publishDefinition(resourceId, 2)).toMatchObject({ outcome: "rejected", reason: "conflict" });
  expect(await peer.perform({ ...acquire, kind: "request" })).toMatchObject({ outcome: "queued" });
  expect(owner.read().resources.find((row) => row.resourceId === resourceId)?.queue).toHaveLength(1);
});

it("does not assume an unreachable connected peer has an empty catalog", async () => {
  const { save, publish } = fixture(async () => { throw new Error("peer did not respond"); });
  save(gpu);
  expect(await publish()).toMatchObject({ outcome: "rejected", reason: "authority_unreachable" });
});

it("rechecks operator consent after waiting for fresh claims", async () => {
  const gate = Promise.withResolvers<void>();
  const { save, publish } = fixture(() => gate.promise);
  save(gpu);
  const pending = publish();
  save();
  gate.resolve();
  expect(await pending).toMatchObject({ outcome: "rejected", reason: "not_authorized" });
});

it("never admits two simultaneous claims from connected owners", async () => {
  const { save, savePeer, publish, peer } = fixture();
  save(gpu);
  savePeer();
  const results = await Promise.all([publish(), peer.publishDefinition(resourceId, 2)]);
  const winners = results.filter((result) => (result as { outcome: string }).outcome === "accepted");
  expect(winners.length).toBeLessThanOrEqual(1);
  if (!winners.length) expect(await publish()).toMatchObject({ outcome: "accepted" });
});
