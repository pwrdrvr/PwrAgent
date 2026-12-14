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
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { NavigationDetailService, setNavigationDetailPendingWakesProjector } from "../app-server/navigation-detail-service";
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

function realisticGitStatus(repoIndex: number, branchCount = 100): NavigationDirectoryGitStatus {
  const branches = Array.from(
    { length: branchCount },
    (_, index) => `feature/repo-${repoIndex}-branch-metadata-${index}`,
  );
  const baseBranches = branches.map((branch) => `origin/${branch}`);
  return {
    currentBranch: "main",
    defaultBranch: "main",
    branches,
    handoffBranches: branches,
    baseBranches,
    branchDetails: branches.map((name) => ({ name, lastCommitAt: 1_800_000_000 })),
    baseBranchDetails: baseBranches.map((name) => ({ name, lastCommitAt: 1_800_000_000 })),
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

  it("terminates searchNavigationOwners even when peer error notes exceed the byte budget", async () => {
    const result = await searchNavigationOwners({
      request: { query: "test", limit: 8 },
      owners: Array.from({ length: 8 }, (_, index) => ({
        label: `peer-${index}`,
        target: { scope: "remote" as const, instanceId: `peer-${index}` },
      })),
      readPage: async () => {
        throw new Error("x".repeat(600));
      },
    });
    expect(result.results).toEqual([]);
    expect(result.incomplete).toBe(true);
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
});
