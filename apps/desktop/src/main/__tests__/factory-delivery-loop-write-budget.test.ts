import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  createEmptyDeliveryLoopAttempts,
  type FactoryDeliveryLoopIssueInput,
} from "@pwragent/shared/factory-delivery-loop";
import { SqliteFactoryWorkItemDagStore } from "@pwragent/sqlite-storage/factory-work-item-dag-store";
import { SqliteFactoryDeliveryLoopStore } from "@pwragent/sqlite-storage/factory-delivery-loop-store";
import { AppRuntimeInstanceStore } from "@pwragent/sqlite-storage/app-runtime-instance-store";
import { RuntimeLeaseManager } from "@pwragent/owner-core/runtime-lease-manager";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";
import { createFactoryDeliveryLoopLinearClient } from "../factory/factory-delivery-loop-linear";
import { createFactoryDeliveryLoopOwnerWiring } from "../factory/factory-delivery-loop-wiring";
import { createFactoryAtlassianClient } from "../factory/factory-tracker-atlassian";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { ACME_SITE, createFakeRovo, jiraIssue } from "./factory-tracker-atlassian-fixture";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function makeIssue(overrides: Partial<FactoryDeliveryLoopIssueInput> & { id: string; key: string }): FactoryDeliveryLoopIssueInput {
  return {
    title: `Deliver ${overrides.key}`,
    state: "todo",
    labels: [],
    updatedAt: 1_790_000_000_000,
    blockedBy: [],
    preflightStatus: "posted",
    attempts: createEmptyDeliveryLoopAttempts(),
    ...overrides,
  };
}

it.each([false, true])("blocks takeover until an accepted dispatch and its execution lease are recorded (tracker fails: %s)", async (trackerFails) => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-factory-dispatch-handoff-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const leases = new AppRuntimeInstanceStore(db);
  const store = new SqliteFactoryDeliveryLoopStore(db);
  let clock = 1_790_000_000_000;
  const manager = (instanceId: string, processId: number) => new RuntimeLeaseManager({
    instanceId, processId, store: leases, profileName: "default", cwd: "/example",
    now: () => clock, startedAt: clock, systemBootedAt: 0, runtimeIdentityIsAlive: () => true,
  });
  const original = manager("old-owner", 123);
  const replacement = manager("replacement", 456);
  expect(original.acquire("factory").acquired).toBe(true);
  replacement.ensureInstanceRecorded();
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<void>();
  const threadRef = "pwragent://thread/accepted?backend=codex";
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => original.snapshot("factory").leaseHeld,
    reserveDispatch: () => original.reserveFactoryDispatch(),
    now: () => ++clock,
    ports: {
      dispatchTask: async ({ reserveDispatch }) => {
        reserveDispatch?.();
        started.resolve();
        await response.promise;
        return { taskId: threadRef };
      },
      transitionIssueState: async () => {
        if (trackerFails) throw new Error("Tracker unavailable");
      },
    },
  });
  const projectKey = "directory:/example/handoff";
  await runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });
  await runtime.command({ action: "set_mode", projectKey, mode: "live" });
  store.saveIssuesBatch(projectKey, [makeIssue({ id: "iss-1", key: "AST-1" })]);
  const { writes } = await measureSqliteWrites(async () => {
    const tick = runtime.evaluateTick({ projectKey });
    try {
      await Promise.race([started.promise, tick]);
      expect(replacement.takeOverFactoryLease("old-owner")).toMatchObject({
        acquired: false, blocker: "dispatch_pending",
      });
    } finally {
      response.resolve();
      if (trackerFails) await expect(tick).rejects.toThrow("Tracker unavailable");
      else await tick;
    }
  });
  expect(replacement.takeOverFactoryLease("old-owner").acquired).toBe(true);
  expect(store.listIssues(projectKey)[0]).toMatchObject({
    liveTask: { taskId: threadRef },
    executionLease: { threadRef },
  });
  expectSqliteWriteBudget({
    scenario: "factory-dispatch-handoff-receipt",
    note: "One dispatch reservation, one accepted issue and execution lease batch, and one reservation release",
    writes,
  });
});

it("makes zero SQLite commits on dry-run ticks, snapshots, and idle live ticks", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-delivery-loop-idle-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryDeliveryLoopStore(db);
  let clock = 1_790_000_000_000;
  const linear = createFactoryDeliveryLoopLinearClient({
    listConnections: async () => [{
      id: "linear", displayName: "Linear", serverUrl: "https://mcp.linear.app/mcp", enabled: true,
      configured: true, state: "ready", authMode: "oauth", kind: "remote",
      createdAt: 1, updatedAt: 1,
    }],
    openSession: async () => ({
      listToolNames: async () => ["list_teams", "list_projects"],
      callTool: async (name) => ({
        content: [{ type: "text", text: JSON.stringify(name === "list_teams"
          ? { teams: [{ key: "AST", name: "Aster" }] }
          : { projects: [{ id: "P-AST-1", uuid: "aster-project", name: "Aster Web" }] }) }],
      }),
      close: () => undefined,
    }),
  });
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => true,
    ports: {
      dispatchTask: async () => undefined,
      transitionIssueState: async () => undefined,
    },
    now: () => ++clock,
    readLinearScopeOptions: linear.readScopeOptions,
  });

  const projectKey = "directory:/example/aster";
  // Setup outside measurement: enroll in dry run and seed issues.
  await runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });
  const seededIssues: FactoryDeliveryLoopIssueInput[] = [
    makeIssue({
      id: "iss-1",
      key: "AST-237",
      state: "todo",
    }),
    makeIssue({
      id: "iss-2",
      key: "AST-236",
      state: "todo",
      blockedBy: [{ id: "iss-3", key: "AST-233", state: "pending_ci" }],
    }),
    makeIssue({
      id: "iss-4",
      key: "AST-225",
      state: "requires_human",
    }),
  ];
  store.saveIssuesBatch(projectKey, seededIssues);

  const { writes } = await measureSqliteWrites(async () => {
    // 10 repeated dry-run ticks and snapshot reads must produce zero SQLite commits.
    for (let i = 0; i < 10; i += 1) {
      const tick = await runtime.evaluateTick({ projectKey, dryRunOverride: true });
      expect(tick.tick.dryRun).toBe(true);
      expect(tick.tick.actions).toHaveLength(3);
      await runtime.command({ action: "snapshot", projectKey });
    }
  });

  expect(writes.commits).toBe(0);
  expect(writes.statements).toBe(0);
  expectSqliteWriteBudget({
    scenario: "factory-delivery-loop-dry-run-idle",
    note: "Zero SQLite commits across 10 dry-run ticks and snapshot reads on enrolled issues.",
    writes,
  });

  const metadata = await measureSqliteWrites(async () => {
    expect(await runtime.readLinearScopeOptions()).toEqual({ teams: [{ key: "AST", name: "Aster" }] });
    for (let i = 0; i < 5; i += 1) {
      expect(await runtime.readLinearScopeOptions("AST")).toEqual({
        projects: [{ id: "aster-project", identifier: "P-AST-1", name: "Aster Web" }],
      });
    }
  });
  expect(metadata.writes.commits).toBe(0);
  expectSqliteWriteBudget({
    scenario: "factory-linear-scope-metadata",
    note: "Cold team and project metadata reads and repeated cache hits make zero SQLite commits.",
    writes: metadata.writes,
  });
});

it("batches live delivery loop tick transitions and skips unchanged config or idle live ticks", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-delivery-loop-live-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryDeliveryLoopStore(db);
  let clock = 1_790_000_000_000;
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => true,
    ports: {
      dispatchTask: async () => undefined,
      transitionIssueState: async () => undefined,
    },
    now: () => ++clock,
  });

  const projectKey = "directory:/example/aster";
  const seededIssues: FactoryDeliveryLoopIssueInput[] = [
    makeIssue({ id: "iss-1", key: "AST-237", state: "todo" }),
    makeIssue({ id: "iss-2", key: "AST-238", state: "todo" }),
    makeIssue({ id: "iss-3", key: "AST-241", state: "backlog", preflightStatus: "none" }),
  ];
  store.saveIssuesBatch(projectKey, seededIssues);

  const { writes } = await measureSqliteWrites(async () => {
    // 1. Enroll in dry run (1 commit); duplicate enroll writes nothing (0 commits).
    await runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });
    await runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });

    // 2. Switch to live mode (1 commit); duplicate live switch writes nothing (0 commits).
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });

    // 3. Explicit cap save (1 commit); unchanged cap save writes nothing (0 commits).
    await runtime.command({ action: "update_caps", projectKey, caps: { ciFix: 4 } });
    await runtime.command({ action: "update_caps", projectKey, caps: { ciFix: 4 } });

    // 4. Live tick mutating 3 issues batches into 1 transaction (1 commit).
    const activeTick = await runtime.evaluateTick({ projectKey });
    expect(activeTick.tick.dryRun).toBe(false);
    expect(activeTick.tick.actions.filter((a) => a.action.startsWith("dispatch_"))).toHaveLength(3);

    // 5. Follow-up idle live tick across ALL 3 persisted issues (2 fenced by liveTask + 1 preflight running) writes nothing (0 commits).
    const idleTick = await runtime.evaluateTick({ projectKey });
    expect(idleTick.tick.actions.every((a) => a.action === "wait")).toBe(true);
  });

  expect(writes.commits).toBe(4);
  expectSqliteWriteBudget({
    scenario: "factory-delivery-loop-lifecycle",
    note: "One commit each for enroll, switch to live, cap update, and batched 3-issue live tick; zero commits for duplicate config updates and idle live ticks.",
    writes,
  });
});

it("commits once per Linear team change and once per reset to repo defaults", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-delivery-loop-team-reset-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryDeliveryLoopStore(db);
  let clock = 1_790_000_000_000;
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => true,
    now: () => ++clock,
  });
  const projectKey = "directory:/example/team-reset-budget";
  await runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });
  await runtime.command({ action: "set_trackers", projectKey, enabledTrackers: ["local"], redMainEnabled: true });

  const { writes } = await measureSqliteWrites(async () => {
    // 1. Team change (1 commit); the same team again writes nothing (0 commits).
    await runtime.command({ action: "set_linear_scope", projectKey, linearTeamKey: "LAB", linearProjectId: "P-LAB-1" });
    await runtime.command({ action: "set_linear_scope", projectKey, linearTeamKey: "LAB", linearProjectId: "P-LAB-1" });
    // 2. Reset clears both stored choices in one save (1 commit); a repeat writes nothing (0 commits).
    await runtime.command({ action: "set_trackers", projectKey, enabledTrackers: null, redMainEnabled: null });
    await runtime.command({ action: "set_trackers", projectKey, enabledTrackers: null, redMainEnabled: null });
  });

  expect(writes.commits).toBe(2);
  expectSqliteWriteBudget({
    scenario: "factory-delivery-loop-team-change-and-reset",
    note: "One commit for a Linear team change and one for clearing stored tracker and red-main choices; zero commits when either repeats unchanged.",
    writes,
  });
});

it("scopes live-tick SQLite diff reads and writes strictly to mutated issues (O(K) not O(N))", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-delivery-loop-scaling-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryDeliveryLoopStore(db);
  const projectKey = "directory:/example/aster";
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => true,
    ports: { dispatchTask: async () => undefined, transitionIssueState: async () => undefined },
    now: () => 1_790_000_000_000,
  });
  await runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });
  await runtime.command({ action: "set_mode", projectKey, mode: "live" });

  // Seed 50 issues where only issue 0 is released in todo (mutates); 49 stay idle in backlog.
  const issues: FactoryDeliveryLoopIssueInput[] = Array.from({ length: 50 }, (_, idx) => makeIssue({
    id: `iss-${idx}`,
    key: `AST-${1000 + idx}`,
    state: idx === 0 ? "todo" : "backlog",
    preflightStatus: "posted",
  }));
  store.saveIssuesBatch(projectKey, issues);

  let passedToSave = 0;
  let rowsScannedDuringSave = 0;
  const origPrepare = db.raw.prepare.bind(db.raw);
  const origSave = store.saveIssuesBatch.bind(store);
  let inSave = false;
  (db.raw as unknown as { prepare: typeof db.raw.prepare }).prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    if (inSave && sql.includes("SELECT") && sql.includes("factory_delivery_loop_issues")) {
      const origAll = stmt.all.bind(stmt);
      stmt.all = ((...args: unknown[]) => {
        const rows = origAll(...args);
        rowsScannedDuringSave += rows.length;
        return rows;
      }) as typeof stmt.all;
    }
    return stmt;
  }) as typeof db.raw.prepare;
  store.saveIssuesBatch = (pk, batch) => {
    passedToSave += batch.length;
    inSave = true;
    try {
      return origSave(pk, batch);
    } finally {
      inSave = false;
    }
  };

  await runtime.evaluateTick({ projectKey });
  expect(passedToSave).toBe(1);
  expect(rowsScannedDuringSave).toBe(1);
});

it("makes zero SQLite commits across scheduled synced dry-run and idle live timer sweeps", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-delivery-loop-scheduler-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryDeliveryLoopStore(db);
  let clock = 1_790_000_000_000;
  const projectKey = "directory:/example/aster";
  const idlePersisted: FactoryDeliveryLoopIssueInput[] = [
    makeIssue({ id: "iss-1", key: "AST-237", state: "backlog", preflightStatus: "posted" }),
    makeIssue({ id: "iss-2", key: "AST-238", state: "requires_human", preflightStatus: "posted" }),
  ];

  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => true,
    syncProjectIssues: async ({ persistedIssues }) => ({
      issues: persistedIssues.length > 0 ? [...persistedIssues] : idlePersisted,
    }),
    ports: {
      dispatchTask: async () => undefined,
      transitionIssueState: async () => undefined,
    },
    now: () => clock,
  });

  // Setup outside measurement: enroll, seed idle issues, and enroll a second live project.
  const liveProjectKey = "directory:/example/aster-live";
  await runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });
  await runtime.command({ action: "enroll", projectKey: liveProjectKey, linearTeamKey: "AST" });
  await runtime.command({ action: "set_mode", projectKey: liveProjectKey, mode: "live" });
  store.saveIssuesBatch(liveProjectKey, idlePersisted);

  const { writes } = await measureSqliteWrites(async () => {
    for (let i = 0; i < 10; i += 1) {
      clock += 3 * 60_000 + 1;
      const evaluated = await runtime.runScheduledSweep();
      expect(evaluated).toBe(2);
    }
  });

  runtime.stop();
  expect(writes.commits).toBe(0);
  expect(writes.statements).toBe(0);
  expectSqliteWriteBudget({
    scenario: "factory-delivery-loop-scheduler-idle",
    note: "Zero SQLite commits across 10 periodic synced dry-run and idle live scheduler sweeps.",
    writes,
  });
});

it("writes Add work to intake and the DAG once each, and previews it without writes", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-delivery-loop-local-item-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryDeliveryLoopStore(db);
  let clock = 1_790_000_000_000;
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    dagStore: new SqliteFactoryWorkItemDagStore(db, () => ++clock),
    leaseHeld: () => true,
    ports: {
      dispatchTask: async () => undefined,
      transitionIssueState: async () => undefined,
    },
    now: () => ++clock,
  });

  const projectKey = "directory:/example/local-item-budget";
  const addWork = {
    action: "upsert_local_item",
    projectKey,
    item: { id: "local-brief-1", title: "Add Local work", source: "local_brief", state: "todo" },
  } as const;
  const { writes: addWrites } = await measureSqliteWrites(async () => {
    await runtime.command(addWork);
    await runtime.command(addWork);
    const preview = await runtime.evaluateTick({ projectKey, dryRunOverride: true });
    expect(preview.snapshot.readyFrontIds).toEqual(["local-brief-1"]);
    expect(preview.tick.actions).toContainEqual(expect.objectContaining({
      issueId: "local-brief-1", action: "dispatch_implement",
    }));
  });
  expect(addWrites.commits).toBe(2);
  expectSqliteWriteBudget({
    scenario: "factory-delivery-loop-add-work",
    note: "One commit for the Local intake row and one for its DAG node. Retrying Add work and previewing it cost zero.",
    writes: addWrites,
  });

  const { writes } = await measureSqliteWrites(async () => {
    // Move the item back to Backlog and replay the same transition.
    await runtime.command({
      action: "transition_local_item",
      projectKey,
      issueId: "local-brief-1",
      nextState: "backlog",
    });
    await runtime.command({
      action: "transition_local_item",
      projectKey,
      issueId: "local-brief-1",
      nextState: "backlog",
    });
  });

  expect(store.readConfig(projectKey)).toBeUndefined();
  expectSqliteWriteBudget({
    scenario: "factory-delivery-loop-local-item-transition",
    note: "One Local item state transition and an unchanged retry. The default profile config is never written.",
    writes,
  });
});

it("batches structured disposition settlement in 1 commit and makes zero commits on subsequent idle ticks", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-delivery-loop-disposition-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryDeliveryLoopStore(db);
  let clock = 1_790_000_000_000;
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => true,
    ports: {
      dispatchTask: async () => undefined,
      transitionIssueState: async () => undefined,
      applyIssueLabel: async () => undefined,
      postIssueComment: async () => undefined,
      cleanupWorktree: async () => undefined,
    },
    now: () => ++clock,
  });

  const projectKey = "directory:/example/disposition-budget";
  await runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });
  await runtime.command({ action: "set_mode", projectKey, mode: "live" });

  // Seed 5 in_progress issues whose builders just completed with structured dispositions.
  const seeded: FactoryDeliveryLoopIssueInput[] = [
    makeIssue({
      id: "disp-1",
      key: "AST-501",
      state: "in_progress",
      owningThreadId: "wt-501",
      attempts: { ...createEmptyDeliveryLoopAttempts(), implement: 1, total: 1 },
      lastCompletedTask: {
        taskId: "wt-501",
        runId: "wt-501@1#1",
        role: "builder",
        category: "implement",
        startedAt: clock - 30_000,
        lastUpdatedAt: clock - 1_000,
        status: "completed",
        output: { disposition: "no_change_needed", summary: "Already fixed", evidence: "Verified on main" },
      },
    }),
    makeIssue({
      id: "disp-2",
      key: "AST-502",
      state: "in_progress",
      owningThreadId: "wt-502",
      attempts: { ...createEmptyDeliveryLoopAttempts(), implement: 1, total: 1 },
      lastCompletedTask: {
        taskId: "wt-502",
        runId: "wt-502@1#1",
        role: "builder",
        category: "implement",
        startedAt: clock - 30_000,
        lastUpdatedAt: clock - 1_000,
        status: "completed",
        output: { disposition: "duplicate", summary: "Dup", duplicateOf: "AST-100" },
      },
    }),
    makeIssue({
      id: "disp-3",
      key: "AST-503",
      state: "in_progress",
      owningThreadId: "wt-503",
      attempts: { ...createEmptyDeliveryLoopAttempts(), implement: 1, total: 1 },
      lastCompletedTask: {
        taskId: "wt-503",
        runId: "wt-503@1#1",
        role: "builder",
        category: "implement",
        startedAt: clock - 30_000,
        lastUpdatedAt: clock - 1_000,
        status: "completed",
        output: { disposition: "blocked_needs_input", summary: "Need choice", question: "Use v1 or v2?" },
      },
    }),
    makeIssue({
      id: "disp-4",
      key: "AST-504",
      state: "in_progress",
      owningThreadId: "wt-504",
      attempts: { ...createEmptyDeliveryLoopAttempts(), implement: 1, total: 1 },
      lastCompletedTask: {
        taskId: "wt-504",
        runId: "wt-504@1#1",
        role: "builder",
        category: "implement",
        startedAt: clock - 30_000,
        lastUpdatedAt: clock - 1_000,
        status: "completed",
        output: { disposition: "deferred", summary: "Parked", resumeCondition: "After v2 release" },
      },
    }),
    makeIssue({
      id: "disp-5",
      key: "AST-505",
      state: "in_progress",
      owningThreadId: "wt-505",
      attempts: { ...createEmptyDeliveryLoopAttempts(), implement: 1, total: 1 },
      lastCompletedTask: {
        taskId: "wt-505",
        runId: "wt-505@1#1",
        role: "builder",
        category: "implement",
        startedAt: clock - 30_000,
        lastUpdatedAt: clock - 1_000,
        status: "completed",
        output: { disposition: "split_into_subtasks", summary: "Split", subtasks: [{ title: "Part A" }, { title: "Part B" }] },
      },
    }),
  ];
  store.saveIssuesBatch(projectKey, seeded);

  const { writes } = await measureSqliteWrites(async () => {
    // 1. Settle all 5 structured dispositions in ONE batched transaction (1 commit).
    const settled = await runtime.evaluateTick({ projectKey });
    expect(settled.snapshot.issues.map((i) => i.state)).toEqual([
      "done",
      "duplicate",
      "input_required",
      "deferred",
      "waiting_on_subtasks",
    ]);

    // 2. 10 subsequent idle live ticks across all 5 settled/paused issues must produce ZERO SQLite commits!
    for (let i = 0; i < 10; i += 1) {
      const idle = await runtime.evaluateTick({ projectKey });
      expect(idle.tick.actions.every((a) => a.action === "wait" || a.action === "hold")).toBe(true);
    }
  });

  expect(writes.commits).toBe(1);
  expectSqliteWriteBudget({
    scenario: "factory-delivery-loop-dispositions-idle",
    note: "One batched commit to settle five structured dispositions (no_change_needed, duplicate, blocked_needs_input, deferred, split_into_subtasks); zero commits across 10 subsequent idle live ticks.",
    writes,
  });
});

it("makes zero idle SQLite commits on active-turn lease heartbeats, dry-run lease reclaim, and repeated fail-closed Outpost waits", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-delivery-loop-leases-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryDeliveryLoopStore(db);
  let clock = 1_790_000_000_000;
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => true,
    localInstanceId: "mac-local",
    leaseTtlMs: 60_000,
    leaseGraceMs: 15_000,
    checkLeaseReality: async () => ({ kind: "thread_active" }),
    ports: {
      dispatchTask: async ({ issue }) => {
        if (issue.isExternalContributor) {
          return {
            placed: false,
            blockReason: "external_pr_requires_contained_outpost",
            blockDetail: "Waiting for Contained Outpost.",
          };
        }
        return {
          placed: true,
          taskId: `pwragent://thread/run-${issue.id}?backend=codex&instanceId=outpost-1`,
          hostInstanceId: "outpost-1",
          hostLabel: "outpost-arm-01",
          isContainedOutpost: true,
          refineryEpoch: 1,
        };
      },
      transitionIssueState: async () => undefined,
    },
    now: () => clock,
  });

  const projectKey = "directory:/example/placement-budget";
  await runtime.command({ action: "enroll", projectKey, linearTeamKey: "PWR" });
  await runtime.command({ action: "set_mode", projectKey, mode: "live" });
  await runtime.command({
    action: "set_placement_policy",
    projectKey,
    placement: { executionTarget: "any", requireOutpostForExternalPrs: true },
  });
  store.saveIssuesBatch(projectKey, [
    makeIssue({ id: "iss-run", key: "PWR-101", state: "todo" }),
    makeIssue({ id: "iss-ext", key: "PWR-102", state: "todo", isExternalContributor: true }),
  ]);

  // First live tick acquires lease on iss-run and records initial fail-closed block on iss-ext (outside idle measurement).
  await runtime.evaluateTick({ projectKey });

  const { writes } = await measureSqliteWrites(async () => {
    // 10 subsequent live ticks advancing clock (active-turn in-memory heartbeats + repeated fail-closed waits)
    // AND dry-run lease reclaim sweeps MUST produce ZERO SQLite commits!
    for (let i = 0; i < 10; i += 1) {
      clock += 30_000;
      await runtime.evaluateTick({ projectKey });
      const dry = await runtime.command({ action: "reclaim_leases", projectKey, dryRun: true });
      expect(dry.lastReclaim?.dryRun).toBe(true);
    }
  });

  expect(writes.commits).toBe(0);
  expect(writes.statements).toBe(0);
  expectSqliteWriteBudget({
    scenario: "factory-delivery-loop-leases-and-fail-closed-idle",
    note: "Zero SQLite commits across 10 live ticks with in-memory active-turn lease heartbeats, dry-run lease reclaim checks, and repeated fail-closed Contained Outpost waits.",
    writes,
  });
});

it("writes the adoption batch once and makes zero commits during idle external ownership ticks", async () => {
  const previous = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-delivery-adoption-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (previous === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = previous;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const projectKey = "directory:/example/aster";
  const threadRef = "pwragent://thread/fixture-coordinator?backend=codex";
  const store = new SqliteFactoryDeliveryLoopStore(db);
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => true,
    readRepoThreads: async () => [{
      threadRef, title: "Run AST-237 and AST-238", status: "active", hostLabel: "Local",
      branches: [], issueReferences: [], pullRequests: [],
    }],
    syncProjectIssues: async () => ({ issues: store.listIssues(projectKey) }),
    ports: { dispatchTask: async () => { throw new Error("Active adopted work must not dispatch."); } },
  });
  await runtime.command({ action: "enroll", projectKey });
  await runtime.command({ action: "set_mode", projectKey, mode: "live" });
  store.saveIssuesBatch(projectKey, [
    makeIssue({ id: "238", key: "AST-238", state: "in_progress" }),
    makeIssue({ id: "237", key: "AST-237", state: "in_progress" }),
  ]);

  const command = { action: "adopt_thread", projectKey, threadRef, issueKeys: ["AST-237", "AST-238"] } as const;
  const adoption = await measureSqliteWrites(() => runtime.command(command));
  expect(adoption.writes.commits).toBe(1);
  expectSqliteWriteBudget({
    scenario: "factory-delivery-loop-adopt",
    note: "One explicit adoption commit for two issues bound to the same existing coordinator.",
    writes: adoption.writes,
  });

  const idle = await measureSqliteWrites(async () => {
    await runtime.command(command);
    for (let i = 0; i < 10; i += 1) {
      const tick = await runtime.evaluateTick({ projectKey });
      expect(tick.tick.actions.map((decision) => decision.dispatchHold?.kind)).toEqual(["adopted_thread", "adopted_thread"]);
      await runtime.command({ action: "snapshot", projectKey, refresh: true });
    }
  });
  expect(idle.writes.commits).toBe(0);
  expect(idle.writes.statements).toBe(0);
  expectSqliteWriteBudget({
    scenario: "factory-delivery-loop-adoption-idle",
    note: "Zero commits on repeated adoption, idle live ticks, and refreshed snapshots.",
    writes: idle.writes,
  });
});

it("reads Atlassian scope metadata with zero SQLite commits and stores a Jira scope edit in one", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-delivery-loop-atlassian-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const rovo = createFakeRovo();
  const atlassian = createFactoryAtlassianClient(rovo.provider);
  const store = new SqliteFactoryDeliveryLoopStore(db);
  let clock = 1_790_000_000_000;
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => true,
    now: () => ++clock,
    readAtlassianScopeOptions: (site, signal) => atlassian.readScopeOptions({ ...(site ? { site } : {}), signal }),
  });
  const projectKey = "directory:/example/atlassian-budget";
  await runtime.command({ action: "enroll", projectKey });

  const metadata = await measureSqliteWrites(async () => {
    for (let i = 0; i < 5; i += 1) {
      const options = await runtime.readAtlassianScopeOptions(ACME_SITE);
      expect(options.projects).toEqual([{ key: "ACME", name: "Acme Web" }]);
    }
  });
  expect(metadata.writes.commits).toBe(0);
  expect(rovo.opened).toBe(1);
  expectSqliteWriteBudget({
    scenario: "factory-atlassian-scope-metadata",
    note: "Cold Atlassian site, Jira project and Confluence space reads and repeated cache hits make zero SQLite commits.",
    writes: metadata.writes,
  });

  const { writes } = await measureSqliteWrites(async () => {
    // A Jira scope edit stores once (1 commit); the same edit again writes nothing (0 commits).
    await runtime.command({ action: "set_atlassian_scope", projectKey, atlassianSite: ACME_SITE, atlassianProjectKey: "ACME" });
    await runtime.command({ action: "set_atlassian_scope", projectKey, atlassianSite: ACME_SITE, atlassianProjectKey: "ACME" });
  });
  expect(writes.commits).toBe(1);
  expectSqliteWriteBudget({
    scenario: "factory-atlassian-scope-edit",
    note: "One commit for a Jira scope edit; zero when the same scope is set again.",
    writes,
  });
});

it("records the Jira status a live tick moved an issue to in that tick's single commit", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-delivery-loop-jira-status-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const rovo = createFakeRovo({ issues: [jiraIssue({ key: "ACME-12", status: "To Do", category: "new" })] });
  const wiring = createFactoryDeliveryLoopOwnerWiring({
    atlassianClient: createFactoryAtlassianClient(rovo.provider),
    githubClient: {
      fetchPullRequests: async () => [],
      armAutoMerge: async () => {},
      disarmAutoMerge: async () => {},
    },
    dispatchThread: async () => ({ threadId: "t-1" }),
  });
  const store = new SqliteFactoryDeliveryLoopStore(db);
  let clock = 1_790_000_000_000;
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => true,
    now: () => ++clock,
    ports: {
      dispatchTask: async () => undefined,
      transitionIssueState: wiring.ports.transitionIssueState!,
    },
    syncProjectIssues: wiring.syncProjectIssues,
    checkTrackerAvailability: async () => ({ local: true, github: true, linear: false, atlassian: true }),
  });
  const projectKey = "directory:/example/acme";
  await runtime.command({ action: "enroll", projectKey });
  await runtime.command({ action: "set_atlassian_scope", projectKey, atlassianSite: ACME_SITE, atlassianProjectKey: "ACME" });
  await runtime.command({ action: "set_mode", projectKey, mode: "live" });

  const { writes } = await measureSqliteWrites(async () => {
    // A live tick that moves the issue stores its new state with the Jira status it moved to (1 commit).
    const moved = await runtime.evaluateTick({ projectKey });
    expect(moved.tick.actions.map((a) => `${a.issueKey}:${a.action}:${a.nextState}`)).toEqual(["ACME-12:dispatch_implement:in_progress"]);
    // The next sync replaces the tick's timestamp with Jira's own (1 commit, as before the status was recorded).
    await runtime.evaluateTick({ projectKey });
  });
  expect(writes.commits).toBe(2);
  expect(rovo.issues.get("ACME-12")?.status).toBe("In Progress");
  const row = store.listIssues(projectKey).find((entry) => entry.key === "ACME-12");
  expect(row?.state).toBe("in_progress");
  expect(row?.jiraStatusName).toBe("In Progress");

  // Later ticks that read the same Jira status write nothing (0 commits).
  const idle = await measureSqliteWrites(async () => {
    await runtime.evaluateTick({ projectKey });
    await runtime.evaluateTick({ projectKey });
  });
  expect(idle.writes.commits).toBe(0);
  expectSqliteWriteBudget({
    scenario: "factory-delivery-loop-jira-transition-status",
    note: "One commit for a live tick that moves a Jira issue, carrying the Jira status it moved to, and one when the next sync stores Jira's timestamp; idle ticks after write nothing.",
    writes,
  });
});

it.each(["handoff", "expiry"])("persists a released lease when the post-%s ownership refresh fails", async (cause) => {
  const previous = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-lease-refresh-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (previous === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = previous;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const projectKey = "directory:/example/aster";
  const store = new SqliteFactoryDeliveryLoopStore(db);
  const released: string[] = [];
  let starts = 0;
  let now = 1_790_000_000_000;
  let epoch = 1;
  let peerAvailable = true;
  const runtime = createFactoryDeliveryLoopRuntime({
    store, now: () => now, leaseHeld: () => true, leaseTtlMs: 60_000, leaseGraceMs: 15_000,
    evaluateRefineryAuthority: async () => ({
      repositoryKey: projectKey, authorized: true, role: "primary", mode: "auto", reason: "elected_auto", epoch, detail: "Primary",
    }),
    ports: {
      dispatchTask: async () => ({ taskId: `task-${++starts}`, cpuCheckoutRequestId: "checkout" }),
    },
    checkLeaseReality: async () => ({ kind: "abandoned", reason: "Thread gone", clearOwningThread: true }),
    releaseCpuCheckout: async (lease) => {
      released.push(lease.threadRef);
      peerAvailable = false;
    },
    readRepoThreads: async () => {
      if (!peerAvailable) throw new Error("Peer offline");
      return [];
    },
  });
  await runtime.command({ action: "enroll", projectKey });
  await runtime.command({ action: "set_mode", projectKey, mode: "live" });
  store.saveIssuesBatch(projectKey, [makeIssue({ id: "25", key: "AST-25" })]);
  await runtime.evaluateTick({ projectKey });
  expect(store.listIssues(projectKey)[0]?.executionLease?.threadRef).toBe("task-1");
  if (cause === "handoff") epoch++;
  else now += 80_000;

  // Once the CPU checkout is released, neither the persisted issue nor the
  // blocked snapshot may still claim its lease, even if peer evidence is lost.
  const { writes } = await measureSqliteWrites(async () => {
    const blocked = await runtime.evaluateTick({ projectKey });
    expect(blocked.tick.blockedBy).toMatchObject({ check: "sync", fix: "retry_sync" });
    expect(blocked.snapshot.issues[0]?.executionLease).toBeUndefined();
    expect(store.listIssues(projectKey)[0]).toMatchObject({ lastCompletedTask: { taskId: "task-1", status: "cancelled" } });
    expect(store.listIssues(projectKey)[0]?.executionLease).toBeUndefined();
    expect(starts).toBe(1);
  });
  expect(released).toEqual(["task-1"]);
  peerAvailable = true;
  await runtime.evaluateTick({ projectKey });
  expect(released).toEqual(["task-1"]);
  expect(writes.commits).toBe(1);
  expectSqliteWriteBudget({
    scenario: "factory-delivery-loop-reconciled-lease-refresh-failed",
    note: "Persist the reconciled issue batch once when the final ownership check fails.",
    writes,
  });
});
