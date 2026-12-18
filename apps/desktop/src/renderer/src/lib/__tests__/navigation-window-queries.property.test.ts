import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { NAVIGATION_QUERY_MAX_RESULT_BYTES } from "@pwragent/shared/contracts/navigation";
import type {
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationRow,
} from "@pwragent/shared/contracts/navigation";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { expandNavigationRemoteOwner } from "@pwragent/shared/navigation-remote-owner";
import { navigationListingDiagnostics } from "../navigation-listing-diagnostics";
import { navigationIdentityKey } from "../navigation-query-state";
import { NavigationWindowQueries, navigationResumeQueryKey } from "../navigation-window-queries";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function checkDirectoryMoveWithWorkingState(children: number, remote: boolean, proof: "complete" | "partial" | "truncated") {
  const target = remote ? { scope: "remote" as const, instanceId: "peer" } : undefined;
  const owners = [target ?? { scope: "local" as const }];
  const request = (query: NavigationQueryRequest["query"]): NavigationQueryRequest => ({
    protocol: 2, consumer: "main-sidebar", inventory: remote ? "owner" : "viewer", federationTarget: target, query,
  });
  const ref = (threadId: string) => ({ backend: "codex" as const, threadId, ownerInstanceId: target?.instanceId });
  const oldDirectory = "directory:/old";
  const newDirectory = "directory:/new";
  const demand = new Map<string, NavigationQueryRequest>([
    ["directory-index", request({ kind: "directory-index" })],
    ["old", request({ kind: "directory", directoryKey: oldDirectory })],
    ["new", request({ kind: "directory", directoryKey: newDirectory })],
    ["selection", request({ kind: "exact", identities: [ref("moved")] })],
  ]);
  for (let i = 0; i < children; i++) {
    demand.set(`tray-${i}`, request({ kind: "children", parent: ref(`parent-${i}`), directoryKey: `directory:/group-${i}` }));
    demand.set(`group-${i}`, request({ kind: "directory", directoryKey: `directory:/group-${i}` }));
  }
  let moved = false;
  let fetchedAt = 1;
  let holdReads = false;
  const calls = new Map<string, number>();
  const dispatches: { first: boolean; trigger?: string }[] = [];
  const pending: { release: () => void; first: boolean }[] = [];
  const read = async (sent: NavigationQueryRequest): Promise<NavigationQueryPage> => {
    const { query } = sent;
    const id = [...demand].find(([, candidate]) => JSON.stringify(candidate.query) === JSON.stringify(query))![0];
    const moveDirectory = moved ? newDirectory : oldDirectory;
    const carriesMove = id === "selection" || id === (moved ? "new" : "old");
    const entries = carriesMove || id.startsWith("tray-") ? (() => {
      const thread = ref(carriesMove ? "moved" : `child-${id}`);
      const path = carriesMove ? (moved ? "/new" : "/old") : `/unrelated/${id}`;
      const row: NavigationRow = { id: thread.threadId, source: thread.backend, ref: thread,
        rowRevision: `${path}:${fetchedAt}`, title: thread.threadId, titleSource: "explicit",
        linkedDirectories: [{ id: thread.threadId, kind: "local", path, label: thread.threadId,
          ...(carriesMove ? { worktreePath: `/checkouts${path}` } : {}) }],
        ...(carriesMove ? { gitWorkingStateFetchedAt: fetchedAt } : {}),
        ...(proof === "truncated" && id === "tray-0" ? { linkedDirectoriesTruncated: true } : {}),
        inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" };
      return [{ row, orderKey: id, placement: query.kind === "children" ? { kind: "child" as const, parent: query.parent } : { kind: "root" as const } }];
    })() : [];
    const directory = (key: string) => ({ key, kind: "directory" as const, label: key,
      pinnedRootCount: 0, unpinnedRootCount: Number(key === moveDirectory), launchpadPresent: false,
      counts: { total: Number(key === moveDirectory), active: 0, unread: 0, review: 0 } });
    const page: NavigationQueryPage = { protocol: 2, queryKey: id, generation: id, ownerEpoch: "fixture", countsRevision: `${moved}:${fetchedAt}`,
      counts: { total: entries.length, active: 0, unread: 0, review: 0 },
      coverage: proof === "partial" && id === "tray-0" ? { state: "checking" } : { state: "complete" }, complete: true, entries,
      ...(id === "directory-index" ? { directories: [directory(oldDirectory), directory(newDirectory)] } : {}),
      ...(id === "selection" ? { selectionDirectory: directory(moveDirectory) } : {}) };
    if (holdReads) {
      const count = (calls.get(id) ?? 0) + 1;
      calls.set(id, count);
      dispatches.push({ first: count === 1, trigger: sent.diagnostic?.trigger });
      const gate = deferred<void>();
      pending.push({ release: () => gate.resolve(), first: count === 1 });
      await gate.promise;
    }
    return page;
  };
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(demand);
    await queries.refresh();
    holdReads = true;
    moved = true;
    const event = (kind: "directories" | "working", path = "/checkouts/new"): AgentEvent => ({
      backend: "codex", federationTarget: target,
      notification: kind === "directories" ? remote
        ? { method: "navigation/invalidated", params: { sourceMethod: "navigation/threadDirectories/updated" } }
        : { method: "navigation/threadDirectories/updated", params: { reason: "selected-thread", threadIds: ["moved"] } }
        : remote ? { method: "navigation/invalidated", params: { sourceMethod: "navigation/threadGitWorkingState/updated", ...{ worktreePath: path } } }
        : { method: "navigation/threadGitWorkingState/updated", params: { worktreePath: path, fetchedAt, gitWorkingState: null } },
    });
    queries.invalidate(undefined, owners, event("directories"));
    const refreshed = queries.refresh(undefined, owners, true);
    // The first four resources have captured responses. Later waves contain
    // child trays and directories that have no rows on either notified path.
    for (let wave = 0; wave < demand.size; wave++) {
      for (let tick = 0; tick < 20; tick++) await Promise.resolve();
      if (pending.length === 0) break;
      if (wave === 0) {
        fetchedAt = 2;
        queries.invalidate(undefined, owners, event("working"));
      } else if (pending.some(({ first }) => first)) {
        queries.invalidate(undefined, owners, event("working", "/absent"));
      }
      for (const { release } of pending.splice(0)) release();
    }
    await refreshed;
    const pages = queries.getSnapshot().resources;
    expect(pages.get("old")?.state.page?.counts.total).toBe(0);
    expect(pages.get("new")?.state.page?.counts.total).toBe(1);
    expect(pages.get("directory-index")?.state.page?.directories?.map((directory) => directory.counts.total)).toEqual([0, 1]);
    expect(pages.get("selection")?.state.page?.selectionDirectory?.key).toBe(newDirectory);
    for (const id of ["new", "selection"]) {
      expect(pages.get(id)?.state.page?.entries[0]?.row).toMatchObject({ gitWorkingStateFetchedAt: 2,
        linkedDirectories: [{ path: "/new", worktreePath: "/checkouts/new" }] });
    }
    for (let i = 0; i < children; i++) {
      expect(pages.get(`tray-${i}`)?.state.page?.entries[0]?.placement).toEqual({ kind: "child", parent: ref(`parent-${i}`) });
    }
    const actualReads = [...calls.values()].reduce((sum, count) => sum + count, 0);
    const expectedReads = demand.size + 2 + Number(proof !== "complete");
    expect(actualReads, `${children} trays and ${children + 2} directories, ${remote ? "remote" : "local"}`).toBe(expectedReads);
    expect(Object.fromEntries(calls)).toEqual(Object.fromEntries([...demand.keys()].map((id) => [id,
      id === "new" || id === "selection" || (id === "tray-0" && proof !== "complete") ? 2 : 1])));
    for (const { first, trigger } of dispatches) {
      expect(trigger).toBe(first ? "navigation/threadDirectories/updated" : "navigation/threadGitWorkingState/updated");
    }
  } finally {
    for (const { release } of pending) release();
    queries.dispose();
  }
}

it.each([[4, false], [12, false], [12, true]] as const)("keeps dispatched unaffected pages during a directory move with %i trays (remote: %s)",
  async (size, remote) => {
    await checkDirectoryMoveWithWorkingState(size, remote, "complete");
});

it("repeats a directory-move read only when the new page can contain a changed working state", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 4, max: 16 }), fc.boolean(), fc.constantFrom("complete", "partial", "truncated"),
    checkDirectoryMoveWithWorkingState), { numRuns: 24 });
});

type SeenRace = "absent" | "off-page" | "tray-descriptor" | "exact-descriptor" | "legacy" | "partial";
type SeenRaceCause = "navigation/threadDirectories/updated" | "navigation/remoteThreadPins/changed"
  | "federation/eventStream/changed" | "scoped-pins" | "none";

async function checkSeenDuringMembershipRefresh(
  size: number, scope: "local" | "mounted" | "remote", race: SeenRace, timing: "queued" | "dispatched" | "no-seen",
  cause: SeenRaceCause, overtaken = false,
) {
  const peer = { scope: "remote", instanceId: "peer" } as const;
  const target = scope === "remote" ? peer : undefined;
  const ownerInstanceId = scope === "mounted" ? peer.instanceId : undefined;
  const ref = (threadId: string) => ({ backend: "codex" as const, threadId });
  const seenRef = { ...ref("seen-thread"), ownerInstanceId };
  const parents = Array.from({ length: size }, (_, i) => ({ ...ref(`parent-${i}`), ownerInstanceId: target?.instanceId }));
  const demand = new Map(parents.map((parent, i) => [parent.threadId, {
    protocol: 2, consumer: "main-sidebar", federationTarget: target, inventory: target ? "owner" : "viewer",
    query: i === 0 && race === "exact-descriptor" ? { kind: "exact", identities: [parent] } : { kind: "children", parent,
      ...(i === 0 && race === "tray-descriptor" ? { directoryKey: "directory:/selected" } : {}) },
  } satisfies NavigationQueryRequest]));
  const dispatches: { id: string; trigger?: string; invalidations?: number }[] = [];
  const firstWave = deferred<void>();
  const release = deferred<void>();
  let measuring = false;
  let membershipChanged = false;
  let seen = false;
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: async (request) => {
    const query = request.query;
    if (query.kind !== "children" && query.kind !== "exact") throw new Error("Unexpected query");
    const parent = query.kind === "children" ? query.parent : query.identities[0]!;
    const id = parent.threadId;
    const first = id === parents[0]!.threadId;
    const offPage = membershipChanged && first && race === "off-page";
    const descriptor = membershipChanged && first && (race === "exact-descriptor" || race === "tray-descriptor");
    const hasProof = !membershipChanged || !first || (race !== "legacy" && race !== "partial");
    // A local row sharing a mounted thread's ID does not depend on that peer.
    const child = first && scope === "mounted" ? seenRef.threadId : `${id}-child`;
    const member = ref(query.kind === "exact" ? id : child);
    // The owner captures a page and its collection-wide proof together. The
    // new child is beyond this window's displayed range and affects counts.
    const counts = { total: offPage ? 2 : 1, active: 0, unread: Number(offPage && !seen), review: 0 };
    const row: NavigationRow = { ref: { ...member, ownerInstanceId: target?.instanceId }, id: member.threadId,
      source: member.backend, rowRevision: id, title: id,
      titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 0,
      nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" };
    const page: NavigationQueryPage = {
      protocol: 2, queryKey: id, generation: id, ownerEpoch: "fixture", countsRevision: `${membershipChanged}:${seen}`,
      counts, coverage: membershipChanged && first && race === "partial" ? { state: "checking" } : { state: "complete" },
      complete: !offPage, ...(offPage ? { nextCursor: "next" } : {}),
      entries: [{ row, orderKey: id, placement: query.kind === "children" ? { kind: "child", parent } : { kind: "root" } }],
      ...(descriptor ? { selectionDirectory: { key: "directory:/selected", kind: "directory", label: "Selected",
        pinnedRootCount: 0, unpinnedRootCount: 1, launchpadPresent: false,
        counts: { total: 2, active: 0, unread: Number(!seen), review: 0 } } } : {}),
      ...(!target ? { viewerRowOwners: ownerInstanceId && membershipChanged ? [ownerInstanceId] : [] } : {}),
      ...(hasProof ? { metadataDependencies: {
        version: 1, prKeys: [], threadKeys: [member, ...(offPage || descriptor ? [seenRef] : [])].map(navigationIdentityKey).sort(),
        ...(target ? { workingStatePaths: [] } : {}),
      } } : {}),
    };
    if (measuring) {
      dispatches.push({ id, trigger: request.diagnostic?.trigger, invalidations: request.diagnostic?.invalidations });
      if (dispatches.length === 4) firstWave.resolve();
      await release.promise;
    }
    return page;
  } });
  try {
    queries.setDemand(demand);
    await queries.refresh();
    measuring = true;
    membershipChanged = cause !== "none" && cause !== "scoped-pins";
    if (cause !== "none") {
      const event: AgentEvent = { backend: "codex", federationTarget: target, notification:
        cause === "federation/eventStream/changed"
          ? { method: cause, params: { instanceId: peer.instanceId, epoch: "recovered" } }
          : cause === "navigation/remoteThreadPins/changed" || cause === "scoped-pins"
            ? { method: "navigation/remoteThreadPins/changed", params: { instanceId: peer.instanceId,
                ...(cause === "scoped-pins" ? { rowChanges: [{ ...ref("unrelated"), ownerInstanceId: peer.instanceId }] } : {}) } }
            : target ? { method: "navigation/invalidated", params: { sourceMethod: cause } }
              : { method: cause, params: { reason: "selected-thread", threadIds: ["moved"] } } };
      queries.invalidate(undefined, undefined, event);
    }
    const refreshed = queries.refresh(undefined, undefined, true);
    if (timing === "dispatched") await firstWave.promise;
    seen = timing !== "no-seen";
    const seenEvent = (threadId: string): AgentEvent => ({
      backend: "codex", federationTarget: scope === "local" ? undefined : peer, notification: scope === "local"
        ? { method: "navigation/thread/seen", params: { threadId, seenUpdatedAt: 2 } }
        : { method: "navigation/invalidated", params: { sourceMethod: "navigation/thread/seen", threadId } },
    });
    const beforeSeen = queries.getSnapshot();
    const duplicateSeen = race === "off-page" && timing === "dispatched";
    if (duplicateSeen) queries.invalidate(undefined, undefined, seenEvent("unrelated"));
    if (seen) queries.invalidate(undefined, undefined, seenEvent(seenRef.threadId));
    if (duplicateSeen) queries.invalidate(undefined, undefined, seenEvent(seenRef.threadId));
    if (overtaken) queries.invalidate(parents[0]!.threadId, undefined, { backend: "codex", notification: {
      method: "thread/parent/set", params: { threadId: seenRef.threadId, parentThreadId: parents[0]!.threadId },
    } });
    const fencedAtNotice = queries.getSnapshot() !== beforeSeen;
    const seenRefresh = queries.refresh(undefined, undefined, true);
    release.resolve();
    await Promise.all([refreshed, seenRefresh]);
    const repeats = timing === "dispatched" && race !== "absent" ? 1 : 0;
    const retryTrigger = overtaken ? "thread/parent/set" : "navigation/thread/seen";
    const causes = new Map<string | undefined, number>();
    for (const { trigger } of dispatches) causes.set(trigger, (causes.get(trigger) ?? 0) + 1);
    expect(Object.fromEntries(causes)).toEqual({
      ...(membershipChanged ? { [cause]: size } : {}),
      ...(repeats ? { [retryTrigger]: repeats } : {}),
    });
    if (race === "absent") expect(fencedAtNotice).toBe(false);
    if (repeats) {
      expect(dispatches.find(({ trigger }) => trigger === retryTrigger)).toMatchObject({
        id: parents[0]!.threadId, invalidations: (duplicateSeen ? 3 : 1) + Number(overtaken),
      });
    }
    for (const [i, parent] of parents.entries()) {
      const page = queries.getSnapshot().resources.get(parent.threadId)?.state.page;
      const exact = i === 0 && race === "exact-descriptor";
      expect(page?.entries[0]?.placement).toEqual(exact ? { kind: "root" } : { kind: "child", parent });
      expect(page?.counts).toMatchObject({ total: i === 0 && race === "off-page" ? 2 : 1, unread: 0 });
      if (i === 0 && (race === "tray-descriptor" || exact)) {
        expect(page?.selectionDirectory?.counts).toMatchObject({ total: 2, unread: 0 });
      }
    }
  } finally {
    release.resolve();
    queries.dispose();
  }
}

it.each([
  ["none", "queued"],
  ["scoped-pins", "queued"],
  ["navigation/threadDirectories/updated", "no-seen"],
  ["navigation/threadDirectories/updated", "queued"],
  ["navigation/threadDirectories/updated", "dispatched"],
  ["navigation/remoteThreadPins/changed", "dispatched"],
] as const)("attributes 12 viewer trays to %s with seen %s", async (cause, timing) => {
  await checkSeenDuringMembershipRefresh(12, "local", "absent", timing, cause);
});

it.each(["tray-descriptor", "exact-descriptor", "legacy", "partial"] as const)(
  "repeats just the dispatched tray or selection with %s evidence", async (race) => {
    await checkSeenDuringMembershipRefresh(12, "local", race, "dispatched", "navigation/threadDirectories/updated");
  },
);

it("attributes an off-page member's retry to the seen notice found in the returned proof", async () => {
  navigationListingDiagnostics.setEnabled(true);
  try {
    await checkSeenDuringMembershipRefresh(12, "local", "off-page", "dispatched", "navigation/threadDirectories/updated");
    const events = navigationListingDiagnostics.snapshot().events.filter(({ trigger }) => trigger === "navigation/thread/seen");
    const notices = events.filter(({ phase }) => phase === "invalidate");
    expect(notices).toHaveLength(3);
    const retries = events.filter(({ phase }) => phase === "dispatch");
    expect(retries.map(({ batch }) => batch)).toEqual([notices[1]?.batch]);
  } finally {
    navigationListingDiagnostics.setEnabled(false);
  }
});

it("counts deferred seen notices when a later event fences the membership read", async () => {
  await checkSeenDuringMembershipRefresh(12, "local", "off-page", "dispatched", "navigation/threadDirectories/updated", true);
});

it("retries dispatched trays only when the next owner baseline can depend on the seen thread", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 4, max: 16 }), fc.constantFrom("local", "mounted", "remote"),
    fc.constantFrom("absent", "off-page", "tray-descriptor", "exact-descriptor", "legacy", "partial"),
    fc.constantFrom("queued", "dispatched"), async (size, scope, race, timing) => {
      await checkSeenDuringMembershipRefresh(size, scope, race, timing,
        scope === "remote" ? "federation/eventStream/changed" : "navigation/threadDirectories/updated");
    }), { numRuns: 36 });
});

it("publishes one loading snapshot when a pin refresh queues the admitted directory sections", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(6, 12), async (size) => {
    const read = vi.fn(async (request: NavigationQueryRequest): Promise<NavigationQueryPage> => {
      const key = JSON.stringify(request.query);
      const ref = { backend: "codex", threadId: key } as const;
      const row: NavigationRow = { id: key, source: ref.backend, ref, rowRevision: key, title: key, titleSource: "explicit",
        linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
        queueCount: 0, queueState: "unknown" };
      return { protocol: 2, queryKey: key, generation: key, ownerEpoch: "viewer", countsRevision: key,
        counts: { total: 1, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" }, complete: true,
        entries: [{ row, orderKey: navigationIdentityKey(ref), placement: { kind: "root" } }] };
    });
    const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
    try {
      const keys = Array.from({ length: size }, (_, i) => `project-${i}`);
      queries.setDemand(new Map(keys.map((key) => [key, { protocol: 2, inventory: "viewer", consumer: "main-sidebar",
        query: { kind: "directory", directoryKey: key, roots: "unpinned" } } satisfies NavigationQueryRequest])));
      await queries.refresh();
      const population = () => [...queries.getSnapshot().resources.values()].map(({ state }) => state.page?.entries[0]?.row.id);
      const before = population();
      queries.invalidate(undefined, [{ scope: "local" }], { backend: "codex", notification: {
        method: "navigation/remoteThreadPins/changed", params: { instanceId: "peer", threadId: "mount", pinned: true, publicationId: "mount-1" },
      } });
      const loadingSnapshots: number[] = [];
      const populations: ReturnType<typeof population>[] = [];
      const unsubscribe = queries.subscribe(() => {
        loadingSnapshots.push([...queries.getSnapshot().resources.values()].filter(({ loading }) => loading).length);
        populations.push(population());
      });
      read.mockClear();
      const refresh = queries.refresh(undefined, [{ scope: "local" }], true);
      const initialLoading = [...loadingSnapshots];
      await refresh;
      unsubscribe();
      expect(initialLoading).toEqual([size]);
      expect(read).toHaveBeenCalledTimes(size);
      expect(populations.every((published) => JSON.stringify(published) === JSON.stringify(before))).toBe(true);
    } finally { queries.dispose(); }
  }), { numRuns: 12 });
});

it("lets a pin reply join its dispatched replacement without delaying other scoped refreshes", async () => {
  const owners = [{ scope: "local" }] as const;
  const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", inventory: "viewer",
    query: { kind: "directory", directoryKey: "project", roots: "unpinned" } };
  const before: NavigationQueryPage = { protocol: 2, queryKey: "project", generation: "old", ownerEpoch: "viewer",
    countsRevision: "old", counts: { total: 0, active: 0, unread: 0, review: 0 },
    coverage: { state: "complete" }, complete: true, entries: [] };
  const dispatched = deferred<void>();
  const replacement = deferred<NavigationQueryPage>();
  const read = vi.fn(async () => before);
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([["project", request]]));
    await queries.refresh();
    read.mockClear();
    read.mockImplementationOnce(() => {
      dispatched.resolve();
      return replacement.promise;
    });
    queries.invalidate(undefined, owners, { backend: "codex", notification: {
      method: "navigation/remoteThreadPins/changed",
      params: { instanceId: "peer", threadId: "mount", pinned: true, publicationId: "mount-1" },
    } });
    const fromBroadcast = queries.refresh(undefined, owners, true);
    await dispatched.promise;

    let pinCompleted = false;
    const fromReply = queries.refresh(undefined, owners, true, undefined, "action/remote-pin-add")
      .then(() => { pinCompleted = true; });
    await queries.refresh(undefined, owners, true);
    expect(pinCompleted).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);

    replacement.resolve({ ...before, countsRevision: "new" });
    await Promise.all([fromBroadcast, fromReply]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(queries.getSnapshot().resources.get("project")?.state.page?.countsRevision).toBe("new");
  } finally {
    replacement.resolve(before);
    queries.dispose();
  }
});

it("lets the pin reply recover a failed broadcast read, including a failure while it waits", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), async (replyBeforeFailure) => {
    const owners = [{ scope: "local" }] as const;
    const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", inventory: "viewer",
      query: { kind: "directory", directoryKey: "project", roots: "unpinned" } };
    const initial: NavigationQueryPage = { protocol: 2, queryKey: "project", generation: "old", ownerEpoch: "viewer",
      countsRevision: "old", counts: { total: 0, active: 0, unread: 0, review: 0 },
      coverage: { state: "complete" }, complete: true, entries: [] };
    const dispatched = deferred<void>();
    const fail = deferred<void>();
    const read = vi.fn(async () => initial);
    const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
    const pin = { backend: "codex", notification: { method: "navigation/remoteThreadPins/changed", params: {
      instanceId: "peer", threadId: "mounted", pinned: true, publicationId: "mount-1",
    } } } as const;
    const reply = () => {
      queries.invalidate(undefined, owners, pin);
      return queries.refresh(undefined, owners, true, undefined, "action/remote-pin-add");
    };
    try {
      queries.setDemand(new Map([["directory", request]]));
      await queries.refresh();
      read.mockClear().mockImplementationOnce(async () => {
        dispatched.resolve();
        await fail.promise;
        throw new Error("[navigation_busy] Read admission is occupied");
      }).mockResolvedValueOnce({ ...initial, generation: "new", countsRevision: "new" });

      queries.invalidate(undefined, owners, pin);
      const broadcast = queries.refresh(undefined, owners, true);
      await dispatched.promise;
      const earlyReply = replyBeforeFailure ? reply() : undefined;
      fail.resolve();
      await broadcast;
      await (earlyReply ?? reply());
      expect(read).toHaveBeenCalledTimes(2);
      expect(queries.getSnapshot().resources.get("directory")?.state).toMatchObject({
        stale: false, error: undefined, page: { countsRevision: "new" },
      });
    } finally {
      fail.resolve();
      queries.dispose();
    }
  }), { numRuns: 2, examples: [[false], [true]] });
});

it("retires either root anchor named by one companion mount before the first request", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.integer({ min: 0, max: 4 }), async (childAnchor, survivors) => {
    const parent = { backend: "codex", threadId: "parent", ownerInstanceId: "peer-parent" } as const;
    const child = { backend: "codex", threadId: "child", ownerInstanceId: "peer-child" } as const;
    const remaining = Array.from({ length: survivors }, (_, index) => ({ backend: "codex" as const, threadId: `survivor-${index}` }));
    const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", inventory: "viewer",
      query: { kind: "directory", directoryKey: "project", roots: "unpinned" } };
    let mounted = false;
    const read = vi.fn(async (sent: NavigationQueryRequest): Promise<NavigationQueryPage> => {
      const roots = mounted ? remaining : [child, parent, ...remaining];
      const anchor = sent.anchor;
      if (anchor?.kind === "thread" && !roots.some((ref) => navigationIdentityKey(ref) === navigationIdentityKey(anchor.ref))) {
        throw new Error("[navigation_anchor_missing] The anchor has left the viewer's unpinned roots");
      }
      return { protocol: 2, queryKey: "project", generation: mounted ? "new" : "old", ownerEpoch: "viewer",
        countsRevision: mounted ? "new" : "old", counts: { total: roots.length, active: 0, unread: 0, review: 0 },
        coverage: { state: "complete" }, complete: true, entries: roots.map((ref) => ({
          row: { ref, id: ref.threadId, source: ref.backend, title: ref.threadId, titleSource: "explicit", rowRevision: "r",
            linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
            queueCount: 0, queueState: "unknown" }, placement: { kind: "root" }, orderKey: ref.threadId,
        })) };
    });
    const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
    try {
      queries.setDemand(new Map([["directory", request]]));
      await queries.refresh();
      queries.setVisibleAnchor("directory", { kind: "thread", ref: childAnchor ? child : parent });
      read.mockClear();
      mounted = true;
      const publication = { instanceId: parent.ownerInstanceId, threadId: parent.threadId, pinned: true,
        publicationId: "mount-1", anchorChanges: [parent, child] };
      queries.invalidate(undefined, [{ scope: "local" }], { backend: parent.backend,
        notification: { method: "navigation/remoteThreadPins/changed", params: publication } });
      await queries.refresh(undefined, undefined, true);
      expect(read.mock.calls.map(([sent]) => sent.anchor)).toEqual([remaining[0]
        ? { kind: "thread", ref: remaining[0] } : undefined]);
      expect(queries.getSnapshot().resources.get("directory")?.state.page?.entries.map(({ row }) => row.ref)).toEqual(remaining);
    } finally { queries.dispose(); }
  }), { numRuns: 12, examples: [[true, 1], [false, 1]] });
});

// Settle and Unsettle move rows out of a page split by Settle in either
// direction. A peer's invalidation carries no direction, and Settle
// Unpinned... names every thread it moved in one event; the anchor must step
// past all of them either way, or the next read names a row that has left.
it("moves the anchor past every thread a Settle or Unsettle takes out of its section", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("exclude" as const, "only" as const), fc.boolean(),
    fc.integer({ min: 1, max: 3 }), fc.nat(), fc.integer({ min: 0, max: 3 }), async (settled, remote, movedCount, anchorPick, survivors) => {
    const target = remote ? { scope: "remote" as const, instanceId: "peer" } : undefined;
    const ref = (threadId: string) => ({ backend: "codex" as const, threadId, ...(target ? { ownerInstanceId: target.instanceId } : {}) });
    const moved = Array.from({ length: movedCount }, (_, index) => ref(`moved-${index}`));
    const remaining = Array.from({ length: survivors }, (_, index) => ref(`survivor-${index}`));
    const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", inventory: remote ? "owner" : "viewer",
      federationTarget: target, query: { kind: "directory", directoryKey: "project", roots: "unpinned", settled } };
    let after = false;
    const read = vi.fn(async (sent: NavigationQueryRequest): Promise<NavigationQueryPage> => {
      const roots = after ? remaining : [...moved, ...remaining];
      const anchor = sent.anchor;
      if (anchor?.kind === "thread" && !roots.some((row) => navigationIdentityKey(row) === navigationIdentityKey(anchor.ref))) {
        throw new Error("[navigation_anchor_missing] The anchor has left this section");
      }
      return { protocol: 2, queryKey: "project", generation: after ? "new" : "old", ownerEpoch: "owner",
        countsRevision: after ? "new" : "old", counts: { total: roots.length, active: 0, unread: 0, review: 0 },
        coverage: { state: "complete" }, complete: true, entries: roots.map((row) => ({
          row: { ref: row, id: row.threadId, source: row.backend, title: row.threadId, titleSource: "explicit", rowRevision: "r",
            linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
            queueCount: 0, queueState: "unknown" }, placement: { kind: "root" }, orderKey: row.threadId,
        })) };
    });
    const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
    try {
      queries.setDemand(new Map([["section", request]]));
      await queries.refresh();
      queries.setVisibleAnchor("section", { kind: "thread", ref: moved[anchorPick % movedCount]! });
      read.mockClear();
      after = true;
      const threadIds = moved.length > 1 ? { threadIds: moved.map((row) => row.threadId) } : {};
      const event: AgentEvent = remote
        ? { backend: "codex", federationTarget: target, notification: { method: "navigation/invalidated",
          params: { sourceMethod: "thread/settled/updated", threadId: moved[0]!.threadId, ...threadIds } } }
        // Locally the event says which way: Settle leaves Unpinned, Unsettle leaves Settled.
        : { backend: "codex", notification: { method: "thread/settled/updated",
          params: { threadId: moved[0]!.threadId, ...(settled === "exclude" ? { settledAt: 5 } : {}), ...threadIds } } };
      queries.invalidate(undefined, [target ?? { scope: "local" }], event);
      await queries.refresh(undefined, undefined, true);
      expect(read.mock.calls.map(([sent]) => sent.anchor)).toEqual([remaining[0] ? { kind: "thread", ref: remaining[0] } : undefined]);
      expect(queries.getSnapshot().resources.get("section")?.state.page?.entries.map(({ row }) => row.ref)).toEqual(remaining);
    } finally { queries.dispose(); }
  }), { numRuns: 24, examples: [
    // A peer settles the anchored thread: its invalidation carries no settledAt.
    ["exclude", true, 1, 0, 1],
    // Settle Unpinned... moves three threads in one event; the anchor is the second.
    ["exclude", false, 3, 1, 2],
  ] });
});

// The owner is a fixed ordered list. A metadata event can fence a read but
// cannot revoke the operator's saved Load more demand for that list.
async function interruptedResume(firstPage: number, extraRows: number, interruptedPage: number) {
  const total = firstPage + extraRows;
  const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", inventory: "viewer",
    pageSize: firstPage, query: { kind: "directory", directoryKey: "project", roots: "unpinned" } };
  const rows: NavigationRow[] = Array.from({ length: total }, (_, index) => ({
    id: `thread-${index}`, source: "codex", ref: { backend: "codex", threadId: `thread-${index}` },
    title: `Thread ${index}`, titleSource: "explicit", rowRevision: "row", linkedDirectories: [],
    inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
    queueCount: 0, queueState: "unknown",
  }));
  const dispatched = deferred<void>();
  const delivery = deferred<void>();
  const read = vi.fn(async (sent: NavigationQueryRequest): Promise<NavigationQueryPage> => {
    if (read.mock.calls.length === interruptedPage + 1) {
      dispatched.resolve();
      await delivery.promise;
    }
    const start = Number(sent.cursor ?? 0);
    const end = Math.min(total, start + (sent.pageSize ?? firstPage));
    return { protocol: 2, queryKey: "project", generation: "generation", ownerEpoch: "owner", countsRevision: "revision",
      counts: { total, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" },
      entries: rows.slice(start, end).map((row) => ({ row, placement: { kind: "root" }, orderKey: row.id })),
      rangeStart: start, complete: end === total, nextCursor: end < total ? String(end) : undefined };
  });
  const onRangeReset = vi.fn();
  const onLoadMore = vi.fn();
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined, {
    loadedRowsByQuery: { [navigationResumeQueryKey(request)]: firstPage + 100 }, onRangeReset, onLoadMore,
  });
  try {
    queries.setDemand(new Map([["project", request]]));
    await dispatched.promise;
    queries.invalidate();
    const refresh = queries.refresh();
    delivery.resolve();
    await refresh;
    expect(queries.getSnapshot().resources.get("project")?.state.page?.entries.map(({ row }) => row.id))
      .toEqual(rows.map((row) => row.id));
    expect(onRangeReset).not.toHaveBeenCalled();
    expect(onLoadMore).not.toHaveBeenCalled();
  } finally { queries.dispose(); }
}

it("restores saved rows after metadata fences the opening read", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 10 }), fc.integer({ min: 1, max: 40 }),
    fc.integer({ min: 0, max: 1 }), interruptedResume));
});

it("keeps a second row when the one-row opening page is invalidated before delivery", async () => {
  await interruptedResume(1, 1, 0);
});

const checkoutDirectoryRequest: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", inventory: "viewer",
  query: { kind: "directory", directoryKey: "project" } };

function checkoutPage(generation: string, start: number, count: number, total: number): NavigationQueryPage {
  const end = Math.min(total, start + count);
  const entries = Array.from({ length: end - start }, (_, offset) => {
    const index = start + offset;
    const id = `thread-${index}`;
    const row: NavigationRow = { id, source: "codex", ref: { backend: "codex", threadId: id },
      title: id, titleSource: "explicit", rowRevision: generation, projectKey: `/checkout/${index}`, linkedDirectories: [],
      inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" };
    return { row, placement: { kind: "root" as const }, orderKey: id };
  });
  return { protocol: 2, queryKey: "project", generation, ownerEpoch: "owner", countsRevision: generation,
    counts: { total, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" }, entries,
    rangeStart: start, complete: end === total, nextCursor: end < total ? String(end) : undefined };
}

const directoryChange: AgentEvent = { backend: "codex", notification: { method: "navigation/threadDirectories/updated",
  params: { reason: "selected-thread", threadIds: ["thread-0"] } } };
const workingStateChange = (index: number): AgentEvent => ({ backend: "codex", notification: {
  method: "navigation/threadGitWorkingState/updated",
  params: { worktreePath: `/checkout/${index}`, fetchedAt: 1, gitWorkingState: null },
} });

async function checkScopedEnrichmentContinuation(paginated: boolean, noticeMatches: boolean) {
  const peer = { scope: "remote", instanceId: "peer" } as const;
  const cursorDispatched = deferred<void>();
  const release = deferred<void>();
  let generation = "before";
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    const observed = generation;
    if (sent.cursor && observed === "before") {
      cursorDispatched.resolve();
      await release.promise;
    }
    if (sent.federationTarget?.scope === "remote") {
      return { ...checkoutPage(observed, 0, 1, 1), remoteOwner: { instanceId: peer.instanceId, instanceLabel: "Peer" } };
    }
    const start = sent.cursor ? Number(sent.cursor) : 0;
    const result = checkoutPage(observed, start, paginated && observed === "before" ? 1 : 2, paginated ? 2 : 1);
    return { ...result, metadataDependencies: { version: 1 as const,
      threadKeys: [navigationIdentityKey({ backend: "codex", threadId: "thread-0" }),
        ...(paginated ? [navigationIdentityKey({ backend: "codex", threadId: "thread-1" })] : [])], prKeys: [] } };
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([
      ["project", checkoutDirectoryRequest],
      ["peer", { ...checkoutDirectoryRequest, inventory: "owner", federationTarget: peer }],
    ]));
    await queries.refresh();
    read.mockClear();
    const more = paginated ? queries.loadMore("project") : Promise.resolve();
    if (paginated) await cursorDispatched.promise;
    generation = "after";
    // The peer has the same thread id as a local row. Only the local owner is
    // publishing, and the local continuation may already contain an old chip.
    const threadId = noticeMatches ? `thread-${Number(paginated)}` : "other-thread";
    queries.invalidate(undefined, undefined, { backend: "codex", notification: {
      method: "navigation/sidebarEnrichment/updated", params: { sidebarEnrichmentRows: [{ backend: "codex", threadId }] },
    } });
    const refreshed = queries.refresh(undefined, undefined, true);
    release.resolve();
    await Promise.all([more, refreshed]);
    const published = queries.getSnapshot().resources;
    expect(published.get("peer")?.state.page?.generation).toBe("before");
    expect(published.get("project")?.state.page).toMatchObject({ generation: noticeMatches ? "after" : "before",
      complete: true, entries: Array.from({ length: paginated ? 2 : 1 }, (_, index) =>
        ({ row: { id: `thread-${index}`, rowRevision: noticeMatches ? "after" : "before" } })) });
    expect(read.mock.calls.filter(([request]) => !request.cursor)).toHaveLength(Number(noticeMatches));
  } finally { release.resolve(); queries.dispose(); }
}

it("fences a continuation when enrichment changes an off-page row without refreshing another owner", async () => {
  await checkScopedEnrichmentContinuation(true, true);
});

it("uses the complete row population to scope sidebar enrichment across reads", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), checkScopedEnrichmentContinuation), { numRuns: 5 });
});

async function checkExpiredFencedRefresh(visibleRows: number, firstPageRows: number) {
  const cursorDispatched = deferred<void>();
  const expireCursor = deferred<void>();
  let generation = "initial";
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    if (generation === "overtaken" && sent.cursor) {
      cursorDispatched.resolve();
      await expireCursor.promise;
      generation = "recovered";
      throw new Error("[navigation_cursor_expired] Navigation cursor expired");
    }
    return checkoutPage(generation, 0, generation === "overtaken" ? firstPageRows : visibleRows, visibleRows);
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([["project", checkoutDirectoryRequest]]));
    await queries.refresh();
    read.mockClear();
    generation = "overtaken";
    queries.invalidate(undefined, undefined, directoryChange);
    const refreshed = queries.refresh(undefined, undefined, true);
    await cursorDispatched.promise;
    // A path beyond the first page cannot be excluded when the cursor fails.
    queries.invalidate(undefined, undefined, workingStateChange(visibleRows - 1));
    expireCursor.resolve();
    await refreshed;
    expect(queries.getSnapshot().resources.get("project")?.state).toMatchObject({
      stale: false, error: undefined, rebaselineRequired: false, page: { generation: "recovered", complete: true },
    });
    expect(read.mock.calls.map(([sent]) => sent.cursor)).toEqual([undefined, String(firstPageRows), undefined]);
  } finally { expireCursor.resolve(); queries.dispose(); }
}

it("replaces a fenced two-row refresh when its cursor expires before the second row", async () => {
  await checkExpiredFencedRefresh(2, 1);
});

it("recovers the displayed range when a working-state notice overtakes an expired refresh cursor", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 20 }), fc.nat(100), async (visible, split) => {
    await checkExpiredFencedRefresh(visible, 1 + split % (visible - 1));
  }), { numRuns: 20 });
});

async function checkFencedSavedDepth(savedRows: number, matchingRow: number, noticePage: number, oversized = false) {
  const dispatched = deferred<void>();
  const delivery = deferred<void>();
  let opening = 0;
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    if (!sent.cursor) opening++;
    const start = Number(sent.cursor ?? 0);
    const page = checkoutPage(opening === 1 ? "overtaken" : "recovered", start, 1, savedRows);
    if (opening === 1 && start === noticePage) {
      dispatched.resolve();
      await delivery.promise;
      if (oversized) {
        oversized = false;
        page.entries[0]!.row.title = "x".repeat(NAVIGATION_QUERY_MAX_RESULT_BYTES);
      }
    }
    return page;
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined,
    { loadedRowsByQuery: { [navigationResumeQueryKey(checkoutDirectoryRequest)]: savedRows } });
  try {
    queries.setDemand(new Map([["project", checkoutDirectoryRequest]]));
    queries.invalidate(undefined, undefined, directoryChange);
    const refreshed = queries.refresh(undefined, undefined, true);
    await dispatched.promise;
    queries.invalidate(undefined, undefined, workingStateChange(matchingRow));
    delivery.resolve();
    await refreshed;
    const page = queries.getSnapshot().resources.get("project")?.state.page;
    // An overtaken generation owes no more paid continuations after the notice.
    // Reads already issued keep their place in the same eight-read budget.
    const expected = Math.min(savedRows, 9 - noticePage);
    const cursors = read.mock.calls.map(([sent]) => sent.cursor);
    expect(page?.generation).toBe("recovered");
    expect(page?.entries.map(({ row }) => row.id)).toEqual(Array.from({ length: expected }, (_, i) => `thread-${i}`));
    expect(cursors.slice(1, cursors.lastIndexOf(undefined))).toEqual(Array.from({ length: noticePage }, (_, i) => String(i + 1)));
    expect(cursors.filter(Boolean)).toHaveLength(noticePage + expected - 1);
  } finally { delivery.resolve(); queries.dispose(); }
}

it("leaves all eight saved-depth continuations for the replacement after a first-page match", async () => {
  await checkFencedSavedDepth(9, 0, 0);
});

it("restores nine saved rows when the opening notice refers to a checkout on page two", async () => {
  await checkFencedSavedDepth(9, 1, 0);
});

it("reserves the next paid attempt when a fenced continuation exceeds the page limit", async () => {
  await checkFencedSavedDepth(9, 2, 1, true);
});

it("preserves the remaining saved-depth budget for any matching row and notice timing", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 9 }), fc.nat(8), fc.nat(8), async (saved, match, notice) => {
    await checkFencedSavedDepth(saved, match % saved, notice % saved);
  }), { numRuns: 30, examples: [[9, 1, 0], [8, 5, 2], [9, 0, 1]] });
});

async function checkOwnerProofFirstPaint(firstRows: number, extraRows: number) {
  const savedRows = firstRows + extraRows;
  const target = { scope: "remote", instanceId: "peer" } as const;
  const request: NavigationQueryRequest = { ...checkoutDirectoryRequest, inventory: "owner", federationTarget: target };
  const dispatched = deferred<void>();
  const delivery = deferred<void>();
  const continuationDispatched = deferred<void>();
  const continuationDelivery = deferred<void>();
  const workingStatePaths = Array.from({ length: savedRows }, (_, i) => `/checkout/${i}`);
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    if (!sent.cursor) {
      dispatched.resolve();
      await delivery.promise;
    } else if (Number(sent.cursor) === firstRows) {
      continuationDispatched.resolve();
      await continuationDelivery.promise;
    }
    return expandNavigationRemoteOwner({ ...checkoutPage("current", Number(sent.cursor ?? 0), sent.cursor ? 1 : firstRows, savedRows),
      remoteOwner: { instanceId: target.instanceId, instanceLabel: "Peer" },
      metadataDependencies: { version: 1, threadKeys: [], prKeys: [], workingStatePaths } });
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined,
    { loadedRowsByQuery: { [navigationResumeQueryKey(request)]: savedRows } });
  try {
    queries.setDemand(new Map([["project", request]]));
    queries.invalidate(undefined, [target], { ...directoryChange, federationTarget: target });
    const refreshed = queries.refresh(undefined, [target], true);
    await dispatched.promise;
    queries.invalidate(undefined, [target], { ...workingStateChange(savedRows), federationTarget: target });
    delivery.resolve();
    await continuationDispatched.promise;
    // An owner-certified opening page is displayable before optional depth arrives.
    const visible = queries.getSnapshot().resources.get("project");
    expect(visible?.state.page?.entries.map(({ row }) => row.id)).toEqual(Array.from({ length: firstRows }, (_, i) => `thread-${i}`));
    expect(visible).toMatchObject({ loading: true, state: { stale: false } });
    continuationDelivery.resolve();
    await refreshed;
    expect(read.mock.calls.map(([sent]) => sent.cursor)).toEqual([undefined, ...Array.from({ length: extraRows }, (_, i) => String(firstRows + i))]);
    expect(queries.getSnapshot().resources.get("project")?.state.page?.entries).toHaveLength(savedRows);
  } finally { delivery.resolve(); continuationDelivery.resolve(); queries.dispose(); }
}

it("publishes an owner-certified first row before the saved-depth continuation responds", async () => {
  await checkOwnerProofFirstPaint(1, 1);
});

it("does not hold first paint for optional continuation after a disjoint owner proof", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 6 }), fc.integer({ min: 1, max: 8 }), checkOwnerProofFirstPaint), { numRuns: 20 });
});

it("shares one continuation budget across metadata replacements", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(0);
  try {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 12 }), async (interruptions) => {
      const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", pageSize: 1,
        query: { kind: "directory-index" } };
      let cursors = 0;
      const read = vi.fn(async (sent: NavigationQueryRequest): Promise<NavigationQueryPage> => {
        if (sent.cursor && ++cursors <= interruptions) queries.invalidate();
        const start = Number(sent.cursor ?? 0);
        return { protocol: 2, queryKey: "project", generation: "generation", ownerEpoch: "owner", countsRevision: "revision",
          counts: { total: 1000, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" }, complete: false,
          entries: [], nextCursor: String(start + 1), directories: [{ key: String(start), label: String(start), kind: "directory",
            counts: { total: 0, active: 0, unread: 0, review: 0 }, pinnedRootCount: 0, unpinnedRootCount: 0, launchpadPresent: false }] };
      });
      const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined,
        { loadedRowsByQuery: { [navigationResumeQueryKey(request)]: 110 } });
      try {
        queries.setDemand(new Map([["project", request]]));
        await queries.refresh();
        expect(cursors).toBe(8);
        expect(read.mock.calls.filter(([sent]) => sent.cursor).map(([sent]) => sent.deadlineAt)).toEqual(Array(8).fill(10_000));
        expect(queries.getSnapshot().resources.get("project")).toMatchObject({ loading: false, state: { error: undefined } });
      } finally { queries.dispose(); }
    }));
  } finally { clock.mockRestore(); }
});

it("reads only PR-bearing rows and never list counts on a PR-only change", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 5, max: 18 }), fc.boolean(), fc.boolean(), async (size, remote, renamed) => {
    const target = remote ? { scope: "remote" as const, instanceId: "peer" } : undefined;
    const pr = { provider: "github.com", org: "fixture", repo: "changes", number: 71,
      state: "pending", url: "https://github.com/fixture/changes/pull/71" } as const;
    const prKey = "github.com/fixture/changes#71";
    const aliasKey = "github.com/fixture/old-name#71";
    const parent = { backend: "codex", threadId: "parent", ownerInstanceId: target?.instanceId } as const;
    const child = { ...parent, threadId: "child" };
    const demand = new Map<string, NavigationQueryRequest>();
    const request = (query: NavigationQueryRequest["query"]): NavigationQueryRequest => ({
      protocol: 2, consumer: "main-sidebar", inventory: remote ? "owner" : "viewer", federationTarget: target, query,
    });
    demand.set("directory-index", request({ kind: "directory-index" }));
    demand.set("children", request({ kind: "children", parent }));
    demand.set("exact", request({ kind: "exact", identities: [child] }));
    for (let index = 0; index < size; index += 1) {
      demand.set(`project-${index}`, request({ kind: "directory", directoryKey: `project-${index}` }));
    }
    const read = vi.fn(async (request: NavigationQueryRequest): Promise<NavigationQueryPage> => {
      const key = JSON.stringify(request.query);
      const carriesChange = request.query.kind === "children" || request.query.kind === "exact";
      const prKeys = carriesChange ? [renamed && !remote ? aliasKey : prKey]
        : !remote && request.query.kind === "directory" ? [`github.com/fixture/${request.query.directoryKey}#71`] : [];
      const ref = carriesChange ? child : { ...parent, threadId: key };
      const row: NavigationRow = { id: ref.threadId, source: ref.backend, ref, rowRevision: key, title: key,
        titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 0,
        nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown", ...(carriesChange ? { prs: [pr] } : {}) };
      return { protocol: 2, queryKey: key, generation: key, ownerEpoch: "fixture", countsRevision: key,
        counts: { total: 1, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" }, complete: true,
        metadataDependencies: { version: 1, threadKeys: [], prKeys, prKeysComplete: true },
        entries: request.query.kind === "directory-index" ? [] : [{ row, orderKey: key, placement: { kind: "root" } }] };
    });
    const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
    try {
      queries.setDemand(demand);
      await queries.refresh();
      read.mockClear();
      queries.invalidate(undefined, [target ?? { scope: "local" }], { backend: "codex", federationTarget: target,
        ...(renamed && !remote ? { navigationPullRequestKeyAliases: [aliasKey] } : {}),
        notification: target ? { method: "navigation/invalidated", params: { sourceMethod: "pullRequest/status/updated" } }
          : { method: "pullRequest/status/updated", params: { prKey, pr } } });
      await queries.refresh(undefined, undefined, true);
      expect(read.mock.calls.map(([sent]) => sent.query.kind).sort()).toEqual(["children", "exact"]);
    } finally {
      queries.dispose();
    }
  }), { numRuns: 12, examples: [[5, false, false], [5, false, true]] });
});

it("keeps PR recovery live through an attachment race, legacy notices and stream gaps", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), async (certified, partial) => {
    const target = { scope: "remote", instanceId: "peer" } as const;
    const ref = { backend: "codex", threadId: "visible", ownerInstanceId: target.instanceId } as const;
    const key = "github.com/fixture/changes#71";
    const page = (value: number): NavigationQueryPage => ({
      protocol: 2, queryKey: "project", generation: String(value), ownerEpoch: "peer", countsRevision: String(value),
      counts: { total: 2, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" }, complete: !partial,
      ...(partial ? { nextCursor: `cursor-${value}` } : {}),
      ...(certified ? { metadataDependencies: { version: 1, threadKeys: [navigationIdentityKey({ ...ref, ownerInstanceId: undefined })],
        workingStatePaths: [], prKeys: value ? [key] : [], prKeysComplete: true } } : {}),
      entries: [{ orderKey: "visible", placement: { kind: "root" }, row: { ref, id: ref.threadId, source: ref.backend,
        title: "Visible", rowRevision: String(value), titleSource: "explicit", linkedDirectories: [],
        inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
        queueCount: 0, queueState: "unknown", ...(value ? { prs: [{ provider: "github.com", org: "fixture",
          repo: "changes", number: 71, url: "https://github.com/fixture/changes/pull/71",
          state: value === 1 ? "pending" : value === 2 ? "passing" : "merged" }] } : {}) } }],
    });
    let value = 0;
    const started = deferred<void>();
    const delayed = deferred<NavigationQueryPage>();
    const api = vi.fn(async () => page(value));
    const queries = new NavigationWindowQueries({ getNavigationQueryPage: api });
    const invalidate = (sourceMethod: string) => queries.invalidate(undefined, [target], {
      backend: "codex", federationTarget: target, notification: { method: "navigation/invalidated",
        params: { sourceMethod, ...(sourceMethod === "thread/pullRequests/updated" ? { threadId: ref.threadId } : {}) } },
    });
    const current = () => queries.getSnapshot().resources.get("project")?.state.page?.entries[0]?.row;
    try {
      queries.setDemand(new Map([["project", { protocol: 2, consumer: "main-sidebar", inventory: "owner", federationTarget: target,
        query: { kind: "directory", directoryKey: "project" } }]]));
      await queries.refresh();
      expect(current()?.rowRevision).toBe("0");

      api.mockImplementationOnce(() => { started.resolve(); return delayed.promise; });
      invalidate("thread/pullRequests/updated");
      const attachmentRead = queries.refresh(undefined, undefined, true);
      await started.promise;
      value = 2;
      invalidate("pullRequest/status/updated");
      delayed.resolve(page(1));
      await attachmentRead;
      expect(current()?.prs?.[0]?.state).toBe("passing");

      value = 3;
      invalidate("pullRequest/status/updated");
      await queries.refresh(undefined, undefined, true);
      expect(current()?.prs?.[0]?.state).toBe("merged");

      value = 2; // A missed status update is recovered by the stream gap.
      queries.invalidate(undefined, [target], { backend: "codex", federationTarget: target,
        notification: { method: "federation/eventStream/changed", params: { instanceId: target.instanceId, epoch: "recovered" } } });
      await queries.refresh(undefined, undefined, true);
      expect(current()?.prs?.[0]?.state).toBe("passing");
    } finally {
      delayed.resolve(page(1));
      queries.dispose();
    }
  }), { numRuns: 12 });
});
