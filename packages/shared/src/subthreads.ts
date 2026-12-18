import {
  buildThreadIdentityKey,
  type NavigationThreadSummary,
} from "./contracts/navigation";
import { federatedThreadIdentityKey } from "./contracts/federation";
import { compareThreadIdentity } from "./thread-pins";

type SubthreadParent = Pick<NavigationThreadSummary, "subthreadOrder">;
type SubthreadChild = Pick<NavigationThreadSummary, "id" | "createdAt">;
type ParentLinkedThread = Pick<
  NavigationThreadSummary,
  | "federation"
  | "id"
  | "parentThreadBackend"
  | "parentThreadId"
  | "parentThreadInstanceId"
  | "source"
>;

/**
 * Resolve a child's parent identity across providers. New relationships carry
 * `parentThreadBackend`; older persisted cross-provider links only have the
 * parent id, so they fall back to a unique id match after the historical
 * same-provider lookup. An ambiguous legacy id stays top-level rather than
 * attaching to the wrong provider's thread.
 */
export function resolveThreadParentKey<T extends ParentLinkedThread>(
  thread: T,
  threadsByKey: ReadonlyMap<string, T>,
): string | undefined {
  const parentThreadId = thread.parentThreadId?.trim();
  if (!parentThreadId) {
    return undefined;
  }

  const parentBackend = thread.parentThreadBackend ?? thread.source;
  const parentTarget = thread.parentThreadInstanceId
    ? {
        scope: "remote" as const,
        instanceId: thread.parentThreadInstanceId,
      }
    : thread.federation?.ref.target;
  if (parentTarget) {
    const federatedKey = federatedThreadIdentityKey({
      backend: parentBackend,
      target: parentTarget,
      threadId: parentThreadId,
    });
    if (threadsByKey.has(federatedKey)) {
      return federatedKey;
    }
  }

  const explicitKey = buildThreadIdentityKey(parentBackend, parentThreadId);
  if (threadsByKey.has(explicitKey) || thread.parentThreadBackend) {
    return explicitKey;
  }

  let legacyMatch: string | undefined;
  for (const [threadKey, candidate] of threadsByKey) {
    if (candidate.id !== parentThreadId) {
      continue;
    }
    if (legacyMatch) {
      return undefined;
    }
    legacyMatch = threadKey;
  }
  return legacyMatch;
}

export function compareUnrankedSubthreads(left: SubthreadChild, right: SubthreadChild): number {
  return (right.createdAt ?? 0) - (left.createdAt ?? 0) || compareThreadIdentity(left, right);
}

/**
 * Order a parent's child threads for display. Children explicitly listed in the
 * parent's `subthreadOrder` come first, in that order; any remaining children
 * fall back to newest-first by `createdAt`. This is the single source of truth
 * shared by the sidebar list views and the navigation hook so the "born here,
 * stays here" tray order stays consistent.
 */
export function sortSubthreadSummaries<T extends SubthreadChild>(
  parent: SubthreadParent,
  children: T[],
): T[] {
  const order = new Map(
    (parent.subthreadOrder ?? []).map((threadId, index) => [threadId, index]),
  );
  return [...children].sort((left, right) => {
    const leftRank = order.get(left.id);
    const rightRank = order.get(right.id);
    if (leftRank !== rightRank) {
      return (
        (leftRank ?? Number.MAX_SAFE_INTEGER) -
        (rightRank ?? Number.MAX_SAFE_INTEGER)
      );
    }
    return compareUnrankedSubthreads(left, right);
  });
}

/**
 * Return a new child-id order with `newId` placed immediately after `sourceId`.
 * When `sourceId` is not in the list — i.e. the source card is the group root
 * rather than a sibling child — `newId` is prepended so the new child lands at
 * the top of the tray, directly below the root card. Any pre-existing instance
 * of `newId` is removed first so repeated inserts stay idempotent.
 */
export function insertSubthreadIdAfter(
  orderedChildIds: string[],
  sourceId: string,
  newId: string,
): string[] {
  const withoutNew = orderedChildIds.filter((id) => id !== newId);
  const sourceIndex = withoutNew.indexOf(sourceId);
  if (sourceIndex === -1) {
    return [newId, ...withoutNew];
  }
  return [
    ...withoutNew.slice(0, sourceIndex + 1),
    newId,
    ...withoutNew.slice(sourceIndex + 1),
  ];
}
