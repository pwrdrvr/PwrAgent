import { reviewFloor } from "@pwragent/shared/factory-workflow";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { codexProviderIdOfModel } from "@pwragent/shared/codex-model-providers";
import { reasoningEffortsForModel } from "@pwragent/shared/model-defaults";
import { capableCodingModel, factoryCodingAccountRef } from "./factory-selection-policy";
import { factoryPolicyDailyLimits } from "@pwragent/owner-core/factory-day-cost";
import { factoryFleetSpendLimit } from "@pwragent/owner-core/factory-fleet";
import {
  factorySubscriptionClassifier,
  explicitHigherLevelDailyLimit,
  factoryDailyLimitSources,
  resolveFactoryCodingBudgetMode,
  type FactoryClaudeExtraUsage,
  type FactoryDailyLimit,
  type FactoryDayCost,
} from "@pwragent/shared/factory-budget";
import { getMainLogger } from "../log";
import type { ParsedFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { OPENAI_DECISIONS_MODEL } from "@pwragent/shared/openai-decisions";
import {
  allFactoryWorkflows, BUILTIN_PR_EARLY_WORKFLOW_ID, FACTORY_LAUNCH_REQUEST_CEILINGS,
  factoryOpenPrAuthority, normalizeWorkflowSteps,
  resolveEffectiveProjectWorkflow, resolveFactoryProjectAutomation, resolvePromptSnippet,
  type FactoryModelSelection, type FactoryProjectAutomation, type FactoryProjectDispatchHold, type FactoryProjectSetupRequest,
  type FactoryProjectSetupSnapshot,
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
type Plan = Setup["plan"] & { invalidChoices?: string[]; awaitingSession?: boolean };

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
  /** Read from the same place as Autopilot's cap and the launch ledger's. */
  costToday?: FactoryDayCost;
  owner: Setup["owner"];
  ownership: Setup["ownership"];
  localThreadRefs: string[];
  config: FactorySetupConfig;
  localOnly: boolean;
  modelChoices?(): ReturnType<typeof factoryModelChoices>;
  /** Costs a pass over the eligible threads, so only readback asks for it. */
  dispatchHolds?(setup: Setup): FactoryProjectDispatchHold[];
  modelPlan(models: FactoryModelSelection["models"], options?: FactoryModelSelection["modelOptions"]): Plan;
}

export interface FactorySetupOwnerPorts {
  /** Set for a person or Agent reading setup, not for scheduler reads. */
  explainDispatch?: boolean;
  readRegisteredPolicy(projectKey: string): Promise<ParsedFactoryPolicy & { origin?: FactorySetupOrigin }>;
  environment(projectKey: string, origin?: FactorySetupOrigin): Promise<FactorySetupEnvironment>;
  saveAssignment(
    key: string, assignment: Assignment, revision: string, operatorTracking?: boolean, decisionRevision?: string,
  ): Promise<FactoryWorkflowLibrarySnapshot>;
}

type Catalog = readonly (Pick<BackendSummary, "kind" | "account" | "launchpadOptions" | "available" | "discoveryPending" | "rateLimits" | "claude">
  & { codexOpenAiProviderEnabled?: boolean; claudeExtraUsage?: FactoryClaudeExtraUsage; capabilities?: Pick<BackendSummary["capabilities"], "reviewRunner"> })[];
type Decision = { model: string; accountRevision: string };

const claudeSessionRequirement = "Claude requires an existing idle first-party session on the implementing thread with a verified account, plan, matching context and no background work.";

/** Only return unambiguous owner-advertised routes. No provider call, raw account ID or credentials. */
export function factoryModelChoices(backends: Catalog, decisions: readonly (Decision | undefined)[]) {
  const coding = [];
  const awaitingSession: string[] = [];
  const counts = new Map<string, number>();
  for (const backend of backends) {
    for (const { id } of backend.launchpadOptions?.models ?? []) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  for (const backend of backends) {
    const { kind, available, discoveryPending, launchpadOptions, account, capabilities } = backend;
    const accountRef = factoryCodingAccountRef(backend);
    if (!available || discoveryPending || backend.codexOpenAiProviderEnabled === false) continue;
    const verified = accountRef && account?.planType;
    if (!verified && kind !== "claude") continue;
    const classify = verified ? factorySubscriptionClassifier(backend) : undefined;
    for (const model of launchpadOptions?.models ?? []) {
      const { id } = model;
      if (model.providerId || counts.get(id) !== 1 || !capableCodingModel(id) || id.length > 128 || codexProviderIdOfModel(id)) continue;
      if (!verified || !classify) {
        awaitingSession.push(id);
        continue;
      }
      const subscription = classify(id);
      coding.push({
        model: id, backend: kind, plan: account.planType, accountRef,
        ...(subscription.eligible
          ? { subscriptionEligible: true as const, subscriptionPlan: subscription.plan, ...(subscription.disclosure ? { subscriptionDisclosure: subscription.disclosure } : {}) }
          : { subscriptionEligible: false as const, subscriptionIneligibleReason: subscription.reason, quotaOnly: subscription.quotaOnly }),
        ...(kind === "claude" ? { sessionRequirement: claudeSessionRequirement } : {}),
        roles: ["investigation", "repair", "fallback",
          ...(kind === "codex" && capabilities?.reviewRunner !== false) || (kind.startsWith("acp:") && capabilities?.reviewRunner) ? ["review"] : []],
        reasoningEfforts: model.supportsReasoning ? reasoningEffortsForModel(launchpadOptions, model) : [],
        ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
      });
    }
  }
  return {
    coding,
    // Advertised by Claude, but no live session currently verifies whose account would run them.
    ...(awaitingSession.length ? { awaitingSession } : {}),
    holds: backends.some((backend) => backend.kind === "claude" && (!backend.account?.accountId || !backend.account.planType))
      ? [claudeSessionRequirement] : [],
    decision: decisions.flatMap((item) => item?.accountRevision ? [{
      model: item.model, provider: item.model === OPENAI_DECISIONS_MODEL ? "OpenAI" : "Jev", accountRef: item.accountRevision,
    }] : []),
  };
}

export function factoryModelPlan(
  models: FactoryModelSelection["models"], backends: Catalog, decision?: Decision,
  modelOptions?: FactoryModelSelection["modelOptions"],
): Plan {
  return factorySetupModelCatalog(backends, [decision]).modelPlan(models, modelOptions);
}

/** Each owner read gets a new index. Never reuse account evidence across inspections. */
export function factorySetupModelCatalog(backends: Catalog, decisions: readonly (Decision | undefined)[]) {
  const choices = factoryModelChoices(backends, decisions);
  const coding = new Map(choices.coding.map((choice) => [choice.model, choice]));
  const awaiting = new Set(choices.awaitingSession);
  return {
    modelChoices: () => choices,
    modelPlan: (models: FactoryModelSelection["models"], options?: FactoryModelSelection["modelOptions"]) =>
      evaluateModelPlan(models, choices.decision, coding, awaiting, options),
  };
}

type Choices = ReturnType<typeof factoryModelChoices>;

function evaluateModelPlan(
  models: FactoryModelSelection["models"], decisions: Choices["decision"],
  coding: ReadonlyMap<string, Choices["coding"][number]>, awaiting: ReadonlySet<string>, modelOptions?: FactoryModelSelection["modelOptions"],
): Plan {
  const summaries: string[] = [];
  const holds: string[] = [];
  const invalidChoices: string[] = [];
  const coveredPlans: string[] = [];
  const subscriptionDisclosures: string[] = [];
  const subscriptionIneligible: string[] = [];
  let quotaHolds = 0;
  let awaitingSession = false;
  function invalid(reason: string) {
    holds.push(reason);
    invalidChoices.push(reason);
  }
  const bindings = modelRoles.map((role) => {
    const id = models[role];
    const ref = modelOptions?.[role]?.accountRef;
    if (!id) {
      if (role !== "fallback" || modelOptions?.[role]) holds.push(`Select an explicit ${role} model.`);
      return [role];
    }
    if (role === "decision") {
      const route = decisions.find((item) => item.model === id);
      if (!route || (ref && route.accountRef !== ref)) {
        invalid("Select the configured decision model and a named provider account.");
        return [role, id];
      }
      summaries.push(`Decision · ${route.provider} / ${id} (${route.accountRef.slice(0, 8)})`);
      return [role, route.provider, id, route.accountRef, ...ref ? [ref] : []];
    }
    const options = modelOptions?.[role];
    if (options?.alternatives?.length) {
      const primary = { model: id, accountRef: ref, reasoningEffort: options.reasoningEffort,
        contextWindow: options.contextWindow, backend: undefined };
      const rows = [primary, ...options.alternatives];
      const seen = new Set<string>();
      let available = false;
      let covered = false;
      let quotaWait = false;
      const order = rows.map((row, index) => {
        const route = coding.get(row.model);
        const binding = [row.model, row.backend, row.accountRef, row.reasoningEffort, row.contextWindow];
        const key = JSON.stringify([row.model, row.reasoningEffort]);
        const label = role + " " + (index + 1) + " · " + row.model;
        if (!row.accountRef || seen.has(key) || role === "fallback") invalid("Choose distinct verified " + role + " options.");
        seen.add(key);
        // Bind the saved account, including the plan, even while a provider is offline.
        // A returning provider must match it exactly at dispatch.
        if (!route || row.accountRef !== route.accountRef || (row.backend && row.backend !== route.backend)) {
          summaries.push(label + " · unavailable on the approved account");
          return binding;
        }
        const effort = row.reasoningEffort;
        const floor = role === "review" ? reviewFloor(route.backend, row.model, effort ?? "high") : undefined;
        if (floor || !route.roles.includes(role) || (effort && !route.reasoningEfforts.includes(effort))
          || (row.contextWindow && row.contextWindow !== route.contextWindow)) {
          invalid(floor ?? "Unsupported route for " + label);
          return binding;
        }
        available = true;
        const summary = label + " · " + route.backend + " · " + (effort ?? "default") + " · " + route.accountRef.slice(0, 8);
        summaries.push(summary);
        if (route.sessionRequirement && !summaries.includes(route.sessionRequirement)) summaries.push(route.sessionRequirement);
        if (!route.subscriptionEligible && route.quotaOnly) quotaWait = true;
        if (route.subscriptionEligible) {
          covered = true;
          coveredPlans.push(summary);
          if (route.subscriptionDisclosure && !subscriptionDisclosures.includes(route.subscriptionDisclosure)) {
            subscriptionDisclosures.push(route.subscriptionDisclosure);
          }
        }
        return binding;
      });
      if (!available) invalid("No verified account and plan for " + role + ". Choose an available model in PR Late setup.");
      if (!covered && quotaWait) quotaHolds++;
      if (!covered) subscriptionIneligible.push("No verified subscription route for " + role + ".");
      return [role, "ordered", order];
    }
    const route = coding.get(id);
    if (awaiting.has(id)) {
      awaitingSession = true;
      const reason = `No live Claude session verifies the account and plan for ${id}. Claude closes its session after an ordinary completed turn.`;
      if (!holds.includes(reason)) invalid(reason);
      subscriptionIneligible.push(reason);
      return [role, id];
    }
    if (!route || (ref && ref !== route.accountRef)) {
      const reason = `Cannot verify a unique provider, account and plan for ${role} (${id}).`;
      invalid(reason);
      subscriptionIneligible.push(reason);
      return [role, id];
    }
    if (!route.roles.includes(role)) invalid(`Independent review is unavailable for ${route.backend} (${id}).`);
    const { reasoningEffort, contextWindow } = modelOptions?.[role] ?? {};
    // Keep legacy single-model cost attestations readable. The dispatch inspector
    // and live selection both apply the review floor before a turn can start.
    if (reasoningEffort && !route.reasoningEfforts.includes(reasoningEffort)) invalid(`Unsupported ${role} effort for ${id}.`);
    if (contextWindow && contextWindow !== route.contextWindow) invalid(`Unsupported ${role} context window for ${id}.`);
    if (route.sessionRequirement && !summaries.includes(route.sessionRequirement)) summaries.push(route.sessionRequirement);
    if (route.subscriptionEligible) {
      const entry = `${role} · ${route.backend} / ${id} · ${route.plan} (${route.accountRef.slice(0, 8)})`;
      coveredPlans.push(entry);
      if (route.subscriptionDisclosure && !subscriptionDisclosures.includes(route.subscriptionDisclosure)) {
        subscriptionDisclosures.push(route.subscriptionDisclosure);
      }
    } else {
      if (route.quotaOnly) quotaHolds++;
      subscriptionIneligible.push(`${role} (${id}): ${route.subscriptionIneligibleReason ?? "Not on a verified coding subscription."}`);
    }
    const details = [reasoningEffort, contextWindow && `${contextWindow} tokens`].filter(Boolean).join(" · ");
    summaries.push(`${role} · ${route.backend} / ${id} · ${route.plan} (${route.accountRef.slice(0, 8)})${details ? " · " + details : ""}`);
    return [role, id, route.accountRef, ...ref ? [ref] : [], ...reasoningEffort || contextWindow ? [reasoningEffort, contextWindow] : []];
  });
  const subscriptionEligible = !holds.length && !subscriptionIneligible.length && coveredPlans.length > 0;
  const subscriptionCoding = subscriptionEligible
    ? { eligible: true, coveredPlans, ...(subscriptionDisclosures.length ? { disclosures: subscriptionDisclosures } : {}) }
    : {
      eligible: false,
      ...(!holds.length && quotaHolds > 0 && quotaHolds === subscriptionIneligible.length ? { quotaOnly: true as const } : {}),
      reason: subscriptionIneligible[0] ?? holds[0] ?? "Select verified subscription coding models before disabling the coding dollar limit.",
    };
  return { digest: setupDigest(bindings), summaries, holds, subscriptionCoding, ...invalidChoices.length ? { invalidChoices } : {},
    ...awaitingSession ? { awaitingSession } : {} };
}

/** A role patch never resets another model or silently moves its account binding. */
export function selectFactoryModels(current: FactoryProjectAutomation, patch: FactoryModelSelection, env: FactorySetupEnvironment) {
  const models = { ...current.models };
  const modelOptions = { ...current.modelOptions };
  for (const role of modelRoles) {
    const id = patch.models[role];
    if (!id && !patch.modelOptions?.[role]) continue;
    if (!id) throw new Error(`Supply the ${role} model with its options.`);
    if (id !== models[role]) delete modelOptions[role];
    models[role] = id;
    const options = patch.modelOptions?.[role];
    if (options) Object.assign(modelOptions, { [role]: { ...modelOptions[role], ...options } });
  }
  const plan = env.modelPlan(models, modelOptions);
  const issue = plan.invalidChoices?.[0];
  if (issue) throw new Error(issue);
  return { ...current, models, ...Object.keys(modelOptions).length ? { modelOptions } : { modelOptions: undefined } };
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
  const accountRef = assignment?.automation?.modelOptions?.decision?.accountRef;
  if (!approval || !model || !revision || (accountRef && accountRef !== revision) || !isSpendAmount(approval.maxUsd)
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
  before: Assignment | undefined,
  proposed: Assignment,
  plan: Plan,
  reattest: boolean,
  env: FactorySetupEnvironment,
  explicitLimit?: FactoryDailyLimit,
): Assignment {
  const assignment = { ...proposed };
  delete assignment.attestedPlanDigest;
  const decisionCalls = retainDecisionCalls(before, proposed, env, reattest && !plan.holds.length);
  if (decisionCalls) assignment.decisionCalls = decisionCalls;
  else delete assignment.decisionCalls;
  if (!assignment.automation) return assignment;
  const automation = { ...assignment.automation };
  assignment.automation = automation;
  const beforeMode = resolveFactoryCodingBudgetMode(before?.automation);
  const nextMode = resolveFactoryCodingBudgetMode(automation);
  if (nextMode === "unlimited") {
    const canAttestUnlimited = !plan.holds.length && plan.subscriptionCoding?.eligible === true && !explicitLimit;
    if (canAttestUnlimited && reattest) {
      assignment.attestedPlanDigest = plan.digest;
      automation.codingBudgetMode = "unlimited";
      delete automation.turnMaxUsd;
    } else if (!plan.holds.length && before?.attestedPlanDigest === plan.digest
      && beforeMode === "unlimited" && before.automation?.jevMaxUsd === automation.jevMaxUsd) {
      assignment.attestedPlanDigest = plan.digest;
      automation.codingBudgetMode = "unlimited";
      delete automation.turnMaxUsd;
    } else {
      delete automation.jevMaxUsd;
      delete automation.turnMaxUsd;
      delete automation.codingBudgetMode;
    }
    return assignment;
  }
  delete automation.codingBudgetMode;
  if (!plan.holds.length && reattest) {
    assignment.attestedPlanDigest = plan.digest;
  } else if (!plan.holds.length && before?.attestedPlanDigest === plan.digest
    && beforeMode === "capped"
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
  const selection = resolveFactoryProjectAutomation(selected);
  const plan = env.modelPlan(selection.models, selection.modelOptions);
  const localPolicy = config.projectPolicies?.[projectKey];
  const policyLimits = factoryPolicyDailyLimits(policy, localPolicy?.dailySpendUsd,
    factoryFleetSpendLimit(config, { projectKey, repositoryKey: env.repositoryKey }, owner.instanceId));
  const explicitLimit = explicitHigherLevelDailyLimit(policyLimits);
  // An Agent editing only the workflow cannot erase approvals during a temporary discovery outage.
  // Runtime eligibility is still checked against the current model plan below.
  const assignment = proposed?.preserveAutomation
    ? { ...selected, ...(current?.attestedPlanDigest ? { attestedPlanDigest: current.attestedPlanDigest } : {}) }
    : proposed ? applyAttestation(current, selected, plan, proposed.reattestCosts === true, env, explicitLimit) : selected;
  const effective = proposed ? { ...library, assignments: { ...library.assignments, [projectKey]: assignment } } : library;
  const workflow = resolveEffectiveProjectWorkflow(projectKey, effective, policy.workflow, localOnly);
  const profileWorkflow = resolveEffectiveProjectWorkflow(projectKey, effective, undefined, localOnly);
  const automation = { ...resolveFactoryProjectAutomation(assignment) };
  const dailyLimits: FactoryDailyLimit[] = [{ source: "setup", usd: automation.spendUsd }, ...policyLimits];
  // The resolved policy also holds when its text can't be read again.
  automation.spendUsd = Math.min(policy.autopilot.dailySpendUsd, ...dailyLimits.map((limit) => limit.usd));
  const requestedCodingMode = resolveFactoryCodingBudgetMode(proposed ? selected.automation : automation);
  if (plan.holds.length || assignment.attestedPlanDigest !== plan.digest) {
    delete automation.jevMaxUsd;
    delete automation.turnMaxUsd;
    // Confirming costs again cannot help while the account behind them is unverified.
    const awaiting = plan.awaitingSession && assignment.attestedPlanDigest;
    if (!awaiting && assignment.attestedPlanDigest !== plan.digest) plan.holds.push("Preview and confirm the current model costs in Factory setup.");
  }
  let codingBudgetHold: string | undefined;
  if (requestedCodingMode === "unlimited") {
    if (explicitLimit) {
      codingBudgetHold = `${factoryDailyLimitSources[explicitLimit.source]} sets an explicit daily limit ($${explicitLimit.usd.toFixed(2)}). Remove it or switch coding turns back to capped mode.`;
    } else if (!plan.subscriptionCoding?.eligible) {
      codingBudgetHold = plan.subscriptionCoding?.reason ?? "All coding roles must use verified subscription plans to disable the coding dollar limit.";
    } else if (plan.holds.length) {
      codingBudgetHold = plan.holds[0];
    } else if (assignment.attestedPlanDigest !== plan.digest || resolveFactoryCodingBudgetMode(automation) !== "unlimited") {
      codingBudgetHold = "Preview and confirm subscription unlimited coding for the current model plan in Factory setup.";
    } else if (automation.paused) {
      codingBudgetHold = "Automation is paused.";
    } else if (!(automation.spendUsd > 0)) {
      codingBudgetHold = "Daily limit is $0. Set a positive daily budget for metered calls or resume spending.";
    }
  }
  const codingBudget: NonNullable<Setup["codingBudget"]> = requestedCodingMode === "unlimited"
    ? { mode: "unlimited", effectiveUnlimited: !codingBudgetHold, ...(codingBudgetHold ? { holdReason: codingBudgetHold } : {}) }
    : { mode: "capped", effectiveUnlimited: false };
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
    if (!hold && (step.kind === "prompt" || step.kind === "review")) {
      if (codingBudget.mode === "unlimited") {
        if (!codingBudget.effectiveUnlimited) hold = codingBudget.holdReason ?? "Subscription unlimited coding is unavailable.";
      } else if (!automation.spendUsd || automation.turnMaxUsd === undefined) {
        hold = "Authorize a daily budget and confirm the per-turn maximum.";
      }
    }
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
  const { path, ref, commitOid, found } = policy.source;
  return { projectKey, owner, ownership, tracked, eligibleThreadRefs, localPolicy, effectiveMode, assignment,
    verifyEnvironment: { source: { path, ref, commitOid, found }, verify: policy.verify },
    requestCeilings: FACTORY_LAUNCH_REQUEST_CEILINGS, codingBudget,
    ...(decisionCalls ? { decisionCalls } : {}),
    automation, dailyLimits, workflow, profileWorkflow, preview, plan, openPrAuthority, revision: setupRevision(projectKey, env, parsed) };
}

/** Readback alone explains dispatch. The authority never reads this field. */
export function explainProjectDispatch(env: FactorySetupEnvironment, setup: Setup): Setup {
  const dispatchHolds = env.dispatchHolds?.(setup);
  const codingChoices = env.modelChoices?.().coding;
  return { ...setup, ...(codingChoices ? { codingChoices } : {}), ...(dispatchHolds?.length ? { dispatchHolds } : {}) };
}

export async function operatorProjectSetup(ports: FactorySetupOwnerPorts, input: FactoryProjectSetupRequest): Promise<Setup> {
  const { operatorSetup } = await import("../agent-tools/factory-project-setup-validation");
  const request = operatorSetup.parse(input);
  const { projectKey } = request;
  const parsed = await ports.readRegisteredPolicy(projectKey);
  const env = await ports.environment(projectKey, parsed.origin);
  const explain = (setup: Setup) => ports.explainDispatch ? explainProjectDispatch(env, setup) : setup;
  if (!("action" in request)) return explain(projectSetupSnapshot(projectKey, env, parsed));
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
  if (request.action === "preview") return explain(preview);
  if (!env.ownership.complete) throw new Error("Cannot verify Factory ownership. Refresh before saving.");
  if (request.reattestCosts && (request.expectedPlanDigest !== preview.plan.digest || preview.plan.holds.length)) {
    throw new Error("Preview the verified model plan again before confirming costs.");
  }
  if (request.reattestCosts && preview.codingBudget?.mode === "unlimited" && !preview.codingBudget.effectiveUnlimited) {
    throw new Error(preview.codingBudget.holdReason ?? "Subscription unlimited coding is unavailable for this plan.");
  }
  const decisionRevision = preview.assignment.attestedPlanDigest || preview.assignment.decisionCalls
    ? env.decisionRevision?.(preview.assignment.automation?.models.decision)
    : undefined;
  const saved = await ports.saveAssignment(
    projectKey, preview.assignment, factorySettingsRevision(env.config, projectKey), request.tracked, decisionRevision,
  );
  // An untrack can revoke access to the directory. Acknowledge the write from its committed result.
  const committed = projectSetupSnapshot(projectKey, {
    ...env, config: {
      ...env.config, workflowLibrary: saved, tracking: { ...env.config.tracking, [projectKey]: request.tracked },
    },
  }, parsed);
  try {
    return explain(committed);
  } catch (error) {
    getMainLogger("pwragent:factory-setup").warn("could not explain dispatch after a Factory setup save", {
      error: error instanceof Error ? error.message : String(error),
    });
    return committed;
  }
}
