import type {
  ThreadDependency,
  ThreadDependencyCondition,
  ThreadDependencyEvidence,
} from "@pwragent/shared/contracts/thread-dependencies";
import {
  isRepairableDependencyFailure,
  threadDependencyConditionName,
  threadDependencyNeedsDeliveryReview,
} from "@pwragent/shared/contracts/thread-dependencies";
import { formatTranscriptTime } from "../../lib/transcript-time";

/**
 * A waiting `marked_done` prerequisite thread's line, from the activity its
 * owner reads for the list: "Idle since 10:41 PM · not marked done", and
 * when PwrAgent told that thread about the wait. A peer's thread has no
 * activity here and shows only when it was told. Undefined otherwise (a
 * subject, or a peer's thread not yet told), where the stored reason stands.
 */
export function describeMarkedDonePrerequisite(evidence: ThreadDependencyEvidence | undefined, now = Date.now()): string | undefined {
  if (evidence?.state !== "waiting" || evidence.condition.when !== "marked_done") return undefined;
  const activity = evidence.prerequisiteActivity;
  if (!activity) return evidence.notifiedAt !== undefined ? `Not marked done · told at ${formatTranscriptTime(evidence.notifiedAt, now)}` : undefined;
  const state = activity.working ? "Working"
    : activity.lastTurnEndedAt !== undefined ? `Idle since ${formatTranscriptTime(activity.lastTurnEndedAt, now)}` : "Idle";
  const told = evidence.notifiedAt !== undefined ? ` · told at ${formatTranscriptTime(evidence.notifiedAt, now)}` : "";
  return `${state} · not marked done${told}`;
}

/**
 * Why a waiting `marked_done` prerequisite is not done yet, as its thread
 * recorded it: "Waiting on you since 10:46 AM" when only the operator can
 * unblock it, "Held since 10:46 AM" otherwise. Undefined without a hold.
 */
export function describeMarkedDoneHold(evidence: ThreadDependencyEvidence | undefined, now = Date.now()):
  { lead: string; note: string; blockedOnOperator: boolean } | undefined {
  const hold = evidence?.state === "waiting" && evidence.condition.when === "marked_done" ? evidence.hold : undefined;
  if (!hold) return undefined;
  const blockedOnOperator = hold.blockedOn === "operator";
  const since = formatTranscriptTime(hold.heldAt, now);
  return { lead: blockedOnOperator ? `Waiting on you since ${since}` : `Held since ${since}`, note: hold.note, blockedOnOperator };
}

export const ACTIVE_DEPENDENCY_STATUSES = new Set<ThreadDependency["status"]>(["waiting", "ready", "dispatching"]);

export const dependencyThreadKey = (value: { backend: string; threadId: string }): string =>
  JSON.stringify([value.backend, value.threadId]);

/** Evidence is stored in condition order; ignore a slot that names another thread. */
export function evidenceFor(dependency: ThreadDependency, index: number): ThreadDependencyEvidence | undefined {
  const evidence = dependency.evidence[index];
  const condition = dependency.conditions[index];
  return evidence && condition && dependencyThreadKey(evidence.condition) === dependencyThreadKey(condition)
    && evidence.condition.when === condition.when
    ? evidence : undefined;
}

/** An admitted continuation whose delivery cannot be confirmed; only the operator can retire it. */
export const needsDeliveryReview = (dependency: ThreadDependency): boolean =>
  threadDependencyNeedsDeliveryReview(dependency);

/** Uncertain deliveries that share one exact error, which is how the operator reviews them. */
export type DeliveryReviewGroup = {
  error: string;
  /** The error without the "needs review" lead every claim carries. */
  cause: string;
  items: ThreadDependency[];
};

const REVIEW_LEAD = "Continuation delivery needs review: ";

/** Groups uncertain deliveries by exact error: the largest group first, then the oldest. */
export function groupDeliveryReviews(dependencies: readonly ThreadDependency[]): DeliveryReviewGroup[] {
  const groups = new Map<string, ThreadDependency[]>();
  for (const dependency of dependencies) {
    if (!needsDeliveryReview(dependency)) continue;
    const items = groups.get(dependency.error!);
    if (items) items.push(dependency);
    else groups.set(dependency.error!, [dependency]);
  }
  return [...groups].map(([error, items]) => ({
    error,
    cause: error.startsWith(REVIEW_LEAD) ? error.slice(REVIEW_LEAD.length) : error,
    items: [...items].sort((left, right) => left.createdAt - right.createdAt),
  })).sort((left, right) => right.items.length - left.items.length
    || left.items[0]!.createdAt - right.items[0]!.createdAt);
}

export const isRepairWait = (dependency: ThreadDependency): boolean =>
  dependency.status === "ready" && dependency.outcome === "failure" && isRepairableDependencyFailure(dependency);

/** Ready to resume only to report a failed prerequisite; dependent work stays blocked. */
export const isFailureReport = (dependency: ThreadDependency): boolean =>
  dependency.status === "ready" && dependency.outcome === "failure" && !isRepairableDependencyFailure(dependency);

/** A prerequisite's display name: its subject, its saved title, its CI run, or its id. */
export function conditionName(condition: Pick<ThreadDependencyCondition, "subject" | "title" | "threadId" | "ciRun" | "localFile">): string {
  return threadDependencyConditionName(condition) || condition.threadId;
}
