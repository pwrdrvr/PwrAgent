import { join } from "node:path";
import { Pwf3GrantScope, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { AgentMemoryArgs, AgentMemoryRequest } from "@pwragent/shared/contracts/agent-memory";
import { AgentMemoryStore } from "../app-server/agent-memory-store";
import { expect, it, vi } from "vitest";
import { mergeThreadPullRequestForPeer } from "../pr-status/thread-pull-request-merge-federation";
import { mergeThreadPullRequest } from "../pr-status/thread-pull-request-merge";
import { THREAD_DEPENDENCY_CONDITIONS, type ThreadDependencyCondition } from "@pwragent/shared/contracts/thread-dependencies";
import { manageRemoteThreadDependencies, readFederationThreadDependenciesRequest, readRemoteDependencyTurn } from "../app-server/thread-dependencies-federation";
import { searchFederatedThreadsOnOwner } from "../federation/federated-search-service";
import { network } from "./helpers/pwf3-desktop-network";

it.each([false, true])("binds approval evidence and steering to the owner request (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("pending_request_control", "sub_agent_failure_dismissal");
  const thread = { backend: "codex", threadId: "t" } as const;
  const pending = { ...thread, requestId: "ask", turnId: "active" };
  const answer = vi.fn(async () => pending);
  const override = vi.fn(async () => ({ approved: false }));
  const control = vi.fn(async () => ({
    ...thread, ok: true, requestId: "steer", turnId: "active", disposition: "queued", queueEntryId: "q", position: 2,
  }));
  Object.assign(owner.desktop.backend, { submitServerRequest: answer, approveGuardianDeniedAction: override, controlActiveTurn: control });
  const request = { ...pending, response: { decision: "decline" } };
  expect(await backend.submitServerRequest(request)).toEqual(pending);
  expect(answer).toHaveBeenCalledWith(request);
  await expect(backend.submitServerRequest({ ...request, turnId: "retired" })).rejects.toThrow();
  expect(answer).toHaveBeenCalledTimes(1);
  const event = { id: "guardian", turn_id: "active", status: "denied", started_at_ms: 7, action: { kind: "test" } };
  expect(await backend.approveGuardianDeniedAction({ ...thread, event })).toEqual({ approved: false });
  expect(override).toHaveBeenCalledWith({ ...thread, event });
  const steer = { ...thread, operation: "steer", expectedTurnId: "active", requestId: "steer",
    input: [{ type: "text", text: "one" }, { type: "text", text: "two" }] } as const;
  expect(await backend.controlActiveTurn({ ...steer, input: [...steer.input] })).toMatchObject({
    ok: true, queueEntryId: "q", position: 2, disposition: "queued",
  });
  expect(control).toHaveBeenCalledWith(steer);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps monitor attempts and execution-mode responses (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("pending_request_control", "sub_agent_failure_dismissal");
  const thread = { backend: "codex", threadId: "t" } as const;
  const mode = { ...thread, executionMode: "auto" } as const;
  const queue = { ...thread, queuedExecutionMode: "auto", queuedAt: 22 };
  const dismiss = vi.fn(async () => ({ dismissedCount: 1 }));
  const set = vi.fn(async () => mode);
  const stop = { ...thread, monitorId: "monitor" };
  const model = { ...thread, model: "model", fastMode: true, serviceTier: "priority", reasoningEffort: "high" };
  Object.assign(owner.desktop.registry, {
    stopSubAgent: vi.fn(async () => ({ ...stop, stoppedAt: 11 })), setThreadModelSettings: vi.fn(async () => model),
  });
  Object.assign(owner.desktop.backend, {
    dismissFailedSubAgents: dismiss, setThreadExecutionMode: set, queueThreadExecutionMode: async () => queue,
    cancelThreadExecutionModeQueue: async () => mode,
    setAcpSessionRuntimeOption: async () => ({ ...thread, runtimeState: { currentModeId: "m" } }),
  });
  const request = { ...thread, attempts: [{ monitorId: "monitor", attemptId: "failed" }] };
  expect(await backend.dismissFailedSubAgents(request)).toEqual({ dismissedCount: 1 });
  expect(dismiss).toHaveBeenCalledWith(request);
  expect(await backend.stopSubAgent(stop)).toEqual({ ...stop, stoppedAt: 11 });
  const change = { ...mode, acpMode: { source: "mode", optionId: "mode", value: "m" } } as const;
  expect(await backend.setThreadExecutionMode(change)).toEqual(mode);
  expect(set).toHaveBeenCalledWith(change);
  expect(await backend.queueThreadExecutionMode(mode)).toEqual(queue);
  expect(await backend.cancelThreadExecutionModeQueue(thread)).toEqual(mode);
  expect(await backend.setThreadModelSettings(model)).toEqual(model);
  expect(owner.desktop.registry.setThreadModelSettings).toHaveBeenCalledWith(model);
  expect(await backend.setAcpSessionRuntimeOption({ ...thread, ...change.acpMode })).toEqual({ ...thread, runtimeState: { currentModeId: "m" } });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("targets the selected environment run and returns owner state (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("environment_actions");
  const thread = { backend: "codex", threadId: "t" } as const;
  const actionRuns = ["one", "two"].map(runId => ({
    runId, actionId: "build", actionName: "Build", command: "make", startedAt: 1, status: "started",
  }));
  const response = { ...thread, codexEnvironmentRuntime: { executionTarget: "local", actionRuns } };
  const stop = vi.fn(async () => response);
  const start = vi.fn(async () => response);
  const set = vi.fn(async () => thread);
  const acknowledge = vi.fn(async () => ({ ...thread, acknowledged: false }));
  Object.assign(owner.desktop.registry, {
    runCodexEnvironmentAction: start, stopCodexEnvironmentAction: stop, setCodexThreadEnvironment: set,
  });
  Object.assign(owner.desktop.backend, {
    acknowledgeThreadEnvironmentFailure: acknowledge, continueThreadEnvironmentStartup: async () => ({ ...thread, turnId: "continued" }),
  });
  const terminate = { ...thread, runId: "two", mode: "terminate" } as const;
  expect(await backend.stopCodexEnvironmentAction(terminate)).toEqual(response);
  expect(stop).toHaveBeenCalledWith(terminate);
  const run = { ...thread, actionId: "build", cwd: "/work/tree" };
  expect(await backend.runCodexEnvironmentAction(run)).toEqual(response);
  expect(start).toHaveBeenCalledWith(run);
  expect(await backend.setCodexThreadEnvironment(thread)).toEqual(thread);
  expect(set).toHaveBeenCalledWith(thread);
  const ack = { ...thread, acknowledgedAt: 55 };
  expect(await backend.acknowledgeThreadEnvironmentFailure(ack)).toEqual({ ...thread, acknowledged: false });
  expect(acknowledge).toHaveBeenCalledWith(ack);
  expect(await backend.continueThreadEnvironmentStartup(thread)).toEqual({ ...thread, turnId: "continued" });
  const fallbackTurn = { input: [{ type: "text" as const, text: "resume" }] };
  expect(await backend.continueThreadEnvironmentStartup({ ...thread, fallbackTurn })).toEqual({ ...thread, turnId: "continued" });
  await expect(backend.continueThreadEnvironmentStartup({
    ...thread, fallbackTurn: { ...fallbackTurn, sandbox: "danger-full-access" },
  })).rejects.toThrow();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("preserves owner PR identity, automation and stale merge refusal (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push(
    "thread_git_actions_v1", "thread_pull_request_merge_v1", "thread_pull_request_auto_fix_v1",
  );
  const thread = { backend: "codex", threadId: "t" } as const;
  const toggle = { ...thread, enabled: true, prKey: "github.com/p/r/8" };
  const dispatch = { ...thread, fingerprint: "pending" };
  const set = vi.fn(async () => toggle);
  const policy = { fallback: "merge", remembered: "squash", neverMergeProject: "app", mergeBranches: ["main"] };
  const pr = { provider: "github.com", org: "p", repo: "r", number: 8, headSha: "a", baseSha: "b",
    headRefName: "feature", baseRefName: "main", allowedMergeMethods: ["squash"],
    viewerCanMerge: true, checkState: "passing", mergeState: "mergeable", lifecycleState: "open" };
  const refresh = vi.fn(async () => ({ ...thread, provider: "github.com", prs: [pr] }));
  const merge = vi.fn(async () => ({ ok: true, summary: "Queued #8", queued: true }));
  Object.assign(owner.desktop.backend, {
    setThreadPrAutoDispatch: set, cancelThreadPrAutoDispatch: async () => ({ ...dispatch, cancelled: false }),
    sendThreadPrAutoDispatchNow: async () => ({ ...dispatch, accepted: true }),
    readThreadPullRequestMergeV1: async () => policy, refreshThreadPullRequests: refresh, mergeThreadPullRequestV1: merge,
  });
  expect(await backend.setThreadPrAutoDispatch(toggle)).toEqual(toggle);
  expect(set).toHaveBeenCalledWith(toggle);
  expect(await backend.cancelThreadPrAutoDispatch(dispatch)).toEqual({ ...dispatch, cancelled: false });
  expect(await backend.sendThreadPrAutoDispatchNow(dispatch)).toEqual({ ...dispatch, accepted: true });
  expect(await backend.readThreadPullRequestMergeV1(thread)).toEqual(policy);
  const request = { ...thread, url: "https://github.com/p/r/pull/8", method: "squash", rememberMethod: true } as const;
  refresh.mockResolvedValueOnce({ ...thread, provider: "github.com", prs: [pr] })
    .mockResolvedValueOnce({ ...thread, provider: "github.com", prs: [{ ...pr, baseSha: "new" }] });
  expect(await backend.mergeThreadPullRequestV1(request)).toMatchObject({ ok: false });
  expect(merge).not.toHaveBeenCalled();
  expect(await backend.mergeThreadPullRequestV1(request)).toEqual({ ok: true, summary: "Queued #8", queued: true });
  expect(merge).toHaveBeenCalledWith(request, expect.objectContaining({ expectedHeadSha: "a" }));
  const detached = { ...thread, detachedPrKeys: [toggle.prKey], prs: [] };
  const detach = vi.fn(async () => detached);
  Object.assign(owner.desktop.backend, { detachThreadPullRequest: detach });
  const removal = { ...thread, pr: { provider: "gitlab.com", org: "p/sub", repo: "r", number: 8 } };
  expect(await backend.detachThreadPullRequest(removal)).toEqual(detached);
  expect(detach).toHaveBeenCalledWith(removal);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("round trips project rules and all held wake decisions (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("project_forge_automation", "thread_git_actions_v1", "thread_pr_watch_control_v1");
  const thread = { backend: "codex", threadId: "t" } as const;
  const directoryKey = "project";
  const settings = { directoryKey, automation: {
    paused: true, pausedAt: 123, autoFixMergeConflicts: true, autoFixCiFailures: false, prWatches: true, prOffers: false,
    refuseThreadMessages: true, wakeupPolicy: "hold", mergeBranches: ["main"], handsOff: [{ repository: "a/b", label: "blocked" }],
  } } as const;
  const wakeups = Array.from({ length: 201 }, (_, i) => ({
    ...thread, entryId: String(i), source: "monitor", summary: "Report " + i, createdAt: 100 + i,
  }));
  const resolutions = [{ ...thread, entryId: "0", action: "send" as const }, { ...thread, entryId: "1", action: "discard" as const }];
  const results = [{ entryId: "0", status: "suppressed" }, { entryId: "1", status: "discarded" }];
  const resolve = vi.fn(async () => ({ results }));
  const configure = vi.fn(async () => settings);
  const history = { ok: true, history: [], active: [] };
  const watch = vi.fn(async () => history);
  Object.assign(owner.desktop.backend, {
    setProjectForgeAutomation: configure, listProjectHeldWakeups: async () => ({ directoryKey, wakeups }),
    resolveProjectHeldWakeups: resolve, manageThreadPrWatchesV1: watch,
  });
  const request = { ...settings, automation: { ...settings.automation, mergeBranches: ["main"], handsOff: [...settings.automation.handsOff] } };
  expect(await backend.setProjectForgeAutomation(request)).toEqual(settings);
  expect(configure).toHaveBeenCalledWith(settings);
  expect(await backend.listProjectHeldWakeups({ directoryKey })).toEqual({ directoryKey, wakeups });
  expect(await backend.resolveProjectHeldWakeups({ directoryKey, resolutions })).toEqual({ results });
  expect(resolve).toHaveBeenCalledWith({ directoryKey, resolutions });
  for (const action of [
    { action: "history", limit: 3 }, { action: "cancel", watchId: "w" }, { action: "watch", prUrl: "https://github.com/p/r/pull/8" },
  ] as const) {
    expect(await backend.manageThreadPrWatchesV1({ ...thread, ...action })).toEqual(history);
    expect(watch).toHaveBeenCalledWith({ ...thread, ...action });
  }
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("uses the owner thread checkout and preserves push refusals (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("thread_git_actions_v1");
  const thread = { backend: "claude", threadId: "t" } as const;
  const drift = { ...thread, expectedBranch: "feature", observedBranch: "main" };
  const branch = { ...thread, branch: "feature" };
  const plan = { ok: true, branch: "feature", defaultRemote: "fork", changedFiles: 1, conflictedFiles: 0,
    remotes: [{ name: "fork", unpushedCommits: 5 }] };
  const refusal = { ok: false, reason: "failed", message: "push rejected", commit: "abc" };
  const push = vi.fn(async () => refusal);
  const retain = vi.fn(async () => ({ ...drift, retainedAt: 10 }));
  const change = vi.fn(async () => ({ ok: false, reason: "dirty", message: "dirty" }));
  Object.assign(owner.desktop.backend, {
    checkThreadBranchDrift: async () => ({ ...drift, drifted: true, checkedAt: 1 }),
    updateThreadExpectedBranch: async () => ({ ...branch, updatedAt: 8 }),
    retainThreadBranchDrift: retain, switchThreadBranch: change,
    readThreadCommitPushPlan: async () => plan, draftThreadCommitMessage: async () => ({ ok: true, message: "commit" }),
    commitAndPushThread: push,
  });
  expect(await backend.checkThreadBranchDrift({ ...thread, expectedBranch: drift.expectedBranch })).toEqual({ ...drift, drifted: true, checkedAt: 1 });
  expect(await backend.updateThreadExpectedBranch(branch)).toEqual({ ...branch, updatedAt: 8 });
  expect(await backend.retainThreadBranchDrift(drift)).toEqual({ ...drift, retainedAt: 10 });
  expect(retain).toHaveBeenCalledWith(drift);
  expect(await backend.switchThreadBranch(branch)).toMatchObject({ ok: false, reason: "dirty" });
  expect(change).toHaveBeenCalledWith(branch);
  expect(await backend.readThreadCommitPushPlan(thread)).toEqual(plan);
  expect(await backend.draftThreadCommitMessage(thread)).toEqual({ ok: true, message: "commit" });
  const request = { ...thread, message: "commit", remote: "fork" };
  expect(await backend.commitAndPushThread(request)).toEqual(refusal);
  expect(push).toHaveBeenCalledWith(request);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("retains approved lock reasons and recovery steps for each checkout (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("thread_git_actions_v1");
  const thread = { backend: "codex", threadId: "t" } as const;
  const worktreePath = "/work/t";
  const approvedLockReason = "in use";
  const lock = { worktreePath, lock: { reason: "worktree-locked", worktreePath, lockReason: approvedLockReason }, recentBranches: ["main"] };
  const entry = { ...thread, worktreePath, approvedLockReason };
  const removed = { results: [{ status: "kept", worktreePath, reason: "lock changed" }] };
  const remove = vi.fn(async () => removed);
  const linkedDirectory = { id: "d", label: "repo", path: "/work", kind: "local" };
  const move = { ...thread, linkedDirectory, repositoryPath: "/work", completedAt: 3, warnings: ["kept"] };
  const handoff = vi.fn(async (request: { direction: string }) => ({
    ...move, direction: request.direction, targetPath: worktreePath, workMode: "worktree",
  }));
  const recovery = { ...thread, worktreePath, status: "failed", reason: "record-locked", message: "locked",
    steps: [{ id: "check-path", status: "failed" }] };
  const recreate = vi.fn(async () => recovery);
  Object.assign(owner.desktop.backend, {
    readThreadWorktreeLock: async () => lock, removeLockedThreadWorktrees: remove,
    handoffThreadWorkspace: handoff, recreateThreadWorktree: recreate, moveThreadToMainCheckout: async () => move,
  });
  expect(await backend.readThreadWorktreeLock({ ...thread, worktreePath })).toEqual(lock);
  expect(await backend.removeLockedThreadWorktrees({ worktrees: [entry] })).toEqual(removed);
  expect(remove).toHaveBeenCalledWith({ worktrees: [entry] });
  expect(await backend.moveThreadToMainCheckout(entry)).toEqual(move);
  const request = { ...thread, worktreePath, detached: true, skipCheckpoint: true };
  expect(await backend.recreateThreadWorktree(request)).toEqual(recovery);
  expect(recreate).toHaveBeenCalledWith(request);
  for (const direction of ["worktree-to-worktree", "local-to-worktree", "worktree-to-local", "to-project"] as const) {
    const handover = { ...thread, direction, targetPath: worktreePath, approvedLockReason, sourceBranch: "feature" };
    expect(await backend.handoffThreadWorkspace(handover)).toMatchObject({ ...move, direction });
    expect(handoff).toHaveBeenCalledWith(handover);
  }
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("separates backend background tasks from interactive PTY leases (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) {
    if (!node) continue;
    node.caps.push("remote_pty");
    node.permissions.remoteShells = true;
  }
  const thread = { backend: "codex", threadId: "t" } as const;
  const processId = "opaque";
  const task = { processId, itemId: "i", command: "make", cwd: "/work", osPid: 25, cpuPercent: 7.5, memoryKb: 24 };
  const inventory = { supported: true, terminals: [task] };
  const list = vi.fn(async () => inventory);
  const stop = vi.fn(async () => ({ terminated: false }));
  Object.assign(owner.desktop.backend, { listBackgroundTerminals: list, terminateBackgroundTerminal: stop });
  expect(await backend.listBackgroundTerminals(thread)).toEqual(inventory);
  expect(list).toHaveBeenCalledWith(thread);
  expect(await backend.terminateBackgroundTerminal({ ...thread, processId })).toEqual({ terminated: false });
  expect(stop).toHaveBeenCalledWith({ ...thread, processId });
  owner.permissions.remoteShells = false;
  await expect(backend.terminateBackgroundTerminal({ ...thread, processId })).rejects.toThrow();
  expect(stop).toHaveBeenCalledTimes(1);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps launchpad drafts local and returns owner placement refusals (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("launchpad_metadata");
  const thread = { backend: "codex", threadId: "t" } as const;
  const directory = { id: "d", kind: "worktree", path: "/repo", label: "Repo", worktreePath: "/work" } as const;
  const refusal = { ...thread, ok: false, reason: "last-directory", message: "Keep one directory." };
  const attach = vi.fn(async () => ({ ...thread, ok: true, directory }));
  const detach = vi.fn(async () => refusal);
  const config = { directoryKey: "d", directoryKind: "directory", directoryLabel: "Repo", directoryPath: "/repo" } as const;
  const defaults = { backend: "codex", executionMode: "auto", codexSkillProfileId: null,
    providerSettings: { codex: { reasoningEffortsByModel: { test: "high" } } } };
  const shared = { ...defaults, ...config, workMode: "local", createdAt: 1, updatedAt: 2 };
  const launchpad = { ...shared, prompt: "private", editorDocument: { text: "private" }, agent: { name: "private" } };
  const ensure = vi.fn(async () => ({ defaults, launchpad, gitStatus: null, preferredBackendFallback: "codex" }));
  const operation = { operationId: "op", directoryKey: "d", submittedAt: 2, startedAt: 3, updatedAt: 4,
    phase: "setup", cancellable: true, stages: [{ id: "setup", startedAt: 3 }] };
  const manage = vi.fn(async ({ action }: { action: string }) => ({ operation, cancellationAccepted: action === "cancel" }));
  Object.assign(owner.desktop.backend, {
    ensureDirectoryLaunchpad: ensure, attachDirectoryToThread: attach, detachDirectoryFromThread: detach,
    manageLaunchpadCreation: manage,
    getNavigationLaunchpadConfig: async () => ({ protocol: 2, revision: "one", directoryKey: "d", defaults, launchpad: shared }),
  });
  const request = { ...config, preferredBackend: "claude" } as const;
  expect(await backend.ensureDirectoryLaunchpad(request)).toEqual({
    defaults, launchpad: { ...shared, prompt: "" }, gitStatus: null, preferredBackendFallback: "codex",
  });
  expect(ensure).toHaveBeenCalledWith(request);
  expect(await backend.getNavigationLaunchpadConfig({ protocol: 2, directoryKey: "d" })).toEqual({
    protocol: 2, revision: "one", directoryKey: "d", defaults, launchpad: shared,
  });
  const attachment = { ...thread, path: "/repo", preferredBackend: "claude" } as const;
  expect(await backend.attachDirectoryToThread(attachment)).toEqual({ ...thread, ok: true, directory });
  expect(attach).toHaveBeenCalledWith(attachment);
  expect(await backend.detachDirectoryFromThread({ ...thread, directory })).toEqual(refusal);
  expect(detach).toHaveBeenCalledWith({ ...thread, directory });
  for (const action of ["read", "cancel"] as const) {
    const input = { action, operationId: "op" };
    expect(await backend.manageLaunchpadCreation(input)).toEqual({ operation, cancellationAccepted: action === "cancel" });
    expect(manage).toHaveBeenCalledWith(input, "viewer");
  }
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps parent guards, owner validation and relative child moves (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("thread_grouping", "thread_parent_mutation_v1");
  const thread = { backend: "codex", threadId: "t" } as const;
  const parent = { ...thread, parentThreadId: "p", parentThreadBackend: "claude", parentThreadInstanceId: "viewer" } as const;
  const set = vi.fn(async () => parent);
  const error = { ok: false, error: { code: "invalid_arguments", message: "Cycle" } };
  const mutate = vi.fn(async () => error);
  const group = { backend: thread.backend, parentThreadId: thread.threadId };
  const order = vi.fn(async () => ({ ...group, threadIds: ["b", "a"] }));
  const mount = vi.fn(async () => ({ mounted: true }));
  Object.assign(owner.desktop.backend, {
    setThreadParent: set, mutateThreadParentV1: mutate, updateSubthreadOrder: order, mountRemoteChild: mount,
    setSubthreadsCollapsed: async () => ({ ...group, collapsed: false }),
  });
  const change = { ...parent, expectedParent: null };
  expect(await backend.setThreadParent(change)).toEqual(parent);
  expect(set).toHaveBeenCalledWith(change);
  const check = { ...thread, dryRun: true, parentBackend: "claude", parentThreadId: "p" } as const;
  expect(await backend.mutateThreadParentV1(check)).toEqual(error);
  expect(mutate).toHaveBeenCalledWith(check);
  for (const edit of [{ threadIds: ["b", "a"] }, { insertAfter: { threadId: "a", sourceThreadId: "b" } },
    { move: { threadId: "a", anchorThreadId: "b", placement: "after" as const } }]) {
    const request = { ...group, ...edit };
    expect(await backend.updateSubthreadOrder(request)).toEqual({ ...group, threadIds: ["b", "a"] });
    expect(order).toHaveBeenCalledWith(request);
  }
  expect(await backend.setSubthreadsCollapsed({ ...group, collapsed: true })).toEqual({ ...group, collapsed: false });
  const child = {
    ref: { backend: thread.backend, threadId: "c", target: { scope: "remote" as const, instanceId: "viewer" } },
    summary: { id: "c", source: thread.backend, title: "Child", titleSource: "explicit" as const, inbox: { inInbox: false },
      linkedDirectories: [], parentThreadId: thread.threadId, parentThreadBackend: thread.backend, parentThreadInstanceId: "owner" },
    instanceLabel: "Viewer",
  };
  expect(await backend.mountRemoteChild(child)).toEqual({ mounted: true });
  expect(mount).toHaveBeenCalledWith(child);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps Agent edits, removals and the actual MCP target (routed %s)", async routed => {
  const { backend, owner, legacy } = await network(routed, false, undefined, undefined, undefined, true);
  const thread = { backend: "codex", threadId: "t" } as const;
  const agent = { name: "Reviewer", instructions: "Check the owners." };
  const applied = { ...agent, updatedAt: 7, instructionLineCount: 1, instructionsTooLong: false };
  const change = { enabled: false, requestedAt: 9 };
  const setThreadAgent = vi.fn().mockResolvedValueOnce({ agent: applied })
    .mockResolvedValueOnce({ agent: applied, queuedAgentChange: { agent: null, requestedAt: 9 } });
  const reloadCodexMcpConfig = vi.fn(async () => ({ ...thread, queued: true }));
  Object.assign(owner.desktop.registry, { setThreadAgent });
  Object.assign(owner.desktop.backend, { reloadCodexMcpConfig });
  expect(await backend.setThreadAgent({ ...thread, agent })).toEqual({ ...thread, agent: applied });
  expect(await backend.setThreadAgent({ ...thread, agent: null })).toEqual({ ...thread, agent: applied, agentChange: change });
  expect(setThreadAgent.mock.calls).toEqual([[{ ...thread, agent }], [{ ...thread, agent: null }]]);
  expect(await backend.reloadCodexMcpConfig(thread)).toEqual({ ...thread, queued: true });
  expect(reloadCodexMcpConfig).toHaveBeenCalledExactlyOnceWith(thread);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("round trips an older prompt, file rewind and caller-scoped undo (routed %s)", async routed => {
  const { backend, owner, legacy } = await network(routed);
  const thread = { backend: "claude", threadId: "t" } as const;
  const target = { messageId: "prompt", turnId: "older" };
  const files = { paths: ["a.ts"], insertions: 2, deletions: 1 };
  const preview = { ...thread, target, files };
  const request = { ...thread, target, mode: "conversation-and-files" as const, removedTurnCount: 2 };
  const rewindId = "31c6f41c-4d99-4627-bb48-829a039622db";
  const result = { ...thread, target, mode: request.mode, updatedAt: 11, restoredFileCount: 1 };
  const rewindThread = vi.fn(async () => ({ ...result, rewindId }));
  const undoThreadRewind = vi.fn(async () => ({ ...thread, rewindId, updatedAt: 12 }));
  Object.assign(owner.desktop.registry, { rewindThread, undoThreadRewind, previewThreadRewind: async () => preview });
  expect(await backend.previewThreadRewind({ ...thread, target })).toEqual(preview);
  const rewound = await backend.rewindThread(request);
  expect(rewound).toEqual({ ...result, rewindId: expect.any(String) });
  expect(rewindThread).toHaveBeenCalledExactlyOnceWith(request);
  const undo = { ...thread, rewindId: rewound.rewindId! };
  expect(await backend.undoThreadRewind(undo)).toEqual({ ...undo, updatedAt: 12 });
  expect(undoThreadRewind).toHaveBeenCalledExactlyOnceWith({ ...thread, rewindId });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("uses the editor revision for every Agent memory write (routed %s)", async routed => {
  const { owner, backend, legacy, root } = await network(routed);
  const store = new AgentMemoryStore(join(root, "memory"));
  const thread = { backend: "codex", threadId: "t" } as const;
  Object.assign(owner.desktop.registry, {
    accessAgentMemorySettings: (request: AgentMemoryRequest) => store.access(request, request.operation, async () => {}),
  });
  const access = (operation: AgentMemoryArgs) => backend.accessAgentMemory({ ...thread, operation });
  const read = async (operation: AgentMemoryArgs) => {
    const value = await access(operation);
    if (!("revision" in value)) throw new Error("Expected a document");
    return value;
  };
  const initial = await read({ action: "read_index" });
  expect(initial).toMatchObject({ exists: false, content: "" });
  const current = await read({ action: "write_index", revision: initial.revision, content: "one" });
  await expect(access({ action: "write_index", revision: initial.revision, content: "stale" })).rejects.toThrow();
  await expect(access({ action: "write_index", content: "unread" })).rejects.toThrow();
  expect(await access({ action: "read_index" })).toEqual(current);
  const noteId = "parity";
  const blank = await read({ action: "read_note", noteId });
  const saved = await read({ action: "write_note", noteId, revision: blank.revision, content: "two" });
  expect(await access({ action: "list" })).toEqual({ noteIds: [noteId] });
  expect(await access({ action: "read_note", noteId })).toEqual(saved);
  await expect(access({ action: "delete_note", noteId, revision: blank.revision })).rejects.toThrow();
  expect(await access({ action: "delete_note", noteId, revision: saved.revision })).toEqual(blank);
  expect(await access({ action: "list" })).toEqual({ noteIds: [] });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("preserves dependency conditions, caller, evidence and action-specific permissions (routed %s)", async routed => {
  const { owner, backend, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("thread_dependencies_v1", "thread_dependency_holds_v1",
    "thread_dependency_turns_v1", "event_subscriptions", "thread_dependency_notices_v1", "thread_dependency_provenance_v1");
  const thread = { backend: "codex", threadId: "t" } as const;
  const conditions = [
    { ...thread, threadId: "one", when: "marked_done" as const },
    { ...thread, threadId: "two", when: "turn_completed" as const, turnId: "pin",
      target: { scope: "remote" as const, instanceId: "third" } },
  ];
  const options = { ...thread, mode: "any", onFailure: "wait", continuation: "Resume", deliver: "agent" } as const;
  const status = { dependencies: [{ ...options, conditions, id: "wait", status: "waiting", createdAt: 8, updatedAt: 9,
    evidence: [{ condition: conditions[0], state: "waiting", reason: "open", observedAt: 8 }] }] };
  const manage = vi.fn(async () => status);
  Object.assign(owner.desktop.backend, { manageThreadDependencies: manage });
  const create = { ...options, action: "create" as const, conditions,
    provenance: { causalMessagingSource: { ownerId: "messages", requestId: "msg", instanceId: "viewer" } } };
  const hold = { ...thread, action: "hold" as const, dependencyId: "wait", conditionIndex: 0, blockedOn: "operator" as const, note: "Review" };
  for (const request of [create, { action: "active" }, { ...thread, action: "list", includeHistory: true, brief: true },
    { ...thread, action: "read_turn", compareTurnIds: ["a", "b"] }, hold,
    { ...thread, action: "record_notice", dependencyId: "wait", conditionIndex: 1 }, { ...thread, action: "check_notices" },
    { ...thread, action: "mark_done", dependencyId: "wait", conditionIndex: 0, note: "done" },
    { ...thread, action: "dismiss", dependencyIds: ["wait", "next"] },
    { ...thread, action: "cancel", dependencyId: "wait" }] satisfies
    import("@pwragent/shared/contracts/thread-dependencies").ManageThreadDependenciesRequest[]) {
    expect(await backend.manageThreadDependencies(request)).toEqual(status);
    expect(manage).toHaveBeenLastCalledWith(request, { requesterInstanceId: "viewer" });
  }
  owner.caps.splice(owner.caps.indexOf("thread_dependency_holds_v1"), 1);
  await expect(backend.manageThreadDependencies(hold)).rejects.toThrow();
  await expect(backend.manageThreadDependencies({ ...thread, action: "rearm_compaction" })).rejects.toThrow();
  expect(manage).toHaveBeenCalledTimes(10);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("refuses extended edits before an older owner can apply a partial request (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed, false, undefined, undefined, 2, true);
  const thread = { backend: "codex", threadId: "t" } as const;
  for (const node of [owner, viewer, gateway]) node?.caps.push("thread_dependencies_v1");
  const effect = vi.fn(async () => ({ ...thread, queued: true, dependencies: [] }));
  Object.assign(owner.desktop.registry, { setThreadAgent: effect, accessAgentMemorySettings: effect, previewThreadRewind: effect });
  Object.assign(owner.desktop.backend, { reloadCodexMcpConfig: effect, manageThreadDependencies: effect });
  await expect(backend.setThreadAgent({ ...thread, agent: null })).rejects.toThrow();
  await expect(backend.accessAgentMemory({ ...thread, operation: { action: "list" } })).rejects.toThrow();
  await expect(backend.previewThreadRewind({ ...thread, target: { messageId: "m" } })).rejects.toThrow();
  await expect(backend.reloadCodexMcpConfig(thread)).rejects.toThrow();
  await expect(backend.manageThreadDependencies({ ...thread, action: "cancel", dependencyId: "w" })).rejects.toThrow();
  expect(effect).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([
  { routed: false, version: 12 }, { routed: true, version: 12 },
  { routed: false, version: 13 }, { routed: true, version: 13 },
])("negotiates Boat denials after deselection on THREADS_CORE v$version (routed $routed)", async ({ routed, version }) => {
  const { owner, viewer, gateway, backend, legacy } = await network(routed, false, undefined, undefined, version === 12 ? 12 : undefined);
  for (const node of [owner, viewer, gateway]) node?.caps.push("thread_mcp_connections");
  const thread = { backend: "codex", threadId: "worker" } as const;
  const prior = { providerServersEnabled: true, appliesAt: "next_turn", agentInventoryAvailable: true, connections: [] };
  const report = {
    ...thread, ...prior,
    authorizationFailures: [
      { connectionId: "builtin:boat", displayName: "Boat", route: "native", reason: "not_selected", session: "ready" },
      { connectionId: "builtin:boat", displayName: "Boat", route: "gateway", reason: "not_selected", session: "not_started" },
    ],
  };
  Object.assign(owner.desktop.registry, { describeThreadMcpConnections: async () => report });
  expect(await backend.describeThreadMcpConnections(thread)).toEqual(version >= 13 ? report : { ...thread, ...prior });
  // A v5-v12 viewer asks for details without opting into the new field.
  const legacyRead = await backend.readDesktop({ tag: "mcp.describe", selector: { thread, mcpDetails: true } });
  expect(legacyRead.mcpReport).toEqual(prior);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([
  { routed: false, version: 23 }, { routed: true, version: 23 },
  { routed: false, version: 24 }, { routed: true, version: 24 },
])("negotiates MCP Events session outcomes on THREADS_CORE v$version (routed $routed)", async ({ routed, version }) => {
  const { owner, viewer, gateway, backend, legacy } = await network(routed, false, undefined, undefined, version);
  for (const node of [owner, viewer, gateway]) node?.caps.push("thread_mcp_connections");
  const thread = { backend: "codex", threadId: "worker" } as const;
  const before = {
    connectionId: "game", displayName: "Game", state: "ready", enabled: true, configured: true,
    sessions: { native: "ready", gateway: "ready" }, toolCount: 1,
  };
  const live = { ...before, eventDiscovery: { native: "late", gateway: "available" } };
  const report = { ...thread, providerServersEnabled: true, appliesAt: "next_turn", agentInventoryAvailable: true, connections: [live] };
  Object.assign(owner.desktop.registry, { describeThreadMcpConnections: async () => report });
  const older = await backend.readDesktop({
    tag: "mcp.describe", selector: { thread, mcpDetails: true, mcpAuthorizationFailures: true },
  });
  expect(older.mcpReport?.connections).toEqual([before]);
  expect(await backend.describeThreadMcpConnections(thread)).toEqual(version >= 24 ? report : { ...report, connections: [before] });
  expect(report.connections[0].eventDiscovery).toEqual({ native: "late", gateway: "available" });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps owner MCP state, redaction and invocation data (routed %s)", async routed => {
  const { owner, viewer, gateway, backend, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("thread_mcp_connections");
  const thread = { backend: "codex", threadId: "t" } as const;
  const selection = { connectionIds: ["one"], providerServersEnabled: false };
  const status = { id: "one", displayName: "Review", serverUrl: "", authMode: "none", kind: "stdio",
    enabled: true, configured: true, state: "ready", createdAt: 1, updatedAt: 2 };
  const report = { ...thread, providerServersEnabled: false, appliesAt: "next_turn", agentInventoryAvailable: true,
    connections: [{ connectionId: "one", displayName: "Review", state: "ready", enabled: true, configured: true, toolCount: 12 }] };
  const servers = { ...thread, detail: "full", servers: [{ name: "server", authStatus: "unsupported", environmentId: null,
    tools: ["inspect"], resources: [{ name: "info", uri: "ui://info" }] }] };
  const invocation = { ...thread, itemId: "item:1", turnId: "past" };
  const tool = { binding: "owner-issued", tool: "inspect", arguments: { values: [null, 1.5, false, { nested: "x" }] } };
  const app = { ...tool, server: "server", html: "<b>owned</b>", resourceUri: "ui://info", result: [2, true] };
  const callMcpAppTool = vi.fn(async () => app.result);
  const setThreadMcpConnections = vi.fn(async () => selection);
  Object.assign(owner.desktop.registry, {
    setThreadMcpConnections, readThreadMcpConnections: async () => selection, describeThreadMcpConnections: async () => report,
    listThreadMcpServers: async () => servers, readMcpApp: async () => app, callMcpAppTool,
  });
  Object.assign(owner.desktop.backend, { listMcpConnections: async () => ({
    connections: [{ ...status, stdio: { command: "owner-local" } }],
  }) });
  expect(await backend.listMcpConnections()).toEqual({ connections: [status] });
  expect(await backend.readThreadMcpConnections(thread)).toEqual(selection);
  const change = { ...thread, ...selection, reconnectConnectionId: "one" };
  expect(await backend.setThreadMcpConnections(change)).toEqual(selection);
  expect(setThreadMcpConnections).toHaveBeenCalledExactlyOnceWith(change);
  expect(await backend.describeThreadMcpConnections(thread)).toEqual(report);
  expect(await backend.listThreadMcpServers({ ...thread, detail: "full" })).toEqual(servers);
  expect(await backend.readMcpApp(invocation)).toEqual(app);
  expect(await backend.callMcpAppTool({ ...invocation, ...tool })).toEqual(app.result);
  expect(callMcpAppTool).toHaveBeenCalledExactlyOnceWith({ ...invocation, ...tool });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps project cursors and exact archived parent links (routed %s)", async routed => {
  const { owner, backend, legacy } = await network(routed);
  const lookup = { backend: "codex" as const, threadIds: ["old", "root"], includeParent: true as const };
  const archived = {
    threads: lookup.threadIds.map(id => ({ id, source: "codex", title: id, titleSource: "explicit", linkedDirectories: [], archivedAt: 2 })),
    parentLinks: [{ backend: "codex", threadId: "old", parentThreadId: "other", parentThreadInstanceId: "third" },
      { backend: "codex", threadId: "root" }],
  };
  const project = {
    backend: "all", fetchedAt: 123, nextAfterKey: "project-b",
    directories: [{ key: "project-b", kind: "directory", label: "B", path: "/b", threadKeys: [], needsAttentionCount: 2 }],
    launchpadDefaults: { backend: "codex", executionMode: "default" },
  };
  const getProjectPage = vi.fn(async () => project);
  const lookupArchivedThreads = vi.fn(async () => archived);
  Object.assign(owner.desktop.backend, { getProjectPage, lookupArchivedThreads });
  const request = { projectKey: "project-b", afterKey: "project-a" };
  expect(await backend.getProjectPage(request)).toEqual(project);
  expect(getProjectPage).toHaveBeenCalledWith(request, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(await backend.lookupArchivedThreads(lookup)).toEqual(archived);
  expect(lookupArchivedThreads).toHaveBeenCalledWith(lookup, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  await expect(backend.lookupArchivedThreads({ ...lookup, threadIds: ["missing"] })).rejects.toThrow();
  await expect(backend.getProjectPage(request, { signal: AbortSignal.abort() })).rejects.toThrow();
  expect(getProjectPage).toHaveBeenCalledTimes(1);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("round trips the full Git refresh intent and thread-scoped worktree bounds (routed %s)", async routed => {
  const { owner, backend, legacy } = await network(routed);
  const thread = { backend: "codex", threadId: "t" } as const;
  const worktree = { ...thread, worktreePath: "/work" };
  const list = { ...worktree, maxCommits: 3, maxFilesPerCommit: 4 };
  const diff = { ...worktree, path: "a.ts", commitSha: "a".repeat(40), maxBytes: 512 };
  const dirs = { directoryKeys: ["one", "two"], force: true };
  const refresh = { ...thread, trigger: "scheduled" as const };
  const provider = { ...refresh, provider: "gitlab" };
  const pulls = { ...thread, provider: "gitlab", providerAvailable: true, ghAvailable: false, refreshStarted: true, prs: [] };
  const detail = { id: "file", kind: "write", label: "a.ts", markdown: "+one" };
  const inventory = { commits: [{ sha: diff.commitSha, shortSha: "aaaaaaa", subject: "one",
    totalFiles: 1, filesTruncated: false, additions: 1, removals: 0, files: [{ path: "a.ts", repoPath: "a.ts" }] }],
    maxCommits: 3, maxFilesPerCommit: 4, totalCommits: 7, truncated: true };
  const operations = {
    refreshDirectoryGitStatuses: vi.fn(async () => ({ scheduledCount: 2 })),
    refreshThreadGitWorkingState: vi.fn(async () => ({ scheduled: false })),
    refreshThreadPullRequests: vi.fn(async () => pulls),
    listWorktreeUnpublishedCommits: vi.fn(async () => inventory),
    getWorktreeUnpublishedCommitDiff: vi.fn(async () => ({ detail })),
  };
  Object.assign(owner.desktop.backend, operations);
  expect(await backend.refreshDirectoryGitStatuses(dirs)).toEqual({ scheduledCount: 2 });
  expect(await backend.refreshThreadGitWorkingState(refresh)).toEqual({ scheduled: false });
  expect(await backend.refreshThreadPullRequests(provider)).toEqual(pulls);
  expect(await backend.listWorktreeUnpublishedCommits(list)).toEqual(inventory);
  expect(await backend.getWorktreeUnpublishedCommitDiff(diff)).toEqual({ detail });
  await expect(backend.listWorktreeUnpublishedCommits({ worktreePath: "/other" })).rejects.toThrow();
  for (const [i, op] of Object.values(operations).entries()) {
    expect(op).toHaveBeenCalledExactlyOnceWith([dirs, refresh, provider, list, diff][i]);
  }
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("preserves skill groups and model scopes without calling the embedded client (routed %s)", async routed => {
  const { owner, viewer, gateway, backend, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("remote_window");
  const request = { backend: "codex" as const, cwd: "/repo", cwds: ["/repo", "/other"], refresh: false, catalog: "skills" as const };
  const listing = { backend: request.backend, fetchedAt: 3, data: [
    { cwd: "/repo", skills: [{ name: "index", path: "/repo/index", enabled: false }] },
    { cwd: "/other", skills: [], errors: ["unavailable"] },
  ], codexSkillProfiles: [{ name: "Code", id: "a", hiddenSkills: ["one"] }] };
  const listSkills = vi.fn(async () => ({ ...listing, bundledSkillRoots: ["/private"] }));
  const files = [{ path: "/owner/file", label: "file" }];
  Object.assign(owner.desktop.backend, { listSkills, listRecentFileReferences: async () => ({ files }) });
  const recent = { backend: "codex" as const, serviceTier: "fast", fastMode: false, reasoningEffort: "high" };
  const record = vi.fn();
  const list = vi.fn(() => [recent]);
  Object.assign(owner.desktop.recents!, { recordModelSettingsRecent: record, listModelSettingsRecents: list });
  expect(await backend.listSkills(request)).toEqual(listing);
  expect(listSkills).toHaveBeenCalledExactlyOnceWith(request);
  for (const scope of ["composer", "review", "todo-dispatch"] as const) {
    await backend.recordModelSettingsRecent({ scope, recent });
    expect(record).toHaveBeenLastCalledWith(scope, recent);
    expect(await backend.listModelSettingsRecents({ scope })).toEqual({ recents: [recent] });
    expect(list).toHaveBeenLastCalledWith(scope);
  }
  expect(await backend.listRecentFileReferences()).toEqual({ files });
  await expect(backend.listThreads()).rejects.toThrow();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("returns only owner-observed application, capture, load and messaging data (routed %s)", async routed => {
  const { owner, backend, legacy } = await network(routed, false, undefined, undefined, undefined, true);
  const load = { cpuCount: 8, loadAvg1: 0.25, loadAvg5: 3.8, loadAvg15: 1.9, availableMemoryBytes: 1000, sampledAt: 123 };
  const capture = { connectionId: "pwrsnap", displayName: "PwrSnap", availability: "installed", configured: false };
  const setting = { value: "", source: "default" };
  const runtime = { path: setting, discovery: { candidates: [] } };
  const snapshot = {
    editors: [], terminals: [{ id: "term", kind: "terminal", name: "Term", source: "path", canOpenWorkspace: true }],
    preferredEditorId: setting, preferredTerminalId: setting, git: runtime,
    gh: { ...runtime, enabled: { ...setting, value: false } },
  };
  const platforms = [{ platform: "slack", health: "degraded", changedAt: 24, degradationReasons: [
    { key: "warning", kind: "rate-limited", startedAt: 20, expiresAt: 85, retryAfterMs: 45 },
  ] }, { platform: "telegram", health: "errored", changedAt: 25, degradationReasons: [
    { key: "start", kind: "reconnecting", startedAt: 20, attemptCount: 3 },
  ] }];
  // The planned time stays on the owner: no released viewer has a key for it.
  const observed = structuredClone(platforms);
  Object.assign(observed[1].degradationReasons[0], { nextAttemptAt: 60 });
  Object.assign(owner.desktop.admin!, { readApplications: async () => snapshot, getLoadStatus: async () => load });
  Object.assign(owner.desktop, { messagingPlatforms: async () => observed });
  Object.assign(owner.desktop.backend, { readPwrSnapConnectionStatus: async () => capture });
  expect(await backend.getLoadStatus()).toEqual(load);
  expect(await backend.readApplications()).toEqual(snapshot);
  expect(await backend.readPwrSnapConnectionStatus()).toEqual(capture);
  expect(await backend.readMessagingPlatformStatuses()).toEqual(platforms);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("allows normal full peers to run desktop UI ops on THREADS_CORE v11 while keeping privileged admin operations fenced (routed %s)", async routed => {
  const { owner, viewer, gateway, backend, legacy } = await network(routed, false, undefined, undefined, undefined, false);
  for (const node of [owner, viewer, gateway]) node?.caps.push("remote_window", "environment_actions");
  const load = { cpuCount: 8, loadAvg1: 0.5, loadAvg5: 1.25, loadAvg15: 0.75, availableMemoryBytes: 4096, sampledAt: 456 };
  const capture = { connectionId: "pwrsnap", displayName: "PwrSnap", availability: "running", configured: true };
  const applications = {
    editors: [{ id: "vscode", name: "VS Code", kind: "editor", source: "path", canOpenWorkspace: true }],
    terminals: [],
    preferredEditorId: { value: "vscode", source: "default" },
    preferredTerminalId: { value: "", source: "default" },
    gh: { enabled: { value: true, source: "default" }, path: { value: "gh", source: "default" }, discovery: { candidates: [] } },
    git: { path: { value: "git", source: "default" }, discovery: { candidates: [] } },
  };
  const assignments = [{ instanceId: "owner", source: "override" as const, icon: "ringed-planet" as const, updatedAt: 100 }];
  const entries = [{ instanceId: "owner", source: "override" as const, basis: "mac", shortLabel: "M2", updatedAt: 100 }];
  const intakeResult = { status: "created" as const, requestId: "intake-1", backend: "codex", threadId: "t-intake" };
  Object.assign(owner.desktop.admin!, { getLoadStatus: async () => load, readApplications: async () => applications });
  Object.assign(owner.desktop.backend, {
    readPwrSnapConnectionStatus: async () => capture,
    applicationWorkspaceExists: async (dir: string) => dir === "/repo",
    openApplication: async () => ({ opened: true }),
    reloadCodexMcpConfig: async () => ({ backend: "codex", threadId: "t", queued: true }),
    setCelestialIcon: async () => ({ assignments }),
    setFederationShortName: async () => ({ entries }),
    starMapIntake: async () => intakeResult,
    trustCodexProject: async () => ({ projectPath: "/repo", trusted: true }),
  });

  expect(viewer.engine.client("owner")?.hasScope(Pwf3GrantScope.SCOPE_PEER_ADMIN)).toBe(false);
  expect(await backend.getLoadStatus()).toEqual(load);
  expect(await backend.readPwrSnapConnectionStatus()).toEqual(capture);
  expect(await backend.readApplications()).toEqual(applications);
  expect(await backend.applicationWorkspaceExists("/repo")).toBe(true);
  expect(await backend.openApplication({ applicationId: "vscode", kind: "editor", targetPath: "/repo" })).toEqual({ opened: true });
  expect(await backend.reloadCodexMcpConfig({ backend: "codex", threadId: "t" })).toEqual({ backend: "codex", threadId: "t", queued: true });
  expect(await backend.setCelestialIcon({ instanceId: "owner", icon: "ringed-planet" })).toEqual({ assignments });
  expect(await backend.setFederationShortName({ instanceId: "owner", shortLabel: "M2" })).toEqual({ entries });
  expect(await backend.starMapIntake({ requestId: "intake-1", request: "plan work" })).toEqual(intakeResult);

  // Non-viewer observation, legacy admin selectors, and privileged admin.trust still require SCOPE_PEER_ADMIN.
  await expect(backend.readDesktop({ tag: "admin.capture", selector: {} })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  await expect(backend.readDesktop({ tag: "admin.capture", selector: { observation: true } })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  await expect(backend.readDesktop({ tag: "admin.load", selector: {} })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  await expect(backend.readDesktop({ tag: "admin.load", selector: { observation: true } })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  await expect(backend.readDesktop({ tag: "admin.applications", selector: { observation: true } })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  await expect(backend.readDesktop({ tag: "admin.workspace", selector: { dirId: "/repo" } })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  await expect(backend.trustCodexProject({ projectPath: "/repo" })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });

  // Revoking pwrsnap_connection denies viewer capture observation without affecting load observation.
  const index = owner.caps.indexOf("pwrsnap_connection");
  if (index >= 0) owner.caps.splice(index, 1);
  await expect(backend.readPwrSnapConnectionStatus()).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(await backend.getLoadStatus()).toEqual(load);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("falls back to v5 admin observation against THREADS_CORE v5 owners (peerAdmin %s)", async peerAdmin => {
  const { owner, viewer, backend, legacy } = await network(false, false, undefined, undefined, 5, peerAdmin);
  const load = { cpuCount: 4, loadAvg1: 1.0, loadAvg5: 1.0, loadAvg15: 1.0, availableMemoryBytes: 2048, sampledAt: 789 };
  const capture = { connectionId: "pwrsnap", displayName: "PwrSnap", availability: "installed", configured: false };
  Object.assign(owner.desktop.admin!, { getLoadStatus: async () => load });
  Object.assign(owner.desktop.backend, { readPwrSnapConnectionStatus: async () => capture });

  expect(viewer.engine.client("owner")?.threadsVersion).toBe(5);
  expect(viewer.engine.client("owner")?.hasScope(Pwf3GrantScope.SCOPE_PEER_ADMIN)).toBe(peerAdmin);
  if (peerAdmin) {
    expect(await backend.getLoadStatus()).toEqual(load);
    expect(await backend.readPwrSnapConnectionStatus()).toEqual(capture);
  } else {
    await expect(backend.getLoadStatus()).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    await expect(backend.readPwrSnapConnectionStatus()).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  }
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps admission evidence, bounded search variants and owner workspace revisions (routed %s)", async routed => {
  const { owner, backend, legacy } = await network(routed);
  const thread = { backend: "codex", threadId: "t" } as const;
  const summary = { id: "t", source: "codex", title: "title", titleSource: "derived", inbox: { inInbox: true }, linkedDirectories: [] };
  const state = { activeTurn: { ...thread, turnId: "busy" }, threadStatus: "active", thread: summary,
    pendingRequest: { method: "approval", params: { threadId: "t", requestId: "r", prompt: "Continue?", turnId: null, midTurnHoldReason: "deletes files" } } };
  const expectedAdmissionState = {
    ...state,
    pendingRequest: {
      method: "approval",
      params: { threadId: "t", requestId: "r", prompt: "Continue?", turnId: null, securityWarning: "Still asking: deletes files" },
    },
  };
  const search = vi.fn(async (_request: unknown) => ({ threads: [], totalCount: 9, truncated: true }));
  const jump = vi.fn(async (_request: unknown) => ({ results: [summary], incomplete: true, notes: ["warming"] }));
  // A viewer retains rows by content revision, never by the owner's snapshot ID.
  const range = { revision: "counts", ownerEpoch: "epoch", start: 10, count: 3 };
  const page = { protocol: 2, queryKey: "owner-key", generation: "rev", countsRevision: "counts", ownerEpoch: "epoch",
    observation: 6, coverage: { state: "complete" }, counts: { total: 21, active: 1, unread: 1, review: 0 },
    rangeUnchanged: { start: 10, count: 3 }, rangeStart: 10, entries: [], directories: [], nextCursor: "next", complete: false };
  const workspace = vi.fn(async (_request: unknown) => page);
  Object.assign(owner.desktop.backend, { resolveThreadAdmissionState: async () => state, searchFederatedThreads: search,
    searchNavigationThreads: jump, getNavigationQueryPage: workspace });
  expect(await backend.resolveThreadAdmissionState(thread)).toEqual(expectedAdmissionState);
  expect(await backend.searchNavigationThreads({ query: "term" })).toEqual({
    results: [summary], incomplete: true, notes: ["warming"],
  });
  expect(jump.mock.calls[0]?.[0]).toEqual({ query: "term", limit: 8 });
  const query = { query: "term", limit: 8, updatedAfter: 22, updatedBefore: 240, includeArchived: false, projectKeys: ["proj"] };
  expect(await backend.searchFederatedThreads(query)).toEqual({ threads: [], totalCount: 9, truncated: true });
  expect(search.mock.calls[0]?.[0]).toEqual(query);
  const request = { protocol: 2, consumer: "main-sidebar", query: { kind: "directory-index" }, retainedRange: range } as const;
  expect(await backend.getNavigationQueryPage(request)).toEqual(page);
  expect(workspace.mock.calls[0]?.[0]).toEqual(request);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("delivers complete workspace directories and typed ancestry (routed %s)", async routed => {
  const { owner, backend, legacy } = await network(routed);
  const counts = { total: 2, active: 1, unread: 1, review: 0 };
  const directory = { key: "directory:/project", label: "tools", path: "/project", kind: "directory",
    repositoryKey: "github.com/a/tools", counts, ownerMembershipRevision: "member-2", pinnedRootCount: 1,
    unpinnedRootCount: 1, launchpadPresent: true, launchpadBackend: "claude", gitStatus: { currentBranch: "main" } };
  const placement = { kind: "root", directoryAncestors: [{ backend: "claude", threadId: "prior" }] };
  const row = { id: "t", source: "codex", title: "thread", titleSource: "explicit", inbox: { inInbox: true },
    linkedDirectories: [], rowRevision: "r", ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
    queueCount: 0, queueState: "unknown" };
  const page = { protocol: 2, queryKey: "owner-key", generation: "rev", countsRevision: "counts", ownerEpoch: "epoch",
    coverage: { state: "complete" }, counts, entries: [{ row, orderKey: "rank", placement }],
    selectionDirectory: directory, directories: [directory], complete: true };
  Object.assign(owner.desktop.backend, { getNavigationQueryPage: async () => page });
  const result = await backend.getNavigationQueryPage({ protocol: 2, consumer: "main-sidebar",
    query: { kind: "directory", directoryKey: directory.key } });
  expect(result.directories).toEqual([directory]);
  expect(result.selectionDirectory).toEqual(directory);
  expect(result.entries[0].placement).toEqual(placement);
  await expect(backend.getNavigationQueryPage({ protocol: 2, consumer: "main-sidebar", pageSize: 1,
    query: { kind: "directory", directoryKey: directory.key } })).rejects.toThrow();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps summary-only metadata hits and owner ranking at the page limit (routed %s)", async routed => {
  const { backend, owner, client, first, legacy } = await network(routed);
  const directory = { id: "repo", kind: "local", path: "/repo", label: "repo" } as const;
  const hit = { id: "t", title: "Unrelated", titleSource: "explicit", source: "codex", linkedDirectories: [directory],
    projectKey: "proj", summary: "unique phrase", isPinned: true, updatedAt: 30 } as const;
  const listThreads = vi.fn(async () => ({ backend: "all" as const, fetchedAt: 45, threads: [
    { ...hit, linkedDirectories: [{ ...directory, worktreePath: undefined, gitBranch: undefined }] },
    { ...hit, linkedDirectories: [], id: "earlier", updatedAt: 27 },
    { ...hit, linkedDirectories: [], id: "other", projectKey: "ignored" },
  ] }));
  Object.assign(owner.desktop.backend, { searchFederatedThreads: searchFederatedThreadsOnOwner.bind(null, { listThreads }) });
  const query = { query: "unique", limit: 1, backend: "codex" as const, updatedAfter: 25, projectKeys: ["proj"] };
  expect(await backend.searchFederatedThreads(query)).toMatchObject({ threads: [hit], totalCount: 2, truncated: true });
  expect(listThreads).toHaveBeenCalledTimes(1);
  owner.caps.splice(owner.caps.indexOf("federated_search"), 1);
  await expect(backend.searchFederatedThreads(query)).rejects.toThrow();
  first.revoke();
  expect(first.server.signal.aborted).toBe(true);
  // The in-memory wire does not propagate a socket close to the dialer.
  first.client.close();
  await expect(client.read({ tag: "search.metadata", selector: { query: "unique", limit: 1 } })).rejects.toThrow();
  expect(listThreads).toHaveBeenCalledTimes(1);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("rechecks forge freshness and owner merge holds before submitting squash (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("thread_git_actions_v1", "thread_pull_request_merge_v1");
  const thread = { backend: "codex", threadId: "t" } as const;
  const url = "https://github.com/p/r/pull/8";
  const request = { ...thread, url, method: "squash" } as const;
  const pr = { provider: "github.com", org: "p", repo: "r", number: 8, headSha: "a", baseSha: "b",
    headRefName: "feature", baseRefName: "main", allowedMergeMethods: ["squash"],
    viewerCanMerge: true, checkState: "passing", mergeState: "mergeable", lifecycleState: "open" };
  const snapshot = { ...thread, provider: "github.com", prs: [pr], ghAvailable: true };
  const refresh = vi.fn(async (): Promise<object> => snapshot);
  const submit = vi.fn(async () => ({ summary: "Merged #8", mergedUrl: url }));
  let held = false;
  Object.assign(owner.desktop.backend, {
    readThreadPullRequestMergeV1: async () => ({ fallback: "squash" }), refreshThreadPullRequests: refresh,
    mergeThreadPullRequestV1: (input: unknown, options: { expectedHeadSha?: string }) =>
      mergeThreadPullRequestForPeer(input, owned => mergeThreadPullRequest({
        readThreadPullRequestUrls: () => [url], readPreference: async () => ({}), defaultMethod: () => "squash",
        resolveCwd: async () => undefined, assertNotHeld: () => { if (held) throw new Error("Wait for owner"); },
        merge: submit, refresh: async () => undefined,
      }, owned, options)),
  });
  for (const stale of [{ shortCircuited: true }, { refreshStarted: false }, { skippedReason: "no_refresh_context" },
    { provider: "gitlab.com" }, { prs: [{ ...pr, headSha: "next" }] }]) {
    refresh.mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ ...snapshot, ...stale });
    expect(await backend.mergeThreadPullRequestV1(request)).toMatchObject({ ok: false });
  }
  held = true;
  expect(await backend.mergeThreadPullRequestV1(request)).toEqual({ ok: false, message: "Wait for owner" });
  expect(submit).not.toHaveBeenCalled();
  held = false;
  expect(await backend.mergeThreadPullRequestV1(request)).toMatchObject({ ok: true, summary: "Merged #8" });
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ expectedHeadSha: "a", method: "squash" }), thread);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("supports squash, merge, rebase, and permitted bypassChecks over PWF3 v11 (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed, false, undefined, undefined, 11, false, true, { side: "owner", git: 1 });
  for (const node of [owner, viewer, gateway]) node?.caps.push("thread_git_actions_v1", "thread_pull_request_merge_v1");
  const thread = { backend: "codex", threadId: "t" } as const;
  const url = "https://github.com/p/r/pull/12";
  const basePr = {
    provider: "github.com", org: "p", repo: "r", number: 12, headSha: "a", baseSha: "b",
    viewerCanMerge: true, checkState: "passing", mergeState: "mergeable", lifecycleState: "open",
    allowedMergeMethods: ["squash", "merge", "rebase"],
  };
  let livePr: Record<string, unknown> = basePr;
  const submit = vi.fn(async (params: { method: string; bypassChecks?: boolean }) => ({
    summary: `Merged #12 (${params.method}${params.bypassChecks ? " bypass" : ""})`,
    mergedUrl: url,
  }));
  Object.assign(owner.desktop.backend, {
    readThreadPullRequestMergeV1: async () => ({ fallback: "squash" }),
    refreshThreadPullRequests: async () => ({ ...thread, provider: "github.com", prs: [livePr], ghAvailable: true }),
    mergeThreadPullRequestV1: (input: unknown, options: { expectedHeadSha?: string }) =>
      mergeThreadPullRequestForPeer(input, owned => mergeThreadPullRequest({
        readThreadPullRequestUrls: () => [url], readPreference: async () => ({}), defaultMethod: () => "squash",
        resolveCwd: async () => undefined, assertNotHeld: () => {},
        merge: submit, refresh: async () => undefined,
      }, owned, options)),
  });

  // All three merge methods round-trip natively when allowed by the repository.
  for (const method of ["squash", "merge", "rebase"] as const) {
    expect(await backend.mergeThreadPullRequestV1({ ...thread, url, method }))
      .toEqual({ ok: true, summary: `Merged #12 (${method})` });
  }

  // Disallowed merge method is rejected by preflight.
  livePr = { ...basePr, allowedMergeMethods: ["merge"] };
  expect(await backend.mergeThreadPullRequestV1({ ...thread, url, method: "rebase" })).toMatchObject({ ok: false });

  // Branch protection block rejects normal merge and non-admin bypass, but allows permitted bypass.
  livePr = { ...basePr, checkState: "failing", mergeProtectionBlocked: true, viewerCanMergeAsAdmin: false };
  expect(await backend.mergeThreadPullRequestV1({ ...thread, url, method: "merge" })).toMatchObject({ ok: false });
  expect(await backend.mergeThreadPullRequestV1({ ...thread, url, method: "merge", bypassChecks: true })).toMatchObject({ ok: false });

  livePr = { ...basePr, checkState: "failing", mergeProtectionBlocked: true, viewerCanMergeAsAdmin: true };
  expect(await backend.mergeThreadPullRequestV1({ ...thread, url, method: "merge", bypassChecks: true }))
    .toEqual({ ok: true, summary: "Merged #12 (merge bypass)" });
  expect(submit).toHaveBeenLastCalledWith(
    expect.objectContaining({ method: "merge", bypassChecks: true, expectedHeadSha: "a" }),
    thread,
  );
  expect(legacy).not.toHaveBeenCalled();
});

it("refuses merge/rebase/bypassChecks cleanly against THREADS_CORE v10 owners while keeping squash working", async () => {
  const { backend, owner, viewer, legacy } = await network(false, false, undefined, undefined, 10, false, true, { side: "owner", git: 1 });
  for (const node of [owner, viewer]) node.caps.push("thread_pull_request_merge_v1");
  const thread = { backend: "codex", threadId: "t" } as const;
  const url = "https://github.com/p/r/pull/15";
  const pr = {
    provider: "github.com", org: "p", repo: "r", number: 15, headSha: "a", baseSha: "b",
    viewerCanMerge: true, checkState: "passing", mergeState: "mergeable", lifecycleState: "open",
  };
  Object.assign(owner.desktop.backend, {
    readThreadPullRequestMergeV1: async () => ({ fallback: "squash" }),
    refreshThreadPullRequests: async () => ({ ...thread, provider: "github.com", prs: [pr], ghAvailable: true }),
    mergeThreadPullRequestV1: async () => ({ ok: true, summary: "Squashed #15" }),
  });
  expect(await backend.mergeThreadPullRequestV1({ ...thread, url, method: "merge" }))
    .toEqual({ ok: false, message: "Update PwrAgent on the owning instance to merge pull requests with merge." });
  expect(await backend.mergeThreadPullRequestV1({ ...thread, url, method: "rebase" }))
    .toEqual({ ok: false, message: "Update PwrAgent on the owning instance to merge pull requests with rebase." });
  expect(await backend.mergeThreadPullRequestV1({ ...thread, url, method: "squash", bypassChecks: true }))
    .toEqual({ ok: false, message: "Update PwrAgent on the owning instance to bypass branch protection checks." });
  expect(await backend.mergeThreadPullRequestV1({ ...thread, url, method: "squash" }))
    .toEqual({ ok: true, summary: "Squashed #15" });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("preserves threadless dependency evidence and qualifies peer waits and turns (routed %s)", async routed => {
  const { backend, viewer, gateway, owner, legacy } = await network(routed);
  for (const node of [viewer, gateway, owner]) node?.caps.push("thread_dependencies_v1", "thread_dependency_turns_v1", "event_subscriptions");
  const thread = { backend: "codex", threadId: "t" } as const;
  const target = { scope: "remote", instanceId: "owner" } as const;
  const runtime = {
    connectedPeerTargets: () => [], remoteTargetSupportsCapability: () => true, remoteBackend: () => backend,
    connectedOwnerGrants: () => viewer.caps,
  };
  const conditions: ThreadDependencyCondition[] = THREAD_DEPENDENCY_CONDITIONS.map(when => {
    const external = { backend: thread.backend, threadId: "", when };
    switch (when) {
      case "ci_run": return { ...external, ciRun: { url: "https://github.com/p/r/actions/runs/9" } };
      case "resource_checkout": return { ...external, resourceCheckout: { resourceId: "cpu", requestKey: "item" } };
      case "local_file": return { ...external, localFile: { path: "/fixture/ready", since: 5 } };
      case "marked_done": return { ...external, subject: "ready" };
      default: return { ...thread, when };
    }
  });
  const dependency = { ...thread, id: "wait", conditions, mode: "all", onFailure: "wait", status: "waiting", createdAt: 9, updatedAt: 10,
    evidence: conditions.map(condition => ({ condition, state: "waiting", reason: "pending", observedAt: 10 })) };
  const result = { dependencies: [dependency], peerDependents: [
    { dependency, owner: { scope: "local" } }, { dependency, owner: { scope: "remote", instanceId: "viewer" } },
  ] };
  const read = vi.fn(async (input: unknown) => {
    const owned = readFederationThreadDependenciesRequest(input);
    if (owned?.action === "list") return result;
    if (owned?.action === "read_turn") return { dependencies: [], turnSnapshot: { turns: [{ id: "a", status: "completed" }] } };
    throw new Error("Unexpected owner operation");
  });
  Object.assign(owner.desktop.backend, { manageThreadDependencies: read });
  const list = await manageRemoteThreadDependencies({ ...thread, action: "list", includeHistory: true }, target, "viewer", runtime);
  expect(list.dependencies).toEqual([dependency]);
  expect(list.peerDependents?.map(peer => peer.owner)).toEqual([target, { scope: "local" }]);
  const condition = { ...thread, when: "turn_completed", target, turnId: "a" } as const;
  expect(await readRemoteDependencyTurn(runtime, condition, true, ["a"])).toEqual({ turns: [{ id: "a", status: "completed" }] });
  owner.caps.splice(owner.caps.indexOf("thread_dependency_turns_v1"), 1);
  await expect(readRemoteDependencyTurn(runtime, condition)).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(2);
  expect(legacy).not.toHaveBeenCalled();
});
