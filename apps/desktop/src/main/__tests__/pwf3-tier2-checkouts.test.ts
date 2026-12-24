import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ResourceCheckoutActionResult } from "@pwragent/shared/contracts/resource-checkouts";
import { requestNativeResourceCheckout } from "../federation/pwf3-desktop-remote-services";
import { readExternalCheckoutBindings } from "../resource-checkouts/checkout-configuration";
import { DesktopResourceCheckoutService } from "../resource-checkouts/resource-checkout-service";
import { openFederationCheckoutStorage } from "../storage/resource-checkout-storage";
import { network } from "./helpers/pwf3-desktop-network";

it.each([false, true])("uses one authority page and preserves grant identity on retry and release (routed=%s)", async routed => {
  const { root, owner, viewer, gateway, client, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("factory_federation_v2");
  const resourceId = "lab:render";
  writeFileSync(join(root, "resource-checkout-authorities.json"), JSON.stringify({
    version: 1, domains: [{
      canonicalKey: resourceId, displayName: "Render", kindLabel: "GPU", authorityInstanceId: "owner",
      authorityMachineId: "host", capacity: 1, epoch: 1, queueOrder: "fifo", maxHoldMs: 14400000,
      revision: 2, updatedAt: 2, instructions: "Fixture",
    }],
  }));
  const authority = new DesktopResourceCheckoutService({
    ...readExternalCheckoutBindings(root),
    viewer: { instanceId: "owner", machineId: "host", instanceLabel: "Owner", profile: "fixture" },
    externalStore: openFederationCheckoutStorage(root, "identity"),
    checkoutPeers: () => new Map([["viewer", "connected"]]),
    now: () => 10, warn: vi.fn(), requestPeer: async () => { throw new Error("Unexpected relay"); },
  });
  try {
    const serve = vi.fn((peer: string, request: unknown) => authority.receivePeer(peer, request));
    Object.assign(owner.desktop, { checkoutAction: serve });
    const catalog = { operation: "catalog", offset: 0, ifRevision: "" };
    const expected = authority.receivePeer("viewer", catalog);
    const page = await requestNativeResourceCheckout<{ generation: string; revision: string }>(client, catalog);
    expect(page).toEqual(expected);
    expect(serve).toHaveBeenCalledTimes(1);
    expect(await requestNativeResourceCheckout(client, { ...catalog, ifRevision: page.revision }))
      .toMatchObject({ unchanged: true, generation: page.generation });
    const subject = { backend: "codex", threadId: "render" };
    const perform = (action: object) => requestNativeResourceCheckout<ResourceCheckoutActionResult>(client,
      { operation: "perform", resourceId, epoch: 1, subject, action: { ...action, resourceId } });
    const action = { kind: "request", purpose: "render", expectedDurationMs: 10000, idempotencyKey: "one" };
    const grant = await perform(action);
    expect(grant).toMatchObject({ outcome: "granted" });
    if (grant.outcome !== "granted") throw new Error("Missing grant");
    expect(await perform(action)).toEqual(grant);
    const { allocationId, generation } = grant;
    const request = { operation: "status", subject, key: "one", resourceId, epoch: 1 };
    expect(await requestNativeResourceCheckout(client, request)).toEqual(authority.receivePeer("viewer", request));
    expect(await requestNativeResourceCheckout(client, { operation: "read", subject, resourceId, epoch: 1 }))
      .toMatchObject({ resource: { allocations: [{ allocationId, generation, deadlineAt: 10010,
        holder: { kind: "thread", thread: { ...subject, instanceId: "viewer" } } }] } });
    expect(await perform({ kind: "release", allocationId, generation: generation + 1, idempotencyKey: "stale" }))
      .toMatchObject({ outcome: "rejected" });
    expect(await perform({ kind: "release", allocationId, generation, idempotencyKey: "release" })).toMatchObject({ outcome: "accepted" });
    expect(await requestNativeResourceCheckout(client, request)).toMatchObject({ state: "ended" });
    expect(legacy).not.toHaveBeenCalled();
  } finally {
    await authority.close();
  }
});
