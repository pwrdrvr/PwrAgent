import type { FactoryTrackerWorkItem } from "@pwragent/owner-core/factory-tracker";
import {
  computeDagFixpoint,
  detectCycleReachableFromSeeds,
  detectExternalTrackerCycles,
  isEdgeWithinCyclicScc,
  wouldEdgeCreateCycle,
  type DagEdgeCore,
  type DagGraphAccessor,
  type DagNodeCore,
  type FactoryWorkItemDagStore,
} from "@pwragent/owner-core/factory-work-item-dag";
import type {
  FactoryDeliveryLoopBlockingIssueRef,
  FactoryDeliveryLoopIssueInput,
  FactoryDeliveryLoopIssueSource,
  FactoryDeliveryLoopState,
} from "@pwragent/shared/factory-delivery-loop";
import {
  mapDeliveryLoopStateToDagStatus,
  type FactoryWorkItemDagEdgeInput,
  type FactoryWorkItemDagEdgeSource,
  type FactoryWorkItemDagNode,
  type FactoryWorkItemDagNodeInput,
  type FactoryWorkItemDagStatus,
  type FactoryWorkItemDagSyncResult,
} from "@pwragent/shared/factory-work-item-dag";
import type { HydratedLinearIssue } from "./factory-delivery-loop-linear";
import type { HydratedGithubWorkItem, HydratedLocalWorkItem } from "./factory-delivery-loop-github";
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
      stubOnly: true,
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
  persistedStateById?: ReadonlyMap<string, FactoryDeliveryLoopState>,
): { nodes: DagHydrationNode[]; edges: DagHydrationEdge[] } {
  const nodesById = new Map<string, DagHydrationNode>();
  const edges: DagHydrationEdge[] = [];

  for (const issue of githubIssues) {
    const persistedState = persistedStateById?.get(issue.id);
    const status = persistedState !== undefined
      ? mapDeliveryLoopStateToDagStatus(persistedState)
      : mapGithubIssueStateToDagStatus(issue.state, issue.stateReason);
    nodesById.set(issue.id, {
      id: issue.id,
      key: issue.key,
      title: issue.title,
      source: "github",
      status,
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
      stubOnly: true,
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
          stubOnly: true,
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

/**
 * Builds normalized DAG nodes and edges from unified `FactoryTrackerWorkItem[]`
 * for any tracker source (local, GitHub Issues / red-main, or Linear).
 */
export function buildTrackerDagGraph(
  items: readonly FactoryTrackerWorkItem[],
  persistedStateById?: ReadonlyMap<string, FactoryDeliveryLoopState>,
): { nodes: DagHydrationNode[]; edges: DagHydrationEdge[] } {
  const nodesById = new Map<string, DagHydrationNode>();
  const edges: DagHydrationEdge[] = [];

  for (const item of items) {
    const effectiveState = persistedStateById?.get(item.id) ?? item.state;
    nodesById.set(item.id, {
      id: item.id,
      key: item.key,
      title: item.title,
      source: item.source,
      status: mapDeliveryLoopStateToDagStatus(effectiveState),
      priority: typeof item.priority === "number" && Number.isInteger(item.priority)
        ? Math.max(0, Math.min(4, item.priority))
        : 2,
      ...(item.url ? { externalUrl: item.url } : {}),
    });
  }

  const ensureStubNode = (
    ref: { id: string; key: string; state: FactoryDeliveryLoopState; title?: string; url?: string },
    source: FactoryDeliveryLoopIssueSource,
  ) => {
    if (nodesById.has(ref.id)) return;
    nodesById.set(ref.id, {
      id: ref.id,
      key: ref.key,
      title: ref.title ?? ref.key,
      source,
      status: mapDeliveryLoopStateToDagStatus(ref.state),
      priority: 2,
      ...(ref.url ? { externalUrl: ref.url } : {}),
      stubOnly: true,
    });
  };

  for (const item of items) {
    for (const blocker of item.blockedBy) {
      ensureStubNode(blocker, item.source);
      edges.push({
        fromId: blocker.id,
        toId: item.id,
        kind: "blocks",
      });
    }
    for (const blockedTarget of item.blocks ?? []) {
      ensureStubNode(blockedTarget, item.source);
      edges.push({
        fromId: item.id,
        toId: blockedTarget.id,
        kind: "blocks",
      });
    }
    if (item.parent) {
      ensureStubNode(item.parent, item.source);
      edges.push({
        fromId: item.parent.id,
        toId: item.id,
        kind: "parent-child",
      });
    }
    for (const subIssue of item.subIssues ?? []) {
      ensureStubNode(subIssue, item.source);
      edges.push({
        fromId: item.id,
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

export function convertGithubIssuesToWorkItems(
  githubIssues: readonly HydratedGithubIssue[],
): HydratedGithubWorkItem[] {
  return githubIssues.map((gh) => ({
    id: gh.id,
    key: gh.key,
    title: gh.title,
    ...(gh.body ? { description: gh.body } : {}),
    kind: "issue",
    externalUrl: gh.url,
    state: mapGithubIssueStateToDeliveryLoopState(gh.state, gh.stateReason),
    forceStateOverride: gh.state === "closed",
    labels: gh.labels,
    updatedAt: gh.updatedAt,
    ...(gh.authorLogin ? { authorLogin: gh.authorLogin } : {}),
    authorAssociation: gh.authorAssociation,
    blockedBy: gh.blockedBy.map((ref) => ({
      id: ref.id,
      key: ref.key,
      state: mapGithubIssueStateToDeliveryLoopState(ref.state, ref.stateReason),
    })),
    ...(gh.parent ? { parentId: gh.parent.id, parentKey: gh.parent.key } : {}),
  }));
}

export interface HydrateDeliveryLoopDagInput {
  projectKey: string;
  dagStore?: FactoryWorkItemDagStore;
  /** When false (e.g. dry-run tick), computes readiness purely in memory with zero SQLite commits. */
  persist: boolean;
  linearIssues?: readonly HydratedLinearIssue[];
  linearTrackerItems?: readonly FactoryTrackerWorkItem[];
  linearFullSync?: boolean;
  githubIssues?: readonly HydratedGithubIssue[];
  githubTrackerItems?: readonly FactoryTrackerWorkItem[];
  githubFullSync?: boolean;
  /** Jira issues read through Atlassian Rovo MCP; edges sync as their own source. */
  atlassianTrackerItems?: readonly FactoryTrackerWorkItem[];
  atlassianFullSync?: boolean;
  localWorkItems?: readonly HydratedLocalWorkItem[];
  localTrackerItems?: readonly FactoryTrackerWorkItem[];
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
    "id" | "key" | "status" | "isBlocked" | "blockedReason" | "blockerIds" | "claimedBy" | "claimLeaseUntil"
  >[];
  edges: readonly Pick<DagEdgeCore, "fromId" | "toId" | "kind">[];
  cyclicNodeIds?: ReadonlySet<string>;
  now?: number;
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
    const leaseExpired = Boolean(
      node.claimedBy
      && node.claimLeaseUntil !== undefined
      && input.now !== undefined
      && node.claimLeaseUntil <= input.now,
    );
    const claimedBy = leaseExpired ? undefined : node.claimedBy;

    const ready = !dagBlocked
      && (
        (node.status === "open" && !claimedBy)
        || ((node.status === "open" || node.status === "in_progress") && leaseExpired)
      );
    if (ready) {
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
 * `parent`, `subIssues`), Jira (issue links, parent), and local work items into the persisted work-item DAG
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

  const linearGraph = input.linearTrackerItems && input.linearTrackerItems.length > 0
    ? buildTrackerDagGraph(input.linearTrackerItems, mergedStateById)
    : input.linearIssues && input.linearIssues.length > 0
      ? buildLinearDagGraph(input.linearIssues, mergedStateById)
      : undefined;
  const githubGraph = input.githubTrackerItems && input.githubTrackerItems.length > 0
    ? buildTrackerDagGraph(input.githubTrackerItems, mergedStateById)
    : input.githubIssues && input.githubIssues.length > 0
      ? buildGithubDagGraph(input.githubIssues, mergedStateById)
      : undefined;
  const atlassianGraph = input.atlassianTrackerItems && input.atlassianTrackerItems.length > 0
    ? buildTrackerDagGraph(input.atlassianTrackerItems, mergedStateById)
    : undefined;
  const localItemsForDag = input.localWorkItems && input.localWorkItems.length > 0
    ? input.localWorkItems
    : input.mergedIssues.filter((issue) => issue.source === "local_todo" || issue.source === "local_brief");
  const localGraph = input.localTrackerItems && input.localTrackerItems.length > 0
    ? buildTrackerDagGraph(input.localTrackerItems, mergedStateById)
    : localItemsForDag.length > 0
      ? buildLocalDagGraph(localItemsForDag)
      : undefined;

  const syncResults: FactoryWorkItemDagSyncResult[] = [];
  const cycleWarnings: string[] = [];

  if (input.persist && input.dagStore) {
    let linearRes: FactoryWorkItemDagSyncResult | undefined;
    if (linearGraph) {
      linearRes = input.dagStore.syncTrackerGraph({
        projectKey: input.projectKey,
        edgeSource: "linear",
        nodes: linearGraph.nodes,
        edges: linearGraph.edges,
        pruneMissingEdgesForSource: input.linearFullSync === true,
        now: input.now,
      });
    }
    let githubRes: FactoryWorkItemDagSyncResult | undefined;
    if (githubGraph) {
      githubRes = input.dagStore.syncTrackerGraph({
        projectKey: input.projectKey,
        edgeSource: "github",
        nodes: githubGraph.nodes,
        edges: githubGraph.edges,
        pruneMissingEdgesForSource: input.githubFullSync === true,
        now: input.now,
      });
    }
    // If a cross-tracker dependency reversed in one tick (Linear added A -> B
    // while GitHub pruned stale B -> A), re-sync Linear once now that GitHub's
    // stale edge has been pruned so convergence is order-independent.
    if (
      linearGraph
      && linearRes
      && linearRes.rejectedCyclicEdges.length > 0
      && githubRes
      && githubRes.removedEdgeCount > 0
    ) {
      linearRes = input.dagStore.syncTrackerGraph({
        projectKey: input.projectKey,
        edgeSource: "linear",
        nodes: linearGraph.nodes,
        edges: linearGraph.edges,
        pruneMissingEdgesForSource: input.linearFullSync === true,
        now: input.now,
      });
    }
    if (linearRes) {
      syncResults.push(linearRes);
      for (const group of linearRes.externalCycleGroups) {
        cycleWarnings.push(`Linear blocking cycle excluded from DAG: ${group.join(" -> ")}.`);
      }
    }
    if (githubRes) {
      syncResults.push(githubRes);
      for (const group of githubRes.externalCycleGroups) {
        cycleWarnings.push(`GitHub blocking cycle excluded from DAG: ${group.join(" -> ")}.`);
      }
    }
    if (atlassianGraph) {
      const res = input.dagStore.syncTrackerGraph({
        projectKey: input.projectKey,
        edgeSource: "atlassian",
        nodes: atlassianGraph.nodes,
        edges: atlassianGraph.edges,
        pruneMissingEdgesForSource: input.atlassianFullSync === true,
        now: input.now,
      });
      syncResults.push(res);
      for (const group of res.externalCycleGroups) {
        cycleWarnings.push(`Jira blocking cycle excluded from DAG: ${group.join(" -> ")}.`);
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
      }
    }

    const snapshot = input.dagStore.getSnapshot(input.projectKey, { now: input.now });
    const projected = projectDagReadinessOntoIssues({
      issues: input.mergedIssues,
      nodes: snapshot.nodes,
      edges: snapshot.edges,
      now: input.now,
    });
    return {
      issues: projected.issues,
      readyFrontIds: snapshot.readyFrontIds,
      cycleWarnings,
      syncResults,
    };
  }

  // Pure in-memory read projection (dry-run or no store): zero SQLite writes!
  // Mirrors syncTrackerGraph semantics per source (linear -> github -> atlassian -> local)
  // so dry-run and persist modes have exact parity on stubs, pruning, claims,
  // edge ownership, and cross-source external cycles.
  const existingSnapshot = input.dagStore?.getSnapshot(input.projectKey, { now: input.now });
  type InMemoryProjectedNode = DagNodeCore & {
    title: string;
    source: FactoryDeliveryLoopIssueSource;
    externalUrl?: string;
    priority: number;
    createdAt: number;
    claimedBy?: string;
    claimLeaseUntil?: number;
    externalCycleBlockersBySource: Record<string, string[]>;
  };
  type InMemoryEdge = DagEdgeCore & { source: FactoryWorkItemDagEdgeSource };

  const nodeById = new Map<string, InMemoryProjectedNode>();
  for (const node of existingSnapshot?.nodes ?? []) {
    const cycleMap: Record<string, string[]> = {};
    for (const [src, peers] of Object.entries(node.externalCycleBlockersBySource ?? {})) {
      if (peers.length > 0) {
        cycleMap[src] = [...peers];
      }
    }
    nodeById.set(node.id, {
      id: node.id,
      key: node.key,
      title: node.title,
      source: node.source,
      ...(node.externalUrl ? { externalUrl: node.externalUrl } : {}),
      status: node.status,
      failurePolicy: node.failurePolicy,
      isBlocked: node.isBlocked,
      ...(node.blockedReason ? { blockedReason: node.blockedReason } : {}),
      blockerIds: [...node.blockerIds],
      priority: node.priority,
      createdAt: node.createdAt,
      ...(node.claimedBy ? { claimedBy: node.claimedBy } : {}),
      ...(node.claimLeaseUntil !== undefined ? { claimLeaseUntil: node.claimLeaseUntil } : {}),
      externalCycleBlockersBySource: cycleMap,
    });
  }

  const edgeByKey = new Map<string, InMemoryEdge>();
  for (const edge of existingSnapshot?.edges ?? []) {
    edgeByKey.set(`${edge.fromId}\0${edge.toId}\0${edge.kind}`, {
      fromId: edge.fromId,
      toId: edge.toId,
      kind: edge.kind,
      ...(edge.waitGate ? { waitGate: edge.waitGate } : {}),
      ...(edge.failurePolicy ? { failurePolicy: edge.failurePolicy } : {}),
      source: edge.source,
    });
  }

  const buildInMemoryAccessor = (edges: Iterable<DagEdgeCore>): DagGraphAccessor => {
    const outByFrom = new Map<string, DagEdgeCore[]>();
    const inByTo = new Map<string, DagEdgeCore[]>();
    for (const edge of edges) {
      let out = outByFrom.get(edge.fromId);
      if (!out) {
        out = [];
        outByFrom.set(edge.fromId, out);
      }
      out.push(edge);
      let inc = inByTo.get(edge.toId);
      if (!inc) {
        inc = [];
        inByTo.set(edge.toId, inc);
      }
      inc.push(edge);
    }
    return {
      getNode: (id) => nodeById.get(id),
      getOutgoingEdges: (fromId) => outByFrom.get(fromId) ?? [],
      getIncomingEdges: (toId) => inByTo.get(toId) ?? [],
    };
  };

  const applyInMemorySourceSync = (
    edgeSource: FactoryWorkItemDagEdgeSource,
    graph: { nodes: DagHydrationNode[]; edges: DagHydrationEdge[] },
    pruneMissingEdgesForSource: boolean,
  ): { rejectedCount: number; removedCount: number; cycleWarnings: string[] } => {
    const localWarnings: string[] = [];
    let rejectedCount = 0;
    let removedCount = 0;
    const syncedNodeIds = new Set<string>();
    for (const node of graph.nodes) {
      syncedNodeIds.add(node.id);
      const prev = nodeById.get(node.id);
      if (node.stubOnly && prev) {
        const isSameSourceStub = prev.source === node.source
          && prev.title === prev.key
          && !prev.externalUrl;
        const stubStatus = node.status ?? "open";
        const isStubTerminal = stubStatus === "done" || stubStatus === "failed" || stubStatus === "canceled";
        if (isSameSourceStub && (!prev.claimedBy || isStubTerminal)) {
          nodeById.set(node.id, {
            ...prev,
            status: stubStatus,
            ...(isStubTerminal ? { claimedBy: undefined, claimLeaseUntil: undefined } : {}),
          });
        }
        continue;
      }
      const nextStatus = node.status ?? prev?.status ?? "open";
      const clearClaim = nextStatus === "open"
        || nextStatus === "backlog"
        || nextStatus === "done"
        || nextStatus === "failed"
        || nextStatus === "canceled";
      nodeById.set(node.id, {
        id: node.id,
        key: node.key,
        title: node.title,
        source: node.source ?? prev?.source ?? "local_brief",
        ...(node.externalUrl ? { externalUrl: node.externalUrl } : {}),
        status: nextStatus,
        failurePolicy: node.failurePolicy ?? prev?.failurePolicy ?? "hold",
        isBlocked: prev?.isBlocked ?? false,
        ...(prev?.blockedReason ? { blockedReason: prev.blockedReason } : {}),
        blockerIds: prev?.blockerIds ?? [],
        priority: typeof node.priority === "number" && Number.isInteger(node.priority)
          ? node.priority
          : (prev?.priority ?? 2),
        createdAt: prev?.createdAt ?? input.now,
        ...(!clearClaim && prev?.claimedBy ? { claimedBy: prev.claimedBy } : {}),
        ...(!clearClaim && prev?.claimLeaseUntil !== undefined ? { claimLeaseUntil: prev.claimLeaseUntil } : {}),
        externalCycleBlockersBySource: prev?.externalCycleBlockersBySource ?? {},
      });
    }

    const cyclePeersByNodeId = new Map<string, Set<string>>();
    const extraPeersToCheck = new Set<string>();
    const recordCyclePeer = (nodeId: string, peerId: string) => {
      let peers = cyclePeersByNodeId.get(nodeId);
      if (!peers) {
        peers = new Set<string>();
        cyclePeersByNodeId.set(nodeId, peers);
      }
      peers.add(peerId);
      if (!syncedNodeIds.has(nodeId)) {
        extraPeersToCheck.add(nodeId);
      }
    };

    const validIncomingEdges: DagHydrationEdge[] = [];
    for (const edge of graph.edges) {
      if (edge.fromId === edge.toId) {
        if (nodeById.has(edge.fromId)) {
          rejectedCount += 1;
          localWarnings.push(`Tracker blocking cycle detected: ${edge.fromId} -> ${edge.fromId}.`);
          recordCyclePeer(edge.fromId, edge.fromId);
        }
        continue;
      }
      if (!nodeById.has(edge.fromId) || !nodeById.has(edge.toId)) {
        continue;
      }
      validIncomingEdges.push(edge);
    }

    const { cycleGroups, cyclicComponentByNodeId } = detectExternalTrackerCycles(validIncomingEdges);
    for (const group of cycleGroups) {
      localWarnings.push(`Tracker blocking cycle detected: ${group.join(" -> ")}.`);
    }

    const edgesEligible: DagHydrationEdge[] = [];
    for (const edge of validIncomingEdges) {
      if (isEdgeWithinCyclicScc(edge, cyclicComponentByNodeId)) {
        rejectedCount += 1;
        recordCyclePeer(edge.fromId, edge.toId);
        recordCyclePeer(edge.toId, edge.fromId);
        continue;
      }
      edgesEligible.push(edge);
    }

    const incomingKeys = new Set(edgesEligible.map((e) => `${e.fromId}\0${e.toId}\0${e.kind}`));
    if (pruneMissingEdgesForSource) {
      for (const [key, existingEdge] of edgeByKey) {
        if (existingEdge.source === edgeSource && !incomingKeys.has(key)) {
          edgeByKey.delete(key);
          removedCount += 1;
        }
      }
    }

    const newEdgesToCheck: DagHydrationEdge[] = [];
    for (const edge of edgesEligible) {
      const key = `${edge.fromId}\0${edge.toId}\0${edge.kind}`;
      const existingEdge = edgeByKey.get(key);
      if (existingEdge) {
        if (existingEdge.source !== edgeSource) {
          continue;
        }
        edgeByKey.set(key, { ...edge, source: edgeSource });
        continue;
      }
      newEdgesToCheck.push(edge);
    }

    if (newEdgesToCheck.length > 0) {
      // O(V + E) fast-path: verify the whole batch in one linear DFS;
      // fall back to per-edge isolation only when a cross-source cycle exists.
      const candidateEdges = [
        ...edgeByKey.values(),
        ...newEdgesToCheck.map((e) => ({ ...e, source: edgeSource })),
      ];
      const batchAccessor = buildInMemoryAccessor(candidateEdges);
      const batchSeeds = new Set<string>();
      for (const edge of newEdgesToCheck) {
        batchSeeds.add(edge.fromId);
        batchSeeds.add(edge.toId);
      }
      const batchCycle = detectCycleReachableFromSeeds([...batchSeeds], batchAccessor);
      if (!batchCycle.hasCycle) {
        for (const edge of newEdgesToCheck) {
          edgeByKey.set(`${edge.fromId}\0${edge.toId}\0${edge.kind}`, { ...edge, source: edgeSource });
        }
      } else {
        // Maintain an incremental adjacency index instead of rebuilding over
        // edgeByKey on every edge (avoids O(E^2) fallback on large batches).
        const outByFrom = new Map<string, DagEdgeCore[]>();
        const inByTo = new Map<string, DagEdgeCore[]>();
        const addToIndex = (edge: DagEdgeCore) => {
          let out = outByFrom.get(edge.fromId);
          if (!out) {
            out = [];
            outByFrom.set(edge.fromId, out);
          }
          out.push(edge);
          let inc = inByTo.get(edge.toId);
          if (!inc) {
            inc = [];
            inByTo.set(edge.toId, inc);
          }
          inc.push(edge);
        };
        for (const existingEdge of edgeByKey.values()) {
          addToIndex(existingEdge);
        }
        const incrementalAccessor: DagGraphAccessor = {
          getNode: (id) => nodeById.get(id),
          getOutgoingEdges: (fromId) => outByFrom.get(fromId) ?? [],
          getIncomingEdges: (toId) => inByTo.get(toId) ?? [],
        };
        for (const edge of newEdgesToCheck) {
          const cycle = wouldEdgeCreateCycle(edge, incrementalAccessor);
          if (cycle.hasCycle) {
            rejectedCount += 1;
            if (cycle.cyclePath) {
              localWarnings.push(`Tracker blocking cycle detected: ${cycle.cyclePath.join(" -> ")}.`);
            }
            recordCyclePeer(edge.fromId, edge.toId);
            recordCyclePeer(edge.toId, edge.fromId);
            continue;
          }
          const acceptedEdge: InMemoryEdge = { ...edge, source: edgeSource };
          edgeByKey.set(`${edge.fromId}\0${edge.toId}\0${edge.kind}`, acceptedEdge);
          addToIndex(acceptedEdge);
        }
      }
    }

    for (const nodeId of syncedNodeIds) {
      const node = nodeById.get(nodeId);
      if (!node) continue;
      for (const prevPeerId of node.externalCycleBlockersBySource[edgeSource] ?? []) {
        if (!syncedNodeIds.has(prevPeerId)) {
          extraPeersToCheck.add(prevPeerId);
        }
      }
      const nextPeers = cyclePeersByNodeId.get(nodeId);
      if (nextPeers && nextPeers.size > 0) {
        node.externalCycleBlockersBySource[edgeSource] = [...nextPeers].sort();
      } else {
        delete node.externalCycleBlockersBySource[edgeSource];
      }
    }

    const peerIdsToReconcile = new Set<string>(extraPeersToCheck);
    if (pruneMissingEdgesForSource) {
      for (const [nodeId, node] of nodeById) {
        if (!syncedNodeIds.has(nodeId) && node.externalCycleBlockersBySource[edgeSource]) {
          peerIdsToReconcile.add(nodeId);
        }
      }
    }
    for (const peerId of peerIdsToReconcile) {
      const node = nodeById.get(peerId);
      if (!node) continue;
      const nextPeers = cyclePeersByNodeId.get(peerId);
      if (nextPeers && nextPeers.size > 0) {
        node.externalCycleBlockersBySource[edgeSource] = [...nextPeers].sort();
      } else {
        delete node.externalCycleBlockersBySource[edgeSource];
      }
    }

    return {
      rejectedCount,
      removedCount,
      cycleWarnings: localWarnings,
    };
  };

  let linearDryRes = linearGraph
    ? applyInMemorySourceSync("linear", linearGraph, input.linearFullSync === true)
    : undefined;
  const githubDryRes = githubGraph
    ? applyInMemorySourceSync("github", githubGraph, input.githubFullSync === true)
    : undefined;
  if (linearGraph && linearDryRes && linearDryRes.rejectedCount > 0 && githubDryRes && githubDryRes.removedCount > 0) {
    linearDryRes = applyInMemorySourceSync("linear", linearGraph, input.linearFullSync === true);
  }
  const atlassianDryRes = atlassianGraph
    ? applyInMemorySourceSync("atlassian", atlassianGraph, input.atlassianFullSync === true)
    : undefined;
  const localDryRes = localGraph
    ? applyInMemorySourceSync("local", localGraph, false)
    : undefined;

  for (const res of [linearDryRes, githubDryRes, atlassianDryRes, localDryRes]) {
    if (!res) continue;
    cycleWarnings.push(...res.cycleWarnings);
  }

  const acyclicEdges: DagEdgeCore[] = [...edgeByKey.values()];
  const nodesForFixpoint = [...nodeById.values()].map((node) => {
    const allCyclePeers = new Set<string>();
    for (const peers of Object.values(node.externalCycleBlockersBySource)) {
      for (const peerId of peers) {
        allCyclePeers.add(peerId);
      }
    }
    if (allCyclePeers.size === 0) return node;
    return {
      ...node,
      externalCycleBlockerIds: [...allCyclePeers].sort(),
    };
  });
  const updates = computeDagFixpoint(nodesForFixpoint, acyclicEdges);
  const projectedNodes = nodesForFixpoint.map((node) => {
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
    now: input.now,
  });

  // Match SqliteFactoryWorkItemDagStore.getSnapshot ready-front ordering and
  // expired-lease semantics so dry-run and persist modes have exact parity.
  const readyFrontIds = [...projectedNodes]
    .sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .filter((node) => (
      !node.isBlocked
      && (
        (node.status === "open" && !node.claimedBy)
        || (
          (node.status === "open" || node.status === "in_progress")
          && Boolean(node.claimedBy)
          && node.claimLeaseUntil !== undefined
          && node.claimLeaseUntil <= input.now
        )
      )
    ))
    .map((node) => node.id);

  return {
    issues: projected.issues,
    readyFrontIds,
    cycleWarnings,
    syncResults,
  };
}

/**
 * Syncs mutated delivery-loop issues back to the persisted DAG store so
 * closing/merging a prerequisite immediately updates `is_blocked` fixpoint and
 * fires event-driven unblocking for downstream work items without wiping
 * external tracker metadata or hijacking edge ownership.
 */
export function syncMutatedDeliveryLoopIssuesToDag(input: {
  projectKey: string;
  dagStore: FactoryWorkItemDagStore;
  issues: readonly FactoryDeliveryLoopIssueInput[];
  now: number;
}): void {
  if (input.issues.length === 0) return;

  const localNodesById = new Map<string, DagHydrationNode>();
  const localEdges: DagHydrationEdge[] = [];
  const localTargetIds: string[] = [];
  const externalStatusUpdates: DagHydrationNode[] = [];

  const externalNewBySource = new Map<"linear" | "github", {
    nodesById: Map<string, DagHydrationNode>;
    edges: DagHydrationEdge[];
  }>();

  const getExternalBucket = (source: "linear" | "github") => {
    let bucket = externalNewBySource.get(source);
    if (!bucket) {
      bucket = { nodesById: new Map(), edges: [] };
      externalNewBySource.set(source, bucket);
    }
    return bucket;
  };

  for (const issue of input.issues) {
    const isLocal = issue.source === "local_todo" || issue.source === "local_brief";
    const existing = input.dagStore.getNode(input.projectKey, issue.id);
    const nextStatus = mapDeliveryLoopStateToDagStatus(issue.state);

    if (isLocal) {
      localTargetIds.push(issue.id);
      localNodesById.set(issue.id, {
        id: issue.id,
        key: issue.key,
        title: issue.title,
        source: issue.source,
        status: nextStatus,
        priority: existing?.priority ?? 2,
        failurePolicy: existing?.failurePolicy ?? "hold",
        ...(existing?.externalUrl ? { externalUrl: existing.externalUrl } : {}),
        ...(existing?.metadata ? { metadata: existing.metadata } : {}),
      });
      for (const blocker of issue.blockedBy) {
        if (!localNodesById.has(blocker.id) && !input.dagStore.getNode(input.projectKey, blocker.id)) {
          localNodesById.set(blocker.id, {
            id: blocker.id,
            key: blocker.key,
            title: blocker.key,
            source: issue.source,
            status: mapDeliveryLoopStateToDagStatus(blocker.state),
            priority: 2,
            stubOnly: true,
          });
        }
        localEdges.push({
          fromId: blocker.id,
          toId: issue.id,
          kind: "blocks",
        });
      }
      if (issue.parentId) {
        localEdges.push({
          fromId: issue.parentId,
          toId: issue.id,
          kind: "parent-child",
        });
      }
      continue;
    }

    // External tracker issue (Linear or GitHub): when already hydrated in the DAG,
    // batch ONLY its status transition into one upsertNodesBatch transaction so
    // tracker priority, externalUrl, metadata, and linear/github edge ownership
    // are preserved intact with 1 SQLite commit instead of K commits.
    if (existing) {
      if (existing.status !== nextStatus) {
        externalStatusUpdates.push({
          id: existing.id,
          key: existing.key,
          title: existing.title,
          source: existing.source,
          status: nextStatus,
          priority: existing.priority,
          failurePolicy: existing.failurePolicy,
          ...(existing.externalUrl ? { externalUrl: existing.externalUrl } : {}),
          ...(existing.metadata ? { metadata: existing.metadata } : {}),
        });
      }
      continue;
    }

    // Fallback for external issues mutated before an initial tracker DAG sync
    // (e.g. direct unit-test ticks): sync under their true tracker edgeSource.
    const trackerEdgeSource: "linear" | "github" = issue.source === "github" ? "github" : "linear";
    const bucket = getExternalBucket(trackerEdgeSource);
    bucket.nodesById.set(issue.id, {
      id: issue.id,
      key: issue.key,
      title: issue.title,
      source: trackerEdgeSource,
      status: nextStatus,
      priority: 2,
    });
    for (const blocker of issue.blockedBy) {
      if (!bucket.nodesById.has(blocker.id) && !input.dagStore.getNode(input.projectKey, blocker.id)) {
        bucket.nodesById.set(blocker.id, {
          id: blocker.id,
          key: blocker.key,
          title: blocker.key,
          source: trackerEdgeSource,
          status: mapDeliveryLoopStateToDagStatus(blocker.state),
          priority: 2,
          stubOnly: true,
        });
      }
      bucket.edges.push({
        fromId: blocker.id,
        toId: issue.id,
        kind: "blocks",
      });
    }
    if (issue.parentId) {
      bucket.edges.push({
        fromId: issue.parentId,
        toId: issue.id,
        kind: "parent-child",
      });
    }
  }

  if (externalStatusUpdates.length > 0) {
    input.dagStore.upsertNodesBatch(input.projectKey, externalStatusUpdates, input.now);
  }

  if (localTargetIds.length > 0) {
    input.dagStore.syncTrackerGraph({
      projectKey: input.projectKey,
      edgeSource: "local",
      nodes: [...localNodesById.values()],
      edges: localEdges,
      pruneMissingEdgesForSource: false,
      pruneMissingEdgesForTargetIds: localTargetIds,
      now: input.now,
    });
  }

  for (const [edgeSource, bucket] of externalNewBySource) {
    if (bucket.nodesById.size === 0) continue;
    input.dagStore.syncTrackerGraph({
      projectKey: input.projectKey,
      edgeSource,
      nodes: [...bucket.nodesById.values()],
      edges: bucket.edges,
      pruneMissingEdgesForSource: false,
      now: input.now,
    });
  }
}
