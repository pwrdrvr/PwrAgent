import { expect, it } from "vitest";
import { NAVIGATION_QUERY_MAX_PAGE_ROWS } from "@pwragent/shared/contracts/navigation";
import type {
  NavigationDirectoryRow,
  NavigationIdentity,
  NavigationQueryPage,
} from "@pwragent/shared/contracts/navigation";
import {
  addVisibleMountedOwnerDemand,
  buildNavigationWindowDemand,
  DIRECTORY_FILTER_INDEX_RESOURCE_ID,
  DRAFT_REACTIONS_RESOURCE_PREFIX,
  PINNED_GROUP_RESOURCE_ID,
  projectDisclosedNavigationParents,
  visibleDisclosedNavigationParents,
} from "../navigation-window-demand";
import { navigationIdentityKey } from "../navigation-query-state";
import type { NavigationPresentedThread } from "../navigation-loaded-rows";

const directories: NavigationDirectoryRow[] = Array.from({ length: 100 }, (_, index) => ({
  key: `directory:${index}`, kind: "directory", label: `Project ${index}`,
  counts: { total: 1000, active: 10, unread: 12, review: 2 }, pinnedRootCount: 3, unpinnedRootCount: 997,
  launchpadPresent: true,
}));
const base = { browseMode: "directories" as const, attentionView: { id: "window", promoteOnTurnEnd: true }, directories,
  expandedByKey: {}, unpinnedExpandedByKey: {} };

it("retains disclosure identities across metadata changes and replaces them for membership and owner changes", () => {
  const thread: NavigationPresentedThread = { id: "parent", source: "codex", title: "Parent", titleSource: "explicit",
    linkedDirectories: [], inbox: { inInbox: true }, ordinaryChildCount: 1 };
  const project = (row: NavigationPresentedThread, previous: readonly NavigationIdentity[]) =>
    projectDisclosedNavigationParents(new Map([[row.id, row]]), previous);
  const first = project(thread, []);
  expect(first).toEqual([{ backend: "codex", threadId: "parent" }]);
  expect(project({ ...thread, title: "Renamed", threadStatus: "active", ordinaryChildCount: 2 }, first)).toBe(first);
  expect(project({ ...thread, subthreadsCollapsed: true }, first)).toEqual([]);
  expect(project({ ...thread, ordinaryChildCount: 0 }, first)).toEqual([]);
  // A zero from another directory is not directory disclosure state. Its
  // visible collection separately decides whether this candidate has children.
  expect(projectDisclosedNavigationParents(new Map([[thread.id, { ...thread, ordinaryChildCount: 0 }]]), first, true)).toBe(first);
  expect(project({ ...thread, source: "acp:grok" }, first)).toEqual([{ backend: "acp:grok", threadId: "parent" }]);
  const remote: NavigationPresentedThread = { ...thread, federation: { instanceLabel: "Peer", peerStatus: "connected",
    ref: { backend: "codex", threadId: thread.id, target: { scope: "remote", instanceId: "peer" } } } };
  const remoteRefs = project(remote, first);
  expect(remoteRefs).toEqual([{ backend: "codex", threadId: "parent", ownerInstanceId: "peer" }]);
  expect(project({ ...remote, federation: { ...remote.federation!, peerStatus: "disconnected" } }, remoteRefs)).toBe(remoteRefs);
  expect(project(thread, remoteRefs)).toEqual(first);
});

it("cold navigation fetches only visible membership and collapsed directories use counts only", () => {
  expect([...buildNavigationWindowDemand(base).keys()]).toEqual(["directory-index"]);
  const demand = buildNavigationWindowDemand({ ...base, expandedByKey: { "directory:42": true } });
  expect([...demand.keys()]).toEqual(["directory-index", "directory-pins:directory:42", "directory:directory:42"]);
  expect(demand.get("directory:directory:42")).toMatchObject({ pageSize: 10, query: { kind: "directory", directoryKey: "directory:42", roots: "unpinned" } });
});

it("selection can survive an unloaded project and explicit collapse overrides automatic reveal", () => {
  const selectedRef = { backend: "codex" as const, threadId: "off-page" };
  const demand = buildNavigationWindowDemand({ ...base, selectedRef, selectedDirectoryKeys: ["directory:42"], expandedByKey: { "directory:42": false } });
  expect([...demand.keys()]).toEqual(["directory-index", "selected-context"]);
  expect(demand.get("selected-context")?.query).toEqual({ kind: "exact", identities: [selectedRef], includeAncestry: true, ancestryScope: "directory" });
});

it("unpinned disclosure and child disclosure create independent explicit demand", () => {
  const parent = { backend: "codex" as const, threadId: "parent" };
  const demand = buildNavigationWindowDemand({ ...base, expandedByKey: { "directory:42": true },
    unpinnedExpandedByKey: { "directory:42": false }, disclosedParents: [parent] });
  expect(demand.get("directory-pins:directory:42")?.query).toMatchObject({ roots: "pinned" });
  expect([...demand.values()].find((value) => value.query.kind === "children")).toMatchObject({ pageSize: 10, query: { kind: "children", parent } });
});

it("changing lens removes directory membership demand while preserving owner Attention session", () => {
  const demand = buildNavigationWindowDemand({ ...base, browseMode: "attention", expandedByKey: { "directory:42": true } });
  expect([...demand.keys()]).toEqual(["directory-index", "lens"]);
  expect(demand.get("lens")).toMatchObject({ pageSize: 100, attentionView: base.attentionView, query: { kind: "lens", lens: "attention" } });
});

it("Attention asks for its whole queue while browsing lenses keep a short first page", () => {
  for (const browseMode of ["inbox", "recents"] as const) {
    expect(buildNavigationWindowDemand({ ...base, browseMode }).get("lens")).toMatchObject({ pageSize: 10, query: { kind: "lens", lens: browseMode } });
  }
  expect(buildNavigationWindowDemand({ ...base, browseMode: "attention" }).get("lens")?.pageSize).toBe(NAVIGATION_QUERY_MAX_PAGE_ROWS);
});


it("waits for selected ancestry before opening its root directory range", () => {
  const selectedRef = { backend: "codex" as const, threadId: "child" };
  const pending = { ...base, selectedRef, selectedDirectoryKeys: ["directory:42"], selectedContextReady: false };
  expect([...buildNavigationWindowDemand(pending).keys()]).toEqual(["directory-index", "selected-context"]);
  const root = { backend: "codex" as const, threadId: "off-page-root" };
  const ready = buildNavigationWindowDemand({ ...pending, selectedContextReady: true, selectedRootRef: root });
  expect(ready.get("directory:directory:42")).toMatchObject({ pageSize: 10 });
  expect(ready.get("directory:directory:42")?.anchor).toBeUndefined();
});

it("routes disclosed children to their explicit owners", () => {
  const remote = { backend: "codex" as const, threadId: "same-id", ownerInstanceId: "peer" };
  const local = { backend: "codex" as const, threadId: "same-id" };
  const demand = buildNavigationWindowDemand({ ...base, browseMode: "drafts", disclosedParents: [remote], draftRefs: [remote, local] });
  expect([...demand.values()].find((value) => value.query.kind === "children")).toMatchObject({ federationTarget: { scope: "remote", instanceId: "peer" } });
  expect(demand.get('children:["peer","codex","same-id"]')?.query).toEqual({ kind: "children", parent: remote });
  expect(demand.get('children:["peer","codex","same-id"]:viewer')).toMatchObject({
    inventory: "viewer", query: { kind: "children", parent: remote, settled: "exclude" }, pageSize: 10,
  });
  expect(demand.get('children:["peer","codex","same-id"]:viewer')?.federationTarget).toBeUndefined();
  const remoteWindow = buildNavigationWindowDemand({ ...base, target: { scope: "remote", instanceId: "peer" }, disclosedParents: [remote] });
  expect([...remoteWindow.keys()].some((key) => key.endsWith(":viewer"))).toBe(false);
});

it.each([undefined, "peer"])("scopes a directory's child reads to its serving inventory (parent owner %s)", (ownerInstanceId) => {
  const parent: NavigationIdentity = { backend: "codex", threadId: "parent", ...(ownerInstanceId ? { ownerInstanceId } : {}) };
  const key = navigationIdentityKey(parent);
  const scoped = { ...base, disclosedParents: [parent],
    disclosedParentDirectoryKeys: new Map([[key, directories[42]!.key]]) };
  const demand = buildNavigationWindowDemand(scoped);
  const children = [...demand.values()].filter(({ query }) => query.kind === "children");
  expect(children).toHaveLength(1);
  expect(children[0]).toMatchObject({ inventory: "viewer", query: { kind: "children", parent, directoryKey: directories[42]!.key } });
  expect(children[0]?.federationTarget).toBeUndefined();
  const remoteWindow = buildNavigationWindowDemand({ ...scoped, target: { scope: "remote", instanceId: "viewer-peer" } });
  expect(remoteWindow.get(`children:${key}`)).toMatchObject({ inventory: "owner", federationTarget: { scope: "remote", instanceId: "viewer-peer" } });
});

it("does not infer directory placement from retained global child pages", () => {
  const ref = (id: string): NavigationIdentity => ({ backend: "codex", threadId: id });
  const page = (id: string): NavigationQueryPage => ({ protocol: 2, queryKey: id, generation: "g", ownerEpoch: "o", countsRevision: "r",
    coverage: { state: "complete" }, counts: { total: 1, active: 0, unread: 0, review: 0 }, complete: true,
    entries: [{ row: { ref: ref(id), id, source: "codex", title: id, titleSource: "explicit", rowRevision: "r",
      linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 1, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" },
      placement: { kind: "root" }, orderKey: "0" }] });
  const pages = new Map([[`directory:${directories[0]!.key}`, page("parent")],
    [`directory:${directories[1]!.key}`, page("audit")],
    [`children:${navigationIdentityKey(ref("parent"))}`, page("audit")]]);
  for (const collectionIds of [[...pages.keys()].slice(0, 2), [...pages.keys()].slice(0, 2).reverse()]) {
    const directoryKeysByParent = new Map<string, string>();
    visibleDisclosedNavigationParents({ collectionIds, pages, disclosedParents: [ref("parent"), ref("audit")], directoryKeysByParent });
    expect(directoryKeysByParent.get(navigationIdentityKey(ref("parent")))).toBe(directories[0]!.key);
    expect(directoryKeysByParent.get(navigationIdentityKey(ref("audit")))).toBe(directories[1]!.key);
  }
});

it("reads every instance's drafts in one viewer request that main resolves per owner", () => {
  const remote = { backend: "codex" as const, threadId: "same-id", ownerInstanceId: "peer" };
  const other = { backend: "codex" as const, threadId: "other", ownerInstanceId: "offline-peer" };
  const local = { backend: "codex" as const, threadId: "same-id" };
  const demand = buildNavigationWindowDemand({ ...base, browseMode: "drafts", draftRefs: [remote, local, other] });
  const drafts = [...demand].filter(([id]) => id.startsWith("drafts:"));
  // A peer's own request failed while it was offline; a viewer read never awaits one.
  expect(drafts).toEqual([["drafts:0", expect.objectContaining({ inventory: "viewer",
    query: { kind: "exact", identities: [remote, local, other], includeAncestry: true, settled: "exclude", resolveFromOwners: true } })]]);
  expect(drafts[0]![1].federationTarget).toBeUndefined();

  const many = Array.from({ length: 150 }, (_, index) => ({ backend: "codex" as const, threadId: `t${index}`,
    ...(index % 2 ? { ownerInstanceId: "peer" } : {}) }));
  const bounded = buildNavigationWindowDemand({ ...base, browseMode: "drafts", draftRefs: many });
  expect([...bounded.keys()].filter((id) => id.startsWith("drafts:"))).toEqual(["drafts:0", "drafts:100"]);
  const query = (id: string) => bounded.get(id)?.query;
  expect(query("drafts:0")).toMatchObject({ identities: many.slice(0, 100) });
  expect(query("drafts:100")).toMatchObject({ identities: many.slice(100) });

  // A remote window's drafts all belong to its owner, which serves them directly.
  const target = { scope: "remote" as const, instanceId: "peer" };
  const remoteWindow = buildNavigationWindowDemand({ ...base, target, browseMode: "drafts", draftRefs: [remote] });
  expect(remoteWindow.get("drafts:0")).toMatchObject({ inventory: "owner", federationTarget: target,
    query: { kind: "exact", identities: [remote], includeAncestry: true } });
  expect(remoteWindow.get("drafts:0")?.query).not.toHaveProperty("resolveFromOwners");
});


it("does not demand children of off-page selections, collapsed ancestors, or inactive collections", () => {
  const ref = (threadId: string): NavigationIdentity => ({ backend: "codex", threadId });
  const page = (...ids: string[]): NavigationQueryPage => ({ protocol: 2, queryKey: "q", generation: "g", ownerEpoch: "o",
    countsRevision: "c", coverage: { state: "complete" }, counts: { total: 20, active: 0, unread: 0, review: 0 }, complete: true,
    entries: ids.map((id) => ({ row: { ref: ref(id), rowRevision: "r", id, source: "codex", title: id,
      titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 1,
      nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" }, placement: { kind: "root" }, orderKey: id })),
  });
  const pages = new Map([
    ["lens", page("visible")], ["selected-context", page("off-page")],
    ["directory:hidden", page("hidden")], ['children:[null,"codex","visible"]', page("child")],
    ['children:[null,"codex","child"]', page("grandchild")],
  ]);
  const disclosedParents = [ref("visible"), ref("child"), ref("grandchild"), ref("off-page"), ref("hidden")];
  expect(visibleDisclosedNavigationParents({ collectionIds: ["lens", "selected-context"], pages, disclosedParents }))
    .toEqual([ref("visible"), ref("child"), ref("grandchild")]);
  expect(visibleDisclosedNavigationParents({ collectionIds: ["lens"], pages,
    disclosedParents: disclosedParents.filter((item) => item.threadId !== "child") })).toEqual([ref("visible")]);
  expect(visibleDisclosedNavigationParents({ collectionIds: ["directory:other", "selected-context"], pages, disclosedParents })).toEqual([]);
  // Exact selection alone does not expose an off-page unpinned root while
  // the ordinary directory collection is open. Only the collapsed-list
  // presentation retains it outside that collection.
  pages.get("selected-context")!.selectionDirectory = directories[42]!;
  expect(visibleDisclosedNavigationParents({
    collectionIds: ["directory-pins:directory:42", "directory:directory:42"], pages, disclosedParents,
  })).toEqual([]);
  expect(visibleDisclosedNavigationParents({
    collectionIds: ["directory-pins:directory:42"], pages, disclosedParents,
  })).toEqual([ref("off-page")]);
});


it("resolves only visible mounted rows from each explicit owner and keeps selected detail separate", () => {
  const remote = { backend: "codex" as const, threadId: "visible", ownerInstanceId: "peer" };
  const demand = buildNavigationWindowDemand({ ...base, browseMode: "inbox" });
  const page: NavigationQueryPage = { protocol: 2, queryKey: "q", generation: "g", ownerEpoch: "o", countsRevision: "c",
    coverage: { state: "complete" }, counts: { total: 1, active: 0, unread: 0, review: 0 }, complete: true,
    entries: [{ row: { ref: remote, rowRevision: "r", id: remote.threadId, source: "codex", title: "Remote", titleSource: "explicit",
      linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
      queueCount: 0, queueState: "unknown" }, placement: { kind: "root" }, orderKey: "r" }] };
  const pages = new Map([["lens", page], ["directory:hidden", page]]);
  addVisibleMountedOwnerDemand({ demand, pages });
  expect(demand.get('visible-owner:"peer":0')).toMatchObject({ inventory: "owner", federationTarget: { scope: "remote", instanceId: "peer" },
    query: { kind: "exact", identities: [remote] } });
  expect(demand.get("lens")?.inventory).toBe("viewer");
  const selected = buildNavigationWindowDemand({ ...base, browseMode: "inbox", selectedRef: remote });
  addVisibleMountedOwnerDemand({ demand: selected, pages, selectedRef: remote });
  expect(selected.has('visible-owner:"peer":0')).toBe(false);
  expect(selected.get("selected-context")?.inventory).toBe("owner");
  expect(selected.get("selected-viewer-mount")?.inventory).toBe("viewer");
  expect(selected.get("selected-viewer-mount")?.query).toEqual({ kind: "exact", identities: [remote], includeAncestry: true });
  expect(selected.get("selected-viewer-mount")?.pageSize).toBe(100);
});

it.each(["recents", "inbox"] as const)("splits %s like a project: a 100-row Pinned group beside the time-sorted list", (lens) => {
  const demand = buildNavigationWindowDemand({ ...base, browseMode: lens, expandedByKey: { "directory:42": true } });
  expect([...demand.keys()]).toEqual(["directory-index", "lens-pins", "lens"]);
  expect(demand.get("lens-pins")).toMatchObject({ pageSize: 100, query: { kind: "lens", lens, roots: "pinned" } });
  expect(demand.get("lens")).toMatchObject({ pageSize: 10, query: { kind: "lens", lens, roots: "unpinned" } });
});

it.each(["recents", "inbox"] as const)("keeps %s one pure time sort with pinned threads in place", (lens) => {
  const demand = buildNavigationWindowDemand({ ...base, browseMode: lens, pinnedThreadsOnTop: false });
  expect([...demand.keys()]).toEqual(["directory-index", "lens"]);
  expect(demand.get("lens")?.query).toEqual({ kind: "lens", lens });
});

it("never splits Attention, whatever the pin setting", () => {
  const demand = buildNavigationWindowDemand({ ...base, browseMode: "attention", pinnedThreadsOnTop: true });
  expect([...demand.keys()]).toEqual(["directory-index", "lens"]);
  expect(demand.get("lens")?.query).toEqual({ kind: "lens", lens: "attention" });
});

it("treats the Pinned group as a visible collection for children and mounted owners", () => {
  const ref = (threadId: string, ownerInstanceId?: string): NavigationIdentity => ({ backend: "codex", threadId,
    ...(ownerInstanceId ? { ownerInstanceId } : {}) });
  const page = (...refs: NavigationIdentity[]): NavigationQueryPage => ({ protocol: 2, queryKey: "q", generation: "g", ownerEpoch: "o",
    countsRevision: "c", coverage: { state: "complete" }, counts: { total: 1, active: 0, unread: 0, review: 0 }, complete: true,
    entries: refs.map((item) => ({ row: { ref: item, rowRevision: "r", id: item.threadId, source: "codex", title: item.threadId,
      titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 1,
      nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" }, placement: { kind: "root" }, orderKey: item.threadId })),
  });
  const pages = new Map([["lens-pins", page(ref("pinned"), ref("mounted", "peer"))], ["lens", page(ref("listed"))]]);
  expect(visibleDisclosedNavigationParents({ collectionIds: ["lens-pins", "lens"], pages,
    disclosedParents: [ref("pinned"), ref("listed")] })).toEqual([ref("listed"), ref("pinned")]);
  const demand = buildNavigationWindowDemand({ ...base, browseMode: "recents" });
  addVisibleMountedOwnerDemand({ demand, pages });
  expect(demand.get('visible-owner:"peer":0')?.query).toEqual({ kind: "exact", identities: [ref("mounted", "peer")] });
});

it("asks the owner for a narrowed Attention queue, and only on Attention", () => {
  const lens = (params: Partial<Parameters<typeof buildNavigationWindowDemand>[0]>) =>
    buildNavigationWindowDemand({ ...base, ...params }).get("lens")?.query;
  expect(lens({ browseMode: "attention", attentionScope: "review" }))
    .toEqual({ kind: "lens", lens: "attention", attention: "review" });
  expect(lens({ browseMode: "attention" })).toEqual({ kind: "lens", lens: "attention" });
  // A stale scope from Attention must never narrow another lens.
  expect(lens({ browseMode: "recents", pinnedThreadsOnTop: false, attentionScope: "review" }))
    .toEqual({ kind: "lens", lens: "recents" });
});

it("narrows Attention, Updated and Created by emoji, and never Directories", () => {
  const demand = (params: Partial<Parameters<typeof buildNavigationWindowDemand>[0]>) =>
    buildNavigationWindowDemand({ ...base, ...params });
  const reactionFilter = { include: ["🔥", "👀"], exclude: [] };
  const reactions = { include: ["👀", "🔥"] };
  expect(demand({ browseMode: "attention", attentionScope: "review", reactionFilter }).get("lens")?.query)
    .toEqual({ kind: "lens", lens: "attention", attention: "review", reactions });
  // An empty selection is no filter, and shares the unfiltered query.
  expect(demand({ browseMode: "attention", reactionFilter: { include: [] } }).get("lens")?.query)
    .toEqual({ kind: "lens", lens: "attention" });
  // Updated and Created send it on both the Pinned group and the list, and
  // on the list alone with pins off.
  for (const lens of ["inbox", "recents"] as const) {
    const split = demand({ browseMode: lens, reactionFilter });
    expect(split.get(PINNED_GROUP_RESOURCE_ID)?.query).toEqual({ kind: "lens", lens, roots: "pinned", reactions });
    expect(split.get("lens")?.query).toEqual({ kind: "lens", lens, roots: "unpinned", reactions });
    expect(demand({ browseMode: lens, reactionFilter, pinnedThreadsOnTop: false }).get("lens")?.query)
      .toEqual({ kind: "lens", lens, reactions });
  }
  // Drafts reads exact rows and filters them itself; Directories has no
  // filter. Neither query carries one.
  for (const browseMode of ["drafts", "directories"] as const) {
    for (const [id, request] of demand({ browseMode, reactionFilter, draftRefs: [{ backend: "codex", threadId: "t" }] })) {
      expect(JSON.stringify(request.query), `${browseMode} ${id}`).not.toContain("reactions");
    }
  }
});

it("reads draft rows on every lens, as the list on Drafts and for the Drafts card elsewhere", () => {
  const draftRefs = [{ backend: "codex" as const, threadId: "drafted" }];
  const demand = (browseMode: Parameters<typeof buildNavigationWindowDemand>[0]["browseMode"]) =>
    buildNavigationWindowDemand({ ...base, browseMode, draftRefs });
  const draftIds = (map: Map<string, unknown>) => [...map.keys()]
    .filter((id) => id.startsWith("drafts:") || id.startsWith(DRAFT_REACTIONS_RESOURCE_PREFIX));
  expect(draftIds(demand("drafts"))).toEqual(["drafts:0"]);
  for (const browseMode of ["attention", "inbox", "recents", "directories"] as const) {
    const map = demand(browseMode);
    expect(draftIds(map), browseMode).toEqual([`${DRAFT_REACTIONS_RESOURCE_PREFIX}0`]);
    // The same read as the Drafts lens's, so the rows mean the same thing.
    expect(map.get(`${DRAFT_REACTIONS_RESOURCE_PREFIX}0`)?.query).toEqual(demand("drafts").get("drafts:0")?.query);
  }
  // No drafts, no read.
  expect(draftIds(buildNavigationWindowDemand({ ...base, browseMode: "inbox" }))).toEqual([]);
});

it("filters Directories on the owner: the index, then each matching project's flat pages", () => {
  const threadFilter = { state: "held" as const };
  const normalizedThreadFilter = { states: { include: ["held" as const] } };
  // The shared index never narrows: every lens's counts and the app's
  // project list read it. The filter reads its own index beside it. Before
  // that lands, folds stand and an explicitly opened project reads filtered pages.
  const cold = buildNavigationWindowDemand({ ...base, directoryFilter: threadFilter, expandedByKey: { "directory:7": true },
    disclosedParents: [{ backend: "codex", threadId: "parent" }], disclosedParentDirectoryKeys: new Map([["codex:parent", "directory:7"]]) });
  expect(cold.get("directory-index")?.query).toEqual({ kind: "directory-index" });
  expect(cold.get(DIRECTORY_FILTER_INDEX_RESOURCE_ID)?.query).toEqual({ kind: "directory-index", threadFilter: normalizedThreadFilter });
  expect([...cold.keys()]).toEqual(["directory-index", DIRECTORY_FILTER_INDEX_RESOURCE_ID,
    "directory-pins:directory:7", "directory:directory:7"]);
  // Once the owner names the matching projects, every one opens regardless
  // of its fold, including one past the shared index's first page, and none
  // pages Settled, Snoozed or a tray.
  const filterDirectories = [...directories.slice(0, 3), { ...directories[0]!, key: "directory:offpage" }]
    .map((directory, index) => ({ ...directory, threadFilterMatchCount: index === 1 ? 0 : 2,
      settledRootCount: 4, snoozedRootCount: 1 }));
  const demand = buildNavigationWindowDemand({ ...base, filterDirectories, directoryFilter: threadFilter,
    expandedByKey: { "directory:2": false } });
  expect([...demand.keys()]).toEqual(["directory-index", DIRECTORY_FILTER_INDEX_RESOURCE_ID,
    "directory-pins:directory:0", "directory:directory:0", "directory-pins:directory:2", "directory:directory:2",
    "directory-pins:directory:offpage", "directory:directory:offpage"]);
  expect(demand.get("directory-pins:directory:2")?.query).toEqual({ kind: "directory", directoryKey: "directory:2", roots: "pinned", threadFilter: normalizedThreadFilter });
  expect(demand.get("directory:directory:0")?.query).toEqual({ kind: "directory", directoryKey: "directory:0", roots: "unpinned", threadFilter: normalizedThreadFilter });
  // Another lens ignores a stale Directories filter.
  expect(buildNavigationWindowDemand({ ...base, browseMode: "inbox", directoryFilter: threadFilter }).get("directory-index")?.query)
    .toEqual({ kind: "directory-index" });
});

it("indexes selected and removed keys once when opening a large project list", () => {
  let reads = 0;
  const tracked = (keys: string[]) => new Proxy(keys, {
    get(target, property, receiver) {
      if (typeof property === "string" && /^\d+$/.test(property)) reads++;
      return Reflect.get(target, property, receiver);
    },
  });
  const selected = directories.slice(-16).map(({ key }) => key);
  const removed = directories.slice(-8).map(({ key }) => key);
  const demand = buildNavigationWindowDemand({
    ...base,
    selectedDirectoryKeys: tracked(selected),
    removedDirectoryKeys: tracked(removed),
    expandedByKey: { "directory:0": true },
  });
  const pins = [...demand.keys()].filter((id) => id.startsWith("directory-pins:"));
  // Surviving selections lead, in index order, then other expanded projects.
  expect(pins).toEqual([...selected.slice(0, 8), "directory:0"].map((key) => `directory-pins:${key}`));
  expect(reads).toBeLessThanOrEqual(2 * selected.length + removed.length);
});
