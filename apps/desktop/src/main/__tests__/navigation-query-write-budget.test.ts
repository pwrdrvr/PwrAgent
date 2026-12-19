import { afterEach, expect, it, vi } from "vitest";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { LocalOwnerNavigationTransport } from "../federation/local-owner-navigation-transport";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import { type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import * as navigationState from "@pwragent/shared/navigation-state";

const mocks = vi.hoisted(() => ({
  store: undefined as unknown as SqliteOverlayStore,
  threads: [] as NavigationThreadSummary[],
}));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => mocks.store }));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({
  listThreads: async () => mocks.threads,
  withNavigationPrimaryGitRepositories: (threads: NavigationThreadSummary[]) => threads,
  hydrateThreadGitWorkingStates: async (threads: NavigationThreadSummary[]) => threads,
  withNavigationSubAgentActivity: (threads: []) => threads,
  getNavigationInputRequestThreadKeys: () => new Set(["codex:thread-999"]),
}) }));
vi.mock("../app-server/scratch-projects", () => ({ resolveScratchProjectsRoots: () => [] }));
import { loadLocalNavigationQueryIndex } from "../app-server/navigation-query-source";
import { NavigationQueryStore } from "../app-server/navigation-query-store";

afterEach(() => vi.unstubAllEnvs());

it("adds zero SQLite commits for real overlay-backed query, model inventory, facet, cursor and Attention reads", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const db = openInMemoryStateDb();
  mocks.store = new SqliteOverlayStore(db);
  mocks.threads = Array.from({ length: 1000 }, (_, index) => ({
    source: "codex", id: `thread-${index}`, title: `Thread ${index}`, titleSource: "derived",
    createdAt: index + 1, updatedAt: index + 1, threadStatus: "active", linkedDirectories: [], inbox: { inInbox: true },
  }));
  try {
    await mocks.store.addRemoteThreadPin({ ref: buildFederatedThreadRef({ backend: "codex", threadId: "remote", instanceId: "peer" }),
      instanceLabel: "Peer", summary: { ...mocks.threads[0]!, id: "remote", summary: "Selected-only data".repeat(10_000) } });
    await mocks.store.markThreadSeen({ backend: "codex", threadId: "thread-0", seenUpdatedAt: 1 });
    mocks.threads[0] = { ...mocks.threads[0]!, updatedAt: 2000,
      linkedDirectories: [{ id: "isolated", kind: "local", label: "Isolated", path: "/fixture/isolated" }] };
    const queries = new NavigationQueryStore();
    const { writes } = await measureSqliteWrites(async () => {
      const pins = await mocks.store.readRemoteThreadPinNavigationRows();
      expect(pins).toHaveLength(1);
      expect(pins[0]).not.toHaveProperty("summary");
      const loadIndex = () => loadLocalNavigationQueryIndex({ callerReason: "navigation-write-budget" });
      const local = new LocalOwnerNavigationTransport({ getNavigationQueryPage: (request) =>
        queries.readPage({ loadIndex, scopeKey: "native-budget", request }) });
      const native = await local.request({ method: "backend.getNavigationQueryPage", params: {
        protocol: 2, consumer: "main-sidebar", inventory: "viewer", query: { kind: "lens", lens: "inbox" },
      } }, "native-budget");
      expect(native).toMatchObject({ protocol: 2, counts: { active: 1000 } });
      const updated = await queries.readPage({ loadIndex, scopeKey: "exact", request: {
        protocol: 2, consumer: "main-sidebar", inventory: "owner", query: { kind: "exact", identities: [{ backend: "codex", threadId: "thread-0" }] },
      } });
      expect(updated.entries[0]?.row.inbox).toMatchObject({ inInbox: true, reason: "updated-since-seen" });
      expect(updated.metadataDependencies?.threadKeys).toContain(JSON.stringify([null, "codex", "thread-0"]));
      const request = { protocol: 2 as const, consumer: "star-map" as const,
        query: { kind: "star-map" as const, filters: {} }, pageSize: 10,
        attentionView: { id: "window", promoteOnTurnEnd: true } };
      const first = await queries.readPage({ loadIndex, request, scopeKey: "viewer" });
      expect(first.counts.active).toBe(1000);
      expect(first.facets?.matches.approval).toBe(1);
      await queries.readPage({ loadIndex, request: { ...request, cursor: first.nextCursor }, scopeKey: "viewer" });
      await queries.readPage({ loadIndex, request, scopeKey: "viewer" });
      const inventory = await queries.readPage({ loadIndex, scopeKey: "settings", request: {
        protocol: 2, consumer: "settings", backend: "codex", query: { kind: "model-inventory" },
      } });
      expect(inventory.modelGroups?.[0]?.threadCount).toBe(1000);
      const group = await queries.readPage({ loadIndex, scopeKey: "archive", request: {
        protocol: 2, consumer: "main-sidebar", query: { kind: "group-members", roots: [{ backend: "codex", threadId: "thread-0" }] }, pageSize: 10,
      } });
      expect(group.entries.map(({ row }) => row.id)).toEqual(["thread-0"]);
    });
    expectSqliteWriteBudget({ scenario: "navigation-owner-query-reads", writes,
      note: "1,000 real overlay-backed rows, owner Attention metadata, facet counts, model inventory, page continuation and repeated query: zero commits; 0 MB/day added WAL" });
    expect(writes.commits).toBe(0);
  } finally { db.close(); }
});


it("builds the owner index without materializing private provider, overlay, or launchpad collections", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const db = openInMemoryStateDb();
  mocks.store = new SqliteOverlayStore(db);
  const secret = "private selected data ".repeat(100_000);
  mocks.threads = [{ source: "codex", id: "owner", title: "Owner", titleSource: "explicit",
    summary: secret, linkedDirectories: [], inbox: { inInbox: false }, updatedAt: 2,
    codexNativeSubAgents: Array.from({ length: 100 }, (_, i) => ({ threadId: `worker-${i}`, title: secret })),
  }];
  await mocks.store.markThreadSeen({ backend: "codex", threadId: "owner", seenUpdatedAt: 1 });
  db.raw.prepare("UPDATE threads SET payload = ?").run(JSON.stringify({ backend: "codex", threadId: "owner",
    executionMode: "default", extraLinkedDirectories: [], lastSeenUpdatedAt: 1,
    fastMode: true, subthreadsCollapsed: false, prAutoDispatchEnabled: true,
    agent: { name: "Agent", instructions: secret, instructionLineCount: 42, instructionsTooLong: true, createdAt: 1, updatedAt: 2 },
    questionnaireActivityLog: [{ text: secret }], queuedTurns: [{ prompt: secret }],
    detachedPrs: [{ provider: "github.com", org: "owner", repo: "repo", number: 1, lifecycleState: "merged", commitShas: ["abc"] }],
  }));
  db.raw.prepare("INSERT INTO directory_launchpads(directory_path, payload, created_at, updated_at) VALUES (?, ?, 1, 2)").run("directory:/launchpad", JSON.stringify({
    directoryKey: "directory:/launchpad", directoryKind: "directory", directoryLabel: "Launchpad", directoryPath: "/launchpad",
    backend: "codex", executionMode: "default", prompt: secret, codexEnvironmentRuntime: { output: secret }, createdAt: 1, updatedAt: 2,
  }));
  const legacy = vi.spyOn(mocks.store, "reconcileNavigationSnapshot");
  try {
    const { writes } = await measureSqliteWrites(async () => {
      const index = await loadLocalNavigationQueryIndex({ callerReason: "compact-index-regression" });
      expect(legacy).not.toHaveBeenCalled();
      expect(JSON.stringify(index)).not.toContain("private selected data");
      expect(Buffer.byteLength(JSON.stringify(index), "utf8")).toBeLessThan(8 * 1024);
      expect(index.threads[0]).toMatchObject({ fastMode: true, subthreadsCollapsed: false, prAutoDispatchEnabled: true,
        nativeSubAgentCount: 100, agent: { name: "Agent", instructionLineCount: 42, instructionsTooLong: true } });
      expect(index.directories.find((directory) => directory.key === "directory:/launchpad")?.launchpad?.backend).toBe("codex");
      expect(mocks.store.readDetachedThreadPullRequests({ backend: "codex", threadIds: ["owner"] }))
        .toEqual({ owner: [expect.objectContaining({ number: 1, commitShas: ["abc"] })] });
    });
    expect(writes.commits).toBe(0);
  } finally { legacy.mockRestore(); db.close(); }
});

it("initializes unread once at owner startup and preserves off-page updates across restart", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const db = openInMemoryStateDb();
  mocks.store = new SqliteOverlayStore(db);
  mocks.threads = Array.from({ length: 1000 }, (_, i) => ({ source: "codex", id: `initial-${i}`,
    title: String(i), titleSource: "explicit", linkedDirectories: [], updatedAt: 1, inbox: { inInbox: false } }));
  try {
    const initial = await loadLocalNavigationQueryIndex({ callerReason: "startup-baseline" });
    expect(initial.threads.every((thread) => !thread.inbox.inInbox)).toBe(true);
    const { writes } = await measureSqliteWrites(async () => {
      expect(mocks.store.initializeNavigationUnreadBaseline(initial.threads)).toBe(true);
    });
    expectSqliteWriteBudget({ scenario: "navigation-unread-initial-baseline", writes,
      note: "One profile-lifetime startup commit for 1,000 initial seen versions; no periodic writes or query writes; 0 MB/day recurring WAL" });
    mocks.threads[999] = { ...mocks.threads[999]!, updatedAt: 2 };
    mocks.threads.push({ ...mocks.threads[0]!, id: "new-thread" });
    // New store instance represents a restarted owner reading the persisted baseline.
    mocks.store = new SqliteOverlayStore(db);
    const { writes: queryWrites } = await measureSqliteWrites(async () => {
      const updated = await loadLocalNavigationQueryIndex({ callerReason: "after-restart" });
      expect(updated.threads.find((thread) => thread.id === "initial-999")?.inbox).toMatchObject({ inInbox: true, reason: "updated-since-seen" });
      expect(updated.threads.find((thread) => thread.id === "initial-0")?.inbox.inInbox).toBe(false);
      expect(updated.threads.find((thread) => thread.id === "new-thread")?.inbox).toMatchObject({ inInbox: true, reason: "new-thread" });
      expect(mocks.store.initializeNavigationUnreadBaseline(updated.threads)).toBe(false);
    });
    expect(queryWrites.commits).toBe(0);
    await mocks.store.markThreadSeen({ backend: "codex", threadId: "initial-999", seenUpdatedAt: 2 });
    const seen = await loadLocalNavigationQueryIndex({ callerReason: "accepted-reply" });
    expect(seen.threads.find((thread) => thread.id === "initial-999")?.inbox.inInbox).toBe(false);
  } finally { db.close(); }
});

it("preserves unread state when initializing a profile with a legacy baseline", async () => {
  const db = openInMemoryStateDb();
  mocks.store = new SqliteOverlayStore(db);
  mocks.threads = [{ source: "codex", id: "existing", title: "Existing", titleSource: "explicit",
    linkedDirectories: [], updatedAt: 1, inbox: { inInbox: false } }];
  try {
    await mocks.store.reconcileNavigationSnapshot({ backend: "all", fetchedAt: 1, threads: mocks.threads });
    mocks.threads[0] = { ...mocks.threads[0]!, updatedAt: 2 };
    const before = await loadLocalNavigationQueryIndex({ callerReason: "legacy-upgrade" });
    expect(before.threads[0]?.inbox.inInbox).toBe(true);
    mocks.store.initializeNavigationUnreadBaseline(before.threads);
    const after = await loadLocalNavigationQueryIndex({ callerReason: "modern-baseline" });
    expect(after.threads[0]?.inbox).toEqual(before.threads[0]?.inbox);
  } finally { db.close(); }
});

it("projects the immediate parents of a deep owner tray with one overlay lookup per thread", async () => {
  const db = openInMemoryStateDb();
  mocks.store = new SqliteOverlayStore(db);
  const materialize = navigationState.materializeNavigationThreads;
  let lookups = 0;
  const projection = vi.spyOn(navigationState, "materializeNavigationThreads").mockImplementation(params =>
    materialize({ ...params, overlayByThreadKey: new Proxy(params.overlayByThreadKey, {
      get(overlays, key) {
        lookups += 1;
        return Reflect.get(overlays, key);
      },
    }) }));
  try {
    const sizes = [64, 128, 256];
    const lookupCounts: number[] = [];
    for (const count of sizes) {
      mocks.threads = Array.from({ length: count }, (_, i) => ({ source: "codex", id: `tray-${i}`,
        title: String(i), titleSource: "explicit", linkedDirectories: [], updatedAt: i + 1, inbox: { inInbox: false } }));
      db.raw.transaction(() => {
        for (const [i, thread] of mocks.threads.entries()) {
          mocks.store["putThread"](`codex:${thread.id}`, {
            backend: "codex", threadId: thread.id, executionMode: "default", extraLinkedDirectories: [],
            parentThreadId: mocks.threads[i - 1]?.id,
          });
        }
      })();
      lookups = 0;
      const index = await loadLocalNavigationQueryIndex({ callerReason: "deep-owner-tray" });
      const parents = new Map(index.threads.map(thread => [thread.id, thread.parentThreadId]));
      expect(mocks.threads.map(thread => parents.get(thread.id))).toEqual(mocks.threads.map((_, i) => mocks.threads[i - 1]?.id));
      lookupCounts.push(lookups);
    }
    expect(lookupCounts).toEqual(sizes);
  } finally {
    projection.mockRestore();
    db.close();
  }
});
