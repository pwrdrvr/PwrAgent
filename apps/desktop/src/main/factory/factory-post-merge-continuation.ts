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
  readHeadOid?: (cwd: string) => Promise<string | undefined> | string | undefined;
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

  async function evaluateThread(
    thread: NavigationThreadSummary,
    options?: {
      overrideMergedPr?: FactoryContinuationMergedPrSummary;
      stranded?: boolean;
      currentTime?: number;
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
    if (!mergedPr) return { projectKey, record };

    const plan = summarizeThreadContinuationPlan(ports.listOpenThreadTodos(identity));
    const policy = await Promise.resolve(ports.readProjectPolicy(projectKey));
    const primaryDir = thread.linkedDirectories[0];
    const headOid = primaryDir?.path && ports.readHeadOid
      ? await Promise.resolve(ports.readHeadOid(primaryDir.path)).catch(() => undefined)
      : undefined;

    const projection = evaluateFactoryPostMergeContinuation({
      mergedPr,
      hasOpenPr,
      agentRunning,
      reviewRunning,
      headOid,
      git: thread.gitWorkingState,
      plan,
      record,
      autopilotMode: policy.autopilotMode,
      autoContinueAfterMerge: policy.autoContinueAfterMerge,
      now: options?.currentTime ?? now(),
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

    // `dismiss` or `dispatch`: resolve owning thread & canonical PR identity.
    const threads = await ports.listLocalThreads();
    const thread = threads.find(
      (candidate) => isLocalOwnedThread(candidate)
        && candidate.source === request.backend
        && candidate.id === request.threadId,
    );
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

      if (!prKey || !prNumber) {
        return {
          ok: true,
          action: "dismiss",
          status: "ineligible",
          waveCount: existing.waveCount,
          record: existing,
        };
      }
      const prior = existing.handledPrs.find((entry) => entry.prKey === prKey);
      if (prior?.status === "dispatched" || prior?.status === "dismissed") {
        return {
          ok: true,
          action: "dismiss",
          status: "already_handled",
          prKey,
          prNumber,
          waveCount: existing.waveCount,
          record: existing,
        };
      }
      const next = recordContinuationHandledPr(
        existing,
        {
          prKey,
          prNumber,
          ...(prUrl ? { prUrl } : {}),
          ...(request.mergeCommitSha ? { mergeCommitSha: request.mergeCommitSha } : {}),
          status: "dismissed",
          at: currentTime,
        },
        currentTime,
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
        waveCount: existing.waveCount,
        record: existing,
      };
    }

    const prKey = attachedMergedPr.prKey;
    const prNumber = attachedMergedPr.prNumber;
    const prUrl = attachedMergedPr.prUrl ?? request.prUrl;

    // Enforce per-thread single-flight lock + durable idempotency ledger.
    const threadLockKey = `${request.backend}:${request.threadId}`;
    const activeInFlightPrKey = inFlightDispatches.get(threadLockKey);
    if (activeInFlightPrKey !== undefined) {
      return {
        ok: true,
        action: "dispatch",
        status: activeInFlightPrKey === prKey ? "already_handled" : "thread_busy",
        prKey,
        prNumber,
        waveCount: existing.waveCount,
        record: existing,
      };
    }

    const gate = canDispatchContinuationForPr(existing, prKey, {
      allowRetryFailed: request.automatic !== true,
    });
    if (!gate.allowed) {
      return {
        ok: true,
        action: "dispatch",
        status: "already_handled",
        prKey,
        prNumber,
        waveCount: existing.waveCount,
        record: existing,
      };
    }

    if (!isThreadEligibleContainer(thread) || threadHasOpenPr(thread)) {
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

    if (request.automatic === true && existing.pausedUntil && existing.pausedUntil > currentTime) {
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

    if (
      request.automatic === true
      && isMergedContinuationPrExpired({
        mergedAt: attachedMergedPr.mergedAt,
        referenceMergedAt: thread.updatedAt,
        now: currentTime,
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

    const { agentRunning, reviewRunning } = isThreadBusy(thread, ports);
    if (agentRunning || reviewRunning) {
      return {
        ok: true,
        action: "dispatch",
        status: "thread_busy",
        prKey,
        prNumber,
        waveCount: existing.waveCount,
        record: existing,
      };
    }

    const plan = summarizeThreadContinuationPlan(ports.listOpenThreadTodos(identity));
    if (!plan && !existing.loopEnabled && request.automatic === true) {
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

    inFlightDispatches.set(threadLockKey, prKey);
    try {
      // Re-check dirty-worktree / new-wave-work guards inside the per-thread lock
      // so we never inject a fresh-branch prompt on top of local edits or new commits.
      const primaryDir = thread.linkedDirectories[0];
      const headOid = primaryDir?.path && ports.readHeadOid
        ? await Promise.resolve(ports.readHeadOid(primaryDir.path)).catch(() => undefined)
        : undefined;
      if (hasNewWorkAfterMergedPr({
        git: thread.gitWorkingState,
        headOid,
        mergedPrHeadSha: attachedMergedPr.headSha,
      })) {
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
      if (!selectLatestMergedContinuationPr(thread.prs)) continue;
      candidates.push(thread);
    }

    // Prioritize most recently updated threads and strictly bound sweep work.
    candidates.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    const bounded = candidates.slice(0, FACTORY_CONTINUATION_STRANDED_SCAN_LIMIT);

    let eligible = 0;
    let dispatched = 0;
    let skipped = 0;

    for (const thread of bounded) {
      const evaluated = await evaluateThread(thread, {
        stranded: true,
        currentTime,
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
