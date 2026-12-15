import { taskPhase, type TaskLineageNode, type TaskLineageRun, type TaskPhase } from "@pwragent/shared/assigned-agents";

/** Rows a parent shows before "Show more". Failed and running rows show regardless. */
export const WIDE_LIMIT = 8;
/** "Show more" reveals this many more rows at a time. */
export const MORE_STEP = 20;
/** A tree this small opens fully; a larger one opens only the paths to failed and running work. */
export const SMALL_TREE = 30;

/** An older owner sends only `status`; read it the way the owner derives `phase`. */
export function nodePhase(node: { phase?: TaskPhase; status?: string }): TaskPhase | undefined {
  return node.phase ?? taskPhase(node.status);
}

export function ownMicros(node: TaskLineageNode): number {
  return node.costMicros ?? Math.round(node.costUsd * 1e6);
}

export function subtreeMicros(node: TaskLineageNode): number {
  return node.subtreeCostMicros ?? ownMicros(node);
}

export type ChildEntry =
  | { kind: "node"; id: string; node: TaskLineageNode }
  | { kind: "run"; id: string; runId: string; parentNodeId: string; members: TaskLineageNode[] };

export function runGroupId(parentNodeId: string, runId: string): string {
  return JSON.stringify(["run", parentNodeId, runId]);
}

/**
 * A parent's loaded children in owner order. Siblings from one workflow run
 * fold into a run group at the first member's place, so a fan-out reads as
 * one run with its own totals instead of a wall of identical reviewers.
 */
export function childEntries(node: TaskLineageNode): ChildEntry[] {
  const counts = new Map<string, number>();
  for (const child of node.children) {
    const runId = child.workflow?.runId;
    if (runId) counts.set(runId, (counts.get(runId) ?? 0) + 1);
  }
  const groups = new Map<string, Extract<ChildEntry, { kind: "run" }>>();
  const entries: ChildEntry[] = [];
  for (const child of node.children) {
    const runId = child.workflow?.runId;
    if (runId && (counts.get(runId) ?? 0) > 1) {
      let group = groups.get(runId);
      if (!group) {
        group = { kind: "run", id: runGroupId(node.nodeId, runId), runId, parentNodeId: node.nodeId, members: [] };
        groups.set(runId, group);
        entries.push(group);
      }
      group.members.push(child);
      continue;
    }
    entries.push({ kind: "node", id: child.nodeId, node: child });
  }
  return entries;
}

function needsAttention(node: TaskLineageNode): boolean {
  const phase = nodePhase(node);
  return phase === "failed" || phase === "live" || (node.subtreeFailed ?? 0) > 0 || (node.subtreeLive ?? 0) > 0;
}

function entryNodes(entry: ChildEntry): TaskLineageNode[] {
  return entry.kind === "run" ? entry.members : [entry.node];
}

/**
 * The first `limit` entries, plus any later entry holding failed or running
 * work or a pinned node, so "Show more" never hides what needs attention.
 */
export function sliceEntries<T extends ChildEntry>(entries: T[], limit: number, pinned: ReadonlySet<string>) {
  if (entries.length <= limit) return { shown: entries, hidden: 0 };
  const shown = entries.slice(0, limit);
  for (const entry of entries.slice(limit)) {
    if (entryNodes(entry).some((node) => needsAttention(node) || pinned.has(node.nodeId))) shown.push(entry);
  }
  return { shown, hidden: entries.length - shown.length };
}

export type TreeItem =
  | { kind: "node"; id: string; node: TaskLineageNode; level: number; parentId?: string; expandable: boolean; expanded: boolean }
  | { kind: "run"; id: string; runId: string; members: TaskLineageNode[]; level: number; parentId?: string; expandable: true; expanded: boolean }
  | { kind: "more"; id: string; target: string; hidden: number; level: number; parentId?: string }
  | { kind: "unloaded"; id: string; count: number; level: number; parentId?: string };

export type TreeState = {
  expanded: ReadonlySet<string>;
  /** Extra rows revealed per parent or run group. */
  more: ReadonlyMap<string, number>;
  /** Nodes revealed by a jump; they stay listed even past the slice. */
  pinned: ReadonlySet<string>;
};

/**
 * The visible rows below the focused root, in reading order. The root itself
 * is the focused-work header above the tree, so its children are level 1.
 */
export function flattenLineage(root: TaskLineageNode, state: TreeState): TreeItem[] {
  const items: TreeItem[] = [];
  const pushNode = (node: TaskLineageNode, level: number, parentId: string | undefined) => {
    const expandable = node.children.length > 0 || (node.childCount ?? 0) > 0;
    const expanded = expandable && state.expanded.has(node.nodeId);
    items.push({ kind: "node", id: node.nodeId, node, level, parentId, expandable, expanded });
    if (expanded) visit(node, level + 1, node.nodeId);
  };
  const visit = (node: TaskLineageNode, level: number, parentId: string | undefined) => {
    const entries = childEntries(node);
    const { shown, hidden } = sliceEntries(entries, WIDE_LIMIT + (state.more.get(node.nodeId) ?? 0), state.pinned);
    for (const entry of shown) {
      if (entry.kind === "node") {
        pushNode(entry.node, level, parentId);
        continue;
      }
      const expanded = state.expanded.has(entry.id);
      items.push({ kind: "run", id: entry.id, runId: entry.runId, members: entry.members, level, parentId, expandable: true, expanded });
      if (!expanded) continue;
      const members = entry.members.map((member) => ({ kind: "node" as const, id: member.nodeId, node: member }));
      const slice = sliceEntries(members, WIDE_LIMIT + (state.more.get(entry.id) ?? 0), state.pinned);
      for (const member of slice.shown) pushNode(member.node, level + 1, entry.id);
      if (slice.hidden > 0) {
        items.push({ kind: "more", id: "more:" + entry.id, target: entry.id, hidden: slice.hidden, level: level + 1, parentId: entry.id });
      }
    }
    if (hidden > 0) items.push({ kind: "more", id: "more:" + node.nodeId, target: node.nodeId, hidden, level, parentId });
    const unloaded = (node.childCount ?? node.children.length) - node.children.length;
    if (unloaded > 0) items.push({ kind: "unloaded", id: "unloaded:" + node.nodeId, count: unloaded, level, parentId });
  };
  visit(root, 1, undefined);
  return items;
}

export function indexLineage(root: TaskLineageNode): Map<string, TaskLineageNode> {
  const nodes = new Map<string, TaskLineageNode>();
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    nodes.set(node.nodeId, node);
    stack.push(...node.children);
  }
  return nodes;
}

/** Loaded tasks, counting the focused root and not its callers. */
export function countLoaded(root: TaskLineageNode): number {
  return indexLineage(root).size;
}

/** The run group a node is listed under, when its run folded with siblings. */
export function groupIdFor(nodes: ReadonlyMap<string, TaskLineageNode>, node: TaskLineageNode): string | undefined {
  const runId = node.workflow?.runId;
  const parent = node.parentNodeId ? nodes.get(node.parentNodeId) : undefined;
  if (!runId || !parent) return undefined;
  const siblings = parent.children.filter((child) => child.workflow?.runId === runId).length;
  return siblings > 1 ? runGroupId(parent.nodeId, runId) : undefined;
}

/** Everything that must be open for `nodeId` to be listed: its ancestors and their run groups. */
export function revealIds(nodes: ReadonlyMap<string, TaskLineageNode>, nodeId: string): string[] {
  const ids: string[] = [];
  let node = nodes.get(nodeId);
  if (!node) return ids;
  for (;;) {
    const group = groupIdFor(nodes, node);
    if (group) ids.push(group);
    const parent: TaskLineageNode | undefined = node.parentNodeId ? nodes.get(node.parentNodeId) : undefined;
    if (!parent) break;
    ids.push(parent.nodeId);
    node = parent;
  }
  return ids;
}

/**
 * A small tree opens fully. A large one opens the root and only the paths to
 * failed and running work, so the problem is on screen without a wall of rows.
 */
export function initialExpanded(root: TaskLineageNode): Set<string> {
  const nodes = indexLineage(root);
  return expandedBranches(nodes, nodes.size <= SMALL_TREE);
}

export function expandAll(root: TaskLineageNode): Set<string> {
  return expandedBranches(indexLineage(root), true);
}

// Process each sibling group once. Walking back up from every failure
// repeatedly scanned the same fan-out when an entire run failed.
function expandedBranches(nodes: ReadonlyMap<string, TaskLineageNode>, all: boolean) {
  const open = new Set<string>();
  const reveal = new Set<string>();
  for (const node of [...nodes.values()].reverse()) {
    const phase = nodePhase(node);
    if (all && node.childCount) open.add(node.nodeId);
    if (all || phase === "failed" || phase === "live") reveal.add(node.nodeId);
    for (const entry of childEntries(node)) {
      if (!all && !entryNodes(entry).some((child) => reveal.has(child.nodeId))) continue;
      if (entry.kind === "run") open.add(entry.id);
      open.add(node.nodeId);
      reveal.add(node.nodeId);
    }
  }
  return open;
}

export type TreeKeyAction =
  | { type: "move"; index: number }
  | { type: "toggle"; id: string }
  | { type: "select"; id: string }
  | { type: "activate"; item: Extract<TreeItem, { kind: "more" | "unloaded" }> }
  | { type: "open"; node: TaskLineageNode };

/** The WAI-ARIA tree pattern over the flattened rows. Undefined means the key is not the tree's. */
export function treeKeyAction(items: readonly TreeItem[], index: number, key: string): TreeKeyAction | undefined {
  const item = items[index];
  if (!item) return items.length ? { type: "move", index: 0 } : undefined;
  const last = items.length - 1;
  switch (key) {
    case "ArrowDown": return { type: "move", index: Math.min(last, index + 1) };
    case "ArrowUp": return { type: "move", index: Math.max(0, index - 1) };
    case "Home": return { type: "move", index: 0 };
    case "End": return { type: "move", index: last };
    case "ArrowRight":
      if ((item.kind === "node" || item.kind === "run") && item.expandable) {
        if (!item.expanded) return { type: "toggle", id: item.id };
        const next = items[index + 1];
        return next && next.parentId === item.id ? { type: "move", index: index + 1 } : undefined;
      }
      return undefined;
    case "ArrowLeft": {
      if ((item.kind === "node" || item.kind === "run") && item.expanded) return { type: "toggle", id: item.id };
      const parent = items.findIndex((candidate) => candidate.id === item.parentId);
      return parent >= 0 ? { type: "move", index: parent } : undefined;
    }
    case "Enter": case " ":
      if (item.kind === "more" || item.kind === "unloaded") return { type: "activate", item };
      return { type: "select", id: item.id };
    case "o": case "O":
      return item.kind === "node" && item.node.navigable !== false ? { type: "open", node: item.node } : undefined;
    default: return undefined;
  }
}

export function runsById(runs: readonly TaskLineageRun[] | undefined): Map<string, TaskLineageRun> {
  return new Map((runs ?? []).map((run) => [run.runId, run]));
}
