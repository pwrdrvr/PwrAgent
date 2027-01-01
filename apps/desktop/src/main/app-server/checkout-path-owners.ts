import path from "node:path";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadIdentityKey, type ThreadOverlayState } from "@pwragent/shared/contracts/navigation";

/** The parts of a housekeeping candidate that say which checkouts it uses. */
export type CheckoutOwnerCandidate = {
  thread: Pick<AppServerThreadSummary, "id" | "source" | "archivedAt" | "linkedDirectories">;
  overlay?: Pick<ThreadOverlayState, "archiveTombstonedAt" | "extraLinkedDirectories">;
  /** A finished PwrAgent monitor worker uses no checkout. */
  finishedMonitorWorker?: boolean;
};

/**
 * Whether a housekeeping candidate no longer uses its checkouts. The provider
 * page that listed it sets `archivedAt`; a tombstone covers a provider that
 * lost the thread. A retention start is not consulted: a thread restored
 * outside PwrAgent keeps it, and it would drop a live owner. It does mark a
 * persisted archive for `isArchivedCheckoutCandidate`, a different question.
 */
export function isArchivedCheckoutOwner({ thread, overlay }: Pick<CheckoutOwnerCandidate, "thread" | "overlay">): boolean {
  return thread.archivedAt !== undefined || overlay?.archiveTombstonedAt !== undefined;
}

/**
 * Which non-archived threads list each checkout, for one pass over one
 * candidate list. Asking whether another thread shares a checkout used to
 * rescan every candidate's directories for every candidate, normalizing both
 * sides each time: quadratic in the thread count. Here each listed directory
 * is normalized once, the first time any candidate needs the answer.
 *
 * Build one per candidate list and drop it with the list. Revalidation before
 * a removal lists the owners again and builds its own.
 */
export class CheckoutPathOwners<T extends CheckoutOwnerCandidate = CheckoutOwnerCandidate> {
  /** Normalized path, then thread identity key, then candidate listing it. */
  private owners?: Map<string, Map<string, T>>;
  /** Thread identity key -> candidate, built lazily when ancestor lookups need it. */
  private candidatesByKey?: Map<string, T>;
  /** Monotonic epoch callers bump across async yields to invalidate derived caches. */
  private derivedCacheEpoch = 0;

  constructor(private readonly candidates: readonly T[]) {}

  /** Current derived-cache epoch for callers memoizing live predicates per pass. */
  get cacheEpoch(): number {
    return this.derivedCacheEpoch;
  }

  /** Invalidates derived memoizations (e.g. live busy-state caches) after async yields. */
  invalidateDerivedCaches(): void {
    this.derivedCacheEpoch += 1;
  }

  /** Whether a non-archived thread other than `candidate` lists `worktreePath`. */
  sharedWithAnotherThread(candidate: Pick<CheckoutOwnerCandidate, "thread">, worktreePath: string): boolean {
    const byKey = this.index().get(path.resolve(worktreePath));
    if (!byKey) return false;
    const key = buildThreadIdentityKey(candidate.thread.source, candidate.thread.id);
    return byKey.size > 1 || (byKey.size === 1 && !byKey.has(key));
  }

  /** Every non-archived thread listing `worktreePath`, keyed by identity key. */
  ownersAt(worktreePath: string): ReadonlyMap<string, T> | undefined {
    return this.index().get(path.resolve(worktreePath));
  }

  /** Every non-archived thread other than `candidate` that lists `worktreePath`. */
  coOwners(candidate: Pick<CheckoutOwnerCandidate, "thread">, worktreePath: string): T[] {
    const byKey = this.ownersAt(worktreePath);
    if (!byKey) return [];
    const key = buildThreadIdentityKey(candidate.thread.source, candidate.thread.id);
    const others: T[] = [];
    for (const [ownerKey, owner] of byKey) {
      if (ownerKey !== key) others.push(owner);
    }
    return others;
  }

  /** Candidate lookup by identity key across the indexed candidate list. */
  get(key: string): T | undefined {
    if (!this.candidatesByKey) {
      const map = new Map<string, T>();
      for (const candidate of this.candidates) {
        map.set(buildThreadIdentityKey(candidate.thread.source, candidate.thread.id), candidate);
      }
      this.candidatesByKey = map;
    }
    return this.candidatesByKey.get(key);
  }

  private index(): Map<string, Map<string, T>> {
    if (this.owners) return this.owners;
    const owners = new Map<string, Map<string, T>>();
    for (const candidate of this.candidates) {
      if (isArchivedCheckoutOwner(candidate) || candidate.finishedMonitorWorker) continue;
      const { thread, overlay } = candidate;
      const threadKey = buildThreadIdentityKey(thread.source, thread.id);
      for (const directory of [...thread.linkedDirectories, ...overlay?.extraLinkedDirectories ?? []]) {
        const key = path.resolve(directory.worktreePath ?? directory.path);
        let byKey = owners.get(key);
        if (!byKey) {
          byKey = new Map<string, T>();
          owners.set(key, byKey);
        }
        byKey.set(threadKey, candidate);
      }
    }
    return this.owners = owners;
  }
}

/** Yields to the event loop after every `every` calls. A pass that keeps
 * most candidates on thread state alone awaits nothing else, and promise
 * continuations alone never let timers, I/O or IPC run. Concurrent workers
 * share the pacer: while a yield is pending, every caller waits for it, so
 * one worker yielding does not leave the others running in microtasks. */
export function eventLoopPacer(every = 64): () => Promise<boolean> {
  let calls = 0;
  let pending: Promise<void> | undefined;
  return async () => {
    // Every call counts toward the next yield, including one that waits.
    calls += 1;
    if (pending) {
      await pending;
      return true;
    }
    if (calls % every !== 0) return false;
    pending = new Promise<void>((resolve) => setImmediate(() => { pending = undefined; resolve(); }));
    await pending;
    return true;
  };
}
