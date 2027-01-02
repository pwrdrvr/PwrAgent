import { factoryPreferenceProblem } from "@pwragent/owner-core/turn-routing-engine";
import {
  PRIVATE_PR_REVIEW_CODEX_MIN_EFFORT,
  PRIVATE_PR_REVIEW_CODEX_MIN_MODEL,
  validatePrivatePrReviewModelFloor,
} from "@pwragent/owner-core/factory-private-pr-review";
import type {
  FactoryPrivatePrReviewModelEvidence,
  FactoryPrivatePrReviewSkippedRoute,
} from "@pwragent/shared/factory-private-pr-review";
import type { FactoryProjectSetupSnapshot } from "@pwragent/shared/factory-workflow";
import type { FactoryModel, StoredTurnRoutingRule } from "@pwragent/shared/turn-routing";
import {
  codingResolver,
  factoryUsage,
  type CodingOwner,
  type CodingTarget,
} from "./factory-selection-policy";

export type PrivatePrReviewSetup = Pick<
  FactoryProjectSetupSnapshot,
  "projectKey" | "tracked" | "automation" | "assignment" | "plan" | "codingBudget"
>;

export type PrivatePrReviewSelectedTarget = {
  backend: "codex";
  model: string;
  reasoningEffort: string;
  slot: "review" | "fallback";
  accountRef: string;
  planDigest: string;
  ruleId?: string;
  chosenIndex?: number;
};

export type PrivatePrReviewSelectionResult =
  | {
    ok: true;
    target: PrivatePrReviewSelectedTarget;
    evidence: FactoryPrivatePrReviewModelEvidence;
  }
  | {
    ok: false;
    reason: string;
    evidence: FactoryPrivatePrReviewModelEvidence;
  };

function formatRoute(model: string | undefined, effort: string | undefined): string {
  if (!model) return "unconfigured";
  return effort ? `${model} (${effort})` : model;
}

export function samePrivatePrReviewTarget(
  left: PrivatePrReviewSelectedTarget,
  right: PrivatePrReviewSelectedTarget,
): boolean {
  return left.backend === right.backend
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort
    && left.slot === right.slot
    && left.accountRef === right.accountRef
    && left.planDigest === right.planDigest
    && left.ruleId === right.ruleId;
}

/**
 * Resolves the authorized project `review` model, effort, and account binding
 * for an operator-requested private contributor PR review.
 *
 * Reuses Factory's `codingResolver`, `factoryUsage`, and `factoryPreferenceProblem`
 * while enforcing:
 * - Explicit structured `review` role intent (never bare Codex defaults).
 * - Never `low` reasoning effort; minimum `gpt-6.2-sol` `high` on Codex.
 * - Ordered project routing rules (`rule.group`) scoped to authorized slots.
 * - Preserving role and minimum floor on authorized `fallback`.
 * - Holding with a diagnostic reason when unavailable — never silently
 *   substituting `gpt-6.2-sol` or another model without project authorization.
 */
export async function selectPrivatePrReviewTarget(params: {
  projectKey: string;
  setup: PrivatePrReviewSetup;
  owner: CodingOwner;
  readRules: () => readonly StoredTurnRoutingRule[];
  clock?: () => number;
  authorize?: () => Promise<void>;
}): Promise<PrivatePrReviewSelectionResult> {
  const { projectKey, setup, owner, readRules, authorize } = params;
  const clock = params.clock ?? Date.now;
  const skipped: FactoryPrivatePrReviewSkippedRoute[] = [];
  const planDigest = setup.plan.digest ?? "";
  const reviewModel = setup.automation.models.review;
  const reviewOptions = setup.automation.modelOptions?.review;

  const held = (reason: string): PrivatePrReviewSelectionResult => ({
    ok: false,
    reason,
    evidence: {
      role: "review",
      selectionSource: "held",
      selectionReason: reason,
      ...(reviewOptions?.accountRef ? { accountRef: reviewOptions.accountRef } : {}),
      ...(planDigest ? { planDigest } : {}),
      ...(reviewModel ? { requestedModel: reviewModel } : {}),
      ...(reviewOptions?.reasoningEffort ? { requestedEffort: reviewOptions.reasoningEffort } : {}),
      ...(skipped.length > 0 ? { skipped } : {}),
    },
  });

  if (!setup.tracked || setup.projectKey !== projectKey) {
    return held("Track this project in Factory setup before starting a private PR review.");
  }
  if (
    setup.assignment.attestedPlanDigest
    && planDigest
    && setup.assignment.attestedPlanDigest !== planDigest
  ) {
    return held("Factory project model plan changed since confirmation. Re-confirm the review model plan in Factory setup.");
  }
  if (!reviewModel) {
    return held(
      `No authorized Factory review model is configured for this project. Configure the review role (minimum ${PRIVATE_PR_REVIEW_CODEX_MIN_MODEL} ${PRIVATE_PR_REVIEW_CODEX_MIN_EFFORT} for Codex) in Factory setup; PwrAgent will not silently substitute a model.`,
    );
  }

  const { backends } = await owner.listBackends({ includeUnavailable: true });
  if (authorize) await authorize();
  const now = clock();

  const { resolve } = codingResolver(owner, backends, now);
  const unlimitedCoding = setup.codingBudget?.effectiveUnlimited === true;
  const codingRequest = {
    automation: setup.automation,
    role: "review" as const,
    backend: "codex" as const,
    threadId: `private-pr-review:${projectKey}`,
    planDigest,
    unlimitedCoding,
  };

  const evaluateSlot = (
    slot: "review" | "fallback",
    model: string | undefined,
    options: { accountRef?: string; reasoningEffort?: string; contextWindow?: number } | undefined,
  ): CodingTarget | string => {
    if (!model) return `No authorized ${slot} model configured.`;
    const resolved = resolve(codingRequest, slot, { model, options });
    if (typeof resolved === "string") return resolved;
    if (resolved.backend !== "codex") {
      return `Isolated private PR review requires a Codex review route; authorized ${slot} slot resolves to ${resolved.backend} (${resolved.model}).`;
    }
    const floor = validatePrivatePrReviewModelFloor({
      backend: resolved.backend,
      model: resolved.model,
      reasoningEffort: resolved.reasoningEffort,
    });
    if (!floor.ok) return floor.reason;
    return resolved;
  };

  const primary = evaluateSlot("review", reviewModel, reviewOptions);

  // Preserve the project review role's effort on an authorized fallback when
  // fallback omits an explicit effort, while keeping an explicit fallback
  // effort intact so downgraded fallbacks fail the floor check cleanly.
  const fallbackModel = setup.automation.models.fallback;
  const rawFallbackOptions = setup.automation.modelOptions?.fallback;
  const fallbackOptions = fallbackModel
    ? {
        ...rawFallbackOptions,
        ...(rawFallbackOptions?.reasoningEffort === undefined && reviewOptions?.reasoningEffort !== undefined
          ? { reasoningEffort: reviewOptions.reasoningEffort }
          : {}),
      }
    : undefined;
  const fallback = fallbackModel ? evaluateSlot("fallback", fallbackModel, fallbackOptions) : undefined;

  const chooseAuthorizedMember = (member: FactoryModel): CodingTarget | string => {
    if (member.reasoningEffort !== undefined) {
      const memberFloor = validatePrivatePrReviewModelFloor({
        backend: member.backend,
        model: member.model,
        reasoningEffort: member.reasoningEffort,
      });
      if (!memberFloor.ok) return memberFloor.reason;
    }
    let reason = "Model not approved for this project's review or fallback role.";
    for (const [slot, configuredModel, target] of [
      ["review", reviewModel, primary] as const,
      ["fallback", fallbackModel, fallback] as const,
    ]) {
      if (!configuredModel || !target || configuredModel !== member.model) continue;
      if (typeof target === "string") {
        reason = target;
      } else if (member.backend !== target.backend) {
        reason = "Backend does not match the authorized review model.";
      } else if (member.reasoningEffort !== undefined && member.reasoningEffort !== target.reasoningEffort) {
        reason = `Effort "${member.reasoningEffort}" does not match the authorized ${slot} effort "${target.reasoningEffort}".`;
      } else {
        return target;
      }
    }
    return reason;
  };

  const rules = readRules()
    .filter((rule) => rule.factory && rule.match.projectKey === projectKey)
    .sort((left, right) => right.priority - left.priority || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const windows = rules.some((rule) => rule.factory?.usage) ? factoryUsage(owner, backends) : new Map();
  const ruleScope = {
    projectKey,
    role: "review" as const,
    stepKind: "review" as const,
    backend: "codex" as const,
  };

  const accept = (
    target: CodingTarget,
    meta: {
      slot: "review" | "fallback";
      selectionSource: "project_review_rule" | "project_review_default" | "project_review_fallback";
      selectionReason: string;
      ruleId?: string;
      chosenIndex?: number;
    },
  ): PrivatePrReviewSelectionResult => {
    const selected: PrivatePrReviewSelectedTarget = {
      backend: "codex",
      model: target.model,
      reasoningEffort: target.reasoningEffort!,
      slot: meta.slot,
      accountRef: target.accountRef,
      planDigest: target.planDigest,
      ...(meta.ruleId ? { ruleId: meta.ruleId } : {}),
      ...(meta.chosenIndex !== undefined ? { chosenIndex: meta.chosenIndex } : {}),
    };
    return {
      ok: true,
      target: selected,
      evidence: {
        role: "review",
        slot: meta.slot,
        selectionSource: meta.selectionSource,
        selectionReason: meta.selectionReason,
        ...(meta.ruleId ? { ruleId: meta.ruleId } : {}),
        ...(meta.chosenIndex !== undefined ? { chosenIndex: meta.chosenIndex } : {}),
        accountRef: target.accountRef,
        ...(target.planDigest ? { planDigest: target.planDigest } : {}),
        requestedBackend: selected.backend,
        requestedModel: selected.model,
        requestedEffort: selected.reasoningEffort,
        ...(skipped.length > 0 ? { skipped } : {}),
      },
    };
  };

  let hadActiveRule = false;
  for (const rule of rules) {
    const problem = factoryPreferenceProblem(rule, ruleScope, now, windows);
    if (problem) {
      skipped.push({ source: "rule", ruleId: rule.id, reason: problem });
      continue;
    }
    hadActiveRule = true;
    for (const [index, member] of (rule.group ?? []).entries()) {
      const candidate = chooseAuthorizedMember(member);
      if (typeof candidate === "string") {
        skipped.push({
          source: "rule",
          ruleId: rule.id,
          index,
          backend: member.backend,
          model: member.model,
          ...(member.reasoningEffort ? { effort: member.reasoningEffort } : {}),
          reason: candidate,
        });
      } else {
        const slot = candidate.slot === "fallback" ? "fallback" : "review";
        return accept(candidate, {
          slot,
          selectionSource: "project_review_rule",
          selectionReason: rule.factory?.usage
            ? "Selected authorized review candidate from active project routing rule matching scope, time, and usage."
            : "Selected authorized review candidate from active project routing rule matching scope and time.",
          ruleId: rule.id,
          chosenIndex: index,
        });
      }
    }
  }

  if (typeof primary !== "string") {
    return accept(primary, {
      slot: "review",
      selectionSource: "project_review_default",
      selectionReason: hadActiveRule
        ? "Using project authorized review role selection (active project review rules had no eligible candidate)."
        : "Using project authorized review role selection (no active project review rules).",
    });
  }

  skipped.push({
    source: "review",
    model: reviewModel,
    ...(reviewOptions?.reasoningEffort ? { effort: reviewOptions.reasoningEffort } : {}),
    reason: primary,
  });

  if (fallbackModel && fallback !== undefined) {
    if (typeof fallback !== "string") {
      return accept(fallback, {
        slot: "fallback",
        selectionSource: "project_review_fallback",
        selectionReason: `Primary review route (${formatRoute(reviewModel, reviewOptions?.reasoningEffort)}) unavailable (${primary}); using authorized project fallback preserving review role and minimum floor.`,
      });
    }
    skipped.push({
      source: "fallback",
      model: fallbackModel,
      ...(fallbackOptions?.reasoningEffort ? { effort: fallbackOptions.reasoningEffort } : {}),
      reason: fallback,
    });
    return held(
      `Authorized project review route (${formatRoute(reviewModel, reviewOptions?.reasoningEffort)}) failed (${primary}) and authorized fallback (${formatRoute(fallbackModel, fallbackOptions?.reasoningEffort)}) failed (${fallback}). Holding review without silent substitution.`,
    );
  }

  return held(
    `Authorized project review route (${formatRoute(reviewModel, reviewOptions?.reasoningEffort)}) unavailable (${primary}) and no authorized fallback meets the review floor. Holding review without silent substitution.`,
  );
}
