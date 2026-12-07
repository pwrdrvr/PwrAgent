import type { TomlEdit, TomlEditScalar, TomlValue } from "./toml-editor";
import type { FactoryLocalProjectPolicy } from "@pwragent/shared/factory-autopilot";

type Validator = (value: unknown) => boolean;
const bool: Validator = (value) => typeof value === "boolean";
const text: Validator = (value) => typeof value === "string" && value.trim().length > 0 && value.length <= 128;
const score: Validator = (value) => typeof value === "number" && value >= 0 && value <= 1;
const nonNegNumber: Validator = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const integer = (min: number, max = Number.MAX_SAFE_INTEGER): Validator =>
  (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const oneOf = (...values: string[]): Validator => (value) => typeof value === "string" && values.includes(value);
const trackerKind = oneOf("local", "github", "linear");
const trackerList: Validator = (value) => Array.isArray(value) && value.length <= 3 && value.every(trackerKind);

function matchesFields(value: unknown, fields: Record<string, Validator>): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.entries(value).every(([key, entry]) => Object.hasOwn(fields, key) && fields[key]!(entry));
}

const riskValidators = {
  allowGithubApprovedReady: bool, allowLowRiskFastPath: bool, lowRiskMaxLines: integer(0), lowRiskMaxFiles: integer(0),
} satisfies Record<keyof NonNullable<FactoryLocalProjectPolicy["riskRouting"]>, Validator>;
const seatCount = integer(0, 2);
const reviewValidators = {
  requiredReviewers: (value) => seatCount(value) || matchesFields(value, { low: seatCount, medium: seatCount, high: seatCount }),
  maxRounds: integer(0, 3), laterRounds: oneOf("new_diff", "full_diff"), coverage: oneOf("exact_head", "substantial"),
  threshold: score, concernThreshold: score, driftThreshold: score, maxAgentBatches: integer(1, 8),
  twoTierEnabled: bool, tier1Provider: oneOf("auto", "local_clef", "typesafe_jev", "openai_decisions"),
} satisfies Record<keyof NonNullable<FactoryLocalProjectPolicy["reviewPolicy"]>, Validator>;

function isFactoryProjectPolicy(value: unknown): value is FactoryLocalProjectPolicy {
  return matchesFields(value, {
    autopilotMode: oneOf("off", "observe", "semi_auto"), preferredBackend: text, linearTeam: text,
    dailySpendUsd: nonNegNumber,
    maxConcurrentRuns: integer(1, 20),
    enabledTrackers: trackerList,
    standingMergeAuthority: bool,
    riskRouting: (routing) => matchesFields(routing, riskValidators),
    reviewPolicy: (review) => matchesFields(review, reviewValidators),
  } satisfies Record<keyof FactoryLocalProjectPolicy, Validator>);
}

export function parseFactoryProjectPolicy(value: unknown): FactoryLocalProjectPolicy {
  if (!isFactoryProjectPolicy(value)) throw new Error("Invalid Factory project policy.");
  return value;
}

type ProjectRow = Record<string, TomlEditScalar | string[]>;
type FactorySettings = {
  projectPolicies?: Record<string, FactoryLocalProjectPolicy>;
  tracking?: Record<string, boolean>;
};

const fields = [
  ["autopilotMode", "autopilot_mode"], ["linearTeam", "linear_team"], ["preferredBackend", "preferred_backend"],
  ["dailySpendUsd", "daily_spend_usd"], ["maxConcurrentRuns", "max_concurrent_runs"],
  ["enabledTrackers", "enabled_trackers"], ["standingMergeAuthority", "standing_merge_authority"],
] as const;
const reviewFields = [
  ["maxRounds", "review_max_rounds"], ["laterRounds", "review_later_rounds"], ["coverage", "review_coverage"],
  ["threshold", "review_threshold"], ["concernThreshold", "review_concern_threshold"], ["driftThreshold", "review_drift_threshold"],
  ["maxAgentBatches", "review_max_agent_batches"], ["twoTierEnabled", "review_two_tier_enabled"], ["tier1Provider", "review_tier1_provider"],
] as const;
const riskFields = [
  ["allowGithubApprovedReady", "allow_github_approved_ready"], ["allowLowRiskFastPath", "allow_low_risk_fast_path"],
  ["lowRiskMaxFiles", "low_risk_max_files"], ["lowRiskMaxLines", "low_risk_max_lines"],
] as const;

function projectRows(stored: TomlValue | undefined): ProjectRow[] {
  return Array.isArray(stored) ? stored.filter((row): row is ProjectRow => typeof row === "object") : [];
}

function readFields(row: ProjectRow, mapping: ReadonlyArray<readonly [string, string]>) {
  return Object.fromEntries(mapping.flatMap(([field, key]) => row[key] === undefined ? [] : [[field, row[key]]]));
}

/** Invalid policy for one hand-edited project must not prevent other projects or profile domains from loading. */
export function readFactoryProjectSettings(stored: TomlValue | undefined): FactorySettings {
  const settings: FactorySettings = {};
  for (const row of projectRows(stored)) {
    const key = row.project_key;
    if (typeof key !== "string" || !key.startsWith("directory:")) continue;
    if (typeof row.tracked === "boolean") (settings.tracking ??= {})[key] = row.tracked;
    const review = readFields(row, reviewFields);
    const seats = readFields(row, [["low", "review_seats_low"], ["medium", "review_seats_medium"], ["high", "review_seats_high"]]);
    if (Object.keys(seats).length) Object.assign(review, { requiredReviewers: seats });
    const risk = readFields(row, riskFields);
    const values = {
      ...readFields(row, fields),
      ...(Object.keys(review).length ? { reviewPolicy: review } : {}),
      ...(Object.keys(risk).length ? { riskRouting: risk } : {}),
    };
    if (Object.keys(values).length) {
      (settings.projectPolicies ??= {})[key] = isFactoryProjectPolicy(values) ? values : { autopilotMode: "off" };
    }
  }
  return settings;
}

export function factoryProjectSettingsEdit(
  stored: TomlValue | undefined, projectKey: string, local?: FactoryLocalProjectPolicy, tracked?: boolean,
): Extract<TomlEdit, { op: "setTableArray" }> & { value: ProjectRow[] } {
  if (!projectKey.startsWith("directory:")) throw new Error("Expected a local Factory directory.");
  const rows = projectRows(stored);
  const index = rows.findIndex((row) => row.project_key === projectKey);
  const row: ProjectRow = { ...rows[index], project_key: projectKey };
  const patch = parseFactoryProjectPolicy(local ?? {});
  for (const [field, key] of fields) if (patch[field] !== undefined) row[key] = patch[field];
  for (const [field, key] of reviewFields) if (patch.reviewPolicy?.[field] !== undefined) row[key] = patch.reviewPolicy[field];
  for (const [field, key] of riskFields) if (patch.riskRouting?.[field] !== undefined) row[key] = patch.riskRouting[field];
  const seats = patch.reviewPolicy?.requiredReviewers;
  for (const band of ["low", "medium", "high"] as const) {
    const required = typeof seats === "number" ? seats : seats?.[band];
    if (required !== undefined) row[`review_seats_${band}`] = required;
  }
  if (tracked !== undefined) row.tracked = tracked;
  if (index === -1) rows.push(row);
  else rows[index] = row;
  return { op: "setTableArray", path: ["factory", "projects"], identityKey: "project_key", value: rows };
}
