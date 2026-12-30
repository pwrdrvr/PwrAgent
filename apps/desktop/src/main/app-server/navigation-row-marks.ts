import {
  buildThreadIdentityKey,
  isAppServerBackendKind,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { getMainLogger } from "../log";
import { createThreadDependencyStorage } from "../storage/desktop-runtime-storage";
import type { DesktopBackendRegistry } from "./backend-registry";
import { threadsWithOperatorRequests } from "./thread-dependency-operator-requests";

const navigationQueryLog = getMainLogger("pwragent:navigation-query");

const NO_KEYS: ReadonlySet<string> = new Set();

function readDependencyRowKeys(): { waiting: ReadonlySet<string>; review: ReadonlySet<string>; blocked: ReadonlySet<string> } {
  const keys = (rows: Array<{ backend: string; threadId: string }>) => new Set(rows
    .flatMap(({ backend, threadId }) => isAppServerBackendKind(backend) ? [buildThreadIdentityKey(backend, threadId)] : []));
  try {
    const store = createThreadDependencyStorage();
    return {
      waiting: keys(store.activeConsumers()),
      review: keys(store.deliveryReviewConsumers()),
      blocked: keys(threadsWithOperatorRequests(store.operatorHeldPrerequisites())),
    };
  } catch (error) {
    // Rows keep no Continue After marks rather than failing the listing; the
    // next dependency update re-reads.
    navigationQueryLog.warn("Continue After row marks unavailable", { error: String(error) });
    return { waiting: NO_KEYS, review: NO_KEYS, blocked: NO_KEYS };
  }
}

/**
 * Marks this owner's rows with its turn queue's held messages, its active
 * Continue After registrations, its deliveries to review, and the threads
 * that asked the operator for something another thread waits on. A peer's row keeps the marks its
 * owner set. Rows whose marks are unchanged stay the same object.
 */
export function markHeldAndWaitingRows(
  rows: NavigationThreadSummary[],
  registry: Pick<DesktopBackendRegistry, "getHeldQueuedTurnThreadKeys">,
): NavigationThreadSummary[] {
  const held = registry.getHeldQueuedTurnThreadKeys?.() ?? NO_KEYS;
  const { waiting, review, blocked } = readDependencyRowKeys();
  if (!held.size && !waiting.size && !review.size && !blocked.size
    && !rows.some((thread) => thread.queueHeld || thread.dependencyWaiting || thread.dependencyReview || thread.dependencyBlocked)) return rows;
  return rows.map((thread) => {
    if (thread.federation) return thread;
    const key = buildThreadIdentityKey(thread.source, thread.id);
    const queueHeld = held.has(key);
    const dependencyWaiting = waiting.has(key);
    const dependencyReview = review.has(key);
    const dependencyBlocked = blocked.has(key);
    if (queueHeld === (thread.queueHeld === true) && dependencyWaiting === (thread.dependencyWaiting === true)
      && dependencyReview === (thread.dependencyReview === true)
      && dependencyBlocked === (thread.dependencyBlocked === true)) return thread;
    const {
      queueHeld: _held, dependencyWaiting: _waiting, dependencyReview: _review, dependencyBlocked: _blocked, ...rest
    } = thread;
    return {
      ...rest,
      ...(queueHeld ? { queueHeld: true as const } : {}),
      ...(dependencyWaiting ? { dependencyWaiting: true as const } : {}),
      ...(dependencyReview ? { dependencyReview: true as const } : {}),
      ...(dependencyBlocked ? { dependencyBlocked: true as const } : {}),
    };
  });
}
