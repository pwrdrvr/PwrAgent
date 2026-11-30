import type { ProviderAutomationAttestation } from "./provider-automation-policy";

/**
 * Current schema/copy version for Antigravity pay-as-you-go API-rate billing
 * attestation. Bumping this constant invalidates older attestations and
 * requires the operator to re-attest before automated invocations resume.
 */
export const ANTIGRAVITY_API_BILLING_ATTESTATION_POLICY_VERSION = 1;

/**
 * Known environment variables that configure alternate credentials for the
 * Antigravity CLI (`agy`). Inspecting their presence (names only, never
 * values) is allowed under `docs/harness-and-provider-usage.md`, but presence
 * alone does NOT prove API-rate billing unless `agy` itself confirms it.
 */
export const ANTIGRAVITY_ALTERNATE_CREDENTIAL_ENV_VARS = [
  "AGY_ADC_AUTH",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
] as const;

export type AntigravityBillingMode =
  | "consumer_oauth"
  | "api_billing"
  | "unknown";

export type AntigravityBillingDetectionSource =
  | "sign_in"
  | "cli_probe"
  | "acp_metadata"
  | "env_only_unconfirmed"
  | "none";

export type AntigravityApiBillingAttestation = ProviderAutomationAttestation;

export type AntigravityBillingDetectionStatus = {
  billingMode: AntigravityBillingMode;
  source: AntigravityBillingDetectionSource;
  detectedAt?: number;
  detail?: string;
  /** Sorted names (never values) of alternate credential env vars set in the process/launch env. */
  detectedEnvVars?: string[];
  /** Whether an on-demand CLI/ACP billing-mode refresh is available from Settings. */
  canRefresh?: boolean;
};

export type AntigravityAttestationChecklistItem = {
  readonly id: "api_rates" | "consumer_terms" | "re_enable_on_switch";
  readonly label: string;
};

export const ANTIGRAVITY_ATTESTATION_CHECKLIST: readonly AntigravityAttestationChecklistItem[] = [
  {
    id: "api_rates",
    label: "I am paying API rates (not using a Google consumer or OAuth subscription plan).",
  },
  {
    id: "consumer_terms",
    label: "I understand automated handoffs and sub-agents are restricted on consumer plans under Google's Antigravity Terms.",
  },
  {
    id: "re_enable_on_switch",
    label: "I will re-enable this restriction if I switch back to a consumer plan.",
  },
] as const;

export function parseValidAttestationTimestamp(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function normalizeAntigravityApiBillingAttestation(
  value: unknown,
  minPolicyVersion = 1,
): AntigravityApiBillingAttestation | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const acknowledgedAt =
    typeof raw.acknowledgedAt === "string" ? raw.acknowledgedAt.trim() : "";
  const confirmedAt =
    typeof raw.confirmedAt === "string" ? raw.confirmedAt.trim() : "";
  const acknowledgedMs = parseValidAttestationTimestamp(acknowledgedAt);
  const confirmedMs = parseValidAttestationTimestamp(confirmedAt);
  const policyVersion =
    typeof raw.policyVersion === "number"
    && Number.isInteger(raw.policyVersion)
    && raw.policyVersion >= minPolicyVersion
      ? raw.policyVersion
      : undefined;
  if (
    acknowledgedMs === undefined
    || confirmedMs === undefined
    || confirmedMs < acknowledgedMs
    || policyVersion === undefined
  ) {
    return undefined;
  }
  return {
    acknowledgedAt,
    confirmedAt,
    policyVersion,
  };
}

export function isValidAntigravityApiBillingAttestation(
  value: unknown,
  minPolicyVersion = ANTIGRAVITY_API_BILLING_ATTESTATION_POLICY_VERSION,
): value is AntigravityApiBillingAttestation {
  return normalizeAntigravityApiBillingAttestation(value, minPolicyVersion) !== undefined;
}

export function createAntigravityApiBillingAttestation(
  now: Date = new Date(),
): AntigravityApiBillingAttestation {
  const iso = now.toISOString();
  return {
    acknowledgedAt: iso,
    confirmedAt: iso,
    policyVersion: ANTIGRAVITY_API_BILLING_ATTESTATION_POLICY_VERSION,
  };
}

export function confirmAntigravityApiBillingAttestation(
  existing: AntigravityApiBillingAttestation,
  now: Date = new Date(),
): AntigravityApiBillingAttestation {
  const normalized = normalizeAntigravityApiBillingAttestation(existing, 1);
  if (!normalized) {
    return createAntigravityApiBillingAttestation(now);
  }
  const acknowledgedMs = Date.parse(normalized.acknowledgedAt);
  const confirmedMs = Math.max(now.getTime(), acknowledgedMs);
  return {
    acknowledgedAt: normalized.acknowledgedAt,
    confirmedAt: new Date(confirmedMs).toISOString(),
    policyVersion: Math.max(
      normalized.policyVersion,
      ANTIGRAVITY_API_BILLING_ATTESTATION_POLICY_VERSION,
    ),
  };
}
