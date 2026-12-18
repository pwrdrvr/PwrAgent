import { expect, it, vi } from "vitest";
import { createSource, fixtureStores } from "./scaling-audit-navigation-fixture";
import { generate } from "./scaling-audit-generate.mjs";
import { record } from "./scaling-audit-results";
import { NavigationQueryStore } from "../app-server/navigation-query-store";
import { getDesktopBackendRegistry } from "../app-server/backend-registry";
import { getNavigationDirectorySetAnnouncer } from "../app-server/navigation-query-source";
import * as directoryStore from "../git-info/directory-store";
import * as worktreeStore from "../git-info/worktree-store";
import { StackReader } from "../stacks/stack-reader";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const mocks = fixtureStores();
const repeats = 12;
const maxReads = 8;

it.each([1, 2, 4].flatMap((copies) => [[copies, "reader"], [copies, "reader-with-watch"]]))(
  "measures one active Attention reader after start and archive at %i× with mode %s", async (copies, mode) => {
  const withWatch = mode === "reader-with-watch";
  const archived = Number(process.env.AUDIT_ARCHIVED);
  const rows = generate({ copies, archived });
  const threads = rows.threads.map(({ pinnedRank, prs, parentThreadId, parentThreadBackend, ...row }) => row);
  const n = threads.length;
  const cached = new Map(threads.map((row) => [JSON.stringify([row.source, row.id]), row]));
  const source = createSource(threads, { fenceMembership: true, useDefaultRegistry: withWatch,
    cached: ({ backend, threadId }) => cached.get(JSON.stringify([backend, threadId])) });
  const work = { providerLists: 0, joined: 0, targeted: 0, directoryRows: 0, checkoutPaths: 0, compact: 0,
    membershipEdits: 0, membershipLookups: 0, visibilityRows: 0, ownerPositionRows: 0,
    projectionRows: 0, childRows: 0, lensTests: 0 };
  const store = new NavigationQueryStore({ onAttentionWork: (stage, rows) => {
    if (stage === "membership") work.lensTests += rows;
  } });
  const request = { protocol: 2, consumer: "main-sidebar", pageSize: 10,
    query: { kind: "lens", lens: "attention", attention: "active" } };
  let lastIndex;
  const read = () => store.readPage({
    request, incremental: true, scopeKey: "audit-owner", loadIndex: async () => lastIndex = await source.loadIndex(),
  });
  const observe = () => ({ ...work, providerLists: source.listThreads.mock.calls.length });
  const since = (before) => Object.fromEntries(Object.entries(observe()).map(([key, value]) => [key, value - before[key]]));
  const cpuMs = (before) => {
    const { user, system } = process.cpuUsage(before);
    return (user + system) / 1_000;
  };
  const samples = { start: [], archive: [] };
  const newborn = { ...threads[0], id: "lifecycle-born", source: "claude", threadStatus: "active", title: "New", updatedAt: 10_000_001 };
  const newbornKey = JSON.stringify([newborn.source, newborn.id]);
  const db = openInMemoryStateDb();
  const overlay = new SqliteOverlayStore(db);
  const full = overlay.readNavigationQueryIndex.bind(overlay);
  const projectRows = overlay.readNavigationQueryThreads.bind(overlay);
  const projectDirectories = overlay.readNavigationQueryDirectories.bind(overlay);
  const compactRows = overlay.readNavigationOverlayRows.bind(overlay);
  const watcher = withWatch ? getNavigationDirectorySetAnnouncer() : undefined;
  let announcements = 0;
  try {
    // Exercise the actual registry visibility projection with an isolated
    // registry shell. Provider, Git and stack I/O stay stubbed.
    const { DesktopBackendRegistry } = await vi.importActual("../app-server/backend-registry");
    const visibility = Object.create(DesktopBackendRegistry.prototype);
    db.raw.transaction(() => {
      const put = db.raw.prepare("INSERT INTO threads(thread_id,payload) VALUES(?,?)");
      const insert = (row) => put.run(row.backend + ":" + row.threadId, JSON.stringify(row));
      for (const row of rows.threads) insert({ backend: row.source, threadId: row.id, pinnedRank: row.pinnedRank, prs: row.prs,
        parentThreadId: row.parentThreadId, parentThreadBackend: row.parentThreadBackend, lastSeenUpdatedAt: row.updatedAt + 1 });
      rows.archivedOverlays.forEach(insert);
      insert({ backend: newborn.source, threadId: newborn.id, lastSeenUpdatedAt: 1 });
    })();
    mocks.profileStore = overlay;
    if (withWatch) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      vi.mocked(getDesktopBackendRegistry).mockReturnValue(source.registry);
      const publish = source.registry.publishLocalEvent.bind(source.registry);
      source.registry.publishLocalEvent = async (event) => {
        if (event.notification.method === "navigation/directorySet/changed") announcements++;
        await publish(event);
      };
    }
    globalThis.directoryLifecycleWork = work;
    vi.spyOn(directoryStore, "readNavigationCheckouts").mockImplementation(async (paths) => {
      work.checkoutPaths += paths.length;
      return [];
    });
    vi.spyOn(StackReader.prototype, "read").mockResolvedValue({ stacks: [], catalogs: [] });
    vi.spyOn(worktreeStore, "resolveWorktreeRepositoryDirectory").mockResolvedValue(undefined);
    vi.spyOn(worktreeStore, "readSeparateGitProjectCheckout").mockResolvedValue(undefined);
    vi.spyOn(overlay, "readNavigationQueryIndex").mockImplementation((args) => {
      work.joined += args.threads.length;
      return full(args);
    });
    vi.spyOn(overlay, "readNavigationQueryThreads").mockImplementation((args) => {
      work.targeted += args.threads.length;
      return projectRows(args);
    });
    vi.spyOn(overlay, "readNavigationQueryDirectories").mockImplementation((...args) => {
      work.directoryRows += args[0].length;
      return projectDirectories(...args);
    });
    vi.spyOn(overlay, "readNavigationOverlayRows").mockImplementation((...args) => {
      const result = compactRows(...args);
      work.compact += result.length;
      return result;
    });
    source.registry.rememberNavigationVisibilityIndex.mockImplementation((index, edit) => {
      work.visibilityRows += edit ? edit.directory?.threadKeys.length ?? 0 : index.threads.length;
      visibility.rememberNavigationVisibilityIndex(index, edit);
    });
    await read();
    await source.waitForDiscovery();
    await read();
    const rebuild = watcher && vi.spyOn(watcher, "rebuild");
    if (watcher) {
      watcher.observe(lastIndex.directories);
      watcher.setWatched(true);
    }
    for (let repeat = 0; repeat <= repeats; repeat++) {
      for (const phase of ["start", "archive"]) {
        const starting = phase === "start";
        const before = observe();
        const beforeAnnouncements = announcements;
        if (starting) {
          threads.push(newborn);
          cached.set(newbornKey, newborn);
        } else {
          threads.pop();
          cached.delete(newbornKey);
        }
        const begin = performance.now();
        const beginCpu = process.cpuUsage();
        if (starting) source.emit(newborn.source, "thread/started", { threadId: newborn.id });
        else source.emit(newborn.source, "thread/archived", { threadId: newborn.id });
        let page = await read();
        const foregroundMs = performance.now() - begin;
        const foregroundCpuMs = cpuMs(beginCpu);
        const foreground = since(before);
        let reads = 1;
        while (page.counts.active !== Number(starting) && reads < maxReads) {
          await new Promise((resolve) => setImmediate(resolve));
          page = await read();
          reads++;
        }
        const correctPageMs = performance.now() - begin;
        const correctPageCpuMs = cpuMs(beginCpu);
        const correctPage = since(before);
        expect(page.counts.active, JSON.stringify({ phase, repeat, reads, work: correctPage, coverage: lastIndex.coverage,
          present: lastIndex.threads.some((row) => row.id === newborn.id) })).toBe(Number(starting));
        expect(page.entries.map((entry) => entry.row.id)).toEqual(starting ? [newborn.id] : []);
        const beforeWatch = observe();
        if (rebuild) {
          rebuild.mockClear();
          await vi.advanceTimersByTimeAsync(250);
          expect(rebuild).toHaveBeenCalledTimes(1);
          await rebuild.mock.results[0].value;
        }
        const watch = { ...since(beforeWatch), announcements: announcements - beforeAnnouncements };
        expect(watch.announcements).toBe(0);
        expect(lastIndex.directories).toEqual(full({ backend: "all", threads }).directories
          .map((directory) => ({ ...directory, gitStatus: undefined })));
        if (repeat) samples[phase].push({ foreground, correctPage, watch, foregroundMs, correctPageMs, foregroundCpuMs, correctPageCpuMs, reads });
      }
    }
    for (const [phase, observations] of Object.entries(samples)) {
      const peak = (stage, key) => Math.max(...observations.map((sample) => sample[stage][key]));
      record({ kind: "directory-lifecycle", phase, n, copies, archived, mode, samples: observations,
        watchJoined: peak("watch", "joined"), watchDirectoryRows: peak("watch", "directoryRows"),
        watchProviderLists: peak("watch", "providerLists"), watchAnnouncements: peak("watch", "announcements"),
        ...Object.fromEntries(Object.keys(work).map((key) => [key, peak("correctPage", key)])) });
    }
  } finally {
    watcher?.dispose();
    if (withWatch) {
      vi.mocked(getDesktopBackendRegistry).mockReset();
      vi.useRealTimers();
    }
    delete globalThis.directoryLifecycleWork;
    mocks.profileStore = undefined;
    vi.restoreAllMocks();
    db.close();
  }
});
