import { setTimeout as delay } from "node:timers/promises";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationSnapshot } from "@pwragent/shared/contracts/navigation";
import { projectNavigationQuery } from "@pwragent/owner-core/navigation-query-projection";
import {
  hibernationKeepReason,
  SETTLED_CHECKOUT_HIBERNATION_GRACE_MS,
} from "../app-server/checkout-hibernation";
import { setSettledThreadsReleaser } from "../app-server/settled-thread-release";
import {
  setLocalThreadSettled,
  setLocalThreadsSettled,
  settleLocalDirectoryUnpinned,
} from "../app-server/thread-settle-service";
import { capturePlacementUndo, undoLocalThreadPlacement } from "../app-server/thread-placement-undo";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { SETTLED_TRAY_DESCENDANTS_BACKFILLED_META_KEY } from "@pwragent/sqlite-storage/settled-tray-backfill";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { ScriptedCodexTransport } from "./fixtures/turn-event-stream-codex-transport";
import { startDesktopOwnerFixture, type DesktopOwnerFixture } from "./helpers/desktop-owner-fixture";

const owner = vi.hoisted(() => ({
  registry: undefined as unknown,
  overlayStore: undefined as unknown,
}));

vi.mock("../app-server/backend-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-server/backend-registry")>()),
  getDesktopBackendRegistry: () => owner.registry,
  getExistingDesktopBackendRegistry: () => owner.registry,
}));
vi.mock("../storage/desktop-overlay-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../storage/desktop-overlay-store")>()),
  getDesktopOverlayStore: () => owner.overlayStore,
}));
vi.mock("../acp/acp-instance-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp/acp-instance-discovery")>()),
  discoverLocalAcpAgentRecords: vi.fn(async () => []),
}));
vi.mock("../log", () => ({ getMainLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock("../codex-app-server/stdio-transport", async () => ({
  StdioJsonRpcTransport: (await import("./fixtures/turn-event-stream-codex-transport")).ScriptedCodexTransport,
}));

let fixture: DesktopOwnerFixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
  owner.registry = undefined;
  owner.overlayStore = undefined;
  setSettledThreadsReleaser(undefined);
  vi.unstubAllEnvs();
});

async function until(check: () => Promise<boolean> | boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await check()) return;
    await delay(2);
  }
  throw new Error(`${label} did not settle`);
}

function createMessagingStub() {
  const revoked: Array<{ backend: string; threadId: string; origin: string }> = [];
  const batchCalls: number[] = [];
  const cleaner = {
    requestBindingRevokeAllForThread: vi.fn(async (params: { backend: string; threadId: string; origin: string }) => {
      batchCalls.push(1);
      revoked.push(params);
      return { revokedCount: 1, notifiedCount: 1 };
    }),
    requestBindingRevokeAllForThreads: vi.fn(async (params: {
      threads: ReadonlyArray<{ backend: string; threadId: string }>;
      origin: string;
    }) => {
      batchCalls.push(params.threads.length);
      for (const thread of params.threads) revoked.push({ ...thread, origin: params.origin });
      return { revokedCount: params.threads.length, notifiedCount: params.threads.length };
    }),
  };
  const messagingStore = {
    deletePendingIntentsForThread: vi.fn(async () => []),
    deletePendingIntentsForThreads: vi.fn(async () => []),
    findActiveBindingsForThread: vi.fn(async () => []),
    findActiveBindingsForBackend: vi.fn(async () => []),
    findActiveBindings: vi.fn(async () => []),
    revokeBinding: vi.fn(async () => undefined),
  };
  return { revoked, batchCalls, cleaner, messagingStore };
}

function makeHibernationCandidate(
  threadId: string,
  settledAt: number | undefined,
  now: number,
) {
  const worktreePath = `/Users/fixture/.pwragent/worktrees/${threadId}/repo`;
  const thread: AppServerThreadSummary = {
    id: threadId,
    source: "codex",
    title: `Thread ${threadId}`,
    titleSource: "explicit",
    linkedDirectories: [{ id: "d", kind: "worktree", label: "repo", path: "/Users/fixture/repo", worktreePath }],
    projectKey: worktreePath,
    updatedAt: now,
    threadStatus: "idle",
  };
  return {
    thread,
    overlay: {
      backend: "codex" as const,
      threadId,
      extraLinkedDirectories: [],
      ...(settledAt !== undefined ? { settledAt } : {}),
    },
  };
}

describe("Settle and Unsettle across thread groups", () => {
  it("settles parent, child, and grandchild together so descendants hibernate, stay settled when unlinked, and unsettle cleanly", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    ScriptedCodexTransport.reset();
    const stub = createMessagingStub();
    fixture = await startDesktopOwnerFixture({
      tempPrefix: "pwragent-settle-group",
      runtimeInstanceId: "settle-group-desktop",
      messagingStore: stub.messagingStore,
    });
    owner.registry = fixture.registry;
    owner.overlayStore = fixture.overlayStore;
    fixture.registry.setMessagingArchiveCleaner(stub.cleaner);

    const releasedSessions: string[] = [];
    const releaseSpy = vi.spyOn(fixture.registry, "releaseSettledThreadSession")
      .mockImplementation(async ({ threadId }) => { releasedSessions.push(threadId); });

    const settledEvents: Array<{ threadId: string; threadIds?: string[]; settledAt?: number }> = [];
    const unsubscribe = fixture.registry.onEvent((event) => {
      if (event.notification.method === "thread/settled/updated") {
        settledEvents.push(event.notification.params as { threadId: string; threadIds?: string[]; settledAt?: number });
      }
    });

    try {
      const parent = (await fixture.registry.startThread({ backend: "codex", cwd: fixture.workspace })).threadId;
      const child = (await fixture.registry.startThread({ backend: "codex", cwd: fixture.workspace })).threadId;
      const grandchild = (await fixture.registry.startThread({ backend: "codex", cwd: fixture.workspace })).threadId;
      const sibling = (await fixture.registry.startThread({ backend: "codex", cwd: fixture.workspace })).threadId;
      await fixture.overlayStore.setThreadParent({ backend: "codex", threadId: child, parentThreadId: parent, parentThreadBackend: "codex" });
      await fixture.overlayStore.setThreadParent({ backend: "codex", threadId: sibling, parentThreadId: parent, parentThreadBackend: "codex" });
      await fixture.overlayStore.setThreadParent({ backend: "codex", threadId: grandchild, parentThreadId: child, parentThreadBackend: "codex" });

      const { result: settleRes, writes: settleWrites } = await measureSqliteWrites(() =>
        setLocalThreadSettled({ backend: "codex", threadId: parent, settled: true }),
      );
      expect(settleRes.settledAt).toBeDefined();
      expect(settleWrites.commits).toBe(1);

      // Every descendant holds settledAt, released its session, revoked messaging bindings,
      // and qualifies for checkout hibernation after the 10-minute grace window.
      const readSettledAt = async (threadId: string) =>
        (await fixture!.overlayStore.getThreadOverlayState({ backend: "codex", threadId }))?.settledAt;

      const allIds = [parent, child, sibling, grandchild];
      const settledTimestamps = await Promise.all(allIds.map(readSettledAt));
      expect(settledTimestamps.every((ts) => ts !== undefined)).toBe(true);
      expect(releasedSessions.sort()).toEqual([...allIds].sort());
      expect(stub.revoked.map((r) => r.threadId).sort()).toEqual([...allIds].sort());
      expect(stub.batchCalls).toEqual([4]);
      expect(settledEvents).toHaveLength(1);

      const afterGrace = settleRes.settledAt! + SETTLED_CHECKOUT_HIBERNATION_GRACE_MS;
      const policy = { enabled: true, idleDays: 7, maxSnapshotMb: 100, removeRebuildableOutput: true, restoreOn: "send" as const };
      for (const [idx, id] of allIds.entries()) {
        expect(hibernationKeepReason(
          makeHibernationCandidate(id, settledTimestamps[idx], afterGrace),
          afterGrace,
          policy,
          { busy: false, sharedPath: false },
        )).toBeUndefined();
      }

      // Unlinking a settled grandchild from its parent keeps it settled instead of popping it out.
      await fixture.overlayStore.setThreadParent({
        backend: "codex", threadId: grandchild, parentThreadId: null, parentThreadBackend: null,
      });
      expect(await readSettledAt(grandchild)).toBeDefined();

      // Unsettling a settled child leaves the settled parent and sibling settled.
      settledEvents.length = 0;
      const { result: childUnsettle, writes: childUnsettleWrites } = await measureSqliteWrites(() =>
        setLocalThreadSettled({ backend: "codex", threadId: child, settled: false }),
      );
      expect(childUnsettle.settledAt).toBeUndefined();
      expect(childUnsettleWrites.commits).toBe(1);
      expect(await readSettledAt(child)).toBeUndefined();
      expect(await readSettledAt(parent)).toBeDefined();
      expect(await readSettledAt(sibling)).toBeDefined();

      // Unsettling the parent unsettles both parent and its remaining settled sibling in one commit.
      settledEvents.length = 0;
      const { result: parentUnsettle, writes: parentUnsettleWrites } = await measureSqliteWrites(() =>
        setLocalThreadSettled({ backend: "codex", threadId: parent, settled: false }),
      );
      expect(parentUnsettle.settledAt).toBeUndefined();
      expect(parentUnsettleWrites.commits).toBe(1);
      expect(settledEvents).toHaveLength(1);
      expect(await readSettledAt(parent)).toBeUndefined();
      expect(await readSettledAt(sibling)).toBeUndefined();

      // Undo of parent Unsettle restores parent + sibling together in one commit.
      expect(parentUnsettle.undoToken).toBeDefined();
      const { writes: undoWrites } = await measureSqliteWrites(() =>
        undoLocalThreadPlacement([parentUnsettle.undoToken!]),
      );
      expect(undoWrites.commits).toBe(1);
      expect(await readSettledAt(parent)).toBeDefined();
      expect(await readSettledAt(sibling)).toBeDefined();
      expect(await readSettledAt(child)).toBeUndefined();
    } finally {
      unsubscribe();
      releaseSpy.mockRestore();
    }
  });

  it("preserves an already-settled child on Undo of its parent's Settle", async () => {
    ScriptedCodexTransport.reset();
    fixture = await startDesktopOwnerFixture({
      tempPrefix: "pwragent-settle-group-undo",
      runtimeInstanceId: "settle-group-undo",
    });
    owner.registry = fixture.registry;
    owner.overlayStore = fixture.overlayStore;

    const parent = (await fixture.registry.startThread({ backend: "codex", cwd: fixture.workspace })).threadId;
    const preSettledChild = (await fixture.registry.startThread({ backend: "codex", cwd: fixture.workspace })).threadId;
    const freshChild = (await fixture.registry.startThread({ backend: "codex", cwd: fixture.workspace })).threadId;
    await fixture.overlayStore.setThreadParent({ backend: "codex", threadId: preSettledChild, parentThreadId: parent, parentThreadBackend: "codex" });
    await fixture.overlayStore.setThreadParent({ backend: "codex", threadId: freshChild, parentThreadId: parent, parentThreadBackend: "codex" });

    const first = await setLocalThreadSettled({ backend: "codex", threadId: preSettledChild, settled: true });
    expect(first.settledAt).toBeDefined();

    const parentSettle = await setLocalThreadSettled({ backend: "codex", threadId: parent, settled: true });
    expect(parentSettle.undoToken).toBeDefined();
    expect((await fixture.overlayStore.getThreadOverlayState({ backend: "codex", threadId: freshChild }))?.settledAt).toBeDefined();

    await undoLocalThreadPlacement([parentSettle.undoToken!]);
    expect((await fixture.overlayStore.getThreadOverlayState({ backend: "codex", threadId: parent }))?.settledAt).toBeUndefined();
    expect((await fixture.overlayStore.getThreadOverlayState({ backend: "codex", threadId: freshChild }))?.settledAt).toBeUndefined();
    expect((await fixture.overlayStore.getThreadOverlayState({ backend: "codex", threadId: preSettledChild }))?.settledAt).toBe(first.settledAt);
  });

  it("keeps Settle Unpinned root counts accurate while settling descendants in one commit", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    ScriptedCodexTransport.reset();
    fixture = await startDesktopOwnerFixture({
      tempPrefix: "pwragent-settle-dir-group",
      runtimeInstanceId: "settle-dir-group",
    });
    owner.registry = fixture.registry;
    owner.overlayStore = fixture.overlayStore;

    const root = (await fixture.registry.startThread({ backend: "codex", cwd: fixture.workspace })).threadId;
    const child = (await fixture.registry.startThread({ backend: "codex", cwd: fixture.workspace })).threadId;
    await fixture.overlayStore.setThreadParent({ backend: "codex", threadId: child, parentThreadId: root, parentThreadBackend: "codex" });
    const directoryKey = `directory:${canonicalizeNavigationPath(fixture.workspace)}`;

    const preview = await settleLocalDirectoryUnpinned({ directoryKey });
    expect(preview.candidates.map((c) => c.threadId)).toEqual([root]);

    const { result, writes } = await measureSqliteWrites(() =>
      settleLocalDirectoryUnpinned({
        directoryKey,
        threads: preview.candidates.map(({ backend, threadId }) => ({ backend, threadId })),
      }),
    );
    expect(writes.commits).toBe(1);
    expect(result.settled).toBe(1);
    expect((await fixture.overlayStore.getThreadOverlayState({ backend: "codex", threadId: root }))?.settledAt).toBeDefined();
    expect((await fixture.overlayStore.getThreadOverlayState({ backend: "codex", threadId: child }))?.settledAt).toBeDefined();
  });

  it("scales in O(1) commits and O(1) settled notifications per backend across deep chains", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    ScriptedCodexTransport.reset();
    const stub = createMessagingStub();
    fixture = await startDesktopOwnerFixture({
      tempPrefix: "pwragent-settle-scale",
      runtimeInstanceId: "settle-scale",
      messagingStore: stub.messagingStore,
    });
    owner.registry = fixture.registry;
    owner.overlayStore = fixture.overlayStore;
    fixture.registry.setMessagingArchiveCleaner(stub.cleaner);

    let eventCount = 0;
    const unsubscribe = fixture.registry.onEvent((event) => {
      if (event.notification.method === "thread/settled/updated") eventCount += 1;
    });

    try {
      const chain: string[] = [];
      for (let i = 0; i < 16; i += 1) {
        const id = (await fixture.registry.startThread({ backend: "codex", cwd: fixture.workspace })).threadId;
        if (i > 0) {
          await fixture.overlayStore.setThreadParent({
            backend: "codex", threadId: id, parentThreadId: chain[i - 1]!, parentThreadBackend: "codex",
          });
        }
        chain.push(id);
      }

      const { writes: bulkSettleWrites } = await measureSqliteWrites(() =>
        setLocalThreadsSettled({
          threads: chain.map((threadId) => ({ backend: "codex" as const, threadId })),
          settled: true,
        }),
      );
      expect(bulkSettleWrites.commits).toBe(1);
      expect(eventCount).toBe(1);
      expect(stub.batchCalls).toEqual([16]);

      eventCount = 0;
      const { writes: bulkUnsettleWrites } = await measureSqliteWrites(() =>
        setLocalThreadsSettled({
          threads: [{ backend: "codex", threadId: chain[0]! }],
          settled: false,
        }),
      );
      expect(bulkUnsettleWrites.commits).toBe(1);
      expect(eventCount).toBe(1);
      for (const id of chain) {
        expect((await fixture.overlayStore.getThreadOverlayState({ backend: "codex", threadId: id }))?.settledAt).toBeUndefined();
      }
    } finally {
      unsubscribe();
    }
  });

  it("backfills settledAt onto live legacy settled descendants on DB open, skipping archived rows, once", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const temp = createTempStateDb("pwragent-settle-backfill");
    let db = StateDb.open(temp.dbPath);
    try {
      const store = new SqliteOverlayStore(db);
      // Simulate pre-fix profile state: only parent has settledAt; live child,
      // live grandchild, and archived child lack settledAt.
      store.setThreadsSettled({ threads: [{ backend: "codex", threadId: "p1" }], settled: true, at: 5_000 });
      await store.setThreadParent({ backend: "codex", threadId: "c-live", parentThreadId: "p1", parentThreadBackend: "codex" });
      await store.setThreadParent({ backend: "codex", threadId: "g-live", parentThreadId: "c-live", parentThreadBackend: "codex" });
      await store.setThreadParent({ backend: "codex", threadId: "c-arch", parentThreadId: "p1", parentThreadBackend: "codex" });
      await store.setThreadArchiveTombstone({ backend: "codex", threadId: "c-arch", archivedAt: 6_000 });
      // Reset the one-time backfill marker as an upgraded profile would have.
      db.raw.prepare("DELETE FROM meta WHERE key = ?").run(SETTLED_TRAY_DESCENDANTS_BACKFILLED_META_KEY);
      db.close();

      db = StateDb.open(temp.dbPath);
      const reopened = new SqliteOverlayStore(db);
      expect((await reopened.getThreadOverlayState({ backend: "codex", threadId: "p1" }))?.settledAt).toBe(5_000);
      expect((await reopened.getThreadOverlayState({ backend: "codex", threadId: "c-live" }))?.settledAt).toBe(5_000);
      expect((await reopened.getThreadOverlayState({ backend: "codex", threadId: "g-live" }))?.settledAt).toBe(5_000);
      expect((await reopened.getThreadOverlayState({ backend: "codex", threadId: "c-arch" }))?.settledAt).toBeUndefined();

      // Reopening after backfill must be idempotent and leave settled state untouched.
      reopened.setThreadsSettled({ threads: [{ backend: "codex", threadId: "g-live" }], settled: false, at: 7_000 });
      db.close();
      db = StateDb.open(temp.dbPath);
      const third = new SqliteOverlayStore(db);
      expect((await third.getThreadOverlayState({ backend: "codex", threadId: "g-live" }))?.settledAt).toBeUndefined();
      expect((await third.getThreadOverlayState({ backend: "codex", threadId: "c-live" }))?.settledAt).toBe(5_000);
    } finally {
      db.close();
      removeTempStateDbDir(temp.tempDir);
    }
  });

  it("refuses to mint an undo token above MAX_RETAINED_CHANGES and preserves prior receipts", async () => {
    ScriptedCodexTransport.reset();
    fixture = await startDesktopOwnerFixture({
      tempPrefix: "pwragent-settle-undo-cap",
      runtimeInstanceId: "settle-undo-cap",
    });
    owner.registry = fixture.registry;
    owner.overlayStore = fixture.overlayStore;

    const threadId = (await fixture.registry.startThread({ backend: "codex", cwd: fixture.workspace })).threadId;
    const valid = await setLocalThreadSettled({ backend: "codex", threadId, settled: true });
    expect(valid.undoToken).toBeDefined();

    const oversized = Array.from({ length: 4_001 }, (_, index) => ({
      undo: {
        backend: "codex" as const,
        threadId: `oversized-${index}`,
        before: { placementRevision: "0" },
        after: { settledAt: 1, placementRevision: "1" },
      },
    }));
    expect(capturePlacementUndo(oversized)).toBeUndefined();

    // The earlier valid receipt was not evicted by the rejected oversized capture.
    const restored = await undoLocalThreadPlacement([valid.undoToken!]);
    expect(restored.restored).toEqual([{ backend: "codex", threadId }]);
  });
});

const MODEL_THREADS = 4;
type ModelCommand =
  | { kind: "settle"; thread: number }
  | { kind: "unsettle"; thread: number }
  | { kind: "start"; thread: number }
  | { kind: "end"; thread: number }
  | { kind: "unlink"; thread: number };

const modelIdx = fc.integer({ min: 0, max: MODEL_THREADS - 1 });
const modelCommand: fc.Arbitrary<ModelCommand> = fc.oneof(
  fc.record({ kind: fc.constant("settle" as const), thread: modelIdx }),
  fc.record({ kind: fc.constant("unsettle" as const), thread: modelIdx }),
  fc.record({ kind: fc.constant("start" as const), thread: modelIdx }),
  fc.record({ kind: fc.constant("end" as const), thread: modelIdx }),
  fc.record({ kind: fc.constant("unlink" as const), thread: modelIdx }),
);
type ModelScenario = { parents: number[]; commands: ModelCommand[] };
const modelScenario: fc.Arbitrary<ModelScenario> = fc.record({
  parents: fc.tuple(fc.constant(-1), fc.integer({ min: -1, max: 0 }), fc.integer({ min: -1, max: 1 }), fc.integer({ min: -1, max: 2 })),
  commands: fc.array(modelCommand, { minLength: 1, maxLength: 14, size: "max" }),
});

async function replayModel(input: ModelScenario): Promise<void> {
  ScriptedCodexTransport.reset();
  await fixture?.close();
  fixture = await startDesktopOwnerFixture({ tempPrefix: "pwragent-settle-group-mbt", runtimeInstanceId: "settle-group-mbt" });
  owner.registry = fixture.registry;
  owner.overlayStore = fixture.overlayStore;
  const { registry, overlayStore, workspace } = fixture;
  const ids: string[] = [];
  for (let i = 0; i < MODEL_THREADS; i += 1) {
    ids.push((await registry.startThread({ backend: "codex", cwd: workspace })).threadId);
  }
  const parents = [...input.parents];
  for (const [child, parent] of parents.entries()) {
    if (parent >= 0) {
      await overlayStore.setThreadParent({
        backend: "codex", threadId: ids[child]!, parentThreadId: ids[parent]!, parentThreadBackend: "codex",
      });
    }
  }
  const busy = new Set<number>();
  const settled = new Set<number>();
  const ancestors = (t: number): number[] => {
    const chain: number[] = [];
    for (let cur = parents[t]!; cur >= 0 && !chain.includes(cur); cur = parents[cur]!) chain.push(cur);
    return chain;
  };
  const subtree = (t: number): number[] => [t, ...parents.flatMap((_, other) => ancestors(other).includes(t) ? [other] : [])];
  const readSettled = async (t: number) =>
    (await overlayStore.getThreadOverlayState({ backend: "codex", threadId: ids[t]! }))?.settledAt !== undefined;
  const turn = async (t: number, started: boolean) => {
    const threadId = ids[t]!;
    ScriptedCodexTransport.notify(threadId, started ? "turn/started" : "turn/completed", {
      threadId, turn: { id: `turn-${t}`, status: started ? "inProgress" : "completed", items: [], error: null },
    });
    await until(() => (registry.threadSettleBusy({ backend: "codex", threadId }) === "running") === started, `turn ${t}`);
  };
  const check = async (label: string) => {
    const expected = ids.map((_, t) => settled.has(t));
    await until(async () => (await Promise.all(ids.map((_, t) => readSettled(t))))
      .every((value, t) => value === expected[t]), label).catch(() => undefined);
    const actual = await Promise.all(ids.map((_, t) => readSettled(t)));
    expect({ label, settled: actual }).toEqual({ label, settled: expected });
    // No working thread is ever settled.
    for (const t of busy) {
      expect({ label, working: t, settled: actual[t] }).toEqual({ label, working: t, settled: false });
    }
    // Check navigation projection agrees with settled flags.
    const snapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: 1,
      unchanged: false,
      inboxThreadKeys: [],
      launchpadDefaults: { backend: "codex", executionMode: "default" },
      threads: ids.map((id, i) => ({
        id, source: "codex" as const, title: `T${i}`, titleSource: "explicit" as const,
        createdAt: i + 1, updatedAt: i + 1,
        linkedDirectories: [{ id: "repo", kind: "local" as const, label: "repo", path: "/repo" }],
        inbox: { inInbox: false },
        ...(parents[i]! >= 0 ? { parentThreadId: ids[parents[i]!]!, parentThreadBackend: "codex" as const } : {}),
        ...(actual[i] ? { settledAt: 100 + i } : {}),
      })),
      directories: [{
        key: "directory:/repo", kind: "directory", label: "repo", path: "/repo",
        threadKeys: ids.map((id) => `codex:${id}`), needsAttentionCount: 0,
      }],
    };
    const dirIndex = projectNavigationQuery({
      index: snapshot,
      request: { protocol: 2, consumer: "main-sidebar", pageSize: 100, query: { kind: "directory-index" } },
    });
    const dir = dirIndex.directories![0]!;
    expect(dir.settledThreadCount ?? 0).toBe(actual.filter(Boolean).length);
  };

  for (const [step, cmd] of input.commands.entries()) {
    const label = `${step}: ${JSON.stringify(cmd)}`;
    if (cmd.kind === "settle") {
      const response = await setLocalThreadSettled({ backend: "codex", threadId: ids[cmd.thread]!, settled: true });
      const refused = subtree(cmd.thread).some((member) => busy.has(member));
      expect({ label, refused: response.refusal !== undefined }).toEqual({ label, refused });
      if (!refused) {
        for (const member of subtree(cmd.thread)) settled.add(member);
      }
    } else if (cmd.kind === "unsettle") {
      await setLocalThreadSettled({ backend: "codex", threadId: ids[cmd.thread]!, settled: false });
      for (const member of subtree(cmd.thread)) settled.delete(member);
    } else if (cmd.kind === "start") {
      if (busy.has(cmd.thread)) continue;
      await turn(cmd.thread, true);
      busy.add(cmd.thread);
      settled.delete(cmd.thread);
    } else if (cmd.kind === "end") {
      if (!busy.has(cmd.thread)) continue;
      await turn(cmd.thread, false);
      busy.delete(cmd.thread);
    } else {
      if (parents[cmd.thread]! < 0) continue;
      await overlayStore.setThreadParent({
        backend: "codex", threadId: ids[cmd.thread]!, parentThreadId: null, parentThreadBackend: null,
      });
      parents[cmd.thread] = -1;
    }
    await check(label);
  }
}

describe("Settle group MBT model", () => {
  it("settles descendants with parent, keeps them settled on unlink, and unsettles individually or by group", async () => {
    await replayModel({
      parents: [-1, 0, 1, 0],
      commands: [
        { kind: "settle", thread: 0 },
        { kind: "unlink", thread: 2 },
        { kind: "unsettle", thread: 1 },
        { kind: "unsettle", thread: 0 },
      ],
    });
  });

  it("holds through generated settle, unsettle, turn, and unlink sequences", async () => {
    await fc.assert(fc.asyncProperty(modelScenario, replayModel), { numRuns: 5 });
  }, 60_000);
});
