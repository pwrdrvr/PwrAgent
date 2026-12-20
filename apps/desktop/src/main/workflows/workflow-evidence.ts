import type { WorkflowActor, WorkflowPorts } from "@pwragent/owner-core/workflow-graph-engine";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadDependencyCondition } from "@pwragent/shared/contracts/thread-dependencies";
import { evaluateCondition, type DependencyThreadSnapshot } from "../app-server/thread-dependency-coordinator";
import type { FactoryContinuationWorktreeHead } from "../factory/factory-continuation-worktree-head";

export type WorkflowWait = Omit<Extract<Parameters<WorkflowPorts["gate"]>[0], { type: "wait" }>, "id" | "timeoutMs">;
export type WorkflowObservation = { state: "waiting" | "satisfied" | "failed"; pr?: PrSummary };

export async function observeWorkflowCondition(
  actor: WorkflowActor,
  node: WorkflowWait,
  read: (condition: ThreadDependencyCondition) => Promise<DependencyThreadSnapshot>,
  canonical: (url: string) => string,
  workspace: () => Promise<FactoryContinuationWorktreeHead | undefined>,
): Promise<WorkflowObservation> {
  if (node.when === "timer" || node.when === "event") throw new Error("Unexpected workflow wait");
  const condition: ThreadDependencyCondition = {
    backend: actor.backend, threadId: actor.threadId,
    when: node.when === "ci_failed" ? "ci_passed" : node.when,
    turnId: node.turnId, prUrl: node.prUrl, headSha: node.headSha,
  };
  const snapshot = await read(condition);
  const evidence = evaluateCondition(condition, snapshot, Date.now(),
    snapshot.turns.find((turn) => turn.id === condition.turnId), canonical);
  // evaluateCondition publishes the URL only after unique attachment selection.
  const pr = evidence.prUrl ? snapshot.prs.find((entry) => entry.pr.url === evidence.prUrl)?.pr : undefined;
  if (node.workspaceHead && evidence.state !== "waiting" && pr) {
    if ((node.headSha && node.headSha !== pr.headSha) || (node.baseRefName && node.baseRefName !== pr.baseRefName)) {
      return { state: "failed" };
    }
    const local = await workspace();
    if (!local?.headOid || local.dirty) return { state: "failed" };
    // A push can precede the forge event. Neither failure nor success at
    // the previous head is evidence about the checkout we just pushed.
    if (local.headOid !== pr.headSha) return { state: "waiting" };
  }
  if (node.when === "ci_failed") {
    if (evidence.reason === "CI failed") return { state: "satisfied", pr };
    if (evidence.state === "satisfied") return { state: "failed", pr };
  }
  return { state: evidence.state, pr };
}
