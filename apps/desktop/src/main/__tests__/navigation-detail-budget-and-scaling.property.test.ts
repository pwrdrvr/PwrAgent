import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FEDERATION_CAPABILITIES } from "@pwragent/shared/contracts/federation";
import {
  NAVIGATION_QUERY_MAX_RESULT_BYTES,
  type NavigationDirectoryGitStatus,
  type NavigationQueryPage,
  type NavigationSelectedDetailResponse,
  type NavigationThreadSummary,
  type ThreadQueuedTurnSummary,
  type ThreadSubAgentSummary,
} from "@pwragent/shared/contracts/navigation";
import { expandNavigationRemoteOwner, navigationQueryPageBudgetBytes } from "@pwragent/shared/navigation-remote-owner";
import { findPrimaryThreadLinkedDirectory } from "@pwragent/shared/navigation-state";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { NavigationDetailService, setNavigationDetailPendingWakesProjector } from "../app-server/navigation-detail-service";
import { NavigationQueryPool } from "../app-server/navigation-query-pool";
import { NavigationWindowPageDeltas } from "../app-server/navigation-window-page-deltas";
import { NavigationQueryError } from "../app-server/navigation-query-store";
import { searchNavigationOwners } from "../app-server/navigation-jump-search";
import { readNavigationActionDetail } from "../../renderer/src/lib/navigation-action-authority";

const mocks = vi.hoisted(() => ({
  projectNavigationThreadDetail: vi.fn(),
  getThreadOverlayState: vi.fn(),
  readThreadSubAgentRevision: vi.fn(),
  listThreadSubAgentPage: vi.fn(),
  getThreadSubAgents: vi.fn(),
  listActiveThreadSubAgents: vi.fn(),
  listActiveThreadPrStatusWatches: vi.fn(),
}));

vi.mock("../storage/desktop-overlay-store", () => ({
  getDesktopOverlayStore: () => ({
    projectNavigationThreadDetail: mocks.projectNavigationThreadDetail,
    getThreadOverlayState: mocks.getThreadOverlayState,
    readThreadSubAgentRevision: mocks.readThreadSubAgentRevision,
    listThreadSubAgentPage: mocks.listThreadSubAgentPage,
    getThreadSubAgents: mocks.getThreadSubAgents,
    listActiveThreadSubAgents: mocks.listActiveThreadSubAgents,
    listActiveThreadPrStatusWatches: mocks.listActiveThreadPrStatusWatches,
    readEnvironmentActionRunsVersion: () => "v1",
  }),
}));

vi.mock("../messaging/messaging-bindings-snapshot", () => ({
  buildMessagingBindingsByThreadKey: vi.fn(async () => ({})),
}));

vi.mock("../app-server/codex-environment-config", () => ({
  listCodexEnvironmentOptions: vi.fn(async () => undefined),
}));

vi.mock("../pr-status/primary-thread-repository", () => ({
  resolvePrimaryThreadRepoKey: vi.fn(async () => undefined),
}));

function realisticGitStatus(repoIndex: number, branchCount = 100, commitCount = 0): NavigationDirectoryGitStatus {
  const branches = Array.from(
    { length: branchCount },
    (_, index) => `feature/repo-${repoIndex}-branch-metadata-${index}`,
  );
  const baseBranches = branches.map((branch) => `origin/${branch}`);
  const recentCommits = commitCount > 0
    ? Array.from({ length: commitCount }, (_, index) => {
      const hex = `${repoIndex.toString(16).padStart(4, "0")}${index.toString(16).padStart(4, "0")}`.repeat(5);
      return {
        sha: hex,
        shortSha: hex.slice(0, 7),
        committedAt: 1_800_000_000 - index * 3_600,
        subject: `feat(repo-${repoIndex}): realistic commit summary number ${index} for branch history`,
      };
    })
    : undefined;
  return {
    currentBranch: "main",
    defaultBranch: "main",
    branches,
    handoffBranches: branches,
    baseBranches,
    branchDetails: branches.map((name) => ({ name, lastCommitAt: 1_800_000_000 })),
    baseBranchDetails: baseBranches.map((name) => ({ name, lastCommitAt: 1_800_000_000 })),
    ...(recentCommits ? { recentCommits } : {}),
  };
}

function makeMultiRepoThread(repoCount: number, projectKeyIndex = 0): NavigationThreadSummary {
  const linkedDirectories = Array.from({ length: repoCount }, (_, index) => ({
    id: `repo-${index}`,
    kind: "local" as const,
    label: `Repo ${index}`,
    path: `/workspace/repo-${index}`,
  }));
  return {
    id: "dormer-coordination",
    source: "codex",
    title: "Multi-repo Coordination",
    titleSource: "explicit",
    projectKey: linkedDirectories[projectKeyIndex]?.path,
    linkedDirectories,
    inbox: { inInbox: false },
  };
}

function makeDetailService(params: {
  getThread: () => NavigationThreadSummary;
  readGitStatus: (cwd: string) => Promise<NavigationDirectoryGitStatus | undefined>;
  queueEntries?: () => ThreadQueuedTurnSummary[];
  activeCards?: () => ThreadSubAgentSummary[];
}) {
  mocks.projectNavigationThreadDetail.mockImplementation(async () => params.getThread());
  mocks.getThreadOverlayState.mockResolvedValue(undefined);
  mocks.readThreadSubAgentRevision.mockResolvedValue({ count: 0, maxUpdatedAt: 0 });
  mocks.listThreadSubAgentPage.mockResolvedValue([]);
  mocks.getThreadSubAgents.mockResolvedValue([]);
  mocks.listActiveThreadSubAgents.mockImplementation(async () => params.activeCards?.() ?? []);
  mocks.listActiveThreadPrStatusWatches.mockResolvedValue([]);
  const registry = {
    getThreadInfo: () => undefined,
    getCachedThreadSummary: () => params.getThread(),
    resolveThread: async () => params.getThread(),
    listThreads: async () => [],
    isIncompleteThreadList: () => false,
    readNavigationThreadLink: async () => undefined,
    getQueuedExecutionModeForThread: () => undefined,
    iterateQueuedTurnSummaries: function* () {
      for (const entry of params.queueEntries?.() ?? []) yield entry;
    },
    canonicalizeNavigationThreadPullRequests: async (threads: unknown[]) => threads,
    hydrateThreadGitWorkingStates: async (threads: unknown[]) => threads,
    readSelectedWorkspaceGitStatus: params.readGitStatus,
    listLiveTokenMiserSubAgents: () => [],
    readLiveSubAgentRevisionSource: () => [],
    readCheckoutHibernation: () => ({ restoring: false }),
    mergeLiveTokenMiserSubAgents: (_id: string, cards: ThreadSubAgentSummary[]) => cards,
    projectOutpostLaunchpadSettings: (settings: unknown) => settings,
  } as unknown as DesktopBackendRegistry;
  return new NavigationDetailService(registry);
}

describe("navigation detail budget and scaling invariants", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setNavigationDetailPendingWakesProjector(undefined);
  });

  afterEach(() => {
    setNavigationDetailPendingWakesProjector(undefined);
  });

  it("bounds 17 active linked repositories within 252 KiB and pages every directory losslessly", async () => {
    const selected = makeMultiRepoThread(17);
    const statuses = new Map(
      selected.linkedDirectories.map((directory, index) => [directory.path!, realisticGitStatus(index, 100)]),
    );
    const readGitStatus = vi.fn(async (cwd: string) => statuses.get(cwd));
    const service = makeDetailService({ getThread: () => selected, readGitStatus });

    const request = {
      protocol: 2 as const,
      ref: { backend: "codex" as const, threadId: selected.id },
      includeWorkspaceConfiguration: true,
    };
    const detail = await service.readSelectedDetail(request);
    expect(Buffer.byteLength(JSON.stringify(detail), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    expect(detail.workspaceDirectories?.length).toBeGreaterThanOrEqual(1);
    expect(detail.workspaceDirectories?.[0]?.key).toBe("repo-0");
    expect(detail.workspaceDirectoriesIncomplete).toBe(true);

    const paged: NonNullable<NavigationSelectedDetailResponse["workspaceDirectories"]> = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      pages += 1;
      const response = await service.readSelectedDetail({
        protocol: 2,
        ref: request.ref,
        collection: { name: "workspaceDirectories", cursor },
      });
      expect(Buffer.byteLength(JSON.stringify(response), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
      const batch = response.collectionPage?.values.workspaceDirectories ?? [];
      paged.push(...batch);
      cursor = response.collectionPage?.nextCursor;
    } while (cursor);

    expect(pages).toBeGreaterThan(1);
    expect(paged.map((entry) => entry.key)).toEqual(selected.linkedDirectories.map((directory) => directory.id));
    expect(paged.map((entry) => entry.gitStatus)).toEqual(selected.linkedDirectories.map((directory) => statuses.get(directory.path!)));

    // Verify readNavigationActionDetail automatically hydrates all 17 repos across pages.
    const actionDetail = await readNavigationActionDetail({
      api: { getNavigationSelectedDetail: (req) => service.readSelectedDetail(req) },
      thread: selected,
      includeWorkspaceConfiguration: true,
    });
    expect(actionDetail.workspaceDirectoriesIncomplete).toBeUndefined();
    expect(actionDetail.workspaceDirectories?.map((entry) => entry.key)).toEqual(
      selected.linkedDirectories.map((directory) => directory.id),
    );
  });

  it("opens a remote thread with 25 linked repos (100 branches and 20 commits each) without navigation_item_too_large", async () => {
    const selected = makeMultiRepoThread(25);
    const statuses = new Map(
      selected.linkedDirectories.map((directory, index) => [directory.path!, realisticGitStatus(index, 100, 20)]),
    );
    const readGitStatus = vi.fn(async (cwd: string) => statuses.get(cwd));
    const service = makeDetailService({ getThread: () => selected, readGitStatus });
    const pool = new NavigationQueryPool({ onDiagnosticWarning: () => {} });
    const remoteOwner = { scope: "remote" as const, instanceId: "pwr_remote_25repos" };
    const viewerRef = { backend: "codex" as const, threadId: selected.id, ownerInstanceId: remoteOwner.instanceId };

    const stampRemoteDetail = (ownerDetail: NavigationSelectedDetailResponse): NavigationSelectedDetailResponse => ({
      ...ownerDetail,
      ref: viewerRef,
      ...(ownerDetail.thread ? {
        thread: {
          ...ownerDetail.thread,
          federation: {
            instanceLabel: "Harold-MBP-M5-Max",
            capabilities: [...FEDERATION_CAPABILITIES],
            peerStatus: "connected",
            ref: { target: remoteOwner, backend: ownerDetail.thread.source, threadId: ownerDetail.thread.id },
          },
        },
      } : {}),
    });

    const singleRepoBytes = Buffer.byteLength(JSON.stringify(statuses.get(selected.linkedDirectories[0]!.path!)), "utf8");
    expect(singleRepoBytes).toBeGreaterThan(25_000);
    expect(singleRepoBytes * 25).toBeGreaterThan(NAVIGATION_QUERY_MAX_RESULT_BYTES * 2);

    // 1. Primary-scoped detail read probes 1 repo and admits cleanly through NavigationQueryPool.
    const primaryOwner = await service.readSelectedDetail({
      protocol: 2,
      ref: { backend: "codex", threadId: selected.id },
      includeWorkspaceConfiguration: true,
      workspaceDirectoryScope: "primary",
    });
    expect(Buffer.byteLength(JSON.stringify(primaryOwner), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    expect(readGitStatus).toHaveBeenCalledTimes(1);
    const primaryStamped = await pool.readExact({
      kind: "detail",
      consumerId: "remote-primary",
      owner: remoteOwner,
      ref: viewerRef,
      identity: selected.id,
      operation: "primary",
      load: async () => stampRemoteDetail(primaryOwner),
    });
    expect(primaryStamped.workspaceDirectories).toHaveLength(1);
    expect(primaryStamped.workspaceDirectories?.[0]?.gitStatus?.branches).toHaveLength(100);
    expect(primaryStamped.workspaceDirectories?.[0]?.gitStatus?.recentCommits).toHaveLength(20);
    expect(primaryStamped.workspaceDirectoriesIncomplete).toBe(true);

    // 2. Default detail read admits a bounded prefix within 252 KiB and passes viewer stamping.
    const defaultOwner = await service.readSelectedDetail({
      protocol: 2,
      ref: { backend: "codex", threadId: selected.id },
      includeWorkspaceConfiguration: true,
    });
    expect(Buffer.byteLength(JSON.stringify(defaultOwner), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    expect(defaultOwner.workspaceDirectoriesIncomplete).toBe(true);
    expect(defaultOwner.workspaceDirectories!.length).toBeGreaterThanOrEqual(1);
    expect(defaultOwner.workspaceDirectories!.length).toBeLessThan(25);
    await expect(pool.readExact({
      kind: "detail",
      consumerId: "remote-default",
      owner: remoteOwner,
      ref: viewerRef,
      identity: selected.id,
      operation: "default",
      load: async () => stampRemoteDetail(defaultOwner),
    })).resolves.toMatchObject({ identity: "present", workspaceDirectoriesIncomplete: true });

    // 3. Paged workspaceDirectories collection recovers all 25 repos (100 branches + 20 commits each) losslessly.
    const paged: NonNullable<NavigationSelectedDetailResponse["workspaceDirectories"]> = [];
    let cursor: string | undefined;
    let pageCount = 0;
    do {
      pageCount += 1;
      const ownerPage = await service.readSelectedDetail({
        protocol: 2,
        ref: { backend: "codex", threadId: selected.id },
        collection: { name: "workspaceDirectories", cursor },
      });
      expect(Buffer.byteLength(JSON.stringify(ownerPage), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
      const stampedPage = await pool.readExact({
        kind: "detail",
        consumerId: "remote-paged",
        owner: remoteOwner,
        ref: viewerRef,
        identity: selected.id,
        operation: `page-${pageCount}`,
        load: async () => stampRemoteDetail(ownerPage),
      });
      paged.push(...(stampedPage.collectionPage?.values.workspaceDirectories ?? []));
      cursor = stampedPage.collectionPage?.nextCursor;
    } while (cursor);

    expect(pageCount).toBeGreaterThanOrEqual(3);
    expect(paged).toHaveLength(25);
    expect(paged.map((entry) => entry.key)).toEqual(selected.linkedDirectories.map((directory) => directory.id));
    expect(paged.map((entry) => entry.gitStatus)).toEqual(
      selected.linkedDirectories.map((directory) => statuses.get(directory.path!)),
    );

    // 4. Action-authority detail hydration recovers all 25 repos automatically.
    const remoteThread: NavigationThreadSummary = {
      ...selected,
      federation: {
        instanceLabel: "Harold-MBP-M5-Max",
        capabilities: [...FEDERATION_CAPABILITIES],
        peerStatus: "connected",
        ref: { target: remoteOwner, backend: selected.source, threadId: selected.id },
      },
    };
    const hydrated = await readNavigationActionDetail({
      api: { getNavigationSelectedDetail: async (req) => stampRemoteDetail(await service.readSelectedDetail(req)) },
      thread: remoteThread,
      includeWorkspaceConfiguration: true,
    });
    expect(hydrated.workspaceDirectoriesIncomplete).toBeUndefined();
    expect(hydrated.workspaceDirectories).toHaveLength(25);

    pool.release("remote-primary");
    pool.release("remote-default");
    pool.release("remote-paged");
  });

  it("scales primary workspace configuration probes in O(1) across 4, 8, 16, and 32 linked directories", async () => {
    const probeCounts: number[] = [];
    for (const repoCount of [4, 8, 16, 32]) {
      const selected = makeMultiRepoThread(repoCount, 0);
      const readGitStatus = vi.fn(async (cwd: string) => ({ currentBranch: cwd }));
      const service = makeDetailService({ getThread: () => selected, readGitStatus });
      const detail = await service.readSelectedDetail({
        protocol: 2,
        ref: { backend: "codex", threadId: selected.id },
        includeWorkspaceConfiguration: true,
        workspaceDirectoryScope: "primary",
      });
      probeCounts.push(readGitStatus.mock.calls.length);
      expect(detail.workspaceDirectories).toHaveLength(1);
      expect(detail.workspaceDirectories?.[0]?.key).toBe("repo-0");
      expect(detail.workspaceDirectoriesIncomplete).toBe(true);
    }
    expect(probeCounts).toEqual([1, 1, 1, 1]);
  });

  it("admits 105 linked directories with bounded inline prefix and complete collection paging", async () => {
    const selected = makeMultiRepoThread(105);
    const readGitStatus = vi.fn(async (cwd: string) => ({ currentBranch: `branch:${cwd}` }));
    const service = makeDetailService({ getThread: () => selected, readGitStatus });

    const detail = await service.readSelectedDetail({
      protocol: 2,
      ref: { backend: "codex", threadId: selected.id },
      includeWorkspaceConfiguration: true,
    });
    expect(Buffer.byteLength(JSON.stringify(detail), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    expect(detail.workspaceDirectories?.length).toBeLessThanOrEqual(100);
    expect(detail.workspaceDirectoriesIncomplete).toBe(true);

    const paged: string[] = [];
    let cursor: string | undefined;
    do {
      const response = await service.readSelectedDetail({
        protocol: 2,
        ref: { backend: "codex", threadId: selected.id },
        collection: { name: "workspaceDirectories", cursor },
      });
      const batch = response.collectionPage?.values.workspaceDirectories ?? [];
      expect(batch.length).toBeLessThanOrEqual(100);
      paged.push(...batch.map((entry) => entry.key));
      cursor = response.collectionPage?.nextCursor;
    } while (cursor);
    expect(paged).toEqual(selected.linkedDirectories.map((directory) => directory.id));
  });

  it("never overflows the 252 KiB detail budget when base detail sits near the limit with previews", async () => {
    const selected = makeMultiRepoThread(1);
    const activeCards: ThreadSubAgentSummary[] = [
      { monitorId: "m-1", task: "live monitor", status: "running", createdAt: 1, updatedAt: 1 },
    ];
    let withPreviews = false;
    setNavigationDetailPendingWakesProjector(async () => ({
      wakes: withPreviews ? [{
        kind: "scheduled_action",
        key: "scheduled_action:w1",
        actionId: "w1",
        actionKind: "turn",
        status: "scheduled",
        displayText: "follow up",
        createdAt: 1,
        wakesAt: 2,
        createdBy: "operator",
        durable: true,
        stop: "cancel",
      }] : [],
    }));
    const service = makeDetailService({
      getThread: () => selected,
      readGitStatus: async () => ({ currentBranch: "main" }),
      activeCards: () => (withPreviews ? activeCards : []),
    });

    // Measure exact empty-preview response size, then pad `title` so the empty
    // response sits exactly 100 bytes below 252 KiB (room for all incomplete flags,
    // inside the old +512 B window).
    const emptyProbe = await service.readSelectedDetail(
      { protocol: 2, ref: { backend: "codex", threadId: selected.id } },
      { includePendingWakes: true },
    );
    const emptyBytes = Buffer.byteLength(JSON.stringify(emptyProbe), "utf8");
    const targetEmptyBytes = NAVIGATION_QUERY_MAX_RESULT_BYTES - 100;
    selected.title = "x".repeat(targetEmptyBytes - emptyBytes + selected.title!.length);
    withPreviews = true;
    const nearLimit = await service.readSelectedDetail(
      { protocol: 2, ref: { backend: "codex", threadId: selected.id } },
      { includePendingWakes: true },
    );
    expect(Buffer.byteLength(JSON.stringify(nearLimit), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    expect(nearLimit.thread?.activeSubAgentsIncomplete).toBe(true);
    expect(nearLimit.thread?.pendingWakesIncomplete).toBe(true);
  });

  it("matches findPrimaryThreadLinkedDirectory for handoff, subdirectory, and slash-variant projectKeys under primary scope", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 4, max: 18 }),
        fc.integer({ min: 1, max: 17 }),
        fc.constantFrom("exact", "subdir", "trailing-slash", "windows-sep", "handoff"),
        async (dirCount, rawPrimaryIdx, mode) => {
          const primaryIdx = rawPrimaryIdx % dirCount;
          const directories: NavigationThreadSummary["linkedDirectories"] = Array.from({ length: dirCount }, (_, index) => ({
            id: mode === "handoff" && index === primaryIdx ? `pwragent-handoff:ws-${index}` : `dir-${index}`,
            kind: "local" as const,
            label: `repo-${index}`,
            path: `/Users/dev/repos/repo-${index}`,
          }));
          const chosenPath = directories[primaryIdx]!.path;
          const projectKey = mode === "exact"
            ? chosenPath
            : mode === "subdir"
              ? `${chosenPath}/packages/core`
              : mode === "trailing-slash"
                ? `${chosenPath}/`
                : mode === "windows-sep"
                  ? `${chosenPath.replaceAll("/", "\\")}\\packages\\core\\`
                  : directories[Math.min(dirCount - 1, (primaryIdx + 1) % dirCount)]!.path;
          const selected: NavigationThreadSummary = {
            ...makeMultiRepoThread(0),
            projectKey,
            linkedDirectories: directories,
          };
          const probed: string[] = [];
          const service = makeDetailService({
            getThread: () => selected,
            readGitStatus: async (directoryPath) => {
              probed.push(directoryPath);
              return { currentBranch: `branch:${directoryPath}` };
            },
          });
          const detail = await service.readSelectedDetail({
            protocol: 2,
            ref: { backend: "codex", threadId: selected.id },
            includeWorkspaceConfiguration: true,
            workspaceDirectoryScope: "primary",
          });
          const expectedPrimary = findPrimaryThreadLinkedDirectory(directories, projectKey) ?? directories[0]!;
          expect(probed.length).toBeLessThanOrEqual(3);
          expect(detail.workspaceDirectories?.[0]?.key).toBe(expectedPrimary.id);
          expect(detail.workspaceDirectories?.[0]?.gitStatus?.currentBranch).toBe(`branch:${expectedPrimary.path}`);
          // Also retains exact match and linkedDirectories[0] when distinct.
          const exactMatch = directories.find((dir) => (dir.worktreePath ?? dir.path) === projectKey);
          if (exactMatch) {
            expect(detail.workspaceDirectories?.some((dir) => dir.key === exactMatch.id)).toBe(true);
          }
          expect(detail.workspaceDirectories?.some((dir) => dir.key === directories[0]!.id)).toBe(true);
        },
      ),
      { numRuns: Math.max(25, Math.floor(Number(process.env.MBT_RUNS ?? "40") / 4)) },
    );
  });

  it("does not let pageable secondary workspaceDirectories starve live activeSubAgents or pendingWakes", async () => {
    const selected = makeMultiRepoThread(3);
    const liveCards: ThreadSubAgentSummary[] = Array.from({ length: 15 }, (_, index) => ({
      monitorId: `live-stop-control-${index}`,
      task: `Active worker ${index} requiring composer Stop control ${"w".repeat(320)}`,
      status: "running",
      monitorThreadId: `worker-thread-${index}`,
      monitorTurnId: `worker-turn-${index}`,
      createdAt: 10 + index,
      updatedAt: 20 + index,
    }));
    setNavigationDetailPendingWakesProjector(async () => ({
      wakes: Array.from({ length: 4 }, (_, index) => ({
        kind: "scheduled_action" as const,
        key: `scheduled_action:w-${index}`,
        actionId: `w-${index}`,
        actionKind: "turn" as const,
        status: "scheduled" as const,
        displayText: `scheduled wake ${index}`,
        createdAt: 1,
        wakesAt: 100 + index,
        createdBy: "operator" as const,
        durable: true,
        stop: "cancel" as const,
      })),
    }));
    // Each of the 3 directories is ~84.5 KiB -> ~253.5 KiB total, fitting inside 252 KiB
    // on a ~1.5 KiB envelope if admitted before previews (~3 KiB leftover), which previously
    // starved the ~7 KiB of live activeSubAgents and ~1.2 KiB of pendingWakes.
    const bigStatus: NavigationDirectoryGitStatus = {
      currentBranch: "main",
      recentCommits: [{ sha: "12345678", shortSha: "1234567", subject: "r".repeat(84_500) }],
    };
    const service = makeDetailService({
      getThread: () => selected,
      readGitStatus: async () => bigStatus,
      activeCards: () => liveCards,
    });
    const detail = await service.readSelectedDetail(
      {
        protocol: 2,
        ref: { backend: "codex", threadId: selected.id },
        includeWorkspaceConfiguration: true,
      },
      { includePendingWakes: true },
    );
    expect(Buffer.byteLength(JSON.stringify(detail), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    expect(detail.workspaceDirectories?.[0]?.key).toBe("repo-0");
    expect(detail.thread?.activeSubAgents).toHaveLength(15);
    expect(detail.thread?.activeSubAgentsIncomplete).toBeUndefined();
    expect(detail.thread?.pendingWakes).toHaveLength(4);
    expect(detail.workspaceDirectoriesIncomplete).toBe(true);
    expect(detail.workspaceDirectories!.length).toBeLessThan(3);
  });

  it("scales readQueueProjection serialization linearly in O(k) across 25, 50, and 100 entries", () => {
    const counts: number[] = [];
    for (const entryCount of [25, 50, 100]) {
      let serializations = 0;
      const entries: ThreadQueuedTurnSummary[] = Array.from({ length: entryCount }, (_, index) => {
        const raw: ThreadQueuedTurnSummary = {
          queueEntryId: `q-${index}`,
          origin: "manual",
          displayText: `queued prompt ${index} ${"a".repeat(200)}`,
          createdAt: index + 1,
          position: index,
        };
        return Object.assign(Object.create({
          toJSON() {
            serializations += 1;
            return raw;
          },
        }), raw);
      });
      const service = makeDetailService({
        getThread: () => makeMultiRepoThread(0),
        readGitStatus: async () => undefined,
        queueEntries: () => entries,
      });
      const page = service.readQueueProjection({
        protocol: 2,
        ref: { backend: "codex", threadId: "dormer-coordination" },
      });
      expect(page.entries).toHaveLength(entryCount);
      expect(page.complete).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
      counts.push(serializations);
    }
    // Pre-fix quadratic loop calls toJSON k + k*(k+1)/2 times (350, 1325, 5150).
    // Linear O(k) calls toJSON at most 2*k times (actually k times).
    expect(counts[0]).toBeLessThanOrEqual(50);
    expect(counts[1]).toBeLessThanOrEqual(100);
    expect(counts[2]).toBeLessThanOrEqual(200);
  });

  it("establishes window page deltas for near-budget remote pages without charging remoteOwner", () => {
    const deltas = new NavigationWindowPageDeltas();
    const basePage: NavigationQueryPage = {
      protocol: 2,
      queryKey: "lens:inbox",
      ownerEpoch: "epoch-1",
      generation: "gen-1",
      countsRevision: "rev-1",
      coverage: { state: "complete" },
      counts: { total: 2, unread: 0, active: 0, review: 0 },
      entries: [
        {
          orderKey: "0",
          placement: { kind: "root" },
          row: {
            id: "t-1",
            source: "codex",
            ref: { backend: "codex", threadId: "t-1" },
            rowRevision: "r-1",
            ordinaryChildCount: 0,
            nativeSubAgentGroupPresent: false,
            queueCount: 0,
            queueState: "ready",
            title: "",
            titleSource: "explicit",
            linkedDirectories: [],
            inbox: { inInbox: false },
          },
        },
        {
          orderKey: "1",
          placement: { kind: "root" },
          row: {
            id: "t-2",
            source: "codex",
            ref: { backend: "codex", threadId: "t-2" },
            rowRevision: "r-2",
            ordinaryChildCount: 0,
            nativeSubAgentGroupPresent: false,
            queueCount: 0,
            queueState: "ready",
            title: "second",
            titleSource: "explicit",
            linkedDirectories: [],
            inbox: { inInbox: false },
          },
        },
      ],
      complete: true,
    };
    const overhead = Buffer.byteLength(JSON.stringify(basePage), "utf8");
    const targetOwnerBytes = NAVIGATION_QUERY_MAX_RESULT_BYTES - 512;
    basePage.entries[0]!.row.title = "x".repeat(targetOwnerBytes - overhead);
    const remotePage: NavigationQueryPage = {
      ...basePage,
      remoteOwner: {
        instanceId: "pwr_owner",
        instanceLabel: "Harold-MBP-M5-Max",
        capabilities: [...FEDERATION_CAPABILITIES],
        peerStatus: "connected",
      },
    };
    expect(navigationQueryPageBudgetBytes(remotePage)).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    expect(Buffer.byteLength(JSON.stringify(remotePage), "utf8")).toBeGreaterThan(NAVIGATION_QUERY_MAX_RESULT_BYTES);

    const first = deltas.encode("consumer-1", "", remotePage);
    expect(first.windowPagePatch?.token).toBeTruthy();
    const expandedFirst = expandNavigationRemoteOwner(first);
    expect(navigationQueryPageBudgetBytes(expandedFirst)).toBe(navigationQueryPageBudgetBytes(remotePage));

    const updated: NavigationQueryPage = {
      ...remotePage,
      generation: "gen-2",
      countsRevision: "rev-2",
      entries: [
        remotePage.entries[0]!,
        { ...remotePage.entries[1]!, row: { ...remotePage.entries[1]!.row, title: "second-edited" } },
      ],
    };
    const second = deltas.encode("consumer-1", first.windowPagePatch!.token, updated);
    expect(second.windowPagePatch?.base).toBe(first.windowPagePatch!.token);
    expect(second.entries).toHaveLength(1);
    expect(second.entries[0]!.row.id).toBe("t-2");
  });

  it("bounds searchNavigationOwners rows to 252 KiB linearly including incomplete:true and terminates on oversized rows", async () => {
    const makeSearchRow = (ownerId: string, idx: number, titlePad: string) => ({
      ref: { backend: "codex" as const, threadId: `${ownerId}-t-${idx}`, ownerInstanceId: ownerId },
      id: `${ownerId}-t-${idx}`,
      source: "codex" as const,
      title: `test match ${idx} ${titlePad}`,
      titleSource: "explicit" as const,
      linkedDirectories: [],
      inbox: { inInbox: false },
      rowRevision: `rev-${idx}`,
      ordinaryChildCount: 0,
      nativeSubAgentGroupPresent: false,
      queueCount: 0,
      queueState: "ready" as const,
    });

    // 1. Candidate rows exceeding 252 KiB (~400 KiB across 8 peers) must be
    //    linearly admitted up to the exact 252 KiB budget with limit note.
    const bigPad = "a".repeat(10_000);
    const overBudget = await searchNavigationOwners({
      request: { query: "test", limit: 40 },
      owners: Array.from({ length: 8 }, (_, index) => ({
        label: `peer-${index}`,
        target: { scope: "remote" as const, instanceId: `peer-${index}` },
      })),
      readPage: async (request): Promise<NavigationQueryPage> => {
        const ownerId = request.federationTarget?.scope === "remote" ? request.federationTarget.instanceId : "local";
        return {
          protocol: 2,
          queryKey: `search:${ownerId}`,
          ownerEpoch: "epoch-1",
          generation: "g1",
          countsRevision: "c1",
          counts: { total: 5, unread: 0, active: 0, review: 0 },
          complete: true,
          coverage: { state: "complete" },
          entries: Array.from({ length: 5 }, (_, idx) => ({
            orderKey: String(idx),
            placement: { kind: "root" as const },
            row: makeSearchRow(ownerId, idx, bigPad),
          })),
        };
      },
    });
    expect(Buffer.byteLength(JSON.stringify(overBudget), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    expect(overBudget.incomplete).toBe(true);
    expect(overBudget.notes).toContain("Search results reached the response size limit.");
    expect(overBudget.results.length).toBeGreaterThan(0);
    expect(overBudget.results.length).toBeLessThan(40);

    // 2. Exact boundary window (NAVIGATION_QUERY_MAX_RESULT_BYTES - 18, NAVIGATION_QUERY_MAX_RESULT_BYTES]
    //    when notes is already non-empty: measuring without `,"incomplete":true`
    //    would overflow 252 KiB by up to 18 bytes.
    const probeRow = makeSearchRow("peer-0", 0, "");
    const errorNote = "peer-1: failed";
    const withoutIncompleteBytes = Buffer.byteLength(
      JSON.stringify({ results: [probeRow], notes: [errorNote] }),
      "utf8",
    );
    const exactPadLength = NAVIGATION_QUERY_MAX_RESULT_BYTES - withoutIncompleteBytes - 5;
    const boundaryResult = await searchNavigationOwners({
      request: { query: "test", limit: 8 },
      owners: [
        { label: "peer-0", target: { scope: "remote", instanceId: "peer-0" } },
        { label: "peer-1", target: { scope: "remote", instanceId: "peer-1" } },
      ],
      readPage: async (request): Promise<NavigationQueryPage> => {
        const ownerId = request.federationTarget?.scope === "remote" ? request.federationTarget.instanceId : "local";
        if (ownerId === "peer-1") throw new Error("failed");
        return {
          protocol: 2,
          queryKey: `search:${ownerId}`,
          ownerEpoch: "epoch-1",
          generation: "g1",
          countsRevision: "c1",
          counts: { total: 1, unread: 0, active: 0, review: 0 },
          complete: true,
          coverage: { state: "complete" },
          entries: [{ orderKey: "0", placement: { kind: "root" as const }, row: makeSearchRow(ownerId, 0, "b".repeat(exactPadLength)) }],
        };
      },
    });
    expect(Buffer.byteLength(JSON.stringify(boundaryResult), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    expect(boundaryResult.incomplete).toBe(true);
    expect(boundaryResult.notes).toContain("Search results reached the response size limit.");
    expect(boundaryResult.results).toEqual([]);

    // 3. Even a single row exceeding 252 KiB terminates cleanly with empty results.
    const singleOversized = await searchNavigationOwners({
      request: { query: "test", limit: 8 },
      owners: [{ label: "peer-0", target: { scope: "remote", instanceId: "peer-0" } }],
      readPage: async (): Promise<NavigationQueryPage> => ({
        protocol: 2,
        queryKey: "search:peer-0",
        ownerEpoch: "epoch-1",
        generation: "g1",
        countsRevision: "c1",
        counts: { total: 1, unread: 0, active: 0, review: 0 },
        complete: true,
        coverage: { state: "complete" },
        entries: [{ orderKey: "0", placement: { kind: "root" as const }, row: makeSearchRow("peer-0", 0, "z".repeat(NAVIGATION_QUERY_MAX_RESULT_BYTES)) }],
      }),
    });
    expect(Buffer.byteLength(JSON.stringify(singleOversized), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    expect(singleOversized.results).toEqual([]);
    expect(singleOversized.incomplete).toBe(true);
    expect(singleOversized.notes).toContain("Search results reached the response size limit.");
  });

  it("matches exact FIFO oracle and 252 KiB bound across generated queue pages", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            size: fc.integer({ min: 0, max: 35_000 }),
            unicode: fc.boolean(),
          }),
          { minLength: 0, maxLength: 30 },
        ),
        (specs) => {
          const entries: ThreadQueuedTurnSummary[] = specs.map((spec, index) => ({
            queueEntryId: `q-${index}`,
            origin: "manual",
            displayText: (spec.unicode ? "💡\"\\\n" : "a").repeat(Math.floor(spec.size / (spec.unicode ? 6 : 1))),
            createdAt: index + 1,
            position: index,
          }));
          const service = makeDetailService({
            getThread: () => makeMultiRepoThread(0),
            readGitStatus: async () => undefined,
            queueEntries: () => entries,
          });
          const assembled: ThreadQueuedTurnSummary[] = [];
          let cursor: string | undefined;
          let revision: string | undefined;
          let pages = 0;
          do {
            pages += 1;
            const page = service.readQueueProjection({
              protocol: 2,
              ref: { backend: "codex", threadId: "dormer-coordination" },
              cursor,
            });
            expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
            if (revision !== undefined) expect(page.revision).toBe(revision);
            revision = page.revision;
            assembled.push(...page.entries);
            cursor = page.nextCursor;
            expect(page.complete).toBe(!cursor);
          } while (cursor && pages < 50);
          expect(cursor).toBeUndefined();
          expect(assembled).toEqual(entries);
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 20) },
    );
  });

  it("preserves exact workspaceDirectories oracle and cursor expiry across generated repo mutations", async () => {
    type Op =
      | { kind: "setRepos"; count: number; branchCount: number; primaryIndex: number }
      | { kind: "readAll" }
      | { kind: "readPrimary" }
      | { kind: "pageAll"; mutateMidPage: boolean };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("setRepos" as const),
        count: fc.integer({ min: 0, max: 25 }),
        branchCount: fc.constantFrom(5, 40, 100),
        primaryIndex: fc.integer({ min: 0, max: 24 }),
      }),
      fc.constant({ kind: "readAll" as const }),
      fc.constant({ kind: "readPrimary" as const }),
      fc.record({ kind: fc.constant("pageAll" as const), mutateMidPage: fc.boolean() }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 12 }), async (ops) => {
        let current = makeMultiRepoThread(1);
        let statusByPath = new Map<string, NavigationDirectoryGitStatus>([
          [current.linkedDirectories[0]!.path!, realisticGitStatus(0, 10)],
        ]);
        const readGitStatus = vi.fn(async (cwd: string) => statusByPath.get(cwd));
        const service = makeDetailService({ getThread: () => current, readGitStatus });
        const ref = { backend: "codex" as const, threadId: current.id };

        for (const op of ops) {
          if (op.kind === "setRepos") {
            const primaryIdx = op.count > 0 ? op.primaryIndex % op.count : 0;
            current = makeMultiRepoThread(op.count, primaryIdx);
            statusByPath = new Map(
              current.linkedDirectories.map((directory, index) => [
                directory.path!,
                realisticGitStatus(index, op.branchCount),
              ]),
            );
            continue;
          }
          if (op.kind === "readPrimary") {
            readGitStatus.mockClear();
            const detail = await service.readSelectedDetail({
              protocol: 2,
              ref,
              includeWorkspaceConfiguration: true,
              workspaceDirectoryScope: "primary",
            });
            expect(Buffer.byteLength(JSON.stringify(detail), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
            // Primary scope probes at most 2 directories (projectKey match + linkedDirectories[0] if distinct).
            expect(readGitStatus.mock.calls.length).toBeLessThanOrEqual(Math.min(2, current.linkedDirectories.length));
            if (current.linkedDirectories.length > 0) {
              const expectedPrimary = current.linkedDirectories.find(
                (directory) => (directory.worktreePath ?? directory.path) === current.projectKey,
              ) ?? current.linkedDirectories[0]!;
              expect(detail.workspaceDirectories?.[0]?.key).toBe(expectedPrimary.id);
            }
            continue;
          }
          if (op.kind === "readAll") {
            const detail = await service.readSelectedDetail({
              protocol: 2,
              ref,
              includeWorkspaceConfiguration: true,
            });
            expect(Buffer.byteLength(JSON.stringify(detail), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
            expect(Boolean(detail.workspaceDirectoriesIncomplete)).toBe((detail.workspaceDirectories?.length ?? 0) < current.linkedDirectories.length);
            continue;
          }
          // pageAll
          const assembled: string[] = [];
          let cursor: string | undefined;
          let mutated = false;
          try {
            do {
              const page = await service.readSelectedDetail({
                protocol: 2,
                ref,
                collection: { name: "workspaceDirectories", cursor },
              });
              expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
              const batch = page.collectionPage?.values.workspaceDirectories ?? [];
              assembled.push(...batch.map((entry) => entry.key));
              cursor = page.collectionPage?.nextCursor;
              if (cursor && op.mutateMidPage && !mutated) {
                mutated = true;
                current = {
                  ...current,
                  linkedDirectories: [
                    ...current.linkedDirectories,
                    { id: "repo-extra", kind: "local", label: "Extra", path: "/workspace/repo-extra" },
                  ],
                };
                statusByPath.set("/workspace/repo-extra", { currentBranch: "extra" });
              }
            } while (cursor);
            expect(mutated).toBe(false);
            expect(new Set(assembled)).toEqual(new Set(current.linkedDirectories.map((directory) => directory.id)));
            expect(assembled).toHaveLength(current.linkedDirectories.length);
          } catch (error) {
            expect(mutated).toBe(true);
            expect(error).toBeInstanceOf(NavigationQueryError);
            expect((error as NavigationQueryError).code).toBe("navigation_cursor_expired");
          }
        }
      }),
      { numRuns: Number(process.env.MBT_RUNS ?? 5) },
    );
  });

  it("bounds Git probes to the byte budget even when directory 0 is slow across 16, 32, and 64 linked repos", async () => {
    const probeCounts: number[] = [];
    for (const repoCount of [16, 32, 64]) {
      const selected = makeMultiRepoThread(repoCount);
      let releasePrimary!: () => void;
      const primaryGate = new Promise<void>((resolve) => {
        releasePrimary = resolve;
      });
      let probes = 0;
      const service = makeDetailService({
        getThread: () => selected,
        readGitStatus: async (directoryPath) => {
          probes += 1;
          const repoIndex = selected.linkedDirectories.findIndex((dir) => dir.path === directoryPath);
          if (repoIndex === 0) {
            await primaryGate;
          }
          return realisticGitStatus(Math.max(0, repoIndex), 100, 20);
        },
      });
      const pendingDetail = service.readSelectedDetail({
        protocol: 2,
        ref: { backend: "codex", threadId: selected.id },
        includeWorkspaceConfiguration: true,
        workspaceDirectoryScope: "all",
      });
      // Let fast workers run while repo-0 is still cold/pending.
      for (let tick = 0; tick < 20; tick += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      releasePrimary();
      const detail = await pendingDetail;
      expect(Buffer.byteLength(JSON.stringify(detail), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
      expect(detail.workspaceDirectories?.[0]?.key).toBe("repo-0");
      expect(detail.workspaceDirectoriesIncomplete).toBe(true);
      probeCounts.push(probes);
    }
    // ~31 KiB per repo -> at most ~8 fit in 252 KiB; with concurrency 4, probing
    // must stop once completed bytes exceed 252 KiB instead of scaling O(repoCount).
    for (const count of probeCounts) {
      expect(count).toBeLessThanOrEqual(14);
    }
  });

  it("matches a sequential prefix oracle for workspaceDirectories paging under out-of-order probes and failures", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(fc.integer({ min: 8_000, max: 70_000 }), { minLength: 4, maxLength: 18 }),
        fc.option(fc.integer({ min: 0, max: 17 }), { nil: undefined }),
        async (scheduler, sizes, rawErrorIndex) => {
          const errorIndex = rawErrorIndex !== undefined ? rawErrorIndex % sizes.length : undefined;
          const selected = makeMultiRepoThread(sizes.length);
          const statusByPath = new Map<string, NavigationDirectoryGitStatus>();
          for (let index = 0; index < sizes.length; index += 1) {
            const path = selected.linkedDirectories[index]!.path;
            statusByPath.set(path, {
              currentBranch: `branch-${index}`,
              recentCommits: [{ sha: "12345678", shortSha: "1234567", subject: "x".repeat(sizes[index]!) }],
            });
          }
          // Independent sequential oracle: probe 0..n-1 in order until total
          // bytes exceed NAVIGATION_QUERY_MAX_RESULT_BYTES or hit errorIndex.
          let oracleBytes = 0;
          let oracleExpectsError = false;
          for (let index = 0; index < sizes.length; index += 1) {
            if (index === errorIndex) {
              oracleExpectsError = true;
              break;
            }
            const entry = {
              key: selected.linkedDirectories[index]!.id,
              label: selected.linkedDirectories[index]!.label,
              path: selected.linkedDirectories[index]!.path,
              gitStatus: statusByPath.get(selected.linkedDirectories[index]!.path),
            };
            oracleBytes += Buffer.byteLength(JSON.stringify(entry), "utf8") + (index > 0 ? 1 : 0);
            if (oracleBytes > NAVIGATION_QUERY_MAX_RESULT_BYTES) {
              break;
            }
          }

          let probes = 0;
          const service = makeDetailService({
            getThread: () => selected,
            readGitStatus: async (directoryPath) => {
              probes += 1;
              const index = selected.linkedDirectories.findIndex((dir) => dir.path === directoryPath);
              return await scheduler.schedule(Promise.resolve(), `probe-${index}`).then(() => {
                if (index === errorIndex) {
                  throw new Error(`probe failed at ${index}`);
                }
                return statusByPath.get(directoryPath);
              });
            },
          });

          const readPromise = service.readSelectedDetail({
            protocol: 2,
            ref: { backend: "codex", threadId: selected.id },
            collection: { name: "workspaceDirectories" },
          });
          let done = false;
          const settled = readPromise.then(
            (value) => { done = true; return { ok: true as const, value }; },
            (error: unknown) => { done = true; return { ok: false as const, error }; },
          );
          while (!done) {
            if (scheduler.count() > 0) {
              await scheduler.waitOne();
            } else {
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          }
          const outcome = await settled;

          if (oracleExpectsError) {
            expect(outcome.ok).toBe(false);
          } else {
            expect(outcome.ok).toBe(true);
            if (outcome.ok) {
              const page = outcome.value.collectionPage!;
              expect(Buffer.byteLength(JSON.stringify(outcome.value), "utf8")).toBeLessThanOrEqual(
                NAVIGATION_QUERY_MAX_RESULT_BYTES,
              );
              const returned = page.values.workspaceDirectories ?? [];
              expect(returned.length).toBeGreaterThan(0);
              for (let i = 0; i < returned.length; i += 1) {
                expect(returned[i]?.key).toBe(`repo-${i}`);
              }
              expect(probes).toBeLessThanOrEqual(sizes.length);
            }
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 10) },
    );
  });
});
