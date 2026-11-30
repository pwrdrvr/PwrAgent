import { useCallback } from "react";
import { SETTLE_DIRECTORY_UNPINNED_MAX_THREADS } from "@pwragent/shared/contracts/thread-settle";
import type { NavigationDirectorySummary, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { threadSummaryIdentityKey } from "./federated-thread-events";
import { readRendererFederationTarget } from "./federation-window";
import type { DesktopApi } from "./desktop-api";
import type { ResolvedThreadLink } from "./thread-links";
import type { ThreadPlacementActionOptions, ThreadPlacementUndoEntry, ThreadPlacementUndoKind, ThreadUndoAction } from "./useThreadActionUndo";
import type { useThreadNavigation } from "./useThreadNavigation";

const titles: Record<ThreadPlacementUndoKind, [string, string]> = {
  settle: ["Thread settled", "threads settled"],
  unsettle: ["Thread unsettled", "threads unsettled"],
  snooze: ["Thread snoozed", "threads snoozed"],
  wake: ["Thread woken", "threads woken"],
};

export function useThreadPlacementActions(
  api: DesktopApi | undefined,
  navigation: ReturnType<typeof useThreadNavigation>,
  pushUndo: (action: ThreadUndoAction) => void,
  openThread: (link: ResolvedThreadLink) => void,
) {
  const { setThreadSettled, setThreadSnooze, settleDirectoryUnpinned, selectedItemKey, selectedThread } = navigation;
  const undoPlacement = api?.undoThreadPlacement;
  const setViewerPin = api?.setRemoteThreadLocalPin;

  const offer = useCallback((kind: ThreadPlacementUndoKind, entries: ThreadPlacementUndoEntry[]) => {
    if (!undoPlacement || !entries.length) return;
    const count = entries.reduce((sum, entry) => sum + entry.count, 0);
    const single = count === 1 ? entries[0] : undefined;
    const groups = new Map<string, { target: ThreadPlacementUndoEntry["federationTarget"]; entries: ThreadPlacementUndoEntry[] }>();
    for (const entry of entries) {
      const target = entry.federationTarget;
      const key = target?.scope === "remote" ? target.instanceId : "";
      const group = groups.get(key);
      if (group) group.entries.push(entry);
      else groups.set(key, { target, entries: [entry] });
    }
    let selectedRestored = false;
    let singleRestored = false;
    let skipped = 0;
    let restoredCount = 0;
    const pinsToRestore = new Set<NonNullable<ThreadPlacementUndoEntry["viewerPin"]>>();
    const reopened = entries.find(({ thread }) => thread && threadSummaryIdentityKey(thread) === selectedItemKey);
    function linkFor(entry: ThreadPlacementUndoEntry | undefined): ResolvedThreadLink | undefined {
      const thread = entry?.thread;
      if (!thread) return undefined;
      return {
        backend: thread.source, threadId: thread.id, title: thread.title, inThreadList: true,
        ...(entry.federationTarget?.scope === "remote" ? { instanceId: entry.federationTarget.instanceId } : {}),
      };
    }
    pushUndo({
      title: count === 1 ? titles[kind][0] : `${count} ${titles[kind][1]}`,
      message: single?.thread?.title,
      run: async () => {
        let firstError: string | undefined;
        for (const [key, group] of groups) {
          try {
            while (group.entries.length) {
              const chunk = group.entries.slice(0, SETTLE_DIRECTORY_UNPINNED_MAX_THREADS);
              const result = await undoPlacement({
                tokens: chunk.map(({ token }) => token), federationTarget: group.target,
              });
              group.entries.splice(0, chunk.length);
              skipped += result.skipped;
              restoredCount += result.restored.length;
              const restored = new Set(result.restored.map(({ backend, threadId }) => `${backend}:${threadId}`));
              for (const entry of chunk) {
                if (!entry.thread || !restored.has(`${entry.thread.source}:${entry.thread.id}`)) continue;
                if (entry === reopened) selectedRestored = true;
                if (entry === single) singleRestored = true;
                if (entry.viewerPin) pinsToRestore.add(entry.viewerPin);
              }
            }
            groups.delete(key);
          } catch (error) {
            firstError ??= error instanceof Error ? error.message : String(error);
          }
        }
        for (const pin of pinsToRestore) {
          try {
            const result = await setViewerPin?.({ ref: pin.ref, pinnedRank: pin.rank, expectedPinnedRank: null });
            if (result?.applied === false && result.pinnedRank !== pin.rank) skipped += 1;
            pinsToRestore.delete(pin);
          } catch (error) {
            firstError ??= error instanceof Error ? error.message : String(error);
          }
        }
        const threadLink = (selectedRestored ? linkFor(reopened) : undefined)
          ?? (singleRestored ? linkFor(single) : undefined);
        if (selectedRestored && threadLink) {
          selectedRestored = false;
          openThread(threadLink);
        }
        if (firstError) return { retry: true, message: firstError, threadLink };
        return {
          message: skipped ? `${skipped === 1 ? "A thread was" : `${skipped} threads were`} changed again or the action expired.` : undefined,
          threadLink,
          undone: restoredCount > 0,
        };
      },
    });
  }, [openThread, pushUndo, selectedItemKey, setViewerPin, undoPlacement]);

  const settle = useCallback(async (thread: NavigationThreadSummary, settled: boolean, options?: ThreadPlacementActionOptions) => {
    const response = await setThreadSettled?.(thread, settled, options);
    if (response?.undoToken) {
      const entry = {
        thread, count: 1, token: response.undoToken,
        federationTarget: thread.federation?.ref.target ?? readRendererFederationTarget(),
        ...(response.viewerPinCleared && thread.federation && thread.pinnedRank
          ? { viewerPin: { ref: thread.federation.ref, rank: thread.pinnedRank } } : {}),
      };
      if (options?.undo) options.undo.push(entry);
      else offer(settled ? "settle" : "unsettle", [entry]);
    }
    return response;
  }, [offer, setThreadSettled]);

  const snooze = useCallback(async (thread: NavigationThreadSummary, until: number | null, options?: ThreadPlacementActionOptions) => {
    const response = await setThreadSnooze?.(thread, until, options);
    if (response?.undoToken) {
      const entry = {
        thread, count: 1, token: response.undoToken,
        federationTarget: thread.federation?.ref.target ?? readRendererFederationTarget(),
      };
      if (options?.undo) options.undo.push(entry);
      else offer(until === null ? "wake" : "snooze", [entry]);
    }
    return response;
  }, [offer, setThreadSnooze]);

  const settleProject = useCallback(async (
    directory: Pick<NavigationDirectorySummary, "key">,
    threads?: Parameters<NonNullable<typeof settleDirectoryUnpinned>>[1],
  ) => {
    if (!settleDirectoryUnpinned) throw new Error("Settle is unavailable in this window.");
    const federationTarget = readRendererFederationTarget();
    const response = await settleDirectoryUnpinned(directory, threads);
    if (response.undoToken && response.settled) {
      offer("settle", [{
        token: response.undoToken, count: response.settled, federationTarget,
        thread: selectedThread && threads?.some(({ backend, threadId }) =>
          backend === selectedThread.source && threadId === selectedThread.id) ? selectedThread : undefined,
      }]);
    }
    return response;
  }, [offer, selectedThread, settleDirectoryUnpinned]);

  return { offer, settle, snooze, settleProject };
}
