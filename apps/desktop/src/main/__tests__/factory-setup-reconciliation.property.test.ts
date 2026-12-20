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

function fixture(scheduler?: fc.Scheduler) {
  const state = { head, base, writes: 0, skills: [...FACTORY_PR_LATE_SKILLS] as string[], markdown: undefined as string | undefined };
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
  const step = async () => { if (scheduler) await scheduler.schedule(Promise.resolve()); };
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
    async head() { await step(); return state.head; },
    async save(write) {
      await step();
      if (write.revision !== factorySettingsRevision(env.config, projectKey)) throw new Error("stale");
      state.writes++;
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
    expect(state.writes).toBe(0);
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
  expect(state.writes).toBe(0);
});

it("a moved HEAD during operator revalidation cannot authorize a write", async () => {
  const { state, engine } = fixture();
  const plan = await engine.plan(projectKey);
  const result = await engine.apply(plan, plan.requiredGrants, async () => { state.head = "c".repeat(40); });
  expect(result.status).toBe("stale");
  expect(state.writes).toBe(0);
});

it("rejects overlapping edits at the guarded save and never reports unverified success", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), async (scheduler) => {
    const { state, env, ports } = fixture(scheduler);
    const { engine } = fixture();
    const plan = await engine.plan(projectKey);
    const subject = createFactorySetupReconciler(ports);
    const apply = subject.apply(plan, plan.requiredGrants);
    const edit = scheduler.schedule(Promise.resolve()).then(() => {
      env.config.tracking = { [projectKey]: true };
    });
    let done = false;
    const work = Promise.all([apply, edit]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const [result] = await work;
    expect(result.status).not.toBe("applied");
    expect(state.writes).toBeLessThanOrEqual(1);
  }), { numRuns: dstRunCount(12) });
});
