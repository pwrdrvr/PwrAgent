import fc from "fast-check";
import { expect, it } from "vitest";
import type {
  NavigationQuery,
  NavigationReactionFilter,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  createNavigationQuerySnapshot,
  projectNavigationQuery,
  replaceNavigationQueryRows,
  type NavigationQueryIndex,
} from "../navigation-query-projection";
import { NavigationQueryStore } from "../navigation-query-store";

// The rule: an emoji-filtered lens lists exactly the unfiltered lens's
// threads that the chips admit (includes OR, an exclude always hides), in
// the same order, and every chip's count is the number of unfiltered lens
// threads carrying that emoji, whatever is selected. The oracle is the
// unfiltered lens plus a predicate written from the raw reaction lists.

const EMOJI = ["👀", "🔥", "🧊", "✅"] as const;
type Spec = { reactions: string[]; pinned: boolean; unread: boolean; turn: boolean; updatedAt: number; createdAt: number };
const spec: fc.Arbitrary<Spec> = fc.record({
  reactions: fc.uniqueArray(fc.constantFrom(...EMOJI), { maxLength: 3 }),
  pinned: fc.boolean(),
  unread: fc.boolean(),
  turn: fc.boolean(),
  updatedAt: fc.integer({ min: 1, max: 40 }),
  createdAt: fc.integer({ min: 1, max: 40 }),
});
const filter: fc.Arbitrary<NavigationReactionFilter> = fc.record({
  include: fc.uniqueArray(fc.constantFrom(...EMOJI), { maxLength: 2 }),
  exclude: fc.uniqueArray(fc.constantFrom(...EMOJI), { maxLength: 2 }),
});

function thread(node: Spec, index: number): NavigationThreadSummary {
  return {
    id: `thread-${index}`, source: "codex", title: `Thread ${index}`, titleSource: "explicit",
    linkedDirectories: [], updatedAt: node.updatedAt, createdAt: node.createdAt,
    threadStatus: node.turn ? "active" : "idle",
    inbox: { inInbox: node.unread, lastSeenAt: 0 },
    ...(node.reactions.length ? { reactions: node.reactions } : {}),
    ...(node.pinned ? { pinnedRank: `r${index.toString().padStart(3, "0")}` } : {}),
  };
}

function admits(carried: readonly string[], selection: NavigationReactionFilter): boolean {
  const exclude = selection.exclude ?? [];
  const include = (selection.include ?? []).filter((emoji) => !exclude.includes(emoji));
  return !carried.some((emoji) => exclude.includes(emoji))
    && (include.length === 0 || include.some((emoji) => carried.includes(emoji)));
}

const read = (index: NavigationQueryIndex, query: NavigationQuery) => projectNavigationQuery({ index,
  request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer", query, pageSize: 100 } });
const ids = (page: { entries: { row: { id: string } }[] }) => page.entries.map(({ row }) => row.id);

function check(nodes: Spec[], selection: NavigationReactionFilter): void {
  const index: NavigationQueryIndex = { threads: nodes.map(thread), directories: [] };
  const carried = (id: string) => nodes[Number(id.slice("thread-".length))]!.reactions;
  for (const lens of ["attention", "inbox", "recents"] as const) {
    const whole = read(index, { kind: "lens", lens });
    const filtered = read(index, { kind: "lens", lens, reactions: selection });
    expect(ids(filtered), lens).toEqual(ids(whole).filter((id) => admits(carried(id), selection)));
    if (lens === "attention") {
      // The card's counts ride the always-read index page: every Attention
      // member carrying each emoji, whatever is selected.
      const expected = new Map<string, number>();
      for (const id of ids(whole)) for (const emoji of carried(id)) expected.set(emoji, (expected.get(emoji) ?? 0) + 1);
      const facets = read(index, { kind: "directory-index" }).attentionReactionFacets;
      expect(new Map(facets?.map((facet) => [facet.emoji, facet.count]))).toEqual(expected);
      continue;
    }
    for (const roots of ["pinned", "unpinned"] as const) {
      const split = read(index, { kind: "lens", lens, roots, reactions: selection });
      expect(ids(split), `${lens} ${roots}`)
        .toEqual(ids(read(index, { kind: "lens", lens, roots })).filter((id) => admits(carried(id), selection)));
    }
  }
}

it("filters every lens and split to exactly the threads the chips admit", () => {
  fc.assert(fc.property(fc.array(spec, { maxLength: 30 }), filter, check));
});

it("hides a thread that carries an excluded emoji even when it also carries an included one", () => {
  check([
    { reactions: ["👀", "🧊"], pinned: false, unread: true, turn: false, updatedAt: 2, createdAt: 1 },
    { reactions: ["👀"], pinned: true, unread: false, turn: true, updatedAt: 1, createdAt: 2 },
    { reactions: [], pinned: false, unread: true, turn: false, updatedAt: 3, createdAt: 3 },
  ], { include: ["👀"], exclude: ["🧊"] });
});

it("filters the retained Attention page the sidebar reads incrementally", async () => {
  await fc.assert(fc.asyncProperty(fc.array(spec, { maxLength: 20 }), filter, async (nodes, selection) => {
    const index = createNavigationQuerySnapshot({ threads: nodes.map(thread), directories: [], observedAt: 1 });
    const store = new NavigationQueryStore();
    const page = await store.readPage({ incremental: true, scopeKey: "viewer", loadIndex: async () => index,
      request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer", pageSize: 100,
        query: { kind: "lens", lens: "attention", reactions: selection } } });
    const members = nodes.flatMap((node, position) => (node.unread || node.turn) && admits(node.reactions, selection)
      ? [`thread-${position}`] : []);
    expect(ids(page).sort()).toEqual(members.sort());
  }), { numRuns: 25 });
});

it("lists a thread in a filtered Updated lens as soon as it gains the emoji", () => {
  // A reaction edit keeps the lens's time order, and a time-ordered lens
  // reuses its previous ordered entries while that order holds. A filtered
  // lens must not: its membership changed, so the new thread would be missed.
  const nodes: Spec[] = [
    { reactions: ["👀"], pinned: false, unread: false, turn: false, updatedAt: 3, createdAt: 1 },
    { reactions: [], pinned: false, unread: false, turn: false, updatedAt: 2, createdAt: 2 },
  ];
  const request = { protocol: 2 as const, consumer: "main-sidebar" as const, inventory: "viewer" as const, pageSize: 100,
    query: { kind: "lens" as const, lens: "inbox" as const, reactions: { include: ["👀"] } } };
  const first = createNavigationQuerySnapshot({ threads: nodes.map(thread), directories: [], observedAt: 1 });
  const previousSources = { entries: new WeakMap() };
  expect(ids(projectNavigationQuery({ index: first, request, entrySources: previousSources }))).toEqual(["thread-0"]);
  const next = replaceNavigationQueryRows(first, new Map([[1, { ...first.threads[1]!, reactions: ["👀"] }]]), new Set(), 2, new Map());
  const after = projectNavigationQuery({ index: next, request, entrySources: { entries: new WeakMap() }, previousSources });
  expect(ids(after)).toEqual(["thread-0", "thread-1"]);
  expect(projectNavigationQuery({ index: next, request: { ...request, query: { kind: "directory-index" } } })
    .attentionReactionFacets).toEqual([]);
});

it("refuses a malformed emoji filter", async () => {
  const store = new NavigationQueryStore();
  const index: NavigationQueryIndex = { threads: [], directories: [] };
  const readPage = (reactions: unknown) => store.readPage({ scopeKey: "viewer", loadIndex: async () => index,
    request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer",
      query: { kind: "lens", lens: "inbox", reactions: reactions as NavigationReactionFilter } } });
  await expect(readPage({ include: "👀" })).rejects.toMatchObject({ code: "navigation_invalid_request" });
  await expect(readPage({ include: [42] })).rejects.toMatchObject({ code: "navigation_invalid_request" });
  await expect(readPage({ include: Array.from({ length: 40 }, (_, position) => `e${position}`) }))
    .rejects.toMatchObject({ code: "navigation_invalid_request" });
  await expect(readPage({ include: ["👀"], exclude: ["🧊"] })).resolves.toBeDefined();
});

it("draws a matching child as its own row when the emoji filter leaves out its parent", () => {
  // Filed under a parent that is not on the page, the child would never
  // render while its chip still counted it.
  const parent = thread({ reactions: [], pinned: false, unread: false, turn: false, updatedAt: 2, createdAt: 1 }, 0);
  const child = { ...thread({ reactions: ["👀"], pinned: false, unread: false, turn: false, updatedAt: 3, createdAt: 2 }, 1),
    parentThreadId: parent.id, parentThreadBackend: "codex" as const };
  const index: NavigationQueryIndex = { threads: [parent, child], directories: [] };
  const queries: NavigationQuery[] = [
    { kind: "lens", lens: "inbox", reactions: { include: ["👀"] } },
    { kind: "lens", lens: "recents", roots: "unpinned", reactions: { include: ["👀"] } },
  ];
  for (const query of queries) {
    const page = read(index, query);
    expect(ids(page), JSON.stringify(query)).toEqual(["thread-1"]);
    expect(page.entries[0]!.placement, JSON.stringify(query)).toEqual({ kind: "root" });
  }
  // Unfiltered, the child stays in its parent's tray.
  expect(read(index, { kind: "lens", lens: "inbox" }).entries.find(({ row }) => row.id === "thread-1")?.placement.kind)
    .toBe("child");
});

it("counts the card's emoji over Attention alone, from the index page every lens reads", () => {
  const nodes: Spec[] = [
    { reactions: ["👀"], pinned: false, unread: true, turn: false, updatedAt: 3, createdAt: 1 },
    { reactions: ["👀", "🔥"], pinned: false, unread: false, turn: true, updatedAt: 2, createdAt: 2 },
    // Out of Attention: idle and read. Its emoji are not the card's.
    { reactions: ["🧊"], pinned: false, unread: false, turn: false, updatedAt: 1, createdAt: 3 },
  ];
  const index: NavigationQueryIndex = { threads: nodes.map(thread), directories: [] };
  expect(read(index, { kind: "directory-index" }).attentionReactionFacets)
    .toEqual([{ emoji: "👀", count: 2 }, { emoji: "🔥", count: 1 }]);
  // Lens pages and other consumers carry none.
  expect(read(index, { kind: "lens", lens: "attention" }).attentionReactionFacets).toBeUndefined();
  expect(projectNavigationQuery({ index, request: { protocol: 2, consumer: "agent-tool", inventory: "owner",
    query: { kind: "directory-index" }, pageSize: 100 } }).attentionReactionFacets).toBeUndefined();
});
