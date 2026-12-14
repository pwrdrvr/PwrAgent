import { COMBINED_DELIVERY_MAX_MESSAGES, COMBINED_DELIVERY_MAX_TEXT_CHARS } from "@pwragent/owner-core/thread-turn-queue";
import type { AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import {
  MAX_DEPENDENCY_COALESCE_WINDOW_MS,
  threadDependencyConditionName,
  threadDependencyConditionPhrase,
  threadDependencyDeliveryTarget,
  type ThreadDependency,
} from "@pwragent/shared/contracts/thread-dependencies";
import {
  THREAD_DEPENDENCY_PROMPT_ANY_MET,
  THREAD_DEPENDENCY_PROMPT_COALESCED_SUFFIX,
  THREAD_DEPENDENCY_PROMPT_FAILED,
  THREAD_DEPENDENCY_PROMPT_INTRO,
  THREAD_DEPENDENCY_PROMPT_PLAN_LEAD,
  THREAD_DEPENDENCY_PROMPT_UNSTARTED_PLAN_LEAD,
} from "@pwragent/shared/contracts/thread-system-messages";
import { mergeCausalMessagingContext } from "@pwragent/shared/messaging-causal-context";
import { describeCiRunObservation } from "./thread-dependency-ci-runs";
import { describeMergeBuildObservation } from "./thread-dependency-merge-builds";

/** Shown while ready agent waits briefly wait to batch with sibling waits on the same thread. */
export const COALESCING_ADMISSION = "Coalescing with other waiting dependencies.";

/**
 * Whether an agent dependency can share a coalesced wake turn with other
 * ready waits targeting the same thread. Compaction recovery hooks steer a
 * live turn, operator reminders raise to-do cards, and resource checkouts
 * carry single-grant lease verification.
 */
export function isCoalesceableAgentDependency(item: Pick<ThreadDependency, "deliver" | "conditions">): boolean {
  return threadDependencyDeliveryTarget(item) === "agent"
    && item.conditions[0]?.when !== "compaction_completed"
    && item.conditions[0]?.resourceCheckout === undefined;
}

/**
 * Computes how long (in ms) ready agent waits on one consumer thread should
 * wait before flushing together as a single coalesced wake turn.
 *
 * Rules:
 * - Returns `0` (flush immediately) when there are no other `waiting`
 *   coalesceable agent dependencies on the same consumer thread.
 * - Returns `0` when any ready wait explicitly opted out (`coalesceWindowMs === 0`).
 * - Otherwise uses the tightest explicit positive `coalesceWindowMs` on the
 *   ready waits, falling back to `defaultWindowMs`, clamped to
 *   `[0, MAX_DEPENDENCY_COALESCE_WINDOW_MS]`.
 * - The deadline is anchored to `firstReadyAt` (non-sliding) so a continuous
 *   trickle of completions can never starve delivery indefinitely.
 */
export function resolveDependencyCoalesceDelayMs(params: {
  readyWaits: readonly Pick<ThreadDependency, "coalesceWindowMs">[];
  waitingSiblingsCount: number;
  defaultWindowMs: number;
  firstReadyAt: number;
  now: number;
}): number {
  const { readyWaits, waitingSiblingsCount, defaultWindowMs, firstReadyAt, now } = params;
  if (readyWaits.length === 0 || waitingSiblingsCount <= 0) return 0;
  let explicitMin: number | undefined;
  for (const wait of readyWaits) {
    if (wait.coalesceWindowMs === 0) return 0;
    if (typeof wait.coalesceWindowMs === "number" && Number.isFinite(wait.coalesceWindowMs) && wait.coalesceWindowMs > 0) {
      explicitMin = explicitMin === undefined ? wait.coalesceWindowMs : Math.min(explicitMin, wait.coalesceWindowMs);
    }
  }
  const rawWindow = explicitMin ?? defaultWindowMs;
  if (!Number.isFinite(rawWindow) || rawWindow <= 0) return 0;
  const windowMs = Math.min(Math.floor(rawWindow), MAX_DEPENDENCY_COALESCE_WINDOW_MS);
  const anchor = Number.isFinite(firstReadyAt) ? Math.min(firstReadyAt, now) : now;
  const deadline = anchor + windowMs;
  return now >= deadline ? 0 : deadline - now;
}

/**
 * Orders ready waits deterministically (oldest `createdAt`, then `id`) and
 * picks the prefix that fits within one combined delivery's message and text
 * caps. Always selects at least the first wait when `readyWaits` is nonempty.
 */
export function selectCoalescedDeliveryBatch(
  readyWaits: readonly ThreadDependency[],
  estimateChars: (item: ThreadDependency) => number,
): ThreadDependency[] {
  if (readyWaits.length <= 1) return [...readyWaits];
  const ordered = [...readyWaits].sort((left, right) =>
    left.createdAt !== right.createdAt ? left.createdAt - right.createdAt : left.id.localeCompare(right.id),
  );
  const batch: ThreadDependency[] = [];
  let chars = 0;
  for (const item of ordered) {
    const itemChars = Math.max(0, estimateChars(item));
    if (
      batch.length > 0
      && (batch.length >= COMBINED_DELIVERY_MAX_MESSAGES || chars + itemChars > COMBINED_DELIVERY_MAX_TEXT_CHARS)
    ) {
      break;
    }
    batch.push(item);
    chars += itemChars;
  }
  return batch;
}

/**
 * Formats one combined wake prompt when multiple ready dependencies target the
 * same consumer thread. Falls back to `formatSingle` for a single claim.
 */
export function buildCoalescedDependencyPrompt(
  claims: readonly ThreadDependency[],
  formatSingle: (item: ThreadDependency) => string,
): string {
  if (claims.length <= 1) return claims[0] ? formatSingle(claims[0]) : "";
  const sections = claims.map((item, index) => {
    const satisfied = item.outcome === "success";
    const statusLabel = satisfied ? "met" : "failed";
    const heading = satisfied
      ? item.mode === "any" ? THREAD_DEPENDENCY_PROMPT_ANY_MET : `prerequisites met (all of ${item.conditions.length})`
      : THREAD_DEPENDENCY_PROMPT_FAILED;
    const evidenceLines = item.evidence.flatMap((entry) => {
      const label = threadDependencyConditionName(entry.condition);
      const name = label ? `"${label}"` : `Thread ${entry.condition.threadId}`;
      return [
        `- ${name} ${threadDependencyConditionPhrase(entry.condition)}: ${entry.reason}${entry.prUrl ? `; PR: ${entry.prUrl}` : ""}${entry.headSha ? `; observed head: ${entry.headSha}` : ""}${entry.condition.ciRun ? `; run: ${entry.condition.ciRun.url}` : ""}`,
        ...entry.ciRun && entry.state !== "waiting" ? describeCiRunObservation(entry.ciRun) : [],
        ...entry.mergeBuild && entry.state !== "waiting" ? describeMergeBuildObservation(entry.mergeBuild) : [],
      ];
    });
    const planLines = satisfied
      ? item.continuation
        ? [THREAD_DEPENDENCY_PROMPT_PLAN_LEAD, item.continuation]
        : ["Continue the previously authorized work."]
      : [
          "Report the prerequisite failure. Do not bypass the dependency or begin dependent work; repair only if the operator already authorized it.",
          ...(item.continuation ? [THREAD_DEPENDENCY_PROMPT_UNSTARTED_PLAN_LEAD, item.continuation] : []),
        ];
    const footer = `Dependency ${item.id} (mode ${item.mode}, outcome ${item.outcome}); prerequisites: ${item.conditions.map((condition) => condition.ciRun
      ? `${condition.ciRun.url} (${condition.when})`
      : condition.localFile ? `${condition.localFile.path} (${condition.when})`
      : condition.subject !== undefined
      ? `"${condition.subject}" (${condition.when})`
      : `${condition.backend}:${condition.threadId}${condition.target ? ` on ${condition.target.instanceId}` : ""} (${condition.when})`).join(", ")}.`;
    return [
      `${index + 1}. [${statusLabel}] ${heading}:`,
      ...evidenceLines,
      ...planLines,
      footer,
    ].join("\n");
  });

  const hasLocalFile = claims.some((item) => item.conditions.some((condition) => condition.localFile));
  const hasCiRun = claims.some((item) => item.conditions.some((condition) => condition.ciRun));
  const hasFailedMergeBuild = claims.some((item) =>
    item.outcome !== "success" && item.conditions.some((condition) => condition.when === "merge_build"));
  const hasFollowedFailedMergeBuild = claims.some((item) =>
    item.outcome !== "success" && item.evidence.some((entry) => entry.condition.when === "merge_build" && entry.mergeBuild?.followedSha));

  return [
    `${THREAD_DEPENDENCY_PROMPT_INTRO}${claims.length}${THREAD_DEPENDENCY_PROMPT_COALESCED_SUFFIX}.`,
    "",
    sections.join("\n\n"),
    "",
    "Handle all coalesced dependencies above in this turn.",
    "Recheck any prerequisite heads before using them; a new commit can arrive after this notification.",
    "Do not poll these dependencies or start a Job Monitor for them.",
    ...(hasLocalFile
      ? ["A local_file marker is only a signal to inspect the watcher. Verify its actual result before reporting a conclusion."]
      : []),
    ...(hasCiRun
      ? ["A CI run wait is one-shot. To continue after the run's next milestone, register a new ci_run wait. PwrAgent never approves a deployment; the operator does."]
      : []),
    ...(hasFailedMergeBuild
      ? ["A merge build ran on the target branch after its PR merged, so a failure there may come from that PR combined with others merged before it. Read the failed checks' logs, compare with the target branch's previous build, and report what broke and which change likely caused it. Fix it only in a new branch and PR, and only if the operator already authorized that."]
      : []),
    ...(hasFollowedFailedMergeBuild
      ? ["A newer push cancelled the merge commit's own build, so these checks are from a later commit on the branch. A failure may come from a change pushed after that merge."]
      : []),
  ].join("\n");
}

/**
 * Builds the `AppServerThreadMessageOrigin` for a single or coalesced batch of
 * dependency claims. For a coalesced batch, narrows causal messaging provenance
 * across all members and records every member's `dependencyId` in
 * `deliveredMessages` so crash-recovery receipts and queue delivery progress
 * settle every dependency in the batch.
 */
export function buildCoalescedMessageOrigin(claims: readonly ThreadDependency[]): AppServerThreadMessageOrigin {
  const head = claims[0]!;
  if (claims.length <= 1) {
    return {
      kind: "pwragent",
      dependencyId: head.id,
      ...(head.causalMessagingSource ? { causalMessagingSource: head.causalMessagingSource } : {}),
      ...(head.causalMessagingAmbiguous ? { causalMessagingAmbiguous: true } : {}),
    };
  }
  return {
    kind: "pwragent",
    dependencyId: head.id,
    ...mergeCausalMessagingContext([...claims]),
    deliveredMessages: claims.map((claim) => ({
      origin: {
        kind: "pwragent",
        dependencyId: claim.id,
        ...(claim.causalMessagingSource ? { causalMessagingSource: claim.causalMessagingSource } : {}),
        ...(claim.causalMessagingAmbiguous ? { causalMessagingAmbiguous: true } : {}),
      },
      receivedAt: claim.updatedAt,
      inputItemCount: 1,
    })),
  };
}

/**
 * Extracts every unique dependency id carried by a wake message origin,
 * including coalesced batches that were subsequently combined inside the
 * thread turn queue (nested `deliveredMessages`).
 */
export function extractDeliveryDependencyIds(origin: AppServerThreadMessageOrigin | undefined): string[] {
  if (!origin) return [];
  const ids = new Set<string>();
  const visit = (current: AppServerThreadMessageOrigin | undefined, depth: number): void => {
    if (!current || depth > 4) return;
    if (current.dependencyId) ids.add(current.dependencyId);
    for (const member of current.deliveredMessages ?? []) {
      visit(member.origin, depth + 1);
    }
  };
  visit(origin, 0);
  return [...ids];
}
