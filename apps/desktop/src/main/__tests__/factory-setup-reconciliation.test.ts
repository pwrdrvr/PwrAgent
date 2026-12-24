import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { FACTORY_PR_LATE_SKILLS } from "@pwragent/shared/factory-workflow";
import { offeredSetupGrants } from "@pwragent/shared/setup-proposal";
import { factoryModelPlan } from "../factory/factory-project-setup";
import { createFactorySetupReconciler } from "../factory/factory-setup-reconciliation";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { factoryDecisionBinding } from "../settings/factory-project-automation";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { DurableConfigSnapshotStore } from "../storage/durable-config-snapshot-store";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb } from "./sqlite-test-utils";

const key = "directory:/fixture";
const header = `[models.decision]
jev_api_key_id = "ak_testaccount"
jev_model = "jev-latest"

[[api_keys.keys]]
id = "ak_testaccount"
provider = "typesafe"
name = "Fixture"
fingerprint = "fixture"
value_sha256_prefix = "abcdef12"
allowed_features = ["decision_jev"]
created_at = "2026-01-01"
updated_at = "2026-01-01"

[[factory.projects]]
project_key = "directory:/other"
workflow = "pr-early"
tracked = false

[[factory.projects]]
project_key = "directory:/fixture"
standing_merge_authority = true
custom = "keep me" # preserve
`;
const models = { decision: "jev-latest", review: "coder", investigation: "coder", repair: "coder" };
const source = { ref: "origin/main", commitOid: "b".repeat(40), found: false };

async function setup(extra: string, beforeSave?: (configPath: string) => Promise<void>, prefix = header) {
  const { tempDir, dbPath } = createTempStateDb("factory-reconcile-");
  const configPath = path.join(tempDir, "config.toml");
  const db = StateDb.open(dbPath);
  await writeFile(configPath, prefix + extra);
  const open = () => new DesktopConfigStore({ configPath, storage: new DurableConfigSnapshotStore(db) });
  let store = open();
  const binding = () => factoryDecisionBinding(false, store.read("models"), store.read("apiKeys").keys);
  const modelPlan = (choices: Partial<typeof models>) => factoryModelPlan(choices, [{
    kind: "codex", available: true, account: { accountId: "fixture", planType: "test" },
    launchpadOptions: { models: [{ id: "coder" }] },
  }], binding());
  function restart() {
    store.dispose();
    store = open();
  }
  const engine = createFactorySetupReconciler({
    readRegisteredPolicy: async () => ({
      directory: "/fixture", origin: { host: "github.com", owner: "org", repo: "repo" },
      ...parseFactoryPolicy(undefined, source, store.read("factory").projectPolicies?.[key]),
    }),
    environment: async () => ({
      owner: { instanceId: "here", label: "owner" }, ownership: { complete: true, warnings: [] },
      localOnly: false, localThreadRefs: ["one", "two"], config: store.read("factory"),
      githubEnabled: true, recoveryEnabled: true, repositoryKey: "github.com/org/repo", modelPlan,
      jevModel: binding()?.model, decisionRevision: () => binding()?.accountRevision,
    }),
    head: async () => "a".repeat(40),
    skills: async () => [...FACTORY_PR_LATE_SKILLS],
    async save({ assignment, revision, grants, decisionRevision, preserveTracking, fleetScope }) {
      await beforeSave?.(configPath);
      await store.write({ factory: { projectWorkflow: { projectKey: key, assignment } } }, ["factory"], {
        expectedFactoryRevision: revision, fleetScope, operatorGrants: grants, expectedDecisionRevision: decisionRevision,
        operatorTracking: preserveTracking,
      });
    },
  });
  return {
    engine, restart, configPath, modelPlan, config: () => store.read("factory"),
    async close() {
      store.dispose();
      db.close();
      await rm(tempDir, { recursive: true, force: true });
    },
  };
}

const existing = `workflow = "pr-early"
automation_mode = "observe"
automation_paused = false
excluded_thread_refs = ["two"]
repair_authority = "ask"
merge_authority = "auto_low"
automation_spend_usd = 3
daily_spend_usd = 2
turn_max_usd = 1
jev_max_usd = 0.05
investigation_model = "coder"
review_model = "coder"
repair_model = "coder"
decision_model = "jev-latest"
`;

it("reconciles one guarded settings write and reads back effective policy after restart", async () => {
  const previous = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const f = await setup(existing);
  try {
    const digest = f.modelPlan(models).digest;
    await writeFile(f.configPath, header + existing + 'attested_plan_digest = "' + digest + '"\ntracked = false\n');
    f.restart();
    const plan = await f.engine.plan(key);
    expect(plan.prerequisites).toEqual([]);
    expect(plan.requiredGrants).toEqual(["track_project", "pr_late", "observe_merge", "open_ready_pr", "repair_push", "semi_auto"]);
    expect(JSON.stringify(plan)).not.toContain("ak_testaccount");
    const { result, writes } = await measureSqliteWrites(() => f.engine.apply(plan, plan.requiredGrants));
    expect(result.remaining).toEqual([]);
    expect(result.status).toBe("applied");
    expectSqliteWriteBudget({ scenario: "factory-project-setup-operator-save", writes,
      note: "Save project tracking, assignment and operator cost guarantees together" });
    expect(Object.fromEntries(result.readback.map(({ setting, value }) => [setting, value]))).toMatchObject({
      effectiveWorkflow: "pr-late", effectiveMode: "semi_auto", effectiveOpenPrAuthority: "auto_ready",
      effectiveSpendUsd: 2, effectiveTurnMaxUsd: 1, effectiveDecisionProvider: "jev", eligibleThreads: 1,
      mergeAuthority: "observe", standingMergeAuthority: false, repairAuthority: "auto_push",
      steps: ["commit", "prompt", "review", "rebase", "verify", "open_pr"],
    });
    f.restart();
    const next = await f.engine.plan(key);
    expect(next.requiredGrants).toEqual([]);
    const noop = await measureSqliteWrites(() => f.engine.apply(next, []));
    expect(noop.result).toEqual(result);
    expect(noop.writes.commits).toBe(0);
    expect(f.config().workflowLibrary?.assignments[key]).toMatchObject({
      attestedPlanDigest: digest, automation: { excludedThreadRefs: ["two"], spendUsd: 3, models },
    });
    expect(await readFile(f.configPath, "utf8")).toContain(header.split("standing_merge")[0]);
    expect(await readFile(f.configPath, "utf8")).toContain('custom = "keep me" # preserve');
  } finally {
    if (previous === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = previous;
    await f.close();
  }
});

it("narrowing standing merge alone cannot untrack an implicitly tracked project", async () => {
  const f = await setup("");
  try {
    const plan = await f.engine.plan(key);
    expect(plan.requiredGrants).not.toContain("track_project");
    const result = await f.engine.apply(plan, ["observe_merge"]);
    expect(result.readback).toContainEqual({ setting: "tracked", value: true });
    expect(f.config().workflowLibrary?.assignments[key]).toBeUndefined();
  } finally {
    await f.close();
  }
});

it("a changed Jev route clears only the obsolete confirmation and never resumes or grants spending", async () => {
  const f = await setup(existing.replace("paused = false", "paused = true").replace("jev-latest", "jev-preview")
    + 'attested_plan_digest = "' + "a".repeat(64) + '"\n');
  try {
    const plan = await f.engine.plan(key);
    expect(plan.changes.filter((change) => change.grant === "route_jev").map((change) => change.setting))
      .toEqual(["decisionModel", "costsConfirmed", "turnMaxUsd", "jevMaxUsd"]);
    const result = await f.engine.apply(plan, ["route_jev", "semi_auto"]);
    expect(result.status).toBe("partial");
    expect(result.remaining.some((entry) => entry.reason.includes("paused"))).toBe(true);
    const assignment = f.config().workflowLibrary?.assignments[key];
    expect(assignment).toMatchObject({
      workflowId: "pr-early", automation: { mode: "observe", paused: true, spendUsd: 3, models, excludedThreadRefs: ["two"] },
    });
    expect(assignment?.attestedPlanDigest).toBeUndefined();
    expect(await readFile(f.configPath, "utf8")).not.toMatch(/turn_max_usd|jev_max_usd|attested_plan_digest/);
  } finally {
    await f.close();
  }
});

it("records separately approved low-risk auto-merge and reads it back after restart", async () => {
  const f = await setup(existing);
  try {
    const digest = f.modelPlan(models).digest;
    await writeFile(f.configPath, header + existing + 'attested_plan_digest = "' + digest + '"\ntracked = false\n');
    f.restart();
    const value = (outcome: { readback: { setting: string; value: unknown }[] }, name: string) =>
      outcome.readback.find(({ setting }) => setting === name)?.value;
    const first = await f.engine.plan(key);
    const observed = await f.engine.apply(first, first.requiredGrants);
    expect(observed.status).toBe("applied");
    expect(value(observed, "mergeAuthority")).toBe("observe");
    // The choice stays available on its own after everything else has been applied.
    const second = await f.engine.plan(key);
    expect(second.requiredGrants).toEqual([]);
    expect(await f.engine.apply(second, ["auto_merge_low"])).toMatchObject({ status: "applied", remaining: [] });
    f.restart();
    const after = await f.engine.plan(key);
    expect(after).toMatchObject({ requiredGrants: [], changes: [] });
    expect(offeredSetupGrants(after)).not.toContain("auto_merge_low");
    expect(value(await f.engine.apply(after, []), "mergeAuthority")).toBe("auto_low");
    expect(f.config().workflowLibrary?.assignments[key]?.automation).toMatchObject({
      mergeAuthority: "auto_low", spendUsd: 3, excludedThreadRefs: ["two"],
    });
  } finally {
    await f.close();
  }
});

it.each([true, false])("attests one plan including the proposed Jev route (already saved = %s)", async (hasRoute) => {
  const f = await setup(`tracked = true
workflow = "pr-late"
open_pr_authority = "auto_ready"
automation_mode = "observe"
automation_paused = false
excluded_thread_refs = ["two"]
repair_authority = "auto_push"
merge_authority = "observe"
automation_spend_usd = 0
${hasRoute ? 'decision_model = "jev-latest"' : ""}
daily_spend_usd = 7
`);
  try {
    const preferences = { models: { review: "coder", investigation: "coder", repair: "coder" }, dailyUsd: 5, turnMaxUsd: 0.5, decisionMaxUsd: 0.02, semiAuto: true, autoMergeLow: true };
    const plan = await f.engine.plan(key, preferences);
    expect(plan.prerequisites).toEqual([]);
    expect(offeredSetupGrants(plan)).toEqual(expect.arrayContaining(["daily_spend", "decision_calls", "coding_turns", "auto_merge_low"]));
    const result = await f.engine.apply(plan, [...plan.requiredGrants, "daily_spend", "decision_calls", "coding_turns"],
      undefined, { dailyUsd: 5, turnMaxUsd: 0.5, decisionMaxUsd: 0.02 });
    expect(result.remaining).toEqual([]);
    expect(result.status).toBe("applied");
    f.restart();
    expect(f.config().workflowLibrary?.assignments[key]).toMatchObject({
      workflowId: "pr-late", openPrAuthority: "auto_ready", decisionCalls: { maxUsd: 0.02 },
      automation: { models, turnMaxUsd: 0.5, jevMaxUsd: 0.02, spendUsd: 5, excludedThreadRefs: ["two"],
        mode: "live", repairAuthority: "auto_push", mergeAuthority: "observe" },
    });
  } finally {
    await f.close();
  }
});

it("reports only requested changes after an observe-only model edit", async () => {
  const f = await setup(existing.replace("pr-early", "pr-late").replace("ask", "auto_push")
    + 'tracked = true\nopen_pr_authority = "auto_ready"\n');
  try {
    const plan = await f.engine.plan(key, { models: { fallback: "coder" }, semiAuto: false });
    expect(plan.requiredGrants).toContain("model_plan");
    const omitted = await f.engine.apply(plan, []);
    expect(omitted.remaining.map((entry) => entry.grant)).toContain("model_plan");
    const applied = await f.engine.apply(plan, plan.requiredGrants);
    expect(applied.remaining).toEqual([]);
    expect(applied.status).toBe("applied");
    expect(f.config().workflowLibrary?.assignments[key]?.automation).toMatchObject({
      mode: "observe", models: { fallback: "coder" },
    });
  } finally {
    await f.close();
  }
});

it("refuses to commit a reviewed turn maximum when a fleet share shrinks at the TOML write", async () => {
  const config = existing + `
[factory.enrollment]
daily_spend_usd = 5

[[factory.fleet]]
repository_key = "github.com/org/repo"
project_key = "directory:/fixture"
revision = 1
updated_at = 1
updated_by = "here"
members = ["here"]
daily_budget_usd = 5
share_coordinator = "here"
share_epoch = 1
share_sequence = 1
share_ceiling_usd = 5
share_usd = 2
`;
  const changed = header + config.replace("share_usd = 2", "share_usd = 0.25");
  const f = await setup(config, (path) => writeFile(path, changed));
  try {
    const costs = { turnMaxUsd: 1, decisionMaxUsd: 0.03 };
    const plan = await f.engine.plan(key, { ...costs, semiAuto: true });
    expect(plan.spending?.limits).toContainEqual({ source: "fleet", usd: 2 });
    expect(offeredSetupGrants(plan)).toContain("coding_turns");
    const result = await f.engine.apply(plan, [...plan.requiredGrants, "decision_calls", "coding_turns"], undefined, costs);
    expect(await readFile(f.configPath, "utf8")).toBe(changed);
    expect(result.status).toBe("stale");
  } finally {
    await f.close();
  }
});

it.each(["pr_late", "semi_auto"])("withholds merge without %s but saves independent grouped grants", async (omit) => {
  const f = await setup(existing);
  try {
    const spending = { dailyUsd: 5, turnMaxUsd: 0.5, decisionMaxUsd: 0.02 };
    const plan = await f.engine.plan(key, { ...spending, models: { fallback: "coder" }, semiAuto: true, autoMergeLow: true });
    expect(plan.requiredGrants).toContain(omit);
    expect(offeredSetupGrants(plan)).toContain("auto_merge_low");
    const grants = [...plan.requiredGrants.filter((grant) => grant !== omit), ...offeredSetupGrants(plan)];
    const result = await f.engine.apply(plan, grants, undefined, spending);
    expect(result.remaining.map((entry) => entry.grant)).toContain("auto_merge_low");
    f.restart();
    expect(f.config().workflowLibrary?.assignments[key]?.automation).toMatchObject({
      models: { fallback: "coder" }, mode: "observe", mergeAuthority: "observe", spendUsd: 5, turnMaxUsd: 0.5,
    });
  } finally {
    await f.close();
  }
});

it("shows the missing Jev prerequisite before offering a dependent model plan", async () => {
  const f = await setup(existing.replace('decision_model = "jev-latest"', ""), undefined, header.slice(header.indexOf("[[factory.projects]]")));
  try {
    const plan = await f.engine.plan(key, { models: { fallback: "coder" }, semiAuto: false });
    expect(plan.requiredGrants).toContain("model_plan");
    expect(plan.prerequisites).toContainEqual(expect.objectContaining({ grant: "model_plan", remedy: "decision_account" }));
  } finally {
    await f.close();
  }
});
