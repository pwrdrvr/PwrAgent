import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { factoryFleetSpendLimit } from "@pwragent/owner-core/factory-fleet";
import type { ParsedFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { OPENAI_DECISIONS_MODEL } from "@pwragent/shared/openai-decisions";
import {
  allFactoryWorkflows, BUILTIN_PR_EARLY_WORKFLOW_ID, FACTORY_LAUNCH_REQUEST_CEILINGS,
  factoryOpenPrAuthority, normalizeWorkflowSteps,
  resolveEffectiveProjectWorkflow, resolveFactoryProjectAutomation, resolvePromptSnippet,
  type FactoryProjectAutomation, type FactoryProjectSetupRequest, type FactoryProjectSetupSnapshot,
  type FactoryProjectWorkflowAssignment, type FactoryWorkflowLibrarySnapshot,
} from "@pwragent/shared/factory-workflow";
import { OPENAI_FACTORY_DECISION_MAX_USD } from "@pwragent/shared/factory-landing-risk";
import { isSpendAmount } from "@pwragent/shared/setup-proposal";
import {
  factoryDecisionCallDigest, factorySettingsRevision, modelRoles, setupDigest, type FactorySetupConfig,
} from "../settings/factory-project-automation";
import { isFactoryProjectTracked } from "./factory-local-authority";

type Setup = FactoryProjectSetupSnapshot;
type Assignment = FactoryProjectWorkflowAssignment;
type Plan = Setup["plan"];

export interface FactorySetupOrigin {
  host: string;
  owner: string;
  repo: string;
}

export interface FactorySetupEnvironment {
  repositoryKey?: string;
  jevModel?: string;
  githubEnabled?: boolean;
  recoveryEnabled?: boolean;
  decisionRevision?(model?: string): string | undefined;
  spentTodayUsd?: number;
  owner: Setup["owner"];
  ownership: Setup["ownership"];
  localThreadRefs: string[];
  config: FactorySetupConfig;
  localOnly: boolean;
  modelPlan(models: FactoryProjectAutomation["models"]): Plan;
}

export interface FactorySetupOwnerPorts {
  readRegisteredPolicy(projectKey: string): Promise<ParsedFactoryPolicy & { origin?: FactorySetupOrigin }>;
  environment(projectKey: string, origin?: FactorySetupOrigin): Promise<FactorySetupEnvironment>;
  saveAssignment(
    key: string, assignment: Assignment, revision: string, operatorTracking?: boolean, decisionRevision?: string,
  ): Promise<FactoryWorkflowLibrarySnapshot>;
}

/** No probe, credentials, provider fallback, or machine-specific account data on the wire. */
export function factoryModelPlan(
  models: FactoryProjectAutomation["models"],
  backends: readonly Pick<BackendSummary, "kind" | "account" | "launchpadOptions" | "available" | "discoveryPending">[],
  decision?: { model: string; accountRevision: string },
): Plan {
  const summaries: string[] = [];
  const holds: string[] = [];
  const bindings = modelRoles.map((role) => {
    const id = models[role];
    if (!id) {
      if (role !== "fallback") holds.push(`Select an explicit ${role} model.`);
      return [role];
    }
    if (role === "decision") {
      const provider = id === OPENAI_DECISIONS_MODEL ? "OpenAI" : "Jev";
      summaries.push(`Decision · ${provider} / ${id}`);
      if (!decision?.accountRevision || decision.model !== id) {
        holds.push("Select the configured decision model and a named provider account.");
        return [role, id];
      }
      return [role, provider, id, decision.accountRevision];
    }
    const candidates = backends.flatMap((backend) =>
      (backend.launchpadOptions?.models ?? []).filter((model) => model.id === id).map((model) => ({ backend, model })));
    const resolved = candidates.length === 1 ? candidates[0] : undefined;
    const backend = resolved?.backend;
    const account = backend?.account;
    if (!backend?.available || backend.discoveryPending || resolved?.model.providerId
      || !account?.accountId?.trim() || !account.planType?.trim()) {
      holds.push(`Cannot verify a unique provider, account and plan for ${role} (${id}).`);
      return [role, id];
    }
    const identity = setupDigest([backend.kind, account.type, account.accountId, account.planType]);
    summaries.push(`${role} · ${backend.kind} / ${id} · ${account.planType} (${identity.slice(0, 8)})`);
    return [role, id, identity];
  });
  return { digest: setupDigest(bindings), summaries, holds };
}

export function setupRevision(key: string, env: FactorySetupEnvironment, { policy }: ParsedFactoryPolicy) {
  return setupDigest([factorySettingsRevision(env.config, key), env.owner.instanceId, env.localOnly, env.repositoryKey,
    policy.source, policy.workflow, policy.autopilot]);
}

/** The saved decision-call approval, only while it matches the current model, account and bound. */
function currentDecisionCalls(assignment: Assignment | undefined, env: Pick<FactorySetupEnvironment, "decisionRevision">) {
  const approval = assignment?.decisionCalls;
  const model = assignment?.automation?.models.decision;
  const revision = model && env.decisionRevision?.(model);
  if (!approval || !model || !revision || !isSpendAmount(approval.maxUsd)
    || (model === OPENAI_DECISIONS_MODEL && approval.maxUsd !== OPENAI_FACTORY_DECISION_MAX_USD)
    || factoryDecisionCallDigest(model, revision, approval.maxUsd) !== approval.planDigest) return undefined;
  return approval;
}

/** An operator save can keep, turn off or re-price decision calls. It never turns them on. */
function retainDecisionCalls(
  before: Assignment | undefined, proposed: Assignment, env: FactorySetupEnvironment, reattest: boolean,
): Assignment["decisionCalls"] {
  const kept = proposed.decisionCalls && before?.decisionCalls;
  if (!kept || proposed.decisionCalls?.planDigest !== kept.planDigest
    || !currentDecisionCalls({ ...proposed, decisionCalls: kept }, env)) return undefined;
  const model = proposed.automation?.models.decision;
  const maxUsd = proposed.automation?.jevMaxUsd;
  if (!reattest || !model || model === OPENAI_DECISIONS_MODEL || maxUsd === undefined || maxUsd === kept.maxUsd) return kept;
  const revision = env.decisionRevision?.(model);
  return revision && isSpendAmount(maxUsd)
    ? { maxUsd, planDigest: factoryDecisionCallDigest(model, revision, maxUsd) } : undefined;
}

function applyAttestation(
  before: Assignment | undefined, proposed: Assignment, plan: Plan, reattest: boolean, env: FactorySetupEnvironment,
): Assignment {
  const assignment = { ...proposed };
  delete assignment.attestedPlanDigest;
  const decisionCalls = retainDecisionCalls(before, proposed, env, reattest && !plan.holds.length);
  if (decisionCalls) assignment.decisionCalls = decisionCalls;
  else delete assignment.decisionCalls;
  if (!assignment.automation) return assignment;
  const automation = { ...assignment.automation };
  assignment.automation = automation;
  if (!plan.holds.length && reattest) {
    assignment.attestedPlanDigest = plan.digest;
  } else if (!plan.holds.length && before?.attestedPlanDigest === plan.digest
    && before.automation?.turnMaxUsd === automation.turnMaxUsd && before.automation?.jevMaxUsd === automation.jevMaxUsd) {
    assignment.attestedPlanDigest = plan.digest;
  } else {
    delete automation.jevMaxUsd;
    delete automation.turnMaxUsd;
  }
  return assignment;
}

export function projectSetupSnapshot(
  projectKey: string, env: FactorySetupEnvironment, parsed: ParsedFactoryPolicy,
  proposed?: { assignment: Assignment; tracked: boolean; reattestCosts?: boolean; preserveAutomation?: boolean },
): Setup {
  const { config, owner, ownership, localThreadRefs, localOnly } = env;
  const { policy } = parsed;
  const library: FactoryWorkflowLibrarySnapshot = config.workflowLibrary ?? { workflows: [], snippets: [], assignments: {} };
  const current = library.assignments[projectKey];
  const tracked = proposed?.tracked ?? isFactoryProjectTracked(projectKey, config);
  const selected = proposed?.assignment ?? current ?? { workflowId: BUILTIN_PR_EARLY_WORKFLOW_ID };
  const plan = env.modelPlan(resolveFactoryProjectAutomation(selected).models);
  // An Agent editing only the workflow cannot erase approvals during a temporary discovery outage.
  // Runtime eligibility is still checked against the current model plan below.
  const assignment = proposed?.preserveAutomation
    ? { ...selected, ...(current?.attestedPlanDigest ? { attestedPlanDigest: current.attestedPlanDigest } : {}) }
    : proposed ? applyAttestation(current, selected, plan, proposed.reattestCosts === true, env) : selected;
  const effective = proposed ? { ...library, assignments: { ...library.assignments, [projectKey]: assignment } } : library;
  const workflow = resolveEffectiveProjectWorkflow(projectKey, effective, policy.workflow, localOnly);
  const profileWorkflow = resolveEffectiveProjectWorkflow(projectKey, effective, undefined, localOnly);
  const localPolicy = config.projectPolicies?.[projectKey];
  const automation = { ...resolveFactoryProjectAutomation(assignment) };
  automation.spendUsd = Math.min(
    automation.spendUsd, policy.autopilot.dailySpendUsd, localPolicy?.dailySpendUsd ?? Infinity,
    factoryFleetSpendLimit(config, { projectKey, repositoryKey: env.repositoryKey }, owner.instanceId) ?? Infinity,
  );
  if (plan.holds.length || assignment.attestedPlanDigest !== plan.digest) {
    delete automation.jevMaxUsd;
    delete automation.turnMaxUsd;
    if (assignment.attestedPlanDigest !== plan.digest) plan.holds.push("Preview and confirm the current model costs in Factory setup.");
  }
  // A missing policy file defaults to off without anyone choosing it. An explicit
  // off, or a policy that could not be read, still withholds approved calls.
  const callsOff = localPolicy?.autopilotMode === "off"
    || (policy.source.found && (policy.autopilot.mode === "off" || policy.source.rawMarkdown === undefined));
  const decisionCalls = callsOff ? undefined : currentDecisionCalls(assignment, env);
  const excluded = new Set(automation.excludedThreadRefs);
  const eligibleThreadRefs = tracked ? [...new Set(localThreadRefs)].filter((ref) => !excluded.has(ref)) : [];
  const openPrAuthority = factoryOpenPrAuthority(workflow.steps.find((s) => s.kind === "open_pr"));
  const effectiveMode = policy.autopilot.mode;
  let hold = !ownership.complete ? "Confirm thread ownership."
    : !tracked ? "Track this project."
    : automation.paused ? "Automation is paused."
    : automation.mode !== "live" ? "Observation only."
    : localPolicy?.autopilotMode !== "semi_auto" ? "Enable Semi-auto in Factory Autopilot."
    : effectiveMode !== "semi_auto" && effectiveMode !== "enforce" ? "Repository policy requires observation."
    : plan.holds[0];
  const preview = workflow.steps.map((step) => {
    if (step.enabled === false) return { stepId: step.id, automatic: false, reason: "Disabled" };
    if (!hold && (step.kind === "prompt" || step.kind === "review")
      && (!automation.spendUsd || automation.turnMaxUsd === undefined)) hold = "Authorize a daily budget and confirm the per-turn maximum.";
    if (!hold && step.gate === "ask") hold = "Operator approval required.";
    const manualCommit = step.kind === "commit" && step.autoCommitIdleMin == null;
    const reason = hold ?? (manualCommit ? "Wait for a clean commit. Auto-commit is off."
      : step.gate === "pause" ? "Run automatically, then pause." : "Automatic after required checks.");
    const automatic = !hold && !manualCommit;
    if (!hold && step.gate === "pause") hold = "Resume the previous step first.";
    if (step.kind === "open_pr" && automatic) {
      return { stepId: step.id, automatic, reason: "Requires Allow for pull requests in Settings → Git → Agent forge tools for this repository and thread." };
    }
    return { stepId: step.id, automatic, reason };
  });
  return { projectKey, owner, ownership, tracked, eligibleThreadRefs, localPolicy, effectiveMode, assignment,
    requestCeilings: FACTORY_LAUNCH_REQUEST_CEILINGS,
    ...(decisionCalls ? { decisionCalls } : {}),
    automation, workflow, profileWorkflow, preview, plan, openPrAuthority, revision: setupRevision(projectKey, env, parsed) };
}

export async function operatorProjectSetup(ports: FactorySetupOwnerPorts, input: FactoryProjectSetupRequest): Promise<Setup> {
  const { operatorSetup } = await import("../agent-tools/factory-project-setup-validation");
  const request = operatorSetup.parse(input);
  const { projectKey } = request;
  const parsed = await ports.readRegisteredPolicy(projectKey);
  const env = await ports.environment(projectKey, parsed.origin);
  if (!("action" in request)) return projectSetupSnapshot(projectKey, env, parsed);
  if (request.expectedRevision !== setupRevision(projectKey, env, parsed)) throw new Error("Refresh Factory setup. The policy changed.");
  const library = env.config.workflowLibrary;
  const assignment: Assignment = { ...request.assignment };
  const preset = allFactoryWorkflows(library?.workflows ?? []).find((p) => p.id === assignment.workflowId);
  if (!preset) throw new Error("Select a known workflow.");
  if (assignment.override) {
    if (assignment.override.basedOnRevision !== preset.revision || assignment.override.steps.some((s) =>
      s.snippetId && !resolvePromptSnippet(s.snippetId, projectKey, library?.snippets ?? []))) throw new Error("Refresh the preset and snippets.");
    assignment.override = { ...assignment.override, steps: normalizeWorkflowSteps(assignment.override.steps) };
  }
  const preview = projectSetupSnapshot(projectKey, env, parsed, { ...request, assignment });
  if (request.action === "preview") return preview;
  if (!env.ownership.complete) throw new Error("Cannot verify Factory ownership. Refresh before saving.");
  if (request.reattestCosts && (request.expectedPlanDigest !== preview.plan.digest || preview.plan.holds.length)) {
    throw new Error("Preview the verified model plan again before confirming costs.");
  }
  const decisionRevision = preview.assignment.attestedPlanDigest || preview.assignment.decisionCalls
    ? env.decisionRevision?.(preview.assignment.automation?.models.decision)
    : undefined;
  const saved = await ports.saveAssignment(
    projectKey, preview.assignment, factorySettingsRevision(env.config, projectKey), request.tracked, decisionRevision,
  );
  // An untrack can revoke access to the directory. Acknowledge the write from its committed result.
  return projectSetupSnapshot(projectKey, {
    ...env, config: {
      ...env.config, workflowLibrary: saved, tracking: { ...env.config.tracking, [projectKey]: request.tracked },
    },
  }, parsed);
}
