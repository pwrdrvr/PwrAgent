import { dreamingProjectKeys } from "@pwragent/owner-core/factory-portfolio";
import { defaultFactoryDeliveryLoopConfig } from "@pwragent/shared/factory-delivery-loop";
import type { FactoryPortfolioStatus } from "@pwragent/shared/factory-portfolio";
import { BUILTIN_PR_LATE_WORKFLOW_ID, resolveFactoryProjectAutomation } from "@pwragent/shared/factory-workflow";
import { SqliteFactoryWorkItemDagStore } from "@pwragent/sqlite-storage/factory-work-item-dag-store";
import { handleFactoryPortfolio, type PortfolioPorts } from "../factory/factory-portfolio";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";
import { syncMutatedDeliveryLoopIssuesToDag } from "../factory/factory-work-item-dag-hydration";
import { createFactoryPortfolioStorage } from "../storage/factory-admission-storage";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { expect, it, vi } from "vitest";
import { buildPwrAgentFactoryToolDefinitions } from "../agent-tools/pwragent-factory-agent-tools";

const reader = "read_factory_portfolio";
const manager = "manage_factory_portfolio";
const context = { backend: "codex", threadId: "operator", turnId: "plan", transport: "mcp" } as const;

it("exposes a read-only plan and rejects mutations or implicit project scope before the handler", async () => {
  const handler = vi.fn();
  const tools = new Map(buildPwrAgentFactoryToolDefinitions(handler).map(tool => [String(tool.name), tool]));
  expect(tools.get(reader)?.annotations?.readOnlyHint).toBe(true);
  expect(tools.get(manager)?.annotations?.readOnlyHint).toBe(false);
  for (const [name, args] of [
    [reader, { action: "start", name: "rust" }],
    [manager, { action: "advance", name: "rust", effortId: "v1", expectedPlanDigest: "a".repeat(64) }],
    [reader, { action: "preview", name: "rust", effortId: "v1", steps: [{ title: "Build" }] }],
    [manager, { action: "save", name: "rust", expectedRevision: 0, defaults: { coordinate: true, dreaming: false },
      members: [{ projectKey: "directory:/a", spendUsd: 99 }] }],
  ] as const) {
    expect(await tools.get(name)!.dispatch(args, context)).toMatchObject({ ok: false, code: "invalid_arguments" });
  }
  expect(handler).not.toHaveBeenCalled();
});

it("queues each wave once through native tools, SQLite and the owner delivery loop across restart", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("portfolio-");
  const a = "directory:/fixture/library";
  const b = "directory:/fixture/app";
  const c = "directory:/fixture/docs";
  const remote = "repo:github.com/example/peer";
  const local = [a, b, c];
  const scope = { name: "toolchain", effortId: "upgrade" };
  const steps = [
    { projectKey: b, title: "Update dependency", after: [a] },
    { projectKey: a, title: "Add helper" },
    { projectKey: c, title: "Update docs" },
    { projectKey: remote, title: "Check integration" },
  ];
  const assignments = Object.fromEntries(local.map(key => [key, {
    workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
    automation: { ...resolveFactoryProjectAutomation(), mode: "live" as const, spendUsd: 10 },
  }]));
  let authorized = false;
  let db = StateDb.open(dbPath);
  const open = () => {
    const dagStore = new SqliteFactoryWorkItemDagStore(db);
    const store = createFactoryPortfolioStorage((projectKey, issue) => {
      syncMutatedDeliveryLoopIssuesToDag({ projectKey, dagStore, issues: [issue], now: issue.updatedAt });
    }, db);
    const ports: PortfolioPorts = {
      store, owner: () => "owner", authorized: async () => authorized, now: () => 42,
      config: () => ({
        tracking: { [remote]: true },
        workflowLibrary: { assignments, workflows: [], snippets: [] },
        projectPolicies: Object.fromEntries(local.map(key => [key, { autopilotMode: "semi_auto" as const }])),
      }),
      listProjects: async () => [
        ...local.map(key => ({ key, label: key, path: key.slice(10), isGitRepository: true })),
        { key: remote, label: "Peer", remoteOnly: true, path: "" },
      ],
    };
    const tools = buildPwrAgentFactoryToolDefinitions(request => {
      if (request.operation !== reader && request.operation !== manager) throw new Error("Wrong tool");
      return handleFactoryPortfolio(ports, request);
    });
    const call = async (name: string, args: Record<string, unknown>) =>
      tools.find(t => t.name === name)!.dispatch(args, context);
    const use = async (name: string, args: Record<string, unknown>) => {
      const response = await call(name, args);
      if (!response.ok) throw new Error(response.message);
      if (process.env.PORTFOLIO_TRACE) console.info(JSON.stringify({ name, args, data: response.data }));
      return response.data as FactoryPortfolioStatus;
    };
    return { store, dagStore, call, use };
  };
  try {
    const first = open();
    for (const key of local) {
      first.store.loop.saveConfig({ ...defaultFactoryDeliveryLoopConfig(key), enrolled: true, mode: "live" });
    }
    const save = {
      action: "save", name: scope.name, expectedRevision: 0, defaults: { coordinate: true, dreaming: false },
      members: [{ projectKey: a, dreaming: true }, { projectKey: b }, { projectKey: c, coordinate: false },
        { projectKey: remote, dreaming: true }],
    };
    expect(await first.call(manager, save)).toMatchObject({ ok: false });
    authorized = true;
    const created = await measureSqliteWrites(() => first.use(manager, save));
    expectSqliteWriteBudget({ scenario: "factory-portfolio-save", note: "Create one profile-local group", writes: created.writes });
    expect(dreamingProjectKeys(created.result)).toEqual([a]);
    expect(await first.call(manager, save)).toMatchObject({ ok: false });
    const preview = { action: "preview", ...scope, steps };
    const read = await measureSqliteWrites(() => first.use(reader, preview));
    expect(read.writes.commits).toBe(0);
    const plan = read.result.effort!;
    expect(read.result.partial).toBe(true);
    expect(read.result.projects[3]?.location).toBe("offline");
    expect(plan.rows.map(r => r.state)).toEqual(["blocked", "ready", "held", "held"]);
    expect(plan.next).toEqual([a]);
    const start = { action: "start", ...scope, steps, projectKeys: [a], expectedPlanDigest: plan.planDigest };
    expect(await first.call(manager, { ...start, projectKeys: [b] })).toMatchObject({ ok: false });
    assignments[a]!.automation.paused = true;
    expect(await first.call(manager, start)).toMatchObject({ ok: false });
    assignments[a]!.automation.paused = false;
    const launch = await measureSqliteWrites(() => first.use(manager, start));
    expectSqliteWriteBudget({ scenario: "factory-portfolio-start", note: "Record one effort, brief and DAG node atomically", writes: launch.writes });
    expect(launch.result.effort?.queuedNow).toEqual([a]);
    db.close();
    db = StateDb.open(dbPath);
    const second = open();
    const replay = await measureSqliteWrites(() => second.use(manager, start));
    expect(replay.writes.commits).toBe(0);
    expect(replay.result.effort?.queuedNow).toEqual([]);
    const store = second.store.loop;
    expect(store.listIssues(b)).toEqual([]);
    const dispatched: string[] = [];
    const runtime = createFactoryDeliveryLoopRuntime({
      store, dagStore: second.dagStore, leaseHeld: () => true,
      ports: { dispatchTask: async ({ projectKey }) => {
        dispatched.push(projectKey);
        return { placed: true, taskId: "fixture-task" };
      } },
    });
    try {
      await runtime.runScheduledSweep();
      expect(dispatched).toEqual([a]);
      const issue = store.listIssues(a)[0]!;
      expect(issue.liveTask?.taskId).toBe("fixture-task");
      const status = () => second.use(reader, { action: "status", ...scope });
      expect((await status()).effort?.next).toEqual([]);
      store.saveIssuesBatch(a, [{ ...issue, liveTask: undefined, state: "done", owningThreadId: "builder" }]);
      const finished = (await status()).effort!;
      expect(finished.rows[1]).toMatchObject({ state: "done", threadId: "builder" });
      expect(finished.next).toEqual([b]);
      const advance = { action: "advance", ...scope, expectedPlanDigest: finished.planDigest, projectKeys: [b] };
      const released = await measureSqliteWrites(() => second.use(manager, advance));
      expectSqliteWriteBudget({ scenario: "factory-portfolio-advance", note: "Queue only the newly unblocked dependent", writes: released.writes });
      expect(released.result.effort?.queuedNow).toEqual([b]);
      await runtime.evaluateTick({ projectKey: b });
      expect(dispatched).toEqual([a, b]);
      expect(store.listIssues(c)).toEqual([]);
      expect(store.listIssues(remote)).toEqual([]);
      const removal = await measureSqliteWrites(() => second.use(manager, {
        action: "remove", name: scope.name, expectedRevision: 1,
      }));
      expectSqliteWriteBudget({ scenario: "factory-portfolio-remove", note: "Remove one group without touching queued work", writes: removal.writes });
      expect(store.listIssues(b)).toHaveLength(1);
    } finally {
      runtime.stop();
    }
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});
