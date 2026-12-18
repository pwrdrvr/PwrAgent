import type { ScriptData } from "./script-data";
import type { ScriptToolDefinitions, ScriptTools } from "./script-tools";
import type { PromptValues, previewPromptTemplate } from "./prompt-template";
import type { SavedPromptSaveRequest } from "./saved-prompts";
import { factorySelectionSchema, type FactorySelection, type TurnRouteDecision, type TurnRouteTarget } from "./turn-routing";

export type { ScriptData } from "./script-data";

export type ScriptConnectorGrant = {
  connectionId: string;
  toolName: string;
  schemaRevision: string;
};

export type ScriptCapabilities = {
  tools?: string[];
  connectorGrants?: ScriptConnectorGrant[];
  scripts?: boolean;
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
  services?: import("./script-services").ScriptServices;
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

/** The label is guest data. Persist only its SHA-256 digest and a closed outcome. */
export type ScriptStepReceipt = {
  kind: keyof ScriptSteps;
  labelDigest: string;
  outcome: "completed" | "failed" | "unconfirmed";
  replayed?: true;
};

export type ScriptRunRecord = {
  steps?: ScriptStepReceipt[];
  routes?: TurnRouteDecision[];
  prompts?: import("./prompt-template").PromptReceipt[];
  runId: string;
  parentRunId?: string;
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
  decisionSpend?: { measuredMicros: number; promptCacheSavedMicros?: number; estimatedMicros: number; tokens: number };
  workflow?: boolean;
};

export type ScriptModelRequest = {
  selection?: FactorySelection;
  selector?: string;
  role?: string;
  backend?: string;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
};

export type ScriptPrompt = ScriptModelRequest & {
  prompt: string;
  cwd?: string;
  maxTokens?: number;
};

export type ScriptTemplate = { template: string; vars?: PromptValues };
export type ScriptTask = ScriptModelRequest & ({ task: string } | ScriptTemplate) & {
  title?: string;
  workspaceMode?: "same_workspace" | "new_worktree" | "none";
  continueAfter?: ScriptData;
};
export type ScriptTaskHandle = { redirectedToTodo?: false; backend: string; threadId: string; turnId?: string };
export type ScriptMcpRequest = ScriptConnectorGrant & { arguments: ScriptData };

export type ScriptStepTask = ScriptModelRequest & {
  task: string;
  title?: string;
  workspaceMode?: "none";
  waitForCompletion?: boolean;
  timeoutMs?: number;
  failOnTaskFailure?: boolean;
  outputSchema?: ScriptData;
};

/** Use each label once per invocation. Pinned graph steps replay inside the
 * same occurrence. A standalone invocation always starts a fresh scope. */
export type ScriptSteps = {
  rawLlm(label: string, config: ScriptPrompt & { schema?: never }): Promise<string>;
  rawLlm(label: string, config: ScriptPrompt & { schema: ScriptData }): Promise<unknown>;
  agentTask(label: string, config: ScriptStepTask & { waitForCompletion: false }): Promise<import("./workflow-setup").WorkflowTaskDetail>;
  agentTask(label: string, config: ScriptStepTask): Promise<unknown>;
  status(label: string, handle: { taskId: string }): Promise<import("./workflow-setup").WorkflowTaskDetail>;
  cancel(label: string, handle: { taskId: string }): Promise<import("./workflow-setup").WorkflowTaskDetail>;
  swarmScript(label: string, config: ScriptPin & { slug: string; revision: string; input?: ScriptData }): Promise<unknown>;
  decision(label: string, config: ScriptData): Promise<unknown>;
};

export type ScriptContext<T extends ScriptToolDefinitions | undefined = undefined> = Readonly<{
  input: Readonly<ScriptData>;
  step: ScriptSteps;
  tools: T extends ScriptToolDefinitions ? ScriptTools<T> : { call(name: string, args?: ScriptData): Promise<unknown> }
    & Record<string, (args?: ScriptData) => Promise<unknown>>;
  scripts: { run(spec: ScriptPin & { slug: string; revision: string; input?: ScriptData }): Promise<unknown> };
  decisions: {
    available(): Promise<boolean>;
    invoke(decisionId: string, input: unknown): Promise<unknown>;
    invokeBatch(decisionId: string, items: unknown[]): Promise<unknown>;
    classify(spec: ScriptData): Promise<unknown>;
  };
  prompts: {
    list(): Promise<unknown>;
    get(name: string): Promise<unknown>;
    upsert(spec: Pick<SavedPromptSaveRequest, "name" | "body" | "description" | "variables">
      & { expectedVersion?: string }): Promise<unknown>;
    delete(name: string, expectedVersion?: string): Promise<unknown>;
    preview(name: string, vars?: PromptValues): Promise<ReturnType<typeof previewPromptTemplate>>;
    render(name: string, vars?: PromptValues): Promise<string>;
  };
  agent: {
    select(spec: ScriptModelRequest & { stepKind?: "prompt" | "handoff" }): Promise<{
      effective: TurnRouteTarget; matchedRuleIds: string[]; provenance: string; trace?: TurnRouteDecision["trace"];
    }>;
    prompt(spec: ScriptPrompt | (Omit<ScriptPrompt, "prompt"> & ScriptTemplate)): Promise<string>;
    start(spec: ScriptTask): Promise<ScriptTaskHandle
      | { redirectedToTodo: true; disposition: "redirected_to_todo"; backend: string; todo: unknown }>;
    status(handle: ScriptTaskHandle): Promise<unknown>;
  };
  embeddings: { embed(request: ScriptMcpRequest): Promise<unknown> };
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
    selection: factorySelectionSchema,
    selector: { type: "string", maxLength: 1024 },
    role: { type: "string", maxLength: 1024 },
    serviceTier: { type: "string", maxLength: 1024 },
    cwd: { type: "string", maxLength: 1024, description: "Current project only" },
    maxTokens: { type: "integer", minimum: 1, maximum: 4096, default: 1024 },
  } satisfies Record<keyof ScriptPrompt, ScriptData>,
};
