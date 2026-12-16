import {
  parseGithubPullRequestArtifactTarget,
  type PullRequestArtifactErrorCode,
  type PullRequestArtifactListItem,
  type PullRequestArtifactTarget,
} from "@pwragent/shared/contracts/pull-request-artifacts";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { type DesktopApi, useDesktopApi } from "./desktop-api";
import { isFederationViewerWindow } from "./federation-window";

/** Re-request in the background when a hover card opens on a result older than 60s. */
export const PR_ARTIFACTS_STALE_AFTER_MS = 60_000;
/** Maximum unsubscribed PR entries retained in memory per renderer window. */
export const PR_ARTIFACTS_MAX_CACHED_ENTRIES = 128;

export type PullRequestArtifactsListSnapshot =
  | { status: "idle" }
  | { status: "loading" }
  | {
      status: "ready";
      artifacts: readonly PullRequestArtifactListItem[];
      hasMore: boolean;
      artifactsTabUrl: string;
      fetchedAt: number;
      refreshing: boolean;
    }
  | {
      status: "signed_out";
      code: "unauthenticated";
      message: string;
      fetchedAt: number;
    }
  | {
      status: "error";
      code: PullRequestArtifactErrorCode;
      message: string;
      fetchedAt: number;
    }
  | { status: "link_only" };

export type ResolvedPullRequestArtifactItem =
  | { status: "loading" }
  | { status: "ready"; item: PullRequestArtifactListItem; artifactsTabUrl: string }
  | { status: "missing" }
  | { status: "unknown" }
  | { status: "signed_out"; message: string }
  | { status: "error"; code: PullRequestArtifactErrorCode; message: string }
  | { status: "link_only" };

const IDLE_SNAPSHOT: PullRequestArtifactsListSnapshot = { status: "idle" };
const LINK_ONLY_SNAPSHOT: PullRequestArtifactsListSnapshot = { status: "link_only" };

type StoreEntry = {
  target: PullRequestArtifactTarget;
  snapshot: PullRequestArtifactsListSnapshot;
  fetching: boolean;
  listeners: Set<() => void>;
};

export function pullRequestArtifactsStoreKey(target: PullRequestArtifactTarget): string | undefined {
  return parseGithubPullRequestArtifactTarget(target)?.artifactsTabUrl.toLowerCase();
}

/**
 * Shared in-memory store for GitHub PR artifact metadata per PR.
 *
 * - Keyed by canonical lowercased `artifactsTabUrl` so mixed-case repo links
 *   (`pwrdrvr/pwragent` vs `pwrdrvr/PwrAgent`) share one fetch and cache entry.
 * - Visibility-triggered: nothing fetches until a chip or shelf card is seen.
 * - Deduplicated: at most one in-flight IPC call per PR key.
 * - No polling timers and no SQLite writes. Background refresh happens only
 *   when a hover card opens on data older than 60s (backed by main's ETag cache)
 *   or on explicit Retry / card reopen after error.
 */
export class PullRequestArtifactsStore {
  private readonly entries = new Map<string, StoreEntry>();

  constructor(
    private readonly listArtifacts: NonNullable<DesktopApi["listPullRequestArtifacts"]>,
    private readonly now: () => number = () => Date.now(),
    private readonly maxEntries: number = PR_ARTIFACTS_MAX_CACHED_ENTRIES,
  ) {}

  get cachedEntryCount(): number {
    return this.entries.size;
  }

  getSnapshot(key: string): PullRequestArtifactsListSnapshot {
    return this.entries.get(key)?.snapshot ?? IDLE_SNAPSHOT;
  }

  subscribe(key: string, target: PullRequestArtifactTarget, listener: () => void): () => void {
    const entry = this.getOrCreate(key, target);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
      this.evictIfNeeded();
    };
  }

  ensureFetched(key: string, target: PullRequestArtifactTarget): void {
    const entry = this.getOrCreate(key, target);
    if (entry.snapshot.status === "idle" && !entry.fetching) {
      this.startFetch(entry);
    }
  }

  refreshOnCardOpen(key: string, target: PullRequestArtifactTarget): void {
    const entry = this.getOrCreate(key, target);
    if (entry.fetching) return;
    if (entry.snapshot.status === "idle") {
      this.startFetch(entry);
      return;
    }
    if (entry.snapshot.status === "error" || entry.snapshot.status === "signed_out") {
      this.startFetch(entry);
      return;
    }
    if (entry.snapshot.status === "ready" && this.now() - entry.snapshot.fetchedAt > PR_ARTIFACTS_STALE_AFTER_MS) {
      this.startFetch(entry);
    }
  }

  retry(key: string, target: PullRequestArtifactTarget): void {
    const entry = this.getOrCreate(key, target);
    if (entry.fetching) return;
    this.startFetch(entry);
  }

  private getOrCreate(key: string, target: PullRequestArtifactTarget): StoreEntry {
    const existing = this.entries.get(key);
    if (existing) {
      // Refresh LRU recency in O(1).
      this.entries.delete(key);
      this.entries.set(key, existing);
      return existing;
    }
    const entry: StoreEntry = {
      target,
      snapshot: IDLE_SNAPSHOT,
      fetching: false,
      listeners: new Set(),
    };
    this.entries.set(key, entry);
    this.evictIfNeeded();
    return entry;
  }

  private evictIfNeeded(): void {
    if (this.entries.size <= this.maxEntries) return;
    for (const [candidateKey, candidate] of this.entries) {
      if (this.entries.size <= this.maxEntries) break;
      if (candidate.listeners.size === 0 && !candidate.fetching) {
        this.entries.delete(candidateKey);
      }
    }
  }

  private notify(entry: StoreEntry): void {
    for (const listener of entry.listeners) {
      listener();
    }
  }

  private startFetch(entry: StoreEntry): void {
    // Mark fetching before notifying listeners so re-entrant calls from
    // synchronous subscribers (or synchronous throws from listArtifacts)
    // can never launch a concurrent second IPC call, recurse endlessly, or
    // stick in-flight.
    entry.fetching = true;
    const previous = entry.snapshot;
    if (previous.status === "ready") {
      // Keep showing prior data while revalidating against main's ETag cache.
      entry.snapshot = { ...previous, refreshing: true };
    } else {
      entry.snapshot = { status: "loading" };
    }
    this.notify(entry);

    let request: ReturnType<NonNullable<DesktopApi["listPullRequestArtifacts"]>>;
    try {
      request = this.listArtifacts({
        pr: {
          provider: entry.target.provider,
          org: entry.target.org,
          repo: entry.target.repo,
          number: entry.target.number,
          url: entry.target.url,
        },
        commitOid: "all",
      });
    } catch (error: unknown) {
      entry.snapshot = {
        status: "error",
        code: "failed",
        message: error instanceof Error ? error.message : "Could not load pull request artifacts.",
        fetchedAt: this.now(),
      };
      try {
        // Keep entry.fetching true during synchronous error notification so a
        // listener that calls retry() cannot synchronously re-enter startFetch
        // and overflow the call stack.
        this.notify(entry);
      } finally {
        entry.fetching = false;
        this.evictIfNeeded();
      }
      return;
    }

    void (async () => {
      try {
        const response = await request;
        const fetchedAt = this.now();
        if (response.ok) {
          entry.snapshot = {
            status: "ready",
            artifacts: response.artifacts,
            hasMore: response.hasMore,
            artifactsTabUrl: response.artifactsTabUrl,
            fetchedAt,
            refreshing: false,
          };
        } else if (response.code === "unauthenticated") {
          entry.snapshot = {
            status: "signed_out",
            code: "unauthenticated",
            message: response.message,
            fetchedAt,
          };
        } else {
          entry.snapshot = {
            status: "error",
            code: response.code,
            message: response.message,
            fetchedAt,
          };
        }
      } catch (error: unknown) {
        entry.snapshot = {
          status: "error",
          code: "failed",
          message: error instanceof Error ? error.message : "Could not load pull request artifacts.",
          fetchedAt: this.now(),
        };
      } finally {
        entry.fetching = false;
        this.notify(entry);
        this.evictIfNeeded();
      }
    })();
  }
}

const artifactIndexCache = new WeakMap<
  readonly PullRequestArtifactListItem[],
  ReadonlyMap<number, PullRequestArtifactListItem>
>();

function getArtifactIndex(
  artifacts: readonly PullRequestArtifactListItem[],
): ReadonlyMap<number, PullRequestArtifactListItem> {
  let index = artifactIndexCache.get(artifacts);
  if (!index) {
    const map = new Map<number, PullRequestArtifactListItem>();
    for (const item of artifacts) {
      if (!map.has(item.number)) {
        map.set(item.number, item);
      }
    }
    artifactIndexCache.set(artifacts, map);
    index = map;
  }
  return index;
}

export function resolvePullRequestArtifactItem(
  snapshot: PullRequestArtifactsListSnapshot,
  artifactNumber: number,
): ResolvedPullRequestArtifactItem {
  switch (snapshot.status) {
    case "link_only":
      return { status: "link_only" };
    case "idle":
    case "loading":
      return { status: "loading" };
    case "signed_out":
      return { status: "signed_out", message: snapshot.message };
    case "error":
      return { status: "error", code: snapshot.code, message: snapshot.message };
    case "ready": {
      const item = getArtifactIndex(snapshot.artifacts).get(artifactNumber);
      if (item) {
        return { status: "ready", item, artifactsTabUrl: snapshot.artifactsTabUrl };
      }
      return snapshot.hasMore ? { status: "unknown" } : { status: "missing" };
    }
  }
}

const stores = new WeakMap<DesktopApi, PullRequestArtifactsStore>();

export function getPullRequestArtifactsStore(
  api: DesktopApi | undefined,
): PullRequestArtifactsStore | undefined {
  if (!api?.listPullRequestArtifacts || isFederationViewerWindow()) {
    return undefined;
  }
  let existing = stores.get(api);
  if (!existing) {
    existing = new PullRequestArtifactsStore(api.listPullRequestArtifacts);
    stores.set(api, existing);
  }
  return existing;
}

export function usePullRequestArtifactsList(
  target: PullRequestArtifactTarget,
  interest: { seen: boolean; visible: boolean },
): {
  snapshot: PullRequestArtifactsListSnapshot;
  onCardOpen: () => void;
  retry: () => void;
} {
  const api = useDesktopApi();
  const store = useMemo(() => getPullRequestArtifactsStore(api), [api]);
  const key = pullRequestArtifactsStoreKey(target);

  const subscribe = useCallback((listener: () => void) => {
    if (!store || !key) return () => {};
    return store.subscribe(key, target, listener);
  }, [key, store, target]);

  const getSnapshot = useCallback((): PullRequestArtifactsListSnapshot => {
    if (!store || !key) return LINK_ONLY_SNAPSHOT;
    return store.getSnapshot(key);
  }, [key, store]);

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => LINK_ONLY_SNAPSHOT);

  useEffect(() => {
    if (store && key && (interest.seen || interest.visible)) {
      store.ensureFetched(key, target);
    }
  }, [interest.seen, interest.visible, key, store, target]);

  const onCardOpen = useCallback(() => {
    if (store && key) {
      store.refreshOnCardOpen(key, target);
    }
  }, [key, store, target]);

  const retry = useCallback(() => {
    if (store && key) {
      store.retry(key, target);
    }
  }, [key, store, target]);

  return { snapshot, onCardOpen, retry };
}
