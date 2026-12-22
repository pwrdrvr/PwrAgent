import { expect, it, vi } from "vitest";
import fc from "fast-check";
import type {
  NavigationIdentity,
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { navigationQueryFixture } from "../../test/navigation-query-fixture";
import { buildPagedDirectoryPresentation } from "../../features/navigation/paged-directory-presentation";
import { createSubthreadTrays } from "../../features/navigation/subthread-trays";
import { threadSummaryIdentityKey } from "../federated-thread-events";
import { createNavigationPageState } from "../navigation-query-state";
import { NavigationWindowQueries, type NavigationWindowResource } from "../navigation-window-queries";
import { projectDisclosedNavigationParents, visibleDisclosedNavigationParents } from "../navigation-window-demand";

const directory = { key: "directory:/viewer", path: "/viewer", label: "Viewer", kind: "directory" as const };
const ref = (threadId: string, ownerInstanceId = "peer"): NavigationIdentity => ({ backend: "codex", threadId, ownerInstanceId });
const thread = (id: string, parent?: string): NavigationThreadSummary => ({ id, source: "codex", title: id, titleSource: "explicit",
  linkedDirectories: [{ id: directory.key, kind: "local", path: directory.path, label: directory.label }], inbox: { inInbox: false },
  ...(parent ? { parentThreadId: parent, parentThreadBackend: "codex" } : { pinnedRank: "11" }),
  federation: { instanceLabel: "Peer", ref: { backend: "codex", threadId: id, target: { scope: "remote", instanceId: "peer" } } },
});
const request = (query: NavigationQueryRequest["query"], owner = false): NavigationQueryRequest => ({ protocol: 2,
  consumer: "main-sidebar", inventory: owner ? "owner" : "viewer", query, pageSize: 100,
  ...(owner ? { federationTarget: { scope: "remote", instanceId: "peer" } } : {}),
});
const exact = (id: string, owner = false) => request({ kind: "exact", identities: [ref(id)], includeAncestry: true, ancestryScope: "directory" }, owner);
const resource = (id: string, req: NavigationQueryRequest, page?: NavigationQueryPage, error?: string): NavigationWindowResource => ({
  id, loading: !page && !error, state: { ...createNavigationPageState(req), page, error },
});

// Oracle: only an admitted placement chain can justify borrowing an older
// root. New authoritative absence/errors/relationships override that bridge;
// the pending selected query must never acquire the borrowed page as its reply.
it("models owner outcomes, scope and identity changes during selection turnover", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 24 }), fc.array(fc.record({
    outcome: fc.constantFrom("pending", "busy", "present", "qualified", "legacy", "provider-moved", "absent", "error", "reparented"),
    cachedOwner: fc.boolean(), scopeMatches: fc.boolean(), sameOwner: fc.boolean(), admitted: fc.boolean(), viewerReady: fc.boolean(),
  }), { minLength: 8, maxLength: 20 }), (count, observations) => {
    const population = [thread("parent"), ...Array.from({ length: count }, (_, i) => thread(`child-${i}`, "parent"))];
    const prior = navigationQueryFixture(exact("parent"), { directories: [directory], threads: population });
    const childrenRequest = request({ kind: "children", parent: ref("parent"), directoryKey: directory.key });
    const controller = new NavigationWindowQueries({});
    try {
      for (const [i, observation] of observations.entries()) {
        const selection = ref(`child-${i % count}`, observation.sameOwner ? "peer" : "other");
        const childRequest = exact(selection.threadId);
        if (childRequest.query.kind === "exact") childRequest.query.identities = [selection];
        const childPage = navigationQueryFixture(childRequest, { directories: [directory], threads: population });
        const children = navigationQueryFixture(childrenRequest, { directories: [directory], threads: population });
        if (!observation.admitted) children.entries = children.entries.filter(({ row }) => row.id !== selection.threadId);
        const scopedRequest = { ...childrenRequest, query: { ...childrenRequest.query, directoryKey: observation.scopeMatches ? directory.key : "other" } } as NavigationQueryRequest;
        const ownerRequest = { ...childRequest, inventory: "owner" as const, federationTarget: { scope: "remote" as const, instanceId: selection.ownerInstanceId! } };
        const ownerPage = observation.outcome === "pending" || observation.outcome === "busy" || observation.outcome === "error" ? undefined
          : navigationQueryFixture(ownerRequest, { directories: [directory], threads: observation.outcome === "absent" ? []
            : observation.outcome === "legacy" || observation.outcome === "provider-moved" ? population.map((row) => row.id === selection.threadId
              ? { ...row, parentThreadBackend: observation.outcome === "legacy" ? undefined : "claude" as const } : row)
            : observation.outcome === "qualified" ? population.map((row) => row.id === selection.threadId ? { ...row, parentThreadInstanceId: "peer" } : row)
            : observation.outcome === "reparented" ? population.map((row) => row.id === selection.threadId ? { ...row, parentThreadId: "new-parent" } : row) : population });
        const viewer = observation.viewerReady ? resource("selected-viewer-mount", childRequest, childPage)
          : resource("selected-viewer-mount", exact("parent"), prior);
        const resources = new Map([
          [viewer.id, viewer],
          ["selected-context", { ...resource("selected-context", ownerRequest, ownerPage, observation.outcome === "error" ? "Denied" : observation.outcome === "busy" ? "[navigation_busy]" : undefined),
            restoredFromCache: Boolean(ownerPage) && observation.cachedOwner }],
          ["children", resource("children", scopedRequest, children)],
        ]);
        const actual = controller.selectionAncestry(selection, undefined, { resources });
        const bridgeAllowed = observation.scopeMatches && observation.sameOwner && observation.admitted
          && ((Boolean(ownerPage) && observation.cachedOwner) || observation.outcome === "pending" || observation.outcome === "busy" || observation.outcome === "present" || observation.outcome === "qualified" || observation.outcome === "legacy");
        expect(actual).toBe(observation.viewerReady ? childPage : bridgeAllowed ? prior : undefined);
        expect(resources.get("selected-context")?.state.page).toBe(ownerPage);
        expect(resources.get("selected-viewer-mount")?.state.page).toBe(observation.viewerReady ? childPage : prior);
      }
    } finally { controller.dispose(); }
  }));
});

it("keeps the same admitted parent when an owner omits its legacy backend qualifier", () => {
  const population = [thread("parent"), { ...thread("child", "parent"), parentThreadBackend: undefined }];
  const prior = navigationQueryFixture(exact("parent"), { directories: [directory], threads: population });
  const owner = navigationQueryFixture(exact("child", true), { directories: [directory], threads: population });
  const childRequest = request({ kind: "children", parent: ref("parent"), directoryKey: directory.key });
  const children = navigationQueryFixture(childRequest, { directories: [directory], threads: population });
  const resources = new Map([
    ["selected-viewer-mount", resource("selected-viewer-mount", exact("parent"), prior)],
    ["selected-context", resource("selected-context", exact("child", true), owner)],
    ["children", resource("children", childRequest, children)],
  ]);
  const controller = new NavigationWindowQueries({});
  try { expect(controller.selectionAncestry(ref("child"), undefined, { resources })).toBe(prior); }
  finally { controller.dispose(); }
});

it("does not present another owner's current exact page after the window target changes", () => {
  const population = [thread("parent"), thread("child", "parent")];
  const ownerPage = navigationQueryFixture(exact("child", true), { directories: [directory], threads: population });
  const resources = new Map([["selected-context", resource("selected-context", exact("child", true), ownerPage)]]);
  const controller = new NavigationWindowQueries({});
  try { expect(controller.selectionAncestry(ref("child"), { scope: "remote", instanceId: "other" }, { resources })).toBeUndefined(); }
  finally { controller.dispose(); }
});

it.each([false, true])("keeps the clicked child's tray while its first exact read is busy (mounted: %s)", async (mounted) => {
  const identity = (id: string) => mounted ? ref(id) : { backend: "codex" as const, threadId: id };
  const selection = (id: string) => request({ kind: "exact", identities: [identity(id)], includeAncestry: true, ancestryScope: "directory" });
  const population = [{ ...thread("parent"), subthreadOrder: ["sibling", "child"] }, thread("sibling", "parent"), thread("child", "parent")]
    .map((row) => mounted ? row : { ...row, federation: undefined });
  const childRequest = request({ kind: "children", parent: identity("parent"), directoryKey: directory.key });
  const resourceId = mounted ? "selected-viewer-mount" : "selected-context";
  let outcome: "present" | "busy" | "absent" = "present";
  const controller = new NavigationWindowQueries({ getNavigationQueryPage: async (req) => {
    if (req.query.kind === "exact" && outcome === "busy") throw new Error("[navigation_busy] Navigation demand budget is occupied.");
    const page = navigationQueryFixture(req, { directories: [directory], threads: outcome === "absent" ? [] : population });
    // The pinned parent is beyond the loaded pin range. The accepted
    // ancestry and the already displayed child tray establish its placement.
    return req.query.kind === "directory" ? { ...page, entries: [], complete: false, nextCursor: "more-pins" } : page;
  } });
  const pinRequest = request({ kind: "directory", roots: "pinned", directoryKey: directory.key });
  const demand = (id: string) => new Map([[resourceId, selection(id)], ["children", childRequest], [`directory-pins:${directory.key}`, pinRequest]]);
  const displayed = () => {
    const snapshot = controller.getSnapshot();
    const model = buildPagedDirectoryPresentation({
      directory, resources: snapshot.resources, threadsByKey: new Map(population.map((row) => [threadSummaryIdentityKey(row), row])),
      selectionAncestry: controller.selectionAncestry(identity("child"), undefined, snapshot) ?? null,
    });
    const trays = createSubthreadTrays(model.childThreadsByParentKey, model.directoryPinnedThreads, model.ownerChildOrder);
    return model.directoryPinnedThreads.flatMap((row) => trays.subtree(threadSummaryIdentityKey(row)).map((child) => child.id));
  };
  try {
    controller.setDemand(demand("parent"));
    await controller.refresh();
    outcome = "busy";
    controller.setDemand(demand("child"));
    expect(displayed()).toEqual(["sibling", "child"]);
    await controller.refresh();
    expect(displayed()).toEqual(["sibling", "child"]);
    outcome = "present";
    controller.invalidate();
    await controller.refresh();
    expect(displayed()).toEqual(["sibling", "child"]);
    outcome = "absent";
    controller.invalidate();
    await controller.refresh();
    expect(displayed()).toEqual([]);
  } finally { controller.dispose(); }
});

it("keeps an admitted off-page pin through a busy exact refresh at turn start", async () => {
  const selected = ref("child");
  const population = [thread("parent"), thread("child", "parent")];
  const registry = { directories: [directory], threads: population };
  const demand = new Map([["selected-viewer-mount", exact(selected.threadId)]]);
  let outcome: "present" | "busy" | "denied" | "absent" = "present";
  const controller = new NavigationWindowQueries({
    getNavigationQueryPage: async (request) => {
      if (outcome === "busy") throw new Error("[navigation_busy] Navigation read cancelled or its deadline expired.");
      if (outcome === "denied") throw new Error("Permission denied.");
      return navigationQueryFixture(request, outcome === "absent" ? { ...registry, threads: [] } : registry);
    },
  });
  const refresh = async (next: typeof outcome) => {
    outcome = next;
    controller.invalidate();
    await controller.refresh(undefined, undefined, true);
  };
  const presented = () => controller.selectionAncestry(selected, undefined, controller.getSnapshot());
  try {
    controller.setDemand(demand);
    await controller.refresh();
    const accepted = presented();
    expect(accepted?.entries.find(({ placement }) => placement.kind === "root")?.row.id).toBe("parent");
    await refresh("busy");
    expect(presented()).toBe(accepted);
    await refresh("denied");
    expect(presented()).toBeUndefined();
    await refresh("busy");
    expect(presented()).toBeUndefined();
    await refresh("absent");
    expect(presented()?.entries).toEqual([]);
  } finally { controller.dispose(); }
});

it.each([false, true])("withdraws a busy exact page after the trays confirm reparenting (former tray first: %s)", async (formerFirst) => {
  const selected = ref("child");
  const former = request({ kind: "children", parent: ref("former"), directoryKey: directory.key });
  const next = request({ kind: "children", parent: ref("next"), directoryKey: directory.key });
  const demands = new Map<string, NavigationQueryRequest>([
    ["selected-viewer-mount", exact("child")],
    ...formerFirst ? [["former", former], ["next", next]] as const : [["next", next], ["former", former]] as const,
  ]);
  let parent = "former";
  let busy = false;
  const controller = new NavigationWindowQueries({
    getNavigationQueryPage: async (query) => {
      if (busy && query.query.kind === "exact") throw new Error("[navigation_busy] Deadline expired.");
      return navigationQueryFixture(query, { directories: [directory], threads: [thread("former"), thread("next"), thread("child", parent)] });
    },
  });
  const presented = () => controller.selectionAncestry(selected, undefined, controller.getSnapshot());
  try {
    controller.setDemand(demands);
    await controller.refresh();
    expect(presented()?.entries.find(({ placement }) => placement.kind === "root")?.row.id).toBe("former");
    parent = "next";
    busy = true;
    controller.invalidate();
    await controller.refresh(undefined, undefined, true);
    expect(controller.getSnapshot().resources.get("former")?.state.page?.entries).toEqual([]);
    expect(controller.getSnapshot().resources.get("next")?.state.page?.entries.map(({ row }) => row.id)).toEqual(["child"]);
    expect(presented()).toBeUndefined();
    controller.setDemand(new Map([["selected-viewer-mount", exact("child")]]));
    expect(presented()).toBeUndefined();
    busy = false;
    controller.invalidate();
    await controller.refresh(undefined, undefined, true);
    expect(presented()?.entries.find(({ placement }) => placement.kind === "root")?.row.id).toBe("next");
  } finally { controller.dispose(); }
});

type AncestryChange = "keep" | "move" | "remove";

async function replaySelectionAndTrays(scheduler: fc.Scheduler, change: AncestryChange): Promise<void> {
  const former = request({ kind: "children", parent: ref("former"), directoryKey: directory.key });
  const next = request({ kind: "children", parent: ref("next"), directoryKey: directory.key });
  const demand = (id: string) => new Map([["selected-viewer-mount", exact(id)], ["former", former], ["next", next]]);
  const selected = ref("sibling");
  let changed = false;
  const controller = new NavigationWindowQueries({ getNavigationQueryPage: async (req) => {
    const population = [thread("former"), thread("next"), thread("sibling", "former")];
    if (!changed || change !== "remove") population.push(thread("first", changed && change === "move" ? "next" : "former"));
    const page = navigationQueryFixture(req, { directories: [directory], threads: population });
    return changed ? scheduler.schedule(Promise.resolve(page), JSON.stringify(req.query)) : page;
  } });
  try {
    controller.setDemand(demand("first"));
    await controller.refresh();
    const cached = controller.getSnapshot().resources;
    const borrowed = cached.get("selected-viewer-mount")?.state.page;
    expect(borrowed?.entries.map(({ row }) => row.id)).toContain("first");
    changed = true;
    controller.setDemand(demand(selected.threadId));
    controller.invalidate("former");
    controller.invalidate("next");
    const replies = Promise.all([controller.refresh("selected-viewer-mount"), controller.refresh("former"), controller.refresh("next")]);
    const check = () => {
      const snapshot = controller.getSnapshot();
      const current = snapshot.resources.get("selected-viewer-mount")?.state.page;
      const formerReplied = snapshot.resources.get("former")?.state.page !== cached.get("former")?.state.page;
      const nextReplied = snapshot.resources.get("next")?.state.page !== cached.get("next")?.state.page;
      const disproved = (change !== "keep" && formerReplied) || (change === "move" && nextReplied);
      expect(controller.selectionAncestry(selected, undefined, snapshot)).toBe(current ?? (disproved ? undefined : borrowed));
    };
    check();
    let done = false;
    void replies.then(() => { done = true; });
    for (let step = 0; step < 24 && !done; step++) {
      if (scheduler.count()) await scheduler.waitOne();
      await new Promise<void>((resolve) => setImmediate(resolve));
      check();
    }
    expect(done).toBe(true);
  } finally { controller.dispose(); }
}

// The tray reply can prove old placement obsolete while the newly clicked
// sibling's exact read is still pending, whichever tray reports it first.
it.each([
  { proof: "former tray loss", order: [2, 1, 3] },
  { proof: "new tray placement", order: [3, 1, 2] },
])("withdraws borrowed ancestry after $proof", ({ order }) => replaySelectionAndTrays(fc.schedulerFor(order), "move"));

it("models selection and tray replies landing in either order", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom<AncestryChange>("keep", "move", "remove"), replaySelectionAndTrays),
    { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

async function countAncestryResourceVisits(priorSelections: number, trayCount: number): Promise<number> {
  const projects = Array.from({ length: trayCount }, (_, index) => ({ ...directory, key: `directory:/project-${index}`,
    path: `/project-${index}`, label: `Project ${index}` }));
  const population = projects.flatMap((project, index) => [thread(`parent-${index}`), thread(`child-${index}`, `parent-${index}`)]
    .map((row) => ({ ...row, linkedDirectories: [{ id: project.key, kind: "local" as const, path: project.path, label: project.label }] })));
  const controller = new NavigationWindowQueries({ getNavigationQueryPage: async (req) =>
    navigationQueryFixture(req, { directories: projects, threads: population }) });
  try {
    for (let index = 0; index < priorSelections; index++) {
      controller.setDemand(new Map([["selected-viewer-mount", exact(`parent-${index}`)]]));
      await controller.refresh();
    }
    controller.setDemand(new Map(projects.map(({ key }, index) => [`tray-${index}`,
      request({ kind: "children", directoryKey: key, parent: ref(`parent-${index}`) })])));
    await controller.refresh();
    const snapshot = controller.getSnapshot();
    let visits = 0;
    const resources = new Map(snapshot.resources);
    const values = resources.values.bind(resources);
    vi.spyOn(resources, "values").mockImplementation(function* () {
      for (const item of values()) { visits++; yield item; }
      return undefined;
    });
    const presented = controller.selectionAncestry(ref("child-0"), undefined, { ...snapshot, resources });
    expect(presented?.selectionDirectory?.key).toBe(projects[0]?.key);
    return visits;
  } finally { controller.dispose(); }
}

it("visits active tray resources once across retained selections in different projects", async () => {
  expect(await countAncestryResourceVisits(2, 3)).toBe(3);
});

it.each([6, 12].flatMap((count) => [false, true].map((cachedEmpty) => ({ count, cachedEmpty }))))(
  "borrows bounded ancestry with $count children, cachedEmpty=$cachedEmpty, and zero additional reads", async ({ count, cachedEmpty }) => {
  const population = [thread("parent"), ...Array.from({ length: count }, (_, i) => thread(`child-${i}`, "parent"))];
  let gated = false;
  let obsolete = cachedEmpty;
  const replies: Array<() => void> = [];
  const read = vi.fn(async (req: NavigationQueryRequest) => {
    if (gated) await new Promise<void>((resolve) => replies.push(resolve));
    return navigationQueryFixture(req, { directories: [directory], threads: obsolete ? [] : population });
  });
  const controller = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const childRequest = request({ kind: "children", parent: ref("parent"), directoryKey: directory.key });
  try {
    if (cachedEmpty) {
      controller.setDemand(new Map([["selected-viewer-mount", exact("child-0")]]));
      await controller.refresh();
      obsolete = false;
    }
    controller.setDemand(new Map([["selected-viewer-mount", exact("parent")], ["children", childRequest]]));
    await controller.refresh();
    const prior = controller.getSnapshot().resources.get("selected-viewer-mount")!.state.page;
    const children = controller.getSnapshot().resources.get("children")!.state.page!;
    const entries = children.entries;
    let visits = 0;
    children.entries = new Proxy(entries, { get: (target, key, receiver) => key === Symbol.iterator ? function* () {
      for (const entry of target) { visits++; yield entry; }
    } : Reflect.get(target, key, receiver) });
    gated = true;
    read.mockClear();
    controller.setDemand(new Map([["selected-viewer-mount", exact("child-0")], ["children", childRequest]]));
    const snapshot = controller.getSnapshot();
    expect(snapshot.resources.get("selected-viewer-mount")?.state.page?.entries).toEqual(cachedEmpty ? [] : undefined);
    expect(controller.selectionAncestry(ref("child-0"), { scope: "remote", instanceId: "other" }, snapshot)).toBeUndefined();
    const queries = 7;
    for (let i = 0; i < queries; i++) expect(controller.selectionAncestry(ref(`child-${i % count}`), undefined, snapshot)).toBe(prior);
    expect(visits).toBe(count * queries);
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(1); // Only the new exact selection; no child reread.
    controller.setDemand(new Map());
    expect(controller.selectionAncestry(ref("child-0"), undefined, controller.getSnapshot())).toBeUndefined();
  } finally {
    controller.dispose(); replies.splice(0).forEach((reply) => reply());
  }
});

// Disclosure is the operator's state. The visible collection's count is the
// membership oracle; an arbitrary owner-directory/global overlay is not.
it("keeps scoped child demand independent of global counts, and respects collapse and owner changes", () => {
  fc.assert(fc.property(fc.integer({ min: 0, max: 30 }), fc.integer({ min: 0, max: 30 }), fc.boolean(),
    fc.boolean(), (viewerCount, ownerCount, collapsed, otherOwner) => {
      const row = { ...thread("parent"), ordinaryChildCount: ownerCount, subthreadsCollapsed: collapsed };
      const candidates = projectDisclosedNavigationParents(new Map([["parent", row]]), [], true);
      const population = [thread("parent"), ...Array.from({ length: viewerCount }, (_, i) => thread(`child-${i}`, "parent"))];
      const page = navigationQueryFixture(request({ kind: "directory", directoryKey: directory.key, roots: "pinned" }),
        { directories: [directory], threads: population });
      if (otherOwner) page.entries = page.entries.map((entry) => ({ ...entry, row: { ...entry.row, ref: ref(entry.row.id, "other") } }));
      expect(visibleDisclosedNavigationParents({ collectionIds: ["directory-pins:directory:/viewer"],
        pages: new Map([["directory-pins:directory:/viewer", page]]), disclosedParents: candidates }))
        .toEqual(viewerCount > 0 && !collapsed && !otherOwner ? [ref("parent")] : []);
    }));
});
