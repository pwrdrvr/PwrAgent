import { createHash } from "node:crypto";
import type { ApiKeyRecord } from "@pwragent/shared/api-keys";
import type { DesktopOpenAIDecisionsSettings } from "@pwragent/shared/contracts/settings";
import { resolveDecisionModelSettings, type DesktopDecisionModelSettings } from "@pwragent/shared/decision-models";
import { OPENAI_DECISIONS_MODEL } from "@pwragent/shared/openai-decisions";
import type { FactoryLocalProjectPolicy } from "@pwragent/shared/factory-autopilot";
import type { FactoryFleetEnrollment, FactoryFleetRecord } from "@pwragent/shared/factory-fleet";
import {
  resolveFactoryProjectAutomation, type FactoryProjectAutomation, type FactoryProjectModelRole,
  type FactoryProjectWorkflowAssignment, type FactoryWorkflowLibrarySnapshot,
} from "@pwragent/shared/factory-workflow";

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

/** Include referenced presets and snippets but allow other projects to save independently. */
export function factorySettingsRevision(config: FactorySetupConfig, key: string): string {
  const library = config.workflowLibrary;
  return setupDigest([
    key, config.tracking?.[key], config.projectPolicies?.[key], library?.assignments[key],
    library?.workflows ?? [], library?.snippets.filter((s) => s.scope === "profile" || s.scope === key) ?? [],
  ]);
}

export const modelFields = {
  decision: "decision_model", investigation: "investigation_model", review: "review_model",
  repair: "repair_model", fallback: "fallback_model",
} as const satisfies Record<FactoryProjectModelRole, string>;
export const modelRoles = Object.keys(modelFields) as FactoryProjectModelRole[];

export const automationFields = [
  "automation_mode", "automation_paused", "excluded_thread_refs", "repair_authority",
  "merge_authority", "automation_spend_usd", "jev_max_usd", "turn_max_usd", "attested_plan_digest",
  ...Object.values(modelFields),
];

const cost = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

export function readProjectAutomation(row: Record<string, unknown>): Pick<FactoryProjectWorkflowAssignment, "automation" | "attestedPlanDigest"> {
  if (!automationFields.some((key) => row[key] !== undefined)) return {};
  const invalid = { automation: { ...resolveFactoryProjectAutomation(), paused: true } };
  const { automation_mode: mode, automation_paused: paused, excluded_thread_refs: excludedThreadRefs,
    repair_authority: repairAuthority, merge_authority: mergeAuthority, automation_spend_usd: spendUsd,
    jev_max_usd: jevMaxUsd, turn_max_usd: turnMaxUsd, attested_plan_digest: digest } = row;
  if ((mode !== "observe" && mode !== "live") || typeof paused !== "boolean"
    || !Array.isArray(excludedThreadRefs) || !excludedThreadRefs.every((ref) => typeof ref === "string" && ref.trim())
    || (repairAuthority !== "ask" && repairAuthority !== "auto_push")
    || (mergeAuthority !== "observe" && mergeAuthority !== "auto_low") || !cost(spendUsd)
    || (jevMaxUsd !== undefined && !cost(jevMaxUsd)) || (turnMaxUsd !== undefined && !cost(turnMaxUsd))) return invalid;
  const models: FactoryProjectAutomation["models"] = {};
  for (const role of modelRoles) {
    const value = row[modelFields[role]];
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.trim() || value.length > 128) return invalid;
    models[role] = value;
  }
  const attested = typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest);
  return {
    automation: {
      mode, paused, excludedThreadRefs, repairAuthority, mergeAuthority, spendUsd, models,
      ...(attested && jevMaxUsd !== undefined ? { jevMaxUsd } : {}),
      ...(attested && turnMaxUsd !== undefined ? { turnMaxUsd } : {}),
    },
    ...(attested ? { attestedPlanDigest: digest } : {}),
  };
}

export function projectAutomationFields({ automation, attestedPlanDigest }: FactoryProjectWorkflowAssignment) {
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
    if (automation.turnMaxUsd !== undefined) row.turn_max_usd = automation.turnMaxUsd;
  }
  for (const role of modelRoles) {
    const value = automation.models[role];
    if (value) row[modelFields[role]] = value;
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
    || (next.attestedPlanDigest !== undefined && before?.attestedPlanDigest !== next.attestedPlanDigest)
    || (next.attestedPlanDigest !== undefined && modelRoles.some((role) => a.models[role] !== b.models[role]));
}
