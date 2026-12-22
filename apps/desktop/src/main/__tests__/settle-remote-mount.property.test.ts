import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { buildFederatedThreadRef, federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import type { NavigationSnapshot, NavigationThreadSummary, RemoteThreadPin } from "@pwragent/shared/contracts/navigation";
import { RemoteThreadSummaryCache } from "../federation/remote-thread-summary-cache";
import { createVirtualTimers } from "./helpers/virtual-timers";

type ThreadId = "t1" | "t2" | "t3";

function makeSummary(
  instanceId: string,
  threadId: string,
  options: { settledAt?: number; parentThreadId?: string } = {},
): NavigationThreadSummary {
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
    ...(options.settledAt !== undefined ? { settledAt: options.settledAt } : {}),
    ...(options.parentThreadId ? { parentThreadId: options.parentThreadId } : {}),
    federation: { ref, instanceLabel: "Peer", peerStatus: "connected" },
  };
}

type Op =
  | { kind: "ownerSettle"; id: ThreadId }
  | { kind: "ownerUnsettle"; id: ThreadId }
  | { kind: "ownerBulkSettle"; ids: ThreadId[] }
  | { kind: "ownerUnrelatedSettle" }
  | { kind: "viewerMount"; id: ThreadId; pinned: boolean }
  | { kind: "viewerUnmount"; id: ThreadId }
  | { kind: "viewerRead" }
  | { kind: "deliverFetch"; index: number }
  | { kind: "sync" };

const tid = fc.constantFrom<ThreadId>("t1", "t2", "t3");
const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("ownerSettle" as const), id: tid }),
  fc.record({ kind: fc.constant("ownerUnsettle" as const), id: tid }),
  fc.record({ kind: fc.constant("ownerBulkSettle" as const), ids: fc.uniqueArray(tid, { minLength: 1, maxLength: 3 }) }),
  fc.constant({ kind: "ownerUnrelatedSettle" as const }),
  fc.record({ kind: fc.constant("viewerMount" as const), id: tid, pinned: fc.boolean() }),
  fc.record({ kind: fc.constant("viewerUnmount" as const), id: tid }),
  fc.constant({ kind: "viewerRead" as const }),
  fc.record({ kind: fc.constant("deliverFetch" as const), index: fc.integer({ min: 0, max: 3 }) }),
  fc.constant({ kind: "sync" as const }),
);

type Scenario = [hasChildUnderT1: boolean, ops: Op[]];
const scenarioArb: fc.Arbitrary<Scenario> = fc.tuple(
  fc.boolean(),
  fc.array(opArb, { minLength: 2, maxLength: 28, size: "max" }),
);

async function replay([hasChildUnderT1, ops]: Scenario): Promise<void> {
  const timers = createVirtualTimers();
  const ownerSettledAt = new Map<ThreadId, number>();
  const viewerPins = new Map<string, RemoteThreadPin>();
  const pendingFetches: Array<{ snapshot: NavigationSnapshot; resolve: (snapshot: NavigationSnapshot) => void }> = [];
  let nextToken = 1;
  let nextTs = 100;

  const captureSnapshot = (keys: string[]): NavigationSnapshot => {
    const requested = new Set(keys);
    const rows: NavigationThreadSummary[] = [];
    for (const id of ["t1", "t2", "t3"] as const) {
      if (requested.has(`codex:${id}`)) rows.push(makeSummary("peer", id, { settledAt: ownerSettledAt.get(id) }));
    }
    if (hasChildUnderT1 && requested.has("codex:t1")) {
      rows.push(makeSummary("peer", "t1-child", { parentThreadId: "t1" }));
    }
    return {
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      threads: rows,
      directories: [],
      inboxThreadKeys: [],
      launchpadDefaults: { backend: "codex", executionMode: "default" },
    };
  };

  const fetchPinnedSnapshot = vi.fn((_target, keys: string[]) => {
    const snapshot = captureSnapshot(keys);
    return new Promise<NavigationSnapshot>((resolve) => {
      pendingFetches.push({ snapshot, resolve });
    });
  });

  const cache = new RemoteThreadSummaryCache({
    now: timers.now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    peers: () => [{ target: { scope: "remote", instanceId: "peer" }, label: "Peer", capabilities: ["thread_navigation", "navigation_group_invalidations"] }],
    fetchSnapshot: vi.fn(),
    fetchPinnedSnapshot,
    fetchArchivedThreads: async () => [],
    peerStatus: () => ({ status: "connected", label: "Peer" }),
    hasNavigationSubscription: () => true,
  });

  const applyViewerRead = () => {
    const pins = [...viewerPins.values()];
    const resolved = cache.readPinnedThreads(pins);
    const retired = [...resolved.archived, ...(resolved.settled ?? [])];
    if (retired.length > 0) {
      const deleted: Array<{ ref: RemoteThreadPin["ref"]; mountToken: string }> = [];
      for (const ref of retired) {
        const key = federatedThreadIdentityKey(ref);
        const current = viewerPins.get(key);
        if (current?.mountToken) {
          viewerPins.delete(key);
          deleted.push({ ref, mountToken: current.mountToken });
        }
      }
      if (deleted.length) resolved.acknowledgeArchiveDeletions?.(deleted);
    }
    for (const entry of resolved.refreshed) {
      // Never persist a settled summary into a viewer mount.
      expect(entry.summary.settledAt).toBeUndefined();
      const key = federatedThreadIdentityKey(entry.ref);
      const existing = viewerPins.get(key);
      if (existing) viewerPins.set(key, { ...existing, summary: entry.summary });
    }
    return resolved;
  };

  const drainAll = async () => {
    for (let round = 0; round < 16; round++) {
      timers.advance(1_000);
      applyViewerRead();
      if (pendingFetches.length === 0) {
        await new Promise((resolve) => setImmediate(resolve));
        if (pendingFetches.length === 0) break;
      }
      while (pendingFetches.length > 0) {
        const next = pendingFetches.shift()!;
        next.resolve(next.snapshot);
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    return applyViewerRead();
  };

  try {
    let membershipClean = false;
    for (const op of ops) {
      if (op.kind === "ownerSettle") {
        ownerSettledAt.set(op.id, ++nextTs);
        cache.invalidate("peer", {
          backend: "codex",
          notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/settled/updated", threadId: op.id, settled: true } },
        });
      } else if (op.kind === "ownerUnsettle") {
        ownerSettledAt.delete(op.id);
        cache.invalidate("peer", {
          backend: "codex",
          notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/settled/updated", threadId: op.id } },
        });
      } else if (op.kind === "ownerBulkSettle") {
        const ts = ++nextTs;
        for (const id of op.ids) ownerSettledAt.set(id, ts);
        cache.invalidate("peer", {
          backend: "codex",
          notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/settled/updated", threadId: op.ids[0], threadIds: op.ids, settled: true } },
        });
      } else if (op.kind === "ownerUnrelatedSettle") {
        const callsBefore = fetchPinnedSnapshot.mock.calls.length;
        cache.invalidate("peer", {
          backend: "codex",
          notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/settled/updated", threadId: "unrelated-999", settled: true } },
        });
        if (membershipClean && pendingFetches.length === 0) {
          expect(fetchPinnedSnapshot.mock.calls.length).toBe(callsBefore);
        }
      } else if (op.kind === "viewerMount") {
        const ref = buildFederatedThreadRef({ backend: "codex", threadId: op.id, instanceId: "peer" });
        const key = federatedThreadIdentityKey(ref);
        if (!viewerPins.has(key)) {
          viewerPins.set(key, {
            ref,
            addedAt: ++nextTs,
            instanceLabel: "Peer",
            ...(op.pinned ? { localPinnedRank: "100" } : {}),
            mountToken: `T${nextToken++}`,
            summary: makeSummary("peer", op.id),
          });
          membershipClean = false;
        }
      } else if (op.kind === "viewerUnmount") {
        const ref = buildFederatedThreadRef({ backend: "codex", threadId: op.id, instanceId: "peer" });
        viewerPins.delete(federatedThreadIdentityKey(ref));
      } else if (op.kind === "viewerRead") {
        applyViewerRead();
      } else if (op.kind === "deliverFetch") {
        if (pendingFetches.length > 0) {
          const pick = op.index % pendingFetches.length;
          const [chosen] = pendingFetches.splice(pick, 1);
          chosen!.resolve(chosen!.snapshot);
          await new Promise((resolve) => setImmediate(resolve));
        }
      } else if (op.kind === "sync") {
        const resolved = await drainAll();
        membershipClean = viewerPins.size > 0;
        for (const id of ["t1", "t2", "t3"] as const) {
          const ref = buildFederatedThreadRef({ backend: "codex", threadId: id, instanceId: "peer" });
          const key = federatedThreadIdentityKey(ref);
          if (ownerSettledAt.has(id)) {
            expect(viewerPins.has(key)).toBe(false);
            expect(resolved.threads.some((row) => row.id === id)).toBe(false);
          } else if (viewerPins.has(key)) {
            const row = resolved.threads.find((candidate) => candidate.id === id);
            expect(row).toBeDefined();
            expect(row?.settledAt).toBeUndefined();
          }
        }
      }
    }
    const finalResolved = await drainAll();
    for (const id of ["t1", "t2", "t3"] as const) {
      const ref = buildFederatedThreadRef({ backend: "codex", threadId: id, instanceId: "peer" });
      const key = federatedThreadIdentityKey(ref);
      if (ownerSettledAt.has(id)) {
        expect(viewerPins.has(key)).toBe(false);
        expect(finalResolved.threads.some((row) => row.id === id)).toBe(false);
      } else if (viewerPins.has(key)) {
        const row = finalResolved.threads.find((candidate) => candidate.id === id);
        expect(row).toBeDefined();
        expect(row?.settledAt).toBeUndefined();
      }
    }
  } finally {
    while (pendingFetches.length > 0) {
      const next = pendingFetches.shift()!;
      next.resolve(next.snapshot);
    }
    cache.dispose();
  }
}

it("retires a settled mount after repeated notices and a trailing refresh", async () => {
  await replay([false, [
    { kind: "viewerMount", id: "t1", pinned: false },
    { kind: "viewerRead" },
    { kind: "ownerSettle", id: "t1" },
    { kind: "ownerSettle", id: "t1" },
    { kind: "sync" },
    { kind: "ownerUnsettle", id: "t1" },
    { kind: "ownerUnrelatedSettle" },
  ]]);
});

it("preserves remote-mount settle/unsettle/echo invariants under out-of-order fetches", async () => {
  await fc.assert(fc.asyncProperty(scenarioArb, replay), {
    numRuns: Number(process.env.MBT_RUNS ?? 60),
  });
});
