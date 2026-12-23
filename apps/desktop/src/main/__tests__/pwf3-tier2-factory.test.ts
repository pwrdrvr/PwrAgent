import { expect, it, vi } from "vitest";
import { defaultFactoryAvailabilityPlan } from "@pwragent/shared/factory-availability";
import { network } from "./helpers/pwf3-desktop-network";

it.each([false, true])("keeps the Factory coordinator and keyed dispatch across a native hop (gateway %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed, false, true);
  const repositoryKey = "github.com/a/b";
  const plan = defaultFactoryAvailabilityPlan();
  const facts = { instanceId: "owner", instanceLabel: "Runner", sampledAt: 2,
    availability: { plan }, projects: [{ repositoryKey, spend: { day: "2026-12-22", usedUsd: 0.42, limitUsd: 5 } }] };
  const status = vi.fn(async () => facts);
  const configure = vi.fn(async () => ({ ok: false, reason: "stale", detail: "revision changed" }));
  const step = vi.fn(async request => request.operation === "settle"
    ? { status: "started", threadId: "t", backend: "claude", alreadyStarted: true }
    : { status: "in_progress" });
  Object.assign(owner.desktop.backend, {
    readFactoryPeerStatus: status, dispatchFactoryPeerThread: step, configureFactoryPeer: configure,
  });
  const query = { repositoryKeys: [repositoryKey], includeSettings: true };
  await expect(backend.readFactoryPeerStatus(query)).rejects.toThrow();
  expect(status).not.toHaveBeenCalled();
  for (const node of [owner, viewer, gateway]) node?.caps.push("factory_federation_v3");
  expect(await backend.readFactoryPeerStatus(query)).toEqual(facts);
  expect(status.mock.calls[0]).toEqual([query, expect.anything(), "viewer"]);
  const start = { operation: "start", dispatchKey: "dispatch", repositoryKey, workItemKey: "issue-2",
    action: "implement", refineryEpoch: 11, backend: "claude", workMode: "worktree", prompt: "build",
    requiresContainment: true, existingThread: { backend: "claude", threadId: "t" } } as const;
  expect(await backend.dispatchFactoryPeerThread(start)).toEqual({ status: "in_progress" });
  expect(step.mock.calls[0]).toEqual([start, expect.anything(), "viewer"]);
  expect(await backend.dispatchFactoryPeerThread({ operation: "settle", dispatchKey: start.dispatchKey }))
    .toEqual({ status: "started", threadId: "t", backend: "claude", alreadyStarted: true });
  const { revision, updatedAt: _, ...settings } = plan;
  const request = { operation: "availability", expectedRevision: revision, plan: settings } as const;
  expect(await backend.configureFactoryPeer(request)).toEqual({ ok: false, reason: "stale", detail: "revision changed" });
  expect(configure.mock.calls[0]).toEqual([request, expect.anything(), "viewer"]);
  expect(legacy).not.toHaveBeenCalled();
});
