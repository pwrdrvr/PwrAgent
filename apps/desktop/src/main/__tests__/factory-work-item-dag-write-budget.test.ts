import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { FactoryWorkItemDagError } from "@pwragent/shared/factory-work-item-dag";
import { SqliteFactoryWorkItemDagStore } from "@pwragent/sqlite-storage/factory-work-item-dag-store";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function openInstrumentedDagStore(prefix: string): Promise<{
  db: StateDb;
  store: SqliteFactoryWorkItemDagStore;
}> {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  let clock = 1_790_000_000_000;
  return { db, store: new SqliteFactoryWorkItemDagStore(db, () => ++clock) };
}

it("makes zero SQLite commits on idle DAG reads, empty ClaimNext, and unchanged upserts/syncs", async () => {
  const { store } = await openInstrumentedDagStore("pwragent-dag-idle-budget-");
  const projectKey = "directory:/example/dag-idle";

  // Setup outside measurement
  const seededNodes = [
    { id: "n1", key: "PWR-1", title: "Root", source: "linear" as const, status: "in_progress" as const, priority: 1 },
    { id: "n2", key: "PWR-2", title: "Blocked child", source: "linear" as const, status: "open" as const, priority: 2 },
  ];
  const seededEdges = [{ fromId: "n1", toId: "n2", kind: "blocks" as const }];
  store.syncTrackerGraph({
    projectKey,
    edgeSource: "linear",
    nodes: seededNodes,
    edges: seededEdges,
    pruneMissingEdgesForSource: true,
  });

  const { writes } = await measureSqliteWrites(async () => {
    for (let i = 0; i < 10; i += 1) {
      expect(store.listReadyFront(projectKey)).toHaveLength(0);
      expect(store.getSnapshot(projectKey).nodes).toHaveLength(2);
      expect(store.claimNext({ projectKey, claimantId: "worker-1" })).toBeUndefined();
      store.upsertNodesBatch(projectKey, seededNodes);
      store.syncTrackerGraph({
        projectKey,
        edgeSource: "linear",
        nodes: seededNodes,
        edges: seededEdges,
        pruneMissingEdgesForSource: true,
      });
    }
  });

  expect(writes.commits).toBe(0);
  expect(writes.statements).toBe(0);
  expectSqliteWriteBudget({
    scenario: "factory-work-item-dag-idle-and-reads",
    note: "Zero SQLite commits across 10 repeated ready-front reads, snapshots, empty ClaimNext calls, and unchanged node/tracker syncs.",
    writes,
  });
});

it("commits once per atomic plan, ClaimNext, unblock transition, and cascade transition with zero commits on rejected cycles", async () => {
  const { store } = await openInstrumentedDagStore("pwragent-dag-lifecycle-budget-");
  const projectKey = "directory:/example/dag-lifecycle";

  const { writes } = await measureSqliteWrites(async () => {
    // 1. Atomic 5-node plan creation (1 commit).
    store.createPlan({
      projectKey,
      idPrefix: "p1",
      nodes: [
        { symbolicKey: "a", title: "Step A", priority: 1 },
        { symbolicKey: "b", title: "Step B", priority: 2, dependsOn: ["a"] },
        { symbolicKey: "c", title: "Step C", priority: 2, parentKey: "b" },
        { symbolicKey: "d", title: "Step D", priority: 1 },
        { symbolicKey: "e", title: "Step E (cascade)", priority: 2, dependsOn: ["d"], failurePolicy: "cascade" },
      ],
    });

    // 2. Rejected cycle edge attempt rolls back cleanly (0 commits).
    expect(() => store.addEdge({
      projectKey,
      fromId: "p1:c",
      toId: "p1:a",
      kind: "blocks",
    })).toThrowError(FactoryWorkItemDagError);

    // 3. Atomic ClaimNext claims highest-priority ready node (1 commit).
    const claimed = store.claimNext({ projectKey, claimantId: "worker-1", leaseMs: 60_000 });
    expect(claimed?.id).toBe("p1:a");

    // 4. Completing p1:a unblocks p1:b and transitive child p1:c in ONE transaction (1 commit).
    const unblockRes = store.transitionNodeStatus({ projectKey, id: "p1:a", nextStatus: "done" });
    expect(unblockRes.unblockedNodeIds.sort()).toEqual(["p1:b", "p1:c"]);

    // 5. Failing p1:d cascades failure to p1:e in ONE transaction (1 commit).
    const failRes = store.transitionNodeStatus({ projectKey, id: "p1:d", nextStatus: "failed" });
    expect(failRes.cascadedNodes.map((n) => n.nodeId)).toEqual(["p1:e"]);
  });

  expect(writes.commits).toBe(4);
  expectSqliteWriteBudget({
    scenario: "factory-work-item-dag-plan-and-claim-lifecycle",
    note: "One commit each for 5-node atomic plan creation, atomic ClaimNext, prerequisite completion unblocking transitive child, and blocker failure cascading; zero commits for rejected cycle.",
    writes,
  });
});

it("batches tracker sync hydration into one commit per changed source and skips identical replays", async () => {
  const { store } = await openInstrumentedDagStore("pwragent-dag-sync-budget-");
  const projectKey = "directory:/example/dag-sync";

  const linearNodes = Array.from({ length: 6 }, (_, idx) => ({
    id: `lin-${idx}`,
    key: `PWR-${idx + 1}`,
    title: `Linear issue ${idx + 1}`,
    source: "linear" as const,
    status: "open" as const,
    priority: 2,
  }));
  const linearEdges = [
    { fromId: "lin-0", toId: "lin-1", kind: "blocks" as const },
    { fromId: "lin-1", toId: "lin-2", kind: "parent-child" as const },
    { fromId: "lin-1", toId: "lin-3", kind: "parent-child" as const },
  ];

  const githubNodes = Array.from({ length: 4 }, (_, idx) => ({
    id: `gh-${idx}`,
    key: `#${idx + 10}`,
    title: `GitHub issue ${idx + 10}`,
    source: "github" as const,
    status: "open" as const,
    priority: 2,
  }));
  const githubEdges = [
    { fromId: "gh-0", toId: "gh-1", kind: "blocks" as const },
    { fromId: "gh-1", toId: "gh-2", kind: "parent-child" as const },
  ];

  const { writes } = await measureSqliteWrites(async () => {
    // 1. Initial Linear sync (1 commit) + initial GitHub sync (1 commit).
    store.syncTrackerGraph({
      projectKey,
      edgeSource: "linear",
      nodes: linearNodes,
      edges: linearEdges,
      pruneMissingEdgesForSource: true,
    });
    store.syncTrackerGraph({
      projectKey,
      edgeSource: "github",
      nodes: githubNodes,
      edges: githubEdges,
      pruneMissingEdgesForSource: true,
    });

    // 2. Five repeated identical syncs across both sources write nothing (0 commits).
    for (let i = 0; i < 5; i += 1) {
      store.syncTrackerGraph({
        projectKey,
        edgeSource: "linear",
        nodes: linearNodes,
        edges: linearEdges,
        pruneMissingEdgesForSource: true,
      });
      store.syncTrackerGraph({
        projectKey,
        edgeSource: "github",
        nodes: githubNodes,
        edges: githubEdges,
        pruneMissingEdgesForSource: true,
      });
    }

    // 3. Incremental Linear sync where lin-0 completes -> unblocks lin-1, lin-2, lin-3 in ONE commit.
    const nextLinearNodes = linearNodes.map((n) => (
      n.id === "lin-0" ? { ...n, status: "done" as const } : n
    ));
    const res = store.syncTrackerGraph({
      projectKey,
      edgeSource: "linear",
      nodes: nextLinearNodes,
      edges: linearEdges,
      pruneMissingEdgesForSource: true,
    });
    expect(res.unblockedNodeIds.sort()).toEqual(["lin-1", "lin-2", "lin-3"]);
  });

  expect(writes.commits).toBe(3);
  expectSqliteWriteBudget({
    scenario: "factory-work-item-dag-tracker-sync-idempotent",
    note: "One commit each for initial Linear sync, initial GitHub sync, and one blocker completion unblocking three nodes; zero commits across 10 unchanged tracker replays.",
    writes,
  });
});
