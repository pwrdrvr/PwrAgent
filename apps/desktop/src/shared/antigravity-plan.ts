/**
 * Which Antigravity plan this computer's Google sign-in bills to, as the
 * official ACP server reports it.
 *
 * Antigravity asks for a plan after Google sign-in: a Google AI plan, a
 * Workspace team plan, Gemini Enterprise, or a Google Cloud project billed by
 * usage. Only its own `agy login` screen can choose one; PwrAgent reads the
 * result from `session/new`'s `_meta.antigravity.tier` and turns the CLI's
 * plan refusals into a next step. PwrAgent never stores, writes, or infers the
 * Google Cloud project: ACP does not report it.
 */
export type AntigravityPlanStatus =
  | { state: "active"; name: string; id?: string; checkedAt: number }
  /** A session opened, but this Antigravity did not report a plan. */
  | { state: "unreported"; checkedAt: number }
  /** Signed in with an account that has more than one plan and none chosen. */
  | { state: "selection-required"; checkedAt: number }
  /** The organization blocks personal plans for this Google account. */
  | { state: "personal-not-allowed"; checkedAt: number }
  /** Administrator policy requires another Google Cloud project. */
  | { state: "project-not-permitted"; requiredProject?: string; checkedAt: number }
  /** Antigravity could not open a session for another reason. */
  | { state: "unavailable"; checkedAt: number };

export type AntigravityPlanRefusal = Extract<
  AntigravityPlanStatus,
  { state: "selection-required" | "personal-not-allowed" | "project-not-permitted" }
>["state"];

export type AntigravityPlanTier = { name: string; id?: string };

const MAX_TIER_NAME_LENGTH = 80;
const TIER_ID_RE = /^[A-Za-z0-9][\w.-]{0,63}$/u;
/** Google Cloud project IDs: 6–30 lowercase letters, digits, or hyphens,
 *  starting with a letter and not ending with a hyphen. */
const GCP_PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u;

const SELECTION_REQUIRED_RE = /\bbilling plan selection is required\b/iu;
const PERSONAL_NOT_ALLOWED_RE = /\bPersonal plans are not allowed for this Google Account\b/iu;
const PROJECT_NOT_PERMITTED_RE =
  /\bis not permitted by administrator policy(?: \(required: "([^"\\]*)"\))?/iu;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * The plan Antigravity's `session/new` (or `session/load`) result names in
 * `_meta.antigravity.tier`, as `{ name, id }`. A name is display text from
 * Google, so one with control or format characters, or an implausible length,
 * is dropped rather than shown.
 */
export function antigravityPlanTierFromSession(result: unknown): AntigravityPlanTier | undefined {
  const tier = asRecord(asRecord(asRecord(asRecord(result)?._meta)?.antigravity)?.tier);
  const name = typeof tier?.name === "string" ? tier.name.trim() : "";
  if (!name || name.length > MAX_TIER_NAME_LENGTH || /[\p{C}]/u.test(name)) return undefined;
  const id = typeof tier?.id === "string" && TIER_ID_RE.test(tier.id) ? tier.id : undefined;
  return id ? { name, id } : { name };
}

/**
 * Antigravity's plan refusals, matched on the CLI's own wording wherever it
 * appears in an error (ACP wraps it as `json-rpc error (<code>): …`).
 */
export function antigravityPlanRefusal(
  message: string | undefined,
): { state: AntigravityPlanRefusal; requiredProject?: string } | undefined {
  if (!message) return undefined;
  if (SELECTION_REQUIRED_RE.test(message)) return { state: "selection-required" };
  if (PERSONAL_NOT_ALLOWED_RE.test(message)) return { state: "personal-not-allowed" };
  const project = PROJECT_NOT_PERMITTED_RE.exec(message);
  if (project) {
    const required = project[1];
    return required && GCP_PROJECT_ID_RE.test(required)
      ? { state: "project-not-permitted", requiredProject: required }
      : { state: "project-not-permitted" };
  }
  return undefined;
}

/** Whether a plan status means Antigravity cannot start threads until the
 *  operator chooses or changes the plan in `agy login`. */
export function antigravityPlanNeedsAction(plan: AntigravityPlanStatus | undefined): boolean {
  return plan?.state === "selection-required"
    || plan?.state === "personal-not-allowed"
    || plan?.state === "project-not-permitted";
}

/**
 * The plan Settings shows, from the owner's last reading and the entry's
 * latest discovery. The newer source wins: a discovery refusal newer than the
 * reading replaces it, and a refusal reading older than a later successful
 * discovery is stale (the operator chose a plan in `agy login` and checked
 * again from Setup), so it is dropped and must be read again with a forced
 * check, which skips the owner's cached reading.
 */
export function antigravityShownPlan(input: {
  reading: AntigravityPlanStatus | undefined;
  discoveryError: string | undefined;
  /** When the entry last changed; for a failed discovery, when it failed. */
  updatedAt: number | undefined;
  /** When discovery last opened a session successfully. */
  lastDiscoveredAt: number | undefined;
}): { plan: AntigravityPlanStatus | undefined; recheck: boolean } {
  const { reading } = input;
  const refusal = antigravityPlanRefusal(input.discoveryError);
  if (refusal) {
    const failedAt = input.updatedAt ?? 0;
    return reading && reading.checkedAt >= failedAt
      ? { plan: reading, recheck: false }
      : { plan: { ...refusal, checkedAt: failedAt }, recheck: false };
  }
  const discoveredAt = input.discoveryError ? undefined : input.lastDiscoveredAt;
  if (reading && discoveredAt !== undefined && antigravityPlanNeedsAction(reading)
    && reading.checkedAt < discoveredAt) {
    return { plan: undefined, recheck: true };
  }
  return { plan: reading, recheck: false };
}
