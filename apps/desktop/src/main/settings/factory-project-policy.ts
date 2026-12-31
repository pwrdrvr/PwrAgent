import { FACTORY_TRACKER_KINDS, isFactoryWorktreePoolSize } from "@pwragent/shared/factory-delivery-loop";
import type { TomlEdit, TomlEditScalar, TomlValue } from "./toml-editor";
import type { FactoryLocalProjectPolicy } from "@pwragent/shared/factory-autopilot";
import { isFactoryProjectKey, normalizeCanonicalRepositoryKey } from "@pwragent/shared/factory-federation";
import {
  FACTORY_EXECUTION_TARGETS,
  MAX_FACTORY_STAGE_WIP_CAP,
} from "@pwragent/shared/factory-placement";
import type { FactoryRefineryAssignment, FactoryRefineryMode } from "@pwragent/shared/factory-refinery";

type Validator = (value: unknown) => boolean;
const bool: Validator = (value) => typeof value === "boolean";
const text: Validator = (value) => typeof value === "string" && value.trim().length > 0 && value.length <= 128;
const score: Validator = (value) => typeof value === "number" && value >= 0 && value <= 1;
const nonNegNumber: Validator = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const integer = (min: number, max = Number.MAX_SAFE_INTEGER): Validator =>
  (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const oneOf = (...values: string[]): Validator => (value) => typeof value === "string" && values.includes(value);
const trackerKind = oneOf(...FACTORY_TRACKER_KINDS);
const trackerList: Validator = (value) => (
  Array.isArray(value) && value.length <= FACTORY_TRACKER_KINDS.length && value.every(trackerKind)
);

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

const optionalClearableText: Validator = (value) => value === undefined || value === "" || text(value);

const placementValidators = {
  executionTarget: oneOf(...FACTORY_EXECUTION_TARGETS),
  pinnedInstanceId: optionalClearableText,
  pinnedHostLabel: optionalClearableText,
  requireOutpostForExternalPrs: bool,
} satisfies Record<keyof NonNullable<FactoryLocalProjectPolicy["placement"]>, Validator>;
const stageWipValidators = {
  implement: integer(1, MAX_FACTORY_STAGE_WIP_CAP),
  fix: integer(1, MAX_FACTORY_STAGE_WIP_CAP),
  review: integer(1, MAX_FACTORY_STAGE_WIP_CAP),
  preflight: integer(1, MAX_FACTORY_STAGE_WIP_CAP),
  reservedReviewSlots: integer(0, MAX_FACTORY_STAGE_WIP_CAP),
  maxTotalConcurrent: integer(1, MAX_FACTORY_STAGE_WIP_CAP),
} satisfies Record<keyof NonNullable<FactoryLocalProjectPolicy["stageWipCaps"]>, Validator>;

function isFactoryProjectPolicy(value: unknown): value is FactoryLocalProjectPolicy {
  return matchesFields(value, {
    autopilotMode: oneOf("off", "observe", "semi_auto"), preferredBackend: text, linearTeam: text, linearProject: text,
    prImport: oneOf("linked", "mine", "all"),
    dailySpendUsd: nonNegNumber,
    maxConcurrentRuns: integer(1, 20),
    worktreePoolSize: isFactoryWorktreePoolSize,
    enabledTrackers: trackerList,
    standingMergeAuthority: bool,
    autoContinueAfterMerge: bool,
    placement: (placement) => matchesFields(placement, placementValidators),
    stageWipCaps: (caps) => matchesFields(caps, stageWipValidators),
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
  ["autopilotMode", "autopilot_mode"], ["prImport", "pr_import"], ["linearTeam", "linear_team"], ["preferredBackend", "preferred_backend"],
  ["linearProject", "linear_project"],
  ["dailySpendUsd", "daily_spend_usd"], ["maxConcurrentRuns", "max_concurrent_runs"],
  ["enabledTrackers", "enabled_trackers"], ["standingMergeAuthority", "standing_merge_authority"],
  ["autoContinueAfterMerge", "auto_continue_after_merge"], ["worktreePoolSize", "worktree_pool_size"],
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
const placementFields = [
  ["executionTarget", "placement_execution_target"],
  ["pinnedInstanceId", "placement_pinned_instance_id"],
  ["pinnedHostLabel", "placement_pinned_host_label"],
  ["requireOutpostForExternalPrs", "placement_require_outpost_for_external_prs"],
] as const;
const stageWipFields = [
  ["implement", "wip_cap_implement"],
  ["fix", "wip_cap_fix"],
  ["review", "wip_cap_review"],
  ["preflight", "wip_cap_preflight"],
  ["reservedReviewSlots", "wip_cap_reserved_review_slots"],
  ["maxTotalConcurrent", "wip_cap_max_total"],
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
    if (typeof key !== "string" || !isFactoryProjectKey(key)) continue;
    if (typeof row.tracked === "boolean") (settings.tracking ??= {})[key] = row.tracked;
    const review = readFields(row, reviewFields);
    const seats = readFields(row, [["low", "review_seats_low"], ["medium", "review_seats_medium"], ["high", "review_seats_high"]]);
    if (Object.keys(seats).length) Object.assign(review, { requiredReviewers: seats });
    const risk = readFields(row, riskFields);
    const placement = readFields(row, placementFields);
    const stageWipCaps = readFields(row, stageWipFields);
    const values = {
      ...readFields(row, fields),
      ...(Object.keys(review).length ? { reviewPolicy: review } : {}),
      ...(Object.keys(risk).length ? { riskRouting: risk } : {}),
      ...(Object.keys(placement).length ? { placement } : {}),
      ...(Object.keys(stageWipCaps).length ? { stageWipCaps } : {}),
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
  if (!isFactoryProjectKey(projectKey)) throw new Error("Expected a valid Factory project key.");
  const rows = projectRows(stored);
  const index = rows.findIndex((row) => row.project_key === projectKey);
  const row: ProjectRow = { ...rows[index], project_key: projectKey };
  const patch = parseFactoryProjectPolicy(local ?? {});
  // Older profiles inferred tracking from the mode. Preserve that membership
  // when the last non-default setting goes away, without overriding untracking.
  if (patch.autopilotMode === "off" && row.tracked === undefined
    && (row.autopilot_mode === "observe" || row.autopilot_mode === "semi_auto")) {
    row.tracked = true;
  }
  for (const [field, key] of fields) if (patch[field] !== undefined) row[key] = patch[field];
  for (const [field, key] of reviewFields) if (patch.reviewPolicy?.[field] !== undefined) row[key] = patch.reviewPolicy[field];
  for (const [field, key] of riskFields) if (patch.riskRouting?.[field] !== undefined) row[key] = patch.riskRouting[field];
  let clearPlacementPins = false;
  if (patch.placement) {
    const normalizedPin = typeof patch.placement.pinnedInstanceId === "string"
      ? patch.placement.pinnedInstanceId.trim()
      : "";
    const normalizedLabel = typeof patch.placement.pinnedHostLabel === "string"
      ? patch.placement.pinnedHostLabel.trim()
      : "";
    for (const [field, key] of placementFields) {
      const value = patch.placement[field];
      if (field === "pinnedInstanceId") {
        if (normalizedPin) row[key] = normalizedPin;
      } else if (field === "pinnedHostLabel") {
        if (normalizedLabel) row[key] = normalizedLabel;
      } else if (value !== undefined) {
        row[key] = value;
      }
    }
    // Clear any stale pinned host when the caller explicitly clears pinnedInstanceId
    // (undefined or "") or specifies an executionTarget without a pinnedInstanceId
    // (covering local, any, "Any Contained Outpost", and target switches across IPC).
    const explicitPinCleared = Boolean(
      local?.placement
      && "pinnedInstanceId" in local.placement
      && !normalizedPin,
    );
    const targetWithoutPin = Boolean(
      patch.placement.executionTarget
      && !normalizedPin,
    );
    if (explicitPinCleared || targetWithoutPin) {
      delete row.placement_pinned_instance_id;
      delete row.placement_pinned_host_label;
      clearPlacementPins = true;
    }
  }
  for (const [field, key] of stageWipFields) if (patch.stageWipCaps?.[field] !== undefined) row[key] = patch.stageWipCaps[field];
  const seats = patch.reviewPolicy?.requiredReviewers;
  for (const band of ["low", "medium", "high"] as const) {
    const required = typeof seats === "number" ? seats : seats?.[band];
    if (required !== undefined) row[`review_seats_${band}`] = required;
  }
  if (tracked !== undefined) row.tracked = tracked;
  if (index === -1) rows.push(row);
  else rows[index] = row;
  return {
    op: "setTableArray",
    path: ["factory", "projects"],
    identityKey: "project_key",
    value: rows,
    ...(clearPlacementPins
      ? {
        replaceRowsWhere: {
          field: "project_key",
          equals: projectKey,
          ownedFields: ["placement_pinned_instance_id", "placement_pinned_host_label"],
        },
      }
      : {}),
  };
}

const REFINERY_MODES = new Set<FactoryRefineryMode>(["auto", "pinned", "disabled"]);

/**
 * Reads `[[factory.refinery]]` per-repository Singleton Refinery assignments.
 * Invalid hand-edited rows are skipped without breaking other profile settings.
 */
export function readFactoryRefineryAssignments(
  stored: TomlValue | undefined,
): Record<string, FactoryRefineryAssignment> | undefined {
  const assignments: Record<string, FactoryRefineryAssignment> = {};
  for (const row of projectRows(stored)) {
    const rawRepo = row.repository_key;
    if (typeof rawRepo !== "string") continue;
    const repositoryKey = normalizeCanonicalRepositoryKey(rawRepo);
    if (!repositoryKey) continue;
    const mode = row.mode;
    if (typeof mode !== "string" || !REFINERY_MODES.has(mode as FactoryRefineryMode)) continue;
    const epoch = row.epoch;
    if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) continue;
    const updatedAt = row.updated_at;
    if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt) || updatedAt < 0) continue;
    const isPinned = mode === "pinned";
    const hostInstanceId = isPinned && typeof row.host_instance_id === "string" && row.host_instance_id.trim()
      ? row.host_instance_id.trim()
      : undefined;
    if (isPinned && !hostInstanceId) continue;
    const hostLabel = isPinned && typeof row.host_label === "string" && row.host_label.trim()
      ? row.host_label.trim()
      : undefined;
    const updatedByInstanceId = typeof row.updated_by_instance_id === "string" && row.updated_by_instance_id.trim()
      ? row.updated_by_instance_id.trim()
      : undefined;
    assignments[repositoryKey] = {
      repositoryKey,
      mode: mode as FactoryRefineryMode,
      epoch,
      updatedAt,
      ...(hostInstanceId ? { hostInstanceId } : {}),
      ...(hostLabel ? { hostLabel } : {}),
      ...(updatedByInstanceId ? { updatedByInstanceId } : {}),
    };
  }
  return Object.keys(assignments).length > 0 ? assignments : undefined;
}

export function factoryRefineryAssignmentEdit(
  stored: TomlValue | undefined,
  assignment: FactoryRefineryAssignment,
): Extract<TomlEdit, { op: "setTableArray" }> & { value: ProjectRow[] } {
  const repositoryKey = normalizeCanonicalRepositoryKey(assignment.repositoryKey);
  if (!repositoryKey) throw new Error("Expected a valid canonical repositoryKey for Refinery assignment.");
  if (!REFINERY_MODES.has(assignment.mode)) throw new Error("Invalid Factory Refinery mode.");
  if (assignment.mode === "pinned" && (!assignment.hostInstanceId || !assignment.hostInstanceId.trim())) {
    throw new Error("Pinned Refinery assignment requires hostInstanceId.");
  }
  if (!Number.isSafeInteger(assignment.epoch) || assignment.epoch < 0) {
    throw new Error("Invalid Factory Refinery epoch.");
  }
  const rows = projectRows(stored);
  const index = rows.findIndex(
    (row) => typeof row.repository_key === "string" && normalizeCanonicalRepositoryKey(row.repository_key) === repositoryKey,
  );
  const isPinned = assignment.mode === "pinned";
  const nextRow: ProjectRow = {
    repository_key: repositoryKey,
    mode: assignment.mode,
    epoch: assignment.epoch,
    updated_at: Math.max(0, Math.floor(assignment.updatedAt)),
    ...(isPinned && assignment.hostInstanceId?.trim() ? { host_instance_id: assignment.hostInstanceId.trim() } : {}),
    ...(isPinned && assignment.hostLabel?.trim() ? { host_label: assignment.hostLabel.trim() } : {}),
    ...(assignment.updatedByInstanceId?.trim() ? { updated_by_instance_id: assignment.updatedByInstanceId.trim() } : {}),
  };
  if (index === -1) rows.push(nextRow);
  else rows[index] = nextRow;
  return { op: "setTableArray", path: ["factory", "refinery"], identityKey: "repository_key", value: rows };
}
