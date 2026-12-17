import { factoryPrompt } from "@pwragent/shared/factory-prompts";
import { renderPromptTemplate } from "@pwragent/shared/prompt-template";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { WorkflowEngine, WorkflowStore } from "@pwragent/owner-core/workflow-graph-engine";
import { DEFAULT_MERGE_CONFLICT_WORKFLOW } from "@pwragent/shared/contracts/settings";
import { validateWorkflowGraph } from "@pwragent/shared/workflow-graph";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { conflictGraph } from "../workflows/merge-conflict-graph";
import { resolveConflict, classifyConflict, type ConflictPorts } from "../workflows/merge-conflict-runner";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const actor = { backend: "codex" as const, threadId: "author", turnId: "workflow" };
const input = {
  ...actor, cwd: "/owner", branch: "topic", headSha: "a".repeat(40), baseSha: "b".repeat(40),
  baseRefName: "main", prKey: "github.com/example/repo#9", prNumber: 9, canAdmit: async () => true, isIdle: () => true,
};
const conflict = { files: ["a.ts"], lines: 80, hunks: 1, excerpt: "ours vs theirs" };
function fixture(clean = false) {
  const settings = structuredClone(DEFAULT_MERGE_CONFLICT_WORKFLOW);
  settings.enabled = true;
  const data: unknown[] = [];
  const memory: WorkflowStore = {
    get: () => validateWorkflowGraph(conflictGraph), write: value => String(data.push(value) - 1),
    read: key => data[Number(key)], save: vi.fn(), admitTurn: vi.fn(),
  };
  const tree = {
    cwd: "/tmp/isolated", telemetry: clean ? null : conflict,
    continueRebase: vi.fn(async (): Promise<typeof conflict | null> => null),
    inspect: vi.fn(async () => "range diff"),
    push: vi.fn(async () => ({ newHeadSha: "c".repeat(40), localWorktreeSynced: false })),
  };
  const calls: string[] = [];
  const verdicts = [{ correct: "yes", verification: "skip_mechanical" }];
  const notice = vi.fn();
  const ports: ConflictPorts = {
    model: async tier => ({ backend: "codex", model: tier }),
    render: async (name, vars) => renderPromptTemplate(factoryPrompt(name)!, vars),
    ready: async () => false,
    turn: async ({ model }, role, _prompt, _signal, accepted) => {
      calls.push(model + "/" + role);
      accepted({ ...actor, threadId: "child", turnId: String(calls.length) });
      return JSON.stringify(role === "judge" ? verdicts.shift() : { passed: true });
    },
    invoke: async () => { throw new Error("No Decision Model"); },
    notice,
  };
  const incident = { ...input };
  const active = new Map<string, WorkflowEngine>();
  const run = (store = memory) => resolveConflict(store, actor, incident, tree, settings, ports, active);
  return { active, settings, incident, tree, calls, verdicts, notice, ports, run };
}

it("uses every inclusive threshold and never routes sensitive files as mechanical", () => {
  const limits = DEFAULT_MERGE_CONFLICT_WORKFLOW.thresholds;
  for (const count of [1, 3, 4]) {
    for (const lines of [79, 80, 81]) {
      const files = Array.from({ length: count }, (_, i) => i + ".ts");
      expect(classifyConflict({ ...conflict, files, lines }, limits)).toBe(count <= 3 && lines <= 80 ? "low" : "high");
    }
  }
  expect(classifyConflict({ ...conflict, files: ["src/auth/key.ts"] }, limits)).toBe("high");
});

it.each(["auto", "always", "never"] as const)("enforces %s with fresh inspection after checks", async policy => {
  const f = fixture();
  f.settings.verificationPolicy = policy;
  f.verdicts.unshift({ correct: "yes", verification: "run_checks" });
  await f.run();
  expect(f.calls[0]).toBe("lowRisk/low-risk-resolver");
  expect(f.calls.includes("testRunner/verify")).toBe(policy !== "never");
  expect(f.tree.inspect).toHaveBeenCalledTimes(policy === "never" ? 1 : 2);
  expect(f.notice).toHaveBeenCalledOnce();
});

it("routes the classifier and judge through configured decisions", async () => {
  const f = fixture();
  f.ports.ready = async () => true;
  const invoke = vi.fn(async () => ({ answers: ["yes", "skip_mechanical"].map(choice => ({ choice })) }));
  invoke.mockResolvedValueOnce({ answers: ["high", "semantic", "tests"].map(choice => ({ choice })) });
  f.ports.invoke = invoke;
  await f.run();
  expect(f.calls).toEqual(["highRisk/high-risk-resolver"]);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it.each(["auto", "never"] as const)("never pushes an uncertain result under %s", async policy => {
  const f = fixture();
  f.settings.verificationPolicy = policy;
  f.verdicts.splice(0, 1, ...Array(3).fill({ correct: "uncertain", verification: "skip_mechanical" }));
  await expect(f.run()).rejects.toThrow(/maxFixIterations/);
  expect(f.calls.filter(c => c.endsWith("/verify"))).toHaveLength(2);
  expect(f.tree.push).not.toHaveBeenCalled();
  expect(f.notice).not.toHaveBeenCalled();
});

it("refuses the next model turn before exceeding the admission budget", async () => {
  const f = fixture();
  f.settings.thresholds.maxCostUsd = 0.15;
  await expect(f.run()).rejects.toThrow(/maxCostUsd/);
  expect(f.calls).toEqual(["lowRisk/low-risk-resolver"]);
  expect(f.tree.push).not.toHaveBeenCalled();
});

it("records zero spend for clean rebases and one substitution after a verified resolution", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("conflict-writes-");
  const db = StateDb.open(dbPath);
  try {
    const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), [conflictGraph]);
    const fast = fixture(true);
    const clean = await measureSqliteWrites(() => fast.run(store));
    expect(fast.calls).toEqual([]);
    expect(fast.notice).toHaveBeenCalledOnce();
    expect(store.runs(actor).runs[0]).toMatchObject({ micros: 0, exit: "resolved", completion: expect.stringContaining("clean rebase") });
    expectSqliteWriteBudget({ scenario: "merge-conflict-fast", note: "Conflict-free rebase through silent push", writes: clean.writes });
    const loop = fixture();
    loop.settings.verificationPolicy = "always";
    loop.verdicts.push({ correct: "yes", verification: "run_checks" });
    const verified = await measureSqliteWrites(() => loop.run(store));
    const latest = store.runs(actor).runs.find(run => run.completion?.includes("low risk"));
    expect(latest).toBeDefined();
    const history = store.runs(actor, latest!.id);
    expect(history.steps?.find(step => step.node === "resolve")?.accounting?.[0]?.requested).toMatchObject({
      template: "merge-resolve", selector: "merge-low", renderedSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(loop.calls).toEqual(["lowRisk/low-risk-resolver", "lowRisk/judge", "testRunner/verify", "lowRisk/judge"]);
    expectSqliteWriteBudget({ scenario: "merge-conflict-verify", note: "Resolution, two judges, one check and silent push", writes: verified.writes });
    expect(db.raw.prepare("SELECT SUM(units) AS units FROM automation_savings").get()).toEqual({ units: 2 });
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("refuses a real graph push after the owner loses admission during judging", async () => {
  const f = fixture();
  const turn = f.ports.turn;
  f.ports.turn = async (...args) => {
    const result = await turn(...args);
    if (args[1] === "judge") f.incident.canAdmit = async () => false;
    return result;
  };
  await expect(f.run()).rejects.toThrow(/push.*admission/);
  expect(f.tree.push).not.toHaveBeenCalled();
  expect(f.notice).not.toHaveBeenCalled();
});

it("reclassifies a protected path on the second stop before assigning the next resolver", async () => {
  const f = fixture();
  f.tree.continueRebase.mockResolvedValueOnce({ ...conflict, files: ["src/auth/key.ts"] });
  await f.run();
  expect(f.calls).toEqual(["lowRisk/low-risk-resolver", "highRisk/high-risk-resolver", "lowRisk/judge"]);
  expect(f.tree.continueRebase).toHaveBeenCalledTimes(2);
});

it("accounts for priced decisions including a response that exceeded the cap", async () => {
  const { dbPath, tempDir } = createTempStateDb("conflict-decisions-");
  const db = StateDb.open(dbPath);
  try {
    const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), [conflictGraph]);
    const f = fixture();
    f.settings.thresholds.maxCostUsd = 0.11;
    f.ports.ready = async () => true;
    f.ports.invoke = async () => ({
      answers: (f.calls.length ? ["yes", "run_checks"] : ["low", "mechanical", "tests"]).map(choice => ({ choice })),
      usage: { estimatedCostUsd: f.calls.length ? 0.03 : 0.002, inputTokens: 11, outputTokens: 3 },
    });
    await expect(f.run(store)).rejects.toThrow(/maxCostUsd/);
    expect(store.runs(actor).runs[0]?.micros).toBe(132000);
    expect(db.raw.prepare("SELECT measured, estimated, tokens FROM automation_savings WHERE tokens > 0 ORDER BY measured").all())
      .toEqual([{ measured: 2000, estimated: 0, tokens: 14 }, { measured: 30000, estimated: 0, tokens: 14 }]);
    expect(f.tree.push).not.toHaveBeenCalled();
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("returns cancellation distinctly from repair failure", async () => {
  const f = fixture();
  f.ports.turn = async () => {
    for (const engine of f.active.values()) engine.cancel();
    throw new Error("aborted");
  };
  await expect(f.run()).resolves.toBeNull();
  expect(f.tree.push).not.toHaveBeenCalled();
  expect(f.notice).not.toHaveBeenCalled();
});

it("retains verified success if the next-turn journal cannot be written", async () => {
  const f = fixture(true);
  f.notice.mockImplementation(() => { throw new Error("disk full"); });
  await expect(f.run()).resolves.toContain("PR #9 rebased");
  expect(f.tree.push).toHaveBeenCalledOnce();
  expect(f.notice).toHaveBeenCalledOnce();
});
