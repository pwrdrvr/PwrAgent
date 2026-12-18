import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { WorkflowEngine, WorkflowStore } from "@pwragent/owner-core/workflow-graph-engine";
import { DEFAULT_MERGE_CONFLICT_WORKFLOW } from "@pwragent/shared/contracts/settings";
import { validateWorkflowGraph, type WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { conflictGraph } from "../workflows/merge-conflict-graph";
import { resolveConflict } from "../workflows/merge-conflict-runner";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

// Replace only the worker boundary. The companion SQLite test runs QuickJS.
// Force both policy outcomes even on the same judge answer.
const evaluate = vi.hoisted(() => vi.fn());
vi.mock("../scripts/script-runner", () => ({ runScript: evaluate }));

const stages = ["preflight", "classify", "resolve", "inspect", "judge", "policy", "push"];
function directGraph(omit: string) {
  const graph: WorkflowGraph = structuredClone(conflictGraph);
  graph.nodes = graph.nodes.filter(node => stages.includes(node.id) && node.id !== omit);
  if (omit === "judge") {
    const policy = graph.nodes.find(node => node.id === "policy");
    if (policy?.type === "script") policy.args = { decision: { correct: "yes" } };
  }
  graph.edges = graph.nodes.map(({ id }, i) => ({
    from: id, port: "ok", ...(graph.nodes[i + 1] ? { to: graph.nodes[i + 1]!.id } : { exit: "complete" }),
  }));
  return validateWorkflowGraph(graph);
}

it("only publishes a complete, approved path while the owner still admits it", async () => {
  const clock = createSimulatedClock();
  try {
    await fc.assert(fc.asyncProperty(
      fc.scheduler(), fc.oneof(fc.constant(""), fc.constantFrom(...stages)), fc.boolean(),
      fc.constantFrom("none", "judge", "policy", "remote probe", "final admission", "git push"), fc.boolean(),
      async (scheduler, omit, approved, interruptAt, cancel) => {
        const graph = directGraph(omit);
        const data: unknown[] = [];
        const active = new Map<string, WorkflowEngine>();
        const store: WorkflowStore = {
          get: () => graph, write: value => String(data.push(value) - 1), read: key => data[Number(key)],
          save: () => {}, admitTurn: () => {},
        };
        let owner = true;
        let interruption: Promise<void> | undefined;
        let withdrewBeforePush = false;
        let cancelled = false;
        let probed = false;
        let finalAdmissions = 0;
        let issued = false;
        const effects: string[] = [];
        const schedule = async <T>(label: string, value: T) => {
          if (label === interruptAt && !interruption) {
            interruption = scheduler.schedule(Promise.resolve(), cancel ? "cancel" : "revoke").then(() => {
              withdrewBeforePush = !issued;
              if (cancel) {
                cancelled = true;
                for (const engine of active.values()) engine.cancel();
              } else {
                owner = false;
              }
            });
          }
          const result = await scheduler.schedule(Promise.resolve(value), label);
          clock.advance(1);
          return result;
        };
        evaluate.mockImplementation(() => schedule("policy", { status: "succeeded", result: { approved } }));
        const actor = { backend: "codex" as const, threadId: "agent", turnId: "run" };
        const input = {
          ...actor, threadId: "owner", cwd: "/project", prKey: "example#1", prNumber: 1, branch: "topic",
          headSha: "a".repeat(40), baseSha: "b".repeat(40), baseRefName: "main", isIdle: () => true,
          canAdmit: async () => {
            if (probed) finalAdmissions++;
            await schedule(probed ? "final admission" : "stage admission", null);
            return owner;
          },
        };
        const task = resolveConflict(store, actor, input, {
          cwd: "/temporary", telemetry: { files: ["src.ts"], lines: 1, hunks: 1, excerpt: "conflict" },
          continueRebase: () => schedule("continue", null),
          inspect: () => schedule("inspect", "range"),
          push: async ({ signal, canAdmit, onPublishing }) => {
            await schedule("remote probe", null);
            probed = true;
            signal.throwIfAborted();
            if (!await canAdmit()) throw new Error("admission lost");
            signal.throwIfAborted();
            onPublishing?.();
            issued = true;
            effects.push(owner && !cancelled ? "push" : "stale");
            return schedule("git push", { newHeadSha: "c".repeat(40), localWorktreeSynced: false });
          },
        }, { ...DEFAULT_MERGE_CONFLICT_WORKFLOW, enabled: true }, {
          ready: () => schedule("ready", false),
          model: tier => schedule("model", { backend: "codex" as const, model: tier }),
          render: name => schedule("render", name),
          turn: (_model, role) => schedule(role, JSON.stringify({ correct: "yes", verification: "skip_mechanical" })),
          invoke: async () => { throw new Error("unexpected decision"); },
          notice: () => { effects.push("notice"); },
        }, active);
        let done = false;
        const outcome = task.then(Boolean, () => false).finally(() => { done = true; });
        await drainSchedulerUntil(scheduler, () => done && scheduler.count() === 0);
        await interruption;
        expect(active.size).toBe(0);
        expect(effects).not.toContain("stale");
        // Admission loss blocks new publication but cannot retract an issued push.
        const permitted = !omit && approved && !withdrewBeforePush;
        if (permitted) expect(finalAdmissions).toBe(1);
        expect(effects).toEqual(permitted ? ["push", "notice"] : []);
        expect(await outcome).toBe(permitted);
      },
    ), { numRuns: dstRunCount(15) });
  } finally {
    clock.restore();
  }
});
