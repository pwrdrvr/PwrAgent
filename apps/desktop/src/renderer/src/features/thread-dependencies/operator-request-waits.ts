import { useMemo } from "react";
import { blockedThreads, dependencyRequestKeys } from "@pwragent/shared/dependency-request-waits";
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";
import { truncate, type OperatorWait } from "@pwragent/shared/operator-waits";

/**
 * One durable notice per request the operator has not seen. Closing it or
 * opening its thread only marks the request seen; the request stays on its
 * thread, in To-dos and in Attention until the hold ends, which also takes
 * the notice down.
 */
export function useDependencyRequestNotices(options: {
  waits: readonly OperatorWait[];
  seenKeys: ReadonlySet<string>;
  /** False until the seen marks are read, so a restart repeats nothing. */
  ready: boolean;
  enabled: boolean;
  threadTitle: (threadKey: string) => string;
  open: (wait: OperatorWait) => void;
  markSeen: (keys: readonly string[]) => void;
}): AppNoticeToastNotice[] {
  const { waits, seenKeys, ready, enabled, threadTitle, open, markSeen } = options;
  return useMemo(() => {
    if (!ready || !enabled) return [];
    return waits.flatMap((wait): AppNoticeToastNotice[] => {
      const request = wait.dependency;
      if (!request || seenKeys.has(wait.key)) return [];
      const seen = () => markSeen(dependencyRequestKeys(request));
      const title = threadTitle(wait.threadKey);
      const show = () => {
        seen();
        open(wait);
      };
      return [{
        id: `dependency-request:${wait.threadKey}:${request.note}`,
        title: "A thread is waiting on you",
        message: truncate(request.note),
        detail: title,
        threadLink: { backend: wait.backend, threadId: wait.threadId, title,
          ...(request.instanceId ? { instanceId: request.instanceId } : {}) },
        tone: "warning",
        autoDismiss: false,
        dismissLabel: "Hide notice; the request stays in its thread",
        onDismiss: seen,
        actions: [{ label: "Open request", onClick: show, tone: "primary" }],
        facts: [{ label: "Blocks", value: blockedThreads(request) }],
      }];
    });
  }, [waits, seenKeys, ready, enabled, threadTitle, open, markSeen]);
}
