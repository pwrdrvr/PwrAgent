import type { DesktopApi } from "../desktop-api";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  NavigationQueryEntry,
  NavigationQueryPage,
  NavigationQueryRequest,
} from "@pwragent/shared/contracts/navigation";
import { NAVIGATION_QUERY_MAX_RESULT_BYTES } from "@pwragent/shared/contracts/navigation";
import { navigationIdentityKey } from "../navigation-query-state";
import { navigationDemandKey, navigationResumeQueryKey, NavigationWindowQueries } from "../navigation-window-queries";

it("restores multiple Load more blocks in a new controller without saving refreshes", async () => {
  const saved: Record<string, number> = {};
  const onLoadMore = vi.fn((key: string, rows: number) => { saved[key] = rows; });
  const api = { getNavigationQueryPage: vi.fn(owner("fresh", 350)) };
  const first = new NavigationWindowQueries(api, undefined, { onLoadMore });
  first.setDemand(new Map([["lens", request()]]));
  await first.refresh();
  await first.loadMore("lens");
  await first.loadMore("lens");
  expect(first.getSnapshot().resources.get("lens")?.state.page?.directories).toHaveLength(210);
  expect(onLoadMore).toHaveBeenCalledTimes(2);
  first.dispose();
  const restored = new NavigationWindowQueries(api, undefined, { loadedRowsByQuery: saved, onLoadMore });
  try {
    restored.setDemand(new Map([["lens", request()]]));
    await restored.refresh();
    expect(restored.getSnapshot().resources.get("lens")?.state.page?.directories).toHaveLength(210);
    expect(onLoadMore).toHaveBeenCalledTimes(2);
    restored.setDemand(new Map([["lens", { ...request(), query: { kind: "lens", lens: "recents" } }]]));
    await restored.refresh();
    expect(restored.getSnapshot().resources.get("lens")?.state.page?.directories).toHaveLength(10);
  } finally { restored.dispose(); }
});

it("keeps durable query keys independent of transient view ids and distinct for owners", () => {
  const key = navigationResumeQueryKey(request());
  expect(navigationResumeQueryKey({ ...request(), pageSize: 100, attentionView: { id: "new-window", promoteOnTurnEnd: true } })).toBe(key);
  expect(navigationResumeQueryKey({ ...request(), federationTarget: { scope: "remote", instanceId: "peer" } })).not.toBe(key);
  expect(navigationResumeQueryKey({ ...request(), query: { kind: "directory", directoryKey: "project", roots: "unpinned" } })).not.toBe(key);
});

it("restores only demanded collections and tolerates fewer available rows", async () => {
  const req = request();
  const read = vi.fn(owner("fresh", 25));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined,
    { loadedRowsByQuery: { [navigationResumeQueryKey(req)]: 210, unused: 1000 } });
  try {
    queries.setDemand(new Map([["lens", req]]));
    await queries.refresh();
    expect(queries.getSnapshot().resources.get("lens")?.state.page?.directories).toHaveLength(25);
    expect(read.mock.calls.every(([value]) => value.query.kind === "lens")).toBe(true);
  } finally { queries.dispose(); }
});

function request(filter = ""): NavigationQueryRequest {
  return { protocol: 2, consumer: "main-sidebar", pageSize: 10, query: { kind: "lens", lens: "inbox", filter } };
}

it.each(["reads", "time"] as const)("bounds saved pagination demand on startup by %s", async (budget) => {
  let now = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const read = vi.fn(async (request: NavigationQueryRequest) => {
    if (budget === "time") now += 10_000;
    return owner("fresh", 1000)({ ...request, pageSize: 1 });
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined,
    { loadedRowsByQuery: { [navigationResumeQueryKey(request())]: 210 } });
  try {
    queries.setDemand(new Map([["lens", request()]]));
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.loading).toBe(false));
    const state = queries.getSnapshot().resources.get("lens")!.state;
    const delivered = budget === "reads" ? 9 : 1;
    expect(read).toHaveBeenCalledTimes(delivered);
    expect(state.page?.directories).toHaveLength(delivered);
    expect(state.page?.nextCursor).toBeDefined();
    expect(state.error).toBeUndefined();
    const cursorRequests = read.mock.calls.map(([sent]) => sent).filter((sent) => sent.cursor);
    expect(cursorRequests.every((sent) => sent.deadlineAt === 10_000)).toBe(true);
    // Later owner events refresh the delivered range without buying more
    // expansion work toward a stale persisted target.
    read.mockClear();
    await queries.refresh();
    expect(queries.getSnapshot().resources.get("lens")?.state.page?.directories).toHaveLength(delivered);
    expect(read).toHaveBeenCalledTimes(delivered);
  } finally { queries.dispose(); clock.mockRestore(); }
});

it("restores saved pin depth when a project is first opened after startup, bounded like one click", async () => {
  // Launch in another lens, then open Directories later: the saved depth
  // still applies. Only one Load more click's reads are spent on it.
  let now = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const read = vi.fn(owner("fresh", 1000));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined, {
    loadedRowsByQuery: { [navigationResumeQueryKey(pins())]: 110, [navigationResumeQueryKey(pins("huge"))]: 100_000 },
  });
  try {
    queries.setDemand(new Map([["lens", request()]]));
    await settled(queries, "lens");
    now = 60_000;
    read.mockClear();
    queries.setDemand(new Map([["directory-pins:project", pins()]]));
    await settled(queries, "directory-pins:project");
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(110);
    expect(read).toHaveBeenCalledTimes(2);
    read.mockClear();
    queries.setDemand(new Map([["directory-pins:huge", pins("huge")]]));
    await settled(queries, "directory-pins:huge");
    expect(read.mock.calls.filter(([sent]) => sent.cursor)).toHaveLength(8);
    expect(queries.getSnapshot().resources.get("directory-pins:huge")?.state.page?.directories).toHaveLength(810);
  } finally { queries.dispose(); clock.mockRestore(); }
});

it("keeps a Load more depth after browsing evicts the project's cached pins", async () => {
  // Leaving Directories caches the pin page. Each selection, filter, or
  // disclosure cached afterwards can push it out, long after startup.
  let now = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const onLoadMore = vi.fn();
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: vi.fn(owner("fresh", 1000)) }, undefined,
    { loadedRowsByQuery: {}, onLoadMore });
  const project = new Map([["directory-pins:project", pins()]]);
  try {
    queries.setDemand(project);
    await settled(queries, "directory-pins:project");
    await queries.loadMore("directory-pins:project");
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(110);
    now = 60_000;
    for (let index = 0; index < 65; index += 1) {
      queries.setDemand(new Map([["lens", request(`browse-${index}`)]]));
      await settled(queries, "lens");
    }
    queries.setDemand(project);
    await settled(queries, "directory-pins:project");
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(110);
    expect(onLoadMore).toHaveBeenCalledOnce();
  } finally { queries.dispose(); clock.mockRestore(); }
});

it("keeps the saved depth when the startup budget cuts a restore short", async () => {
  let now = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const read = vi.fn(async (request: NavigationQueryRequest) => {
    // A slow owner spends the whole restore budget on the first page.
    if (now === 0) now = 10_000;
    return owner("fresh", 1000)(request);
  });
  const onLoadMore = vi.fn();
  const onRangeReset = vi.fn();
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined,
    { loadedRowsByQuery: { [navigationResumeQueryKey(pins())]: 110 }, onLoadMore, onRangeReset });
  const project = new Map([["directory-pins:project", pins()]]);
  try {
    queries.setDemand(project);
    await settled(queries, "directory-pins:project");
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(10);
    // Collapse and reopen the project.
    queries.setDemand(new Map());
    queries.setDemand(project);
    await settled(queries, "directory-pins:project");
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(110);
    expect(onLoadMore).not.toHaveBeenCalled();
    expect(onRangeReset).not.toHaveBeenCalled();
  } finally { queries.dispose(); clock.mockRestore(); }
});

it("does not lower the saved depth when Load more follows a restore cut short", async () => {
  let now = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const read = vi.fn(async (request: NavigationQueryRequest) => {
    if (now === 0) now = 10_000;
    return owner("fresh", 1000)(request);
  });
  const key = navigationResumeQueryKey(pins());
  const onLoadMore = vi.fn();
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined,
    { loadedRowsByQuery: { [key]: 310 }, onLoadMore });
  const project = new Map([["directory-pins:project", pins()]]);
  try {
    queries.setDemand(project);
    await settled(queries, "directory-pins:project");
    await queries.loadMore("directory-pins:project");
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(110);
    expect(onLoadMore).toHaveBeenCalledExactlyOnceWith(key, 310);
    queries.setDemand(new Map());
    queries.setDemand(project);
    await settled(queries, "directory-pins:project");
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(310);
  } finally { queries.dispose(); clock.mockRestore(); }
});

it("restores a longer cached range without first showing only the first page", async () => {
  let now = 0;
  let slow = true;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const read = vi.fn(async (request: NavigationQueryRequest) => {
    if (request.cursor && slow) now += 10_000;
    return owner("fresh", 1000)(request);
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined,
    { loadedRowsByQuery: { [navigationResumeQueryKey(pins())]: 310 } });
  const project = new Map([["directory-pins:project", pins()]]);
  const sizes: number[] = [];
  try {
    queries.setDemand(project);
    await settled(queries, "directory-pins:project");
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(110);
    slow = false;
    queries.setDemand(new Map());
    const unsubscribe = queries.subscribe(() => {
      const rows = queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories?.length;
      if (rows !== undefined) sizes.push(rows);
    });
    queries.setDemand(project);
    await settled(queries, "directory-pins:project");
    unsubscribe();
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(310);
    expect(Math.min(...sizes)).toBe(110);
  } finally { queries.dispose(); clock.mockRestore(); }
});

it("shares one saved-expansion read budget across lists and size retries", async () => {
  const left = request("left");
  const right = request("right");
  const read = vi.fn(async (request: NavigationQueryRequest) => {
    const result = await owner("fresh", 1000)({ ...request, pageSize: 1 });
    // A federation stamp can push a page over its owner's byte budget.
    return request.cursor && (request.pageSize ?? 0) > 1
      ? { ...result, generation: "x".repeat(NAVIGATION_QUERY_MAX_RESULT_BYTES) } : result;
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined, {
    loadedRowsByQuery: { [navigationResumeQueryKey(left)]: 210, [navigationResumeQueryKey(right)]: 210 },
  });
  try {
    queries.setDemand(new Map([["left", left], ["right", right]]));
    await vi.waitFor(() => expect([...queries.getSnapshot().resources.values()].every((resource) => !resource.loading)).toBe(true));
    expect(read.mock.calls.filter(([sent]) => sent.cursor)).toHaveLength(8);
    expect(read).toHaveBeenCalledTimes(10);
    for (const resource of queries.getSnapshot().resources.values()) {
      expect(resource.state.page?.directories).toHaveLength(1);
      expect(resource.state.error).toBeUndefined();
      expect(resource.state.page?.nextCursor).toBeDefined();
    }
  } finally { queries.dispose(); }
});

it("publishes the first page before a saved continuation fails and does not retry the saved target", async () => {
  const extension = deferred<NavigationQueryPage>();
  const read = vi.fn(async (request: NavigationQueryRequest) => request.cursor
    ? extension.promise : owner("fresh", 1000)({ ...request, pageSize: 1 }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined, {
    loadedRowsByQuery: { [navigationResumeQueryKey(request())]: 100_000 },
  });
  try {
    queries.setDemand(new Map([["lens", request()]]));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    const resource = queries.getSnapshot().resources.get("lens")!;
    expect(resource.loading).toBe(true);
    expect(resource.state.page?.directories).toHaveLength(1);
    // Resolve a non-advancing page, which the continuation reader rejects.
    extension.resolve(page({ generation: "fresh", countsRevision: "fresh", directories: [] }));
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.loading).toBe(false));
    expect(queries.getSnapshot().resources.get("lens")?.state.page?.directories).toHaveLength(1);
    expect(queries.getSnapshot().resources.get("lens")?.state.error).toContain("did not advance");
    read.mockClear();
    await queries.refresh();
    expect(read).toHaveBeenCalledTimes(1);
    expect(queries.getSnapshot().resources.get("lens")?.state.error).toBeUndefined();
  } finally { queries.dispose(); }
});

it.each(["demand", "visibility"] as const)("restores saved depth again after %s interrupts startup", async (interrupt) => {
  // A project that leaves demand for one render, or a window hidden during
  // startup, ends that restore. The next opening restores the saved depth;
  // the interrupted read's late page is discarded.
  const extension = deferred<NavigationQueryPage>();
  let held = false;
  const read = vi.fn(async (request: NavigationQueryRequest) => {
    if (request.cursor && !held) { held = true; return extension.promise; }
    return owner("fresh", 1000)(request);
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined, {
    loadedRowsByQuery: { [navigationResumeQueryKey(request())]: 210 },
  });
  const demand = new Map([["lens", request()]]);
  try {
    queries.setDemand(demand);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    if (interrupt === "demand") { queries.setDemand(new Map()); queries.setDemand(demand); }
    else { queries.setVisible(false); queries.setVisible(true); }
    await settled(queries, "lens");
    expect(queries.getSnapshot().resources.get("lens")?.state.page?.directories).toHaveLength(210);
    extension.resolve(page({ directories: directoryRows(10, 110), nextCursor: "late:110" }));
    await queries.refresh();
    expect(queries.getSnapshot().resources.get("lens")?.state.page?.directories).toHaveLength(210);
  } finally { queries.dispose(); }
});

it.each(["restart", "rebaseline"] as const)("keeps an explicit %s reset across lens changes and a new controller", async (reset) => {
  const key = navigationResumeQueryKey(request());
  const saved: Record<string, number> = { [key]: 210 };
  const onRangeReset = vi.fn((queryKey: string) => { delete saved[queryKey]; });
  const api = { getNavigationQueryPage: vi.fn(owner("fresh", 350)) };
  const queries = new NavigationWindowQueries(api, undefined, { loadedRowsByQuery: saved, onRangeReset });
  const demand = new Map([["lens", request()]]);
  const settled = (controller: NavigationWindowQueries) => vi.waitFor(() =>
    expect(controller.getSnapshot().resources.get("lens")?.loading).toBe(false));
  try {
    queries.setDemand(demand);
    await settled(queries);
    expect(queries.getSnapshot().resources.get("lens")?.state.page?.directories).toHaveLength(210);
    if (reset === "restart") await queries.restart("lens");
    else await queries.rebaseline("lens", { kind: "directory", key: "0" });
    expect(onRangeReset).toHaveBeenCalledExactlyOnceWith(key);
    expect(saved[key]).toBeUndefined();
    expect(queries.getSnapshot().resources.get("lens")?.state.page?.directories).toHaveLength(10);
    queries.setDemand(new Map([["lens", { ...request(), query: { kind: "lens", lens: "recents" } }]]));
    await settled(queries);
    queries.setDemand(demand);
    await settled(queries);
    expect(queries.getSnapshot().resources.get("lens")?.state.page?.directories).toHaveLength(10);
  } finally { queries.dispose(); }
  const reopened = new NavigationWindowQueries(api, undefined, { loadedRowsByQuery: saved });
  try {
    reopened.setDemand(demand);
    await settled(reopened);
    expect(reopened.getSnapshot().resources.get("lens")?.state.page?.directories).toHaveLength(10);
  } finally { reopened.dispose(); }
});
function pins(directoryKey = "project"): NavigationQueryRequest {
  return { protocol: 2, consumer: "main-sidebar", pageSize: 10, query: { kind: "directory", directoryKey, roots: "pinned" } };
}
function settled(controller: NavigationWindowQueries, id: string) {
  return vi.waitFor(() => {
    const resource = controller.getSnapshot().resources.get(id);
    expect(resource?.loading === false && Boolean(resource.state.page)).toBe(true);
  });
}
function page(patch: Partial<NavigationQueryPage> = {}): NavigationQueryPage {
  return { protocol: 2, queryKey: "query", generation: "generation", ownerEpoch: "owner", countsRevision: "revision",
    counts: { total: 100, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" }, entries: [], complete: false, nextCursor: "next", ...patch };
}
function directoryRows(start: number, end: number) {
  return Array.from({ length: end - start }, (_, index) => ({
    key: String(start + index), label: String(start + index), kind: "directory" as const,
    counts: { total: 0, active: 0, unread: 0, review: 0 },
    pinnedRootCount: 0, unpinnedRootCount: 0, launchpadPresent: false,
  }));
}

it("does not turn retained degraded membership into extra pagination demand", async () => {
  const unavailable = 1_000;
  let observation = 1;
  let degraded = false;
  const reads = vi.fn(async (sent: NavigationQueryRequest) => {
    const revision = String(observation);
    const incoming = await owner(revision, degraded ? 80 : 10)(sent);
    return { ...incoming, observation, ...(degraded ? {
      coverage: { state: "degraded" as const },
      directories: incoming.directories?.map((row) => ({ ...row, key: String(Number(row.key) + unavailable) })),
    } : {}) };
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: reads });
  const committed = () => queries.getSnapshot().resources.get("lens")?.state.page?.directories?.map((row) => row.key);
  const initial = directoryRows(0, 10).map((row) => row.key);
  const healthy = directoryRows(unavailable, unavailable + 10).map((row) => row.key);
  const frames: (string[] | undefined)[] = [];
  const unsubscribe = queries.subscribe(() => frames.push(committed()));
  try {
    queries.setDemand(new Map([["lens", request()]]));
    await queries.refresh();
    expect(committed()).toEqual(initial);
    const depths: (number | undefined)[] = [];
    const continuationReads: number[] = [];
    degraded = true;
    for (let refresh = 0; refresh < 4; refresh++) {
      observation++;
      reads.mockClear();
      await queries.refresh();
      depths.push(committed()?.length);
      continuationReads.push(reads.mock.calls.filter(([sent]) => sent.cursor).length);
    }
    if (process.env.NAVIGATION_OPERATION_REPORT) console.info("degraded refresh work", { depths, continuationReads });
    expect(depths).toEqual([20, 20, 20, 20]);
    expect(continuationReads).toEqual([0, 0, 0, 0]);
    expect(frames.filter(Boolean).every((frame) => frame?.length === 10 || frame?.length === 20)).toBe(true);
    expect(committed()).toEqual([...initial, ...healthy]);
    await queries.loadMore("lens");
    expect(committed()).toHaveLength(90);
    degraded = false;
    observation++;
    await queries.refresh();
    expect(committed()).toEqual(initial);
  } finally { unsubscribe(); queries.dispose(); }
});
/** An owner serves the rows a request asks for, from its cursor's offset. */
function owner(revision: string, total: number, expiredCursor?: string) {
  return async (request: NavigationQueryRequest): Promise<NavigationQueryPage> => {
    if (expiredCursor && request.cursor === expiredCursor) {
      throw new Error("[navigation_cursor_expired] Navigation cursor expired");
    }
    const start = request.cursor ? Number(request.cursor.split(":")[1]) : 0;
    const end = Math.min(total, start + (request.pageSize ?? 10));
    return page({ generation: revision, countsRevision: revision, complete: end >= total,
      nextCursor: end < total ? `${revision}:${end}` : undefined, directories: directoryRows(start, end) });
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

it("canonicalizes each admitted demand once, including replacements", () => {
  const queries = new NavigationWindowQueries({});
  queries.setVisible(false);
  try {
    queries.setDemand(new Map([["lens", request()]]));
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      queries.setDemand(new Map([["lens", request("replacement")]]));
      const calls = stringify.mock.calls.filter(([, replacer]) => typeof replacer === "function").length;
      if (process.env.NAVIGATION_OPERATION_REPORT) console.info("replacement canonicalizations", calls);
      expect(calls).toBe(1);
    } finally { stringify.mockRestore(); }
  } finally { queries.dispose(); }
});

it("rekeys mutable caller requests and nested identity arrays on each explicit setDemand", () => {
  const queries = new NavigationWindowQueries({});
  queries.setVisible(false);
  const ref = { backend: "codex" as const, threadId: "same", ownerInstanceId: "peer-a" };
  const identities = [ref];
  const demand: NavigationQueryRequest = { ...request(), query: { kind: "exact", identities } };
  const install = () => queries.setDemand(new Map([["exact", demand]]));
  try {
    install();
    const first = queries.getSnapshot().resources.get("exact");
    ref.ownerInstanceId = "peer-b";
    install();
    const second = queries.getSnapshot().resources.get("exact");
    expect(second).not.toBe(first);
    identities.push({ ...ref, threadId: "other" });
    install();
    expect(queries.getSnapshot().resources.get("exact")).not.toBe(second);
  } finally { queries.dispose(); }
});

it("preserves semantic equality for request metadata, sets and transport fields", () => {
  const a: NavigationQueryRequest = { ...request(), federationTarget: { scope: "remote", instanceId: "a" },
    query: { kind: "directory-index", keys: ["b", "a"] } };
  expect(navigationDemandKey(a)).toBe(navigationDemandKey({ ...a,
    query: { keys: ["a", "b"], kind: "directory-index" }, deadlineAt: 123, readReason: "refresh" }));
  for (const patch of [{ pageSize: 20 }, { cursor: "fresh" }, { anchor: { kind: "directory" as const, key: "a" } },
    { federationTarget: { scope: "remote" as const, instanceId: "b" } }]) {
    expect(navigationDemandKey({ ...a, ...patch })).not.toBe(navigationDemandKey(a));
  }
});

it("restores a lens range synchronously while a fresh lease refreshes it in place", async () => {
  const refreshed = deferred<NavigationQueryPage>();
  const read = vi.fn().mockResolvedValueOnce(page({ queryKey: "inbox", complete: true, nextCursor: undefined }))
    .mockResolvedValueOnce(page({ queryKey: "recents" }))
    .mockReturnValueOnce(refreshed.promise);
  const release = vi.fn(async () => undefined);
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read, releaseNavigationQuery: release });
  const inbox = new Map([["lens", request()]]);
  const recents = new Map([["lens", { ...request(), query: { kind: "lens" as const, lens: "recents" as const } }]]);
  queries.setDemand(inbox);
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.loading).toBe(false));
  queries.setDemand(recents);
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.state.page?.queryKey).toBe("recents"));
  queries.setDemand(inbox);
  expect(queries.getSnapshot().resources.get("lens")?.state.page?.queryKey).toBe("inbox");
  expect(queries.getSnapshot().resources.get("lens")?.loading).toBe(true);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  expect(read.mock.calls[2]?.[1]).not.toBe(read.mock.calls[0]?.[1]);
  expect(read.mock.calls[2]?.[0].completeBaselineRevision).toBeUndefined();
  refreshed.resolve(page({ queryKey: "inbox-updated" }));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.state.page?.queryKey).toBe("inbox-updated"));
  queries.dispose();
});

it("does not restore another owner's lens even with the same resource id", async () => {
  const pending = deferred<NavigationQueryPage>();
  const read = vi.fn().mockResolvedValueOnce(page()).mockReturnValueOnce(pending.promise);
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["lens", request()]]));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.loading).toBe(false));
  queries.setDemand(new Map([["lens", { ...request(), federationTarget: { scope: "remote", instanceId: "other" } }]]));
  expect(queries.getSnapshot().resources.get("lens")?.state.page).toBeUndefined();
  queries.dispose();
  pending.resolve(page());
});

it("requests only demanded first pages and loads continuation only on explicit demand", async () => {
  const read = vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async () => page());
  const release = vi.fn(async () => undefined);
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read, releaseNavigationQuery: release });
  queries.setDemand(new Map([["lens", request()]]));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.loading).toBe(false));
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0]?.[0]).toMatchObject({ pageSize: 10, cursor: undefined });
  read.mockResolvedValue(page({ complete: true, nextCursor: undefined }));
  await queries.loadMore("lens");
  // One click is a block of rows, not one transport page.
  expect(read.mock.calls[1]?.[0]).toMatchObject({ cursor: "next", pageSize: 100 });
  queries.setDemand(new Map());
  expect(release).toHaveBeenCalledTimes(1);
  expect(queries.getSnapshot().resources.size).toBe(0);
});

it("rejects a late response after query replacement and releases the exact old lease", async () => {
  const old = deferred<NavigationQueryPage>();
  const read = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue(page({ queryKey: "new" }));
  const release = vi.fn(async () => undefined);
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read, releaseNavigationQuery: release });
  queries.setDemand(new Map([["lens", request("old")]]));
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  queries.setDemand(new Map([["lens", request("new")]]));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.state.page?.queryKey).toBe("new"));
  old.resolve(page());
  await old.promise;
  expect(queries.getSnapshot().resources.get("lens")?.state.page?.queryKey).toBe("new");
  expect(release).toHaveBeenCalledWith(read.mock.calls[0]?.[1]);
  expect(read.mock.calls[0]?.[1]).not.toBe(read.mock.calls[1]?.[1]);
  queries.dispose();
});

it("hidden demand never fetches and reconnect resumes with a new lease", async () => {
  const read = vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async () => page());
  const release = vi.fn(async () => undefined);
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read, releaseNavigationQuery: release });
  queries.setVisible(false);
  queries.setDemand(new Map([["lens", request()]]));
  await queries.refresh();
  expect(read).not.toHaveBeenCalled();
  queries.setVisible(true);
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.state.page).toBeDefined());
  const first = read.mock.calls[0]?.[1];
  queries.setVisible(false);
  expect(release).toHaveBeenCalledWith(first);
  expect(queries.getSnapshot().resources.get("lens")?.state.page?.counts.total).toBe(100);
  queries.setVisible(true);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(read.mock.calls[1]?.[1]).not.toBe(first);
  queries.dispose();
});

it("coalesces invalidations during a pending read into one following refresh", async () => {
  const first = deferred<NavigationQueryPage>();
  const read = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(page());
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["lens", request()]]));
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  const refreshes = Array.from({ length: 3 }, () => {
    queries.invalidate("lens");
    return queries.refresh("lens", undefined, true);
  });
  first.resolve(page());
  await Promise.all(refreshes);
  expect(read).toHaveBeenCalledTimes(2);
  queries.dispose();
});

it("rebuilds an invalidated queued Load more before extending its fresh snapshot", async () => {
  const gates: Array<() => void> = [];
  let block = false;
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    if (block && sent.query.kind === "lens" && sent.query.filter !== "target") {
      await new Promise<void>((resolve) => gates.push(resolve));
    }
    return owner("fresh", 250)(sent);
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map(Array.from({ length: 5 }, (_, i) => [String(i), request(i === 4 ? "target" : String(i))])));
  try {
    await vi.waitFor(() => expect([...queries.getSnapshot().resources.values()].every((resource) => !resource.loading)).toBe(true));
    block = true;
    const blockers = Array.from({ length: 4 }, (_, i) => queries.refresh(String(i)));
    await vi.waitFor(() => expect(gates).toHaveLength(4));
    read.mockClear();
    const more = queries.loadMore("4");
    queries.invalidate("4");
    gates.splice(0).forEach((finish) => finish());
    await Promise.all([...blockers, more]);
    expect(read.mock.calls.map(([sent]) => Boolean(sent.cursor))).toEqual([false, true]);
    expect(queries.getSnapshot().resources.get("4")?.state.page?.directories).toHaveLength(110);
  } finally { queries.dispose(); gates.splice(0).forEach((finish) => finish()); }
});

it("settles recovery readiness when a coalesced refresh cannot repeat an expired baseline", async () => {
  const pending = deferred<NavigationQueryPage>();
  const read = vi.fn().mockResolvedValueOnce(page()).mockImplementationOnce(async () => {
    await pending.promise;
    throw new Error("navigation_cursor_expired");
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["lens", request()]]));
  try {
    await settled(queries, "lens");
    const first = queries.refresh();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    const second = queries.refresh();
    pending.resolve(page());
    await Promise.all([first, second]);
    expect(queries.getSnapshot().resources.get("lens")).toMatchObject({ loading: false, state: { rebaselineRequired: true } });
    expect(read).toHaveBeenCalledTimes(2);
  } finally { queries.dispose(); pending.resolve(page()); }
});

it("schedules every expanded resource with four physical reads instead of dropping demand after eight", async () => {
  const gates: ReturnType<typeof deferred<NavigationQueryPage>>[] = [];
  const read = vi.fn(() => { const gate = deferred<NavigationQueryPage>(); gates.push(gate); return gate.promise; });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const demand = new Map(Array.from({ length: 20 }, (_, index) => [`directory-${index}`, request(String(index))]));
  queries.setDemand(demand);
  for (let end = 4; end <= 20; end += 4) {
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(end));
    for (const gate of gates.slice(end - 4, end)) gate.resolve(page());
  }
  await vi.waitFor(() => expect([...queries.getSnapshot().resources.values()].every((resource) => resource.state.page && !resource.loading)).toBe(true));
  expect(queries.getSnapshot().resources.size).toBe(20);
  expect(queries.getSnapshot().admissionError).toBeUndefined();
  queries.dispose();
});

it("enforces the aggregate retained range budget while keeping the accepted baseline", async () => {
  let cursor = 0;
  const read = vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async () => page({
    nextCursor: `cursor-${++cursor}`, directories: [{ key: `directory:${cursor}`, kind: "directory", label: "x".repeat(240_000),
      counts: { total: 0, active: 0, unread: 0, review: 0 }, pinnedRootCount: 0, unpinnedRootCount: 0, launchpadPresent: false }],
  }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["directory-index", request()]]));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("directory-index")?.loading).toBe(false));
  // One click continues for up to eight pages. Stop on the first rejected
  // range rather than serializing the same 8 MiB baseline on 30 more retries.
  for (let index = 0; index < 34; index += 1) {
    await queries.loadMore("directory-index");
    if (queries.getSnapshot().resources.get("directory-index")!.state.error) break;
  }
  expect(read).toHaveBeenCalledTimes(35);
  const state = queries.getSnapshot().resources.get("directory-index")!.state;
  expect(state.page?.directories).toHaveLength(34);
  expect(state.stale).toBe(true);
  expect(state.error).toContain("retained-page budget");
  expect(new TextEncoder().encode(JSON.stringify(state.page)).byteLength).toBeLessThan(8 * 1024 * 1024);
  queries.dispose();
});

it("evicts inactive ranges before they consume the active view's byte budget", async () => {
  const read = vi.fn(async () => page({ complete: true, nextCursor: undefined,
    directories: [{ key: "directory", kind: "directory" as const, label: "x".repeat(240_000),
      counts: { total: 0, active: 0, unread: 0, review: 0 }, pinnedRootCount: 0, unpinnedRootCount: 0, launchpadPresent: false }],
  }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  for (let index = 0; index < 37; index += 1) {
    queries.setDemand(new Map([["lens", request(String(index))]]));
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.loading).toBe(false));
    expect(queries.getSnapshot().resources.get("lens")?.state.error).toBeUndefined();
  }
  queries.setVisible(false);
  queries.setDemand(new Map([["lens", request("0")]]));
  expect(queries.getSnapshot().resources.get("lens")?.state.page).toBeUndefined();
  queries.setDemand(new Map([["lens", request("36")]]));
  expect(queries.getSnapshot().resources.get("lens")?.state.page).toBeDefined();
  queries.dispose();
});

it("does not begin transport after the window closes before its scheduled read", async () => {
  const read = vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async () => page());
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["lens", request()]]));
  queries.dispose();
  await Promise.resolve();
  expect(read).not.toHaveBeenCalled();
});

it("rejects a late page after canonical invalidation and never certifies its stale baseline unchanged", async () => {
  const pending = deferred<NavigationQueryPage>();
  const read = vi.fn().mockResolvedValueOnce(page({ complete: true, nextCursor: undefined }))
    .mockReturnValueOnce(pending.promise).mockResolvedValue(page({ countsRevision: "canonical", complete: true, nextCursor: undefined }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["lens", request()]]));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.loading).toBe(false));
  void queries.refresh();
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  queries.invalidate();
  pending.resolve(page({ countsRevision: "late-old", complete: true, nextCursor: undefined }));
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  expect(read.mock.calls[2]?.[0].completeBaselineRevision).toBeUndefined();
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.state.page?.countsRevision).toBe("canonical"));
  queries.dispose();
});

it("replaces an invalidated initial page once without polling settled pages", async () => {
  const pending = deferred<NavigationQueryPage>();
  const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(page({ countsRevision: "canonical" }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["directory:project", request()]]));
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  // Git chip events patch accepted rows directly. They do not schedule a
  // collection refresh, but must not strand the page they invalidate.
  queries.invalidate();
  queries.invalidate();
  pending.resolve(page({ countsRevision: "late-old" }));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("directory:project")?.state.page?.countsRevision).toBe("canonical"));
  expect(read).toHaveBeenCalledTimes(2);
  queries.invalidate();
  await Promise.resolve();
  expect(read).toHaveBeenCalledTimes(2);
  queries.dispose();
});

it("retains a range with a removed anchor until explicit recovery and does not certify a tail as a full baseline", async () => {
  const read = vi.fn().mockResolvedValueOnce(page()).mockRejectedValueOnce(new Error("[navigation_anchor_missing] The visible anchor was removed."))
    .mockResolvedValue(page({ rangeStart: 80, complete: true, nextCursor: undefined }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["lens", request()]]));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.loading).toBe(false));
  await queries.loadMore("lens");
  expect(queries.getSnapshot().resources.get("lens")?.state.rebaselineRequired).toBe(true);
  await queries.refresh();
  await queries.loadMore("lens");
  expect(read).toHaveBeenCalledTimes(2);
  const anchor = { kind: "thread" as const, ref: { backend: "codex" as const, threadId: "visible" } };
  await queries.rebaseline("lens", anchor);
  expect(read.mock.calls[2]?.[0]).toMatchObject({ anchor, cursor: undefined, completeBaselineRevision: undefined });
  expect(queries.getSnapshot().resources.get("lens")?.state.rebaselineRequired).toBe(false);
  await queries.refresh();
  expect(read.mock.calls[3]?.[0]).toMatchObject({ anchor, completeBaselineRevision: undefined });
  queries.dispose();
});

it("forgets a remembered missing anchor once, without an error, and keeps refreshing from the top", async () => {
  const read = vi.fn().mockResolvedValueOnce(page())
    .mockRejectedValueOnce(new Error("[navigation_anchor_missing] The visible anchor was removed."))
    .mockResolvedValue(page({ complete: true, nextCursor: undefined }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["lens", request()]]));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.loading).toBe(false));
  const anchor = { kind: "thread" as const, ref: { backend: "codex" as const, threadId: "removed" } };
  queries.setVisibleAnchor("lens", anchor);
  const states: { loading: boolean; error?: string; rebaselineRequired?: boolean }[] = [];
  queries.subscribe(() => {
    const resource = queries.getSnapshot().resources.get("lens");
    if (resource) states.push({ loading: resource.loading, error: resource.state.error, rebaselineRequired: resource.state.rebaselineRequired });
  });
  await queries.refresh();
  // The anchored read and its replacement from the top share one logical read.
  expect(read).toHaveBeenCalledTimes(3);
  expect(read.mock.calls[1]?.[0].anchor).toEqual(anchor);
  expect(read.mock.calls[2]?.[0]).toMatchObject({ anchor: undefined, retainedRange: undefined });
  for (let index = 0; index < 3; index += 1) {
    queries.invalidate();
    await queries.refresh();
  }
  expect(read).toHaveBeenCalledTimes(6);
  expect(read.mock.calls.slice(2).every(([sent]) => sent.anchor === undefined)).toBe(true);
  expect(states.every((state) => !state.error && !state.rebaselineRequired)).toBe(true);
  queries.dispose();
});

it.each(["local", "viewer", "owner"] as const)("moves the %s directory anchor when pinning or unpinning changes its section", async (scope) => {
  const federationTarget = scope === "owner" ? { scope: "remote" as const, instanceId: "peer" } : undefined;
  const ref = { backend: "codex" as const, threadId: "selected", ...(scope !== "local" ? { ownerInstanceId: "peer" } : {}) };
  const entry = (threadId: string): NavigationQueryEntry => ({
    row: { id: threadId, source: "codex", title: threadId, titleSource: "explicit", ref: { ...ref, threadId },
      rowRevision: "r", linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 0,
      nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" },
    placement: { kind: "root" }, orderKey: threadId,
  });
  for (const pinned of [true, false]) {
    for (const hasNeighbor of [true, false]) {
      const oldEntries = [entry("selected"), ...(hasNeighbor ? [entry("neighbor")] : [])];
      let moved = false;
      const read = vi.fn(async (request: NavigationQueryRequest) => {
        if (moved && request.anchor?.kind === "thread" && request.anchor.ref.threadId === ref.threadId) {
          throw new Error("[navigation_anchor_missing] The visible anchor was removed.");
        }
        return page({ complete: true, nextCursor: undefined, entries: moved ? oldEntries.slice(1) : oldEntries });
      });
      const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
      queries.setDemand(new Map([["directory", { ...request(), federationTarget,
        query: { kind: "directory", directoryKey: "project", roots: pinned ? "unpinned" : "pinned" } }]]));
      await vi.waitFor(() => expect(queries.getSnapshot().resources.get("directory")?.loading).toBe(false));
      queries.setVisibleAnchor("directory", { kind: "thread", ref });
      const event: AgentEvent = { backend: "codex", federationTarget, notification: scope === "viewer"
        ? { method: "navigation/remoteThreadPins/changed", params: { instanceId: "peer", threadId: ref.threadId, pinned } }
        : scope === "owner"
          ? { method: "navigation/invalidated", params: { sourceMethod: pinned ? "thread/pin/added" : "thread/pin/removed", threadId: ref.threadId } }
          : pinned ? { method: "thread/pin/added", params: { threadId: ref.threadId, pinnedRank: "1024" } }
            : { method: "thread/pin/removed", params: { threadId: ref.threadId } } };
      moved = true;
      // A prior background event must not suppress the pin's anchor change.
      queries.invalidate();
      queries.invalidate(undefined, undefined, event);
      await queries.refresh();
      expect(read).toHaveBeenCalledTimes(2);
      expect(read.mock.calls[1]?.[0].anchor).toEqual(hasNeighbor ? { kind: "thread", ref: { ...ref, threadId: "neighbor" } } : undefined);
      const state = queries.getSnapshot().resources.get("directory")!.state;
      expect(state.error).toBeUndefined();
      expect(state.page?.entries).toEqual(oldEntries.slice(1));
      queries.dispose();
    }
  }
});

it("keeps a mounted viewer anchor when only the owner's pin changes", async () => {
  const read = vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async () => page({ complete: true, nextCursor: undefined }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["directory", { ...request(),
    query: { kind: "directory", directoryKey: "project", roots: "unpinned" } }]]));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("directory")?.loading).toBe(false));
  const anchor = { kind: "thread" as const, ref: { backend: "codex" as const, threadId: "selected", ownerInstanceId: "peer" } };
  queries.setVisibleAnchor("directory", anchor);
  queries.invalidate(undefined, undefined, { backend: "codex", federationTarget: { scope: "remote", instanceId: "peer" },
    notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/pin/added", threadId: "selected" } } });
  await queries.refresh();
  expect(read.mock.calls[1]?.[0].anchor).toEqual(anchor);
  queries.dispose();
});

it("replaces an in-flight read of a pin's old section without publishing its late missing-anchor error", async () => {
  const pending = deferred<NavigationQueryPage>();
  const read = vi.fn().mockResolvedValueOnce(page({ complete: true, nextCursor: undefined }))
    .mockImplementationOnce(async () => {
      await pending.promise;
      throw new Error("[navigation_anchor_missing] The visible anchor was removed.");
    }).mockResolvedValue(page({ complete: true, nextCursor: undefined }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["directory", { ...request(),
    query: { kind: "directory", directoryKey: "project", roots: "unpinned" } }]]));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("directory")?.loading).toBe(false));
  queries.setVisibleAnchor("directory", { kind: "thread", ref: { backend: "codex", threadId: "selected", ownerInstanceId: "peer" } });
  const refresh = queries.refresh();
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  queries.invalidate(undefined, undefined, { backend: "codex", notification: {
    method: "navigation/remoteThreadPins/changed", params: { instanceId: "peer", threadId: "selected", pinned: true },
  } });
  const errors: (string | undefined)[] = [];
  queries.subscribe(() => errors.push(queries.getSnapshot().resources.get("directory")?.state.error));
  pending.resolve(page());
  await refresh;
  expect(read).toHaveBeenCalledTimes(3);
  expect(read.mock.calls[2]?.[0].anchor).toBeUndefined();
  expect(errors.every((error) => error === undefined)).toBe(true);
  queries.dispose();
});

it("honors explicit recovery queued behind a failing anchor read", async () => {
  const pending = deferred<NavigationQueryPage>();
  const read = vi.fn().mockResolvedValueOnce(page())
    .mockImplementationOnce(async () => {
      await pending.promise;
      throw new Error("[navigation_anchor_missing] The visible anchor was removed.");
    }).mockResolvedValue(page({ complete: true, nextCursor: undefined }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["lens", request()]]));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.loading).toBe(false));
  queries.setVisibleAnchor("lens", { kind: "thread", ref: { backend: "codex", threadId: "old" } });
  const refresh = queries.refresh();
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  const anchor = { kind: "thread" as const, ref: { backend: "codex" as const, threadId: "new" } };
  const recovery = queries.rebaseline("lens", anchor);
  pending.resolve(page());
  await Promise.all([refresh, recovery]);
  // The failing read falls back to the top, then the explicit anchor runs.
  expect(read).toHaveBeenCalledTimes(4);
  expect(read.mock.calls[2]?.[0].anchor).toBeUndefined();
  expect(read.mock.calls[3]?.[0].anchor).toEqual(anchor);
  expect(queries.getSnapshot().resources.get("lens")?.state.error).toBeUndefined();
  queries.dispose();
});

/**
 * A directory's unpinned roots as their owner serves them: ten-row pages, an
 * anchor seeks the page start, and an anchor outside the query is refused the
 * way `NavigationQueryStore.readPage` refuses it across Electron IPC.
 */
function directoryOwner(state: { threads: string[]; revision: string; expiredCursors?: Set<string> }) {
  const entry = (threadId: string): NavigationQueryEntry => ({
    row: { id: threadId, source: "codex", title: threadId, titleSource: "explicit", ref: { backend: "codex", threadId },
      rowRevision: "r", linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 0,
      nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" },
    placement: { kind: "root" }, orderKey: threadId,
  });
  return vi.fn(async (request: NavigationQueryRequest): Promise<NavigationQueryPage> => {
    if (request.cursor && state.expiredCursors?.has(request.cursor)) {
      throw new Error("Error invoking remote method 'navigation:get-query-page': NavigationQueryError: [navigation_cursor_expired] Navigation cursor expired; rebaseline around the visible anchor.");
    }
    let start = request.cursor ? Number(request.cursor.split(":")[1]) : 0;
    if (!request.cursor && request.anchor?.kind === "thread") {
      start = state.threads.indexOf(request.anchor.ref.threadId);
      if (start < 0) {
        throw new Error("Error invoking remote method 'navigation:get-query-page': NavigationQueryError: [navigation_anchor_missing] The visible navigation anchor is no longer in this query (reason: not-indexed). Choose another item or restart this list explicitly.");
      }
    }
    const end = Math.min(state.threads.length, start + (request.pageSize ?? 10));
    return page({ generation: state.revision, countsRevision: state.revision, ...(start ? { rangeStart: start } : {}),
      complete: end >= state.threads.length, nextCursor: end < state.threads.length ? `${state.revision}:${end}` : undefined,
      entries: state.threads.slice(start, end).map(entry) });
  });
}
const threadNames = (count: number) => Array.from({ length: count }, (_, index) => `thread-${index}`);
const unpinnedDirectory = () => new Map([["directory:project", { ...request(),
  query: { kind: "directory" as const, directoryKey: "project", roots: "unpinned" as const } }]]);
const loadedThreads = (queries: NavigationWindowQueries) =>
  queries.getSnapshot().resources.get("directory:project")?.state.page?.entries.map(({ row }) => row.ref.threadId);

it("checks an unchanged directory page at most once across repeated reveals", async () => {
  const owned = { threads: threadNames(32), revision: "initial" };
  const serve = directoryOwner(owned);
  let inspections = 0;
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: async (request) => {
    const result = await serve(request);
    for (const entry of result.entries) {
      const ref = entry.row.ref;
      entry.row = { ...entry.row, get ref() { inspections += 1; return ref; } };
    }
    return result;
  } });
  try {
    queries.setDemand(unpinnedDirectory());
    await queries.refresh();
    await queries.loadMore("directory:project");
    inspections = 0;
    serve.mockClear();
    for (const id of ["thread-31", "thread-30", "thread-31", "thread-30"]) {
      await queries.rebaseline("directory:project", { kind: "thread", ref: { backend: "codex", threadId: id } });
    }
    expect(serve).not.toHaveBeenCalled();
    expect(inspections).toBeLessThanOrEqual(owned.threads.length);
  } finally { queries.dispose(); }
});

it.each(["already visible", "visible during invalidation", "newly started"] as const)("keeps new starts visible when the revealed directory root is %s", async (scenario) => {
  const owned = { threads: threadNames(25), revision: "initial" };
  const read = directoryOwner(owned);
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(unpinnedDirectory());
    await vi.waitFor(() => expect(loadedThreads(queries)).toHaveLength(10));
    const target = scenario === "newly started" ? "started-first" : "thread-4";
    if (scenario === "visible during invalidation") {
      owned.threads.unshift("concurrent-start");
      owned.revision = "concurrent-start";
      queries.invalidate();
    }
    if (scenario === "newly started") {
      // Exact selection can know about a new thread before the directory refreshes.
      owned.threads.unshift(target);
      owned.revision = "first-start";
    }
    await queries.rebaseline("directory:project", { kind: "thread", ref: { backend: "codex", threadId: target } });
    expect(loadedThreads(queries)).toEqual(owned.threads.slice(0, 10));

    owned.threads.unshift("next-start");
    owned.revision = "next-start";
    queries.invalidate();
    await queries.refresh();
    // At the beginning of the section, the first page tracks the owner's newest roots.
    expect(loadedThreads(queries)).toEqual(owned.threads.slice(0, 10));
    expect(queries.getSnapshot().resources.get("directory:project")?.state.page?.rangeStart ?? 0).toBe(0);
  } finally { queries.dispose(); }
});

it("shows both starts when the second invalidates the first thread's in-flight reveal", async () => {
  const owned = { threads: threadNames(25), revision: "initial" };
  const serve = directoryOwner(owned);
  const dispatched = deferred<void>();
  const delivery = deferred<void>();
  let holdReveal = true;
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: async (request) => {
    const reply = await serve(request);
    if (request.anchor && holdReveal) {
      holdReveal = false;
      dispatched.resolve();
      await delivery.promise;
    }
    return reply;
  } });
  try {
    queries.setDemand(unpinnedDirectory());
    await queries.refresh();
    owned.threads.unshift("first-start");
    owned.revision = "first";
    const reveal = queries.rebaseline("directory:project", { kind: "thread", ref: { backend: "codex", threadId: "first-start" } });
    await dispatched.promise;
    owned.threads.unshift("second-start");
    owned.revision = "second";
    queries.invalidate();
    delivery.resolve();
    await reveal;
    await queries.refresh();
    expect(loadedThreads(queries)).toEqual(owned.threads.slice(0, 10));
  } finally { queries.dispose(); }
});

it("preserves expanded directory depth when a new thread is revealed at the head", async () => {
  const owned = { threads: threadNames(125), revision: "initial" };
  const serve = directoryOwner(owned);
  const onRangeReset = vi.fn();
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: serve }, undefined, { onRangeReset });
  try {
    queries.setDemand(unpinnedDirectory());
    await queries.refresh();
    await queries.loadMore("directory:project");
    expect(loadedThreads(queries)).toHaveLength(110);
    owned.threads.unshift("new-start");
    owned.revision = "start";
    serve.mockClear();
    await queries.rebaseline("directory:project", { kind: "thread", ref: { backend: "codex", threadId: "new-start" } });
    expect(loadedThreads(queries)).toEqual(owned.threads.slice(0, 110));
    expect(onRangeReset).not.toHaveBeenCalled();
    expect(serve).toHaveBeenCalledTimes(2);
  } finally { queries.dispose(); }
});

it.each([10, 109])("rebuilds the displayed directory prefix for a reveal at offset %i", async (offset) => {
  const owned = { threads: threadNames(125), revision: "initial" };
  const serve = directoryOwner(owned);
  const onRangeReset = vi.fn();
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: serve }, undefined, { onRangeReset });
  try {
    queries.setDemand(unpinnedDirectory());
    await queries.refresh();
    await queries.loadMore("directory:project");
    const depth = loadedThreads(queries)!.length;
    owned.threads.splice(offset, 0, "discovered");
    owned.revision = "added";
    serve.mockClear();
    await queries.rebaseline("directory:project", { kind: "thread", ref: { backend: "codex", threadId: "discovered" } });
    expect(loadedThreads(queries)).toEqual(owned.threads.slice(0, depth));
    expect(onRangeReset).not.toHaveBeenCalled();
    expect(serve.mock.calls.length).toBeLessThanOrEqual(3); // seek, then two bounded pages for 110 rows
  } finally { queries.dispose(); }
});

it.each(["checking", "degraded"] as const)("retains a mid-list reveal while provider coverage is %s", async (partial) => {
  const full = threadNames(30);
  const owned = { threads: full, revision: "initial" };
  let coverage: NavigationQueryPage["coverage"]["state"] = "complete";
  const serve = directoryOwner(owned);
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: async (request) =>
    ({ ...await serve(request), coverage: { state: coverage } }) });
  try {
    queries.setDemand(unpinnedDirectory());
    await queries.refresh();
    const ref = { backend: "codex" as const, threadId: full[15]! };
    await queries.rebaseline("directory:project", { kind: "thread", ref });
    for (const [state, threads] of [[partial, full.slice(15)], ["complete", full.slice(10)], ["complete", full]] as const) {
      coverage = state;
      owned.threads = threads;
      owned.revision = String(threads.length);
      queries.invalidate();
      await queries.refresh();
      const offset = owned.threads.indexOf(ref.threadId);
      expect(loadedThreads(queries)).toEqual(owned.threads.slice(offset, offset + 10));
    }
  } finally { queries.dispose(); }
});

it.each(["expired cursor", "owner read failed"])("keeps a successful directory reveal retryable after %s during depth restoration", async (failure) => {
  const owned = { threads: threadNames(125), revision: "initial" };
  const serve = directoryOwner(owned);
  let failCursor = false;
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: async (request) => {
    if (request.cursor && failCursor) {
      throw new Error(failure === "expired cursor" ? "[navigation_cursor_expired] expired" : "Owner read failed");
    }
    return serve(request);
  } });
  try {
    queries.setDemand(unpinnedDirectory());
    await queries.refresh();
    await queries.loadMore("directory:project");
    const depth = loadedThreads(queries)!.length;
    owned.threads.unshift("new-root");
    owned.revision = "created";
    failCursor = true;
    await queries.rebaseline("directory:project", { kind: "thread", ref: { backend: "codex", threadId: "new-root" } });
    expect(loadedThreads(queries)).toEqual(owned.threads.slice(0, 10));
    await queries.refresh(); // The cursor can still be unavailable on the next background refresh.
    expect(loadedThreads(queries)).toEqual(owned.threads.slice(0, 10));
    const state = queries.getSnapshot().resources.get("directory:project")!.state;
    expect(state.rebaselineRequired).toBeFalsy();
    failCursor = false;
    await queries.refresh();
    expect(loadedThreads(queries)).toEqual(owned.threads.slice(0, depth));
  } finally { queries.dispose(); }
});

it.each(["complete", "degraded"] as const)("uses only a complete owner inventory to withdraw a just-revealed root (coverage %s)", async (coverage) => {
  const owned = { threads: threadNames(20), revision: "initial" };
  const serve = directoryOwner(owned);
  let sought = false;
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: async (request) => {
    if (sought && !request.anchor && !request.cursor) {
      owned.threads = ["survivor"];
      owned.revision = "after-seek";
      return { ...await serve(request), counts: { total: 1, active: 0, unread: 0, review: 0 }, coverage: { state: coverage } };
    }
    if (request.anchor) sought = true;
    return serve(request);
  } });
  try {
    queries.setDemand(unpinnedDirectory());
    await queries.refresh();
    owned.threads.splice(1, 0, "new-root");
    owned.revision = "at-seek";
    await queries.rebaseline("directory:project", { kind: "thread", ref: { backend: "codex", threadId: "new-root" } });
    const page = queries.getSnapshot().resources.get("directory:project")!.state.page!;
    if (coverage === "complete") {
      expect(loadedThreads(queries)).toEqual(owned.threads);
      expect(page.countsRevision).toBe(owned.revision);
      expect(page.counts.total).toBe(owned.threads.length);
    } else {
      expect(loadedThreads(queries)?.[0]).toBe("new-root");
      expect(page.countsRevision).toBe("at-seek");
    }
  } finally { queries.dispose(); }
});

it("seeks a missing older root without rereading the stale expanded range first", async () => {
  const owned = { threads: threadNames(125), revision: "initial" };
  const serve = directoryOwner(owned);
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: serve });
  try {
    queries.setDemand(unpinnedDirectory());
    await queries.refresh();
    await queries.loadMore("directory:project");
    serve.mockClear();
    queries.invalidate();
    await queries.rebaseline("directory:project", { kind: "thread", ref: { backend: "codex", threadId: "thread-120" } });
    expect(loadedThreads(queries)).toEqual(owned.threads.slice(120));
    expect(serve).toHaveBeenCalledTimes(1);
  } finally { queries.dispose(); }
});

it("still seeks the selected root when a previously short directory outgrows its opening page", async () => {
  const owned = { threads: threadNames(2), revision: "initial" };
  const serve = directoryOwner(owned);
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: serve });
  try {
    queries.setDemand(unpinnedDirectory());
    await queries.refresh();
    serve.mockClear();
    owned.threads = threadNames(20);
    owned.revision = "more-roots";
    const anchor = { kind: "thread" as const, ref: { backend: "codex" as const, threadId: "thread-19" } };
    await queries.rebaseline("directory:project", anchor);
    expect(serve.mock.calls.map(([request]) => request.anchor)).toEqual([undefined, anchor]);
    expect(loadedThreads(queries)).toEqual(["thread-19"]);
  } finally { queries.dispose(); }
});

it.each(["byte limit", "read failure"])("keeps the selected root reachable when the opening page cannot supply it (%s)", async (reason) => {
  const owned = { threads: threadNames(25), revision: "initial" };
  const serve = directoryOwner(owned);
  let failHead = false;
  const read = vi.fn(async (request: NavigationQueryRequest) => {
    if (!request.anchor && failHead) throw new Error("Owner temporarily unavailable");
    return serve(request.anchor ? request : { ...request, pageSize: 2 });
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(unpinnedDirectory());
    await queries.refresh();
    failHead = reason === "read failure";
    read.mockClear();
    await queries.rebaseline("directory:project", { kind: "thread", ref: { backend: "codex", threadId: "thread-4" } });
    expect(read).toHaveBeenCalledTimes(2);
    expect(loadedThreads(queries)?.[0]).toBe("thread-4");
    expect(queries.getSnapshot().resources.get("directory:project")?.state.page?.rangeStart).toBe(4);
  } finally { queries.dispose(); }
});

it("keeps a directory list working after the selected root it was revealed at leaves the directory", async () => {
  // Twelve threads: the selected thread's root is on the second page, so
  // selection reveals it with an anchored rebaseline. That anchor is then
  // remembered for every later refresh of this directory.
  const owned = { threads: threadNames(12), revision: "initial" };
  const read = directoryOwner(owned);
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(unpinnedDirectory());
  await vi.waitFor(() => expect(loadedThreads(queries)).toHaveLength(10));
  await queries.rebaseline("directory:project", { kind: "thread", ref: { backend: "codex", threadId: "thread-11" } });
  expect(loadedThreads(queries)).toEqual(["thread-11"]);

  // The revealed root is archived, moved, or reparented. Its canonical event
  // refreshes the directory, which still carries the remembered anchor.
  owned.threads = owned.threads.filter((threadId) => threadId !== "thread-11");
  owned.revision = "archived";
  queries.invalidate();
  await queries.refresh();

  const state = queries.getSnapshot().resources.get("directory:project")!.state;
  expect(state.error).toBeUndefined();
  expect(state.rebaselineRequired).toBeFalsy();
  expect(loadedThreads(queries)).toEqual(threadNames(10));
  expect(state.page?.rangeStart ?? 0).toBe(0);

  // The list keeps following its owner without an explicit restart.
  owned.threads = ["thread-new", ...owned.threads];
  owned.revision = "created";
  queries.invalidate();
  await queries.refresh();
  expect(loadedThreads(queries)?.[0]).toBe("thread-new");
  expect(queries.getSnapshot().resources.get("directory:project")?.state.error).toBeUndefined();
  queries.dispose();
});

it("re-anchors a mid-list window on the nearest surviving row when its anchor leaves", async () => {
  const owned = { threads: threadNames(30), revision: "initial" };
  const read = directoryOwner(owned);
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(unpinnedDirectory());
  await vi.waitFor(() => expect(loadedThreads(queries)).toHaveLength(10));
  await queries.rebaseline("directory:project", { kind: "thread", ref: { backend: "codex", threadId: "thread-12" } });
  expect(loadedThreads(queries)?.[0]).toBe("thread-12");

  owned.threads = owned.threads.filter((threadId) => threadId !== "thread-12");
  owned.revision = "archived";
  queries.invalidate();
  await queries.refresh();

  const state = queries.getSnapshot().resources.get("directory:project")!.state;
  expect(state.error).toBeUndefined();
  // The window stays where the operator was reading instead of jumping to the top.
  expect(loadedThreads(queries)).toEqual(threadNames(23).slice(13));
  expect(state.page?.rangeStart).toBe(12);
  queries.dispose();
});

it("loads more after an idle cursor expires even when the remembered anchor has left", async () => {
  const owned = { threads: threadNames(24), revision: "initial", expiredCursors: new Set<string>() };
  const read = directoryOwner(owned);
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(unpinnedDirectory());
  await vi.waitFor(() => expect(loadedThreads(queries)).toHaveLength(10));
  await queries.rebaseline("directory:project", { kind: "thread", ref: { backend: "codex", threadId: "thread-11" } });
  expect(queries.getSnapshot().resources.get("directory:project")?.state.page?.nextCursor).toBe("initial:21");

  // Owners keep a cursor for 60 seconds. The remembered anchor also left
  // while the operator read the page.
  owned.threads = owned.threads.filter((threadId) => threadId !== "thread-11");
  owned.revision = "archived";
  owned.expiredCursors.add("initial:21");
  await queries.loadMore("directory:project");

  const state = queries.getSnapshot().resources.get("directory:project")!.state;
  expect(state.error).toBeUndefined();
  expect(state.rebaselineRequired).toBeFalsy();
  expect(loadedThreads(queries)).toEqual(threadNames(24).slice(12));
  queries.dispose();
});

it("preserves loaded rows through refresh and transparently rebuilds an evicted continuation", async () => {
  let serve = owner("old", 130);
  const read = vi.fn(async (request: NavigationQueryRequest) => serve(request));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["directory-index", request()]]));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("directory-index")?.loading).toBe(false));
  await queries.loadMore("directory-index");
  expect(queries.getSnapshot().resources.get("directory-index")?.state.page?.directories).toHaveLength(110);
  const sizes: number[] = [];
  queries.subscribe(() => sizes.push(queries.getSnapshot().resources.get("directory-index")?.state.page?.directories?.length ?? 0));
  serve = owner("fresh", 130);
  queries.invalidate();
  await queries.refresh();
  expect(queries.getSnapshot().resources.get("directory-index")?.state.page?.directories).toHaveLength(110);
  serve = owner("rebuilt", 130, "fresh:110");
  await queries.loadMore("directory-index");
  const state = queries.getSnapshot().resources.get("directory-index")!.state;
  expect(state.page?.directories?.map((directory) => directory.key)).toEqual(Array.from({ length: 130 }, (_, index) => String(index)));
  expect(state.error).toBeUndefined();
  expect(Math.min(...sizes)).toBe(110);
  // Demand, one continuation, two to restore the range, then the expired
  // cursor, its full-block rebaseline (100 rows) and one more continuation
  // to finish the 130-row range.
  expect(read).toHaveBeenCalledTimes(7);
  queries.dispose();
});

it("finishes one click across a clamped owner's pages instead of returning the button", async () => {
  let clamped = 0;
  const read = vi.fn(async (request: NavigationQueryRequest) => {
    const start = request.cursor ? Number(request.cursor.split(":")[1]) : 0;
    const end = start + Math.min(25, request.pageSize ?? 10);
    clamped += 1;
    return page({ nextCursor: `owner:${end}`, directories: directoryRows(start, end) });
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["directory-index", request()]]));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("directory-index")?.loading).toBe(false));
  expect(clamped).toBe(1);
  await queries.loadMore("directory-index");
  const state = queries.getSnapshot().resources.get("directory-index")!.state;
  expect(state.page?.directories).toHaveLength(110);
  expect(state.error).toBeUndefined();
  // Four owner pages of 25 rows, asked for in one click; the last asks for
  // exactly the rows the block still wants.
  expect(read).toHaveBeenCalledTimes(5);
  expect(read.mock.calls.map(([sent]) => sent.pageSize)).toEqual([10, 100, 75, 50, 25]);
  queries.dispose();
});

it("retains a short continuation's bounded demand across release, growth and filtering", async () => {
  let serve = owner("initial", 20);
  const read = vi.fn(async (request: NavigationQueryRequest) => serve(request));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const demand = new Map([["pins", request()]]);
  const loaded = () => queries.getSnapshot().resources.get("pins")?.state.page?.directories;
  try {
    queries.setDemand(demand);
    await vi.waitFor(() => expect(loaded()).toHaveLength(10));
    await queries.loadMore("pins");
    expect(loaded()).toHaveLength(20);
    queries.setDemand(new Map());
    const releasedReads = read.mock.calls.length;
    serve = owner("grown", 1000);
    await queries.refresh();
    expect(read).toHaveBeenCalledTimes(releasedReads);
    queries.setDemand(demand);
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("pins")?.loading).toBe(false));
    expect(loaded()).toHaveLength(110);
    expect(queries.getSnapshot().resources.get("pins")?.state.page?.complete).toBe(false);

    // A different filter has independent demand, while returning restores
    // the operator's earlier expansion. Explicit restart resets that demand.
    queries.setDemand(new Map([["pins", request("other")]]));
    await vi.waitFor(() => expect(loaded()).toHaveLength(10));
    queries.setDemand(demand);
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("pins")?.loading).toBe(false));
    expect(loaded()).toHaveLength(110);
    await queries.restart("pins");
    expect(loaded()).toHaveLength(10);
    await queries.refresh();
    expect(loaded()).toHaveLength(10);
  } finally { queries.dispose(); }
});

it.each([10, 20, 30])("commits a failed refresh only after restoring its displayed range (failure at %s)", async (failureAt) => {
  let serve = owner("initial", 20);
  const read = vi.fn(async (request: NavigationQueryRequest) => serve(request));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const state = () => queries.getSnapshot().resources.get("pins")!.state;
  try {
    queries.setDemand(new Map([["pins", request()]]));
    await vi.waitFor(() => expect(state().page?.directories).toHaveLength(10));
    await queries.loadMore("pins");
    const baseline = state().page;
    expect(baseline?.directories).toHaveLength(20);
    for (const revision of ["fresh", "newer"]) {
      serve = async (request) => {
        if (Number(request.cursor?.split(":")[1] ?? 0) >= failureAt) throw new Error("Extension unavailable");
        const next = await owner(revision, 100)({ ...request, pageSize: 10 });
        return { ...next, directories: next.directories?.map((directory) => ({ ...directory,
          key: `${revision}:${directory.key}`, label: `${revision} label ${directory.key}`,
        })) };
      };
      queries.invalidate();
      await queries.refresh();
      expect(state().error).toBe("Extension unavailable");
      if (failureAt < 20) {
        // An incomplete restoration must not shrink the displayed range.
        expect(state().page).toBe(baseline);
      } else {
        // Failure while admitting extra rows must not discard fresh
        // membership/metadata, even when the next refresh fails there too.
        expect(state().page?.countsRevision).toBe(revision);
        expect(state().page?.directories).toEqual(directoryRows(0, failureAt).map((directory) => ({ ...directory,
          key: `${revision}:${directory.key}`, label: `${revision} label ${directory.key}`,
        })));
        expect(state().page?.nextCursor).toBe(`${revision}:${failureAt}`);
      }
    }
  } finally { queries.dispose(); }
});

it.each(["reads", "time"] as const)("bounds newly admitted growth on refresh by %s while restoring existing rows", async (budget) => {
  let grow = false;
  let now = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const serve = owner("initial", 20);
  const read = vi.fn(async (request: NavigationQueryRequest) => {
    if (!grow) return serve(request);
    // Tiny transport pages must restore the existing 20 even when that
    // consumes the extension budget; they must not then scan to capacity.
    if (budget === "time") now += 10_000;
    return owner("grown", 1000)({ ...request, pageSize: 1 });
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([["pins", request()]]));
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("pins")?.loading).toBe(false));
    await queries.loadMore("pins");
    grow = true;
    read.mockClear();
    queries.invalidate();
    await queries.refresh();
    expect(queries.getSnapshot().resources.get("pins")?.state.page?.directories).toHaveLength(20);
    expect(read).toHaveBeenCalledTimes(20);
  } finally { queries.dispose(); clock.mockRestore(); }
});

it("halves an oversized page instead of failing the same way on every press", async () => {
  // The owner clamps a page to its own copy of the byte budget; a remote page
  // is then stamped with federation metadata on every row it served, so it can
  // arrive here over that budget. The request is deterministic, so without the
  // retry the operator's only continuation control fails forever.
  const fat = (start: number, end: number) => Array.from({ length: end - start }, (_, index) => ({
    key: String(start + index), label: "x".repeat(4_000), kind: "directory" as const,
    counts: { total: 0, active: 0, unread: 0, review: 0 },
    pinnedRootCount: 0, unpinnedRootCount: 0, launchpadPresent: false,
  }));
  const read = vi.fn(async (request: NavigationQueryRequest) => {
    const start = request.cursor ? Number(request.cursor.split(":")[1]) : 0;
    const end = start + (request.pageSize ?? 100);
    return page({ nextCursor: `owner:${end}`, directories: fat(start, end) });
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["directory-index", request()]]));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("directory-index")?.loading).toBe(false));
  await queries.loadMore("directory-index");
  const state = queries.getSnapshot().resources.get("directory-index")!.state;
  expect(state.error).toBeUndefined();
  // 100 rows of these do not fit; 50 do, and that halved page is what lands.
  // The block is still delivered, in one more read than an owner that clamps
  // itself would have needed.
  expect(read.mock.calls.slice(1).map(([sent]) => sent.pageSize)).toEqual([100, 50, 50]);
  expect(state.page?.directories).toHaveLength(110);
  queries.dispose();
});

it("ends a click on its time budget with the rows it delivered", async () => {
  // Only Date is faked: the reads below still settle on real microtasks.
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    let served = 0;
    const read = vi.fn(async () => {
      served += 1;
      // A slow owner. The first continuation lands inside the budget; the
      // next one carries the click past it.
      if (served > 1) vi.advanceTimersByTime(6_000);
      return page({ nextCursor: `owner:${served}`, directories: directoryRows(served, served + 1) });
    });
    const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
    queries.setDemand(new Map([["directory-index", request()]]));
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("directory-index")?.loading).toBe(false));
    await queries.loadMore("directory-index");
    const state = queries.getSnapshot().resources.get("directory-index")!.state;
    // Demand, then two extensions: the second ends the budget, and the read
    // cap of eight is never reached.
    expect(read).toHaveBeenCalledTimes(3);
    expect(state.page?.directories).toHaveLength(3);
    expect(state.page?.nextCursor).toBeDefined();
    expect(state.error).toBeUndefined();
    queries.dispose();
  } finally {
    vi.useRealTimers();
  }
});

it("bounds one click to a few reads when an owner serves one row at a time", async () => {
  let served = 0;
  const read = vi.fn(async () => {
    served += 1;
    return page({ nextCursor: `owner:${served}`, directories: directoryRows(served, served + 1) });
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["directory-index", request()]]));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("directory-index")?.loading).toBe(false));
  await queries.loadMore("directory-index");
  const state = queries.getSnapshot().resources.get("directory-index")!.state;
  // A degenerate owner never reaches the block. The click stops at a bounded
  // number of reads and leaves the button rather than scanning the owner.
  expect(read).toHaveBeenCalledTimes(10);
  expect(state.page?.nextCursor).toBeDefined();
  expect(state.error).toBeUndefined();
  queries.dispose();
});

it("honors Load more when a refresh starts before the click is handled", async () => {
  const pending = deferred<NavigationQueryPage>();
  const read = vi.fn().mockResolvedValueOnce(page()).mockReturnValueOnce(pending.promise)
    .mockResolvedValue(page({ generation: "fresh", countsRevision: "fresh", complete: true, nextCursor: undefined }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["lens", request()]]));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.loading).toBe(false));
  const refreshing = queries.refresh();
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  const loadingMore = queries.loadMore("lens");
  pending.resolve(page({ generation: "fresh", countsRevision: "fresh", nextCursor: "fresh-next" }));
  await Promise.all([refreshing, loadingMore]);
  expect(read).toHaveBeenCalledTimes(3);
  expect(read.mock.calls[2]?.[0].cursor).toBe("fresh-next");
  expect(queries.getSnapshot().resources.get("lens")?.state.page?.complete).toBe(true);
  queries.dispose();
});

it("explicit restart drops tail acknowledgments even when requested during a refresh", async () => {
  const pending = deferred<NavigationQueryPage>();
  const read = vi.fn().mockResolvedValueOnce(page({ rangeStart: 30, complete: true, nextCursor: undefined }))
    .mockReturnValueOnce(pending.promise).mockResolvedValue(page({ rangeStart: 0 }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["pins", request()]]));
  await vi.waitFor(() => expect(queries.getSnapshot().resources.get("pins")?.loading).toBe(false));
  queries.setVisibleAnchor("pins", { kind: "thread", ref: { backend: "codex", threadId: "last" } });
  const refreshing = queries.refresh("pins");
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  const restarting = queries.restart("pins");
  pending.resolve(page({ rangeStart: 30, complete: true, nextCursor: undefined }));
  await Promise.all([refreshing, restarting]);
  expect(read).toHaveBeenCalledTimes(3);
  expect(read.mock.calls[2]?.[0]).toMatchObject({ anchor: undefined, cursor: undefined,
    retainedRange: undefined, completeBaselineRevision: undefined });
  expect(queries.getSnapshot().resources.get("pins")?.state.page?.rangeStart).toBe(0);
  queries.dispose();
});


it("publishes one invalidation per read generation across a hundred-event burst", async () => {
  const gates: ReturnType<typeof deferred<NavigationQueryPage>>[] = [];
  const read = vi.fn(() => { const gate = deferred<NavigationQueryPage>(); gates.push(gate); return gate.promise; });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const notify = vi.fn();
  queries.subscribe(notify);
  try {
    queries.setDemand(new Map([["lens", request()]]));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    notify.mockClear();
    queries.invalidate();
    const invalidated = queries.getSnapshot();
    for (let index = 0; index < 99; index += 1) queries.invalidate();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(queries.getSnapshot()).toBe(invalidated);
    gates[0]!.resolve(page({ countsRevision: "late-first" }));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    // A new event must fence the replacement even though its baseline is stale.
    notify.mockClear();
    for (let index = 0; index < 100; index += 1) queries.invalidate();
    expect(notify).toHaveBeenCalledTimes(1);
    gates[1]!.resolve(page({ countsRevision: "late-second" }));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    expect(queries.getSnapshot().resources.get("lens")?.state.page).toBeUndefined();
    gates[2]!.resolve(page({ countsRevision: "fresh" }));
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.loading).toBe(false));
    expect(queries.getSnapshot().resources.get("lens")?.state.page?.countsRevision).toBe("fresh");
    notify.mockClear();
    for (let index = 0; index < 100; index += 1) queries.invalidate();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    queries.dispose();
    for (const gate of gates) gate.resolve(page());
  }
});

it("does not publish or refetch for identical demand or absent-resource invalidations", async () => {
  const read = vi.fn(async () => page());
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([["lens", request()]]));
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.loading).toBe(false));
    const snapshot = queries.getSnapshot();
    const notify = vi.fn();
    queries.subscribe(notify);
    for (let index = 0; index < 100; index += 1) {
      queries.setDemand(new Map([["lens", request()]]));
      queries.invalidate("removed-directory");
    }
    expect(queries.getSnapshot()).toBe(snapshot);
    expect(notify).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    queries.setDemand(new Map());
    expect(notify).toHaveBeenCalledTimes(1);
    expect(queries.getSnapshot().resources.size).toBe(0);
  } finally { queries.dispose(); }
});


it("keeps another owner's pending page and conditional baseline across a local invalidation", async () => {
  const remote = deferred<NavigationQueryPage>();
  const read = vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async (query) =>
    query.federationTarget?.scope === "remote" ? remote.promise : page({ complete: true, nextCursor: undefined }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([
    ["local", request()],
    ["remote", { ...request(), federationTarget: { scope: "remote", instanceId: "peer" } }],
  ]));
  try {
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    queries.invalidate(undefined, [{ scope: "local" }]);
    await queries.refresh(undefined, [{ scope: "local" }]);
    expect(read.mock.calls.filter(([query]) => query.federationTarget?.scope === "remote")).toHaveLength(1);
    remote.resolve(page({ queryKey: "remote", complete: true, nextCursor: undefined }));
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("remote")?.loading).toBe(false));
    expect(queries.getSnapshot().resources.get("remote")?.state.page?.queryKey).toBe("remote");
    expect(read.mock.calls.filter(([query]) => query.federationTarget?.scope === "remote")).toHaveLength(1);
    queries.invalidate(undefined, [{ scope: "local" }]);
    await queries.refresh("remote");
    expect(read.mock.calls.at(-1)?.[0].completeBaselineRevision).toBe("revision");
  } finally {
    queries.dispose();
    remote.resolve(page());
  }
});

it("does not recreate a remote resource for equivalent object and identity-set order", async () => {
  const read = vi.fn(async () => page({ complete: true, nextCursor: undefined }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const target = { scope: "remote" as const, instanceId: "owner" };
  const a = { backend: "codex" as const, threadId: "a", ownerInstanceId: "owner" };
  const b = { backend: "codex" as const, threadId: "b", ownerInstanceId: "owner" };
  try {
    queries.setDemand(new Map([["exact", { ...request(), federationTarget: target, query: { kind: "exact", identities: [a, b] } }]]));
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("exact")?.loading).toBe(false));
    read.mockClear();
    for (let i = 0; i < 20; i++) queries.setDemand(new Map([["exact", {
      federationTarget: { instanceId: "owner", scope: "remote" }, ...request(),
      query: { identities: [{ threadId: "b", ownerInstanceId: "owner", backend: "codex" }, a], kind: "exact" },
    }]]));
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("exact")?.loading).toBe(false));
    expect(read).not.toHaveBeenCalled();
  } finally { queries.dispose(); }
});

it.each(["navigation/directoryGitStatus/updated", "navigation/threadGitWorkingState/updated", "navigation/thread/seen"] as const)(
  "paces a deferred %s replacement from the first notice when the owner omits proof", async (sourceMethod) => {
    vi.useFakeTimers();
    const target = { scope: "remote" as const, instanceId: "owner" };
    const parent = { backend: "codex" as const, threadId: "parent", ownerInstanceId: target.instanceId };
    const pending = deferred<NavigationQueryPage>();
    const complete = { complete: true, nextCursor: undefined };
    const read = vi.fn(async () => page({ ...complete, generation: "current" }))
      .mockResolvedValueOnce(page({ ...complete, generation: "original", metadataDependencies: {
        version: 1, threadKeys: [], prKeys: [], workingStatePaths: [],
      } }))
      .mockReturnValueOnce(pending.promise);
    const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined, {}, 250);
    try {
      queries.setDemand(new Map([["tray", { ...request(), inventory: "owner", federationTarget: target,
        query: { kind: "children", parent } }]]));
      await vi.advanceTimersByTimeAsync(0);
      queries.invalidate(undefined, [target], { backend: "codex", federationTarget: target,
        notification: { method: "federation/eventStream/changed", params: { instanceId: target.instanceId, epoch: "recovered" } } });
      const refresh = queries.refresh(undefined, [target], true);
      await vi.advanceTimersByTimeAsync(250);
      expect(read).toHaveBeenCalledTimes(2);
      const before = queries.getSnapshot();
      const params = { sourceMethod, threadId: "new-child", worktreePath: "/checkout", directoryKey: "/directory",
        directoryGitRevisions: { version: 1 as const, repository: "a".repeat(43), descriptor: "b".repeat(43) } };
      for (let i = 0; i < 5; i++) {
        queries.invalidate(undefined, [target], { backend: "codex", federationTarget: target,
          notification: { method: "navigation/invalidated", params } });
        await vi.advanceTimersByTimeAsync(20);
      }
      expect(queries.getSnapshot()).toBe(before);
      pending.resolve(page({ ...complete, generation: "unproved", coverage: { state: "checking" } }));
      await vi.advanceTimersByTimeAsync(149);
      expect(read).toHaveBeenCalledTimes(2);
      expect(queries.getSnapshot().resources.get("tray")?.state.page?.generation).toBe("original");
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(3);
      await refresh;
      expect(queries.getSnapshot().resources.get("tray")?.state.page?.generation).toBe("current");
    } finally {
      queries.dispose();
      vi.useRealTimers();
    }
  },
);

it("paces replacement reads when each remote reply races a newer notice", async () => {
  vi.useFakeTimers();
  const target = { scope: "remote" as const, instanceId: "owner" };
  const replies: ReturnType<typeof deferred<NavigationQueryPage>>[] = [];
  const read = vi.fn(() => {
    const reply = deferred<NavigationQueryPage>();
    replies.push(reply);
    return reply.promise;
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined, {}, 250);
  try {
    queries.setDemand(new Map([["lens", { ...request(), federationTarget: target }]]));
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledOnce();
    for (let i = 0; i < 10; i++) {
      queries.invalidate(undefined, [target], { backend: "codex", federationTarget: target,
        notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/status/changed", threadId: "one" } } });
      replies.at(-1)!.resolve(page({ generation: "stale" }));
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(queries.getSnapshot().resources.get("lens")?.state.page).toBeUndefined();
    await vi.advanceTimersByTimeAsync(50);
    expect(read).toHaveBeenCalledTimes(2);
    const joined = queries.refresh(undefined, [target], true);
    replies.at(-1)!.resolve(page({ generation: "current" }));
    await vi.advanceTimersByTimeAsync(0);
    await joined;
    expect(queries.getSnapshot().resources.get("lens")?.state.page?.generation).toBe("current");
  } finally {
    queries.dispose();
    vi.useRealTimers();
  }
});

it("consumes an invalidation once when a scheduled refresh overlaps its replacement", async () => {
  const first = deferred<NavigationQueryPage>();
  const second = deferred<NavigationQueryPage>();
  const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const owners = [{ scope: "remote" as const, instanceId: "owner" }];
  try {
    queries.setDemand(new Map([["lens", { ...request(), federationTarget: owners[0] }]]));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 27; i++) queries.invalidate(undefined, owners);
    first.resolve(page());
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    // The timer scheduled by those events fires after the replacement began.
    const scheduled = queries.refresh(undefined, owners, true);
    second.resolve(page());
    await scheduled;
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("lens")?.loading).toBe(false));
    expect(read).toHaveBeenCalledTimes(2);
  } finally { queries.dispose(); }
});

// Complete expanded child ranges know their membership. Row-only changes must
// refresh the affected disclosure, not every expanded group in the window.
it.each(["thread/name/updated", "thread/pin/added", "navigation/thread/seen", "turn/started"])(
  "budgets one child read for %s across twelve expanded groups", async (method) => {
    const read = vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async (request) => {
      const parent = request.query.kind === "children" ? request.query.parent.threadId : "";
      return page({ complete: true, nextCursor: undefined, entries: [{ placement: { kind: "root" }, orderKey: parent,
        row: { id: `${parent}-child`, source: "codex", title: "fresh", titleSource: "explicit",
          linkedDirectories: [], inbox: { inInbox: true }, rowRevision: "r", ordinaryChildCount: 0,
          nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown", ref: { backend: "codex", threadId: `${parent}-child` } },
      }] });
    });
    const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
    queries.setDemand(new Map(Array.from({ length: 12 }, (_, index) => [`group-${index}`, {
      protocol: 2 as const, consumer: "main-sidebar" as const,
      query: { kind: "children" as const, parent: { backend: "codex", threadId: `parent-${index}` } },
    }])));
    try {
      await vi.waitFor(() => expect([...queries.getSnapshot().resources.values()].every((resource) => !resource.loading)).toBe(true));
      expect(read).toHaveBeenCalledTimes(12);
      read.mockClear();
      const event = { backend: "codex", notification: { method, params: { threadId: "parent-0-child" } } } as AgentEvent;
      queries.invalidate(undefined, undefined, event);
      await queries.refresh(undefined, undefined, true);
      expect(read).toHaveBeenCalledTimes(1);
      expect(read.mock.calls[0]?.[0].query).toMatchObject({ parent: { threadId: "parent-0" } });
      expect(queries.getSnapshot().resources.get("group-0")?.state.page?.entries[0]?.row.title).toBe("fresh");
      // New children can be unknown to a complete baseline. Keep discovery.
      read.mockClear();
      queries.invalidate(undefined, undefined, { backend: "codex", notification: {
        method: "thread/started", params: { thread: { id: "new-child" } },
      } } as AgentEvent);
      await queries.refresh(undefined, undefined, true);
      expect(read).toHaveBeenCalledTimes(12);
    } finally {
      queries.dispose();
    }
  },
);

it.each([true, false])("refreshes the selected remote directory count after a sibling resumes (proof: %s)", async (proof) => {
  const target = { scope: "remote" as const, instanceId: "owner" };
  const ref = (threadId: string) => ({ backend: "codex" as const, threadId });
  let unread = 0;
  const read = vi.fn(async () => {
    const descriptor = directoryRows(0, 1)[0]!;
    return page({ complete: true, nextCursor: undefined, selectionDirectory: { ...descriptor, counts: { ...descriptor.counts, unread } },
      ...(proof ? { metadataDependencies: { version: 1 as const, threadKeys: [ref("selected"), ref("sibling")].map(navigationIdentityKey).sort(), prKeys: [] } } : {}) });
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([["exact", { ...request(), inventory: "owner", federationTarget: target,
      query: { kind: "exact", identities: [{ ...ref("selected"), ownerInstanceId: target.instanceId }] } }]]));
    await queries.refresh();
    const change = async (threadId: string) => {
      queries.invalidate(undefined, [target], { backend: "codex", federationTarget: target, notification: {
        method: "navigation/invalidated", params: { sourceMethod: "navigation/threadSummary/updated", threadId },
      } });
      await queries.refresh(undefined, [target], true);
    };
    const count = () => queries.getSnapshot().resources.get("exact")?.state.page?.selectionDirectory?.counts.unread;
    expect(count()).toBe(0);
    unread = 1;
    await change("sibling");
    expect(count()).toBe(unread);
    read.mockClear();
    await change("another-project");
    expect(read).toHaveBeenCalledTimes(proof ? 0 : 1);
  } finally { queries.dispose(); }
});

it("keeps child invalidation scoped to federation identity", async () => {
  const read = vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async (request) => {
    const ownerInstanceId = request.query.kind === "children" ? request.query.parent.ownerInstanceId : undefined;
    return page({ complete: true, nextCursor: undefined, entries: [{ placement: { kind: "root" }, orderKey: "child",
      row: { id: "shared-child", source: "codex", title: "Fresh", titleSource: "explicit", ref: {
        backend: "codex", threadId: "shared-child", ownerInstanceId,
      }, rowRevision: "r", linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 0,
      nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" },
    }] });
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map(["peer-a", "peer-b"].map((ownerInstanceId) => [ownerInstanceId, {
    protocol: 2 as const, consumer: "main-sidebar" as const, inventory: "viewer" as const,
    query: { kind: "children" as const, parent: { backend: "codex", threadId: "parent", ownerInstanceId } },
  }])));
  try {
    await vi.waitFor(() => expect([...queries.getSnapshot().resources.values()].every((resource) => !resource.loading)).toBe(true));
    read.mockClear();
    queries.invalidate(undefined, undefined, { backend: "codex", federationTarget: { scope: "remote", instanceId: "peer-a" },
      notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/name/updated", threadId: "shared-child" } },
    });
    await queries.refresh(undefined, undefined, true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0].query).toMatchObject({ parent: { ownerInstanceId: "peer-a" } });
  } finally { queries.dispose(); }
});

it.each([
  { complete: false, nextCursor: "next" },
  { complete: true, nextCursor: undefined, rangeStart: 10 },
])("keeps child discovery conservative for incomplete ranges %j", async (range) => {
  const read = vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async () => page(range));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["children", { protocol: 2, consumer: "main-sidebar",
    query: { kind: "children", parent: { backend: "codex", threadId: "parent" } },
  }]]));
  try {
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("children")?.loading).toBe(false));
    read.mockClear();
    queries.invalidate(undefined, undefined, { backend: "codex", notification: {
      method: "thread/name/updated", params: { threadId: "off-page-child", threadName: "Changed" },
    } });
    await queries.refresh(undefined, undefined, true);
    expect(read).toHaveBeenCalledTimes(1);
  } finally { queries.dispose(); }
});

it.each(["thread/started", "thread/parent/set"])(
  "refreshes a newly discovered child's status during a pending %s read", async (method) => {
    const membership = deferred<NavigationQueryPage>();
    const fresh = deferred<NavigationQueryPage>();
    const empty = page({ complete: true, nextCursor: undefined, counts: { total: 0, active: 0, unread: 0, review: 0 } });
    const childPage = (threadStatus: "idle" | "active") => page({ complete: true, nextCursor: undefined,
      counts: { total: 1, active: threadStatus === "active" ? 1 : 0, unread: 0, review: 0 },
      entries: [{ orderKey: "new-child", placement: { kind: "root" }, row: {
        id: "new-child", source: "codex", title: "New child", titleSource: "explicit", threadStatus,
        ref: { backend: "codex", threadId: "new-child" }, rowRevision: threadStatus, linkedDirectories: [],
        inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
        queueCount: 0, queueState: "unknown",
      } }],
    });
    const read = vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>()
      .mockResolvedValueOnce(empty).mockReturnValueOnce(membership.promise).mockReturnValueOnce(fresh.promise);
    const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
    queries.setDemand(new Map([["children", { protocol: 2, consumer: "main-sidebar",
      query: { kind: "children", parent: { backend: "codex", threadId: "parent" } },
    }]]));
    try {
      await vi.waitFor(() => expect(queries.getSnapshot().resources.get("children")?.loading).toBe(false));
      queries.invalidate(undefined, undefined, { backend: "codex", notification: { method,
        params: { threadId: "new-child", thread: { id: "new-child" }, parentThreadId: "parent" },
      } } as AgentEvent);
      const refreshing = queries.refresh(undefined, undefined, true);
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      // The old complete baseline has no new-child yet. Its status event must
      // still fence this in-flight membership response and coalesce a replacement.
      for (let index = 0; index < 2; index++) queries.invalidate(undefined, undefined, { backend: "codex", notification: {
        method: "thread/status/changed", params: { threadId: "new-child", status: { type: "active" } },
      } });
      membership.resolve(childPage("idle"));
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
      expect(queries.getSnapshot().resources.get("children")?.state.page?.entries).toEqual([]);
      fresh.resolve(childPage("active"));
      await refreshing;
      expect(queries.getSnapshot().resources.get("children")?.state.page?.entries[0]?.row.threadStatus).toBe("active");
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      queries.dispose();
      membership.resolve(empty);
      fresh.resolve(empty);
    }
  },
);

it("recovers loadMore automatically when a continuation cursor mismatches its query or generation", async () => {
  const serve = owner("fresh", 25);
  let rejectFirstCursor = true;
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    if (sent.cursor && rejectFirstCursor) {
      rejectFirstCursor = false;
      throw new Error("[navigation_invalid_request] Navigation cursor does not belong to this requester and query.");
    }
    return serve(sent);
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([["directory-pins:project", { protocol: 2, consumer: "main-sidebar", pageSize: 10,
      query: { kind: "directory", directoryKey: "directory:/project", roots: "pinned" } }]]));
    await settled(queries, "directory-pins:project");
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(10);

    await queries.loadMore("directory-pins:project");
    const state = queries.getSnapshot().resources.get("directory-pins:project")!.state;
    expect(state.error).toBeUndefined();
    expect(state.rebaselineRequired).toBeFalsy();
    expect(state.page?.directories).toHaveLength(25);
    expect(state.page?.nextCursor).toBeUndefined();
  } finally {
    queries.dispose();
  }
});

it("recovers loadMore when continuation generation mismatches in applyNavigationPage", async () => {
  const serve = owner("fresh", 25);
  let mismatchOnce = true;
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    const result = await serve(sent);
    if (sent.cursor && mismatchOnce) {
      mismatchOnce = false;
      return { ...result, generation: "other-generation" };
    }
    return result;
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([["directory-pins:project", { protocol: 2, consumer: "main-sidebar", pageSize: 10,
      query: { kind: "directory", directoryKey: "directory:/project", roots: "pinned" } }]]));
    await settled(queries, "directory-pins:project");

    await queries.loadMore("directory-pins:project");
    const state = queries.getSnapshot().resources.get("directory-pins:project")!.state;
    expect(state.error).toBeUndefined();
    expect(state.rebaselineRequired).toBeFalsy();
    expect(state.page?.directories).toHaveLength(25);
    expect(state.page?.nextCursor).toBeUndefined();
  } finally {
    queries.dispose();
  }
});

it("advances rows on a single slow recovery read after cursor expiry or invalidation", async () => {
  let now = 1_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const serve = owner("fresh", 25);
  let expireFirstCursor = true;
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    if (sent.cursor && expireFirstCursor) {
      expireFirstCursor = false;
      throw new Error("[navigation_cursor_expired] Navigation cursor expired; rebaseline around the visible anchor.");
    }
    const result = serve(sent);
    if (!sent.cursor && !expireFirstCursor) {
      // Simulate a slow recovery read that exhausts MAX_LOAD_MORE_MS (10s).
      now += 11_000;
    }
    return result;
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([["directory-pins:project", { protocol: 2, consumer: "main-sidebar", pageSize: 10,
      query: { kind: "directory", directoryKey: "directory:/project", roots: "pinned" } }]]));
    await settled(queries, "directory-pins:project");
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(10);

    await queries.loadMore("directory-pins:project");
    const state = queries.getSnapshot().resources.get("directory-pins:project")!.state;
    expect(state.error).toBeUndefined();
    expect(state.page?.directories).toHaveLength(25);
    expect(state.page?.nextCursor).toBeUndefined();
  } finally {
    clock.mockRestore();
    queries.dispose();
  }
});

it("rebuilds cleanly when loadMore runs on a stale baseline and does not persist failed expansion", async () => {
  const onLoadMore = vi.fn();
  const serve = owner("fresh", 25);
  let failOnce = true;
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    if (sent.cursor && failOnce) {
      failOnce = false;
      throw new Error("[navigation_busy] Navigation read cancelled or its deadline expired.");
    }
    return serve(sent);
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined, { onLoadMore });
  try {
    queries.setDemand(new Map([["directory-pins:project", { protocol: 2, consumer: "main-sidebar", pageSize: 10,
      query: { kind: "directory", directoryKey: "directory:/project", roots: "pinned" } }]]));
    await settled(queries, "directory-pins:project");

    await queries.loadMore("directory-pins:project");
    expect(onLoadMore).not.toHaveBeenCalled();
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.stale).toBe(true);

    // Retry on the stale baseline rebuilds cleanly without sending the stale cursor.
    await queries.loadMore("directory-pins:project");
    const state = queries.getSnapshot().resources.get("directory-pins:project")!.state;
    expect(state.error).toBeUndefined();
    expect(state.page?.directories).toHaveLength(25);
    expect(read.mock.calls.at(-1)?.[0].cursor).toBeUndefined();
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  } finally {
    queries.dispose();
  }
});

it("never re-collapses an expanded project's pins across eviction, visibility, transient failure, and new pins", async () => {
  let count = 14;
  let revision = 1;
  let failNextPinRead = false;
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    if (sent.query.kind === "directory" && sent.query.roots === "pinned") {
      if (failNextPinRead) {
        failNextPinRead = false;
        throw new Error("[navigation_busy] Transient owner read failure.");
      }
      return owner(`rev-${revision}`, count)(sent);
    }
    // Large lens page to evict the 8 MB retained cache.
    const result = await owner("evict", 10)(sent);
    return { ...result, generation: `${result.generation}-${"x".repeat(250_000)}` };
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const project = new Map([["directory-pins:project", pins()]]);
  try {
    queries.setDemand(project);
    await settled(queries, "directory-pins:project");
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(10);

    await queries.loadMore("directory-pins:project");
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(14);
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.nextCursor).toBeUndefined();

    // Observe every publication after Load more: once expanded, no intermediate
    // or settled page may return with a collapsed nextCursor.
    let collapsedCursorsSeen = 0;
    const unsubscribe = queries.subscribe(() => {
      const page = queries.getSnapshot().resources.get("directory-pins:project")?.state.page;
      if (page?.nextCursor) collapsedCursorsSeen += 1;
    });

    // Evict retained cache completely by cycling through other lenses.
    for (let index = 0; index < 40; index += 1) {
      queries.setDemand(new Map([["lens", request(`other-${index}`)]]));
      await settled(queries, "lens");
    }

    // Reopen with a transient failure on the first read, then recover.
    failNextPinRead = true;
    queries.setDemand(project);
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("directory-pins:project")?.loading).toBe(false));
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.error).toContain("navigation_busy");

    // Refresh after transient failure restores all 14 pins without collapsing.
    await queries.refresh();
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(14);
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.nextCursor).toBeUndefined();

    // Pinning more threads (15, then up to the 110-row committed block) keeps
    // all pins expanded across visibility toggles and refreshes.
    count = 15;
    revision += 1;
    queries.invalidate();
    await queries.refresh();
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(15);

    queries.setVisible(false);
    queries.setVisible(true);
    await settled(queries, "directory-pins:project");
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(15);

    count = 110;
    revision += 1;
    queries.invalidate();
    await queries.refresh();
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.directories).toHaveLength(110);
    expect(queries.getSnapshot().resources.get("directory-pins:project")?.state.page?.nextCursor).toBeUndefined();
    expect(collapsedCursorsSeen).toBe(0);
    unsubscribe();
  } finally {
    queries.dispose();
  }
});

it("keeps Load more alive for same-query replacement but aborts when replaced by a different query", async () => {
  const firstRead = deferred<NavigationQueryPage>();
  const serve = owner("fresh", 25);
  let blockFirst = true;
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    if (blockFirst && !sent.cursor) {
      blockFirst = false;
      return firstRead.promise;
    }
    return serve(sent);
  });
  const onLoadMore = vi.fn();
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined, { onLoadMore });
  try {
    // Same collection (identical resumeKey, different requestKey via pageSize):
    // Load more carries over to the replacement resource.
    queries.setDemand(new Map([["directory-pins:project", pins("a")]]));
    const clickingSame = queries.loadMore("directory-pins:project");
    queries.setDemand(new Map([["directory-pins:project", { ...pins("a"), pageSize: 12 }]]));
    firstRead.resolve(await serve(pins("a")));
    await clickingSame;
    const sameState = queries.getSnapshot().resources.get("directory-pins:project")!.state;
    expect(sameState.page?.directories).toHaveLength(25);
    expect(sameState.page?.nextCursor).toBeUndefined();
    expect(onLoadMore).toHaveBeenCalledTimes(1);

    // Different collection sharing slot ID "lens": switching from inbox to
    // recents while a read is pending aborts the stale Load more click.
    const inboxRead = deferred<NavigationQueryPage>();
    blockFirst = true;
    read.mockImplementation(async (sent: NavigationQueryRequest) => {
      if (blockFirst && sent.query.kind === "lens" && sent.query.lens === "inbox" && !sent.cursor) {
        blockFirst = false;
        return inboxRead.promise;
      }
      return serve(sent);
    });
    queries.setDemand(new Map([["lens", request("inbox")]]));
    const clickingDifferent = queries.loadMore("lens");
    queries.setDemand(new Map([["lens", { ...request("inbox"), query: { kind: "lens", lens: "recents" } }]]));
    inboxRead.resolve(await serve(request("inbox")));
    await clickingDifferent;
    await settled(queries, "lens");
    expect(queries.getSnapshot().resources.get("lens")?.state.page?.directories).toHaveLength(10);
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  } finally {
    queries.dispose();
  }
});

it("bypasses the shared cold-start ResumeBudget in readPage for multi-page session-expanded restores", async () => {
  const coldHuge = pins("cold-huge");
  const sessionExpandedProject = pins("session-expanded");
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    if (sent.query.kind === "directory" && sent.query.directoryKey === "cold-huge") {
      // Cold-start list clamped to 1 row per page quickly exhausts the 8-read shared budget.
      return owner("cold", 1000)({ ...sent, pageSize: 1 });
    }
    if (sent.query.kind === "directory" && sent.query.directoryKey === "session-expanded") {
      return owner("expanded", 210)(sent);
    }
    const result = await owner("evict", 10)(sent);
    return { ...result, generation: `${result.generation}-${"x".repeat(250_000)}` };
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined, {
    loadedRowsByQuery: { [navigationResumeQueryKey(coldHuge)]: 1000 },
  });
  try {
    queries.setDemand(new Map([["directory-pins:session", sessionExpandedProject]]));
    await settled(queries, "directory-pins:session");
    await queries.loadMore("directory-pins:session");
    await queries.loadMore("directory-pins:session");
    expect(queries.getSnapshot().resources.get("directory-pins:session")?.state.page?.directories).toHaveLength(210);

    // Evict retained cache completely.
    for (let index = 0; index < 40; index += 1) {
      queries.setDemand(new Map([["lens", request(`evict-${index}`)]]));
      await settled(queries, "lens");
    }

    // Reopen both together so they share one ResumeBudget; coldHuge burns all
    // 8 shared reads while sessionExpandedProject must still finish all 210 rows.
    queries.setDemand(new Map([
      ["directory-pins:cold", coldHuge],
      ["directory-pins:session", sessionExpandedProject],
    ]));
    await vi.waitFor(() => expect(
      [...queries.getSnapshot().resources.values()].every((resource) => !resource.loading),
    ).toBe(true));
    expect(queries.getSnapshot().resources.get("directory-pins:session")?.state.page?.directories).toHaveLength(210);
    expect(queries.getSnapshot().resources.get("directory-pins:session")?.state.page?.nextCursor).toBeUndefined();
    expect(queries.getSnapshot().resources.get("directory-pins:cold")?.state.page?.directories).toHaveLength(9);
  } finally {
    queries.dispose();
  }
});

it("does not leak a cancelled Load more into sessionExpandedQueries", async () => {
  const cancelledContinuation = deferred<NavigationQueryPage>();
  const target = pins("cancelled");
  let holdContinuation = true;
  let clockNow = 10_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => clockNow);
  let stallFirstResumePage = false;
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    if (holdContinuation && sent.cursor) {
      holdContinuation = false;
      return cancelledContinuation.promise;
    }
    if (stallFirstResumePage && !sent.cursor) {
      stallFirstResumePage = false;
      clockNow += 10_000;
    }
    return owner("fresh", 1000)(sent);
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read }, undefined, {
    loadedRowsByQuery: { [navigationResumeQueryKey(target)]: 110 },
  });
  try {
    // Initial cold-start restore hits budget at 10 rows; user then starts Load
    // more but collapses the directory before the continuation resolves.
    stallFirstResumePage = true;
    queries.setDemand(new Map([["directory-pins:cancelled", target]]));
    await settled(queries, "directory-pins:cancelled");
    expect(queries.getSnapshot().resources.get("directory-pins:cancelled")?.state.page?.directories).toHaveLength(10);

    const clicking = queries.loadMore("directory-pins:cancelled");
    await vi.waitFor(() => expect(read.mock.calls.some(([sent]) => Boolean(sent.cursor))).toBe(true));
    queries.setDemand(new Map());
    cancelledContinuation.resolve(await owner("fresh", 1000)({ ...target, cursor: "fresh:10", pageSize: 100 }));
    await clicking;

    // Reopening after eviction still treats the saved depth as cold-start
    // (demand pageSize 10, honoring the restore budget) rather than an
    // in-instance Load more.
    for (let index = 0; index < 40; index += 1) {
      queries.setDemand(new Map([["lens", request(`evict-${index}`)]]));
      await settled(queries, "lens");
    }
    stallFirstResumePage = true;
    queries.setDemand(new Map([["directory-pins:cancelled", target]]));
    await settled(queries, "directory-pins:cancelled");
    expect(queries.getSnapshot().resources.get("directory-pins:cancelled")?.state.page?.directories).toHaveLength(10);
  } finally {
    clock.mockRestore();
    queries.dispose();
  }
});
