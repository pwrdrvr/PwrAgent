import fc from "fast-check";
import { expect, it, onTestFinished } from "vitest";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { FactoryWorkflowRun } from "@pwragent/shared/factory-workflow";
import type { FactoryRun } from "@pwragent/shared/factory-autopilot";
import {
  createEmptyDeliveryLoopAttempts, defaultFactoryDeliveryLoopConfig, type FactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput, type FactoryDeliveryLoopSnapshot, type FactoryDeliveryLoopTickResult,
} from "@pwragent/shared/factory-delivery-loop";
import { FactoryBoardChecks, installFactoryBoardSource, type FactoryBoardSource } from "../factory/factory-board-checks";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";
import { factoryFeed } from "../federation/connect-factory";
import { factoryBoard } from "../federation/connect-factory-board";
import { createSimulatedClock, dstRunCount } from "./helpers/dst-kit";

const key = "directory:/private/a";
const thread = { id: "local", source: "codex", title: "Rebuild cards", titleSource: "derived", linkedDirectories: [],
  inbox: { inInbox: false }, threadStatus: "active" } satisfies NavigationThreadSummary;
const run: FactoryWorkflowRun = { threadId: thread.id, backend: thread.source, workflowId: "pr-late",
  updatedAt: 100, done: [], resumedGates: [], running: { stepId: "review", turnId: "active", startedAt: 80 } };
const notice = { backend: "codex", threadId: thread.id, kind: "reminder", status: "open", id: "card", title: "private",
  dependencyId: "factory-notice:factory-merged-1", sourceProject: { key, label: "private", path: "/private/a" },
  detail: "private", createdAt: 10, updatedAt: 20 } as ThreadTodo;

function inventory(count = 1): NavigationQueryIndex {
  return { coverage: { state: "complete" }, threads: [thread],
    directories: Array.from({ length: count }, (_, i) => {
      const path = i === 0 ? "/private/a" : "/private/" + i;
      return { key: "directory:" + path, kind: "directory", label: "Example", path, needsAttentionCount: 0,
        threadKeys: i === 0 ? ["codex:local"] : [] };
    }) };
}

function setup(index = inventory()) {
  const clock = createSimulatedClock();
  const lease = { id: "one" as string | undefined };
  const checks = new FactoryBoardChecks(() => lease.id, clock.now);
  checks.observeEnrollment([]);
  const tracking = Object.fromEntries(index.directories.map(dir => [dir.key, true]));
  const source: FactoryBoardSource = {
    checks, config: () => ({ tracking }), lease: () => lease.id, polling: () => true,
    delivery: () => undefined, runs: () => [], activeTurnId: () => undefined,
  };
  const remove = installFactoryBoardSource(source);
  return { checks, source, clock, lease, index, close: () => { remove(); clock.restore(); },
    read: (cards: ThreadTodo[] = [], runs: FactoryWorkflowRun[] = []) => factoryBoard(index, cards, runs, clock.now()) };
}

it("requires a fresh complete check in this lease after every failure, clock jump or handover", () => {
  fc.assert(fc.property(fc.array(fc.constantFrom("clear", "failed", "unknown", "advance", "back", "replace", "paused"),
    { minLength: 1, maxLength: 24, size: "max" }), operations => {
    const { checks, read, clock, lease, close } = setup();
    try {
      let last: number | undefined;
      let valid = false;
      for (const op of operations) {
        if (op === "advance") clock.advance(100);
        else if (op === "back") clock.jump(-100);
        else if (op === "replace") {
          lease.id += "x";
          last = undefined;
          valid = false;
        } else {
          checks.begin(key, "inventory", 100)(op);
          valid = op === "clear";
          if (valid) last = clock.now();
        }
        const elapsed = last !== undefined && last <= clock.now() ? clock.now() - last : undefined;
        const project = read().rows[0]!;
        expect(project.checkedAgoMs).toBe(elapsed);
        expect(project.state === "quiet").toBe(valid && elapsed !== undefined && elapsed < 300);
      }
    } finally { close(); }
  }), { numRuns: dstRunCount(30) });
});

it("fences late completions and requires every enrolled scheduler, including at three intervals", () => {
  const { checks, source, read, clock, lease, close } = setup();
  onTestFinished(close);
  const old = checks.begin(key, "inventory", 100);
  checks.begin(key, "inventory", 100)("failed");
  old("clear");
  expect(read().rows[0]?.state).toBe("failed");
  const previous = checks.begin(key, "inventory", 100);
  lease.id = "two";
  previous("clear");
  expect(read().rows[0]?.state).toBe("unknown");
  checks.begin(key, "inventory", 100)("clear");
  const cfg: FactoryDeliveryLoopConfig = { ...defaultFactoryDeliveryLoopConfig(key), mode: "live", enrolled: true };
  source.delivery = () => cfg;
  expect(read().rows[0]?.state).toBe("unknown");
  checks.begin(key, "delivery", 50)("clear");
  clock.advance(149);
  expect(read().rows[0]).toMatchObject({ state: "quiet", checkedAgoMs: 149 });
  clock.advance(1);
  expect(read().rows[0]).toMatchObject({ state: "unknown", partial: true });
  cfg.mode = "dry_run";
  expect(read().rows[0]?.state).toBe("paused");
  lease.id = undefined;
  expect(read().rows[0]?.state).toBe("not_checking");
});

it("projects only visible local work, without disclosing private payloads or using a peer, alias or settled identity", () => {
  const { read, index, close } = setup();
  onTestFinished(close);
  const held = { ...run, heldUntil: 1_800_000_000_000, log: [
    { at: 1, event: "note" as const, stepId: "review", stepLabel: "private", detail: "private budget" },
  ] };
  const { rows } = read([notice], [held]);
  expect(rows[0]).toMatchObject({ kind: "notice", state: "needs_you", todoId: "card" });
  expect(rows.find(row => row.kind === "workflow")).toMatchObject({
    state: "held", detail: "Waiting for budget. Check the project limit on this computer.",
    until: held.heldUntil, thread: { threadId: "local", backend: "codex" },
  });
  expect(JSON.stringify(rows)).not.toContain("private");
  expect(read([notice, notice]).rows.every(row => !row.todoId)).toBe(true);
  const summary = read([{ ...notice, threadId: key }]).rows[0]!;
  expect(summary.kind).toBe("notice");
  expect(summary.todoId).toBeUndefined();
  expect(summary.thread).toBeUndefined();
  for (const threads of [[thread, thread], [{ ...thread, settledAt: 2 }], [{ ...thread, archivedAt: 3 }],
    [{ ...thread, federation: { instanceLabel: "Peer", ref: { backend: thread.source, threadId: thread.id,
      target: { scope: "remote" as const, instanceId: "peer" } } } }], [{ ...thread, homeProject: { directoryKey: key + "-alias" } }]]) {
    index.threads = threads;
    expect(read([notice], [run]).rows.map(row => row.kind)).toEqual(["project"]);
  }
  index.directories[0]!.localAvailability = "unconfigured";
  expect(read([{ ...notice, threadId: key }], [run]).rows).toEqual([]);
});

it("does not mistake pending dispatch for working or show stale autopilot thread links", () => {
  const { read, source, close, checks } = setup();
  onTestFinished(close);
  checks.begin(key, "inventory", 100)("clear");
  const linked = "pwragent://thread/local?backend=codex";
  const current = { projectKey: key, status: "active", threads: { builder: linked }, title: "private",
    activeRole: "Builder", blockerReason: "private", prNumber: 42, updatedAt: 101 } as FactoryRun;
  source.runs = () => [current];
  expect(read().rows[0]).toMatchObject({ kind: "autopilot", state: "unknown" });
  source.activeTurnId = () => "live";
  expect(read().rows[0]).toMatchObject({ kind: "autopilot", state: "working", thread: { threadId: thread.id } });
  current.status = "waiting";
  expect(read().rows[0]).toMatchObject({ kind: "autopilot", state: "queued" });
  current.blockerKind = "checks_failed";
  expect(read().rows[0]).toMatchObject({ kind: "autopilot", state: "held", detail: "Check the failed CI jobs on the pull request." });
  const pending = { ...run, running: { ...run.running!, turnId: "pending:local" } };
  expect(read([], [pending]).rows.find(row => row.kind === "workflow")?.state).toBe("queued");
  current.threads.builder = linked + "&instanceId=foreign";
  expect(read().rows.map(row => row.state)).toEqual(["unknown"]);
  expect(JSON.stringify(read())).not.toContain("private");
});

it("bounds per-read work, preserves distinct same-name projects, and reports overflow without an all-clear", () => {
  for (const size of [16, 32, 64]) {
    const { source, index, read, checks, close } = setup(inventory(size));
    try {
      let queries = 0;
      source.runs = () => { queries++; return []; };
      for (const dir of index.directories) checks.begin(dir.key, "inventory", 100)("clear");
      const { rows, total } = read();
      expect(queries).toBe(Math.min(size, 32));
      expect(new Set(rows.map(row => row.projectKey)).size).toBe(size);
      expect(total > rows.length).toBe(size > 32);
      expect(rows.every(row => row.state === "quiet")).toBe(size <= 32);
      const capped = read([], Array.from({ length: 101 }, () => run));
      expect(capped.rows.filter(row => row.kind === "workflow")).toHaveLength(100);
      expect(capped.total).toBeGreaterThan(capped.rows.length);
      expect(capped.rows.some(row => row.state === "quiet")).toBe(false);
    } finally { close(); }
  }
});

function deliveryFixture() {
  const { checks, read, source, clock, close } = setup();
  onTestFinished(close);
  const cfg: FactoryDeliveryLoopConfig = { ...defaultFactoryDeliveryLoopConfig(key), mode: "live", enrolled: true, enabledTrackers: ["local"] };
  source.delivery = () => cfg;
  source.config = () => ({ tracking: { [key]: true }, projectPolicies: { [key]: { autopilotMode: "off" } } });
  let complete = false;
  const stored = new Map<string, FactoryDeliveryLoopIssueInput>();
  const runtime = createFactoryDeliveryLoopRuntime({
    store: {
      readConfig: () => cfg, listEnrolledConfigs: () => [cfg], listIssues: () => [...stored.values()],
      saveIssuesBatch: (_key, items) => {
        for (const item of items) stored.set(item.id, item);
        return items.length;
      },
      saveConfig: next => { Object.assign(cfg, next); return true; },
      updateConfig: () => { throw new Error("unexpected write"); },
    },
    boardChecks: checks, now: clock.now, leaseHeld: () => true,
    evaluateRefineryAuthority: async () => ({ authorized: true, repositoryKey: "test", role: "primary",
      mode: "auto", epoch: 1, detail: "", reason: "standalone_local" }),
    checkTrackerAvailability: async () => ({ local: true, github: false, linear: false, atlassian: false }),
    syncProjectIssues: async () => ({ issues: [], trackerCoverage: {
      selected: ["local"], explicit: true, complete: { local: complete, github: false, linear: false, atlassian: false },
      linearScoped: false, jiraScoped: false,
    } }),
    ports: { dispatchTask: async () => { throw new Error("unexpected dispatch"); }, transitionIssueState: async () => {} },
  });
  onTestFinished(runtime.stop);
  return { runtime, checks, cfg, clock, read, markComplete: () => { complete = true; } };
}

it.each([
  { action: "upsert", pending: false }, { action: "upsert", pending: true },
  { action: "transition", pending: false }, { action: "transition", pending: true },
])("retires delivery evidence on a local $action (pending sweep: $pending)", async ({ action, pending }) => {
  const { runtime, checks, read, cfg, markComplete } = deliveryFixture();
  markComplete();
  await runtime.runScheduledSweep();
  expect(read().rows[0]?.state).toBe("quiet");
  const add = () => runtime.command({ projectKey: key, action: "upsert_local_item",
    item: { id: "local-first", title: "Document startup", source: "local_brief", state: "todo" } });
  if (action === "transition") {
    await add();
    checks.begin(key, "delivery", cfg.tickIntervalMs)("outstanding");
  }
  const finish = pending ? checks.begin(key, "delivery", cfg.tickIntervalMs) : undefined;
  if (action === "transition") {
    await runtime.command({ projectKey: key, action: "transition_local_item", issueId: "local-first", nextState: "requires_human" });
  } else await add();
  finish?.("clear");
  expect(read().rows[0]).toMatchObject({ state: "unknown", partial: true });
  expect(checks.read(key, "delivery", "one")).toBeUndefined();
});

it("requires complete tracker pages from an actual live delivery sweep", async () => {
  const { runtime, read, clock, cfg, markComplete } = deliveryFixture();
  expect(await runtime.runScheduledSweep()).toBe(1);
  expect(read().rows[0]?.state).toBe("unknown");
  clock.advance(cfg.tickIntervalMs);
  markComplete();
  expect(await runtime.runScheduledSweep()).toBe(1);
  expect(read().rows[0]).toMatchObject({ state: "quiet", checkedAgoMs: 0 });
});

it.each([
  { action: "set_trackers", enabledTrackers: ["github"] },
  { action: "set_linear_scope", linearTeamKey: "ENG" },
  { action: "set_atlassian_scope", atlassianProjectKey: "DEV" },
  { action: "evaluate_tick", issueIds: ["selected"] },
])("retires a scheduled all-clear after $action", async command => {
  const { runtime, checks, read, markComplete } = deliveryFixture();
  markComplete();
  await runtime.runScheduledSweep();
  expect(read().rows[0]?.state).toBe("quiet");
  await runtime.command({ ...command, projectKey: key });
  expect(read().rows[0]?.state).toBe("unknown");
  if (command.action !== "evaluate_tick") {
    const late = checks.begin(key, "delivery", 100);
    await runtime.command({ action: "set_linear_scope", projectKey: key, linearTeamKey: "NEW" });
    late("clear");
    expect(read().rows[0]?.state).toBe("unknown");
  }
});

it.each(["different", "ambiguous", "missing"])("withholds Quiet for an unresolved claim (thread home: %s)", home => {
  const index = inventory(2);
  const other = index.directories[1]!;
  other.label = "Other";
  other.threadKeys = home === "missing" ? [] : ["codex:local"];
  if (home !== "ambiguous") index.directories[0]!.threadKeys = [];
  const { read, checks, close } = setup(index);
  onTestFinished(close);
  for (const dir of index.directories) checks.begin(dir.key, "inventory", 100)("clear");
  const claim = { projectKey: key, claimId: "id", planDigest: "plan", worktreePath: "/private/a", branch: "b",
    baseBranch: "main", headOid: "head", baseOid: "base", policyKey: "policy" };
  const { rows } = read([], [{ ...run, running: { ...run.running!, claim } }]);
  expect(rows.filter(row => row.kind === "workflow")).toEqual([]);
  expect(rows.find(row => row.title === "Other")).toMatchObject({ state: "quiet" });
  expect(rows.find(row => row.title === "Example")).toMatchObject({ kind: "project", state: "unknown", partial: true });
});

it.each([
  { check: "capacity", placementBlockedReason: "no_eligible_host_with_capacity", count: 1 },
  { check: "harness", placementBlockedReason: "no_contained_outpost_available", count: 16 },
  { check: "capacity", placementBlockedReason: undefined, count: 16 },
] as const)("counts each blocked issue once ($check, $count issues)", ({ check, placementBlockedReason, count }) => {
  const { checks, read, cfg, clock } = deliveryFixture();
  const issues = Array.from({ length: count }, (_, i): FactoryDeliveryLoopIssueInput => ({
    id: String(i), key: "ENG-" + (i + 1), title: "Private", state: "todo",
    blockedBy: [], updatedAt: i, labels: [], attempts: createEmptyDeliveryLoopAttempts(), preflightStatus: "none",
  }));
  const tick: FactoryDeliveryLoopTickResult = {
    dryRun: false, evaluatedAt: clock.now(), controls: { ok: true, errors: [], issuesRead: issues.length },
    blockedBy: { check, detail: "internal", fix: "retry_sync" },
    actions: [{ issueId: "0", issueKey: "ENG-1", state: "todo", nextState: "todo", action: "hold",
      label: "", dryRunLabel: "", reason: "", deferredByTickCap: !placementBlockedReason, placementBlockedReason,
      disarmAutoMerge: false, nextAttempts: createEmptyDeliveryLoopAttempts(), quotedUntrustedComments: [], blockedByKeys: [] }],
    cycleGroups: [], tickBudgetUsed: { implement: 0, fix: 0, reviewer: 0, preflight: 0, notifications: 0 },
  };
  const snapshot = { issues, config: cfg, projectKey: key, linearConnected: true, liveExecutionAvailable: true };
  checks.beginDelivery(cfg)({ snapshot, tick }, true);
  const rows = read().rows;
  expect(rows.filter(row => row.kind === "backlog" && row.state === "held").map(row => row.title)).toEqual(["ENG-1"]);
  expect(rows.some(row => row.title === "ENG-" + count)).toBe(true);
  expect(rows.some(row => row.partial)).toBe(false);
  expect(rows.find(row => row.title === "ENG-1")?.detail).toContain(check === "harness" ? "harness" : "workers");

  if (check === "harness") {
    // The first action determines the tick's summary, not the next issue's reason.
    issues[1]!.placementBlockedReason = "no_eligible_host_with_capacity";
    checks.beginDelivery(cfg)({ snapshot, tick }, true);
    expect(read().rows.find(row => row.title === "ENG-2")?.detail).toContain("workers");
  }

  // A project-wide hold remains visible even without a corresponding issue.
  checks.beginDelivery(cfg)({ snapshot: { ...snapshot, issues: [] },
    tick: { ...tick, actions: [], controls: { ...tick.controls, issuesRead: 0 } } }, true);
  expect(read().rows).toMatchObject([{ kind: "project", state: "held" }]);
});

function checkedBacklog(waits: number) {
  const fixture = setup();
  const { source, clock, checks, close } = fixture;
  onTestFinished(close);
  const config: FactoryDeliveryLoopConfig = { ...defaultFactoryDeliveryLoopConfig(key), mode: "live", enrolled: true };
  source.delivery = () => config;
  const issues = Array.from({ length: waits + 1 }, (_, i): FactoryDeliveryLoopIssueInput => ({
    id: String(i), key: "ENG-" + i, title: "Private", state: i === waits ? "input_required" : "todo",
    blockedBy: [], updatedAt: i, labels: [], attempts: createEmptyDeliveryLoopAttempts(), preflightStatus: "none",
  }));
  const snapshot: FactoryDeliveryLoopSnapshot = { issues, config, projectKey: key, linearConnected: true, liveExecutionAvailable: true };
  const tick: FactoryDeliveryLoopTickResult = {
    dryRun: false, evaluatedAt: clock.now(), controls: { ok: true, errors: [], issuesRead: issues.length },
    actions: [], cycleGroups: [], tickBudgetUsed: { implement: 0, fix: 0, reviewer: 0, preflight: 0, notifications: 0 },
  };
  checks.beginDelivery(config)({ snapshot, tick }, true);
  return fixture;
}

it("keeps fresh human requests when inventory is missing, paused or failed, but expires stale delivery", () => {
  const { read, checks, clock } = checkedBacklog(0);
  for (const state of ["unknown", "paused", "failed", "not_checking"] as const) {
    checks.begin(key, "inventory", 100)(state);
    expect(read().rows[0]).toMatchObject({ kind: "backlog", state: "needs_you" });
    expect(read().rows.find(row => row.kind === "project")?.partial).toBe(true);
  }
  clock.advance(3 * defaultFactoryDeliveryLoopConfig(key).tickIntervalMs);
  expect(read().rows.some(row => row.kind === "backlog")).toBe(false);
});

it("keeps human requests ahead of routine holds past the 16-item delivery limit", () => {
  const { checks, read } = checkedBacklog(16);
  checks.begin(key, "inventory", 100)("clear");
  const { rows } = read();
  expect(rows.filter(row => row.kind === "backlog")).toHaveLength(16);
  expect(rows[0]).toMatchObject({ kind: "backlog", state: "needs_you" });
  expect(rows.find(row => row.kind === "project")?.partial).toBe(true);
});

it("does not attribute an unassigned review to the previous builder", () => {
  const { read, source, close } = setup();
  onTestFinished(close);
  source.runs = () => [{ projectKey: key, status: "active", activeRole: "Reviewer",
    threads: { builder: "pwragent://thread/local?backend=codex" } } as FactoryRun];
  const row = read().rows.find(item => item.kind === "autopilot");
  expect(row?.state).toBe("unknown");
  expect(row?.thread).toBeUndefined();
});

it("a running thread only proves work on the matching turn", () => {
  const { read, source, close } = setup();
  onTestFinished(close);
  for (const active of [undefined, "other", "active"]) {
    source.activeTurnId = () => active;
    const row = read([], [run]).rows.find(item => item.kind === "workflow");
    expect(row?.state).toBe(active === "active" ? "working" : "unknown");
  }
});

it.each([200, 400, 800])("bounds projection for %i projects and notices while retaining newest actionable work", count => {
  const { index, read, source, close } = setup(inventory(count));
  onTestFinished(close);
  const last = index.directories.at(-1)!;
  const cards = Array.from({ length: count }, (_, i) => ({ ...notice, id: "card-" + i, updatedAt: i }));
  cards.push({ ...notice, threadId: last.key, sourceProject: { key: last.key, label: last.label, path: last.path! }, updatedAt: count });
  let labels = 0;
  let queries = 0;
  source.runs = () => { queries++; return []; };
  for (const dir of index.directories) {
    Object.defineProperty(dir, "label", { get() { labels++; return "Example"; } });
  }
  const { rows, total } = read(cards);
  expect(queries).toBe(32);
  expect(labels).toBeLessThanOrEqual(102);
  expect(rows.length).toBe(200);
  expect(rows[0]).toMatchObject({ kind: "notice", state: "needs_you", updatedAt: count });
  expect(rows[1]?.todoId).toBe("card-" + (count - 1));
  expect(rows.some(row => row.kind === "project" && row.partial)).toBe(true);
  expect(total).toBeGreaterThan(rows.length);
});

it("a duplicate below the notice cutoff still withholds the Inbox link", () => {
  const { read, close } = setup();
  onTestFinished(close);
  const cards = Array.from({ length: 100 }, (_, i) => ({ ...notice, id: "card-" + i, updatedAt: 100 - i }));
  cards.push({ ...notice, id: "card-0", updatedAt: 0 });
  const { rows } = read(cards);
  expect(rows[0]).toMatchObject({ kind: "notice", updatedAt: 100 });
  expect(rows[0]?.todoId).toBeUndefined();
  expect(rows[1]?.todoId).toBe("card-1");
});

it.each(["approvalRequestThreadKeys", "inputRequestThreadKeys", "userInputRequestThreadKeys", "openQuestionThreadKeys"] as const)(
  "owner signal %s outranks a matching live turn only for the exact thread", signal => {
    const { index, source, read, close } = setup();
    onTestFinished(close);
    source.activeTurnId = () => "active";
    index[signal] = new Set(["claude:local"]);
    const state = () => read([], [run]).rows.find(row => row.kind === "workflow")?.state;
    expect(state()).toBe("working");
    index[signal] = new Set(["codex:local"]);
    expect(state()).toBe("needs_you");
    index.threads = [{ ...thread, settledAt: 1 }];
    expect(state()).toBeUndefined();
  },
);

it("shows public work keys, distinguishing normal waiting from actual holds and unconfirmed execution", () => {
  const { source, checks, read, close, clock } = setup();
  onTestFinished(close);
  const config: FactoryDeliveryLoopConfig = { ...defaultFactoryDeliveryLoopConfig(key), mode: "live", enrolled: true };
  source.delivery = () => config;
  checks.begin(key, "inventory", 100)("clear");
  const issues = ["ENG-123", "#35", "TODO-ABCD1234", "CI-123", "private/token:42", "APP-42"].map(
    (name, i): FactoryDeliveryLoopIssueInput => ({
      id: "private" + i, key: name, title: "secret", state: i === 1 ? "pending_ci" : i === 3 ? "input_required" : "todo",
      blockedBy: i === 1 ? [{ id: "closed", key: "APP-1", state: "done" }] : [],
      dagBlocked: i === 2, dagBlockedReason: "private", updatedAt: i, labels: [],
      attempts: createEmptyDeliveryLoopAttempts(), preflightStatus: "none",
    }));
  const snapshot: FactoryDeliveryLoopSnapshot = { issues, config, projectKey: key, linearConnected: true, liveExecutionAvailable: true };
  const tick: FactoryDeliveryLoopTickResult = {
    dryRun: false, evaluatedAt: clock.now(), controls: { ok: true, errors: [], issuesRead: issues.length },
    actions: [], cycleGroups: [], tickBudgetUsed: { implement: 0, fix: 0, reviewer: 0, preflight: 0, notifications: 0 },
    dispatchedIssueIds: ["private5"],
  };
  checks.beginDelivery(config)({ snapshot, tick }, true);
  const rows = read().rows.filter(row => row.kind === "backlog");
  expect(JSON.stringify(rows)).not.toMatch(/private|secret|token/);
  expect(rows.map(row => [row.title, row.state])).toEqual([
    ["CI-123", "needs_you"], ["TODO-ABCD1234", "held"], ["APP-42", "unknown"],
    ["Backlog", "queued"], ["#35", "queued"], ["ENG-123", "queued"],
  ]);
  expect(rows.find(row => row.title === "#35")?.detail).toContain("CI");
});

it("separates delivery-only projects and inactive PR Late from independent quiet checks", () => {
  const { checks, source, read, index, close } = setup(inventory(2));
  onTestFinished(close);
  const other = index.directories[1]!.key;
  source.config = () => ({ tracking: { [key]: true, [other]: true }, projectPolicies: {
    [key]: { autopilotMode: "off" }, [other]: { autopilotMode: "observe" },
  }, workflowLibrary: { workflows: [], snippets: [], assignments: {
    [key]: { workflowId: "pr-late", automation: { mode: "observe", paused: true, models: {}, repairAuthority: "ask",
      mergeAuthority: "observe", excludedThreadRefs: [], spendUsd: 0 } },
  } } });
  source.delivery = id => id === key ? { ...defaultFactoryDeliveryLoopConfig(key), enrolled: true, mode: "live" } : undefined;
  checks.begin(key, "delivery", 100)("clear");
  checks.begin(other, "inventory", 100)("clear");
  expect(read().rows.map(row => row.state)).toEqual(["quiet", "quiet"]);
  source.runs = id => id === other ? Array.from({ length: 101 }, () => ({ projectKey: other, status: "completed", threads: {} } as FactoryRun)) : [];
  expect(read().rows.filter(row => row.kind === "project" && row.state === "quiet")).toHaveLength(1);
});

it("a live PR Late grant requires a fresh sweep and proof that the project has no possible work", () => {
  const { checks, source, read, index, clock, close } = setup();
  onTestFinished(close);
  source.config = () => ({ tracking: { [key]: true }, projectPolicies: { [key]: { autopilotMode: "semi_auto" } },
    workflowLibrary: { workflows: [], snippets: [], assignments: {
      [key]: { workflowId: "pr-late", automation: { mode: "live", paused: false, models: {}, repairAuthority: "ask",
        mergeAuthority: "observe", excludedThreadRefs: [], spendUsd: 0 } },
    } } });
  checks.begin(key, "inventory", 150_000)("clear");
  expect(read().rows[0]?.state).toBe("unknown");
  checks.beginLaunch()([]);
  expect(read().rows[0]?.state).toBe("unknown");
  index.threads = [];
  index.directories[0]!.threadKeys = [];
  expect(read().rows[0]?.state).toBe("quiet");
  index.threads = [{ ...thread, homeProject: { directoryKey: key } }];
  expect(read().rows[0]?.state).toBe("unknown");
  index.threads = [];
  const sweep = checks.beginLaunch();
  expect(read().rows[0]?.state).toBe("unknown");
  checks.invalidate("launch");
  sweep([]);
  expect(read().rows[0]?.state).toBe("unknown");
  checks.beginLaunch()([]);
  expect(read().rows[0]?.state).toBe("quiet");
  clock.advance(180_000);
  expect(read().rows[0]?.state).toBe("unknown");
});

const refused: FactoryWorkflowRun = { ...run, running: undefined, heldUntil: Date.UTC(2026, 11, 27), log: [
  { at: Date.UTC(2026, 11, 26, 0, 5), event: "note", stepId: "investigate", stepLabel: "Investigate",
    detail: "Needs $35.00; $25.00 left of $60.00 (PwrAgent’s default). Held until 00:00 UTC, "
      + "or set autopilot.daily_spend_usd in .pwragent/FACTORY.md, then resume." },
] };
const live = { mode: "live" as const, paused: false, excludedThreadRefs: [] as string[], repairAuthority: "ask" as const,
  mergeAuthority: "observe" as const, spendUsd: 500, turnMaxUsd: 35, models: {} };

/** The same hold as the phone board and the phone's Factory list show it, under an owner's live settings. */
function phoneHold(limitUsd: number, change: { automation?: Partial<typeof live>; thread?: Partial<typeof thread>; run?: Partial<FactoryWorkflowRun>; now?: number; runs?: number } = {}) {
  const now = change.now ?? Date.UTC(2026, 11, 26, 12);
  const index = inventory();
  index.threads = [{ ...thread, ...change.thread }];
  let reads = 0;
  const { source, close } = setup(index);
  const config = { tracking: { [key]: true }, workflowLibrary: { workflows: [], snippets: [], assignments: { [key]: {
    workflowId: "pr-late", attestedPlanDigest: "plan", automation: { ...live, ...change.automation } } } } };
  source.config = () => config;
  source.budget = () => {
    reads++;
    return { day: new Date(now).toISOString().slice(0, 10), spentUsd: 0, heldUsd: 35, usedUsd: 35, limitUsd,
      remainingUsd: Math.max(0, limitUsd - 35), limits: [{ source: "repository", usd: limitUsd }] };
  };
  try {
    const runs = Array.from({ length: change.runs ?? 1 }, () => ({ ...refused, ...change.run }));
    const board = factoryBoard(index, [], runs, now).rows.find(row => row.kind === "workflow")!;
    const boardReads = reads;
    const feed = factoryFeed(index, [], runs, () => false, String, now)[0]!;
    return { board, feed, boardReads };
  } finally { close(); }
}

it("tells the phone what the budget has now, not what it had when Factory refused", () => {
  const { board, feed } = phoneHold(500);
  const now = "Held until 00:00 UTC. The budget now has $465.00 left of $500.00 (repository policy), enough for the $35.00 this step needs. "
    + "Resume for this thread in Factory on this computer to have Factory check it again now.";
  expect(board).toMatchObject({ state: "held", until: refused.heldUntil, detail: now });
  expect(feed).toMatchObject({ state: "held", until: refused.heldUntil, detail: "Investigate · " + now });
  const short = phoneHold(40);
  expect(short.board).toMatchObject({ state: "held", detail: expect.stringContaining("$5.00 left of $40.00") });
  expect(short.board.detail).not.toContain("Resume for this thread");
  // The phone shows `until` as a retry, and a new day does not help a turn that exceeds the whole limit.
  for (const row of Object.values(phoneHold(20)).slice(0, 2)) {
    expect(row).toMatchObject({ state: "held", detail: expect.stringContaining("a new day does not help") });
    expect(row).not.toHaveProperty("until", expect.any(Number));
  }
});

it("offers the phone no retry for an excluded thread, and no hold for a merged branch or after 00:00 UTC", () => {
  const excluded = phoneHold(500, { automation: { excludedThreadRefs: [buildThreadUrl({ backend: "codex", threadId: "local" })] } });
  for (const row of [excluded.board, excluded.feed]) {
    expect(row.state).toBe("held");
    expect(row.until).toBeUndefined();
    expect(row.detail).toContain("This thread is excluded in Project setup, so resuming would not start it.");
  }
  const sha = "a".repeat(40);
  const landed = { gitBranch: "topic", gitWorkingState: { headCommit: sha }, prs: [{ provider: "github",
    org: "acme", repo: "orchard", number: 1, state: "merged", lifecycleState: "merged", headRefName: "topic", headSha: sha }] } as Partial<typeof thread>;
  const merged = phoneHold(500, { thread: landed });
  // A held review repair keeps `running`. After the merge nothing runs, and no quota or UX wait is left either.
  const repair = phoneHold(500, { thread: landed, run: { running: { ...run.running!, uxHold: "Waiting for the UX review" } } });
  const tomorrow = phoneHold(500, { now: refused.heldUntil! });
  for (const row of [merged.board, merged.feed, repair.board, repair.feed, tomorrow.board, tomorrow.feed]) {
    expect(row.state).toBe("recent");
    expect(row.until).toBeUndefined();
    expect(row.detail ?? "").not.toMatch(/budget|Held|Waiting/i);
  }
});

it("reads a project's cost once per board, however many branches its budget holds", () => {
  expect(phoneHold(500, { runs: 1 }).boardReads).toBe(1);
  expect(phoneHold(500, { runs: 100 }).boardReads).toBe(1);
});
