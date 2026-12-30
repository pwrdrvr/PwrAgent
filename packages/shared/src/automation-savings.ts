import type { AutomationDetail } from "./contracts/automations";

type ScheduleFields = Pick<AutomationDetail,
  "id" | "backend" | "threadId" | "status" | "schedule" | "nextRunAt" | "lastRunAt" | "lastRunStatus">;
export type DreamingSchedule = ScheduleFields & DreamingScope;
export type DreamingSchedules = { schedules: DreamingSchedule[]; truncated: boolean };

/** Visibility must be checked first. Any visible Agent may run a scan for a scope. */
export function sameDreamingScope(left: DreamingScope, right: DreamingScope) {
  return left.projectKey === right.projectKey && left.targetProjectKey === right.targetProjectKey;
}

export function dreamingFailed(status: string | undefined) {
  return status === "failed" || status === "cancelled";
}

export function newerDreamingFailure(scan: DreamingScope & { at: number }, last?: DreamingResult["last"]) {
  return !!last && last.at > scan.at && sameDreamingScope(scan, last) && dreamingFailed(last.status);
}

/** Use the same owner clock and exact scope's schedule on desktop and phone. */
export function dreamingScheduleEvent(schedule: DreamingSchedule, now: number) {
  if (schedule.status !== "enabled") return;
  const missed = schedule.nextRunAt !== undefined && schedule.nextRunAt < now ? schedule.nextRunAt : 0;
  const failed = dreamingFailed(schedule.lastRunStatus) ? schedule.lastRunAt ?? 0 : 0;
  const at = Math.max(failed, missed);
  if (!at) return;
  return { at, reason: failed >= missed ? "Scheduled run " + schedule.lastRunStatus : "Scheduled scan missed" };
}

export function oldDreamingScan(at: number, now: number, schedule?: DreamingSchedule, newerFailed = false) {
  if (newerFailed || now - at > 7 * 86_400_000) return true;
  return !!schedule && (dreamingScheduleEvent(schedule, now)?.at ?? 0) > at;
}

export function oldDreamingScope(scan: DreamingScope & { at: number }, now: number,
  schedules: readonly DreamingSchedule[], newerFailed = false) {
  return oldDreamingScan(scan.at, now, undefined, newerFailed)
    || schedules.some(row => sameDreamingScope(scan, row) && oldDreamingScan(scan.at, now, row));
}

/** This only checks the wire format. The owner resolves the registered directory at run time. */
export function dreamingScopeFields(input: unknown): DreamingScope | undefined {
  if (input === undefined) return {};
  if (input === null || typeof input !== "object" || Array.isArray(input)) return;
  const { projectKey, targetProjectKey } = input as Record<string, unknown>;
  if (projectKey !== undefined && targetProjectKey !== undefined) return;
  const key = projectKey === undefined ? targetProjectKey : projectKey;
  if (key === undefined) return {};
  if (typeof key !== "string" || !key.startsWith("directory:") || key.length <= "directory:".length
    || key.length > 1024 || key.trim() !== key) return;
  return projectKey === undefined ? { targetProjectKey: key } : { projectKey: key };
}

/** Project the same public fields from an owner read and a mutation response. */
export function dreamingScheduleSummary(automation: ScheduleFields & Pick<AutomationDetail, "scriptInput">): DreamingSchedule {
  const { id, backend, threadId, status, schedule, nextRunAt, lastRunAt, lastRunStatus, scriptInput } = automation;
  const scope = dreamingScopeFields(scriptInput);
  if (!scope) throw new Error("Check the project on this Dreaming schedule.");
  return { id, backend, threadId, status, schedule, nextRunAt, lastRunAt, lastRunStatus, ...scope };
}

export type DreamingActor = Pick<DreamingSchedule, "backend" | "threadId">;
export type DreamingCandidate = { source: string; slug: string; runs: number; micros: number; tokens: number };
export type DreamingScope = {
  /** Filter by this exact local Directories key. */
  projectKey?: string;
  /** Explicit destination for profile-only evidence. Never inferred from the scanning Agent. */
  targetProjectKey?: string;
};

export function isDreamingBuilderKey(key: unknown): key is string {
  return typeof key === "string" && /^dream-build-[0-9a-f]{64}$/.test(key);
}

export type DreamingProposal = DreamingCandidate & DreamingScope & {
  key: string;
  sources?: (DreamingActor & { title: string })[];
  /** Local operator preview only. Quotes never enter the repair prompt. */
  knowledge?: { citation: string; text: string }[];
  knowledgeMode?: "lexical" | "hybrid" | "unavailable";
  actor?: DreamingActor;
  kind: "tool" | "script" | "skill";
  title: string;
  detail: string;
  plan: string;
  verification: string[];
  failures: number;
  /** Distinct runs with a failure, error diagnostic or unchanged retry. */
  affectedRuns: number;
  retries: number;
  errors: number;
  threads: number;
  lastAt: number;
  status: "new" | "open" | "done" | "dismissed";
  todoId?: string;
  launched?: boolean;
};

export type DreamingEvaluation = DreamingScope & {
  id: string; slug: string; startedAt: number; status: "collecting" | "improved" | "regressed" | "unchanged" | "inconclusive";
  /** Local operator navigation only, resolved from the current launch receipt. */
  startedThread?: DreamingActor & { instanceId?: string };
  sampled?: boolean;
  metric: "usd" | "tokens" | "failurePct"; before: number; after?: number; beforeRuns: number; afterRuns: number;
  beforeSuccessPct?: number; afterSuccessPct?: number;
};
export type DreamingRequest =
  | { action: "status" }
  | ({ action: "preview" } & DreamingScope)
  | ({ action: "run"; actor: DreamingActor } & DreamingScope)
  | { action: "test" | "track"; actor: DreamingActor; todoId: string };
/** A deterministic review suggestion. No execution action or source file contents. */
export type DreamingGuidance = {
  key: string;
  file: string;
  digest: string;
  title: string;
  detail: string;
  plan: string;
  beforeBytes: number;
  afterBytes: number;
  verification: string[];
  citations: { backend: string; threadId: string; turnId: string }[];
};

/** Most recent completed v2 run in this exact scope. Preview never writes this. */
export type DreamingScan = DreamingScope & {
  at: number;
  sampled: boolean;
  actor: DreamingActor;
  open: { key: string; todoId: string; actor: DreamingActor }[];
};

export type DreamingResult = {
  scans?: DreamingScan[];
  /** Resolved only for the local operator. Never trust a link parsed from the draft text. */
  reviewSources?: (DreamingScan["open"][number] & {
    sources: (DreamingActor & { title: string })[];
    unavailable?: number;
  })[];
  /** A start is not an adoption. The operator confirms deployment with track. */
  startedFixes?: (DreamingScope & {
    todoId: string;
    actor: DreamingActor;
    title: string;
    startedThread?: DreamingActor & { instanceId?: string };
  })[];
  last?: DreamingScope & { status: string; exit?: string; at: number; actor: DreamingActor };
  nextAllowedAt?: number;
  preview?: DreamingScope & {
    candidates: DreamingCandidate[];
    proposals?: DreamingProposal[];
    guidance?: DreamingGuidance[];
    sampled: boolean;
    estimatedUsd: number;
    coverage?: { eligible: number; read: number; failed: number; omitted: number };
    omittedFindings?: number;
  };
  test?: { passed: boolean; detail: string };
  evaluations: DreamingEvaluation[];
};

export const savingsPresets = ["smol", "regular", "smart", "ultra"] as const;
export const savingsWindows = [7, 30, 90] as const;
export type SavingsRequest = { baseline: typeof savingsPresets[number]; days: typeof savingsWindows[number] };
export type SavingsRange = { low: number; p50: number; high: number };
export type SavingsDay = {
  date: string;
  savedUsd: number;
  measuredUsd: number;
  promptCacheSavedUsd?: number;
  estimatedUsd?: number;
  llmUsd: number;
  substitutedUsd: number;
};
export type SavingsLeader = {
  slug: string;
  sharePct: number;
  savedUsd: number;
  runs: number;
  avgSavedUsd: number;
};
export type AutomationSavingsSummary = SavingsRequest & {
  assumption: { usd: SavingsRange; minutes: SavingsRange };
  savedUsd: SavingsRange;
  agentHours: SavingsRange;
  multiplier: number | null;
  measuredUsd: number;
  estimatedUsd: number;
  /** Gross discount for reported cache reads, already reflected in measuredUsd. */
  promptCacheSavedUsd?: number;
  measuredTokens: number;
  substitutions: number;
  partial: boolean;
  daily: SavingsDay[];
  topScripts: SavingsLeader[];
  topWorkflows: SavingsLeader[];
  routingSavedUsd: number;
  dreamingCostUsd?: number;
  calibration?: { samples: number; medianUsd: number };
};

export function savingsRequest(input: unknown): SavingsRequest {
  const { baseline = "regular", days = 30 } = (input ?? {}) as SavingsRequest;
  if (!savingsPresets.includes(baseline) || !savingsWindows.includes(days)) throw new Error("Invalid savings window or baseline");
  return { baseline, days };
}
