import { useCallback, useEffect, useMemo, useRef } from "react";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { resolveFetchableDirectoryPaths } from "./resolveFetchableDirectoryPaths";
import {
  buildThreadOwnerKey,
  readRendererFederationTarget,
  resolveThreadOwnerFederationTarget,
} from "../../lib/federation-window";
import type { DesktopApi } from "../../lib/desktop-api";

const SELECTED_REFRESH_INTERVAL_MS = 60_000;
/**
 * Selection can change many times a second under keyboard nav; the poller only
 * needs the resting value.
 */
const POLLING_FOCUS_DEBOUNCE_MS = 400;
const MAX_SUPPRESSED_REFRESH_KEYS = 256;
const MAX_CONSECUTIVE_SCHEDULED_FAILURES = 2;

function isPermanentSkipReason(
  reason: string | undefined,
): boolean {
  return (
    reason === "thread_not_found"
    || reason === "no_refresh_context"
    || reason === "remote_refresh_unsupported"
  );
}

function isPermanentRefreshError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /No owner PR refresh context is available for|thread not found|does not exist/i.test(message);
}

type PullRequestLookupTarget = {
  branch: string;
  directoryPaths: string[];
};

/**
 * Drives focused-trigger PR refreshes:
 *
 *   - **Selection**: refresh the selected thread immediately when it
 *     changes (fires `--state all` so terminal-state PRs are caught
 *     before the persisted overlay locks the chip in).
 *   - **60s tick**: while a thread is selected, re-poll every 60s. Main
 *     short-circuits if the persisted PR is already terminal, so this
 *     is cheap once a PR merges.
 *   - **Hover prefetch**: exposed via `prefetch(thread)` for thread
 *     rows to call after a 750ms hover delay.
 *
 * Does not store PR data in renderer state — the navigation snapshot
 * already surfaces persisted overlay PRs through `thread.prs`. This
 * hook only owns *when* to ask main for a refresh.
 */
export function usePullRequestRefresh(params: {
  desktopApi?: DesktopApi;
  onRefreshNavigation?: (thread: NavigationThreadSummary) => Promise<void>;
  selectedThread?: NavigationThreadSummary;
}): { prefetch: (thread: NavigationThreadSummary) => void } {
  const desktopApi = params.desktopApi;
  const federationWindowInstanceId =
    readRendererFederationTarget()?.instanceId;
  const onRefreshNavigation = params.onRefreshNavigation;
  const onRefreshNavigationRef = useRef(onRefreshNavigation);
  useEffect(() => {
    onRefreshNavigationRef.current = onRefreshNavigation;
  }, [onRefreshNavigation]);

  const inFlightKeysRef = useRef(new Set<string>());
  const suppressedRefreshKeysRef = useRef<Set<string>>(new Set());
  const scheduledFailureCountsRef = useRef<Map<string, number>>(new Map());
  const activeIntervalRef = useRef<{ key: string; id: number } | undefined>(undefined);

  const suppressRefreshKey = useCallback((requestKey: string): void => {
    scheduledFailureCountsRef.current.delete(requestKey);
    const suppressed = suppressedRefreshKeysRef.current;
    suppressed.delete(requestKey);
    suppressed.add(requestKey);
    while (suppressed.size > MAX_SUPPRESSED_REFRESH_KEYS) {
      const oldest = suppressed.values().next().value;
      if (oldest === undefined) break;
      suppressed.delete(oldest);
    }
    if (activeIntervalRef.current?.key === requestKey) {
      window.clearInterval(activeIntervalRef.current.id);
      activeIntervalRef.current = undefined;
    }
  }, []);
  const refresh = useCallback(
    (
      thread: NavigationThreadSummary,
      trigger: "scheduled" | "user" = "scheduled",
    ): void => {
      if (!desktopApi?.refreshThreadPullRequests) return;
      const target = resolvePullRequestLookupTarget(thread);
      if (!target) return;
      const requestKey = buildRefreshRequestKey(thread, federationWindowInstanceId);
      if (requestKey && inFlightKeysRef.current.has(requestKey)) return;
      if (
        trigger === "scheduled"
        && requestKey
        && suppressedRefreshKeysRef.current.has(requestKey)
      ) {
        return;
      }
      const federationTarget = resolveThreadOwnerFederationTarget(
        thread,
        federationWindowInstanceId,
      );
      if (requestKey) inFlightKeysRef.current.add(requestKey);
      void desktopApi
        .refreshThreadPullRequests({
          backend: thread.source,
          threadId: thread.id,
          trigger,
          branch: target.branch,
          directoryPaths: target.directoryPaths,
          ...(federationTarget ? { federationTarget } : {}),
        })
        .then((response) => {
          if (requestKey) {
            scheduledFailureCountsRef.current.delete(requestKey);
          }
          if (response.skippedReason) {
            if (requestKey && isPermanentSkipReason(response.skippedReason)) {
              suppressRefreshKey(requestKey);
            }
            return;
          }
          if (requestKey) {
            suppressedRefreshKeysRef.current.delete(requestKey);
          }
          if (prSummariesEqual(thread.prs, response.prs)) {
            return;
          }
          void onRefreshNavigationRef.current?.(thread);
        })
        .catch((error: unknown) => {
          if (trigger === "scheduled" && requestKey) {
            const counts = scheduledFailureCountsRef.current;
            const failures = (counts.get(requestKey) ?? 0) + 1;
            if (isPermanentRefreshError(error) || failures >= MAX_CONSECUTIVE_SCHEDULED_FAILURES) {
              suppressRefreshKey(requestKey);
            } else {
              counts.delete(requestKey);
              counts.set(requestKey, failures);
              while (counts.size > MAX_SUPPRESSED_REFRESH_KEYS) {
                const oldest = counts.keys().next().value;
                if (oldest === undefined) break;
                counts.delete(oldest);
              }
            }
          }
          // Logged in main — keep the renderer silent.
        })
        .finally(() => {
          if (requestKey) inFlightKeysRef.current.delete(requestKey);
        });
    },
    [desktopApi, federationWindowInstanceId, suppressRefreshKey],
  );

  const selected = params.selectedThread;
  const selectedRef = useRef<NavigationThreadSummary | undefined>(selected);
  const selectedRefreshKey = useMemo(
    () => selected
      ? buildRefreshRequestKey(selected, federationWindowInstanceId)
      : undefined,
    [federationWindowInstanceId, selected],
  );

  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);

  // Chromium owns network-change detection in Electron renderer processes.
  // Treat `online` as permission for one main-process probe, not proof that
  // GitHub is reachable; the scheduler deduplicates windows and keeps the
  // request inside its existing batch/token ceilings.
  useEffect(() => {
    const probeAfterReconnect =
      desktopApi?.probePullRequestPollingAfterReconnect;
    if (!probeAfterReconnect) return;
    const handleOnline = (): void => {
      void probeAfterReconnect().catch(() => {
        // Logged in main — keep the renderer silent.
      });
    };
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("online", handleOnline);
    };
  }, [desktopApi]);

  // Selection trigger + 60s ticker: collapse into a single effect keyed on
  // the selected thread's fetchable PR request. Re-running on every
  // snapshot would burn fetches needlessly — the snapshot mutates during
  // live agent activity even when the selected thread's branch and
  // directories are unchanged.
  useEffect(() => {
    if (!selectedRefreshKey) return;
    if (suppressedRefreshKeysRef.current.has(selectedRefreshKey)) return;
    const refreshSelected = (): void => {
      const currentSelected = selectedRef.current;
      if (!currentSelected) return;
      if (
        buildRefreshRequestKey(currentSelected, federationWindowInstanceId)
        !== selectedRefreshKey
      ) return;
      if (suppressedRefreshKeysRef.current.has(selectedRefreshKey)) {
        if (activeIntervalRef.current?.key === selectedRefreshKey) {
          window.clearInterval(activeIntervalRef.current.id);
          activeIntervalRef.current = undefined;
        }
        return;
      }
      refresh(currentSelected, "scheduled");
    };

    refreshSelected();
    const intervalId = window.setInterval(() => {
      refreshSelected();
    }, SELECTED_REFRESH_INTERVAL_MS);
    activeIntervalRef.current = { key: selectedRefreshKey, id: intervalId };
    return () => {
      window.clearInterval(intervalId);
      if (activeIntervalRef.current?.id === intervalId) {
        activeIntervalRef.current = undefined;
      }
    };
  }, [federationWindowInstanceId, selectedRefreshKey, refresh]);

  // Tell main's background PR poller which thread the operator is actually
  // looking at, so its PRs land on the fast tier while the other 20-30 open
  // projects poll slowly. Main has no other way to know this — selection lives
  // entirely in renderer route state.
  //
  // This does NOT replace the interval above: that one re-runs a *branch*
  // lookup, which is what discovers a PR newly opened on the selected branch.
  // The poller only refreshes PRs it already knows by number.
  const selectedThreadKey = selected
    ? buildThreadIdentityKey(selected.source, selected.id)
    : undefined;
  const selectedIsRemoteFederated = Boolean(
    selected && resolveThreadOwnerFederationTarget(selected),
  );
  useEffect(() => {
    const setFocus = desktopApi?.setPullRequestPollingFocus;
    if (!setFocus) return;
    // Focus is sender-scoped in main. A remote selection must actively clear
    // this window's prior local key so it stops consuming the fast tier.
    const threadKeys =
      federationWindowInstanceId || selectedIsRemoteFederated
        ? []
        : selectedThreadKey
          ? [selectedThreadKey]
          : [];
    const timeoutId = window.setTimeout(() => {
      void setFocus({ threadKeys }).catch(() => {
        // Logged in main — keep the renderer silent.
      });
    }, POLLING_FOCUS_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [
    desktopApi,
    federationWindowInstanceId,
    selectedIsRemoteFederated,
    selectedThreadKey,
  ]);

  // Hover prefetch: dedupe so a flood of mouseenter events for the same
  // thread doesn't trigger a flood of gh subprocesses. User-triggered
  // prefetches intentionally use a shorter cooldown in main.
  const inflightKeysRef = useRef<Set<string>>(new Set());
  const prefetch = useCallback(
    (thread: NavigationThreadSummary): void => {
      const key = buildThreadOwnerKey(
        thread,
        federationWindowInstanceId,
      );
      if (inflightKeysRef.current.has(key)) return;
      inflightKeysRef.current.add(key);
      try {
        refresh(thread, "user");
      } finally {
        // Allow deliberate leave/re-enter chip hovers to refresh more often
        // than the scheduled 60s tick. Main still coalesces these per PR.
        // We don't wait for the IPC to resolve — main absorbs the duplicate
        // call cost via the registry and in-flight coalescing.
        window.setTimeout(() => {
          inflightKeysRef.current.delete(key);
        }, 10_000);
      }
    },
    [federationWindowInstanceId, refresh],
  );

  return { prefetch };
}

function buildRefreshRequestKey(
  thread: NavigationThreadSummary,
  federationWindowInstanceId?: string,
): string | undefined {
  const target = resolvePullRequestLookupTarget(thread);
  if (!target) return undefined;

  return JSON.stringify({
    threadKey: buildThreadOwnerKey(thread, federationWindowInstanceId),
    target,
  });
}

function resolvePullRequestLookupTarget(
  thread: NavigationThreadSummary,
): PullRequestLookupTarget | undefined {
  const threadBranch = thread.observedGitBranch?.trim()
    || thread.gitBranch?.trim()
    || undefined;
  if (threadBranch) {
    const directoryPaths = resolveFetchableDirectoryPaths(thread.linkedDirectories);
    return directoryPaths.length > 0
      ? { branch: threadBranch, directoryPaths }
      : undefined;
  }

  const headDirectoryPaths = resolveFetchableDirectoryPaths(
    thread.linkedDirectories.filter(
      (directory) => directory.gitBranch?.trim() === "HEAD",
    ),
  );
  if ((thread.prs?.length ?? 0) > 0 && headDirectoryPaths.length > 0) {
    return { branch: "HEAD", directoryPaths: headDirectoryPaths };
  }

  for (const directory of thread.linkedDirectories) {
    const branch = directory.gitBranch?.trim();
    if (!branch || branch === "HEAD") {
      continue;
    }
    const directoryPaths = resolveFetchableDirectoryPaths(
      thread.linkedDirectories.filter(
        (candidate) => candidate.gitBranch?.trim() === branch,
      ),
    );
    if (directoryPaths.length > 0) {
      return { branch, directoryPaths };
    }
  }
  return undefined;
}

function prSummariesEqual(
  left: NavigationThreadSummary["prs"],
  right: PrSummary[],
): boolean {
  const leftPrs = left ?? [];
  if (leftPrs.length !== right.length) {
    return false;
  }

  return leftPrs.every((pr, index) => {
    const candidate = right[index];
    return (
      candidate?.number === pr.number &&
      candidate.provider === pr.provider &&
      candidate.org === pr.org &&
      candidate.repo === pr.repo &&
      candidate.title === pr.title &&
      candidate.state === pr.state &&
      candidate.checkState === pr.checkState &&
      candidate.checksStillRunning === pr.checksStillRunning &&
      candidate.lifecycleState === pr.lifecycleState &&
      candidate.reviewState === pr.reviewState &&
      candidate.mergeState === pr.mergeState &&
      candidate.url === pr.url
    );
  });
}
