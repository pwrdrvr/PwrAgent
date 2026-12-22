import * as subthreads from "@pwragent/shared/subthreads";
import { expect, it, vi } from "vitest";
import fc from "fast-check";
import type { NavigationQueryRequest, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { createNavigationQuerySnapshot, projectNavigationQuery, replaceNavigationQueryRows, type NavigationQueryIndex } from "../navigation-query-projection";
import { NavigationQueryStore } from "../navigation-query-store";

function inventory(projects: number[], parents: number[], ids?: string[]): NavigationQueryIndex {
  const threads: NavigationThreadSummary[] = projects.map((project, index) => ({
    id: ids?.[index] ?? `thread-${index}`, source: "codex", title: `Thread ${index}`, titleSource: "explicit",
    linkedDirectories: [{ id: `project-${project}`, kind: "local", label: `Project ${project}`, path: `/project-${project}` }],
    inbox: { inInbox: false },
    ...(parents[index]! >= 0 ? { parentThreadId: ids?.[parents[index]!] ?? `thread-${parents[index]}`, parentThreadBackend: "codex" as const } : {}),
  }));
  return { threads, directories: [...new Set(projects)].map((project) => ({
    key: `directory:/project-${project}`, kind: "directory", label: `Project ${project}`, path: `/project-${project}`,
    threadKeys: threads.filter((_, index) => projects[index] === project).map((thread) => `codex:${thread.id}`),
    needsAttentionCount: 0,
  })) };
}

function project(index: NavigationQueryIndex, query: NavigationQueryRequest["query"]) {
  return projectNavigationQuery({ index, request: { protocol: 2, consumer: "main-sidebar", query } });
}

// The inventory owns directory membership. Grouping must neither duplicate a
// thread into another directory nor remove the relationship from global lenses.
it("directory roots and child pages partition each project's membership", () => {
  fc.assert(fc.property(fc.array(fc.record({ project: fc.integer({ min: 0, max: 2 }),
    parent: fc.nat(30) }), { minLength: 2, maxLength: 16 }), (nodes) => {
    const projects = nodes.map((node) => node.project);
    const parents = nodes.map((node, index) => index === 0 ? -1 : node.parent % (index + 1) - 1);
    const index = { ...inventory(projects, parents), coverage: { state: "complete" as const }, observedAt: 1 };
    const certified = createNavigationQuerySnapshot(index);
    for (const directory of index.directories) {
      const memberIds = new Set(directory.threadKeys.map((key) => key.slice("codex:".length)));
      const roots = project(index, { kind: "directory", directoryKey: directory.key });
      const rendered = roots.entries.map(({ row }) => row.id);
      for (const parent of index.threads) {
        const query = { kind: "children" as const, parent: { backend: parent.source, threadId: parent.id },
          directoryKey: directory.key };
        const children = project(index, query);
        expect(project(certified, query)).toEqual(children);
        const expected = memberIds.has(parent.id)
          ? index.threads.filter((thread) => memberIds.has(thread.id) && thread.parentThreadId === parent.id) : [];
        expect(children.entries.map(({ row }) => row.id).sort()).toEqual(expected.map((thread) => thread.id).sort());
        rendered.push(...children.entries.map(({ row }) => row.id));
      }
      expect(rendered.sort()).toEqual([...memberIds].sort());
      for (const { row } of roots.entries) {
        expect(row.ordinaryChildCount).toBe(index.threads.filter((thread) => memberIds.has(thread.id)
          && thread.parentThreadId === row.id).length);
      }
      for (const row of index.threads.filter((thread) => memberIds.has(thread.id))) {
        const selection = project(index, { kind: "exact", identities: [{ backend: row.source, threadId: row.id }],
          includeAncestry: true, ancestryScope: "directory" });
        expect(selection.entries.every((entry) => memberIds.has(entry.row.id))).toBe(true);
        expect(selection.selectionDirectory?.key).toBe(directory.key);
        expect(selection.entries.at(-1)?.row.id).toBe(row.id);
      }
    }
    for (const parent of index.threads) {
      expect(project(index, { kind: "children", parent: { backend: parent.source, threadId: parent.id } }).entries
        .map(({ row }) => row.id).sort()).toEqual(index.threads.filter((thread) => thread.parentThreadId === parent.id)
        .map((thread) => thread.id).sort());
    }
    // Change both relationship and activity after creating the tray cache.
    // Revisit the old and new observations through the same owner projector.
    const last = index.threads.length - 1;
    const changed = { ...index.threads[last]!, parentThreadId: "thread-0", threadStatus: "active" as const };
    const successor = replaceNavigationQueryRows(certified, new Map([[last, changed]]), new Set(), 2, new Map());
    const rawSuccessor = { ...index, threads: [...index.threads.slice(0, last), changed], observedAt: 2 };
    const query = { kind: "children" as const, parent: { backend: "codex" as const, threadId: "thread-0" },
      directoryKey: `directory:/project-${projects[0]}` };
    expect(project(successor, query)).toEqual(project(rawSuccessor, query));
    expect(project(certified, query)).toEqual(project(index, query));
  }));
});

it("shares a project scan across two trays and refreshes their counts once on the next observation", async () => {
  const raw = { ...inventory([0, 0, 0, 0], [-1, 0, -1, 2]), observedAt: 1 };
  let scopedVisits = 0;
  let candidateVisits = 0;
  let index = createNavigationQuerySnapshot(raw, (stage, rows) => {
    if (stage === "children") scopedVisits += rows;
    if (stage === "tray-candidates") candidateVisits += rows;
  });
  const store = new NavigationQueryStore();
  const read = (parent: string) => store.readPage({ incremental: true, scopeKey: "viewer", loadIndex: async () => index,
    request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer",
      query: { kind: "children", parent: { backend: "codex", threadId: parent }, directoryKey: "directory:/project-0" } } });
  const readTrays = () => Promise.all([read("thread-0"), read("thread-2")]);
  scopedVisits = 0; // The initial global counts are separate from this project's scope.
  const before = await readTrays();
  expect(before.map((page) => page.entries.map(({ row }) => row.id))).toEqual([["thread-1"], ["thread-3"]]);
  expect(scopedVisits).toBe(4);
  expect(candidateVisits).toBe(2);
  await readTrays();
  expect(scopedVisits).toBe(4);
  expect(candidateVisits).toBe(4);

  const started = { ...raw.threads[1]!, threadStatus: "active" as const };
  index = replaceNavigationQueryRows(index, new Map([[1, started]]), new Set(), 2, new Map());
  const after = await readTrays();
  expect(after.map((page) => page.selectionDirectory?.counts.active)).toEqual([1, 1]);
  expect(after.map((page) => page.counts.active)).toEqual([1, 0]);
  expect(scopedVisits).toBe(8);
  expect(candidateVisits).toBe(6);
});

it("shares settled tray exclusions across open trays and invalidates them on row updates", async () => {
  // 16 groups x 4 threads = 64 threads in one project:
  // group g has root (4g), mid (4g+1 -> 4g), leaf (4g+2 -> 4g+1), sib (4g+3 -> 4g).
  const groups = 16;
  const projects = Array.from({ length: groups * 4 }, () => 0);
  const parents = Array.from({ length: groups * 4 }, (_, index) => {
    const offset = index % 4;
    if (offset === 0) return -1;
    if (offset === 2) return index - 1;
    return index - offset;
  });
  const base = inventory(projects, parents);
  // Settle a grandchild (leaf-0), a child (sib-1), and a root (root-2).
  const rawThreads = base.threads.map((thread, index) => (
    index === 2 || index === 7 || index === 8 ? { ...thread, settledAt: 100 + index } : thread
  ));
  const raw: NavigationQueryIndex = { ...base, threads: rawThreads, observedAt: 1 };
  let scopedVisits = 0;
  let index = createNavigationQuerySnapshot(raw, (stage, rows) => {
    if (stage === "children") scopedVisits += rows;
  });
  const store = new NavigationQueryStore();
  const trayParents = Array.from({ length: groups }, (_, g) => [`thread-${4 * g}`, `thread-${4 * g + 1}`]).flat();
  const readSettledExcluded = (parent: string) => store.readPage({
    incremental: true,
    scopeKey: "viewer",
    loadIndex: async () => index,
    request: {
      protocol: 2,
      consumer: "main-sidebar",
      inventory: "viewer",
      query: { kind: "children", parent: { backend: "codex", threadId: parent }, directoryKey: "directory:/project-0", settled: "exclude" },
    },
  });

  scopedVisits = 0;
  const initialPages = await Promise.all(trayParents.map((parent) => readSettledExcluded(parent)));
  // 32 open trays share one O(M) project scan instead of rescanning M per tray.
  expect(scopedVisits).toBe(rawThreads.length);
  for (const [i, parent] of trayParents.entries()) {
    const query = { kind: "children" as const, parent: { backend: "codex" as const, threadId: parent },
      directoryKey: "directory:/project-0", settled: "exclude" as const };
    const oracle = project(raw, query);
    expect(initialPages[i]!.entries).toEqual(oracle.entries);
  }
  expect(initialPages[0]!.entries.map(({ row }) => [row.id, row.settledChildCount])).toEqual([["thread-1", 1], ["thread-3", undefined]]);
  expect(initialPages[1]!.entries.map(({ row }) => row.id)).toEqual([]);
  expect(initialPages[2]!.entries.map(({ row }) => row.id)).toEqual(["thread-5"]);

  // Settle sib-0 (index 3) and unsettle leaf-0 (index 2); verify cache invalidation and single rescan.
  const settledSib0 = { ...rawThreads[3]!, settledAt: 200 };
  const { settledAt: _cleared, ...unsettledLeaf0 } = rawThreads[2]!;
  const previousSnapshot = index;
  index = replaceNavigationQueryRows(index, new Map([[2, unsettledLeaf0], [3, settledSib0]]), new Set(), 2, new Map());
  const rawSuccessor: NavigationQueryIndex = {
    ...raw,
    threads: rawThreads.map((thread, i) => i === 2 ? unsettledLeaf0 : i === 3 ? settledSib0 : thread),
    observedAt: 2,
  };
  const nextPages = await Promise.all(trayParents.map((parent) => readSettledExcluded(parent)));
  expect(scopedVisits).toBe(rawThreads.length * 2);
  for (const [i, parent] of trayParents.entries()) {
    const query = { kind: "children" as const, parent: { backend: "codex" as const, threadId: parent },
      directoryKey: "directory:/project-0", settled: "exclude" as const };
    expect(nextPages[i]!.entries).toEqual(project(rawSuccessor, query).entries);
    // The prior immutable observation still matches the original state.
    expect(project(previousSnapshot, query).entries).toEqual(project(raw, query).entries);
  }
  expect(nextPages[0]!.entries.map(({ row }) => [row.id, row.settledChildCount])).toEqual([["thread-1", undefined]]);
  expect(nextPages[1]!.entries.map(({ row }) => row.id)).toEqual(["thread-2"]);
});

it("pages scoped children independently from the global group", async () => {
  const index = inventory([0, 0, 1, 0, 1], [-1, 0, 0, 0, 0]);
  const store = new NavigationQueryStore();
  const scoped: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", pageSize: 1,
    query: { kind: "children", parent: { backend: "codex", threadId: "thread-0" }, directoryKey: "directory:/project-0" } };
  const read = (request: NavigationQueryRequest) => store.readPage({ scopeKey: "viewer", request, loadIndex: async () => index });
  const first = await read(scoped);
  const global = await read({ ...scoped, pageSize: 10,
    query: { kind: "children", parent: { backend: "codex", threadId: "thread-0" } } });
  const next = await read({ ...scoped, cursor: first.nextCursor });
  expect(global.entries.map(({ row }) => row.id).sort()).toEqual(["thread-1", "thread-2", "thread-3", "thread-4"]);
  expect([...first.entries, ...next.entries].map(({ row }) => row.id).sort()).toEqual(["thread-1", "thread-3"]);
  expect(first.queryKey).not.toBe(global.queryKey);
  expect(first.selectionDirectory?.key).toBe("directory:/project-0");
  expect(next.complete).toBe(true);
  expect(next.nextCursor).toBeUndefined();
});

it("counts settled children in selected directory ancestry and omits them from active draft ancestry", async () => {
  const backend = "acp:antigravity" as const;
  const base = inventory([0, 0, 0, 0, 0, 0], [-1, 0, 0, 0, 0, 0]);
  const index = createNavigationQuerySnapshot({
    ...base,
    observedAt: 40,
    threads: base.threads.map((thread) => thread.parentThreadId
      ? { ...thread, source: backend, parentThreadBackend: backend, settledAt: 10 }
      : { ...thread, source: backend }),
    directories: base.directories.map((directory) => ({ ...directory,
      threadKeys: directory.threadKeys.map((key) => key.replace(/^codex:/, `${backend}:`)),
    })),
  });
  const store = new NavigationQueryStore();
  const query = { kind: "exact" as const, identities: [{ backend, threadId: "thread-0" }], includeAncestry: true };
  const read = (query: NavigationQueryRequest["query"]) => store.readPage({ scopeKey: "viewer", loadIndex: async () => index,
    request: { protocol: 2, inventory: "viewer", consumer: "main-sidebar", query } });
  const selected = await read({ ...query, ancestryScope: "directory" });
  const draft = await read({ ...query, settled: "exclude", resolveFromOwners: true });
  expect(selected.selectionDirectory?.key).toBe(index.directories[0]?.key);
  expect(selected.observation).toBe(draft.observation);
  expect(selected.entries[0]?.row).toMatchObject({ ordinaryChildCount: 5, settledChildCount: 5 });
  expect(draft.entries[0]?.row.ordinaryChildCount).toBe(0);
});

it("keeps a cross-project audit and its fixes in their own directory", () => {
  const index = inventory([0, 1, 1], [-1, 0, 1]);
  const root = { backend: "codex" as const, threadId: "thread-0" };
  const query = { kind: "children" as const, parent: root, directoryKey: "directory:/project-0" };
  expect(project(index, query).entries).toEqual([]);
  expect(project(index, { kind: "directory", directoryKey: "directory:/project-0" }).entries[0]?.row.ordinaryChildCount).toBe(0);
  const ownRoots = project(index, { kind: "directory", directoryKey: "directory:/project-1" });
  expect(ownRoots.entries.map(({ row }) => row.id)).toEqual(["thread-1"]);
  expect(ownRoots.entries[0]?.row.parentThreadId).toBe("thread-0");
  expect(project(index, { kind: "children", parent: root }).entries.map(({ row }) => row.id)).toEqual(["thread-1"]);
});

it.each([undefined, 123])("preserves sibling positions across inventory refreshes with tied creation time %s", (createdAt) => {
  // Distinct opaque IDs can have the same Unicode collation weight.
  const index = inventory([0, 0, 0], [-1, 0, 0], ["thread-0", "\u00e9", "e\u0301"]);
  for (const child of index.threads.slice(1)) child.createdAt = createdAt;
  const parent = { backend: "codex" as const, threadId: "thread-0" };
  const page = project(index, { kind: "children", parent, directoryKey: "directory:/project-0" });
  const refreshed = { ...index, threads: [...index.threads].reverse() };
  expect(page.entries).toHaveLength(2);
  for (const [position, { row }] of page.entries.entries()) {
    const selected = project(refreshed, { kind: "exact", identities: [{ backend: row.source, threadId: row.id }] });
    expect(selected.entries[0]?.siblingOrder).toBe(position);
  }
});

it("sorts a tray once across selections, activity updates and inventory permutations", async () => {
  const raw = inventory([0, 0, 0], [-1, 0, 0]);
  let index = createNavigationQuerySnapshot(raw);
  const store = new NavigationQueryStore();
  const read = (query: NavigationQueryRequest["query"]) => store.readPage({
    scopeKey: "remote-viewer", loadIndex: async () => index,
    request: { protocol: 2, consumer: "main-sidebar", inventory: "owner", query },
  });
  const parent = { backend: "codex" as const, threadId: "thread-0" };
  const children = () => read({ kind: "children", parent, directoryKey: "directory:/project-0" });
  const select = async (threadId: string) => (await read({ kind: "exact",
    identities: [{ backend: "codex", threadId }] })).entries[0]?.siblingOrder;
  const sort = vi.spyOn(subthreads, "sortSubthreadSummaries");
  try {
    expect((await children()).entries.map(({ row }) => row.id)).toEqual(["thread-1", "thread-2"]);
    expect(await select("thread-2")).toBe(1);
    index = replaceNavigationQueryRows(index, new Map([[1, { ...index.threads[1]!, threadStatus: "active" }]]),
      new Set(), 2, new Map());
    expect(await select("thread-1")).toBe(0);
    index = createNavigationQuerySnapshot({ ...index, threads: [...index.threads].reverse() }, undefined, undefined, index);
    expect(await select("thread-2")).toBe(1);
    expect(sort).toHaveBeenCalledTimes(1);
    index = replaceNavigationQueryRows(index, new Map([[2, { ...index.threads[2]!, subthreadOrder: ["thread-2"] }]]),
      new Set(), 3, new Map());
    expect(await select("thread-2")).toBe(0);
    expect((await children()).entries.map(({ row }) => row.id)).toEqual(["thread-2", "thread-1"]);
    expect(sort).toHaveBeenCalledTimes(2);
  } finally {
    sort.mockRestore();
  }
});

// The native owner's complete child query is the ordering oracle. Exact
// metadata batches must retain that order even when most siblings are absent.
it("gives exact owner rows their position in the native parent's complete child order", () => {
  fc.assert(fc.property(fc.uniqueArray(fc.integer(), { minLength: 2, maxLength: 32 }), (permutation) => {
    const index = inventory(Array(permutation.length + 1).fill(0), [-1, ...permutation.map(() => 0)]);
    const parent = index.threads[0]!;
    index.threads.slice(1).forEach((thread, position) => { thread.createdAt = position % 3; });
    parent.subthreadOrder = permutation.map((value, position) => ({ value, id: index.threads[position + 1]!.id }))
      .sort((a, b) => a.value - b.value).filter((_, position) => position % 3 !== 0).map(({ id }) => id);
    const oracle = project(index, { kind: "children", parent: { backend: "codex", threadId: parent.id } });
    const refreshed = { ...index, threads: [parent, ...permutation.map((value, position) =>
      ({ value, thread: index.threads[position + 1]! })).sort((a, b) => a.value - b.value).map(({ thread }) => thread)] };
    for (let offset = 1; offset < index.threads.length; offset += 3) {
      const query = { kind: "exact" as const, identities: index.threads.slice(offset, offset + 3)
        .map((thread) => ({ backend: thread.source, threadId: thread.id })) };
      const owner = projectNavigationQuery({ index: refreshed, request: { protocol: 2, inventory: "owner", consumer: "main-sidebar", query } });
      for (const entry of owner.entries) {
        expect(entry.siblingOrder).toBe(oracle.entries.findIndex(({ row }) => row.id === entry.row.id));
      }
      expect(project(index, query).entries).toEqual(owner.entries);
      const viewer = projectNavigationQuery({ index, request: { protocol: 2, inventory: "viewer", consumer: "main-sidebar", query } });
      expect(viewer.entries.every((entry) => entry.siblingOrder === undefined)).toBe(true);
    }
  }));
});

it("reports the in-project ancestors of a selected snoozed root before its tray splits", () => {
  const index = inventory([1, 0, 0, 0], [-1, 0, 1, 2]);
  index.threads[3]!.snoozedUntil = 100;
  const exact = (threadId: string) => project({ ...index, evaluatedAt: 50 }, {
    kind: "exact", identities: [{ backend: "codex", threadId }], includeAncestry: true, ancestryScope: "directory",
  }).entries;
  const detached = exact("thread-3");
  expect(detached.map(({ row }) => row.id)).toEqual(["thread-3"]);
  expect(detached[0]!.placement).toEqual({ kind: "root", directoryAncestors: [
    { backend: "codex", threadId: "thread-2" }, { backend: "codex", threadId: "thread-1" },
  ] });
  expect(exact("thread-1")[0]!.placement).toEqual({ kind: "root", directoryAncestors: [] });
});
