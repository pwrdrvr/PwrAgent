import path from "node:path";
import { readFile, rm, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { resolveFactoryProjectAutomation, type FactoryProjectWorkflowAssignment } from "@pwragent/shared/factory-workflow";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { DurableConfigSnapshotStore } from "../storage/durable-config-snapshot-store";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb } from "./sqlite-test-utils";
import { factoryModelPlan, operatorProjectSetup, type FactorySetupOwnerPorts } from "../factory/factory-project-setup";

it("persists one operator-approved assignment through restart without overwriting concurrent edits or stale guarantees", async () => {
  const old = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("factory-project-setup-");
  const db = StateDb.open(dbPath);
  const configPath = path.join(tempDir, "config.toml");
  const projectKey = "directory:/fixture";
  await writeFile(configPath, `# Preserve my settings
[[factory.projects]]
project_key = "${projectKey}"
autopilot_mode = "semi_auto"
standing_merge_authority = false
daily_spend_usd = 3
tracked = false
custom = "retained"

[[factory.projects]]
project_key = "directory:/other"
tracked = true
`);
  const open = () => new DesktopConfigStore({ configPath, storage: new DurableConfigSnapshotStore(db) });
  let settings = open();
  try {
    let accountId = "stable";
    const ports: FactorySetupOwnerPorts = {
      readRegisteredPolicy: async () => parseFactoryPolicy(undefined, {
        ref: "refs/remotes/origin/main", commitOid: "a".repeat(40), found: false,
      }),
      environment: async () => ({
        owner: { instanceId: "local", label: "Fixture" },
        ownership: { complete: true, warnings: [] },
        localOnly: false, localThreadRefs: ["one", "two", "excluded", "two"], config: settings.read("factory"),
        modelPlan: (choices) => factoryModelPlan(choices, [{
          kind: "codex", available: true, account: { accountId, planType: "pro" },
          launchpadOptions: { models: [{ id: "coder" }] },
        }], { model: "jev-1.14", accountRevision: "key-v1" }),
      }),
      saveAssignment: async (key, assignment, expectedFactoryRevision, operatorTracking) => {
        const result = await settings.write({ factory: { projectWorkflow: { projectKey: key, assignment } } },
          ["factory"], { expectedFactoryRevision, operatorTracking });
        return result.values.factory.workflowLibrary!;
      },
    };
    const assignment: FactoryProjectWorkflowAssignment = {
      workflowId: "pr-late", openPrAuthority: "auto_ready",
      automation: {
        ...resolveFactoryProjectAutomation(), mode: "live", spendUsd: 4, jevMaxUsd: 0, turnMaxUsd: 0.75,
        excludedThreadRefs: ["excluded"], repairAuthority: "auto_push", mergeAuthority: "auto_low",
        models: { investigation: "coder", review: "coder", repair: "coder", decision: "jev-1.14" },
      },
    };
    const read = () => operatorProjectSetup(ports, { projectKey });
    const initial = await read();
    expect(initial).toMatchObject({ tracked: false, automation: { mode: "observe", spendUsd: 0 } });
    const proposal = { projectKey, expectedRevision: initial.revision, tracked: true, assignment, reattestCosts: true };
    const { result: preview, writes: readWrites } = await measureSqliteWrites(() =>
      operatorProjectSetup(ports, { ...proposal, action: "preview" }));
    expect(readWrites.commits).toBe(0);
    expect((await read()).revision).toBe(initial.revision);
    const save = { ...proposal, expectedPlanDigest: preview.plan.digest, action: "save" } as const;
    accountId = "changed";
    await expect(operatorProjectSetup(ports, save)).rejects.toThrow(/preview/i);
    accountId = "stable";
    const { result: saved, writes } = await measureSqliteWrites(() => operatorProjectSetup(ports, save));
    expectSqliteWriteBudget({ scenario: "factory-project-setup-operator-save", writes,
      note: "Save project tracking, assignment and operator cost guarantees together" });
    expect(saved).toMatchObject({
      tracked: true, eligibleThreadRefs: ["one", "two"], assignment: { ...assignment, attestedPlanDigest: preview.plan.digest },
      localPolicy: { autopilotMode: "semi_auto", standingMergeAuthority: false }, automation: { spendUsd: 3, turnMaxUsd: 0.75 },
    });
    expect(saved.revision).not.toBe(initial.revision);
    // Explaining dispatch is advice about an already committed save. It cannot turn that save into a failure.
    const environment = ports.environment;
    const unexplained: FactorySetupOwnerPorts = { ...ports, explainDispatch: true, environment: async (...args) => ({
      ...await environment(...args), dispatchHolds: () => { throw new Error("Owner is shutting down."); },
    }) };
    await expect(operatorProjectSetup(unexplained, { projectKey })).rejects.toThrow(/shutting down/);
    expect(await operatorProjectSetup(unexplained, { ...save, expectedRevision: saved.revision })).toEqual(saved);
    await expect(operatorProjectSetup(ports, save)).rejects.toThrow(/refresh/i);
    settings.dispose();
    settings = open();
    expect(await read()).toEqual(saved);
    const raw = await readFile(configPath, "utf8");
    expect(raw).toContain("# Preserve my settings");
    expect(raw).toContain('custom = "retained"');
    expect(settings.read("factory").tracking?.["directory:/other"]).toBe(true);
    accountId = "rotated";
    const changed = await read();
    expect(changed.automation.turnMaxUsd).toBeUndefined();
    expect(changed.automation.jevMaxUsd).toBeUndefined();
    expect(changed.plan.digest).not.toBe(saved.plan.digest);
    await writeFile(configPath, raw.replace("daily_spend_usd = 3", "daily_spend_usd = 1"));
    await expect(operatorProjectSetup(ports, {
      ...save, expectedRevision: saved.revision, reattestCosts: false,
    })).rejects.toThrow(/changed|refresh/i);
  } finally {
    settings.dispose();
    db.close();
    if (old === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = old;
    await rm(tempDir, { recursive: true, force: true });
  }
});
