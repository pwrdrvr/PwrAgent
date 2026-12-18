import { checkPromptData, promptReceipt, PromptSkipped } from "../saved-prompts/prompt-template-service";
import type { PromptReceipt } from "@pwragent/shared/prompt-template";
import { decisionSpend } from "@pwragent/owner-core/automation-savings-ledger";
import { scriptObject } from "@pwragent/owner-core/script-registry";
import {
  decisionArgs, permitsScriptTool, scriptPrompt, type ScriptCaller, type ScriptCursor,
} from "@pwragent/owner-core/script-runtime";
import type { ScriptCapabilities, ScriptData, ScriptRunRecord } from "@pwragent/shared/scripts";
import type { ScriptError, ScriptOperation } from "./script-bridge";

export function reservedTool(name: string) {
  return name === "call" || name === "then" || name === "prototype" || name === "constructor"
    || Object.hasOwn(Object.prototype, name);
}

function denied(): never {
  throw Object.assign(new Error("Script capability denied"), { code: "CAPABILITY_DENIED" });
}

function validate<T>(decode: () => T): T {
  try {
    return decode();
  } catch {
    throw Object.assign(new Error("Invalid script arguments"), { code: "VALIDATION_ERROR" });
  }
}

export function callError(error: unknown): ScriptError | "UNKNOWN_OPERATION" {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  switch (code) {
    case "UNKNOWN_OPERATION": case "CAPABILITY_DENIED": case "VALIDATION_ERROR": return code;
  }
  if (error instanceof Error && error.message === "Script exceeds caller access") {
    return "CAPABILITY_DENIED";
  }
  return "CALL_FAILED";
}

function classification(args: ScriptData) {
  const { decisionId, definition, input, inputs } = args;
  if ((definition !== undefined) === (decisionId !== undefined)
    || (!definition && (typeof decisionId !== "string" || !decisionId))
    || (input !== undefined) === (inputs !== undefined)
    || (inputs !== undefined && (!Array.isArray(inputs) || !inputs.length))) {
    throw new Error("Invalid classification");
  }
  return decisionArgs("classify", args);
}

export function scriptDispatch(
  capabilities: ScriptCapabilities, caller: ScriptCaller, cursor: ScriptCursor,
  record: ScriptRunRecord, signal: AbortSignal, deadline: number,
) {
  let promptReserved = false;
  function recordText(text: string) {
    const receipt = promptReceipt(text);
    if (record.prompts?.at(-1)?.digest !== receipt.digest) (record.prompts ??= []).push(receipt);
  }

  function kv(method: "get" | "set" | "delete" | "digest", args: ScriptData) {
    if (capabilities.kv !== true) denied();
    return cursor.call(method, args);
  }

  function decision(decode: () => ScriptData) {
    if (capabilities.decisions !== true || record.decisionCallCount >= 8) denied();
    const request = validate(decode);
    // Reserve before crossing an async boundary, including calls that later reject.
    if (caller.workflow && (caller.workflowInferenceUsed || promptReserved || record.agentPromptCount
      || record.decisionCallCount || request.inputs !== undefined)) denied();
    record.decisionCallCount++;
    caller.reportSpend?.({ estimatedMicros: 1000, measuredMicros: 0, tokens: 0 });
    return caller.decision(request, signal).then((answer) => {
      signal.throwIfAborted();
      const spend = decisionSpend(answer, 1000 * (Array.isArray(request.inputs) ? request.inputs.length : 1));
      const total: NonNullable<ScriptRunRecord["decisionSpend"]> = record.decisionSpend ??= { measuredMicros: 0, estimatedMicros: 0, tokens: 0 };
      total.measuredMicros += spend.measuredMicros;
      total.estimatedMicros += spend.estimatedMicros;
      total.tokens += spend.tokens;
      if (spend.promptCacheSavedMicros !== undefined) {
        total.promptCacheSavedMicros = (total.promptCacheSavedMicros ?? 0) + spend.promptCacheSavedMicros;
      }
      if (spend.estimatedMicros !== 1000 || spend.measuredMicros || spend.tokens || spend.promptCacheSavedMicros !== undefined) {
        caller.reportSpend?.(spend);
      }
      return answer;
    });
  }

  return (op: ScriptOperation, payload: unknown): unknown => {
    signal.throwIfAborted();
    const args = validate(() => scriptObject(payload));
    switch (op) {
      case "scripts.run": {
        if (!capabilities.scripts || !caller.nested) denied();
        if (typeof args.slug !== "string" || typeof args.revision !== "string" || !/^[a-f0-9]{64}$/.test(args.revision)
          || Object.keys(args).some(key => !["slug", "revision", "version", "sourceHash", "scope", "input"].includes(key))) {
          throw Object.assign(Error(), { code: "VALIDATION_ERROR" });
        }
        record.toolCallCount++;
        return caller.nested(args, record.runId, signal);
      }
      case "tools.call": {
        const { name } = args;
        if (typeof name !== "string" || !name) throw Object.assign(Error(), { code: "VALIDATION_ERROR" });
        if (reservedTool(name)) throw Object.assign(Error(), { code: "UNKNOWN_OPERATION" });
        if (!permitsScriptTool(name, capabilities.tools, caller.toolAllowlist)) denied();
        const input = validate(() => scriptObject(args.args));
        record.toolCallCount++;
        const result = caller.tool(name, input, signal);
        if (name === "prompt_template_render") return result.then(value => {
          signal.throwIfAborted();
          // Read only the dedicated owner's result, never guest metadata.
          const receipt = (value as { receipt?: PromptReceipt })?.receipt;
          checkPromptData(value);
          if (receipt) (record.prompts ??= []).push(receipt);
          if (receipt?.skipped) throw new PromptSkipped();
          return value;
        });
        if (name === "handoff_task" && typeof input.task === "string") recordText(input.task);
        return result;
      }
      case "kv.get": return kv("get", args);
      case "kv.set": return kv("set", args);
      case "kv.delete": return kv("delete", args);
      case "kv.digest": return kv("digest", args);
      case "decisions.available":
        if (capabilities.decisions !== true) denied();
        if (caller.toolAllowlist && !caller.toolAllowlist.includes("decisions_invoke")) return false;
        return Promise.resolve(caller.decisionsAvailable?.()).then(ready => ready === true);
      case "agent.select":
        if (!caller.select || !permitsScriptTool("routing_rule_test", capabilities.tools, caller.toolAllowlist)) denied();
        record.toolCallCount++;
        return caller.select(args, signal);
      case "decisions.invoke": return decision(() => decisionArgs("invoke", args));
      case "decisions.invokeBatch": return decision(() => decisionArgs("invokeBatch", args));
      case "decisions.classify": return decision(() => classification(args));
      case "agent.prompt": {
        if (capabilities.agentPrompt !== true || promptReserved || record.agentPromptCount >= 1
          || (caller.workflow && (caller.workflowInferenceUsed || record.decisionCallCount))) denied();
        const spec = validate(() => scriptPrompt(args));
        const remainingMs = Math.floor(deadline - performance.now());
        if (remainingMs <= 0) throw Error("Script deadline exceeded");
        promptReserved = true;
        const admit = () => {
          signal.throwIfAborted();
          if (record.agentPromptCount || performance.now() >= deadline) denied();
          recordText(spec.prompt);
          record.agentPromptCount++;
          caller.reportSpend?.({ estimatedMicros: 100_000, measuredMicros: 0, tokens: 0 });
          // Keep the guest's one-shot gate closed even after a refusal.
          let held = true;
          return () => {
            if (!held || signal.aborted) return;
            held = false;
            record.agentPromptCount--;
            caller.reportSpend?.({ estimatedMicros: 0, measuredMicros: 0, tokens: 0 });
          };
        };
        if (caller.deferPromptAdmission) return caller.prompt(spec, signal, remainingMs, admit);
        admit();
        return caller.prompt(spec, signal, remainingMs);
      }
      default: {
        const unknown: never = op;
        throw Object.assign(Error(unknown), { code: "UNKNOWN_OPERATION" });
      }
    }
  };
}
