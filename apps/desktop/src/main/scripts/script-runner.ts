import { PromptSkipped } from "../saved-prompts/prompt-template-service";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { scriptObject, type ScriptStorePort } from "@pwragent/owner-core/script-registry";
import {
  ScriptCursor, scriptScope, type ScriptCaller,
} from "@pwragent/owner-core/script-runtime";
import { validateOpenAIDecisionInput } from "@pwragent/shared/openai-decisions";
import { isSecretFieldName } from "@pwragent/shared/secret-field-names";
import type { ScriptData, ScriptDefinition, ScriptRunRecord } from "@pwragent/shared/scripts";
import { redactSecretStringValue } from "../util/redact-mcp-tool-args";
import { resolveMainEntryPath } from "../runtime-resources";
import { ScriptBridge, validScriptData, type ScriptError, type GuestOperation, type ScriptViolation } from "./script-bridge";
import { callError, reservedTool, scriptDispatch } from "./script-dispatch";
import { scriptQuarantine } from "./script-quarantine";
import type { ScriptJournal } from "../workflows/workflow-script-journal";
import { StepError } from "./script-step-error";
import { scriptSteps } from "./script-steps";
import { compileScript } from "./script-worker";

function redact(value: string): string {
  return redactSecretStringValue(value).replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{8,}/g, "[redacted]");
}

function redactField(key: string, part: unknown): unknown {
  if (isSecretFieldName(key)) return "[redacted]";
  return typeof part === "string" ? redact(part) : part;
}

function clean(value: unknown): unknown {
  // Preserve JSON structure, including repeated references. Display truncation
  // would change script inputs and values read back from the cursor.
  return JSON.parse(JSON.stringify(value ?? null, redactField));
}

function stepValue(value: unknown): unknown {
  // Bound and redact *before* persistence. Reserve the largest frame ID so
  // the same value fits on replay even when siblings complete out of order.
  const [, , code, data] = JSON.parse(ScriptBridge.encode(128, "ok", value, redactField));
  if (code !== "ok") throw new StepError("OUTPUT_LIMIT");
  return data;
}

const MAX_WORKERS = 8;
let running = 0;
const waiting = new Set<() => void>();

// Hand off a reserved slot directly to the oldest waiter. A new script must
// not steal it before that waiter's continuation resumes.
function waitForWorker(cancel?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const admit = () => {
      cancel?.removeEventListener("abort", withdraw);
      resolve();
    };
    const withdraw = () => {
      waiting.delete(admit);
      reject(new Error("Script cancelled"));
    };
    waiting.add(admit);
    cancel?.addEventListener("abort", withdraw, { once: true });
  });
}

function releaseWorker() {
  const next = waiting.values().next().value;
  if (!next) {
    running--;
    return;
  }
  waiting.delete(next);
  next();
}

function startWorker(script: ScriptDefinition, input: ScriptData, remainingMs: number) {
  const source = compileScript(script);
  const payload = JSON.stringify(scriptObject(input));
  if (Buffer.byteLength(payload) > 65_536) throw new Error("Script input too large");
  if (!validScriptData(input)) throw new Error("Unsupported script input");
  const { inputSchema, capabilities } = script.manifest;
  if (Object.keys(inputSchema).length) {
    const check = validateOpenAIDecisionInput(inputSchema, input);
    if (!check.ok) throw new Error(check.message);
  }
  const tools = (capabilities.tools ?? []).filter(name => !reservedTool(name));
  // Source tests use Node's built-in type stripping. Both shipping builds
  // require the emitted sibling entry, with no fallback on load failure.
  const entry = resolveMainEntryPath(
    import.meta.url.endsWith(".ts") ? "script-executor.ts" : "script-executor.js", __dirname,
  );
  try {
    return new Worker(entry, {
      env: {}, execArgv: [],
      workerData: JSON.stringify([1, source, clean(input), tools, Math.ceil(remainingMs)]),
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
    });
  } catch {
    throw new Error("Script executor unavailable");
  }
}

type RunStore = Pick<ScriptStorePort, "read" | "finish">;

export function runScript(
  script: ScriptDefinition,
  input: ScriptData,
  caller: ScriptCaller,
  store?: RunStore,
  cancel?: AbortSignal,
  runTimeoutMs?: number,
  journal?: ScriptJournal,
): Promise<ScriptRunRecord> {
  return executeScript(script, input, caller, { store, cancel, runTimeoutMs, journal });
}

export function runScriptFixture(
  script: ScriptDefinition, input: ScriptData, caller: ScriptCaller, cancel?: AbortSignal,
): Promise<ScriptRunRecord> {
  return executeScript(script, input, caller, { fixture: true, cancel });
}

async function executeScript(
  script: ScriptDefinition, input: ScriptData, caller: ScriptCaller,
  { store, cancel, runTimeoutMs, fixture, journal }: {
    journal?: ScriptJournal;
    store?: RunStore; cancel?: AbortSignal; runTimeoutMs?: number; fixture?: boolean;
  },
): Promise<ScriptRunRecord> {
  const start = performance.now();
  const { slug, version, capabilities } = script.manifest;
  const timeoutMs = Math.min(script.manifest.timeoutMs, runTimeoutMs ?? Infinity, 120_000);
  let reserved = false;
  const scope = scriptScope(caller.project, slug);
  const cursor = new ScriptCursor(scope, store);
  const record: ScriptRunRecord = {
    ...(caller.routes ? { routes: caller.routes } : {}),
    runId: journal?.runId ?? randomUUID(), ...(caller.parentRunId ? { parentRunId: caller.parentRunId } : {}), slug, version, status: "failed", durationMs: 0,
    logs: [], toolCallCount: 0, decisionCallCount: 0, agentPromptCount: 0,
  };
  const controller = new AbortController();
  const { signal } = controller;
  const bridge = new ScriptBridge();
  let worker: Worker | undefined;
  let logBytes = 0;
  let invalid = 0;
  try {
    if (cancel?.aborted) throw new Error("Script cancelled");
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error("Invalid script timeout");
    if (running >= MAX_WORKERS) {
      if (!caller.workflow || caller.parentRunId) throw new Error("Script concurrency limit");
      // The workflow's step signal bounds queue time, including cancellation.
      await waitForWorker(cancel);
    } else {
      running++;
    }
    reserved = true;
    if (cancel?.aborted) throw new Error("Script cancelled");
    const deadline = performance.now() + timeoutMs;
    const dispatch = scriptSteps(capabilities, caller, record, signal, deadline,
      scriptDispatch(capabilities, caller, cursor, record, signal, deadline), stepValue, journal);
    const quarantine = fixture ? undefined : scriptQuarantine(script.manifest, record.runId);
    if (quarantine?.blocked()) throw new Error("Script revision quarantined");
    const isolate = worker = startWorker(script, input, timeoutMs);
    await new Promise<void>((resolve) => {
      function end(status: ScriptRunRecord["status"], error?: string) {
        if (signal.aborted) return;
        bridge.close();
        record.status = status;
        if (error) record.error = redact(error).slice(0, 1024);
        clearTimeout(timer);
        cancel?.removeEventListener("abort", abort);
        controller.abort(journal && cancel?.aborted ? cancel.reason : undefined);
        resolve();
      }
      function violation(reason: ScriptViolation) {
        if (signal.aborted) return;
        // Fence the port and block re-entry before notifying abort listeners.
        bridge.close();
        if (!quarantine) return end("failed", reason + ": script fixture disconnected");
        try {
          quarantine.block(reason);
          end("failed", reason + ": script revision quarantined");
        } catch {
          end("failed", reason + ": cannot persist script quarantine");
        }
      }
      const timeout = () => end("timed_out", "Script deadline exceeded");
      const abort = () => end("failed", "Script cancelled");
      const timer = setTimeout(timeout, Math.max(0, deadline - performance.now()));
      quarantine?.watch(signal, () => end("failed", "Script revision quarantined"));
      cancel?.addEventListener("abort", abort, { once: true });
      isolate.once("error", () => {
        if (performance.now() >= deadline) timeout();
        else end("failed", "Script executor unavailable");
      });
      isolate.once("exit", () => end("failed", "Script executor exited"));
      isolate.once("messageerror", () => violation("INVALID_FRAME"));

      function reply(id: number, outcome: "ok" | ScriptError, data: unknown, rendered = false) {
        if (signal.aborted) return;
        if (performance.now() >= deadline) return timeout();
        try {
          // Another owner can write a marker while the host call is pending.
          if (quarantine?.blocked()) return end("failed", "Script revision quarantined");
          const wire = bridge.reply(id, outcome, data, rendered ? undefined : redactField);
          if (performance.now() >= deadline) return timeout();
          if (wire && !signal.aborted) isolate.postMessage(wire);
        } catch {
          end("failed", "Script response failed");
        }
      }
      async function respond(id: number, op: GuestOperation, args: unknown) {
        try {
          const answer = await dispatch(op, args);
          // Dedicated render replies passed credential validation in dispatch.
          // A display redactor here would change the attested input bytes.
          reply(id, "ok", answer, op === "tools.call" && (args as ScriptData).name === "prompt_template_render");
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof PromptSkipped) {
            cursor.changes.clear();
            record.result = { skipped: true };
            return end("no_op");
          }
          const code = error instanceof StepError ? error.code : callError(error);
          if (code === "UNKNOWN_OPERATION") return violation(code);
          if (code === "VALIDATION_ERROR" && ++invalid >= 8) return violation("VALIDATION_LIMIT");
          const message = error instanceof Error && error.message.startsWith("Missing script fixture:")
            ? "Missing script fixture" : code;
          reply(id, code, message);
        }
      }
      isolate.on("message", (wire: unknown) => {
        if (signal.aborted) return;
        if (performance.now() >= deadline) return timeout();
        const frame = bridge.receive(wire);
        if ("closed" in frame) return;
        if ("violation" in frame) return violation(frame.violation);
        try {
          if (quarantine?.blocked()) return end("failed", "Script revision quarantined");
          switch (frame.op) {
            case "failure": return end("failed", frame.args);
            case "result": {
              journal?.verify();
              const value = frame.args;
              record.result = clean(value);
              return end(value && typeof value === "object" && "status" in value && value.status === "no_op"
                ? "no_op" : "succeeded");
            }
            case "log": {
              const [level, args] = frame.args;
              const line = level + " " + JSON.stringify(clean(args));
              logBytes += Buffer.byteLength(line);
              if (logBytes <= 8192) record.logs.push(line);
              return;
            }
            default: void respond(frame.id, frame.op, frame.args);
          }
        } catch {
          end("failed", "Script host unavailable");
        }
      });
    });
  } catch (error) {
    record.error = error instanceof Error ? redact(error.message).slice(0, 1024) : "Invalid script";
  } finally {
    controller.abort();
    try {
      await worker?.terminate();
    } finally {
      if (reserved) releaseWorker();
    }
  }
  record.durationMs = Math.round(performance.now() - start);
  if (!record.agentPromptCount) record.frontierCostMicros = 0;
  if (caller.workflow) record.workflow = true;
  if (!journal || cancel?.reason !== "shutdown") store?.finish(scope, record, cursor.changes);
  return record;
}
