import { useMemo } from "react";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import type { DesktopApi } from "../../lib/desktop-api";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { ipcErrorMessage } from "../../lib/open-path-failure";
import { useEventCallback } from "../../lib/useEventCallback";
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";
import { cancelMergeBuildWatches, createMergeBuildWatch } from "./merge-build-watches";
import type { PrWatchStopTarget, ThreadPrWatchIndicatorsValue } from "./useThreadPrWatchIndicators";

export type ThreadPrWatchActions = Pick<
  ThreadPrWatchIndicatorsValue,
  "stop" | "watchCi" | "watchMergeBuild" | "stopMergeBuild"
>;

/**
 * What a PR card can do about the watches that wake its thread: stop or
 * arm a CI watch, and watch or stop a merge build. Each runs in main, on
 * the owner for a peer's thread. The lists refresh from
 * `thread/prWatches/updated` and `thread/dependencies/updated`, so only a
 * change that did not go through is worth a notice, shown by the window
 * that asked. An action is absent where this window cannot run it.
 */
export function useThreadPrWatchActions(
  desktopApi: DesktopApi | undefined,
  showNotice: (notice: AppNoticeToastNotice) => void,
): ThreadPrWatchActions {
  const canManagePrWatches = Boolean(desktopApi?.manageThreadPrWatches);
  // A peer's thread is managed on its owner, from any window.
  const canContinueAfter = Boolean(desktopApi?.manageThreadDependencies);
  const stop = useEventCallback(async (
    watch: PrWatchStopTarget,
    thread?: Pick<NavigationThreadSummary, "federation">,
  ) => {
    const failed = (message: string) => showNotice({
      id: `pr-watch-stop:${watch.watchId}`,
      title: "The watch is still running",
      message,
    });
    try {
      const federationTarget = thread?.federation?.ref.target;
      const response = await desktopApi?.manageThreadPrWatches?.({
        action: "cancel",
        backend: watch.backend,
        threadId: watch.threadId,
        ...(federationTarget ? { federationTarget } : {}),
        watchId: watch.watchId,
      });
      if (response && !response.ok) {
        // The watch ended, or is waking its thread, before the click landed.
        if (response.error.code === "not_found") {
          showNotice({
            id: `pr-watch-stop:${watch.watchId}`,
            title: "The watch already ended",
            message: response.error.message,
          });
        } else {
          failed(response.error.message);
        }
      }
    } catch (error) {
      failed(error instanceof Error ? error.message : String(error));
    }
  });
  // Watch CI arms the watch in main, as the agent tool would.
  const watchCi = useEventCallback(async (thread: NavigationThreadSummary, pr: PrSummary) => {
    const id = `pr-watch-ci:${threadSummaryIdentityKey(thread)}:${pr.url}`;
    try {
      const federationTarget = thread.federation?.ref.target;
      const response = await desktopApi?.manageThreadPrWatches?.({
        action: "watch",
        backend: thread.source,
        threadId: thread.id,
        ...(federationTarget ? { federationTarget } : {}),
        prUrl: pr.url,
      });
      if (!response) return;
      if (!response.ok) {
        showNotice({ id, title: "Couldn't watch CI", message: response.error.message });
      } else if (response.watch && !response.watch.armed) {
        showNotice({ id, title: "Not waiting for CI", message: response.watch.message });
      }
    } catch (error) {
      showNotice({
        id,
        title: "Couldn't watch CI",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
  // Merge build watches are Continue After waits.
  const watchMergeBuild = useEventCallback(async (thread: NavigationThreadSummary, pr: PrSummary) => {
    try {
      await createMergeBuildWatch(desktopApi ?? {}, thread, pr.url);
    } catch (error) {
      showNotice({
        id: `merge-build-watch:${threadSummaryIdentityKey(thread)}:${pr.url}`,
        title: "Couldn't watch the merge build",
        message: ipcErrorMessage(error),
      });
    }
  });
  const stopMergeBuild = useEventCallback(async (thread: NavigationThreadSummary, wait: ThreadDependency) => {
    try {
      await cancelMergeBuildWatches(desktopApi ?? {}, thread, [wait]);
    } catch (error) {
      showNotice({
        id: `merge-build-watch:${wait.id}`,
        title: "The merge build watch is still running",
        message: ipcErrorMessage(error),
      });
    }
  });
  return useMemo(() => ({
    ...(canManagePrWatches ? { stop, watchCi } : {}),
    ...(canContinueAfter ? { watchMergeBuild, stopMergeBuild } : {}),
  }), [canManagePrWatches, canContinueAfter, stop, watchCi, watchMergeBuild, stopMergeBuild]);
}
