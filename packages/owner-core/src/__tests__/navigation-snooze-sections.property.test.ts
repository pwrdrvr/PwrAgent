import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  NavigationQuery,
  NavigationQueryEntry,
  NavigationQueryRequest,
  NavigationSnapshot,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { earliestNextSnoozeWakeAt } from "@pwragent/shared/contracts/thread-snooze";
import {
  createNavigationQuerySnapshot,
  projectNavigationQuery,
  type NavigationQueryIndex,
} from "../navigation-query-projection";

/**
 * Every thread of a project is drawn exactly once across Pinned, Unpinned,
 * Snoozed, and Settled. Snooze keeps `pinnedRank`: while `now < snoozedUntil`,
 * a snoozed pinned thread sits in Snoozed; once `now >= snoozedUntil`, it
 * returns to its exact pinned slot in Pinned with zero writes. Detached
 * snoozed sub-threads leave their parent's tray and return when they wake.
 */

type NodeSpec = {
  parent: number;
  root: boolean;
  pinned: boolean;
  settled: boolean;
  snoozedUntil?: number;
};

const NOW_BEFORE_WAKE = 1_000;
const NOW_AFTER_WAKE = 5_000;

const nodeSpec: fc.Arbitrary<NodeSpec> = fc.record({
  parent: fc.nat(),
  root: fc.boolean(),
  pinned: fc.boolean(),
  settled: fc.boolean(),
  snoozedUntil: fc.option(fc.constantFrom(500, 2_000, 3_500), { nil: undefined }),
});

const forests = fc.array(nodeSpec, { minLength: 1, maxLength: 24, size: "max" }).map((nodes) =>
  nodes.map((node, index): NodeSpec => ({
    ...node,
    root: index === 0 || node.root,
    parent: index === 0 || node.root ? -1 : node.parent % index,
    // Settle and Snooze are mutually exclusive in storage; pin and settle are exclusive.
    settled: node.settled && !(index === 0 || node.root ? node.pinned : false) && node.snoozedUntil === undefined,
  })));

const id = (index: number) => `t${index}`;
const at = (thread: string) => Number(thread.slice(1));

function buildThreads(nodes: readonly NodeSpec[]): NavigationThreadSummary[] {
  return nodes.map((node, index) => ({
    id: id(index),
    source: "codex",
    title: `Thread ${index}`,
    titleSource: "derived",
    createdAt: index + 1,
    updatedAt: index + 1,
    linkedDirectories: [{ id: "repo", kind: "local", label: "repo", path: "/repo" }],
    inbox: { inInbox: false },
    ...(node.parent >= 0 ? { parentThreadId: id(node.parent) } : {}),
    ...(node.root && node.pinned ? { pinnedRank: String(1_000 + index) } : {}),
    ...(node.settled ? { settledAt: 50 + index } : {}),
    ...(node.snoozedUntil !== undefined ? { snoozedAt: 100, snoozedUntil: node.snoozedUntil } : {}),
  }));
}

function model(nodes: readonly NodeSpec[], now: number) {
  const ownSettled = (index: number) => nodes[index]!.settled && !(nodes[index]!.root && nodes[index]!.pinned);
  const ownSnoozed = (index: number) =>
    nodes[index]!.snoozedUntil !== undefined && now < nodes[index]!.snoozedUntil! && !ownSettled(index);
  const inSettled = (index: number): boolean => ownSettled(index);
  const inSnoozed = (index: number): boolean =>
    !inSettled(index) && (ownSnoozed(index) || (nodes[index]!.parent >= 0 && !inSettled(nodes[index]!.parent) && inSnoozed(nodes[index]!.parent)));
  const detachedSettled = (index: number) =>
    nodes[index]!.parent >= 0 && inSettled(index) !== inSettled(nodes[index]!.parent);
  const detachedSnoozed = (index: number) =>
    ownSnoozed(index) && !inSettled(index) && nodes[index]!.parent >= 0
    && !inSnoozed(nodes[index]!.parent);
  const displayParentIndex = (index: number): number =>
    detachedSettled(index) || detachedSnoozed(index) ? -1 : nodes[index]!.parent;
  const displayRootOf = (index: number): number => {
    const parent = displayParentIndex(index);
    return parent >= 0 ? displayRootOf(parent) : index;
  };
  const section = (index: number): "pinned" | "unpinned" | "snoozed" | "settled" =>
    inSettled(index)
      ? "settled"
      : inSnoozed(index)
        ? "snoozed"
        : nodes[displayRootOf(index)]!.root && nodes[displayRootOf(index)]!.pinned
          ? "pinned"
          : "unpinned";
  const displayParent = (index: number) => {
    const parent = displayParentIndex(index);
    return parent >= 0 ? id(parent) : undefined;
  };
  return { inSettled, inSnoozed, detachedSettled, detachedSnoozed, section, displayParent };
}

function makeSnapshot(threads: NavigationThreadSummary[], evaluatedAt: number): NavigationQueryIndex {
  const base: NavigationSnapshot = {
    backend: "all",
    fetchedAt: 1,
    unchanged: false,
    threads,
    inboxThreadKeys: [],
    directories: [{
      key: "directory:/repo",
      kind: "directory",
      label: "repo",
      path: "/repo",
      threadKeys: threads.map((thread) => `${thread.source}:${thread.id}`),
      needsAttentionCount: 0,
    }],
    launchpadDefaults: { backend: "codex", executionMode: "default" },
  };
  return createNavigationQuerySnapshot({ ...base, evaluatedAt });
}

function request(query: NavigationQuery): NavigationQueryRequest {
  return { protocol: 2, consumer: "main-sidebar", pageSize: 100, query };
}

function entries(snapshot: NavigationQueryIndex, query: NavigationQuery): NavigationQueryEntry[] {
  return projectNavigationQuery({ index: snapshot, request: request(query) }).entries;
}

const directory = { kind: "directory", directoryKey: "directory:/repo" } as const;
const SECTIONS = {
  pinned: { ...directory, roots: "pinned", settled: "exclude", snoozed: "exclude" },
  unpinned: { ...directory, roots: "unpinned", settled: "exclude", snoozed: "exclude" },
  snoozed: { ...directory, snoozed: "only" },
  settled: { ...directory, roots: "unpinned", settled: "only" },
} as const;

function draw(snapshot: NavigationQueryIndex) {
  const drawn: Array<{ thread: string; section: keyof typeof SECTIONS; parent?: string }> = [];
  const trayCounts = new Map<string, number>();
  const visit = (section: keyof typeof SECTIONS, entry: NavigationQueryEntry, parent?: string) => {
    const thread = entry.row.id;
    drawn.push({ thread, section, ...(parent ? { parent } : {}) });
    trayCounts.set(
      thread,
      entry.row.ordinaryChildCount - (entry.row.settledChildCount ?? 0) - (entry.row.snoozedChildCount ?? 0),
    );
    for (const child of entries(snapshot, {
      kind: "children",
      parent: { backend: "codex", threadId: thread },
      directoryKey: "directory:/repo",
      settled: "exclude",
      snoozed: "exclude",
    })) {
      visit(section, child, thread);
    }
  };
  for (const section of Object.keys(SECTIONS) as Array<keyof typeof SECTIONS>) {
    for (const entry of entries(snapshot, SECTIONS[section])) {
      if (entry.placement.kind === "root") visit(section, entry);
    }
  }
  return { drawn, trayCounts };
}

describe("Snoozed sections and pin restoration in owner-core projection", () => {
  it("partitions every thread across Pinned, Unpinned, Snoozed, and Settled and restores pinned slots on wake", () => {
    fc.assert(fc.property(forests, (nodes) => {
      const threads = buildThreads(nodes);

      // Before wake: actively snoozed threads (including pinned ones!) live in Snoozed.
      const before = makeSnapshot(threads, NOW_BEFORE_WAKE);
      const beforeModel = model(nodes, NOW_BEFORE_WAKE);
      const beforeDraw = draw(before);
      expect(beforeDraw.drawn.map((row) => row.thread).sort()).toEqual(nodes.map((_, i) => id(i)).sort());
      for (const row of beforeDraw.drawn) {
        expect({ thread: row.thread, section: row.section, parent: row.parent })
          .toEqual({
            thread: row.thread,
            section: beforeModel.section(at(row.thread)),
            parent: beforeModel.displayParent(at(row.thread)),
          });
      }
      const beforeDir = projectNavigationQuery({ index: before, request: request({ kind: "directory-index" }) })
        .directories!.find((row) => row.key === "directory:/repo")!;
      const expectedSnoozedCount = nodes.filter((_, i) => beforeModel.inSnoozed(i)).length;
      expect(beforeDir.snoozedThreadCount ?? 0).toBe(expectedSnoozedCount);
      const expectedNextWake = expectedSnoozedCount > 0
        ? earliestNextSnoozeWakeAt(
            nodes.filter((_, i) => beforeModel.inSnoozed(i)).map((node) => node.snoozedUntil),
            NOW_BEFORE_WAKE,
          )
        : undefined;
      expect(beforeDir.nextSnoozeWakeAt).toBe(expectedNextWake);

      // After wake (same unmodified threads, just later evaluatedAt — zero writes!):
      // Every snoozed thread is awake, Snoozed is empty, and every pinned root is back in its exact pinnedRank order!
      const after = makeSnapshot(threads, NOW_AFTER_WAKE);
      const afterDraw = draw(after);
      expect(afterDraw.drawn.filter((row) => row.section === "snoozed")).toEqual([]);
      const pinnedRootsAfter = entries(after, SECTIONS.pinned)
        .filter((entry) => entry.placement.kind === "root")
        .map((entry) => entry.row.id);
      const expectedPinnedOrder = nodes
        .map((node, i) => ({ node, id: id(i) }))
        .filter(({ node }) => node.root && node.pinned)
        .map(({ id: threadId }) => threadId);
      expect(pinnedRootsAfter).toEqual(expectedPinnedOrder);
      const afterDir = projectNavigationQuery({ index: after, request: request({ kind: "directory-index" }) })
        .directories!.find((row) => row.key === "directory:/repo")!;
      expect(afterDir.snoozedRootCount ?? 0).toBe(0);
      expect(afterDir.nextSnoozeWakeAt).toBeUndefined();
    }), {
      numRuns: 40,
      examples: [
        // Regression counterexample: a snoozed child under a settled parent stays inside the parent's Settled tray.
        [[
          { parent: -1, root: true, pinned: false, settled: true, snoozedUntil: undefined },
          { parent: 0, root: false, pinned: false, settled: false, snoozedUntil: 2_000 },
        ]],
        // Regression counterexample: nextSnoozeWakeAt must ignore a snoozed child inside a settled parent's tray.
        [[
          { parent: -1, root: true, pinned: false, settled: false, snoozedUntil: undefined },
          { parent: 0, root: false, pinned: false, settled: true, snoozedUntil: undefined },
          { parent: 0, root: false, pinned: false, settled: false, snoozedUntil: 3_500 },
          { parent: 1, root: false, pinned: false, settled: false, snoozedUntil: 2_000 },
        ]],
      ],
    });
  });

  it("keeps snoozed threads out of Attention except for approvals, questions, and failures", () => {
    const threads: NavigationThreadSummary[] = [
      // Actively snoozed, active turn — leaves Attention.
      {
        id: "snoozed-active",
        source: "codex",
        title: "Snoozed active",
        titleSource: "derived",
        createdAt: 1,
        updatedAt: 500,
        threadStatus: "active",
        snoozedAt: 100,
        snoozedUntil: 2_000,
        linkedDirectories: [{ id: "repo", kind: "local", label: "repo", path: "/repo" }],
        inbox: { inInbox: false },
      },
      // Actively snoozed with pending approval — breaks into Attention.
      {
        id: "snoozed-approval",
        source: "codex",
        title: "Snoozed approval",
        titleSource: "derived",
        createdAt: 2,
        updatedAt: 500,
        threadStatus: "active",
        snoozedAt: 100,
        snoozedUntil: 2_000,
        linkedDirectories: [{ id: "repo", kind: "local", label: "repo", path: "/repo" }],
        inbox: { inInbox: false },
      },
      // Actively snoozed with open question — breaks into Attention.
      {
        id: "snoozed-question",
        source: "codex",
        title: "Snoozed question",
        titleSource: "derived",
        createdAt: 3,
        updatedAt: 500,
        threadStatus: "idle",
        snoozedAt: 100,
        snoozedUntil: 2_000,
        hasOpenQuestion: true,
        linkedDirectories: [{ id: "repo", kind: "local", label: "repo", path: "/repo" }],
        inbox: { inInbox: false },
      },
      // Actively snoozed with turn failure after snoozedAt — breaks into Attention.
      {
        id: "snoozed-failed",
        source: "codex",
        title: "Snoozed failed",
        titleSource: "derived",
        createdAt: 4,
        updatedAt: 500,
        threadStatus: "idle",
        snoozedAt: 100,
        snoozedUntil: 2_000,
        lastTurnFailedAt: 300,
        linkedDirectories: [{ id: "repo", kind: "local", label: "repo", path: "/repo" }],
        inbox: { inInbox: false, lastSeenAt: 150 },
      },
    ];
    const base: NavigationSnapshot = {
      backend: "all",
      fetchedAt: 1,
      unchanged: false,
      threads,
      inboxThreadKeys: [],
      directories: [{
        key: "directory:/repo",
        kind: "directory",
        label: "repo",
        path: "/repo",
        threadKeys: threads.map((t) => `${t.source}:${t.id}`),
        needsAttentionCount: 0,
      }],
      launchpadDefaults: { backend: "codex", executionMode: "default" },
    };
    const snapshot = createNavigationQuerySnapshot({
      ...base,
      evaluatedAt: 1_000,
      inputRequestThreadKeys: new Set(["codex:snoozed-approval"]),
    });
    const attentionIds = entries(snapshot, { kind: "lens", lens: "attention" }).map((entry) => entry.row.id).sort();
    expect(attentionIds).toEqual(["snoozed-approval", "snoozed-failed", "snoozed-question"]);
  });

  // Finding #10: a snoozed parent with a settled child must report settledChildCount even on snoozed-only queries.
  it("reports settledChildCount on snoozed parents queried with snoozed: only", () => {
    const parent: NavigationThreadSummary = {
      id: "snoozed-parent",
      source: "codex",
      title: "Snoozed parent",
      titleSource: "derived",
      createdAt: 1,
      updatedAt: 500,
      threadStatus: "idle",
      snoozedAt: 100,
      snoozedUntil: 2_000,
      linkedDirectories: [{ id: "repo", kind: "local", label: "repo", path: "/repo" }],
      inbox: { inInbox: false },
    };
    const settledChild: NavigationThreadSummary = {
      id: "settled-child",
      source: "codex",
      title: "Settled child",
      titleSource: "derived",
      createdAt: 2,
      updatedAt: 500,
      threadStatus: "idle",
      parentThreadId: "snoozed-parent",
      settledAt: 200,
      linkedDirectories: [{ id: "repo", kind: "local", label: "repo", path: "/repo" }],
      inbox: { inInbox: false },
    };
    const snapshot = makeSnapshot([parent, settledChild], 1_000);
    const snoozedOnly = entries(snapshot, { kind: "directory", directoryKey: "directory:/repo", snoozed: "only" });
    expect(snoozedOnly).toHaveLength(1);
    expect(snoozedOnly[0]!.row.id).toBe("snoozed-parent");
    expect(snoozedOnly[0]!.row.ordinaryChildCount).toBe(1);
    expect(snoozedOnly[0]!.row.settledChildCount).toBe(1);
  });
});
