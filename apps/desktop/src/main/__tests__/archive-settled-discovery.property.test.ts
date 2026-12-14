import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerBackendScope, AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  NavigationDirectoryGitStatus,
  NavigationQueryRequest,
  NavigationThreadSummary,
  PrSummary,
} from "@pwragent/shared/contracts/navigation";
import { buildDirectorySummaries } from "@pwragent/shared/directory-navigation";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import type { MessagingBindingRecord } from "@pwragent/messaging-interface";
import type { ThreadPullRequestWatchSummary } from "@pwragent/shared/contracts/thread-tools";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { NavigationQueryStore } from "@pwragent/owner-core/navigation-query-store";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { LiveNavigationIndex } from "../app-server/live-navigation-index";
import { NAVIGATION_RETAINED_BYTE_BUDGET } from "../app-server/navigation-index-read-pool";
import { appendViewerNavigationPins } from "../app-server/navigation-viewer-pins";

const mocks = vi.hoisted(() => {
  const overlays = new Map<string, Partial<NavigationThreadSummary>>();
  const applyOverlay = (thread: NavigationThreadSummary): NavigationThreadSummary => ({
    ...thread,
    inbox: thread.inbox ?? { inInbox: false },
    ...overlays.get(`${thread.source}:${thread.id}`),
  });
  return {
    version: "v0",
    overlays,
    store: {
      readNavigationPullRequests: vi.fn((): PrSummary[][] => []),
      readNavigationQueryThreads: vi.fn(({ threads }: { threads: NavigationThreadSummary[] }) => ({
        threads: threads.map(applyOverlay),
      })),
      readNavigationQueryDirectories: (threads: NavigationThreadSummary[]) => ({ directories: buildDirectorySummaries({ threads }) }),
      readNavigationSourceVersion: vi.fn(() => mocks.version),
      readOwnerNavigationSourceVersion: vi.fn(() => mocks.version),
      readViewerNavigationSourceVersion: vi.fn(() => "viewer:0"),
      readChangedNavigationThreadKeys: vi.fn((): string[] | undefined => undefined),
      readNavigationQueryIndex: vi.fn(({ threads }: { threads: NavigationThreadSummary[] }): NavigationQueryIndex => {
        const rows = threads.map(applyOverlay);
        return { threads: rows, directories: buildDirectorySummaries({ threads: rows }) };
      }),
      readDirectoryGitStatusCache: vi.fn(async (): Promise<Record<string, { gitStatus: NavigationDirectoryGitStatus }>> => ({})),
      listAllActivePrStatusWatches: vi.fn(async (): Promise<ThreadPullRequestWatchSummary[]> => []),
    },
    messaging: {
      findActiveBindings: vi.fn(async (): Promise<MessagingBindingRecord[]> => []),
      findActiveBindingsForThread: vi.fn(async (): Promise<MessagingBindingRecord[]> => []),
    },
  };
});

vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => mocks.store }));
vi.mock("../messaging/desktop-messaging-store", () => ({ getDesktopMessagingStore: () => mocks.messaging }));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: vi.fn() }));
vi.mock("../app-server/scratch-projects", () => ({ resolveScratchProjectsRoots: () => [] }));

import {
  awaitStartupProviderCoverage,
  isSidebarDisplayQuery,
  loadLocalNavigationQueryIndex,
  loadSidebarNavigationQueryIndex,
  navigationQueryShowsStacks,
} from "../app-server/navigation-query-source";
import {
  ARCHIVE_SETTLED_AGE_OPTIONS,
  discoverArchiveSettledPlan,
} from "../../renderer/src/features/navigation/archive-settled";

const DAY_MS = 86_400_000;
const NOW = new Date(2026, 4, 30, 12, 0, 0, 0).getTime();
const PROJECT_PATH = "/projects/pwragnt";
const LINKED = [{ id: "dir-pwragnt", label: "PwrAgnt", path: PROJECT_PATH, kind: "local" as const }];
const PROJECT_KEY = buildDirectorySummaries({
  threads: [{
    id: "probe",
    title: "Probe",
    titleSource: "explicit",
    source: "codex",
    executionMode: "default",
    createdAt: 0,
    updatedAt: 0,
    threadStatus: "idle",
    inbox: { inInbox: false, reason: "new-thread" },
    linkedDirectories: LINKED,
  }],
})[0]!.key;

function makeThread(id: string, overrides: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    id,
    title: `Thread ${id}`,
    titleSource: "explicit",
    source: "codex",
    executionMode: "default",
    createdAt: NOW - 40 * DAY_MS,
    updatedAt: NOW - 20 * DAY_MS,
    threadStatus: "idle",
    inbox: { inInbox: false, reason: "new-thread" },
    linkedDirectories: LINKED,
    ...overrides,
  };
}

async function waitForLiveSettled(live: LiveNavigationIndex, maxAttempts = 60): Promise<NavigationQueryIndex> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const index = await live.read();
    if (live.isCurrent(index)) return index;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("LiveNavigationIndex did not settle");
}

describe("LiveNavigationIndex coverage convergence under concurrent non-settled work", () => {
  type SeedMode = "saved" | "checkout" | "geometry";
  type InterleaveOp =
    | { kind: "nonSettledArchive"; id: "active-1" | "active-2" }
    | { kind: "nonSettledStatus"; id: "active-1" | "active-2"; active: boolean }
    | { kind: "overlayGap" }
    | { kind: "externalCommit" }
    | { kind: "providerRefresh"; backend: "claude" | "codex" };

  async function replaySeedConvergence(seedMode: SeedMode, ops: readonly InterleaveOp[]): Promise<void> {
    const providers = new Map<string, AppServerThreadSummary>([
      ["settled-1", makeThread("settled-1", { settledAt: NOW - 10 * DAY_MS })],
      ["active-1", makeThread("active-1")],
      ["active-2", makeThread("active-2")],
      ["claude-1", makeThread("claude-1", { source: "claude" })],
    ]);
    const archived = new Set<string>();
    let version = 0;
    let overlayRev = 0;
    let verifyGate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    let verifyEntered: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    let verifyPassCount = 0;
    let listAllCount = 0;

    const activeRows = (scope: AppServerBackendScope) =>
      [...providers.values()].filter((row) => !archived.has(row.id) && (scope === "all" || row.source === scope));

    const project = (rows: AppServerThreadSummary[]): NavigationThreadSummary[] =>
      rows.map((row) => ({ ...row, inbox: { inInbox: false } }));

    const live = new LiveNavigationIndex({
      backend: "all",
      version: () => `${version}:${overlayRev}`,
      changedKeys: () => undefined,
      sqlite: async () => structuredClone(activeRows("all")),
      list: async (scope, saved) => {
        if (saved && seedMode === "saved") {
          return { rows: structuredClone(activeRows(scope)), coverage: { state: "checking" }, verifyAfterSeed: true };
        }
        if (saved && seedMode === "checkout") {
          return { rows: structuredClone(activeRows(scope)), coverage: { state: "complete" }, checkoutsAfterSeed: true };
        }
        if (saved && seedMode === "geometry") {
          return { rows: structuredClone(activeRows(scope)), coverage: { state: "complete" } };
        }
        if (scope === "all") {
          listAllCount += 1;
          if (verifyPassCount === 0 && seedMode === "saved") {
            const captured = structuredClone(activeRows(scope));
            verifyPassCount += 1;
            verifyEntered?.resolve();
            await verifyGate?.promise;
            return { rows: captured, coverage: { state: "complete" } };
          }
        }
        return { rows: structuredClone(activeRows(scope)), coverage: { state: "complete" } };
      },
      verifySeedDirectories: () => seedMode === "geometry",
      join: async (rows, coverage, mode) => {
        if (mode === "refresh" && seedMode === "checkout" && verifyPassCount === 0) {
          verifyPassCount += 1;
          verifyEntered?.resolve();
          await verifyGate?.promise;
        }
        const projected = project(rows);
        return { threads: projected, directories: buildDirectorySummaries({ threads: projected }), coverage };
      },
      cached: (backend, id) => {
        const row = providers.get(id);
        return row && row.source === backend ? row : undefined;
      },
      projectRows: async (rows) => project(rows),
      directories: async (rows) => {
        if (seedMode === "geometry" && verifyPassCount === 0) {
          verifyPassCount += 1;
          verifyEntered?.resolve();
          await verifyGate?.promise;
        }
        return { directories: buildDirectorySummaries({ threads: rows }) };
      },
      inputKeys: () => new Set(),
      notify: () => {},
      failed: (error) => { throw error; },
    });

    try {
      verifyGate = Promise.withResolvers<void>();
      verifyEntered = Promise.withResolvers<void>();
      const first = await live.read();
      expect(first.coverage?.state).toBe("checking");

      await verifyEntered.promise;
      // Inject non-settled thread activity and gaps while verification is in flight.
      for (const op of ops) {
        if (op.kind === "nonSettledArchive") {
          archived.add(op.id);
          live.event({ backend: "codex", notification: { method: "thread/archived", params: { threadId: op.id } } });
        } else if (op.kind === "nonSettledStatus") {
          const row = providers.get(op.id);
          if (row) row.threadStatus = op.active ? "active" : "idle";
          live.event({
            backend: "codex",
            notification: { method: "thread/status/changed", params: { threadId: op.id, status: { type: op.active ? "active" : "idle" } } },
          });
        } else if (op.kind === "overlayGap") {
          overlayRev += 1;
        } else if (op.kind === "externalCommit") {
          version += 1;
        } else if (op.kind === "providerRefresh") {
          live.event({
            backend: op.backend,
            notification: { method: "navigation/providerThreads/refreshed", params: { failedProviders: 0, backend: op.backend } },
          });
        }
      }
      verifyGate.resolve();

      const settled = await waitForLiveSettled(live);
      // Promise: once startup is ready, LiveNavigationIndex must converge to complete coverage
      // and never stay trapped in "checking" because non-settled work interleaved.
      expect(settled.coverage).toEqual({ state: "complete" });
      if (seedMode === "saved") {
        expect(listAllCount).toBeGreaterThanOrEqual(1);
      }
      const expectedIds = activeRows("all").map((row) => row.id).sort();
      expect(settled.threads.map((row) => row.id).sort()).toEqual(expectedIds);
    } finally {
      verifyGate?.resolve();
      live.close();
    }
  }

  // Pinned counterexample: saved seed verification interrupted by two non-settled archives (directory reconciliation) + overlay gap.
  it("does not trap coverage in checking when non-settled archives and overlay gap interleave during saved seed verification", () =>
    replaySeedConvergence("saved", [
      { kind: "nonSettledArchive", id: "active-1" },
      { kind: "nonSettledArchive", id: "active-2" },
      { kind: "overlayGap" },
    ]));

  // Pinned counterexample: checkout seed verification interrupted by two non-settled archives + overlay gap.
  it("does not lose seedCoverage when checkout verification aborts early for directory reconciliation and a gap", () =>
    replaySeedConvergence("checkout", [
      { kind: "nonSettledArchive", id: "active-1" },
      { kind: "nonSettledArchive", id: "active-2" },
      { kind: "overlayGap" },
    ]));

  // Pinned counterexample (fast-check Run #1): geometry seed verification interrupted by two non-settled archives + overlay gap.
  it("does not lose seedCoverage when geometry verification aborts early for directory reconciliation and a gap", () =>
    replaySeedConvergence("geometry", [
      { kind: "nonSettledArchive", id: "active-1" },
      { kind: "nonSettledArchive", id: "active-2" },
      { kind: "overlayGap" },
    ]));

  // Pinned counterexample: single-provider refresh + overlay gap while checking must not falsely certify all providers.
  it("does not falsely certify all providers complete from a single-provider gap combined with an overlay gap", async () => {
    const claudeRow = makeThread("c1", { source: "claude" });
    const codexRow = makeThread("x1", { source: "codex" });
    let codexReady = false;
    const listedScopes: AppServerBackendScope[] = [];
    const live = new LiveNavigationIndex({
      backend: "all",
      version: () => "0:0",
      changedKeys: () => undefined,
      sqlite: async () => [claudeRow, codexRow],
      list: async (scope) => {
        listedScopes.push(scope);
        if (scope === "claude") return { rows: [claudeRow], coverage: { state: "complete" } };
        if (!codexReady) return { rows: [claudeRow], coverage: { state: "degraded", failedProviders: 1 } };
        return { rows: [claudeRow, codexRow], coverage: { state: "complete" } };
      },
      join: async (rows, coverage) => {
        const projected = rows.map((row) => ({ ...row, inbox: { inInbox: false } }));
        return { threads: projected, directories: buildDirectorySummaries({ threads: projected }), coverage };
      },
      cached: () => undefined,
      projectRows: async (rows) => rows.map((row) => ({ ...row, inbox: { inInbox: false } })),
      directories: async (rows) => ({ directories: buildDirectorySummaries({ threads: rows }) }),
      inputKeys: () => new Set(),
      notify: () => {},
      failed: (error) => { throw error; },
    });
    try {
      const initial = await live.read();
      expect(initial.coverage?.state).toBe("degraded");
      // Emit a claude refresh and an overlay gap simultaneously; codex is still degraded.
      live.event({ backend: "claude", notification: { method: "navigation/providerThreads/refreshed", params: { failedProviders: 0, backend: "claude" } } });
      live.event({ backend: "codex", notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/pin/reordered" } } });
      const settled = await waitForLiveSettled(live);
      expect(settled.coverage?.state).toBe("degraded");
      expect(listedScopes).toContain("all");
      codexReady = true;
      live.event({ backend: "codex", notification: { method: "navigation/providerThreads/refreshed", params: { failedProviders: 0, backend: "codex" } } });
      const recovered = await waitForLiveSettled(live);
      expect(recovered.coverage).toEqual({ state: "complete" });
    } finally {
      live.close();
    }
  });

  it("converges to complete coverage across random non-settled interleavings during seed verification", async () => {
    const opArb: fc.Arbitrary<InterleaveOp> = fc.oneof(
      fc.record({ kind: fc.constant("nonSettledArchive" as const), id: fc.constantFrom("active-1" as const, "active-2" as const) }),
      fc.record({ kind: fc.constant("nonSettledStatus" as const), id: fc.constantFrom("active-1" as const, "active-2" as const), active: fc.boolean() }),
      fc.constant({ kind: "overlayGap" as const }),
      fc.constant({ kind: "externalCommit" as const }),
      fc.record({ kind: fc.constant("providerRefresh" as const), backend: fc.constantFrom("claude" as const, "codex" as const) }),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<SeedMode>("saved", "checkout", "geometry"),
        fc.array(opArb, { minLength: 1, maxLength: 6, size: "max" }),
        replaySeedConvergence,
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 5) },
    );
  });
});

describe("LiveNavigationIndex viewer retention charging", () => {
  it("does not double-charge shared native owner rows when remote viewer pins are mounted", async () => {
    // Build a large owner inventory that fits under NAVIGATION_RETAINED_BYTE_BUDGET
    // on its own, but would overflow 8 MiB if viewerBytes double-charged owner.threads.
    const nativeThreads = Array.from({ length: 120 }, (_, i) =>
      makeThread(`native-${i}`, { title: "t".repeat(16_000), settledAt: NOW - 10 * DAY_MS }),
    );
    const remotePin = makeThread("remote-1", {
      title: "Mounted peer thread",
      federation: {
        instanceLabel: "M2 Max",
        peerStatus: "connected",
        capabilities: ["turn_control"],
        ref: buildFederatedThreadRef({ backend: "codex", threadId: "remote-1", instanceId: "peer-m2" }),
      },
    });
    const reported: number[] = [];
    const live = new LiveNavigationIndex({
      backend: "all",
      version: () => "0:0",
      changedKeys: () => undefined,
      sqlite: async () => nativeThreads,
      list: async () => ({ rows: nativeThreads, coverage: { state: "complete" } }),
      join: async (rows, coverage) => {
        const projected = rows.map((row) => ({ ...row, inbox: { inInbox: false } }));
        return { threads: projected, directories: buildDirectorySummaries({ threads: projected }), coverage };
      },
      cached: () => undefined,
      projectRows: async (rows) => rows.map((row) => ({ ...row, inbox: { inInbox: false } })),
      directories: async (rows) => ({ directories: buildDirectorySummaries({ threads: rows }) }),
      inputKeys: () => new Set(),
      retentionChanged: (bytes) => { reported.push(bytes); },
      notify: () => {},
      failed: (error) => { throw error; },
    });
    try {
      const owner = await live.read();
      const ownerOnlyCharge = reported.at(-1)!;
      expect(ownerOnlyCharge).toBeLessThan(NAVIGATION_RETAINED_BYTE_BUDGET);

      const viewerSource = {};
      await live.viewer(owner, {
        source: viewerSource,
        appendsPins: true,
        prepare: async () => (local) => appendViewerNavigationPins({ ...local, localInstanceId: "local-id" }, [remotePin]),
      }, "viewer:1");
      const withViewerPinCharge = reported.at(-1)!;

      // Mounting one small remote pin must add only the pin + viewer directory/auxiliary
      // overhead, never re-charging the ~2 MiB of shared native owner rows.
      expect(withViewerPinCharge).toBeLessThan(NAVIGATION_RETAINED_BYTE_BUDGET);
      expect(withViewerPinCharge - ownerOnlyCharge).toBeLessThan(512 * 1024);
    } finally {
      live.close();
    }
  });
});

describe("Archive Settled discovery isolation and scaling", () => {
  it("does not demand stacks for settled directory or settings queries", () => {
    expect(navigationQueryShowsStacks({ kind: "directory", directoryKey: PROJECT_KEY, roots: "unpinned", settled: "only" }, "main-sidebar")).toBe(false);
    expect(navigationQueryShowsStacks({ kind: "directory", directoryKey: PROJECT_KEY, roots: "unpinned", settled: "only" }, "settings")).toBe(false);
    expect(navigationQueryShowsStacks({ kind: "directory", directoryKey: PROJECT_KEY }, "settings")).toBe(false);
  });

  it("succeeds immediately after startup even when LiveNavigationIndex is cold/seeding and non-settled threads are busy", async () => {
    const settledThreads = Array.from({ length: 12 }, (_, i) =>
      makeThread(`settled-${i}`, { settledAt: NOW - (10 + i) * DAY_MS }),
    );
    const activeThread = makeThread("active-non-settled", { threadStatus: "active" });
    const allThreads = [...settledThreads, activeThread];
    mocks.overlays.clear();
    for (const row of allThreads) {
      mocks.overlays.set(`${row.source}:${row.id}`, {
        ...(row.settledAt !== undefined ? { settledAt: row.settledAt } : {}),
        ...(row.parentThreadId !== undefined ? { parentThreadId: row.parentThreadId, parentThreadBackend: row.parentThreadBackend } : {}),
      });
    }
    const listeners = new Set<(event: AgentEvent) => void>();
    const listThreads = vi.fn(async () => structuredClone(allThreads));
    const seedGate = Promise.withResolvers<void>();
    const registry = {
      listThreads,
      isIncompleteThreadList: () => false,
      getStartupProviderRefreshStatus: () => ({ state: "ready" as const }),
      readSavedNavigationThreads: async () => structuredClone(allThreads),
      onEvent: (listener: (event: AgentEvent) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      withNavigationPrimaryGitRepositories: (threads: NavigationThreadSummary[]) => threads,
      hydrateThreadGitWorkingStates: async (threads: NavigationThreadSummary[]) => threads,
      withNavigationSubAgentActivity: (threads: NavigationThreadSummary[]) => threads,
      getNavigationInputRequestThreadKeys: () => new Set<string>(),
      getCachedNavigationThread: ({ threadId }: { threadId: string }) => allThreads.find((t) => t.id === threadId),
    } as unknown as DesktopBackendRegistry;

    // Make the first live verification pause briefly (simulating a cold or evicted LiveNavigationIndex).
    listThreads.mockImplementationOnce(async () => {
      await seedGate.promise;
      return structuredClone(allThreads);
    });

    const store = new NavigationQueryStore();
    const viewerSource = {};
    const prepare = async () => (local: NavigationQueryIndex) => local;

    // Paint the sidebar once -> LiveNavigationIndex is now in its cold "checking" seed state!
    const sidebarPage = await store.readPage({
      incremental: true,
      scopeKey: "renderer-viewer",
      request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer", query: { kind: "directory-index" } },
      loadIndex: () => loadSidebarNavigationQueryIndex({
        registry,
        callerReason: "renderer-navigation-query",
        viewerPins: { source: viewerSource, prepare, appendsPins: true },
      }),
    });
    expect(sidebarPage.coverage.state).toBe("checking");
    expect(sidebarPage.directories?.find((d) => d.key === PROJECT_KEY)?.settledUnpinnedRootCount).toBe(12);

    // Release provider listing so startup-ready local reads can complete.
    seedGate.resolve();

    // Now simulate the real desktop-app-server-service readPage routing for Archive Settled!
    const getNavigationQueryPage = async (request: NavigationQueryRequest) => {
      const sidebar = isSidebarDisplayQuery(request);
      return store.readPage({
        incremental: sidebar,
        scopeKey: request.inventory === "viewer" ? "renderer-viewer" : "renderer-local",
        request,
        loadIndex: async () => {
          await awaitStartupProviderCoverage({
            query: request.query,
            consumer: request.consumer,
            readReason: request.readReason,
            deadlineAt: request.deadlineAt,
            registry,
          } as Parameters<typeof awaitStartupProviderCoverage>[0]);
          const params = {
            registry,
            backend: request.backend,
            callerReason: "renderer-navigation-query",
            archiveDisplay: true,
            useSavedStartupInventory: request.query.kind === "group-members",
            reuseSettledLive: request.query.kind === "group-members"
              || (request.query.kind === "directory" && request.query.settled === "only" && request.consumer === "settings"),
            includeStacks: navigationQueryShowsStacks(request.query, request.consumer),
          };
          return sidebar
            ? loadSidebarNavigationQueryIndex({
                ...params,
                viewerPins: request.inventory === "viewer" ? { source: viewerSource, prepare, appendsPins: true } : undefined,
              })
            : loadLocalNavigationQueryIndex({
                ...params,
                viewerPins: request.inventory === "viewer" ? { source: viewerSource, prepare, appendsPins: true } : undefined,
                viewer: request.inventory === "viewer"
                  ? { source: viewerSource, project: async (local) => (await prepare())(local) }
                  : undefined,
              });
        },
      });
    };

    const plan = await discoverArchiveSettledPlan({
      api: {
        getNavigationQueryPage,
        releaseNavigationQuery: async () => undefined,
        readFederationHealth: async () => ({
          health: { instanceId: "local-id", enabled: true, role: "gateway", status: "connected", peers: [] },
        }),
      },
      directoryKey: PROJECT_KEY,
      option: ARCHIVE_SETTLED_AGE_OPTIONS[1]!, // 3 days
      now: NOW,
      loadedThreads: [],
      canArchive: () => true,
    });

    expect(plan.totalCount).toBe(12);
    expect(plan.matchedRoots).toHaveLength(12);
  });

  it("reuses the live index in O(1) and batches local sub-thread expansion across scaling sizes (n, 2n, 4n)", async () => {
    const measurements: Array<{ roots: number; pageCalls: number; healthCalls: number; listCalls: number }> = [];

    for (const rootCount of [10, 20, 40]) {
      const threads: NavigationThreadSummary[] = [makeThread("active-worker", { threadStatus: "active" })];
      for (let i = 0; i < rootCount; i += 1) {
        threads.push(makeThread(`settled-root-${i}`, { settledAt: NOW - (10 + i) * DAY_MS }));
        threads.push(makeThread(`settled-child-${i}`, {
          parentThreadId: `settled-root-${i}`,
          parentThreadBackend: "codex",
          settledAt: NOW - (10 + i) * DAY_MS,
        }));
      }
      mocks.overlays.clear();
      for (const row of threads) {
        mocks.overlays.set(`${row.source}:${row.id}`, {
          ...(row.settledAt !== undefined ? { settledAt: row.settledAt } : {}),
          ...(row.parentThreadId !== undefined ? { parentThreadId: row.parentThreadId, parentThreadBackend: row.parentThreadBackend } : {}),
        });
      }

      const listeners = new Set<(event: AgentEvent) => void>();
      const listThreads = vi.fn(async () => structuredClone(threads));
      const registry = {
        listThreads,
        isIncompleteThreadList: () => false,
        getStartupProviderRefreshStatus: () => ({ state: "ready" as const }),
        onEvent: (listener: (event: AgentEvent) => void) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        withNavigationPrimaryGitRepositories: (rows: NavigationThreadSummary[]) => rows,
        hydrateThreadGitWorkingStates: async (rows: NavigationThreadSummary[]) => rows,
        withNavigationSubAgentActivity: (rows: NavigationThreadSummary[]) => rows,
        getNavigationInputRequestThreadKeys: () => new Set<string>(),
        getCachedNavigationThread: ({ threadId }: { threadId: string }) => threads.find((t) => t.id === threadId),
      } as unknown as DesktopBackendRegistry;

      const viewerSource = {};
      const prepare = async () => (local: NavigationQueryIndex) => local;
      // Warm up the live index once (steady state after startup).
      await loadSidebarNavigationQueryIndex({
        registry,
        callerReason: "renderer-navigation-query",
        viewerPins: { source: viewerSource, prepare, appendsPins: true },
      });
      // Wait for any initial checkout verification to settle.
      for (let i = 0; i < 10; i += 1) {
        const idx = await loadSidebarNavigationQueryIndex({
          registry,
          callerReason: "renderer-navigation-query",
          viewerPins: { source: viewerSource, prepare, appendsPins: true },
        });
        if (idx.coverage?.state === "complete") break;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      listThreads.mockClear();

      const store = new NavigationQueryStore();
      let pageCalls = 0;
      let healthCalls = 0;
      let workerTick = 0;

      const getNavigationQueryPage = async (request: NavigationQueryRequest) => {
        pageCalls += 1;
        // Simulate work happening in an unrelated non-settled thread on every query!
        workerTick += 1;
        threads[0]!.threadStatus = workerTick % 2 === 0 ? "active" : "idle";
        for (const listener of listeners) {
          listener({
            backend: "codex",
            notification: {
              method: "thread/status/changed",
              params: { threadId: "active-worker", status: { type: threads[0]!.threadStatus } },
            },
          });
        }
        const sidebar = isSidebarDisplayQuery(request);
        return store.readPage({
          incremental: sidebar,
          scopeKey: request.inventory === "viewer" ? "renderer-viewer" : "renderer-local",
          request,
          loadIndex: async () => {
            const params = {
              registry,
              backend: request.backend,
              callerReason: "renderer-navigation-query",
              archiveDisplay: true,
              useSavedStartupInventory: request.query.kind === "group-members",
              reuseSettledLive: request.query.kind === "group-members"
                || (request.query.kind === "directory" && request.query.settled === "only" && request.consumer === "settings"),
              includeStacks: navigationQueryShowsStacks(request.query, request.consumer),
            };
            return sidebar
              ? loadSidebarNavigationQueryIndex({
                  ...params,
                  viewerPins: request.inventory === "viewer" ? { source: viewerSource, prepare, appendsPins: true } : undefined,
                })
              : loadLocalNavigationQueryIndex({
                  ...params,
                  viewerPins: request.inventory === "viewer" ? { source: viewerSource, prepare, appendsPins: true } : undefined,
                  viewer: request.inventory === "viewer"
                    ? { source: viewerSource, project: async (local) => (await prepare())(local) }
                    : undefined,
                });
          },
        });
      };

      const plan = await discoverArchiveSettledPlan({
        api: {
          getNavigationQueryPage,
          releaseNavigationQuery: async () => undefined,
          readFederationHealth: async () => {
            healthCalls += 1;
            return { health: { instanceId: "local-id", enabled: true, role: "gateway", status: "connected", peers: [] } };
          },
        },
        directoryKey: PROJECT_KEY,
        option: ARCHIVE_SETTLED_AGE_OPTIONS[1]!, // 3 days
        now: NOW,
        loadedThreads: [],
        canArchive: () => true,
      });

      expect(plan.matchedRoots).toHaveLength(rootCount);
      expect(plan.totalCount).toBe(rootCount * 2);
      measurements.push({ roots: rootCount, pageCalls, healthCalls, listCalls: listThreads.mock.calls.length });
    }

    // Bounded IPC and zero full provider re-listings across 10, 20, 40 settled roots with children
    // even while non-settled threads emit status changes!
    for (const m of measurements) {
      expect(m.healthCalls, `roots=${m.roots} healthCalls`).toBeLessThanOrEqual(1);
      expect(m.pageCalls, `roots=${m.roots} pageCalls`).toBeLessThanOrEqual(6);
      expect(m.listCalls, `roots=${m.roots} listCalls`).toBe(0);
    }
  });

  it("waits for startup provider refresh on settings settled-directory planning queries", async () => {
    let status: { state: "checking" | "ready" } = { state: "checking" };
    const listeners = new Set<(event: AgentEvent) => void>();
    const registry = {
      getStartupProviderRefreshStatus: () => status,
      onEvent: (listener: (event: AgentEvent) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
    let resolved = false;
    const waiting = awaitStartupProviderCoverage({
      query: { kind: "directory", settled: "only" },
      consumer: "settings",
      deadlineAt: Date.now() + 5_000,
      registry,
    }).then(() => { resolved = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(resolved).toBe(false);
    status = { state: "ready" };
    for (const listener of listeners) {
      listener({ backend: "codex", notification: { method: "navigation/providerThreads/refreshed", params: { failedProviders: 0 } } });
    }
    await waiting;
    expect(resolved).toBe(true);
  });

  it("retries once when a multi-page settled scan hits navigation_cursor_expired mid-scan", async () => {
    const settledThreads = Array.from({ length: 120 }, (_, i) =>
      makeThread(`settled-${i}`, { settledAt: NOW - (10 + i) * DAY_MS }),
    );
    let cursorAttempts = 0;
    const opened = new Set<string>();
    const released = new Set<string>();
    const plan = await discoverArchiveSettledPlan({
      api: {
        getNavigationQueryPage: async (request, token) => {
          if (token) opened.add(token);
          if (request.cursor && cursorAttempts++ === 0) {
            throw new Error("[navigation_cursor_expired] Navigation cursor expired; rebaseline around the visible anchor.");
          }
          const start = request.cursor ? 100 : 0;
          const slice = settledThreads.slice(start, start + 100);
          return {
            protocol: 2,
            queryKey: "q",
            generation: cursorAttempts > 0 ? "gen-2" : "gen-1",
            ownerEpoch: "epoch-1",
            countsRevision: "rev",
            coverage: { state: "complete" },
            counts: { total: settledThreads.length, active: 0, unread: 0, review: 0 },
            entries: slice.map((row, idx) => ({
              row: {
                ...row,
                ref: { backend: row.source, threadId: row.id },
                rowRevision: `r-${idx}`,
                ordinaryChildCount: 0,
                nativeSubAgentGroupPresent: false,
                queueCount: 0,
                queueState: "ready" as const,
              },
              orderKey: String(start + idx),
              placement: { kind: "root" as const },
            })),
            complete: start + slice.length >= settledThreads.length,
            ...(start + slice.length < settledThreads.length ? { nextCursor: "page-2" } : {}),
          };
        },
        releaseNavigationQuery: async (token) => { released.add(token); },
      },
      directoryKey: PROJECT_KEY,
      option: ARCHIVE_SETTLED_AGE_OPTIONS[1]!,
      now: NOW,
      loadedThreads: [],
      canArchive: () => true,
    });
    expect(plan.totalCount).toBe(120);
    expect(cursorAttempts).toBe(2);
    expect(released).toEqual(opened);
  });
});
