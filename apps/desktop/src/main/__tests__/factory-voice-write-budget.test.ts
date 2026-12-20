import { setupOwner } from "./helpers/factory-setup";
import { EventEmitter } from "node:events";
import path from "node:path";
import { rm, writeFile } from "node:fs/promises";
import type { WebContents } from "electron";
import { afterEach, expect, it } from "vitest";
import { FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy, parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { SqliteFactoryDeliveryLoopStore } from "@pwragent/sqlite-storage/factory-delivery-loop-store";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { DurableConfigSnapshotStore } from "../storage/durable-config-snapshot-store";
import { handleFactoryProjectSetup, type FactoryProjectSetupPorts } from "../factory/factory-agent-tools-service";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";
import { createFactoryConditionalMergeCoordinator } from "../factory/factory-conditional-merge-coordinator";
import {
  publishOperatorFocus,
  readOperatorFocus,
  recordOperatorWindowFocus,
  resetOperatorFocusRegistry,
} from "../shell/native-voice/operator-focus-registry";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, openInMemoryStateDb } from "./sqlite-test-utils";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_SHA = "1".repeat(40);
const REPO = "northwind-labs/Aster";
const PROJECT_KEY = "directory:/example/aster";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  resetOperatorFocusRegistry();
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

it("adds zero SQLite commits from 100 Factory focus publishes and reads", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const db = openInMemoryStateDb();
  cleanups.push(() => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
  });

  const webContents = Object.assign(new EventEmitter(), {
    id: 77,
    isDestroyed: () => false,
  }) as unknown as WebContents;

  const { writes } = await measureSqliteWrites(() => {
    recordOperatorWindowFocus(webContents, "factory");
    for (let i = 0; i < 100; i += 1) {
      publishOperatorFocus({
        webContents,
        focus: {
          view: "factory",
          factory: {
            projectKey: PROJECT_KEY,
            repository: REPO,
            mode: i % 2 === 0 ? "board" : "walkthrough",
            focusedPr: {
              number: 10 + (i % 5),
              headSha: HEAD_A,
              baseSha: BASE_SHA,
              title: `PR #${10 + (i % 5)}`,
            },
            queuePrNumbers: [10, 11, 12, 13, 14],
          },
        },
        now: 1_790_000_000_000 + i,
      });
      const current = readOperatorFocus();
      expect(current?.focus.view).toBe("factory");
    }
  });

  expectSqliteWriteBudget({
    scenario: "factory-voice-focus-publish-reads",
    writes,
    note: "100 Factory OperatorFocusSnapshot publishes and reads stay in memory with zero SQLite commits (0 MB/day added WAL)",
  });
  expect(writes.commits).toBe(0);
});

it("keeps durable conditional merge gate writes bounded with zero commits on unchanged pending observations", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("pwragent-factory-voice-budget-");
  const db = StateDb.open(dbPath);
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryAutopilotStore(db);
  let clock = 1_790_000_000_000;
  const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
  const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });

  // Setup: attach PR run outside measurement.
  engine.attachOrUpdateManualPr({
    projectKey: PROJECT_KEY,
    repository: REPO,
    repositoryId: "repo-A",
    prNumber: 42,
    url: `https://github.com/${REPO}/pull/42`,
    title: "Refactor voice routing",
    headOid: HEAD_A,
    baseOid: BASE_SHA,
    draft: false,
    changedFiles: ["apps/desktop/src/main/factory/voice.ts"],
    policy,
  });

  let ciState: "pending" | "failed" = "pending";
  const coordinator = createFactoryConditionalMergeCoordinator(engine, {
    now: () => ++clock,
    readPolicy: async () => policy,
    readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
    readLiveObservation: async () => ({
      lifecycle: "open",
      draft: false,
      headOid: HEAD_B,
      checksHeadOid: HEAD_B,
      checksState: ciState,
      mergeableState: "clean",
      independentReviewCoversHead: true,
      openReviewBlockers: 0,
      changedFiles: ["apps/desktop/src/main/factory/voice.ts"],
      assessmentImpact: "limited",
      riskBand: "low",
      filledHumanSeats: 0,
    }),
    mergePullRequest: async () => ({ merged: true, summary: "merged" }),
    raiseDecisionTodo: async () => ({ todoId: "todo-1" }),
  });

  const { writes } = await measureSqliteWrites(async () => {
    // 1. Arm conditional merge gate (1 commit).
    await coordinator.armGate({
      projectKey: PROJECT_KEY,
      repository: REPO,
      prNumber: 42,
      prUrl: `https://github.com/${REPO}/pull/42`,
      prTitle: "Refactor voice routing",
      initialHeadOid: HEAD_A,
      threadRef: "pwragent://thread/thread-42?backend=codex",
      threadBackend: "codex",
      threadId: "thread-42",
      turnId: "turn-1",
      method: "squash",
      instructions: "Run MBT and scaling",
      requestedSkills: ["$model-based-bug-hunt", "$pwragent-scaling-audit"],
    });

    // 2. Turn completes -> moves to waiting_review_and_ci and observes pending CI (1 commit).
    await coordinator.observeTurnEvent({
      backend: "codex",
      threadId: "thread-42",
      turnId: "turn-1",
      status: "completed",
    });

    // 3. 5 unchanged pending CI observations -> 0 commits!
    for (let i = 0; i < 5; i += 1) {
      await coordinator.observePrEvent({ prNumber: 42 });
    }

    // 4. CI fails -> aborts once and records Decision card id (1 commit).
    ciState = "failed";
    await coordinator.observePrEvent({ prNumber: 42 });

    // 5. Subsequent events after abort -> 0 commits!
    await coordinator.observePrEvent({ prNumber: 42 });
  });

  expectSqliteWriteBudget({
    scenario: "factory-conditional-merge-gate-lifecycle",
    writes,
    note: "Arming conditional merge gate, turn completion, 5 unchanged pending observations (0 commits), and CI-failure abort with Decision card",
  });
});

it("inspects project setup without writes and enrolls once in dry run", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("factory-setup-");
  const db = StateDb.open(dbPath);
  const store = new SqliteFactoryDeliveryLoopStore(db);
  const loop = createFactoryDeliveryLoopRuntime({ store, leaseHeld: () => true });
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    loop.stop();
    db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  const policy = parseFactoryPolicy([
    "---", "autopilot: {mode: enforce, daily_spend_usd: 500, preferred_backend: codex}",
    "triage: {sensitive_forces_human: false, spec_needed_threshold: 0.75}",
    "seats: {agent_approval_counts: true}", "intake: {linear_team: TEAM}",
    "workflow:", "  name: Shared", "  steps: [{id: commit, kind: commit}]", "---", "Review changes.",
  ].join("\n"), { ref: "refs/remotes/origin/trunk", commitOid: BASE_SHA, found: true });
  const configPath = path.join(tempDir, "config.toml");
  await writeFile(configPath, "");
  const settings = new DesktopConfigStore({ configPath, storage: new DurableConfigSnapshotStore(db) });
  const other = new DesktopConfigStore({ configPath });
  cleanups.push(() => { settings.dispose(); other.dispose(); });
  const library = () => settings.read("factory").workflowLibrary ?? { workflows: [], snippets: [], assignments: {} };
  const ports: FactoryProjectSetupPorts = {
    ...setupOwner(library),
    readRegisteredPolicy: async () => policy,
    readLibrary: library,
    saveAssignment: async (projectKey, assignment) => {
      await settings.write({ factory: { projectWorkflow: { projectKey, assignment } } }, ["factory"]);
      return library();
    },
    listSkills: async () => [],
    linearDiscovery: () => "ready",
    readLoopConfig: (key) => store.readConfig(key),
    enroll: (args) => loop.enrollDryRun(args),
  };
  const inspect = () => handleFactoryProjectSetup(ports, { operation: "read_factory_project_setup", context: {}, args: { projectKey: PROJECT_KEY } });
  const enroll = (linearTeamKey = "TEAM") => handleFactoryProjectSetup(ports, { operation: "configure_factory_project_workflow", context: {},
    args: { action: "enroll_dry_run", projectKey: PROJECT_KEY, linearTeamKey } });
  const { writes } = await measureSqliteWrites(async () => {
    expect(await inspect()).toMatchObject({ ok: true, data: {
      policy: { status: "present", ref: "refs/remotes/origin/trunk", seats: { agentApprovalCounts: false },
        triage: { sensitiveForcesHuman: false, specNeededThreshold: 0.75 }, preferredBackend: "codex" },
      workflow: { workflowName: "Shared" }, profileWorkflow: { workflowId: "pr-early" },
      tracker: { ready: true, linearTeamKey: "TEAM" }, deliveryLoop: { enrolled: false, mode: "dry_run" },
    } });
  });
  expect(writes.commits).toBe(0);
  expectSqliteWriteBudget({ scenario: "factory-project-setup-read", writes, note: "Inspect default-branch policy, profile and delivery-loop configuration" });

  const enrolled = await measureSqliteWrites(async () => {
    const [first, second] = await Promise.all([enroll(), enroll()]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ ok: true, data: { deliveryLoop: { enrolled: true, mode: "dry_run" } } });
  });
  expect(enrolled.writes.commits).toBe(1);
  expectSqliteWriteBudget({ scenario: "factory-project-setup-enroll", writes: enrolled.writes, note: "First explicit dry-run enrollment" });

  const repeated = await measureSqliteWrites(async () => {
    const receipts = await Promise.all([enroll(), enroll()]);
    expect(receipts[0]).toEqual(receipts[1]);
  });
  expect(repeated.writes.commits).toBe(0);

  const otherKey = "directory:/other";
  await other.write({ factory: { workflowLibrary: { workflows: [],
    snippets: [{ id: "shared", name: "Current", text: "Current", scope: "profile", revision: 1 }],
    assignments: { [otherKey]: { workflowId: "pr-late" } },
  } } }, ["factory"]);
  const assigned = await measureSqliteWrites(async () => {
    const result = await handleFactoryProjectSetup(ports, {
      operation: "configure_factory_project_workflow", context: {},
      args: { action: "assign_workflow", projectKey: PROJECT_KEY, workflowId: "pr-late",
        steps: [{ id: "review", kind: "review", label: "Local review", gate: "pause" }] },
    });
    expect(result).toMatchObject({ ok: true, data: {
      profileWorkflow: { workflowId: "pr-late", steps: expect.arrayContaining([expect.objectContaining({ id: "review", gate: "pause" })]) },
      workflow: {
        source: "customized", workflowName: "PR Late (Standard)", workflowId: "pr-late",
        steps: expect.arrayContaining([
          expect.objectContaining({ id: "review", gate: "pause" }),
          expect.objectContaining({ id: "verify", kind: "verify" }),
          expect.objectContaining({ id: "open_pr", gate: "ask" }),
        ]),
      },
    } });
  });
  expect(library()).toMatchObject({ snippets: [{ id: "shared" }], assignments: { [otherKey]: { workflowId: "pr-late" } } });
  expect(assigned.writes.commits).toBe(1);
  expectSqliteWriteBudget({ scenario: "factory-project-setup-assign", writes: assigned.writes, note: "Persist one project assignment and its steps in the durable config revision" });
  const inherited = await handleFactoryProjectSetup(ports, {
    operation: "configure_factory_project_workflow", context: {},
    args: { action: "assign_workflow", projectKey: PROJECT_KEY, workflowId: "pr-early" },
  });
  expect(inherited).toMatchObject({ ok: true, data: { workflow: { source: "repo", workflowName: "Shared" } } });
  expect(library().assignments[PROJECT_KEY]).toEqual({ workflowId: "pr-early" });
  const current = store.readConfig(PROJECT_KEY)!;
  const liveConfig = { ...current, mode: "live" as const };
  store.saveConfig(liveConfig);
  const live = await measureSqliteWrites(async () => {
    expect(await enroll()).toEqual({ ok: true, data: { projectKey: PROJECT_KEY, deliveryLoop: liveConfig } });
    expect(await enroll("OTHER")).toMatchObject({ ok: false, error: { code: "policy_blocked" } });
    expect(store.readConfig(PROJECT_KEY)).toEqual(liveConfig);
  });
  expect(live.writes.commits).toBe(0);
});

it.each(["dry_run", "live"] as const)("observes concurrent %s enrollment after policy lookup", async (mode) => {
  const db = openInMemoryStateDb();
  const store = new SqliteFactoryDeliveryLoopStore(db);
  const team = Promise.withResolvers<string>();
  const lookup = Promise.withResolvers<void>();
  const loop = createFactoryDeliveryLoopRuntime({ store, leaseHeld: () => true, readLinearTeamKey: async () => {
    lookup.resolve();
    return team.promise;
  } });
  cleanups.push(() => { loop.stop(); db.close(); });
  const pending = loop.enrollDryRun({ projectKey: PROJECT_KEY });
  await lookup.promise;
  const operator = await loop.command({ action: "enroll", projectKey: PROJECT_KEY, linearTeamKey: "OPERATOR" });
  const expected = { ...operator.config, mode };
  store.saveConfig(expected);
  team.resolve("POLICY");
  expect(await pending).toEqual(expected);
  expect(store.readConfig(PROJECT_KEY)).toEqual(expected);
});
