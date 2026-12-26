import { operatorDependencyRequestItemKey } from "./contracts/operator-requests";
import type { ThreadDependencyOperatorRequest } from "./contracts/thread-dependencies";
import { threadTodoThreadKey } from "./contracts/thread-todos";
import { truncate, type OperatorWait } from "./operator-waits";

/** Every seen-mark key one request answers to: one per hold behind it. */
export function dependencyRequestKeys(request: ThreadDependencyOperatorRequest): string[] {
  return [...new Set(request.waits.map(({ heldAt }) => operatorDependencyRequestItemKey(request, heldAt)))];
}

/** The threads a request blocks. One thread can hold several of its waits. */
export function blockedThreads(request: ThreadDependencyOperatorRequest): string {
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
