import { getRuntimeFederationLeaseCoordinator } from "../runtime-federation-lease";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getRuntimeMessagingLeaseCoordinator } from "../runtime-messaging-lease";
import { getDesktopConfigStore } from "../settings/config-store/desktop-config-store-singleton";
import { getDesktopAutomationService, getDesktopAutomationStore } from "../automations/desktop-automation-service";
import { getScheduledThreadActionService } from "../scheduled-actions/scheduled-thread-action-service";
import { getMcpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import { afterAll, expect, expectTypeOf, it, vi } from "vitest";
import type { ResearchPorts } from "@pwragent/owner-core/research-service";
import type { NavigationDirectorySummary, NavigationQueryPage, NavigationQueryRequest, NavigationSelectedDetailResponse, NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { AppServerNotification } from "@pwragent/shared/contracts/normalized-app-server";
import * as navigationQuerySource from "../app-server/navigation-query-source";
import * as researchRuntime from "../research/research-runtime";
import type { RegistryContext } from "../app-server/registry-context";
import { getOwnerHostServices } from "../owner-host";
import { NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL } from "../../shared/ipc";
import { startOwnerServices, disposeOwnerServices, disposeOwnerServicesSync, prepareOwnerShutdown } from "../owner-services";
import { getDesktopBackendRegistry, getExistingDesktopBackendRegistry } from "../app-server/backend-registry";
import { getDesktopAppServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { OperatorRequestOwner } from "../app-server/thread-dependency-operator-request-owner";
import { getDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";
import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import { getDesktopFederationRuntime } from "../federation/federation-runtime";
import { FederationRouter } from "../federation/federation-router";
import { FEDERATION_OPERATOR_QUESTION_CAPABILITIES, FEDERATION_OPERATOR_QUESTION_METHODS,
  registerFederationOperatorQuestionHandlers } from "../federation/federation-operator-questions";
import { FEDERATION_THREAD_TODO_CAPABILITIES, FEDERATION_THREAD_TODO_METHODS,
  registerFederationThreadTodoHandlers } from "../federation/federation-thread-todos";
import { localThreadTodoOperations } from "../thread-todos/thread-todo-operations";
import { getThreadTodoFeed, getThreadTodoService } from "../thread-todos/thread-todo-runtime";
import { localOperatorQuestionOperations } from "../operator-requests/operator-request-runtime";
import { createOperatorRequestStorage } from "../storage/desktop-operator-request-storage";
import { getDesktopMessagingRuntime } from "../messaging/messaging-runtime";
import { getRuntimeLeaseManager } from "../runtime-lease-manager";
import { disposeAppState } from "../storage/desktop-state-lifecycle";

let researchPorts: ResearchPorts;
it("returns the root's instances through every owner getter", async () => {
  const initialize = researchRuntime.initializeResearchRuntime;
  const capture = vi.spyOn(researchRuntime, "initializeResearchRuntime").mockImplementation((ports) => {
    researchPorts = ports;
    return initialize(ports);
  });
  const services = await startOwnerServices(getOwnerHostServices(), { bootMode: "bootstrap", startedAt: 0 }).finally(() => capture.mockRestore());
  expect(getDesktopBackendRegistry()).toBe(services.registry);
  expect(getDesktopAppServerService()).toBe(services.service);
  expect(getDesktopSettingsService()).toBe(services.settings);
  expect(getDesktopFederationRuntime()).toBe(services.federationRuntime);
  expect(getDesktopMessagingRuntime()).toBe(services.messagingRuntime);
  expect(getRuntimeLeaseManager()).toBe(services.leaseManager);
  expect(getDesktopConfigStore()).toBe(services.config);
  expect(getRuntimeFederationLeaseCoordinator()).toBe(services.federationLease);
  expect(getRuntimeMessagingLeaseCoordinator()).toBe(services.messagingLease);
  expect(getMcpConnectionGatewayService()).toBe(services.mcpGateway);
  expect(getScheduledThreadActionService()).toBe(services.scheduledActions);
  expect(getDesktopAutomationService()).toBe(services.automations);
  const context = services.registry.context;
  expect(context.lifecycle.closed).toBe(false);
  expect(context.providers.codex).toBeDefined();
  expect(context.providers.claude).toBeDefined();
  expect(context.providers.acp).toBeDefined();
  expectTypeOf<RegistryContext["stores"]["usage"]>().not.toHaveProperty("setThreadExecutionMode");
  expectTypeOf<RegistryContext["stores"]["threads"]>().not.toHaveProperty("upsertThreadUsageLines");
  expectTypeOf<RegistryContext["stores"]["workspaces"]>().not.toHaveProperty("getThreadOverlayState");
  for (const port of Object.values(context.stores)) {
    expect(port).not.toHaveProperty("setThreadExecutionMode");
  }
  expect(() => startOwnerServices(getOwnerHostServices(), { bootMode: "bootstrap", startedAt: 1 })).toThrow(/already/);
});

it.each(["auto-fix", "auto-fix preference", "ci-watch"] as const)("shares pending collection work according to the %s publication's row impact", async (publication) => {
  const service = getDesktopAppServerService();
  const publisher = service as unknown as {
    publishPrAutoFixStatesChanged(changed: readonly string[]): Promise<void>;
    publishPrWatchesUpdated(threads: Array<{ backend: "codex"; threadId: string }>): Promise<void>;
  };
  const ref = { backend: "codex", threadId: "pr-notice-fence" } as const;
  const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" } };
  const page: NavigationQueryPage = {
    protocol: 2, queryKey: "fixture", generation: "fixture", ownerEpoch: "fixture", countsRevision: "fixture",
    coverage: { state: "complete" }, counts: { total: 0, active: 0, unread: 0, review: 0 }, entries: [], complete: true,
  };
  const detail: NavigationSelectedDetailResponse = { protocol: 2, ref, readiness: "ready", identity: "present", revision: "fixture" };
  const hold = Promise.withResolvers<void>();
  const loadPage = vi.fn(async () => { await hold.promise; return page; });
  const loadDetail = vi.fn(async () => { await hold.promise; return detail; });
  const pool = getDesktopNavigationQueryPool();
  const readPage = (client: string) => pool.read({ request, consumerId: `watch-page:${client}`, load: loadPage });
  const readDetail = (client: string) => pool.readExact({ kind: "detail", consumerId: `watch-detail:${client}`,
    ref, identity: ref.threadId, operation: "configuration", load: loadDetail });
  const early = [readPage("early"), readDetail("early")];
  const reads = [...early];
  try {
    if (publication === "auto-fix") await publisher.publishPrAutoFixStatesChanged([buildThreadIdentityKey(ref.backend, ref.threadId)]);
    else if (publication === "auto-fix preference") {
      // The registry has already emitted the preference change before this
      // completion path runs. Only the exact Auto-fix details are now stale.
      await service.handleThreadPrAutoDispatchPreferences([{ ...ref, enabled: false, previouslyEnabled: true }]);
    } else await publisher.publishPrWatchesUpdated([ref]);
    reads.push(readPage("late"), readDetail("late"));
    hold.resolve();
    await Promise.all(reads);
    // Exact selected-thread readers need a fresh projection for each notice.
    // Only a CI-watch change can supersede an in-flight collection page.
    expect(loadDetail).toHaveBeenCalledTimes(2);
    expect(loadPage).toHaveBeenCalledTimes(publication === "ci-watch" ? 2 : 1);
  } finally {
    hold.resolve();
    await Promise.allSettled(reads);
    for (const client of ["early", "late"]) {
      pool.release(`watch-page:${client}`);
      pool.release(`watch-detail:${client}`);
    }
  }
});

it("evaluates a stack child once per poll even when the same poll observes its merged parent", async () => {
  const service = getDesktopAppServerService() as unknown as {
    backgroundPrPollingEnabled: boolean;
    advanceObservedStacks(prs: readonly PrSummary[]): Promise<void>;
    applyPolledPrStatuses(prs: PrSummary[], fetchedAt: number): Promise<string[]>;
    getThreadDependencyCoordinator(): { handlePrEvent(): Promise<void> };
    handlePrAutoDispatchSnapshots(prs: PrSummary[], observedAt: number): Promise<void>;
    rememberPrStatuses(prs: PrSummary[], fetchedAt: number, source: string): { changed: PrSummary[] };
    seedPrStatusRegistryFromThreads(threads: NavigationThreadSummary[]): void;
    setThreadPrAttachment(key: string, attachment: { backend: "claude"; primaryRepoKey: string; prs: PrSummary[] } | undefined): void;
  };
  const now = Date.now();
  const pr = (number: number, headRefName: string, baseRefName: string): PrSummary => ({
    number, provider: "github.com", org: "fixture", repo: "stack-poll",
    url: `https://github.com/fixture/stack-poll/pull/${number}`,
    lifecycleState: "open", state: "passing", headRefName, baseRefName,
    headSha: "a".repeat(40), createdAt: now - 10_000,
  });
  const lower = pr(1, "lower", "main");
  const upper = pr(2, "upper", "lower");
  const merged: PrSummary = { ...lower, lifecycleState: "merged", mergedAt: now - 1_000 };
  const key = buildThreadIdentityKey("claude", "stack-poll-child");
  const passedLayers: number[][] = [];
  const advance = vi.spyOn(service, "advanceObservedStacks").mockImplementation(async (prs) => {
    passedLayers.push(prs.filter((entry) => entry.lifecycleState === "open").map((entry) => entry.number));
  });
  const previousPolling = service.backgroundPrPollingEnabled;
  try {
    service.backgroundPrPollingEnabled = true;
    service.setThreadPrAttachment(key, { backend: "claude", primaryRepoKey: "github.com/fixture/stack-poll", prs: [upper] });
    service.seedPrStatusRegistryFromThreads([{
      id: "stack-poll-child", source: "claude", title: "Child", titleSource: "explicit",
      inbox: { inInbox: false }, linkedDirectories: [], prs: [lower, upper],
    }]);
    const dependencies = service.getThreadDependencyCoordinator();

    // The poll and its status notifications are the same forge observation.
    await service.applyPolledPrStatuses([merged, upper], now);
    await dependencies.handlePrEvent();
    expect(passedLayers).toEqual([[2]]);

    // A later parent-only observation can retry with the registered child.
    await service.applyPolledPrStatuses([merged], now + 31_000);
    await dependencies.handlePrEvent();
    expect(passedLayers).toEqual([[2], [2]]);

    const laterParent = pr(3, "second-parent", "main");
    const laterChild = pr(4, "second-child", "second-parent");
    const laterMerge: PrSummary = { ...laterParent, lifecycleState: "merged", mergedAt: now + 40_000 };
    service.setThreadPrAttachment(key, { backend: "claude", primaryRepoKey: "github.com/fixture/stack-poll", prs: [laterChild] });
    service.rememberPrStatuses([laterParent, laterChild], now + 40_000, "fixture");
    const watching = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const dispatch = vi.spyOn(service, "handlePrAutoDispatchSnapshots").mockImplementationOnce(async () => {
      watching.resolve();
      await resume.promise;
    });
    const poll = service.applyPolledPrStatuses([laterMerge], now + 41_000);
    try {
      await watching.promise;
      // Refreshing the same status can advance its timestamp without emitting
      // a new transition. The in-flight poll still owns the merge signal.
      expect(service.rememberPrStatuses([laterMerge], now + 42_000, "selected-lookup").changed).toEqual([]);
    } finally {
      resume.resolve();
      await poll;
      dispatch.mockRestore();
    }
    await dependencies.handlePrEvent();
    expect(passedLayers).toEqual([[2], [2], [4]]);
  } finally {
    service.backgroundPrPollingEnabled = previousPolling;
    service.setThreadPrAttachment(key, undefined);
    advance.mockRestore();
  }
});

it("updates the Development Working Updates default without refreshing the messaging lease", async () => {
  const refresh = vi.spyOn(getRuntimeMessagingLeaseCoordinator(), "applyLatestConfig");
  try {
    const settings = getDesktopSettingsService();
    expect(await settings.setDevelopmentWorkingUpdatesDefault("show_none")).toMatchObject({ value: "show_none", changed: true });
    expect(refresh).not.toHaveBeenCalled();
  } finally {
    refresh.mockRestore();
  }
});

// The federation handlers are available as soon as the owner starts, including
// on the Outpost, so their results must agree with the newly opened store.
it.each([
  [FEDERATION_OPERATOR_QUESTION_METHODS.list, {}, { serverRequests: [], questions: [], seenKeys: [] }],
  [FEDERATION_OPERATOR_QUESTION_METHODS.listPending, { backend: "claude", threadId: "thread" }, []],
  [FEDERATION_OPERATOR_QUESTION_METHODS.listDismissed, { backend: "claude", threadId: "thread" }, []],
  [FEDERATION_THREAD_TODO_METHODS.snapshotFeed, {}, { epoch: expect.any(String), revision: 0, todos: [] }],
])("serves %s after owner startup without registering Electron IPC", async (method, params, result) => {
  const router = new FederationRouter({
    localInstanceId: "owner",
    methodCapabilities: { ...FEDERATION_OPERATOR_QUESTION_CAPABILITIES, ...FEDERATION_THREAD_TODO_CAPABILITIES },
  });
  registerFederationOperatorQuestionHandlers(router);
  registerFederationThreadTodoHandlers(router, localThreadTodoOperations);
  router.registerConnection({ peerId: "viewer", capabilities: ["thread_detail", "pending_request_control"], sendEnvelope: () => {} });
  const routed = await router.routeEnvelope({ sourcePeerId: "viewer", envelope: {
    id: "request", protocolVersion: 1, createdAt: Date.now(), kind: "request",
    sourceInstanceId: "viewer", targetInstanceId: "owner", method, params,
  } });
  expect(routed, JSON.stringify(routed)).toMatchObject({ status: "handled", response: { result } });
});

it("publishes queue changes and feed revisions to federation without an IPC subscriber", async () => {
  const runtime = getDesktopFederationRuntime();
  const publishRequests = vi.spyOn(runtime, "publishOperatorRequestsChanged");
  const publishQuestions = vi.spyOn(runtime, "publishOperatorQuestionsChanged");
  const publishTodos = vi.spyOn(runtime, "publishThreadTodosChanged");
  const publishDelta = vi.spyOn(runtime, "publishThreadTodoDelta");
  const listThreads = vi.spyOn(getDesktopBackendRegistry(), "listThreads").mockResolvedValue([]);
  try {
    const thread = { backend: "claude", threadId: "queue-owner-thread" } as const;
    const question = { ...thread, messageId: "question" };
    createOperatorRequestStorage().insertQuestion({
      ...question, questions: [{ title: "Which environment?", options: null }], now: Date.now(),
    });
    expect(localOperatorQuestionOperations.list(thread).questions).toMatchObject([question]);
    localOperatorQuestionOperations.dismiss(question);
    expect(localOperatorQuestionOperations.listDismissed(thread)).toEqual(["question"]);
    expect(publishRequests).toHaveBeenCalledExactlyOnceWith({ ...thread, reason: "questions" });
    expect(publishQuestions).toHaveBeenCalledExactlyOnceWith(thread);

    getThreadTodoService().add({ ...thread, input: { title: "Review deployment" } });
    expect(publishTodos).toHaveBeenCalledWith(
      expect.objectContaining(thread),
      expect.objectContaining({ skipNativeInvalidation: true, feedEpoch: expect.any(String), feedRevision: expect.any(Number) }),
    );
    const feed = getThreadTodoFeed();
    await feed.idle();
    const before = await feed.snapshot();
    feed.mergeMethodsChanged();
    expect(publishDelta).toHaveBeenCalledExactlyOnceWith({
      epoch: before.epoch, revision: before.revision + 1, mergeMethods: before.mergeMethods,
    });
  } finally {
    publishRequests.mockRestore();
    publishQuestions.mockRestore();
    publishTodos.mockRestore();
    publishDelta.mockRestore();
    listThreads.mockRestore();
  }
});

it("lists every local project for a card, past one navigation page", async () => {
  const directories: NavigationDirectorySummary[] = Array.from({ length: 150 }, (_, index) => ({
    key: `directory:${index}`, kind: "directory", label: `Project ${index}`, path: `/project/${index}`,
    threadKeys: [], needsAttentionCount: 0,
  }));
  const loadIndex = vi.spyOn(navigationQuerySource, "loadLocalNavigationQueryIndex")
    .mockResolvedValue({ directories, threads: [] });
  try {
    const { projects } = await localThreadTodoOperations.listProjects();
    expect(projects).toHaveLength(150);
    expect(projects).toContainEqual({ key: "directory:149", label: "Project 149", path: "/project/149" });
  } finally {
    loadIndex.mockRestore();
  }
});

it.each(["Lost response after admission", "Transport closed during start"])("does not certify non-admission from a caught start error: %s", async (message) => {
  const workspace = { mode: "none", git: { kind: "none", worktreeCreationAvailable: false, unavailableReason: "Scratch worker" } } as const;
  const handoff = vi.spyOn(getDesktopBackendRegistry(), "handoffResearchWorker").mockResolvedValue({ ok: true, data: {
    backend: "codex", threadId: "possibly-admitted", turnStartFailure: { message, phase: "turn" },
    threadUrl: "pwragent://thread/possibly-admitted?backend=codex", threadLink: "[Worker](pwragent://thread/possibly-admitted?backend=codex)",
    seedMode: "clean", groupingMode: "subthread", inheritedSettings: { backend: "codex" }, workspace,
    origin: { sourceBackend: "codex", sourceThreadId: "parent", seedMode: "clean", groupingMode: "subthread", createdAt: 1000, workspace },
    messagingAttachment: { requested: false, outcome: "not_requested" },
  } });
  try {
    await expect(researchPorts.spawn({ backend: "codex", threadId: "parent", kind: "agent", turnId: "turn", callId: "call" }, "Task", "Title", "none", () => {})).rejects.toThrow(message);
  } finally { handoff.mockRestore(); }
});

it("a live Experimental settings transition disables admissions and stops owned research", async () => {
  const stop = vi.spyOn(researchRuntime.getResearchService(), "stopOwnedRuns").mockResolvedValue();
  try {
    expect(researchPorts.enabled?.()).toBe(false);
    await getDesktopSettingsService().writeConfigPatchTargeted({ experimental: { researchEnabled: true } });
    expect(researchPorts.enabled?.()).toBe(true);
    await getDesktopSettingsService().writeConfigPatchTargeted({ experimental: { researchEnabled: false } });
    expect(researchPorts.enabled?.()).toBe(false);
    await vi.waitFor(() => expect(stop).toHaveBeenCalledExactlyOnceWith("Research runs were disabled in Experimental settings"));
  } finally { stop.mockRestore(); }
});

it("waits for pending onboarding project seeding before serving local navigation reads", async () => {
  const service = getDesktopAppServerService() as unknown as {
    setOnboardingProjectSeedPromise(promise: Promise<unknown>): void;
    getNavigationQueryPage(request: { lens: "projects"; limit: number }): Promise<unknown>;
    readNavigationQueryPageOnce(request: { lens: "projects"; limit: number }): Promise<unknown>;
    getNavigationSnapshot(): Promise<unknown>;
    readNavigationSnapshot(): Promise<unknown>;
  };
  const order: string[] = [];
  const seed = Promise.withResolvers<void>();
  const readPageSpy = vi.spyOn(service, "readNavigationQueryPageOnce").mockImplementation(async () => {
    order.push("read-page");
    return {
      lens: "projects",
      rows: [],
      counts: { total: 0, unread: 0, review: 0, pinned: 0, active: 0, activeRemote: 0 },
      hasMore: false,
      launchpadDefaults: { backend: "codex", executionMode: "default" },
      fetchedAt: Date.now(),
    };
  });
  const readSnapshotSpy = vi.spyOn(service, "readNavigationSnapshot").mockImplementation(async () => {
    order.push("read-snapshot");
    return {
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [],
      launchpadDefaults: { backend: "codex", executionMode: "default" },
    };
  });

  try {
    service.setOnboardingProjectSeedPromise(seed.promise.then(() => {
      order.push("seed-complete");
    }));
    const pagePromise = service.getNavigationQueryPage({ lens: "projects", limit: 20 });
    const snapshotPromise = service.getNavigationSnapshot();
    await Promise.resolve();
    expect(order).toEqual([]);

    seed.resolve();
    await Promise.all([pagePromise, snapshotPromise]);
    expect(order[0]).toBe("seed-complete");
    expect(order).toContain("read-page");
    expect(order).toContain("read-snapshot");
  } finally {
    seed.resolve();
    readPageSpy.mockRestore();
    readSnapshotSpy.mockRestore();
  }
});

it("honors rpcOptions.signal abort while waiting for pending onboarding project seeding", async () => {
  const service = getDesktopAppServerService() as unknown as {
    setOnboardingProjectSeedPromise(promise: Promise<unknown>): void;
    readNavigationQueryPage(
      request: { lens: "projects"; limit: number },
      rpcOptions?: { deadlineAt: number; signal: AbortSignal },
    ): Promise<unknown>;
    readNavigationQueryPageOnce(request: { lens: "projects"; limit: number }): Promise<unknown>;
  };
  const seed = Promise.withResolvers<void>();
  const readPageSpy = vi.spyOn(service, "readNavigationQueryPageOnce").mockResolvedValue({
    lens: "projects",
    rows: [],
    counts: { total: 0, unread: 0, review: 0, pinned: 0, active: 0, activeRemote: 0 },
    hasMore: false,
    launchpadDefaults: { backend: "codex", executionMode: "default" },
    fetchedAt: Date.now(),
  });
  const controller = new AbortController();
  try {
    service.setOnboardingProjectSeedPromise(seed.promise);
    const pending = service.readNavigationQueryPage(
      { lens: "projects", limit: 20 },
      { deadlineAt: Date.now() + 5_000, signal: controller.signal },
    );
    controller.abort(new Error("navigation query cancelled"));
    const outcome = await Promise.race([
      pending.then(() => "resolved", (error) => `rejected:${String(error)}`),
      new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 50)),
    ]);
    expect(outcome).toContain("rejected:");
    expect(readPageSpy).not.toHaveBeenCalled();
  } finally {
    seed.resolve();
    readPageSpy.mockRestore();
  }
});

it("keeps onboarding batch directory registration O(1) in launchpad list reads and mention-source broadcasts", async () => {
  const service = getDesktopAppServerService() as unknown as {
    getOverlayStore(): { listDirectoryLaunchpads(): Promise<Array<{ directoryKey: string; directoryKind: string; registeredAt?: number }>> };
    ensureDirectoryLaunchpad(req: { directoryKey: string; directoryLabel: string; directoryPath?: string; registeredAt?: number }): Promise<{
      launchpad: { directoryKey: string; directoryKind: "directory"; directoryLabel: string; directoryPath?: string; registeredAt?: number };
      defaults: { backend: "codex"; executionMode: "default" };
    }>;
    registerDirectoryFromDisk(req: { path: string; registeredAt?: number }): Promise<{ ok: boolean }>;
    withDirectoryRegistrationBatch?: <T>(
      run: (register: (req: { path: string; registeredAt?: number }) => Promise<{ ok: boolean }>) => Promise<T>,
    ) => Promise<T>;
  };

  async function measure(count: number, mode: "serial" | "concurrent" = "serial") {
    const root = await mkdtemp(path.join(os.tmpdir(), `pwragent-seed-scale-${count}-`));
    const folders: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const folder = path.join(root, `repo-${index}`);
      await mkdir(folder, { recursive: true });
      folders.push(folder);
    }
    const stored: Array<{ directoryKey: string; directoryKind: "directory"; registeredAt?: number }> = [];
    let listCalls = 0;
    let totalRowsScanned = 0;
    let mentionBroadcasts = 0;
    const listSpy = vi.spyOn(service.getOverlayStore(), "listDirectoryLaunchpads").mockImplementation(async () => {
      listCalls += 1;
      totalRowsScanned += stored.length;
      return stored.map((row) => ({ ...row })) as never;
    });
    const ensureSpy = vi.spyOn(service, "ensureDirectoryLaunchpad").mockImplementation(async (req) => {
      stored.push({
        directoryKey: req.directoryKey,
        directoryKind: "directory",
        registeredAt: req.registeredAt,
      });
      return {
        launchpad: {
          directoryKey: req.directoryKey,
          directoryKind: "directory",
          directoryLabel: req.directoryLabel,
          directoryPath: req.directoryPath,
          registeredAt: req.registeredAt,
        },
        defaults: { backend: "codex", executionMode: "default" },
      };
    });
    const subscribersSpy = vi.spyOn(getOwnerHostServices().renderer, "subscribers").mockImplementation((channel) =>
      channel === NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL
        ? [{
            isDestroyed: () => false,
            send: (sentChannel: string) => {
              if (sentChannel === NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL) {
                mentionBroadcasts += 1;
              }
            },
          }]
        : [],
    );
    try {
      const runBatch = service.withDirectoryRegistrationBatch
        ? (fn: (reg: (req: { path: string; registeredAt?: number }) => Promise<{ ok: boolean }>) => Promise<void>) =>
            service.withDirectoryRegistrationBatch!(fn)
        : (fn: (reg: (req: { path: string; registeredAt?: number }) => Promise<{ ok: boolean }>) => Promise<void>) =>
            fn((req) => service.registerDirectoryFromDisk(req));
      await runBatch(async (register) => {
        if (mode === "concurrent") {
          const outcomes = await Promise.all(
            folders.map((folder, index) => register({ path: folder, registeredAt: 100_000 - index })),
          );
          expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
        } else {
          for (let index = 0; index < folders.length; index += 1) {
            const outcome = await register({ path: folders[index]!, registeredAt: 100_000 - index });
            expect(outcome.ok).toBe(true);
          }
        }
      });
      return { count, listCalls, totalRowsScanned, mentionBroadcasts };
    } finally {
      subscribersSpy.mockRestore();
      listSpy.mockRestore();
      ensureSpy.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  }

  const small = await measure(10);
  const medium = await measure(20);
  const large = await measure(40);
  const concurrent = await measure(10, "concurrent");
  // Deterministic scaling bound: at most 1 full launchpad listing and exactly 1
  // mention-sources broadcast per batch regardless of folder count or concurrency.
  expect({ small, medium, large, concurrent }).toEqual({
    small: { count: 10, listCalls: expect.any(Number), totalRowsScanned: 0, mentionBroadcasts: 1 },
    medium: { count: 20, listCalls: expect.any(Number), totalRowsScanned: 0, mentionBroadcasts: 1 },
    large: { count: 40, listCalls: expect.any(Number), totalRowsScanned: 0, mentionBroadcasts: 1 },
    concurrent: { count: 10, listCalls: expect.any(Number), totalRowsScanned: 0, mentionBroadcasts: 1 },
  });
  expect(small.listCalls).toBeLessThanOrEqual(1);
  expect(medium.listCalls).toBeLessThanOrEqual(1);
  expect(large.listCalls).toBeLessThanOrEqual(1);
  expect(concurrent.listCalls).toBeLessThanOrEqual(1);
});

it("persists live automation prices published during the clean shutdown drain", async () => {
  const registry = getExistingDesktopBackendRegistry()
    ?? (await startOwnerServices(getOwnerHostServices(), { bootMode: "bootstrap", startedAt: 0 })).registry;
  const store = getDesktopAutomationStore();
  const automation = store.createAutomation({
    backend: "codex", threadId: "shutdown-owner", name: "Check mail", taskPrompt: "Check mail.",
    schedule: { kind: "interval", every: 5, unit: "minutes" }, now: 1,
  });
  const run = store.createRun({ automationId: automation.id, trigger: "manual", now: 2 })!;
  const threadId = "shutdown-execution";
  const turnId = "shutdown-execution-turn";
  store.markRunStarted({ runId: run.id, backendThreadId: threadId, backendTurnId: turnId, now: 3 });
  const priced: number[] = [];
  const allowLedgerWrite = Promise.withResolvers<void>();
  const usageStore = registry.context.stores.usage;
  const writeUsage = usageStore.upsertThreadUsageLines!;
  const holdUsageWrite = vi.spyOn(usageStore, "upsertThreadUsageLines").mockImplementation(async (input) => {
    await allowLedgerWrite.promise;
    return await writeUsage(input);
  });
  const unsubscribe = registry.onEvent(({ notification }) => {
    if (notification.method !== "thread/pricing/updated") return;
    const { params } = notification as Extract<AppServerNotification, { method: "thread/pricing/updated" }>;
    if (params.threadId !== threadId) return;
    const line = params.pricing.lines.find((line) => line.turnId === turnId);
    if (line?.priceStatus === "priced" && line.turnUsageAttributed === false) priced.push(line.totalCostMicros);
  });
  try {
    const usage = { inputTokens: 1_000, cachedInputTokens: 100, outputTokens: 20, totalTokens: 1_020 };
    await registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "thread/tokenUsage/updated",
        params: { threadId, turnId, model: "gpt-5.4", tokenUsage: { total: usage } },
      },
    });
    expect(priced).toEqual([]);
    prepareOwnerShutdown();
    // The Electron shell disposes synchronous resources before the async drain.
    disposeOwnerServicesSync({ releaseFederationLease: false });
    const shutdown = disposeOwnerServices("test");
    allowLedgerWrite.resolve();
    await shutdown;
    expect(registry.context.lifecycle.closed).toBe(true);
    expect(priced.at(-1)).toBeGreaterThan(0);
    expect(store.getRun(run.id)?.usage?.totalCostMicros).toBe(priced.at(-1));
    expect(store.getAutomation(automation.id)?.lifetimeCost?.totalMicros).toBe(priced.at(-1));
  } finally {
    allowLedgerWrite.resolve();
    holdUsageWrite.mockRestore();
    unsubscribe();
  }
});

it("stops calls to peers when the app server closes without the Federation phase", async () => {
  resetAppServerServiceForTests();
  const stop = vi.spyOn(OperatorRequestOwner.prototype, "stop");
  try {
    await getDesktopAppServerService().close();
    expect(stop).toHaveBeenCalledOnce();
  } finally {
    stop.mockRestore();
  }
});

afterAll(async () => {
  prepareOwnerShutdown();
  await disposeOwnerServices("test");
  disposeOwnerServicesSync();
  disposeAppState();
});
