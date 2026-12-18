import { rmSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import {
  MAX_LAUNCHED_THREAD_LOG_ENTRIES,
  type ThreadLaunchedThread,
} from "@pwragent/shared/contracts/navigation";
import { navigationQueryEventRequiresRefresh } from "@pwragent/shared/navigation-query-events";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { createFederationAgentToolsHandler } from "../federation/federation-agent-tools-service";
import type { DesktopFederationRuntime } from "../federation/federation-runtime";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { MockBackendClient } from "./helpers/backend-registry-fixture";
import { createTempStateDb } from "./sqlite-test-utils";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

let stateDb: StateDb;
let store: SqliteOverlayStore;
let tempDir: string;

beforeEach(() => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const fixture = createTempStateDb("pwragent-launched-threads-test-");
  tempDir = fixture.tempDir;
  stateDb = StateDb.open(fixture.dbPath);
  store = new SqliteOverlayStore(stateDb);
});

afterEach(() => {
  stateDb.close();
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

function makeLaunch(
  overrides: Partial<ThreadLaunchedThread> & Pick<ThreadLaunchedThread, "id">,
): ThreadLaunchedThread {
  return {
    source: "handoff_task",
    occurredAt: 2_000,
    title: "Investigate cache invalidation",
    projectLabel: "atlas-auth",
    startedThread: {
      backend: "codex",
      threadId: `child-${overrides.id}`,
    },
    seedMode: "clean",
    groupingMode: "subthread",
    workspaceMode: "new_worktree",
    ...overrides,
  };
}

describe("SqliteOverlayStore - launchedThreadLog", () => {
  it("persists, deduplicates by id, orders chronologically, strips from listing reads, caps oldest-first, and clears on rewind", async () => {
    await store.appendLaunchedThread({
      backend: "codex",
      threadId: "parent-1",
      launch: makeLaunch({ id: "h-2", occurredAt: 3_000, title: "Second" }),
    });
    await store.appendLaunchedThread({
      backend: "codex",
      threadId: "parent-1",
      launch: makeLaunch({ id: "h-1", occurredAt: 1_000, title: "First" }),
    });
    // Re-appending the same id updates in place without duplicating.
    await store.appendLaunchedThread({
      backend: "codex",
      threadId: "parent-1",
      launch: makeLaunch({ id: "h-1", occurredAt: 1_000, title: "First updated" }),
    });

    // Listing overlay reads strip transcript logs to stay compact.
    const listing = await store.getThreadListingOverlayStates({
      backend: "codex",
      threadIds: ["parent-1"],
    });
    expect(listing["parent-1"]?.launchedThreadLog).toBeUndefined();

    // Reopen SQLite handle and verify full persistence + order.
    stateDb.close();
    const reopenedDb = StateDb.open(path.join(tempDir, "state.db"));
    stateDb = reopenedDb;
    store = new SqliteOverlayStore(reopenedDb);

    const overlay = await store.getThreadOverlayState({
      backend: "codex",
      threadId: "parent-1",
    });
    expect(overlay?.launchedThreadLog?.map((entry) => [entry.id, entry.title])).toEqual([
      ["h-1", "First updated"],
      ["h-2", "Second"],
    ]);

    // Exceeding MAX_LAUNCHED_THREAD_LOG_ENTRIES evicts oldest entries first.
    for (let index = 0; index < MAX_LAUNCHED_THREAD_LOG_ENTRIES + 5; index += 1) {
      await store.appendLaunchedThread({
        backend: "codex",
        threadId: "parent-cap",
        launch: makeLaunch({
          id: `cap-${index}`,
          occurredAt: 10_000 + index,
          title: `Cap ${index}`,
        }),
      });
    }
    const capped = await store.getThreadOverlayState({
      backend: "codex",
      threadId: "parent-cap",
    });
    expect(capped?.launchedThreadLog).toHaveLength(MAX_LAUNCHED_THREAD_LOG_ENTRIES);
    expect(capped?.launchedThreadLog?.[0]?.id).toBe("cap-5");
    expect(capped?.launchedThreadLog?.[MAX_LAUNCHED_THREAD_LOG_ENTRIES - 1]?.id).toBe(
      `cap-${MAX_LAUNCHED_THREAD_LOG_ENTRIES + 4}`,
    );

    // Rewind clears supplemental transcript history including launchedThreadLog.
    await store.appendThreadRewind({
      backend: "codex",
      threadId: "parent-1",
      rewind: {
        id: "rewind-1",
        occurredAt: 5_000,
        removedTurnCount: 1,
      },
    });
    const afterRewind = await store.getThreadOverlayState({
      backend: "codex",
      threadId: "parent-1",
    });
    expect(afterRewind?.launchedThreadLog).toBeUndefined();
  });
});

describe("create_instance_thread launchedThreadLog recording", () => {
  it.each([false, true])("completes a child mount once and preserves viewer preferences (placeholder=%s)", async (placeholder) => {
    const request = {
      ref: { backend: "codex" as const, threadId: "new-child", target: { scope: "remote" as const, instanceId: "child-owner" } },
      instanceLabel: "Child owner", localInstanceId: "viewer",
      summary: { source: "codex" as const, id: "new-child", title: "Test child", titleSource: "fallback" as const, linkedDirectories: [], inbox: { inInbox: false },
        parentThreadId: "local-parent", parentThreadBackend: "codex" as const, parentThreadInstanceId: "viewer" },
      onLocalParentSubthreadOrderUpdated: vi.fn(),
    };
    const mount = () => store.addRemoteChildMountOnce(request);
    if (placeholder) {
      await store.addRemoteThreadPin({ ref: request.ref, instanceLabel: request.instanceLabel });
      await store.setRemoteThreadLocalPin({ ref: request.ref, pinned: true });
    }
    const priorPin = await store.readRemoteThreadPin(request.ref);
    const first = await measureSqliteWrites(mount);
    if (!placeholder) await store.setRemoteThreadLocalPin({ ref: request.ref, pinned: true });
    const initialPin = await store.readRemoteThreadPin(request.ref);
    const redelivery = await measureSqliteWrites(mount);
    expect(first.result).toBe(true);
    expect(first.writes.commits).toBe(1);
    expect(initialPin?.summary).toEqual(request.summary);
    if (placeholder) {
      expectSqliteWriteBudget({ scenario: "federation-child-mount-complete-placeholder", writes: first.writes,
        note: "Hydrate the existing link-only pin and add it to the parent's order in one commit." });
      expect(priorPin?.localPinnedRank).toBeDefined();
      expect(initialPin?.localPinnedRank).toBe(priorPin?.localPinnedRank);
      expect(initialPin?.pinnedVia).toBe(priorPin?.pinnedVia);
      expect(initialPin?.mountToken).toBe(priorPin?.mountToken);
      expect(initialPin?.addedAt).toBe(priorPin?.addedAt);
    }
    expect(await store.getThreadOverlayState({ backend: "codex", threadId: "local-parent" }))
      .toMatchObject({ subthreadOrder: ["new-child"] });
    expect(redelivery.result).toBe(false);
    expect(await store.readRemoteThreadPin(request.ref)).toEqual(initialPin);
    expect(request.onLocalParentSubthreadOrderUpdated).toHaveBeenCalledOnce();
    expectSqliteWriteBudget({ scenario: "federation-child-mount-redelivery", writes: redelivery.writes,
      note: "A lost acknowledgement repeats the mount RPC, but the existing viewer pin costs zero writes." });
  });

  function buildFederationCase(options?: {
    operatorApproved?: boolean;
    resolveMessageOrigin?: () => { kind: "pwragent" };
    useRealStore?: true;
    useRealTarget?: true;
    placementDenial?: () => Promise<string | null>;
  }) {
    const recordLaunchedThreadOnce = vi.fn(async (params: Parameters<SqliteOverlayStore["recordLaunchedThreadOnce"]>[0]) =>
      options?.useRealStore ? store.recordLaunchedThreadOnce(params) : true);
    const onLaunchedThreadRecorded = vi.fn(async () => undefined);
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "claude" as const,
      threadId: "remote-child-7",
      executionMode: "default" as const,
      workMode: "worktree" as const,
      turnId: "turn-9",
    }));
    const remoteTarget = { scope: "remote" as const, instanceId: "peer-m3" };
    const runtime = {
      health: vi.fn(async () => ({
        enabled: true,
        instanceId: "local-m5",
        instanceLabel: "M5 Max",
        peers: [
          {
            id: "peer-m3",
            label: "M3 Studio",
            role: "client",
            status: "connected",
            capabilities: ["thread_navigation"],
          },
        ],
      })),
      localBackend: vi.fn(() => ({
        getNavigationQueryPage: vi.fn(),
        getNavigationLaunchpadConfig: vi.fn(),
        materializeDirectoryLaunchpad: vi.fn(),
        getNavigationSelectedDetail: vi.fn(),
      })),
      remoteBackend: vi.fn(() => ({
        materializeDirectoryLaunchpad,
      })),
      remoteNavigationQueryPage: vi.fn(async () => ({
        protocol: 2,
        ownerEpoch: "owner",
        generation: "fixture",
        countsRevision: "rev",
        entries: [],
        directories: [{ key: "dir:/repo/atlas", label: "atlas", path: "/repo/atlas" }],
        complete: true,
      })),
      remoteNavigationLaunchpadConfig: vi.fn(async () => ({
        protocol: 2,
        revision: "config",
        directoryKey: "dir:/repo/atlas",
        defaults: { backend: "claude", executionMode: "default", workMode: "worktree" },
      })),
      mountCreatedThreadOnTurnViewers: vi.fn(async () => undefined),
      resolveRemoteTarget: vi.fn(() => remoteTarget),
    } as unknown as DesktopFederationRuntime;

    const handler = createFederationAgentToolsHandler({
      runtime: () => runtime,
      collectHostInfo: async () => ({
        hostname: "m5-max",
        platform: "darwin",
        arch: "arm64",
        cpuCount: 16,
        totalMemoryBytes: 64 * 1024 * 1024 * 1024,
      }),
      targetStore: {
        listRemoteThreadTargets: vi.fn(async () => []),
        rememberRemoteThreadTarget: vi.fn(async (params) => options?.useRealTarget
          ? store.rememberRemoteThreadTarget(params)
          : { ...params, firstSeenAt: 1_000, lastSeenAt: 1_000 }),
        ...(options?.useRealTarget ? {
          recordRemoteLaunchTargetOnce: (params: Parameters<SqliteOverlayStore["recordRemoteLaunchTargetOnce"]>[0]) =>
            store.recordRemoteLaunchTargetOnce(params),
        } : {}),
        recordLaunchedThreadOnce,
      },
      onLaunchedThreadRecorded,
      resolveCallerExecutionMode: () => "default",
      placementDenial: options?.placementDenial,
      ...(options?.operatorApproved ? { operatorApproved: true } : {}),
      ...(options?.resolveMessageOrigin ? { resolveMessageOrigin: options.resolveMessageOrigin } : {}),
    });

    return {
      recordLaunchedThreadOnce,
      onLaunchedThreadRecorded,
      materializeDirectoryLaunchpad,
      mountCreatedThreadOnTurnViewers: runtime.mountCreatedThreadOnTurnViewers,
      invoke: () =>
        handler({
          operation: "create_instance_thread",
          context: {
            backend: "codex",
            threadId: "parent-thread-1",
            turnId: "turn-1",
            callId: "call-1",
          },
          args: {
            instanceId: "peer-m3",
            projectKey: "dir:/repo/atlas",
            input: "Audit webhook retry metrics and add bounds.",
          },
        }),
    };
  }

  it("keeps one transcript write and event when the destination repeats its launch receipt", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    onTestFinished(() => { now.mockRestore(); });
    const scenario = buildFederationCase({ useRealStore: true });
    const source = { backend: "codex" as const, threadId: "parent-thread-1" };
    const first = await measureSqliteWrites(() => scenario.invoke());
    const before = await store.getThreadOverlayState(source);
    now.mockReturnValue(2_000);
    const coldSource = buildFederationCase({ useRealStore: true });
    const replay = await measureSqliteWrites(() => Promise.all([scenario.invoke(), scenario.invoke(), coldSource.invoke()]));
    const burst = await measureSqliteWrites(() => Promise.all(Array.from({ length: 16 }, coldSource.invoke)));
    const after = await store.getThreadOverlayState(source);
    expect(before?.launchedThreadLog?.map(({ occurredAt }) => occurredAt)).toEqual([1_000]);
    expect(after?.launchedThreadLog).toEqual(before?.launchedThreadLog);
    expect(replay.result).toEqual([first.result, first.result, first.result]);
    expect(burst.result).toEqual(Array.from({ length: 16 }, () => first.result));
    expect(burst.writes.commits).toBe(0);
    expect(scenario.onLaunchedThreadRecorded).toHaveBeenCalledOnce();
    expect(coldSource.onLaunchedThreadRecorded).not.toHaveBeenCalled();
    expectSqliteWriteBudget({ scenario: "federation-launch-record-first", writes: first.writes,
      note: "One source transcript commit for an accepted launch, about 1.65 MB/day at 100 starts/day." });
    expectSqliteWriteBudget({ scenario: "federation-launch-record-redelivery", writes: replay.writes,
      note: "Concurrent redeliveries, including from a cold source handler, write zero source transcript commits." });
  });

  it("checks placement again before replay can reach the owner or publish", async () => {
    const placementDenial = vi.fn<() => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValue("Messaging placement is no longer authorized");
    const scenario = buildFederationCase({ placementDenial });
    expect(await scenario.invoke()).toMatchObject({ ok: true });
    expect(await scenario.invoke()).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(placementDenial).toHaveBeenCalledTimes(2);
    expect(scenario.materializeDirectoryLaunchpad).toHaveBeenCalledOnce();
    expect(scenario.mountCreatedThreadOnTurnViewers).toHaveBeenCalledOnce();
    expect(scenario.onLaunchedThreadRecorded).toHaveBeenCalledOnce();
  });

  it("retries a rejected transcript notification once across concurrent receipts with zero SQLite writes", async () => {
    const scenario = buildFederationCase({ useRealStore: true });
    scenario.onLaunchedThreadRecorded.mockRejectedValueOnce(new Error("Publication failed"));
    const first = await scenario.invoke();
    expect(first).toMatchObject({ ok: true });
    const source = { backend: "codex" as const, threadId: "parent-thread-1" };
    const original = await store.getThreadOverlayState(source);
    const replay = await measureSqliteWrites(() => Promise.all([scenario.invoke(), scenario.invoke()]));
    expect(replay.result).toEqual([first, first]);
    expect(scenario.onLaunchedThreadRecorded).toHaveBeenCalledTimes(2);
    expect(scenario.recordLaunchedThreadOnce).toHaveBeenCalledOnce();
    expect(await store.getThreadOverlayState(source)).toEqual(original);
    expect(replay.writes.commits).toBe(0);
    expect(await scenario.invoke()).toEqual(first);
    expect(scenario.onLaunchedThreadRecorded).toHaveBeenCalledTimes(2);
  });

  it("keeps the exact remote link target without a second SQLite commit on cold replay", async () => {
    const options = { useRealStore: true, useRealTarget: true } as const;
    const first = await measureSqliteWrites(() => buildFederationCase(options).invoke());
    expect(first.result).toMatchObject({ ok: true });
    expectSqliteWriteBudget({ scenario: "federation-launch-remote-first", writes: first.writes,
      note: "First remote launch writes its route and source transcript, about 2.89 MB/day at 100 starts/day." });
    const identity = { backend: "claude", threadId: "remote-child-7" } as const;
    const original = await store.listRemoteThreadTargets(identity);
    expect(original).toEqual([expect.objectContaining({ instanceId: "peer-m3" })]);
    const coldReplay = await measureSqliteWrites(() => buildFederationCase(options).invoke());
    expect(coldReplay.result).toMatchObject({ ok: true });
    expectSqliteWriteBudget({ scenario: "federation-launch-remote-cold-redelivery", writes: coldReplay.writes,
      note: "Cold replay writes zero source commits, including the exact remote link target." });
    expect(await store.listRemoteThreadTargets(identity)).toEqual(original);
  });

  it("records compact launchedThreadLog metadata (never prompt text) and emits notification for agent calls", async () => {
    const scenario = buildFederationCase();
    const response = await scenario.invoke();
    expect(response).toMatchObject({ ok: true });
    expect(scenario.recordLaunchedThreadOnce).toHaveBeenCalledTimes(1);
    const recordedCall = scenario.recordLaunchedThreadOnce.mock.calls[0]?.[0];
    expect(recordedCall).toBeDefined();
    expect(recordedCall).toMatchObject({
      backend: "codex",
      threadId: "parent-thread-1",
      launch: {
        source: "create_instance_thread",
        projectLabel: "atlas",
        startedThread: {
          backend: "claude",
          threadId: "remote-child-7",
          instanceId: "peer-m3",
          instanceLabel: "M3 Studio",
        },
      },
    });
    // Prompt text must never be persisted into SQLite threads.payload.
    expect("prompt" in (recordedCall!.launch as Record<string, unknown>)).toBe(false);
    expect(scenario.onLaunchedThreadRecorded).toHaveBeenCalledTimes(1);
  });

  it("skips launchedThreadLog recording for operator to-do dispatch and ephemeral Star Map intake", async () => {
    const todoDispatch = buildFederationCase({ operatorApproved: true });
    expect(await todoDispatch.invoke()).toMatchObject({ ok: true });
    expect(todoDispatch.recordLaunchedThreadOnce).not.toHaveBeenCalled();
    expect(todoDispatch.onLaunchedThreadRecorded).not.toHaveBeenCalled();

    const intake = buildFederationCase({
      resolveMessageOrigin: () => ({ kind: "pwragent" }),
    });
    expect(await intake.invoke()).toMatchObject({ ok: true });
    expect(intake.recordLaunchedThreadOnce).not.toHaveBeenCalled();
    expect(intake.onLaunchedThreadRecorded).not.toHaveBeenCalled();
  });
});

describe("handoff_task launchedThreadLog persistence and event scoping", () => {
  it("persists compact metadata via backend-registry wiring, emits thread/launchedThreads/updated, and does not trigger ROW_CHANGE_METHODS", async () => {
    expect(navigationQueryEventRequiresRefresh("thread/launchedThreads/updated")).toBe(false);

    const codexClient = new MockBackendClient({
      threads: [
        {
          id: "handoff-parent-1",
          title: "Parent thread",
          titleSource: "explicit",
          source: "codex",
          updatedAt: 1_000,
          linkedDirectories: [],
        },
      ],
      startThreadResult: { threadId: "handoff-child-1" },
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: store,
      threadTitleGenerationService: null,
    });
    onTestFinished(() => registry.close());

    const launchedEvents: AgentEvent[] = [];
    registry.onEvent((event) => {
      if (event.notification.method === "thread/launchedThreads/updated") {
        launchedEvents.push(event);
      }
    });

    await registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "turn/started",
        params: {
          threadId: "handoff-parent-1",
          turnId: "turn-live-1",
          turn: { id: "turn-live-1" },
        },
      },
    });

    const result = await registry.handoffResearchWorker(
      {
        operation: "handoff_task",
        context: {
          backend: "codex",
          threadId: "handoff-parent-1",
          turnId: "turn-live-1",
          callId: "call-handoff-1",
        },
        args: {
          task: "Full secret prompt that must stay out of threads.payload.",
          title: "Verify cache bounds",
          workspaceMode: "none",
          groupingMode: "none",
          messagingAttachment: "none",
        },
      },
      () => {},
    );

    expect(result).toMatchObject({
      ok: true,
      data: { threadId: "handoff-child-1" },
    });

    const overlay = await store.getThreadOverlayState({
      backend: "codex",
      threadId: "handoff-parent-1",
    });
    expect(overlay?.launchedThreadLog).toHaveLength(1);
    const recorded = overlay?.launchedThreadLog?.[0] as Record<string, unknown>;
    expect(recorded).toMatchObject({
      id: "handoff:codex:handoff-parent-1:turn-live-1:call-handoff-1",
      source: "handoff_task",
      title: "Verify cache bounds",
      seedMode: "clean",
      groupingMode: "none",
      workspaceMode: "none",
      startedThread: {
        backend: "codex",
        threadId: "handoff-child-1",
      },
    });
    expect("prompt" in recorded).toBe(false);

    expect(launchedEvents).toHaveLength(1);
    expect(launchedEvents[0]).toMatchObject({
      backend: "codex",
      notification: {
        method: "thread/launchedThreads/updated",
        params: {
          threadId: "handoff-parent-1",
          launchId: "handoff:codex:handoff-parent-1:turn-live-1:call-handoff-1",
        },
      },
    });
  });

  it("records turnStartFailure and swallows appendLaunchedThread errors without failing the handoff", async () => {
    const codexClient = new MockBackendClient({
      threads: [
        {
          id: "handoff-parent-err",
          title: "Parent thread",
          titleSource: "explicit",
          source: "codex",
          updatedAt: 1_000,
          linkedDirectories: [],
        },
      ],
      startThreadResult: { threadId: "handoff-child-err" },
    });
    vi.spyOn(codexClient, "startTurn").mockRejectedValueOnce(new Error("initial turn rejected"));
    const appendSpy = vi
      .spyOn(store, "appendLaunchedThread")
      .mockRejectedValueOnce(new Error("sqlite busy"));

    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: store,
      threadTitleGenerationService: null,
    });
    onTestFinished(() => registry.close());

    await registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "turn/started",
        params: {
          threadId: "handoff-parent-err",
          turnId: "turn-live-2",
          turn: { id: "turn-live-2" },
        },
      },
    });

    const result = await registry.handoffResearchWorker(
      {
        operation: "handoff_task",
        context: {
          backend: "codex",
          threadId: "handoff-parent-err",
          turnId: "turn-live-2",
          callId: "call-handoff-2",
        },
        args: {
          task: "Check fallback behavior",
          title: "Fallback check",
          workspaceMode: "none",
          groupingMode: "none",
          messagingAttachment: "none",
        },
      },
      () => {},
    );

    expect(result).toMatchObject({
      ok: true,
      data: {
        threadId: "handoff-child-err",
        turnStartFailure: { phase: "turn", message: "initial turn rejected" },
      },
    });
    expect(appendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        backend: "codex",
        threadId: "handoff-parent-err",
        launch: expect.objectContaining({
          turnStartFailure: "initial turn rejected",
        }),
      }),
    );
  });
});
