import { isLightweightHelperModel } from "@pwragent/shared/helper-models";
import { estimateTokenUsageCost } from "@pwragent/shared/token-usage-pricing";
import type { BackendLaunchpadOptions } from "@pwragent/shared/contracts/backend";
import { findOfferedModelOption, modelMenuEntryProviderId } from "@pwragent/shared/model-menu";
import {
  routeActionFields, routeMatchFields,
  type StoredTurnRoutingRule,
  type TurnRouteContext,
  type TurnRouteDecision,
  type TurnRouteTarget,
  type TurnRouteSelection,
  type TurnRoutingRule,
} from "@pwragent/shared/turn-routing";

export interface TurnRoutingStorage {
  list(): readonly StoredTurnRoutingRule[];
  get(id: string): StoredTurnRoutingRule | undefined;
  /** Compare the revision in the write transaction. Zero means create only. */
  upsert(rule: TurnRoutingRule, expectedVersion?: number): StoredTurnRoutingRule;
  delete(id: string, expectedVersion?: number): boolean;
  recentSelections?(): import("@pwragent/shared/turn-routing").FactoryRouteReceipt[];
  record(decision: TurnRouteDecision, threadId: string): void;
  recordDownshift?(rule: string, turn: { backend: string; threadId: string; turnId: string }): void;
}

export function checkRoutingVersion(current: number | undefined, expected: unknown): number | undefined {
  if (expected === undefined) return;
  if (typeof expected !== "number" || !Number.isSafeInteger(expected) || expected !== (current ?? 0)) {
    throw new Error("Routing rule changed. Reload it before editing.");
  }
  return expected;
}

export type RoutingCapabilities = BackendLaunchpadOptions & {
  eligibleKeyIds?: ReadonlySet<string>;
  allowBackendChange?: boolean;
  fastAllowed?: boolean;
  requireOfferedModel?: boolean;
};

const effortOrder = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

export function isRoutingDownshift({ original, effective }: TurnRouteDecision) {
  const before = effortOrder.indexOf(original.reasoningEffort ?? "");
  const after = effortOrder.indexOf(effective.reasoningEffort ?? "");
  if (original.model !== effective.model || original.backend !== effective.backend
    || original.serviceTier !== effective.serviceTier) {
    const price = (target: TurnRouteTarget) => estimateTokenUsageCost({
      model: target.model, serviceTier: target.serviceTier, uncachedInputTokens: 1000,
      cachedInputTokens: 0, outputTokens: 1000,
    })?.totalCostMicros;
    const from = price(original);
    const to = price(effective);
    return from !== undefined && to !== undefined && to < from;
  }
  return after >= 0 && after < before;
}

// Project predicates may only lower a known effort. A project cannot opt
// itself into a more expensive model, a different endpoint or another key.
export function checkRouteScope(rule: TurnRoutingRule): boolean {
  if (rule.factory) return false; // Factory preferences never authorize ordinary turn settings.
  return !rule.match.projectKey || Object.keys(rule.set).every((field) => field === "reasoningEffort");
}

export function matchingTurnRules(context: TurnRouteContext, rules: readonly StoredTurnRoutingRule[]) {
  return rules.filter(({ match, enabled, factory }) => !factory && enabled && Object.entries(match)
    .every(([key, value]) => context[key as keyof TurnRouteContext] === value))
    .sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// Index each rule once by a required predicate. Prefer selective fields
// over a shared backend. Always check the remaining predicates and sort
// across buckets with the same matcher used by one-off previews.
export function indexTurnRules(rules: readonly StoredTurnRoutingRule[]) {
  const all: StoredTurnRoutingRule[] = [];
  const fields = ["selector", "projectKey", "role", "provenance", "stepKind", "model", "callerKind", "backend", "reasoningEffort", "serviceTier"] as const;
  const buckets = new Map<typeof fields[number], Map<string, StoredTurnRoutingRule[]>>();
  for (const rule of rules) {
    if (rule.factory || !rule.enabled) continue;
    const field = fields.find((key) => rule.match[key] !== undefined);
    if (!field) {
      all.push(rule);
      continue;
    }
    const value = rule.match[field]!;
    const byValue = buckets.get(field) ?? new Map<string, StoredTurnRoutingRule[]>();
    const group = byValue.get(value) ?? [];
    group.push(rule);
    byValue.set(value, group);
    buckets.set(field, byValue);
  }
  return (context: TurnRouteContext) => {
    const candidates = [...all];
    for (const [field, byValue] of buckets) {
      const value = context[field];
      if (value !== undefined) candidates.push(...(byValue.get(value) ?? []));
    }
    return matchingTurnRules(context, candidates);
  };
}

// The host needs the destination before it can supply catalog and vault
// capabilities. Only inherited credentials are tied to the source backend.
export function turnRouteDestination(original: TurnRouteTarget, matched: readonly StoredTurnRoutingRule[]) {
  const backend = matched.find((rule) => rule.set.backend)?.set.backend ?? original.backend;
  const credential = matched.find((rule) => rule.set.apiKeyId || rule.set.authProfileId)?.set
    ?? (backend === original.backend ? original : undefined);
  return {
    backend,
    ...(credential?.apiKeyId ? { apiKeyId: credential.apiKeyId } : {}),
    ...(credential?.authProfileId ? { authProfileId: credential.authProfileId } : {}),
  };
}

function invalidTarget(original: TurnRouteTarget, target: TurnRouteTarget, caps: RoutingCapabilities) {
  if (original.backend !== target.backend && !caps.allowBackendChange) return "Backend is pinned to this thread.";
  if (target.authProfileId) return "This runtime does not support auth profile overrides.";
  if (target.apiKeyId && !caps.eligibleKeyIds?.has(target.apiKeyId)) return "Vault key is unavailable for this provider.";
  const models = caps.models ?? [];
  const model = findOfferedModelOption(models, target.model);
  if (!model) return "Target model is not in the backend catalog.";
  const oldModel = findOfferedModelOption(models, original.model);
  if (target.backend === "codex" && modelMenuEntryProviderId(model) !== (oldModel && modelMenuEntryProviderId(oldModel))) {
    return "Cannot switch provider endpoints.";
  }
  if (target.reasoningEffort && (!model.supportsReasoning
    || !(model.reasoningEfforts ?? caps.reasoningEfforts)?.includes(target.reasoningEffort))) {
    return "Reasoning effort is not supported by the target model.";
  }
  if (target.serviceTier) {
    const fast = ["fast", "priority", "ultrafast"].includes(target.serviceTier);
    if (target.backend !== "codex" || (fast && caps.fastAllowed === false)
      || !(model.serviceTiers?.includes(target.serviceTier)
        || (model.supportsFast && ["priority", "fast"].includes(target.serviceTier))
        || (!fast && caps.serviceTiers?.includes(target.serviceTier)))) return "Unsupported service tier.";
  }
  return undefined;
}

/** pre.turn.route: predicates see only the original request. Highest priority
 * wins each field independently, with a single winner for both credential
 * forms. Validate the combined tuple before applying any changes. */
export function resolveTurnRoute(
  context: TurnRouteContext,
  rules: readonly StoredTurnRoutingRule[],
  caps: RoutingCapabilities,
): TurnRouteDecision {
  const original: TurnRouteTarget = { backend: context.backend };
  for (const field of routeActionFields) {
    if (context[field] !== undefined) Object.assign(original, { [field]: context[field] });
  }
  const matched = matchingTurnRules(context, rules);
  const result: TurnRouteDecision = {
    original, effective: original, matchedRuleIds: matched.map(({ id }) => id),
    matchedRules: matched.map(({ id, version }) => ({ id, version })),
    changed: false, auditReason: "no_match", diagnostics: [],
  };
  const reject = (reason: string): TurnRouteDecision => ({ ...result, auditReason: "rejected", diagnostics: [reason] });
  const script = context.callerKind === "script";
  const prompt = script && context.stepKind === "prompt";
  if (script && (original.apiKeyId || original.authProfileId || matched.some(r => r.set.apiKeyId || r.set.authProfileId))) {
    return reject("Script calls cannot select credentials.");
  }
  if (prompt && (original.serviceTier || matched.some(r => r.set.serviceTier))) {
    return reject("Script prompts cannot select a service tier.");
  }
  if (!caps.requireOfferedModel && !matched.length && !(prompt && context.selector)) return result;
  if (!matched.every(checkRouteScope)) return reject("Project rules can only lower effort.");
  const effortWinner = matched.find((rule) => rule.set.reasoningEffort);
  if (effortWinner?.match.projectKey) {
    const profile = matched.find((rule) => !rule.match.projectKey && rule.set.reasoningEffort);
    const ceiling = profile?.set.reasoningEffort ?? original.reasoningEffort;
    const next = effortOrder.indexOf(effortWinner.set.reasoningEffort ?? "");
    if (next < 0 || next > effortOrder.indexOf(ceiling ?? "")) {
      return reject("Project effort exceeds the profile ceiling.");
    }
  }
  const target: TurnRouteTarget = turnRouteDestination(original, matched);
  for (const field of ["model", "reasoningEffort", "serviceTier"] as const) {
    const value = matched.find((rule) => rule.set[field] !== undefined)?.set[field] ?? original[field];
    if (value !== undefined) target[field] = value;
  }
  // Only an omitted model can fall back. Never silently route around a
  // rejected explicit target or retry a failed provider call.
  if (prompt && context.selector && !target.model) {
    const fallback: NonNullable<TurnRouteDecision["fallback"]> = { skipped: [], omitted: 0 };
    for (const model of caps.models ?? []) {
      // The original has no model. A one-entry catalog gives the same
      // validation without searching the entire catalog per candidate.
      const candidate = { ...target, model: model.id };
      const reason = isLightweightHelperModel(model.id)
        ? invalidTarget(original, candidate, { ...caps, models: [model] })
        : "Not a lightweight model.";
      if (!reason) {
        fallback.chosen = model.id;
        return { ...result, effective: candidate, changed: true, auditReason: "fallback", fallback };
      }
      if (fallback.skipped.length < 8) fallback.skipped.push({ model: model.id, reason });
      else fallback.omitted++;
    }
    return {
      ...reject("No eligible lightweight model for this script prompt. Choose a model or change the rule."),
      fallback,
    };
  }
  const reason = invalidTarget(original, target, caps);
  if (reason) return reject(reason);
  if (!matched.length) return result;
  const changed = routeActionFields.some((field) => original[field] !== target[field]);
  return { ...result, effective: target, changed, auditReason: changed ? "routed" : "unchanged" };
}

// Explain only the named plan and rules that actually matched. Never expose
// credential values, other projects' paths, or unrelated selectors here.
export function explainTurnRoute(
  context: TurnRouteContext,
  rules: readonly StoredTurnRoutingRule[],
  decision: TurnRouteDecision,
): TurnRouteSelection {
  const { selector, provenance, callerKind, role, stepKind } = context;
  const byId = new Map(rules.map(rule => [rule.id, rule]));
  const chosen: TurnRouteSelection["chosen"] = [];
  const skipped: TurnRouteSelection["skipped"] = [];
  const taken = new Set<string>();
  for (const { id, version } of decision.matchedRules) {
    const rule = byId.get(id)!;
    const fields = routeActionFields.filter(field => rule.set[field] !== undefined);
    if (decision.auditReason === "rejected") {
      skipped.push({ id, version, fields, reason: "rejected" });
      continue;
    }
    const wins: string[] = [];
    const loses: string[] = [];
    for (const field of fields) {
      const key = field === "apiKeyId" || field === "authProfileId" ? "credential" : field;
      (taken.has(key) ? loses : wins).push(field);
      taken.add(key);
    }
    if (wins.length) chosen.push({ id, version, fields: wins });
    if (loses.length) skipped.push({ id, version, fields: loses, reason: "shadowed" });
  }
  for (const { id, version, enabled, match } of rules) {
    if (!selector || match.selector !== selector) continue;
    if (!enabled) skipped.push({ id, version, fields: [], reason: "disabled" });
    else {
      const fields = routeMatchFields.filter(key => match[key] !== undefined && match[key] !== context[key]);
      if (fields.length) skipped.push({ id, version, fields, reason: "mismatch" });
    }
  }
  const modelSource = decision.auditReason === "rejected" ? "rejected"
    : decision.auditReason === "fallback" ? "catalog"
    : taken.has("model") ? "rule" : context.model ? "request" : "default";
  return { selector, provenance, callerKind, role, stepKind, modelSource, chosen, skipped };
}

export type FactoryWindow = {
  window: string;
  backend: string;
  name: string;
  observedAt: number;
  resetAt: number;
  usedPercent: number;
};
export const FACTORY_USAGE_TTL_MS = 15 * 60_000;

export function factoryWindowProblem(row: FactoryWindow | undefined, now: number) {
  if (!row) return "Window unavailable or account changed.";
  if (!Number.isSafeInteger(row.observedAt) || row.observedAt <= 0 || row.observedAt > now
    || !Number.isSafeInteger(row.resetAt) || row.resetAt <= row.observedAt
    || !Number.isFinite(row.usedPercent) || row.usedPercent < 0 || row.usedPercent > 100) return "Invalid usage observation.";
  if (now >= row.resetAt || now - row.observedAt >= FACTORY_USAGE_TTL_MS) return "Stale usage observation.";
}

export function factoryPreferenceProblem(
  rule: StoredTurnRoutingRule, context: TurnRouteContext, now: number, windows: ReadonlyMap<string, FactoryWindow>,
) {
  if (!rule.enabled) return "Disabled.";
  if (!rule.factory || !Number.isSafeInteger(now)) return "Unavailable.";
  if (rule.match.projectKey !== context.projectKey || (rule.match.role && context.role !== rule.match.role)
    || (rule.match.stepKind && context.stepKind !== rule.match.stepKind)) return "Scope mismatch.";
  const { startsAt, expiresAt, usage } = rule.factory;
  if (now < startsAt) return "Scheduled.";
  if (now >= expiresAt) return "Expired.";
  if (!usage) return;
  if (usage.condition === "until_reset" && now >= usage.resetAt) return "Reset deadline reached.";
  const row = windows.get(usage.window);
  const issue = factoryWindowProblem(row, now);
  if (issue || !row) return issue;
  // Waiting out a deadline never proves a reset. Require a newer window
  // and an actual observation from that window on this same account.
  if (usage.condition === "after_reset" && (row.observedAt < usage.resetAt || row.resetAt <= usage.resetAt)) {
    return "Waiting for a verified reset.";
  }
  if (usage.condition === "until_reset" && row.resetAt !== usage.resetAt) return "Usage window changed.";
  if (usage.belowPercent !== undefined && row.usedPercent >= usage.belowPercent) return "Usage at or above threshold.";
}
