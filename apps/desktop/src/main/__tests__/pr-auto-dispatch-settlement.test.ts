import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { measureSqliteWrites, readSqliteWriteMetrics, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import type { ForgeRoutingSummary } from "@pwragent/shared/forge-routing";
import { DEFAULT_PROJECT_FORGE_AUTOMATION } from "@pwragent/shared/project-forge-automation";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { getProjectForgeAutomationIndex } from "../app-server/project-forge-automation-index";
import * as settings from "../settings/desktop-settings-singleton";
import { parseDesktopSettingsToml } from "../settings/desktop-config";
import { WorkflowService } from "../workflows/workflow-service";
import type { ScriptService } from "../scripts/script-service";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { conflictGraph } from "../workflows/merge-conflict-graph";
import { StateDb } from "../state/state-db";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { buildPullRequestStatusKey, buildThreadIdentityKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { buildDirectorySummaries } from "@pwragent/shared/directory-navigation";
import type { ForgeDelivery } from "../workflows/forge-delivery";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  disposeDesktopBackendRegistry,
  initializeDesktopBackendRegistry,
} from "../app-server/backend-registry";
import type { RecoveryRecord } from "../factory-launch-recovery";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import {
  disposeDesktopAppServerService,
  initializeDesktopAppServerService,
} from "../app-server/desktop-app-server-service";
import { disposeAppState, initializeAppState } from "../state/app-state";
import { codexThread } from "./fixtures/thread-read-harness";
import { createDeferred, MockBackendClient } from "./helpers/backend-registry-fixture";

async function autoFixFixture() {
  const identity = { backend: "codex", threadId: "repair" } as const;
  const headSha = "a".repeat(40);
  const pr: PrSummary = {
    provider: "github.com", org: "fixture", repo: "project", number: 42,
    url: "https://github.com/fixture/project/pull/42",
    lifecycleState: "open", state: "failing", checkState: "failing",
    headSha,
  };
  const prKey = buildPullRequestStatusKey(pr);
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-autofix-settle-"));
  vi.stubEnv("PWRAGENT_HOME", root);
  vi.stubEnv("PWRAGENT_PROFILE", "fixture");
  onTestFinished(async () => {
    disposeDesktopAppServerService();
    await disposeDesktopBackendRegistry();
    disposeAppState();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  const { overlayStore: store } = initializeAppState();
  const rows = [codexThread({ id: identity.threadId })];
  const client = new MockBackendClient({ threads: rows });
  const registry = initializeDesktopBackendRegistry(() => createDesktopBackendRegistry({
    codexClient: client, overlayStore: store, threadTitleGenerationService: null,
    mcpConnectionService: null, discoverLocalAcpAgents: async () => [],
  }));
  vi.spyOn(registry, "listThreads").mockResolvedValue(rows);
  await store.setThreadPrAutoDispatchEnabled({ ...identity, enabled: true });
  await store.syncThreadPrAutoDispatchCandidates({ ...identity, prKeys: [prKey], now: Date.now() });
  const watchNow = Date.now();
  await store.registerThreadPrStatusWatch({
    watch: {
      ...identity, prKey, prNumber: pr.number, prUrl: pr.url, headSha,
      watchId: "merge-watch", kind: "terminal", notifyOn: ["merged"],
      createdAt: watchNow, failureHandledByAutoFix: false,
    },
    now: watchNow,
  });

  const service = initializeDesktopAppServerService();
  service["backgroundPrPollingEnabled"] = true;
  service["prAutoDispatchAllowed"] = true;
  service["setThreadPrAttachment"](buildThreadIdentityKey(identity.backend, identity.threadId), {
    backend: identity.backend, workspace: rows[0]!, primaryRepoKey: "github.com/fixture/project", prs: [pr],
  });
  const probes = service as unknown as {
    prStackHold: typeof service["prStackHold"];
    isPrimaryPrAttached: typeof service["isPrimaryPrAttached"];
    fetchForgePullRequests: typeof service["fetchForgePullRequests"];
  };
  const stack = vi.spyOn(probes, "prStackHold").mockResolvedValue(undefined);
  const attachment = vi.spyOn(probes, "isPrimaryPrAttached").mockResolvedValue(true);
  const coordinator = service["getPrAutoDispatchCoordinator"]();
  onTestFinished(() => coordinator.close());
  return { service, registry, client, coordinator, store, identity, pr, prKey, probes, stack, attachment };
}

it("dispatches failing CI through the registered nested project without waking the owner", async () => {
  const { service, registry, coordinator, store, identity, pr } = await autoFixFixture();
  const project = "/home/me/.codex/worktrees/tree/outer/.local/inner";
  const key = `directory:${project}`;
  const threads = ["/home/me/src/outer", project].map((path, i) => ({
    ...codexThread({ id: i ? identity.threadId : "outer" }),
    source: "codex" as const,
    linkedDirectories: [{ id: path, kind: "local" as const, path, label: i ? "inner" : "outer" }],
    inbox: { inInbox: false },
  }));
  const directories = buildDirectorySummaries({ threads, launchpadsByKey: {
    [key]: {
      directoryKey: key, directoryKind: "directory", directoryLabel: "inner", directoryPath: project,
      backend: "codex", workMode: "local", executionMode: "full-access",
      prompt: "", registeredAt: 1, createdAt: 1, updatedAt: 1,
    },
  } });
  registry.rememberNavigationVisibilityIndex({ threads, directories });
  const activity = vi.spyOn(service["prActivity"], "record");
  const wake = vi.spyOn(registry, "submitTurnIfIdle").mockResolvedValue({ status: "busy" });
  const dispatchForge = vi.fn(async (delivery: ForgeDelivery) => {
    if (await delivery.canAdmit()) return { id: "silent-run" };
    return undefined;
  });
  const original = service["workflows"];
  service["workflows"] = {
    matchForge: (event: string, path: string) => event === "ci-failure" && path === project ? { slug: "ci-copy" } : undefined,
    dispatchForge,
  } as unknown as typeof original;
  coordinator["options"].getCurrentPr = () => pr;
  try {
    await service["handlePrAutoDispatchSnapshots"]([pr], Date.now());
    const pending = await store.getThreadPrAutoDispatchPending(identity);
    expect(pending).toBeDefined();
    await coordinator.sendPendingNow({ ...identity, fingerprint: pending!.pending.fingerprint });
    expect(wake).not.toHaveBeenCalled();
    expect(dispatchForge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      context: expect.objectContaining({ project, owner: identity, event: "ci-failure" }),
    }));
    expect(await dispatchForge.mock.results[0]!.value).toEqual({ id: "silent-run" });
    expect(activity).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringMatching(/CI workflow.*ci-copy.*silent-run/),
    }));
  } finally {
    service["workflows"] = original;
  }
});

it.each([false, true])("prefers an enabled Forge binding without a second Auto-fix turn (enabled: %s)", async enabled => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { service, registry, coordinator, store, identity, pr } = await autoFixFixture();
  const project = "/selected";
  const agent = { backend: "codex" as const, threadId: "triage" };
  vi.spyOn(service as unknown as { workflowProject: () => string }, "workflowProject").mockReturnValue(project);
  vi.spyOn(registry, "resolveAgentCallerExecutionMode").mockResolvedValue("full-access");
  vi.spyOn(registry, "resolveThreadFileAccessRoots").mockResolvedValue([project]);
  vi.spyOn(registry, "getThreadAgentMetadata").mockResolvedValue({
    name: "Triage", instructionLineCount: 0, instructionsTooLong: false, updatedAt: 1,
  });
  const wake = vi.spyOn(registry, "submitTurnIfIdle").mockResolvedValue({ status: "busy" });
  const read = vi.spyOn(registry, "callScriptTool").mockResolvedValue({
    pullRequest: { head: { sha: "c".repeat(40) } },
  });
  const original = service["workflows"];
  const workflows = new WorkflowService(registry, async () => { throw Error("No waits"); }, () => false, String);
  service["workflows"] = workflows;
  coordinator["options"].getCurrentPr = () => pr;
  const slug = "pr-ci-failure";
  await store.setThreadAgent({ ...agent, agent: { name: "Triage" } });
  await store.setThreadExecutionMode({ ...agent, executionMode: "full-access" });
  try {
    await workflows.desktop({ actor: agent, operation: "workflow_setup", args: {
      slug, action: "bind", version: 1, revision: 0,
      binding: { kind: "forge", event: "ci-failure", scope: "only", projects: [project], enabled, input: {} },
    } });
    expect(readSqliteWriteMetrics()?.commits).toBeGreaterThan(0);
    const { writes } = await measureSqliteWrites(async () => {
      const summary = await service.workflow({ operation: "workflow_forge_routing", args: { project } });
      expect(summary).toMatchObject({ project, routes: expect.arrayContaining([expect.objectContaining({
        event: "ci-failure", action: enabled ? "workflow" : "thread",
        thread: expect.objectContaining(identity),
        ...(enabled && { workflow: expect.objectContaining({ actor: agent, name: "Triage", slug, version: 1 }) }),
      })]) });
    });
    expectSqliteWriteBudget({ scenario: "workflow-forge-routing", note: "Read all four event routes for one project", writes });
    expect(writes).toMatchObject({ preparedDmlAttempts: 0, walSampleErrors: 0, walCommits: 0 });
    expect(wake).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    await service["handlePrAutoDispatchSnapshots"]([pr], Date.now());
    const pending = await store.getThreadPrAutoDispatchPending(identity);
    await coordinator.sendPendingNow({ ...identity, fingerprint: pending!.pending.fingerprint });
    // The head moved between the coordinator snapshot and the guest's
    // fresh read. A stale exit never falls through into another repair.
    const runs = () => workflows.desktop({ actor: agent, operation: "workflow_runs", args: { slug } });
    if (enabled) {
      await vi.waitFor(async () => expect(await runs()).toMatchObject({ runs: [{ status: "succeeded", exit: "stale" }] }));
      expect(read).toHaveBeenCalledOnce();
      expect(read.mock.calls[0]![0].threadId).toBe(agent.threadId);
      expect(read.mock.calls[0]![1]).toBe("get_pull_request");
    } else {
      expect(await runs()).toMatchObject({ runs: [] });
      expect(read).not.toHaveBeenCalled();
    }
    expect(wake).toHaveBeenCalledTimes(enabled ? 0 : 1);
  } finally {
    workflows.stop();
    service["workflows"] = original;
  }
});

it.each(["before refresh", "while refresh waits for the forge"])(
  "keeps persisted Auto-fix dormant when the owner commits Settle %s",
  async (timing) => {
    const { service, registry, client, coordinator, store, identity, pr, prKey, probes, stack, attachment } = await autoFixFixture();
    const warnings = vi.spyOn(service["prActivity"], "record");
    const getProject = vi.spyOn(service as unknown as { workflowProject: () => string }, "workflowProject")
      .mockReturnValue("/repo");
    const matchForge = vi.fn((kind: string) => {
      if (kind === "pr-review") throw new Error("missing setup file");
      return undefined;
    });
    const original = service["workflows"];
    service["workflows"] = { matchForge } as unknown as typeof original;
    try {
      const other = { ...pr, number: 43, url: pr.url.replace("42", "43") };
      await service["handlePrAutoDispatchSnapshots"]([pr, other], Date.now());
      expect(matchForge).toHaveBeenCalledWith("pr-review", "/repo");
      expect(warnings).toHaveBeenCalledWith(expect.objectContaining({
        prKeys: [prKey], tone: "warning", message: expect.stringMatching(/workflow.*setup/i),
      }));
      expect(warnings).toHaveBeenCalledWith(expect.objectContaining({ prKeys: [buildPullRequestStatusKey(other)] }));
    } finally {
      service["workflows"] = original;
      getProject.mockRestore();
    }
    const pending = await store.getThreadPrAutoDispatchPending(identity);
    expect(pending).toBeDefined();
    coordinator.pause();
    stack.mockClear();
    attachment.mockClear();

    const forgeStarted = createDeferred<void>();
    const forgeReply = createDeferred<PrSummary[]>();
    const fetch = vi.spyOn(probes, "fetchForgePullRequests").mockImplementation(() => {
      forgeStarted.resolve();
      return forgeReply.promise;
    });
    const notificationReady = createDeferred<void>();
    const deliverNotification = createDeferred<void>();
    const publish = registry.publishLocalEvent.bind(registry);
    vi.spyOn(registry, "publishLocalEvent").mockImplementation(async (event) => {
      if (event.notification.method === "thread/settled/updated") {
        notificationReady.resolve();
        await deliverNotification.promise;
      }
      return await publish(event);
    });

    let resume: Promise<void> | undefined;
    if (timing !== "before refresh") {
      resume = coordinator.resume();
      await Promise.race([forgeStarted.promise, resume]);
      expect(fetch).toHaveBeenCalledOnce();
    }
    const settle = service.setThreadSettled({ ...identity, settled: true });
    try {
      await Promise.race([notificationReady.promise, settle]);
      expect((await store.getThreadOverlayState(identity))?.settledAt).toBeDefined();
      expect(service["canUseAutomaticPrAttachment"](identity)).toBe(true);

      forgeReply.resolve([pr]);
      await (resume ??= coordinator.resume());

      // A pending record can survive Settle, but the committed placement
      // invalidates its demand even while the owner notification is blocked.
      expect(await store.getThreadPrAutoDispatchPending(identity)).toEqual(pending);
      expect(fetch).toHaveBeenCalledTimes(timing === "before refresh" ? 0 : 1);
      expect(attachment).not.toHaveBeenCalled();
      expect(stack).not.toHaveBeenCalled();
      expect(client.startTurnCallCount).toBe(0);
      expect(await service["collectPrPollTargetsWithWatches"]())
        .toEqual([expect.objectContaining({ prKey, durableWatch: true })]);
    } finally {
      forgeReply.resolve([pr]);
      deliverNotification.resolve();
      await settle;
      await resume;
    }

    await service.setThreadSettled({ ...identity, settled: false });
    fetch.mockClear();
    await coordinator.resume(true);
    expect(fetch).toHaveBeenCalledOnce();
    expect(stack).toHaveBeenCalledOnce();
    expect(await store.getThreadPrAutoDispatchPending(identity)).toEqual(pending);

    // If the oldest candidate settles during its asynchronous attachment
    // check, let the next active thread in the election cover the PR.
    const alternate = { ...identity, threadId: "alternate" };
    await store.setThreadPrAutoDispatchEnabled({ ...alternate, enabled: true });
    await store.syncThreadPrAutoDispatchCandidates({ ...alternate, prKeys: [prKey], now: Date.now() + 1 });
    attachment.mockImplementationOnce(async () => {
      await service.setThreadSettled({ ...identity, settled: true });
      return true;
    });
    expect(await service["getPrAutoDispatchWinner"](pr, prKey))
      .toMatchObject(alternate);
  },
);

it("uses the real cross-Agent election, exact paths and the oldest eligible attached PR thread", async () => {
  const { service, registry, identity, store, prKey, pr, attachment } = await autoFixFixture();
  const primary = { backend: "codex" as const, threadId: "primary" };
  const other = { backend: "codex" as const, threadId: "other" };
  const later = { ...identity, threadId: "later" };
  let project = "/one/api";
  const automation = getProjectForgeAutomationIndex();
  vi.spyOn(service as unknown as { workflowProject: () => string }, "workflowProject").mockImplementation(() => project);
  const original = service["workflows"];
  const workflows = new WorkflowService(registry, vi.fn(), () => false, String);
  service["workflows"] = workflows;
  onTestFinished(() => {
    automation.set("directory:/one/api", null);
    workflows.stop();
    service["workflows"] = original;
  });
  for (const actor of [primary, other]) {
    await store.setThreadAgent({ ...actor, agent: { name: "Reviewer" } });
    await store.setThreadExecutionMode({ ...actor, executionMode: "full-access" });
  }
  const copied = "custom-triage";
  await workflows.desktop({ actor: other, operation: "workflow_copy", args: {
    slug: "pr-ci-failure", version: 1, newSlug: copied, newId: copied,
  } });
  const bind = (actor: typeof primary, slug: string, event: string, scope: string, projects: string[]) =>
    workflows.desktop({ actor, operation: "workflow_setup", args: { action: "bind", revision: 0, slug, version: 1,
      binding: { kind: "forge", enabled: true, input: {}, event, scope, projects } } });
  await bind(primary, "pr-ci-failure", "ci-failure", "except", ["/excluded/api"]);
  await bind(other, copied, "ci-failure", "only", [project]);
  await bind(primary, "pr-review-screen", "pr-review", "all", []);
  await bind(other, "pr-merged-continuation", "pr-merged", "all", []);
  await store.setThreadPrAutoDispatchEnabled({ ...later, enabled: true });
  await store.syncThreadPrAutoDispatchCandidates({ ...later, prKeys: [prKey], now: Date.now() + 100 });
  service["setThreadPrAttachment"](buildThreadIdentityKey(later.backend, later.threadId), {
    backend: later.backend, primaryRepoKey: "github.com/fixture/project", prs: [pr],
  });
  const read = async () => {
    const result = await service.workflow({ operation: "workflow_forge_routing", args: { project } }) as ForgeRoutingSummary;
    return Object.fromEntries(result.routes.map(row => [row.event, row]));
  };
  // The Agent is in the authorization batch but has lost its primary PR
  // attachment. A stale election row must never make it the repair owner.
  await store.setThreadPrAutoDispatchEnabled({ ...other, enabled: true });
  await store.syncThreadPrAutoDispatchCandidates({ ...other, prKeys: [prKey], now: 1 });
  attachment.mockImplementation(async thread => thread.threadId !== other.threadId);
  const scan = vi.spyOn(workflows["store"].setup, "forgeSelection");
  const fileRead = vi.spyOn(workflows["store"], "read");
  const list = vi.spyOn(workflows["store"], "list");
  const threads = vi.spyOn(store, "readForgeThreads");
  const snapshot = await read();
  expect(scan).toHaveBeenCalledOnce();
  expect(threads).toHaveBeenCalledOnce();
  expect(list).not.toHaveBeenCalled();
  // Three active setups plus the copied graph. Built-ins are owner constants.
  expect(fileRead).toHaveBeenCalledTimes(4);
  expect(snapshot["ci-failure"]).toMatchObject({
    action: "workflow", overridesDefault: true, workflow: { actor: other, name: "Reviewer", slug: copied }, thread: identity,
  });
  expect(snapshot["pr-review"]).toMatchObject({ action: "workflow", workflow: { actor: primary } });
  expect(snapshot["pr-merged"]).toMatchObject({ action: "workflow", workflow: { actor: other } });
  expect(attachment).not.toHaveBeenCalled();
  service["prStatusRegistry"].set(prKey, { pr: { ...pr, mergeState: "conflicting" }, fetchedAt: 1 });
  expect((await read())["ci-failure"]).toMatchObject({ action: "thread", reason: expect.stringContaining("conflict") });
  service["prStatusRegistry"].set(prKey, { pr, fetchedAt: 2 });
  expect(service["forgeDelivery"](identity, pr, "ci-failure", async () => true)?.match)
    .toMatchObject({ actor: other, slug: copied });
  expect(await service["getPrAutoDispatchWinner"](pr, prKey)).toMatchObject(identity);
  await store.setThreadExecutionMode({ ...other, executionMode: "default" });
  const denied = (await read())["ci-failure"]!;
  expect(denied.action).toBe("unavailable");
  expect(denied.workflow).toBeUndefined();
  expect(denied.thread).toBeUndefined();
  await store.setThreadExecutionMode({ ...other, executionMode: "full-access" });
  automation.set("directory:" + project, { ...DEFAULT_PROJECT_FORGE_AUTOMATION, paused: true });
  expect(Object.values(await read()).map(row => row.action)).toEqual(["none", "none", "none", "none"]);
  automation.set("directory:" + project, { ...DEFAULT_PROJECT_FORGE_AUTOMATION, autoFixCiFailures: false });
  expect((await read())["ci-failure"]?.action).toBe("none");
  automation.set("directory:" + project, null);
  project = "/two/api";
  expect((await read())["ci-failure"]).toMatchObject({ action: "workflow", workflow: { actor: primary } });
  project = "/excluded/api";
  await store.setThreadPrAutoDispatchEnabled({ ...identity, enabled: false });
  expect((await read())["ci-failure"]).toMatchObject({ action: "thread", excluded: true, thread: later });
  expect(await service["getPrAutoDispatchWinner"](pr, prKey)).toMatchObject(later);
  service["prAutoDispatchBudgetPaused"] = true;
  expect((await read())["ci-failure"]).toMatchObject({ action: "none", reason: expect.stringContaining("budget") });
  service["prAutoDispatchBudgetPaused"] = false;
  service["prAutoDispatchAllowed"] = false;
  expect((await read())["ci-failure"]?.action).toBe("none");
  expect((await read())["pr-review"]?.action).toBe("workflow");
  service["backgroundPrPollingEnabled"] = false;
  expect((await read())["pr-merged"]?.action).toBe("none");
});

it.each([false, true])("previews the dispatch winner for simultaneous incidents and skips unreadable competitors (older conflict binding %s)", async bound => {
  const { service, registry, identity, store, prKey, pr } = await autoFixFixture();
  const project = "/new/api";
  const other = "/old/api";
  const newer = { ...identity, threadId: "newer" };
  const actor = { ...identity, threadId: "resolver" };
  const olderActor = { ...identity, threadId: "older-resolver" };
  const automation = getProjectForgeAutomationIndex();
  vi.spyOn(automation, "directoryKeyForThread").mockImplementation(({ threadId }) =>
    "directory:" + (threadId === identity.threadId ? other : project));
  automation.set("directory:" + other, { ...DEFAULT_PROJECT_FORGE_AUTOMATION, autoFixMergeConflicts: false });
  vi.spyOn(registry, "getCachedThreadSummary").mockImplementation(({ threadId }) => ({
    ...codexThread({ id: threadId }), projectKey: project, source: "codex",
  }));
  const original = service["workflows"];
  const workflows = new WorkflowService(registry, vi.fn(), () => false, String);
  service["workflows"] = workflows;
  onTestFinished(() => {
    automation.set("directory:" + other, null);
    workflows.stop();
    service["workflows"] = original;
  });
  const conflict: PrSummary = {
    ...pr, headRefName: "topic", baseRefName: "main", baseSha: "b".repeat(40), mergeState: "conflicting",
  };
  await store.setThreadPrAutoDispatchEnabled({ ...newer, enabled: true });
  await store.syncThreadPrAutoDispatchCandidates({ ...newer, prKeys: [prKey], now: Date.now() + 100 });
  service["setThreadPrAttachment"](buildThreadIdentityKey(newer.backend, newer.threadId), {
    backend: newer.backend, primaryRepoKey: "github.com/fixture/project", prs: [conflict],
  });
  service["prStatusRegistry"].set(prKey, { pr: conflict, fetchedAt: 1 });
  const bind = (agent: typeof actor, event: string, slug: string, projects: string[]) =>
    workflows.desktop({ actor: agent, operation: "workflow_setup", args: { action: "bind", revision: 0, slug, version: 1,
      binding: { kind: "forge", enabled: true, input: {}, event, scope: "only", projects } } });
  for (const agent of [actor, olderActor]) {
    await store.setThreadAgent({ ...agent, agent: { name: "Resolver" } });
    await store.setThreadExecutionMode({ ...agent, executionMode: "full-access" });
  }
  await bind(actor, "merge-conflict", conflictGraph.slug, bound ? [project, other] : [project]);
  await bind(actor, "pr-review", "pr-review-screen", [project]);
  await bind(olderActor, "pr-review", "pr-review-screen", [other]);
  const files = workflows["store"];
  const read = files.read.bind(files);
  const reads = vi.spyOn(files, "read");
  expect(workflows.matchForge("pr-review", other)?.actor).toEqual(olderActor);
  const damaged = reads.mock.calls[0]![0];
  reads.mockImplementation(key => {
    if (key === damaged) throw Error("private");
    return read(key);
  });
  const winner = await service["getPrAutoDispatchWinner"](conflict, prKey);
  expect(winner).toMatchObject(bound ? newer : identity);
  const observe = vi.spyOn(workflows, "observeFeedback").mockResolvedValue(undefined);
  service["observeWorkflowPr"](conflict, prKey, winner);
  expect(observe.mock.calls[0]?.[0].match.actor).toEqual(actor);
  reads.mockClear();
  const summary = await service.workflow({ operation: "workflow_forge_routing", args: { project, prKey } }) as ForgeRoutingSummary;
  const route = (event: string) => summary.routes.find(row => row.event === event);
  expect.soft(route("merge-conflict")).toMatchObject(winner?.threadId === newer.threadId
    ? { action: "workflow", thread: newer } : { action: "none" });
  expect.soft(route("pr-review")).toMatchObject({ action: "workflow", workflow: { actor } });
  // The selected project's two files are shared across the entire election.
  // Only the older winner needs a third read for its damaged observer.
  expect(reads).toHaveBeenCalledTimes(bound ? 2 : 3);
  expect(observe).toHaveBeenCalledOnce();
});

it("checks the exact conflict binding and push prerequisites without invoking the checker or taking a lease", async () => {
  const { service, registry, identity, store, prKey, pr } = await autoFixFixture();
  const project = "/project";
  const actor = { backend: "codex" as const, threadId: "resolver" };
  const target = { slug: conflictGraph.slug, version: conflictGraph.version };
  const original = service["workflows"];
  const workflows = new WorkflowService(registry, vi.fn(), () => false, String);
  service["workflows"] = workflows;
  onTestFinished(() => {
    workflows.stop();
    service["workflows"] = original;
  });
  vi.spyOn(service as unknown as { workflowProject: () => string }, "workflowProject").mockReturnValue(project);
  const cached = vi.spyOn(registry, "getCachedThreadSummary").mockImplementation(({ threadId }) => ({
    ...codexThread({ id: threadId }), projectKey: project, source: "codex",
  }));
  const run = vi.spyOn(workflows, "runConflict");
  await store.setThreadAgent({ ...actor, agent: { name: "Release" } });
  await store.setThreadExecutionMode({ ...actor, executionMode: "full-access" });
  await workflows.desktop({ actor, operation: "workflow_setup", args: {
    action: "bind", revision: 0, ...target, values: { requireDatabaseMigrationCheck: true },
    binding: { kind: "forge", event: "merge-conflict", scope: "all", projects: [], enabled: true, input: {} },
  } });
  const read = async () => {
    const answer = await service.workflow({ operation: "workflow_forge_routing", args: { project, prKey } }) as ForgeRoutingSummary;
    return answer.routes.find(row => row.event === "merge-conflict");
  };
  expect(await read()).toMatchObject({ action: "thread", thread: identity, reason: expect.stringMatching(/base tip/) });
  const conflict: PrSummary = {
    ...pr, headRefName: "topic", baseRefName: "main", baseSha: "b".repeat(40), mergeState: "conflicting",
  };
  service["prStatusRegistry"].set(prKey, { pr: conflict, fetchedAt: 1 });
  expect(service["mergeConflictWorkflowEnabled"](identity)).toBe(true);
  expect(await read()).toMatchObject({
    action: "workflow", workflow: { actor, ...target }, migration: { installed: false }, thread: identity,
  });
  expect(run).not.toHaveBeenCalled();
  expect(await store.getThreadPrAutoDispatchPending(identity)).toBeUndefined();
  expect(workflows["store"].prRuns(prKey)).toHaveLength(0);
  cached.mockImplementation(({ threadId }) => threadId === actor.threadId ? undefined : {
    ...codexThread({ id: threadId }), projectKey: project, source: "codex",
  });
  expect.soft(await read()).toMatchObject({ action: "unavailable" });
  cached.mockImplementation(({ threadId }) => ({
    ...codexThread({ id: threadId }), projectKey: threadId === actor.threadId ? "/other" : project, source: "codex",
  }));
  expect(await read()).toMatchObject({ action: "thread", reason: expect.stringMatching(/needs access/) });
  service["ownerNavigationActive"] = true;
  service["ownerNavigationDemandReady"] = false;
  const empty = async () => await service.workflow({
    operation: "workflow_forge_routing", args: { project: "/empty" },
  }) as ForgeRoutingSummary;
  expect.soft((await empty()).routes.map(row => row.action)).toEqual(Array(4).fill("unavailable"));
  service["ownerNavigationDemandReady"] = true;
  expect((await empty()).routes.map(row => row.action)).toEqual(Array(4).fill("none"));
  const damaged = vi.spyOn(workflows["store"], "read").mockImplementationOnce(() => { throw Error("private"); });
  expect(await read()).toMatchObject({ action: "unavailable" });
  damaged.mockRestore();
});

it("imports legacy limits once but never lets TOML override exclusion, pause or reset", async () => {
  const { service, identity, registry, prKey } = await autoFixFixture();
  const legacy = parseDesktopSettingsToml(`[git.merge_conflict_workflow]
enabled = true
verification_policy = "always"
[git.merge_conflict_workflow.thresholds]
low_risk_max_files = 7
max_cost_usd = 2
high_risk_path_patterns = ["db/**", "schema/**"]
[git.merge_conflict_workflow.model_plan]
classifier = "none"
`, "config.toml").git!.mergeConflictWorkflow!;
  expect(legacy.enabled).toBe(true);
  vi.spyOn(settings, "getDesktopConfigStore").mockReturnValue({
    read: () => ({ mergeConflictWorkflow: legacy }),
  } as unknown as ReturnType<typeof settings.getDesktopConfigStore>);
  vi.spyOn(settings, "getDesktopSettingsService").mockReturnValue({
    resolveMergeConflictWorkflow: () => legacy,
  } as unknown as ReturnType<typeof settings.getDesktopSettingsService>);
  const { dbPath, tempDir } = createTempStateDb("legacy-forge-");
  const db = StateDb.open(dbPath);
  const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), [conflictGraph]);
  const workflows = new WorkflowService(registry, vi.fn(), () => false, String, store, {} as ScriptService);
  const run = vi.spyOn(workflows, "runConflict").mockResolvedValue(null);
  vi.spyOn(registry, "resolveAgentCallerExecutionMode").mockResolvedValue("full-access");
  vi.spyOn(registry, "getThreadAgentMetadata").mockResolvedValue({ name: "Test", instructionLineCount: 0, instructionsTooLong: false, updatedAt: 1 });
  const prior = service["workflows"];
  service["workflows"] = workflows;
  const project = vi.spyOn(service as unknown as { workflowProject: () => string }, "workflowProject").mockReturnValue("/repo");
  const enabled = () => service["mergeConflictWorkflowEnabled"](identity);
  const setup = (action: string, revision: number, binding?: object, legacyRevision?: string) => workflows.desktop({
    operation: "workflow_setup", actor: identity, args: { action, revision, version: 1, slug: conflictGraph.slug, binding,
      ...(legacyRevision && { legacyRevision }) },
  });
  const binding = { kind: "forge", event: "merge-conflict", scope: "except", projects: ["/excluded"], enabled: true, input: {} };
  try {
    workflows.start({ available: () => true, changed: () => {}, legacyConflict: () => legacy });
    expect.soft(enabled()).toBe(false);
    const summary = () => service.workflow({ operation: "workflow_forge_routing", args: { project: "/repo" } });
    await expect(summary()).resolves.toMatchObject({ legacy: legacy.workflowSlug,
      routes: expect.arrayContaining([expect.objectContaining({ event: "merge-conflict", action: "thread" })]) });
    await expect(setup("read", 0)).resolves.toMatchObject({
      revision: 0, effective: { lowRiskMaxFiles: 7, highRiskPathPatterns: "db/**\nschema/**", verificationPolicy: "always",
        maxCostUsd: 2, classifier: "none" },
    });
    const preview = await setup("preview", 0, binding) as { legacy?: { revision: string } };
    legacy.verificationPolicy = "never";
    await expect(setup("bind", 0, binding, preview.legacy?.revision)).rejects.toThrow(/Git Settings changed/);
    expect(enabled()).toBe(false);
    legacy.verificationPolicy = "always";
    await setup("bind", 0, binding, preview.legacy?.revision);
    legacy.thresholds.maxCostUsd = 10;
    await expect(setup("read", 1)).resolves.toMatchObject({ effective: { maxCostUsd: 2 } });
    expect(enabled()).toBe(true);
    project.mockReturnValue("/excluded");
    expect(enabled()).toBe(false);
    project.mockReturnValue("/repo");
    await setup("bind", 1, { ...binding, enabled: false });
    expect(enabled()).toBe(false);
    await expect(summary()).resolves.toMatchObject({
      routes: expect.arrayContaining([expect.objectContaining({ event: "merge-conflict", action: "thread" })]),
    });
    await expect(service["runMergeConflictWorkflow"]({ ...identity, prKey, prNumber: 42, branch: "topic", cwd: "/repo",
      headSha: "a".repeat(40), baseSha: "b".repeat(40), baseRefName: "main", isIdle: () => true, canAdmit: async () => true,
    })).rejects.toThrow(/binding changed/);
    expect(run).not.toHaveBeenCalled();
    await setup("reset", 2);
    expect(enabled()).toBe(false);
    await expect(setup("read", 3)).resolves.toMatchObject({ values: {} });
  } finally {
    service["workflows"] = prior;
    workflows.stop();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it.each(["observe", "paused", "excluded", "busy"])("distinguishes a PR Late policy hold from a busy owner (%s)", async kind => {
  const { service, pr, identity, coordinator, store } = await autoFixFixture();
  const project = "directory:/project";
  const automation = {
    mode: kind === "observe" ? "observe" : "live", paused: kind === "paused",
    excludedThreadRefs: kind === "excluded" ? [buildThreadUrl(identity)] : [], repairAuthority: "auto_push",
  };
  const assignment = { workflowId: "pr-late", automation };
  vi.spyOn(settings, "getExistingDesktopConfigStore").mockReturnValue({
    read: () => ({ workflowLibrary: { assignments: { [project]: assignment } } }),
  } as unknown as ReturnType<typeof settings.getDesktopConfigStore>);
  service["threadForgeDirectoryKey"] = () => project;
  const handle = vi.fn(async () => undefined);
  service["launchRecovery"] = { receipt: vi.fn(), observe: vi.fn(), handle, resumable: vi.fn() };
  const route = service["recoveryRoute"](identity, pr)!;
  const result = await route(async () => true, async () => true);
  if (kind === "busy") expect(result).toBeUndefined();
  else {
    expect(result).toMatch(/held/i);
    expect(coordinator["options"].handsOff?.(identity, pr)).toBe(result);
    await service["handlePrAutoDispatchSnapshots"]([pr], Date.now());
    expect(await store.getThreadPrAutoDispatchPending(identity)).toBeUndefined();
  }
  expect(handle).toHaveBeenCalledTimes(kind === "busy" ? 1 : 0);
});

it("schedules a PR held by the daily limit only once its wait is over", async () => {
  const { service, pr, identity, store } = await autoFixFixture();
  const project = "directory:/project";
  service["recoveryProject"] = () => project;
  service["recoveryHold"] = () => undefined;
  const wait = { claimId: "one", projectKey: project, threadRef: buildThreadUrl(identity), phase: "held", wait: { costs: "old" } } as RecoveryRecord;
  let over = false;
  const resumable = vi.fn(async () => over);
  service["launchRecovery"] = { receipt: () => wait, observe: vi.fn(async () => wait), handle: async () => wait, resumable };
  await expect(service["recoveryRoute"](identity, pr)!(async () => true, async () => true)).resolves.toEqual({ waiting: expect.stringContaining("daily limit") });
  await service["handlePrAutoDispatchSnapshots"]([pr], Date.now());
  expect(await store.getThreadPrAutoDispatchPending(identity)).toBeUndefined();
  over = true;
  await service["handlePrAutoDispatchSnapshots"]([pr], Date.now(), true);
  expect(resumable).toHaveBeenLastCalledWith(expect.objectContaining({ projectKey: project, threadRef: wait.threadRef }), true);
  expect((await store.getThreadPrAutoDispatchPending(identity))?.pending.headSha).toBe(pr.headSha);
});

it("a skipped PR Late attachment cannot veto an ordinary elected winner", async () => {
  const { service, pr, identity } = await autoFixFixture();
  service["primaryPrThreadsByKey"].set(buildThreadIdentityKey("codex", "skipped"), [buildPullRequestStatusKey(pr)]);
  service["recoveryProject"] = owner => owner.threadId === "skipped" ? "directory:/skipped" : undefined;
  expect(service["recoveryRoute"](identity, pr)).toBeUndefined();
});

it.each(["closed", "disabled", "no winner", "missing owner"])("keeps failure watches when recovery cannot cover them (%s)", async kind => {
  const { service, pr } = await autoFixFixture();
  service["recoveryProject"] = () => "directory:/project";
  if (kind === "closed") pr.lifecycleState = "closed";
  if (kind === "disabled") service["prAutoDispatchAllowed"] = false;
  if (kind === "no winner") service["getPrAutoDispatchWinner"] = async () => undefined;
  const watch = vi.spyOn(service["getPrStatusWatchCoordinator"](), "handleStatusSnapshot").mockResolvedValue(0);
  await service["handlePrAutoDispatchSnapshots"]([pr], Date.now());
  expect(watch.mock.calls[0]?.[2]?.size).toBe(0);
});
