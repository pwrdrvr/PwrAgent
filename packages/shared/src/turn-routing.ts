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
  selection?: TurnRouteSelection;
  /** First compatible model in catalog order, with a bounded rejection trace. */
  fallback?: { chosen?: string; skipped: { model: string; reason: string }[]; omitted: number };
  original: TurnRouteTarget;
  effective: TurnRouteTarget;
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
  const obj = routeObject(input, ["id", "priority", "enabled", "match", "set"]);
  const priority = obj.priority === undefined ? 0 : obj.priority;
  const enabled = obj.enabled === undefined ? true : obj.enabled;
  const match = parseFields(obj.match, routeMatchFields);
  const set = parseFields(obj.set, routeActionFields);
  if (!Number.isSafeInteger(priority) || typeof priority !== "number" || typeof enabled !== "boolean"
    || !Object.keys(set).length || (set.apiKeyId && set.authProfileId)) {
    throw new Error("Invalid routing rule.");
  }
  return { id: routeId(obj.id), priority, enabled, match, set };
}

export type FactoryRoutingRequest =
  | { action: "list" }
  | { action: "upsert"; rule: TurnRoutingRule; expectedVersion?: number }
  | { action: "delete"; id: string; expectedVersion?: number }
  | { action: "preview"; context: TurnRouteContext; rule?: TurnRoutingRule };

export type FactoryRoutingResult = { rules: StoredTurnRoutingRule[]; decision?: TurnRouteDecision };
