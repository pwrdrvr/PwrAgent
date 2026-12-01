import { isAppServerBackendKind } from "./contracts/navigation";
import type {
  AppServerBackendKind,
  AppServerThreadMessageOrigin,
} from "./contracts/normalized-app-server";

/**
 * Per-provider automated invocation restriction modes stored in
 * `[[models.provider_automation_policies]]`.
 *
 * - `"inherit_policy"`: defer to the provider's built-in / conditional default
 *   policy rule (such as Antigravity's plan/auth rule in PWR-271).
 * - `"require_human_dispatch"`: block automated/agent-initiated invocations and
 *   redirect supported agent handoffs/messages into To-Do cards requiring a
 *   direct operator click.
 * - `"allow"`: allow automated/agent-initiated invocations (subject to any
 *   conditional provider rule that enforces attestation).
 */
export const PROVIDER_AUTOMATION_POLICY_MODES = [
  "inherit_policy",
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
  effectiveDecision: ProviderAutomationPolicyDecisionKind;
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
}): string {
  const custom = params.customReason?.trim();
  if (custom) return custom;
  const label = providerAutomationDisplayName(params.provider);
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
