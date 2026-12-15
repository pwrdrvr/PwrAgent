import {
  matchingTurnRules, resolveTurnRoute, type TurnRoutingStorage,
} from "@pwragent/owner-core/turn-routing-engine";
import { evaluateApiKeyEligibility, type ApiKeyRecord } from "@pwragent/shared/api-keys";
import type { BackendLaunchpadOptions } from "@pwragent/shared/contracts/backend";
import type { AppServerBackendKind, AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import { OPENAI_DECISIONS_MODEL } from "@pwragent/shared/openai-decisions";
import {
  parseTurnRouteContext, type TurnRouteContext, type TurnRouteTags, type StoredTurnRoutingRule,
} from "@pwragent/shared/turn-routing";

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
    private readonly catalog: (backend: AppServerBackendKind) => Promise<BackendLaunchpadOptions | undefined>,
    private readonly fastAllowed: () => boolean,
  ) {}

  async test(context: TurnRouteContext, rules = this.storage.list()) {
    const decision = context.callerKind === "decision";
    const options = decision ? { models: [{ id: OPENAI_DECISIONS_MODEL }] } : await this.catalog(context.backend);
    const keys = this.vault?.readApiKeyRecords().filter((key) => eligible(key, context.backend, decision)) ?? [];
    return resolveTurnRoute(context, rules, {
      ...options, eligibleKeyIds: new Set(keys.map(({ id }) => id)), fastAllowed: this.fastAllowed(),
    });
  }

  async route(params: Dispatch, settings: Model, projectKey?: string): Promise<Model> {
    const rules = this.storage.list();
    if (!rules.length) return settings;
    const origin = params.messageOrigin;
    const callerKind = params.routing?.callerKind ?? (params.origin === "automation" ? "automation"
      : origin?.kind === "sub-agent" ? "subagent" : origin?.kind ?? params.turnInputSource ?? "thread");
    const stepKind = params.routing?.stepKind ?? (params.reviewFix || origin?.reviewAutoFix ? "autofix" : callerKind);
    const { model, reasoningEffort, serviceTier } = settings;
    const raw = { backend: params.backend, model, reasoningEffort, serviceTier, projectKey: params.routing?.projectKey ?? projectKey, role: params.routing?.role, callerKind, stepKind };
    const matches = matchingTurnRules(raw, rules);
    if (!matches.length) return settings;
    const context = parseTurnRouteContext(Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined)));
    const result = await this.test(context, matches);
    this.storage.record(result, params.threadId);
    if (result.diagnostics.length) throw new Error(result.diagnostics.join(" "));
    const target = result.effective;
    return {
      ...settings, model: target.model, reasoningEffort: target.reasoningEffort, serviceTier: target.serviceTier,
      ...(serviceTier !== target.serviceTier ? { fastMode: target.serviceTier === "priority" || target.serviceTier === "fast" } : {}),
      ...(target.apiKeyId ? { routedApiKeyId: target.apiKeyId } : {}),
    };
  }

  preview(context: TurnRouteContext, candidate?: StoredTurnRoutingRule) {
    const rules = this.storage.list().filter(({ id }) => id !== candidate?.id);
    if (candidate) rules.push(candidate);
    return this.test(context, rules);
  }
}
