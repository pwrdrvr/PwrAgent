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
import { WorkflowService } from "../workflows/workflow-service";
import type { ForgeDelivery } from "../workflows/forge-delivery";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  disposeDesktopBackendRegistry,
  initializeDesktopBackendRegistry,
} from "../app-server/backend-registry";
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
  try {
    await workflows.desktop({ actor: agent, operation: "workflow_setup", args: {
      slug, action: "bind", version: 1, revision: 0,
      binding: { kind: "forge", event: "ci-failure", scope: "only", projects: [project], enabled, input: {} },
    } });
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
