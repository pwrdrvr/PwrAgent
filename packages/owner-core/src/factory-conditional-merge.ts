import type {
  FactoryMergeMethod,
  MergeFactoryPrToolArgs,
  PwrAgentFactoryErrorCode,
} from "@pwragent/shared/contracts/factory-tools";
import type { OperatorFocusSnapshot } from "@pwragent/shared/contracts/star-map-tools";
import type {
  FactoryApprovalRecord,
  FactoryConditionalMergeGate,
  FactoryMergeAssessment,
  FactoryPolicy,
  FactoryPrMergeableState,
  FactoryRiskBand,
} from "@pwragent/shared/factory-autopilot";
import { sensitiveKind } from "@pwragent/shared/factory-landing-risk";
import { isFactoryBotAuthor } from "@pwragent/shared/factory-projection";
import { isSmallFactoryChange } from "@pwragent/shared/factory-proof";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import type { FactoryAutopilotGuardState } from "./factory-autopilot-engine";
import { matchAlwaysHumanPaths } from "./factory-policy";

export interface ImmediateMergePrObservation {
  repository: string;
  prNumber: number;
  lifecycle: "open" | "closed" | "merged";
  draft: boolean;
  headSha?: string;
  /** Head SHA that `checksState` was observed for; must match `expectedHeadSha`. */
  checksHeadOid?: string;
  mergeableState?: FactoryPrMergeableState;
  checksState?: "passed" | "failed" | "pending" | "absent" | "conflict";
  reviewDecision?: "approved" | "changes_requested" | "review_required";
  /** True iff a settled independent review covers `headSha` (exact or verified substantial coverage). */
  independentReviewCoversHead: boolean;
  /** Number of unresolved blockers/findings on reviews covering `headSha`. */
  openReviewBlockers: number;
}

export type ImmediateMergeGateResult =
  | {
      allowed: true;
      repository: string;
      prNumber: number;
      headSha: string;
      method: FactoryMergeMethod;
    }
  | {
      allowed: false;
      code: PwrAgentFactoryErrorCode;
      reason: string;
    };

function normalizeRepoSlug(value: string): string {
  return value.trim().toLowerCase().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
}

/**
 * Strict owner-side safety gate for immediate spoken merge (`merge_factory_pr`).
 *
 * Non-negotiable invariants:
 * - Binds strictly to `(repository, prNumber, expectedHeadSha)` from the live
 *   `OperatorFocusSnapshot` with `view === "factory"`.
 * - Refuses if no PR is focused, if focus moved, or if live `headSha` moved
 *   after focus (e.g. a push landed).
 * - Refuses if CI is not green at `expectedHeadSha`.
 * - Refuses if settled independent review does not cover `expectedHeadSha` with
 *   zero open blockers.
 * - Never accepts camera cues as merge authorization.
 */
export function evaluateImmediateFactoryMergeGate(input: {
  args: MergeFactoryPrToolArgs;
  focus: OperatorFocusSnapshot | undefined;
  livePr: ImmediateMergePrObservation | undefined;
  guards: Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">;
}): ImmediateMergeGateResult {
  const { args, focus, livePr, guards } = input;
  const expectedHead = args.expectedHeadSha.trim().toLowerCase();
  if (!isGitObjectId(expectedHead) || /^0+$/.test(expectedHead)) {
    return {
      allowed: false,
      code: "invalid_arguments",
      reason: "expectedHeadSha must be a full non-zero Git commit SHA.",
    };
  }

  if (
    !focus
    || focus.view !== "factory"
    || !focus.factory?.focusedPr
    || (focus.factory.mode !== "queue" && focus.factory.mode !== "board" && focus.factory.mode !== "walkthrough")
  ) {
    return {
      allowed: false,
      code: "focus_required",
      reason: "No pull request is currently focused in the Factory window. Focus the pull request on screen before merging.",
    };
  }

  const focusedPr = focus.factory.focusedPr;
  const focusedRepo = focus.factory.repository ? normalizeRepoSlug(focus.factory.repository) : undefined;
  const requestedRepo = normalizeRepoSlug(args.repository);
  if (!focusedRepo || focusedRepo !== requestedRepo) {
    return {
      allowed: false,
      code: "focus_mismatch",
      reason: `Factory focus is on ${focus.factory.repository ?? "no repository"}, not ${args.repository}.`,
    };
  }
  if (focusedPr.number !== args.prNumber) {
    return {
      allowed: false,
      code: "focus_mismatch",
      reason: `Factory focus is on PR #${focusedPr.number}, not PR #${args.prNumber}.`,
    };
  }
  if (args.confirmedPrNumber !== undefined && args.confirmedPrNumber !== args.prNumber) {
    return {
      allowed: false,
      code: "focus_mismatch",
      reason: `Spoken confirmation named PR #${args.confirmedPrNumber}, which does not match focused PR #${args.prNumber}.`,
    };
  }
  const focusedHead = focusedPr.headSha?.trim().toLowerCase();
  if (!focusedHead) {
    return {
      allowed: false,
      code: "stale_head",
      reason: `Focused PR #${args.prNumber} has no confirmed head SHA on screen yet. Refresh Factory evidence before merging.`,
    };
  }
  if (focusedHead !== expectedHead) {
    return {
      allowed: false,
      code: "stale_head",
      reason: `Focused PR #${args.prNumber} is now at ${focusedHead.slice(0, 7)}, not expected ${expectedHead.slice(0, 7)}.`,
    };
  }

  if (!livePr) {
    return {
      allowed: false,
      code: "not_found",
      reason: `Pull request #${args.prNumber} could not be confirmed on ${args.repository}.`,
    };
  }
  if (normalizeRepoSlug(livePr.repository) !== requestedRepo) {
    return {
      allowed: false,
      code: "focus_mismatch",
      reason: `Observed PR #${args.prNumber} belongs to ${livePr.repository}, not ${args.repository}.`,
    };
  }
  if (livePr.lifecycle !== "open") {
    return {
      allowed: false,
      code: "policy_blocked",
      reason: `Pull request #${args.prNumber} is already ${livePr.lifecycle}.`,
    };
  }
  if (livePr.draft) {
    return {
      allowed: false,
      code: "policy_blocked",
      reason: `Pull request #${args.prNumber} is still a draft.`,
    };
  }
  const liveHead = livePr.headSha?.trim().toLowerCase();
  if (!liveHead || liveHead !== expectedHead) {
    return {
      allowed: false,
      code: "stale_head",
      reason: `Pull request #${args.prNumber} head moved from ${expectedHead.slice(0, 7)} to ${liveHead?.slice(0, 7) ?? "unknown"} after it was focused. Re-check checks and review before merging.`,
    };
  }
  if (livePr.mergeableState === "conflicting" || livePr.mergeableState === "dirty") {
    return {
      allowed: false,
      code: "policy_blocked",
      reason: `Pull request #${args.prNumber} has merge conflicts.`,
    };
  }
  if (guards.handsOff) {
    return {
      allowed: false,
      code: "policy_blocked",
      reason: "Blocked by project Forge Automation hands-off rule.",
    };
  }
  if (guards.mergeHeld) {
    return {
      allowed: false,
      code: "policy_blocked",
      reason: "Blocked by an active Continue After merge hold.",
    };
  }
  if (guards.forgeAutomationPaused) {
    return {
      allowed: false,
      code: "policy_blocked",
      reason: "Forge Automation is paused or disallows merging this branch.",
    };
  }
  const checksAnchoredAtHead = Boolean(livePr.checksHeadOid)
    && livePr.checksHeadOid!.trim().toLowerCase() === expectedHead;
  if (!checksAnchoredAtHead || livePr.checksState !== "passed") {
    return {
      allowed: false,
      code: "ci_not_green",
      reason: !checksAnchoredAtHead
        ? `CI checks have not been observed for commit ${expectedHead.slice(0, 7)}.`
        : livePr.checksState === "failed"
          ? `CI checks are failing at ${expectedHead.slice(0, 7)}.`
          : livePr.checksState === "pending"
            ? `CI checks are still running at ${expectedHead.slice(0, 7)}.`
            : `CI checks have not passed at ${expectedHead.slice(0, 7)}.`,
    };
  }
  if (livePr.reviewDecision === "changes_requested") {
    return {
      allowed: false,
      code: "review_required",
      reason: `Pull request #${args.prNumber} has requested changes on GitHub.`,
    };
  }
  if (!livePr.independentReviewCoversHead) {
    return {
      allowed: false,
      code: "review_required",
      reason: `No settled independent review covers commit ${expectedHead.slice(0, 7)}.`,
    };
  }
  if (livePr.openReviewBlockers > 0) {
    return {
      allowed: false,
      code: "review_required",
      reason: `Pull request #${args.prNumber} still has ${livePr.openReviewBlockers} open review ${livePr.openReviewBlockers === 1 ? "blocker" : "blockers"}.`,
    };
  }

  return {
    allowed: true,
    repository: args.repository,
    prNumber: args.prNumber,
    headSha: expectedHead,
    method: args.method ?? "squash",
  };
}

export type ConditionalMergeViolationKind =
  | "turn_failed"
  | "pr_closed"
  | "pr_draft"
  | "merge_conflict"
  | "ci_failed"
  | "review_blocker"
  | "always_human_path"
  | "severe_impact"
  | "risk_exceeds_policy"
  | "guard_blocked";

export interface ConditionalMergeObservation {
  turnOutcome?: "running" | "completed" | "failed" | "interrupted" | "cancelled" | "archived";
  lifecycle?: "open" | "closed" | "merged";
  draft?: boolean;
  headOid?: string;
  checksHeadOid?: string;
  checksState?: "passed" | "failed" | "pending" | "absent" | "conflict";
  mergeableState?: FactoryPrMergeableState;
  reviewDecision?: "approved" | "changes_requested" | "review_required";
  independentReviewCoversHead?: boolean;
  openReviewBlockers?: number;
  /** True while a live managed review is already running on this PR. */
  liveReviewRunning?: boolean;
  /** True while another linked agent turn is actively modifying this PR. */
  agentRunning?: boolean;
  changedFiles?: readonly string[];
  assessmentImpact?: "limited" | "disruptive" | "severe" | "unknown";
  riskBand?: FactoryRiskBand;
  baseOid?: string;
  baseBranch?: string;
  labels?: string[];
  stackReady?: boolean;
  requiredChecks?: readonly string[];
  successfulChecks?: readonly string[];
  approvals?: readonly FactoryApprovalRecord[];
  assessment?: FactoryMergeAssessment;
  requirementsError?: string;
  publicationAuthority?: "observe" | "auto_low" | "blocked";
}

export type ConditionalMergeEvaluation =
  | {
      outcome: "noop";
    }
  | {
      outcome: "wait";
      nextStatus: "waiting_turn" | "waiting_review_and_ci";
      targetHeadOid?: string;
      needsIndependentReview?: boolean;
      recommendation?: "merge" | "human_review";
      reason: string;
    }
  | {
      outcome: "merge";
      headOid: string;
      prNumber: number;
      prUrl: string;
      method: FactoryMergeMethod;
    }
  | {
      outcome: "cancel";
      targetHeadOid?: string;
      reason: string;
    }
  | {
      outcome: "abort";
      violationKind: ConditionalMergeViolationKind;
      targetHeadOid?: string;
      reason: string;
    };

export function failedTurnDecision(
  gate: FactoryConditionalMergeGate,
  outcome: ConditionalMergeObservation["turnOutcome"],
  headOid?: string,
): Extract<ConditionalMergeEvaluation, { outcome: "abort" }> | undefined {
  if (gate.status !== "waiting_turn" || (outcome !== "failed" && outcome !== "interrupted"
    && outcome !== "cancelled" && outcome !== "archived")) return undefined;
  return {
    outcome: "abort",
    violationKind: "turn_failed",
    targetHeadOid: headOid ?? gate.targetHeadOid,
    reason: `Follow-up turn ended with status "${outcome}" before merge readiness.`,
  };
}

export function conditionalHumanSeats(observation: ConditionalMergeObservation, policy: FactoryPolicy) {
  const band = observation.riskBand;
  const configured = band && policy.seats.byBand[band];
  const requiredHumanSeats = band && configured !== undefined && [0, 1, 2].includes(configured)
    ? configured : undefined;
  const actors = new Set<string>();
  for (const approval of observation.approvals ?? []) {
    if (approval.actorKind !== "human" || approval.source !== "github" || approval.directedRun
      || approval.commitOid.toLowerCase() !== observation.headOid?.toLowerCase()) continue;
    const actor = approval.actor.trim().toLowerCase();
    if (actor && !isFactoryBotAuthor(actor)) actors.add(actor);
  }
  return { requiredHumanSeats, filledHumanSeats: observation.approvals ? actors.size : undefined };
}

function smallDocumentationOrTestChange(
  assessment: FactoryMergeAssessment,
  changedFiles: readonly string[],
  policy: FactoryPolicy,
): boolean {
  const paths = new Set(changedFiles);
  const files = assessment.files;
  if (paths.size !== changedFiles.length) return false;
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    for (const path of file.previousPath ? [file.path, file.previousPath] : [file.path]) {
      if (!paths.delete(path) || !/(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[a-z]+$|\.(mdx?|rst)$/i.test(path)
        || /(^|\/)(\.github|\.gitlab|ci|release|migrations?|auth|polic(?:y|ies)|dependencies)([./_-]|$)/i.test(path)) return false;
    }
    if (![file.additions, file.deletions].every((count) => Number.isSafeInteger(count) && count >= 0)) return false;
    additions += file.additions;
    deletions += file.deletions;
  }
  return paths.size === 0 && additions === assessment.additions && deletions === assessment.deletions
    && additions + deletions > 0 && isSmallFactoryChange(files, additions + deletions, policy.riskRouting);
}

/**
 * Both a scheduled follow-up and a PR Late publication need a current
 * low-risk assessment, human seats, settled review, verified CI and clear
 * guards. A publication also pins its revision and needs explicit opt-in.
 * Observation can recommend a merge without returning the merge action.
 */
export function evaluateConditionalMergeGate(input: {
  gate: FactoryConditionalMergeGate;
  observation: ConditionalMergeObservation;
  policy: FactoryPolicy;
  guards: Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">;
}): ConditionalMergeEvaluation {
  const { gate, observation, policy, guards } = input;
  if (
    gate.status === "merged"
    || gate.status === "queued"
    || gate.status === "aborted"
    || gate.status === "cancelled"
    || gate.status === "merging"
  ) {
    return { outcome: "noop" };
  }

  if (observation.lifecycle === "merged") {
    return {
      outcome: "cancel",
      targetHeadOid: observation.headOid ?? gate.targetHeadOid,
      reason: `Pull request #${gate.prNumber} was already merged.`,
    };
  }
  if (observation.lifecycle === "closed") {
    return {
      outcome: "abort",
      violationKind: "pr_closed",
      targetHeadOid: observation.headOid ?? gate.targetHeadOid,
      reason: `Pull request #${gate.prNumber} is already closed.`,
    };
  }

  if (gate.status === "waiting_turn") {
    const failure = failedTurnDecision(gate, observation.turnOutcome, observation.headOid);
    if (failure) return failure;
    if (observation.turnOutcome !== "completed") {
      return {
        outcome: "wait",
        nextStatus: "waiting_turn",
        targetHeadOid: observation.headOid ?? gate.targetHeadOid,
        reason: "Waiting for follow-up turn to complete cleanly.",
      };
    }
  }

  const targetHead = observation.headOid?.trim().toLowerCase();
  if (!targetHead || !isGitObjectId(targetHead) || /^0+$/.test(targetHead)) {
    return {
      outcome: "wait",
      nextStatus: "waiting_review_and_ci",
      reason: "Waiting to observe the resulting head commit after the follow-up turn.",
    };
  }

  if (observation.draft) {
    return {
      outcome: "abort",
      violationKind: "pr_draft",
      targetHeadOid: targetHead,
      reason: `Pull request #${gate.prNumber} is a draft and cannot auto-merge.`,
    };
  }

  if (observation.mergeableState === "conflicting" || observation.mergeableState === "dirty") {
    return {
      outcome: "abort",
      violationKind: "merge_conflict",
      targetHeadOid: targetHead,
      reason: `Pull request #${gate.prNumber} has merge conflicts at ${targetHead.slice(0, 7)}.`,
    };
  }

  if (guards.handsOff !== false || guards.mergeHeld !== false || guards.forgeAutomationPaused !== false) {
    const reason = guards.handsOff
      ? "Blocked by repository hands-off rule."
      : guards.mergeHeld
        ? "Blocked by active Continue After merge hold."
        : "Blocked because Forge Automation is paused or disallows merging.";
    return {
      outcome: "abort",
      violationKind: "guard_blocked",
      targetHeadOid: targetHead,
      reason,
    };
  }

  // Policy ceiling: NEVER silently merge alwaysHuman paths or severe impact.
  const changedFiles = observation.changedFiles ?? [];
  const alwaysHumanMatches = matchAlwaysHumanPaths(changedFiles, policy);
  if (alwaysHumanMatches.length > 0) {
    return {
      outcome: "abort",
      violationKind: "always_human_path",
      targetHeadOid: targetHead,
      reason: `Pull request #${gate.prNumber} touches always-human path "${alwaysHumanMatches[0]}" and requires live human approval.`,
    };
  }

  if (observation.assessmentImpact === "severe") {
    return {
      outcome: "abort",
      violationKind: "severe_impact",
      targetHeadOid: targetHead,
      reason: `Decision model factory_pr_review_v1 assessed severe impact for PR #${gate.prNumber}; refusing silent merge.`,
    };
  }

  const sensitiveMatches = changedFiles
    .map((filePath) => ({ path: filePath, kind: sensitiveKind(filePath) }))
    .filter((entry): entry is { path: string; kind: NonNullable<ReturnType<typeof sensitiveKind>> } => Boolean(entry.kind));
  if (sensitiveMatches.length > 0) {
    return {
      outcome: "abort",
      violationKind: "risk_exceeds_policy",
      targetHeadOid: targetHead,
      reason: `Pull request #${gate.prNumber} touches sensitive path "${sensitiveMatches[0]!.path}" (${sensitiveMatches[0]!.kind}) and requires human sign-off.`,
    };
  }

  // Review blockers at resulting head immediately abort auto-merge.
  if (observation.reviewDecision === "changes_requested") {
    return {
      outcome: "abort",
      violationKind: "review_blocker",
      targetHeadOid: targetHead,
      reason: `Pull request #${gate.prNumber} has requested changes on GitHub.`,
    };
  }
  if ((observation.openReviewBlockers ?? 0) > 0) {
    return {
      outcome: "abort",
      violationKind: "review_blocker",
      targetHeadOid: targetHead,
      reason: `Independent review reported ${observation.openReviewBlockers} open ${observation.openReviewBlockers === 1 ? "blocker" : "blockers"} at ${targetHead.slice(0, 7)}.`,
    };
  }

  // Failed CI at the exact resulting head immediately aborts auto-merge.
  const checksAnchoredAtHead = Boolean(observation.checksHeadOid)
    && observation.checksHeadOid!.trim().toLowerCase() === targetHead;
  const checksFailedAtHead = (!observation.checksHeadOid || checksAnchoredAtHead)
    && (observation.checksState === "failed" || observation.checksState === "conflict");
  if (checksFailedAtHead) {
    return {
      outcome: "abort",
      violationKind: "ci_failed",
      targetHeadOid: targetHead,
      reason: `CI checks ${observation.checksState === "conflict" ? "conflicted" : "failed"} at ${targetHead.slice(0, 7)}.`,
    };
  }

  if (observation.liveReviewRunning) {
    return {
      outcome: "wait",
      nextStatus: "waiting_review_and_ci",
      targetHeadOid: targetHead,
      needsIndependentReview: false,
      reason: `Waiting for running independent review on PR #${gate.prNumber} to settle.`,
    };
  }

  if (!observation.independentReviewCoversHead) {
    if (observation.agentRunning) {
      return {
        outcome: "wait",
        nextStatus: "waiting_review_and_ci",
        targetHeadOid: targetHead,
        needsIndependentReview: false,
        reason: `Waiting for active agent work on PR #${gate.prNumber} to finish before checking review coverage at ${targetHead.slice(0, 7)}.`,
      };
    }
    return {
      outcome: "wait",
      nextStatus: "waiting_review_and_ci",
      targetHeadOid: targetHead,
      needsIndependentReview: true,
      reason: `Waiting for settled independent review covering ${targetHead.slice(0, 7)}.`,
    };
  }

  if (!checksAnchoredAtHead || observation.checksState !== "passed") {
    return {
      outcome: "wait",
      nextStatus: "waiting_review_and_ci",
      targetHeadOid: targetHead,
      reason: `Waiting for green CI at ${targetHead.slice(0, 7)}.`,
    };
  }

  if (
    observation.mergeableState !== "clean"
    && observation.mergeableState !== "mergeable"
  ) {
    return {
      outcome: "wait",
      nextStatus: "waiting_review_and_ci",
      targetHeadOid: targetHead,
      reason: `Waiting for GitHub to confirm clean mergeability at ${targetHead.slice(0, 7)}.`,
    };
  }

  const wait = (reason: string, recommendation?: "merge" | "human_review"): ConditionalMergeEvaluation => ({
    outcome: "wait", nextStatus: "waiting_review_and_ci", targetHeadOid: targetHead, reason, recommendation,
  });
  if (gate.publication && (targetHead !== gate.initialHeadOid || gate.publishedBaseOid !== observation.baseOid
    || gate.reviewedHeadOid !== targetHead)) {
    return wait("Verify and publish the current head and base before automatic merge.");
  }
  if (observation.agentRunning === undefined) return wait("Confirm activity for the linked thread before merging.");
  if (observation.lifecycle !== "open" || observation.draft !== false
    || observation.liveReviewRunning !== false || observation.agentRunning !== false || observation.openReviewBlockers !== 0) {
    return wait("Confirm an open, ready PR with settled review and no active work.");
  }
  if (observation.requirementsError) return wait(observation.requirementsError);
  if (observation.stackReady !== true) return wait("Confirm the lower stack layers have landed and the PR targets trunk.");
  if (observation.requiredChecks?.length === 0) {
    return wait("No required checks are configured on the base branch. Automatic merge is on hold. Review the PR manually.");
  }
  if (!observation.requiredChecks || !observation.successfulChecks) {
    return wait("Unable to verify required checks. Check GitHub access and refresh the PR.");
  }
  const passed = new Set(observation.successfulChecks);
  const missing = observation.requiredChecks.find((name) => !name || !passed.has(name));
  if (missing !== undefined) return wait(`Waiting for required check ${missing} to pass on ${targetHead.slice(0, 7)}.`);
  if (observation.reviewDecision === "review_required") return wait("GitHub requires review on this pull request.");
  const assessment = observation.assessment;
  const band = observation.riskBand;
  if (!assessment || assessment.status !== "assessed") return wait(assessment?.reason || "A current risk assessment is required.");
  if (!band || band !== assessment.band || !assessment.model?.trim()
    || !observation.baseOid || !isGitObjectId(observation.baseOid) || /^0+$/.test(observation.baseOid)
    || assessment.headOid !== targetHead || assessment.baseOid !== observation.baseOid
    || !assessment.tests.length || !assessment.reviews.length || !assessment.intent?.trim()
    || !observation.assessmentImpact || observation.assessmentImpact === "unknown") {
    return wait("Refresh model, test and review evidence for the current head and base.");
  }
  if ((gate.lowRiskOnly || gate.publication) && (
    (assessment.provider !== "jev" && assessment.provider !== "openai")
    || assessment.fallback !== undefined || !/^[a-f0-9]{64}$/.test(assessment.diffSha256 ?? "")
  )) {
    return wait("Verify the decision provider and complete diff for this low-risk merge.");
  }
  if (policy.source.commitOid.toLowerCase() !== observation.baseOid) {
    return wait("Refresh Factory policy from the current base commit.");
  }
  if (assessment.protectedPaths.length) return wait("Protected changes require human review.", "human_review");
  const { requiredHumanSeats, filledHumanSeats } = conditionalHumanSeats(observation, policy);
  if (requiredHumanSeats === undefined || filledHumanSeats === undefined) return wait("Verify current GitHub approvals and seat policy.");
  if (filledHumanSeats < requiredHumanSeats) {
    return wait(`${band} risk · ${filledHumanSeats}/${requiredHumanSeats} human approvals on ${targetHead.slice(0, 7)}.`, "human_review");
  }
  if (band !== "low" || observation.assessmentImpact !== "limited" || !smallDocumentationOrTestChange(assessment, changedFiles, policy)) {
    return wait("Only small low-risk documentation or test changes qualify for automatic merging.", "human_review");
  }
  if (gate.publication) {
    if (observation.publicationAuthority === "blocked") return wait("Check project ownership, eligibility and automation permissions.");
    if (observation.publicationAuthority !== "auto_low" || policy.autopilot.mode !== "semi_auto") {
      return wait("Observation only. Recommend merging this low-risk change after checking the evidence.", "merge");
    }
  }

  return {
    outcome: "merge",
    headOid: targetHead,
    prNumber: gate.prNumber,
    prUrl: gate.prUrl,
    method: gate.method,
  };
}
