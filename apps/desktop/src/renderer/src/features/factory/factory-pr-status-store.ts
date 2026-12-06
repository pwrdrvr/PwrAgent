import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { factoryPrKey, mergeFactoryPrSummary, sameFactoryPrSummary } from "./factory-pr-summary";

const LIVE_CACHE_LIMIT = 512;

type LiveEntry = { pr: PrSummary; observedAt: number };
type BoardEntry = { summary: PrSummary; observedAt: number };
type SurfaceState = { live: LiveEntry; liveWinsOverBoard: boolean };

function isMerged(pr: PrSummary): boolean {
  return pr.lifecycleState === "merged";
}

function putBounded<K, V>(map: Map<K, V>, key: K, value: V, capacity: number): K | undefined {
  map.delete(key);
  map.set(key, value);
  if (map.size > capacity) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
      return oldest;
    }
  }
  return undefined;
}

/**
 * Per-PR external status store for the Factory window.
 *
 * Keeps board summaries (derived from `FactoryProjectProjection`) and live
 * `pullRequest/status/updated` pushes from the owner's `prStatusRegistry` in
 * one referentially-stable store keyed by normalized PR URL.
 *
 * - Updating one PR (via `readPrDetail` or `pullRequest/status/updated`) notifies
 *   only chips subscribed to that PR key (`O(1)` renders, not `O(N)`).
 * - Unchanged PRs retain their exact previous `PrSummary` object identity so
 *   `PrChip`'s `React.memo` bails out even when a board refresh clones every row.
 * - Live status pushes for unrelated PRs are stored in a bounded LRU map with
 *   zero listener notifications and zero React re-renders.
 */
export class FactoryPrStatusStore {
  private readonly board = new Map<string, BoardEntry>();
  private readonly live = new Map<string, LiveEntry>();
  private readonly snapshots = new Map<string, PrSummary>();
  private readonly surfaceStates = new Map<string, SurfaceState>();
  private readonly listeners = new Map<string, Set<() => void>>();

  subscribe(key: string, listener: () => void): () => void {
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(key);
    };
  }

  getSnapshot(key: string): PrSummary | undefined {
    return this.snapshots.get(key);
  }

  getLiveEntry(key: string): LiveEntry | undefined {
    return this.live.get(key);
  }

  /**
   * Snapshot token for board-backed chips that pass a `summary` prop without an
   * explicit `observedAt`. Remains `undefined` when no live push exists for `key`
   * (preserving O(0) renders across board refreshes) and changes identity whenever
   * either the live entry or the board's `observedAt` changes so `useSyncExternalStore`
   * re-renders after a fresher board refresh supersedes an older live push.
   */
  getSurfaceState(key: string): SurfaceState | undefined {
    return this.surfaceStates.get(key);
  }

  getBoardObservedAt(key: string): number {
    return this.board.get(key)?.observedAt ?? 0;
  }

  /**
   * Reconcile a surface-owned `PrSummary` (board row, drawer evidence, delivery
   * loop) with any fresher live `pullRequest/status/updated` observation for
   * the same PR, without letting an older board entry override the surface.
   *
   * Callers with an independent read timestamp (e.g. Delivery Loop ticks) pass
   * `surfaceObservedAt`. If omitted for a PR absent from `board`, an older live
   * entry cannot overwrite the surface unless the live entry is irreversibly merged.
   */
  resolveSurfaceSummary(key: string, surfaceSummary: PrSummary, surfaceObservedAt?: number): PrSummary {
    const liveEntry = this.live.get(key);
    if (!liveEntry) return surfaceSummary;
    const boardEntry = this.board.get(key);
    const baseObservedAt = surfaceObservedAt !== undefined
      ? surfaceObservedAt
      : boardEntry !== undefined
        ? boardEntry.observedAt
        : liveEntry.observedAt + 1;
    return mergeFactoryPrSummary(surfaceSummary, liveEntry.pr, {
      baseObservedAt,
      liveObservedAt: liveEntry.observedAt,
    });
  }

  /**
   * Apply the latest board PR summaries. Only keys whose effective snapshot
   * or live-reconciliation timestamp changed are notified.
   */
  updateBoard(
    entries: ReadonlyMap<string, PrSummary>,
    observedAt: number,
    observedAtByKey?: ReadonlyMap<string, number>,
  ): void {
    const touched = new Set<string>();
    for (const key of this.board.keys()) {
      if (!entries.has(key)) {
        this.board.delete(key);
        touched.add(key);
      }
    }
    for (const [key, summary] of entries) {
      const rowObservedAt = observedAtByKey?.get(key) ?? observedAt;
      const previous = this.board.get(key);
      if (previous && previous.observedAt === rowObservedAt && sameFactoryPrSummary(previous.summary, summary)) {
        continue;
      }
      this.board.set(key, { summary, observedAt: rowObservedAt });
      touched.add(key);
    }
    for (const key of touched) {
      this.recompute(key);
    }
  }

  /**
   * Ingest live `pullRequest/status/updated` notifications pushed by the owner's
   * `prStatusRegistry`. Unmounted/unrelated PRs update the bounded cache with
   * zero listener notifications.
   */
  observeLiveStatuses(prs: readonly PrSummary[], observedAt: number): void {
    for (const pr of prs) {
      const key = factoryPrKey(pr.url);
      if (!key) continue;
      const existing = this.live.get(key);
      if (existing) {
        if (isMerged(existing.pr) && !isMerged(pr)) continue;
        if (existing.observedAt > observedAt && (!isMerged(pr) || isMerged(existing.pr))) continue;
        if (sameFactoryPrSummary(existing.pr, pr)) {
          if (observedAt > existing.observedAt) {
            const evicted = putBounded(this.live, key, { pr: existing.pr, observedAt }, LIVE_CACHE_LIMIT);
            if (evicted !== undefined) this.recompute(evicted);
            this.recompute(key);
          }
          continue;
        }
      }
      const evicted = putBounded(this.live, key, { pr, observedAt }, LIVE_CACHE_LIMIT);
      if (evicted !== undefined) this.recompute(evicted);
      this.recompute(key);
    }
  }

  private recompute(key: string): void {
    const boardEntry = this.board.get(key);
    const liveEntry = this.live.get(key);
    const next = boardEntry && liveEntry
      ? mergeFactoryPrSummary(boardEntry.summary, liveEntry.pr, {
        baseObservedAt: boardEntry.observedAt,
        liveObservedAt: liveEntry.observedAt,
      })
      : boardEntry?.summary ?? liveEntry?.pr;

    const prev = this.snapshots.get(key);
    const snapshotChanged = !sameFactoryPrSummary(prev, next);
    if (snapshotChanged) {
      if (next) {
        this.snapshots.set(key, next);
      } else {
        this.snapshots.delete(key);
      }
    }

    const prevSurface = this.surfaceStates.get(key);
    const nextSurface: SurfaceState | undefined = liveEntry
      ? { live: liveEntry, liveWinsOverBoard: boardEntry !== undefined && liveEntry.observedAt >= boardEntry.observedAt }
      : undefined;
    const surfaceChanged = prevSurface?.live !== nextSurface?.live
      || prevSurface?.liveWinsOverBoard !== nextSurface?.liveWinsOverBoard;
    if (surfaceChanged) {
      if (nextSurface) {
        this.surfaceStates.set(key, nextSurface);
      } else {
        this.surfaceStates.delete(key);
      }
    }

    if (!snapshotChanged && !surfaceChanged) {
      return;
    }
    const set = this.listeners.get(key);
    if (!set) return;
    for (const listener of set) {
      listener();
    }
  }
}
