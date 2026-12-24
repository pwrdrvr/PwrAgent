import {
  defaultFactoryAvailabilityPlan, parseFactoryAvailabilityPlan, type FactoryAvailabilityPlan,
} from "@pwragent/shared/factory-availability";
import {
  MAX_FACTORY_FLEET_BUDGET_USD,
  MAX_FACTORY_FLEET_MANAGERS,
  factoryFleetGrants,
  type FactoryBudgetShare,
  type FactoryFleetEnrollment,
  type FactoryFleetGrant,
  type FactoryFleetRecord,
} from "@pwragent/shared/factory-fleet";
import { normalizeCanonicalRepositoryKey } from "@pwragent/shared/factory-federation";
import type { FactoryProjectModelRole } from "@pwragent/shared/factory-workflow";
import type { DesktopSettingsConfigPatch } from "@pwragent/shared/contracts/settings";
import { modelOptionFields, modelOptionValues, modelRoles, readModelOptions } from "./factory-project-automation";
import type { TomlEdit, TomlEditScalar, TomlTables, TomlValue } from "./toml-editor";

type Row = Record<string, TomlEditScalar | string[]>;
type FactoryPatch = NonNullable<DesktopSettingsConfigPatch["factory"]>;

const AVAILABILITY = ["factory", "availability"] as const;
const ENROLLMENT = ["factory", "enrollment"] as const;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function usd(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_FACTORY_FLEET_BUDGET_USD;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function grants(value: unknown): FactoryFleetGrant[] {
  const listed = new Set(strings(value));
  return factoryFleetGrants.filter((grant) => listed.has(grant));
}

function rows(value: TomlValue | undefined): Row[] {
  return Array.isArray(value)
    ? (value as unknown[]).filter((row): row is Row => !!row && typeof row === "object").map((row) => ({ ...row }))
    : [];
}

function readAvailability(table: Record<string, TomlValue> | undefined): FactoryAvailabilityPlan | undefined {
  if (!table) return undefined;
  const parsed = parseFactoryAvailabilityPlan({
    revision: table.revision ?? 0,
    updatedAt: table.updated_at ?? 0,
    mode: table.mode ?? "available",
    modeUntil: table.mode_until,
    note: table.note,
    drainLeadMinutes: table.drain_lead_minutes ?? defaultFactoryAvailabilityPlan().drainLeadMinutes,
    onBattery: table.on_battery ?? "avoid",
    onMetered: table.on_metered ?? "avoid",
    meteredOverride: table.metered,
    periods: rows(table.periods).map((row) => ({
      id: row.id, kind: row.kind, startsAt: row.starts_at, endsAt: row.ends_at, label: row.label,
    })),
  });
  // An owner who wrote a plan meant to limit something, so an unreadable one takes no new work.
  return parsed ?? {
    ...defaultFactoryAvailabilityPlan(),
    revision: count(table.revision) ? table.revision : 0,
    mode: "draining",
    note: "The saved availability plan cannot be read.",
  };
}

function availabilityEdits(plan: FactoryAvailabilityPlan): TomlEdit[] {
  const parsed = parseFactoryAvailabilityPlan(plan);
  if (!parsed) throw new Error("Invalid Factory availability plan.");
  const set = (key: string, value: TomlEditScalar | readonly Record<string, TomlEditScalar>[] | undefined): TomlEdit =>
    value === undefined
      ? { op: "delete", path: [...AVAILABILITY, key] }
      : { op: "set", path: [...AVAILABILITY, key], value };
  return [
    set("revision", parsed.revision),
    set("updated_at", parsed.updatedAt),
    set("mode", parsed.mode),
    set("mode_until", parsed.modeUntil),
    set("note", parsed.note),
    set("drain_lead_minutes", parsed.drainLeadMinutes),
    set("on_battery", parsed.onBattery),
    set("on_metered", parsed.onMetered),
    set("metered", parsed.meteredOverride),
    set("periods", parsed.periods.length
      ? parsed.periods.map((period) => ({
        id: period.id,
        kind: period.kind,
        starts_at: period.startsAt,
        ...(period.endsAt !== undefined ? { ends_at: period.endsAt } : {}),
        ...(period.label ? { label: period.label } : {}),
      }))
      : undefined),
  ];
}

/** Anything unreadable leaves the machine unenrolled, because enrollment grants authority. */
function readEnrollment(table: Record<string, TomlValue> | undefined): FactoryFleetEnrollment | undefined {
  if (!table || !usd(table.daily_spend_usd)) return undefined;
  const managers = [...new Set(strings(table.managers).map((id) => id.trim()).filter(Boolean))];
  if (managers.length > MAX_FACTORY_FLEET_MANAGERS) return undefined;
  const planDigest = text(table.plan_digest);
  const models: Partial<Record<FactoryProjectModelRole, string>> = {};
  for (const role of modelRoles) {
    const model = text(table[`${role}_model`]);
    if (model) models[role] = model;
  }
  const modelOptions = readModelOptions(table, models);
  if (!modelOptions) return undefined;
  return {
    managers,
    grants: grants(table.grants),
    dailySpendUsd: table.daily_spend_usd,
    ...(planDigest && usd(table.turn_max_usd)
      ? {
        costs: {
          planDigest,
          models,
          ...(Object.keys(modelOptions).length ? { modelOptions } : {}),
          turnMaxUsd: table.turn_max_usd,
          ...(usd(table.jev_max_usd) ? { jevMaxUsd: table.jev_max_usd } : {}),
        },
      }
      : {}),
  };
}

function enrollmentEdits(enrollment: FactoryFleetEnrollment | null): TomlEdit[] {
  if (enrollment && (!usd(enrollment.dailySpendUsd) || enrollment.managers.length > MAX_FACTORY_FLEET_MANAGERS)) {
    throw new Error("Invalid Factory enrollment.");
  }
  const costs = enrollment?.costs;
  const options = modelOptionValues(costs?.modelOptions);
  const values: Record<string, TomlEditScalar | readonly string[] | undefined> = {
    managers: enrollment?.managers,
    grants: enrollment?.grants,
    daily_spend_usd: enrollment?.dailySpendUsd,
    plan_digest: costs?.planDigest,
    turn_max_usd: costs?.turnMaxUsd,
    jev_max_usd: costs?.jevMaxUsd,
    ...Object.fromEntries(modelOptionFields.map((field) => [field, options[field]])),
    ...Object.fromEntries(modelRoles.map((role) => [`${role}_model`, costs?.models[role]])),
  };
  return Object.entries(values).map(([key, value]) => value === undefined
    ? { op: "delete", path: [...ENROLLMENT, key] }
    : { op: "set", path: [...ENROLLMENT, key], value });
}

function readFleet(stored: TomlValue | undefined): Record<string, FactoryFleetRecord> | undefined {
  const fleet: Record<string, FactoryFleetRecord> = {};
  for (const row of rows(stored)) {
    const repositoryKey = text(row.repository_key) && normalizeCanonicalRepositoryKey(text(row.repository_key)!);
    const updatedByInstanceId = text(row.updated_by);
    // The first row wins, because that is the one a save updates.
    if (!repositoryKey || fleet[repositoryKey]) continue;
    // An unreadable row still marks the project as managed, with nothing to spend.
    const valid = updatedByInstanceId && count(row.revision) && count(row.updated_at) && usd(row.daily_budget_usd);
    const coordinatorId = text(row.share_coordinator);
    const share: FactoryBudgetShare | undefined = valid && coordinatorId
      && usd(row.share_usd) && usd(row.share_ceiling_usd) && count(row.share_epoch) && count(row.share_sequence)
      ? {
        repositoryKey,
        usd: row.share_usd,
        ceilingUsd: row.share_ceiling_usd,
        refineryEpoch: row.share_epoch,
        sequence: row.share_sequence,
        coordinatorId,
      }
      : undefined;
    const ownerProjectKey = text(row.project_key);
    fleet[repositoryKey] = {
      workflow: valid
        ? {
          repositoryKey,
          revision: row.revision as number,
          updatedAt: row.updated_at as number,
          updatedByInstanceId,
          members: strings(row.members),
          grants: grants(row.grants),
          dailyBudgetUsd: row.daily_budget_usd as number,
        }
        : { repositoryKey, revision: 0, updatedAt: 0, updatedByInstanceId: "", members: [], grants: [], dailyBudgetUsd: 0 },
      ...(ownerProjectKey ? { ownerProjectKey } : {}),
      ...(share ? { share } : {}),
      ...(row.settled_grants !== undefined ? { settled: grants(row.settled_grants) } : {}),
    };
  }
  return Object.keys(fleet).length ? fleet : undefined;
}

const FLEET_FIELDS = [
  "repository_key", "project_key", "revision", "updated_at", "updated_by", "members", "grants", "daily_budget_usd",
  "share_usd", "share_ceiling_usd", "share_epoch", "share_sequence", "share_coordinator", "settled_grants",
];

function fleetEdit(stored: TomlValue | undefined, record: FactoryFleetRecord): TomlEdit {
  const { workflow, share } = record;
  const repositoryKey = normalizeCanonicalRepositoryKey(workflow.repositoryKey);
  if (!repositoryKey || !usd(workflow.dailyBudgetUsd) || (share && (!usd(share.usd) || !usd(share.ceilingUsd)))) {
    throw new Error("Invalid Factory fleet record.");
  }
  // Keep the stored spelling, so the save updates that row and leaves a newer version's fields in it.
  const storedKey = rows(stored).map((row) => row.repository_key).find((key): key is string =>
    typeof key === "string" && normalizeCanonicalRepositoryKey(key) === repositoryKey) ?? repositoryKey;
  const next: Row = {
    repository_key: storedKey,
    ...(record.ownerProjectKey ? { project_key: record.ownerProjectKey } : {}),
    revision: workflow.revision,
    updated_at: workflow.updatedAt,
    updated_by: workflow.updatedByInstanceId,
    members: [...workflow.members],
    grants: [...workflow.grants],
    daily_budget_usd: workflow.dailyBudgetUsd,
    ...(share
      ? {
        share_usd: share.usd,
        share_ceiling_usd: share.ceilingUsd,
        share_epoch: share.refineryEpoch,
        share_sequence: share.sequence,
        share_coordinator: share.coordinatorId,
      }
      : {}),
    ...(record.settled ? { settled_grants: [...record.settled] } : {}),
  };
  return {
    op: "setTableArray",
    path: ["factory", "fleet"],
    identityKey: "repository_key",
    value: [next],
    // A withdrawn share or checkout must leave the file. Fields from a newer version stay.
    replaceRowsWhere: { field: "repository_key", equals: storedKey, ownedFields: FLEET_FIELDS },
  };
}

export function readFactoryFleetConfig(tables: TomlTables): {
  availability?: FactoryAvailabilityPlan;
  enrollment?: FactoryFleetEnrollment;
  fleet?: Record<string, FactoryFleetRecord>;
} {
  const availability = readAvailability(tables["factory.availability"]);
  const enrollment = readEnrollment(tables["factory.enrollment"]);
  const fleet = readFleet(tables.factory?.fleet);
  return {
    ...(availability ? { availability } : {}),
    ...(enrollment ? { enrollment } : {}),
    ...(fleet ? { fleet } : {}),
  };
}

export function factoryFleetEdits(patch: FactoryPatch, tables: TomlTables): TomlEdit[] {
  return [
    ...(patch.availability ? availabilityEdits(patch.availability) : []),
    ...(patch.enrollment !== undefined ? enrollmentEdits(patch.enrollment) : []),
    ...(patch.fleetRecord ? [fleetEdit(tables.factory?.fleet, patch.fleetRecord)] : []),
  ];
}
