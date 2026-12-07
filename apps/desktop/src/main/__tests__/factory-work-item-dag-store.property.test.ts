import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { computeDagFixpoint, detectDagCycle } from "@pwragent/owner-core/factory-work-item-dag";
import {
  FACTORY_WORK_ITEM_DAG_EDGE_KINDS,
  FACTORY_WORK_ITEM_DAG_FAILURE_POLICIES,
  FACTORY_WORK_ITEM_DAG_STATUSES,
  FactoryWorkItemDagError,
  type FactoryWorkItemDagEdgeKind,
  type FactoryWorkItemDagEvent,
  type FactoryWorkItemDagFailurePolicy,
  type FactoryWorkItemDagStatus,
  type FactoryWorkItemDagWaitGate,
} from "@pwragent/shared/factory-work-item-dag";
import { SqliteFactoryWorkItemDagStore } from "@pwragent/sqlite-storage/factory-work-item-dag-store";
import { StateDb } from "../state/state-db";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function openTempDagStore(prefix = "pwragent-dag-store-"): Promise<{
  dbPath: string;
  db: StateDb;
  store: SqliteFactoryWorkItemDagStore;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const dbPath = path.join(dir, "state.db");
  const db = StateDb.open(dbPath);
  cleanups.push(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  let tick = 1_790_000_000_000;
  const store = new SqliteFactoryWorkItemDagStore(db, () => ++tick);
  return { dbPath, db, store };
}

const NODE_IDS = ["a", "b", "c", "d", "e"] as const;
const nodeIdArb = fc.constantFrom(...NODE_IDS);
const statusArb = fc.constantFrom<FactoryWorkItemDagStatus>(...FACTORY_WORK_ITEM_DAG_STATUSES);
const policyArb = fc.constantFrom<FactoryWorkItemDagFailurePolicy>(...FACTORY_WORK_ITEM_DAG_FAILURE_POLICIES);
const edgeKindArb = fc.constantFrom<FactoryWorkItemDagEdgeKind>(...FACTORY_WORK_ITEM_DAG_EDGE_KINDS);
const waitGateArb = fc.constantFrom<FactoryWorkItemDagWaitGate>("all-children", "any-children");

type StoreOp =
  | { op: "transition"; id: string; nextStatus: FactoryWorkItemDagStatus }
  | { op: "upsert_policy"; id: string; failurePolicy: FactoryWorkItemDagFailurePolicy }
  | {
    op: "add_edge";
    fromId: string;
    toId: string;
    kind: FactoryWorkItemDagEdgeKind;
    waitGate?: FactoryWorkItemDagWaitGate;
    failurePolicy?: FactoryWorkItemDagFailurePolicy;
  }
  | { op: "remove_edge"; fromId: string; toId: string; kind: FactoryWorkItemDagEdgeKind }
  | { op: "claim_next"; claimantId: string }
  | { op: "release_claim"; id: string };

const storeOpArb: fc.Arbitrary<StoreOp> = fc.oneof(
  fc.record({ op: fc.constant("transition" as const), id: nodeIdArb, nextStatus: statusArb }),
  fc.record({ op: fc.constant("upsert_policy" as const), id: nodeIdArb, failurePolicy: policyArb }),
  fc.record({
    op: fc.constant("add_edge" as const),
    fromId: nodeIdArb,
    toId: nodeIdArb,
    kind: edgeKindArb,
    waitGate: waitGateArb,
    failurePolicy: fc.option(policyArb, { nil: undefined }),
  }).map((r) => ({
    op: "add_edge" as const,
    fromId: r.fromId,
    toId: r.toId,
    kind: r.kind,
    ...(r.kind === "waits-for" ? { waitGate: r.waitGate } : {}),
    ...(r.failurePolicy !== undefined ? { failurePolicy: r.failurePolicy } : {}),
  })),
  fc.record({
    op: fc.constant("remove_edge" as const),
    fromId: nodeIdArb,
    toId: nodeIdArb,
    kind: edgeKindArb,
  }),
  fc.record({ op: fc.constant("claim_next" as const), claimantId: fc.constantFrom("w1", "w2") }),
  fc.record({ op: fc.constant("release_claim" as const), id: nodeIdArb }),
);

describe("SqliteFactoryWorkItemDagStore transactional MBT, ClaimNext, and scaling", () => {
  it("MBT: SQLite persisted DAG matches full-graph fixpoint oracle and remains acyclic after every command", async () => {
    const { store } = await openTempDagStore("pwragent-dag-mbt-");
    let seq = 0;

    await fc.assert(
      fc.asyncProperty(fc.array(storeOpArb, { minLength: 4, maxLength: 20, size: "max" }), async (ops) => {
        const projectKey = `directory:/proj-${++seq}`;
        store.upsertNodesBatch(
          projectKey,
          NODE_IDS.map((id, idx) => ({
            id,
            key: `TASK-${idx + 1}`,
            title: `Task ${idx + 1}`,
            source: "local_brief",
            status: "open",
            priority: idx,
          })),
        );

        const assertMatchesOracle = () => {
          const snapshot = store.getSnapshot(projectKey);
          expect(detectDagCycle(snapshot.edges).hasCycle).toBe(false);
          const oracle = computeDagFixpoint(snapshot.nodes, snapshot.edges);
          for (const node of snapshot.nodes) {
            const expected = oracle.get(node.id)!;
            expect({
              id: node.id,
              status: node.status,
              isBlocked: node.isBlocked,
              blockedReason: node.blockedReason,
              blockerIds: node.blockerIds,
            }).toEqual({
              id: node.id,
              status: expected.nextStatus,
              isBlocked: expected.nextIsBlocked,
              blockedReason: expected.nextBlockedReason,
              blockerIds: expected.nextBlockerIds,
            });
          }
          // Ready front strictly equals open, unblocked, unclaimed nodes.
          const readyFront = store.listReadyFront(projectKey).map((n) => n.id);
          const expectedReady = snapshot.nodes
            .filter((n) => n.status === "open" && !n.isBlocked && !n.claimedBy)
            .map((n) => n.id);
          expect(readyFront).toEqual(expectedReady);
        };

        assertMatchesOracle();

        for (const cmd of ops) {
          if (cmd.op === "transition") {
            store.transitionNodeStatus({ projectKey, id: cmd.id, nextStatus: cmd.nextStatus });
          } else if (cmd.op === "upsert_policy") {
            const current = store.getNode(projectKey, cmd.id)!;
            store.upsertNode({
              projectKey,
              id: current.id,
              key: current.key,
              title: current.title,
              source: current.source,
              status: current.status,
              priority: current.priority,
              failurePolicy: cmd.failurePolicy,
            });
          } else if (cmd.op === "add_edge") {
            const beforeEdges = store.listEdges(projectKey);
            try {
              store.addEdge({
                projectKey,
                fromId: cmd.fromId,
                toId: cmd.toId,
                kind: cmd.kind,
                ...(cmd.waitGate ? { waitGate: cmd.waitGate } : {}),
                ...(cmd.failurePolicy ? { failurePolicy: cmd.failurePolicy } : {}),
              });
            } catch (error) {
              expect(error).toBeInstanceOf(FactoryWorkItemDagError);
              expect((error as FactoryWorkItemDagError).code).toBe("cycle_detected");
              // Transaction rolled back cleanly: edges unchanged.
              expect(store.listEdges(projectKey)).toEqual(beforeEdges);
            }
          } else if (cmd.op === "remove_edge") {
            store.removeEdge({ projectKey, fromId: cmd.fromId, toId: cmd.toId, kind: cmd.kind });
          } else if (cmd.op === "claim_next") {
            const claimed = store.claimNext({ projectKey, claimantId: cmd.claimantId });
            if (claimed) {
              expect(claimed.status).toBe("in_progress");
              expect(claimed.isBlocked).toBe(false);
              expect(claimed.claimedBy).toBe(cmd.claimantId);
            }
          } else {
            store.releaseClaim({ projectKey, id: cmd.id });
          }
          assertMatchesOracle();
        }
      }),
      { numRuns: 5 },
    );
  });

  it("enforces atomic createPlan rollback on unknown key or cross-graph cycle and supports cascade vs hold", async () => {
    const { store } = await openTempDagStore("pwragent-dag-plan-");
    const projectKey = "directory:/proj-plan";

    // Seed existing node
    store.upsertNode({
      projectKey,
      id: "root",
      key: "PWR-100",
      title: "Root Epic",
      status: "open",
    });

    // Reject unknown symbolic key atomically (0 new nodes persisted)
    expect(() => store.createPlan({
      projectKey,
      existingParentId: "root",
      nodes: [
        { symbolicKey: "step1", title: "Step 1" },
        { symbolicKey: "step2", title: "Step 2", dependsOn: ["nonexistent"] },
      ],
    })).toThrowError(FactoryWorkItemDagError);
    expect(store.listNodes(projectKey)).toHaveLength(1);

    // Reject cycle atomically (0 new nodes persisted)
    expect(() => store.createPlan({
      projectKey,
      nodes: [
        { symbolicKey: "x", title: "X", dependsOn: ["y"] },
        { symbolicKey: "y", title: "Y", dependsOn: ["x"] },
      ],
    })).toThrowError(FactoryWorkItemDagError);
    expect(store.listNodes(projectKey)).toHaveLength(1);

    // Valid multi-node plan with fan-out children, join gate, cascade & hold policies, and fallback
    const plan = store.createPlan({
      projectKey,
      existingParentId: "root",
      idPrefix: "split",
      nodes: [
        { symbolicKey: "a", title: "Build A", priority: 1 },
        { symbolicKey: "b", title: "Build B", priority: 2, dependsOn: ["a"], failurePolicy: "hold" },
        { symbolicKey: "c", title: "Cascade C", priority: 3, dependsOn: ["a"], failurePolicy: "cascade" },
        { symbolicKey: "recover", title: "Fallback Recovery", priority: 1 },
        { symbolicKey: "join", title: "Verify All", priority: 2 },
      ],
      edges: [
        { fromKey: "a", toKey: "recover", kind: "conditional-blocks" },
        { fromExistingId: "root", toKey: "join", kind: "waits-for", waitGate: "all-children" },
      ],
    });
    expect(plan.nodes).toHaveLength(5);

    // Initially only root and a are unblocked (b, c, recover, join are blocked).
    expect(store.getNode(projectKey, "split:a")?.isBlocked).toBe(false);
    expect(store.getNode(projectKey, "split:b")?.isBlocked).toBe(true);
    expect(store.getNode(projectKey, "split:c")?.isBlocked).toBe(true);
    expect(store.getNode(projectKey, "split:recover")?.isBlocked).toBe(true);
    expect(store.getNode(projectKey, "split:join")?.isBlocked).toBe(true);

    // Fail `a`:
    // - `c` (cascade) transitions to `failed`!
    // - `b` (hold) stays `open` and `isBlocked = true`!
    // - `recover` (conditional-blocks) UNBLOCKS!
    const events: FactoryWorkItemDagEvent[] = [];
    const unsub = store.subscribe((ev) => events.push(ev));
    const failRes = store.transitionNodeStatus({ projectKey, id: "split:a", nextStatus: "failed" });
    expect(store.getNode(projectKey, "split:c")?.status).toBe("failed");
    expect(store.getNode(projectKey, "split:b")?.status).toBe("open");
    expect(store.getNode(projectKey, "split:b")?.isBlocked).toBe(true);
    expect(store.getNode(projectKey, "split:recover")?.isBlocked).toBe(false);
    expect(failRes.cascadedNodes.map((n) => n.nodeId)).toContain("split:c");
    expect(failRes.unblockedNodeIds).toContain("split:recover");
    expect(events.some((e) => e.unblockedNodeIds.includes("split:recover"))).toBe(true);

    // Reopen `a` and complete it (`done`):
    // - `b` (held) automatically unblocks!
    // - `recover` (conditional-blocks with default hold) re-blocks!
    store.transitionNodeStatus({ projectKey, id: "split:a", nextStatus: "open" });
    expect(store.getNode(projectKey, "split:b")?.isBlocked).toBe(true);
    const doneRes = store.transitionNodeStatus({ projectKey, id: "split:a", nextStatus: "done" });
    expect(store.getNode(projectKey, "split:b")?.isBlocked).toBe(false);
    expect(doneRes.unblockedNodeIds).toContain("split:b");
    expect(store.getNode(projectKey, "split:recover")?.isBlocked).toBe(true);
    unsub();
  });

  it("atomically claims distinct ready-front items across concurrent SQLite connections and reclaims expired leases", async () => {
    const { dbPath, store: storeA } = await openTempDagStore("pwragent-dag-concurrent-");
    const dbB = StateDb.open(dbPath);
    cleanups.push(() => dbB.close());
    const storeB = new SqliteFactoryWorkItemDagStore(dbB, () => 1_790_000_000_000);

    const projectKey = "directory:/proj-concurrent";
    const nodes = Array.from({ length: 24 }, (_, idx) => ({
      id: `item-${idx}`,
      key: `PWR-${idx + 1}`,
      title: `Work item ${idx + 1}`,
      source: "linear" as const,
      status: "open" as const,
      priority: idx % 4,
    }));
    storeA.upsertNodesBatch(projectKey, nodes, 1_790_000_000_000);
    // Block items 12..23 behind item-0 so only 12 items are ready initially.
    for (let i = 12; i < 24; i += 1) {
      storeA.addEdge({ projectKey, fromId: "item-0", toId: `item-${i}`, kind: "blocks" });
    }

    // Interleave claims across two independent SQLite connections
    const claimedByA: string[] = [];
    const claimedByB: string[] = [];
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => Promise.resolve().then(() => {
        const s = i % 2 === 0 ? storeA : storeB;
        const claimant = i % 2 === 0 ? "worker-A" : "worker-B";
        const item = s.claimNext({ projectKey, claimantId: claimant, now: 1_790_000_000_000, leaseMs: 5_000 });
        if (item) {
          if (claimant === "worker-A") claimedByA.push(item.id);
          else claimedByB.push(item.id);
        }
        return item;
      })),
    );

    const allClaimed = results.filter((item): item is NonNullable<typeof item> => Boolean(item));
    const uniqueIds = new Set(allClaimed.map((item) => item.id));
    // Exactly the 12 unblocked items claimed, zero duplicates, zero blocked items!
    expect(allClaimed).toHaveLength(12);
    expect(uniqueIds.size).toBe(12);
    for (const id of uniqueIds) {
      expect(Number(id.slice("item-".length))).toBeLessThan(12);
    }
    expect(storeA.claimNext({ projectKey, claimantId: "worker-C", now: 1_790_000_001_000 })).toBeUndefined();

    // Completing item-0 immediately unblocks items 12..23 on connection B
    storeA.transitionNodeStatus({ projectKey, id: "item-0", nextStatus: "done", now: 1_790_000_002_000 });
    const newlyClaimed = storeB.claimNext({ projectKey, claimantId: "worker-B", now: 1_790_000_002_000 });
    expect(newlyClaimed).toBeDefined();
    expect(Number(newlyClaimed!.id.slice("item-".length))).toBeGreaterThanOrEqual(12);

    // Lease expiry: an in_progress claim whose lease expired at t + 5_000 is atomically reclaimable!
    const reclaimedOnExpiry = storeB.claimNext({
      projectKey,
      claimantId: "worker-expired-reclaim",
      includeIds: ["item-2"],
      now: 1_790_000_006_000,
    });
    expect(reclaimedOnExpiry?.id).toBe("item-2");
    expect(reclaimedOnExpiry?.claimedBy).toBe("worker-expired-reclaim");

    // Explicit releaseClaim also returns an item to the ready front.
    const released = storeA.releaseClaim({ projectKey, id: "item-1", claimantId: claimedByA.includes("item-1") ? "worker-A" : "worker-B" });
    expect(released?.status).toBe("open");
    expect(released?.claimedBy).toBeUndefined();
    const reclaimed = storeB.claimNext({ projectKey, claimantId: "worker-reclaim", includeIds: ["item-1"], now: 1_790_000_002_000 });
    expect(reclaimed?.id).toBe("item-1");
    expect(reclaimed?.claimedBy).toBe("worker-reclaim");
  });

  it("scaling probe: ready-front ClaimNext, cycle check, and status transitions stay O(1) as dormant graph grows 200 -> 400 -> 800", async () => {
    const projectKey = "directory:/proj-scaling";
    const sizes = [200, 400, 800];
    const measurements: Array<{
      size: number;
      claimRowsRead: number;
      transitionRowsRead: number;
      transitionRowsUpdated: number;
      cycleCheckRowsRead: number;
    }> = [];

    for (const size of sizes) {
      const { db, store } = await openTempDagStore(`pwragent-dag-scale-${size}-`);
      const dormantNodes = Array.from({ length: size }, (_, idx) => ({
        id: `dormant-${idx}`,
        key: `DORM-${idx}`,
        title: `Dormant item ${idx}`,
        source: "linear" as const,
        status: (idx % 2 === 0 ? "done" : "backlog") as FactoryWorkItemDagStatus,
        priority: 3,
      }));
      store.upsertNodesBatch(projectKey, [
        ...dormantNodes,
        { id: "active-a", key: "ACT-1", title: "Active A", source: "linear", status: "open", priority: 0 },
        { id: "active-b", key: "ACT-2", title: "Active B", source: "linear", status: "open", priority: 1 },
        { id: "active-c", key: "ACT-3", title: "Active C", source: "linear", status: "open", priority: 1 },
      ]);
      store.addEdge({ projectKey, fromId: "active-a", toId: "active-b", kind: "blocks" });
      store.addEdge({ projectKey, fromId: "active-b", toId: "active-c", kind: "parent-child" });

      let rowsRead = 0;
      let rowsUpdated = 0;
      const origPrepare = db.raw.prepare.bind(db.raw);
      (db.raw as unknown as { prepare: typeof db.raw.prepare }).prepare = ((sql: string) => {
        const stmt = origPrepare(sql);
        const origGet = stmt.get.bind(stmt);
        const origAll = stmt.all.bind(stmt);
        const origRun = stmt.run.bind(stmt);
        stmt.get = ((...args: unknown[]) => {
          const row = origGet(...args);
          if (row !== undefined) rowsRead += 1;
          return row;
        }) as typeof stmt.get;
        stmt.all = ((...args: unknown[]) => {
          const rows = origAll(...args);
          rowsRead += rows.length;
          return rows;
        }) as typeof stmt.all;
        stmt.run = ((...args: unknown[]) => {
          const info = origRun(...args);
          rowsUpdated += info.changes;
          return info;
        }) as typeof stmt.run;
        return stmt;
      }) as typeof db.raw.prepare;

      // 1. ClaimNext on ready front
      rowsRead = 0;
      const claimed = store.claimNext({ projectKey, claimantId: "worker-1" });
      expect(claimed?.id).toBe("active-a");
      const claimRowsRead = rowsRead;

      // 2. Complete active-a -> unblocks active-b + transitive child active-c
      rowsRead = 0;
      rowsUpdated = 0;
      store.transitionNodeStatus({ projectKey, id: "active-a", nextStatus: "done" });
      const transitionRowsRead = rowsRead;
      const transitionRowsUpdated = rowsUpdated;

      // 3. Add an edge in the active component (cycle check must NOT scan dormant nodes)
      rowsRead = 0;
      store.addEdge({ projectKey, fromId: "active-a", toId: "active-c", kind: "discovered-from" });
      const cycleCheckRowsRead = rowsRead;

      measurements.push({
        size,
        claimRowsRead,
        transitionRowsRead,
        transitionRowsUpdated,
        cycleCheckRowsRead,
      });
    }

    // All three operations must remain strictly constant regardless of dormant graph size (200 -> 400 -> 800).
    expect(measurements[0]!.claimRowsRead).toBe(1);
    expect(measurements[2]!.claimRowsRead).toBe(measurements[0]!.claimRowsRead);
    expect(measurements[2]!.transitionRowsRead).toBe(measurements[0]!.transitionRowsRead);
    expect(measurements[2]!.transitionRowsUpdated).toBe(measurements[0]!.transitionRowsUpdated);
    expect(measurements[2]!.cycleCheckRowsRead).toBe(measurements[0]!.cycleCheckRowsRead);
  });

  it("preserves cross-source edge ownership, clears claims on open/backlog reversion, guards releaseClaim against concurrent reclaim, isolates external cycles as blocked, deduplicates existing plan edges, and keeps inter-SCC bridge edges", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-dag-review-fixes-"));
    const dbPath = path.join(dir, "state.db");
    const dbA = StateDb.open(dbPath);
    const dbB = StateDb.open(dbPath);
    cleanups.push(async () => {
      dbA.close();
      dbB.close();
      await rm(dir, { recursive: true, force: true });
    });

    const storeA = new SqliteFactoryWorkItemDagStore(dbA);
    const storeB = new SqliteFactoryWorkItemDagStore(dbB);
    const projectKey = "directory:/proj-review-fixes";

    // Finding 5: syncTrackerGraph never steals edge ownership or overwrites failure_policy from another source,
    // and alternating syncs between sources emitting the same edge remain 0-change idempotent.
    storeA.upsertNodesBatch(projectKey, [
      { id: "n1", key: "N-1", title: "Node 1", source: "linear", status: "open" },
      { id: "n2", key: "N-2", title: "Node 2", source: "linear", status: "open" },
    ]);
    storeA.addEdge({
      projectKey,
      fromId: "n1",
      toId: "n2",
      kind: "blocks",
      failurePolicy: "cascade",
      source: "plan",
    });

    const syncFromLinear = storeA.syncTrackerGraph({
      projectKey,
      edgeSource: "linear",
      nodes: [
        { id: "n1", key: "N-1", title: "Node 1", source: "linear", status: "open" },
        { id: "n2", key: "N-2", title: "Node 2", source: "linear", status: "open" },
      ],
      edges: [{ fromId: "n1", toId: "n2", kind: "blocks" }],
      pruneMissingEdgesForSource: true,
    });
    expect(syncFromLinear.changedCount).toBe(0);
    const preservedEdge = storeA.listEdges(projectKey).find((e) => e.fromId === "n1" && e.toId === "n2");
    expect(preservedEdge?.source).toBe("plan");
    expect(preservedEdge?.failurePolicy).toBe("cascade");

    // Subsequent prune with empty linear edges must NOT delete the plan-owned edge!
    const pruneFromLinear = storeA.syncTrackerGraph({
      projectKey,
      edgeSource: "linear",
      nodes: [],
      edges: [],
      pruneMissingEdgesForSource: true,
    });
    expect(pruneFromLinear.removedEdgeCount).toBe(0);
    expect(storeA.listEdges(projectKey)).toHaveLength(1);

    // Finding 10: createPlan deduplicates identical existing edges without raw SQLite PK error,
    // and rejects conflicting metadata with typed FactoryWorkItemDagError("invalid_edge").
    const planOk = storeA.createPlan({
      projectKey,
      idPrefix: "plan-dedupe",
      nodes: [{ symbolicKey: "leaf", title: "Leaf Task" }],
      edges: [
        { fromExistingId: "n1", toExistingId: "n2", kind: "blocks", failurePolicy: "cascade" },
        { fromExistingId: "n2", toKey: "leaf", kind: "blocks" },
      ],
    });
    expect(planOk.nodes).toHaveLength(1);
    expect(planOk.edges).toHaveLength(1);

    try {
      storeA.createPlan({
        projectKey,
        idPrefix: "plan-conflict",
        nodes: [{ symbolicKey: "leaf2", title: "Leaf 2" }],
        edges: [
          { fromExistingId: "n1", toExistingId: "n2", kind: "blocks", failurePolicy: "hold" },
        ],
      });
      expect.unreachable("Expected invalid_edge conflict error");
    } catch (error) {
      expect(error).toBeInstanceOf(FactoryWorkItemDagError);
      expect((error as FactoryWorkItemDagError).code).toBe("invalid_edge");
    }

    // Finding 6: claimed node (without leaseMs, so claim_lease_until IS NULL) reverted to open/backlog
    // via upsertNodesBatch or syncTrackerGraph clears claim and returns to readyFront & claimNext.
    const claimedNoLease = storeA.claimNext({
      projectKey,
      claimantId: "worker-nolease",
      includeIds: ["n1"],
      now: 1000,
    });
    expect(claimedNoLease?.id).toBe("n1");
    expect(claimedNoLease?.claimLeaseUntil).toBeUndefined();

    storeA.upsertNodesBatch(projectKey, [
      { id: "n1", key: "N-1", title: "Node 1", source: "linear", status: "open" },
    ]);
    const reverted1 = storeA.getNode(projectKey, "n1");
    expect(reverted1?.status).toBe("open");
    expect(reverted1?.claimedBy).toBeUndefined();
    expect(storeA.listReadyFront(projectKey).map((n) => n.id)).toContain("n1");

    const claimedAgain = storeA.claimNext({
      projectKey,
      claimantId: "worker-nolease-2",
      includeIds: ["n1"],
      now: 2000,
    });
    expect(claimedAgain?.claimedBy).toBe("worker-nolease-2");

    storeA.syncTrackerGraph({
      projectKey,
      edgeSource: "linear",
      nodes: [{ id: "n1", key: "N-1", title: "Node 1", source: "linear", status: "open" }],
      edges: [],
      pruneMissingEdgesForSource: false,
    });
    expect(storeA.getNode(projectKey, "n1")?.claimedBy).toBeUndefined();
    expect(storeA.listReadyFront(projectKey).map((n) => n.id)).toContain("n1");

    // Finding 7: guarded releaseClaim under concurrent WAL writers never clobbers another worker's reclaim.
    const claimedA = storeA.claimNext({
      projectKey,
      claimantId: "worker-A",
      includeIds: ["n1"],
      leaseMs: 1_000,
      now: 3_000,
    });
    expect(claimedA?.claimedBy).toBe("worker-A");
    // Lease expires at 4_000; worker-B reclaims atomically on connection B
    const claimedB = storeB.claimNext({
      projectKey,
      claimantId: "worker-B",
      includeIds: ["n1"],
      leaseMs: 5_000,
      now: 4_500,
    });
    expect(claimedB?.claimedBy).toBe("worker-B");
    // Stale release by worker-A must return undefined and keep worker-B's claim intact!
    const staleRelease = storeA.releaseClaim({
      projectKey,
      id: "n1",
      claimantId: "worker-A",
      nextStatus: "open",
      now: 4_600,
    });
    expect(staleRelease).toBeUndefined();
    expect(storeB.getNode(projectKey, "n1")?.claimedBy).toBe("worker-B");
    expect(storeB.getNode(projectKey, "n1")?.status).toBe("in_progress");

    // Finding 9 & 12: external tracker sync with two separate cycles (c1 <-> c2 and c3 <-> c4) connected by
    // an acyclic bridge edge c2 -> c3, plus child c1-child under c1:
    // - Keeps acyclic bridge c2 -> c3 in SQLite
    // - Marks c1, c2, c3, c4 AND child c1-child as isBlocked=true (excluded from readyFront & claimNext)
    // - Unblocks them automatically when the cycle is broken on a subsequent sync
    const projCyc = "directory:/proj-scc-cycles";
    const cycRes = storeA.syncTrackerGraph({
      projectKey: projCyc,
      edgeSource: "linear",
      nodes: [
        { id: "c1", key: "C-1", title: "Cycle 1A", source: "linear", status: "open" },
        { id: "c2", key: "C-2", title: "Cycle 1B", source: "linear", status: "open" },
        { id: "c1-child", key: "C-1A", title: "Child of C1", source: "linear", status: "open" },
        { id: "c3", key: "C-3", title: "Cycle 2A", source: "linear", status: "open" },
        { id: "c4", key: "C-4", title: "Cycle 2B", source: "linear", status: "open" },
        { id: "ok", key: "OK-1", title: "Ready Item", source: "linear", status: "open" },
      ],
      edges: [
        { fromId: "c1", toId: "c2", kind: "blocks" },
        { fromId: "c2", toId: "c1", kind: "blocks" },
        { fromId: "c1", toId: "c1-child", kind: "parent-child" },
        { fromId: "c2", toId: "c3", kind: "blocks" }, // Valid acyclic bridge between SCC 1 and SCC 2!
        { fromId: "c3", toId: "c4", kind: "blocks" },
        { fromId: "c4", toId: "c3", kind: "blocks" },
      ],
      pruneMissingEdgesForSource: true,
    });
    expect(cycRes.externalCycleGroups).toHaveLength(2);
    const persistedEdges = storeA.listEdges(projCyc);
    expect(persistedEdges.some((e) => e.fromId === "c2" && e.toId === "c3" && e.kind === "blocks")).toBe(true);
    expect(persistedEdges.some((e) => e.fromId === "c1" && e.toId === "c1-child" && e.kind === "parent-child")).toBe(true);
    expect(storeA.getNode(projCyc, "c1")?.isBlocked).toBe(true);
    expect(storeA.getNode(projCyc, "c2")?.isBlocked).toBe(true);
    expect(storeA.getNode(projCyc, "c1-child")?.isBlocked).toBe(true);
    expect(storeA.getNode(projCyc, "c3")?.isBlocked).toBe(true);
    expect(storeA.getNode(projCyc, "c4")?.isBlocked).toBe(true);
    expect(storeA.listReadyFront(projCyc).map((n) => n.id)).toEqual(["ok"]);
    expect(storeA.claimNext({ projectKey: projCyc, claimantId: "w-1" })?.id).toBe("ok");
    expect(storeA.claimNext({ projectKey: projCyc, claimantId: "w-2" })).toBeUndefined();

    // Idle re-sync with same cycles performs 0 writes!
    const idleCycRes = storeA.syncTrackerGraph({
      projectKey: projCyc,
      edgeSource: "linear",
      nodes: [
        { id: "c1", key: "C-1", title: "Cycle 1A", source: "linear", status: "open" },
        { id: "c2", key: "C-2", title: "Cycle 1B", source: "linear", status: "open" },
        { id: "c1-child", key: "C-1A", title: "Child of C1", source: "linear", status: "open" },
        { id: "c3", key: "C-3", title: "Cycle 2A", source: "linear", status: "open" },
        { id: "c4", key: "C-4", title: "Cycle 2B", source: "linear", status: "open" },
      ],
      edges: [
        { fromId: "c1", toId: "c2", kind: "blocks" },
        { fromId: "c2", toId: "c1", kind: "blocks" },
        { fromId: "c1", toId: "c1-child", kind: "parent-child" },
        { fromId: "c2", toId: "c3", kind: "blocks" },
        { fromId: "c3", toId: "c4", kind: "blocks" },
        { fromId: "c4", toId: "c3", kind: "blocks" },
      ],
      pruneMissingEdgesForSource: true,
    });
    expect(idleCycRes.changedCount).toBe(0);

    // Breaking the c1 <-> c2 cycle unblocks c1 and c1-child immediately!
    const unbrokenRes = storeA.syncTrackerGraph({
      projectKey: projCyc,
      edgeSource: "linear",
      nodes: [
        { id: "c1", key: "C-1", title: "Cycle 1A", source: "linear", status: "open" },
        { id: "c2", key: "C-2", title: "Cycle 1B", source: "linear", status: "open" },
        { id: "c1-child", key: "C-1A", title: "Child of C1", source: "linear", status: "open" },
      ],
      edges: [
        { fromId: "c1", toId: "c2", kind: "blocks" },
        { fromId: "c1", toId: "c1-child", kind: "parent-child" },
      ],
      pruneMissingEdgesForSource: false,
    });
    expect(unbrokenRes.unblockedNodeIds).toContain("c1");
    expect(unbrokenRes.unblockedNodeIds).toContain("c1-child");
    expect(storeA.getNode(projCyc, "c1")?.isBlocked).toBe(false);
    expect(storeA.getNode(projCyc, "c1-child")?.isBlocked).toBe(false);
    expect(storeA.getNode(projCyc, "c2")?.isBlocked).toBe(true); // now legitimately blocked by c1
  });
});
