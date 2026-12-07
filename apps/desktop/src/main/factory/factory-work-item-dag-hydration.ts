import {
  computeDagFixpoint,
  detectExternalTrackerCycles,
  type DagEdgeCore,
  type DagNodeCore,
  type FactoryWorkItemDagStore,
} from "@pwragent/owner-core/factory-work-item-dag";
import {
  createEmptyDeliveryLoopAttempts,
  type FactoryDeliveryLoopBlockingIssueRef,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopState,
} from "@pwragent/shared/factory-delivery-loop";
import {
  isBlockingDagEdgeKind,
  mapDeliveryLoopStateToDagStatus,
  type FactoryWorkItemDagEdgeInput,
  type FactoryWorkItemDagNode,
  type FactoryWorkItemDagNodeInput,
  type FactoryWorkItemDagStatus,
  type FactoryWorkItemDagSyncResult,
} from "@pwragent/shared/factory-work-item-dag";
import type { HydratedLinearIssue } from "./factory-delivery-loop-linear";
import type { HydratedLocalWorkItem } from "./factory-delivery-loop-github";
import type { HydratedGithubIssue, HydratedGithubIssueRef } from "./factory-work-item-dag-github";

export type DagHydrationNode = Omit<FactoryWorkItemDagNodeInput, "projectKey">;
export type DagHydrationEdge = Omit<FactoryWorkItemDagEdgeInput, "projectKey" | "source">;

function normalizeLinearPriority(priority?: number): number {
  switch (priority) {
    case 1:
      return 0; // Urgent
    case 2:
      return 1; // High
    case 3:
      return 2; // Medium
    case 4:
      return 3; // Low
    default:
      return 4; // None / unset
  }
}

export function mapGithubIssueStateToDagStatus(
  state: "open" | "closed",
  stateReason?: "COMPLETED" | "NOT_PLANNED" | "REOPENED",
): FactoryWorkItemDagStatus {
  if (state === "closed") {
    return stateReason === "NOT_PLANNED" ? "canceled" : "done";
  }
  return "open";
}

export function mapGithubIssueStateToDeliveryLoopState(
  state: "open" | "closed",
  stateReason?: "COMPLETED" | "NOT_PLANNED" | "REOPENED",
): FactoryDeliveryLoopState {
  if (state === "closed") {
    return stateReason === "NOT_PLANNED" ? "canceled" : "done";
  }
  return "todo";
}

export function buildLinearDagGraph(
  linearIssues: readonly HydratedLinearIssue[],
  persistedStateById?: ReadonlyMap<string, FactoryDeliveryLoopState>,
): { nodes: DagHydrationNode[]; edges: DagHydrationEdge[] } {
  const nodesById = new Map<string, DagHydrationNode>();
  const edges: DagHydrationEdge[] = [];

  for (const issue of linearIssues) {
    const effectiveState = persistedStateById?.get(issue.id) ?? issue.state;
    nodesById.set(issue.id, {
      id: issue.id,
      key: issue.key,
      title: issue.title,
      source: "linear",
      status: mapDeliveryLoopStateToDagStatus(effectiveState),
      priority: normalizeLinearPriority(issue.priority),
      ...(issue.url ? { externalUrl: issue.url } : {}),
    });
  }

  const ensureStubNode = (ref: FactoryDeliveryLoopBlockingIssueRef) => {
    if (nodesById.has(ref.id)) return;
    nodesById.set(ref.id, {
      id: ref.id,
      key: ref.key,
      title: ref.key,
      source: "linear",
      status: mapDeliveryLoopStateToDagStatus(ref.state),
      priority: 2,
    });
  };

  for (const issue of linearIssues) {
    for (const blocker of issue.blockedBy) {
      ensureStubNode(blocker);
      edges.push({
        fromId: blocker.id,
        toId: issue.id,
        kind: "blocks",
      });
    }
    for (const blockedTarget of issue.blocks ?? []) {
      ensureStubNode(blockedTarget);
      edges.push({
        fromId: issue.id,
        toId: blockedTarget.id,
        kind: "blocks",
      });
    }
    if (issue.parent) {
      ensureStubNode(issue.parent);
      edges.push({
        fromId: issue.parent.id,
        toId: issue.id,
        kind: "parent-child",
      });
    }
  }

  return {
    nodes: [...nodesById.values()],
    edges,
  };
}

export function buildGithubDagGraph(
  githubIssues: readonly HydratedGithubIssue[],
): { nodes: DagHydrationNode[]; edges: DagHydrationEdge[] } {
  const nodesById = new Map<string, DagHydrationNode>();
  const edges: DagHydrationEdge[] = [];

  for (const issue of githubIssues) {
    nodesById.set(issue.id, {
      id: issue.id,
      key: issue.key,
      title: issue.title,
      source: "github",
      status: mapGithubIssueStateToDagStatus(issue.state, issue.stateReason),
      priority: 2,
      externalUrl: issue.url,
    });
  }

  const ensureStubNode = (ref: HydratedGithubIssueRef) => {
    if (nodesById.has(ref.id)) return;
    nodesById.set(ref.id, {
      id: ref.id,
      key: ref.key,
      title: ref.title ?? ref.key,
      source: "github",
      status: mapGithubIssueStateToDagStatus(ref.state, ref.stateReason),
      priority: 2,
      ...(ref.url ? { externalUrl: ref.url } : {}),
    });
  };

  for (const issue of githubIssues) {
    for (const blocker of issue.blockedBy) {
      ensureStubNode(blocker);
      edges.push({
        fromId: blocker.id,
        toId: issue.id,
        kind: "blocks",
      });
    }
    if (issue.parent) {
      ensureStubNode(issue.parent);
      edges.push({
        fromId: issue.parent.id,
        toId: issue.id,
        kind: "parent-child",
      });
    }
    for (const subIssue of issue.subIssues) {
      ensureStubNode(subIssue);
      edges.push({
        fromId: issue.id,
        toId: subIssue.id,
        kind: "parent-child",
      });
    }
  }

  return {
    nodes: [...nodesById.values()],
    edges,
  };
}

export function buildLocalDagGraph(
  localItems: readonly (HydratedLocalWorkItem | FactoryDeliveryLoopIssueInput)[],
): { nodes: DagHydrationNode[]; edges: DagHydrationEdge[] } {
  const nodesById = new Map<string, DagHydrationNode>();
  const edges: DagHydrationEdge[] = [];

  for (const item of localItems) {
    nodesById.set(item.id, {
      id: item.id,
      key: item.key,
      title: item.title,
      source: item.source ?? "local_brief",
      status: mapDeliveryLoopStateToDagStatus(item.state),
      priority: 2,
    });
  }

  for (const item of localItems) {
    for (const blocker of item.blockedBy) {
      if (!nodesById.has(blocker.id)) {
        nodesById.set(blocker.id, {
          id: blocker.id,
          key: blocker.key,
          title: blocker.key,
          source: item.source ?? "local_brief",
          status: mapDeliveryLoopStateToDagStatus(blocker.state),
          priority: 2,
        });
      }
      edges.push({
        fromId: blocker.id,
        toId: item.id,
        kind: "blocks",
      });
    }
  }

  return {
    nodes: [...nodesById.values()],
    edges,
  };
}

export function convertGithubIssuesToDeliveryLoopItems(input: {
  githubIssues: readonly HydratedGithubIssue[];
  persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
  now: number;
}): FactoryDeliveryLoopIssueInput[] {
  const persistedById = new Map<string, FactoryDeliveryLoopIssueInput>();
  for (const issue of input.persistedIssues) {
    persistedById.set(issue.id, issue);
  }

  const items: FactoryDeliveryLoopIssueInput[] = [];
  for (const gh of input.githubIssues) {
    const prev = persistedById.get(gh.id);
    const state = mapGithubIssueStateToDeliveryLoopState(gh.state, gh.stateReason);
    const blockedBy: FactoryDeliveryLoopBlockingIssueRef[] = gh.blockedBy.map((ref) => ({
      id: ref.id,
      key: ref.key,
      state: mapGithubIssueStateToDeliveryLoopState(ref.state, ref.stateReason),
    }));
    items.push({
      ...(prev ?? {
        preflightStatus: "skipped" as const,
        attempts: createEmptyDeliveryLoopAttempts(),
      }),
      id: gh.id,
      key: gh.key,
      title: gh.title,
      ...(gh.body ? { description: gh.body } : {}),
      source: "github",
      state,
      labels: gh.labels,
      updatedAt: gh.updatedAt || prev?.updatedAt || input.now,
      blockedBy,
      ...(gh.parent ? { parentId: gh.parent.id, parentKey: gh.parent.key } : {}),
    });
  }
  return items;
}

export interface HydrateDeliveryLoopDagInput {
  projectKey: string;
  dagStore?: FactoryWorkItemDagStore;
  /** When false (e.g. dry-run tick), computes readiness purely in memory with zero SQLite commits. */
  persist: boolean;
  linearIssues?: readonly HydratedLinearIssue[];
  linearFullSync?: boolean;
  githubIssues?: readonly HydratedGithubIssue[];
  githubFullSync?: boolean;
  localWorkItems?: readonly HydratedLocalWorkItem[];
  mergedIssues: readonly FactoryDeliveryLoopIssueInput[];
  now: number;
}

export interface HydrateDeliveryLoopDagResult {
  issues: FactoryDeliveryLoopIssueInput[];
  readyFrontIds: string[];
  cycleWarnings: string[];
  syncResults: FactoryWorkItemDagSyncResult[];
}

function sameStringArray(a?: readonly string[], b?: readonly string[]): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/**
 * Projects precomputed DAG readiness onto `FactoryDeliveryLoopIssueInput[]` in
 * strictly O(V + E) time (no quadratic graph scans), preserving object identity
 * when fields are unchanged.
 */
export function projectDagReadinessOntoIssues(input: {
  issues: readonly FactoryDeliveryLoopIssueInput[];
  nodes: readonly Pick<
    FactoryWorkItemDagNode,
    "id" | "key" | "status" | "isBlocked" | "blockedReason" | "blockerIds" | "claimedBy"
  >[];
  edges: readonly Pick<DagEdgeCore, "fromId" | "toId" | "kind">[];
  cyclicNodeIds?: ReadonlySet<string>;
}): { issues: FactoryDeliveryLoopIssueInput[]; readyFrontIds: string[] } {
  const nodeById = new Map<string, (typeof input.nodes)[number]>();
  const keyById = new Map<string, string>();
  for (const node of input.nodes) {
    nodeById.set(node.id, node);
    keyById.set(node.id, node.key);
  }
  const parentIdByChild = new Map<string, string>();
  for (const edge of input.edges) {
    if (edge.kind === "parent-child" && !parentIdByChild.has(edge.toId)) {
      parentIdByChild.set(edge.toId, edge.fromId);
    }
  }

  const readyFrontIds: string[] = [];
  const projected = input.issues.map((issue) => {
    const node = nodeById.get(issue.id);
    if (!node) return issue;
    const inExternalCycle = Boolean(input.cyclicNodeIds?.has(issue.id));
    const dagBlocked = node.isBlocked || inExternalCycle;
    const dagBlockedReason = inExternalCycle && !node.blockedReason
      ? "External tracker blocking cycle detected"
      : node.blockedReason;
    const dagBlockerKeys = node.blockerIds.map((id) => keyById.get(id) ?? id);
    const parentId = parentIdByChild.get(issue.id) ?? issue.parentId;
    const parentKey = parentId ? (keyById.get(parentId) ?? issue.parentKey ?? parentId) : issue.parentKey;
    const claimedBy = node.claimedBy;

    if (node.status === "open" && !dagBlocked && !claimedBy) {
      readyFrontIds.push(issue.id);
    }

    const unchanged = issue.dagBlocked === dagBlocked
      && issue.dagBlockedReason === dagBlockedReason
      && sameStringArray(issue.dagBlockerKeys, dagBlockerKeys)
      && issue.parentId === parentId
      && issue.parentKey === parentKey
      && issue.claimedBy === claimedBy;
    if (unchanged) {
      return issue;
    }

    const {
      dagBlocked: _prevBlocked,
      dagBlockedReason: _prevReason,
      dagBlockerKeys: _prevBlockerKeys,
      parentId: _prevParentId,
      parentKey: _prevParentKey,
      claimedBy: _prevClaimedBy,
      ...rest
    } = issue;

    return {
      ...rest,
      dagBlocked,
      ...(dagBlockedReason ? { dagBlockedReason } : {}),
      ...(dagBlockerKeys.length > 0 ? { dagBlockerKeys } : {}),
      ...(parentId ? { parentId } : {}),
      ...(parentKey ? { parentKey } : {}),
      ...(claimedBy ? { claimedBy } : {}),
    };
  });

  return { issues: projected, readyFrontIds };
}

/**
 * Hydrates Linear (`blockedBy`, `blocks`, `parent`), GitHub (`blockedBy`,
 * `parent`, `subIssues`), and local work items into the persisted work-item DAG
 * (in live mode) or computes an in-memory fixpoint projection (in dry-run mode,
 * performing zero SQLite commits).
 */
export function hydrateDeliveryLoopGraphToDag(
  input: HydrateDeliveryLoopDagInput,
): HydrateDeliveryLoopDagResult {
  const mergedStateById = new Map<string, FactoryDeliveryLoopState>();
  for (const issue of input.mergedIssues) {
    mergedStateById.set(issue.id, issue.state);
  }

  const linearGraph = input.linearIssues && input.linearIssues.length > 0
    ? buildLinearDagGraph(input.linearIssues, mergedStateById)
    : undefined;
  const githubGraph = input.githubIssues && input.githubIssues.length > 0
    ? buildGithubDagGraph(input.githubIssues)
    : undefined;
  const localItemsForDag = input.localWorkItems && input.localWorkItems.length > 0
    ? input.localWorkItems
    : input.mergedIssues.filter((issue) => issue.source === "local_todo" || issue.source === "local_brief");
  const localGraph = localItemsForDag.length > 0
    ? buildLocalDagGraph(localItemsForDag)
    : undefined;

  const syncResults: FactoryWorkItemDagSyncResult[] = [];
  const cycleWarnings: string[] = [];
  const externalCyclicNodeIds = new Set<string>();

  if (input.persist && input.dagStore) {
    if (linearGraph) {
      const res = input.dagStore.syncTrackerGraph({
        projectKey: input.projectKey,
        edgeSource: "linear",
        nodes: linearGraph.nodes,
        edges: linearGraph.edges,
        pruneMissingEdgesForSource: input.linearFullSync === true,
        now: input.now,
      });
      syncResults.push(res);
      for (const group of res.externalCycleGroups) {
        cycleWarnings.push(`Linear blocking cycle excluded from DAG: ${group.join(" -> ")}.`);
        for (const id of group) externalCyclicNodeIds.add(id);
      }
    }
    if (githubGraph) {
      const res = input.dagStore.syncTrackerGraph({
        projectKey: input.projectKey,
        edgeSource: "github",
        nodes: githubGraph.nodes,
        edges: githubGraph.edges,
        pruneMissingEdgesForSource: input.githubFullSync === true,
        now: input.now,
      });
      syncResults.push(res);
      for (const group of res.externalCycleGroups) {
        cycleWarnings.push(`GitHub blocking cycle excluded from DAG: ${group.join(" -> ")}.`);
        for (const id of group) externalCyclicNodeIds.add(id);
      }
    }
    if (localGraph) {
      const res = input.dagStore.syncTrackerGraph({
        projectKey: input.projectKey,
        edgeSource: "local",
        nodes: localGraph.nodes,
        edges: localGraph.edges,
        pruneMissingEdgesForSource: false,
        now: input.now,
      });
      syncResults.push(res);
      for (const group of res.externalCycleGroups) {
        cycleWarnings.push(`Local blocking cycle excluded from DAG: ${group.join(" -> ")}.`);
        for (const id of group) externalCyclicNodeIds.add(id);
      }
    }

    const snapshot = input.dagStore.getSnapshot(input.projectKey);
    const projected = projectDagReadinessOntoIssues({
      issues: input.mergedIssues,
      nodes: snapshot.nodes,
      edges: snapshot.edges,
      cyclicNodeIds: externalCyclicNodeIds,
    });
    return {
      issues: projected.issues,
      readyFrontIds: snapshot.readyFrontIds,
      cycleWarnings,
      syncResults,
    };
  }

  // Pure in-memory read projection (dry-run or no store): zero SQLite writes!
  const existingSnapshot = input.dagStore?.getSnapshot(input.projectKey);
  const nodeById = new Map<string, DagNodeCore & { claimedBy?: string }>();
  for (const node of existingSnapshot?.nodes ?? []) {
    nodeById.set(node.id, {
      id: node.id,
      key: node.key,
      status: node.status,
      failurePolicy: node.failurePolicy,
      isBlocked: node.isBlocked,
      ...(node.blockedReason ? { blockedReason: node.blockedReason } : {}),
      blockerIds: [...node.blockerIds],
      ...(node.claimedBy ? { claimedBy: node.claimedBy } : {}),
    });
  }

  const mergeInMemoryNodes = (nodes?: readonly DagHydrationNode[]) => {
    for (const node of nodes ?? []) {
      const prev = nodeById.get(node.id);
      nodeById.set(node.id, {
        id: node.id,
        key: node.key,
        status: node.status ?? prev?.status ?? "open",
        failurePolicy: node.failurePolicy ?? prev?.failurePolicy ?? "hold",
        isBlocked: prev?.isBlocked ?? false,
        ...(prev?.blockedReason ? { blockedReason: prev.blockedReason } : {}),
        blockerIds: prev?.blockerIds ?? [],
        ...(prev?.claimedBy ? { claimedBy: prev.claimedBy } : {}),
      });
    }
  };
  mergeInMemoryNodes(linearGraph?.nodes);
  mergeInMemoryNodes(githubGraph?.nodes);
  mergeInMemoryNodes(localGraph?.nodes);

  const edgeByKey = new Map<string, DagEdgeCore>();
  for (const edge of existingSnapshot?.edges ?? []) {
    edgeByKey.set(`${edge.fromId}\0${edge.toId}\0${edge.kind}`, edge);
  }
  for (const edge of [
    ...(linearGraph?.edges ?? []),
    ...(githubGraph?.edges ?? []),
    ...(localGraph?.edges ?? []),
  ]) {
    edgeByKey.set(`${edge.fromId}\0${edge.toId}\0${edge.kind}`, edge);
  }

  const allEdges = [...edgeByKey.values()];
  const { cycleGroups, cyclicNodeIds } = detectExternalTrackerCycles(allEdges);
  for (const group of cycleGroups) {
    cycleWarnings.push(`Tracker blocking cycle detected: ${group.join(" -> ")}.`);
    for (const id of group) externalCyclicNodeIds.add(id);
  }
  const acyclicEdges = allEdges.filter(
    (edge) => !(isBlockingDagEdgeKind(edge.kind) && cyclicNodeIds.has(edge.fromId) && cyclicNodeIds.has(edge.toId)),
  );
  const updates = computeDagFixpoint([...nodeById.values()], acyclicEdges);
  const projectedNodes = [...nodeById.values()].map((node) => {
    const u = updates.get(node.id);
    if (!u) return node;
    return {
      ...node,
      status: u.nextStatus,
      isBlocked: u.nextIsBlocked,
      ...(u.nextBlockedReason ? { blockedReason: u.nextBlockedReason } : { blockedReason: undefined }),
      blockerIds: u.nextBlockerIds,
    };
  });

  const projected = projectDagReadinessOntoIssues({
    issues: input.mergedIssues,
    nodes: projectedNodes,
    edges: acyclicEdges,
    cyclicNodeIds: externalCyclicNodeIds,
  });

  return {
    issues: projected.issues,
    readyFrontIds: projected.readyFrontIds,
    cycleWarnings,
    syncResults,
  };
}

/**
 * Syncs mutated delivery-loop issues back to the persisted DAG store so
 * closing/merging a prerequisite immediately updates `is_blocked` fixpoint and
 * fires event-driven unblocking for downstream work items.
 */
export function syncMutatedDeliveryLoopIssuesToDag(input: {
  projectKey: string;
  dagStore: FactoryWorkItemDagStore;
  issues: readonly FactoryDeliveryLoopIssueInput[];
  now: number;
}): void {
  if (input.issues.length === 0) return;
  const nodes: DagHydrationNode[] = [];
  const edges: DagHydrationEdge[] = [];
  for (const issue of input.issues) {
    nodes.push({
      id: issue.id,
      key: issue.key,
      title: issue.title,
      source: issue.source ?? "linear",
      status: mapDeliveryLoopStateToDagStatus(issue.state),
      priority: 2,
    });
    for (const blocker of issue.blockedBy) {
      edges.push({
        fromId: blocker.id,
        toId: issue.id,
        kind: "blocks",
      });
    }
    if (issue.parentId) {
      edges.push({
        fromId: issue.parentId,
        toId: issue.id,
        kind: "parent-child",
      });
    }
  }
  input.dagStore.syncTrackerGraph({
    projectKey: input.projectKey,
    edgeSource: "local",
    nodes,
    edges,
    pruneMissingEdgesForSource: false,
    now: input.now,
  });
}
