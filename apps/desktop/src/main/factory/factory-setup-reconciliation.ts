import { isAbsolute } from "node:path";
import { factoryPolicyDailyLimits } from "@pwragent/owner-core/factory-day-cost";
import { factoryFleetSpendLimit } from "@pwragent/owner-core/factory-fleet";
import { parseFactoryPolicy, type ParsedFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { explicitHigherLevelDailyLimit, factoryDailyLimitSources, resolveFactoryCodingBudgetMode } from "@pwragent/shared/factory-budget";
import { OPENAI_FACTORY_DECISION_MAX_USD, selectFactoryDecisionRoute } from "@pwragent/shared/factory-landing-risk";
import {
  resolveFactoryProjectAutomation, BUILTIN_PR_LATE_WORKFLOW_ID, FACTORY_LAUNCH_REQUEST_CEILINGS, factoryAuditSkills, FACTORY_UX_PLANNING, factoryOpenPrAuthority,
  type FactoryProjectSetupSnapshot,
} from "@pwragent/shared/factory-workflow";
import {
  approvableSetupGrants, factorySetupGrants, offeredSetupGrants, setupSpendingError,
  type FactorySetupBlocker, type FactorySetupGrant, type FactorySetupOutcome, type FactorySetupPlan, type FactorySetupRemedy,
  formatSpendUsd, type FactorySetupSpending, type FactorySpendingApproval, type FactorySpendingGrant,
} from "@pwragent/shared/setup-proposal";
import { OPENAI_DECISIONS_MODEL } from "@pwragent/shared/openai-decisions";
import type { getDesktopAppServerService } from "../app-server/desktop-app-server-service";
import {
  factoryDecisionCallDigest, factorySettingsRevision, setupDigest, FactorySetupConflict, type FactorySetupFleetScope,
} from "../settings/factory-project-automation";
import { readFactoryProjectHead } from "./factory-branch-evidence";
import { hasExplicitFactoryPolicy } from "./factory-local-authority";
import { factoryOwnershipHold } from "./factory-ownership-hold";
import { projectSetupSnapshot, selectFactoryModels, type FactorySetupEnvironment, type FactorySetupOrigin } from "./factory-project-setup";

type Project = ParsedFactoryPolicy & { directory: string; origin?: FactorySetupOrigin };
type Grant = FactorySetupGrant;
type Snapshot = FactoryProjectSetupSnapshot;

// Everything an automatic merge relies on. Approving one of these alone, or a
// thread asking for it, never carries merge authority.
const autoMergeRequires: readonly Grant[] = ["track_project", "pr_late", "route_jev", "observe_merge", "semi_auto"];

// Compare repository evidence independently of the local settings just saved.
// Applying semi-auto can legitimately change the effective mode.
function repositoryRevision(project: Project) {
  return setupDigest([project.directory, project.origin, project.policy.source]);
}

export interface FactoryReconciliationWrite {
  projectKey: string;
  assignment: Snapshot["assignment"];
  revision: string;
  fleetScope: FactorySetupFleetScope;
  decisionRevision?: string;
  grants: Grant[];
  preserveTracking?: boolean;
}

export interface FactoryReconciliationPorts {
  readRegisteredPolicy(projectKey: string): Promise<Project>;
  environment(projectKey: string, origin?: FactorySetupOrigin): Promise<FactorySetupEnvironment>;
  head(directory: string): Promise<string>;
  skills(projectKey: string): Promise<string[] | Record<string, string[]>>;
  save(input: FactoryReconciliationWrite): Promise<void>;
}

function modelSummary(snapshot: Snapshot) {
  return snapshot.plan.summaries.join(" · ") || "None selected";
}

function settings(snapshot: Snapshot) {
  const { assignment, automation, localPolicy } = snapshot;
  return {
    tracked: snapshot.tracked,
    workflowId: assignment.workflowId,
    openPrAuthority: assignment.openPrAuthority ?? null,
    repairAuthority: automation.repairAuthority,
    mergeAuthority: automation.mergeAuthority,
    standingMergeAuthority: localPolicy?.standingMergeAuthority ?? false,
    decisionModel: automation.models.decision ?? null,
    modelPlan: modelSummary(snapshot),
    costsConfirmed: !!assignment.attestedPlanDigest,
    turnMaxUsd: assignment.automation?.turnMaxUsd ?? null,
    jevMaxUsd: assignment.automation?.jevMaxUsd ?? null,
    codingBudgetMode: resolveFactoryCodingBudgetMode(automation),
    codingDollarLimitDisabled: snapshot.codingBudget?.effectiveUnlimited === true,
    autopilotMode: localPolicy?.autopilotMode ?? null,
    automationMode: automation.mode,
    dailySpendUsd: assignment.automation?.spendUsd ?? 0,
    decisionCallsApproved: !!snapshot.decisionCalls,
    decisionCallMaxUsd: snapshot.decisionCalls?.maxUsd ?? null,
  };
}

function isLive({ automationMode, autopilotMode }: ReturnType<typeof settings>) {
  return automationMode === "live" && autopilotMode === "semi_auto";
}

/** A starting amount for an operator with no limit. The operator reviews and submits it. */
const OFFERED_DAILY_USD = 5;

function describeSpending(
  snapshot: Snapshot, selected: Snapshot, { policy }: Project, env: FactorySetupEnvironment, policyReadable: boolean, ownershipHold: string | undefined,
) {
  const { assignment, automation, localPolicy, decisionCalls } = snapshot;
  const currentDailyUsd = assignment.automation?.spendUsd ?? 0;
  const jev = env.jevModel?.startsWith("jev-") && env.decisionRevision?.(env.jevModel) ? env.jevModel : undefined;
  const saved = automation.models.decision;
  // Use the route this proposal offers, or a saved OpenAI choice. Never add a provider as a fallback.
  const model = jev ?? (saved === OPENAI_DECISIONS_MODEL ? saved : undefined);
  const revision = model && env.decisionRevision?.(model);
  const openai = model === OPENAI_DECISIONS_MODEL;
  const holds: FactorySetupSpending["holds"] = [];
  const hold = (grant: FactorySpendingGrant, reason: string) => {
    if (!holds.some((entry) => entry.grant === grant)) holds.push({ grant, reason });
  };
  const fleet = factoryFleetSpendLimit(env.config, {
    projectKey: snapshot.projectKey, repositoryKey: env.repositoryKey,
  }, snapshot.owner.instanceId);
  const limits: FactorySetupSpending["limits"] = factoryPolicyDailyLimits(policy, localPolicy?.dailySpendUsd, fleet);
  const explicitLimit = explicitHigherLevelDailyLimit(limits);
  for (const grant of ["daily_spend", "decision_calls"] as const) {
    if (ownershipHold) hold(grant, ownershipHold);
    if (!policyReadable) hold(grant, "Refresh the default branch policy.");
    if (limits.some(({ usd }) => !(usd > 0))) hold(grant, "A repository, machine or fleet policy sets the daily limit to $0.");
  }
  if (!model || !revision) hold("decision_calls", "Select a named decision account and model in Settings on this machine.");
  if (localPolicy?.autopilotMode === "off" || (policy.source.found && policy.autopilot.mode === "off")) {
    hold("decision_calls", "Factory Autopilot is off for this project.");
  }
  if (automation.paused) hold("decision_calls", "Automation is paused. Resume separately in Factory.");
  const requiresRoute = !!model && saved !== model;
  const enabled = !!decisionCalls && !requiresRoute;
  // These refuse approved calls. Before approval, the operator can fix them in the same proposal.
  if (enabled && !snapshot.tracked) hold("decision_calls", "This project isn’t tracked.");
  if (enabled && !(automation.spendUsd > 0)) hold("decision_calls", "The daily limit is $0.");
  const subPlan = selected.plan.subscriptionCoding;
  const unlimitedHoldReason = ownershipHold
    ?? (!policyReadable ? "Refresh the default branch policy." : undefined)
    ?? (explicitLimit
      ? `${factoryDailyLimitSources[explicitLimit.source]} sets an explicit daily limit (${formatSpendUsd(explicitLimit.usd)}). Remove it to disable the coding dollar limit.`
      : undefined)
    ?? (automation.paused ? "Automation is paused. Resume separately in Factory." : undefined)
    ?? (subPlan && !subPlan.eligible ? subPlan.reason : undefined)
    ?? (!subPlan ? "Select verified subscription coding models before disabling the coding dollar limit." : undefined);
  const unlimitedEligible = !unlimitedHoldReason && subPlan?.eligible === true;
  const spending: FactorySetupSpending = {
    period: "utc_day", scope: "project", currentDailyUsd, limits, holds,
    offeredDailyUsd: currentDailyUsd > 0 ? currentDailyUsd : OFFERED_DAILY_USD,
    ...model && revision ? { decision: {
      provider: openai ? "openai" as const : "jev" as const, model, account: revision.slice(0, 8),
      bound: openai ? "computed" as const : "operator" as const, enabled, requiresRoute,
      ...openai ? { maxUsd: OPENAI_FACTORY_DECISION_MAX_USD } : enabled ? { maxUsd: decisionCalls.maxUsd } : {},
      ...decisionCalls && saved && requiresRoute ? { replaces: { model: saved, maxUsd: decisionCalls.maxUsd } } : {},
    } } : {},
    codingTurns: {
      confirmed: automation.turnMaxUsd !== undefined || snapshot.codingBudget?.effectiveUnlimited === true,
      ...automation.turnMaxUsd !== undefined ? { maxUsd: automation.turnMaxUsd } : {},
      budgetMode: resolveFactoryCodingBudgetMode(automation),
      unlimitedEligible,
      ...(unlimitedHoldReason ? { unlimitedHoldReason } : {}),
      ...(subPlan?.coveredPlans?.length ? { subscriptionPlans: subPlan.coveredPlans } : {}),
      ...(subPlan?.disclosures?.length ? { disclosures: subPlan.disclosures } : {}),
    },
    requestCeilings: FACTORY_LAUNCH_REQUEST_CEILINGS,
  };
  const offered = (grant: FactorySpendingGrant) => !holds.some((entry) => entry.grant === grant);
  const optIns: NonNullable<FactorySetupPlan["optIns"]> = [
    ...offered("daily_spend")
      ? [{ grant: "daily_spend" as const, setting: "dailySpendUsd", before: currentDailyUsd, after: spending.offeredDailyUsd }] : [],
    ...offered("decision_calls") && !enabled
      ? [{ grant: "decision_calls" as const, setting: "decisionCallsApproved", before: false, after: true }] : [],
  ];
  return { spending, optIns, model, revision, fleetLimit: fleet };
}

function describe(
  snapshot: Snapshot, project: Project, env: FactorySetupEnvironment, catalog: string[] | Record<string, string[]>, head: string,
  preferences?: FactorySetupPlan["preferences"],
) {
  const { owner, projectKey, assignment, automation, localPolicy } = snapshot;
  const { source, workflow } = project.policy;
  const current = settings(snapshot);
  const saved = resolveFactoryProjectAutomation(assignment);
  const jev = env.jevModel;
  const decisionRevision = jev && env.decisionRevision?.(jev);
  // Bind the route offered by route_jev before calculating the cost digest.
  const proposedRoute = !saved.models.decision && jev?.startsWith("jev-") && decisionRevision ? { decision: jev } : {};
  const selection = preferences ? selectFactoryModels(saved, {
    models: { ...proposedRoute, ...preferences.models }, modelOptions: preferences.modelOptions,
  }, env) : saved;
  const selected = preferences ? projectSetupSnapshot(projectKey, env, project, {
    assignment: { ...assignment, automation: selection }, tracked: snapshot.tracked,
  }) : snapshot;
  const modelChange = selected.plan.digest !== snapshot.plan.digest;
  const grouped = preferences && (preferences.semiAuto || preferences.turnMaxUsd !== undefined
    || preferences.codingBudgetMode !== undefined || preferences.autoMergeLow);
  if (preferences && selection.models.decision && selection.models.decision !== env.jevModel) {
    throw new Error("Grouped PR Late setup requires the named Jev route. For OpenAI Decisions, open Factory → Project setup on the owner.");
  }
  const changes: FactorySetupPlan["changes"] = [];
  const prerequisites: FactorySetupBlocker[] = [];
  function change<K extends keyof typeof current>(grant: Grant, setting: K, after: typeof current[K]) {
    const before = current[setting];
    if (before !== after) changes.push({ grant, setting, before, after });
  }
  function hold(grant: Grant, reason: string, kind: FactorySetupBlocker["kind"], remedy?: FactorySetupRemedy) {
    prerequisites.push({ grant, reason, kind, ...(remedy ? { remedy } : {}) });
  }
  change("track_project", "tracked", true);
  change("pr_late", "workflowId", BUILTIN_PR_LATE_WORKFLOW_ID);
  // An operator who already opted in keeps that choice only where it is live.
  // Dormant authority must not wake up because this setup turns semi-auto on.
  const autoMerge = current.mergeAuthority === "auto_low" && !current.standingMergeAuthority && current.tracked
    && current.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID && isLive(current);
  if (!autoMerge) change("observe_merge", "mergeAuthority", "observe");
  change("observe_merge", "standingMergeAuthority", false);
  change("open_ready_pr", "openPrAuthority", "auto_ready");
  change("repair_push", "repairAuthority", "auto_push");
  if (!preferences || preferences.semiAuto) {
    change("semi_auto", "autopilotMode", "semi_auto");
    change("semi_auto", "automationMode", "live");
  }
  if (modelChange) {
    changes.push({ grant: "model_plan", setting: "modelPlan", before: current.modelPlan, after: modelSummary(selected) });
  }

  // Changing any model invalidates the whole cost binding, including the coding
  // turn limit. Only Factory's operator cost confirmation can issue a new one.
  if (!jev?.startsWith("jev-") || !decisionRevision) {
    hold("route_jev", "Select a named Jev account and model in Settings on this machine.", "configuration", "decision_account");
  } else if (current.decisionModel !== jev) {
    change("route_jev", "decisionModel", jev);
    change("route_jev", "costsConfirmed", false);
    change("route_jev", "turnMaxUsd", null);
    change("route_jev", "jevMaxUsd", null);
    if (!grouped) hold("semi_auto", "Confirm the new Jev and coding model costs in Factory after changing the route.", "authority", "project_setup");
  }
  const ownershipHold = factoryOwnershipHold(snapshot);
  if (ownershipHold) {
    // Spending reports its own holds, so a missing amount never blocks the rest.
    for (const grant of factorySetupGrants) if (grant !== "daily_spend" && grant !== "decision_calls") hold(grant, ownershipHold, "evidence");
  }
  // Factory saves the models and costs this setup asks for together with the
  // workflow steps. Only another workflow's steps would be lost by switching.
  if (assignment.override && current.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID) {
    hold("pr_late", "Review the existing custom steps in Factory before switching to PR Late Standard.", "configuration", "project_setup");
  }
  if (env.localOnly || project.origin?.host !== "github.com" || !env.repositoryKey) {
    hold("pr_late", "Select a registered project with a verified GitHub delivery remote.", "configuration");
  }
  if (!env.githubEnabled) {
    hold("open_ready_pr", "Enable GitHub on the owning machine. Publication also checks the repository and thread.", "configuration", "github");
    hold("repair_push", "Enable GitHub on the owning machine before allowing repair pushes.", "configuration", "github");
  }
  if (!env.recoveryEnabled) {
    hold("repair_push", "Check background PR polling, Auto-fix availability and project CI, conflict and hands-off rules.", "configuration", "pr_automation");
  }
  if (workflow?.steps.length && factoryOpenPrAuthority(workflow.steps.find((step) => step.kind === "open_pr")) !== "auto_ready") {
    hold("open_ready_pr", "The default branch requires operator approval for publication.", "policy");
  }
  const policyReadable = !!source.commitOid && !/^0+$/.test(source.commitOid) && (!source.found || source.rawMarkdown !== undefined);
  const { spending, optIns: spendingOptIns, ...calls } = describeSpending(snapshot, selected, project, env, policyReadable, ownershipHold);
  if (preferences?.dailyUsd !== undefined) {
    spending.offeredDailyUsd = preferences.dailyUsd;
    const daily = spendingOptIns.find((entry) => entry.grant === "daily_spend");
    if (daily) daily.after = preferences.dailyUsd;
  }
  const canConfirm = grouped && !!spending.decision && spending.decision.provider === "jev"
    && !spending.holds.length && !env.localOnly && env.modelPlan(selection.models, selection.modelOptions).holds.length === 0;
  const modeChanging = preferences?.codingBudgetMode !== undefined && preferences.codingBudgetMode !== current.codingBudgetMode;
  const currentCodingConfirmed = current.codingBudgetMode === "unlimited"
    ? snapshot.codingBudget?.effectiveUnlimited === true && automation.jevMaxUsd !== undefined
    : automation.turnMaxUsd !== undefined && automation.jevMaxUsd !== undefined;
  const requiresConfirmation = modelChange || !currentCodingConfirmed || modeChanging;
  if (canConfirm && (requiresConfirmation || preferences.turnMaxUsd !== undefined || preferences.codingBudgetMode !== undefined)) {
    spendingOptIns.push(preferences.codingBudgetMode === "unlimited"
      ? { grant: "coding_turns", setting: "codingBudgetMode", before: current.codingBudgetMode, after: "unlimited" }
      : { grant: "coding_turns", setting: "turnMaxUsd", before: current.turnMaxUsd, after: preferences.turnMaxUsd ?? null });
  }
  if (!policyReadable) {
    for (const grant of ["semi_auto", "repair_push", "open_ready_pr"] as const) hold(grant, "Refresh the default branch policy.", "evidence");
  } else {
    const proposed = parseFactoryPolicy(source.rawMarkdown, source, { ...localPolicy, autopilotMode: "semi_auto" });
    if (proposed.policy.autopilot.mode !== "semi_auto" && proposed.policy.autopilot.mode !== "enforce") {
      hold("semi_auto", "The default branch restricts automatic execution.", "policy");
    }
  }
  const override = snapshot.workflow.steps.find(step => step.id === "investigate")?.auditSkills;
  const candidates = Array.isArray(catalog) ? { implementing: catalog } : catalog;
  const alternatives = Object.entries(candidates).map(([backend, names]) => {
    const audits = factoryAuditSkills(names, override);
    return { backend, audits, missing: audits.filter(name => !names.includes(name)) };
  });
  const harness = env.modelChoices?.().coding.find(choice => choice.model === selection.models.investigation)?.backend;
  const eligible = harness && !Array.isArray(catalog) ? alternatives.filter(row => row.backend === harness) : alternatives;
  const skills = eligible.find(row => !row.missing.length)?.audits ?? [];
  if (!skills.length) {
    const missing = eligible.flatMap(row => row.missing).join(", ") || "the three investigation skills";
    hold("semi_auto", "Enable " + missing + " on the implementing harness" + (harness ? " (" + harness + ")" : "") + ".", "configuration", "skills");
  }
  if (automation.paused) hold("semi_auto", "Automation is paused. Resume separately in Factory.", "authority", "factory");
  if (!canConfirm) for (const reason of selected.plan.holds) hold("semi_auto", reason, "configuration", "project_setup");
  const codingBudgetReady = snapshot.codingBudget?.effectiveUnlimited === true
    || (automation.turnMaxUsd !== undefined && automation.turnMaxUsd <= automation.spendUsd);
  if (!canConfirm && (!automation.spendUsd || !codingBudgetReady)) {
    hold("semi_auto", snapshot.codingBudget?.holdReason ?? "Authorize a daily budget and confirm a per-turn maximum within it.", "authority", "project_setup");
  }
  const route = selectFactoryDecisionRoute({ ...automation, jevModel: jev, openaiReady: false });
  if (!canConfirm && "hold" in route) hold("semi_auto", route.hold, "configuration", "project_setup");
  // The write keeps a grant only together with the grants it relies on. Hold it
  // for the same inputs, so an approval never offers a change it would leave out.
  function relies(grants: readonly Grant[], on: readonly Grant[]) {
    for (const cause of prerequisites.filter((entry) => on.includes(entry.grant))) {
      for (const grant of grants) {
        // A grant that is already saved has nothing left to hold.
        if (changes.some((entry) => entry.grant === grant)
          && !prerequisites.some((entry) => entry.grant === grant && entry.reason === cause.reason)) prerequisites.push({ ...cause, grant });
      }
    }
  }
  if (isLive(current)) relies(["track_project", "pr_late", "repair_push", "open_ready_pr"], ["observe_merge", "pr_late", "route_jev", "semi_auto"]);
  relies(["model_plan"], ["route_jev"]);
  relies(["semi_auto"], ["observe_merge", "pr_late", "route_jev"]);
  relies(["open_ready_pr", "repair_push", "semi_auto"], ["pr_late", "observe_merge", "track_project"]);
  const requiredGrants = factorySetupGrants.filter((grant) => changes.some((change) => change.grant === grant));
  // Decision calls need tracking in the same approval. Without it, the choice could only be refused.
  if (requiredGrants.includes("track_project") && prerequisites.some((entry) => entry.grant === "track_project")
    && !spending.holds.some((entry) => entry.grant === "decision_calls")) {
    spending.holds.push({ grant: "decision_calls", reason: "Project tracking can’t be approved yet." });
  }
  const offeredSpending = spendingOptIns.filter(({ grant }) => !spending.holds.some((entry) => entry.grant === grant));
  const offerAutoMerge = !autoMerge && (!preferences || (preferences.autoMergeLow && (preferences.semiAuto || isLive(current)))) && !prerequisites.some((entry) => autoMergeRequires.includes(entry.grant));
  const optIns: NonNullable<FactorySetupPlan["optIns"]> = [...offeredSpending, ...offerAutoMerge
    ? [{ grant: "auto_merge_low" as const, setting: "mergeAuthority", before: current.mergeAuthority, after: "auto_low" }] : []];
  const plan: FactorySetupPlan = {
    ...(preferences ? { preferences } : {}),
    ...(canConfirm ? { codingPlan: { digest: selected.plan.digest, requiresConfirmation } } : {}),
    projectKey, instanceId: owner.instanceId, instanceLabel: owner.label, head, changes, requiredGrants,
    prerequisites: preferences && !preferences.semiAuto && !isLive(current)
      ? prerequisites.filter(({ grant }) => grant !== "semi_auto") : prerequisites,
    ...(optIns.length ? { optIns } : {}), spending,
    info: [
      { setting: "Models and accounts", value: modelSummary(selected) },
      { setting: "Branch intake", value: "PR Late checks idle local threads for a linked, clean branch ahead of its base. Unlinked branches are excluded." },
      { setting: "Signed commits", value: "Already enforced by the pr-late launch" },
      { setting: "Included in pr-late", value: "CI repair and conflict recovery" },
      { setting: "Planning", value: FACTORY_UX_PLANNING },
      ...alternatives.map(row => ({
        setting: "Project audit catalog",
        value: row.backend + " · " + row.audits.join(", ") + (row.missing.length ? " · missing " + row.missing.join(", ") : ""),
      })),
      { setting: "Before publication", value: "Recheck the implementing harness in its worktree before spending. Fix findings, review independently with auto-fix, rebase if needed and verify signed commits." },
      { setting: "Publication", value: "One ready PR requires the effective auto_ready gate and repository and thread forge permission." },
      { setting: "Attached PR recovery", value: "PR Late handles CI flakes, regressions and conflicts with repair permission. Requires Auto-fix on the winning thread and applicable project rules." },
      { setting: "Separate workflow", value: "Does not enroll ci-red-triage-and-fix." },
      { setting: "Jev", value: "Project recovery and risk classifications only. Machine defaults stay unchanged." },
      { setting: "Coding model costs", value: canConfirm ? "Review the proposed amounts and confirm each maximum below." : "Confirm separately in Factory project setup. A changed decision model needs a fresh confirmation." },
      ...changes.some(change => change.grant === "observe_merge") ? []
        : [{ setting: "Merge", value: autoMerge ? "Unchanged: automatic for low-risk PRs" : "Unchanged: observe" }],
      ...autoMerge ? [] : [{ setting: "Low-risk auto-merge", value: offerAutoMerge
        ? "Off unless you allow it separately. Each merge still needs fresh checks, required approvals and a low-risk assessment."
        : "Not offered until semi-auto is ready. It always needs a separate approval." }],
    ],
    ...(env.repositoryKey ? { repositoryKey: env.repositoryKey } : {}),
    revision: setupDigest([
      snapshot.revision, head, project.origin, project.policy, project.warnings, env.githubEnabled, decisionRevision,
      snapshot.plan.digest, selected.plan.digest, preferences, skills, alternatives, changes, prerequisites, calls.model, calls.revision, spending, optIns,
    ]),
  };
  const observed = {
    ...current, models: automation.models, modelOptions: automation.modelOptions ?? {}, head, policyHead: source.commitOid, effectiveMode: snapshot.effectiveMode,
    effectiveWorkflow: snapshot.workflow.workflowId, effectiveOpenPrAuthority: snapshot.openPrAuthority,
    effectiveSpendUsd: automation.spendUsd, spendPeriod: "UTC day", spendScope: "project",
    // Same amounts as the Factory title bar. Reservations count until a final charge is confirmed.
    usedTodayUsd: env.costToday?.usedUsd ?? null, spentTodayUsd: env.costToday?.spentUsd ?? null, heldTodayUsd: env.costToday?.heldUsd ?? null,
    remainingTodayUsd: env.costToday ? Math.max(0, Math.round((automation.spendUsd - env.costToday.usedUsd) * 1_000_000) / 1_000_000) : null,
    dailyLimitSources: snapshot.dailyLimits?.map(({ source, usd }) => source + " " + formatSpendUsd(usd)).join(", ") ?? null,
    unlimitedSpending: false,
    codingBudgetMode: resolveFactoryCodingBudgetMode(automation),
    codingDollarLimitDisabled: snapshot.codingBudget?.effectiveUnlimited === true,
    codingBudgetHoldReason: snapshot.codingBudget?.holdReason ?? null,
    effectiveTurnMaxUsd: snapshot.codingBudget?.effectiveUnlimited ? null : (automation.turnMaxUsd ?? null),
    effectiveJevMaxUsd: automation.jevMaxUsd ?? null, effectiveDecisionProvider: "hold" in route ? null : route.provider,
    subscriptionCodingPlans: snapshot.plan.subscriptionCoding?.coveredPlans ?? [],
    nonDollarSafeguards: `${FACTORY_LAUNCH_REQUEST_CEILINGS.threadsPerProjectDay} threads/day, ${FACTORY_LAUNCH_REQUEST_CEILINGS.turnsPerThreadDay} coding turns/thread/day, ${FACTORY_LAUNCH_REQUEST_CEILINGS.decisionsPerThreadDay} decisions/thread/day`,
    paused: automation.paused, excludedThreads: automation.excludedThreadRefs.length,
    projectRecoveryEnabled: env.recoveryEnabled === true, githubEnabled: env.githubEnabled === true,
    eligibleThreads: snapshot.eligibleThreadRefs.length, ownerVerified: env.ownership.complete,
    steps: snapshot.workflow.steps.map((step) => step.kind), skills,
  };
  const fleetScope = { instanceId: owner.instanceId, repositoryKey: env.repositoryKey };
  return {
    plan, current, snapshot, selection, selected, decisionRevision, jev, calls,
    fleetScope, revision: factorySettingsRevision(env.config, projectKey, fleetScope),
    repositoryRevision: repositoryRevision(project),
    // An older project may have opted into tracking through standing merge
    // alone. Revoking it must not also remove the project from Factory.
    preserveTracking: current.tracked && env.config.tracking?.[projectKey] === undefined
      && current.standingMergeAuthority && !hasExplicitFactoryPolicy({ ...localPolicy, standingMergeAuthority: false }),
    readback: Object.entries(observed).map(([setting, value]) => ({ setting, value })),
  };
}

type Observation = ReturnType<typeof describe>;

function selectedGrants(state: Observation, approved: readonly Grant[], spending?: FactorySpendingApproval) {
  const { plan, current } = state;
  const selected = new Set(approvableSetupGrants(plan).filter((grant) => approved.includes(grant)));
  // Don't activate dormant authority by tracking a previously untracked live
  // project. A partial approval must never substitute another workflow or route.
  function ready(grant: Grant) {
    return !plan.prerequisites.some((entry) => entry.grant === grant)
      && (!plan.requiredGrants.includes(grant) || selected.has(grant));
  }
  if (!ready("observe_merge") || !ready("pr_late") || !ready("route_jev") || !ready("semi_auto")) {
    if (isLive(current)) {
      selected.delete("track_project");
      selected.delete("pr_late");
      selected.delete("repair_push");
      selected.delete("open_ready_pr");
    }
    selected.delete("semi_auto");
  }
  if (!ready("pr_late") || !ready("observe_merge") || !ready("track_project")) {
    selected.delete("open_ready_pr");
    selected.delete("repair_push");
    selected.delete("semi_auto");
  }
  if (!ready("route_jev")) selected.delete("model_plan");
  if (plan.codingPlan) {
    const offered = offeredSetupGrants(plan);
    const requested = approved.filter((grant) => offered.includes(grant)
      && (grant !== "auto_merge_low" || autoMergeRequires.every(ready)));
    const next = [...selected, ...requested];
    return setupSpendingError(plan, next, spending) ? [] : next;
  }
  // Recheck after the rules above removed grants, so calls never outlive the
  // route, tracking or limit they were approved with.
  const spendingGrants = offeredSetupGrants(plan).filter((grant) => grant !== "auto_merge_low" && approved.includes(grant));
  for (const grant of spendingGrants) {
    const next = [...selected, grant];
    const amounts = {
      ...next.includes("daily_spend") ? { dailyUsd: spending?.dailyUsd } : {},
      ...next.includes("decision_calls") ? { decisionMaxUsd: spending?.decisionMaxUsd } : {},
    };
    if (!setupSpendingError(plan, next, amounts)) selected.add(grant);
  }
  // Last, so a grant removed above also withholds the merge authority built on it.
  if (approved.includes("auto_merge_low") && offeredSetupGrants(plan).includes("auto_merge_low")
    && autoMergeRequires.every(ready)) selected.add("auto_merge_low");
  return [...selected];
}

function failure(status: "failed" | "stale", reason: string, state?: Observation): FactorySetupOutcome {
  return { status, readback: state?.readback ?? [], remaining: [{ grant: "pr_late", reason }] };
}

export function createFactorySetupReconciler(ports: FactoryReconciliationPorts) {
  async function inspect(key: string, preferences?: FactorySetupPlan["preferences"]) {
    if (!key.startsWith("directory:") || !isAbsolute(key.slice("directory:".length))) {
      throw new Error("Machine-wide setup is unsupported. Select one registered local Git project.");
    }
    const project = await ports.readRegisteredPolicy(key);
    if (canonicalizeNavigationPath(key.slice("directory:".length)) !== canonicalizeNavigationPath(project.directory)) {
      throw new Error("The registered project changed.");
    }
    const skills = await ports.skills(key).catch((): string[] => []);
    const env = await ports.environment(key, project.origin);
    const head = await ports.head(project.directory);
    // The proposal snapshot and the guarded write revision must observe the
    // same settings, even if an operator edits them while Git resolves HEAD.
    const snapshot = projectSetupSnapshot(key, env, project);
    return describe(snapshot, project, env, skills, head, preferences);
  }

  async function apply(
    plan: FactorySetupPlan, approved: readonly Grant[], authorize?: () => Promise<void>, spending?: FactorySpendingApproval,
  ): Promise<FactorySetupOutcome> {
    const { projectKey } = plan;
    const before = await inspect(projectKey, plan.preferences).catch(() => undefined);
    if (!before || setupDigest(before.plan) !== setupDigest(plan)
      || approved.some((grant) => !plan.requiredGrants.includes(grant) && !offeredSetupGrants(plan).includes(grant))) {
      return failure("stale", "Refresh the project, HEAD and settings before approving.", before);
    }
    const grants = selectedGrants(before, approved, spending);
    // The operator's amounts, not the offered ones, are what the readback must show.
    const expected = new Map([...before.plan.changes, ...before.plan.optIns ?? []]
      .filter((change) => grants.includes(change.grant)).map((change) => [change.setting, change]));
    let after = before;
    if (grants.length) {
      const { assignment } = before.snapshot;
      const automation = grants.includes("model_plan") ? before.selection : resolveFactoryProjectAutomation(assignment);
      const coding = grants.includes("coding_turns");
      const route = grants.includes("route_jev");
      const daily = grants.includes("daily_spend") ? spending?.dailyUsd : undefined;
      const { model, revision } = before.calls;
      const maxUsd = grants.includes("decision_calls")
        ? before.plan.spending?.decision?.bound === "computed" ? before.plan.spending.decision.maxUsd : spending?.decisionMaxUsd
        : undefined;
      const decisionCalls = maxUsd !== undefined && model && revision
        ? { maxUsd, planDigest: factoryDecisionCallDigest(model, revision, maxUsd) } : undefined;
      if (daily !== undefined) expected.set("dailySpendUsd", { grant: "daily_spend", setting: "dailySpendUsd", before: null, after: daily });
      if (decisionCalls) {
        for (const [setting, after] of [["decisionCallsApproved", true], ["decisionCallMaxUsd", maxUsd]] as const) {
          expected.set(setting, { grant: "decision_calls", setting, before: null, after });
        }
      }
      const unlimitedCoding = coding && spending?.codingBudgetMode === "unlimited";
      const turn = coding ? (unlimitedCoding ? undefined : spending?.turnMaxUsd) : undefined;
      const jevCost = coding ? maxUsd ?? before.snapshot.decisionCalls?.maxUsd : undefined;
      if (coding) {
        if (unlimitedCoding) {
          for (const [setting, after] of [
            ["codingBudgetMode", "unlimited"],
            ["codingDollarLimitDisabled", true],
            ["turnMaxUsd", null],
            ["jevMaxUsd", jevCost],
            ["costsConfirmed", true],
          ] as const) {
            expected.set(setting, { grant: "coding_turns", setting, before: null, after });
          }
        } else {
          for (const [setting, after] of [
            ["codingBudgetMode", "capped"],
            ["codingDollarLimitDisabled", false],
            ["turnMaxUsd", turn],
            ["jevMaxUsd", jevCost],
            ["costsConfirmed", true],
          ] as const) {
            expected.set(setting, { grant: "coding_turns", setting, before: null, after });
          }
        }
      }
      const write: FactoryReconciliationWrite = {
        projectKey, grants, revision: before.revision, fleetScope: before.fleetScope,
        preserveTracking: grants.includes("observe_merge") && before.preserveTracking,
        decisionRevision: decisionCalls ? revision
          : route || coding || grants.includes("model_plan") || grants.includes("semi_auto") ? before.decisionRevision : undefined,
        assignment: {
          ...assignment,
          ...coding ? { attestedPlanDigest: before.selected.plan.digest } : {},
          ...route || coding || grants.includes("model_plan") || daily !== undefined ? { automation: {
            ...automation,
            ...coding ? {
              turnMaxUsd: turn,
              jevMaxUsd: jevCost,
              codingBudgetMode: unlimitedCoding ? "unlimited" as const : undefined,
            } : {},
            ...daily !== undefined ? { spendUsd: daily } : {},
            ...route ? { models: { ...automation.models, decision: before.jev } } : {},
          } } : {},
          ...decisionCalls ? { decisionCalls } : {},
        },
      };
      await authorize?.();
      if (plan.preferences) {
        const checked = await inspect(projectKey, plan.preferences).catch(() => undefined);
        if (!checked || setupDigest(checked.plan) !== setupDigest(plan)) return failure("stale", "Refresh the approved model plan.");
      }
      const project = await ports.readRegisteredPolicy(projectKey).catch(() => undefined);
      if (!project || repositoryRevision(project) !== before.repositoryRevision
        || await ports.head(project.directory).catch(() => undefined) !== plan.head) {
        return failure("stale", "Project HEAD or repository policy changed during approval.");
      }
      await authorize?.();
      const saved = await ports.save(write).then(
        () => true,
        (error: unknown) => error instanceof FactorySetupConflict ? error : false,
      );
      // The config watcher may still expose the old snapshot. Never report it as a fresh readback.
      if (saved instanceof FactorySetupConflict) return failure("stale", saved.message);
      const fresh = await inspect(projectKey, plan.preferences).catch(() => undefined);
      if (!fresh) return failure("failed", "Unable to verify saved settings. Refresh before retrying.");
      if (fresh.plan.head !== plan.head || fresh.plan.instanceId !== plan.instanceId || fresh.plan.repositoryKey !== plan.repositoryKey
        || fresh.repositoryRevision !== before.repositoryRevision || fresh.decisionRevision !== before.decisionRevision
        || fresh.calls.revision !== before.calls.revision || fresh.calls.fleetLimit !== before.calls.fleetLimit
        || ((coding || grants.includes("model_plan")) && fresh.snapshot.plan.digest !== before.selected.plan.digest)
        || !fresh.snapshot.ownership.complete || (!saved && fresh.plan.revision !== plan.revision)) {
        return failure("stale", "Project or settings changed during approval. Verify the readback.", fresh);
      }
      if (!saved) return failure("failed", "Factory could not save the approved settings.", fresh);
      after = fresh;
    }
    const remaining = [...after.plan.prerequisites];
    // A new plan can omit a setting when its prerequisite disappeared. Verify
    // the original approved values directly against the owner's fresh read.
    for (const { setting, value } of after.readback) {
      const change = expected.get(setting);
      if (change && value !== change.after
        && !remaining.some((entry) => entry.grant === change.grant)) {
        remaining.push({ grant: change.grant, reason: "The owner could not confirm " + setting + "." });
      }
    }
    // An offered setting the operator left out is not unfinished work.
    for (const grant of offeredSetupGrants(before.plan)) {
      if (approved.includes(grant) && !grants.includes(grant)) {
        remaining.push({ grant, reason: grant === "auto_merge_low"
          ? "Requires semi-auto, PR Late and project tracking in the same approval."
          : setupSpendingError(before.plan, grants.concat(grant), spending) ?? "Not approved." });
      }
    }
    for (const grant of after.plan.requiredGrants) {
      if (remaining.some((entry) => entry.grant === grant)) continue;
      const reason = !approved.includes(grant) ? "Not approved."
        : grants.includes(grant) ? "The approved setting was not confirmed."
          : "Requires the corresponding project tracking, PR Late and observation-only grants.";
      remaining.push({ grant, reason });
    }
    return { status: remaining.length ? "partial" : "applied", readback: after.readback, remaining };
  }
  return { async plan(key: string, preferences?: FactorySetupPlan["preferences"]): Promise<FactorySetupPlan> { return (await inspect(key, preferences)).plan; }, apply };
}

type SetupService = Pick<ReturnType<typeof getDesktopAppServerService>,
  "readFactorySetupProject" | "readFactoryReconciliationEnvironment" | "listFactoryProjectSkills" | "saveFactorySetupAssignment">;

export function createDesktopFactorySetupReconciler(service: SetupService) {
  return createFactorySetupReconciler({
    readRegisteredPolicy: (key) => service.readFactorySetupProject(key),
    environment: (key, origin) => service.readFactoryReconciliationEnvironment(key, origin),
    head: readFactoryProjectHead,
    skills: async (projectKey) => (await service.listFactoryProjectSkills({ projectKey })).auditCatalog ?? {},
    async save({ projectKey, assignment, revision, decisionRevision, grants, preserveTracking, fleetScope }) {
      await service.saveFactorySetupAssignment(projectKey, assignment, revision, preserveTracking, decisionRevision, grants, fleetScope);
    },
  });
}
