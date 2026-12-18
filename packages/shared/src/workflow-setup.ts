import type { WorkflowCatalogRule } from "./workflow-event-catalog";
import type { AutomationScheduleDefinition } from "./contracts/automations";
import type { AppServerBackendKind } from "./contracts/normalized-app-server";
import type { ScriptConnectorGrant, ScriptPin } from "./scripts";
import type { PromptSelection } from "./prompt-template";
import { isSavedPromptName } from "./saved-prompts";
import { isTurnRouteSelector } from "./turn-routing";
import { isSecretFieldLabel, isSecretFieldName } from "./secret-field-names";

export type WorkflowField = {
  type: "string" | "integer" | "number" | "boolean" | "choice" | "scriptRef" | "agentRef" | "apiKeyRef";
  label: string;
  description?: string;
  required?: boolean;
  default?: string | boolean | number;
  min?: number;
  max?: number;
  choices?: string[];
  format?: "prompt" | "selector";
};
export type WorkflowSchema = Record<string, WorkflowField>;
export type WorkflowValues = Record<string, unknown>;
export type WorkflowPin = ScriptPin & { revision: string };
export const workflowForgeEvents = ["merge-conflict", "ci-failure", "pr-review", "pr-merged"] as const;
export type WorkflowForgeEvent = typeof workflowForgeEvents[number];
export const workflowForgeStockEvents: Readonly<Partial<Record<string, WorkflowForgeEvent>>> = {
  "pr-merge-conflict-resolution": "merge-conflict",
  "pr-ci-failure": "ci-failure",
  "pr-review-screen": "pr-review",
  "pr-merged-continuation": "pr-merged",
};

/** Only keys declared by the graph are injected at delivery. */
export function workflowForgeInputType(key: string): "string" | "number" | undefined {
  switch (key) {
    case "number": case "commentId": return "number";
    case "prKey": case "url": case "headSha": case "baseRefName": case "baseSha":
    case "project": case "branch": case "kind": case "continuation": return "string";
    default: return undefined;
  }
}

export type WorkflowForgeBinding = {
  kind: "forge";
  enabled: boolean;
  event: WorkflowForgeEvent;
  scope: "all" | "only" | "except";
  projects: string[];
  input: WorkflowValues;
};
export type WorkflowForgeMatch = {
  actor: { backend: AppServerBackendKind; threadId: string };
  slug: string;
  version: number;
  revision: number;
  since: number;
  values: WorkflowValues;
  binding: WorkflowForgeBinding;
};
export type WorkflowBinding = { enabled: boolean; input: WorkflowValues } & (
  | WorkflowForgeBinding
  | { kind: "schedule"; schedule: AutomationScheduleDefinition }
  | { kind: "turn_completed"; turnId: string }
);
export type WorkflowInbound = {
  /** Owner-derived provider identity for deduplication, never a graph argument. */
  sourceKey?: string;
  platform: string;
  connectionId?: string;
  conversationId: string;
  actorId: string;
  text: string;
  id: string;
};

export type WorkflowEventRule = { enabled: boolean; input: WorkflowValues; cooldownMs?: number } & (
  | WorkflowCatalogRule
  | (Omit<WorkflowInbound, "text" | "id" | "sourceKey"> & { kind: "inbound_message"; prefix?: string })
  | { kind: "turn_completed"; turnId: string }
);

export function workflowEventKey(rule: WorkflowEventRule) {
  if (rule.kind === "event") return JSON.stringify([rule.kind, rule.eventName]);
  return JSON.stringify(rule.kind === "turn_completed" ? [rule.kind, rule.turnId]
    : [rule.kind, rule.platform, rule.connectionId, rule.conversationId, rule.actorId]);
}

export type WorkflowSetup = {
  triggers?: WorkflowEventRule[];
  version: number;
  revision: number;
  values: WorkflowValues;
  binding?: WorkflowBinding;
  nextAt?: number;
  delivered?: boolean;
};
export type WorkflowConnector = {
  nodeIds: string[];
  slug: string;
  revision: string;
  version?: number;
  unavailable?: boolean;
  grants: (ScriptConnectorGrant & { state: "selected" | "not_selected" | "role_denied" | "unknown" })[];
};
export type WorkflowPreview = WorkflowSetup & {
  connectors?: WorkflowConnector[];
  connectorsUnavailable?: boolean;
  schema: WorkflowSchema;
  effective: WorkflowValues;
  missing: string[];
  valid: boolean;
  scope: "agent";
  activeVersion?: number;
  latestVersion?: number;
  priorBinding?: boolean;
  priorTriggers?: WorkflowEventRule[];
  priorTriggersVersion?: number;
  eventTest?: { matched: boolean; index?: number; inputs?: string[] };
  priorForge?: WorkflowForgeBinding;
  priorForgeValues?: WorkflowValues;
  /** Uncommitted Git Settings import. Pass its revision back on the first save. */
  legacy?: { revision: string; invalid: string[] };
  availability: {
    tasks?: boolean;
    events?: boolean;
    inbound_message?: boolean;
    schedule: boolean;
    turn_completed: boolean;
    scriptPins: boolean;
    forge?: boolean;
    /** Presence only, when previewing a resolver that requires the owner check. */
    databaseMigrationCheck?: boolean;
  };
  history: { revision: number; version: number; at: number; action: string }[];
};
export type WorkflowTaskStatus = "dispatching" | "running" | "completed" | "failed" | "timeout"
  | "cancelled" | "redirected_to_todo" | "unknown";
export type WorkflowTaskDetail = {
  modelRoute?: import("./turn-routing").FactoryRouteTrace;
  taskId: string;
  status: WorkflowTaskStatus;
  runId: string;
  stepId: string;
  /** One-based visit to this node within the pinned run. */
  iteration: number;
  /** Zero-based position in the original input, independent of admission order. */
  itemIndex: number;
  version: number;
  deadline: number;
  turn?: { backend: AppServerBackendKind; threadId: string; turnId: string };
  redirectedToTodo?: true;
  todoId?: string;
};

/** Read-only explanation of a manual launch. No prompts, arguments, credentials or script source. */
export type WorkflowRunPreview = {
  rows: {
    node: string;
    script?: Required<ScriptPin> & { slug: string; pinned: boolean };
    service?: { action?: string; objectVersion?: number };
    retry?: import("./workflow-graph").WorkflowRetry;
    tools?: string[];
    denied?: string[];
    template?: string;
    prompt?: PromptSelection & { skipped?: boolean };
    literal?: boolean;
    selector?: string;
    worker?: string;
    route?: {
      backend: string;
      model?: string;
      effort?: string;
      source?: string;
      candidates?: string[];
      chosen?: number;
      skipped?: number[];
    };
    runtimeModel?: boolean;
    unavailable?: string[];
  }[];
  incomplete: boolean;
};

export type WorkflowDesktopRequest = {
  operation: "workflow_forge_routing" | "workflow_receipt_check" | "workflow_event_endpoint" | "workflow_task_get" | "workflow_task_cancel" | "workflow_pr_runs" | "workflow_list" | "workflow_get" | "workflow_setup" | "workflow_runs" | "workflow_trigger"
    | "workflow_cancel" | "workflow_retry" | "workflow_validate" | "workflow_versions"
    | "workflow_copy" | "workflow_upsert" | "workflow_patch_node" | "workflow_run_preview";
  actor?: { backend: AppServerBackendKind; threadId: string };
  args: WorkflowValues;
};

function check(condition: unknown, key: string): asserts condition {
  if (!condition) throw new Error("Invalid workflow setup field " + key);
}

function plainText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !!value.trim();
}

export function validateSetupSchema(schema: WorkflowSchema, keyOf: (key: string) => string) {
  check(Object.keys(schema).length <= 64, "count");
  for (const [key, field] of Object.entries(schema)) {
    keyOf(key);
    check(field && typeof field === "object" && Object.keys(field).every(k =>
      ["type", "label", "description", "required", "default", "min", "max", "choices", "format"].includes(k)), key);
    check(plainText(field.label, 100) && !isSecretFieldName(key)
      && (field.type === "apiKeyRef" || !isSecretFieldLabel(field.label))
      && (field.description === undefined || plainText(field.description, 512))
      && (field.required === undefined || typeof field.required === "boolean"), key);
    const { min, max, type, choices, format } = field;
    check(format === undefined || (type === "string" && (format === "prompt" || format === "selector")), key);
    check(["string", "number", "integer", "boolean", "choice", "scriptRef", "agentRef", "apiKeyRef"].includes(type), key);
    for (const limit of [min, max]) {
      if (limit === undefined) continue;
      check(Number.isFinite(limit) && (type === "number" || (Number.isSafeInteger(limit)
        && (type === "integer" || (type === "string" && limit >= 0 && limit <= 4096)))), key);
    }
    check(min === undefined || max === undefined || min <= max, key);
    check(type === "choice" ? Array.isArray(choices) && choices.length > 0 && choices.length <= 64
      && choices.every(v => plainText(v, 128)) && new Set(choices).size === choices.length : choices === undefined, key);
    if (field.default !== undefined) checkValue(key, field, field.default);
  }
}

function checkValue(key: string, field: WorkflowField, value: unknown) {
  const { type, min = -Infinity, max = Infinity } = field;
  switch (type) {
    case "boolean": return check(typeof value === "boolean", key);
    case "choice": return check(typeof value === "string" && field.choices?.includes(value), key);
    case "number": case "integer":
      return check(typeof value === "number" && Number.isFinite(value) && (type !== "integer" || Number.isSafeInteger(value))
        && value >= min && value <= max, key);
    case "string":
      return check(typeof value === "string" && value.length <= 4096 && value.length >= min && value.length <= max
        && (!field.required || value.trim())
        && (field.format !== "prompt" || isSavedPromptName(value))
        && (field.format !== "selector" || isTurnRouteSelector(value)), key);
    default:
      // References carry identifiers only. They never read a file or resolve a credential.
      return check(typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(value)
        && !/^(sk-|gh[pousr]_|github_pat_|AKIA)/i.test(value), key);
  }
}

export function effectiveSetup(schema: WorkflowSchema, values: WorkflowValues) {
  const missing: string[] = [];
  const effective: WorkflowValues = {};
  for (const key of Object.keys(values)) check(Object.hasOwn(schema, key), "unknown");
  for (const [key, field] of Object.entries(schema)) {
    const value = Object.hasOwn(values, key) ? values[key] : field.default;
    if (value === undefined) {
      if (field.required) missing.push(key);
    } else {
      checkValue(key, field, value);
      effective[key] = value;
    }
  }
  return { effective, missing };
}

/** Captured by the owner at admission, never from graph arguments. */
export type WorkflowOriginReceipt = {
  prKey?: string;
  headSha?: string;
  prOwner?: NonNullable<WorkflowDesktopRequest["actor"]>;
  feedbackRevision?: string;
  forgeProvider?: "github" | "gitlab";
  forgeHost?: string;
};

export type WorkflowStepLinks = {
  parentSeq?: number;
  childSeq?: number;
  script?: WorkflowPin & { slug: string };
  verificationRevision?: string;
};

export type WorkflowRunInfo = WorkflowOriginReceipt & {
  attempt?: number;
  completion?: string;
  slug: string; id: string; version: number; node: string; count: number; micros: number;
  exit?: string; status: string; error?: string; source?: string; setupRevision?: number; retryOf?: string;
  retryFrom?: "entry" | "failed_step";
  rootNode?: string;
  activeChild?: { slug: string; version: number; node: string; seq?: number };
  failedStepRetry?: boolean;
};
export type WorkflowPrRun = Pick<WorkflowRunInfo, "id" | "slug" | "version" | "status" | "headSha">
  & { actor: NonNullable<WorkflowDesktopRequest["actor"]> };

export type WorkflowReceipt = {
  beforeSeq?: number;
  proposal?: string;
  runs: WorkflowRunInfo[];
  retries?: { id: string; status: string }[];
  spend?: { measured: number; promptCacheSavedMicros?: number; estimated: number; saved: number; baseline: string };
  steps?: (WorkflowStepLinks & {
    seq: number; slug: string; version: number; node: string; status: string; started: number;
    inputPreview?: string; outputPreview?: string; answerStatus?: "valid" | "invalid";
    iteration?: number; deadline?: number; replayedFrom?: string;
    attempt?: number; retryOfSeq?: number; retryAt?: number;
    prompts?: import("./prompt-template").PromptReceipt[];
    micros: number; port?: string; recovered?: number; inputShape?: string; outputShape?: string;
    routes?: import("./turn-routing").TurnRouteDecision[];
    accounting?: {
      scriptSteps?: import("./scripts").ScriptStepReceipt[];
      taskId?: string; taskStatus?: string; itemIndex?: number; replayed?: boolean;
      turn?: { backend?: AppServerBackendKind; threadId: string; turnId: string };
      measuredMicros: number;
      promptCacheSavedMicros?: number;
      estimatedMicros: number;
      requested?: {
        scriptRevision?: string;
        renderedSha256?: string;
        template?: string;
        selector?: string;
        backend?: string;
        model?: string;
        reasoningEffort?: string;
        effective?: { backend: string; model: string; reasoningEffort?: string; skipped?: string[] };
      };
    }[];
  })[];
};
