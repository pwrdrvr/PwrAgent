import { isAppServerBackendKind } from "./contracts/navigation";
import type {
  AppServerBackendKind,
  AppServerThreadMessageOrigin,
} from "./contracts/normalized-app-server";

/**
 * Global default automated dispatch modes stored in
 * `[models] provider_automation_default`.
 *
 * - `"allow"`: allow agent handoffs, cross-thread messages/steering, and
 *   background monitors/reviews/automations unless restricted by a per-provider
 *   override or conditional provider rule. This is the shipped default.
 * - `"require_human_for_agent_dispatch"`: redirect agent-initiated handoffs,
 *   cross-thread messages, and active-turn steering into To-do cards waiting
 *   for a direct operator click, while allowing background monitors, managed
 *   reviews, Research workers, scheduled automations, PR auto-dispatch, and
 *   Factory runs (subject to any provider rule).
 * - `"require_human_dispatch"`: redirect agent handoffs/messages/steering to
 *   To-do cards and block all background automated runs.
 */
export const PROVIDER_AUTOMATION_GLOBAL_DEFAULT_MODES = [
  "allow",
  "require_human_for_agent_dispatch",
  "require_human_dispatch",
] as const;

export type ProviderAutomationGlobalDefaultMode =
  (typeof PROVIDER_AUTOMATION_GLOBAL_DEFAULT_MODES)[number];

export const PROVIDER_AUTOMATION_GLOBAL_DEFAULT: ProviderAutomationGlobalDefaultMode =
  "allow";

/**
 * Per-provider automated dispatch policy modes stored in
 * `[[models.provider_automation_policies]]`.
 *
 * - `"inherit_policy"`: follow the global default and the provider's built-in /
 *   conditional policy rule.
 * - `"require_human_for_agent_dispatch"`: redirect agent handoffs, cross-thread
 *   messages, and active-turn steering into To-do cards requiring an operator
 *   click, while still allowing background monitors, reviews, Research workers,
 *   and automations (unless an enforced provider rule restricts them).
 * - `"require_human_dispatch"`: block all automated/agent-initiated invocations
 *   and redirect supported agent handoffs/messages/steering into To-do cards
 *   requiring a direct operator click.
 * - `"allow"`: allow automated/agent-initiated invocations (subject to any
 *   conditional provider rule that enforces attestation).
 */
export const PROVIDER_AUTOMATION_POLICY_MODES = [
  "inherit_policy",
  "require_human_for_agent_dispatch",
  "require_human_dispatch",
  "allow",
] as const;

export type ProviderAutomationPolicyMode =
  (typeof PROVIDER_AUTOMATION_POLICY_MODES)[number];

export const PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT: ProviderAutomationPolicyMode =
  "inherit_policy";

/**
 * Optional provider-specific attestation metadata persisted alongside a
 * provider's automation policy row (extension point for PWR-271).
 */
export type ProviderAutomationAttestation = {
  acknowledgedAt: string;
  confirmedAt: string;
  policyVersion: number;
};

/**
 * Saved per-provider entry in `[[models.provider_automation_policies]]`.
 */
export type DesktopProviderAutomationPolicyEntry = {
  /** Backend id (`codex`, `claude`, `acp:antigravity`, `acp:gemini`, etc.). */
  provider: AppServerBackendKind;
  /** Operator-configured policy mode for automated invocations. */
  mode: ProviderAutomationPolicyMode;
  /**
   * Optional per-provider concurrent in-flight turn cap on this owning
   * instance. `null` or omitted = unlimited; `0` = hold all new turns.
   */
  maxConcurrentTurns?: number | null;
  /** Optional provider-specific attestation metadata. */
  attestation?: ProviderAutomationAttestation;
};

export type ProviderAutomationPolicyTable = Record<
  string,
  DesktopProviderAutomationPolicyEntry
>;

export const EMPTY_PROVIDER_AUTOMATION_POLICIES: Readonly<ProviderAutomationPolicyTable> =
  Object.freeze({});

export const PROVIDER_INVOCATION_CALLER_ORIGINS = [
  "operator",
  "federated_operator",
  "agent",
  "automation",
  "federated_agent",
  "subagent",
  "review_agent",
  "research_worker",
  "pr_auto_dispatch",
  "factory",
] as const;

export type ProviderInvocationCallerOrigin =
  (typeof PROVIDER_INVOCATION_CALLER_ORIGINS)[number];

export type ProviderAutomationPolicyDecisionKind =
  | "allow"
  | "require_human_dispatch";

export type ProviderAutomationPolicySource =
  | "operator_caller"
  | "operator_override"
  | "global_default"
  | "provider_rule"
  | "default";

export type ProviderAutomationPolicyEvaluation = {
  provider: AppServerBackendKind;
  callerOrigin: ProviderInvocationCallerOrigin;
  decision: ProviderAutomationPolicyDecisionKind;
  configuredMode: ProviderAutomationPolicyMode;
  source: ProviderAutomationPolicySource;
  reason?: string;
  ruleId?: string;
  attestation?: ProviderAutomationAttestation;
};

export type DesktopProviderConcurrencyStatus = {
  /** Currently active in-flight turns on this owning instance for the provider. */
  inFlightCount: number;
  /** Currently held/waiting turns in the provider's concurrency wait queue. */
  queuedCount: number;
  /** Effective concurrent in-flight turn cap (`null` = unlimited). */
  effectiveCap: number | null;
};

/**
 * Snapshot summary of a provider's effective automation policy for automated
 * callers, computed by the main process for Settings UI display.
 */
export type DesktopProviderAutomationStatus = {
  provider: AppServerBackendKind;
  configuredMode: ProviderAutomationPolicyMode;
  /** Effective decision for background automation callers (monitors, reviews, Research, automations, Factory). */
  effectiveDecision: ProviderAutomationPolicyDecisionKind;
  /** Effective decision for agent-initiated handoffs, cross-thread messages, and steering. */
  agentDispatchDecision?: ProviderAutomationPolicyDecisionKind;
  /** Source governing `agentDispatchDecision`. */
  agentDispatchSource?: Exclude<ProviderAutomationPolicySource, "operator_caller">;
  /** Reason explaining `agentDispatchDecision` when restricted. */
  agentDispatchReason?: string;
  source: Exclude<ProviderAutomationPolicySource, "operator_caller">;
  reason?: string;
  ruleId?: string;
  attestation?: ProviderAutomationAttestation;
  /** Live in-flight turn count for this provider on this owning instance. */
  inFlightCount?: number;
  /** Live waiting turn count in this provider's concurrency wait queue. */
  queuedCount?: number;
  /** Effective concurrent in-flight turn cap (`null` = unlimited). */
  effectiveCap?: number | null;
};

/**
 * Wait-state metadata for a thread turn held by a provider's concurrency cap.
 */
export type ProviderConcurrencyWaitState = {
  provider: AppServerBackendKind;
  inFlightCount: number;
  effectiveCap: number;
  position: number;
  tier: "interactive" | "background";
  canStartNow: boolean;
};

export const PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE =
  "provider_automation_restricted" as const;

export function isProviderAutomationGlobalDefaultMode(
  value: unknown,
): value is ProviderAutomationGlobalDefaultMode {
  return (
    typeof value === "string"
    && (PROVIDER_AUTOMATION_GLOBAL_DEFAULT_MODES as readonly string[]).includes(value)
  );
}

export function normalizeProviderAutomationGlobalDefault(
  value: unknown,
): ProviderAutomationGlobalDefaultMode {
  return isProviderAutomationGlobalDefaultMode(value)
    ? value
    : PROVIDER_AUTOMATION_GLOBAL_DEFAULT;
}

export function isProviderAutomationPolicyMode(
  value: unknown,
): value is ProviderAutomationPolicyMode {
  return (
    typeof value === "string"
    && (PROVIDER_AUTOMATION_POLICY_MODES as readonly string[]).includes(value)
  );
}

export function isOperatorCallerOrigin(
  origin: ProviderInvocationCallerOrigin,
): boolean {
  return origin === "operator" || origin === "federated_operator";
}

/**
 * Agent-initiated thread orchestration callers (handoffs, cross-thread messages,
 * and active-turn steering) that redirect into operator-dispatched To-do cards.
 */
export function isAgentDispatchCallerOrigin(
  origin: ProviderInvocationCallerOrigin,
): boolean {
  return origin === "agent" || origin === "federated_agent";
}

export function resolveFederatedCallerOrigin(
  messageOrigin: AppServerThreadMessageOrigin | undefined,
): ProviderInvocationCallerOrigin {
  if (!messageOrigin) return "federated_operator";
  if (messageOrigin.operatorApproved === true) return "federated_operator";
  if (messageOrigin.kind === "messaging") return "operator";
  if (messageOrigin.kind === "agent") return "federated_agent";
  if (messageOrigin.kind === "sub-agent") return "subagent";
  return "automation";
}

/**
 * Classifies durable turn/steer requests arriving through Federation or local
 * durable submission. When `messageOrigin` is omitted, automated scopes such as
 * `"factory"` remain classified as automated so they cannot bypass local
 * provider restrictions by leaving `messageOrigin` unset.
 */
export function resolveDurableFederationCallerOrigin(params: {
  callerScope?: string;
  messageOrigin?: AppServerThreadMessageOrigin;
}): ProviderInvocationCallerOrigin {
  if (params.messageOrigin) {
    return resolveFederatedCallerOrigin(params.messageOrigin);
  }
  const normalizedScope = params.callerScope?.trim().toLowerCase();
  if (
    normalizedScope === "factory"
    || (normalizedScope !== undefined && normalizedScope.startsWith("factory-"))
  ) {
    return "factory";
  }
  return "federated_operator";
}

export function normalizeProviderAutomationAttestation(
  value: unknown,
): ProviderAutomationAttestation | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const acknowledgedAt =
    typeof raw.acknowledgedAt === "string" ? raw.acknowledgedAt.trim() : "";
  const confirmedAt =
    typeof raw.confirmedAt === "string" ? raw.confirmedAt.trim() : "";
  const policyVersion =
    typeof raw.policyVersion === "number"
    && Number.isInteger(raw.policyVersion)
    && raw.policyVersion >= 1
      ? raw.policyVersion
      : undefined;
  if (!acknowledgedAt || !confirmedAt || policyVersion === undefined) {
    return undefined;
  }
  return {
    acknowledgedAt,
    confirmedAt,
    policyVersion,
  };
}

export function normalizeMaxConcurrentTurns(
  value: unknown,
): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return undefined;
  }
  return value;
}

export function normalizeProviderAutomationPolicyEntry(
  value: unknown,
): DesktopProviderAutomationPolicyEntry | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const providerRaw =
    typeof raw.provider === "string" ? raw.provider.trim() : "";
  if (!providerRaw || !isAppServerBackendKind(providerRaw)) {
    return undefined;
  }
  const mode =
    raw.mode === undefined
      ? PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT
      : isProviderAutomationPolicyMode(raw.mode)
        ? raw.mode
        : undefined;
  if (!mode) {
    return undefined;
  }
  const maxConcurrentTurns = normalizeMaxConcurrentTurns(raw.maxConcurrentTurns);
  const attestation = normalizeProviderAutomationAttestation(raw.attestation);
  return {
    provider: providerRaw,
    mode,
    ...(maxConcurrentTurns !== undefined ? { maxConcurrentTurns } : {}),
    ...(attestation ? { attestation } : {}),
  };
}

/**
 * Normalize a provider automation policy table or list into a clean record
 * keyed by canonical `AppServerBackendKind`.
 *
 * Pure default rows (`mode === "inherit_policy"` with no concurrency cap and
 * no attestation) are omitted so `config.toml` only stores explicit overrides.
 */
export function normalizeProviderAutomationPolicies(
  input:
    | Record<string, Partial<DesktopProviderAutomationPolicyEntry> | undefined>
    | readonly unknown[]
    | undefined,
): ProviderAutomationPolicyTable {
  if (!input) return {};
  const entries: DesktopProviderAutomationPolicyEntry[] = [];
  if (Array.isArray(input)) {
    for (const item of input) {
      const normalized = normalizeProviderAutomationPolicyEntry(item);
      if (normalized) entries.push(normalized);
    }
  } else {
    for (const [key, item] of Object.entries(input)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const entryObj = item as Partial<DesktopProviderAutomationPolicyEntry>;
      const normalized = normalizeProviderAutomationPolicyEntry({
        ...entryObj,
        provider: entryObj.provider ?? key,
      });
      if (normalized) entries.push(normalized);
    }
  }

  const byProvider = new Map<
    AppServerBackendKind,
    DesktopProviderAutomationPolicyEntry
  >();
  for (const entry of entries) {
    if (
      entry.mode === PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT
      && entry.maxConcurrentTurns === undefined
      && !entry.attestation
    ) {
      byProvider.delete(entry.provider);
      continue;
    }
    byProvider.set(entry.provider, entry);
  }

  const sortedProviders = [...byProvider.keys()].sort();
  const result: ProviderAutomationPolicyTable = {};
  for (const provider of sortedProviders) {
    const entry = byProvider.get(provider);
    if (entry) result[provider] = entry;
  }
  return result;
}

const KNOWN_PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  codex: "Codex",
  claude: "Claude",
  "acp:antigravity": "Antigravity",
  "acp:gemini": "Gemini",
  "acp:grok": "Grok",
  "acp:kimi": "Kimi",
  "acp:qwen": "Qwen",
};

export function providerAutomationDisplayName(
  backend: AppServerBackendKind,
): string {
  const known = KNOWN_PROVIDER_DISPLAY_NAMES[backend];
  if (known) return known;
  if (backend.startsWith("acp:")) {
    const slug = backend.slice("acp:".length).trim();
    if (slug) {
      return slug.charAt(0).toUpperCase() + slug.slice(1);
    }
  }
  return backend;
}

export function formatProviderAutomationRestrictionReason(params: {
  provider: AppServerBackendKind;
  customReason?: string;
  inheritedFromGlobalDefault?: boolean;
}): string {
  const custom = params.customReason?.trim();
  if (custom) return custom;
  const label = providerAutomationDisplayName(params.provider);
  if (params.inheritedFromGlobalDefault) {
    return `${label} (${params.provider}) follows the global Agent dispatch setting requiring direct operator click for all automated runs.`;
  }
  return `${label} (${params.provider}) is configured to require direct operator dispatch; automated and agent-initiated invocations are blocked.`;
}

export function formatProviderConcurrencyWaitLabel(params: {
  provider: AppServerBackendKind;
  inFlightCount: number;
  effectiveCap: number;
}): string {
  const label = providerAutomationDisplayName(params.provider);
  return `Waiting for ${label} slot (${params.inFlightCount}/${params.effectiveCap} running)`;
}

export function formatProviderAgentDispatchRedirectReason(params: {
  provider: AppServerBackendKind;
  scope: "global_default" | "provider_override";
}): string {
  const label = providerAutomationDisplayName(params.provider);
  if (params.scope === "global_default") {
    return `${label} (${params.provider}) follows the global Agent dispatch setting routing agent handoffs, cross-thread messages, and steering to To-do cards.`;
  }
  return `${label} (${params.provider}) is configured to route agent handoffs, cross-thread messages, and steering to To-do cards.`;
}
