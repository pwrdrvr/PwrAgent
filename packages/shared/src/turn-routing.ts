import { API_KEY_ID_PATTERN } from "./api-keys";
import { isAppServerBackendKind } from "./contracts/navigation";
import type { AppServerBackendKind } from "./contracts/normalized-app-server";

export type TurnRouteTarget = {
  backend: AppServerBackendKind;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  apiKeyId?: string;
  authProfileId?: string;
};

export type FactoryModel = Pick<TurnRouteTarget, "backend" | "reasoningEffort" | "serviceTier"> & {
  model: string;
  fastMode?: boolean;
};
export type FactoryWorker = { kind: "worker"; agent: string } | { kind: "role"; role: string } | { kind: "unassigned" };
export type FactorySelection = {
  worker?: FactoryWorker;
  model?: { kind: "concrete"; target: FactoryModel } | { kind: "profile"; name: string }
    | { kind: "group"; members: FactoryModel[] };
  reason?: string;
};
export type FactoryDefaults = Partial<Record<"repository" | "role" | "engine" | "provider", TurnRouteTarget>>;
export type ModelRefusal = "overloaded" | "rate_limited" | "model_unavailable";
export type ModelFailure = {
  index: number;
  target: FactoryModel;
  reason: ModelRefusal | "unconfirmed" | "cancelled";
};
export type FactoryRouteTrace = {
  /** Only the owner can advance a dispatch. These fields are audit data. */
  dispatchId?: string;
  failures?: ModelFailure[];
  stopped?: "exhausted" | "blocked" | "unconfirmed" | "cancelled";
  requested: FactorySelection;
  worker: FactoryWorker;
  source: keyof FactoryDefaults | "caller" | "rule";
  defaults: FactoryDefaults;
  phase: "preview" | "dispatch";
  candidates?: FactoryModel[];
  chosenIndex?: number;
  skipped: { index: number; target: FactoryModel; reason: string }[];
  hops: number[];
  itemIndex?: number;
};

export type TurnRouteTags = {
  selector?: string;
  provenance?: string;
  callerKind?: string;
  role?: string;
  stepKind?: string;
  projectKey?: string;
};

export type TurnRouteContext = TurnRouteTarget & TurnRouteTags;
export type TurnRouteMatch = Partial<Omit<TurnRouteContext, "apiKeyId" | "authProfileId">>;
export type TurnRouteAction = Partial<TurnRouteTarget>;
export type TurnRoutingRule = {
  id: string;
  priority: number;
  enabled: boolean;
  match: TurnRouteMatch;
  set: TurnRouteAction;
  group?: FactoryModel[];
};
export type StoredTurnRoutingRule = TurnRoutingRule & { version: number };

type RuleContribution = { id: string; version: number; fields: string[] };

export type TurnRouteSelection = Omit<TurnRouteTags, "projectKey"> & {
  modelSource: "rule" | "catalog" | "request" | "default" | "rejected";
  chosen: RuleContribution[];
  skipped: (RuleContribution & { reason: "disabled" | "mismatch" | "shadowed" | "rejected" })[];
};

export type TurnRouteDecision = {
  /** Snapshot explanation for dry runs and script inference. */
  trace?: FactoryRouteTrace;
  selection?: TurnRouteSelection;
  /** First compatible model in catalog order, with a bounded rejection trace. */
  fallback?: { chosen?: string; skipped: { model: string; reason: string }[]; omitted: number };
  original: TurnRouteTarget;
  effective: TurnRouteTarget & { fastMode?: boolean };
  matchedRuleIds: string[];
  matchedRules: { id: string; version: number }[];
  changed: boolean;
  auditReason: "no_match" | "fallback" | "unchanged" | "routed" | "rejected";
  diagnostics: string[];
};

export const routeMatchFields = [
  "backend", "model", "reasoningEffort", "serviceTier", "role", "stepKind", "projectKey", "callerKind", "selector", "provenance",
] as const;
export const routeActionFields = [
  "backend", "model", "reasoningEffort", "serviceTier", "apiKeyId", "authProfileId",
] as const;

// Reject unknown fields rather than silently broadening a misspelled predicate.
// Errors deliberately never include input text, including property names.
export function routeObject(input: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(input))
    || Object.keys(input).some((key) => !fields.includes(key))) {
    throw new Error("Invalid routing fields.");
  }
  return input as Record<string, unknown>;
}

export function routeId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(value) || secretLike(value)) {
    throw new Error("Invalid routing identifier.");
  }
  return value;
}

function secretLike(value: string): boolean {
  return /(?:\bsk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|eyJ[A-Za-z0-9_-]{6}|bearer\s)/i.test(value);
}

function parseFields(input: unknown, fields: readonly string[]): Partial<TurnRouteContext> {
  const obj = routeObject(input, fields);
  const result: Record<string, string> = {};
  for (const key of fields) {
    if (!Object.hasOwn(obj, key)) continue;
    const value = obj[key];
    if (typeof value !== "string" || !value || secretLike(value)
      || (key === "backend" && !isAppServerBackendKind(value))
      || (key === "apiKeyId" && !API_KEY_ID_PATTERN.test(value))
      || (key === "projectKey"
        ? value.length > 512 || Array.from(value).some((char) => char.charCodeAt(0) < 32)
        : !/^[a-zA-Z0-9@][a-zA-Z0-9@._:/[\]-]{0,159}$/.test(value))) {
      throw new Error("Invalid routing value or vault reference.");
    }
    result[key] = value;
  }
  return result;
}

export function isTurnRouteSelector(selector: string): boolean {
  try {
    parseFields({ selector }, ["selector"]);
    return true;
  } catch {
    return false;
  }
}

export function parseTurnRouteContext(input: unknown): TurnRouteContext {
  const context = parseFields(input, [...routeMatchFields, "apiKeyId", "authProfileId"]);
  if (!context.backend || (context.apiKeyId && context.authProfileId)) throw new Error("Invalid route context.");
  return { ...context, backend: context.backend };
}

export function parseTurnRoutingRule(input: unknown): TurnRoutingRule {
  const obj = routeObject(input, ["id", "priority", "enabled", "match", "set", "group"]);
  const priority = obj.priority === undefined ? 0 : obj.priority;
  const enabled = obj.enabled === undefined ? true : obj.enabled;
  const match = parseFields(obj.match, routeMatchFields);
  const set = parseFields(obj.set, routeActionFields);
  const group = obj.group === undefined ? undefined : parseFactoryGroup(obj.group);
  if (!Number.isSafeInteger(priority) || typeof priority !== "number" || typeof enabled !== "boolean"
    || (group ? !match.selector || !!match.projectKey || !!Object.keys(set).length : !Object.keys(set).length) || (set.apiKeyId && set.authProfileId)) {
    throw new Error("Invalid routing rule.");
  }
  return { id: routeId(obj.id), priority, enabled, match, set, ...(group ? { group } : {}) };
}

export type FactoryRoutingRequest =
  | { action: "list" }
  | { action: "upsert"; rule: TurnRoutingRule; expectedVersion?: number }
  | { action: "delete"; id: string; expectedVersion?: number }
  | { action: "preview"; context: TurnRouteContext; selection?: FactorySelection; rule?: TurnRoutingRule };

export type FactoryRouteReceipt = {
  decision: TurnRouteDecision;
  threadId: string;
  sequence: number;
  createdAt: number;
};
export type FactoryRoutingResult = { recent?: FactoryRouteReceipt[]; rules: StoredTurnRoutingRule[]; decision?: TurnRouteDecision };

const string = { type: "string" };
const object = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "object", additionalProperties: false, properties, required });
const member = object({
  backend: string, model: string, reasoningEffort: string, serviceTier: string, fastMode: { type: "boolean" },
}, ["backend", "model"]);
export const factoryGroupSchema = { type: "array", items: member, minItems: 1, maxItems: 16 };
const variant = (kind: string, fields: Record<string, unknown> = {}) =>
  object({ kind: { type: "string", enum: [kind] }, ...fields }, ["kind", ...Object.keys(fields)]);
export const factorySelectionSchema = object({
  model: { anyOf: [
    variant("concrete", { target: member }), variant("profile", { name: string }),
    variant("group", { members: factoryGroupSchema }),
  ] },
  worker: { anyOf: [variant("worker", { agent: string }), variant("role", { role: string }), variant("unassigned")] },
  reason: { type: "string", minLength: 1, maxLength: 160 },
});

function parseFactoryModel(input: unknown): FactoryModel {
  const { fastMode, ...fields } = routeObject(input, Object.keys(member.properties));
  const { backend, model, ...settings } = parseTurnRouteContext(fields);
  if (!model || (fastMode !== undefined && (typeof fastMode !== "boolean" || settings.serviceTier !== undefined))) {
    throw new Error("Expected a model and at most one speed setting.");
  }
  return { backend, model, ...settings, ...(fastMode === undefined ? {} : { fastMode }) };
}

function parseFactoryGroup(input: unknown): FactoryModel[] {
  if (!Array.isArray(input) || !input.length || input.length > factoryGroupSchema.maxItems) {
    throw new Error("Expected 1–16 ordered models.");
  }
  const members = Array.from(input, parseFactoryModel);
  const seen = new Map<string, number>();
  for (const [index, target] of members.entries()) {
    const key = JSON.stringify([target.backend, target.model, target.reasoningEffort, target.serviceTier, target.fastMode]);
    const previous = seen.get(key);
    if (previous !== undefined) throw Error(`Model ${index + 1} repeats model ${previous + 1}.`);
    seen.set(key, index);
  }
  return members;
}

export function factoryAgent(worker?: FactoryWorker) {
  return worker?.kind === "worker" ? worker.agent : worker?.kind === "role" ? worker.role : undefined;
}

// Callers own provenance. Never accept transport, project, identity or secret
// fields from the guest. Validate every alternative even if the first wins.
export function parseFactorySelection(input: unknown, legacy?: Record<string, unknown>): FactorySelection {
  const { worker, model, reason } = routeObject(input, ["worker", "model", "reason"]);
  if (legacy && ["backend", "model", "reasoningEffort", "serviceTier", "fastMode", "modelOptions", "selector", "role", "target"]
    .some(key => legacy[key] !== undefined)) throw new Error("Conflicting Factory selectors.");
  const result: FactorySelection = {};
  if (worker !== undefined) {
    const { kind } = routeObject(worker, ["kind", "agent", "role"]);
    const value = routeObject(worker, ["kind", ...(kind === "worker" ? ["agent"] : kind === "role" ? ["role"] : [])]);
    if (kind === "worker") result.worker = { kind, agent: routeId(value.agent) };
    else if (kind === "role") result.worker = { kind, role: routeId(value.role) };
    else if (kind === "unassigned") result.worker = { kind };
    else throw new Error("Expected worker, role or unassigned.");
  }
  if (model !== undefined) {
    const { kind } = routeObject(model, ["kind", "target", "name", "members"]);
    if (kind === "concrete") result.model = { kind, target: parseFactoryModel(routeObject(model, ["kind", "target"]).target) };
    else if (kind === "profile") {
      const name = routeObject(model, ["kind", "name"]).name;
      if (typeof name !== "string" || !isTurnRouteSelector(name)) throw Error("Expected a model profile.");
      result.model = { kind, name };
    }
    else if (kind === "group") result.model = { kind, members: parseFactoryGroup(routeObject(model, ["kind", "members"]).members) };
    else throw new Error("Expected concrete model, profile or group.");
  }
  if (reason !== undefined) {
    if (typeof reason !== "string" || !reason.trim() || reason.length > 160 || secretLike(reason)
      || Array.from(reason).some(char => char.charCodeAt(0) < 32)) throw new Error("Invalid selection reason.");
    result.reason = reason;
  }
  return result;
}
