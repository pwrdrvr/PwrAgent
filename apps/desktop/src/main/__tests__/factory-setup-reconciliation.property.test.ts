import fc from "fast-check";
import { expect, it } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { FACTORY_PR_LATE_SKILLS, resolveFactoryProjectAutomation } from "@pwragent/shared/factory-workflow";
import type { FactorySetupGrant } from "@pwragent/shared/setup-proposal";
import type { FactorySetupEnvironment } from "../factory/factory-project-setup";
import { createFactorySetupReconciler, type FactoryReconciliationPorts } from "../factory/factory-setup-reconciliation";
import { factorySettingsRevision } from "../settings/factory-project-automation";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const projectKey = "directory:/fixture";
const base = "a".repeat(40);
const head = "b".repeat(40);

function fixture(step: (boundary?: "head" | "save") => Promise<void> = async () => {}) {
  const state = {
    head, base, commits: [] as string[], skills: [...FACTORY_PR_LATE_SKILLS] as string[], markdown: undefined as string | undefined,
  };
  const env: FactorySetupEnvironment = {
    owner: { instanceId: "local", label: "Fixture" }, ownership: { complete: true, warnings: [] },
    localThreadRefs: ["excluded", "included"], localOnly: false, repositoryKey: "github.com/org/repo",
    githubEnabled: true, recoveryEnabled: true, jevModel: "jev-latest", decisionRevision: () => "fixture",
    modelPlan: () => ({ digest: "test", summaries: [], holds: [] }),
    config: {
      tracking: { [projectKey]: false }, projectPolicies: { [projectKey]: { standingMergeAuthority: true } },
      workflowLibrary: { workflows: [], snippets: [], assignments: {
        [projectKey]: { workflowId: "pr-early", attestedPlanDigest: "test", automation: {
          ...resolveFactoryProjectAutomation(), spendUsd: 2, turnMaxUsd: 1, jevMaxUsd: 0.1,
          excludedThreadRefs: ["excluded"], mergeAuthority: "auto_low",
          models: { investigation: "coder", repair: "coder", review: "coder", decision: "jev-latest" },
        } },
      } },
    },
  };
  const ports: FactoryReconciliationPorts = {
    async readRegisteredPolicy() {
      await step();
      return {
        directory: "/fixture", origin: { host: "github.com", owner: "org", repo: "repo" },
        ...parseFactoryPolicy(state.markdown, {
          ref: "origin/main", commitOid: state.base, found: !!state.markdown,
        }, env.config.projectPolicies?.[projectKey]),
      };
    },
    async environment() { await step(); return env; },
    async skills() { await step(); return state.skills; },
    async head() { await step("head"); return state.head; },
    async save(write) {
      await step("save");
      const current = factorySettingsRevision(env.config, projectKey);
      if (write.revision !== current) throw new Error("stale");
      state.commits.push(current);
      if (write.grants.includes("track_project")) env.config.tracking = { [projectKey]: true };
    },
  };
  return { state, env, ports, engine: createFactorySetupReconciler(ports) };
}

it("each subset changes only approved grants, with independent prerequisites for authority", async () => {
  const { engine, ports } = fixture();
  const plan = await engine.plan(projectKey);
  expect(plan.prerequisites).toEqual([]);
  const choices = plan.requiredGrants;
  for (let i = 0; i < 2 ** choices.length; i++) {
    const approved = choices.filter((_, index) => i & (1 << index));
    const enabled = (grant: FactorySetupGrant) => approved.includes(grant);
    const ready = enabled("track_project") && enabled("pr_late") && enabled("observe_merge");
    let saved: FactorySetupGrant[] = [];
    ports.save = async ({ grants }) => { saved = grants; };
    const outcome = await engine.apply(plan, approved);
    expect(saved).toEqual(approved.filter((grant) =>
      ready || grant === "track_project" || grant === "pr_late" || grant === "observe_merge"));
    // An acknowledged write with unchanged owner readback cannot prove success.
    expect(outcome.status).not.toBe("applied");
  }
});

it.each(["head", "base", "project", "owner", "settings", "account", "policy", "skills"] as const)(
  "rejects a stale %s before dispatch", async (change) => {
    const { state, env, engine } = fixture();
    const plan = await engine.plan(projectKey);
    switch (change) {
      case "head": state.head = "c".repeat(40); break;
      case "base": state.base = "c".repeat(40); break;
      case "project": env.repositoryKey = "github.com/org/other"; break;
      case "owner": env.owner.instanceId = "other"; break;
      case "settings": env.config.tracking = { [projectKey]: true }; break;
      case "account": env.decisionRevision = () => "other"; break;
      case "policy": state.markdown = "---\nautopilot:\n  mode: off\n---"; break;
      case "skills": state.skills.pop(); break;
    }
    expect((await engine.apply(plan, plan.requiredGrants)).status).toBe("stale");
    expect(state.commits).toEqual([]);
  },
);

it("never uses machine scope, caller-edited settings, expired approvals or partial ownership", async () => {
  const { state, engine, env } = fixture();
  await expect(engine.plan("*")).rejects.toThrow(/Machine-wide/);
  const plan = await engine.plan(projectKey);
  await expect(engine.apply(plan, plan.requiredGrants, async () => { throw new Error("expired"); })).rejects.toThrow("expired");
  plan.changes[0]!.after = "altered";
  expect((await engine.apply(plan, plan.requiredGrants)).status).toBe("stale");
  env.ownership.complete = false;
  const blocked = await engine.plan(projectKey);
  expect((await engine.apply(blocked, blocked.requiredGrants)).status).toBe("partial");
  expect(state.commits).toEqual([]);
});

it("a moved HEAD during operator revalidation cannot authorize a write", async () => {
  const { state, engine } = fixture();
  const plan = await engine.plan(projectKey);
  const result = await engine.apply(plan, plan.requiredGrants, async () => { state.head = "c".repeat(40); });
  expect(result.status).toBe("stale");
  expect(state.commits).toEqual([]);
});

async function overlap(order: "head" | "save" | "after" | fc.Scheduler) {
  const scheduler = typeof order === "string" ? undefined : order;
  let applying = false;
  let editFirst: boolean | undefined;
  const { engine, state, env } = fixture(async (boundary) => {
    if (!applying) return;
    if (scheduler) await scheduler.schedule(Promise.resolve());
    if (boundary === order && editFirst === undefined) edit();
  });
  // Only tracking needs approval. A concurrent import preference changes the
  // same revision without satisfying or undoing the proposed grant.
  env.config.projectPolicies = { [projectKey]: { autopilotMode: "semi_auto" } };
  const assignment = env.config.workflowLibrary!.assignments[projectKey]!;
  assignment.workflowId = "pr-late";
  assignment.openPrAuthority = "auto_ready";
  assignment.automation = {
    ...assignment.automation!, mode: "live", repairAuthority: "auto_push", mergeAuthority: "observe",
  };
  function edit() {
    editFirst = state.commits.length === 0;
    env.config.projectPolicies = { [projectKey]: { autopilotMode: "semi_auto", prImport: "mine" } };
  }

  const approvedRevision = factorySettingsRevision(env.config, projectKey);
  const plan = await engine.plan(projectKey);
  expect(plan.requiredGrants).toEqual(["track_project"]);
  applying = true;
  const apply = engine.apply(plan, plan.requiredGrants);
  if (scheduler) {
    let done = false;
    const work = Promise.all([apply, scheduler.schedule(Promise.resolve()).then(edit)]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    await work;
  }
  const result = await apply;
  if (order === "after") edit();
  if (!scheduler) expect(editFirst).toBe(order !== "after");
  expect(state.commits).toEqual(editFirst ? [] : [approvedRevision]);
  expect(result.status).toBe(editFirst ? "stale" : "applied");
  expect(result.readback).toContainEqual({ setting: "tracked", value: !editFirst });
  expect(env.config.projectPolicies?.[projectKey]?.prImport).toBe("mine");
}

it.each(["head", "save", "after"] as const)("guards commits when a concurrent edit lands at %s", overlap);

it("rejects overlapping edits at the guarded save", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), overlap), { numRuns: dstRunCount(12) });
});

it("does not expand live publication or repair on the previous route when Jev is declined", async () => {
  const { env, engine, ports } = fixture();
  const assignment = env.config.workflowLibrary!.assignments[projectKey]!;
  assignment.workflowId = "pr-late";
  assignment.automation!.mode = "live";
  assignment.automation!.mergeAuthority = "observe";
  assignment.automation!.models.decision = "jev-preview";
  env.config.projectPolicies = { [projectKey]: { autopilotMode: "semi_auto" } };
  env.config.tracking = { [projectKey]: true };
  const plan = await engine.plan(projectKey);
  let writes = 0;
  ports.save = async () => { writes++; };
  const result = await engine.apply(plan, ["repair_push", "open_ready_pr"]);
  expect(result.status).toBe("partial");
  expect(writes).toBe(0);
});

it("never claims success when the owner changes the base policy while saving", async () => {
  const { env, state, engine, ports } = fixture();
  const assignment = env.config.workflowLibrary!.assignments[projectKey]!;
  assignment.workflowId = "pr-late";
  assignment.openPrAuthority = "auto_ready";
  assignment.automation!.mode = "live";
  assignment.automation!.mergeAuthority = "observe";
  env.config.projectPolicies = { [projectKey]: { autopilotMode: "semi_auto" } };
  env.config.tracking = { [projectKey]: true };
  const plan = await engine.plan(projectKey);
  ports.save = async () => {
    assignment.automation!.repairAuthority = "auto_push";
    state.base = "c".repeat(40);
  };
  const result = await engine.apply(plan, plan.requiredGrants);
  expect(result.status).toBe("stale");
  expect(result.readback).toContainEqual({ setting: "repairAuthority", value: "auto_push" });
});

it("keeps unrelated profile workflow text private and respects narrower repository gates", async () => {
  const { env, state, ports, engine } = fixture();
  env.config.workflowLibrary!.assignments[projectKey]!.override = {
    basedOnRevision: 1,
    steps: [{ id: "custom", kind: "prompt", label: "Private", text: "private prompt", gate: "auto" }],
  };
  state.markdown = [
    "---", "autopilot:", "  mode: observe", "workflow:", "  steps:",
    "    - {id: commit, kind: commit, label: Commit, gate: auto}",
    "    - {id: open_pr, kind: open_pr, label: Open PR, gate: ask}", "---", "private instructions",
  ].join("\n");
  const plan = await engine.plan(projectKey);
  expect(plan.prerequisites.map((entry) => entry.grant)).toEqual(expect.arrayContaining(["pr_late", "open_ready_pr", "semi_auto"]));
  let saved: FactorySetupGrant[] = [];
  ports.save = async ({ grants }) => { saved = grants; };
  const outcome = await engine.apply(plan, plan.requiredGrants);
  expect(saved).toEqual(["track_project", "observe_merge"]);
  expect(JSON.stringify([plan, outcome])).not.toMatch(/private prompt|private instructions/);
});

it("keeps the actual save behind the last authority check even if discovery succeeded", async () => {
  const { engine, state } = fixture();
  const plan = await engine.plan(projectKey);
  let validations = 0;
  await expect(engine.apply(plan, plan.requiredGrants, async () => {
    if (++validations === 2) throw new Error("lease changed");
  })).rejects.toThrow("lease changed");
  expect(state.commits).toEqual([]);
});

it("reports failed saves using the actual state without leaking private errors", async () => {
  const { engine, ports } = fixture();
  const plan = await engine.plan(projectKey);
  ports.save = async () => { throw new Error("sensitive settings error"); };
  const result = await engine.apply(plan, plan.requiredGrants);
  expect(result.status).toBe("failed");
  expect(JSON.stringify(result)).not.toContain("sensitive settings error");
  expect(result.readback).toContainEqual({ setting: "workflowId", value: "pr-early" });
});
