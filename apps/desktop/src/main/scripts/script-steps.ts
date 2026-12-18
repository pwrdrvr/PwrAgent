import { createHash, randomUUID } from "node:crypto";
import { permitsScriptTool, type ScriptCaller } from "@pwragent/owner-core/script-runtime";
import { parseOpenAIDecisionInputSchema, validateOpenAIDecisionInput } from "@pwragent/shared/openai-decisions";
import type { ScriptCapabilities, ScriptData, ScriptManifest, ScriptRunRecord, ScriptStepReceipt, ScriptSteps } from "@pwragent/shared/scripts";
import { checkWorkflowTool } from "@pwragent/shared/workflow-graph";
import type { ScriptJournal } from "../workflows/workflow-script-journal";
import type { GuestOperation, ScriptOperation } from "./script-bridge";
import { callError } from "./script-dispatch";
import { StepError } from "./script-step-error";

type Dispatch = (op: ScriptOperation, args: unknown) => unknown;

const kinds = {
  rawLlm: true, decision: true, agentTask: true, swarmScript: true, status: true, cancel: true,
} satisfies Record<keyof ScriptSteps, true>;

function isKind(kind: unknown): kind is keyof ScriptSteps {
  return typeof kind === "string" && Object.hasOwn(kinds, kind);
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new StepError("VALIDATION_ERROR");
}

function object(value: unknown): ScriptData {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as ScriptData;
}

export function taskOperation(name: unknown) {
  return name === "workflow_task_start" || name === "workflow_task_get" || name === "workflow_task_cancel";
}

export function checkWorkflowCapabilities(manifest: ScriptManifest, journaled: boolean, bounded: boolean) {
  const { agentPrompt, decisions, tools } = manifest.capabilities;
  for (const name of tools ?? []) {
    // Service actions commit through their own migration and object session.
    // They never receive the enclosing graph's labeled task journal.
    if (!manifest.services && journaled && taskOperation(name) && (name !== "workflow_task_start" || bounded)) continue;
    checkWorkflowTool(name);
  }
  if ((agentPrompt || decisions) && !bounded) throw new Error("Workflow scripts must be deterministic");
}

// Use the same bounded schema subset as script inputs. Treat model output as
// untrusted, even when the provider advertises structured answers.
function outputFormat(schema: unknown) {
  const validation = schema === undefined ? undefined : parseOpenAIDecisionInputSchema(schema);
  const parsed = validation?.ok ? validation : undefined;
  check(!validation || parsed);
  return {
    request(text: unknown) {
      check(typeof text === "string" && text.trim());
      return parsed ? text + "\nReturn only JSON matching this schema.\n" + JSON.stringify(parsed.value) : text;
    },
    read(value: unknown) {
      if (!parsed) return value;
      try {
        const data = typeof value === "string" ? JSON.parse(value) : value;
        if (validateOpenAIDecisionInput(parsed.value, data).ok) return data;
      } catch { /* Never send provider payloads in errors. */ }
      throw new StepError("INVALID_OUTPUT");
    },
  };
}

async function rawLlm({ schema, ...spec }: ScriptData, dispatch: Dispatch) {
  const format = outputFormat(schema);
  return format.read(await dispatch("agent.prompt", { ...spec, prompt: format.request(spec.prompt) }));
}

function taskRequest(config: ScriptData, id: string, remainingMs: number) {
  const { outputSchema, failOnTaskFailure = true, waitForCompletion = true, timeoutMs = remainingMs, ...task } = config;
  check(typeof waitForCompletion === "boolean" && typeof failOnTaskFailure === "boolean"
    && typeof timeoutMs === "number" && Number.isSafeInteger(timeoutMs) && timeoutMs > 0
    && Object.keys(task).every(key => ["task", "title", "workspaceMode", "backend", "model", "selector",
      "role", "reasoningEffort", "serviceTier", "selection"].includes(key))
    && (task.workspaceMode === undefined || task.workspaceMode === "none"));
  const format = outputFormat(outputSchema);
  const duration = Math.min(timeoutMs, waitForCompletion ? remainingMs : 604_800_000);
  const args = { ...task, task: format.request(task.task), stepId: "s-" + id, timeoutMs: duration, waitForCompletion };
  return {
    args,
    read(answer: ScriptData) {
      if (answer.status === "unknown" || answer.status === "dispatching") throw new StepError("STEP_UNCERTAIN");
      check(typeof answer.taskId === "string");
      if (!waitForCompletion || answer.status === "redirected_to_todo") return answer;
      if (answer.status !== "completed") {
        if (!failOnTaskFailure) return answer;
        throw new StepError(answer.status === "timeout" ? "TASK_TIMEOUT" : "TASK_FAILED");
      }
      return format.read(object(answer.output).text);
    },
  };
}

export function scriptSteps(
  capabilities: ScriptCapabilities, caller: ScriptCaller, record: ScriptRunRecord, signal: AbortSignal,
  deadline: number, dispatch: Dispatch, clean: (value: unknown) => unknown, journal?: ScriptJournal,
) {
  journal?.restore(record);
  const labels = new Set<string>();
  let reserved = false;
  const remaining = () => Math.max(1, Math.floor(deadline - performance.now()));

  async function agentTask(config: ScriptData, id: string, reattach: boolean) {
    if (!permitsScriptTool("workflow_task_start", capabilities.tools, caller.toolAllowlist)) {
      throw new StepError("CAPABILITY_DENIED");
    }
    const task = taskRequest(config, id, remaining());
    record.toolCallCount++;
    const start = () => caller.tool("workflow_task_start", task.args, signal);
    const answer = object(await (journal ? journal.task(id, reattach, start) : start()));
    signal.throwIfAborted();
    return task.read(answer);
  }

  async function execute(kind: string, config: ScriptData, id: string, reattach: boolean) {
    switch (kind) {
      case "agentTask": return agentTask(config, id, reattach);
      case "rawLlm": return rawLlm(config, dispatch);
      case "decision": return dispatch("decisions.classify", config);
      case "swarmScript": return dispatch("scripts.run", config);
      case "status":
      case "cancel": {
        check(typeof config.taskId === "string" && config.taskId);
        return dispatch("tools.call", {
          name: kind === "status" ? "workflow_task_get" : "workflow_task_cancel", args: { taskId: config.taskId },
        });
      }
      default: throw new StepError("VALIDATION_ERROR");
    }
  }

  return async (op: GuestOperation, payload: unknown) => {
    signal.throwIfAborted();
    if (op !== "step.call") {
      if (caller.workflow && op === "tools.call" && taskOperation(object(payload).name)) {
        throw new StepError("CAPABILITY_DENIED");
      }
      if (op !== "kv.digest") journal?.legacy();
      if (caller.workflow && ["agent.prompt", "decisions.invoke", "decisions.invokeBatch", "decisions.classify"].includes(op)) {
        if (reserved) throw new StepError("CAPABILITY_DENIED");
        const response = dispatch(op, payload);
        reserved = true;
        return response;
      }
      return dispatch(op, payload);
    }
    const { kind, label, config } = object(payload);
    check(isKind(kind) && typeof label === "string" && label.trim() === label
      && label.length && label.length <= 128 && !/[\p{Cc}]/u.test(label));
    const spec = object(config);
    if (labels.has(label)) throw new StepError("STEP_CONFLICT");
    labels.add(label);
    const paid = kind === "agentTask" || kind === "rawLlm" || kind === "decision";
    if (paid && caller.workflow) {
      if (reserved) throw new StepError("CAPABILITY_DENIED");
      reserved = true;
    }
    // Claim synchronously, before any selection, dispatch or Promise.all sibling.
    const step: ScriptStepReceipt = {
      kind, labelDigest: createHash("sha256").update(label).digest("hex"), outcome: "unconfirmed",
    };
    (record.steps ??= []).push(step);
    const claim = journal?.claim(label, kind, config, paid, step);
    if (claim?.replay) return claim.value;
    let value: unknown;
    let tools = 0;
    try {
      // The dispatcher accounts tool attempts synchronously. Snapshot the
      // delta before yielding so a sibling can never charge this label.
      const before = record.toolCallCount;
      const pending = execute(kind, spec, claim?.id ?? randomUUID(), !!claim?.reattach);
      tools = record.toolCallCount - before;
      value = clean(await pending);
    } catch (error) {
      signal.throwIfAborted();
      const code = error instanceof StepError ? error.code : callError(error);
      if (code === "UNKNOWN_OPERATION") throw error;
      claim?.finish({ ok: false, code }, tools);
      step.outcome = "failed";
      throw new StepError(code);
    }
    signal.throwIfAborted();
    // A storage failure after dispatch is not a recorded effect failure.
    claim?.finish({ ok: true, value }, tools);
    step.outcome = "completed";
    return value;
  };
}
