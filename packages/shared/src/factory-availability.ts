/**
 * Whether a machine's owner is willing to take Factory work.
 *
 * This is separate from Federation connectivity: a connected laptop can decline
 * work before a flight, and a machine that drops off the network keeps the last
 * plan its owner published. Each instance owns its own plan; a coordinator reads
 * it and never writes it without that owner's grant.
 */

export const FACTORY_AVAILABILITY_MODES = ["available", "draining", "unavailable"] as const;
export type FactoryAvailabilityMode = (typeof FACTORY_AVAILABILITY_MODES)[number];

/** `avoid` still accepts work but ranks after machines without the condition. */
export const FACTORY_CONDITION_POLICIES = ["allow", "avoid", "decline"] as const;
export type FactoryConditionPolicy = (typeof FACTORY_CONDITION_POLICIES)[number];

export const FACTORY_OFFLINE_KINDS = ["offline", "sleep", "departure"] as const;
export type FactoryOfflineKind = (typeof FACTORY_OFFLINE_KINDS)[number];

export const MAX_FACTORY_OFFLINE_PERIODS = 32;
export const MAX_FACTORY_DRAIN_LEAD_MINUTES = 24 * 60;
export const DEFAULT_FACTORY_DRAIN_LEAD_MINUTES = 60;
/** A power or network reading older than this says nothing about the machine now. */
export const FACTORY_CONDITIONS_MAX_AGE_MS = 5 * 60_000;

export interface FactoryOfflinePeriod {
  id: string;
  kind: FactoryOfflineKind;
  startsAt: number;
  /** Absent when the return time is unknown; the period then lasts until removed. */
  endsAt?: number;
  label?: string;
}

/** The owner's plan for one instance. */
export interface FactoryAvailabilityPlan {
  /** Increases with every owner edit; the higher revision wins. */
  revision: number;
  updatedAt: number;
  mode: FactoryAvailabilityMode;
  /** When the manual mode ends and the machine becomes available again. */
  modeUntil?: number;
  note?: string;
  periods: FactoryOfflinePeriod[];
  /** New work stops this long before a planned period starts. */
  drainLeadMinutes: number;
  onBattery: FactoryConditionPolicy;
  onMetered: FactoryConditionPolicy;
  /** The owner's own answer when the machine cannot tell whether its connection is metered. */
  meteredOverride?: boolean;
}

/** What the instance can observe about itself. `undefined` means not known. */
export interface FactoryHostConditions {
  sampledAt: number;
  onBattery?: boolean;
  onMetered?: boolean;
}

export interface FactoryAvailabilitySnapshot {
  plan: FactoryAvailabilityPlan;
  conditions?: FactoryHostConditions;
}

export type FactoryAvailabilityState = "accepting" | "draining" | "unavailable";

export type FactoryAvailabilityReason =
  | "accepting"
  | "owner_draining"
  | "owner_unavailable"
  | "planned_offline"
  | "planned_offline_soon"
  | "on_battery"
  | "on_metered_network"
  | "plan_unknown";

export interface ResolvedFactoryAvailability {
  state: FactoryAvailabilityState;
  reason: FactoryAvailabilityReason;
  /** One sentence suitable for the operator. */
  detail: string;
  /** Accepts work, but only after machines without the condition. */
  avoid: boolean;
  /** An operator may override this for one item; an owner's explicit decision may not be. */
  overridable: boolean;
  /** When this answer can next change on its own. */
  nextChangeAt?: number;
}

export function defaultFactoryAvailabilityPlan(): FactoryAvailabilityPlan {
  return {
    revision: 0,
    updatedAt: 0,
    mode: "available",
    periods: [],
    drainLeadMinutes: DEFAULT_FACTORY_DRAIN_LEAD_MINUTES,
    onBattery: "avoid",
    onMetered: "avoid",
  };
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  // Control characters could forge extra lines in a log or an Agent's tool result.
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
  return text ? text.slice(0, max) : undefined;
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

/**
 * Validates a plan from disk or from a peer. Returns `undefined` when it cannot
 * be trusted; callers must treat that as unknown, never as available.
 */
export function parseFactoryAvailabilityPlan(value: unknown): FactoryAvailabilityPlan | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!isTimestamp(raw.revision) || !isTimestamp(raw.updatedAt)) return undefined;
  if (!isOneOf(FACTORY_AVAILABILITY_MODES, raw.mode)) return undefined;
  if (!isOneOf(FACTORY_CONDITION_POLICIES, raw.onBattery)) return undefined;
  if (!isOneOf(FACTORY_CONDITION_POLICIES, raw.onMetered)) return undefined;
  if (
    !isTimestamp(raw.drainLeadMinutes)
    || raw.drainLeadMinutes > MAX_FACTORY_DRAIN_LEAD_MINUTES
  ) return undefined;
  if (raw.modeUntil !== undefined && !isTimestamp(raw.modeUntil)) return undefined;
  if (raw.meteredOverride !== undefined && typeof raw.meteredOverride !== "boolean") return undefined;
  if (!Array.isArray(raw.periods) || raw.periods.length > MAX_FACTORY_OFFLINE_PERIODS) return undefined;

  const periods: FactoryOfflinePeriod[] = [];
  const ids = new Set<string>();
  for (const entry of raw.periods as unknown[]) {
    if (!entry || typeof entry !== "object") return undefined;
    const period = entry as Record<string, unknown>;
    const id = boundedText(period.id, 64);
    if (!id || ids.has(id)) return undefined;
    if (!isOneOf(FACTORY_OFFLINE_KINDS, period.kind) || !isTimestamp(period.startsAt)) return undefined;
    if (period.endsAt !== undefined && (!isTimestamp(period.endsAt) || period.endsAt <= period.startsAt)) {
      return undefined;
    }
    ids.add(id);
    const label = boundedText(period.label, 120);
    periods.push({
      id,
      kind: period.kind,
      startsAt: period.startsAt,
      ...(period.endsAt !== undefined ? { endsAt: period.endsAt } : {}),
      ...(label ? { label } : {}),
    });
  }
  periods.sort((left, right) => left.startsAt - right.startsAt || (left.id < right.id ? -1 : 1));
  const note = boundedText(raw.note, 200);
  return {
    revision: raw.revision,
    updatedAt: raw.updatedAt,
    mode: raw.mode,
    ...(raw.modeUntil !== undefined ? { modeUntil: raw.modeUntil } : {}),
    ...(note ? { note } : {}),
    periods,
    drainLeadMinutes: raw.drainLeadMinutes,
    onBattery: raw.onBattery,
    onMetered: raw.onMetered,
    ...(raw.meteredOverride !== undefined ? { meteredOverride: raw.meteredOverride } : {}),
  };
}

export function parseFactoryHostConditions(value: unknown): FactoryHostConditions | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!isTimestamp(raw.sampledAt)) return undefined;
  return {
    sampledAt: raw.sampledAt,
    ...(typeof raw.onBattery === "boolean" ? { onBattery: raw.onBattery } : {}),
    ...(typeof raw.onMetered === "boolean" ? { onMetered: raw.onMetered } : {}),
  };
}

const OFFLINE_NOUN: Record<FactoryOfflineKind, string> = {
  offline: "planned offline period",
  sleep: "expected sleep",
  departure: "planned departure",
};

function earliest(...times: (number | undefined)[]): number | undefined {
  const known = times.filter((time): time is number => time !== undefined);
  return known.length > 0 ? Math.min(...known) : undefined;
}

/** Answer for a peer whose plan could not be read. It declines new work. */
export function unknownFactoryAvailability(detail: string): ResolvedFactoryAvailability {
  return { state: "draining", reason: "plan_unknown", detail, avoid: false, overridable: false };
}

/**
 * Resolves one instance's plan at `now`.
 *
 * Order matters: the owner's manual decision, then an active period, then an
 * upcoming period, then power and network. The strictest applicable answer wins.
 */
export function resolveFactoryAvailability(
  snapshot: FactoryAvailabilitySnapshot,
  now: number,
): ResolvedFactoryAvailability {
  const { plan } = snapshot;
  const manualActive = plan.mode !== "available"
    && (plan.modeUntil === undefined || now < plan.modeUntil);
  const active = plan.periods.find((period) => (
    period.startsAt <= now && (period.endsAt === undefined || now < period.endsAt)
  ));
  const note = plan.note ? ` ${plan.note}` : "";

  if (manualActive && plan.mode === "unavailable") {
    return {
      state: "unavailable",
      reason: "owner_unavailable",
      detail: `The owner marked this machine unavailable.${note}`,
      avoid: false,
      overridable: false,
      ...(plan.modeUntil !== undefined ? { nextChangeAt: plan.modeUntil } : {}),
    };
  }
  if (active) {
    return {
      state: "unavailable",
      reason: "planned_offline",
      detail: `This machine is in a ${OFFLINE_NOUN[active.kind]}${active.label ? ` (${active.label})` : ""}.`,
      avoid: false,
      overridable: false,
      ...(active.endsAt !== undefined ? { nextChangeAt: active.endsAt } : {}),
    };
  }

  const upcoming = plan.periods.find((period) => period.startsAt > now);
  if (manualActive) {
    const nextChangeAt = earliest(plan.modeUntil, upcoming?.startsAt);
    return {
      state: "draining",
      reason: "owner_draining",
      detail: `The owner is draining this machine: current tasks finish, new ones go elsewhere.${note}`,
      avoid: false,
      overridable: false,
      ...(nextChangeAt !== undefined ? { nextChangeAt } : {}),
    };
  }

  const drainsAt = upcoming ? upcoming.startsAt - plan.drainLeadMinutes * 60_000 : undefined;
  if (upcoming && drainsAt !== undefined && drainsAt <= now) {
    return {
      state: "draining",
      reason: "planned_offline_soon",
      detail: `New work stops before a ${OFFLINE_NOUN[upcoming.kind]}${upcoming.label ? ` (${upcoming.label})` : ""}.`,
      avoid: false,
      overridable: true,
      nextChangeAt: upcoming.startsAt,
    };
  }

  const conditions = snapshot.conditions
    && Math.abs(now - snapshot.conditions.sampledAt) <= FACTORY_CONDITIONS_MAX_AGE_MS
    ? snapshot.conditions
    : undefined;
  const observed = [
    (plan.meteredOverride ?? conditions?.onMetered) === true
      ? { policy: plan.onMetered, reason: "on_metered_network" as const, label: "on a metered connection" }
      : undefined,
    conditions?.onBattery === true
      ? { policy: plan.onBattery, reason: "on_battery" as const, label: "on battery power" }
      : undefined,
  ].filter((entry) => entry !== undefined);
  const nextChangeAt = drainsAt !== undefined ? { nextChangeAt: drainsAt } : {};
  const declined = observed.find((entry) => entry.policy === "decline");
  if (declined) {
    return {
      state: "draining",
      reason: declined.reason,
      detail: `This machine is ${declined.label} and its owner declines new work then.`,
      avoid: false,
      overridable: true,
      ...nextChangeAt,
    };
  }
  const avoided = observed.find((entry) => entry.policy === "avoid");
  if (avoided) {
    return {
      state: "accepting",
      reason: avoided.reason,
      detail: `This machine is ${avoided.label}, so other machines are preferred.`,
      avoid: true,
      overridable: true,
      ...nextChangeAt,
    };
  }
  return {
    state: "accepting",
    reason: "accepting",
    detail: "Accepting new work.",
    avoid: false,
    overridable: false,
    ...nextChangeAt,
  };
}

const STATE_RANK: Record<FactoryAvailabilityState, number> = { accepting: 0, draining: 1, unavailable: 2 };

/**
 * Two profiles on one computer share its battery, lid and network, so the
 * strictest answer applies to all of them. An override can only clear the
 * result when every restriction at that strictness is overridable.
 */
export function strictestFactoryAvailability(
  answers: readonly ResolvedFactoryAvailability[],
): ResolvedFactoryAvailability | undefined {
  return answers.reduce<ResolvedFactoryAvailability | undefined>((strictest, answer) => {
    if (!strictest) return answer;
    const difference = STATE_RANK[answer.state] - STATE_RANK[strictest.state];
    if (difference !== 0) return difference > 0 ? answer : strictest;
    if (answer.state === "accepting") return answer.avoid && !strictest.avoid ? answer : strictest;
    return strictest.overridable && !answer.overridable ? answer : strictest;
  }, undefined);
}
