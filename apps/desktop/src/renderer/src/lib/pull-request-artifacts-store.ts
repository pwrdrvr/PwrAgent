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
  inFlight: Promise<void> | undefined;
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
  ) {}

  getSnapshot(key: string): PullRequestArtifactsListSnapshot {
    return this.entries.get(key)?.snapshot ?? IDLE_SNAPSHOT;
  }

  subscribe(key: string, target: PullRequestArtifactTarget, listener: () => void): () => void {
    const entry = this.getOrCreate(key, target);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  }

  ensureFetched(key: string, target: PullRequestArtifactTarget): void {
    const entry = this.getOrCreate(key, target);
    if (entry.snapshot.status === "idle" && !entry.inFlight) {
      this.startFetch(entry);
    }
  }

  refreshOnCardOpen(key: string, target: PullRequestArtifactTarget): void {
    const entry = this.getOrCreate(key, target);
    if (entry.inFlight) return;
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
    if (entry.inFlight) return;
    this.startFetch(entry);
  }

  private getOrCreate(key: string, target: PullRequestArtifactTarget): StoreEntry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        target,
        snapshot: IDLE_SNAPSHOT,
        inFlight: undefined,
        listeners: new Set(),
      };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private notify(entry: StoreEntry): void {
    for (const listener of entry.listeners) {
      listener();
    }
  }

  private startFetch(entry: StoreEntry): void {
    const previous = entry.snapshot;
    if (previous.status === "ready") {
      // Keep showing prior data while revalidating against main's ETag cache.
      entry.snapshot = { ...previous, refreshing: true };
    } else {
      entry.snapshot = { status: "loading" };
    }
    this.notify(entry);

    let request: Promise<void> | undefined;
    request = (async () => {
      try {
        const response = await this.listArtifacts({
          pr: {
            provider: entry.target.provider,
            org: entry.target.org,
            repo: entry.target.repo,
            number: entry.target.number,
            url: entry.target.url,
          },
          commitOid: "all",
        });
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
        if (entry.inFlight === request) {
          entry.inFlight = undefined;
        }
        this.notify(entry);
      }
    })();

    entry.inFlight = request;
  }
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
      const item = snapshot.artifacts.find((candidate) => candidate.number === artifactNumber);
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
