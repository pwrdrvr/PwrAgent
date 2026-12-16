import { decisionSpend } from "@pwragent/owner-core/automation-savings-ledger";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { scriptObject, type ScriptStorePort } from "@pwragent/owner-core/script-registry";
import {
  decisionArgs, permitsScriptTool, ScriptCursor, scriptPrompt, scriptScope, type ScriptCaller,
} from "@pwragent/owner-core/script-runtime";
import { validateOpenAIDecisionInput } from "@pwragent/shared/openai-decisions";
import type { ScriptData, ScriptDefinition, ScriptRunRecord } from "@pwragent/shared/scripts";
import { redactSecretStringValue, redactToolArgumentsForDisplay } from "../util/redact-mcp-tool-args";
import { compileScript, GUEST, WORKER } from "./script-worker";

function redact(value: string): string {
  return redactSecretStringValue(value).replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{8,}/g, "[redacted]");
}

function clean(value: unknown): unknown {
  return JSON.parse(JSON.stringify(redactToolArgumentsForDisplay(value) ?? null,
    (_key, part) => typeof part === "string" ? redact(part) : part));
}

export async function runScript(
  script: ScriptDefinition,
  input: ScriptData,
  caller: ScriptCaller,
  store?: Pick<ScriptStorePort, "read" | "finish">,
  cancel?: AbortSignal,
): Promise<ScriptRunRecord> {
  const start = performance.now();
  const { slug, version, timeoutMs, capabilities, inputSchema } = script.manifest;
  const scope = scriptScope(caller.project, slug);
  const cursor = new ScriptCursor(scope, store);
  const record: ScriptRunRecord = {
    runId: randomUUID(), slug, version, status: "failed", durationMs: 0,
    logs: [], toolCallCount: 0, decisionCallCount: 0, agentPromptCount: 0,
  };
  const controller = new AbortController();
  const signal = controller.signal;
  let worker: Worker | undefined;
  let logBytes = 0;
  let calls = 0;

  async function dispatch(kind: unknown, name: unknown, args: ScriptData) {
    signal.throwIfAborted();
    if (++calls > 64 || typeof name !== "string") throw new Error("Script call limit");
    if (kind === "kv" && capabilities.kv === true) return cursor.call(name, args);
    if (kind === "tool" && permitsScriptTool(name, capabilities.tools, caller.toolAllowlist)) {
      record.toolCallCount++;
      return caller.tool(name, args, signal);
    }
    if (kind === "decision" && capabilities.decisions === true) {
      if (++record.decisionCallCount > 8) throw new Error("Decision limit");
      const request = decisionArgs(name, args);
      const answer = await caller.decision(request, signal);
      const spend = decisionSpend(answer, 1000 * (Array.isArray(request.inputs) ? request.inputs.length : 1));
      const total = record.decisionSpend ??= { measuredMicros: 0, estimatedMicros: 0, tokens: 0 };
      total.measuredMicros += spend.measuredMicros;
      total.estimatedMicros += spend.estimatedMicros;
      total.tokens += spend.tokens;
      return answer;
    }
    if (kind === "agent" && name === "prompt" && capabilities.agentPrompt === true) {
      if (record.agentPromptCount >= 1) throw new Error("Agent prompt limit");
      const spec = scriptPrompt(args);
      record.agentPromptCount++;
      const remainingMs = Math.floor(timeoutMs - (performance.now() - start));
      if (remainingMs <= 0) throw new Error("Script deadline exceeded");
      return caller.prompt(spec, signal, remainingMs);
    }
    throw new Error("Script capability denied");
  }

  try {
    const code = compileScript(script);
    const payload = JSON.stringify(scriptObject(input));
    if (Buffer.byteLength(payload) > 65_536) throw new Error("Script input too large");
    if (Object.keys(inputSchema).length) {
      const check = validateOpenAIDecisionInput(inputSchema, input);
      if (!check.ok) throw new Error(check.message);
    }
    cancel?.throwIfAborted();
    worker = new Worker(WORKER, {
      eval: true, env: {}, execArgv: [],
      workerData: { code, guest: GUEST, payload },
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
    });
    const isolate = worker;
    await new Promise<void>((resolve) => {
      function end(status: ScriptRunRecord["status"], error?: string) {
        if (signal.aborted) return;
        record.status = status;
        if (error) record.error = redact(error).slice(0, 1024);
        clearTimeout(timer);
        cancel?.removeEventListener("abort", abort);
        controller.abort();
        resolve();
      }
      const timeout = () => end("timed_out", "Script deadline exceeded");
      const abort = () => end("failed", "Script cancelled");
      const timer = setTimeout(timeout, Math.max(0, timeoutMs - (performance.now() - start)));
      cancel?.addEventListener("abort", abort, { once: true });
      isolate.once("error", () => end("failed", "Script worker failed"));
      isolate.once("exit", () => end("failed", "Script worker exited"));
      isolate.on("message", (wire: string) => {
        if (signal.aborted) return;
        if (performance.now() - start >= timeoutMs) return timeout();
        try {
          if (typeof wire !== "string" || Buffer.byteLength(wire) > 65_536) throw new Error();
          const { kind, id, name, args, value } = scriptObject(JSON.parse(wire));
          if (kind === "failure") return end("failed", String(value));
          if (kind === "result") {
            record.result = clean(value);
            return end(value && typeof value === "object" && "status" in value && value.status === "no_op"
              ? "no_op" : "succeeded");
          }
          if (kind === "log") {
            if (record.logs.length < 64 && logBytes < 8192) {
              const line = redact(String(name)) + " " + JSON.stringify(clean(args));
              logBytes += Buffer.byteLength(line);
              if (logBytes <= 8192) record.logs.push(line);
            }
            return;
          }
          if (!Number.isSafeInteger(id)) throw new Error();
          void dispatch(kind, name, scriptObject(args)).then((answer) => {
            if (signal.aborted) return;
            const reply = JSON.stringify({ id, value: kind === "tool" ? clean(answer) : answer });
            if (Buffer.byteLength(reply) > 262_144) throw new Error("Tool response too large");
            isolate.postMessage(reply);
          }).catch((error: unknown) => {
            if (!signal.aborted) isolate.postMessage(JSON.stringify({
              id, error: error instanceof Error ? redact(error.message).slice(0, 512) : "Script call failed",
            }));
          });
        } catch {
          end("failed", "Invalid script message");
        }
      });
    });
  } catch (error) {
    record.error = error instanceof Error ? redact(error.message).slice(0, 1024) : "Invalid script";
  } finally {
    controller.abort();
    await worker?.terminate();
  }
  record.durationMs = Math.round(performance.now() - start);
  if (!record.agentPromptCount) record.frontierCostMicros = 0;
  if (caller.workflow) record.workflow = true;
  store?.finish(scope, record, cursor.changes);
  return record;
}
