import type { PrSummary } from "./contracts/navigation";
import type { AppServerBackendKind } from "./contracts/normalized-app-server";
import type { ThreadTodo } from "./contracts/thread-todos";
import type { FactoryAutopilotMode } from "./factory-autopilot";
import {
  canonicalRepositoryKeyFromPrUrl,
  normalizeCanonicalRepositoryKey,
} from "./factory-federation";

/** Bounded stranded-merge lookback window (14 days) so ancient merged PRs never spam Factory. */
export const FACTORY_CONTINUATION_STRANDED_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** Maximum number of handled merged PR records retained per thread. */
export const FACTORY_CONTINUATION_MAX_HANDLED_PRS = 32;
/** Maximum candidate threads evaluated per stranded-continuation sweep. */
export const FACTORY_CONTINUATION_STRANDED_SCAN_LIMIT = 20;
/** Maximum automatic Semi-auto continuations dispatched in a single stranded sweep. */
export const FACTORY_CONTINUATION_MAX_AUTO_DISPATCH_PER_SWEEP = 3;
/** Default pause duration when the operator pauses post-merge continuation for a thread (24 hours). */
export const FACTORY_CONTINUATION_DEFAULT_PAUSE_MS = 24 * 60 * 60 * 1000;
/** Maximum unchecked step previews included in projections and continuation prompts. */
export const FACTORY_CONTINUATION_MAX_PREVIEW_STEPS = 5;

export type FactoryContinuationHandledStatus = "dispatched" | "dismissed" | "failed";

export interface FactoryContinuationHandledPr {
  /** Canonical PR key (`github.com/owner/repo#number` or normalized URL). */
  prKey: string;
  prNumber: number;
  prUrl?: string;
  mergeCommitSha?: string;
  status: FactoryContinuationHandledStatus;
  at: number;
  wave?: number;
  turnId?: string;
  error?: string;
}

/**
 * Durable multi-PR continuation ledger per owning thread, cleanly separate from
 * single-branch `FactoryWorkflowRun` (which resets whenever a PR opens).
 */
export interface FactoryThreadContinuationRecord {
  backend: AppServerBackendKind;
  threadId: string;
  /** Explicit per-thread opt-in to continue after PR merge even without unchecked plan items. */
  loopEnabled: boolean;
  /** Optional timestamp until which automatic Semi-auto continuation is paused for this thread. */
  pausedUntil?: number;
  /** Number of post-merge continuation waves dispatched for this thread. */
  waveCount: number;
  /** Bounded idempotency ledger of merged PRs handled on this thread (oldest first, newest last). */
  handledPrs: FactoryContinuationHandledPr[];
  updatedAt: number;
}

export interface FactoryContinuationMergedPrSummary {
  prKey: string;
  prNumber: number;
  prUrl?: string;
  title?: string;
  headSha?: string;
  baseBranch?: string;
  mergedAt?: number;
}

export interface FactoryContinuationPlanSummary {
  cardId: string;
  cardTitle: string;
  cardKey?: string;
  totalSteps: number;
  completedSteps: number;
  remainingSteps: number;
  nextSteps: string[];
}

export type FactoryContinuationProjectionStatus = "ready" | "paused" | "failed";

/**
 * Read-time projection attached to a `FactoryLocalItem` when a thread has an
 * unhandled merged PR eligible for multi-PR post-merge continuation.
 */
export interface FactoryPostMergeContinuationProjection {
  status: FactoryContinuationProjectionStatus;
  trigger: "plan_steps" | "opted_in_loop";
  mergedPr: FactoryContinuationMergedPrSummary;
  plan?: FactoryContinuationPlanSummary;
  loopEnabled: boolean;
  pausedUntil?: number;
  waveCount: number;
  /** True when the merge happened earlier and was caught by the stranded-continuation check. */
  stranded?: boolean;
  /** True when Semi-auto continuation is enabled and eligible to dispatch automatically. */
  autoEligible: boolean;
  lastError?: string;
}

export type FactoryContinuationControlAction =
  | "dispatch"
  | "dismiss"
  | "set_loop"
  | "pause"
  | "resume";

export interface FactoryControlThreadContinuationRequest {
  projectKey: string;
  backend: AppServerBackendKind;
  threadId: string;
  action: FactoryContinuationControlAction;
  /** Canonical PR key (`github.com/owner/repo#N`) for `dispatch` and `dismiss`. */
  prKey?: string;
  prNumber?: number;
  prUrl?: string;
  mergeCommitSha?: string;
  /** Target opt-in value for `set_loop`. */
  loopEnabled?: boolean;
  /** Optional pause duration in milliseconds for `pause` (defaults to 24h). */
  pauseDurationMs?: number;
  /** True when initiated by automatic Semi-auto rather than explicit operator click. */
  automatic?: boolean;
  /** Owning Federation peer when targeting a remote thread. */
  instanceId?: string;
  /** Owning peer's local `directory:...` project key when targeting a remote thread. */
  ownerProjectKey?: string;
}

export interface FactoryControlThreadContinuationResult {
  ok: true;
  action: FactoryContinuationControlAction;
  status: "dispatched" | "already_handled" | "dismissed" | "thread_busy" | "ineligible" | "updated";
  prKey?: string;
  prNumber?: number;
  turnId?: string;
  waveCount?: number;
  record?: FactoryThreadContinuationRecord;
}

const PR_URL_NUMBER_RE = /\/(?:pull|merge_requests)\/(\d+)(?:[/?#]|$)/i;

/**
 * Builds a stable, cross-machine canonical key (`host/owner/repo#number`) for a
 * pull request so Factory merge, GitHub polling, and stranded scans deduplicate
 * on the exact same identity.
 */
export function canonicalContinuationPrKey(pr: {
  prKey?: string;
  url?: string;
  repositoryKey?: string;
  host?: string;
  provider?: string;
  org?: string;
  repo?: string;
  number?: number;
}): string | undefined {
  if (typeof pr.prKey === "string") {
    const trimmed = pr.prKey.trim().toLowerCase();
    const hashIdx = trimmed.lastIndexOf("#");
    if (hashIdx > 0) {
      const repoPart = normalizeCanonicalRepositoryKey(trimmed.slice(0, hashIdx));
      const numPart = Number.parseInt(trimmed.slice(hashIdx + 1), 10);
      if (repoPart && Number.isSafeInteger(numPart) && numPart > 0) {
        return `${repoPart}#${numPart}`;
      }
    }
  }

  let prNumber = typeof pr.number === "number" && Number.isSafeInteger(pr.number) && pr.number > 0
    ? pr.number
    : undefined;
  let repoKey = normalizeCanonicalRepositoryKey(pr.repositoryKey);

  if (!repoKey && pr.url) {
    repoKey = canonicalRepositoryKeyFromPrUrl(pr.url);
  }
  if (!prNumber && pr.url) {
    const match = PR_URL_NUMBER_RE.exec(pr.url.trim());
    if (match) {
      const parsed = Number.parseInt(match[1]!, 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) prNumber = parsed;
    }
  }
  if (!repoKey && pr.org && pr.repo) {
    const host = pr.host
      ?? (pr.provider === "gitlab" ? "gitlab.com" : "github.com");
    repoKey = normalizeCanonicalRepositoryKey(`${host}/${pr.org}/${pr.repo}`);
  }
  if (repoKey && prNumber !== undefined) {
    return `${repoKey}#${prNumber}`;
  }
  if (typeof pr.url === "string" && pr.url.trim()) {
    return pr.url.trim().replace(/\/+$/, "").toLowerCase();
  }
  return undefined;
}

/**
 * Extracts unchecked non-prerequisite plan/to-do steps belonging to this thread.
 * Excludes handoff (`start_thread`), merge, review, and forge-rule cards so
 * deferred work meant for other threads never falsely triggers continuation here.
 */
export function summarizeThreadContinuationPlan(
  todos: readonly Pick<ThreadTodo, "id" | "key" | "kind" | "status" | "title" | "items">[] | undefined,
): FactoryContinuationPlanSummary | undefined {
  if (!todos || todos.length === 0) return undefined;

  const eligible = todos.filter(
    (todo) => todo.status === "open"
      && (todo.key === "plan" || todo.kind === "reminder")
      && Array.isArray(todo.items)
      && todo.items.some((item) => !item.checked && !item.prerequisite),
  );
  if (eligible.length === 0) return undefined;

  const chosen = eligible.find((todo) => todo.key === "plan") ?? eligible[0]!;
  const workItems = (chosen.items ?? []).filter((item) => !item.prerequisite);
  const unchecked = workItems.filter((item) => !item.checked);
  if (unchecked.length === 0) return undefined;

  return {
    cardId: chosen.id,
    cardTitle: chosen.title.trim().slice(0, 120) || "Plan",
    ...(chosen.key ? { cardKey: chosen.key } : {}),
    totalSteps: workItems.length,
    completedSteps: workItems.length - unchecked.length,
    remainingSteps: unchecked.length,
    nextSteps: unchecked
      .slice(0, FACTORY_CONTINUATION_MAX_PREVIEW_STEPS)
      .map((item) => item.text.trim().slice(0, 160))
      .filter(Boolean),
  };
}

function isMergedPrSummary(pr: Pick<PrSummary, "lifecycleState" | "state">): boolean {
  return pr.lifecycleState === "merged"
    || (pr.lifecycleState === undefined && pr.state === "merged");
}

function toMergedContinuationPrSummary(
  pr: PrSummary,
): { summary: FactoryContinuationMergedPrSummary; sortAt: number } | undefined {
  if (!isMergedPrSummary(pr)) return undefined;
  const prKey = canonicalContinuationPrKey(pr);
  if (!prKey) return undefined;
  const prNumber = typeof pr.number === "number" && Number.isSafeInteger(pr.number) && pr.number > 0
    ? pr.number
    : Number.parseInt(prKey.split("#").pop() ?? "", 10);
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return undefined;
  const mergedAt = pr.mergedAt;
  return {
    summary: {
      prKey,
      prNumber,
      ...(pr.url ? { prUrl: pr.url } : {}),
      ...(pr.title?.trim() ? { title: pr.title.trim().slice(0, 200) } : {}),
      ...(pr.headSha?.trim() ? { headSha: pr.headSha.trim() } : {}),
      ...(pr.baseRefName?.trim() ? { baseBranch: pr.baseRefName.trim() } : {}),
      ...(mergedAt !== undefined ? { mergedAt } : {}),
    },
    sortAt: mergedAt ?? 0,
  };
}

/**
 * Picks the most recent merged PR attached to a thread deterministically
 * (independent of input array order).
 */
export function selectLatestMergedContinuationPr(
  prs: readonly PrSummary[] | undefined,
): FactoryContinuationMergedPrSummary | undefined {
  if (!prs || prs.length === 0) return undefined;

  const merged: Array<{ summary: FactoryContinuationMergedPrSummary; sortAt: number }> = [];
  for (const pr of prs) {
    const entry = toMergedContinuationPrSummary(pr);
    if (entry) merged.push(entry);
  }
  if (merged.length === 0) return undefined;

  merged.sort((a, b) => {
    if (a.sortAt !== b.sortAt) return b.sortAt - a.sortAt;
    if (a.summary.prNumber !== b.summary.prNumber) return b.summary.prNumber - a.summary.prNumber;
    return b.summary.prKey.localeCompare(a.summary.prKey);
  });
  return merged[0]!.summary;
}

/**
 * Finds an attached merged PR on a thread matching `targetPrKey` (or the latest
 * attached merged PR when `targetPrKey` is omitted). Returns `undefined` when
 * the requested PR is not attached to the thread or is not merged.
 */
export function findAttachedMergedContinuationPr(
  prs: readonly PrSummary[] | undefined,
  targetPrKey?: string,
): FactoryContinuationMergedPrSummary | undefined {
  if (!prs || prs.length === 0) return undefined;
  if (!targetPrKey) return selectLatestMergedContinuationPr(prs);
  const normalizedTarget = canonicalContinuationPrKey({ prKey: targetPrKey }) ?? targetPrKey.trim().toLowerCase();
  if (!normalizedTarget) return undefined;
  for (const pr of prs) {
    const entry = toMergedContinuationPrSummary(pr);
    if (entry && entry.summary.prKey === normalizedTarget) {
      return entry.summary;
    }
  }
  return undefined;
}

/**
 * Returns true when the thread's worktree already has local edits or unpushed
 * commits on a different HEAD than the merged PR, meaning the next wave has
 * already started and injecting a fresh-branch prompt would risk clobbering work.
 */
export function hasNewWorkAfterMergedPr(input: {
  git?: {
    dirtyFiles?: number;
    untrackedFiles?: number;
    unpushedCommits?: number;
  };
  headOid?: string;
  mergedPrHeadSha?: string;
}): boolean {
  const dirty = (input.git?.dirtyFiles ?? 0) + (input.git?.untrackedFiles ?? 0);
  const normalizedHead = input.headOid?.trim().toLowerCase();
  const normalizedMergedHead = input.mergedPrHeadSha?.trim().toLowerCase();
  const headMoved = Boolean(normalizedHead && normalizedMergedHead && normalizedHead !== normalizedMergedHead);
  return dirty > 0 || (headMoved && (input.git?.unpushedCommits ?? 0) > 0);
}

/**
 * Returns true when a merged PR's timestamp exceeds the post-merge continuation lookback window.
 */
export function isMergedContinuationPrExpired(input: {
  mergedAt?: number;
  referenceMergedAt?: number;
  now: number;
  maxAgeMs?: number;
}): boolean {
  const maxAgeMs = input.maxAgeMs ?? FACTORY_CONTINUATION_STRANDED_MAX_AGE_MS;
  const mergedTimestamp = input.mergedAt ?? input.referenceMergedAt;
  return mergedTimestamp !== undefined && input.now - mergedTimestamp > maxAgeMs;
}

export function createEmptyThreadContinuationRecord(
  backend: AppServerBackendKind,
  threadId: string,
  now: number,
): FactoryThreadContinuationRecord {
  return {
    backend,
    threadId,
    loopEnabled: false,
    waveCount: 0,
    handledPrs: [],
    updatedAt: now,
  };
}

export function findHandledContinuationPr(
  record: FactoryThreadContinuationRecord | undefined,
  prKey: string | undefined,
): FactoryContinuationHandledPr | undefined {
  if (!record || !prKey) return undefined;
  const normalized = canonicalContinuationPrKey({ prKey }) ?? prKey.trim().toLowerCase();
  return record.handledPrs.find((entry) => entry.prKey === normalized);
}

/**
 * Authoritative idempotency gate: a merged PR that was already `dispatched` or
 * `dismissed` may NEVER dispatch again. A `failed` entry blocks automatic
 * retries (preventing runaway loops) while still allowing explicit manual retry.
 */
export function canDispatchContinuationForPr(
  record: FactoryThreadContinuationRecord | undefined,
  prKey: string,
  options?: { allowRetryFailed?: boolean },
): { allowed: true } | { allowed: false; reason: "already_dispatched" | "already_dismissed" | "previously_failed" } {
  const existing = findHandledContinuationPr(record, prKey);
  if (!existing) return { allowed: true };
  if (existing.status === "dispatched") {
    return { allowed: false, reason: "already_dispatched" };
  }
  if (existing.status === "dismissed") {
    return { allowed: false, reason: "already_dismissed" };
  }
  if (options?.allowRetryFailed) {
    return { allowed: true };
  }
  return { allowed: false, reason: "previously_failed" };
}

/**
 * Pure state-machine transition recording a handled merged PR in the thread's
 * durable continuation ledger. Guarantees:
 * - Bounded length (`<= FACTORY_CONTINUATION_MAX_HANDLED_PRS`).
 * - Unique entries by canonical `prKey`.
 * - Monotonic `waveCount`: increments at most once per distinct dispatched PR.
 */
export function recordContinuationHandledPr(
  record: FactoryThreadContinuationRecord,
  entry: FactoryContinuationHandledPr,
  now: number,
): FactoryThreadContinuationRecord {
  const normalizedKey = canonicalContinuationPrKey({
    prKey: entry.prKey,
    url: entry.prUrl,
    number: entry.prNumber,
  }) ?? entry.prKey.trim().toLowerCase();
  const prior = record.handledPrs.find((item) => item.prKey === normalizedKey);
  const alreadyDispatched = prior?.status === "dispatched";
  const nextWaveCount = entry.status === "dispatched" && !alreadyDispatched
    ? record.waveCount + 1
    : record.waveCount;

  const normalizedEntry: FactoryContinuationHandledPr = {
    ...entry,
    prKey: normalizedKey,
    at: entry.at || now,
    ...(entry.status === "dispatched" ? { wave: entry.wave ?? nextWaveCount } : {}),
    ...(entry.error ? { error: entry.error.slice(0, 240) } : {}),
  };

  const filtered = record.handledPrs.filter((item) => item.prKey !== normalizedKey);
  const nextHandled = [...filtered, normalizedEntry].slice(-FACTORY_CONTINUATION_MAX_HANDLED_PRS);
  return {
    ...record,
    waveCount: nextWaveCount,
    handledPrs: nextHandled,
    updatedAt: now,
  };
}

export function setContinuationLoopEnabled(
  record: FactoryThreadContinuationRecord,
  loopEnabled: boolean,
  now: number,
): FactoryThreadContinuationRecord {
  return {
    ...record,
    loopEnabled,
    updatedAt: now,
  };
}

export function setContinuationPausedUntil(
  record: FactoryThreadContinuationRecord,
  pausedUntil: number | undefined,
  now: number,
): FactoryThreadContinuationRecord {
  return {
    ...record,
    ...(pausedUntil !== undefined ? { pausedUntil } : { pausedUntil: undefined }),
    updatedAt: now,
  };
}

export function isSemiAutoContinuationPolicyEnabled(
  autopilotMode: FactoryAutopilotMode | undefined,
  autoContinueAfterMerge: boolean | undefined,
): boolean {
  return (autopilotMode === "semi_auto" || autopilotMode === "enforce")
    && autoContinueAfterMerge === true;
}

export interface EvaluateFactoryPostMergeContinuationInput {
  mergedPr?: FactoryContinuationMergedPrSummary;
  hasOpenPr: boolean;
  agentRunning: boolean;
  reviewRunning: boolean;
  headOid?: string;
  git?: {
    dirtyFiles?: number;
    untrackedFiles?: number;
    unpushedCommits?: number;
  };
  plan?: FactoryContinuationPlanSummary;
  record?: FactoryThreadContinuationRecord;
  autopilotMode: FactoryAutopilotMode;
  autoContinueAfterMerge?: boolean;
  now: number;
  /** Fallback merge timestamp when `mergedPr.mergedAt` is absent on legacy cached PRs. */
  referenceMergedAt?: number;
  /** Marks the projection as caught by a stranded-continuation check. */
  stranded?: boolean;
  /** Custom lookback window override (defaults to `FACTORY_CONTINUATION_STRANDED_MAX_AGE_MS`). */
  maxAgeMs?: number;
}

/**
 * Pure eligibility evaluator for multi-PR post-merge continuation.
 * Performs ZERO I/O and ZERO SQLite writes.
 */
export function evaluateFactoryPostMergeContinuation(
  input: EvaluateFactoryPostMergeContinuationInput,
): FactoryPostMergeContinuationProjection | undefined {
  const {
    mergedPr,
    hasOpenPr,
    agentRunning,
    reviewRunning,
    headOid,
    git,
    plan,
    record,
    autopilotMode,
    autoContinueAfterMerge,
    now,
  } = input;

  if (!mergedPr || hasOpenPr || agentRunning || reviewRunning) return undefined;

  const loopEnabled = record?.loopEnabled === true;
  if (!plan && !loopEnabled) return undefined;

  const handled = findHandledContinuationPr(record, mergedPr.prKey);
  if (handled?.status === "dispatched" || handled?.status === "dismissed") {
    return undefined;
  }

  // If the user/agent already started new local edits or pushed new commits on a
  // different HEAD after the merge, the thread has already moved into the next wave.
  if (hasNewWorkAfterMergedPr({ git, headOid, mergedPrHeadSha: mergedPr.headSha })) {
    return undefined;
  }

  if (isMergedContinuationPrExpired({
    mergedAt: mergedPr.mergedAt,
    referenceMergedAt: input.referenceMergedAt,
    now,
    maxAgeMs: input.maxAgeMs,
  })) {
    return undefined;
  }

  const isPaused = Boolean(record?.pausedUntil && record.pausedUntil > now);
  const priorFailure = handled?.status === "failed" ? handled : undefined;
  const status: FactoryContinuationProjectionStatus = priorFailure
    ? "failed"
    : isPaused
      ? "paused"
      : "ready";

  const semiAutoEnabled = isSemiAutoContinuationPolicyEnabled(autopilotMode, autoContinueAfterMerge);
  const autoEligible = status === "ready" && semiAutoEnabled;

  return {
    status,
    trigger: plan ? "plan_steps" : "opted_in_loop",
    mergedPr,
    ...(plan ? { plan } : {}),
    loopEnabled,
    ...(isPaused && record?.pausedUntil ? { pausedUntil: record.pausedUntil } : {}),
    waveCount: record?.waveCount ?? 0,
    ...(input.stranded ? { stranded: true } : {}),
    autoEligible,
    ...(priorFailure?.error ? { lastError: priorFailure.error } : {}),
  };
}

/**
 * Re-evaluates `autoEligible` on a peer-projected continuation when the viewer's
 * local Factory project policy enables Semi-auto continuation, without ever
 * overriding an owner-side `paused` or `failed` guard.
 */
export function applyViewerContinuationPolicy(
  continuation: FactoryPostMergeContinuationProjection,
  viewerPolicy: {
    autopilotMode?: FactoryAutopilotMode;
    autoContinueAfterMerge?: boolean;
  } | undefined,
): FactoryPostMergeContinuationProjection {
  if (!viewerPolicy) return continuation;
  if (continuation.status !== "ready") {
    return { ...continuation, autoEligible: false };
  }
  const viewerAuto = isSemiAutoContinuationPolicyEnabled(
    viewerPolicy.autopilotMode,
    viewerPolicy.autoContinueAfterMerge,
  );
  if (!viewerAuto || continuation.autoEligible) {
    return continuation;
  }
  return {
    ...continuation,
    autoEligible: true,
  };
}

/**
 * Builds the follow-up turn prompt sent to the owning thread when starting the
 * next PR wave after a pull request merges.
 */
export function buildFactoryPostMergeContinuationPrompt(params: {
  mergedPr: FactoryContinuationMergedPrSummary;
  plan?: FactoryContinuationPlanSummary;
  baseBranch?: string;
  waveNumber?: number;
}): string {
  const { mergedPr, plan, waveNumber } = params;
  const baseBranch = (params.baseBranch || mergedPr.baseBranch || "main").trim();
  const prLabel = mergedPr.prUrl
    ? `PR #${mergedPr.prNumber} (${mergedPr.prUrl})`
    : `PR #${mergedPr.prNumber}`;
  const titleSuffix = mergedPr.title ? ` — "${mergedPr.title}"` : "";
  const wavePrefix = waveNumber && waveNumber > 1 ? `Wave ${waveNumber}: ` : "";

  const lines: string[] = [
    `${wavePrefix}${prLabel}${titleSuffix} has merged into \`${baseBranch}\`.`,
    `Fetch \`origin/${baseBranch}\` and create a fresh branch from \`origin/${baseBranch}\` before making changes (do not stack new commits on the already-merged branch).`,
  ];

  if (plan && plan.remainingSteps > 0) {
    lines.push(
      `Continue with the next chunk from "${plan.cardTitle}" (${plan.completedSteps} of ${plan.totalSteps} completed, ${plan.remainingSteps} remaining):`,
    );
    for (const step of plan.nextSteps) {
      lines.push(`- [ ] ${step}`);
    }
    if (plan.remainingSteps > plan.nextSteps.length) {
      lines.push(`- …and ${plan.remainingSteps - plan.nextSteps.length} more unchecked step(s).`);
    }
    lines.push("Update the to-do card as steps finish, keep this wave scoped to a clean reviewable PR, and verify before opening the next PR.");
  } else {
    lines.push("Continue with the next chunk in your multi-PR plan, keeping changes scoped to a clean reviewable PR. If all planned waves are complete, summarize the final state instead of opening another PR.");
  }

  return lines.join("\n\n");
}
