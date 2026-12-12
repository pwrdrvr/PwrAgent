import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryLinkedThreadSummary } from "@pwragent/shared/factory-projection";

/** The thread that owns a Factory PR and can run its managed review. */
export type FactoryReviewTarget = {
  threadRef: string;
  backend: AppServerBackendKind;
  threadId: string;
  /** Present when a connected Federation peer owns the thread. */
  instanceId?: string;
  instanceLabel?: string;
};

export type FactoryReviewTargetSelection =
  | { kind: "thread"; target: FactoryReviewTarget }
  /** Every owning thread is on a peer that is not connected. */
  | { kind: "unreachable"; instanceLabel?: string; peerStatus: string }
  /** No thread here or on a peer owns the PR. */
  | { kind: "none" };

/**
 * Picks the thread a review of a Factory PR runs in. A review belongs to the
 * thread that owns the PR, because only that thread's managed review records
 * the coverage Factory gates on. This never names a thread to start: with no
 * owner, the caller refuses instead of reviewing somewhere else.
 *
 * Unsettled threads come before settled ones, and within each group the
 * linked-thread order (running and newest first) stands. A peer thread counts
 * only while its peer is connected.
 */
export function selectFactoryReviewTarget(
  linkedThreads: readonly FactoryLinkedThreadSummary[],
): FactoryReviewTargetSelection {
  let unreachable: { instanceLabel?: string; peerStatus: string } | undefined;
  let settledTarget: FactoryReviewTarget | undefined;
  for (const linked of linkedThreads) {
    const parsed = parseThreadUrl(linked.threadRef);
    if (!parsed?.threadId || !parsed.backend || !isAppServerBackendKind(parsed.backend)) continue;
    if (linked.instanceId && linked.peerStatus && linked.peerStatus !== "connected") {
      unreachable ??= {
        ...(linked.instanceLabel ? { instanceLabel: linked.instanceLabel } : {}),
        peerStatus: linked.peerStatus,
      };
      continue;
    }
    const target: FactoryReviewTarget = {
      threadRef: linked.threadRef,
      backend: parsed.backend,
      threadId: parsed.threadId,
      ...(linked.instanceId ? { instanceId: linked.instanceId } : {}),
      ...(linked.instanceId && linked.instanceLabel ? { instanceLabel: linked.instanceLabel } : {}),
    };
    if (!linked.settled) return { kind: "thread", target };
    settledTarget ??= target;
  }
  if (settledTarget) return { kind: "thread", target: settledTarget };
  return unreachable ? { kind: "unreachable", ...unreachable } : { kind: "none" };
}
