import { expect, it, vi } from "vitest";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary, RemoteThreadPin } from "@pwragent/shared/contracts/navigation";
import { loadViewerNavigationPins } from "../app-server/navigation-viewer-pins";
import {
  eventMatchesThreadSelection,
  navigationInvalidationForLocalEvent,
} from "../federation/federation-runtime";
import { RemoteThreadSummaryCache } from "../federation/remote-thread-summary-cache";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { openInMemoryStateDb } from "./sqlite-test-utils";

function makeSummary(instanceId: string, threadId: string, settledAt?: number): NavigationThreadSummary {
  const ref = buildFederatedThreadRef({ backend: "codex", threadId, instanceId });
  return {
    id: threadId,
    source: "codex",
    title: `Thread ${threadId}`,
    titleSource: "explicit",
    threadStatus: "idle",
    updatedAt: 10,
    inbox: { inInbox: false },
    linkedDirectories: [{ id: "repo", kind: "local", label: "repo", path: "/owner/repo" }],
    ...(settledAt !== undefined ? { settledAt } : {}),
    federation: { ref, instanceLabel: "Peer", peerStatus: "connected" },
  };
}

it("does not relay or refetch unrelated thread/settled/updated events on sparse subscribers", async () => {
  const mountedRef = buildFederatedThreadRef({ backend: "codex", threadId: "mounted-1", instanceId: "peer" });
  const selection = { kind: "threads" as const, threads: [{ backend: "codex" as const, threadId: "mounted-1" }] };

  // Sender-side filter: unrelated single and batch settles do not cross the wire.
  for (let i = 0; i < 20; i++) {
    const unrelatedSingle = navigationInvalidationForLocalEvent({
      backend: "codex",
      notification: { method: "thread/settled/updated", params: { threadId: `other-${i}`, settledAt: 100 + i } },
    })!;
    expect(unrelatedSingle.notification.params).toMatchObject({ sourceMethod: "thread/settled/updated", settled: true });
    expect(eventMatchesThreadSelection(unrelatedSingle, "navigation", selection)).toBe(false);
  }
  const unrelatedBatch = navigationInvalidationForLocalEvent({
    backend: "codex",
    notification: {
      method: "thread/settled/updated",
      params: { threadId: "other-0", threadIds: ["other-0", "other-1", "other-2"], settledAt: 200 },
    },
  })!;
  expect(eventMatchesThreadSelection(unrelatedBatch, "navigation", selection)).toBe(false);

  // Subscribed thread (alone or inside a batch) DOES match and carries `settled: true`.
  const matchedBatch = navigationInvalidationForLocalEvent({
    backend: "codex",
    notification: {
      method: "thread/settled/updated",
      params: { threadId: "other-0", threadIds: ["other-0", "mounted-1"], settledAt: 300 },
    },
  })!;
  expect(matchedBatch.notification.params).toMatchObject({ sourceMethod: "thread/settled/updated", settled: true });
  expect(eventMatchesThreadSelection(matchedBatch, "navigation", selection)).toBe(true);

  // Unsettle carries no `settled: true` flag.
  const unsettle = navigationInvalidationForLocalEvent({
    backend: "codex",
    notification: { method: "thread/settled/updated", params: { threadId: "mounted-1" } },
  })!;
  expect((unsettle.notification.params as { settled?: boolean }).settled).toBeUndefined();
  expect(eventMatchesThreadSelection(unsettle, "navigation", selection)).toBe(true);

  // Receiver-side filter: even when a broad consumer relays unrelated settles,
  // RemoteThreadSummaryCache does zero refetches once membership is complete.
  const fetchPinnedSnapshot = vi.fn(async () => ({
    backend: "all" as const,
    fetchedAt: Date.now(),
    unchanged: false,
    threads: [makeSummary("peer", "mounted-1")],
    directories: [],
    inboxThreadKeys: [],
    launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const },
  }));
  const cache = new RemoteThreadSummaryCache({
    peers: () => [{ target: { scope: "remote", instanceId: "peer" }, label: "Peer", capabilities: ["thread_navigation", "navigation_group_invalidations"] }],
    fetchSnapshot: vi.fn(),
    fetchPinnedSnapshot,
    fetchArchivedThreads: async () => [],
    peerStatus: () => ({ status: "connected", label: "Peer" }),
    hasNavigationSubscription: () => true,
  });
  try {
    const pin: RemoteThreadPin = { ref: mountedRef, addedAt: 1, instanceLabel: "Peer", mountToken: "AA" };
    await cache.resolvePinnedThreads([pin]);
    await vi.waitFor(() => expect(fetchPinnedSnapshot).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setImmediate(resolve));

    fetchPinnedSnapshot.mockClear();
    for (let i = 0; i < 50; i++) {
      cache.invalidate("peer", {
        backend: "codex",
        notification: {
          method: "navigation/invalidated",
          params: { sourceMethod: "thread/settled/updated", threadId: `unrelated-${i}`, settled: true },
        },
      });
    }
    cache.invalidate("peer", {
      backend: "codex",
      notification: {
        method: "navigation/invalidated",
        params: { sourceMethod: "thread/settled/updated", threadId: "unrelated-0", threadIds: ["unrelated-0", "unrelated-1"], settled: true },
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(fetchPinnedSnapshot).not.toHaveBeenCalled();
  } finally {
    cache.dispose();
  }
});

it.each([10, 20, 40])("retires %s bulk-settled remote mounts in 1 SQLite commit, 1 broadcast, and 0 redundant RPCs", async (settledCount) => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  const keepCount = 5;
  const settledIds = Array.from({ length: settledCount }, (_, index) => `settled-${index}`);
  const keepIds = Array.from({ length: keepCount }, (_, index) => `keep-${index}`);
  let ownerSettled = false;
  const fetchPinnedSnapshot = vi.fn(async (_target, keys: string[]) => {
    const requested = new Set(keys);
    const rows: NavigationThreadSummary[] = [];
    for (const id of keepIds) {
      if (requested.has(`codex:${id}`)) rows.push(makeSummary("peer", id));
    }
    for (const id of settledIds) {
      if (requested.has(`codex:${id}`)) rows.push(makeSummary("peer", id, ownerSettled ? 500 : undefined));
    }
    return {
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      threads: rows,
      directories: [],
      inboxThreadKeys: [],
      launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const },
    };
  });
  const refreshed = vi.fn();
  const batchRemoved = vi.fn();
  const cache = new RemoteThreadSummaryCache({
    peers: () => [{ target: { scope: "remote", instanceId: "peer" }, label: "Peer", capabilities: ["thread_navigation", "navigation_group_invalidations"] }],
    fetchSnapshot: vi.fn(),
    fetchPinnedSnapshot,
    fetchArchivedThreads: async () => [],
    peerStatus: () => ({ status: "connected", label: "Peer" }),
    hasNavigationSubscription: () => true,
    onPinnedSummariesRefreshed: refreshed,
    onArchivedMountsRemoved: batchRemoved,
  });
  try {
    for (const id of [...keepIds, ...settledIds]) {
      const ref = buildFederatedThreadRef({ backend: "codex", threadId: id, instanceId: "peer" });
      await store.addRemoteThreadPin({ ref, instanceLabel: "Peer", summary: makeSummary("peer", id) });
    }
    await loadViewerNavigationPins(store, cache);
    await vi.waitFor(() => expect(refreshed).toHaveBeenCalledTimes(1));
    await loadViewerNavigationPins(store, cache);

    // Owner settles K threads in one batch.
    fetchPinnedSnapshot.mockClear();
    ownerSettled = true;
    cache.invalidate("peer", {
      backend: "codex",
      notification: {
        method: "navigation/invalidated",
        params: { sourceMethod: "thread/settled/updated", threadId: settledIds[0], threadIds: settledIds, settled: true },
      },
    });
    await vi.waitFor(() => expect(refreshed).toHaveBeenCalledTimes(2));
    expect(fetchPinnedSnapshot).toHaveBeenCalledTimes(1);

    // Retiring all K mounts takes O(1) SQLite commits and O(1) broadcast callbacks.
    const { result: remaining, writes } = await measureSqliteWrites(async () =>
      await loadViewerNavigationPins(store, cache),
    );
    expect(remaining.map((row) => row.id).sort()).toEqual(keepIds.slice().sort());
    expect(writes.commits).toBe(1);
    expect(batchRemoved).toHaveBeenCalledTimes(1);
    expect(batchRemoved.mock.calls[0]![0]).toHaveLength(settledCount);

    // Next navigation read with the narrowed pin set must NOT trigger a redundant RPC.
    fetchPinnedSnapshot.mockClear();
    const afterNarrow = await loadViewerNavigationPins(store, cache);
    await new Promise((resolve) => setImmediate(resolve));
    expect(afterNarrow.map((row) => row.id).sort()).toEqual(keepIds.slice().sort());
    expect(fetchPinnedSnapshot).not.toHaveBeenCalled();
  } finally {
    cache.dispose();
    db.close();
  }
});

it.each([false, true])("never resurrects stale settledAt after Undo/remount (siblingPin: %s)", async (hasSibling) => {
  const ref = buildFederatedThreadRef({ backend: "codex", threadId: "target", instanceId: "peer" });
  const siblingRef = buildFederatedThreadRef({ backend: "codex", threadId: "sibling", instanceId: "peer" });
  let targetSettled: number | undefined;
  let releaseNextFetch: (() => void) | undefined;
  let holdNextFetch = false;
  const fetchPinnedSnapshot = vi.fn(async (_target, keys: string[]) => {
    if (holdNextFetch) {
      await new Promise<void>((resolve) => { releaseNextFetch = resolve; });
    }
    const rows: NavigationThreadSummary[] = [];
    if (keys.includes("codex:target")) rows.push(makeSummary("peer", "target", targetSettled));
    if (keys.includes("codex:sibling")) rows.push(makeSummary("peer", "sibling"));
    return {
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      threads: rows,
      directories: [],
      inboxThreadKeys: [],
      launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const },
    };
  });
  const refreshed = vi.fn();
  const cache = new RemoteThreadSummaryCache({
    peers: () => [{ target: { scope: "remote", instanceId: "peer" }, label: "Peer", capabilities: ["thread_navigation", "navigation_group_invalidations"] }],
    fetchSnapshot: vi.fn(),
    fetchPinnedSnapshot,
    fetchArchivedThreads: async () => [],
    peerStatus: () => ({ status: "connected", label: "Peer" }),
    hasNavigationSubscription: () => true,
    onPinnedSummariesRefreshed: refreshed,
  });
  try {
    const targetPin1: RemoteThreadPin = { ref, addedAt: 1, instanceLabel: "Peer", localPinnedRank: "100", mountToken: "A1", summary: makeSummary("peer", "target") };
    const siblingPin: RemoteThreadPin = { ref: siblingRef, addedAt: 1, instanceLabel: "Peer", mountToken: "S1", summary: makeSummary("peer", "sibling") };
    const initialPins = hasSibling ? [targetPin1, siblingPin] : [targetPin1];

    cache.readPinnedThreads(initialPins);
    await vi.waitFor(() => expect(refreshed).toHaveBeenCalledTimes(1));

    // Owner settles target; cache observes settledAt: 500 and viewer retires targetPin1.
    targetSettled = 500;
    cache.invalidate("peer");
    await vi.waitFor(() => expect(refreshed).toHaveBeenCalledTimes(2));
    const retired = cache.readPinnedThreads(initialPins);
    expect(retired.settled).toEqual([ref]);
    retired.acknowledgeArchiveDeletions?.([{ ref, mountToken: "A1" }]);
    cache.readPinnedThreads(hasSibling ? [siblingPin] : []);

    // Owner un-settles target (e.g., Undo), viewer immediately remounts with new mountToken "A2"
    // BEFORE the new owner fetch resolves.
    targetSettled = undefined;
    holdNextFetch = true;
    const targetPin2: RemoteThreadPin = { ref, addedAt: 2, instanceLabel: "Peer", localPinnedRank: "100", mountToken: "A2", summary: makeSummary("peer", "target") };
    const immediate = cache.readPinnedThreads(hasSibling ? [targetPin2, siblingPin] : [targetPin2]);
    const servedTarget = immediate.threads.find((row) => row.id === "target");
    expect(servedTarget?.settledAt).toBeUndefined();
    expect(immediate.refreshed.find((entry) => entry.ref.threadId === "target")).toBeUndefined();
    expect(immediate.settled).toBeUndefined();

    holdNextFetch = false;
    releaseNextFetch?.();
    await vi.waitFor(() => expect(refreshed).toHaveBeenCalledTimes(3));
    const afterRefresh = cache.readPinnedThreads(hasSibling ? [targetPin2, siblingPin] : [targetPin2]);
    expect(afterRefresh.threads.find((row) => row.id === "target")?.settledAt).toBeUndefined();
    expect(afterRefresh.settled).toBeUndefined();
  } finally {
    cache.dispose();
  }
});
