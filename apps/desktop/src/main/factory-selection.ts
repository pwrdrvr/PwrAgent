import {
  FACTORY_USAGE_TTL_MS, factoryPreferenceProblem, explainTurnRoute, matchingTurnRules, resolveTurnRoute, turnRouteDestination,
} from "@pwragent/owner-core/turn-routing-engine";
import { codexProviderIdOfModel } from "@pwragent/shared/codex-model-providers";
import { findOfferedModelOption } from "@pwragent/shared/model-menu";
import { defaultModelOption, defaultReasoningEffort } from "@pwragent/shared/model-defaults";
import type { BackendLaunchpadOptions } from "@pwragent/shared/contracts/backend";
import {
  factoryAgent, parseFactorySelection, parseTurnRouteContext,
  type FactoryDefaults, type FactoryModel, type FactoryRouteTrace, type FactorySelection,
  type StoredTurnRoutingRule, type TurnRouteContext, type TurnRouteDecision, type TurnRouteTarget,
} from "@pwragent/shared/turn-routing";
import {
  codingHold, codingTargets, factoryUsage, type CodingOwner, type CodingRequest, type CodingTarget,
} from "./factory/factory-selection-policy";
import { hasAcpStructuredHelper } from "./app-server/acp-structured-generation";
import { evaluateDesktopProviderAutomationPolicy } from "./settings/provider-automation-policy-service";

type Backend = TurnRouteTarget["backend"];
// A new singleton pins only the backend. An existing Codex thread
// additionally pins a provider, including null for the default endpoint.
type Binding = { backend: Backend; providerId?: string | null };
export type WorkerDefaults = (slug: string, projectKey?: string) =>
  Pick<FactoryDefaults, "repository" | "role"> & { binding?: Binding };
export type SelectionPlan = {
  context: TurnRouteContext;
  dispatch?: import("@pwragent/owner-core/ordered-model-dispatch").OrderedModelDispatch;
  binding?: Binding;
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
  const roleDefaults = slug ? ports.workerDefaults?.(slug, context.projectKey) : undefined;
  const binding = plan.binding ?? roleDefaults?.binding;
  if (roleDefaults?.role) defaults.role = parseTurnRouteContext(roleDefaults.role);
  if (roleDefaults?.repository) defaults.repository = parseTurnRouteContext(roleDefaults.repository);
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
  if (plan.dispatch && !plan.dispatch.matches(candidates)) return blocked("Model group changed during dispatch.");
  const restricted = (kind: Backend) => {
    if ((pinned && pinned !== kind) || (binding && binding.backend !== kind)) return "Backend is pinned to this worker.";
    if (prompt && kind !== "codex" && !hasAcpStructuredHelper(kind)) return "Backend does not support bounded prompts.";
    if (evaluateDesktopProviderAutomationPolicy({ provider: kind, callerOrigin: "automation" }).decision === "require_human_dispatch") {
      return "This backend requires human dispatch.";
    }
  };
  // A named helper with no model must pass the engine's lightweight catalog check.
  if (!candidates && !(prompt && selector) && !restricted(base.backend)) {
    const provider = defaultModelOption(base.backend, await load(base.backend));
    if (provider) defaults.provider = parseTurnRouteContext({ backend: base.backend, model: provider.id,
      ...(provider.defaultReasoningEffort ? { reasoningEffort: provider.defaultReasoningEffort } : {}) });
  }
  if (group || (!candidates && matches.some(rule => rule.set.model))) trace.source = "rule";
  trace.candidates = candidates?.map(member => ({ ...member }));
  // The provider's effort belongs to its own model. Apply an implicit effort
  // only after model rules resolve the destination and its offered options.
  const targets = candidates?.map(targetOf) ?? [{ ...base, model: base.model ?? defaults.provider?.model }];
  let last: TurnRouteDecision | undefined;
  for (let index = plan.dispatch?.next ?? 0; index < targets.length; index++) {
    const target = targets[index]!;
    trace.hops.push(index);
    const input = { ...target, ...tags };
    // A group contributes one atomic tuple. Lower priority profile actions
    // cannot fill in flags from another member. Other policy still applies.
    const applicable = group
      ? matches.filter((rule, i) => i <= groupIndex || rule.match.projectKey || rule.set.apiKeyId || rule.set.authProfileId)
        .map((rule, i) => {
          // Freeze predicates at the original request. Retain project scope
          // for the effort ceiling and never drop credential restrictions.
          if (rule.match.projectKey) return { ...rule, match: { projectKey: rule.match.projectKey } };
          const set = i === groupIndex ? target : i < groupIndex ? rule.set
            : { apiKeyId: rule.set.apiKeyId, authProfileId: rule.set.authProfileId };
          return { ...rule, match: {}, set };
        })
      : matchingTurnRules(input, rules);
    const destination = turnRouteDestination(target, applicable);
    const kind = destination.backend;
    const before = restricted(kind);
    const options = before ? undefined : await load(kind);
    const restriction = before ?? restricted(kind);
    const id = destination.apiKeyId;
    // A project can only lower a known ceiling. When the engine specified
    // neither model nor effort, derive that ceiling from the selected model.
    if (!candidates && !base.model && !input.reasoningEffort && defaults.provider) {
      const selected = applicable.find(rule => rule.set.model)?.set.model ?? target.model;
      const offered = findOfferedModelOption(options?.models ?? [], selected);
      if (offered?.supportsReasoning) input.reasoningEffort = defaultReasoningEffort(options, offered);
    }
    const decision = resolveTurnRoute(input, applicable, {
      ...options, requireOfferedModel: true, allowBackendChange: true, fastAllowed: ports.fastAllowed(),
      eligibleKeyIds: !restriction && id && context.callerKind !== "script" && ports.eligibleKey(kind, id) ? new Set([id]) : undefined,
    });
    const reason = restriction ?? (!options ? "Backend catalog unavailable."
      : decision.diagnostics[0] ?? (binding?.backend === "codex" && binding.providerId !== undefined
        && (codexProviderIdOfModel(decision.effective.model) ?? null) !== binding.providerId
        ? "Codex provider is pinned to this worker." : undefined));
    if (reason) {
      decision.auditReason = "rejected";
      decision.diagnostics = [reason];
    }
    if (!reason || index === targets.length - 1) {
      decision.selection = group
        ? explainTurnRoute({ ...base, ...tags }, [...rules, ...applicable], decision)
        : explainTurnRoute(input, rules, decision);
    }
    if (reason) {
      if (target.model) trace.skipped.push({ index, target: candidates?.[index] ?? { ...target, model: target.model }, reason });
      last = decision;
      continue;
    }
    if (decision.auditReason === "fallback") {
      trace.source = "provider";
      defaults.provider = { backend: kind, model: decision.effective.model };
    } else if (applicable.some(rule => rule.set.model)) trace.source = "rule";
    const offered = findOfferedModelOption(options?.models ?? [], decision.effective.model);
    const effort = offered?.supportsReasoning ? defaultReasoningEffort(options, offered) : undefined;
    const fastMode = decision.effective.serviceTier === "priority" || decision.effective.serviceTier === "fast";
    decision.effective = { ...decision.effective,
      ...(effort && !decision.effective.reasoningEffort ? { reasoningEffort: effort } : {}),
      ...(decision.effective.backend === "codex" ? { fastMode } : {}),
    };
    if (plan.dispatch?.tried(decision.effective)) {
      trace.skipped.push({ index, target: candidates![index]!, reason: "Effective model already tried." });
      last = decision;
      continue;
    }
    trace.chosenIndex = index;
    return structuredClone({ ...decision, trace });
  }
  return blocked("No eligible model. " + (trace.skipped.at(-1)?.reason ?? last?.diagnostics[0] ?? "Check the provider catalog."), last);
}

export type CodingDecision = {
  quotaOnly?: true;
  effective?: CodingTarget;
  source: "rule" | "default" | "held";
  ruleId?: string;
  chosenIndex?: number;
  reason?: string;
  until?: number;
  defaultResumesBy?: number;
  nextEvaluationAt?: number;
  skipped: { id: string; index?: number; reason: string }[];
  diagnostics: string[];
};

/** Pre-admission only. Never replace a pinned target on a running turn. */
export async function selectFactoryCoding(
  request: CodingRequest, owner: CodingOwner, readRules: () => readonly StoredTurnRoutingRule[], clock = Date.now,
  authorize?: () => Promise<void>,
): Promise<CodingDecision> {
  const result: CodingDecision = { source: "held", skipped: [], diagnostics: [] };
  const hold = codingHold(request);
  if (hold) return { ...result, diagnostics: [hold] };
  const { backends } = await owner.listBackends({ includeUnavailable: true });
  if (authorize) await authorize();
  const now = clock();
  const resolve = codingTargets(request, owner, backends, now);
  const rules = readRules().filter(rule => rule.factory && rule.match.projectKey === request.projectKey)
    .sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const windows = rules.some(rule => rule.factory?.usage) ? factoryUsage(owner, backends) : new Map();
  function boundary(at: number) {
    if (at > now && (!result.nextEvaluationAt || at < result.nextEvaluationAt)) result.nextEvaluationAt = at;
  }
  for (const rule of rules) {
    const { id, factory } = rule;
    const { startsAt, expiresAt, usage } = factory!;
    const reason = factoryPreferenceProblem(rule, request, now, windows);
    const until = usage?.condition === "until_reset" ? Math.min(expiresAt, usage.resetAt) : expiresAt;
    if (rule.enabled && reason !== "Scope mismatch." && until > now && startsAt < until) {
      result.defaultResumesBy = Math.max(result.defaultResumesBy ?? 0, until);
      boundary(startsAt);
      boundary(until);
      if (usage) {
        boundary(usage.resetAt);
        const row = windows.get(usage.window);
        if (row) {
          boundary(row.resetAt);
          boundary(row.observedAt + FACTORY_USAGE_TTL_MS);
        }
      }
    }
    if (reason || result.effective) {
      result.skipped.push({ id, reason: reason ?? "Lower priority." });
      continue;
    }
    for (const [index, member] of rule.group!.entries()) {
      const target = resolve(member);
      if (typeof target === "string") result.skipped.push({ id, index, reason: target });
      else {
        result.effective = target;
        result.ruleId = id;
        result.chosenIndex = index;
        result.reason = usage ? "First approved candidate matching scope, time and usage."
          : "First approved candidate matching scope and time.";
        result.until = until;
        result.source = "rule";
        break;
      }
    }
  }
  if (!result.effective) {
    const target = resolve();
    if (request.automation.modelOptions?.[request.role]?.alternatives?.length) {
      for (const [index, row] of resolve.failed.entries()) {
        result.skipped.push({ id: request.role, index, reason: String(row.target) });
      }
      if (resolve.index >= 0) result.chosenIndex = resolve.index;
    }
    if (typeof target === "string") {
      result.diagnostics.push(target);
      if (resolve.quotaOnly) result.quotaOnly = true;
    } else {
      result.effective = target;
      result.source = "default";
      result.reason = resolve.index > 0 ? "First eligible approved model for this role."
        : "No active preference supplied an eligible target. Using the approved role default.";
    }
  }
  return result;
}
