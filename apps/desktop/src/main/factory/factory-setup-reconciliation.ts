import { isAbsolute } from "node:path";
import { parseFactoryPolicy, type ParsedFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { selectFactoryDecisionRoute } from "@pwragent/shared/factory-landing-risk";
import {
  BUILTIN_PR_LATE_WORKFLOW_ID, FACTORY_PR_LATE_SKILLS, factoryOpenPrAuthority,
  type FactoryProjectSetupSnapshot,
} from "@pwragent/shared/factory-workflow";
import {
  factorySetupGrants, type FactorySetupBlocker, type FactorySetupGrant, type FactorySetupOutcome, type FactorySetupPlan,
} from "@pwragent/shared/setup-proposal";
import type { getDesktopAppServerService } from "../app-server/desktop-app-server-service";
import { factorySettingsRevision, setupDigest } from "../settings/factory-project-automation";
import { readFactoryProjectHead } from "./factory-branch-evidence";
import { hasExplicitFactoryPolicy } from "./factory-local-authority";
import { projectSetupSnapshot, type FactorySetupEnvironment, type FactorySetupOrigin } from "./factory-project-setup";

type Project = ParsedFactoryPolicy & { directory: string; origin?: FactorySetupOrigin };
type Grant = FactorySetupGrant;
type Snapshot = FactoryProjectSetupSnapshot;

// Compare repository evidence independently of the local settings just saved.
// Applying semi-auto can legitimately change the effective mode.
function repositoryRevision(project: Project) {
  return setupDigest([project.directory, project.origin, project.policy.source]);
}

export interface FactoryReconciliationWrite {
  projectKey: string;
  assignment: Snapshot["assignment"];
  revision: string;
  decisionRevision?: string;
  grants: Grant[];
  preserveTracking?: boolean;
}

export interface FactoryReconciliationPorts {
  readRegisteredPolicy(projectKey: string): Promise<Project>;
  environment(projectKey: string, origin?: FactorySetupOrigin): Promise<FactorySetupEnvironment>;
  head(directory: string): Promise<string>;
  skills(projectKey: string): Promise<string[]>;
  save(input: FactoryReconciliationWrite): Promise<void>;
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
    costsConfirmed: !!assignment.attestedPlanDigest,
    turnMaxUsd: assignment.automation?.turnMaxUsd ?? null,
    jevMaxUsd: assignment.automation?.jevMaxUsd ?? null,
    autopilotMode: localPolicy?.autopilotMode ?? null,
    automationMode: automation.mode,
  };
}

function describe(snapshot: Snapshot, project: Project, env: FactorySetupEnvironment, skills: string[], head: string) {
  const { owner, projectKey, assignment, automation, localPolicy } = snapshot;
  const { source, workflow } = project.policy;
  const current = settings(snapshot);
  const changes: FactorySetupPlan["changes"] = [];
  const prerequisites: FactorySetupBlocker[] = [];
  function change<K extends keyof typeof current>(grant: Grant, setting: K, after: typeof current[K]) {
    const before = current[setting];
    if (before !== after) changes.push({ grant, setting, before, after });
  }
  function hold(grant: Grant, reason: string) {
    prerequisites.push({ grant, reason });
  }
  change("track_project", "tracked", true);
  change("pr_late", "workflowId", BUILTIN_PR_LATE_WORKFLOW_ID);
  change("observe_merge", "mergeAuthority", "observe");
  change("observe_merge", "standingMergeAuthority", false);
  change("open_ready_pr", "openPrAuthority", "auto_ready");
  change("repair_push", "repairAuthority", "auto_push");
  change("semi_auto", "autopilotMode", "semi_auto");
  change("semi_auto", "automationMode", "live");

  // Changing any model invalidates the whole cost binding, including the coding
  // turn limit. Only Factory's operator cost confirmation can issue a new one.
  const jev = env.jevModel;
  const decisionRevision = jev && env.decisionRevision?.(jev);
  if (!jev?.startsWith("jev-") || !decisionRevision) {
    hold("route_jev", "Select a named Jev account and model in Settings on this machine.");
  } else if (current.decisionModel !== jev) {
    change("route_jev", "decisionModel", jev);
    change("route_jev", "costsConfirmed", false);
    change("route_jev", "turnMaxUsd", null);
    change("route_jev", "jevMaxUsd", null);
    hold("semi_auto", "Confirm the new Jev and coding model costs in Factory after changing the route.");
  }
  if (!env.ownership.complete || !owner.instanceId) {
    for (const grant of factorySetupGrants) hold(grant, "Verify the local owner lease and complete thread inventory.");
  }
  if (assignment.override) hold("pr_late", "Review the existing custom steps in Factory before switching to PR Late Standard.");
  if (env.localOnly || project.origin?.host !== "github.com" || !env.repositoryKey) {
    hold("pr_late", "Select a registered project with a verified GitHub delivery remote.");
  }
  if (!env.githubEnabled) {
    hold("open_ready_pr", "Enable GitHub on the owning machine. Publication also checks the repository and thread.");
    hold("repair_push", "Enable GitHub on the owning machine before allowing repair pushes.");
  }
  if (!env.recoveryEnabled) {
    hold("repair_push", "Check background PR polling, Auto-fix availability and project CI, conflict and hands-off rules.");
  }
  if (workflow?.steps.length && factoryOpenPrAuthority(workflow.steps.find((step) => step.kind === "open_pr")) !== "auto_ready") {
    hold("open_ready_pr", "The default branch requires operator approval for publication.");
  }
  if (!source.commitOid || /^0+$/.test(source.commitOid) || (source.found && source.rawMarkdown === undefined)) {
    for (const grant of ["semi_auto", "repair_push", "open_ready_pr"] as const) hold(grant, "Refresh the default branch policy.");
  } else {
    const proposed = parseFactoryPolicy(source.rawMarkdown, source, { ...localPolicy, autopilotMode: "semi_auto" });
    if (proposed.policy.autopilot.mode !== "semi_auto" && proposed.policy.autopilot.mode !== "enforce") {
      hold("semi_auto", "The default branch restricts automatic execution.");
    }
  }
  for (const name of FACTORY_PR_LATE_SKILLS) {
    if (!skills.includes(name)) hold("semi_auto", "Enable " + name + " on the implementing harness.");
  }
  if (automation.paused) hold("semi_auto", "Automation is paused. Resume separately in Factory.");
  for (const reason of snapshot.plan.holds) hold("semi_auto", reason);
  if (!automation.spendUsd || automation.turnMaxUsd === undefined || automation.turnMaxUsd > automation.spendUsd) {
    hold("semi_auto", "Authorize a daily budget and confirm a per-turn maximum within it.");
  }
  const route = selectFactoryDecisionRoute({ ...automation, jevModel: jev, openaiReady: false });
  if ("hold" in route) hold("semi_auto", route.hold);
  const requiredGrants = factorySetupGrants.filter((grant) => changes.some((change) => change.grant === grant));
  const plan = {
    projectKey, instanceId: owner.instanceId, instanceLabel: owner.label, head, changes, requiredGrants, prerequisites,
    info: [
      { setting: "Branch intake", value: "PR Late checks idle local threads for a linked, clean branch ahead of its base. Unlinked branches are excluded." },
      { setting: "Signed commits", value: "Already enforced by the pr-late launch" },
      { setting: "Included in pr-late", value: "CI repair and conflict recovery" },
      { setting: "Before publication", value: "Run " + FACTORY_PR_LATE_SKILLS.join(", ") + ". Fix findings, review independently with auto-fix, rebase if needed and verify signed commits." },
      { setting: "Publication", value: "One ready PR requires the effective auto_ready gate and repository and thread forge permission." },
      { setting: "Attached PR recovery", value: "PR Late handles CI flakes, regressions and conflicts with repair permission. Requires Auto-fix on the winning thread and applicable project rules." },
      { setting: "Separate workflow", value: "Does not enroll ci-red-triage-and-fix." },
      { setting: "Jev", value: "Project recovery and risk classifications only. Machine defaults and coding models stay unchanged." },
      { setting: "Spending", value: "No new spending authority. Changing the decision model requires fresh cost confirmation." },
      { setting: "Spend cap", value: automation.spendUsd === undefined ? "Not set" : "$" + automation.spendUsd },
      ...changes.some(change => change.grant === "observe_merge") ? [] : [{ setting: "Merge", value: "Unchanged: observe" }],
    ],
    ...(env.repositoryKey ? { repositoryKey: env.repositoryKey } : {}),
    revision: setupDigest([
      snapshot.revision, head, project.origin, project.policy, project.warnings, env.githubEnabled, decisionRevision,
      snapshot.plan.digest, skills, changes, prerequisites,
    ]),
  };
  const observed = {
    ...current, head, policyHead: source.commitOid, effectiveMode: snapshot.effectiveMode,
    effectiveWorkflow: snapshot.workflow.workflowId, effectiveOpenPrAuthority: snapshot.openPrAuthority,
    effectiveSpendUsd: automation.spendUsd, effectiveTurnMaxUsd: automation.turnMaxUsd ?? null,
    effectiveJevMaxUsd: automation.jevMaxUsd ?? null, effectiveDecisionProvider: "hold" in route ? null : route.provider,
    paused: automation.paused, excludedThreads: automation.excludedThreadRefs.length,
    projectRecoveryEnabled: env.recoveryEnabled === true, githubEnabled: env.githubEnabled === true,
    eligibleThreads: snapshot.eligibleThreadRefs.length, ownerVerified: env.ownership.complete,
    steps: snapshot.workflow.steps.map((step) => step.kind), skills,
  };
  return {
    plan, current, snapshot, decisionRevision, jev, revision: factorySettingsRevision(env.config, projectKey),
    repositoryRevision: repositoryRevision(project),
    // An older project may have opted into tracking through standing merge
    // alone. Revoking it must not also remove the project from Factory.
    preserveTracking: current.tracked && env.config.tracking?.[projectKey] === undefined
      && current.standingMergeAuthority && !hasExplicitFactoryPolicy({ ...localPolicy, standingMergeAuthority: false }),
    readback: Object.entries(observed).map(([setting, value]) => ({ setting, value })),
  };
}

type Observation = ReturnType<typeof describe>;

function selectedGrants(state: Observation, approved: readonly Grant[]) {
  const { plan, current } = state;
  const selected = new Set(plan.requiredGrants.filter((grant) =>
    approved.includes(grant) && !plan.prerequisites.some((entry) => entry.grant === grant)));
  // Don't activate dormant authority by tracking a previously untracked live
  // project. A partial approval must never substitute another workflow or route.
  function ready(grant: Grant) {
    return !plan.prerequisites.some((entry) => entry.grant === grant)
      && (!plan.requiredGrants.includes(grant) || selected.has(grant));
  }
  if (!ready("observe_merge") || !ready("pr_late") || !ready("route_jev") || !ready("semi_auto")) {
    if (current.automationMode === "live" && current.autopilotMode === "semi_auto") {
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
  return [...selected];
}

function failure(status: "failed" | "stale", reason: string, state?: Observation): FactorySetupOutcome {
  return { status, readback: state?.readback ?? [], remaining: [{ grant: "pr_late", reason }] };
}

export function createFactorySetupReconciler(ports: FactoryReconciliationPorts) {
  async function inspect(key: string) {
    if (!key.startsWith("directory:") || !isAbsolute(key.slice("directory:".length))) {
      throw new Error("Machine-wide setup is unsupported. Select one registered local Git project.");
    }
    const project = await ports.readRegisteredPolicy(key);
    if (key !== "directory:" + project.directory) throw new Error("The registered project changed.");
    const skills = await ports.skills(key).catch((): string[] => []);
    const env = await ports.environment(key, project.origin);
    const head = await ports.head(project.directory);
    // The proposal snapshot and the guarded write revision must observe the
    // same settings, even if an operator edits them while Git resolves HEAD.
    const snapshot = projectSetupSnapshot(key, env, project);
    return describe(snapshot, project, env, FACTORY_PR_LATE_SKILLS.filter((name) => skills.includes(name)), head);
  }

  async function apply(
    plan: FactorySetupPlan, approved: readonly Grant[], authorize?: () => Promise<void>,
  ): Promise<FactorySetupOutcome> {
    const { projectKey } = plan;
    const before = await inspect(projectKey).catch(() => undefined);
    if (!before || setupDigest(before.plan) !== setupDigest(plan) || approved.some((grant) => !plan.requiredGrants.includes(grant))) {
      return failure("stale", "Refresh the project, HEAD and settings before approving.", before);
    }
    const grants = selectedGrants(before, approved);
    let after = before;
    if (grants.length) {
      const { assignment, automation } = before.snapshot;
      const route = grants.includes("route_jev");
      const write = {
        projectKey, grants, revision: before.revision,
        preserveTracking: grants.includes("observe_merge") && before.preserveTracking,
        decisionRevision: route || grants.includes("semi_auto") ? before.decisionRevision : undefined,
        assignment: route ? { ...assignment, automation: { ...automation, models: { ...automation.models, decision: before.jev } } }
          : assignment,
      };
      await authorize?.();
      const project = await ports.readRegisteredPolicy(projectKey).catch(() => undefined);
      if (!project || repositoryRevision(project) !== before.repositoryRevision
        || await ports.head(project.directory).catch(() => undefined) !== plan.head) {
        return failure("stale", "Project HEAD or repository policy changed during approval.");
      }
      await authorize?.();
      const saved = await ports.save(write).then(() => true, () => false);
      const fresh = await inspect(projectKey).catch(() => undefined);
      if (!fresh) return failure("failed", "Unable to verify saved settings. Refresh before retrying.");
      if (fresh.plan.head !== plan.head || fresh.plan.instanceId !== plan.instanceId || fresh.plan.repositoryKey !== plan.repositoryKey
        || fresh.repositoryRevision !== before.repositoryRevision || fresh.decisionRevision !== before.decisionRevision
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
      const change = before.plan.changes.find((entry) => entry.setting === setting);
      if (change && grants.includes(change.grant) && value !== change.after
        && !remaining.some((entry) => entry.grant === change.grant)) {
        remaining.push({ grant: change.grant, reason: "The owner could not confirm " + setting + "." });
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
  return { async plan(key: string): Promise<FactorySetupPlan> { return (await inspect(key)).plan; }, apply };
}

type SetupService = Pick<ReturnType<typeof getDesktopAppServerService>,
  "readFactorySetupProject" | "readFactoryReconciliationEnvironment" | "listFactoryProjectSkills" | "saveFactorySetupAssignment">;

export function createDesktopFactorySetupReconciler(service: SetupService) {
  return createFactorySetupReconciler({
    readRegisteredPolicy: (key) => service.readFactorySetupProject(key),
    environment: (key, origin) => service.readFactoryReconciliationEnvironment(key, origin),
    head: readFactoryProjectHead,
    skills: async (projectKey) => (await service.listFactoryProjectSkills({ projectKey })).skills.map((skill) => skill.name),
    async save({ projectKey, assignment, revision, decisionRevision, grants, preserveTracking }) {
      await service.saveFactorySetupAssignment(projectKey, assignment, revision, preserveTracking, decisionRevision, grants);
    },
  });
}
