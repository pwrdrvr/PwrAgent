import {
  FACTORY_CONDITION_POLICIES,
  MAX_FACTORY_DRAIN_LEAD_MINUTES,
  MAX_FACTORY_OFFLINE_PERIODS,
  parseFactoryAvailabilityPlan,
  resolveFactoryAvailability,
  type FactoryAvailabilityMode,
  type FactoryAvailabilityPlan,
  type FactoryConditionPolicy,
  type FactoryOfflineKind,
  type FactoryOfflinePeriod,
} from "@pwragent/shared/factory-availability";
import type { FactoryPeerReachState } from "@pwragent/shared/factory-delivery-loop";
import {
  MAX_FACTORY_FLEET_BUDGET_USD,
  type FactoryFleetHostView,
  type FactoryFleetWorkflow,
} from "@pwragent/shared/factory-fleet";
import { factorySetupGrants, type FactorySetupGrant } from "@pwragent/shared/setup-proposal";

export const FACTORY_GRANT_LABELS: Record<FactorySetupGrant, string> = {
  track_project: "Track the project",
  pr_late: "Run PR Late",
  semi_auto: "Act on its own (Semi-auto)",
  open_ready_pr: "Open ready pull requests",
  repair_push: "Push repairs",
  route_jev: "Use Jev for decisions",
  observe_merge: "Watch merges without merging",
};

/** Reading order for the operator: from watching to acting. */
export const FACTORY_GRANT_ORDER: readonly FactorySetupGrant[] = [
  "track_project", "observe_merge", "pr_late", "route_jev", "repair_push", "open_ready_pr", "semi_auto",
];

const REACH_LABELS: Record<Exclude<FactoryPeerReachState, "ready">, string> = {
  disconnected: "Disconnected",
  stale: "Out of date",
  denied: "Access denied",
  unsupported: "Update required",
  no_checkout: "No checkout",
};

export type FactoryMachineState = {
  label: string;
  tone: "ready" | "waiting" | "off";
  detail?: string;
};

/** One line on whether a machine can take work. A machine that did not answer never reads as accepting. */
export function factoryMachineState(host: FactoryFleetHostView, now: number): FactoryMachineState {
  const plan = host.status ? resolveFactoryAvailability(host.status.availability, now) : undefined;
  if (host.reach !== "ready") {
    const known = plan && plan.state !== "accepting" ? ` Last known: ${plan.detail}` : "";
    return {
      label: REACH_LABELS[host.reach],
      tone: "off",
      detail: `${host.reachDetail ?? "This machine did not answer."}${known}`,
    };
  }
  if (!plan) return { label: "Unknown", tone: "off", detail: "This machine has not reported its availability." };
  if (plan.state === "accepting") {
    return plan.avoid
      ? { label: "Accepting, not preferred", tone: "ready", detail: plan.detail }
      : { label: "Accepting new work", tone: "ready" };
  }
  return plan.state === "draining"
    ? { label: "Finishing current work", tone: "waiting", detail: plan.detail }
    : { label: "Unavailable", tone: "off", detail: plan.detail };
}

/** Profiles that share one computer also share its memory, processors and lid. */
export function factoryMachineSiblings(
  host: FactoryFleetHostView,
  hosts: readonly FactoryFleetHostView[],
): string[] {
  if (!host.machineId) return [];
  return hosts
    .filter((other) => other.instanceId !== host.instanceId && other.machineId === host.machineId)
    .map((other) => other.label);
}

export type FactoryWorkflowDraft = Record<string, string | boolean>;

/** Flat fields, so another instance's change moves only what the operator has not touched. */
export function factoryWorkflowDraft(
  workflow: FactoryFleetWorkflow | undefined,
  hosts: readonly FactoryFleetHostView[],
): FactoryWorkflowDraft {
  const draft: FactoryWorkflowDraft = { budget: workflow ? String(workflow.dailyBudgetUsd) : "" };
  const members = new Set(workflow?.members ?? []);
  for (const id of new Set([...hosts.map((host) => host.instanceId), ...members])) {
    draft[`member:${id}`] = members.has(id);
  }
  for (const grant of factorySetupGrants) draft[`grant:${grant}`] = workflow?.grants.includes(grant) ?? false;
  return draft;
}

export function factoryDraftSelection(draft: FactoryWorkflowDraft, prefix: "member" | "manager"): string[] {
  return Object.keys(draft)
    .filter((key) => key.startsWith(`${prefix}:`) && draft[key] === true)
    .map((key) => key.slice(prefix.length + 1));
}

export function factoryDraftGrants(draft: FactoryWorkflowDraft): FactorySetupGrant[] {
  return factorySetupGrants.filter((grant) => draft[`grant:${grant}`] === true);
}

/** Reads a dollar field. An empty field is not zero: zero forbids spending. */
export function parseFactoryBudget(value: string): number | undefined {
  const text = value.trim();
  if (!/^\d+(\.\d{1,2})?$/u.test(text)) return undefined;
  const usd = Number(text);
  return usd <= MAX_FACTORY_FLEET_BUDGET_USD ? usd : undefined;
}

/** `datetime-local` text in this computer's time zone. */
export function toLocalDateTimeInput(at: number | undefined): string {
  if (at === undefined) return "";
  const date = new Date(at);
  const pad = (value: number, length = 2) => String(value).padStart(length, "0");
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function fromLocalDateTimeInput(value: string): number | undefined {
  const at = value ? new Date(value).getTime() : Number.NaN;
  return Number.isSafeInteger(at) && at >= 0 ? at : undefined;
}

/** A period being edited. Its start can be empty until the operator fills it in. */
export type FactoryPeriodDraft = {
  id: string;
  kind: FactoryOfflineKind;
  startsAt?: number;
  endsAt?: number;
  label?: string;
};

export type FactoryAvailabilityDraft = {
  mode: FactoryAvailabilityMode;
  /** Epoch milliseconds as text, or empty for no end. */
  modeUntil: string;
  note: string;
  drainLead: string;
  onBattery: FactoryConditionPolicy;
  onMetered: FactoryConditionPolicy;
  metered: "detect" | "yes" | "no";
  /** `FactoryPeriodDraft[]` as JSON: the draft hook compares plain values. */
  periods: string;
};

/** The plan as it applies now: what has ended is not offered for editing or saved again. */
export function factoryAvailabilityDraft(plan: FactoryAvailabilityPlan, now: number): FactoryAvailabilityDraft {
  const ended = plan.modeUntil !== undefined && plan.modeUntil <= now;
  return {
    mode: ended ? "available" : plan.mode,
    modeUntil: ended || plan.modeUntil === undefined ? "" : String(plan.modeUntil),
    note: plan.note ?? "",
    drainLead: String(plan.drainLeadMinutes),
    onBattery: plan.onBattery,
    onMetered: plan.onMetered,
    metered: plan.meteredOverride === undefined ? "detect" : plan.meteredOverride ? "yes" : "no",
    periods: JSON.stringify(plan.periods.filter(({ endsAt }) => endsAt === undefined || endsAt > now)),
  };
}

export function readPeriodDrafts(draft: Pick<FactoryAvailabilityDraft, "periods">): FactoryPeriodDraft[] {
  return JSON.parse(draft.periods) as FactoryPeriodDraft[];
}

export type FactoryAvailabilityEdit =
  | { ok: true; plan: Omit<FactoryAvailabilityPlan, "revision" | "updatedAt"> }
  | { ok: false; error: string };

/** Turns the form into a plan, or says which field to fix. */
export function factoryAvailabilityEdit(draft: FactoryAvailabilityDraft, now: number): FactoryAvailabilityEdit {
  const drainLeadMinutes = /^\d+$/u.test(draft.drainLead.trim()) ? Number(draft.drainLead) : Number.NaN;
  if (!(drainLeadMinutes <= MAX_FACTORY_DRAIN_LEAD_MINUTES)) {
    return { ok: false, error: `Stop new work between 0 and ${MAX_FACTORY_DRAIN_LEAD_MINUTES} minutes before.` };
  }
  const modeUntil = draft.mode !== "available" && draft.modeUntil ? Number(draft.modeUntil) : undefined;
  if (modeUntil !== undefined && modeUntil <= now) {
    return { ok: false, error: "Choose a time in the future, or leave the end time empty." };
  }
  const drafts = readPeriodDrafts(draft);
  if (drafts.length > MAX_FACTORY_OFFLINE_PERIODS) {
    return { ok: false, error: `Keep at most ${MAX_FACTORY_OFFLINE_PERIODS} planned times.` };
  }
  const periods: FactoryOfflinePeriod[] = [];
  for (const { startsAt, ...period } of drafts) {
    if (startsAt === undefined) return { ok: false, error: "Every planned time needs a start." };
    if (period.endsAt !== undefined && period.endsAt <= startsAt) {
      return { ok: false, error: "A planned time must end after it starts." };
    }
    periods.push({ ...period, startsAt });
  }
  const parsed = parseFactoryAvailabilityPlan({
    revision: 0,
    updatedAt: 0,
    mode: draft.mode,
    ...(modeUntil !== undefined ? { modeUntil } : {}),
    ...(draft.note.trim() ? { note: draft.note } : {}),
    periods,
    drainLeadMinutes,
    onBattery: draft.onBattery,
    onMetered: draft.onMetered,
    ...(draft.metered === "detect" ? {} : { meteredOverride: draft.metered === "yes" }),
  });
  if (!parsed) return { ok: false, error: "This availability is not valid. Check the planned times." };
  const { revision: _revision, updatedAt: _updatedAt, ...plan } = parsed;
  return { ok: true, plan };
}

export const FACTORY_CONDITION_LABELS: Record<FactoryConditionPolicy, string> = {
  allow: "Take work as usual",
  avoid: "Only when no other machine can",
  decline: "Take no new work",
};

export const FACTORY_CONDITION_OPTIONS = FACTORY_CONDITION_POLICIES.map((value) => ({
  value,
  label: FACTORY_CONDITION_LABELS[value],
}));
