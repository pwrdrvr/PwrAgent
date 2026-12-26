import { useMemo } from "react";
import { operatorDependencyRequestItemKey } from "@pwragent/shared/contracts/operator-requests";
import type { ThreadDependencyOperatorRequest } from "@pwragent/shared/contracts/thread-dependencies";
import { threadTodoThreadKey } from "@pwragent/shared/contracts/thread-todos";
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";
import { truncate, type OperatorWait } from "../operator-requests/operator-waits";

/** Every seen-mark key one request answers to: one per hold behind it. */
export function dependencyRequestKeys(request: ThreadDependencyOperatorRequest): string[] {
  return [...new Set(request.waits.map(({ heldAt }) => operatorDependencyRequestItemKey(request, heldAt)))];
}

/** The threads a request blocks. One thread can hold several of its waits. */
function blockedThreads(request: ThreadDependencyOperatorRequest): string {
  const count = new Set(request.waits.map((wait) => JSON.stringify([wait.instanceId, wait.backend, wait.threadId]))).size;
  return count > 1 ? `${count} threads` : "1 thread";
}

/**
 * Requests from Continue After as rows of the operator queue, on the thread
 * that asks. A request several waits share is one row. Its key is a hold the
 * operator has seen if there is one, else its newest: a wait that joins or
 * leaves a request they saw does not make it new, and a hold recorded after
 * the request ended does.
 */
export function dependencyRequestWaits(
  requests: readonly ThreadDependencyOperatorRequest[],
  seenKeys: ReadonlySet<string>,
): OperatorWait[] {
  return requests.map((request) => {
    const target = request.instanceId ? { scope: "remote" as const, instanceId: request.instanceId } : undefined;
    const keys = dependencyRequestKeys(request);
    const identity = { backend: request.backend, threadId: request.threadId, ...(target ? { federationTarget: target } : {}) };
    return {
      ...identity,
      key: keys.find((key) => seenKeys.has(key)) ?? keys.at(-1)!,
      kind: "dependency",
      threadKey: threadTodoThreadKey(identity),
      ...(request.title ? { threadTitle: request.title } : {}),
      title: truncate(request.note.split(/\r?\n/).find((line) => line.trim())?.trim() ?? request.note),
      detail: `blocks ${blockedThreads(request)}`,
      createdAt: request.heldAt,
      dependency: request,
    } satisfies OperatorWait;
  });
}

/** Keys to add so a request the operator saw stays seen as its waits come and go. */
export function dependencyRequestKeysToSettle(
  requests: readonly ThreadDependencyOperatorRequest[],
  seenKeys: ReadonlySet<string>,
): string[] {
  return requests.flatMap((request) => {
    const keys = dependencyRequestKeys(request);
    return keys.some((key) => seenKeys.has(key)) ? keys.filter((key) => !seenKeys.has(key)) : [];
  });
}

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
