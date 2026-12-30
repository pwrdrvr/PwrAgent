import fc from "fast-check";
import { expect, it } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import {
  allFactoryWorkflows, BUILTIN_PR_LATE_WORKFLOW_ID, FACTORY_PR_LATE_SKILLS, resolveFactoryProjectAutomation,
} from "@pwragent/shared/factory-workflow";
import { setupSpendingError, offeredSetupGrants, type FactorySetupGrant } from "@pwragent/shared/setup-proposal";
import { factorySetupModelCatalog, type FactorySetupEnvironment } from "../factory/factory-project-setup";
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
      const current = factorySettingsRevision(env.config, projectKey, write.fleetScope);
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

it("keeps the same actionable ownership evidence across setup and spend regardless of peer reply order", async () => {
  const { engine, env, state } = fixture();
  const denied = "Factory ownership inventory from M2 was denied (ERR_SCOPE_DENIED).";
  const offline = "A peer with project threads is offline.";
  const notice = "Laptop is offline. Its branches stay with it.";
  env.ownership = { complete: false, warnings: [denied, offline, notice], blockingWarningCount: 2 };
  const blocked = await engine.plan(projectKey);
  const reason = blocked.prerequisites.find(entry => entry.grant === "pr_late")?.reason;
  expect(reason).toContain(denied);
  expect(reason).toContain(offline);
  expect(reason).not.toContain(notice);
  for (const grant of ["daily_spend", "decision_calls"]) {
    expect(blocked.spending?.holds).toContainEqual({ grant, reason });
  }
  env.ownership.warnings = [offline, denied, notice];
  expect((await engine.plan(projectKey)).revision).toBe(blocked.revision);
  env.ownership = { complete: true, warnings: [notice] };
  expect((await engine.apply(blocked, blocked.requiredGrants)).status).toBe("stale");
  expect((await engine.plan(projectKey)).prerequisites).toEqual([]);
  expect(state.commits).toEqual([]);
});

it("bounds repeated peer diagnostics without dropping the ownership hold", async () => {
  const { env, engine } = fixture();
  const warnings = Array.from({ length: 128 }, (_, i) => `Peer ${i} unavailable\n${"x".repeat(300)}`);
  env.ownership = { complete: false, warnings: [...warnings, ...warnings] };
  const reason = (await engine.plan(projectKey)).prerequisites.find(entry => entry.grant === "pr_late")?.reason;
  expect(reason).toContain("125 more");
  expect(reason).not.toContain("\n");
  expect(reason!.length).toBeLessThan(840);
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

it("keeps PR Late available after Factory saves the models and costs it asked for", async () => {
  const { engine, env } = fixture();
  const assignment = env.config.workflowLibrary!.assignments[projectKey]!;
  const library = allFactoryWorkflows(env.config.workflowLibrary!.workflows);
  const preset = library.find((workflow) => workflow.id === BUILTIN_PR_LATE_WORKFLOW_ID)!;
  // The Factory editor saves the PR Late steps as an override of the preset every time.
  assignment.workflowId = preset.id;
  assignment.override = { basedOnRevision: preset.revision, steps: structuredClone(preset.steps) };
  const plan = await engine.plan(projectKey);
  expect(plan.prerequisites).toEqual([]);
  expect(plan.requiredGrants).toContain("semi_auto");
});

it("still holds PR Late when switching would discard the steps of another workflow", async () => {
  const { engine, env } = fixture();
  const assignment = env.config.workflowLibrary!.assignments[projectKey]!;
  assignment.override = { basedOnRevision: 1, steps: [] };
  expect((await engine.plan(projectKey)).prerequisites).toContainEqual(expect.objectContaining({ grant: "pr_late" }));
});

const automatic = "auto_merge_low" as const;

it("saves low-risk auto-merge only with its own approval and every grant it depends on", async () => {
  const { engine, ports } = fixture();
  const plan = await engine.plan(projectKey);
  expect(plan.requiredGrants).not.toContain(automatic);
  expect(plan.optIns?.filter(({ grant }) => grant === automatic))
    .toEqual([{ grant: automatic, setting: "mergeAuthority", before: "auto_low", after: "auto_low" }]);
  const dependencies: FactorySetupGrant[] = ["track_project", "pr_late", "observe_merge", "semi_auto"];
  for (let i = 0; i < 2 ** plan.requiredGrants.length; i++) {
    const approved = plan.requiredGrants.filter((_, index) => i & (1 << index));
    for (const optedIn of [false, true]) {
      let saved: FactorySetupGrant[] = [];
      ports.save = async ({ grants }) => { saved = grants; };
      const outcome = await engine.apply(plan, optedIn ? [...approved, automatic] : approved);
      const allowed = optedIn && dependencies.every((grant) => approved.includes(grant));
      expect(saved.includes(automatic)).toBe(allowed);
      // Leaving a separate choice out is complete; asking for it and not getting it is not.
      if (!optedIn) expect(outcome.remaining.map(({ grant }) => grant)).not.toContain(automatic);
      else if (!allowed) expect(outcome.remaining).toContainEqual(expect.objectContaining({ grant: automatic }));
    }
  }
});

it("offers low-risk auto-merge only when nothing it depends on is held", async () => {
  const holds: [string, (f: ReturnType<typeof fixture>) => void][] = [
    ["models", ({ env }) => { env.modelPlan = () => ({ digest: "test", summaries: [], holds: ["Select a review model."] }); }],
    ["budget", ({ env }) => { env.config.workflowLibrary!.assignments[projectKey]!.automation!.spendUsd = 0; }],
    ["pause", ({ env }) => { env.config.workflowLibrary!.assignments[projectKey]!.automation!.paused = true; }],
    ["skills", ({ state }) => { state.skills.pop(); }],
    ["policy", ({ state }) => { state.markdown = "---\nautopilot:\n  mode: off\n---"; }],
    ["ownership", ({ env }) => { env.ownership.complete = false; }],
    ["account", ({ env }) => { env.jevModel = undefined; }],
  ];
  for (const [name, hold] of holds) {
    const f = fixture();
    hold(f);
    const plan = await f.engine.plan(projectKey);
    expect(offeredSetupGrants(plan), name).not.toContain(automatic);
    expect(plan.prerequisites.every(({ kind }) => kind), name).toBe(true);
    // A caller cannot approve what the plan did not offer.
    expect((await f.engine.apply(plan, [...plan.requiredGrants, automatic])).status, name).toBe("stale");
    expect(f.state.commits, name).toEqual([]);
  }
});

it("keeps an existing live choice but lowers dormant merge authority before semi-auto starts", async () => {
  const live = fixture();
  live.env.config.tracking = { [projectKey]: true };
  live.env.config.projectPolicies = { [projectKey]: { autopilotMode: "semi_auto" } };
  const assignment = live.env.config.workflowLibrary!.assignments[projectKey]!;
  assignment.workflowId = BUILTIN_PR_LATE_WORKFLOW_ID;
  assignment.automation = { ...assignment.automation!, mode: "live" };
  const kept = await live.engine.plan(projectKey);
  expect(kept.requiredGrants).not.toContain("observe_merge");
  expect(offeredSetupGrants(kept)).not.toContain(automatic);
  assignment.automation = { ...assignment.automation, mode: "observe" };
  const dormant = await live.engine.plan(projectKey);
  expect(dormant.changes).toContainEqual({ grant: "observe_merge", setting: "mergeAuthority", before: "auto_low", after: "observe" });
});

it("rejects a changed coding account while the reviewed proposal awaits authorization", async () => {
  const { engine, state, env } = fixture();
  const preferences = { turnMaxUsd: 0.4, dailyUsd: 5, decisionMaxUsd: 0.03, semiAuto: true };
  const plan = await engine.plan(projectKey, preferences);
  const barrier = Promise.withResolvers<void>();
  const suspended = Promise.withResolvers<void>();
  const write = engine.apply(plan, [...plan.requiredGrants, "daily_spend", "decision_calls", "coding_turns"], async () => {
    suspended.resolve();
    await barrier.promise;
  }, { turnMaxUsd: 0.4, dailyUsd: 5, decisionMaxUsd: 0.03 });
  await suspended.promise;
  env.modelPlan = () => ({ digest: "rotated", summaries: [], holds: [] });
  barrier.resolve();
  expect((await write).status).toBe("stale");
  expect(state.commits).toEqual([]);
});

function setFleet(env: FactorySetupEnvironment, usd: number) {
  const repositoryKey = env.repositoryKey!;
  env.config.enrollment = { managers: [], grants: [], dailySpendUsd: 5 };
  env.config.fleet = {
    [repositoryKey]: {
      ownerProjectKey: projectKey,
      workflow: { repositoryKey, revision: 1, updatedAt: 1, updatedByInstanceId: "local", members: ["local"],
        grants: [], dailyBudgetUsd: 5 },
      share: { repositoryKey, usd, ceilingUsd: 5, refineryEpoch: 1, coordinatorId: "local", sequence: 1 },
    },
  };
}

it("uses the owner's fleet share for coding and decision approval", async () => {
  const { engine, env } = fixture();
  setFleet(env, 1);
  const plan = await engine.plan(projectKey, { semiAuto: true, turnMaxUsd: 3, dailyUsd: 5, decisionMaxUsd: 0.03 });
  expect(plan.spending?.limits).toContainEqual({ source: "fleet", usd: 1 });
  const grants = [...plan.requiredGrants, ...offeredSetupGrants(plan)];
  for (const [turnMaxUsd, decisionMaxUsd, allowed] of [[1, 1, true], [3, 1, false], [1, 3, false]] as const) {
    expect(!setupSpendingError(plan, grants, { dailyUsd: 5, turnMaxUsd, decisionMaxUsd })).toBe(allowed);
  }
});

async function raceFleetChange(
  scheduler: fc.Scheduler | undefined, delay = 0, change: "reduce" | "renew" | "other" = "reduce",
) {
  const step = async () => { if (scheduler) await scheduler.schedule(Promise.resolve()); };
  const { engine, state, env } = fixture(async (boundary) => {
    await step();
    if (!scheduler && boundary === "save") updateFleet();
  });
  let savedFirst = false;
  function updateFleet() {
    savedFirst = state.commits.length > 0;
    const record = env.config.fleet![env.repositoryKey!]!;
    if (change === "other") {
      const repositoryKey = "github.com/org/different";
      env.config.fleet = { ...env.config.fleet, [repositoryKey]: {
        ownerProjectKey: "directory:/different", workflow: { ...record.workflow, repositoryKey, dailyBudgetUsd: 0 },
      } };
    } else {
      // Renewals with the same effective share leave the operator's choices valid.
      record.share = { ...record.share!, sequence: 2, usd: change === "reduce" ? 0.25 : 2 };
    }
  }
  setFleet(env, 2);
  const costs = { turnMaxUsd: 1, decisionMaxUsd: 0.03 };
  const work = async () => {
    const plan = await engine.plan(projectKey, { ...costs, semiAuto: true });
    const applying = engine.apply(plan, [...plan.requiredGrants, "decision_calls", "coding_turns"], step, costs);
    if (scheduler) {
      for (let i = 0; i < delay; i++) await step();
      updateFleet();
    }
    return applying;
  };
  let done = false;
  const result = work().finally(() => { done = true; });
  if (scheduler) await drainSchedulerUntil(scheduler, () => done);
  const outcome = await result;
  const blocked = change === "reduce" && !savedFirst;
  expect(state.commits).toHaveLength(blocked ? 0 : 1);
  if (blocked) expect(outcome.status).toBe("stale");
}

it("fences a fleet cap reduction at the final save", () => raceFleetChange(undefined));

it("only commits before a concurrent fleet cap reduction", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(), fc.integer({ min: 0, max: 32 }), fc.constantFrom("reduce", "renew", "other"), raceFleetChange,
  ), { numRuns: dstRunCount(5) });
});

it.each([64, 128, 256])("indexes %i owner models once per grouped setup inspection", async (count) => {
  const { env, engine, ports, state } = fixture();
  let reads = 0;
  const catalog = [{
    kind: "codex" as const, available: true, account: { accountId: "owner", planType: "pro" },
    launchpadOptions: { models: Array.from({ length: count }, (_, i) => ({
      get id() { reads++; return i === count - 1 ? "coder" : "model-" + i; },
    })) },
  }];
  const decision = { model: "jev-latest", accountRevision: "fixture" };
  ports.environment = async () => ({ ...env, ...factorySetupModelCatalog(catalog, [decision]) });
  const plan = await engine.plan(projectKey, { models: { fallback: "coder" }, semiAuto: true, turnMaxUsd: 1 });
  expect(plan.codingPlan?.requiresConfirmation).toBe(true);
  expect(reads).toBeLessThanOrEqual(2 * count);
  catalog[0]!.account.accountId = "different";
  const changed = await engine.apply(plan, plan.requiredGrants);
  expect(changed.status).toBe("stale");
  expect(state.commits).toEqual([]);
  expect(reads).toBeLessThanOrEqual(4 * count);
});

it("never combines partial harness catalogs into a runnable audit proposal", async () => {
  const { ports, engine } = fixture();
  ports.skills = async () => ({ codex: ["model-based-bug-hunt"], claude: ["dst-state-machine-audit", "pwragent-scaling-audit"] });
  const plan = await engine.plan(projectKey);
  expect(plan.prerequisites.some(entry => entry.grant === "semi_auto" && entry.reason.includes("harness"))).toBe(true);
  expect(plan.info?.some(entry => entry.value.includes("codex") && entry.value.includes("missing"))).toBe(true);
  expect(plan.info?.some(entry => entry.value.includes("claude") && entry.value.includes("model-based-bug-hunt"))).toBe(true);
});
