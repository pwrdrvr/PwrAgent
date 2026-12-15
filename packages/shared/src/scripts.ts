export type ScriptData = Record<string, unknown>;

export type ScriptCapabilities = {
  tools?: string[];
  decisions?: boolean;
  agentPrompt?: boolean;
  kv?: boolean;
};

export type ScriptManifest = {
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

export type ScriptContext = Readonly<{
  input: Readonly<ScriptData>;
  tools: { call(name: string, args?: ScriptData): Promise<unknown> }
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
