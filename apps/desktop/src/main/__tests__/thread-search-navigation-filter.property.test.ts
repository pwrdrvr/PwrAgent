import path from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { navigationThreadFilterSignals, projectNavigationQuery, type NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import type { AppServerNotification, AppServerThreadSummary, ThreadGitWorkingState } from "@pwragent/shared/contracts/normalized-app-server";
import { NAVIGATION_GIT_FILTER_KINDS, type NavigationThreadFilter } from "@pwragent/shared/contracts/navigation";
import type { ThreadSearchRequest } from "@pwragent/shared/contracts/thread-search";
import { NAVIGATION_DIRECTORY_STATE_KINDS, passesNavigationThreadFilter } from "@pwragent/shared/navigation-thread-filter";
import {
  disposeDesktopBackendRegistry, initializeDesktopBackendRegistry, type DesktopBackendRegistry,
} from "../app-server/backend-registry";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { getDesktopAppServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { readNavigationFilterFacts } from "../app-server/navigation-filter-facts";
import { loadLocalNavigationQueryIndex } from "../app-server/navigation-query-source";
import { FederatedSearchService } from "../federation/federated-search-service";
import { DesktopMessagingBackendBridge } from "../messaging/desktop-backend-bridge";
import { setOpenQuestionSource } from "../operator-requests/open-question-thread-keys";
import { installTestOwnerHost } from "../shell/testing/owner-host-fixture";
import * as appState from "../state/app-state";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { resetDesktopOverlayStoreForTests, setDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import * as runtimeStorage from "../storage/desktop-runtime-storage";
import type { ThreadSearchService } from "../thread-search/thread-search-service";
import { legacyClient, network } from "./helpers/pwf3-desktop-network";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

/**
 * Rule: a filtered search returns exactly the text matches that the
 * Directories thread filter accepts for the same thread state. The real
 * navigation index is the oracle. The real listers feed the search: they
 * return provider rows, which carry none of the filter's fields.
 */

// One thread per state the filter can name, and one with none of them.
const THREAD_IDS = [
  "plain", "unread", "liked", "disliked", "dirty", "unpushed", "running", "snoozed", "failed",
  "held", "delivery", "blocked", "waiting", "approval", "input", "question",
] as const;
type ThreadId = (typeof THREAD_IDS)[number];

const UPDATED_AT = 1_000_000;
const WORKING_STATE: ThreadGitWorkingState = { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 0 };
let db: StateDb;
let tempDir: string;
let registry: DesktopBackendRegistry;
let index: NavigationQueryIndex;
let store: SqliteOverlayStore;
let notify: (notification: AppServerNotification) => void = () => {};
const approvals = new Set<string>(["codex:approval"]);
let searches = 0;

const keys = (id: ThreadId): ReadonlySet<string> => new Set([`codex:${id}`]);
const consumers = (id: ThreadId) => () => [{ backend: "codex", threadId: id }];

beforeAll(async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  await installTestOwnerHost();
  const temp = createTempStateDb("search-navigation-filter-");
  tempDir = temp.tempDir;
  db = StateDb.open(temp.dbPath);
  vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
  store = new SqliteOverlayStore(db);
  setDesktopOverlayStoreForTests(store);
  const project = path.join(tempDir, "project");
  const worktree = (id: ThreadId) => path.join(tempDir, "trees", id);
  const threads = THREAD_IDS.map((id): AppServerThreadSummary => ({
    id, source: "codex", title: `Orchard ${id}`, titleSource: "explicit", threadStatus: "idle",
    createdAt: 1, updatedAt: UPDATED_AT, projectKey: worktree(id),
    linkedDirectories: [{ id: project, kind: "worktree", label: "project", path: project, worktreePath: worktree(id) }],
  }));
  registry = initializeDesktopBackendRegistry(() => createDesktopBackendRegistry({
    codexClient: {
      close: async () => {},
      getInitializeResult: async () => ({ methods: [] }),
      listNativeSubAgentThreads: async () => [],
      listThreads: async ({ archived }: { archived?: boolean } = {}) => archived ? [] : structuredClone(threads),
      onNotification: (listener: typeof notify) => { notify = listener; return () => {}; },
      onPendingRequest: () => () => {},
      readThread: async () => ({ entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } }),
    } as never,
    overlayStore: store, messagingStore: null, agentToolMcpServer: null, pdfToolMcpServer: null,
    threadTitleGenerationService: null, discoverLocalAcpAgents: async () => [],
  }));
  // An injected client disables the agent search service. Build the real one.
  registryModules(registry).threadInspectionTools.threadInspectionSearchService = undefined;
  resetAppServerServiceForTests();

  for (const id of THREAD_IDS) {
    const unread = id === "unread" || id === "snoozed";
    await store.markThreadSeen({ backend: "codex", threadId: id, seenAt: 10, seenUpdatedAt: unread ? UPDATED_AT - 1 : UPDATED_AT });
  }
  for (const [threadId, emoji] of [["liked", "👍"], ["disliked", "👎"]] as const) {
    await store.mutateThreadReactions({ backend: "codex", threadId, mutation: { action: "set", emojis: [emoji] } });
  }
  for (const [id, state] of [["dirty", { dirtyFiles: 2 }], ["unpushed", { unpushedCommits: 1 }], ["plain", {}]] as const) {
    await store.writeThreadGitWorkingStateCacheEntry({
      worktreePath: worktree(id), fetchedAt: Date.now(), gitWorkingState: { ...WORKING_STATE, ...state },
    });
  }
  store.setThreadsSnoozed({ threads: [{ backend: "codex", threadId: "snoozed" }], snoozedUntil: Date.now() + 3_600_000, at: 20 });
  await store.appendTurnFailure({ backend: "codex", threadId: "failed", failure: { id: "f", turnId: "f", occurredAt: 20, message: "Stopped" } as never });
  vi.spyOn(registry, "getHeldQueuedTurnThreadKeys").mockReturnValue(new Set(keys("held")));
  vi.spyOn(registry, "getNavigationPendingRequestThreadKeysByKind").mockImplementation(() => ({
    approvalRequestThreadKeys: new Set(approvals), userInputRequestThreadKeys: keys("input"),
  }));
  vi.spyOn(runtimeStorage, "createThreadDependencyStorage").mockReturnValue({
    activeConsumers: consumers("waiting"), deliveryReviewConsumers: consumers("delivery"), 
    operatorHeldPrerequisites: () => [
      { backend: "codex", threadId: "elsewhere", condition: { backend: "codex", threadId: "blocked", when: "marked_done" } },
    ],
  } as never);
  setOpenQuestionSource({ getOpenQuestionThreadKeys: () => keys("question") });
  // The provider listing still says idle. Only the registry knows of the turn.
  notify({ method: "turn/started", params: { threadId: "running", turn: { id: "turn" } } } as never);
  await vi.waitFor(() => expect(registry.navigationThreadStatus(threads[THREAD_IDS.indexOf("running")]!)).toBe("active"));
  index = await loadLocalNavigationQueryIndex({ registry, callerReason: "navigation-query" });
});

afterAll(async () => {
  setOpenQuestionSource(undefined);
  await disposeDesktopBackendRegistry();
  resetDesktopOverlayStoreForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  db.close();
  removeTempStateDbDir(tempDir);
});

/** The metadata search behind `search_federation_threads`, on this owner. */
const federated: typeof DesktopMessagingBackendBridge.prototype.searchFederatedThreads = (request, options) =>
  new DesktopMessagingBackendBridge(registry).searchFederatedThreads(request, options);

async function searchFederated(
  options: Pick<ConstructorParameters<typeof FederatedSearchService>[0], "includeLocal" | "peers">,
  { query = "", filters }: ThreadSearchRequest,
) {
  const unused = async () => { throw new Error("Unexpected thread listing"); };
  const { results, failures, localSearch } = await new FederatedSearchService({
    ...options, local: { listThreads: unused, searchFederatedThreads: federated },
  }).search({ query, limit: 50, threadFilter: filters?.threadFilter });
  expect([failures, localSearch?.error]).toEqual([[], undefined]);
  return { results: results.map(({ thread }) => ({ threadId: thread.id })) };
}

const searchers = {
  local: (request: ThreadSearchRequest) => (getDesktopAppServerService() as unknown as {
    getThreadSearchService(): ThreadSearchService;
  }).getThreadSearchService().search(request),
  owner: (request: ThreadSearchRequest) => registry.ownerContentSearch.run(
    { searchId: String(++searches), request }, { requesterInstanceId: "viewer" }),
  agent: (request: ThreadSearchRequest) => (registryModules(registry).threadInspectionTools as unknown as {
    getThreadInspectionSearchService(): ThreadSearchService;
  }).getThreadInspectionSearchService().search(request),
  "federated local": (request: ThreadSearchRequest) => searchFederated({ peers: () => [] }, request),
  "federated peer": (request: ThreadSearchRequest) => searchFederated({ includeLocal: false, peers: () => [{
    instanceId: "owner", label: "Owner", supportsThreadFilter: true,
    backend: { listThreads: vi.fn(), searchFederatedThreads: federated },
  }] }, request),
};
const SURFACES = ["local", "owner", "agent", "federated local", "federated peer"] as const;

async function search(surface: (typeof SURFACES)[number], request: ThreadSearchRequest): Promise<string[]> {
  const { results } = await searchers[surface]({ contentMode: "metadata", limit: 50, ...request });
  return results.map(({ threadId }) => threadId).sort();
}

const accepted = (filter: NavigationThreadFilter) => index.threads
  .filter((row) => passesNavigationThreadFilter(row, filter, navigationThreadFilterSignals(row, index)))
  .map(({ id }) => id).sort();

/** The Directories lens's own page for the filter. */
const directories = (threadFilter: NavigationThreadFilter) => index.directories.flatMap(({ key }) => projectNavigationQuery({
  index, request: {
    protocol: 2, consumer: "main-sidebar", pageSize: 50,
    query: { kind: "directory", directoryKey: key, settled: "exclude", threadFilter },
  },
}).entries.map(({ row }) => row.id)).sort();

const without = (...ids: ThreadId[]) => THREAD_IDS.filter((id) => !ids.includes(id)).sort();

describe.each(SURFACES)("%s search", (surface) => {
  const review = ["approval", "blocked", "delivery", "held", "input", "unread"] as const;
  it.each<[string, ThreadSearchRequest, NavigationThreadFilter, readonly ThreadId[]]>([
    ["is:review", { query: "orchard is:review" }, { states: { include: ["review"] } }, review],
    ["-is:review", { query: "orchard -is:review" }, { states: { exclude: ["review"] } }, without(...review)],
    ["is:running", { query: "orchard is:running" }, { states: { include: ["active"] } }, ["running"]],
    ["an included emoji", { query: "orchard", filters: { threadFilter: { reactions: { include: ["👍"] } } } },
      { reactions: { include: ["👍"] } }, ["liked"]],
    ["an excluded emoji", { query: "orchard", filters: { threadFilter: { reactions: { exclude: ["👍"] } } } },
      { reactions: { exclude: ["👍"] } }, without("liked")],
    ["has:uncommitted", { query: "orchard has:uncommitted" }, { git: { include: ["uncommitted"] } }, ["dirty"]],
    ["-has:uncommitted", { query: "orchard -has:uncommitted" }, { git: { exclude: ["uncommitted"] } }, without("dirty")],
  ])("lists what Directories lists for %s", async (_name, request, filter, expected) => {
    expect(await search(surface, request)).toEqual(expected);
    expect(directories(filter)).toEqual(expected);
  });

  it("returns only threads that the navigation filter accepts for each single condition", async () => {
    const conditions: NavigationThreadFilter[] = (["include", "exclude"] as const).flatMap((side) => [
      ...NAVIGATION_DIRECTORY_STATE_KINDS.map((kind) => ({ states: { [side]: [kind] } })),
      ...NAVIGATION_GIT_FILTER_KINDS.map((kind) => ({ git: { [side]: [kind] } })),
      { reactions: { [side]: ["👍"] } },
    ]);
    for (const threadFilter of conditions) {
      const expected = accepted(threadFilter);
      // Every condition has to split the fixture, or it proves nothing.
      expect(expected.length, JSON.stringify(threadFilter)).toBeGreaterThan(0);
      expect(expected.length, JSON.stringify(threadFilter)).toBeLessThan(THREAD_IDS.length);
      expect(await search(surface, { query: "orchard", filters: { threadFilter } }), JSON.stringify(threadFilter)).toEqual(expected);
    }
  });

  it("returns only threads that the navigation filter accepts for combined conditions", async () => {
    const tri = <T>(values: readonly T[]) => fc.record({
      include: fc.subarray([...values]), exclude: fc.subarray([...values], { maxLength: 2 }),
    }, { requiredKeys: [] });
    await fc.assert(fc.asyncProperty(fc.record({
      states: tri(NAVIGATION_DIRECTORY_STATE_KINDS), git: tri(NAVIGATION_GIT_FILTER_KINDS), reactions: tri(["👍", "👎"]),
    }, { requiredKeys: [] }), async (threadFilter) => {
      expect(await search(surface, { query: "orchard", filters: { threadFilter } })).toEqual(accepted(threadFilter));
    }), { numRuns: 5 });
  });

  it("adds no SQLite write to a filtered search", async () => {
    await search(surface, { query: "orchard" });
    const { writes } = await measureSqliteWrites(() => search(surface, { query: "orchard is:review" }));
    expect(writes.commits).toBe(0);
  });

  it("joins filter fields only for the threads in the searched project", async () => {
    const join = vi.spyOn(store, "readNavigationQueryThreads");
    try {
      expect(await search(surface, { query: "orchard @liked -is:running" })).toEqual(["liked"]);
      expect(join.mock.calls.flatMap(([{ threads }]) => threads.map(({ id }) => id))).toEqual(["liked"]);
    } finally {
      join.mockRestore();
    }
  });
});

it("filters an owner search without navigation maintenance", async () => {
  const listWithMaintenance = vi.spyOn(registry, "listThreads");
  const reconcile = vi.spyOn(registry, "reconcileSqliteNavigationThreads");
  const probe = vi.spyOn(registry, "readWorktreeWorkingStateEntries");
  await search("owner", { query: "orchard has:uncommitted is:review" });
  for (const spy of [listWithMaintenance, reconcile, probe]) expect(spy).not.toHaveBeenCalled();
});

// v1.6.34 to v1.6.40 judge each returned row again, by these fields alone.
const recheckedByShippedViewer: Array<[string, NavigationThreadFilter, ThreadId]> = [
  ["state", { states: { include: ["review"] } }, "unread"],
  ["a turn the provider listing missed", { states: { include: ["active"] } }, "running"],
  ["reaction", { reactions: { include: ["👍"] } }, "liked"],
  ["working tree", { git: { include: ["uncommitted"] } }, "dirty"],
];
it.each([false, true].flatMap((routed) => recheckedByShippedViewer.map((entry) => [routed, ...entry] as const)))(
  "sends the fields a shipped viewer rechecks (gateway %s, %s)", async (routed, _name, threadFilter, id) => {
    const graph = await network(routed);
    Object.assign(graph.owner.desktop.backend, { searchFederatedThreads: federated });
    const legacy = legacyClient(graph);
    legacy.capabilities.push("federated_search");
    for (const viewer of [graph.backend, legacy.engine]) {
      const { threads } = await viewer.searchFederatedThreads({ query: "orchard", limit: 50, threadFilter });
      const kept = threads.filter((thread) => {
        const row = { inbox: { inInbox: false }, ...thread };
        return passesNavigationThreadFilter({
          threadStatus: row.threadStatus, inbox: row.inbox, gitWorkingState: row.gitWorkingState,
          reactions: (row as { reactions?: string[] }).reactions,
        }, threadFilter);
      });
      expect(kept.map((thread) => thread.id)).toContain(id);
    }
  });

it("still filters the rows of a peer that cannot filter", async () => {
  const searchFederatedThreads = vi.fn(async () => ({
    threads: (["liked", "plain"] as const).map((id) => ({
      id, title: "Orchard", titleSource: "explicit" as const, source: "codex" as const, linkedDirectories: [],
      ...(id === "liked" ? { reactions: ["👍"] } : {}),
    })), totalCount: 2, truncated: false,
  }));
  const { results } = await searchFederated({ includeLocal: false, peers: () => [{
    instanceId: "old", label: "Old", backend: { listThreads: vi.fn(), searchFederatedThreads },
  }] }, { query: "orchard", filters: { threadFilter: { reactions: { include: ["👍"] } } } });
  expect(searchFederatedThreads).toHaveBeenCalledWith(expect.not.objectContaining({ threadFilter: expect.anything() }), expect.anything());
  expect(results).toEqual([{ threadId: "liked" }]);
});

type Step = "start" | "ask" | "answer" | "complete";

/**
 * Rule: the state a filter judges is one the thread really had during the
 * read. An approval exists only while its turn runs, so "idle and waiting for
 * approval" can only come from two reads on either side of an event.
 */
async function readFactsDuring([before, during]: [Step[], Step[]]) {
  const id = `racer-${++searches}`;
  const racer = { ...index.threads[0]!, id, threadStatus: "idle" as const };
  const state = { status: "idle", approval: false };
  let seen: Array<typeof state> = [];
  const run = async (steps: Step[]) => {
    for (const step of steps) {
      // Skip what a provider cannot send, such as an approval without a turn.
      if (step === "start" && state.status === "idle") {
        notify({ method: "turn/started", params: { threadId: id, turn: { id } } } as never);
        state.status = "active";
      } else if (step === "ask" && state.status === "active") {
        approvals.add(`codex:${id}`);
        state.approval = true;
      } else if (step === "answer" && state.approval) {
        approvals.delete(`codex:${id}`);
        state.approval = false;
      } else if (step === "complete" && state.status === "active" && !state.approval) {
        notify({ method: "turn/completed", params: { threadId: id, turnId: id, turn: { id, status: "completed", output: [] } } } as never);
        state.status = "idle";
      } else continue;
      // The registry applies an event later; a state counts once it has.
      await vi.waitFor(() => expect(registry.navigationThreadStatus(racer)).toBe(state.status), { interval: 1 });
      seen.push({ ...state });
    }
  };
  await run(before);
  seen = [{ ...state }];
  const hydrate = registry.hydrateThreadGitWorkingStates.bind(registry);
  const seam = vi.spyOn(registry, "hydrateThreadGitWorkingStates").mockImplementation(async (threads, options) => {
    await run(during);
    return await hydrate(threads, options);
  });
  try {
    const { row, signals } = (await readNavigationFilterFacts(registry, [racer])).get(`codex:${id}`)!;
    expect(seen).toContainEqual({ status: row.threadStatus, approval: signals.hasApproval });
  } finally {
    seam.mockRestore();
    await run(["answer", "complete"]);
  }
}

// Shrunk from the property below: the status came from the first read, the
// approval from the last.
it("never judges a thread as idle and waiting for approval when its turn starts mid-read", async () => {
  await readFactsDuring([[], ["start", "ask"]]);
});

it("judges each thread by a state it had during the read", async () => {
  const steps = fc.array(fc.constantFrom<Step>("start", "ask", "answer", "complete"), { maxLength: 6, size: "max" });
  await fc.assert(fc.asyncProperty(fc.tuple(steps, steps), readFactsDuring), { numRuns: 5 });
});
