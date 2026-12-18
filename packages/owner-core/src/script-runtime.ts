import { parseFactorySelection, type TurnRouteDecision } from "@pwragent/shared/turn-routing";
import { createHash } from "node:crypto";
import { ScriptToolError } from "@pwragent/shared/script-tools";
import { promptSchema, type ScriptData, type ScriptPrompt } from "@pwragent/shared/scripts";
import { scriptObject, type ScriptStorePort } from "./script-registry";

export type ScriptCaller = {
  routes?: TurnRouteDecision[];
  /** Live selection checks finish before the model budget is charged. */
  deferPromptAdmission?: boolean;
  project: string;
  parentRunId?: string;
  nested?(args: ScriptData, parentRunId: string, signal: AbortSignal): Promise<unknown>;
  workflow?: boolean;
  /** A prior execution within this workflow step already admitted an inference. */
  workflowInferenceUsed?: boolean;
  /** Absolute usage for this step. Reserve on admission and replace with measured spend. */
  reportSpend?(usage: { estimatedMicros: number; measuredMicros: number; promptCacheSavedMicros?: number; tokens: number }): void;
  decisionsAvailable?(): boolean | Promise<boolean>;
  toolAllowlist?: readonly string[];
  tool(name: string, args: ScriptData, signal: AbortSignal): Promise<unknown>;
  decision(args: ScriptData, signal: AbortSignal): Promise<unknown>;
  select?(spec: ScriptData, signal: AbortSignal): Promise<unknown>;
  /** An owner-attested refusal before prompt submission releases the reservation. */
  prompt(spec: ScriptPrompt, signal: AbortSignal, remainingMs: number, admit?: () => void | (() => void)): Promise<string>;
};

export function scriptScope(project: string, slug: string): string {
  return JSON.stringify([project, slug]);
}

export function permitsScriptTool(name: string, tools?: string[], allowlist?: readonly string[]): boolean {
  return Boolean(tools?.includes(name)) && (!allowlist || allowlist.includes(name));
}

export function scriptPrompt(args: ScriptData): ScriptPrompt {
  const fields = promptSchema.properties;
  const { prompt, backend, model, reasoningEffort, selector, role, serviceTier, cwd, maxTokens = fields.maxTokens.default } = args;
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > fields.prompt.maxLength
    || Object.keys(args).some(key => !Object.hasOwn(fields, key))
    || typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens < fields.maxTokens.minimum || maxTokens > fields.maxTokens.maximum
    || [backend, model, reasoningEffort, selector, role, serviceTier, cwd].some((s) => s !== undefined && (typeof s !== "string" || s.length > fields.model.maxLength))) {
    throw new ScriptToolError("VALIDATION_ERROR");
  }
  const selection = args.selection === undefined ? undefined : parseFactorySelection(args.selection, args);
  return { ...(selection ? { selection } : {}), prompt, backend, model, reasoningEffort, selector, role, serviceTier, cwd, maxTokens } as ScriptPrompt;
}

export function decisionArgs(name: string, args: ScriptData): ScriptData {
  const { decisionId, inputs, input, definition, version } = args;
  if (name === "classify") {
    if (Object.keys(args).some(key => !["decisionId", "definition", "input", "inputs", "version", "outputFile", "background"].includes(key))
      || (decisionId === undefined) === (definition === undefined) || (inputs === undefined) === (input === undefined)
      || (definition !== undefined && (version !== undefined || !definition || typeof definition !== "object" || Array.isArray(definition)))) {
      throw new ScriptToolError("VALIDATION_ERROR");
    }
    // Only inline classification. In particular, no file, background or research options.
    return { ...(definition ? { definition: scriptObject(definition) } : { decisionId, version }),
      ...(inputs !== undefined ? { inputs } : { input }) };
  }
  if (typeof decisionId !== "string" || !decisionId) throw new ScriptToolError("VALIDATION_ERROR");
  if (name === "invoke" && input !== undefined) return { decisionId, input };
  if (name === "invokeBatch" && Array.isArray(inputs) && inputs.length) return { decisionId, inputs };
  throw new ScriptToolError("VALIDATION_ERROR");
}

export class ScriptCursor {
  readonly changes = new Map<string, string | null>();

  constructor(private readonly scope: string, private readonly store?: Pick<ScriptStorePort, "read">) {}

  call(name: string, { key, value }: ScriptData): unknown {
    if (name === "digest" && value !== undefined) {
      return createHash("sha256").update(JSON.stringify(value)).digest("hex");
    }
    if (typeof key !== "string" || !key || key.length > 128 || key.includes("\0")) {
      throw Object.assign(new Error("Invalid KV key"), { code: "VALIDATION_ERROR" });
    }
    if (name === "get") {
      try {
        const raw = this.changes.has(key) ? this.changes.get(key) : this.store?.read(this.scope, key);
        return raw == null ? null : JSON.parse(raw);
      } catch (cause) {
        // Storage errors must never be interpreted as guest protocol errors.
        throw new Error("Script cursor read failed", { cause });
      }
    }
    if (name === "delete") {
      this.changes.set(key, null);
      return;
    }
    const encoded = JSON.stringify(value);
    if (name !== "set" || !encoded || Buffer.byteLength(encoded) > 8192) {
      throw Object.assign(new Error("Invalid KV value"), { code: "VALIDATION_ERROR" });
    }
    this.changes.set(key, encoded);
  }
}
