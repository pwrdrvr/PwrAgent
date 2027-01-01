import type { BackendModelOption, BackendSummary } from "@pwragent/shared/contracts/backend";
import { codexProviderIdOfModel } from "@pwragent/shared/codex-model-providers";
import { factorySubscriptionClassifier, type FactoryClaudeExtraUsage } from "@pwragent/shared/factory-budget";
import type { FactoryModelOptions, FactoryProjectAutomation } from "@pwragent/shared/factory-workflow";
import { usageAccountKey } from "../usage-account-identity";
import { defaultReasoningEffort, reasoningEffortsForModel } from "@pwragent/shared/model-defaults";
import type { FactoryModel } from "@pwragent/shared/turn-routing";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { factoryReasoningEffort } from "../app-server/factory-turn-pin";
import { planLimitKey } from "../app-server/plan-limit-store";
import { setupDigest } from "../settings/factory-project-automation";
import { evaluateDesktopProviderAutomationPolicy } from "../settings/provider-automation-policy-service";
import type { LaunchRole } from "./factory-launch-review-ports";

type Slot = LaunchRole | "fallback";
type Options = NonNullable<FactoryModelOptions[Slot]>;
type Plan = Pick<FactoryProjectAutomation, "models" | "spendUsd" | "repairAuthority" | "turnMaxUsd" | "mode" | "paused" | "excludedThreadRefs">
  & { modelOptions?: Partial<Record<Slot, Options>> };
export type CodingRequest = {
  projectKey: string;
  role: LaunchRole;
  stepKind: "prompt" | "review" | "recovery";
  backend: BackendSummary["kind"];
  threadId: string;
  threadRef: string;
  automation: Plan;
  planDigest: string;
  /** True only when the owner's live setup authorizes subscription unlimited coding turns. */
  unlimitedCoding?: boolean;
};
export type CodingTarget = {
  backend: BackendSummary["kind"];
  model: string;
  reasoningEffort?: string;
  accountRef: string;
  factoryAccountId?: string;
  slot: Slot;
  planDigest: string;
};
export type CodingOwner = Pick<DesktopBackendRegistry,
  "listBackends" | "factoryClaudeAccount" | "factoryReviewerSupported" | "codexThreadProvider" | "factoryUsageWindows">
  & { factoryClaudeExtraUsage?(): FactoryClaudeExtraUsage | undefined };

export function factoryCodingAccountRef({ kind, account }: Pick<BackendSummary, "kind" | "account">) {
  if (!account?.accountId?.trim() || !account.planType?.trim()) return;
  return setupDigest([kind, account.type, account.accountId, account.planType]);
}

export function factoryUsage(owner: CodingOwner, backends: readonly BackendSummary[]) {
  const accounts = new Map(backends.map(entry => [entry.kind, entry]));
  const rows = owner.factoryUsageWindows().flatMap(({ backend, account, plan, observedAt, limit }) => {
    const entry = accounts.get(backend);
    const ref = entry && factoryCodingAccountRef(entry);
    if (!entry?.available || entry.discoveryPending || !ref || !account || !plan || entry.account?.planType !== plan
      || (backend === "codex" && usageAccountKey(entry.account) !== account)
      || (backend === "claude" && entry.account.accountId?.slice(0, 16) !== account)
      || limit.expires || limit.windowKey === "credits" || limit.resetAt === undefined || limit.usedPercent === undefined) return [];
    return [{
      backend, observedAt, name: limit.name, resetAt: limit.resetAt, usedPercent: limit.usedPercent,
      window: setupDigest([ref, planLimitKey(limit)]),
    }];
  });
  const windows = new Map<string, typeof rows[number]>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.window)) windows.delete(row.window);
    else windows.set(row.window, row);
    seen.add(row.window);
  }
  return windows;
}

export function codingHold(request: CodingRequest) {
  const { automation, threadRef, role, stepKind, unlimitedCoding } = request;
  if (automation.excludedThreadRefs.includes(threadRef)) return "Thread excluded.";
  if (automation.mode !== "live" || automation.paused) return "Factory automation inactive.";
  if (!request.planDigest || !Number.isFinite(automation.spendUsd) || automation.spendUsd <= 0) {
    return "Confirm model costs and spend ceilings.";
  }
  if (!unlimitedCoding && (automation.turnMaxUsd === undefined || !Number.isFinite(automation.turnMaxUsd)
    || automation.turnMaxUsd < 0 || automation.turnMaxUsd > automation.spendUsd)) {
    return "Confirm model costs and spend ceilings.";
  }
  if ((stepKind === "prompt" && role !== "investigation") || (stepKind === "review" && role === "investigation")
    || (stepKind === "recovery" && (role !== "repair" || automation.repairAuthority !== "auto_push"))) return "Role unavailable for this step.";
  if (!automation.models[role]) return "No approved model for this role.";
}

// The existing PR Late coding exclusion applies to both approved slots.
export function capableCodingModel(model: string | undefined): model is string {
  return Boolean(model?.trim()) && !/(?:^|[-:._])(mini|nano|haiku|flash|jev|luna)(?:$|[-:._])/i.test(model!);
}

export function reviewFloor(backend: string, model: string, effort?: string) {
  if (backend === "codex") {
    if (!["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra"].includes(model) || !["high", "xhigh", "max", "ultra"].includes(effort ?? "")) {
      return "Choose GPT-6.2-Sol or GPT-6.3-Astra at High or higher for Codex review.";
    }
  } else if (effort && /^(none|minimal|low)$/i.test(effort)) {
    return "Choose at least Medium effort for independent review.";
  }
}

/** Every cause that leaves this thread without a verified session, not only an ended turn. */
export const CLAUDE_SESSION_UNVERIFIED = "No live Claude session verifies the account and plan on this thread. "
  + "Claude closes its session after an ordinary completed turn.";

/** One catalog index serves the approved slots and any model offered as an alternative. */
export function codingResolver(owner: CodingOwner, backends: readonly BackendSummary[], now: number) {
  const catalog = new Map<string, { entry: BackendSummary; candidate: BackendModelOption }[]>();
  const quotaHolds = new Set<Slot>();
  const subscriptionByBackend = new Map<BackendSummary, ReturnType<typeof factorySubscriptionClassifier>>();
  for (const entry of backends) {
    for (const candidate of entry.launchpadOptions?.models ?? []) {
      const matches = catalog.get(candidate.id);
      if (matches) matches.push({ entry, candidate });
      else catalog.set(candidate.id, [{ entry, candidate }]);
    }
  }
  function resolve(
    request: Pick<CodingRequest, "automation" | "role" | "backend" | "threadId" | "planDigest" | "unlimitedCoding">, slot: Slot,
    { model, options }: { model?: string; options?: Options } = {
      model: request.automation.models[slot], options: request.automation.modelOptions?.[slot],
    },
  ): CodingTarget | string {
    const { role, backend, threadId, planDigest, unlimitedCoding } = request;
    if (!capableCodingModel(model)) {
      return "Choose a capable coding model.";
    }
    const matches = catalog.get(model) ?? [];
    if (matches.length !== 1) return "Missing or ambiguous catalog model.";
    const { entry, candidate } = matches[0]!;
    if (!entry.available || entry.discoveryPending || candidate.providerId || codexProviderIdOfModel(model)
      || entry.codexOpenAiProviderEnabled === false) return "Provider unavailable or unsupported endpoint.";
    if (role === "review") {
      if (!owner.factoryReviewerSupported(entry.kind) || (entry.kind === "codex" && !entry.capabilities.reviewRunner)) {
        return "Provider cannot run independent managed review.";
      }
    } else if (entry.kind !== backend || !entry.capabilities.startTurn
      || (backend === "codex" && owner.codexThreadProvider(threadId))) return "Implementing session is pinned to its provider.";
    if (evaluateDesktopProviderAutomationPolicy({ provider: entry.kind, callerOrigin: "factory" }).decision === "require_human_dispatch") {
      return "Provider requires human dispatch.";
    }
    const accountRef = factoryCodingAccountRef(entry);
    if (!accountRef && entry.kind === "claude") return CLAUDE_SESSION_UNVERIFIED;
    if (!accountRef || (options?.accountRef !== undefined && accountRef !== options.accountRef)) return "Account or plan unverified.";
    let quotaOnly = false;
    if (unlimitedCoding) {
      let classify = subscriptionByBackend.get(entry);
      if (!classify) {
        classify = factorySubscriptionClassifier(
          entry.kind === "claude"
            ? { ...entry, claudeExtraUsage: owner.factoryClaudeExtraUsage?.() }
            : entry,
        );
        subscriptionByBackend.set(entry, classify);
      }
      const subscription = classify(model);
      if (!subscription.eligible && subscription.quotaOnly) quotaOnly = true;
      else if (!subscription.eligible) {
        return `Subscription unlimited coding unavailable for ${entry.kind} (${model}): ${subscription.reason}`;
      }
    }
    if (options?.contextWindow !== undefined && (!Number.isSafeInteger(options.contextWindow)
      || options.contextWindow <= 0 || candidate.contextWindow !== options.contextWindow)) return "Context window mismatch.";
    const factoryAccountId = entry.kind === "claude" ? owner.factoryClaudeAccount(threadId, model) : undefined;
    if (entry.kind === "claude" && (!factoryAccountId || !/^[a-f0-9]{64}$/.test(factoryAccountId)
      || factoryAccountId !== entry.account?.accountId)) {
      if (factoryAccountId) return "The live Claude session belongs to a different account.";
      return owner.factoryClaudeAccount(threadId) ? "The live Claude session does not match this model's context window."
        : CLAUDE_SESSION_UNVERIFIED;
    }
    const reasoningEffort = options?.reasoningEffort ?? (role === "review" && entry.kind === "codex" ? "high" : factoryReasoningEffort(model))
      ?? (candidate.supportsReasoning ? defaultReasoningEffort(entry.launchpadOptions, candidate) : undefined);
    if (reasoningEffort !== undefined && (!reasoningEffort || !candidate.supportsReasoning
      || !reasoningEffortsForModel(entry.launchpadOptions, candidate).includes(reasoningEffort))) return "Reasoning effort unavailable: " + reasoningEffort;
    if (role === "review") {
      const floor = reviewFloor(entry.kind, model, reasoningEffort);
      if (floor) return floor;
    }
    // A quota wait may resume automatically. Check every permanent refusal first.
    if (quotaOnly || (entry.quotaHeldUntil !== undefined && entry.quotaHeldUntil > now)) {
      if (unlimitedCoding) quotaHolds.add(slot);
      return quotaOnly ? "Included subscription quota is exhausted or unverified." : "Provider quota on hold.";
    }
    return { slot, backend: entry.kind, model, reasoningEffort, accountRef, planDigest, factoryAccountId };
  }
  function ordered(request: Parameters<typeof resolve>[0]) {
    const { role, automation } = request;
    const rows = [{ model: automation.models[role], target: resolve(request, role) }];
    for (const options of automation.modelOptions?.[role]?.alternatives ?? []) {
      const target = resolve(request, role, { model: options.model, options });
      rows.push({ model: options.model, target: typeof target !== "string" && target.backend !== options.backend
        ? "Provider differs from the approved route." : target });
    }
    const index = rows.findIndex(row => typeof row.target !== "string");
    const failed = index < 0 ? rows : rows.slice(0, index);
    const reason = rows.length === 1 ? rows[0]!.target
      : failed.map(row => row.model + " · " + row.target).join(" ");
    return { rows, index, failed, selected: rows[index]?.target ?? reason };
  }
  return { resolve, ordered, quotaHolds, models: [...catalog.keys()] };
}

/** Resolve each attested tuple once, independent of rule count. */
export function codingTargets(request: CodingRequest, owner: CodingOwner, backends: readonly BackendSummary[], now: number) {
  const { automation, role } = request;
  const { resolve, ordered, quotaHolds } = codingResolver(owner, backends, now);
  const { rows, selected, failed, index } = ordered(request);
  const fallback = automation.models.fallback;
  if (fallback) rows.push({ model: fallback, target: resolve(request, "fallback") });
  const choose = (member?: FactoryModel): CodingTarget | string => {
    if (!member) return selected;
    let reason = "Model not approved for this role or fallback.";
    for (const { model, target } of rows) {
      if (model !== member.model) continue;
      if (typeof target === "string") reason = target;
      else if (member.backend !== target.backend) reason = "Backend does not match the approved model.";
      else if (member.reasoningEffort !== undefined && member.reasoningEffort !== target.reasoningEffort) {
        reason = "Effort not approved for this model.";
      } else return target;
    }
    return reason;
  };
  return Object.assign(choose, { quotaOnly: quotaHolds.has(role), failed, index });
}
