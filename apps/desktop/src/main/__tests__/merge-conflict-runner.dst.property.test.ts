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
      fc.scheduler(), fc.constantFrom("", "", "", ...stages), fc.boolean(),
      fc.constantFrom("none", "judge", "policy", "publication"),
      async (scheduler, omit, approved, revokeAt) => {
        const graph = directGraph(omit);
        const data: unknown[] = [];
        const active = new Map<string, WorkflowEngine>();
        const store: WorkflowStore = {
          get: () => graph, write: value => String(data.push(value) - 1), read: key => data[Number(key)],
          save: () => {}, admitTurn: () => {},
        };
        let owner = true;
        let revoked: Promise<void> | undefined;
        let policyFinished = false;
        let authorized = false;
        const effects: string[] = [];
        const schedule = async <T>(label: string, value: T) => {
          if (label === revokeAt && !revoked) {
            revoked = scheduler.schedule(Promise.resolve(), "revoke").then(() => { owner = false; });
          }
          const result = await scheduler.schedule(Promise.resolve(value), label);
          clock.advance(1);
          return result;
        };
        evaluate.mockImplementation(async () => {
          const result = await schedule("policy", { status: "succeeded", result: { approved } });
          policyFinished = true;
          return result;
        });
        const actor = { backend: "codex" as const, threadId: "agent", turnId: "run" };
        const input = {
          ...actor, threadId: "owner", cwd: "/project", prKey: "example#1", prNumber: 1, branch: "topic",
          headSha: "a".repeat(40), baseSha: "b".repeat(40), baseRefName: "main", isIdle: () => true,
          canAdmit: async () => {
            await schedule(policyFinished ? "publication" : "admission", null);
            if (policyFinished) authorized = owner;
            return owner;
          },
        };
        const task = resolveConflict(store, actor, input, {
          cwd: "/temporary", telemetry: { files: ["src.ts"], lines: 1, hunks: 1, excerpt: "conflict" },
          continueRebase: () => schedule("continue", null),
          inspect: () => schedule("inspect", "range"),
          push: () => {
            effects.push(owner ? "push" : "stale");
            return schedule("remote", { newHeadSha: "c".repeat(40), localWorktreeSynced: false });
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
        await revoked;
        expect(active.size).toBe(0);
        expect(effects).not.toContain("stale");
        // A revocation can land on either side of the final admission.
        const permitted = !omit && approved && (revokeAt === "none" || authorized);
        expect(effects).toEqual(permitted ? ["push", "notice"] : []);
        expect(await outcome).toBe(permitted);
      },
    ), { numRuns: dstRunCount(15) });
  } finally {
    clock.restore();
  }
});
