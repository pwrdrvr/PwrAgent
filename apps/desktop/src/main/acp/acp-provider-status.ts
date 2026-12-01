import type { BackendAccountSummary, BackendRateLimitSummary } from "@pwragent/shared/contracts/backend";
import type { AntigravityQuotaPool } from "@pwragent/shared/contracts/backend";
import { antigravityLimitPool } from "./acp-quota-holds";

export type AcpProviderStatus = {
  account?: BackendAccountSummary;
  rateLimits?: BackendRateLimitSummary[];
  incompleteQuotaPools?: ReadonlySet<AntigravityQuotaPool | undefined>;
};

/** Antigravity's headless /usage reports one quota group per shared pool. */
export function normalizeAntigravityUsageStatus(value: unknown): AcpProviderStatus | undefined {
  const root = asRecord(value);
  const command = asRecord(root?.command);
  const groups = asRecord(command?.data)?.groups;
  if (root?.status !== "SUCCESS" || command?.name !== "usage" || !Array.isArray(groups)) {
    return undefined;
  }

  const incompleteQuotaPools = new Set<AntigravityQuotaPool | undefined>();
  const rateLimits = new Map<string, BackendRateLimitSummary>();
  for (const value of groups) {
    const group = asRecord(value);
    const groupName = readString(group, "name");
    if (!groupName) {
      incompleteQuotaPools.add(undefined);
      continue;
    }
    const label = groupName === "Claude and GPT models"
      ? "Claude/GPT"
      : groupName.replace(/ models$/i, "");
    const groupPool = /^gemini$/i.test(label) ? "gemini" : label === "Claude/GPT" ? "claude-gpt" : undefined;
    if (!Array.isArray(group?.buckets) || !group.buckets.length) {
      incompleteQuotaPools.add(groupPool);
      continue;
    }
    for (const value of group.buckets) {
      const bucket = asRecord(value);
      const windowSpec = antigravityWindowSpec(bucket?.window);
      const limitId = readString(bucket, "id");
      const remaining = readFiniteNumber(bucket, "remaining_fraction");
      if (!windowSpec || !limitId || remaining === undefined
        || remaining < 0 || remaining > 1) {
        incompleteQuotaPools.add(antigravityLimitPool({ name: label, limitId }) ?? groupPool);
        continue;
      }
      const resetAt = parseTimestamp(readString(bucket, "reset_time"));
      rateLimits.set(limitId, {
        name: `${windowSpec.prefix} ${label} limit`,
        limitId,
        usedPercent: 100 - remaining * 100,
        windowMinutes: windowSpec.windowMinutes,
        ...(resetAt !== undefined ? { resetAt } : {}),
      });
    }
  }
  return rateLimits.size ? {
    rateLimits: [...rateLimits.values()],
    ...(incompleteQuotaPools.size ? { incompleteQuotaPools } : {}),
  } : undefined;
}

/**
 * Normalize Grok's `x.ai/billing` ACP extension into the same provider
 * metadata contract used by Codex. Newer Grok builds report a percentage and
 * typed current period; older builds used dollar-cent limit/usage fields.
 */
export function normalizeGrokBillingStatus(
  value: unknown,
): AcpProviderStatus | undefined {
  const root = unwrapResult(asRecord(value));
  if (!root) {
    return undefined;
  }
  const config = asRecord(root.config);
  const subscriptionTier =
    readString(root, "subscription_tier")
    ?? readString(root, "subscriptionTier");
  const account: BackendAccountSummary = {
    type: "provider",
    label: "Grok account",
    ...(subscriptionTier ? { planType: subscriptionTier } : {}),
  };
  if (!config) {
    return subscriptionTier ? { account } : undefined;
  }

  const currentPeriod = asRecord(config.currentPeriod);
  const rawUsedPercent =
    readFiniteNumber(config, "creditUsagePercent")
    ?? deriveUsedPercent(config);
  const usedPercent =
    rawUsedPercent === undefined
      ? undefined
      : Math.max(0, Math.min(100, rawUsedPercent));
  const resetAt = parseTimestamp(
    readString(currentPeriod, "end")
    ?? readString(config, "billingPeriodEnd"),
  );
  const rateLimits =
    usedPercent === undefined
      ? undefined
      : [
          {
            name: formatPeriodLimitName(readString(currentPeriod, "type")),
            usedPercent,
            ...(resetAt !== undefined ? { resetAt } : {}),
          },
        ];

  return {
    account,
    ...(rateLimits ? { rateLimits } : {}),
  };
}

function unwrapResult(
  value: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return asRecord(value?.result) ?? value;
}

function deriveUsedPercent(
  config: Record<string, unknown>,
): number | undefined {
  const limit = readCentValue(config.monthlyLimit);
  const used = readCentValue(config.used);
  if (limit === undefined || used === undefined || limit <= 0) {
    return undefined;
  }
  return Math.max(0, Math.min(100, (used / limit) * 100));
}

function readCentValue(value: unknown): number | undefined {
  return readFiniteNumber(asRecord(value), "val");
}

function formatPeriodLimitName(periodType: string | undefined): string {
  const normalized = periodType?.toLowerCase() ?? "";
  if (normalized.includes("weekly")) {
    return "Weekly limit";
  }
  if (normalized.includes("monthly")) {
    return "Monthly limit";
  }
  return "Included credits";
}

function antigravityWindowSpec(
  window: unknown,
): { prefix: string; windowMinutes: number } | undefined {
  switch (window) {
    case "5h":
      return { prefix: "5h", windowMinutes: 5 * 60 };
    case "weekly":
      return { prefix: "Weekly", windowMinutes: 7 * 24 * 60 };
    default:
      return undefined;
  }
}

function parseTimestamp(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : undefined;
}

function readString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readFiniteNumber(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
