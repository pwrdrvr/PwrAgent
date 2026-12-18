import {
  explainTurnRoute, matchingTurnRules, resolveTurnRoute, turnRouteDestination,
} from "@pwragent/owner-core/turn-routing-engine";
import { findOfferedModelOption } from "@pwragent/shared/model-menu";
import { defaultModelOption, defaultReasoningEffort } from "@pwragent/shared/model-defaults";
import type { BackendLaunchpadOptions } from "@pwragent/shared/contracts/backend";
import {
  factoryAgent, parseFactorySelection, parseTurnRouteContext,
  type FactoryDefaults, type FactoryModel, type FactoryRouteTrace, type FactorySelection,
  type StoredTurnRoutingRule, type TurnRouteContext, type TurnRouteDecision, type TurnRouteTarget,
} from "@pwragent/shared/turn-routing";
import { hasAcpStructuredHelper } from "./app-server/acp-structured-generation";
import { evaluateDesktopProviderAutomationPolicy } from "./settings/provider-automation-policy-service";

type Backend = TurnRouteTarget["backend"];
export type WorkerDefaults = (slug: string, projectKey?: string) => Pick<FactoryDefaults, "repository" | "role">;
export type SelectionPlan = {
  context: TurnRouteContext;
  selection: FactorySelection;
  report?: (decision: TurnRouteDecision) => void;
};

function targetOf(model: FactoryModel): TurnRouteTarget {
  const { fastMode, ...target } = model;
  return fastMode ? { ...target, serviceTier: "priority" } : target;
}

export function groupRule(matches: readonly StoredTurnRoutingRule[]) {
  return matches.find(rule => rule.group || rule.set.model)?.group;
}

// Each call owns its catalog snapshot. Never carry eligibility across a
// worker queue, a provider boundary or even two calls in the same run.
export async function resolveFactorySelection(
  plan: SelectionPlan,
  phase: FactoryRouteTrace["phase"],
  rules: readonly StoredTurnRoutingRule[],
  ports: {
    catalog: (backend: Backend, discoveredOnly: boolean) => Promise<BackendLaunchpadOptions | undefined>;
    fastAllowed: () => boolean;
    eligibleKey: (backend: Backend, id: string) => boolean;
    workerDefaults?: WorkerDefaults;
  },
  pinned?: Backend,
): Promise<TurnRouteDecision> {
  const requested = parseFactorySelection(plan.selection);
  const context = parseTurnRouteContext(plan.context);
  const worker = requested.worker ?? { kind: "unassigned" };
  const slug = factoryAgent(worker);
  const role = worker.kind === "role" ? worker.role : context.role;
  const selector = requested.model?.kind === "profile" ? requested.model.name : context.selector;
  const prompt = context.callerKind === "script" && context.stepKind === "prompt";
  const defaults: FactoryDefaults = {};
  if (slug) {
    const roleDefaults = ports.workerDefaults?.(slug, context.projectKey);
    if (roleDefaults?.role) defaults.role = parseTurnRouteContext(roleDefaults.role);
    if (roleDefaults?.repository) defaults.repository = parseTurnRouteContext(roleDefaults.repository);
  }
  const { backend, model, reasoningEffort, serviceTier } = context;
  defaults.engine = { backend, model, reasoningEffort, serviceTier };
  const trace: FactoryRouteTrace = {
    worker, requested, phase, defaults, skipped: [], hops: [],
    source: requested.model ? "caller" : defaults.repository ? "repository" : defaults.role ? "role" : model ? "engine" : "provider",
  };
  const catalogs = new Map<Backend, Promise<BackendLaunchpadOptions | undefined>>();
  const load = (kind: Backend) => {
    let pending = catalogs.get(kind);
    if (!pending) {
      pending = ports.catalog(kind, true).catch(() => undefined);
      catalogs.set(kind, pending);
    }
    return pending;
  };
  const base = defaults.repository ?? defaults.role ?? defaults.engine;
  const tags = { selector, role, stepKind: context.stepKind, provenance: context.provenance,
    callerKind: context.callerKind, projectKey: context.projectKey };
  const declared = requested.model;
  const matches = matchingTurnRules({ ...base, ...tags }, rules);
  const group = groupRule(matches);
  const profile = matches.find(rule => rule.match.selector === selector);
  const groupIndex = matches.findIndex(rule => !!rule.group);
  const blocked = (reason: string, last?: TurnRouteDecision): TurnRouteDecision => ({
    original: base, effective: base, matchedRuleIds: [], matchedRules: [], changed: false, ...last,
    trace, auditReason: "rejected", diagnostics: [reason],
  });
  if (slug && !defaults.repository && !defaults.role) return blocked("Assigned worker unavailable.");
  if (declared?.kind === "profile" && !profile) return blocked("No matching model profile.");
  if (prompt && slug) return blocked("A bounded prompt cannot delegate to a worker.");
  if (declared && declared.kind !== "profile" && group) return blocked("Conflicting model group.");
  const candidates = declared?.kind === "group" ? declared.members
    : declared?.kind === "concrete" ? [declared.target] : group;
  if (!candidates) {
    const provider = defaultModelOption(base.backend, await load(base.backend));
    if (provider) defaults.provider = parseTurnRouteContext({ backend: base.backend, model: provider.id,
      ...(provider.defaultReasoningEffort ? { reasoningEffort: provider.defaultReasoningEffort } : {}) });
  }
  if (group || (!candidates && matches.some(rule => rule.set.model))) trace.source = "rule";
  trace.candidates = candidates?.map(member => ({ ...member }));
  const targets = candidates?.map(targetOf) ?? [base.model ? base : defaults.provider ?? base];
  let last: TurnRouteDecision | undefined;
  for (const [index, target] of targets.entries()) {
    trace.hops.push(index);
    const input = { ...target, ...tags };
    // A group contributes one atomic tuple. Lower priority profile actions
    // cannot fill in flags from another member. Other policy still applies.
    const applicable = group
      ? matches.filter((rule, i) => !rule.match.selector || i <= groupIndex)
        .map(rule => ({ ...rule, match: rule.match.projectKey ? rule.match : {} }))
      : matchingTurnRules(input, rules);
    const destination = turnRouteDestination(target, applicable);
    const kind = destination.backend;
    const options = await load(kind);
    const id = destination.apiKeyId;
    const decision = resolveTurnRoute(input, applicable, {
      ...options, requireOfferedModel: true, allowBackendChange: true, fastAllowed: ports.fastAllowed(),
      eligibleKeyIds: id && ports.eligibleKey(kind, id) ? new Set([id]) : undefined,
    });
    const reason = pinned && decision.effective.backend !== pinned ? "Backend is pinned to this worker."
      : !options ? "Backend catalog unavailable."
      : prompt && kind !== "codex" && !hasAcpStructuredHelper(kind) ? "Backend does not support bounded prompts."
      : evaluateDesktopProviderAutomationPolicy({ provider: kind, callerOrigin: "automation" }).decision === "require_human_dispatch"
        ? "This backend requires human dispatch." : decision.diagnostics[0];
    if (reason) decision.auditReason = "rejected";
    decision.selection = explainTurnRoute(input, rules, decision);
    if (reason) {
      if (target.model) trace.skipped.push({ index, target: candidates?.[index] ?? { ...target, model: target.model }, reason });
      last = decision;
      continue;
    }
    if (applicable.some(rule => rule.set.model)) trace.source = "rule";
    const offered = findOfferedModelOption(options?.models ?? [], decision.effective.model);
    const effort = offered?.supportsReasoning ? defaultReasoningEffort(options, offered) : undefined;
    const fastMode = ["priority", "fast", "ultrafast"].includes(decision.effective.serviceTier ?? "");
    decision.effective = { ...decision.effective,
      ...(effort && !decision.effective.reasoningEffort ? { reasoningEffort: effort } : {}),
      ...(decision.effective.backend === "codex" ? { fastMode } : {}),
    };
    trace.chosenIndex = index;
    return structuredClone({ ...decision, trace });
  }
  return blocked("No eligible model. " + (trace.skipped.at(-1)?.reason ?? "Check the provider catalog."), last);
}
