import { estimateTokenUsageCost } from "@pwragent/shared/token-usage-pricing";
import type { BackendLaunchpadOptions } from "@pwragent/shared/contracts/backend";
import { findOfferedModelOption, modelMenuEntryProviderId } from "@pwragent/shared/model-menu";
import {
  routeActionFields,
  type StoredTurnRoutingRule,
  type TurnRouteContext,
  type TurnRouteDecision,
  type TurnRouteTarget,
  type TurnRoutingRule,
} from "@pwragent/shared/turn-routing";

export interface TurnRoutingStorage {
  list(): readonly StoredTurnRoutingRule[];
  get(id: string): StoredTurnRoutingRule | undefined;
  upsert(rule: TurnRoutingRule): StoredTurnRoutingRule;
  delete(id: string): boolean;
  record(decision: TurnRouteDecision, threadId: string): void;
  recordDownshift?(rule: string, turn: { backend: string; threadId: string; turnId: string }): void;
}

export type RoutingCapabilities = BackendLaunchpadOptions & {
  eligibleKeyIds?: ReadonlySet<string>;
  allowBackendChange?: boolean;
  fastAllowed?: boolean;
};

const effortOrder = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

export function isRoutingDownshift({ original, effective }: TurnRouteDecision) {
  const before = effortOrder.indexOf(original.reasoningEffort ?? "");
  const after = effortOrder.indexOf(effective.reasoningEffort ?? "");
  if (original.model !== effective.model || original.backend !== effective.backend) {
    const price = (target: TurnRouteTarget) => estimateTokenUsageCost({
      model: target.model, serviceTier: target.serviceTier, uncachedInputTokens: 1000,
      cachedInputTokens: 0, outputTokens: 1000,
    })?.totalCostMicros;
    const from = price(original);
    const to = price(effective);
    return from !== undefined && to !== undefined && to < from;
  }
  return (after >= 0 && after < before)
    || (["priority", "fast"].includes(original.serviceTier ?? "")
      && !["priority", "fast"].includes(effective.serviceTier ?? ""));
}

// Project predicates may only lower a known effort. A project cannot opt
// itself into a more expensive model, a different endpoint or another key.
export function checkRouteScope(rule: TurnRoutingRule): boolean {
  return !rule.match.projectKey || Object.keys(rule.set).every((field) => field === "reasoningEffort");
}

export function matchingTurnRules(context: TurnRouteContext, rules: readonly StoredTurnRoutingRule[]) {
  return rules.filter(({ match, enabled }) => enabled && Object.entries(match)
    .every(([key, value]) => context[key as keyof TurnRouteContext] === value))
    .sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// Index each rule once by a required predicate. Prefer selective fields
// over a shared backend. Always check the remaining predicates and sort
// across buckets with the same matcher used by one-off previews.
export function indexTurnRules(rules: readonly StoredTurnRoutingRule[]) {
  const all: StoredTurnRoutingRule[] = [];
  const fields = ["projectKey", "role", "stepKind", "model", "callerKind", "backend", "reasoningEffort", "serviceTier"] as const;
  const buckets = new Map<typeof fields[number], Map<string, StoredTurnRoutingRule[]>>();
  for (const rule of rules) {
    if (!rule.enabled) continue;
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
  if (!matched.length) return result;
  const reject = (reason: string): TurnRouteDecision => ({ ...result, auditReason: "rejected", diagnostics: [reason] });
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
  const reason = invalidTarget(original, target, caps);
  if (reason) return reject(reason);
  const changed = routeActionFields.some((field) => original[field] !== target[field]);
  return { ...result, effective: target, changed, auditReason: changed ? "routed" : "unchanged" };
}
