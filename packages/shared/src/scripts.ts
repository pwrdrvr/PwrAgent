import type { ScriptToolDefinitions, ScriptTools } from "./script-tools";

export type ScriptData = Record<string, unknown>;

export type ScriptCapabilities = {
  tools?: string[];
  decisions?: boolean;
  agentPrompt?: boolean;
  kv?: boolean;
};

export type ScriptScope = "agent" | "profile" | "builtin" | "repository";

export type ScriptPin = {
  scope?: ScriptScope;
  version?: number;
  sourceHash?: string;
  revision?: string;
};

export type ScriptManifest = {
  /** Absent on the original flat-file format and read-only definitions. */
  publication?: {
    scope: "agent" | "profile";
    author: string;
    createdAt: number;
    fromRevision?: string;
  };
  slug: string;
  name: string;
  description: string;
  version: number;
  sourceHash: string;
  capabilities: ScriptCapabilities;
  inputSchema: ScriptData;
  timeoutMs: number;
};

export type ScriptDefinition = { manifest: ScriptManifest; source: string };

export type ScriptRunRecord = {
  runId: string;
  sourceHash?: string;
  revision?: string;
  slug: string;
  version: number;
  status: "succeeded" | "no_op" | "failed" | "timed_out";
  durationMs: number;
  toolCallCount: number;
  decisionCallCount: number;
  agentPromptCount: number;
  logs: string[];
  result?: unknown;
  error?: string;
  frontierCostMicros?: number;
  decisionSpend?: { measuredMicros: number; estimatedMicros: number; tokens: number };
  workflow?: boolean;
};

export type ScriptPrompt = {
  prompt: string;
  backend?: string;
  model?: string;
  reasoningEffort?: string;
  cwd?: string;
  maxTokens?: number;
};

export type ScriptContext<T extends ScriptToolDefinitions | undefined = undefined> = Readonly<{
  input: Readonly<ScriptData>;
  tools: T extends ScriptToolDefinitions ? ScriptTools<T> : { call(name: string, args?: ScriptData): Promise<unknown> }
    & Record<string, (args?: ScriptData) => Promise<unknown>>;
  decisions: {
    invoke(decisionId: string, input: unknown): Promise<unknown>;
    invokeBatch(decisionId: string, items: unknown[]): Promise<unknown>;
    classify(spec: ScriptData): Promise<unknown>;
  };
  agent: { prompt(spec: ScriptPrompt): Promise<string> };
  kv: {
    /** SHA-256 hex digest of a JSON value, for bounded cursor keys and values. */
    digest(value: unknown): Promise<string>;
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<void>;
  };
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}>;

export const promptSchema = {
  type: "object", additionalProperties: false, required: ["prompt"],
  properties: {
    prompt: { type: "string", minLength: 1, maxLength: 16384 },
    backend: { type: "string", maxLength: 1024, default: "codex" },
    model: { type: "string", maxLength: 1024 },
    reasoningEffort: { type: "string", maxLength: 1024 },
    cwd: { type: "string", maxLength: 1024, description: "Current project only" },
    maxTokens: { type: "integer", minimum: 1, maximum: 4096, default: 1024 },
  } satisfies Record<keyof ScriptPrompt, ScriptData>,
};
