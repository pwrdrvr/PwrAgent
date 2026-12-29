import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODEX_NATIVE_SUBAGENT_PANEL_RETENTION_MS } from "@pwragent/shared/subagent-visibility";
import { NAVIGATION_QUERY_MAX_RESULT_BYTES } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  NavigationDirectoryGitStatus,
  NavigationThreadSummary,
  PrSummary,
  ThreadQueuedTurnSummary,
  ThreadSubAgentSummary,
} from "@pwragent/shared/contracts/navigation";
import type { ThreadPullRequestWatchSummary } from "@pwragent/shared/contracts/thread-tools";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import * as backendRegistry from "../app-server/backend-registry";
import { runGitCommand } from "../app-server/git-executable";
import * as navigationDetail from "../app-server/navigation-detail-service";
import { readThreadSubAgentPanel } from "../app-server/thread-display";
import { ThreadPendingWakesCache } from "../app-server/thread-pending-wakes-cache";
import { expectPendingWakeReadBudget } from "./fixtures/pending-wake-read-budget";
import { buildThreadPendingWakes, type PendingWakeThread, type ThreadPendingWakeReaders } from "../app-server/thread-pending-wakes";
import { mockSubAgentReads } from "./helpers/mock-sub-agent-store";

const mocks = vi.hoisted(() => ({
  /** The selected thread's stored cards, as the store's card reads see them. */
  cards: [] as ThreadSubAgentSummary[],
  /** The selected thread's active PR watches, as the watch table returns them. */
  prWatches: [] as ThreadPullRequestWatchSummary[],
  /** The card table's order: newest `createdAt` first, then monitor id. */
  newestFirst: (cards: readonly ThreadSubAgentSummary[]) => [...cards].sort((left, right) =>
    right.createdAt - left.createdAt
    || (left.monitorId < right.monitorId ? -1 : left.monitorId > right.monitorId ? 1 : 0)),
  reconcileNavigationSnapshot: vi.fn(),
  projectNavigationThreadDetail: vi.fn(),
  getThreadOverlayState: vi.fn(),
  readEnvironmentActionRunsVersion: vi.fn(),
  getLaunchpadDefaults: vi.fn(),
  getDirectoryLaunchpad: vi.fn(),
  listCodexEnvironmentOptions: vi.fn(),
  listActiveThreadPrStatusWatches: vi.fn(),
}));

vi.mock("../storage/desktop-overlay-store", () => {
  const store = {
    reconcileNavigationSnapshot: mocks.reconcileNavigationSnapshot,
    projectNavigationThreadDetail: mocks.projectNavigationThreadDetail,
    getThreadOverlayState: mocks.getThreadOverlayState,
    readEnvironmentActionRunsVersion: mocks.readEnvironmentActionRunsVersion,
    getLaunchpadDefaults: mocks.getLaunchpadDefaults,
    getDirectoryLaunchpad: mocks.getDirectoryLaunchpad,
    listThreadSubAgentPage: async (params: { excludeMonitorIds?: readonly string[]; offset: number; limit: number }) =>
      mocks.newestFirst(mocks.cards)
        .filter((card) => !params.excludeMonitorIds?.includes(card.monitorId))
        .slice(params.offset, params.offset + params.limit),
    getThreadSubAgent: async ({ monitorId }: { monitorId: string }) =>
      mocks.cards.find((card) => card.monitorId === monitorId),
    getThreadSubAgents: async ({ monitorIds }: { monitorIds: readonly string[] }) =>
      mocks.cards.filter((card) => monitorIds.includes(card.monitorId)),
    listActiveThreadPrStatusWatches: mocks.listActiveThreadPrStatusWatches,
    listActiveThreadSubAgents: async () => mocks.newestFirst(mocks.cards).filter((card) =>
      card.completedAt === undefined || card.status === "failed" || card.status === "failure"),
    readThreadSubAgentRevision: async () => {
      // Any card change moves it, as each write moves the store's counter.
      let revision = 0;
      for (const char of JSON.stringify(mocks.cards)) revision = (revision * 31 + char.charCodeAt(0)) >>> 0;
      return { count: mocks.cards.length, revision };
    },
  };
  return { getDesktopOverlayStore: () => store };
});

vi.mock("../app-server/codex-environment-config", () => ({ listCodexEnvironmentOptions: mocks.listCodexEnvironmentOptions }));

vi.mock("../messaging/messaging-bindings-snapshot", () => ({
  buildMessagingBindingsByThreadKey: vi.fn(async () => undefined),
}));

import { NavigationDetailService } from "../app-server/navigation-detail-service";
import { usageLedgerStandIn } from "./helpers/usage-ledger-stand-in";

function thread(id: string): NavigationThreadSummary {
  return {
    id,
    source: "codex",
    title: `Thread ${id}`,
    titleSource: "derived",
    linkedDirectories: [],
    inbox: { inInbox: false },
  };
}

function selectedCollectionService(): NavigationDetailService {
  return new NavigationDetailService({
    getThreadInfo: () => undefined,
    getCachedThreadSummary: () => thread("selected"),
    listLiveTokenMiserSubAgents: () => [],
    readLiveSubAgentRevisionSource: () => [],
    readCheckoutHibernation: () => ({ restoring: false }),
    mergeLiveTokenMiserSubAgents: (_id: string, cards: ThreadSubAgentSummary[]) => cards,
  } as unknown as DesktopBackendRegistry);
}

const selectedCollectionRequest = {
  protocol: 2 as const,
  ref: { backend: "codex" as const, threadId: "selected-💡\"" },
  collection: { name: "subAgents" as const },
};

function collectionCursor(offset: number, revision: string): string {
  return Buffer.from(JSON.stringify({ offset, revision }), "utf8").toString("base64url");
}

describe("NavigationDetailService", () => {
  it("pages selected stack layers under the owner wire budget without hiding the other selected collections", async () => {
    const layers = Array.from({ length: 20 }, (_, index) => ({
      position: index + 1,
      stackKey: "stack",
      ...(index === 0 ? { stack: { key: "stack", name: "Example", repository: "github.com:example/project", trunk: "main", inferred: false } } : {}),
      layer: { branch: `layer-${index}`, parent: "main", health: "in_sync" as const, role: "layer" as const,
        thread: { key: `codex:layer-${index}`, title: "💡".repeat(4_000) } },
    }));
    const page = vi.fn((offset: number, limit: number) => layers.slice(offset, offset + limit));
    const read = vi.fn(async () => ({ count: layers.length, revision: "stack-revision", page }));
    const service = new NavigationDetailService({
      getThreadInfo: () => undefined, getCachedThreadSummary: () => thread("selected"),
    } as unknown as DesktopBackendRegistry, read);
    const request = { ...selectedCollectionRequest, collection: { name: "stackLayers" as const } };
    const first = await service.readSelectedDetail(request);
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    expect(first.collectionPage?.complete).toBe(false);
    const second = await service.readSelectedDetail({ ...request,
      collection: { ...request.collection, cursor: first.collectionPage?.nextCursor },
    });
    expect(second.collectionPage?.complete).toBe(true);
    expect([...first.collectionPage!.values.stackLayers!, ...second.collectionPage!.values.stackLayers!]).toEqual(layers);
    expect(read).toHaveBeenCalledWith(request.ref, undefined);
  });

  it("includes a continuation cursor in the queue wire-byte admission check", () => {
    const entries: ThreadQueuedTurnSummary[] = [{ queueEntryId: "first", createdAt: 1, displayText: "", origin: "manual", position: 0 }];
    const service = new NavigationDetailService({
      iterateQueuedTurnSummaries: () => entries,
      getQueuedExecutionModeForThread: () => undefined,
    } as unknown as DesktopBackendRegistry);
    const request = { protocol: 2 as const, ref: { backend: "codex" as const, threadId: "thread" } };
    const overhead = Buffer.byteLength(JSON.stringify(service.readQueueProjection(request)));
    entries[0]!.displayText = "x".repeat(NAVIGATION_QUERY_MAX_RESULT_BYTES - overhead - 10);
    expect(Buffer.byteLength(JSON.stringify(service.readQueueProjection(request)))).toBeLessThan(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    entries.push({ queueEntryId: "second", createdAt: 2, displayText: "next", origin: "manual", position: 1 });
    expect(() => service.readQueueProjection(request)).toThrow("One queue entry exceeds the result budget");
  });

  it("stops admission before retaining an oversized complete FIFO", () => {
    let visited = 0;
    const service = new NavigationDetailService({
      *iterateQueuedTurnSummaries() {
        for (let index = 0; index < 100_000; index += 1) {
          visited += 1;
          yield { queueEntryId: String(index), createdAt: 1,
            displayText: "x".repeat(200), origin: "manual", position: index };
        }
      },
      getQueuedExecutionModeForThread: () => undefined,
    } as unknown as DesktopBackendRegistry);
    expect(() => service.readQueueProjection({ protocol: 2,
      ref: { backend: "codex", threadId: "thread" } })).toThrow("8 MiB admission budget");
    expect(visited).toBeLessThan(100_000);
  });

  beforeEach(() => {
    mocks.reconcileNavigationSnapshot.mockReset();
    mocks.projectNavigationThreadDetail.mockReset();
    mocks.getThreadOverlayState.mockReset();
    mocks.readEnvironmentActionRunsVersion.mockReset();
    mocks.cards = [];
    mocks.prWatches = [];
    mocks.listActiveThreadPrStatusWatches.mockReset().mockImplementation(async () => mocks.prWatches);
    mocks.getLaunchpadDefaults.mockReset().mockResolvedValue({ backend: "codex", executionMode: "default" });
    mocks.getDirectoryLaunchpad.mockReset().mockResolvedValue(undefined);
    mocks.listCodexEnvironmentOptions.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    navigationDetail.setNavigationDetailPendingWakesProjector(undefined);
    vi.restoreAllMocks();
  });

  async function selectedWithSubAgents({ gitStatus, scheduledReturn, backend = "codex", linkedDirectories, checkoutHibernation, codexEnvironmentRuntime }: {
    scheduledReturn?: NavigationThreadSummary["scheduledReturn"];
    codexEnvironmentRuntime?: NavigationThreadSummary["codexEnvironmentRuntime"];
    gitStatus?: NavigationDirectoryGitStatus;
    backend?: AppServerBackendKind;
    linkedDirectories?: NavigationThreadSummary["linkedDirectories"];
    checkoutHibernation?: ReturnType<DesktopBackendRegistry["readCheckoutHibernation"]>;
  } = {}) {
    const selected = { ...thread("selected"), source: backend, codexEnvironmentRuntime, executionMode: "full-access" as const };
    if (gitStatus) selected.linkedDirectories = ["primary", "secondary", "tools"].map((name) => ({
      id: name, kind: "local", label: name, path: `/repo/${name}`,
    }));
    if (linkedDirectories) selected.linkedDirectories = linkedDirectories;
    mocks.projectNavigationThreadDetail.mockResolvedValue(selected);
    const service = new NavigationDetailService({
      getThreadInfo: () => undefined,
      getCachedThreadSummary: () => selected,
      getScheduledReturn: () => scheduledReturn,
      getQueuedExecutionModeForThread: () => undefined,
      canonicalizeNavigationThreadPullRequests: async (threads: NavigationThreadSummary[]) => threads,
      hydrateThreadGitWorkingStates: async (threads: NavigationThreadSummary[]) => threads,
      listLiveTokenMiserSubAgents: () => [],
      readLiveSubAgentRevisionSource: () => [],
      readCheckoutHibernation: () => checkoutHibernation ?? { restoring: false },
      readSelectedWorkspaceGitStatus: async () => gitStatus,
      mergeLiveTokenMiserSubAgents: (_id: string, cards: ThreadSubAgentSummary[]) => mocks.newestFirst(cards),
    } as unknown as DesktopBackendRegistry);
    const request = { protocol: 2 as const, ref: { backend, threadId: selected.id } };
    const detail = await service.readSelectedDetail({ ...request, includeWorkspaceConfiguration: true }, { includePendingWakes: true });
    expect(detail.thread?.executionMode).toBe(selected.executionMode);
    expect(Buffer.byteLength(JSON.stringify(detail))).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    return { service, detail, request };
  }

  it("reads the live timer separately from the cached selected thread", async () => {
    const scheduledReturn = { at: 960_000, recurring: false, waiting: true };
    const { detail } = await selectedWithSubAgents({ backend: "acp:antigravity", scheduledReturn });
    expect(detail.thread?.scheduledReturn).toEqual(scheduledReturn);
  });

  it("preserves inline output for legacy viewers and explains when an upgrade is required", async () => {
    const run = { runId: "run", actionId: "dev", actionName: "Dev", command: "dev", startedAt: 1, status: "exited" as const, output: "done" };
    const runtime = { executionTarget: "local" as const, actionRuns: [run] };
    const { service, request } = await selectedWithSubAgents({ codexEnvironmentRuntime: runtime });
    const legacy = { inlineEnvironmentActionRuns: true };
    expect((await service.readSelectedDetail(request, legacy)).thread?.codexEnvironmentRuntime).toEqual(runtime);
    runtime.actionRuns = Array.from({ length: 9 }, (_, i) => ({ ...run, runId: String(i), output: "x".repeat(32_000) }));
    await expect(service.readSelectedDetail(request, legacy)).rejects.toThrow(/Upgrade.*viewer/i);
  });

  it("reads unchanged action history once across pages and expires cursors after an output change", async () => {
    const service = selectedCollectionService();
    const actionRuns = Array.from({ length: 8 }, (_, i) => ({ runId: String(i), actionId: "dev", actionName: "Dev",
      command: "dev", status: "started" as const, startedAt: i, output: "\u0001".repeat(32_000) }));
    const runtime = { executionTarget: "local" as const, actionRuns };
    mocks.readEnvironmentActionRunsVersion.mockReturnValue("first");
    mocks.getThreadOverlayState.mockResolvedValue({ codexEnvironmentRuntime: runtime });
    const read = (cursor?: string) => service.readSelectedDetail({ ...selectedCollectionRequest,
      collection: { name: "environmentActionRuns", cursor } });
    const first = await read();
    let cursor = first.collectionPage!.nextCursor!;
    for (let i = 1; i < actionRuns.length; i++) {
      const page = await read(cursor);
      expect(page.collectionPage!.values.environmentActionRuns?.map((run) => run.runId)).toEqual([String(i)]);
      cursor = page.collectionPage!.nextCursor!;
      if ([2, 4, 8].includes(i + 1)) expect.soft(mocks.getThreadOverlayState, `${i + 1} pages`).toHaveBeenCalledTimes(1);
    }
    mocks.readEnvironmentActionRunsVersion.mockReturnValue("second");
    mocks.getThreadOverlayState.mockResolvedValue({ codexEnvironmentRuntime: { ...runtime, actionRuns: actionRuns.slice(1) } });
    await expect(read(first.collectionPage!.nextCursor)).rejects.toMatchObject({ code: "navigation_cursor_expired" });
  });

  it("shares stable history reads across interleaved selected windows", async () => {
    const service = new NavigationDetailService({
      getThreadInfo: () => undefined, getCachedThreadSummary: ({ threadId }: { threadId: string }) => thread(threadId),
    } as unknown as DesktopBackendRegistry);
    mocks.readEnvironmentActionRunsVersion.mockReturnValue("stable");
    mocks.getThreadOverlayState.mockImplementation(async ({ threadId }) => ({ codexEnvironmentRuntime: { executionTarget: "local",
      actionRuns: [0, 1].map((i) => ({ runId: String(i), actionId: "dev", actionName: "Dev", command: "dev",
        startedAt: i, status: "exited", output: threadId + "\u0001".repeat(32_000) })) } }));
    const cursors = new Map<string, string | undefined>();
    for (const run of [0, 1]) {
      for (const threadId of ["a", "b", "c", "d"]) {
        const { collectionPage } = await service.readSelectedDetail({ protocol: 2, ref: { backend: "codex", threadId },
          collection: { name: "environmentActionRuns", cursor: cursors.get(threadId) } });
        expect(collectionPage?.values.environmentActionRuns?.map((row) => [row.runId, row.output?.[0]])).toEqual([[String(run), threadId]]);
        cursors.set(threadId, collectionPage?.nextCursor);
      }
    }
    expect(mocks.getThreadOverlayState).toHaveBeenCalledTimes(cursors.size);
  });

  it("keeps selection ready and returns every environment action run in bounded pages", async () => {
    const actionRuns = Array.from({ length: 7 }, (_, index) => ({
      runId: String(index), actionId: "dev", actionName: "Dev", command: "pnpm dev",
      startedAt: index, status: "exited" as const, output: "\n".repeat(32_000),
    }));
    const runtime = { executionTarget: "local" as const, actionRuns };
    const { detail, request, service } = await selectedWithSubAgents({ backend: "claude", codexEnvironmentRuntime: runtime });
    expect(detail.thread?.codexEnvironmentRuntime?.actionRuns).toEqual(actionRuns.map(({ output: _output, ...run }) => run));
    for (const bytes of [8_000, 16_000]) {
      const smaller = { ...runtime, actionRuns: actionRuns.map((run) => ({ ...run, output: run.output.slice(0, bytes) })) };
      const result = await selectedWithSubAgents({ backend: "claude", codexEnvironmentRuntime: smaller });
      expect(Buffer.byteLength(JSON.stringify(result.detail))).toBe(Buffer.byteLength(JSON.stringify(detail)));
    }
    mocks.getThreadOverlayState.mockResolvedValue({ codexEnvironmentRuntime: runtime });
    const received = [];
    let cursor: string | undefined;
    do {
      const page = await service.readSelectedDetail({ ...request, collection: { name: "environmentActionRuns", cursor } });
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
      expect(page.collectionPage?.revision).toBe(detail.collections?.find(({ name }) => name === "environmentActionRuns")?.revision);
      received.push(...page.collectionPage!.values.environmentActionRuns!);
      cursor = page.collectionPage!.nextCursor;
    } while (cursor);
    expect(received).toEqual(actionRuns);
  });

  it("reports an in-flight checkout retry during an exact detail refresh", async () => {
    const repositoryPath = mkdtempSync(path.join(os.tmpdir(), "pwragent-restore-detail-"));
    const worktreePath = path.join(repositoryPath, "missing");
    const progress = { worktreePath, repositoryPath, hibernatedAt: 1, restoring: true, restorePhase: "checkout" as const };
    try {
      const { detail } = await selectedWithSubAgents({
        linkedDirectories: [{ id: "worktree", kind: "worktree", path: repositoryPath, worktreePath, label: "Fixture" }],
        checkoutHibernation: { restoring: true, progress, restoreFailure: { worktreePath, message: "Previous refusal" } },
      });
      expect(detail.thread?.workspaceHibernated).toEqual(progress);
      expect(detail.thread?.workspaceMissing).toBeUndefined();
    } finally {
      rmSync(repositoryPath, { recursive: true, force: true });
    }
  });

  it("reads the selected PR-less thread's primary repository from its checkout", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "pwragent-selected-repo-"));
    try {
      await runGitCommand(cwd, ["init", "-b", "main"]);
      await runGitCommand(cwd, ["remote", "add", "origin", "https://github.com/fixture/current.git"]);
      const { detail } = await selectedWithSubAgents({ linkedDirectories: [
        { id: "primary", kind: "local", label: "Primary", path: cwd },
      ] });
      expect(detail.thread?.primaryGitRepository).toBe("github.com/fixture/current");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  const liveMonitor: ThreadSubAgentSummary = {
    monitorId: "monitor-live", task: "Watch the release", status: "running", createdAt: 0, updatedAt: 1,
  };

  function failedMonitors(count: number, task: string): ThreadSubAgentSummary[] {
    return Array.from({ length: count }, (_, index) => ({
      monitorId: `monitor-failed-${index}`, task, status: index % 2 === 0 ? "failed" : "failure",
      createdAt: index + 1, updatedAt: index + 1, completedAt: index + 1,
    }));
  }

  it("keeps selected configuration readable as failed monitor history grows", async () => {
    // The composer preview fits on the wire regardless of history length and
    // task text. Old failures cannot displace a monitor that is still running.
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 300 }),
      fc.integer({ min: 1, max: 2_000 }),
      fc.constantFrom("a", "é", "💡", "\"\\\n"),
      async (count, length, text) => {
        mocks.cards = [liveMonitor, ...failedMonitors(count, text.repeat(length))];
        const { detail } = await selectedWithSubAgents();
        expect(detail.thread?.activeSubAgents).toContainEqual(expect.objectContaining(liveMonitor));
        expect(detail.collections).toContainEqual(expect.objectContaining({ name: "subAgents", count: count + 1 }));
      },
    ), { numRuns: 40, examples: [[258, 500, "💡"]] });
  });

  async function checkClaudeFailureTransition(count: number, failureDelay: number) {
    const worker: ThreadSubAgentSummary = { ...liveMonitor, monitorId: "claude-native:long-running", backend: "claude" };
    const earlierFailures = failedMonitors(count, "Earlier failure").map((card) => ({
      ...card, monitorId: `claude-native:${card.monitorId}`, backend: "claude" as const,
    }));
    mocks.cards = [worker, ...earlierFailures];
    const { detail: running } = await selectedWithSubAgents({ backend: "claude" });
    expect(running.thread?.activeSubAgents?.[0]).toMatchObject({ monitorId: worker.monitorId, status: "running" });

    const failedAt = count + failureDelay;
    mocks.cards[0] = { ...worker, status: "failure", completedAt: failedAt, updatedAt: failedAt };
    // Updating an old card's accounting does not make its failure new.
    earlierFailures.at(-1)!.updatedAt = failedAt + 1;
    const { detail: failed } = await selectedWithSubAgents({ backend: "claude" });
    expect(failed.thread?.activeSubAgents).toHaveLength(32);
    expect(failed.thread?.activeSubAgents?.[0]).toMatchObject({ monitorId: worker.monitorId, status: "failure" });
  }

  it("ranks Claude failure alerts by completion after a running worker fails", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 32, max: 55 }), fc.integer({ min: 1, max: 100 }),
      checkClaudeFailureTransition), { numRuns: 25 });
  });

  it("shows a long-running Claude worker that fails after 32 later-started workers", async () => {
    await checkClaudeFailureTransition(32, 1);
  });

  async function checkLiveWorkerAtResponseBoundary(headroom: number, taskUnit: string) {
    const worker = { ...liveMonitor, task: taskUnit.repeat(512), monitorThreadId: "worker-thread", monitorTurnId: "worker-turn" };
    mocks.cards = [worker, ...failedMonitors(1, "Old alert")];
    const primaryOnly = [{ id: "primary", kind: "local" as const, label: "primary", path: "/repo/primary" }];
    const status = { currentBranch: "main", recentCommits: [{ sha: "12345678", shortSha: "1234567", subject: "" }] };
    const { detail } = await selectedWithSubAgents({ gitStatus: status, linkedDirectories: primaryOnly });
    const core = { ...detail, thread: { ...detail.thread, activeSubAgents: [] } };
    const coreBytes = Buffer.byteLength(JSON.stringify(core));
    status.recentCommits[0]!.subject = "a".repeat(NAVIGATION_QUERY_MAX_RESULT_BYTES - coreBytes - headroom);
    const { detail: nearLimit } = await selectedWithSubAgents({ gitStatus: status, linkedDirectories: primaryOnly });
    const shown = nearLimit.thread?.activeSubAgents?.[0];
    expect(shown).toMatchObject({ monitorId: worker.monitorId, monitorThreadId: worker.monitorThreadId, monitorTurnId: worker.monitorTurnId });
    expect(shown?.task.startsWith(taskUnit)).toBe(true);
    expect(shown?.task.endsWith("…")).toBe(true);
  }

  it("preserves live stop controls when workspace metadata leaves little room for escaped or multibyte labels", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 700, max: 900 }), fc.constantFrom("💡", "\"\\\n", "\0"),
      checkLiveWorkerAtResponseBoundary), { numRuns: 25 });
  });

  it("keeps a live stop control when its escaped title alone would exceed the remaining budget", async () => {
    await checkLiveWorkerAtResponseBoundary(750, "\0");
  });

  it("shortens an escaped live label before admitting a short failed alert", async () => {
    await checkLiveWorkerAtResponseBoundary(750, "\"\\\n");
  });

  it.each([-1, 0, 1])("advertises an omitted native worker only while the Sub-agents panel can display it (%i ms at the cutoff)", async (ageDelta) => {
    const now = 1_800_100_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const completedAt = now - CODEX_NATIVE_SUBAGENT_PANEL_RETENTION_MS + ageDelta;
    const native: ThreadSubAgentSummary = {
      monitorId: "claude-native:finished", backend: "claude", task: "Native task", status: "failure",
      createdAt: completedAt - 1, completedAt, updatedAt: now,
    };
    mocks.cards = [...failedMonitors(32, "Newer failure").map((card) => ({ ...card,
      createdAt: now - 1000, completedAt: now - 500, updatedAt: now - 500,
    })), native];
    const { detail, request } = await selectedWithSubAgents({ backend: "claude" });
    expect(detail.thread?.activeSubAgentsIncomplete).toBe(true);
    expect(detail.thread?.activeSubAgents?.some((row) => row.monitorId === native.monitorId)).toBe(false);

    const stored = mockSubAgentReads(() => ({
      ...request.ref, executionMode: "full-access", extraLinkedDirectories: [], subAgents: mocks.cards,
    }));
    const panel = await readThreadSubAgentPanel({
      demand: { resource: "subagents", subAgentLens: "harness" }, now, storedRevision: 0,
      live: { monitorIds: [], cards: [] },
      reader: {
        counts: (read) => stored.readThreadSubAgentLensCounts({ ...request.ref, ...read }),
        page: (read) => stored.listThreadSubAgentLensPage({ ...request.ref, ...read }),
      },
    });
    const nativeVisible = panel.subAgents.some((card) => card.monitorId === native.monitorId);
    expect(nativeVisible).toBe(ageDelta >= 0);
    expect(detail.thread?.activeSubAgentsMoreInPanel).toBe(nativeVisible ? true : undefined);
  });

  it("opens a thread with 981 completed gates and 141 failed monitors while preserving paged tasks", async () => {
    const failed = failedMonitors(141, "💡".repeat(300));
    const gates: ThreadSubAgentSummary[] = Array.from({ length: 981 }, (_, index) => ({
      monitorId: `system:token-miser:gate-${index}`, task: "Gate Code Mode output", status: "success",
      createdAt: index + 300, updatedAt: index + 300, completedAt: index + 300,
    }));
    const branches = Array.from({ length: 100 }, (_, index) => `feature/release-metadata-and-workspace-${index}`);
    const baseBranches = branches.map((branch) => `origin/${branch}`);
    const gitStatus = {
      currentBranch: "main", branches, handoffBranches: branches, baseBranches,
      branchDetails: branches.map((name) => ({ name, lastCommitAt: 1_800_000_000 })),
      baseBranchDetails: baseBranches.map((name) => ({ name, lastCommitAt: 1_800_000_000 })),
    };
    mocks.cards = [liveMonitor, ...failed, ...gates];
    const { service, detail, request } = await selectedWithSubAgents({ gitStatus });
    expect(detail.workspaceDirectories?.map((directory) => directory.gitStatus)).toEqual([gitStatus, gitStatus, gitStatus]);
    expect(detail.thread?.activeSubAgents).toContainEqual(expect.objectContaining(liveMonitor));
    const latestFailure = detail.thread?.activeSubAgents?.find((card) => card.monitorId === failed.at(-1)?.monitorId);
    expect(latestFailure?.task).toBe(`${"💡".repeat(255)}…`);
    expect(detail.thread?.activeSubAgents?.some((card) => card.status === "success")).toBe(false);
    expect(detail.thread?.activeSubAgentsIncomplete).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(detail.thread?.activeSubAgents))).toBeLessThanOrEqual(32 * 1024);
    const cards: ThreadSubAgentSummary[] = [];
    let cursor: string | undefined;
    do {
      const response = await service.readSelectedDetail({ ...request, collection: { name: "subAgents", cursor } });
      expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
      cards.push(...response.collectionPage!.values.subAgents!);
      cursor = response.collectionPage?.nextCursor;
    } while (cursor);
    expect(cards).toEqual(mocks.newestFirst(mocks.cards));
  });

  it("pages every attachment from the owner overlay with canonical PR status", async () => {
    const prs: PrSummary[] = Array.from({ length: 119 }, (_, index) => ({
      provider: "github.com", org: "fixture", repo: "repo", number: index + 1,
      url: `https://github.com/fixture/repo/pull/${index + 1}`, state: "passing",
    }));
    mocks.getThreadOverlayState.mockResolvedValue({ prs });
    const current = prs.at(-1)!;
    const canonical: PrSummary = { ...current, state: "closed", lifecycleState: "closed" };
    const service = new NavigationDetailService({
      getThreadInfo: () => undefined,
      getCachedThreadSummary: () => ({ ...thread("selected"), prs: prs.slice(0, 16) }),
      canonicalizeNavigationThreadPullRequests: async (threads: NavigationThreadSummary[]) =>
        threads.map((entry) => ({
          ...entry, prs: entry.prs?.map((pr) => pr.url === canonical.url ? canonical : pr),
        })),
    } as unknown as DesktopBackendRegistry);
    const request = { ...selectedCollectionRequest, collection: { name: "prs" as const } };
    const first = await service.readSelectedDetail(request);
    expect(first.collectionPage?.values.prs).toEqual(prs.slice(0, 100));
    expect(first.collectionPage?.complete).toBe(false);
    const nextRequest = { ...request, collection: { ...request.collection, cursor: first.collectionPage?.nextCursor } };
    const second = await service.readSelectedDetail(nextRequest);
    expect(second.collectionPage?.values.prs).toEqual([...prs.slice(100, -1), canonical]);
    expect(second.collectionPage?.complete).toBe(true);
    expect(mocks.projectNavigationThreadDetail).not.toHaveBeenCalled();
    mocks.getThreadOverlayState.mockResolvedValue({ prs: prs.slice(1) });
    await expect(service.readSelectedDetail(nextRequest)).rejects.toMatchObject({ code: "navigation_cursor_expired" });
  });

  it.each([false, true])("bounds selected Git reads and keeps directory order and revision after out-of-order completion (peer wakes: %s)", async (includePendingWakes) => {
    const selected = thread("selected");
    selected.linkedDirectories = Array.from({ length: 9 }, (_, index) => ({ id: String(index), kind: "local", label: String(index), path: `/repo/${index}` }));
    mocks.projectNavigationThreadDetail.mockResolvedValue(selected);
    const project = vi.fn(async () => ({ wakes: [] }));
    navigationDetail.setNavigationDetailPendingWakesProjector(project);
    const releases = new Map<string, () => void>();
    let active = 0;
    let peak = 0;
    let gated = true;
    const read = vi.fn(async (cwd: string) => {
      active += 1;
      peak = Math.max(peak, active);
      if (gated) await new Promise<void>((resolve) => releases.set(cwd, resolve));
      active -= 1;
      return { currentBranch: cwd };
    });
    const registry = {
      getThreadInfo: () => undefined,
      getCachedThreadSummary: () => selected,
      getQueuedExecutionModeForThread: () => undefined,
      canonicalizeNavigationThreadPullRequests: async (threads: unknown[]) => threads,
      hydrateThreadGitWorkingStates: async (threads: unknown[]) => threads,
      readSelectedWorkspaceGitStatus: read,
      listLiveTokenMiserSubAgents: () => [], readLiveSubAgentRevisionSource: () => [],
      readCheckoutHibernation: () => ({ restoring: false }),
      mergeLiveTokenMiserSubAgents: (_id: string, cards: unknown[]) => cards,
    } as unknown as DesktopBackendRegistry;
    const service = new NavigationDetailService(registry);
    const request = { protocol: 2 as const, ref: { backend: "codex" as const, threadId: "selected" }, includeWorkspaceConfiguration: true };
    const options = { includePendingWakes };
    const pending = service.readSelectedDetail(request, options);
    await vi.waitFor(() => expect(releases.size).toBe(4));
    if (includePendingWakes) expect(project).toHaveBeenCalledExactlyOnceWith(request.ref, mocks.prWatches);
    else expect(project).not.toHaveBeenCalled();
    expect(mocks.listActiveThreadPrStatusWatches).toHaveBeenCalledExactlyOnceWith(request.ref);
    releases.get("/repo/3")!();
    await vi.waitFor(() => expect(releases.has("/repo/4")).toBe(true));
    gated = false;
    for (const release of releases.values()) release();
    const result = await pending;
    expect(result.thread?.pendingWakes).toEqual(includePendingWakes ? [] : undefined);
    expect(peak).toBe(4);
    expect(result.workspaceDirectories?.map((directory) => directory.key)).toEqual(selected.linkedDirectories.map((directory) => directory.id));
    const unchanged = await service.readSelectedDetail({ ...request, knownRevision: result.revision }, options);
    expect(unchanged).toMatchObject({ unchanged: true, revision: result.revision });
    read.mockRejectedValueOnce(new Error("git failed"));
    await expect(service.readSelectedDetail(request, options)).rejects.toThrow("git failed");
    read.mockClear();
    selected.linkedDirectories = Array.from({ length: 101 }, (_, index) => ({
      id: String(index), kind: "local" as const, label: String(index), path: `/repo/${index}`,
    }));
    const bounded = await service.readSelectedDetail(request, options);
    expect(bounded.workspaceDirectories).toHaveLength(100);
    expect(bounded.workspaceDirectoriesIncomplete).toBe(true);
    expect(read).toHaveBeenCalledTimes(100);
  });

  it.each([
    { offset: 0, complete: false },
    { offset: 8, complete: false },
    { offset: 98, complete: false },
    { offset: 0, complete: true },
    { offset: 8, complete: true },
    { offset: 98, complete: true },
  ])("fits exactly at the byte budget and stops one byte over at $offset (complete:$complete)", async ({ offset, complete }) => {
    const service = selectedCollectionService();
    for (const over of [0, 1]) {
      mocks.cards = Array.from({ length: offset + (complete ? 2 : 3) }, (_, index) => ({
        monitorId: `card-${index}`, task: "é💡\"\\\n", status: "success" as const,
        createdAt: -index, updatedAt: 1, lastMessage: index > offset + 1 ? "tail".repeat(100) : "",
      }));
      const baseline = await service.readSelectedDetail(selectedCollectionRequest);
      const candidate = { ...baseline, collectionPage: { ...baseline.collectionPage!,
        values: { subAgents: mocks.cards.slice(offset, offset + 2) }, complete,
        nextCursor: complete ? undefined : collectionCursor(offset + 2, baseline.revision),
      } };
      const padding = NAVIGATION_QUERY_MAX_RESULT_BYTES - Buffer.byteLength(JSON.stringify(candidate)) + over;
      mocks.cards[offset + 1]!.lastMessage = "x".repeat(padding);
      // Padding changes the revision, whose SHA-256 encoding keeps the same length.
      const first = await service.readSelectedDetail(selectedCollectionRequest);
      const response = await service.readSelectedDetail({ ...selectedCollectionRequest,
        collection: { name: "subAgents", cursor: collectionCursor(offset, first.revision) },
      });
      const taken = over === 0 ? 2 : 1;
      expect(response.collectionPage?.values.subAgents).toEqual(mocks.cards.slice(offset, offset + taken));
      expect(response.collectionPage?.complete).toBe(complete && over === 0);
      expect(response.collectionPage?.nextCursor).toBe(complete && over === 0
        ? undefined : collectionCursor(offset + taken, response.revision));
      const bytes = Buffer.byteLength(JSON.stringify(response));
      if (over === 0) expect(bytes).toBe(NAVIGATION_QUERY_MAX_RESULT_BYTES);
      else expect(bytes).toBeLessThan(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    }
  });

  it.each([1, 2])("rejects a single oversized record with %i records remaining", async (count) => {
    const service = selectedCollectionService();
    mocks.cards = Array.from({ length: count }, (_, index) => ({
      monitorId: `card-${index}`, task: "task", status: "success" as const,
      createdAt: -index, updatedAt: 1, lastMessage: index > 0 ? "tail".repeat(100) : "",
    }));
    const baseline = await service.readSelectedDetail(selectedCollectionRequest);
    const candidate = { ...baseline, collectionPage: { ...baseline.collectionPage!,
      values: { subAgents: mocks.cards.slice(0, 1) }, complete: count === 1,
      nextCursor: count === 1 ? undefined : collectionCursor(1, baseline.revision),
    } };
    mocks.cards[0]!.lastMessage = "x".repeat(NAVIGATION_QUERY_MAX_RESULT_BYTES - Buffer.byteLength(JSON.stringify(candidate)));
    const exact = await service.readSelectedDetail(selectedCollectionRequest);
    expect(exact.collectionPage?.values.subAgents).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    mocks.cards[0]!.lastMessage += "x";
    await expect(service.readSelectedDetail(selectedCollectionRequest)).rejects.toMatchObject({
      code: "navigation_item_too_large", message: "[navigation_item_too_large] One selected collection record exceeds the result budget.",
    });
  });

  it("serializes only a linear number of bytes when sizing 100 large collection records", async () => {
    mocks.cards = Array.from({ length: 100 }, (_, index) => ({
      monitorId: `card-${index}`, task: "task", status: "success" as const,
      createdAt: -index, updatedAt: 1, lastMessage: "x".repeat(2400),
    }));
    const service = selectedCollectionService();
    const stringify = vi.spyOn(JSON, "stringify");
    let serializedBytes = 0;
    let response;
    try {
      response = await service.readSelectedDetail(selectedCollectionRequest);
      serializedBytes = stringify.mock.results.reduce((sum, result) =>
        sum + (result.type === "return" && typeof result.value === "string" ? Buffer.byteLength(result.value) : 0), 0);
    } finally {
      stringify.mockRestore();
    }
    expect(response.collectionPage?.values.subAgents).toHaveLength(100);
    expect(response.collectionPage?.complete).toBe(true);
    // Includes the mock store's full-card revision hash as well as page sizing.
    expect(serializedBytes).toBeLessThan(3 * NAVIGATION_QUERY_MAX_RESULT_BYTES);
  });

  it("keeps empty collection pages complete without a cursor", async () => {
    const service = selectedCollectionService();
    const empty = await service.readSelectedDetail(selectedCollectionRequest);
    expect(empty.collectionPage).toMatchObject({ values: { subAgents: [] }, complete: true });
    expect(empty.collectionPage).not.toHaveProperty("nextCursor");
    const end = await service.readSelectedDetail({ ...selectedCollectionRequest,
      collection: { name: "subAgents", cursor: collectionCursor(0, empty.revision) },
    });
    expect(end).toEqual(empty);
  });

  it("counts UTF-8 and escaped string records in overlay collections", async () => {
    const service = selectedCollectionService();
    const values = ["é💡\"\\\n", "", "tail".repeat(100)];
    mocks.getThreadOverlayState.mockResolvedValue({ subthreadOrder: values });
    const request = { ...selectedCollectionRequest, collection: { name: "subthreadOrder" as const } };
    const baseline = await service.readSelectedDetail(request);
    const candidate = { ...baseline, collectionPage: { ...baseline.collectionPage!,
      values: { subthreadOrder: values.slice(0, 2) }, complete: false,
      nextCursor: collectionCursor(2, baseline.revision),
    } };
    values[1] = "x".repeat(NAVIGATION_QUERY_MAX_RESULT_BYTES - Buffer.byteLength(JSON.stringify(candidate)));
    const exact = await service.readSelectedDetail(request);
    expect(exact.collectionPage?.values.subthreadOrder).toEqual(values.slice(0, 2));
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    values[1] += "x";
    const over = await service.readSelectedDetail(request);
    expect(over.collectionPage?.values.subthreadOrder).toEqual(values.slice(0, 1));
    expect(over.collectionPage?.complete).toBe(false);
    expect(over.collectionPage?.nextCursor).toBe(collectionCursor(1, over.revision));
  });

  it("reads defaults and only the selected launchpad without enumerating navigation", async () => {
    const service = new NavigationDetailService({} as DesktopBackendRegistry);
    const defaults = await service.readLaunchpadConfig({ protocol: 2 });
    expect(defaults.defaults).toEqual({ backend: "codex", executionMode: "default" });
    expect(mocks.getDirectoryLaunchpad).not.toHaveBeenCalled();
    expect(mocks.reconcileNavigationSnapshot).not.toHaveBeenCalled();
    mocks.getDirectoryLaunchpad.mockResolvedValue({ directoryKey: "chosen", prompt: "selected draft" });
    const selected = await service.readLaunchpadConfig({ protocol: 2, directoryKey: "chosen" });
    expect(mocks.getDirectoryLaunchpad).toHaveBeenCalledExactlyOnceWith({ directoryKey: "chosen" });
    expect(selected.launchpad?.directoryKey).toBe("chosen");
    expect(JSON.stringify(selected)).not.toContain("selected draft");
    const unchanged = await service.readLaunchpadConfig({ protocol: 2, directoryKey: "chosen", knownRevision: selected.revision });
    expect(unchanged.unchanged).toBe(true);
    expect(unchanged.defaults).toBeUndefined();
    expect(unchanged.launchpad).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(unchanged))).toBeLessThan(1024);
  });

  it("loads environment and branch choices only for the selected owner directory", async () => {
    const readSelectedWorkspaceGitStatus = vi.fn(async () => ({ currentBranch: "feature", branches: ["main", "feature"] }));
    const service = new NavigationDetailService({ readSelectedWorkspaceGitStatus } as unknown as DesktopBackendRegistry);
    mocks.getDirectoryLaunchpad.mockResolvedValue({ directoryKey: "chosen", directoryPath: "/owner/repo", prompt: "private draft" });
    mocks.listCodexEnvironmentOptions.mockResolvedValue([{ id: "env", name: "Owner environment", actions: [] }]);
    const response = await service.readLaunchpadConfig({ protocol: 2, directoryKey: "chosen" });
    expect(response.launchpad?.codexEnvironmentOptions).toEqual([{ id: "env", name: "Owner environment", actions: [] }]);
    expect(response.directoryGitStatus?.branches).toEqual(["main", "feature"]);
    expect(mocks.listCodexEnvironmentOptions).toHaveBeenCalledExactlyOnceWith("/owner/repo");
    expect(response.gitStatusFetchedAt).toEqual(expect.any(Number));
    const unchanged = await service.readLaunchpadConfig({ protocol: 2, directoryKey: "chosen", knownRevision: response.revision });
    expect(unchanged.unchanged).toBe(true);
    expect(unchanged.gitStatusFetchedAt).toBeUndefined();
    expect(JSON.stringify(response)).not.toContain("private draft");
    mocks.getDirectoryLaunchpad.mockResolvedValue({ directoryKey: "viewer", directoryPath: "/same/path", federationTarget: { scope: "remote", instanceId: "peer" } });
    await service.readLaunchpadConfig({ protocol: 2, directoryKey: "viewer" });
    expect(mocks.listCodexEnvironmentOptions).toHaveBeenCalledTimes(2);
    expect(readSelectedWorkspaceGitStatus).toHaveBeenCalledTimes(2);
  });

  it("hydrates environment choices for selected detail built from a CWD-only summary", async () => {
    const options = [{ id: "env", name: "Owner environment", actions: [] }];
    mocks.listCodexEnvironmentOptions.mockResolvedValue(options);
    const { detail } = await selectedWithSubAgents({ linkedDirectories: [
      { id: "workspace", label: "Repo", kind: "local", path: "/owner/repo" },
    ] });
    expect(detail.thread?.codexEnvironmentOptions).toEqual(options);
    expect(mocks.listCodexEnvironmentOptions).toHaveBeenCalledExactlyOnceWith("/owner/repo");
  });

  it("rejects oversized configuration without truncating action metadata", async () => {
    const service = new NavigationDetailService({} as DesktopBackendRegistry);
    mocks.getDirectoryLaunchpad.mockResolvedValue({ directoryKey: "chosen", agent: { name: "owner", instructions: "x".repeat(252 * 1024) } });
    await expect(service.readLaunchpadConfig({ protocol: 2, directoryKey: "chosen" }, { includeLocalAgentDraft: true }))
      .rejects.toMatchObject({ code: "navigation_item_too_large" });
    expect((await service.readLaunchpadConfig({ protocol: 2, directoryKey: "chosen" })).launchpad?.agent).toBeUndefined();
  });

  it("loads authoritative selected detail independently of a row page", async () => {
    const selected = thread("selected");
    selected.linkedDirectories = [{ id: "selected-repo", kind: "local", label: "Selected", path: "/repo/selected" }];
    selected.queuedTurns = [{ queueEntryId: "independent", origin: "manual", displayText: "Private FIFO", createdAt: 1, position: 0 }];
    const cards = Array.from({ length: 738 }, (_, index) => ({
      monitorId: `monitor-${index}`, task: "Historical task", status: "success" as const,
      createdAt: index, updatedAt: index, lastMessage: "result".repeat(350),
    }));
    mocks.cards = cards;
    selected.agent = {
      name: "Operator",
      instructions: "exact detail only",
      instructionLineCount: 1,
      instructionsTooLong: false,
      updatedAt: 1,
    };
    mocks.projectNavigationThreadDetail.mockResolvedValue(selected);
    const registry = {
      readSelectedWorkspaceGitStatus: vi.fn(async () => ({ currentBranch: "feature", handoffBranches: ["main"] })),
      getThreadInfo: () => undefined,
      getCachedThreadSummary: vi.fn(() => undefined),
      resolveThread: vi.fn(async () => thread("selected")),
      getQueuedExecutionModeForThread: vi.fn(() => undefined),
      getQueuedTurnsSnapshot: vi.fn(() => { throw new Error("FIFO must remain independent"); }),
      hydrateThreadGitWorkingStates: vi.fn(async (threads) => threads),
      canonicalizeNavigationThreadPullRequests: vi.fn(async (threads) => threads),
      mergeLiveTokenMiserSubAgents: (_id: string, persisted: unknown[]) => persisted ?? [],
      listLiveTokenMiserSubAgents: () => [],
      readLiveSubAgentRevisionSource: () => [],
      readCheckoutHibernation: () => ({ restoring: false }),
    } as unknown as DesktopBackendRegistry;
    const service = new NavigationDetailService(registry);
    const first = await service.readSelectedDetail({
      protocol: 2,
      ref: { backend: "codex", threadId: "selected" },
    });

    expect(first).toMatchObject({
      identity: "present",
      readiness: "ready",
      thread: {
        id: "selected",
        agent: { instructions: "exact detail only" },
      },
    });
    expect(mocks.reconcileNavigationSnapshot).not.toHaveBeenCalled();
    expect(mocks.projectNavigationThreadDetail).toHaveBeenCalledOnce();
    expect(first.thread).not.toHaveProperty("queuedTurns");
    expect(first.thread).not.toHaveProperty("subAgents");
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    expect(first.collections).toContainEqual(expect.objectContaining({ name: "subAgents", count: 738 }));
    const hydratedBefore = vi.mocked(registry.hydrateThreadGitWorkingStates).mock.calls.length;
    let cursor: string | undefined;
    const monitors: string[] = [];
    do {
      const response = await service.readSelectedDetail({ protocol: 2, ref: first.ref, collection: { name: "subAgents", cursor } });
      expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
      expect(response.thread).toBeUndefined();
      monitors.push(...response.collectionPage!.values.subAgents!.map((agent) => agent.monitorId));
      cursor = response.collectionPage!.nextCursor;
      expect(response.collectionPage!.complete).toBe(!cursor);
    } while (cursor);
    expect(monitors).toEqual(cards.map((agent) => agent.monitorId).reverse());
    expect(registry.hydrateThreadGitWorkingStates).toHaveBeenCalledTimes(hydratedBefore);
    expect(registry.getQueuedTurnsSnapshot).not.toHaveBeenCalled();
    await service.readSelectedDetail({ protocol: 2, ref: { backend: "codex", threadId: "selected" }, probeWorkingStates: true });
    expect(registry.hydrateThreadGitWorkingStates).toHaveBeenLastCalledWith(expect.any(Array), { probeMissing: true });
    const unchanged = await service.readSelectedDetail({
      protocol: 2,
      ref: { backend: "codex", threadId: "selected" },
      knownRevision: first.revision,
    });
    expect(unchanged).toMatchObject({ unchanged: true });
    expect(unchanged.thread).toBeUndefined();
    expect(registry.readSelectedWorkspaceGitStatus).not.toHaveBeenCalled();
    const workspace = await service.readSelectedDetail({ protocol: 2, ref: first.ref,
      includeWorkspaceConfiguration: true, knownRevision: first.revision });
    expect(workspace.unchanged).not.toBe(true);
    expect(workspace.workspaceDirectories).toEqual([{ key: "selected-repo", label: "Selected", path: "/repo/selected",
      gitStatus: { currentBranch: "feature", handoffBranches: ["main"] } }]);
    expect(registry.readSelectedWorkspaceGitStatus).toHaveBeenCalledExactlyOnceWith("/repo/selected");
  });

  it("keeps live Token Miser parent links through selected-detail refresh and paging", async () => {
    const selected = thread("selected");
    const persisted = Array.from({ length: 101 }, (_, index) => ({
      monitorId: `historical-${index}`, task: "Historical helper", status: "success" as const,
      createdAt: index, updatedAt: index,
    }));
    const live = {
      monitorId: "system:token-miser:live", task: "Evaluate output", status: "success" as const,
      createdAt: 200, updatedAt: 200, parentTurnId: "running-turn",
    };
    const liveAgents = new Map([[live.monitorId, live]]);
    mocks.cards = persisted;
    mocks.projectNavigationThreadDetail.mockResolvedValue(selected);
    const ledger = usageLedgerStandIn({
      subAgentMonitorService: { liveCodexNativeSubAgentUsageRecords: new Map() },
      subAgents: new Map([[selected.id, liveAgents]]),
    });
    const registry = {
      getThreadInfo: () => undefined,
      getCachedThreadSummary: () => selected,
      getQueuedExecutionModeForThread: () => undefined,
      canonicalizeNavigationThreadPullRequests: async (threads: unknown[]) => threads,
      hydrateThreadGitWorkingStates: async (threads: unknown[]) => threads,
      mergeLiveTokenMiserSubAgents: ledger.mergeLiveTokenMiserSubAgents.bind(ledger),
      listLiveTokenMiserSubAgents: ledger.listLiveTokenMiserSubAgents.bind(ledger),
      readLiveSubAgentRevisionSource: ledger.readLiveSubAgentRevisionSource.bind(ledger),
      readCheckoutHibernation: () => ({ restoring: false }),
    } as unknown as DesktopBackendRegistry;
    const service = new NavigationDetailService(registry);
    const request = { protocol: 2 as const, ref: { backend: "codex" as const, threadId: selected.id } };
    const first = await service.readSelectedDetail(request);
    expect(first.collections).toContainEqual(expect.objectContaining({ name: "subAgents", count: 102 }));
    const page = await service.readSelectedDetail({ ...request, collection: { name: "subAgents" } });
    expect(page.collectionPage?.revision).toBe(first.collections?.find((entry) => entry.name === "subAgents")?.revision);
    expect(page.collectionPage?.values.subAgents).toContainEqual(live);
    const next = await service.readSelectedDetail({ ...request, collection: { name: "subAgents", cursor: page.collectionPage?.nextCursor } });
    expect(next.collectionPage?.complete).toBe(true);
    expect(next.collectionPage?.values.subAgents).toHaveLength(2);

    liveAgents.set(live.monitorId, { ...live, updatedAt: 201 });
    const refreshed = await service.readSelectedDetail({ ...request, knownRevision: first.revision });
    expect(refreshed.unchanged).toBe(true);
    expect(refreshed.collections?.find((entry) => entry.name === "subAgents")?.revision)
      .not.toBe(page.collectionPage?.revision);
    await expect(service.readSelectedDetail({ ...request, collection: { name: "subAgents", cursor: page.collectionPage?.nextCursor } }))
      .rejects.toMatchObject({ code: "navigation_cursor_expired" });
  });

  it("projects composer sub-agents without loading result or accounting history", async () => {
    const running = { monitorId: "running", task: "Watch the build", status: "running" as const,
      createdAt: 1, updatedAt: 2, monitorThreadId: "child", monitorTurnId: "turn" };
    const selected = thread("selected");
    const cards: ThreadSubAgentSummary[] = [
      { ...running, lastMessage: "large result".repeat(100_000),
        monitorUsage: { summary: "Large accounting summary".repeat(10_000), tokenUsage: { totalTokens: 1234 } } },
      ...Array.from({ length: 10_000 }, (_, index) => ({
        ...running, monitorId: `old-${index}`, status: "success" as const, completedAt: 2,
      })),
    ];
    mocks.cards = cards;
    mocks.projectNavigationThreadDetail.mockResolvedValue(selected);
    const service = new NavigationDetailService({
      getThreadInfo: () => undefined,
      getCachedThreadSummary: () => selected,
      getQueuedExecutionModeForThread: () => undefined,
      canonicalizeNavigationThreadPullRequests: async (threads: unknown[]) => threads,
      hydrateThreadGitWorkingStates: async (threads: unknown[]) => threads,
      mergeLiveTokenMiserSubAgents: (_id: string, persisted: unknown[]) => persisted,
      listLiveTokenMiserSubAgents: () => [],
      readLiveSubAgentRevisionSource: () => [],
      readCheckoutHibernation: () => ({ restoring: false }),
    } as unknown as DesktopBackendRegistry);
    const request = { protocol: 2 as const, ref: { backend: "codex" as const, threadId: selected.id } };
    const first = await service.readSelectedDetail(request);
    expect(first.thread?.activeSubAgents).toEqual([running]);
    expect(first.thread).not.toHaveProperty("subAgents");
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(4000);
    expect(mocks.getThreadOverlayState).not.toHaveBeenCalled();

    cards[0] = { ...cards[0]!, status: "success", completedAt: 3 };
    const completed = await service.readSelectedDetail({ ...request, knownRevision: first.revision });
    expect(completed.unchanged).not.toBe(true);
    expect(completed.thread?.activeSubAgents).toEqual([]);
  });

  it("projects the owner's active PR watches on selected detail only", async () => {
    const selected = thread("selected");
    const watch: ThreadPullRequestWatchSummary = {
      watchId: "watch-ci", backend: "codex", threadId: selected.id,
      prKey: "github.com/fixture/repo#7", prUrl: "https://github.com/fixture/repo/pull/7", prNumber: 7,
      headSha: "a".repeat(40), notifyOn: ["success", "failure"], createdAt: 1,
      failureHandledByAutoFix: false, kind: "checks",
    };
    mocks.prWatches = [watch];
    mocks.projectNavigationThreadDetail.mockResolvedValue(selected);
    const service = new NavigationDetailService({
      getThreadInfo: () => undefined,
      getCachedThreadSummary: () => selected,
      getQueuedExecutionModeForThread: () => undefined,
      canonicalizeNavigationThreadPullRequests: async (threads: unknown[]) => threads,
      hydrateThreadGitWorkingStates: async (threads: unknown[]) => threads,
      mergeLiveTokenMiserSubAgents: (_id: string, persisted: unknown[]) => persisted,
      listLiveTokenMiserSubAgents: () => [],
      readLiveSubAgentRevisionSource: () => [],
      readCheckoutHibernation: () => ({ restoring: false }),
    } as unknown as DesktopBackendRegistry);
    const request = { protocol: 2 as const, ref: { backend: "codex" as const, threadId: selected.id } };

    const first = await service.readSelectedDetail(request);
    expect(first.thread?.activePrWatches).toEqual([watch]);
    // The projection is per read: the stored navigation row is untouched.
    expect(selected).not.toHaveProperty("activePrWatches");
    expect(mocks.reconcileNavigationSnapshot).not.toHaveBeenCalled();

    mocks.prWatches = [];
    const stopped = await service.readSelectedDetail({ ...request, knownRevision: first.revision });
    expect(stopped.unchanged).not.toBe(true);
    expect(stopped.thread).not.toHaveProperty("activePrWatches");
  });

  it("skips wake readers locally and projects them for the existing federation detail request", async () => {
    const selected = thread("selected");
    mocks.projectNavigationThreadDetail.mockResolvedValue(selected);
    const service = new NavigationDetailService({
      getThreadInfo: () => undefined,
      getCachedThreadSummary: () => selected,
      getQueuedExecutionModeForThread: () => undefined,
      canonicalizeNavigationThreadPullRequests: async (threads: unknown[]) => threads,
      hydrateThreadGitWorkingStates: async (threads: unknown[]) => threads,
      mergeLiveTokenMiserSubAgents: (_id: string, cards: ThreadSubAgentSummary[]) => cards,
      listLiveTokenMiserSubAgents: () => [],
      readLiveSubAgentRevisionSource: () => [],
      readCheckoutHibernation: () => ({ restoring: false }),
    } as unknown as DesktopBackendRegistry);
    const monitor = { monitorId: "monitor-1", task: "Wait for CI", backend: "codex" as const,
      createdAt: 1, lastActivityAt: 2, pollIntervalSeconds: 60 };
    const readers = {
      prWatches: vi.fn(async () => []),
      prWatchHistory: vi.fn(async () => []),
      autoFix: vi.fn(async () => []),
      dependencies: vi.fn(async () => []),
      // A suspension with nothing waiting still reaches the peer viewer.
      scheduledActions: vi.fn(() => ({ actions: [], followUpsSuspended: true as const })),
      monitors: vi.fn(() => [monitor]),
      monitorWakesTripped: vi.fn(() => true),
      recentSubAgents: vi.fn(async () => []),
      backendTasks: vi.fn(async () => []),
      backendWakes: vi.fn(() => []),
      hold: vi.fn(async () => undefined),
      heldEntries: vi.fn(() => []),
    } satisfies ThreadPendingWakeReaders;
    const project = vi.fn(async (ref: PendingWakeThread, activePrWatches: readonly ThreadPullRequestWatchSummary[]) =>
      buildThreadPendingWakes(readers, ref, { endedLimit: 0, activePrWatches }));
    navigationDetail.setNavigationDetailPendingWakesProjector(project);
    const request = { protocol: 2 as const, ref: { backend: "codex" as const, threadId: selected.id } };
    const local = await service.readSelectedDetail(request);
    expect(local.thread).not.toHaveProperty("pendingWakes");
    expect(local.thread).not.toHaveProperty("pendingWakesIncomplete");
    expect(local.thread).not.toHaveProperty("pendingWakesFollowUpsSuspended");
    monitor.lastActivityAt = 3;
    const refreshed = await service.readSelectedDetail({ ...request, knownRevision: local.revision });
    expect(refreshed).toMatchObject({ revision: local.revision, unchanged: true });
    expect(project).not.toHaveBeenCalled();
    for (const reader of Object.values(readers)) expect(reader).not.toHaveBeenCalled();

    // Exercise the peer-serving bridge with the request old peers already send.
    // The projection option stays inside the owner, outside the signed request.
    vi.spyOn(navigationDetail, "getDesktopNavigationDetailService").mockReturnValue(service);
    vi.spyOn(backendRegistry, "getDesktopBackendRegistry").mockReturnValue({} as DesktopBackendRegistry);
    const { DesktopFederationRuntime, navigationInvalidationForLocalEvent } = await import("../federation/federation-runtime");
    expect(navigationInvalidationForLocalEvent({ backend: "codex", notification: {
      method: "thread/dependencies/updated", params: { threadId: selected.id, dependencyId: "dep-1" },
    } })?.notification).toMatchObject({ method: "navigation/invalidated", params: { threadId: selected.id, sourceMethod: "thread/dependencies/updated" } });
    const peer = new DesktopFederationRuntime().localBackend();
    mocks.listActiveThreadPrStatusWatches.mockClear();
    const detail = await peer.getNavigationSelectedDetail!(request);
    expect(detail.thread?.pendingWakes).toEqual([expect.objectContaining({ kind: "monitor", lastActivityAt: 3 })]);
    expect(detail.thread?.pendingWakesFollowUpsSuspended).toBe(true);
    expect(detail.thread?.pendingWakesMonitorWakesSuspended).toBe(true);
    expect(project).toHaveBeenCalledExactlyOnceWith(request.ref, mocks.prWatches);
    expect(mocks.listActiveThreadPrStatusWatches).toHaveBeenCalledExactlyOnceWith(request.ref);
    expect(readers.prWatches).not.toHaveBeenCalled();
    for (const [name, reader] of Object.entries(readers)) {
      if (name === "prWatchHistory" || name === "recentSubAgents" || name === "prWatches") expect(reader).not.toHaveBeenCalled();
      else expect(reader).toHaveBeenCalledTimes(1);
    }
    monitor.lastActivityAt = 4;
    const updated = await peer.getNavigationSelectedDetail!({ ...request, knownRevision: detail.revision });
    expect(updated.revision).not.toBe(detail.revision);
    expect(updated.thread?.pendingWakes).toEqual([expect.objectContaining({ lastActivityAt: 4 })]);
    expect(selected).not.toHaveProperty("pendingWakes");
    expect(await service.readSelectedDetail({ ...request, knownRevision: local.revision }))
      .toMatchObject({ revision: local.revision, unchanged: true });
    // Exercise sequential completed reads, which the query pool's in-flight
    // coalescing cannot protect. Both paths use the owner's production cache.
    vi.useFakeTimers();
    try {
      let builds = 0;
      const cache = new ThreadPendingWakesCache(async (ref, options) => {
        builds += 1;
        return await buildThreadPendingWakes(readers, ref, options);
      });
      navigationDetail.setNavigationDetailPendingWakesProjector((ref, activePrWatches) =>
        cache.read(ref, { endedLimit: 0, activePrWatches }));
      for (const reader of Object.values(readers)) reader.mockClear();
      for (let requestIndex = 0; requestIndex < 96; requestIndex += 1) await service.readSelectedDetail(request);
      expectPendingWakeReadBudget("local-detail-burst", { requests: 96, builds,
        sourceCalls: Object.values(readers).reduce((sum, reader) => sum + reader.mock.calls.length, 0) });
      for (let requestIndex = 0; requestIndex < 96; requestIndex += 1) {
        const projected = await peer.getNavigationSelectedDetail!(request);
        expect(projected.thread?.pendingWakes).toEqual([expect.objectContaining({ kind: "monitor" })]);
      }
      expectPendingWakeReadBudget("peer-detail-burst", { requests: 96, builds,
        sourceCalls: Object.values(readers).reduce((sum, reader) => sum + reader.mock.calls.length, 0) });
      cache.clear();
    } finally {
      vi.useRealTimers();
    }
    selected.title = "é".repeat(100_000);
    navigationDetail.setNavigationDetailPendingWakesProjector(async () => ({ wakes: Array.from({ length: 500 }, (_, index) => ({
      kind: "monitor", key: `monitor:${index}`, monitorId: String(index), monitorBackend: "codex",
      task: "x".repeat(600), createdAt: 1, lastActivityAt: 2, pollIntervalSeconds: 60, durable: false,
    })) }));
    const large = await peer.getNavigationSelectedDetail!(request);
    expect(large.identity).toBe("present");
    expect(large.thread?.pendingWakesIncomplete).toBe(true);
    expect(large.thread?.pendingWakes?.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
  });

  it("pages a complete FIFO projection with its own revision", () => {
    let entries: ThreadQueuedTurnSummary[] = Array.from(
      { length: 205 },
      (_, index) => ({
        queueEntryId: `queue-${index}`,
        origin: "manual",
        displayText: `Queued ${index}`,
        createdAt: index,
        position: index,
      }),
    );
    const registry = {
      getQueuedTurnsSnapshot: vi.fn(() => { throw new Error("Fleet FIFO enumeration is forbidden"); }),
      iterateQueuedTurnSummaries: vi.fn(() => entries),
      getQueuedExecutionModeForThread: vi.fn(() => undefined),
    } as unknown as DesktopBackendRegistry;
    const service = new NavigationDetailService(registry);
    const request = {
      protocol: 2 as const,
      ref: { backend: "codex" as const, threadId: "selected" },
    };
    const first = service.readQueueProjection(request);
    expect(registry.iterateQueuedTurnSummaries).toHaveBeenCalledWith(request.ref);
    expect(registry.getQueuedTurnsSnapshot).not.toHaveBeenCalled();
    expect(first.entries).toHaveLength(100);
    expect(first.complete).toBe(false);
    const second = service.readQueueProjection({
      ...request,
      cursor: first.nextCursor,
    });
    expect(second.entries).toHaveLength(100);
    const third = service.readQueueProjection({
      ...request,
      cursor: second.nextCursor,
    });
    expect(third.entries).toHaveLength(5);
    expect(third.complete).toBe(true);

    const unchanged = service.readQueueProjection({
      ...request,
      knownRevision: third.revision,
    });
    expect(unchanged).toMatchObject({
      complete: true,
      entries: [],
      unchanged: true,
    });

    entries = [...entries, {
      queueEntryId: "queue-new",
      origin: "manual",
      displayText: "new",
      createdAt: 999,
      position: 205,
    }];
    expect(() => service.readQueueProjection({
      ...request,
      cursor: second.nextCursor,
    })).toThrow("Queue changed while paging");
  });

  it("tells the selected thread its worktree folder is gone, with the main checkout's branch", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-detail-missing-"));
    try {
      const selected = {
        ...thread("selected"),
        gitBranch: "fix/retry-backoff",
        linkedDirectories: [{
          id: "wt", label: "atlas", kind: "worktree" as const,
          path: root, worktreePath: path.join(root, "gone", "atlas"),
        }],
      };
      mocks.projectNavigationThreadDetail.mockResolvedValue(selected);
      const registry = {
        readSelectedWorkspaceGitStatus: vi.fn(async () => ({ currentBranch: "main" })),
        getThreadInfo: () => undefined,
        getCachedThreadSummary: vi.fn(() => selected),
        getQueuedExecutionModeForThread: vi.fn(() => undefined),
        hydrateThreadGitWorkingStates: vi.fn(async (threads) => threads),
        canonicalizeNavigationThreadPullRequests: vi.fn(async (threads) => threads),
        mergeLiveTokenMiserSubAgents: (_id: string, persisted: unknown[]) => persisted ?? [],
        listLiveTokenMiserSubAgents: () => [],
        readLiveSubAgentRevisionSource: () => [],
        readCheckoutHibernation: () => ({ restoring: false }),
      } as unknown as DesktopBackendRegistry;
      const service = new NavigationDetailService(registry);

      const missing = await service.readSelectedDetail({ protocol: 2, ref: { backend: "codex", threadId: "selected" } });
      expect(missing.thread?.workspaceMissing).toEqual({
        worktreePath: path.join(root, "gone", "atlas"),
        repositoryPath: root,
        repositoryAvailable: true,
        branch: "fix/retry-backoff",
        mainCheckoutBranch: "main",
      });

      mkdirSync(path.join(root, "gone", "atlas"), { recursive: true });
      const present = await service.readSelectedDetail({ protocol: 2, ref: { backend: "codex", threadId: "selected" } });
      expect(present.thread).not.toHaveProperty("workspaceMissing");
      expect(present.revision).not.toBe(missing.revision);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("reports a hibernated checkout instead of a missing one until its restore fails", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-detail-hibernated-"));
    try {
      const worktreePath = path.join(root, "gone", "atlas");
      const selected = {
        ...thread("selected"),
        linkedDirectories: [{ id: "wt", label: "atlas", kind: "worktree" as const, path: root, worktreePath }],
        worktreeSnapshots: [{
          id: "s", backend: "codex" as const, threadId: "selected", worktreePath, repositoryPath: root,
          snapshotRef: "refs/codex/snapshots/s", snapshotCommit: "abc", sourceBranch: "fix/retry-backoff",
          createdAt: 1, hibernatedAt: 2, state: "hibernated" as const, ignoredFilesExcluded: true,
        }],
      };
      mocks.projectNavigationThreadDetail.mockResolvedValue(selected);
      let hibernation: { restoring: boolean; restoreFailure?: { worktreePath: string; message: string } } = { restoring: true };
      const registry = {
        readSelectedWorkspaceGitStatus: vi.fn(async () => ({ currentBranch: "main" })),
        getThreadInfo: () => undefined,
        getCachedThreadSummary: vi.fn(() => selected),
        getQueuedExecutionModeForThread: vi.fn(() => undefined),
        hydrateThreadGitWorkingStates: vi.fn(async (threads) => threads),
        canonicalizeNavigationThreadPullRequests: vi.fn(async (threads) => threads),
        mergeLiveTokenMiserSubAgents: (_id: string, persisted: unknown[]) => persisted ?? [],
        listLiveTokenMiserSubAgents: () => [],
        readLiveSubAgentRevisionSource: () => [],
        readCheckoutHibernation: () => hibernation,
      } as unknown as DesktopBackendRegistry;
      const service = new NavigationDetailService(registry);

      const restoring = await service.readSelectedDetail({ protocol: 2, ref: { backend: "codex", threadId: "selected" } });
      expect(restoring.thread).not.toHaveProperty("workspaceMissing");
      expect(restoring.thread?.workspaceHibernated).toEqual({
        worktreePath, repositoryPath: root, hibernatedAt: 2, branch: "fix/retry-backoff", restoring: true,
      });

      hibernation = { restoring: false, restoreFailure: { worktreePath, message: "fix/retry-backoff moved" } };
      const failed = await service.readSelectedDetail({ protocol: 2, ref: { backend: "codex", threadId: "selected" } });
      expect(failed.thread).not.toHaveProperty("workspaceHibernated");
      expect(failed.thread?.workspaceMissing).toMatchObject({
        worktreePath, checkpoint: { snapshotRef: "refs/codex/snapshots/s", snapshotCommit: "abc" },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it("scans the owner FIFO once across all pages and binds continuations to the thread", () => {
  const ref = { backend: "codex", threadId: "selected" } as const;
  const request = { protocol: 2, ref } as const;
  const rows = Array.from({ length: 205 }, (_, position) => ({
    queueEntryId: String(position), createdAt: 1, origin: "manual", position, displayText: "queued",
  }));
  const scan = vi.fn(() => rows);
  const service = new NavigationDetailService({
    iterateQueuedTurnSummaries: scan, getQueuedExecutionModeForThread: () => undefined,
    queueGeneration: () => 1,
  } as unknown as DesktopBackendRegistry);
  const first = service.readQueueProjection(request);
  const second = service.readQueueProjection({ ...request, cursor: first.nextCursor });
  const last = service.readQueueProjection({ ...request, cursor: second.nextCursor });
  expect([...first.entries, ...second.entries, ...last.entries]).toEqual(rows);
  expect(scan).toHaveBeenCalledOnce();
  expect(() => service.readQueueProjection({
    ...request, ref: { ...ref, threadId: "different" }, cursor: first.nextCursor,
  })).toThrow(/paging|expired/);
});
