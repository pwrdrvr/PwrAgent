import fc from "fast-check";
import { expect, it, onTestFinished } from "vitest";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { FactoryWorkflowRun } from "@pwragent/shared/factory-workflow";
import type { FactoryRun } from "@pwragent/shared/factory-autopilot";
import { defaultFactoryDeliveryLoopConfig, type FactoryDeliveryLoopConfig } from "@pwragent/shared/factory-delivery-loop";
import { FactoryBoardChecks, installFactoryBoardSource, type FactoryBoardSource } from "../factory/factory-board-checks";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";
import { factoryBoard } from "../federation/connect-factory-board";
import { createSimulatedClock, dstRunCount } from "./helpers/dst-kit";

const key = "directory:/private/a";
const thread = { id: "local", source: "codex", title: "private", titleSource: "derived", linkedDirectories: [],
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
    delivery: () => undefined, runs: () => [],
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
    state: "held", detail: "Waiting for budget.", until: held.heldUntil, thread: { threadId: "local", backend: "codex" },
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
  expect(read().rows[0]).toMatchObject({ kind: "autopilot", state: "working", thread: { threadId: thread.id } });
  const pending = { ...run, running: { ...run.running!, turnId: "pending:local" } };
  expect(read([], [pending]).rows[0]).toMatchObject({ kind: "workflow", state: "held" });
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

it("requires complete tracker pages from an actual live delivery sweep", async () => {
  const { checks, read, source, clock, close } = setup();
  onTestFinished(close);
  const cfg: FactoryDeliveryLoopConfig = { ...defaultFactoryDeliveryLoopConfig(key), mode: "live", enrolled: true, enabledTrackers: ["local"] };
  source.delivery = () => cfg;
  source.config = () => ({ tracking: { [key]: true }, projectPolicies: { [key]: { autopilotMode: "off" } } });
  let complete = false;
  const runtime = createFactoryDeliveryLoopRuntime({
    store: {
      readConfig: () => cfg, listEnrolledConfigs: () => [cfg], listIssues: () => [],
      saveIssuesBatch: () => 0, saveConfig: () => false, updateConfig: () => { throw new Error("unexpected write"); },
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
  expect(await runtime.runScheduledSweep()).toBe(1);
  expect(read().rows[0]?.state).toBe("unknown");
  clock.advance(cfg.tickIntervalMs);
  complete = true;
  expect(await runtime.runScheduledSweep()).toBe(1);
  expect(read().rows[0]).toMatchObject({ state: "quiet", checkedAgoMs: 0 });
});
