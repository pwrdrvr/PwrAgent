import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  computeDagFixpoint,
  computeIncrementalDagFixpoint,
  detectDagCycle,
  detectExternalTrackerCycles,
  getEffectiveForwardNeighbors,
  isEdgeWithinCyclicScc,
  validateWorkItemDagPlan,
  wouldEdgeCreateCycle,
  type DagEdgeCore,
  type DagGraphAccessor,
  type DagNodeCore,
} from "../factory-work-item-dag";
import {
  FACTORY_WORK_ITEM_DAG_EDGE_KINDS,
  FACTORY_WORK_ITEM_DAG_FAILURE_POLICIES,
  FACTORY_WORK_ITEM_DAG_STATUSES,
  FactoryWorkItemDagError,
  isBlockingDagEdgeKind,
  type FactoryWorkItemDagEdgeKind,
  type FactoryWorkItemDagFailurePolicy,
  type FactoryWorkItemDagStatus,
  type FactoryWorkItemDagWaitGate,
} from "@pwragent/shared/factory-work-item-dag";

function makeInMemoryAccessor(
  nodes: ReadonlyMap<string, DagNodeCore>,
  edges: readonly DagEdgeCore[],
): DagGraphAccessor {
  return {
    getNode: (id) => nodes.get(id),
    getOutgoingEdges: (fromId) => edges.filter((edge) => edge.fromId === fromId),
    getIncomingEdges: (toId) => edges.filter((edge) => edge.toId === toId),
  };
}

function makeNode(
  id: string,
  overrides: Partial<DagNodeCore> = {},
): DagNodeCore {
  return {
    id,
    key: id.toUpperCase(),
    status: "open",
    failurePolicy: "hold",
    isBlocked: false,
    blockerIds: [],
    ...overrides,
  };
}

const NODE_IDS = ["n0", "n1", "n2", "n3", "n4", "n5"] as const;
const nodeIdArb = fc.constantFrom(...NODE_IDS);
const statusArb = fc.constantFrom<FactoryWorkItemDagStatus>(...FACTORY_WORK_ITEM_DAG_STATUSES);
const policyArb = fc.constantFrom<FactoryWorkItemDagFailurePolicy>(...FACTORY_WORK_ITEM_DAG_FAILURE_POLICIES);
const edgeKindArb = fc.constantFrom<FactoryWorkItemDagEdgeKind>(...FACTORY_WORK_ITEM_DAG_EDGE_KINDS);
const waitGateArb = fc.constantFrom<FactoryWorkItemDagWaitGate>("all-children", "any-children");

const edgeArb: fc.Arbitrary<DagEdgeCore> = fc.record({
  fromId: nodeIdArb,
  toId: nodeIdArb,
  kind: edgeKindArb,
  waitGate: waitGateArb,
  failurePolicy: fc.option(policyArb, { nil: undefined }),
}).map((raw) => ({
  fromId: raw.fromId,
  toId: raw.toId,
  kind: raw.kind,
  ...(raw.kind === "waits-for" ? { waitGate: raw.waitGate } : {}),
  ...(raw.failurePolicy !== undefined ? { failurePolicy: raw.failurePolicy } : {}),
}));

type DagOp =
  | { kind: "set_status"; id: string; status: FactoryWorkItemDagStatus }
  | { kind: "set_policy"; id: string; failurePolicy: FactoryWorkItemDagFailurePolicy }
  | { kind: "add_edge"; edge: DagEdgeCore }
  | { kind: "remove_edge"; fromId: string; toId: string; edgeKind: FactoryWorkItemDagEdgeKind };

const dagOpArb: fc.Arbitrary<DagOp> = fc.oneof(
  fc.record({ kind: fc.constant("set_status" as const), id: nodeIdArb, status: statusArb }),
  fc.record({ kind: fc.constant("set_policy" as const), id: nodeIdArb, failurePolicy: policyArb }),
  fc.record({ kind: fc.constant("add_edge" as const), edge: edgeArb }),
  fc.record({
    kind: fc.constant("remove_edge" as const),
    fromId: nodeIdArb,
    toId: nodeIdArb,
    edgeKind: edgeKindArb,
  }),
);

describe("factory work-item DAG pure properties and invariants", () => {
  it("pinned: rejects semantic waits-for + parent-child deadlock regardless of edge insertion order", () => {
    // P --parent-child--> C, P --waits-for--> J, J --blocks--> C is a semantic cycle
    // because J waits on P's children (including C) while blocking C.
    const base1: DagEdgeCore[] = [
      { fromId: "P", toId: "C", kind: "parent-child" },
      { fromId: "P", toId: "J", kind: "waits-for", waitGate: "all-children" },
    ];
    const accessor1 = makeInMemoryAccessor(new Map(), base1);
    const closing1: DagEdgeCore = { fromId: "J", toId: "C", kind: "blocks" };
    expect(wouldEdgeCreateCycle(closing1, accessor1).hasCycle).toBe(true);
    expect(detectDagCycle([...base1, closing1]).hasCycle).toBe(true);

    // Same deadlock when parent-child is added LAST:
    const base2: DagEdgeCore[] = [
      { fromId: "P", toId: "J", kind: "waits-for", waitGate: "all-children" },
      { fromId: "J", toId: "C", kind: "blocks" },
    ];
    const accessor2 = makeInMemoryAccessor(new Map(), base2);
    const closing2: DagEdgeCore = { fromId: "P", toId: "C", kind: "parent-child" };
    expect(wouldEdgeCreateCycle(closing2, accessor2).hasCycle).toBe(true);
    expect(detectDagCycle([...base2, closing2]).hasCycle).toBe(true);
  });

  it("pinned: allows discovered-from(A -> B) together with blocks(B -> A) while rejecting discovered-from cycles", () => {
    const discovered: DagEdgeCore = { fromId: "A", toId: "B", kind: "discovered-from" };
    const blocksBack: DagEdgeCore = { fromId: "B", toId: "A", kind: "blocks" };
    expect(detectDagCycle([discovered, blocksBack]).hasCycle).toBe(false);
    expect(
      wouldEdgeCreateCycle(blocksBack, makeInMemoryAccessor(new Map(), [discovered])).hasCycle,
    ).toBe(false);

    const discoveredCycle: DagEdgeCore = { fromId: "B", toId: "A", kind: "discovered-from" };
    expect(detectDagCycle([discovered, discoveredCycle]).hasCycle).toBe(true);
    expect(
      wouldEdgeCreateCycle(discoveredCycle, makeInMemoryAccessor(new Map(), [discovered])).hasCycle,
    ).toBe(true);
  });

  it("property: incremental wouldEdgeCreateCycle matches full detectDagCycle on every edge insertion", () => {
    fc.assert(
      fc.property(fc.array(edgeArb, { minLength: 1, maxLength: 24, size: "max" }), (candidates) => {
        const accepted: DagEdgeCore[] = [];
        for (const candidate of candidates) {
          const duplicate = accepted.some(
            (e) => e.fromId === candidate.fromId && e.toId === candidate.toId && e.kind === candidate.kind,
          );
          if (duplicate) continue;

          const accessor = makeInMemoryAccessor(new Map(), accepted);
          const incremental = wouldEdgeCreateCycle(candidate, accessor);
          const oracle = detectDagCycle([...accepted, candidate]);
          expect(incremental.hasCycle).toBe(oracle.hasCycle);

          if (!incremental.hasCycle) {
            accepted.push(candidate);
          }
        }
        expect(detectDagCycle(accepted).hasCycle).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  it("property: incremental fixpoint matches full-graph topological fixpoint oracle after every mutation", () => {
    fc.assert(
      fc.property(fc.array(dagOpArb, { minLength: 1, maxLength: 28, size: "max" }), (ops) => {
        const nodes = new Map<string, DagNodeCore>();
        for (const id of NODE_IDS) {
          nodes.set(id, makeNode(id));
        }
        let edges: DagEdgeCore[] = [];

        const applyIncrementalAndCheck = (seeds: readonly string[]) => {
          const accessor = makeInMemoryAccessor(nodes, edges);
          const incUpdates = computeIncrementalDagFixpoint(seeds, accessor);
          for (const upd of incUpdates) {
            const current = nodes.get(upd.id)!;
            nodes.set(upd.id, {
              ...current,
              status: upd.nextStatus,
              isBlocked: upd.nextIsBlocked,
              ...(upd.nextBlockedReason ? { blockedReason: upd.nextBlockedReason } : { blockedReason: undefined }),
              blockerIds: upd.nextBlockerIds,
            });
          }

          // Re-run full-graph oracle on the current state: every node MUST already be at exact fixpoint!
          const oracle = computeDagFixpoint([...nodes.values()], edges);
          for (const [id, expected] of oracle) {
            const actual = nodes.get(id)!;
            expect({
              id,
              status: actual.status,
              isBlocked: actual.isBlocked,
              blockedReason: actual.blockedReason,
              blockerIds: actual.blockerIds,
            }).toEqual({
              id,
              status: expected.nextStatus,
              isBlocked: expected.nextIsBlocked,
              blockedReason: expected.nextBlockedReason,
              blockerIds: expected.nextBlockerIds,
            });
          }
        };

        for (const op of ops) {
          if (op.kind === "set_status") {
            const prev = nodes.get(op.id)!;
            nodes.set(op.id, {
              ...prev,
              status: op.status,
              ...(op.status === "done" ? { blockedReason: undefined } : {}),
            });
            applyIncrementalAndCheck([op.id]);
          } else if (op.kind === "set_policy") {
            const prev = nodes.get(op.id)!;
            nodes.set(op.id, { ...prev, failurePolicy: op.failurePolicy });
            applyIncrementalAndCheck([op.id]);
          } else if (op.kind === "add_edge") {
            const edge = op.edge;
            const existingIdx = edges.findIndex(
              (e) => e.fromId === edge.fromId && e.toId === edge.toId && e.kind === edge.kind,
            );
            if (existingIdx >= 0) {
              edges[existingIdx] = edge;
              if (isBlockingDagEdgeKind(edge.kind)) {
                applyIncrementalAndCheck([edge.toId]);
              }
            } else {
              const accessor = makeInMemoryAccessor(nodes, edges);
              if (!wouldEdgeCreateCycle(edge, accessor).hasCycle) {
                edges = [...edges, edge];
                if (isBlockingDagEdgeKind(edge.kind)) {
                  applyIncrementalAndCheck([edge.toId]);
                }
              }
            }
          } else {
            const idx = edges.findIndex(
              (e) => e.fromId === op.fromId && e.toId === op.toId && e.kind === op.edgeKind,
            );
            if (idx >= 0) {
              const removed = edges[idx]!;
              const seeds = new Set<string>([removed.toId]);
              if (removed.kind === "parent-child") {
                for (const e of edges) {
                  if (e.kind === "waits-for" && e.fromId === removed.fromId) {
                    seeds.add(e.toId);
                  }
                }
              }
              edges = edges.filter((_, i) => i !== idx);
              if (isBlockingDagEdgeKind(removed.kind)) {
                applyIncrementalAndCheck([...seeds]);
              }
            }
          }
        }
      }),
      { numRuns: 100 },
    );
  });

  it("property: parent-child inherits blockage transitively to arbitrary depth and unblocks together", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        fc.boolean(),
        (depth, blockerDone) => {
          const nodes: DagNodeCore[] = [
            makeNode("blocker", { status: blockerDone ? "done" : "open" }),
          ];
          const edges: DagEdgeCore[] = [
            { fromId: "blocker", toId: "p0", kind: "blocks" },
          ];
          for (let i = 0; i <= depth; i += 1) {
            nodes.push(makeNode(`p${i}`));
            if (i > 0) {
              edges.push({ fromId: `p${i - 1}`, toId: `p${i}`, kind: "parent-child" });
            }
          }
          const result = computeDagFixpoint(nodes, edges);
          for (let i = 0; i <= depth; i += 1) {
            expect(result.get(`p${i}`)?.nextIsBlocked).toBe(!blockerDone);
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("property: waits-for all-children and any-children join gates obey cascade vs hold policies", () => {
    fc.assert(
      fc.property(
        fc.array(statusArb, { minLength: 1, maxLength: 6, size: "max" }),
        waitGateArb,
        policyArb,
        (childStatuses, waitGate, failurePolicy) => {
          const nodes: DagNodeCore[] = [
            makeNode("parent", { status: "open" }),
            makeNode("join", { status: "open", failurePolicy }),
          ];
          const edges: DagEdgeCore[] = [
            { fromId: "parent", toId: "join", kind: "waits-for", waitGate },
          ];
          for (let i = 0; i < childStatuses.length; i += 1) {
            nodes.push(makeNode(`c${i}`, { status: childStatuses[i]! }));
            edges.push({ fromId: "parent", toId: `c${i}`, kind: "parent-child" });
          }

          const result = computeDagFixpoint(nodes, edges);
          const join = result.get("join")!;
          const allDone = childStatuses.every((s) => s === "done");
          const anyDone = childStatuses.some((s) => s === "done");
          const anyFailed = childStatuses.some((s) => s === "failed" || s === "canceled");
          const allFailed = childStatuses.every((s) => s === "failed" || s === "canceled");

          if (waitGate === "all-children") {
            if (anyFailed && failurePolicy === "cascade") {
              expect(join.nextStatus).toBe(childStatuses.includes("failed") ? "failed" : "canceled");
              expect(join.nextIsBlocked).toBe(false);
            } else {
              expect(join.nextStatus).toBe("open");
              expect(join.nextIsBlocked).toBe(!allDone);
            }
          } else {
            if (anyDone) {
              expect(join.nextStatus).toBe("open");
              expect(join.nextIsBlocked).toBe(false);
            } else if (allFailed && failurePolicy === "cascade") {
              expect(join.nextStatus).toBe(childStatuses.includes("failed") ? "failed" : "canceled");
              expect(join.nextIsBlocked).toBe(false);
            } else {
              expect(join.nextStatus).toBe("open");
              expect(join.nextIsBlocked).toBe(true);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("property: conditional-blocks unblocks only on blocker failure/cancel and applies cascade/hold on blocker done", () => {
    fc.assert(
      fc.property(statusArb, policyArb, (blockerStatus, policy) => {
        const nodes: DagNodeCore[] = [
          makeNode("primary", { status: blockerStatus }),
          makeNode("fallback", { status: "open", failurePolicy: policy }),
        ];
        const edges: DagEdgeCore[] = [
          { fromId: "primary", toId: "fallback", kind: "conditional-blocks" },
        ];
        const fallback = computeDagFixpoint(nodes, edges).get("fallback")!;

        if (blockerStatus === "failed" || blockerStatus === "canceled") {
          expect(fallback.nextStatus).toBe("open");
          expect(fallback.nextIsBlocked).toBe(false);
        } else if (blockerStatus === "done") {
          if (policy === "cascade") {
            expect(fallback.nextStatus).toBe("canceled");
            expect(fallback.nextIsBlocked).toBe(false);
          } else {
            expect(fallback.nextStatus).toBe("open");
            expect(fallback.nextIsBlocked).toBe(true);
          }
        } else {
          expect(fallback.nextStatus).toBe("open");
          expect(fallback.nextIsBlocked).toBe(true);
        }
      }),
      { numRuns: 50 },
    );
  });

  it("validates atomic multi-node plans strictly for unknown keys, duplicates, and cycles", () => {
    // Unknown symbolic key in dependsOn
    expect(() => validateWorkItemDagPlan({
      plan: {
        projectKey: "directory:/proj",
        nodes: [{ symbolicKey: "a", title: "Task A", dependsOn: ["missing"] }],
      },
      existingNodeIds: new Set(),
      existingEdges: [],
    })).toThrowError(FactoryWorkItemDagError);

    try {
      validateWorkItemDagPlan({
        plan: {
          projectKey: "directory:/proj",
          nodes: [{ symbolicKey: "a", title: "Task A", dependsOn: ["missing"] }],
        },
        existingNodeIds: new Set(),
        existingEdges: [],
      });
    } catch (error) {
      expect(error).toBeInstanceOf(FactoryWorkItemDagError);
      expect((error as FactoryWorkItemDagError).code).toBe("unknown_key");
    }

    // Cycle inside plan
    try {
      validateWorkItemDagPlan({
        plan: {
          projectKey: "directory:/proj",
          nodes: [
            { symbolicKey: "a", title: "Task A", dependsOn: ["b"] },
            { symbolicKey: "b", title: "Task B", dependsOn: ["a"] },
          ],
        },
        existingNodeIds: new Set(),
        existingEdges: [],
      });
      expect.unreachable("Expected cycle_detected error");
    } catch (error) {
      expect(error).toBeInstanceOf(FactoryWorkItemDagError);
      expect((error as FactoryWorkItemDagError).code).toBe("cycle_detected");
    }

    // Valid fan-out + join plan
    const valid = validateWorkItemDagPlan({
      plan: {
        projectKey: "directory:/proj",
        idPrefix: "brief-1",
        nodes: [
          { symbolicKey: "epic", title: "Parent Epic" },
          { symbolicKey: "sub1", title: "Subtask 1", parentKey: "epic" },
          { symbolicKey: "sub2", title: "Subtask 2", parentKey: "epic" },
          { symbolicKey: "join", title: "Merge & Verify" },
        ],
        edges: [
          { fromKey: "epic", toKey: "join", kind: "waits-for", waitGate: "all-children" },
        ],
      },
      existingNodeIds: new Set(),
      existingEdges: [],
    });
    expect(valid.resolvedNodes).toHaveLength(4);
    expect(valid.resolvedEdges).toHaveLength(3);
    expect(getEffectiveForwardNeighbors(
      valid.idBySymbolicKey.sub1!,
      makeInMemoryAccessor(new Map(), valid.resolvedEdges),
    )).toContain(valid.idBySymbolicKey.join!);

    // Duplicate identical edge against existingEdges is deduplicated idempotently
    const deduped = validateWorkItemDagPlan({
      plan: {
        projectKey: "directory:/proj",
        nodes: [{ symbolicKey: "new-leaf", title: "Leaf" }],
        edges: [
          { fromExistingId: "ex-1", toExistingId: "ex-2", kind: "blocks", failurePolicy: "hold" },
          { fromExistingId: "ex-2", toKey: "new-leaf", kind: "blocks" },
        ],
      },
      existingNodeIds: new Set(["ex-1", "ex-2"]),
      existingEdges: [
        { fromId: "ex-1", toId: "ex-2", kind: "blocks", failurePolicy: "hold" },
      ],
    });
    expect(deduped.resolvedEdges).toHaveLength(1);
    expect(deduped.resolvedEdges[0]!.fromId).toBe("ex-2");

    // Conflicting metadata on an existing edge is rejected with typed FactoryWorkItemDagError("invalid_edge")
    try {
      validateWorkItemDagPlan({
        plan: {
          projectKey: "directory:/proj",
          nodes: [{ symbolicKey: "new-leaf", title: "Leaf" }],
          edges: [
            { fromExistingId: "ex-1", toExistingId: "ex-2", kind: "blocks", failurePolicy: "cascade" },
          ],
        },
        existingNodeIds: new Set(["ex-1", "ex-2"]),
        existingEdges: [
          { fromId: "ex-1", toId: "ex-2", kind: "blocks", failurePolicy: "hold" },
        ],
      });
      expect.unreachable("Expected invalid_edge conflict error");
    } catch (error) {
      expect(error).toBeInstanceOf(FactoryWorkItemDagError);
      expect((error as FactoryWorkItemDagError).code).toBe("invalid_edge");
    }
  });

  it("property: SCC cycle isolation preserves acyclic bridge edges between distinct cyclic components", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 5 }),
        fc.integer({ min: 2, max: 5 }),
        (cycleASize, cycleBSize) => {
          const edges: DagEdgeCore[] = [];
          for (let i = 0; i < cycleASize; i += 1) {
            edges.push({
              fromId: `a-${i}`,
              toId: `a-${(i + 1) % cycleASize}`,
              kind: "blocks",
            });
          }
          for (let i = 0; i < cycleBSize; i += 1) {
            edges.push({
              fromId: `b-${i}`,
              toId: `b-${(i + 1) % cycleBSize}`,
              kind: "blocks",
            });
          }
          // Acyclic bridge edge connecting cycle A to cycle B
          const bridgeEdge: DagEdgeCore = {
            fromId: `a-${cycleASize - 1}`,
            toId: "b-0",
            kind: "blocks",
          };
          edges.push(bridgeEdge);

          const { cycleGroups, cyclicComponentByNodeId } = detectExternalTrackerCycles(edges);
          expect(cycleGroups).toHaveLength(2);
          expect(cyclicComponentByNodeId.get(bridgeEdge.fromId)).not.toBe(
            cyclicComponentByNodeId.get(bridgeEdge.toId),
          );
          expect(isEdgeWithinCyclicScc(bridgeEdge, cyclicComponentByNodeId)).toBe(false);

          const kept = edges.filter((edge) => !isEdgeWithinCyclicScc(edge, cyclicComponentByNodeId));
          expect(kept).toEqual([bridgeEdge]);
          expect(detectDagCycle(kept).hasCycle).toBe(false);
        },
      ),
      { numRuns: 50 },
    );
  });
});
