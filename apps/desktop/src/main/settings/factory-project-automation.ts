import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { factoryFleetSpendLimit } from "@pwragent/owner-core/factory-fleet";
import type { ApiKeyRecord } from "@pwragent/shared/api-keys";
import type { DesktopOpenAIDecisionsSettings } from "@pwragent/shared/contracts/settings";
import { resolveDecisionModelSettings, type DesktopDecisionModelSettings } from "@pwragent/shared/decision-models";
import { OPENAI_DECISIONS_MODEL } from "@pwragent/shared/openai-decisions";
import type { FactoryLocalProjectPolicy } from "@pwragent/shared/factory-autopilot";
import type { FactoryFleetEnrollment, FactoryFleetRecord } from "@pwragent/shared/factory-fleet";
import {
  resolveFactoryProjectAutomation, type FactoryModelOptions, type FactoryProjectAutomation, type FactoryProjectModelRole,
  type FactoryRoleAlternative, type FactoryProjectWorkflowAssignment, type FactoryWorkflowLibrarySnapshot,
} from "@pwragent/shared/factory-workflow";
import { isSpendAmount } from "@pwragent/shared/setup-proposal";

export type FactorySetupConfig = {
  tracking?: Readonly<Record<string, boolean>>;
  projectPolicies?: Readonly<Record<string, FactoryLocalProjectPolicy>>;
  workflowLibrary?: FactoryWorkflowLibrarySnapshot;
  fleet?: Readonly<Record<string, FactoryFleetRecord>>;
  enrollment?: FactoryFleetEnrollment;
};

export function setupDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Only non-secret provider metadata enters the model plan. Presence and precedence are checked separately. */
export function factoryDecisionBinding(
  openai: boolean,
  models: { openaiDecisions?: DesktopOpenAIDecisionsSettings; decisionModels?: DesktopDecisionModelSettings } | undefined,
  keys: readonly ApiKeyRecord[] | undefined,
) {
  const setting = openai ? models?.openaiDecisions : models?.decisionModels?.jev;
  if (!setting?.apiKeyId || setting.enabled === false) return undefined;
  const key = keys?.find((k) => k.id === setting.apiKeyId && k.provider === (openai ? "openai" : "typesafe")
    && k.allowedFeatures.includes(openai ? "openai_decisions" : "decision_jev"));
  if (!key) return undefined;
  const model = openai ? OPENAI_DECISIONS_MODEL : resolveDecisionModelSettings(models?.decisionModels).jevModel;
  return {
    model, accountRevision: setupDigest([key.id, key.updatedAt, key.organizationId, key.projectId, setting]),
  };
}

/** Binds one operator-reviewed decision call bound. A new model, account or maximum needs a new approval. */
export function factoryDecisionCallDigest(model: string, accountRevision: string, maxUsd: number): string {
  return setupDigest(["decision_calls", model === OPENAI_DECISIONS_MODEL ? "OpenAI" : "Jev", model, accountRevision, maxUsd]);
}

/** The guarded file write found newer inputs than the in-memory settings snapshot. */
export class FactorySetupConflict extends Error {}

export type FactorySetupFleetScope = { instanceId: string; repositoryKey?: string };

/** Bind a proposal to this checkout’s actual cap, independent of unrelated fleet updates. */
export function factorySettingsRevision(config: FactorySetupConfig, key: string, scope?: FactorySetupFleetScope): string {
  const limit = scope && factoryFleetSpendLimit(config, { projectKey: key, repositoryKey: scope.repositoryKey }, scope.instanceId);
  const library = config.workflowLibrary;
  return setupDigest([
    key, config.tracking?.[key], config.projectPolicies?.[key], library?.assignments[key],
    library?.workflows ?? [], library?.snippets.filter((s) => s.scope === "profile" || s.scope === key) ?? [],
    ...(limit !== undefined ? [limit] : []),
  ]);
}

export const modelFields = {
  decision: "decision_model", investigation: "investigation_model", review: "review_model",
  repair: "repair_model", fallback: "fallback_model",
} as const satisfies Record<FactoryProjectModelRole, string>;
export const modelRoles = Object.keys(modelFields) as FactoryProjectModelRole[];

export const modelOptionFields = modelRoles.flatMap((role) => [
  role + "_account_ref", ...role === "decision" ? [] : [role + "_reasoning_effort", role + "_context_window", role + "_alternatives"],
]);

export const automationFields = [
  ...modelOptionFields,
  "automation_mode", "automation_paused", "excluded_thread_refs", "repair_authority",
  "merge_authority", "automation_spend_usd", "jev_max_usd", "turn_max_usd", "coding_budget_mode", "attested_plan_digest",
  "decision_call_plan_digest", "decision_call_max_usd",
  ...Object.values(modelFields),
];

const isDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const cost = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

export function readProjectAutomation(row: Record<string, unknown>): Pick<
  FactoryProjectWorkflowAssignment, "automation" | "attestedPlanDigest" | "decisionCalls"
> {
  if (!automationFields.some((key) => row[key] !== undefined)) return {};
  const invalid = { automation: { ...resolveFactoryProjectAutomation(), paused: true } };
  const { automation_mode: mode, automation_paused: paused, excluded_thread_refs: excludedThreadRefs,
    repair_authority: repairAuthority, merge_authority: mergeAuthority, automation_spend_usd: spendUsd,
    jev_max_usd: jevMaxUsd, turn_max_usd: turnMaxUsd, coding_budget_mode: codingBudgetMode, attested_plan_digest: digest,
    decision_call_plan_digest: callDigest, decision_call_max_usd: callMaxUsd } = row;
  if ((mode !== "observe" && mode !== "live") || typeof paused !== "boolean"
    || !Array.isArray(excludedThreadRefs) || !excludedThreadRefs.every((ref) => typeof ref === "string" && ref.trim())
    || (repairAuthority !== "ask" && repairAuthority !== "auto_push")
    || (mergeAuthority !== "observe" && mergeAuthority !== "auto_low") || !cost(spendUsd)
    || (jevMaxUsd !== undefined && !cost(jevMaxUsd)) || (turnMaxUsd !== undefined && !cost(turnMaxUsd))
    || (codingBudgetMode !== undefined && codingBudgetMode !== "capped" && codingBudgetMode !== "unlimited")
    || (codingBudgetMode === "unlimited" && turnMaxUsd !== undefined)) return invalid;
  const models: FactoryProjectAutomation["models"] = {};
  for (const role of modelRoles) {
    const value = row[modelFields[role]];
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.trim() || value.length > 128) return invalid;
    models[role] = value;
  }
  const modelOptions = readModelOptions(row, models);
  if (!modelOptions) return invalid;
  const attested = isDigest(digest);
  return {
    automation: {
      mode, paused, excludedThreadRefs, repairAuthority, mergeAuthority, spendUsd, models,
      ...Object.keys(modelOptions).length ? { modelOptions } : {},
      ...(attested && jevMaxUsd !== undefined ? { jevMaxUsd } : {}),
      ...(attested && turnMaxUsd !== undefined ? { turnMaxUsd } : {}),
      ...(attested && codingBudgetMode === "unlimited" ? { codingBudgetMode } : {}),
    },
    ...(attested ? { attestedPlanDigest: digest } : {}),
    ...(isDigest(callDigest) && isSpendAmount(callMaxUsd)
      ? { decisionCalls: { planDigest: callDigest, maxUsd: callMaxUsd } } : {}),
  };
}

export function projectAutomationFields({ automation, attestedPlanDigest, decisionCalls }: FactoryProjectWorkflowAssignment) {
  const row: Record<string, string | string[] | number | boolean> = {};
  if (!automation) return row;
  Object.assign(row, {
    automation_mode: automation.mode, automation_paused: automation.paused,
    excluded_thread_refs: automation.excludedThreadRefs, repair_authority: automation.repairAuthority,
    merge_authority: automation.mergeAuthority, automation_spend_usd: automation.spendUsd,
  });
  if (attestedPlanDigest) {
    row.attested_plan_digest = attestedPlanDigest;
    if (automation.jevMaxUsd !== undefined) row.jev_max_usd = automation.jevMaxUsd;
    if (automation.codingBudgetMode === "unlimited") {
      row.coding_budget_mode = "unlimited";
    } else if (automation.turnMaxUsd !== undefined) {
      row.turn_max_usd = automation.turnMaxUsd;
    }
  }
  if (decisionCalls) {
    row.decision_call_plan_digest = decisionCalls.planDigest;
    row.decision_call_max_usd = decisionCalls.maxUsd;
  }
  for (const role of modelRoles) {
    const value = automation.models[role];
    if (value) row[modelFields[role]] = value;
  }
  return Object.assign(row, modelOptionValues(automation.modelOptions));
}

// Profile settings load during headless startup, before first-use tool validators.
const alternativeFields = new Set(["backend", "model", "accountRef", "reasoningEffort", "contextWindow"]);

function parseAlternatives(value: unknown): FactoryRoleAlternative[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 3) throw new Error("Expected one to three alternative models.");
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)
      || Object.keys(entry).some(key => !alternativeFields.has(key))) throw new Error("Invalid model alternative.");
    const { backend, model, accountRef, reasoningEffort, contextWindow } = entry as Record<string, unknown>;
    if (typeof backend !== "string" || !backend.trim() || backend.trim().length > 128
      || typeof model !== "string" || !model.trim() || model.trim().length > 128 || !isDigest(accountRef)
      || (reasoningEffort !== undefined && (typeof reasoningEffort !== "string" || !reasoningEffort.trim() || reasoningEffort.trim().length > 64))
      || (contextWindow !== undefined && (typeof contextWindow !== "number" || !Number.isSafeInteger(contextWindow) || contextWindow <= 0))) {
      throw new Error("Invalid model alternative.");
    }
    return {
      backend: backend.trim(), model: model.trim(), accountRef,
      ...(reasoningEffort !== undefined && { reasoningEffort: reasoningEffort.trim() }),
      ...(contextWindow !== undefined && { contextWindow }),
    };
  });
}

export function readModelOptions(row: Record<string, unknown>, models: FactoryProjectAutomation["models"]) {
  const modelOptions: FactoryModelOptions = {};
  for (const role of modelRoles) {
    const accountRef = row[role + "_account_ref"];
    if (accountRef !== undefined && (!models[role] || !isDigest(accountRef))) return undefined;
    if (role === "decision") {
      if (accountRef) modelOptions.decision = { accountRef };
      continue;
    }
    const reasoningEffort = row[role + "_reasoning_effort"];
    const contextWindow = row[role + "_context_window"];
    const raw = row[role + "_alternatives"];
    if (raw !== undefined) {
      if (role === "fallback" || !models[role] || typeof raw !== "string" || raw.length > 8192) return undefined;
      try {
        modelOptions[role] = { alternatives: parseAlternatives(JSON.parse(raw)) };
      } catch {
        return undefined;
      }
    }
    if (accountRef === undefined && reasoningEffort === undefined && contextWindow === undefined) continue;
    if (!models[role] || (reasoningEffort !== undefined && (typeof reasoningEffort !== "string" || !reasoningEffort.trim()))
      || (contextWindow !== undefined && (typeof contextWindow !== "number" || !Number.isSafeInteger(contextWindow) || contextWindow <= 0))) return undefined;
    modelOptions[role] = {
      ...modelOptions[role],
      ...(accountRef ? { accountRef } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(contextWindow ? { contextWindow } : {}),
    };
  }
  return modelOptions;
}

export function modelOptionValues(modelOptions: FactoryModelOptions | undefined) {
  const row: Record<string, string | number> = {};
  for (const role of modelRoles) {
    const options = modelOptions?.[role];
    if (options && "alternatives" in options && options.alternatives?.length) {
      row[role + "_alternatives"] = JSON.stringify(parseAlternatives(options.alternatives));
    }
    if (options?.accountRef) row[role + "_account_ref"] = options.accountRef;
    if (options && "reasoningEffort" in options && options.reasoningEffort) row[role + "_reasoning_effort"] = options.reasoningEffort;
    if (options && "contextWindow" in options && options.contextWindow) row[role + "_context_window"] = options.contextWindow;
  }
  return row;
}

export function raisesProjectAutomation(before: FactoryProjectWorkflowAssignment | undefined, next: FactoryProjectWorkflowAssignment) {
  const a = resolveFactoryProjectAutomation(before);
  const b = resolveFactoryProjectAutomation(next);
  const excluded = new Set(b.excludedThreadRefs);
  return (b.mode === "live" && a.mode !== "live") || (a.paused && !b.paused)
    || a.excludedThreadRefs.some((ref) => !excluded.has(ref))
    || (b.repairAuthority === "auto_push" && a.repairAuthority !== "auto_push")
    || (b.mergeAuthority === "auto_low" && a.mergeAuthority !== "auto_low")
    || b.spendUsd > a.spendUsd || (b.jevMaxUsd !== undefined && a.jevMaxUsd !== b.jevMaxUsd)
    || (b.turnMaxUsd !== undefined && a.turnMaxUsd !== b.turnMaxUsd)
    || (b.codingBudgetMode === "unlimited" && a.codingBudgetMode !== "unlimited")
    || (next.attestedPlanDigest !== undefined && before?.attestedPlanDigest !== next.attestedPlanDigest)
    || (next.decisionCalls !== undefined && (before?.decisionCalls?.planDigest !== next.decisionCalls.planDigest
      || before.decisionCalls.maxUsd !== next.decisionCalls.maxUsd || a.models.decision !== b.models.decision))
    || (next.attestedPlanDigest !== undefined && !isDeepStrictEqual(a.modelOptions ?? {}, b.modelOptions ?? {}))
    || (next.attestedPlanDigest !== undefined && modelRoles.some((role) => a.models[role] !== b.models[role]));
}
