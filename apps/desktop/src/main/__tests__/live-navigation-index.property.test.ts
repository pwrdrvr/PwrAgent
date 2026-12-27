import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { DirectoryLaunchpadOverlayState, NavigationQueryPage, NavigationQueryRequest, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import { appendViewerNavigationPins } from "../app-server/navigation-viewer-pins";
import { buildDirectorySummaries } from "@pwragent/shared/directory-navigation";
import { buildTierPinRanks } from "@pwragent/shared/thread-pins";
import { NAVIGATION_DIRECTORY_SCOPE_MAX_KEYS, NAVIGATION_LIVE_INDEX_RECONCILED_METHOD } from "@pwragent/shared/navigation-query-events";
import { expandNavigationRemoteOwner, navigationQueryPageBudgetBytes } from "@pwragent/shared/navigation-remote-owner";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { NavigationQueryStore } from "@pwragent/owner-core/navigation-query-store";
import { createNavigationQuerySnapshot, projectNavigationQuery } from "@pwragent/owner-core/navigation-query-projection";
import { LiveNavigationIndex } from "../app-server/live-navigation-index";
import { NavigationWindowPageDeltas } from "../app-server/navigation-window-page-deltas";
import { expandWindowNavigationPage, NavigationWindowQueries } from "../../renderer/src/lib/navigation-window-queries";

function fixture(observe?: (event: AgentEvent) => void, durable = false,
  refresh?: ConstructorParameters<typeof LiveNavigationIndex>[0]["refresh"], pauseProjection?: () => Promise<void> | undefined, degradedCodex = false) {
  const db = durable ? openInMemoryStateDb() : undefined;
  const storage = db && new SqliteOverlayStore(db);
  const providers = new Map<string, AppServerThreadSummary>(["a", "b", "c", "d"].map((id) =>
    [id, { id, source: "codex", title: id, titleSource: "explicit", updatedAt: 2, linkedDirectories: [{ id: "project", label: "Project", path: "/project", kind: "local" }], threadStatus: "idle" }]));
  const archived = new Set<string>();
  const overlays = new Map<string, Partial<NavigationThreadSummary>>();
  const launchpads: Record<string, DirectoryLaunchpadOverlayState> = {};
  const rows = () => [...providers.values()].filter((row) => !archived.has(row.id));
  const projectRows = (threads: AppServerThreadSummary[]): NavigationThreadSummary[] => storage
    ? storage.readNavigationQueryThreads({ backend: "all", threads }).threads
    : threads.map((row) => ({ ...row, inbox: { inInbox: false }, ...overlays.get(row.id) }));
  const directories = (threads: NavigationThreadSummary[]) => ({
    directories: storage ? storage.readNavigationQueryDirectories(threads).directories : buildDirectorySummaries({ threads, launchpadsByKey: launchpads }),
  });
  const directoryPass = vi.fn(directories);
  const full = () => {
    const inputs = rows();
    const threads = storage ? storage.readNavigationQueryIndex({ backend: "all", threads: inputs }) : undefined;
    if (threads) return { threads: threads.threads, directories: threads.directories, coverage: { state: "complete" as const } };
    const projected = projectRows(inputs);
    const index = { threads: projected, ...directories(projected) };
    return { threads: index.threads, directories: index.directories, coverage: { state: "complete" as const } };
  };
  function persist(id: string) {
    const row = overlays.get(id)!;
    db?.raw.prepare("INSERT OR REPLACE INTO threads(thread_id, payload) VALUES (?, ?)").run("codex:" + id,
      JSON.stringify({ backend: "codex", threadId: id, parentThreadId: row.parentThreadId, pinnedRank: row.pinnedRank,
        lastSeenUpdatedAt: row.inbox?.inInbox ? 1 : 2 }));
  }
  let complete = Promise.withResolvers<void>();
  let gate: Promise<void> | undefined;
  let inputKeys = new Set<string>();
  let version = 0;
  const changedOverlays: string[] = [];
  const lists: string[] = [];
  const notified = vi.fn(() => complete.resolve());
  const join = vi.fn(async (rows: AppServerThreadSummary[], coverage: ReturnType<typeof full>["coverage"], mode: string) => {
    if (mode === "refresh") await gate;
    const threads = projectRows(rows);
    return { threads, coverage, ...directories(threads) };
  });
  const live = new LiveNavigationIndex({
    backend: degradedCodex ? "codex" : "all", version: () => `${version}:${changedOverlays.length}`,
    changedKeys: (before) => changedOverlays.slice(Number(before.split(":")[1])),
    sqlite: async (known) => { const result = structuredClone(rows().filter((row) => known.some((old) => old.id === row.id))); await gate; return result; },
    list: async (scope) => {
      lists.push(scope);
      const captured = structuredClone(rows());
      await gate;
      return degradedCodex ? { rows: captured.filter((row) => row.id !== "b"), coverage: { state: "degraded" } }
        : { rows: captured, coverage: { state: "complete" } };
    },
    join,
    cached: (_, id) => providers.get(id), refresh,
    projectRows: async (rows) => {
      const pause = pauseProjection?.();
      if (pause) await pause;
      return projectRows(rows);
    },
    directories: async (threads) => { await gate; return directoryPass(threads); },
    inputKeys: () => inputKeys, retentionChanged: () => {}, notify: notified, failed: (error) => { throw error; },
  });
  const emit = (notification: AgentEvent["notification"]) => {
    const event = { backend: "codex" as const, notification };
    observe?.(event);
    live.event(event);
  };
  return { live, providers, archived, overlays, launchpads, full, emit, lists, persist, directoryPass, join, notified, close: () => { live.close(); db?.close(); },
    block: (promise: Promise<void>) => { gate = promise; },
    setInputKeys: (...keys: string[]) => { inputKeys = new Set(keys); },
    external: () => { version++; },
    overlayWrite: (key: string) => { changedOverlays.push(key); },
    completion: () => { complete = Promise.withResolvers<void>(); return complete.promise; } };
}

const operation = fc.record({
  kind: fc.constantFrom("status", "pin", "parent", "archive", "seen", "reconnect"),
  id: fc.constantFrom("a", "b", "c", "d"), on: fc.boolean(),
});

async function compareSequence(ops: readonly { kind: string; id: string; on: boolean }[], durable = false) {
  const actualStore = new NavigationQueryStore();
  const expectedStore = new NavigationQueryStore();
  const f = fixture((event) => {
    actualStore.observeAttentionEvent(event);
    expectedStore.observeAttentionEvent(event);
  }, durable);
  try {
    await f.live.read();
    for (const { kind, id, on } of ops) {
      const provider = f.providers.get(id)!;
      const overlay = f.overlays.get(id) ?? {};
      f.overlays.set(id, overlay);
      if (kind === "reconnect") {
        provider.threadStatus = on ? "active" : "idle";
        f.emit({ method: "navigation/providerThreads/refreshed", params: { failedProviders: 0, backend: "codex" } });
        await settledOwner(f.live);
      } else if (kind === "archive") {
        if (on) f.archived.add(id);
        else f.archived.delete(id);
        f.emit(on ? { method: "thread/archived", params: { threadId: id } } : { method: "thread/unarchived", params: { threadId: id } });
      } else if (kind === "status") {
        provider.threadStatus = on ? "active" : "idle";
        f.emit({ method: "thread/status/changed", params: { threadId: id, status: { type: provider.threadStatus } } });
      } else if (kind === "pin") {
        overlay.pinnedRank = on ? "100" : undefined;
        f.emit(on ? { method: "thread/pin/added", params: { threadId: id, pinnedRank: "100" } }
          : { method: "thread/pin/removed", params: { threadId: id } });
      } else if (kind === "parent" && id !== "a") {
        overlay.parentThreadId = on ? "a" : undefined;
        f.emit(on ? { method: "thread/parent/set", params: { threadId: id, parentThreadId: "a" } }
          : { method: "thread/parent/cleared", params: { threadId: id } });
      } else {
        overlay.inbox = { inInbox: on };
        f.emit({ method: "navigation/thread/seen", params: { threadId: id } });
      }
      if (kind === "pin" || kind === "parent" || kind === "seen") f.persist(id);
      let index = await f.live.read();
      // Losing a directory's last member can require checkout discovery. The
      // reader may see the last observation before the owner settles.
      for (let attempt = 0; attempt < 8 && !f.live.isCurrent(index); attempt++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        index = await f.live.read();
      }
      expect(f.live.isCurrent(index)).toBe(true);
      const reference = createNavigationQuerySnapshot({ ...f.full(), observedAt: index.observedAt });
      for (const query of [
        { kind: "lens", lens: "inbox", roots: "pinned" }, { kind: "directory-index" },
      ] as const) {
        const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query };
        expect(projectNavigationQuery({ index, request })).toEqual(projectNavigationQuery({ index: reference, request }));
      }
      const comparePage = async (request: NavigationQueryRequest) => {
        const actual = await actualStore.readPage({ incremental: true, scopeKey: "test", request, loadIndex: async () => index });
        const expected = await expectedStore.readPage({ incremental: true, scopeKey: "test", request, loadIndex: async () => reference });
        expect([actual.entries, actual.countsRevision, actual.counts, Boolean(actual.nextCursor)])
          .toEqual([expected.entries, expected.countsRevision, expected.counts, Boolean(expected.nextCursor)]);
      };
      await comparePage({ protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox", roots: "unpinned" }, pageSize: 1 });
      for (const promote of [true, false]) {
        const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "attention" },
          attentionView: { id: String(promote), promoteOnTurnEnd: promote }, pageSize: 2 };
        await comparePage(request);
      }
    }
  } finally { f.close(); }
}

it("agrees with full projection after status, pin, archive, parent, seen and reconnect events", async () => {
  await fc.assert(fc.asyncProperty(fc.array(operation, { minLength: 5, maxLength: 18 }), (ops) => compareSequence(ops)),
    { numRuns: 5 });
});

it("serves the last directory until archiving its final member is settled", async () => {
  const f = fixture();
  for (const id of ["b", "c", "d"]) f.archived.add(id);
  try {
    const before = await f.live.read();
    const done = f.completion();
    f.archived.add("a");
    f.emit({ method: "thread/archived", params: { threadId: "a" } });
    expect(await f.live.read()).toBe(before);
    expect(before.directories).toHaveLength(1);
    await done;
    expect((await f.live.read()).directories).toEqual(f.full().directories);
    expect(f.notified).toHaveBeenCalledTimes(1);
  } finally { f.close(); }
});

it("publishes one sparse Attention delta when status edits arrive during row projection", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const work = vi.fn();
  const liveStore = new NavigationQueryStore({ onAttentionWork: work });
  const fullStore = new NavigationQueryStore();
  let paused = false;
  const f = fixture((event) => {
    liveStore.observeAttentionEvent(event);
    fullStore.observeAttentionEvent(event);
  }, false, undefined, () => {
    if (paused) return;
    paused = true;
    started.resolve();
    return finish.promise;
  });
  const requests: NavigationQueryRequest[] = [true, false].map((promoteOnTurnEnd) => ({
    protocol: 2, consumer: "main-sidebar", pageSize: 1,
    attentionView: { id: String(promoteOnTurnEnd), promoteOnTurnEnd },
    query: { kind: "lens", lens: "attention", attention: "active" },
  }));
  const read = (store: NavigationQueryStore, index: Awaited<ReturnType<typeof f.live.read>>, request: NavigationQueryRequest) =>
    store.readPage({ incremental: store === liveStore, scopeKey: "viewer", request, loadIndex: async () => index });
  const setStatus = (threadId: string, type: "active" | "idle") => {
    f.providers.get(threadId)!.threadStatus = type;
    f.emit({ method: "thread/status/changed", params: { threadId, status: { type } } });
  };
  try {
    f.providers.get("c")!.threadStatus = "active";
    f.providers.get("d")!.threadStatus = "active";
    const initial = await f.live.read();
    for (const request of requests) {
      expect((await read(liveStore, initial, request)).nextCursor).toBeDefined();
      await read(fullStore, initial, request);
    }
    work.mockClear();
    const slice = Array.prototype.slice;
    let copies = 0;
    using measured = vi.spyOn(Array.prototype, "slice").mockImplementation(function (this: unknown[], start, end) {
      if (start === undefined && end === undefined && Object.isFrozen(this) && this.length === initial.threads.length
        && this.every((row) => initial.threads.some(({ id }) => id === (row as NavigationThreadSummary | undefined)?.id))) copies++;
      return slice.call(this, start, end);
    });
    setStatus("a", "active");
    const published = f.live.read();
    await started.promise;
    setStatus("b", "active");
    finish.resolve();
    const current = await published;
    measured.mockRestore();
    const full = { ...f.full(), observedAt: current.observedAt };
    for (const request of requests) {
      const actual = await read(liveStore, current, request);
      const expected = await read(fullStore, full, request);
      expect([actual.entries, actual.counts]).toEqual([expected.entries, expected.counts]);
    }
    expect({ copies, visits: work.mock.calls }).toEqual({ copies: 1,
      visits: [["rank", 2], ["membership", 2], ["rank", 2], ["membership", 2]] });
  } finally { finish.resolve(); f.close(); }
});

it("advances the observation when input request membership changes and returns during one drain", async () => {
  const passes = Array.from({ length: 2 }, () => ({
    entered: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>(),
  }));
  let pass = 0;
  const f = fixture(undefined, false, undefined, () => {
    const gate = passes[pass++];
    gate?.entered.resolve();
    return gate?.finish.promise;
  });
  try {
    const initial = await f.live.read();
    f.setInputKeys("codex:a");
    f.emit({ method: "thread/status/changed", params: { threadId: "a", status: { type: "idle" } } });
    const published = f.live.read();
    await passes[0]!.entered.promise;
    f.emit({ method: "thread/status/changed", params: { threadId: "b", status: { type: "idle" } } });
    passes[0]!.finish.resolve();
    await passes[1]!.entered.promise;
    f.setInputKeys();
    passes[1]!.finish.resolve();
    const current = await published;
    expect(current.threads).toBe(initial.threads);
    expect(current.inputRequestThreadKeys?.size ?? 0).toBe(0);
    expect(current.observedAt).toBeGreaterThan(initial.observedAt!);
  } finally {
    for (const pass of passes) pass.finish.resolve();
    f.close();
  }
});

it("matches the full SQLite join after a pinned child disappears and returns across reconnect", async () => {
  await compareSequence(["pin", "parent", "status", "seen", "archive", "reconnect", "archive"].map((kind, i) =>
    ({ kind, id: "b", on: i !== 6 })), true);
});

it("does not publish another sidebar invalidation after a delayed replay leaves its snapshot unchanged", async () => {
  let reply = Promise.withResolvers<void>();
  const f = fixture(undefined, true, async () => {
    await reply.promise;
    return f.providers.get("a");
  });
  const store = new NavigationQueryStore();
  const read = vi.fn((request: NavigationQueryRequest) => store.readPage({
    scopeKey: "sidebar", request, incremental: true, loadIndex: () => f.live.read(),
  }));
  const window = new NavigationWindowQueries({ getNavigationQueryPage: read });
  let replacement: Promise<void> | undefined;
  f.notified.mockImplementation(() => {
    window.invalidate(undefined, undefined, { backend: "codex", notification: {
      method: "navigation/invalidated", params: { sourceMethod: NAVIGATION_LIVE_INDEX_RECONCILED_METHOD },
    } });
    replacement = window.refresh(undefined, undefined, true);
  });
  try {
    const initial = await f.live.read();
    window.setDemand(new Map(["a", "b"].map((id) => [id, { protocol: 2, consumer: "main-sidebar",
      query: { kind: "children", parent: { backend: "codex", threadId: id } },
    }])));
    await window.refresh();
    read.mockClear();
    f.emit({ method: "thread/started", params: { threadId: "a" } });
    expect(await f.live.read()).toBe(initial);
    reply.resolve();
    const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
    await settled();
    await replacement;
    expect(f.live.isCurrent(initial)).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(f.notified).not.toHaveBeenCalled();

    f.providers.get("a")!.title = "New title";
    reply = Promise.withResolvers<void>();
    f.emit({ method: "thread/started", params: { threadId: "a" } });
    expect(await f.live.read()).toBe(initial);
    reply.resolve();
    await settled();
    await replacement;
    expect(f.notified).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(2);
    expect((await f.live.read()).threads.find(({ id }) => id === "a")?.title).toBe("New title");
  } finally { reply.resolve(); window.dispose(); f.close(); }
});

it("recovers a known resume missing from a degraded Codex index by point read", async () => {
  const refresh = vi.fn(async (_backend: string, id: string) => f.providers.get(id));
  const f = fixture(undefined, false, refresh, undefined, true);
  try {
    expect((await f.live.read()).threads.map(({ id }) => id)).not.toContain("b");
    f.emit({ method: "thread/started", params: { threadId: "b", navigationChanged: false } });
    await f.live.read();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const next = await f.live.read();
    expect(next.threads.find(({ id }) => id === "b")).toMatchObject({ title: f.providers.get("b")!.title });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(f.lists).toEqual(["codex"]);
  } finally { f.close(); }
});

it.each([false, true])("publishes only changed summary rows after known child resumes (delayed: %s)", async (delayed) => {
  const release = Promise.withResolvers<void>();
  const checked = vi.fn(async (_backend: string, id: string) => {
    if (delayed) await release.promise;
    return f.providers.get(id);
  });
  const f = fixture(undefined, false, checked);
  try {
    f.overlays.set("b", { parentThreadId: "a", parentThreadBackend: "codex" });
    f.overlays.set("c", { parentThreadId: "a", parentThreadBackend: "codex" });
    f.overlays.set("a", { pinnedRank: "1024", subthreadOrder: ["c", "b"] });
    const initial = await f.live.read();
    const children = (index: typeof initial) => projectNavigationQuery({ index, request: {
      protocol: 2, consumer: "main-sidebar", query: { kind: "children", directoryKey: initial.directories[0]!.key,
        parent: { backend: "codex", threadId: "a" } },
    } }).entries.map(({ row }) => row.id);
    expect(children(initial)).toEqual(["c", "b"]);
    f.providers.get("b")!.title = "Renamed while unloaded";
    for (const threadId of ["b", "c"]) f.emit({ method: "thread/started", params: { threadId, navigationChanged: false } });
    const reading = f.live.read();
    if (delayed) expect(children(await reading)).toEqual(["c", "b"]);
    release.resolve();
    await reading;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const next = await f.live.read();
    expect(children(next)).toEqual(["c", "b"]);
    expect(next.threads.find(({ id }) => id === "b")!.title).toBe("Renamed while unloaded");
    expect(f.notified.mock.calls).toEqual([[{ backend: "codex", threadId: "b" }]]);
    expect(f.lists).toEqual(["all"]);
    expect(checked).toHaveBeenCalledTimes(2);
  } finally { release.resolve(); f.close(); }
});

it.each(["provider rejection", "scope closure"] as const)("releases the raw cold seed on %s before joining again", async (outcome) => {
  const rows: NavigationThreadSummary[] = [{ id: "saved", source: "codex", title: "Saved", titleSource: "explicit",
    linkedDirectories: [], inbox: { inInbox: false } }];
  const listingStarted = Promise.withResolvers<void>();
  const listing = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<unknown>();
  const published = Promise.withResolvers<void>();
  const error = new Error("Provider listing rejected");
  let seedRetained = false;
  const join = vi.fn<ConstructorParameters<typeof LiveNavigationIndex>[0]["join"]>(async (_rows, coverage, mode, seedCurrent) => {
    seedRetained = mode === "saved" && seedCurrent?.() === true;
    return { threads: rows, directories: [], coverage };
  });
  const source: ConstructorParameters<typeof LiveNavigationIndex>[0] & { releaseSeedJoin(): void } = {
    backend: "all", version: () => "0", changedKeys: () => undefined,
    list: async (_scope, saved) => {
      if (saved) return { rows, coverage: { state: "checking" }, verifyAfterSeed: true };
      listingStarted.resolve();
      await listing.promise;
      return { rows, coverage: { state: "complete" } };
    },
    join, releaseSeedJoin: () => { seedRetained = false; },
    cached: () => rows[0], sqlite: async () => rows, projectRows: async () => rows,
    directories: async () => ({ directories: [] }), inputKeys: () => new Set(),
    failed: failed.resolve, notify: () => published.resolve(),
  };
  const live = new LiveNavigationIndex(source);
  try {
    const first = await live.read();
    expect(first.coverage?.state).toBe("checking");
    expect(first.threads.map(({ id }) => id)).toEqual(["saved"]);
    expect(seedRetained).toBe(true);
    if (outcome === "scope closure") {
      live.close();
    } else {
      await listingStarted.promise;
      expect(await live.read()).toBe(first);
      listing.reject(error);
      expect(await failed.promise).toBe(error);
    }
    // Neither exit reaches the verified join that normally consumes the seed.
    expect(join).toHaveBeenCalledTimes(1);
    expect(seedRetained).toBe(false);
    if (outcome === "provider rejection") {
      source.list = async () => ({ rows, coverage: { state: "complete" } });
      expect(await live.read()).toBe(first);
      await published.promise;
      expect((await live.read()).coverage?.state).toBe("complete");
    }
  } finally {
    listing.resolve();
    live.close();
  }
});

it("keeps the last page during a SQLite gap and applies a newer event over a delayed source listing", async () => {
  const f = fixture();
  const old = await f.live.read();
  const gate = Promise.withResolvers<void>();
  const complete = f.completion();
  try {
    f.block(gate.promise);
    f.providers.get("b")!.title = "external rename";
    f.external();
    expect(await f.live.read()).toBe(old);
    await new Promise<void>((resolve) => setImmediate(resolve));
    f.emit({ method: "thread/name/updated", params: { threadId: "a", threadName: "newer" } });
    expect(await f.live.read()).toBe(old);
    gate.resolve();
    await complete;
    const next = await f.live.read();
    expect(next.threads.map((row) => row.title)).toEqual(["newer", "external rename", "c", "d"]);
    expect(old.threads.map((row) => row.title)).toEqual(["a", "b", "c", "d"]);
  } finally { gate.resolve(); f.close(); }
});

it("discovers a Codex identity absent from a shared-profile reader's SQLite seed", async () => {
  const f = fixture();
  try {
    const old = await f.live.read();
    const done = f.completion();
    f.providers.set("other", { ...f.providers.get("a")!, id: "other" });
    f.external();
    expect(await f.live.read()).toBe(old);
    await done;
    expect((await f.live.read()).threads.map((row) => row.id)).toContain("other");
    expect(f.lists).toEqual(["all", "codex"]);
  } finally { f.close(); }
});

it("applies the acknowledged Claude mode and rewind watermark over older cached provider metadata", async () => {
  const f = fixture();
  try {
    const row = f.providers.get("a")!;
    Object.assign(row, { source: "claude", executionMode: "default", updatedAt: 9 });
    await f.live.read();
    f.live.event({ backend: "claude", notification: { method: "thread/executionMode/updated", params: { threadId: "a", executionMode: "full-access" } } });
    f.live.event({ backend: "claude", notification: { method: "thread/rewound", params: { threadId: "a", updatedAt: 7 } } });
    expect((await f.live.read()).threads.find((r) => r.id === "a")).toMatchObject({ executionMode: "full-access", updatedAt: 7 });
    f.live.event({ backend: "claude", notification: { method: "navigation/thread/seen", params: { threadId: "a" } } });
    expect((await f.live.read()).threads.find((r) => r.id === "a")?.updatedAt).toBe(7);
    expect(f.lists).toEqual(["all"]);
  } finally { f.close(); }
});

it("rehashes only the edited Inbox row while an older cursor still sees its original contents", async () => {
  const f = fixture();
  const store = new NavigationQueryStore();
  const request = { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" }, pageSize: 1 } as const;
  const read = (cursor?: string) => store.readPage({ scopeKey: "window", incremental: true,
    request: { ...request, cursor }, loadIndex: () => f.live.read() });
  try {
    const first = await read();
    const old = await read(first.nextCursor);
    const id = old.entries[0]!.row.id;
    f.overlays.set(id, { inbox: { inInbox: true } });
    f.emit({ method: "navigation/thread/seen", params: { threadId: id } });
    await f.live.read();
    const measured = vi.spyOn(JSON, "stringify");
    let page: NavigationQueryPage;
    let rowHashes: number;
    let entrySerializations: number;
    try {
      page = await read();
      entrySerializations = measured.mock.calls.filter(([value]) => value?.row?.rowRevision && value.orderKey !== undefined).length;
      rowHashes = measured.mock.calls.filter(([value]) => value?.ref && value.ordinaryChildCount !== undefined && !value.rowRevision).length;
    } finally { measured.mockRestore(); }
    expect(rowHashes).toBe(1);
    // Hash the changed off-page leaf and size the single visible wire entry.
    expect(entrySerializations).toBe(2);
    expect(page.countsRevision).not.toBe(first.countsRevision);
    expect((await read(first.nextCursor)).entries).toEqual(old.entries);
    expect((await read(page.nextCursor)).entries[0]?.row.inbox.inInbox).toBe(true);
    page.entries[0]!.row.title = "viewer edit";
    expect((await read()).entries[0]?.row.title).toBe(first.entries[0]!.row.title);
    const ack = (revision: string) => store.readPage({ incremental: true, scopeKey: "window",
      request: { ...request, completeBaselineRevision: revision }, loadIndex: () => f.live.read() });
    expect((await ack(first.countsRevision)).unchanged).toBeUndefined();
    expect((await ack(page.countsRevision)).unchanged).toBe(true);
  } finally { f.close(); }
});

it("transmits one changed entry and recovers with a full page when the window loses its baseline", async () => {
  const f = fixture();
  const store = new NavigationQueryStore();
  const wire = new NavigationWindowPageDeltas();
  const read = () => store.readPage({ scopeKey: "test", request: { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" } },
    loadIndex: () => f.live.read() });
  try {
    const first = wire.encode("window", "", await read());
    const base = first.windowPagePatch!.token;
    const previous = expandWindowNavigationPage(first)!;
    f.live.refreshRows(["codex:a"], true);
    f.emit({ method: "thread/name/updated", params: { threadId: "a", threadName: "changed" } });
    const full = await read();
    const delta = wire.encode("window", base, full);
    expect(delta.entries.map((entry) => entry.row.title)).toEqual(["changed"]);
    expect(expandWindowNavigationPage(delta, previous, base)).toEqual(full);
    expect(expandWindowNavigationPage(delta, previous, "wrong")).toBeUndefined();
    const moved = { ...full, entries: [...full.entries].reverse().map((entry, i) => ({ ...entry, orderKey: String(i) })) };
    const reorder = wire.encode("window", delta.windowPagePatch!.token, moved);
    expect(reorder.entries).toHaveLength(0);
    expect(expandWindowNavigationPage(reorder, full, delta.windowPagePatch!.token)).toEqual(moved);
    expect(wire.encode("window", "", full).entries).toEqual(full.entries);

    const remote = { ...full, remoteOwner: { instanceId: "peer", instanceLabel: "Peer" } };
    const mounted = expandNavigationRemoteOwner(wire.encode("peer-window", "", remote));
    const remoteBase = mounted.windowPagePatch!.token;
    const peerUpdate = { ...remote, entries: moved.entries };
    const patch = expandNavigationRemoteOwner(wire.encode("peer-window", remoteBase, peerUpdate));
    expect(patch.entries).toHaveLength(0);
    expect(navigationQueryPageBudgetBytes(patch)).toBe(navigationQueryPageBudgetBytes(peerUpdate));
    expect(expandWindowNavigationPage(patch, mounted, remoteBase)).toEqual(expandNavigationRemoteOwner(peerUpdate));
    const renamed = wire.encode("peer-window", patch.windowPagePatch!.token,
      { ...remote, remoteOwner: { ...remote.remoteOwner, instanceLabel: "Renamed" } });
    expect(renamed.entries).toHaveLength(4);

  } finally { f.close(); }
});

it("keeps a viewer's mounted rows during a peer gap without listing its local owner", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  const source = {};
  let label = "before";
  try {
    const owner = await f.live.read();
    const prepare = async () => {
      const captured = label;
      if (captured !== "before") await gate.promise;
      return (local: typeof owner) => ({ ...local, localInstanceId: captured });
    };
    const first = await f.live.viewer(owner, { source, prepare }, "1");
    label = "after";
    const done = f.completion();
    f.emit({ method: "federation/eventStream/changed", params: { instanceId: "peer", epoch: "second" } });
    expect(await f.live.viewer(owner, { source, prepare }, "1")).toBe(first);
    gate.resolve();
    await done;
    expect((await f.live.viewer(owner, { source, prepare }, "1")).localInstanceId).toBe("after");
    expect(f.lists).toEqual(["all"]);
  } finally { gate.resolve(); f.close(); }
});

it("admits an owner-committed creation even when the provider has not announced the new identity", async () => {
  const f = fixture();
  try {
    await f.live.read();
    f.providers.set("new", { ...f.providers.get("a")!, id: "new", title: "Pending creation" });
    f.emit({ method: "navigation/threadDirectories/updated", params: { reason: "thread-created", threadIds: ["new"] } });
    expect((await f.live.read()).threads.map((row) => row.id)).toContain("new");
    expect(f.lists).toEqual(["all"]);
  } finally { f.close(); }
});

it("publishes a terminal provider watermark and title without blocking the mounted page or losing a later rename", async () => {
  const gate = Promise.withResolvers<AppServerThreadSummary>();
  const reads: string[] = [];
  const f = fixture(undefined, false, (_backend, id) => { reads.push(id); return gate.promise; });
  try {
    const before = await f.live.read();
    const done = f.completion();
    f.emit({ method: "turn/completed", params: { threadId: "a", turn: { id: "finished", status: "completed" } } } as AgentEvent["notification"]);
    expect(await f.live.read()).toBe(before);
    f.emit({ method: "thread/name/updated", params: { threadId: "a", threadName: "Renamed during read" } });
    gate.resolve({ ...f.providers.get("a")!, title: "Provider title", updatedAt: 4 });
    await done;
    const after = await f.live.read();
    expect(after.threads.find((row) => row.id === "a")).toMatchObject({ title: "Renamed during read", updatedAt: 4 });
    expect(reads).toEqual(["a"]);
    expect(f.lists).toEqual(["all"]);
  } finally { gate.resolve(f.providers.get("a")!); f.close(); }
});

it("serves the last observation while directory discovery is blocked", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  try {
    const old = await f.live.read();
    f.block(gate.promise);
    f.providers.get("a")!.linkedDirectories = [{ id: "new", kind: "local", path: "/new", label: "new" }];
    const done = f.completion();
    f.emit({ method: "navigation/threadDirectories/updated", params: { reason: "selected-thread", threadIds: ["a"] } });
    expect(await f.live.read()).toBe(old);
    gate.resolve();
    await done;
    const index = await f.live.read();
    expect(index.directories).toEqual(f.full().directories);
    expect(index.threads[0]!.linkedDirectories[0]?.path).toBe("/new");
  } finally { gate.resolve(); f.close(); }
});

it("starts and archives in a known directory without reprojecting the inventory", async () => {
  const f = fixture();
  const seed = f.providers.get("a")!;
  f.providers.set("elsewhere", { ...seed, id: "elsewhere",
    linkedDirectories: [{ id: "other", kind: "local", path: "/other", label: "Other" }] });
  try {
    const initial = await f.live.read();
    const thread = { ...seed, id: "new", updatedAt: 4, createdAt: 3 };
    f.overlays.set(thread.id, { inbox: { inInbox: true } });
    f.providers.set(thread.id, thread);
    f.emit({ method: "thread/started", params: { thread } });
    const started = await f.live.read();
    expect(started.directories).toEqual(f.full().directories);
    expect(started.directories[0]).toBe(initial.directories[0]);
    f.archived.add(thread.id);
    f.emit({ method: "thread/archived", params: { threadId: thread.id } });
    const archived = await f.live.read();
    expect(archived.directories).toEqual(f.full().directories);
    expect(archived.directories[0]).toBe(initial.directories[0]);
    expect(initial.directories[1]!.latestUpdatedAt).toBe(2);
    expect(started.directories[1]!.latestUpdatedAt).toBe(4);
    expect(f.directoryPass).not.toHaveBeenCalled();
  } finally { f.close(); }
});

it("refreshes warmed directory trays when a child starts and archives", async () => {
  const f = fixture();
  const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar",
    query: { kind: "children", parent: { backend: "codex", threadId: "a" }, directoryKey: "directory:/project" } };
  const children = (index: Awaited<ReturnType<LiveNavigationIndex["read"]>>) =>
    projectNavigationQuery({ index, request }).entries.map(({ row }) => row.id);
  try {
    const before = await f.live.read();
    expect(children(before)).toEqual([]);
    const thread = { ...f.providers.get("a")!, id: "child" };
    f.providers.set(thread.id, thread);
    f.overlays.set(thread.id, { parentThreadId: "a", parentThreadBackend: "codex" });
    f.emit({ method: "thread/started", params: { threadId: thread.id } });
    const started = await f.live.read();
    expect(children(started)).toEqual(["child"]);
    f.archived.add(thread.id);
    f.emit({ method: "thread/archived", params: { threadId: thread.id } });
    expect(children(await f.live.read())).toEqual([]);
    expect(children(before)).toEqual([]);
    expect(children(started)).toEqual(["child"]);
    expect(f.directoryPass).not.toHaveBeenCalled();
  } finally { f.close(); }
});

it("reorders locale-equivalent directory labels after archiving the first member", async () => {
  const f = fixture();
  const labels = ["Caf\u00e9", "Cafe\u0301"];
  for (const id of ["a", "b", "c"]) {
    const alternate = id === "b";
    const path = alternate ? "/alternate" : "/primary";
    f.providers.get(id)!.linkedDirectories = [{ id: path, path, kind: "local", label: labels[Number(alternate)]! }];
  }
  f.archived.add("d");
  try {
    const before = await f.live.read();
    expect(before.directories.map((directory) => directory.path)).toEqual(["/primary", "/alternate"]);
    f.archived.add("a");
    f.emit({ method: "thread/archived", params: { threadId: "a" } });
    const settled = await settledOwner(f.live);
    expect(settled.directories.map((directory) => directory.path)).toEqual(["/alternate", "/primary"]);
    expect(settled.directories).toEqual(f.full().directories);
  } finally { f.close(); }
});

it.each(["start", "archive"] as const)("rebuilds when %s crosses a registered directory's geometry boundary", async (operation) => {
  const f = fixture();
  for (const id of ["b", "c", "d"]) f.archived.add(id);
  // A saved launchpad can retain the old path spelling under a canonical key.
  f.launchpads["directory:/project"] = {
    directoryKey: "directory:/project", directoryLabel: "Project", directoryKind: "directory",
    directoryPath: "/project/", registeredAt: 1, createdAt: 1, updatedAt: 1, backend: "codex",
    executionMode: "default", workMode: "local", prompt: "",
  };
  const starting = operation === "start";
  if (starting) f.archived.add("a");
  try {
    const before = await f.live.read();
    expect(before.directories[0]?.path).toBe(starting ? "/project/" : "/project");
    if (starting) f.archived.delete("a");
    else f.archived.add("a");
    const params = { threadId: "a" };
    f.emit(starting ? { method: "thread/started", params } : { method: "thread/archived", params });
    const after = await settledOwner(f.live);
    expect(after.directories).toEqual(f.full().directories);
    expect(after.directories[0]?.path).toBe(starting ? "/project" : "/project/");
  } finally { f.close(); }
});

it.each(["external insert", "keyed overlay write"] as const)(
  "publishes only the current directories when a store change overtakes reconciliation (%s)", async (change) => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  try {
    const before = await f.live.read();
    f.block(gate.promise);
    const newcomer = { ...f.providers.get("a")!, id: "new", linkedDirectories: [{ id: "new", kind: "local" as const, path: "/new", label: "New" }] };
    f.providers.set(newcomer.id, newcomer);
    const published = f.completion();
    f.emit({ method: "thread/started", params: { thread: newcomer } });
    expect(await f.live.read()).toBe(before);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Directory discovery has captured its inputs. No local reader or event
    // delivers this new store revision before the first publication.
    if (change === "external insert") {
      f.providers.set("external", { ...f.providers.get("a")!, id: "external" });
      f.external();
    } else {
      f.overlays.set("b", { inbox: { inInbox: true } });
      f.overlayWrite("codex:b");
    }
    gate.resolve();
    await published;
    expect((await f.live.read()).directories).toEqual(f.full().directories);
    await settledOwner(f.live);
    expect(f.notified).toHaveBeenCalledTimes(1);
  } finally { gate.resolve(); f.close(); }
});

async function settledOwner(live: LiveNavigationIndex) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const index = await live.read();
    if (live.isCurrent(index)) return index;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("Navigation owner did not settle");
}

it("matches the full owner when lifecycle notices overtake a suspended row projection", async () => {
  const operation = fc.record({
    kind: fc.constantFrom("start", "archive", "rewind"), slot: fc.integer({ min: 0, max: 3 }),
    time: fc.integer({ min: 0, max: 8 }), alternate: fc.boolean(), redeliver: fc.boolean(),
  });
  await fc.assert(fc.asyncProperty(fc.array(operation, { minLength: 5, maxLength: 20 }), async (operations) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let paused = false;
    const f = fixture(undefined, false, undefined, () => {
      if (paused) return undefined;
      paused = true;
      entered.resolve();
      return release.promise;
    });
    const rewind = (row: AppServerThreadSummary, time: number) => {
      row.updatedAt = time;
      f.emit({ method: "thread/rewound", params: { threadId: row.id, updatedAt: time } });
    };
    try {
      const before = await f.live.read();
      const seed = f.providers.get("a")!;
      rewind(seed, 9);
      const read = f.live.read();
      await entered.promise;
      for (const { kind, slot, time, alternate, redeliver } of operations) {
        const id = `queued-${slot}`;
        const row = f.providers.get(id);
        let notice: AgentEvent["notification"];
        if (kind === "start" && !row) {
          const path = alternate ? "/new" : "/project";
          const thread = { ...seed, id, createdAt: slot, updatedAt: time,
            linkedDirectories: [{ id: path, path, kind: "local" as const, label: alternate ? "New" : "Project" }] };
          f.providers.set(id, thread);
          notice = { method: "thread/started", params: { threadId: id } };
        } else if (kind === "archive" && row) {
          f.archived.add(id);
          notice = { method: "thread/archived", params: { threadId: id } };
        } else if (kind === "rewind") {
          if (row && !f.archived.has(id)) rewind(row, time);
          else rewind(seed, time);
          continue;
        } else continue;
        f.emit(notice);
        if (redeliver) f.emit(notice);
      }
      release.resolve();
      await read;
      const after = await settledOwner(f.live);
      const full = f.full();
      const activity = (threads: NavigationThreadSummary[]) =>
        threads.map(({ id, updatedAt }) => ({ id, updatedAt })).sort((left, right) => left.id.localeCompare(right.id));
      expect({ directories: after.directories, activity: activity(after.threads) })
        .toEqual({ directories: full.directories, activity: activity(full.threads) });
      expect(before.threads[0]!.updatedAt).toBe(2);
    } finally { release.resolve(); f.close(); }
  }), { numRuns: 5 });
});

it("matches full directories through repeated starts and archives with secondary links and changing activity", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.record({
    slot: fc.integer({ min: 0, max: 2 }), archive: fc.boolean(),
    updatedAt: fc.integer({ min: 0, max: 5 }), unread: fc.boolean(), child: fc.boolean(),
  }), { minLength: 5, maxLength: 16 }), async (ops) => {
    const f = fixture();
    const seed = f.providers.get("a")!;
    const secondary = { id: "secondary", kind: "local" as const, path: "/secondary", label: "Secondary" };
    const requests: NavigationQueryRequest[] = [
      { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "attention", attention: "active" } },
      { protocol: 2, consumer: "main-sidebar", query: { kind: "exact", identities: [{ backend: "codex", threadId: "a" }] } },
    ];
    f.providers.set("elsewhere", { ...seed, id: "elsewhere", linkedDirectories: [secondary] });
    try {
      const first = await f.live.read();
      for (const op of ops) {
        const id = "new-" + op.slot;
        if (op.archive) {
          f.providers.delete(id);
          f.emit({ method: "thread/archived", params: { threadId: id } });
        } else {
          if (f.providers.has(id)) continue;
          const thread = { ...seed, id, createdAt: op.slot, updatedAt: op.updatedAt, threadStatus: "active" as const,
            linkedDirectories: [...seed.linkedDirectories, secondary] };
          f.providers.set(id, thread);
          f.overlays.set(id, { inbox: { inInbox: op.unread },
            ...(op.child && { parentThreadId: seed.id, parentThreadBackend: seed.source }) });
          f.emit({ method: "thread/started", params: { thread } });
        }
        const actual = await f.live.read();
        const expected = f.full();
        expect(actual.directories).toEqual(expected.directories);
        expect(actual.directories[1]).toBe(first.directories[1]);
        for (const request of requests) {
          expect(projectNavigationQuery({ index: actual, request })).toEqual(projectNavigationQuery({ index: expected, request }));
        }
      }
      expect(f.directoryPass).not.toHaveBeenCalled();
    } finally { f.close(); }
  }), { numRuns: 5 });
});

it("publishes once after missing checkout evidence and interleaved archive settle", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  try {
    const old = await f.live.read();
    const thread = { ...f.providers.get("a")!, id: "new-checkout", projectKey: "/new-checkout" };
    const done = f.completion();
    f.block(gate.promise);
    f.providers.set(thread.id, thread);
    f.emit({ method: "thread/started", params: { thread } });
    expect(await f.live.read()).toBe(old);
    expect(f.notified).not.toHaveBeenCalled();
    f.archived.add("b");
    f.emit({ method: "thread/archived", params: { threadId: "b" } });
    expect(await f.live.read()).toBe(old);
    gate.resolve();
    await done;
    const fresh = await f.live.read();
    expect(fresh.directories).toEqual(f.full().directories);
    expect(fresh.threads.map((row) => row.id)).toEqual(["a", "c", "d", thread.id]);
    expect(f.notified).toHaveBeenCalledTimes(1);
    expect(f.join.mock.calls.map(([, , mode]) => mode)).toEqual(["saved", "refresh"]);
    expect(f.directoryPass).not.toHaveBeenCalled();
  } finally { gate.resolve(); f.close(); }
});

it("applies a single-row IPC patch to the mounted renderer page", async () => {
  const f = fixture();
  const store = new NavigationQueryStore();
  const wire = new NavigationWindowPageDeltas();
  const replies: NavigationQueryPage[] = [];
  const window = new NavigationWindowQueries({ getNavigationQueryPage: async (request, consumer) => {
    const { windowPageBase, ...ownerRequest } = request;
    const page = await store.readPage({ scopeKey: "owner", request: ownerRequest, loadIndex: () => f.live.read() });
    const reply = wire.encode(consumer!, windowPageBase ?? "", page);
    replies.push(reply);
    return reply;
  } });
  try {
    window.setDemand(new Map([["lens", { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" } }]]));
    await window.refresh();
    f.emit({ method: "thread/name/updated", params: { threadId: "b", threadName: "renamed" } });
    window.invalidate("lens");
    await window.refresh("lens", undefined, true);
    expect(replies.map((page) => page.entries.length)).toEqual([4, 1]);
    const mounted = window.getSnapshot().resources.get("lens")!.state.page!;
    expect(mounted.entries).toHaveLength(4);
    expect(mounted.entries.find((entry) => entry.row.id === "b")?.row.title).toBe("renamed");
  } finally { window.dispose(); f.close(); }
});

type TurnStartScenario = {
  depth: number;
  hasChildren?: boolean;
  pin: "none" | "pinned" | "kept" | "tied";
  pinsOnTop: boolean;
  resume: "none" | "same-summary" | "partial-summary";
  delivery: "status-first" | "turn-first" | "coalesced";
  activity?: boolean;
};

async function replayTurnStart({ depth, hasChildren, pin, pinsOnTop, resume, delivery, activity }: TurnStartScenario) {
  const store = new NavigationQueryStore();
  let pointSummary: AppServerThreadSummary | undefined;
  const f = fixture((event) => store.observeAttentionEvent(event), false, async () => pointSummary);
  const wire = new NavigationWindowPageDeltas();
  const window = new NavigationWindowQueries({ getNavigationQueryPage: async (request, consumer) => {
    const { windowPageBase, ...ownerRequest } = request;
    const page = await store.readPage({ incremental: true, scopeKey: "viewer", request: ownerRequest, loadIndex: () => f.live.read() });
    return wire.encode(consumer!, windowPageBase ?? "", page);
  } });
  try {
    const root = f.providers.get("a")!;
    root.projectKey = "/project";
    root.createdAt = 1;
    const pinRank = pin === "kept" ? buildTierPinRanks(["a"], true).a
      : pin === "tied" ? "2048" : pin === "pinned" ? "1024" : undefined;
    f.overlays.set("a", { pinnedRank: pinRank, inbox: { inInbox: true } });
    f.overlays.set("b", { pinnedRank: "2048", inbox: { inInbox: true } });
    f.providers.get("b")!.threadStatus = "active";
    f.providers.get("b")!.updatedAt = 4;
    const chain = [root];
    for (let level = 1; level <= depth + Number(hasChildren ?? false); level++) {
      const parent = chain[level - 1]!;
      const child = { ...root, id: `child-${level}`, createdAt: level + 1 };
      const sibling = { ...child, id: `sibling-${level}`, createdAt: level + 2 };
      for (const row of [child, sibling]) {
        f.providers.set(row.id, row);
        f.overlays.set(row.id, { parentThreadId: parent.id, parentThreadBackend: "codex", inbox: { inInbox: false } });
      }
      f.overlays.set(parent.id, { ...f.overlays.get(parent.id), subthreadOrder: [sibling.id, child.id] });
      chain.push(child);
    }
    const thread = chain[depth]!;
    const threadId = thread.id;
    const directoryKey = (await f.live.read()).directories.find(({ path }) => path === "/project")!.key;
    const ref = (threadId: string) => ({ backend: "codex" as const, threadId });
    const queries = new Map<string, NavigationQueryRequest["query"]>([
      ["project pins", { kind: "directory", directoryKey, roots: "pinned" }],
      ["project unpinned", { kind: "directory", directoryKey, roots: "unpinned" }],
      ["Updated", { kind: "lens", lens: "inbox", ...(pinsOnTop ? { roots: "unpinned" } : {}) }],
      ["Created", { kind: "lens", lens: "recents", ...(pinsOnTop ? { roots: "unpinned" } : {}) }],
      ["Attention", { kind: "lens", lens: "attention" }],
      ["Attention running", { kind: "lens", lens: "attention", attention: "active" }],
      ["Attention review", { kind: "lens", lens: "attention", attention: "review" }],
      ["Drafts", { kind: "exact", identities: [ref(threadId), ref("c")], includeAncestry: true }],
    ]);
    if (pinsOnTop) {
      queries.set("Updated pins", { kind: "lens", lens: "inbox", roots: "pinned" });
      queries.set("Created pins", { kind: "lens", lens: "recents", roots: "pinned" });
    }
    for (const parent of chain.slice(0, -1)) {
      queries.set(`project tray ${parent.id}`, { kind: "children", directoryKey, parent: ref(parent.id) });
      queries.set(`tray ${parent.id}`, { kind: "children", parent: ref(parent.id) });
    }
    window.setDemand(new Map([...queries].map(([id, query]) => [id, { protocol: 2, consumer: "main-sidebar", inventory: "viewer",
      attentionView: { id: "turn-start", promoteOnTurnEnd: true }, pageSize: 100, query }])));
    await window.refresh();
    const placements = () => Object.fromEntries([...window.getSnapshot().resources].map(([id, { state }]) =>
      [id, state.page?.entries.map(({ row, placement }) => [row.id, placement])]));
    const before = placements();
    const stable = (observed: typeof before) => Object.fromEntries(Object.entries(observed)
      .filter(([id]) => !id.startsWith("Attention") && !(id === "Updated" && activity)));
    const expected = stable(before);
    const publications: ReturnType<typeof placements>[] = [];
    const unsubscribe = window.subscribe(() => { publications.push(placements()); });
    const emit = (notification: AgentEvent["notification"]) => {
      f.emit(notification);
      window.invalidate(undefined, undefined, { backend: "codex", notification });
    };
    const refresh = async () => {
      await window.refresh(undefined, undefined, true);
      for (const publication of publications.splice(0)) expect(stable(publication)).toEqual(expected);
    };
    const status = { method: "thread/status/changed" as const, params: { threadId, status: { type: "active" as const } } };
    const started = { method: "turn/started" as const, params: { threadId, turn: { id: "turn" } } };
    const checkAttention = () => {
      const pages = placements();
      expect(pages["Attention running"]?.map(([id]) => id)).toEqual([threadId, "b"]);
      expect(pages["Attention review"]?.map(([id]) => id)).toEqual(depth === 0 ? [] : ["a"]);
      expect(pages.Attention?.map(([id]) => id)).toEqual(depth === 0 ? ["a", "b"] : [threadId, "b", "a"]);
    };
    try {
      if (resume !== "none") {
        // A resume can replay thread/started. The point summary can lack the
        // worktree/link fields the listing used to place this existing thread.
        pointSummary = { ...thread, ...(activity ? { updatedAt: 10 } : {}),
          ...(resume === "partial-summary" ? { createdAt: undefined, projectKey: undefined, linkedDirectories: [] } : {}) };
        emit({ method: "thread/started", params: { threadId } });
        if (delivery !== "coalesced") await refresh();
      }
      const events = delivery === "status-first" ? [status, started, status] : [started, status, started];
      for (const notification of events) {
        emit(notification);
        if (delivery !== "coalesced") {
          await refresh();
          checkAttention();
        }
      }
      if (delivery === "coalesced") await refresh();
      checkAttention();
    } finally { unsubscribe(); }
    const after = placements();
    if (activity) {
      const previous = before.Updated!.find(([id]) => id === threadId);
      expect(after.Updated).toEqual(previous ? [previous, ...before.Updated!.filter(([id]) => id !== threadId)] : before.Updated);
    }
    expect(f.lists).toEqual(["all"]);
  } finally { window.dispose(); f.close(); }
}

it("keeps an existing pinned project root in place when its resume summary omits checkout metadata", () =>
  replayTurnStart({ depth: 0, hasChildren: true, pin: "pinned", pinsOnTop: true, resume: "partial-summary", delivery: "status-first" }));

it("keeps a resumed grandchild in its project tray at its saved sibling position", () =>
  replayTurnStart({ depth: 2, pin: "none", pinsOnTop: false, resume: "partial-summary", delivery: "turn-first" }));

it("keeps equal-ranked project and global pins in place when turn activity advances", () =>
  replayTurnStart({ depth: 0, pin: "tied", pinsOnTop: true, resume: "same-summary", delivery: "status-first", activity: true }));

it("keeps turn-start publications stable across browsing lenses and admits running work to Attention", async () => {
  const scenario = fc.record({
    depth: fc.integer({ min: 0, max: 4 }),
    hasChildren: fc.boolean(),
    pin: fc.constantFrom("none", "pinned", "kept", "tied"),
    pinsOnTop: fc.boolean(),
    resume: fc.constantFrom("none", "same-summary", "partial-summary"),
    delivery: fc.constantFrom("status-first", "turn-first", "coalesced"),
    activity: fc.boolean(),
  }).map((scenario) => ({ ...scenario, activity: scenario.resume !== "none" && scenario.activity }));
  await fc.assert(fc.asyncProperty(scenario, replayTurnStart), { numRuns: 5 });
});

it("patches local rows and counts underneath mounted peer pins", async () => {
  const f = fixture();
  try {
    const first = await f.live.read();
    const ref = buildFederatedThreadRef({ backend: "codex", threadId: "pin", instanceId: "peer" });
    const pin = { ...first.threads[0]!, id: "pin", pinnedRank: "100", federation: { ref, instanceLabel: "Peer" } };
    const append = (index: typeof first) => appendViewerNavigationPins({ ...index, localInstanceId: "local" }, [pin]);
    let projections = 0;
    const viewer = { source: {}, appendsPins: true as const, prepare: async () => (index: typeof first) => {
      projections++;
      return append(index);
    } };
    const mounted = await f.live.viewer(first, viewer, "pins");
    using measured = vi.spyOn(Buffer, "byteLength");
    f.overlays.set("a", { inbox: { inInbox: true } });
    f.emit({ method: "navigation/thread/seen", params: { threadId: "a" } });
    const owner = await f.live.read();
    const patched = await f.live.viewer(owner, viewer, "pins");
    expect(measured.mock.calls.filter(([payload]) => typeof payload === "string" && payload.includes('"threadKeys":'))).toHaveLength(0);
    const rebuilt = append(owner);
    expect(patched.threads).toEqual(rebuilt.threads);
    expect(patched.directories).toEqual(rebuilt.directories);
    // Updating the unread count preserves immutable membership in both cursor generations.
    expect(owner.directories[0]!.threadKeys).toBe(first.directories[0]!.threadKeys);
    expect(patched.directories[0]!.threadKeys).toBe(mounted.directories[0]!.threadKeys);
    expect(projections).toBe(1);
  } finally { f.close(); }
});

it("refreshes every thread named in a batched thread/settled/updated event", async () => {
  const f = fixture();
  try {
    await f.live.read();
    f.overlays.set("a", { settledAt: 1_000 });
    f.overlays.set("b", { settledAt: 1_000 });
    f.emit({ method: "thread/settled/updated", params: { threadId: "a", threadIds: ["a", "b"], settledAt: 1_000 } });
    const after = await f.live.read();
    expect(after.threads.find((row) => row.id === "a")?.settledAt).toBe(1_000);
    expect(after.threads.find((row) => row.id === "b")?.settledAt).toBe(1_000);
  } finally { f.close(); }
});

it("keeps every mounted page stable and avoids reads after an unchanged inventory reconciliation", async () => {
  // The oracle owns these project members; rediscovery has no membership authority to change them.
  const sizes = process.env.SIDEBAR_TRAYS?.split(",").map(Number) ?? [4];
  const counts: number[] = [];
  for (const trays of sizes) {
    const f = fixture();
    const store = new NavigationQueryStore();
    const read = vi.fn((request: NavigationQueryRequest) => store.readPage({
      scopeKey: "sidebar", request, incremental: true, loadIndex: () => f.live.read(),
    }));
    const window = new NavigationWindowQueries({ getNavigationQueryPage: read });
    let replacement: Promise<void> | undefined;
    f.notified.mockImplementation(() => {
      window.invalidate(undefined, undefined, { backend: "codex", notification: {
        method: "navigation/invalidated", params: { sourceMethod: NAVIGATION_LIVE_INDEX_RECONCILED_METHOD },
      } });
      replacement = window.refresh(undefined, undefined, true);
    });
    try {
      const demand = new Map<string, NavigationQueryRequest>();
      for (let i = 0; i < trays; i++) {
        const id = `parent-${i}`;
        f.providers.set(id, { ...f.providers.get("a")!, id });
        const child = `child-${i}`;
        f.providers.set(child, { ...f.providers.get("a")!, id: child });
        f.overlays.set(child, { parentThreadId: id, parentThreadBackend: "codex", inbox: { inInbox: true } });
        demand.set(id, { protocol: 2, consumer: "main-sidebar", query: { kind: "children",
          parent: { backend: "codex", threadId: id }, directoryKey: "directory:/project" } });
      }
      demand.set("directory-index", { protocol: 2, consumer: "main-sidebar", query: { kind: "directory-index" } });
      window.setDemand(demand);
      await window.refresh();
      const verify = () => {
        const resources = window.getSnapshot().resources;
        expect(resources.get("directory-index")?.state.page?.directories?.map(({ key }) => key)).toEqual(["directory:/project"]);
        for (let i = 0; i < trays; i++) {
          const page = resources.get(`parent-${i}`)?.state.page;
          expect(page?.entries.map(({ row, placement }) => [row.id, row.inbox.inInbox, placement])).toEqual([
            [`child-${i}`, true, { kind: "child", parent: { backend: "codex", threadId: `parent-${i}` } }],
          ]);
        }
      };
      verify();
      const unsubscribe = window.subscribe(verify);
      read.mockClear();
      try {
        f.emit({ method: "navigation/providerThreads/refreshed", params: { backend: "codex", failedProviders: 0 } });
        await settledOwner(f.live);
        await replacement;
        if (process.env.SIDEBAR_TRAYS) console.log("sidebar reconciliation", { trays, reads: read.mock.calls.length });
        counts.push(read.mock.calls.length);
      } finally { unsubscribe(); }
    } finally { window.dispose(); f.close(); }
  }
  expect(counts).toEqual(sizes.map(() => 0));
});

it("tells a reader that took the old snapshot about the announced edit it missed", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const f = fixture(undefined, false, undefined, () => {
    started.resolve();
    return finish.promise;
  });
  try {
    const before = await f.live.read();
    f.notified.mockClear();
    f.providers.get("a")!.threadStatus = "active";
    f.emit({ method: "thread/status/changed", params: { threadId: "a", status: { type: "active" } } });
    const published = f.live.read();
    await started.promise;
    // Another writer opens a gap, so this reader does not wait for the edit.
    f.external();
    expect(await f.live.read()).toBe(before);
    finish.resolve();
    await published;
    expect((await settledOwner(f.live)).threads.find(({ id }) => id === "a")?.threadStatus).toBe("active");
    expect(f.notified).toHaveBeenCalledExactlyOnceWith(undefined, expect.objectContaining({
      rowDelta: { reconciledRows: { backend: "all", rows: [{ backend: "codex", threadId: "a" }] } } }));
  } finally { finish.resolve(); f.close(); }
});

it("withdraws a provider listing overtaken by a newer discovery boundary", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  try {
    const initial = await f.live.read();
    f.archived.add("b");
    f.block(gate.promise);
    f.emit({ method: "navigation/providerThreads/refreshed", params: { backend: "codex", failedProviders: 0 } });
    expect(await f.live.read()).toBe(initial);
    await new Promise<void>((resolve) => setImmediate(resolve));
    f.archived.delete("b");
    f.emit({ method: "navigation/providerThreads/refreshed", params: { backend: "codex", failedProviders: 0 } });
    const publications: string[][] = [];
    f.notified.mockImplementation(() => {
      publications.push(f.live.publishedRow({ backend: "codex", threadId: "b" }) ? ["b"] : []);
    });
    gate.resolve();
    expect((await settledOwner(f.live)).threads.map(({ id }) => id)).toContain("b");
    expect(publications.every((ids) => ids.includes("b"))).toBe(true);
  } finally { gate.resolve(); f.close(); }
});

it("does not publish an unchanged viewer projection when Federation revalidates the same mounts", async () => {
  const f = fixture();
  const prepared = Promise.withResolvers<void>();
  let next = Promise.resolve();
  try {
    const owner = await f.live.read();
    const ref = buildFederatedThreadRef({ backend: "claude", threadId: "mount", instanceId: "peer" });
    let pin: NavigationThreadSummary = { ...owner.threads[0]!, id: "mount", source: "claude",
      federation: { ref, instanceLabel: "Peer" } };
    const viewer = { source: {}, appendsPins: true as const, prepare: async () => {
      await next;
      return (index: typeof owner) => appendViewerNavigationPins(index, [pin]);
    } };
    const before = await f.live.viewer(owner, viewer, "1");
    next = prepared.promise;
    f.emit({ method: "federation/eventStream/changed", params: { instanceId: "peer", epoch: "second" } });
    expect(await f.live.viewer(owner, viewer, "1")).toBe(before);
    prepared.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.notified).not.toHaveBeenCalled();
    expect((await f.live.viewer(owner, viewer, "1")).threads.map(({ id }) => id)).toEqual(["a", "b", "c", "d", "mount"]);

    pin = { ...pin, inbox: { inInbox: true } };
    const changed = f.completion();
    f.emit({ method: "federation/eventStream/changed", params: { instanceId: "peer", epoch: "third" } });
    await f.live.viewer(owner, viewer, "1");
    await changed;
    const after = await f.live.viewer(owner, viewer, "1");
    expect(after.threads.find(({ id }) => id === "mount")?.inbox.inInbox).toBe(true);
    expect(f.notified).toHaveBeenCalledExactlyOnceWith(undefined, { localOnly: true,
      reconciliation: { producer: "viewer-pins", reason: "pin-recovery", gap: true, proof: "none", proofKeys: 0 } });
  } finally { prepared.resolve(); f.close(); }
});

it.each(["stream gap", "external version"] as const)("records the cause of viewer recovery before another gap arrives (%s)", async (cause) => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  let prepared = Promise.resolve();
  let title = "Before";
  try {
    const owner = await f.live.read();
    const ref = buildFederatedThreadRef({ backend: "codex", threadId: "mount", instanceId: "peer" });
    const viewer = { source: {}, appendsPins: true as const, prepare: async () => {
      await prepared;
      const pin = { ...owner.threads[0]!, id: "mount", title, federation: { ref, instanceLabel: "Peer" } };
      return (index: typeof owner) => appendViewerNavigationPins(index, [pin]);
    } };
    const before = await f.live.viewer(owner, viewer, "1:0");
    prepared = gate.promise;
    title = "Recovered";
    if (cause === "stream gap") f.emit({ method: "federation/eventStream/changed", params: { instanceId: "peer", epoch: "first gap" } });
    const version = cause === "stream gap" ? "1:0" : "2:0";
    expect(await f.live.viewer(owner, viewer, version)).toBe(before);
    const published = f.completion();
    f.emit({ method: "federation/eventStream/changed", params: { instanceId: "peer", epoch: "later gap" } });
    gate.resolve();
    await published;
    expect(f.notified).toHaveBeenCalledExactlyOnceWith(undefined, { localOnly: true,
      reconciliation: { producer: "viewer-pins", reason: "pin-recovery", gap: cause === "stream gap", proof: "none", proofKeys: 0 } });
  } finally { gate.resolve(); f.close(); }
});

it.each([
  { last: "label", reason: "directory-delta", proof: "none", excess: 0 },
  { last: "git status", reason: "git-delta", proof: "overflow", excess: 1 },
  { last: "unusable git status", reason: "git-delta", proof: "unusable", excess: 1 },
] as const)("classifies the $last change after filling the Git proof budget", async ({ last, reason, proof, excess }) => {
  const f = fixture();
  const join = f.join.getMockImplementation()!;
  const cap = NAVIGATION_DIRECTORY_SCOPE_MAX_KEYS;
  let changed = false;
  f.join.mockImplementation(async (...args) => {
    const index = await join(...args);
    const directories = Array.from({ length: cap + 1 }, (_, i) => {
      const project = { ...index.directories[0]!, key: `directory:/project-${i}`, label: `Project ${i}` };
      if (!changed) return project;
      if (i === cap && last === "label") return { ...project, label: "Renamed project" };
      return { ...project, gitStatus: { currentBranch: i === cap && last === "unusable git status" ? "x".repeat(1025) : "topic" } };
    });
    return { ...index, directories };
  });
  try {
    await f.live.read();
    changed = true;
    f.emit({ method: "navigation/providerThreads/refreshed", params: { failedProviders: 0 } });
    await settledOwner(f.live);
    expect(f.notified).toHaveBeenCalledExactlyOnceWith(undefined, { localOnly: true,
      reconciliation: { producer: "owner-reconcile", reason, gap: true, proof, proofKeys: cap + excess,
        gapSources: ["provider"], ...(last === "label" ? { broadField: "label" } : {}) } });
  } finally { f.close(); }
});

it.each(["inputRequestThreadKeys", "approvalRequestThreadKeys", "userInputRequestThreadKeys", "openQuestionThreadKeys"] as const)(
  "publishes changed %s during viewer recovery when rows and set size stay equal", async (field) => {
    const f = fixture();
    const gate = Promise.withResolvers<void>();
    const join = f.join.getMockImplementation()!;
    let keys = new Set(["codex:a"]);
    f.join.mockImplementation(async (...args) => ({ ...await join(...args), [field]: keys }));
    let prepare = Promise.resolve();
    try {
      const owner = await f.live.read();
      const ref = buildFederatedThreadRef({ backend: "codex", threadId: "mount", instanceId: "peer" });
      const pin = { ...owner.threads[0]!, id: "mount", federation: { ref, instanceLabel: "Peer" } };
      const viewer = { source: {}, appendsPins: true as const, prepare: async () => {
        await prepare;
        return (index: typeof owner) => appendViewerNavigationPins(index, [pin]);
      } };
      const former = await f.live.viewer(owner, viewer, "1");
      expect([...former[field]!]).toEqual(["codex:a"]);
      prepare = gate.promise;
      f.emit({ method: "federation/eventStream/changed", params: { instanceId: "peer", epoch: "reconnected" } });
      expect(await f.live.viewer(owner, viewer, "1")).toBe(former);

      keys = new Set(["codex:b"]);
      f.emit({ method: "navigation/providerThreads/refreshed", params: { failedProviders: 0 } });
      const nextOwner = await settledOwner(f.live);
      expect(nextOwner.threads).toEqual(owner.threads);
      expect([...nextOwner[field]!]).toEqual(["codex:b"]);
      expect(f.notified).toHaveBeenCalledTimes(1);
      f.notified.mockClear();

      gate.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.notified).toHaveBeenCalledExactlyOnceWith(undefined, { localOnly: true,
        reconciliation: { producer: "viewer-pins", reason: "pin-recovery", gap: true, proof: "none", proofKeys: 0 } });
      expect([...(await f.live.viewer(nextOwner, viewer, "1"))[field]!]).toEqual(["codex:b"]);
    } finally { gate.resolve(); f.close(); }
  });

const membershipOperations = fc.array(fc.constantFrom(
  "turn-start", "turn-end", "attach-a", "attach-c", "detach", "pin", "unpin", "read", "unread", "rediscover",
), { minLength: 5, maxLength: 16 });

it("agrees with an independent membership oracle through interleaved sidebar reads", async () => {
  await fc.assert(fc.asyncProperty(membershipOperations, async (operations) => {
    const f = fixture();
    const store = new NavigationQueryStore();
    const ref = (threadId: string) => ({ backend: "codex" as const, threadId });
    const project = "directory:/project";
    const queries = new Map<string, NavigationQueryRequest["query"]>([
      ["projects", { kind: "directory-index" }],
      ["pinned", { kind: "directory", directoryKey: project, roots: "pinned" }],
      ["unpinned", { kind: "directory", directoryKey: project, roots: "unpinned" }],
      ...["a", "c"].map((id) => [id, { kind: "children", directoryKey: project, parent: ref(id) }] as const),
    ]);
    let pause: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
    const window = new NavigationWindowQueries({ getNavigationQueryPage: async (request) => {
      const page = await store.readPage({ incremental: true, scopeKey: "viewer", request, loadIndex: () => f.live.read() });
      if (pause && request.query.kind === "children" && request.query.parent.threadId === "a") {
        const held = pause;
        pause = undefined;
        held.entered.resolve();
        await held.release.promise;
      }
      return page;
    } });
    let parent: "a" | "c" | undefined;
    let pinned = false;
    let unread = false;
    let running = false;
    const projectRow = (id: string) => ({ id, children: Number(parent === id), unread: id === "b" && unread });
    const oracle = () => ({
      projects: [project],
      pinned: pinned ? [projectRow("a")] : [],
      unpinned: ["a", "b", "c", "d"].filter((id) => !(id === "a" && pinned) && !(id === "b" && parent)).map(projectRow),
      a: parent === "a" ? [{ id: "b", parent, unread }] : [],
      c: parent === "c" ? [{ id: "b", parent, unread }] : [],
    });
    const committed = () => Object.fromEntries([...window.getSnapshot().resources].map(([id, { state }]) =>
      [id, id === "projects" ? state.page?.directories?.map(({ key }) => key)
        : state.page?.entries.map(({ row, placement }) => id === "a" || id === "c"
          ? { id: row.id, parent: placement.kind === "child" ? placement.parent.threadId : undefined, unread: row.inbox.inInbox }
          : { id: row.id, children: row.ordinaryChildCount, unread: row.inbox.inInbox }).sort((left, right) => left.id.localeCompare(right.id))]));
    try {
      window.setDemand(new Map([...queries].map(([id, query]) => [id, { protocol: 2, consumer: "main-sidebar", query }])));
      await window.refresh();
      expect(committed()).toEqual(oracle());
      for (const operation of operations) {
        if ((operation === "turn-end" && !running) || (operation === "turn-start" && running)) continue;
        const before = oracle();
        const frames: ReturnType<typeof committed>[] = [];
        const unsubscribe = window.subscribe(() => frames.push(committed()));
        const held = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
        pause = held;
        const outdated = window.refresh("a");
        try {
          await held.entered.promise;
          let notification: AgentEvent["notification"];
          if (operation === "turn-start" || operation === "turn-end") {
            running = operation === "turn-start";
            notification = running ? { method: "turn/started", params: { threadId: "a", turn: { id: "turn" } } }
              : { method: "turn/completed", params: { threadId: "a", turnId: "turn", turn: { id: "turn", status: "completed", output: [] } } };
          } else if (operation === "rediscover") {
            notification = { method: "navigation/providerThreads/refreshed", params: { backend: "codex", failedProviders: 0 } };
          } else if (operation === "pin" || operation === "unpin") {
            pinned = operation === "pin";
            f.overlays.set("a", { pinnedRank: pinned ? "1024" : undefined });
            notification = pinned ? { method: "thread/pin/added", params: { threadId: "a", pinnedRank: "1024" } }
              : { method: "thread/pin/removed", params: { threadId: "a" } };
          } else {
            if (operation === "read" || operation === "unread") {
              unread = operation === "unread";
              notification = { method: "navigation/thread/seen", params: { threadId: "b" } };
            } else {
              parent = operation === "attach-a" ? "a" : operation === "attach-c" ? "c" : undefined;
              notification = parent ? { method: "thread/parent/set", params: { threadId: "b", parentThreadId: parent } }
                : { method: "thread/parent/cleared", params: { threadId: "b" } };
            }
            f.overlays.set("b", { parentThreadId: parent, inbox: { inInbox: unread } });
          }
          f.emit(notification);
          window.invalidate(undefined, undefined, { backend: "codex", notification });
          const owner = await settledOwner(f.live);
          const child = owner.threads.find(({ id }) => id === "b");
          expect([child?.parentThreadId, child?.inbox.inInbox]).toEqual([parent, unread]);
        } finally {
          held.release.resolve();
          await outdated;
        }
        try { await window.refresh(); } finally { unsubscribe(); }
        const expected = oracle();
        for (const key of Object.keys(expected) as Array<keyof typeof expected>) {
          // A genuine change can reach separate collections at different times.
          // Once a collection advances, a late response cannot reverse it.
          let accepted = before[key];
          for (const frame of frames) {
            if (JSON.stringify(frame[key]) === JSON.stringify(expected[key])) accepted = expected[key];
            expect(frame[key], `${operation} in ${key}`).toEqual(accepted);
          }
        }
        expect(committed()).toEqual(expected);
      }
    } finally { window.dispose(); f.close(); }
  }), { numRuns: 5 });
});

it("keeps a late viewer preparation from reviving a mount removed during its read", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  try {
    const owner = await f.live.read();
    const ref = buildFederatedThreadRef({ backend: "codex", threadId: "remote", instanceId: "peer" });
    const pin = { ...owner.threads[0]!, id: "remote", federation: { ref, instanceLabel: "Peer" } };
    let mounted = true;
    const viewer = { source: {}, appendsPins: true as const, prepare: async () => {
      const captured = mounted;
      if (captured) await gate.promise;
      return (index: typeof owner) => captured ? appendViewerNavigationPins(index, [pin]) : index;
    } };
    const pending = f.live.viewer(owner, viewer, "1");
    mounted = false;
    f.emit({ method: "navigation/remoteThreadPins/changed", params: { instanceId: "peer" } });
    const fresh = await f.live.viewer(owner, viewer, "2");
    expect(fresh.threads.map(({ id }) => id)).toEqual(["a", "b", "c", "d"]);
    gate.resolve();
    expect((await pending).threads.map(({ id }) => id)).toEqual(["a", "b", "c", "d"]);
  } finally { gate.resolve(); f.close(); }
});

it("keeps owner pages ordered when a peer renames a mounted thread after its snooze wakes", async () => {
  const f = fixture();
  const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
  try {
    const owner = await f.live.read();
    const ref = buildFederatedThreadRef({ backend: "codex", threadId: "mount", instanceId: "peer" });
    let pin: NavigationThreadSummary = { ...owner.threads[0]!, id: "mount", snoozedUntil: 10_010,
      federation: { ref, instanceLabel: "Peer" } };
    const viewer = { source: {}, appendsPins: true as const,
      prepare: async () => (index: typeof owner) => appendViewerNavigationPins(index, [pin]) };
    const store = new NavigationQueryStore();
    const read = async () => store.readPage({ incremental: true, scopeKey: "viewer",
      request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer",
        query: { kind: "exact", identities: [{ backend: "codex", threadId: pin.id, ownerInstanceId: "peer" }] } },
      loadIndex: () => f.live.viewer(owner, viewer, "1"),
    });
    const sleeping = await read();
    now.mockReturnValue(10_010);
    const awake = await read();
    expect(awake.observation!).toBeGreaterThan(sleeping.observation!);
    pin = { ...pin, title: "Renamed on peer" };
    f.emit({ method: "navigation/remoteThreadPins/changed", params: { instanceId: "peer" } });
    const renamed = await read();
    expect(renamed.entries[0]?.row.title).toBe(pin.title);
    expect(renamed.observation!).toBeGreaterThan(awake.observation!);
  } finally { now.mockRestore(); f.close(); }
});

const mountedWakeSteps = ["wake", "wake-with-local-rename", "local-rename", "peer-rename", "peer-reconnect"] as const;

async function replayMountedWake(steps: readonly typeof mountedWakeSteps[number][]) {
  const f = fixture();
  let time = 10_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => time);
  const join = f.join.getMockImplementation()!;
  f.join.mockImplementationOnce(async (...args) => ({ ...await join(...args), evaluatedAt: time }));
  try {
    const owner = await f.live.read();
    const ref = buildFederatedThreadRef({ backend: "codex", threadId: "mount", instanceId: "peer" });
    const deadline = 10_010;
    let pin: NavigationThreadSummary = { ...owner.threads[0]!, id: "mount", snoozedUntil: deadline, inbox: { inInbox: true },
      federation: { ref, instanceLabel: "Peer" } };
    const viewer = { source: {}, appendsPins: true as const,
      prepare: async () => (index: typeof owner) => appendViewerNavigationPins(index, [pin]) };
    const store = new NavigationQueryStore();
    const read = (snapshot: typeof owner) => store.readPage({ incremental: true, scopeKey: "viewer",
      request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer",
        query: { kind: "exact", identities: [{ backend: "codex", threadId: pin.id, ownerInstanceId: "peer" }] } },
      loadIndex: () => f.live.viewer(snapshot, viewer, "1") });
    let observation = (await read(owner)).observation!;
    for (const [i, step] of steps.entries()) {
      if (step === "wake" || step === "wake-with-local-rename") time = deadline;
      if (step === "local-rename" || step === "wake-with-local-rename") {
        f.emit({ method: "thread/name/updated", params: { threadId: "a", threadName: `Local ${i}` } });
      }
      if (step === "peer-rename") {
        pin = { ...pin, title: `Peer ${i}` };
        f.emit({ method: "navigation/remoteThreadPins/changed", params: { instanceId: "peer" } });
      }
      const snapshot = await settledOwner(f.live);
      if (step === "peer-reconnect") {
        const previousTitle = pin.title;
        pin = { ...pin, title: `Reconnected ${i}` };
        const complete = f.completion();
        f.emit({ method: "federation/eventStream/changed", params: { instanceId: "peer", epoch: String(i) } });
        const retained = await read(snapshot);
        expect(retained.entries[0]?.row.title).toBe(previousTitle);
        expect(retained.counts.unread).toBe(Number(time >= deadline));
        await complete;
      }
      const page = await read(snapshot);
      expect({ step, unread: page.counts.unread, title: page.entries[0]?.row.title })
        .toEqual({ step, unread: Number(time >= deadline), title: pin.title });
      expect(page.observation!).toBeGreaterThanOrEqual(observation);
      observation = page.observation!;
    }
  } finally { clock.mockRestore(); f.close(); }
}

it("does not put an awake mount back to sleep when a local row is patched", () =>
  replayMountedWake(["local-rename", "wake", "local-rename"]));

it("keeps a mounted wake visible through a stale-served peer reconnect", () =>
  replayMountedWake(["wake", "peer-reconnect"]));

it("keeps mounted wake visibility through interleaved local and peer publications", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(...mountedWakeSteps), { minLength: 5, maxLength: 16 }),
    replayMountedWake), { numRuns: 5 });
});

it("checks snooze deadlines across repeated viewer reads without rescanning a published inventory", async () => {
  const sizes = process.env.SIDEBAR_SNOOZE_SIZES?.split(",").map(Number) ?? [16];
  const clock = vi.spyOn(Date, "now");
  const f = fixture();
  try {
    const owner = await f.live.read();
    const checks: { rows: number; visits: number }[] = [];
    for (const size of sizes) {
      const start = 10_000;
      const deadline = start + 100;
      clock.mockReturnValue(start);
      let visits = 0;
      const rows = Array.from({ length: size }, (_, position) => ({ ...owner.threads[0]!, id: `row-${position}`,
        snoozedUntil: position === size - 1 ? deadline : undefined }));
      const index = { ...owner, evaluatedAt: start, threads: new Proxy(rows, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) visits++;
          return Reflect.get(target, key, receiver);
        },
      }) };
      const viewer = { source: {}, prepare: async () => (snapshot: typeof owner) => snapshot };
      await f.live.viewer(index, viewer, "1");
      for (let tick = 1; tick < 17; tick++) {
        clock.mockReturnValue(start + tick);
        await f.live.viewer(index, viewer, "1");
      }
      if (process.env.SIDEBAR_SNOOZE_SIZES) console.log("snooze deadline checks", { rows: size, reads: 16, visits });
      checks.push({ rows: size, visits });
      clock.mockReturnValue(deadline);
      expect((await f.live.viewer(index, viewer, "1")).evaluatedAt).toBe(deadline);
    }
    expect(checks.filter(({ visits, rows }) => visits > rows)).toEqual([]);
  } finally { clock.mockRestore(); f.close(); }
});
