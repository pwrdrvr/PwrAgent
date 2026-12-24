import fc from "fast-check";
import { expect, it } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import {
  FACTORY_PR_LATE_SKILLS, resolveFactoryProjectAutomation, type FactoryProjectWorkflowAssignment,
} from "@pwragent/shared/factory-workflow";
import { approvableSetupGrants, offeredSetupGrants } from "@pwragent/shared/setup-proposal";
import type { FactorySetupEnvironment } from "../factory/factory-project-setup";
import { createFactorySetupReconciler, type FactoryReconciliationPorts } from "../factory/factory-setup-reconciliation";
import { dstRunCount } from "./helpers/dst-kit";

const key = "directory:/fixture";

const scenario = fc.record({
  tracked: fc.boolean(),
  workflowId: fc.constantFrom("pr-early" as const, "pr-late" as const),
  customSteps: fc.boolean(),
  live: fc.boolean(),
  localMode: fc.constantFrom(undefined, "semi_auto" as const, "off" as const),
  standingMerge: fc.boolean(),
  mergeAuthority: fc.constantFrom("observe" as const, "auto_low" as const),
  repairAuthority: fc.constantFrom("ask" as const, "auto_push" as const),
  openPrAuthority: fc.constantFrom(undefined, "auto_ready" as const),
  models: fc.boolean(),
  decision: fc.constantFrom(undefined, "jev-latest", "jev-preview"),
  spendUsd: fc.constantFrom(0, 2),
  costs: fc.boolean(),
  paused: fc.boolean(),
  github: fc.boolean(),
  recovery: fc.boolean(),
  jev: fc.boolean(),
  skills: fc.boolean(),
  remote: fc.boolean(),
  policy: fc.constantFrom("none" as const, "off" as const, "unreadable" as const),
});
type Scenario = typeof scenario extends fc.Arbitrary<infer T> ? T : never;

function owner(input: Scenario) {
  const assignment: FactoryProjectWorkflowAssignment = {
    workflowId: input.workflowId, openPrAuthority: input.openPrAuthority,
    ...input.customSteps ? { override: { basedOnRevision: 1, steps: [] } } : {},
    ...input.costs ? { attestedPlanDigest: "test" } : {},
    automation: {
      ...resolveFactoryProjectAutomation(), mode: input.live ? "live" : "observe", paused: input.paused,
      spendUsd: input.spendUsd, ...input.costs ? { turnMaxUsd: 1, jevMaxUsd: 0.1 } : {},
      repairAuthority: input.repairAuthority, mergeAuthority: input.mergeAuthority,
      models: { ...input.models ? { investigation: "coder", repair: "coder", review: "coder" } : {}, ...input.decision ? { decision: input.decision } : {} },
    },
  };
  const env: FactorySetupEnvironment = {
    owner: { instanceId: "local", label: "Fixture" }, ownership: { complete: true, warnings: [] },
    localThreadRefs: [], localOnly: false, repositoryKey: input.remote ? "github.com/org/repo" : undefined,
    githubEnabled: input.github, recoveryEnabled: input.recovery,
    ...input.jev ? { jevModel: "jev-latest", decisionRevision: () => "fixture" } : {},
    modelPlan: () => ({ digest: "test", summaries: [], holds: [] }),
    config: {
      tracking: { [key]: input.tracked },
      projectPolicies: { [key]: { ...input.localMode ? { autopilotMode: input.localMode } : {}, ...input.standingMerge ? { standingMergeAuthority: true } : {} } },
      workflowLibrary: { workflows: [], snippets: [], assignments: { [key]: assignment } },
    },
  };
  const saves: string[][] = [];
  const ports: FactoryReconciliationPorts = {
    readRegisteredPolicy: async () => ({
      directory: "/fixture", ...input.remote ? { origin: { host: "github.com", owner: "org", repo: "repo" } } : {},
      ...parseFactoryPolicy(input.policy === "off" ? "---\nautopilot:\n  mode: off\n---" : undefined, {
        ref: "origin/main", commitOid: input.policy === "unreadable" ? "0".repeat(40) : "a".repeat(40), found: input.policy === "off",
      }, env.config.projectPolicies?.[key]),
    }),
    environment: async () => env,
    skills: async () => input.skills ? [...FACTORY_PR_LATE_SKILLS] : [],
    head: async () => "b".repeat(40),
    // The owner writes only approved settings, as approvedProjectEdit does.
    async save({ grants, assignment: next }) {
      saves.push(grants);
      const has = (grant: string) => (grants as string[]).includes(grant);
      const row = env.config.workflowLibrary!.assignments[key]!;
      const policy = env.config.projectPolicies![key]!;
      const automation = { ...row.automation! };
      if (has("track_project")) env.config.tracking = { [key]: true };
      if (has("observe_merge")) { automation.mergeAuthority = "observe"; env.config.projectPolicies = { [key]: { ...policy, standingMergeAuthority: false } }; }
      if (has("repair_push")) automation.repairAuthority = "auto_push";
      if (has("semi_auto")) { automation.mode = "live"; env.config.projectPolicies = { [key]: { ...env.config.projectPolicies![key], autopilotMode: "semi_auto" } }; }
      if (has("route_jev")) { automation.models = { ...automation.models, decision: next.automation!.models.decision }; delete automation.turnMaxUsd; delete automation.jevMaxUsd; }
      if (has("daily_spend")) automation.spendUsd = next.automation!.spendUsd;
      if (has("auto_merge_low")) automation.mergeAuthority = "auto_low";
      env.config.workflowLibrary!.assignments[key] = {
        ...row, automation,
        ...has("pr_late") ? { workflowId: "pr-late" } : {}, ...has("open_ready_pr") ? { openPrAuthority: "auto_ready" as const } : {},
        ...has("route_jev") ? { attestedPlanDigest: undefined } : {},
        ...has("decision_calls") ? { decisionCalls: next.decisionCalls } : {},
      };
    },
  };
  return { engine: createFactorySetupReconciler(ports), saves };
}

const ready: Scenario = {
  tracked: false, workflowId: "pr-early", customSteps: false, live: false, localMode: undefined, standingMerge: false,
  mergeAuthority: "observe", repairAuthority: "ask", openPrAuthority: undefined, models: true, decision: "jev-latest", spendUsd: 2,
  costs: true, paused: false, github: true, recovery: true, jev: true, skills: true, remote: true, policy: "none",
};

const amounts = { dailyUsd: 5, decisionMaxUsd: 0.1 };

/** Every change the card offers is saved by approving it, so no request asks for the same approval twice. */
async function approveEverything(input: Scenario) {
  const { engine, saves } = owner(input);
  for (let round = 0; round < 6; round++) {
    const plan = await engine.plan(key);
    const choices = offeredSetupGrants(plan).filter((grant) => round === 0 || grant !== "daily_spend");
    const offered = [...approvableSetupGrants(plan), ...choices];
    if (!offered.length) return;
    const { remaining } = await engine.apply(plan, offered, undefined, {
      ...offered.includes("daily_spend") ? { dailyUsd: amounts.dailyUsd } : {},
      ...offered.includes("decision_calls") && plan.spending?.decision?.bound === "operator" ? { decisionMaxUsd: amounts.decisionMaxUsd } : {},
    });
    expect({ round, saved: [...saves.at(-1) ?? []].sort() }).toEqual({ round, saved: [...offered].sort() });
    expect({ round, unconfirmed: remaining.filter(({ grant }) => offered.includes(grant)) }).toEqual({ round, unconfirmed: [] });
    const next = await engine.plan(key);
    const again = [...approvableSetupGrants(next), ...offeredSetupGrants(next).filter((grant) => grant !== "daily_spend")];
    expect({ round, again: again.filter((grant) => offered.includes(grant)) }).toEqual({ round, again: [] });
  }
  throw new Error("The request never settled.");
}

// Ready PRs were offered while PR Late could not be saved, so approving them
// changed nothing and the next request offered them again.
it("holds ready PRs while PR Late needs its custom steps reviewed", () => approveEverything({ ...ready, customSteps: true }));

// An empty budget let the operator allow decision calls that also need the
// project tracking this request could not save.
it("holds decision calls while project tracking is held", () => approveEverything({
  ...ready, live: true, localMode: "semi_auto", models: false, decision: undefined, spendUsd: 0, costs: false,
  github: false, recovery: false, skills: false, remote: false,
}));

it("saves every change an approval offers", async () => {
  await fc.assert(fc.asyncProperty(scenario, approveEverything), { numRuns: dstRunCount(40) });
});
