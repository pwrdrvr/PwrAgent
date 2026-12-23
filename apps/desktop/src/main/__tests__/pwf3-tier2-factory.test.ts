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

it.each([false, true])("keeps v2 policy, step, PR, continuation and refinery outcomes (routed %s)", async routed => {
  const { backend, owner, legacy } = await network(routed, false, true, undefined, undefined, false, true);
  const repositoryKey = "github.com/a/b";
  const thread = { backend: "codex", threadId: "t", projectKey: "pr", ownerProjectKey: "pr" } as const;
  const step = { ...thread, stepId: "build", override: "hold", draft: true } as const;
  const advanced = { ok: true, action: "hold", warnings: ["held"] };
  const open = { ...thread, title: "Ready", body: "Description", branchName: "topic", draft: true };
  const opened = { ok: true, prNumber: 7, prUrl: "https://github.com/a/b/pull/7", branch: "topic", headOid: "sha" };
  const mode = { repositoryKey, ownerProjectKey: "pr", mode: "observe" } as const;
  const policy = { repositoryKey, ownerProjectKey: "pr", projectLabel: "Example", effectiveMode: "observe", localMode: "observe",
    policySource: "local", repoPolicyFound: false, tracked: true };
  const assignment = { repositoryKey, mode: "pinned", epoch: 8, hostInstanceId: "owner", updatedAt: 123 } as const;
  const authority = { repositoryKey, mode: "pinned", epoch: 9, authorized: false, role: "standby", reason: "pinned_remote", detail: "moved" };
  const synced = { ok: true, accepted: false, effectiveAssignment: { ...assignment, epoch: 9 }, authority };
  const pause = { ...thread, action: "pause", pauseDurationMs: 60000 } as const;
  const paused = { ok: true, action: "pause", status: "updated", waveCount: 2 };
  const advance = vi.fn(async () => advanced);
  const create = vi.fn(async () => opened);
  const update = vi.fn(async () => ({ ok: true, policy }));
  const sync = vi.fn(async () => synced);
  const control = vi.fn(async () => paused);
  const policies = { instanceId: "owner", instanceLabel: "Runner", refineryEligible: true, policies: [policy] };
  Object.assign(owner.desktop.backend, {
    advanceFactoryLocalStep: advance, openFactoryLocalPullRequest: create, setFactoryPeerAutopilotMode: update,
    syncFactoryRefineryAssignment: sync, controlFactoryThreadContinuation: control, readFactoryPeerPolicies: async () => policies,
  });
  expect(await backend.readFactoryPeerPolicies({ repositoryKeys: [repositoryKey] })).toEqual(policies);
  expect(await backend.advanceFactoryLocalStep(step)).toEqual(advanced);
  expect(advance.mock.calls[0]?.at(0)).toEqual(step);
  await expect(backend.advanceFactoryLocalStep({ ...step, landing: { method: "squash", headOid: "a", baseOid: "b" } })).rejects.toThrow();
  expect(advance).toHaveBeenCalledTimes(1);
  expect(await backend.openFactoryLocalPullRequest(open)).toEqual(opened);
  expect(create.mock.calls[0]?.at(0)).toEqual(open);
  expect(await backend.setFactoryPeerAutopilotMode(mode)).toEqual({ ok: true, policy });
  expect(update.mock.calls[0]?.at(0)).toEqual(mode);
  expect(await backend.syncFactoryRefineryAssignment({ assignment })).toEqual(synced);
  expect(sync.mock.calls[0]?.at(0)).toEqual({ assignment });
  expect(await backend.controlFactoryThreadContinuation(pause)).toEqual(paused);
  expect(control.mock.calls[0]?.at(0)).toEqual(pause);
  expect(legacy).not.toHaveBeenCalled();
});
