import {
  FACTORY_WORK_ITEM_DAG_EDGE_KINDS,
  FACTORY_WORK_ITEM_DAG_FAILURE_POLICIES,
  FACTORY_WORK_ITEM_DAG_STATUSES,
  FACTORY_WORK_ITEM_DAG_WAIT_GATES,
  FactoryWorkItemDagError,
  isBlockingDagEdgeKind,
  isDagFailureStatus,
  isDagTerminalStatus,
  type FactoryWorkItemDagCascadedNode,
  type FactoryWorkItemDagClaimNextInput,
  type FactoryWorkItemDagEdge,
  type FactoryWorkItemDagEdgeInput,
  type FactoryWorkItemDagEdgeKind,
  type FactoryWorkItemDagEdgeSource,
  type FactoryWorkItemDagEvent,
  type FactoryWorkItemDagFailurePolicy,
  type FactoryWorkItemDagMutationResult,
  type FactoryWorkItemDagNode,
  type FactoryWorkItemDagNodeInput,
  type FactoryWorkItemDagPlanInput,
  type FactoryWorkItemDagPlanResult,
  type FactoryWorkItemDagSnapshot,
  type FactoryWorkItemDagStatus,
  type FactoryWorkItemDagSyncResult,
  type FactoryWorkItemDagWaitGate,
} from "@pwragent/shared/factory-work-item-dag";
import type { FactoryDeliveryLoopIssueSource } from "@pwragent/shared/factory-delivery-loop";

const VALID_STATUSES = new Set<string>(FACTORY_WORK_ITEM_DAG_STATUSES);
const VALID_EDGE_KINDS = new Set<string>(FACTORY_WORK_ITEM_DAG_EDGE_KINDS);
const VALID_WAIT_GATES = new Set<string>(FACTORY_WORK_ITEM_DAG_WAIT_GATES);
const VALID_FAILURE_POLICIES = new Set<string>(FACTORY_WORK_ITEM_DAG_FAILURE_POLICIES);

export type DagEdgeCore = Pick<
  FactoryWorkItemDagEdge,
  "fromId" | "toId" | "kind" | "waitGate" | "failurePolicy"
>;

export type DagNodeCore = Pick<
  FactoryWorkItemDagNode,
  | "id"
  | "key"
  | "status"
  | "failurePolicy"
  | "isBlocked"
  | "blockedReason"
  | "blockerIds"
> & {
  /** Peer node IDs from isolated external tracker blocking cycles (persisted in metadata, never as cyclic DAG edges). */
  externalCycleBlockerIds?: readonly string[];
};

export interface DagCycleCheckResult {
  hasCycle: boolean;
  cyclePath?: string[];
}

export interface DagGraphAccessor {
  getNode(id: string): DagNodeCore | undefined;
  getOutgoingEdges(fromId: string): readonly DagEdgeCore[];
  getIncomingEdges(toId: string): readonly DagEdgeCore[];
}

export interface DagFixpointNodeUpdate {
  id: string;
  previousStatus: FactoryWorkItemDagStatus;
  nextStatus: FactoryWorkItemDagStatus;
  previousIsBlocked: boolean;
  nextIsBlocked: boolean;
  nextBlockedReason?: string;
  nextBlockerIds: string[];
  changed: boolean;
  cascaded?: FactoryWorkItemDagCascadedNode;
}

export interface FactoryWorkItemDagStore {
  getNode(projectKey: string, id: string): FactoryWorkItemDagNode | undefined;
  listNodes(
    projectKey: string,
    filter?: {
      status?: FactoryWorkItemDagStatus;
      isBlocked?: boolean;
      source?: FactoryDeliveryLoopIssueSource;
    },
  ): FactoryWorkItemDagNode[];
  listEdges(projectKey: string): FactoryWorkItemDagEdge[];
  listReadyFront(
    projectKey: string,
    options?: {
      limit?: number;
      now?: number;
      sources?: readonly FactoryDeliveryLoopIssueSource[];
    },
  ): FactoryWorkItemDagNode[];
  getSnapshot(projectKey: string, options?: { now?: number }): FactoryWorkItemDagSnapshot;
  upsertNode(input: FactoryWorkItemDagNodeInput): FactoryWorkItemDagMutationResult;
  upsertNodesBatch(
    projectKey: string,
    nodes: readonly Omit<FactoryWorkItemDagNodeInput, "projectKey">[],
    now?: number,
  ): FactoryWorkItemDagMutationResult;
  addEdge(input: FactoryWorkItemDagEdgeInput): FactoryWorkItemDagMutationResult;
  removeEdge(input: {
    projectKey: string;
    fromId: string;
    toId: string;
    kind: FactoryWorkItemDagEdgeKind;
    now?: number;
  }): FactoryWorkItemDagMutationResult;
  deleteNode(input: {
    projectKey: string;
    id: string;
    now?: number;
  }): FactoryWorkItemDagMutationResult;
  transitionNodeStatus(input: {
    projectKey: string;
    id: string;
    nextStatus: FactoryWorkItemDagStatus;
    clearClaim?: boolean;
    now?: number;
  }): FactoryWorkItemDagMutationResult;
  createPlan(plan: FactoryWorkItemDagPlanInput): FactoryWorkItemDagPlanResult;
  claimNext(input: FactoryWorkItemDagClaimNextInput): FactoryWorkItemDagNode | undefined;
  releaseClaim(input: {
    projectKey: string;
    id: string;
    claimantId?: string;
    nextStatus?: FactoryWorkItemDagStatus;
    now?: number;
  }): FactoryWorkItemDagNode | undefined;
  syncTrackerGraph(input: {
    projectKey: string;
    edgeSource: FactoryWorkItemDagEdgeSource;
    nodes: readonly Omit<FactoryWorkItemDagNodeInput, "projectKey">[];
    edges: readonly Omit<FactoryWorkItemDagEdgeInput, "projectKey" | "source">[];
    pruneMissingEdgesForSource?: boolean;
    pruneMissingEdgesForTargetIds?: readonly string[];
    now?: number;
  }): FactoryWorkItemDagSyncResult;
  subscribe(listener: (event: FactoryWorkItemDagEvent) => void): () => void;
}

export function validateDagEdgeShape(edge: {
  fromId: string;
  toId: string;
  kind: FactoryWorkItemDagEdgeKind;
  waitGate?: FactoryWorkItemDagWaitGate;
  failurePolicy?: FactoryWorkItemDagFailurePolicy;
}): void {
  const fromId = edge.fromId.trim();
  const toId = edge.toId.trim();
  if (!fromId || !toId) {
    throw new FactoryWorkItemDagError(
      "invalid_edge",
      "DAG edge endpoints 'fromId' and 'toId' must be non-empty strings.",
    );
  }
  if (!VALID_EDGE_KINDS.has(edge.kind)) {
    throw new FactoryWorkItemDagError(
      "invalid_edge",
      `Unsupported DAG edge kind '${String(edge.kind)}'.`,
    );
  }
  if (fromId === toId) {
    throw new FactoryWorkItemDagError(
      "cycle_detected",
      `Self-loop cycle rejected on work item '${fromId}' (${edge.kind}).`,
      { cyclePath: [fromId, fromId] },
    );
  }
  if (edge.kind === "waits-for") {
    if (!edge.waitGate || !VALID_WAIT_GATES.has(edge.waitGate)) {
      throw new FactoryWorkItemDagError(
        "invalid_edge",
        `Edge kind 'waits-for' requires waitGate 'all-children' or 'any-children'.`,
      );
    }
  } else if (edge.waitGate !== undefined) {
    throw new FactoryWorkItemDagError(
      "invalid_edge",
      `Edge kind '${edge.kind}' must not specify waitGate '${edge.waitGate}'.`,
    );
  }
  if (edge.failurePolicy !== undefined && !VALID_FAILURE_POLICIES.has(edge.failurePolicy)) {
    throw new FactoryWorkItemDagError(
      "invalid_edge",
      `Unsupported failurePolicy '${String(edge.failurePolicy)}'.`,
    );
  }
}

export function validateDagStatus(status: string): FactoryWorkItemDagStatus {
  if (!VALID_STATUSES.has(status)) {
    throw new FactoryWorkItemDagError(
      "invalid_plan",
      `Unsupported work-item DAG status '${status}'.`,
    );
  }
  return status as FactoryWorkItemDagStatus;
}

export function validateFailurePolicy(policy: string): FactoryWorkItemDagFailurePolicy {
  if (!VALID_FAILURE_POLICIES.has(policy)) {
    throw new FactoryWorkItemDagError(
      "invalid_plan",
      `Unsupported work-item DAG failure policy '${policy}'.`,
    );
  }
  return policy as FactoryWorkItemDagFailurePolicy;
}

function addAdjacencyEdge(map: Map<string, Set<string>>, from: string, to: string): void {
  let set = map.get(from);
  if (!set) {
    set = new Set<string>();
    map.set(from, set);
  }
  set.add(to);
}

/**
 * Builds the effective dependency graph over blocking edges (`blocks`,
 * `conditional-blocks`, `parent-child`, `waits-for`).
 *
 * Crucially, every `waits-for(P -> J)` induces an implicit dependency `C ~> J`
 * for every child `C` of `P` (`parent-child(P -> C)` with `C !== J`), so
 * semantic deadlocks like `P --parent-child--> C`, `P --waits-for--> J`,
 * `J --blocks--> C` are rejected as cycles and evaluated in exact topological order.
 */
export function buildEffectiveDependencyAdjacency(
  edges: readonly DagEdgeCore[],
): Map<string, Set<string>> {
  const forward = new Map<string, Set<string>>();
  const childrenByParent = new Map<string, Set<string>>();
  const waitsForEdges: DagEdgeCore[] = [];

  for (const edge of edges) {
    if (!isBlockingDagEdgeKind(edge.kind)) continue;
    addAdjacencyEdge(forward, edge.fromId, edge.toId);
    if (edge.kind === "parent-child") {
      addAdjacencyEdge(childrenByParent, edge.fromId, edge.toId);
    } else if (edge.kind === "waits-for") {
      waitsForEdges.push(edge);
    }
  }

  for (const edge of waitsForEdges) {
    const children = childrenByParent.get(edge.fromId);
    if (!children) continue;
    for (const childId of children) {
      if (childId !== edge.toId) {
        addAdjacencyEdge(forward, childId, edge.toId);
      }
    }
  }

  return forward;
}

function findDirectedCycle(forward: ReadonlyMap<string, ReadonlySet<string>>): DagCycleCheckResult {
  const color = new Map<string, 0 | 1 | 2>(); // 0 unvisited, 1 visiting, 2 done
  const parent = new Map<string, string>();

  const allNodes = new Set<string>();
  for (const [from, targets] of forward) {
    allNodes.add(from);
    for (const to of targets) {
      allNodes.add(to);
    }
  }

  const sortedNodes = [...allNodes].sort();

  for (const start of sortedNodes) {
    if ((color.get(start) ?? 0) !== 0) continue;

    // Iterative 3-color DFS so deep chains (e.g. 5,000 nodes) never overflow the JS call stack.
    const stack: Array<{ node: string; neighbors: string[]; idx: number }> = [
      { node: start, neighbors: [...(forward.get(start) ?? [])].sort(), idx: 0 },
    ];
    color.set(start, 1);

    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.idx >= frame.neighbors.length) {
        color.set(frame.node, 2);
        stack.pop();
        continue;
      }
      const next = frame.neighbors[frame.idx]!;
      frame.idx += 1;

      if (next === frame.node) {
        return { hasCycle: true, cyclePath: [frame.node, frame.node] };
      }
      const nextColor = color.get(next) ?? 0;
      if (nextColor === 1) {
        const path: string[] = [next];
        let cursor: string | undefined = frame.node;
        while (cursor !== undefined && cursor !== next) {
          path.push(cursor);
          cursor = parent.get(cursor);
        }
        path.push(next);
        path.reverse();
        return { hasCycle: true, cyclePath: path };
      }
      if (nextColor === 0) {
        parent.set(next, frame.node);
        color.set(next, 1);
        stack.push({ node: next, neighbors: [...(forward.get(next) ?? [])].sort(), idx: 0 });
      }
    }
  }

  return { hasCycle: false };
}

/**
 * O(V + E) cycle detection over:
 * 1. The effective blocking dependency graph (`blocks`, `conditional-blocks`, `parent-child`, `waits-for` + implicit `child ~> waiter`).
 * 2. The provenance-only graph (`discovered-from`), independently of blocking edges so
 *    `discovered-from(A -> B)` plus `blocks(B -> A)` is permitted.
 */
export function detectDagCycle(edges: readonly DagEdgeCore[]): DagCycleCheckResult {
  for (const edge of edges) {
    if (edge.fromId === edge.toId) {
      return { hasCycle: true, cyclePath: [edge.fromId, edge.fromId] };
    }
  }
  const blockingForward = buildEffectiveDependencyAdjacency(edges);
  const blockingResult = findDirectedCycle(blockingForward);
  if (blockingResult.hasCycle) {
    return blockingResult;
  }

  const discoveredForward = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (edge.kind === "discovered-from") {
      addAdjacencyEdge(discoveredForward, edge.fromId, edge.toId);
    }
  }
  if (discoveredForward.size > 0) {
    return findDirectedCycle(discoveredForward);
  }
  return { hasCycle: false };
}

/**
 * Returns direct effective forward neighbors of `nodeId` in an existing graph:
 * - all outgoing blocking edges (`blocks`, `conditional-blocks`, `parent-child`, `waits-for`)
 * - implicit `waits-for` waiters of any parent `P` of `nodeId` (where `waiter !== nodeId`)
 * - if `nodeId` is a parent, implicit edges from its children are handled when visiting those children.
 */
export function getEffectiveForwardNeighbors(
  nodeId: string,
  accessor: Pick<DagGraphAccessor, "getOutgoingEdges" | "getIncomingEdges">,
): string[] {
  const neighbors = new Set<string>();
  for (const edge of accessor.getOutgoingEdges(nodeId)) {
    if (isBlockingDagEdgeKind(edge.kind)) {
      neighbors.add(edge.toId);
    }
  }
  for (const incoming of accessor.getIncomingEdges(nodeId)) {
    if (incoming.kind !== "parent-child") continue;
    for (const parentOut of accessor.getOutgoingEdges(incoming.fromId)) {
      if (parentOut.kind === "waits-for" && parentOut.toId !== nodeId) {
        neighbors.add(parentOut.toId);
      }
    }
  }
  return [...neighbors];
}

function bfsFindTarget(
  seeds: readonly string[],
  targets: ReadonlySet<string>,
  nextNeighbors: (nodeId: string) => readonly string[],
): string[] | undefined {
  const visited = new Set<string>();
  const parent = new Map<string, string>();
  const queue: string[] = [];

  for (const seed of seeds) {
    if (targets.has(seed)) {
      return [seed];
    }
    if (!visited.has(seed)) {
      visited.add(seed);
      queue.push(seed);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;
    for (const next of nextNeighbors(current)) {
      if (targets.has(next)) {
        const path: string[] = [next];
        let cursor: string | undefined = current;
        while (cursor !== undefined) {
          path.push(cursor);
          cursor = parent.get(cursor);
        }
        path.reverse();
        return path;
      }
      if (!visited.has(next)) {
        visited.add(next);
        parent.set(next, current);
        queue.push(next);
      }
    }
  }

  return undefined;
}

/**
 * Strictly O(reachable subgraph) write-time cycle check for inserting a single
 * candidate edge into an already-acyclic graph, using indexed accessor queries.
 */
export function wouldEdgeCreateCycle(
  candidate: DagEdgeCore,
  accessor: Pick<DagGraphAccessor, "getOutgoingEdges" | "getIncomingEdges">,
): DagCycleCheckResult {
  if (candidate.fromId === candidate.toId) {
    return { hasCycle: true, cyclePath: [candidate.fromId, candidate.fromId] };
  }

  if (candidate.kind === "discovered-from") {
    const found = bfsFindTarget(
      [candidate.toId],
      new Set([candidate.fromId]),
      (nodeId) => accessor.getOutgoingEdges(nodeId)
        .filter((edge) => edge.kind === "discovered-from")
        .map((edge) => edge.toId),
    );
    return found
      ? { hasCycle: true, cyclePath: [candidate.fromId, ...found] }
      : { hasCycle: false };
  }

  if (candidate.kind === "blocks" || candidate.kind === "conditional-blocks") {
    const found = bfsFindTarget(
      [candidate.toId],
      new Set([candidate.fromId]),
      (nodeId) => getEffectiveForwardNeighbors(nodeId, accessor),
    );
    return found
      ? { hasCycle: true, cyclePath: [candidate.fromId, ...found] }
      : { hasCycle: false };
  }

  if (candidate.kind === "waits-for") {
    const targets = new Set<string>([candidate.fromId]);
    for (const edge of accessor.getOutgoingEdges(candidate.fromId)) {
      if (edge.kind === "parent-child" && edge.toId !== candidate.toId) {
        targets.add(edge.toId);
      }
    }
    const found = bfsFindTarget(
      [candidate.toId],
      targets,
      (nodeId) => getEffectiveForwardNeighbors(nodeId, accessor),
    );
    if (found) {
      const targetHit = found[found.length - 1]!;
      return { hasCycle: true, cyclePath: [targetHit, ...found] };
    }
    return { hasCycle: false };
  }

  // candidate.kind === "parent-child":
  // Every newly induced effective edge is (fromId -> toId) or (toId -> w) for w in waiters(fromId) \ {toId}.
  // Any newly formed cycle MUST pass through `toId`, step into `S = outEffective(toId) ∪ waiters(fromId)\{toId}`,
  // and reach `{fromId, toId}` via existing effective edges.
  const waitersOfParent = accessor.getOutgoingEdges(candidate.fromId)
    .filter((edge) => edge.kind === "waits-for" && edge.toId !== candidate.toId)
    .map((edge) => edge.toId);
  const frontier = [
    ...getEffectiveForwardNeighbors(candidate.toId, accessor),
    ...waitersOfParent,
  ];
  const targets = new Set<string>([candidate.fromId, candidate.toId]);
  const found = bfsFindTarget(
    frontier,
    targets,
    (nodeId) => getEffectiveForwardNeighbors(nodeId, accessor),
  );
  if (found) {
    const targetHit = found[found.length - 1]!;
    const cyclePath = targetHit === candidate.toId
      ? [candidate.toId, ...found]
      : [candidate.fromId, candidate.toId, ...found];
    return { hasCycle: true, cyclePath };
  }
  return { hasCycle: false };
}

/**
 * Strictly O(|reachable subgraph|) iterative 3-color DFS cycle detector
 * starting ONLY from `seedNodeIds` over the effective dependency graph
 * (`blocks`, `conditional-blocks`, `parent-child`, `waits-for`, plus implicit
 * `child ~> waiter` edges). Never touches unrelated dormant nodes.
 */
export function detectCycleReachableFromSeeds(
  seedNodeIds: readonly string[],
  accessor: DagGraphAccessor,
): DagCycleCheckResult {
  if (seedNodeIds.length === 0) return { hasCycle: false };

  // 0 = unvisited, 1 = visiting (on current DFS stack), 2 = finished (acyclic)
  const color = new Map<string, 1 | 2>();
  const pathIndex = new Map<string, number>();
  const activePath: string[] = [];

  for (const seed of seedNodeIds) {
    if (color.has(seed)) continue;
    color.set(seed, 1);
    pathIndex.set(seed, activePath.length);
    activePath.push(seed);
    const stack: Array<{ id: string; neighbors: string[]; idx: number }> = [
      { id: seed, neighbors: getEffectiveForwardNeighbors(seed, accessor), idx: 0 },
    ];

    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.idx < frame.neighbors.length) {
        const next = frame.neighbors[frame.idx]!;
        frame.idx += 1;
        const nextColor = color.get(next);
        if (nextColor === 1) {
          const startIdx = pathIndex.get(next) ?? 0;
          const cyclePath = [...activePath.slice(startIdx), next];
          return { hasCycle: true, cyclePath };
        }
        if (nextColor === 2) {
          continue;
        }
        color.set(next, 1);
        pathIndex.set(next, activePath.length);
        activePath.push(next);
        stack.push({ id: next, neighbors: getEffectiveForwardNeighbors(next, accessor), idx: 0 });
      } else {
        stack.pop();
        activePath.pop();
        pathIndex.delete(frame.id);
        color.set(frame.id, 2);
      }
    }
  }

  return { hasCycle: false };
}

/**
 * Evaluates a single node's deterministic fixpoint status and blocked state
 * given its already-resolved effective predecessors.
 */
export function evaluateNodeFixpointState(input: {
  node: DagNodeCore;
  incomingEdges: readonly DagEdgeCore[];
  getNode: (id: string) => DagNodeCore | undefined;
  getChildrenOf: (parentId: string) => readonly DagNodeCore[];
}): {
  status: FactoryWorkItemDagStatus;
  isBlocked: boolean;
  blockedReason?: string;
  blockerIds: string[];
  cascadedFromReason?: string;
} {
  const { node, getNode, getChildrenOf } = input;
  if (isDagTerminalStatus(node.status)) {
    const keepCascadeReason = node.status !== "done"
      && typeof node.blockedReason === "string"
      && (
        node.blockedReason.startsWith("Cascaded ")
        || node.blockedReason.startsWith("Canceled fallback: ")
        || node.blockedReason.startsWith("Canceled join gate: ")
      );
    return {
      status: node.status,
      isBlocked: false,
      ...(keepCascadeReason ? { blockedReason: node.blockedReason } : {}),
      blockerIds: [],
    };
  }

  const sortedIncoming = [...input.incomingEdges]
    .filter((edge) => isBlockingDagEdgeKind(edge.kind))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.fromId.localeCompare(b.fromId));

  const cascadeFailureReasons: string[] = [];
  const cascadeCancelReasons: string[] = [];
  const blockerEntries: Array<{ id: string; key: string; reason: string }> = [];
  const seenBlockerIds = new Set<string>();

  const pushBlocker = (id: string, key: string, reason: string) => {
    if (seenBlockerIds.has(id)) return;
    seenBlockerIds.add(id);
    blockerEntries.push({ id, key, reason });
  };

  if (node.externalCycleBlockerIds && node.externalCycleBlockerIds.length > 0) {
    const sortedCyclePeers = [...node.externalCycleBlockerIds].sort();
    for (const peerId of sortedCyclePeers) {
      const peerKey = getNode(peerId)?.key ?? peerId;
      pushBlocker(peerId, peerKey, `External tracker blocking cycle with ${peerKey}`);
    }
  }

  for (const edge of sortedIncoming) {
    const policy: FactoryWorkItemDagFailurePolicy = edge.failurePolicy ?? node.failurePolicy;
    const fromNode = getNode(edge.fromId);
    if (!fromNode) continue;

    if (edge.kind === "blocks") {
      if (fromNode.status === "done") continue;
      if (isDagFailureStatus(fromNode.status)) {
        if (policy === "cascade") {
          const msg = `Cascaded ${fromNode.status} from blocker ${fromNode.key}.`;
          if (fromNode.status === "failed") cascadeFailureReasons.push(msg);
          else cascadeCancelReasons.push(msg);
        } else {
          pushBlocker(fromNode.id, fromNode.key, `Waiting on ${fromNode.key} (${fromNode.status})`);
        }
      } else {
        pushBlocker(fromNode.id, fromNode.key, `Waiting on ${fromNode.key}`);
      }
      continue;
    }

    if (edge.kind === "conditional-blocks") {
      if (isDagFailureStatus(fromNode.status)) {
        // Fallback / recovery condition satisfied!
        continue;
      }
      if (fromNode.status === "done") {
        if (policy === "cascade") {
          cascadeCancelReasons.push(`Canceled fallback: prerequisite ${fromNode.key} completed.`);
        } else {
          pushBlocker(fromNode.id, fromNode.key, `Held: ${fromNode.key} completed`);
        }
      } else {
        pushBlocker(fromNode.id, fromNode.key, `Waiting on ${fromNode.key} outcome`);
      }
      continue;
    }

    if (edge.kind === "parent-child") {
      if (isDagFailureStatus(fromNode.status)) {
        if (policy === "cascade") {
          const msg = `Cascaded ${fromNode.status} from parent ${fromNode.key}.`;
          if (fromNode.status === "failed") cascadeFailureReasons.push(msg);
          else cascadeCancelReasons.push(msg);
        } else {
          pushBlocker(fromNode.id, fromNode.key, `Parent ${fromNode.key} is ${fromNode.status}`);
        }
      } else if (fromNode.isBlocked) {
        const inherited = fromNode.blockedReason
          ? `Parent ${fromNode.key} blocked (${fromNode.blockedReason})`
          : `Parent ${fromNode.key} is blocked`;
        pushBlocker(fromNode.id, fromNode.key, inherited);
      }
      continue;
    }

    if (edge.kind === "waits-for") {
      const gate = edge.waitGate ?? "all-children";
      const children = getChildrenOf(fromNode.id)
        .filter((child) => child.id !== node.id)
        .sort((a, b) => a.id.localeCompare(b.id));

      if (children.length === 0) {
        if (isDagFailureStatus(fromNode.status)) {
          if (policy === "cascade") {
            const msg = `Cascaded ${fromNode.status} from ${fromNode.key}.`;
            if (fromNode.status === "failed") cascadeFailureReasons.push(msg);
            else cascadeCancelReasons.push(msg);
          } else {
            pushBlocker(fromNode.id, fromNode.key, `Waiting on ${fromNode.key} (${fromNode.status})`);
          }
        } else if (fromNode.status === "done") {
          if (gate === "any-children") {
            if (policy === "cascade") {
              cascadeCancelReasons.push(`Canceled join gate: ${fromNode.key} completed with no children.`);
            } else {
              pushBlocker(fromNode.id, fromNode.key, `Waiting on any child of ${fromNode.key}`);
            }
          }
          // all-children on a done parent with 0 children is vacuously satisfied.
        } else {
          pushBlocker(fromNode.id, fromNode.key, `Waiting on children of ${fromNode.key}`);
        }
        continue;
      }

      if (gate === "all-children") {
        const failedChildren = children.filter((child) => isDagFailureStatus(child.status));
        const incompleteChildren = children.filter((child) => child.status !== "done");
        if (failedChildren.length > 0) {
          if (policy === "cascade") {
            const hasFailed = failedChildren.some((child) => child.status === "failed");
            const nextStatus: "failed" | "canceled" = hasFailed ? "failed" : "canceled";
            const msg = `Cascaded ${nextStatus} from child ${failedChildren[0]!.key} of ${fromNode.key}.`;
            if (hasFailed) cascadeFailureReasons.push(msg);
            else cascadeCancelReasons.push(msg);
          } else {
            for (const child of incompleteChildren) {
              pushBlocker(child.id, child.key, `Waiting on all children of ${fromNode.key} (${child.key})`);
            }
          }
        } else if (incompleteChildren.length > 0) {
          for (const child of incompleteChildren) {
            pushBlocker(child.id, child.key, `Waiting on all children of ${fromNode.key} (${child.key})`);
          }
        }
      } else {
        // any-children
        const anyDone = children.some((child) => child.status === "done");
        if (!anyDone) {
          const allFailedOrCanceled = children.every((child) => isDagFailureStatus(child.status));
          if (allFailedOrCanceled) {
            if (policy === "cascade") {
              const hasFailed = children.some((child) => child.status === "failed");
              const nextStatus: "failed" | "canceled" = hasFailed ? "failed" : "canceled";
              const msg = `Cascaded ${nextStatus}: all children of ${fromNode.key} failed/canceled.`;
              if (hasFailed) cascadeFailureReasons.push(msg);
              else cascadeCancelReasons.push(msg);
            } else {
              for (const child of children) {
                pushBlocker(child.id, child.key, `Waiting on any child of ${fromNode.key} (${child.key} ${child.status})`);
              }
            }
          } else {
            const activeChildren = children.filter((child) => !isDagFailureStatus(child.status));
            for (const child of activeChildren) {
              pushBlocker(child.id, child.key, `Waiting on any child of ${fromNode.key} (${child.key})`);
            }
          }
        }
      }
    }
  }

  if (cascadeFailureReasons.length > 0) {
    const reason = cascadeFailureReasons[0]!;
    return {
      status: "failed",
      isBlocked: false,
      blockedReason: reason,
      blockerIds: [],
      cascadedFromReason: reason,
    };
  }
  if (cascadeCancelReasons.length > 0) {
    const reason = cascadeCancelReasons[0]!;
    return {
      status: "canceled",
      isBlocked: false,
      blockedReason: reason,
      blockerIds: [],
      cascadedFromReason: reason,
    };
  }
  if (blockerEntries.length > 0) {
    const blockerIds = blockerEntries.map((entry) => entry.id).sort();
    const first = blockerEntries[0]!;
    const blockedReason = blockerEntries.length === 1
      ? first.reason
      : `${first.reason} (+${blockerEntries.length - 1} more)`;
    return {
      status: node.status,
      isBlocked: true,
      blockedReason,
      blockerIds,
    };
  }

  return {
    status: node.status,
    isBlocked: false,
    blockerIds: [],
  };
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Pure O(V + E) full-graph topological fixpoint oracle.
 * Computes the exact final `{ status, isBlocked, blockedReason, blockerIds }` for
 * every node in an acyclic graph in a single topological pass.
 */
export function computeDagFixpoint(
  nodes: readonly DagNodeCore[],
  edges: readonly DagEdgeCore[],
): Map<string, DagFixpointNodeUpdate> {
  const nodeById = new Map<string, DagNodeCore>();
  for (const node of nodes) {
    nodeById.set(node.id, { ...node, blockerIds: [...node.blockerIds] });
  }

  const incomingByTo = new Map<string, DagEdgeCore[]>();
  const childrenByParent = new Map<string, string[]>();
  for (const edge of edges) {
    if (!isBlockingDagEdgeKind(edge.kind)) continue;
    let list = incomingByTo.get(edge.toId);
    if (!list) {
      list = [];
      incomingByTo.set(edge.toId, list);
    }
    list.push(edge);
    if (edge.kind === "parent-child") {
      let children = childrenByParent.get(edge.fromId);
      if (!children) {
        children = [];
        childrenByParent.set(edge.fromId, children);
      }
      children.push(edge.toId);
    }
  }

  const forward = buildEffectiveDependencyAdjacency(edges);
  const inDegree = new Map<string, number>();
  for (const node of nodes) {
    inDegree.set(node.id, 0);
  }
  for (const [from, targets] of forward) {
    if (!nodeById.has(from)) continue;
    for (const to of targets) {
      if (!nodeById.has(to)) continue;
      inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  queue.sort();

  const topoOrder: string[] = [];
  let head = 0;
  while (head < queue.length) {
    const id = queue[head]!;
    head += 1;
    topoOrder.push(id);
    for (const next of forward.get(id) ?? []) {
      if (!inDegree.has(next)) continue;
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        queue.push(next);
      }
    }
  }

  // Fallback for any disconnected/unvisited nodes (should never happen on a DAG).
  if (topoOrder.length < nodes.length) {
    const seen = new Set(topoOrder);
    for (const node of nodes) {
      if (!seen.has(node.id)) topoOrder.push(node.id);
    }
  }

  const resolvedById = new Map<string, DagNodeCore>();
  const updates = new Map<string, DagFixpointNodeUpdate>();

  for (const id of topoOrder) {
    const original = nodeById.get(id);
    if (!original) continue;

    const evaluated = evaluateNodeFixpointState({
      node: original,
      incomingEdges: incomingByTo.get(id) ?? [],
      getNode: (lookupId) => resolvedById.get(lookupId) ?? nodeById.get(lookupId),
      getChildrenOf: (parentId) => (childrenByParent.get(parentId) ?? [])
        .map((childId) => resolvedById.get(childId) ?? nodeById.get(childId))
        .filter((child): child is DagNodeCore => Boolean(child)),
    });

    const resolved: DagNodeCore = {
      ...original,
      status: evaluated.status,
      isBlocked: evaluated.isBlocked,
      ...(evaluated.blockedReason ? { blockedReason: evaluated.blockedReason } : { blockedReason: undefined }),
      blockerIds: evaluated.blockerIds,
    };
    resolvedById.set(id, resolved);

    const changed = evaluated.status !== original.status
      || evaluated.isBlocked !== original.isBlocked
      || (evaluated.blockedReason ?? undefined) !== (original.blockedReason ?? undefined)
      || !sameStringArray(evaluated.blockerIds, original.blockerIds);

    updates.set(id, {
      id,
      previousStatus: original.status,
      nextStatus: evaluated.status,
      previousIsBlocked: original.isBlocked,
      nextIsBlocked: evaluated.isBlocked,
      ...(evaluated.blockedReason ? { nextBlockedReason: evaluated.blockedReason } : {}),
      nextBlockerIds: evaluated.blockerIds,
      changed,
      ...(evaluated.cascadedFromReason
        ? {
          cascaded: {
            nodeId: id,
            key: original.key,
            previousStatus: original.status,
            nextStatus: evaluated.status,
            reason: evaluated.cascadedFromReason,
          },
        }
        : {}),
    });
  }

  return updates;
}

/**
 * Strictly scoped O(|D| + |E_D|) incremental fixpoint recomputation over ONLY
 * the downstream subgraph `D` reachable from `seedNodeIds` in the effective
 * dependency graph. Never scans unrelated dormant nodes in the project.
 */
export function computeIncrementalDagFixpoint(
  seedNodeIds: readonly string[],
  accessor: DagGraphAccessor,
): DagFixpointNodeUpdate[] {
  if (seedNodeIds.length === 0) return [];

  // 1. Collect downstream subgraph D via BFS over effective forward edges.
  const downstream = new Set<string>();
  const bfsQueue: string[] = [];
  for (const seedId of seedNodeIds) {
    if (downstream.has(seedId)) continue;
    if (!accessor.getNode(seedId)) continue;
    downstream.add(seedId);
    bfsQueue.push(seedId);
  }
  if (downstream.size === 0) return [];

  const subForward = new Map<string, string[]>();
  let head = 0;
  while (head < bfsQueue.length) {
    const current = bfsQueue[head]!;
    head += 1;
    const neighbors = getEffectiveForwardNeighbors(current, accessor);
    subForward.set(current, neighbors);
    for (const next of neighbors) {
      if (!downstream.has(next) && accessor.getNode(next)) {
        downstream.add(next);
        bfsQueue.push(next);
      }
    }
  }

  // 2. Topological sort restricted strictly to D using Kahn's algorithm.
  const inDegree = new Map<string, number>();
  for (const id of downstream) {
    inDegree.set(id, 0);
  }
  for (const neighbors of subForward.values()) {
    for (const next of neighbors) {
      if (downstream.has(next)) {
        inDegree.set(next, (inDegree.get(next) ?? 0) + 1);
      }
    }
  }

  const kahnQueue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) kahnQueue.push(id);
  }
  kahnQueue.sort();

  const topoOrder: string[] = [];
  let kHead = 0;
  while (kHead < kahnQueue.length) {
    const id = kahnQueue[kHead]!;
    kHead += 1;
    topoOrder.push(id);
    for (const next of subForward.get(id) ?? []) {
      if (!inDegree.has(next)) continue;
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        kahnQueue.push(next);
      }
    }
  }

  // 3. Evaluate each node in D in topological order, caching resolved states in memory.
  const resolvedInD = new Map<string, DagNodeCore>();
  const childIdsCache = new Map<string, string[]>();
  const getChildrenIds = (parentId: string): string[] => {
    const cached = childIdsCache.get(parentId);
    if (cached) return cached;
    const ids = accessor.getOutgoingEdges(parentId)
      .filter((edge) => edge.kind === "parent-child")
      .map((edge) => edge.toId);
    childIdsCache.set(parentId, ids);
    return ids;
  };

  const results: DagFixpointNodeUpdate[] = [];
  for (const id of topoOrder) {
    const original = accessor.getNode(id);
    if (!original) continue;

    const evaluated = evaluateNodeFixpointState({
      node: original,
      incomingEdges: accessor.getIncomingEdges(id),
      getNode: (lookupId) => resolvedInD.get(lookupId) ?? accessor.getNode(lookupId),
      getChildrenOf: (parentId) => getChildrenIds(parentId)
        .map((childId) => resolvedInD.get(childId) ?? accessor.getNode(childId))
        .filter((child): child is DagNodeCore => Boolean(child)),
    });

    const resolved: DagNodeCore = {
      ...original,
      status: evaluated.status,
      isBlocked: evaluated.isBlocked,
      ...(evaluated.blockedReason ? { blockedReason: evaluated.blockedReason } : { blockedReason: undefined }),
      blockerIds: evaluated.blockerIds,
    };
    resolvedInD.set(id, resolved);

    const changed = evaluated.status !== original.status
      || evaluated.isBlocked !== original.isBlocked
      || (evaluated.blockedReason ?? undefined) !== (original.blockedReason ?? undefined)
      || !sameStringArray(evaluated.blockerIds, original.blockerIds);

    results.push({
      id,
      previousStatus: original.status,
      nextStatus: evaluated.status,
      previousIsBlocked: original.isBlocked,
      nextIsBlocked: evaluated.isBlocked,
      ...(evaluated.blockedReason ? { nextBlockedReason: evaluated.blockedReason } : {}),
      nextBlockerIds: evaluated.blockerIds,
      changed,
      ...(evaluated.cascadedFromReason
        ? {
          cascaded: {
            nodeId: id,
            key: original.key,
            previousStatus: original.status,
            nextStatus: evaluated.status,
            reason: evaluated.cascadedFromReason,
          },
        }
        : {}),
    });
  }

  return results;
}

export interface ValidatedWorkItemDagPlan {
  resolvedNodes: Array<{
    symbolicKey: string;
    id: string;
    key: string;
    title: string;
    source: FactoryDeliveryLoopIssueSource;
    status: FactoryWorkItemDagStatus;
    priority: number;
    failurePolicy: FactoryWorkItemDagFailurePolicy;
    externalUrl?: string;
    metadata?: Record<string, unknown>;
  }>;
  resolvedEdges: Array<{
    fromId: string;
    toId: string;
    kind: FactoryWorkItemDagEdgeKind;
    waitGate?: FactoryWorkItemDagWaitGate;
    failurePolicy?: FactoryWorkItemDagFailurePolicy;
    source: FactoryWorkItemDagEdgeSource;
  }>;
  idBySymbolicKey: Record<string, string>;
}

export function collectPlanReferencedExistingNodeIds(plan: FactoryWorkItemDagPlanInput): {
  nodeIdsToCheck: string[];
  existingEdgeFromIds: string[];
} {
  const idPrefix = plan.idPrefix?.trim() || "plan";
  const nodeIds = new Set<string>();
  const edgeFromIds = new Set<string>();

  if (plan.existingParentId !== undefined) {
    nodeIds.add(plan.existingParentId);
  }
  if (Array.isArray(plan.nodes)) {
    for (const node of plan.nodes) {
      const symbolicKey = typeof node.symbolicKey === "string" ? node.symbolicKey.trim() : "";
      const resolvedId = node.id?.trim() || (symbolicKey ? `${idPrefix}:${symbolicKey}` : "");
      if (resolvedId) {
        nodeIds.add(resolvedId);
      }
      for (const blockerId of node.blockedByExistingIds ?? []) {
        nodeIds.add(blockerId);
      }
    }
  }
  for (const edge of plan.edges ?? []) {
    if (edge.fromExistingId !== undefined) {
      nodeIds.add(edge.fromExistingId);
      if (edge.toExistingId !== undefined) {
        edgeFromIds.add(edge.fromExistingId);
      }
    }
    if (edge.toExistingId !== undefined) {
      nodeIds.add(edge.toExistingId);
    }
  }
  return {
    nodeIdsToCheck: [...nodeIds],
    existingEdgeFromIds: [...edgeFromIds],
  };
}

/**
 * Strictly validates an atomic multi-node plan creation request (e.g. from
 * `split_into_subtasks` or a project brief) using symbolic keys.
 * Rejects duplicate keys, unknown keys, missing existing node references,
 * malformed edges, and any cycle within the plan or combined with existing edges.
 */
export function validateWorkItemDagPlan(input: {
  plan: FactoryWorkItemDagPlanInput;
  existingNodeIds: ReadonlySet<string>;
  existingEdges: readonly DagEdgeCore[];
}): ValidatedWorkItemDagPlan {
  const { plan, existingNodeIds, existingEdges } = input;
  const projectKey = plan.projectKey.trim();
  if (!projectKey) {
    throw new FactoryWorkItemDagError("invalid_plan", "Plan projectKey must be non-empty.");
  }
  if (!Array.isArray(plan.nodes) || plan.nodes.length === 0) {
    throw new FactoryWorkItemDagError("invalid_plan", "Plan must include at least one work-item node.");
  }
  if (plan.existingParentId !== undefined && !existingNodeIds.has(plan.existingParentId)) {
    throw new FactoryWorkItemDagError(
      "node_not_found",
      `Plan existingParentId '${plan.existingParentId}' was not found in project '${projectKey}'.`,
      { existingParentId: plan.existingParentId },
    );
  }

  const idPrefix = plan.idPrefix?.trim() || "plan";
  const idBySymbolicKey: Record<string, string> = {};
  const seenIds = new Set<string>();
  const resolvedNodes: ValidatedWorkItemDagPlan["resolvedNodes"] = [];

  for (const node of plan.nodes) {
    const symbolicKey = typeof node.symbolicKey === "string" ? node.symbolicKey.trim() : "";
    if (!symbolicKey) {
      throw new FactoryWorkItemDagError("invalid_plan", "Every plan node must specify a non-empty symbolicKey.");
    }
    if (Object.prototype.hasOwnProperty.call(idBySymbolicKey, symbolicKey)) {
      throw new FactoryWorkItemDagError(
        "duplicate_key",
        `Duplicate symbolic key '${symbolicKey}' in work-item plan.`,
        { symbolicKey },
      );
    }
    const title = typeof node.title === "string" ? node.title.trim() : "";
    if (!title) {
      throw new FactoryWorkItemDagError(
        "invalid_plan",
        `Plan node '${symbolicKey}' must specify a non-empty title.`,
      );
    }

    const resolvedId = node.id?.trim() || `${idPrefix}:${symbolicKey}`;
    if (seenIds.has(resolvedId)) {
      throw new FactoryWorkItemDagError(
        "duplicate_key",
        `Duplicate resolved node ID '${resolvedId}' in work-item plan.`,
        { nodeId: resolvedId },
      );
    }
    if (existingNodeIds.has(resolvedId)) {
      throw new FactoryWorkItemDagError(
        "duplicate_key",
        `Plan node ID '${resolvedId}' already exists in project '${projectKey}'.`,
        { nodeId: resolvedId },
      );
    }
    seenIds.add(resolvedId);
    idBySymbolicKey[symbolicKey] = resolvedId;

    const status = node.status !== undefined ? validateDagStatus(node.status) : "open";
    const failurePolicy = node.failurePolicy !== undefined
      ? validateFailurePolicy(node.failurePolicy)
      : "hold";
    const priority = typeof node.priority === "number" && Number.isInteger(node.priority)
      ? node.priority
      : 2;

    resolvedNodes.push({
      symbolicKey,
      id: resolvedId,
      key: node.key?.trim() || symbolicKey,
      title,
      source: node.source ?? "local_brief",
      status,
      priority,
      failurePolicy,
      ...(node.externalUrl ? { externalUrl: node.externalUrl } : {}),
      ...(node.metadata ? { metadata: node.metadata } : {}),
    });
  }

  const existingEdgeByKey = new Map<string, DagEdgeCore>();
  for (const edge of existingEdges) {
    existingEdgeByKey.set(`${edge.fromId}\0${edge.toId}\0${edge.kind}`, edge);
  }

  const edgeMap = new Map<string, ValidatedWorkItemDagPlan["resolvedEdges"][number]>();
  const addPlanEdge = (edge: ValidatedWorkItemDagPlan["resolvedEdges"][number]) => {
    validateDagEdgeShape(edge);
    const dedupeKey = `${edge.fromId}\0${edge.toId}\0${edge.kind}`;
    const persistedExisting = existingEdgeByKey.get(dedupeKey);
    if (persistedExisting) {
      if (persistedExisting.waitGate !== edge.waitGate || persistedExisting.failurePolicy !== edge.failurePolicy) {
        throw new FactoryWorkItemDagError(
          "invalid_edge",
          `Plan edge (${edge.fromId} -> ${edge.toId}, ${edge.kind}) conflicts with existing edge metadata.`,
        );
      }
      return;
    }
    const existing = edgeMap.get(dedupeKey);
    if (existing) {
      if (existing.waitGate !== edge.waitGate || existing.failurePolicy !== edge.failurePolicy) {
        throw new FactoryWorkItemDagError(
          "invalid_edge",
          `Conflicting duplicate edge (${edge.fromId} -> ${edge.toId}, ${edge.kind}) in work-item plan.`,
        );
      }
      return;
    }
    edgeMap.set(dedupeKey, edge);
  };

  const resolveSymbolicKey = (symbolicKey: string, context: string): string => {
    const trimmed = symbolicKey.trim();
    if (!trimmed || !Object.prototype.hasOwnProperty.call(idBySymbolicKey, trimmed)) {
      throw new FactoryWorkItemDagError(
        "unknown_key",
        `Unknown symbolic key '${symbolicKey}' referenced in ${context}.`,
        { symbolicKey, context },
      );
    }
    return idBySymbolicKey[trimmed]!;
  };

  for (const node of plan.nodes) {
    const nodeId = idBySymbolicKey[node.symbolicKey.trim()]!;
    if (node.parentKey !== undefined) {
      const parentId = resolveSymbolicKey(node.parentKey, `node '${node.symbolicKey}'.parentKey`);
      addPlanEdge({ fromId: parentId, toId: nodeId, kind: "parent-child", source: "plan" });
    } else if (plan.existingParentId !== undefined) {
      addPlanEdge({ fromId: plan.existingParentId, toId: nodeId, kind: "parent-child", source: "plan" });
    }
    for (const depKey of node.dependsOn ?? []) {
      const depId = resolveSymbolicKey(depKey, `node '${node.symbolicKey}'.dependsOn`);
      addPlanEdge({ fromId: depId, toId: nodeId, kind: "blocks", source: "plan" });
    }
    for (const existingBlockerId of node.blockedByExistingIds ?? []) {
      if (!existingNodeIds.has(existingBlockerId)) {
        throw new FactoryWorkItemDagError(
          "node_not_found",
          `Existing blocker '${existingBlockerId}' referenced by '${node.symbolicKey}' was not found.`,
          { existingNodeId: existingBlockerId },
        );
      }
      addPlanEdge({ fromId: existingBlockerId, toId: nodeId, kind: "blocks", source: "plan" });
    }
  }

  for (let idx = 0; idx < (plan.edges ?? []).length; idx += 1) {
    const edge = plan.edges![idx]!;
    const hasFromKey = edge.fromKey !== undefined;
    const hasFromExisting = edge.fromExistingId !== undefined;
    if (hasFromKey === hasFromExisting) {
      throw new FactoryWorkItemDagError(
        "invalid_edge",
        `plan.edges[${idx}] must specify exactly one of fromKey or fromExistingId.`,
      );
    }
    const hasToKey = edge.toKey !== undefined;
    const hasToExisting = edge.toExistingId !== undefined;
    if (hasToKey === hasToExisting) {
      throw new FactoryWorkItemDagError(
        "invalid_edge",
        `plan.edges[${idx}] must specify exactly one of toKey or toExistingId.`,
      );
    }

    const fromId = hasFromKey
      ? resolveSymbolicKey(edge.fromKey!, `edges[${idx}].fromKey`)
      : (() => {
        if (!existingNodeIds.has(edge.fromExistingId!)) {
          throw new FactoryWorkItemDagError(
            "node_not_found",
            `Existing node '${edge.fromExistingId}' in edges[${idx}].fromExistingId was not found.`,
          );
        }
        return edge.fromExistingId!;
      })();

    const toId = hasToKey
      ? resolveSymbolicKey(edge.toKey!, `edges[${idx}].toKey`)
      : (() => {
        if (!existingNodeIds.has(edge.toExistingId!)) {
          throw new FactoryWorkItemDagError(
            "node_not_found",
            `Existing node '${edge.toExistingId}' in edges[${idx}].toExistingId was not found.`,
          );
        }
        return edge.toExistingId!;
      })();

    addPlanEdge({
      fromId,
      toId,
      kind: edge.kind,
      ...(edge.waitGate !== undefined ? { waitGate: edge.waitGate } : {}),
      ...(edge.failurePolicy !== undefined ? { failurePolicy: edge.failurePolicy } : {}),
      source: "plan",
    });
  }

  const resolvedEdges = [...edgeMap.values()];
  const cycle = detectDagCycle([...existingEdges, ...resolvedEdges]);
  if (cycle.hasCycle) {
    throw new FactoryWorkItemDagError(
      "cycle_detected",
      `Work-item plan contains a dependency cycle: ${(cycle.cyclePath ?? []).join(" -> ")}.`,
      { cyclePath: cycle.cyclePath },
    );
  }

  return {
    resolvedNodes,
    resolvedEdges,
    idBySymbolicKey,
  };
}

export function isEdgeWithinCyclicScc(
  edge: Pick<DagEdgeCore, "fromId" | "toId" | "kind">,
  cyclicComponentByNodeId: ReadonlyMap<string, number>,
): boolean {
  if (!isBlockingDagEdgeKind(edge.kind)) return false;
  const fromScc = cyclicComponentByNodeId.get(edge.fromId);
  if (fromScc === undefined) return false;
  return cyclicComponentByNodeId.get(edge.toId) === fromScc;
}

/**
 * Strictly O(V + E) Tarjan SCC cycle detector over incoming external tracker
 * edges so external tracker sync can isolate human-authored Linear/GitHub
 * cycles without violating the persisted DAG's strict acyclicity invariant.
 */
export function detectExternalTrackerCycles(
  edges: readonly DagEdgeCore[],
): {
  cycleGroups: string[][];
  cyclicNodeIds: Set<string>;
  cyclicComponentByNodeId: Map<string, number>;
} {
  const forward = buildEffectiveDependencyAdjacency(edges);
  const allNodes = new Set<string>();
  const selfLoops = new Set<string>();
  for (const edge of edges) {
    if (!isBlockingDagEdgeKind(edge.kind)) continue;
    allNodes.add(edge.fromId);
    allNodes.add(edge.toId);
    if (edge.fromId === edge.toId) {
      selfLoops.add(edge.fromId);
    }
  }

  let nextIndex = 0;
  let nextCyclicComponentId = 0;
  const indexById = new Map<string, number>();
  const lowlinkById = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycleGroups: string[][] = [];
  const cyclicNodeIds = new Set<string>();
  const cyclicComponentByNodeId = new Map<string, number>();

  function strongConnect(startId: string): void {
    // Iterative Tarjan SCC to stay stack-safe on large graphs.
    const callStack: Array<{ id: string; neighbors: string[]; idx: number }> = [
      { id: startId, neighbors: [...(forward.get(startId) ?? [])].sort(), idx: 0 },
    ];
    indexById.set(startId, nextIndex);
    lowlinkById.set(startId, nextIndex);
    nextIndex += 1;
    stack.push(startId);
    onStack.add(startId);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1]!;
      if (frame.idx < frame.neighbors.length) {
        const target = frame.neighbors[frame.idx]!;
        frame.idx += 1;
        const targetIndex = indexById.get(target);
        if (targetIndex === undefined) {
          indexById.set(target, nextIndex);
          lowlinkById.set(target, nextIndex);
          nextIndex += 1;
          stack.push(target);
          onStack.add(target);
          callStack.push({ id: target, neighbors: [...(forward.get(target) ?? [])].sort(), idx: 0 });
        } else if (onStack.has(target)) {
          if (targetIndex < lowlinkById.get(frame.id)!) {
            lowlinkById.set(frame.id, targetIndex);
          }
        }
        continue;
      }

      callStack.pop();
      if (callStack.length > 0) {
        const caller = callStack[callStack.length - 1]!;
        const childLow = lowlinkById.get(frame.id)!;
        if (childLow < lowlinkById.get(caller.id)!) {
          lowlinkById.set(caller.id, childLow);
        }
      }

      if (lowlinkById.get(frame.id) === indexById.get(frame.id)) {
        const component: string[] = [];
        while (stack.length > 0) {
          const member = stack.pop()!;
          onStack.delete(member);
          component.push(member);
          if (member === frame.id) break;
        }
        if (component.length > 1 || selfLoops.has(frame.id)) {
          const canonical = [...component].sort();
          const componentId = nextCyclicComponentId;
          nextCyclicComponentId += 1;
          cycleGroups.push([...canonical, canonical[0]!]);
          for (const member of canonical) {
            cyclicNodeIds.add(member);
            cyclicComponentByNodeId.set(member, componentId);
          }
        }
      }
    }
  }

  for (const id of [...allNodes].sort()) {
    if (!indexById.has(id)) {
      strongConnect(id);
    }
  }

  cycleGroups.sort((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""));
  return { cycleGroups, cyclicNodeIds, cyclicComponentByNodeId };
}
