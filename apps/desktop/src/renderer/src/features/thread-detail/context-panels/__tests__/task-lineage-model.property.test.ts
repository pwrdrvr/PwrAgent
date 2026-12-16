import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { TaskLineageNode, TaskPhase } from "@pwragent/shared/assigned-agents";
import {
  WIDE_LIMIT,
  childEntries,
  countLoaded,
  expandAll,
  flattenLineage,
  indexLineage,
  initialExpanded,
  nodePhase,
  treeKeyAction,
  type TreeItem,
} from "../task-lineage-model";

const PHASES: TaskPhase[] = ["queued", "live", "done", "failed", "stopped"];

type Shape = { phase: TaskPhase; run: number; extra: number; children: Shape[] };

/** Trees with wide fan-outs, shared workflow runs, and children not loaded yet. */
// Attach each node to an earlier one. This bounds total work even when
// fast-check chooses a large fan-out at multiple depths.
const shape = fc.array(fc.record({
  phase: fc.constantFrom(...PHASES),
  run: fc.integer({ min: 0, max: 3 }),
  extra: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 40 })),
  parent: fc.oneof(fc.constant(0), fc.nat()),
}), { minLength: 1, maxLength: 160, size: "large" }).map((rows) => {
  const nodes: Shape[] = rows.map(({ phase, run, extra }) => ({ phase, run, extra, children: [] }));
  for (let i = 1; i < rows.length; i++) nodes[rows[i]!.parent % i]!.children.push(nodes[i]!);
  return nodes[0]!;
});

function build(source: Shape, parent?: string, path = "n"): TaskLineageNode {
  const node: TaskLineageNode = {
    nodeId: path,
    ...(parent ? { parentNodeId: parent } : {}),
    phase: source.phase,
    status: source.phase,
    ...(source.run ? { workflow: { runId: `${parent ?? "root"}:run${source.run}`, slug: "fanout", nodeId: "step" } } : {}),
    title: path,
    threadRef: { backend: "codex", threadId: path },
    backend: "codex",
    durationMs: 0,
    costUsd: 0,
    children: [],
  };
  node.children = source.children.map((child, index) => build(child, path, `${path}.${index}`));
  node.childCount = node.children.length + source.extra;
  node.subtreeFailed = node.children.reduce((n, child) => n + child.subtreeFailed!, Number(source.phase === "failed"));
  node.subtreeLive = node.children.reduce((n, child) => n + child.subtreeLive!, Number(source.phase === "live"));
  return node;
}

const tree = shape.map((source) => build(source));

/** Huge "Show more" budgets on every parent, so slicing hides nothing. */
function showEverything(root: TaskLineageNode) {
  const more = new Map<string, number>();
  for (const node of indexLineage(root).values()) {
    more.set(node.nodeId, 10_000);
    for (const entry of childEntries(node)) more.set(entry.id, 10_000);
  }
  return more;
}

function listedNodes(items: TreeItem[]) {
  return items.flatMap((item) => (item.kind === "node" ? [item.node.nodeId] : []));
}

describe("task lineage tree model", () => {
  it("lists every loaded task below the root exactly once when everything is open", () => {
    fc.assert(fc.property(tree, (root) => {
      const items = flattenLineage(root, { expanded: expandAll(root), more: showEverything(root), pinned: new Set() });
      const listed = listedNodes(items);
      expect(new Set(listed).size).toBe(listed.length);
      expect(listed.length).toBe(countLoaded(root) - 1);
      expect(items.some((item) => item.kind === "more")).toBe(false);
    }));
  });

  it("accounts for every child of an open parent as listed or behind its Show more row", () => {
    fc.assert(fc.property(tree, (root) => {
      const items = flattenLineage(root, { expanded: expandAll(root), more: new Map(), pinned: new Set() });
      const ids = new Set(items.map((item) => item.id));
      const nodes = indexLineage(root);
      for (const node of nodes.values()) {
        if (node !== root && !ids.has(node.nodeId)) continue;
        for (const entry of childEntries(node)) {
          // A folded run is one entry at its parent; its members are entries of the run.
          const owners = entry.kind === "run" && ids.has(entry.id)
            ? [{ target: entry.id, keys: entry.members.map((member) => member.nodeId) }]
            : [];
          for (const { target, keys } of owners) {
            const more = items.find((item) => item.kind === "more" && item.target === target);
            const missing = keys.filter((key) => !ids.has(key)).length;
            expect(more?.kind === "more" ? more.hidden : 0).toBe(missing);
          }
        }
        const missing = childEntries(node).filter((entry) => !ids.has(entry.id)).length;
        const more = items.find((item) => item.kind === "more" && item.target === node.nodeId);
        expect(more?.kind === "more" ? more.hidden : 0).toBe(missing);
      }
    }));
  });

  it("opens a large tree along every failed and running task, and a small tree fully", () => {
    fc.assert(fc.property(tree, (root) => {
      const items = flattenLineage(root, { expanded: initialExpanded(root), more: new Map(), pinned: new Set() });
      const listed = new Set(listedNodes(items));
      const nodes = [...indexLineage(root).values()].filter((node) => node !== root);
      const attention = nodes.filter((node) => nodePhase(node) === "failed" || nodePhase(node) === "live");
      for (const node of attention) expect(listed.has(node.nodeId)).toBe(true);
      if (nodes.length + 1 <= 30) {
        const everything = flattenLineage(root, { expanded: expandAll(root), more: new Map(), pinned: new Set() });
        expect(listedNodes(items)).toEqual(listedNodes(everything));
      }
    }));
  });

  it("counts tasks not loaded yet under the parent that has them", () => {
    fc.assert(fc.property(tree, (root) => {
      const items = flattenLineage(root, { expanded: expandAll(root), more: showEverything(root), pinned: new Set() });
      const unloaded = items.reduce((sum, item) => sum + (item.kind === "unloaded" ? item.count : 0), 0);
      const expected = [...indexLineage(root).values()]
        .reduce((sum, node) => sum + (node.childCount ?? 0) - node.children.length, 0);
      expect(unloaded).toBe(expected);
    }));
  });

  it("nests every row one level under the row it names as parent", () => {
    fc.assert(fc.property(tree, (root) => {
      const items = flattenLineage(root, { expanded: initialExpanded(root), more: new Map(), pinned: new Set() });
      items.forEach((item, index) => {
        if (item.parentId === undefined) {
          expect(item.level).toBe(1);
          return;
        }
        const parent = items.findIndex((candidate) => candidate.id === item.parentId);
        expect(parent).toBeGreaterThanOrEqual(0);
        expect(parent).toBeLessThan(index);
        expect(item.level).toBe(items[parent]!.level + 1);
      });
    }));
  });

  it("moves the keyboard cursor only within the list and Left returns to the parent row", () => {
    fc.assert(fc.property(tree, fc.nat(), fc.constantFrom("ArrowUp", "ArrowDown", "Home", "End", "ArrowLeft", "ArrowRight"), (root, pick, key) => {
      const items = flattenLineage(root, { expanded: initialExpanded(root), more: new Map(), pinned: new Set() });
      if (items.length === 0) return;
      const index = pick % items.length;
      const item = items[index]!;
      const action = treeKeyAction(items, index, key);
      if (action?.type === "move") {
        expect(action.index).toBeGreaterThanOrEqual(0);
        expect(action.index).toBeLessThan(items.length);
      }
      const open = (item.kind === "node" || item.kind === "run") && item.expanded;
      if (key === "ArrowLeft" && !open && item.parentId) {
        expect(action).toEqual({ type: "move", index: items.findIndex((candidate) => candidate.id === item.parentId) });
      }
      if (key === "ArrowLeft" && open) expect(action).toEqual({ type: "toggle", id: item.id });
      if (key === "ArrowRight" && (item.kind === "node" || item.kind === "run") && item.expandable && !item.expanded) {
        expect(action).toEqual({ type: "toggle", id: item.id });
      }
    }));
  });

  it("keeps a failed task listed past the first rows of a wide fan-out", () => {
    const reviewers = Array.from({ length: 24 }, (_, index): Shape => ({
      phase: index === 19 ? "failed" : "done",
      run: 0,
      extra: 0,
      children: [],
    }));
    const root = build({ phase: "live", run: 0, extra: 0, children: reviewers });
    const items = flattenLineage(root, { expanded: new Set([root.nodeId]), more: new Map(), pinned: new Set() });
    expect(listedNodes(items)).toContain("n.19");
    expect(items.filter((item) => item.kind === "node")).toHaveLength(WIDE_LIMIT + 1);
    expect(items.at(-1)).toMatchObject({ kind: "more", hidden: 24 - WIDE_LIMIT - 1 });
  });

  it("folds siblings from one workflow run into a run row", () => {
    const root = build({
      phase: "done",
      run: 0,
      extra: 0,
      children: [
        { phase: "done", run: 1, extra: 0, children: [] },
        { phase: "done", run: 0, extra: 0, children: [] },
        { phase: "failed", run: 1, extra: 0, children: [] },
        { phase: "done", run: 2, extra: 0, children: [] },
      ],
    });
    expect(childEntries(root).map((entry) => entry.kind === "run" ? entry.members.map((node) => node.nodeId) : entry.id))
      .toEqual([["n.0", "n.2"], "n.1", "n.3"]);
  });
});

it("examines workflow membership a constant number of times per reviewer on open and Expand all", () => {
  for (const width of [64, 128, 256]) {
    const review: Shape = { phase: "failed", run: 1, extra: 0, children: [] };
    const root = build({ phase: "done", run: 0, extra: 0, children: Array(width).fill(review) });
    let reads = 0;
    for (const child of root.children) {
      const workflow = child.workflow;
      Object.defineProperty(child, "workflow", { get() { reads++; return workflow; } });
    }
    expect(initialExpanded(root)).toEqual(expandAll(root));
    expect.soft(reads).toBeLessThanOrEqual(6 * width);
  }
});
