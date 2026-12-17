import type { AutomationScheduleDefinition } from "./contracts/automations";
import type { AppServerBackendKind } from "./contracts/normalized-app-server";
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
};
export type WorkflowSchema = Record<string, WorkflowField>;
export type WorkflowValues = Record<string, unknown>;
export type WorkflowPin = {
  revision: string;
  scope?: "agent" | "profile" | "builtin" | "repository";
  version?: number;
  sourceHash?: string;
};
export type WorkflowBinding = { enabled: boolean; input: WorkflowValues } & (
  | { kind: "schedule"; schedule: AutomationScheduleDefinition }
  | { kind: "turn_completed"; turnId: string }
);
export type WorkflowSetup = {
  version: number;
  revision: number;
  values: WorkflowValues;
  binding?: WorkflowBinding;
  nextAt?: number;
  delivered?: boolean;
};
export type WorkflowPreview = WorkflowSetup & {
  schema: WorkflowSchema;
  effective: WorkflowValues;
  missing: string[];
  valid: boolean;
  scope: "agent";
  activeVersion?: number;
  priorBinding?: boolean;
  availability: { schedule: boolean; turn_completed: boolean; scriptPins: boolean };
  history: { revision: number; version: number; at: number; action: string }[];
};
export type WorkflowDesktopRequest = {
  operation: "workflow_list" | "workflow_get" | "workflow_setup" | "workflow_runs" | "workflow_trigger"
    | "workflow_cancel" | "workflow_retry" | "workflow_validate" | "workflow_versions";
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
      ["type", "label", "description", "required", "default", "min", "max", "choices"].includes(k)), key);
    check(plainText(field.label, 100) && !isSecretFieldName(key)
      && (field.type === "apiKeyRef" || !isSecretFieldLabel(field.label))
      && (field.description === undefined || plainText(field.description, 512))
      && (field.required === undefined || typeof field.required === "boolean"), key);
    const { min, max, type, choices } = field;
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
        && (!field.required || value.trim()), key);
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

export type WorkflowRunInfo = {
  slug: string; id: string; version: number; node: string; count: number; micros: number;
  exit?: string; status: string; error?: string; source?: string; setupRevision?: number; retryOf?: string;
};
export type WorkflowReceipt = {
  runs: WorkflowRunInfo[];
  spend?: { measured: number; estimated: number; saved: number; baseline: string };
  steps?: {
    seq: number; slug: string; version: number; node: string; status: string; started: number;
    micros: number; port?: string; recovered?: number; inputShape?: string; outputShape?: string;
    accounting?: { turn?: { threadId: string; turnId: string }; measuredMicros: number; estimatedMicros: number }[];
  }[];
};
