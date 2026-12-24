import { OrderedModelDispatch } from "@pwragent/owner-core/ordered-model-dispatch";
import { groupRule, resolveFactorySelection, type SelectionPlan, type WorkerDefaults } from "./factory-selection";
import { canonicalServiceTier } from "@pwragent/shared/model-option-selections";
import {
  explainTurnRoute, isRoutingDownshift, indexTurnRules, matchingTurnRules, resolveTurnRoute, turnRouteDestination, type TurnRoutingStorage,
} from "@pwragent/owner-core/turn-routing-engine";
import { evaluateApiKeyEligibility, type ApiKeyRecord } from "@pwragent/shared/api-keys";
import type { BackendLaunchpadOptions } from "@pwragent/shared/contracts/backend";
import type { AppServerBackendKind, AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import { OPENAI_DECISIONS_MODEL } from "@pwragent/shared/openai-decisions";
import {
  parseFactorySelection, parseTurnRouteContext, type FactorySelection, type TurnRouteContext, type TurnRouteTags, type TurnRouteTarget, type StoredTurnRoutingRule,
} from "@pwragent/shared/turn-routing";
import { hasAcpStructuredHelper } from "./app-server/acp-structured-generation";
import { evaluateDesktopProviderAutomationPolicy } from "./settings/provider-automation-policy-service";
import { getMainLogger } from "./log";

export type RoutingVault = {
  readApiKeyRecords(): ApiKeyRecord[];
  resolveNamedApiKeyById(id: string, feature: "claude_turn" | "openai_decisions", url: string): Promise<string | undefined>;
};

const claudeEndpoint = "https://api.anthropic.com";
const openAIEndpoint = "https://api.openai.com";

function eligible(record: ApiKeyRecord, backend: AppServerBackendKind, decision: boolean) {
  if (record.expiresAt && !(Date.parse(record.expiresAt) > Date.now())) return false;
  if (backend === "claude") return record.provider === "anthropic"
    && evaluateApiKeyEligibility(record, "claude_turn", claudeEndpoint).eligible;
  return decision && backend === "codex" && record.provider === "openai"
    && evaluateApiKeyEligibility(record, "openai_decisions", openAIEndpoint).eligible;
}

export async function resolveRoutedKey(vault: RoutingVault, id: string, backend: "codex" | "claude") {
  const record = vault.readApiKeyRecords().find((entry) => entry.id === id);
  if (!record || !eligible(record, backend, backend === "codex")) return undefined;
  return backend === "claude"
    ? await vault.resolveNamedApiKeyById(id, "claude_turn", claudeEndpoint)
    : await vault.resolveNamedApiKeyById(id, "openai_decisions", openAIEndpoint);
}

type Model = { routedApiKeyId?: string; model?: string; reasoningEffort?: string; serviceTier?: string; fastMode?: boolean };
type Dispatch = {
  threadId: string;
  backend: AppServerBackendKind;
  routing?: TurnRouteTags;
  origin?: string;
  turnInputSource?: string;
  reviewFix?: boolean;
  messageOrigin?: AppServerThreadMessageOrigin;
};

export class TurnRoutingService {
  constructor(
    readonly storage: TurnRoutingStorage,
    readonly vault: RoutingVault | undefined,
    private readonly catalog: (backend: AppServerBackendKind, discoveredOnly: boolean) => Promise<BackendLaunchpadOptions | undefined>,
    private readonly fastAllowed: () => boolean,
  ) {}

  factory?: import("./factory-routing").FactoryRoutingOwner;
  workerDefaults?: WorkerDefaults;
  private readonly plans = new WeakMap<TurnRouteTags, SelectionPlan>();

  private resolvePlan(plan: SelectionPlan, phase: "preview" | "dispatch", rules = this.storage.list(), pinned?: AppServerBackendKind) {
    return resolveFactorySelection(plan, phase, rules, {
      catalog: this.catalog, fastAllowed: this.fastAllowed, workerDefaults: this.workerDefaults,
      eligibleKey: (backend, id) => !!this.vault?.readApiKeyRecords().some(key => key.id === id && eligible(key, backend, false)),
    }, pinned);
  }

  hasSelection(tags?: TurnRouteTags) {
    return !!tags && this.plans.has(tags);
  }

  async prepareSelection(tags: TurnRouteTags, context: TurnRouteContext, selection: FactorySelection,
    report?: SelectionPlan["report"], pinned?: AppServerBackendKind) {
    const plan = { context: parseTurnRouteContext(context), selection: parseFactorySelection(selection), report,
      dispatch: new OrderedModelDispatch() };
    const decision = await this.resolvePlan(plan, "preview", undefined, pinned);
    if (decision.diagnostics.length) {
      report?.(decision);
      throw new Error(decision.diagnostics.join(" "));
    }
    this.plans.set(tags, plan);
    return decision.effective;
  }

  startSelected<T>(tags: TurnRouteTags, threadId: string, signal: AbortSignal | undefined, start: (retry: boolean) => Promise<T>) {
    const plan = this.plans.get(tags);
    if (!plan?.dispatch) return start(false);
    return plan.dispatch.run(start, signal, decision => {
      this.storage.record(decision, threadId);
      plan.report?.(structuredClone(decision));
    });
  }

  groupSelection(context: TurnRouteContext): FactorySelection | undefined {
    if (context.selector && groupRule(this.matches(context))) {
      return { model: { kind: "profile", name: context.selector } };
    }
  }

  // Environment preparation and singleton waits can invalidate a preview.
  // Recheck before validating a provisional model as a thread override.
  // A live thread also fixes the provider for the final routing pass.
  async refreshSelection(tags: TurnRouteTags, backend: AppServerBackendKind, threadId: string,
    thread?: { providerId?: string; projectKey?: string }): Promise<Model | undefined> {
    const plan = this.plans.get(tags);
    if (!plan) return;
    if (thread) {
      if (plan.dispatch?.next && plan.binding && (plan.binding.backend !== backend
        || plan.binding.providerId !== (thread.providerId ?? null))) throw Error("Worker provider changed during dispatch.");
      plan.binding = { backend, providerId: thread.providerId ?? null };
      if (thread.projectKey && !plan.context.projectKey) plan.context.projectKey = thread.projectKey;
    }
    const decision = await this.resolvePlan(plan, "dispatch", undefined, backend);
    if (decision.diagnostics.length) {
      plan.dispatch?.admit(decision);
      plan.report?.(structuredClone(decision));
      this.storage.record(decision, threadId);
      throw new Error(decision.diagnostics.join(" "));
    }
    const { model, reasoningEffort, serviceTier } = decision.effective;
    return { model, reasoningEffort, serviceTier, fastMode: decision.effective.fastMode };
  }

  async admitSelection(plan: SelectionPlan, threadId: string, pinned?: AppServerBackendKind) {
    const rules = this.storage.list();
    const decision = await this.resolvePlan(plan, "dispatch", rules, pinned);
    if (plan.dispatch && Object.isFrozen(rules) && this.storage.list() !== rules) {
      decision.auditReason = "rejected";
      decision.diagnostics = ["Routing policy changed during admission."];
    }
    plan.dispatch?.admit(decision);
    plan.report?.(structuredClone(decision));
    this.storage.record(decision, threadId);
    if (decision.diagnostics.length) throw new Error(decision.diagnostics.join(" "));
    return decision;
  }

  private index?: { rules: readonly StoredTurnRoutingRule[]; match: ReturnType<typeof indexTurnRules> };

  private matches(context: TurnRouteContext, rules = this.storage.list()) {
    if (!Object.isFrozen(rules)) return matchingTurnRules(context, rules);
    if (this.index?.rules !== rules) this.index = { rules, match: indexTurnRules(rules) };
    return this.index.match(context);
  }

  // Only a fresh handoff can change backend. Its destination is admitted
  // before creation, then checked again at dispatch against the latest rules.
  // Keep that authority local to the owner's tag object, never on the wire.
  private readonly cleanHandoffs = new WeakMap<TurnRouteTags, TurnRouteContext>();

  // An explicit selection pins its model and only the requested preferences.
  // Check again at dispatch when project rules and recent edits become visible.
  private readonly requiredHandoffSettings = new WeakMap<TurnRouteTags, TurnRouteTarget>();

  private checkHandoffSettings(tags: TurnRouteTags, target: TurnRouteTarget) {
    const required = this.requiredHandoffSettings.get(tags);
    if (required && (
      required.backend !== target.backend || required.model !== target.model
      || ("reasoningEffort" in required && required.reasoningEffort !== target.reasoningEffort)
      || ("serviceTier" in required && canonicalServiceTier(required.serviceTier) !== canonicalServiceTier(target.serviceTier))
    )) {
      throw new Error("Handoff routing conflicts with modelOptions. Choose options for the routed destination.");
    }
  }

  async handoff(tags: TurnRouteTags, backend: AppServerBackendKind, settings: Model, selections?: Model, report?: SelectionPlan["report"]) {
    const raw = { backend, ...tags, model: settings.model, reasoningEffort: settings.reasoningEffort, serviceTier: settings.serviceTier };
    const rules = this.matches(raw);
    if (groupRule(rules)) {
      if (selections && Object.keys(selections).length) throw new Error("Conflicting model selections.");
      const context = parseTurnRouteContext(Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined)));
      return this.prepareSelection(tags, context, { model: { kind: "profile", name: tags.selector! } }, report);
    }
    if (selections && Object.keys(selections).length) {
      this.requiredHandoffSettings.set(tags, {
        backend, model: settings.model,
        ...(selections.reasoningEffort !== undefined ? { reasoningEffort: selections.reasoningEffort } : {}),
        ...(selections.serviceTier !== undefined || selections.fastMode !== undefined ? { serviceTier: settings.serviceTier } : {}),
      });
      if (!rules.length) return undefined;
    } else if (!rules.some((rule) => rule.set.backend && rule.set.backend !== backend)) {
      return undefined;
    }
    const context = parseTurnRouteContext(Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined)));
    const decision = await this.evaluate(context, rules, true);
    if (decision.diagnostics.length) throw new Error(decision.diagnostics.join(" "));
    this.checkHandoffSettings(tags, decision.effective);
    if (decision.effective.backend === backend) return undefined;
    this.cleanHandoffs.set(tags, context);
    return decision.effective;
  }

  async test(context: TurnRouteContext, rules = this.storage.list(), allowBackendChange = false, selection?: FactorySelection) {
    if (selection || groupRule(this.matches(context, rules))) {
      return this.resolvePlan({ context, selection: selection ?? {} }, "preview", rules, allowBackendChange ? undefined : context.backend);
    }
    const decision = await this.evaluate(context, this.matches(context, rules), allowBackendChange);
    return { ...decision, selection: explainTurnRoute(context, rules, decision) };
  }

  private async evaluate(context: TurnRouteContext, matches: StoredTurnRoutingRule[], allowBackendChange = false) {
    const decision = context.callerKind === "decision";
    const prompt = context.callerKind === "script" && context.stepKind === "prompt";
    if (!matches.length && !prompt) return resolveTurnRoute(context, matches, {});
    const destination = turnRouteDestination(context, matches);
    const backend = allowBackendChange ? destination.backend : context.backend;
    if (prompt) {
      const reason = backend !== "codex" && !hasAcpStructuredHelper(backend)
        ? "Backend does not support data-only script prompts."
        : evaluateDesktopProviderAutomationPolicy({ provider: backend, callerOrigin: "automation" }).decision === "require_human_dispatch"
          ? "This backend requires human dispatch." : undefined;
      if (reason) {
        const result = resolveTurnRoute(context, matches, {});
        return { ...result, auditReason: "rejected" as const, diagnostics: [reason] };
      }
    }
    if (!matches.length && !context.selector) return resolveTurnRoute(context, matches, {});
    const options = decision ? { models: [{ id: OPENAI_DECISIONS_MODEL }] } : await this.catalog(backend, prompt);
    const key = context.callerKind !== "script" && destination.apiKeyId
      && this.vault?.readApiKeyRecords().find((entry) => entry.id === destination.apiKeyId);
    return resolveTurnRoute(context, matches, {
      ...options, allowBackendChange, fastAllowed: this.fastAllowed(),
      eligibleKeyIds: key && eligible(key, backend, decision) ? new Set([key.id]) : undefined,
    });
  }

  async decisionKey(threadId: string) {
    const context = { backend: "codex", callerKind: "decision", stepKind: "decision", model: OPENAI_DECISIONS_MODEL } as const;
    const matches = this.matches(context);
    if (!matches.length) return undefined;
    const decision = await this.evaluate(context, matches);
    this.storage.record(decision, threadId);
    if (decision.diagnostics.length) throw new Error(decision.diagnostics.join(" "));
    const id = decision.effective.apiKeyId;
    if (!id) return undefined;
    const value = this.vault && await resolveRoutedKey(this.vault, id, "codex").catch(() => undefined);
    if (!value) throw new Error("The selected Decisions key is unavailable.");
    return { value, apiKeyId: id };
  }

  private readonly downshifts = new WeakMap<Dispatch, string>();

  accepted(request: Dispatch, turn: { backend: string; threadId: string; turnId: string }) {
    const rule = this.downshifts.get(request);
    this.downshifts.delete(request);
    if (!rule) return;
    try {
      this.storage.recordDownshift?.(rule, turn);
    } catch {
      // An accounting failure cannot revoke a backend's acceptance.
      getMainLogger("pwragent:turn-routing").warn("turn_downshift_accounting_failed");
    }
  }

  async route(params: Dispatch, settings: Model, projectKey?: string, request = params): Promise<Model> {
    const plan = params.routing && this.plans.get(params.routing);
    if (plan) {
      const context = { ...plan.context };
      if (projectKey && !context.projectKey) context.projectKey = projectKey;
      const decision = await this.admitSelection({ ...plan, context }, params.threadId, params.backend);
      if (context.callerKind !== "workflow" && decision.matchedRuleIds.length && isRoutingDownshift(decision)) {
        this.downshifts.set(request, decision.matchedRuleIds[0]!);
      }
      const target = decision.effective;
      return {
        ...settings,
        model: target.model, reasoningEffort: target.reasoningEffort, serviceTier: target.serviceTier,
        fastMode: target.fastMode,
        ...(target.apiKeyId ? { routedApiKeyId: target.apiKeyId } : {}),
      };
    }
    const rules = this.storage.list();
    const source = params.routing && this.cleanHandoffs.get(params.routing);
    if (!source && !rules.length) return settings;
    const origin = params.messageOrigin;
    const callerKind = params.routing?.callerKind ?? (params.origin === "automation" ? "automation"
      : origin?.kind === "sub-agent" ? "subagent" : origin?.kind ?? params.turnInputSource ?? "thread");
    const stepKind = params.routing?.stepKind ?? (params.reviewFix || origin?.reviewAutoFix ? "autofix" : callerKind);
    const { model, reasoningEffort, serviceTier } = settings;
    if (callerKind === "decision") throw new Error("Invalid caller for a harness turn.");
    const raw = {
      backend: params.backend, model, reasoningEffort, serviceTier, callerKind, stepKind,
      selector: params.routing?.selector,
      provenance: params.routing?.provenance ?? params.turnInputSource ?? origin?.kind ?? params.origin,
      projectKey: params.routing?.projectKey ?? projectKey, role: params.routing?.role,
    };
    // Project identity may only become available after the handoff creates its thread.
    const original = source ? { ...source, projectKey: raw.projectKey ?? source.projectKey } : raw;
    const matches = this.matches(original, rules);
    if (!source && !matches.length) return settings;
    const context = parseTurnRouteContext(Object.fromEntries(Object.entries(original).filter(([, value]) => value !== undefined)));
    if (groupRule(matches)) throw new Error("Selector changed during admission. Retry with the current group.");
    const result = await this.evaluate(context, matches, Boolean(source));
    if (source && result.effective.backend !== params.backend) throw new Error("Handoff routing changed during admission.");
    this.storage.record(result, params.threadId);
    if (result.diagnostics.length) throw new Error(result.diagnostics.join(" "));
    if (params.routing) this.checkHandoffSettings(params.routing, result.effective);
    // Workflow turns are already priced against the same substituted baseline.
    if (callerKind !== "workflow" && result.matchedRuleIds.length && isRoutingDownshift(result)) {
      this.downshifts.set(request, result.matchedRuleIds[0]!);
    }
    const target = result.effective;
    return {
      ...settings, model: target.model, reasoningEffort: target.reasoningEffort, serviceTier: target.serviceTier,
      ...(serviceTier !== target.serviceTier ? { fastMode: target.serviceTier === "priority" || target.serviceTier === "fast" } : {}),
      ...(target.apiKeyId ? { routedApiKeyId: target.apiKeyId } : {}),
    };
  }

  preview(context: TurnRouteContext, candidate?: StoredTurnRoutingRule, snapshot = this.storage.list(), selection?: FactorySelection) {
    const rules = snapshot.filter(({ id }) => id !== candidate?.id);
    if (candidate) rules.push(candidate);
    return this.test(context, rules, context.callerKind === "handoff" || context.callerKind === "script"
      || (context.callerKind === "workflow" && Boolean(context.selector || selection)), selection);
  }
}
