import { createHash, randomUUID } from "node:crypto";
import { canonicalJson } from "@pwragent/shared/openai-decisions";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { ScriptData } from "@pwragent/shared/scripts";
import type { WorkflowAccounting, WorkflowActor } from "@pwragent/owner-core/workflow-graph-engine";
import type { WorkflowEntry, WorkflowGraphStore } from "../storage/desktop-workflow-graph-storage";
import type { ScriptError } from "../scripts/script-bridge";
import { StepError } from "../scripts/script-step-error";

type Outcome = { ok: true; value: unknown } | { ok: false; code: ScriptError };

function digest(value: unknown) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

// The enclosing action owns the pinned guest and its one paid slot. Each
// label uses the same transactional claim and private file lifecycle as a
// graph item. No script-controlled strings become paths or metadata keys.
export function workflowScriptJournal(
  store: Pick<WorkflowGraphStore, "claimTask" | "transitionTask" | "write" | "read" | "discardTaskResult">,
  parent: WorkflowEntry, receipt: WorkflowAccounting, evidence: WorkflowEntry["evidence"], signal: AbortSignal,
  accepted: (turn: WorkflowActor) => void,
  observe: (id: string, listener: (turn: WorkflowActor, taskId: string) => void) => () => void,
  resume: (id: string) => Promise<ScriptData>,
) {
  const recovering = !!parent.script;
  const { actor, runId, stepId, version, iteration, itemIndex, seq, deadline } = parent;
  let mixed = false;
  let invocation: string | undefined;
  let entered = false;
  let unsafe = false;

  function uncertain(): never {
    unsafe = true;
    throw new StepError("STEP_UNCERTAIN");
  }

  function persist(script: WorkflowEntry["script"]) {
    signal.throwIfAborted();
    const status = script ? "running" : "dispatching";
    const next = store.transitionTask(parent, status, { script, receipt, evidence });
    if (next.status !== status || next.script?.invocation !== script?.invocation) {
      throw new StepError("STEP_UNCERTAIN");
    }
    Object.assign(parent, next);
  }

  function admit(turn: WorkflowActor, taskId: string) {
    if (receipt.turn) {
      if (receipt.taskId !== taskId) throw new StepError("STEP_CONFLICT");
      return;
    }
    Object.assign(receipt, { taskId, taskStatus: "running", estimatedMicros: 100_000 });
    accepted(turn);
  }

  return {
    runId: parent.taskId,
    recovering,
    bind(revision: string, project: string, input: unknown) {
      invocation = digest([runId, stepId, version, seq, iteration, itemIndex, revision, project, input]);
      if (parent.script && parent.script.invocation !== invocation) throw new StepError("STEP_CONFLICT");
    },
    // A legacy script may still mix ordinary tools and labels. Clear the
    // recovery proof *before* any unjournaled call. Never replay that call.
    legacy() {
      if (recovering || unsafe) uncertain();
      if (parent.script) persist(undefined);
      mixed = true;
    },
    async task(id: string, reattach: boolean, start: () => Promise<unknown>) {
      const release = observe(id, admit);
      let answer: ScriptData;
      try {
        answer = (reattach ? await resume(id) : await start()) as ScriptData;
      } finally {
        release();
      }
      signal.throwIfAborted();
      if (!answer?.turn) return answer;
      const { taskId, turn } = answer;
      const { backend, threadId, turnId } = turn as ScriptData;
      if (typeof taskId !== "string" || typeof backend !== "string" || !isAppServerBackendKind(backend)
        || typeof threadId !== "string" || typeof turnId !== "string") throw new StepError("STEP_UNCERTAIN");
      admit({ backend, threadId, turnId }, taskId);
      Object.assign(receipt, { taskStatus: answer.status });
      return answer;
    },
    admitted() {
      if (parent.script) persist(parent.script);
    },
    verify() {
      if (unsafe || (recovering && !entered)) throw new StepError("STEP_UNCERTAIN");
    },
    claim(label: string, kind: string, config: unknown, paid: boolean) {
      signal.throwIfAborted();
      if (!invocation || unsafe) uncertain();
      const fingerprint = digest([kind, label, config]);
      if (paid && parent.script?.paid && parent.script.paid !== fingerprint) throw new StepError("STEP_CONFLICT");
      if (!mixed && (!parent.script || (paid && !parent.script.paid))) {
        persist({ invocation, ...(paid ? { paid: fingerprint } : {}) });
      }
      entered = true;
      const request: WorkflowEntry = {
        actor, runId, version, seq, iteration, itemIndex, deadline,
        ...(kind === "agentTask" ? { scriptTask: true } : {}),
        stepId: "script:" + digest([invocation, label]), fingerprint,
        kind: "action", status: "dispatching", detached: false, taskId: randomUUID(),
      };
      const entry = store.claimTask(request);
      if (entry.fingerprint !== fingerprint) throw new StepError("STEP_CONFLICT");
      const reattach = entry !== request && recovering && entry.scriptTask === true && entry.status === "dispatching";
      if (entry !== request && !reattach) {
        if (!entry.result || (entry.status !== "completed" && entry.status !== "failed")) {
          uncertain();
        }
        let outcome: Outcome;
        try {
          outcome = store.read(entry.result) as Outcome;
        } catch {
          return uncertain();
        }
        if (outcome?.ok !== (entry.status === "completed")) uncertain();
        if (!outcome.ok) throw new StepError(outcome.code);
        return { replay: true as const, value: outcome.value };
      }
      return {
        replay: false as const,
        id: entry.taskId, reattach,
        finish(outcome: Outcome) {
          signal.throwIfAborted();
          try {
            const result = store.write(outcome);
            const next = store.transitionTask(entry, outcome.ok ? "completed" : "failed", { result });
            if (next.result === result) return;
            store.discardTaskResult(result);
          } catch {
            // An ambiguous commit may own the file. Never unlink or retry it.
          }
          uncertain();
        },
      };
    },
  };
}

export type ScriptJournal = ReturnType<typeof workflowScriptJournal>;
