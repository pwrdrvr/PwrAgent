import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { FactoryAutopilotMode } from "@pwragent/shared/factory-autopilot";
import {
  buildFactoryPostMergeContinuationPrompt,
  canDispatchContinuationForPr,
  canonicalContinuationPrKey,
  createEmptyThreadContinuationRecord,
  evaluateFactoryPostMergeContinuation,
  FACTORY_CONTINUATION_DEFAULT_PAUSE_MS,
  FACTORY_CONTINUATION_MAX_AUTO_DISPATCH_PER_SWEEP,
  FACTORY_CONTINUATION_STRANDED_SCAN_LIMIT,
  findAttachedMergedContinuationPr,
  findHandledContinuationPr,
  hasNewWorkAfterMergedPr,
  isMergedContinuationPrExpired,
  recordContinuationHandledPr,
  selectLatestMergedContinuationPr,
  setContinuationLoopEnabled,
  setContinuationPausedUntil,
  summarizeThreadContinuationPlan,
  type FactoryContinuationMergedPrSummary,
  type FactoryControlThreadContinuationRequest,
  type FactoryControlThreadContinuationResult,
  type FactoryPostMergeContinuationProjection,
  type FactoryThreadContinuationRecord,
} from "@pwragent/shared/factory-continuation";
import type { FactoryContinuationWorktreeHead } from "./factory-continuation-worktree-head";
import { normalizeFactoryLocalProjectKey } from "./factory-local-threads";

export interface FactoryPostMergeContinuationPorts {
  listLocalThreads: () => Promise<readonly NavigationThreadSummary[]> | readonly NavigationThreadSummary[];
  listOpenThreadTodos: (identity: { backend: AppServerBackendKind; threadId: string }) => readonly ThreadTodo[];
  readContinuation: (backend: AppServerBackendKind, threadId: string) => FactoryThreadContinuationRecord | undefined;
  saveContinuation: (record: FactoryThreadContinuationRecord) => { changed: boolean; record: FactoryThreadContinuationRecord };
  hasActiveTurn: (identity: { backend: AppServerBackendKind; threadId: string }) => boolean;
  isLiveReviewRunning: (identity: { backend: AppServerBackendKind; threadId: string }) => boolean;
  readProjectPolicy: (projectKey: string) =>
    | Promise<{
      autopilotMode: FactoryAutopilotMode;
      autoContinueAfterMerge: boolean;
    }>
    | {
      autopilotMode: FactoryAutopilotMode;
      autoContinueAfterMerge: boolean;
    };
  /**
   * HEAD and the dirty state from one Git read. Dispatch makes this its last read
   * before submitting, so a change while it runs cannot hide one behind the other.
   */
  readWorktreeHead?: (cwd: string) =>
    | Promise<FactoryContinuationWorktreeHead | undefined>
    | FactoryContinuationWorktreeHead
    | undefined;
  submitThreadReply: (params: {
    backend: AppServerBackendKind;
    threadId: string;
    prompt: string;
  }) => Promise<{ turnId?: string }>;
  onContinuationChanged?: (identity: { backend: AppServerBackendKind; threadId: string }) => void;
  onLog?: (level: "info" | "warn", message: string, details?: Record<string, unknown>) => void;
  now?: () => number;
}

export interface ObserveMergedPullRequestInput {
  prKey?: string;
  prNumber: number;
  prUrl?: string;
  title?: string;
  headSha?: string;
  baseBranch?: string;
  mergeCommitSha?: string;
  mergedAt?: number;
  source: "factory_merge" | "github_transition" | "stranded_sweep";
}

export interface FactoryStrandedContinuationSweepResult {
  scanned: number;
  eligible: number;
  dispatched: number;
  skipped: number;
}

export interface FactoryPostMergeContinuationCoordinator {
  controlThreadContinuation(
    request: Omit<FactoryControlThreadContinuationRequest, "instanceId">,
  ): Promise<FactoryControlThreadContinuationResult>;
  observeMergedPullRequest(input: ObserveMergedPullRequestInput): Promise<{
    matchedThreads: number;
    eligible: number;
    dispatched: number;
  }>;
  runStrandedContinuationSweep(options?: {
    trackedProjectKeys?: ReadonlySet<string>;
    autoDispatch?: boolean;
  }): Promise<FactoryStrandedContinuationSweepResult>;
}

function threadHasOpenPr(thread: NavigationThreadSummary): boolean {
  const prs = thread.prs ?? [];
  return prs.some(
    (pr) => pr.lifecycleState === "open"
      || (pr.lifecycleState === undefined && pr.state !== "merged" && pr.state !== "closed"),
  );
}

function isLocalOwnedThread(thread: NavigationThreadSummary): boolean {
  return thread.federation?.ref.target.scope !== "remote";
}

function isThreadEligibleContainer(thread: NavigationThreadSummary): boolean {
  if (!isLocalOwnedThread(thread)) return false;
  if (thread.archivedAt !== undefined || thread.settledAt !== undefined) return false;
  if (thread.lock !== undefined) return false;
  if (!thread.linkedDirectories[0]) return false;
  return true;
}

function isThreadBusy(
  thread: NavigationThreadSummary,
  ports: Pick<FactoryPostMergeContinuationPorts, "hasActiveTurn" | "isLiveReviewRunning">,
): { agentRunning: boolean; reviewRunning: boolean } {
  const identity = { backend: thread.source, threadId: thread.id };
  const agentRunning = ports.hasActiveTurn(identity)
    || thread.threadStatus === "active"
    || thread.hasActiveSubAgent === true
    || thread.hasBackgroundTasks === true;
  const reviewRunning = ports.isLiveReviewRunning(identity);
  return { agentRunning, reviewRunning };
}

function threadMatchesMergedPrKey(thread: NavigationThreadSummary, prKey: string): boolean {
  const prs = thread.prs ?? [];
  return prs.some((pr) => canonicalContinuationPrKey(pr) === prKey);
}

/**
 * Owner-authoritative multi-PR post-merge continuation coordinator.
 *
 * Follows Gas Town's Convoy + stranded-scan separation:
 * - Single-branch `FactoryWorkflowRun` resets cleanly on PR open.
 * - `FactoryThreadContinuationRecord` persists across waves on the owning peer,
 *   guaranteeing exact-once dispatch per merged PR via an in-memory single-flight
 *   lock plus a durable SQLite `handledPrs` idempotency ledger.
 */
export function createFactoryPostMergeContinuationCoordinator(
  ports: FactoryPostMergeContinuationPorts,
): FactoryPostMergeContinuationCoordinator {
  const now = ports.now ?? Date.now;
  // Per-thread dispatch lock mapping `${backend}:${threadId}` -> in-flight `prKey`.
  const inFlightDispatches = new Map<string, string>();

  type CachedProjectPolicy = {
    autopilotMode: FactoryAutopilotMode;
    autoContinueAfterMerge: boolean;
  };

  function readCachedProjectPolicy(
    projectKey: string,
    policyCache?: Map<string, Promise<CachedProjectPolicy>>,
  ): Promise<CachedProjectPolicy> {
    if (!policyCache) {
      return Promise.resolve(ports.readProjectPolicy(projectKey));
    }
    const existing = policyCache.get(projectKey);
    if (existing) return existing;
    const pending = Promise.resolve(ports.readProjectPolicy(projectKey));
    policyCache.set(projectKey, pending);
    return pending;
  }

  function needsHeadOidCheck(
    thread: NavigationThreadSummary,
    mergedPr: FactoryContinuationMergedPrSummary,
  ): boolean {
    const dirty = (thread.gitWorkingState?.dirtyFiles ?? 0) + (thread.gitWorkingState?.untrackedFiles ?? 0);
    if (dirty > 0) return false;
    return (thread.gitWorkingState?.unpushedCommits ?? 0) > 0 && Boolean(mergedPr.headSha?.trim());
  }

  async function evaluateThread(
    thread: NavigationThreadSummary,
    options?: {
      overrideMergedPr?: FactoryContinuationMergedPrSummary;
      stranded?: boolean;
      currentTime?: number;
      policyCache?: Map<string, Promise<CachedProjectPolicy>>;
    },
  ): Promise<{
    projectKey?: string;
    record?: FactoryThreadContinuationRecord;
    projection?: FactoryPostMergeContinuationProjection;
  }> {
    if (!isThreadEligibleContainer(thread)) return {};
    const projectKey = normalizeFactoryLocalProjectKey(thread);
    if (!projectKey) return {};
    const identity = { backend: thread.source, threadId: thread.id };
    const { agentRunning, reviewRunning } = isThreadBusy(thread, ports);
    const hasOpenPr = threadHasOpenPr(thread);
    const mergedPr = options?.overrideMergedPr ?? selectLatestMergedContinuationPr(thread.prs);
    const record = ports.readContinuation(thread.source, thread.id);
    if (!mergedPr || hasOpenPr || agentRunning || reviewRunning) return { projectKey, record };

    // Fast in-memory disqualifiers before any async policy or Git I/O.
    const handled = findHandledContinuationPr(record, mergedPr.prKey);
    if (handled?.status === "dispatched" || handled?.status === "dismissed") {
      return { projectKey, record };
    }
    const plan = summarizeThreadContinuationPlan(ports.listOpenThreadTodos(identity));
    if (!plan && record?.loopEnabled !== true) {
      return { projectKey, record };
    }
    const evalNow = options?.currentTime ?? now();
    if (
      isMergedContinuationPrExpired({
        mergedAt: mergedPr.mergedAt,
        referenceMergedAt: thread.updatedAt,
        now: evalNow,
      })
    ) {
      return { projectKey, record };
    }
    const dirty = (thread.gitWorkingState?.dirtyFiles ?? 0) + (thread.gitWorkingState?.untrackedFiles ?? 0);
    if (dirty > 0) {
      return { projectKey, record };
    }

    const policy = await readCachedProjectPolicy(projectKey, options?.policyCache);
    const primaryDir = thread.linkedDirectories[0];
    const head = primaryDir?.path && ports.readWorktreeHead && needsHeadOidCheck(thread, mergedPr)
      ? await Promise.resolve(ports.readWorktreeHead(primaryDir.path)).catch(() => undefined)
      : undefined;
    if (head?.dirty) {
      return { projectKey, record };
    }

    const projection = evaluateFactoryPostMergeContinuation({
      mergedPr,
      hasOpenPr,
      agentRunning,
      reviewRunning,
      headOid: head?.headOid,
      git: thread.gitWorkingState,
      plan,
      record,
      autopilotMode: policy.autopilotMode,
      autoContinueAfterMerge: policy.autoContinueAfterMerge,
      now: evalNow,
      referenceMergedAt: thread.updatedAt,
      stranded: options?.stranded,
    });
    return { projectKey, record, projection };
  }

  async function controlThreadContinuation(
    request: Omit<FactoryControlThreadContinuationRequest, "instanceId">,
  ): Promise<FactoryControlThreadContinuationResult> {
    const currentTime = now();
    const identity = { backend: request.backend, threadId: request.threadId };
    const existing = ports.readContinuation(request.backend, request.threadId)
      ?? createEmptyThreadContinuationRecord(request.backend, request.threadId, currentTime);

    if (request.action === "set_loop") {
      if (typeof request.loopEnabled !== "boolean") {
        throw new Error("loopEnabled must be a boolean.");
      }
      const next = setContinuationLoopEnabled(existing, request.loopEnabled, currentTime);
      const saved = ports.saveContinuation(next);
      if (saved.changed) ports.onContinuationChanged?.(identity);
      return {
        ok: true,
        action: "set_loop",
        status: "updated",
        waveCount: saved.record.waveCount,
        record: saved.record,
      };
    }

    if (request.action === "pause") {
      const duration = typeof request.pauseDurationMs === "number"
        && Number.isFinite(request.pauseDurationMs)
        && request.pauseDurationMs > 0
        ? Math.min(request.pauseDurationMs, 30 * 24 * 60 * 60 * 1000)
        : FACTORY_CONTINUATION_DEFAULT_PAUSE_MS;
      const next = setContinuationPausedUntil(existing, currentTime + duration, currentTime);
      const saved = ports.saveContinuation(next);
      if (saved.changed) ports.onContinuationChanged?.(identity);
      return {
        ok: true,
        action: "pause",
        status: "updated",
        waveCount: saved.record.waveCount,
        record: saved.record,
      };
    }

    if (request.action === "resume") {
      const next = setContinuationPausedUntil(existing, undefined, currentTime);
      const saved = ports.saveContinuation(next);
      if (saved.changed) ports.onContinuationChanged?.(identity);
      return {
        ok: true,
        action: "resume",
        status: "updated",
        waveCount: saved.record.waveCount,
        record: saved.record,
      };
    }

    // `dismiss` or `dispatch`: resolve fresh owning thread & canonical PR identity.
    const thread = (await ports.listLocalThreads()).find(
      (candidate) => isLocalOwnedThread(candidate)
        && candidate.source === request.backend
        && candidate.id === request.threadId,
    );
    // Re-read continuation record after any async thread lookup so concurrent
    // set_loop / pause / resume / dispatch updates are never overwritten.
    const currentRecord = ports.readContinuation(request.backend, request.threadId) ?? existing;
    const threadLockKey = `${request.backend}:${request.threadId}`;
    const requestedPrKey = canonicalContinuationPrKey({
      prKey: request.prKey,
      url: request.prUrl,
      number: request.prNumber,
    });
    const latestMerged = thread ? selectLatestMergedContinuationPr(thread.prs) : undefined;

    if (request.action === "dismiss") {
      const prKey = requestedPrKey ?? latestMerged?.prKey;
      const prNumber = request.prNumber ?? latestMerged?.prNumber;
      const prUrl = request.prUrl ?? latestMerged?.prUrl;

      if (!thread || !prKey || !prNumber) {
        return {
          ok: true,
          action: "dismiss",
          status: "ineligible",
          waveCount: currentRecord.waveCount,
          record: currentRecord,
        };
      }
      const prior = currentRecord.handledPrs.find((entry) => entry.prKey === prKey);
      if (
        inFlightDispatches.get(threadLockKey) === prKey
        || prior?.status === "dispatched"
        || prior?.status === "dismissed"
      ) {
        return {
          ok: true,
          action: "dismiss",
          status: "already_handled",
          prKey,
          prNumber,
          waveCount: currentRecord.waveCount,
          record: currentRecord,
        };
      }
      const next = recordContinuationHandledPr(
        currentRecord,
        {
          prKey,
          prNumber,
          ...(prUrl ? { prUrl } : {}),
          ...(request.mergeCommitSha ? { mergeCommitSha: request.mergeCommitSha } : {}),
          status: "dismissed",
          at: now(),
        },
        now(),
      );
      const saved = ports.saveContinuation(next);
      if (saved.changed) ports.onContinuationChanged?.(identity);
      return {
        ok: true,
        action: "dismiss",
        status: "dismissed",
        prKey,
        prNumber,
        waveCount: saved.record.waveCount,
        record: saved.record,
      };
    }

    // `dispatch`: verify the target PR is actually an attached merged PR on this owning thread.
    const attachedMergedPr = thread
      ? findAttachedMergedContinuationPr(thread.prs, requestedPrKey)
      : undefined;
    if (!thread || !attachedMergedPr) {
      return {
        ok: true,
        action: "dispatch",
        status: "ineligible",
        ...(requestedPrKey ? { prKey: requestedPrKey } : {}),
        ...(request.prNumber !== undefined ? { prNumber: request.prNumber } : {}),
        waveCount: currentRecord.waveCount,
        record: currentRecord,
      };
    }

    const prKey = attachedMergedPr.prKey;
    const prNumber = attachedMergedPr.prNumber;
    const prUrl = attachedMergedPr.prUrl ?? request.prUrl;

    // Enforce per-thread single-flight lock + durable idempotency ledger.
    const activeInFlightPrKey = inFlightDispatches.get(threadLockKey);
    if (activeInFlightPrKey !== undefined) {
      return {
        ok: true,
        action: "dispatch",
        status: activeInFlightPrKey === prKey ? "already_handled" : "thread_busy",
        prKey,
        prNumber,
        waveCount: currentRecord.waveCount,
        record: currentRecord,
      };
    }

    const gate = canDispatchContinuationForPr(currentRecord, prKey, {
      allowRetryFailed: request.automatic !== true,
    });
    if (!gate.allowed) {
      return {
        ok: true,
        action: "dispatch",
        status: "already_handled",
        prKey,
        prNumber,
        waveCount: currentRecord.waveCount,
        record: currentRecord,
      };
    }

    if (!isThreadEligibleContainer(thread) || threadHasOpenPr(thread)) {
      return {
        ok: true,
        action: "dispatch",
        status: "ineligible",
        prKey,
        prNumber,
        waveCount: currentRecord.waveCount,
        record: currentRecord,
      };
    }

    const checkNow = now();
    if (request.automatic === true && currentRecord.pausedUntil && currentRecord.pausedUntil > checkNow) {
      return {
        ok: true,
        action: "dispatch",
        status: "ineligible",
        prKey,
        prNumber,
        waveCount: currentRecord.waveCount,
        record: currentRecord,
      };
    }

    if (
      request.automatic === true
      && isMergedContinuationPrExpired({
        mergedAt: attachedMergedPr.mergedAt,
        referenceMergedAt: thread.updatedAt,
        now: checkNow,
      })
    ) {
      return {
        ok: true,
        action: "dispatch",
        status: "ineligible",
        prKey,
        prNumber,
        waveCount: currentRecord.waveCount,
        record: currentRecord,
      };
    }

    const { agentRunning, reviewRunning } = isThreadBusy(thread, ports);
    if (agentRunning || reviewRunning) {
      return {
        ok: true,
        action: "dispatch",
        status: "thread_busy",
        prKey,
        prNumber,
        waveCount: currentRecord.waveCount,
        record: currentRecord,
      };
    }

    const plan = summarizeThreadContinuationPlan(ports.listOpenThreadTodos(identity));
    if (!plan && !currentRecord.loopEnabled && request.automatic === true) {
      return {
        ok: true,
        action: "dispatch",
        status: "ineligible",
        prKey,
        prNumber,
        waveCount: currentRecord.waveCount,
        record: currentRecord,
      };
    }

    inFlightDispatches.set(threadLockKey, prKey);
    try {
      // Re-check dirty-worktree / new-wave-work guards inside the per-thread lock
      // so we never inject a fresh-branch prompt on top of local edits or new commits.
      // The HEAD probe yields, and the worktree can change while it runs, so the
      // thread snapshot's clean state is stale once it returns. The probe reports
      // the dirty state with HEAD, and nothing else awaits before the submit. A
      // probe that fails or reports no HEAD leaves both unverified, so it blocks.
      const primaryDir = thread.linkedDirectories[0];
      const probeHead = Boolean(primaryDir?.path && ports.readWorktreeHead && needsHeadOidCheck(thread, attachedMergedPr));
      const head = probeHead && primaryDir?.path && ports.readWorktreeHead
        ? await Promise.resolve(ports.readWorktreeHead(primaryDir.path)).catch(() => undefined)
        : undefined;
      if (
        (probeHead && !head?.headOid)
        || head?.dirty
        || hasNewWorkAfterMergedPr({
          git: thread.gitWorkingState,
          headOid: head?.headOid,
          mergedPrHeadSha: attachedMergedPr.headSha,
        })
      ) {
        return {
          ok: true,
          action: "dispatch",
          status: "ineligible",
          prKey,
          prNumber,
          waveCount: existing.waveCount,
          record: existing,
        };
      }

      // Re-check durable ledger inside the lock in case a concurrent dispatch finished just before entry.
      const latestRecord = ports.readContinuation(request.backend, request.threadId) ?? existing;
      const recheck = canDispatchContinuationForPr(latestRecord, prKey, {
        allowRetryFailed: request.automatic !== true,
      });
      if (!recheck.allowed) {
        return {
          ok: true,
          action: "dispatch",
          status: "already_handled",
          prKey,
          prNumber,
          waveCount: latestRecord.waveCount,
          record: latestRecord,
        };
      }
      if (request.automatic === true && latestRecord.pausedUntil && latestRecord.pausedUntil > now()) {
        return {
          ok: true,
          action: "dispatch",
          status: "ineligible",
          prKey,
          prNumber,
          waveCount: latestRecord.waveCount,
          record: latestRecord,
        };
      }

      const mergedPr: FactoryContinuationMergedPrSummary = {
        ...attachedMergedPr,
        ...(prUrl ? { prUrl } : {}),
      };
      const baseBranch = thread.gitWorkingState?.baseBranch?.trim() || mergedPr.baseBranch || "main";
      const nextWaveNumber = latestRecord.waveCount + 1;
      const prompt = buildFactoryPostMergeContinuationPrompt({
        mergedPr,
        plan,
        baseBranch,
        waveNumber: nextWaveNumber,
      });

      const submitted = await ports.submitThreadReply({
        backend: request.backend,
        threadId: request.threadId,
        prompt,
      });
      // Re-read after await so concurrent set_loop/pause/resume/dismiss updates are never overwritten.
      const postSubmitRecord = ports.readContinuation(request.backend, request.threadId) ?? latestRecord;
      const updated = recordContinuationHandledPr(
        postSubmitRecord,
        {
          prKey,
          prNumber,
          ...(prUrl ? { prUrl } : {}),
          ...(request.mergeCommitSha ? { mergeCommitSha: request.mergeCommitSha } : {}),
          status: "dispatched",
          at: now(),
          ...(submitted.turnId ? { turnId: submitted.turnId } : {}),
        },
        now(),
      );
      const saved = ports.saveContinuation(updated);
      ports.onContinuationChanged?.(identity);
      ports.onLog?.("info", "Factory post-merge continuation dispatched", {
        backend: request.backend,
        threadId: request.threadId,
        prKey,
        waveCount: saved.record.waveCount,
        automatic: request.automatic === true,
      });
      return {
        ok: true,
        action: "dispatch",
        status: "dispatched",
        prKey,
        prNumber,
        ...(submitted.turnId ? { turnId: submitted.turnId } : {}),
        waveCount: saved.record.waveCount,
        record: saved.record,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const latestRecord = ports.readContinuation(request.backend, request.threadId) ?? existing;
      const failedRecord = recordContinuationHandledPr(
        latestRecord,
        {
          prKey,
          prNumber,
          ...(prUrl ? { prUrl } : {}),
          ...(request.mergeCommitSha ? { mergeCommitSha: request.mergeCommitSha } : {}),
          status: "failed",
          at: now(),
          error: reason,
        },
        now(),
      );
      ports.saveContinuation(failedRecord);
      ports.onContinuationChanged?.(identity);
      ports.onLog?.("warn", "Factory post-merge continuation failed", {
        backend: request.backend,
        threadId: request.threadId,
        prKey,
        error: reason,
      });
      if (request.automatic !== true) {
        throw error;
      }
      return {
        ok: true,
        action: "dispatch",
        status: "ineligible",
        prKey,
        prNumber,
        waveCount: failedRecord.waveCount,
        record: failedRecord,
      };
    } finally {
      inFlightDispatches.delete(threadLockKey);
    }
  }

  async function observeMergedPullRequest(
    input: ObserveMergedPullRequestInput,
  ): Promise<{ matchedThreads: number; eligible: number; dispatched: number }> {
    const prKey = canonicalContinuationPrKey({
      prKey: input.prKey,
      url: input.prUrl,
      number: input.prNumber,
    });
    if (!prKey) return { matchedThreads: 0, eligible: 0, dispatched: 0 };

    const currentTime = now();
    const threads = await ports.listLocalThreads();
    const matched = threads.filter(
      (thread) => isThreadEligibleContainer(thread) && threadMatchesMergedPrKey(thread, prKey),
    );
    const policyCache = new Map<string, Promise<CachedProjectPolicy>>();
    let eligible = 0;
    let dispatched = 0;

    for (const thread of matched) {
      const overrideMergedPr: FactoryContinuationMergedPrSummary = {
        prKey,
        prNumber: input.prNumber,
        ...(input.prUrl ? { prUrl: input.prUrl } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.headSha ? { headSha: input.headSha } : {}),
        ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
        mergedAt: input.mergedAt ?? currentTime,
      };
      const evaluated = await evaluateThread(thread, {
        overrideMergedPr,
        stranded: input.source === "stranded_sweep",
        currentTime,
        policyCache,
      });
      if (!evaluated.projection || !evaluated.projectKey) continue;
      eligible++;
      if (evaluated.projection.autoEligible) {
        const result = await controlThreadContinuation({
          projectKey: evaluated.projectKey,
          backend: thread.source,
          threadId: thread.id,
          action: "dispatch",
          prKey,
          prNumber: input.prNumber,
          prUrl: input.prUrl,
          mergeCommitSha: input.mergeCommitSha,
          automatic: true,
        });
        if (result.status === "dispatched") {
          dispatched++;
        }
      } else {
        ports.onContinuationChanged?.({ backend: thread.source, threadId: thread.id });
      }
    }

    return { matchedThreads: matched.length, eligible, dispatched };
  }

  async function runStrandedContinuationSweep(options?: {
    trackedProjectKeys?: ReadonlySet<string>;
    autoDispatch?: boolean;
  }): Promise<FactoryStrandedContinuationSweepResult> {
    const currentTime = now();
    const threads = await ports.listLocalThreads();
    const candidates: NavigationThreadSummary[] = [];

    for (const thread of threads) {
      if (!isThreadEligibleContainer(thread)) continue;
      if (threadHasOpenPr(thread)) continue;
      const projectKey = normalizeFactoryLocalProjectKey(thread);
      if (!projectKey) continue;
      if (options?.trackedProjectKeys && !options.trackedProjectKeys.has(projectKey)) continue;
      const latestMerged = selectLatestMergedContinuationPr(thread.prs);
      if (!latestMerged) continue;
      // Exclude already-handled, expired, busy, dirty, and non-plan/non-loop threads
      // BEFORE applying the 20-thread scan cap so ordinary single-PR threads never
      // starve active multi-PR threads out of the stranded sweep window.
      const { agentRunning, reviewRunning } = isThreadBusy(thread, ports);
      if (agentRunning || reviewRunning) continue;
      const dirty = (thread.gitWorkingState?.dirtyFiles ?? 0) + (thread.gitWorkingState?.untrackedFiles ?? 0);
      if (dirty > 0) continue;
      if (isMergedContinuationPrExpired({
        mergedAt: latestMerged.mergedAt,
        referenceMergedAt: thread.updatedAt,
        now: currentTime,
      })) {
        continue;
      }
      const record = ports.readContinuation(thread.source, thread.id);
      const handled = findHandledContinuationPr(record, latestMerged.prKey);
      if (handled?.status === "dispatched" || handled?.status === "dismissed") continue;
      const plan = summarizeThreadContinuationPlan(
        ports.listOpenThreadTodos({ backend: thread.source, threadId: thread.id }),
      );
      if (!plan && record?.loopEnabled !== true) continue;
      candidates.push(thread);
    }

    // Prioritize most recently updated eligible threads and strictly bound sweep work.
    candidates.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    const bounded = candidates.slice(0, FACTORY_CONTINUATION_STRANDED_SCAN_LIMIT);
    const policyCache = new Map<string, Promise<CachedProjectPolicy>>();

    let eligible = 0;
    let dispatched = 0;
    let skipped = 0;

    for (const thread of bounded) {
      const evaluated = await evaluateThread(thread, {
        stranded: true,
        currentTime,
        policyCache,
      });
      if (!evaluated.projection || !evaluated.projectKey) continue;
      eligible++;
      if (
        options?.autoDispatch === true
        && evaluated.projection.autoEligible
        && dispatched < FACTORY_CONTINUATION_MAX_AUTO_DISPATCH_PER_SWEEP
      ) {
        const result = await controlThreadContinuation({
          projectKey: evaluated.projectKey,
          backend: thread.source,
          threadId: thread.id,
          action: "dispatch",
          prKey: evaluated.projection.mergedPr.prKey,
          prNumber: evaluated.projection.mergedPr.prNumber,
          prUrl: evaluated.projection.mergedPr.prUrl,
          automatic: true,
        });
        if (result.status === "dispatched") {
          dispatched++;
        } else {
          skipped++;
        }
      } else if (evaluated.projection.autoEligible && options?.autoDispatch === true) {
        skipped++;
      }
    }

    return {
      scanned: bounded.length,
      eligible,
      dispatched,
      skipped,
    };
  }

  return {
    controlThreadContinuation,
    observeMergedPullRequest,
    runStrandedContinuationSweep,
  };
}
