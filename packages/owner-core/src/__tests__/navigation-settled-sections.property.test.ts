import fc from "fast-check";
import { NavigationQueryStore } from "../navigation-query-store";
import { describe, expect, it } from "vitest";
import type {
  NavigationQuery,
  NavigationQueryEntry,
  NavigationQueryRequest,
  NavigationSnapshot,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  createNavigationQuerySnapshot,
  listNavigationDirectoryUnpinnedRoots,
  navigationSettledThreadResolver,
  navigationThreadDescendantsResolver,
  projectNavigationQuery,
  type NavigationQueryIndex,
} from "../navigation-query-projection";

/**
 * Every thread of a project is drawn exactly once: in Pinned, Unpinned or
 * Settled, under the parent its section draws it beneath. Any thread can be
 * settled, at any depth. A settled thread's tray goes with it, and a thread
 * settled while its parent is not becomes its own row at the top of Settled,
 * with its parent link untouched. The owner answers each section and each
 * tray as its own query, so those answers must partition the project, and the
 * counts on the project row must match them. A profile that never settles
 * must read exactly what it read before Settle existed.
 */

type NodeSpec = { parent: number; root: boolean; pinned: boolean; settled: boolean };

const nodeSpec = fc.record({
  parent: fc.nat(),
  root: fc.boolean(),
  pinned: fc.boolean(),
  settled: fc.boolean(),
});

/** A forest within the 32-level group budget; node 0 is always a root. */
const forests = fc.array(nodeSpec, { minLength: 1, maxLength: 30, size: "max" }).map((nodes) =>
  nodes.map((node, index): NodeSpec => ({
    ...node,
    root: index === 0 || node.root,
    parent: index === 0 || node.root ? -1 : node.parent % index,
  })));

const id = (index: number) => `t${index}`;
const at = (thread: string) => Number(thread.slice(1));

function buildThreads(nodes: readonly NodeSpec[], allowSettled: boolean): NavigationThreadSummary[] {
  return nodes.map((node, index) => ({
    id: id(index), source: "codex", title: `Thread ${index}`, titleSource: "derived",
    createdAt: index + 1, updatedAt: index + 1,
    linkedDirectories: [{ id: "repo", kind: "local", label: "repo", path: "/repo" }],
    inbox: { inInbox: false },
    ...(node.parent >= 0 ? { parentThreadId: id(node.parent) } : {}),
    // Pins are a root's; a sub-thread's pin never moves it.
    ...(node.root && node.pinned ? { pinnedRank: String(1_000 + index) } : {}),
    ...(allowSettled && node.settled ? { settledAt: 50 + index } : {}),
  }));
}

/** The rule as a model, written without the implementation's helpers. */
function model(nodes: readonly NodeSpec[]) {
  const inSettled = (index: number): boolean => nodes[index]!.settled && !(nodes[index]!.root && nodes[index]!.pinned);
  const detached = (index: number) => nodes[index]!.parent >= 0 && inSettled(index) !== inSettled(nodes[index]!.parent);
  const displayParentIndex = (index: number): number => detached(index) ? -1 : nodes[index]!.parent;
  const displayRootOf = (index: number): number => displayParentIndex(index) >= 0 ? displayRootOf(displayParentIndex(index)) : index;
  const rootOf = (index: number): number => nodes[index]!.parent >= 0 ? rootOf(nodes[index]!.parent) : index;
  const section = (index: number) => inSettled(index) ? "settled"
    : (nodes[displayRootOf(index)]!.root && nodes[displayRootOf(index)]!.pinned) ? "pinned" : "unpinned";
  const displayParent = (index: number) => displayParentIndex(index) >= 0 ? id(displayParentIndex(index)) : undefined;
  return { inSettled, rootOf, displayRootOf, detached, section, displayParent };
}

function index(threads: NavigationThreadSummary[]): NavigationSnapshot {
  return {
    backend: "all", fetchedAt: 1, unchanged: false, threads, inboxThreadKeys: [],
    directories: [{
      key: "directory:/repo", kind: "directory", label: "repo", path: "/repo",
      threadKeys: threads.map((thread) => `${thread.source}:${thread.id}`),
      needsAttentionCount: 0,
    }],
    launchpadDefaults: { backend: "codex", executionMode: "default" },
  };
}

function request(query: NavigationQuery): NavigationQueryRequest {
  return { protocol: 2, consumer: "main-sidebar", pageSize: 100, query };
}

function entries(snapshot: NavigationQueryIndex, query: NavigationQuery): NavigationQueryEntry[] {
  return projectNavigationQuery({ index: snapshot, request: request(query) }).entries;
}

function rootIds(snapshot: NavigationSnapshot, query: NavigationQuery): string[] {
  return entries(snapshot, query).filter((entry) => entry.placement.kind === "root").map((entry) => entry.row.id);
}

function directoryRow(snapshot: NavigationSnapshot) {
  const page = projectNavigationQuery({ index: snapshot, request: request({ kind: "directory-index" }) });
  return page.directories!.find((directory) => directory.key === "directory:/repo")!;
}

const directory = { kind: "directory", directoryKey: "directory:/repo" } as const;
const SECTIONS = {
  pinned: { ...directory, roots: "pinned" },
  unpinned: { ...directory, roots: "unpinned", settled: "exclude" },
  settled: { ...directory, roots: "unpinned", settled: "only" },
} as const;

/**
 * Draws the project the way the sidebar does: each section's roots, then
 * every tray opened, recursively. Returns each drawn thread's section and
 * parent, and each row's tray count.
 */
function draw(snapshot: NavigationQueryIndex, trayQuery: { settled?: "exclude" }) {
  const drawn: Array<{ thread: string; section: keyof typeof SECTIONS; parent?: string }> = [];
  const trayCounts = new Map<string, number>();
  const projectedRows = new Map<string, NavigationQueryEntry["row"]>();
  const visit = (section: keyof typeof SECTIONS, entry: NavigationQueryEntry, parent?: string) => {
    const thread = entry.row.id;
    drawn.push({ thread, section, ...(parent ? { parent } : {}) });
    trayCounts.set(thread, entry.row.ordinaryChildCount - (entry.row.settledChildCount ?? 0));
    projectedRows.set(thread, entry.row);
    for (const child of entries(snapshot, { kind: "children", parent: { backend: "codex", threadId: thread },
      directoryKey: "directory:/repo", ...trayQuery })) visit(section, child, thread);
  };
  for (const section of Object.keys(SECTIONS) as Array<keyof typeof SECTIONS>) {
    for (const entry of entries(snapshot, SECTIONS[section])) {
      if (entry.placement.kind === "root") visit(section, entry);
    }
  }
  return { drawn, trayCounts, projectedRows };
}

describe("Settled sections in a project", () => {
  it("resolves per-thread settlement in O(1) without inheriting from ancestors", () => {
    const threads = buildThreads(Array.from({ length: 34 }, (_, index) =>
      ({ parent: index - 1, root: index === 0, pinned: false, settled: index === 0 })), true);
    const inSettled = navigationSettledThreadResolver(index(threads));
    expect(inSettled(threads[0]!)).toBe(true);
    expect(inSettled(threads[1]!)).toBe(false);
    expect(inSettled(threads[33]!)).toBe(false);
  });

  it("draws each thread once, in its section, under the parent that section shows", () => {
    fc.assert(fc.property(forests, (nodes) => {
      const threads = buildThreads(nodes, true);
      const snapshot = index(threads);
      const { inSettled, section, displayParent } = model(nodes);
      const hasSettledDemand = navigationSettledThreadResolver(snapshot);
      expect(threads.map(hasSettledDemand)).toEqual(nodes.map((_, i) => inSettled(i)));
      expect(entries(snapshot, { kind: "lens", lens: "inbox" }).map(({ row }) => row.id).sort())
        .toEqual(threads.filter((_row, i) => !inSettled(i)).map((row) => row.id).sort());
      const { drawn, trayCounts, projectedRows } = draw(snapshot, { settled: "exclude" });
      expect(drawn.map((row) => row.thread).sort()).toEqual(nodes.map((_, i) => id(i)).sort());
      for (const row of drawn) {
        expect({ thread: row.thread, section: row.section, parent: row.parent })
          .toEqual({ thread: row.thread, section: section(at(row.thread)), parent: displayParent(at(row.thread)) });
        // Every projected row must preserve `settledAt` so the renderer's
        // live-summary presentation and menus agree with the owner's section.
        expect(projectedRows.get(row.thread)?.settledAt).toBe(threads[at(row.thread)]!.settledAt);
      }
      // A row's disclosure counts exactly the children drawn in its tray.
      for (const row of drawn) {
        expect(trayCounts.get(row.thread)).toBe(drawn.filter((child) => child.parent === row.thread).length);
      }
      // A settled child stays inside its settled parent's tray; an unsettled
      // child detaches out of a settled parent's tray into Unpinned.
      for (const [i, node] of nodes.entries()) {
        if (node.parent >= 0 && inSettled(node.parent) && inSettled(i)) expect(displayParent(i)).toBe(id(node.parent));
        if (node.parent >= 0 && inSettled(node.parent) !== inSettled(i)) expect(displayParent(i)).toBeUndefined();
      }
      // Cached per-directory tray projections must match uncertified projection exactly.
      expect(draw(createNavigationQuerySnapshot(snapshot), { settled: "exclude" }))
        .toEqual({ drawn, trayCounts, projectedRows });
    }));
  });

  it("projects settledAt and advances rowRevision on settled root and ancestry rows", () => {
    // Shrunk counterexample: a settled parent with a settled child in Settled had
    // settledAt stripped by projectNavigationRow, so the renderer filtered out
    // every row under an expanded Settled divider.
    const nodes: NodeSpec[] = [
      { parent: -1, root: true, pinned: false, settled: true },
      { parent: 0, root: false, pinned: false, settled: true },
    ];
    const settledThreads = buildThreads(nodes, true);
    const unsettledThreads = buildThreads(nodes, false);
    const settledPage = entries(index(settledThreads), SECTIONS.settled);
    expect(settledPage).toHaveLength(1);
    expect(settledPage[0]!.row.settledAt).toBe(settledThreads[0]!.settledAt);
    const unsettledPage = entries(index(unsettledThreads), SECTIONS.unpinned);
    expect(unsettledPage[0]!.row.settledAt).toBeUndefined();
    expect(settledPage[0]!.row.rowRevision).not.toBe(unsettledPage[0]!.row.rowRevision);
    const ancestry = entries(index(settledThreads), {
      kind: "exact",
      identities: [{ backend: "codex", threadId: "t1" }],
      includeAncestry: true,
      ancestryScope: "directory",
    });
    expect(ancestry.map((entry) => ({ id: entry.row.id, settledAt: entry.row.settledAt }))).toEqual([
      { id: "t0", settledAt: settledThreads[0]!.settledAt },
      { id: "t1", settledAt: settledThreads[1]!.settledAt },
    ]);
  });

  it("counts the Settled section and its share of Unpinned on the project row", () => {
    fc.assert(fc.property(forests, (nodes) => {
      const snapshot = index(buildThreads(nodes, true));
      const row = directoryRow(snapshot);
      const { inSettled, rootOf, section, displayParent } = model(nodes);
      const all = nodes.map((_, i) => i);
      const underUnpinned = all.filter((i) => !nodes[rootOf(i)]!.pinned);
      const detachedUnpinnedUnderPinned = all.filter((i) => nodes[rootOf(i)]!.pinned && section(i) === "unpinned");
      const settledRoots = all.filter((i) => inSettled(i) && !displayParent(i));
      expect(row.unpinnedRootCount).toBe(all.filter((i) => nodes[i]!.root && !nodes[i]!.pinned).length);
      expect(row.unpinnedThreadCount).toBe(underUnpinned.length + detachedUnpinnedUnderPinned.length);
      if (settledRoots.length === 0) {
        expect(row).not.toHaveProperty("settledRootCount");
        expect(row).not.toHaveProperty("settledThreadCount");
      } else {
        expect(row.settledRootCount).toBe(settledRoots.length);
        expect(row.settledThreadCount).toBe(all.filter(inSettled).length);
        expect(row.settledUnpinnedRootCount).toBe(all.filter((i) => nodes[i]!.root && !nodes[i]!.pinned && nodes[i]!.settled).length);
        expect(row.settledUnpinnedThreadCount).toBe(underUnpinned.filter(inSettled).length);
      }
      // Settle Unpinned… lists exactly the Unpinned section's roots.
      expect(listNavigationDirectoryUnpinnedRoots(snapshot, "directory:/repo").map((thread) => thread.id))
        .toEqual(rootIds(snapshot, SECTIONS.unpinned));
    }));
  });

  it("opens a selected thread in the section that draws it", () => {
    fc.assert(fc.property(forests, fc.nat(), (nodes, pick) => {
      const snapshot = index(buildThreads(nodes, true));
      const { displayParent } = model(nodes);
      const selected = pick % nodes.length;
      const ancestry = entries(snapshot, { kind: "exact", identities: [{ backend: "codex", threadId: id(selected) }],
        includeAncestry: true, ancestryScope: "directory" });
      // The chain stops at the row the sidebar draws at the top of a section.
      const chain: string[] = [];
      for (let current: string | undefined = id(selected); current; current = displayParent(at(current))) chain.unshift(current);
      expect(ancestry.map((entry) => entry.row.id)).toEqual(chain);
      expect(ancestry[0]!.placement.kind).toBe("root");
    }));
  });

  it("lists a thread's whole tray, at every depth, as Settle's busy check needs", () => {
    fc.assert(fc.property(forests, fc.nat(), (nodes, pick) => {
      const target = pick % nodes.length;
      const below = (i: number): boolean => nodes[i]!.parent === target || (nodes[i]!.parent >= 0 && below(nodes[i]!.parent));
      const descendants = navigationThreadDescendantsResolver(index(buildThreads(nodes, true)))({ backend: "codex", threadId: id(target) });
      expect(descendants.map((thread) => thread.id).sort()).toEqual(nodes.flatMap((_, i) => below(i) ? [id(i)] : []).sort());
    }));
  });

  it("changes nothing for a profile that never settled (upgrade oracle)", () => {
    fc.assert(fc.property(forests, (nodes) => {
      const snapshot = index(buildThreads(nodes, false));
      for (const rootsQuery of ["all", "pinned", "unpinned"] as const) {
        const before = entries(snapshot, { ...directory, roots: rootsQuery });
        expect(entries(snapshot, { ...directory, roots: rootsQuery, settled: "exclude" })).toEqual(before);
        if (rootsQuery !== "pinned") expect(rootIds(snapshot, { ...directory, roots: rootsQuery, settled: "only" })).toEqual([]);
      }
      expect(draw(snapshot, { settled: "exclude" })).toEqual(draw(snapshot, {}));
      const row = directoryRow(snapshot);
      expect(row).not.toHaveProperty("settledRootCount");
      expect(row).not.toHaveProperty("settledCollapsed");
      expect(row.unpinnedRootCount).toBe(nodes.filter((node) => node.root && !node.pinned).length);
    }));
  });

  it("returns a settled sub-thread and its settled grandchild to its tray on Unsettle, with its parent link untouched", () => {
    // Root r → child c → grandchild g; settle c and g together, then unsettle them.
    const nodes: NodeSpec[] = [
      { parent: -1, root: true, pinned: false, settled: false },
      { parent: 0, root: false, pinned: false, settled: true },
      { parent: 1, root: false, pinned: false, settled: true },
    ];
    const settled = draw(index(buildThreads(nodes, true)), { settled: "exclude" }).drawn;
    expect(settled).toEqual([
      { thread: "t0", section: "unpinned" },
      { thread: "t1", section: "settled" },
      { thread: "t2", section: "settled", parent: "t1" },
    ]);
    const restored = draw(index(buildThreads(nodes, false)), { settled: "exclude" }).drawn;
    expect(restored).toEqual([
      { thread: "t0", section: "unpinned" },
      { thread: "t1", section: "unpinned", parent: "t0" },
      { thread: "t2", section: "unpinned", parent: "t1" },
    ]);
  });
});

/**
 * Two projects, with threads whose parent belongs to the other project, and
 * provider-native sub-agents in trays. A parent in another project leaves a
 * thread its own root here, so Settle splits each project by that project's
 * trays alone; a native sub-agent is never drawn or counted.
 */
type SpreadNode = NodeSpec & { dir: 0 | 1; native: boolean };

const spreadForests = fc.array(fc.record({
  parent: fc.nat(), root: fc.boolean(), pinned: fc.boolean(), settled: fc.boolean(),
  dir: fc.constantFrom(0 as const, 1 as const), native: fc.boolean(),
}), { minLength: 1, maxLength: 30, size: "max" }).map((nodes) => {
  const result: SpreadNode[] = [];
  nodes.forEach((node, index) => {
    const picked = index === 0 || node.root ? -1 : node.parent % index;
    // Native sub-agents are leaves: a thread never sits in one's tray.
    const parent = picked >= 0 && result[picked]!.native ? result[picked]!.parent : picked;
    // A native sub-agent sits in its parent's project and is never settled itself.
    const native = parent >= 0 && node.native;
    result.push({ ...node, root: parent < 0, parent, native,
      dir: native ? result[parent]!.dir : node.dir, settled: native ? false : node.settled });
  });
  return result;
});

const DIRS = ["/repo", "/other"] as const;
const dirKey = (dir: 0 | 1) => `directory:${DIRS[dir]}`;

function spreadIndex(nodes: readonly SpreadNode[]): NavigationSnapshot {
  const threads = nodes.map((node, index): NavigationThreadSummary => ({
    id: id(index), source: "codex", title: `Thread ${index}`, titleSource: "derived",
    createdAt: index + 1, updatedAt: index + 1,
    linkedDirectories: [{ id: DIRS[node.dir], kind: "local", label: DIRS[node.dir], path: DIRS[node.dir] }],
    inbox: { inInbox: false },
    ...(node.parent >= 0 ? { parentThreadId: id(node.parent) } : {}),
    ...(node.root && node.pinned ? { pinnedRank: String(1_000 + index) } : {}),
    ...(node.settled ? { settledAt: 50 + index } : {}),
    ...(node.native ? { codexNativeSubAgent: { depth: 1 } as never } : {}),
  }));
  return {
    backend: "all", fetchedAt: 1, unchanged: false, threads, inboxThreadKeys: [],
    directories: ([0, 1] as const).map((dir) => ({
      key: dirKey(dir), kind: "directory" as const, label: DIRS[dir], path: DIRS[dir],
      threadKeys: threads.filter((_, index) => nodes[index]!.dir === dir).map((thread) => `${thread.source}:${thread.id}`),
      needsAttentionCount: 0,
    })),
    launchpadDefaults: { backend: "codex", executionMode: "default" },
  };
}

function spreadModel(nodes: readonly SpreadNode[], dir: 0 | 1) {
  const parentIn = (index: number) => nodes[index]!.parent >= 0 && nodes[nodes[index]!.parent]!.dir === dir ? nodes[index]!.parent : -1;
  const inSettled = (index: number): boolean => nodes[index]!.settled && !(nodes[index]!.root && nodes[index]!.pinned);
  const detached = (index: number) => parentIn(index) >= 0 && inSettled(index) !== inSettled(parentIn(index));
  const displayParentIn = (index: number): number => detached(index) ? -1 : parentIn(index);
  const displayRootIn = (index: number): number => displayParentIn(index) >= 0 ? displayRootIn(displayParentIn(index)) : index;
  const rootIn = (index: number): number => parentIn(index) >= 0 ? rootIn(parentIn(index)) : index;
  const pinnedRoot = (index: number) => nodes[index]!.root && nodes[index]!.pinned;
  const members = nodes.flatMap((node, index) => node.dir === dir ? [index] : []);
  const ordinary = members.filter((index) => !nodes[index]!.native);
  return {
    parentIn, inSettled, rootIn, displayRootIn, pinnedRoot, members, ordinary,
    section: (index: number) => inSettled(index) ? "settled" : pinnedRoot(displayRootIn(index)) ? "pinned" : "unpinned",
    displayParent: (index: number) => displayParentIn(index) < 0 ? undefined : id(displayParentIn(index)),
  };
}

function drawSpread(snapshot: NavigationSnapshot, dir: 0 | 1) {
  const key = dirKey(dir);
  const sections = {
    pinned: { kind: "directory", directoryKey: key, roots: "pinned" },
    unpinned: { kind: "directory", directoryKey: key, roots: "unpinned", settled: "exclude" },
    settled: { kind: "directory", directoryKey: key, roots: "unpinned", settled: "only" },
  } as const;
  const drawn: Array<{ thread: string; section: keyof typeof sections; parent?: string }> = [];
  const trays = new Map<string, number>();
  const visit = (section: keyof typeof sections, entry: NavigationQueryEntry, parent?: string) => {
    drawn.push({ thread: entry.row.id, section, ...(parent ? { parent } : {}) });
    trays.set(entry.row.id, entry.row.ordinaryChildCount - (entry.row.settledChildCount ?? 0));
    for (const child of entries(snapshot, { kind: "children", parent: { backend: "codex", threadId: entry.row.id },
      directoryKey: key, settled: "exclude" })) visit(section, child, entry.row.id);
  };
  for (const section of Object.keys(sections) as Array<keyof typeof sections>) {
    for (const entry of entries(snapshot, sections[section])) if (entry.placement.kind === "root") visit(section, entry);
  }
  return { drawn, trays };
}

describe("Settled sections across projects", () => {
  it("keeps an unsettled unread child visible in every project and lens even when its parent is settled", () => {
    const root = { dir: 0 as const, root: true, parent: -1, native: false, pinned: false, settled: true };
    const snapshot = spreadIndex([root, { ...root, dir: 1, root: false, parent: 0, settled: false }]);
    snapshot.directories[0]!.threadKeys.push("codex:t1");
    snapshot.threads[1]!.inbox = { inInbox: true };
    expect(drawSpread(snapshot, 0).drawn.map((row) => ({ thread: row.thread, section: row.section }))).toEqual([
      { thread: "t1", section: "unpinned" },
      { thread: "t0", section: "settled" },
    ]);
    expect(drawSpread(snapshot, 1).drawn.map((row) => row.section)).toEqual(["unpinned"]);
    for (const lens of ["inbox", "recents", "attention"] as const) {
      const page = projectNavigationQuery({ index: snapshot, request: request({ kind: "lens", lens }) });
      expect(page.entries.map(({ row, placement }) => [row.id, placement.kind])).toEqual([["t1", "root"]]);
      expect(page.counts.review).toBe(1);
    }
  });

  it("files each project's threads by that project's trays, and never draws a native sub-agent", () => {
    fc.assert(fc.property(spreadForests, (nodes) => {
      const snapshot = spreadIndex(nodes);
      const visible = entries(snapshot, { kind: "lens", lens: "inbox" }).map(({ row }) => row.id).sort();
      expect(visible).toEqual(nodes.flatMap((node, i) =>
        !node.native && !spreadModel(nodes, node.dir).inSettled(i) ? [id(i)] : []).sort());
      const rows = projectNavigationQuery({ index: snapshot, request: request({ kind: "directory-index" }) }).directories!;
      for (const dir of [0, 1] as const) {
        const m = spreadModel(nodes, dir);
        const { drawn, trays } = drawSpread(snapshot, dir);
        expect([...drawn].sort((left, right) => at(left.thread) - at(right.thread))).toEqual(m.ordinary.map((index) => ({
          thread: id(index), section: m.section(index),
          ...(m.displayParent(index) ? { parent: m.displayParent(index) } : {}),
        })));
        for (const row of drawn) expect({ row: row.thread, tray: trays.get(row.thread) })
          .toEqual({ row: row.thread, tray: drawn.filter((child) => child.parent === row.thread).length });
        const directoryRow = rows.find((candidate) => candidate.key === dirKey(dir));
        if (!m.members.length) continue;
        const settledRoots = m.ordinary.filter((index) => m.inSettled(index) && !m.displayParent(index));
        const roots = m.members.filter((index) => m.parentIn(index) < 0);
        expect({ dir, unpinnedRootCount: directoryRow?.unpinnedRootCount, unpinnedThreadCount: directoryRow?.unpinnedThreadCount,
          settledRootCount: directoryRow?.settledRootCount, settledThreadCount: directoryRow?.settledThreadCount,
          settledUnpinnedRootCount: directoryRow?.settledUnpinnedRootCount, settledUnpinnedThreadCount: directoryRow?.settledUnpinnedThreadCount,
        }).toEqual({ dir,
          unpinnedRootCount: roots.filter((index) => !m.pinnedRoot(index)).length,
          unpinnedThreadCount: m.ordinary.filter((index) => !m.pinnedRoot(m.rootIn(index)) || (m.pinnedRoot(m.rootIn(index)) && m.section(index) === "unpinned")).length,
          ...(settledRoots.length ? {
            settledRootCount: settledRoots.length,
            settledThreadCount: m.ordinary.filter(m.inSettled).length,
            settledUnpinnedRootCount: roots.filter((index) => !m.pinnedRoot(index) && nodes[index]!.settled).length,
            settledUnpinnedThreadCount: m.ordinary.filter((index) => m.inSettled(index) && !m.pinnedRoot(m.rootIn(index))).length,
          } : { settledRootCount: undefined, settledThreadCount: undefined, settledUnpinnedRootCount: undefined, settledUnpinnedThreadCount: undefined }),
        });
      }
    }), { numRuns: Number(process.env.MBT_RUNS ?? 100) });
  });
});

it("keeps a settled, unread tray out of ordinary sidebar pages and their Attention badge", () => {
  const root = { root: true, parent: -1, pinned: false, settled: true };
  const nodes = [root, { ...root, root: false, parent: 0, settled: true }, { ...root, settled: false }];
  const snapshot = index(buildThreads(nodes, true).map((row) => ({ ...row, inbox: { inInbox: true } })));
  const identities = snapshot.threads.map((thread) => ({ backend: thread.source, threadId: thread.id }));
  const queries: NavigationQuery[] = [
    ...(["attention", "inbox", "recents"] as const).map((lens) => ({ kind: "lens" as const, lens })),
    { kind: "exact", identities, includeAncestry: true, settled: "exclude" },
  ];
  for (const query of queries) expect(entries(snapshot, query).map(({ row }) => row.id)).toEqual(["t2"]);
  expect(entries(snapshot, { kind: "children", parent: identities[0]!, settled: "exclude" })).toEqual([]);
  expect(projectNavigationQuery({ index: snapshot, request: request({ kind: "directory-index" }) }).counts.review).toBe(1);
});

function readTrayWithFiledChild() {
  const root = { root: true, parent: -1, pinned: false, settled: false };
  const snapshot = index(buildThreads([root, { ...root, root: false, parent: 0, settled: true }], true));
  const store = new NavigationQueryStore();
  return (query: NavigationQuery) => store.readPage({ scopeKey: "viewer", request: request(query), loadIndex: async () => snapshot });
}

it("accepts an unscoped active tray through the store", async () => {
  const read = readTrayWithFiledChild();
  const page = await read({ kind: "children", parent: { backend: "codex", threadId: "t0" }, settled: "exclude" });
  expect(page.entries).toEqual([]);
});

it("keeps a parent's disclosure count at zero when its only child is filed", async () => {
  const read = readTrayWithFiledChild();
  const queries: NavigationQuery[] = [
    { kind: "lens", lens: "inbox" }, { kind: "lens", lens: "recents" },
    { kind: "exact", identities: [{ backend: "codex", threadId: "t0" }], includeAncestry: true },
  ];
  for (const query of queries) expect((await read(query)).entries[0]?.row.ordinaryChildCount).toBe(0);
});
