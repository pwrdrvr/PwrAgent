import { createPrWatchOwnerId } from "./pr-watch-owner";
import type {
  AppServerBackendKind,
  AppServerThreadMessageOrigin,
  AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { CausalMessagingContext } from "@pwragent/shared/messaging-causal-context";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type {
  PullRequestTerminalDetails,
  ThreadPullRequestWatchSummary,
} from "@pwragent/shared/contracts/thread-tools";
import { buildPullRequestStatusKey } from "@pwragent/shared/contracts/navigation";
import { describeMergeQueueRemoval, mergeQueueNoun } from "@pwragent/shared/pr-merge-queue";
import type {
  PrStatusWatchStorage,
  PrStatusWatchClaim,
  PrStatusWatchThreadRef,
} from "@pwragent/owner-core/pr-status-storage";
import {
  fallbackTerminalDetails,
  formatTerminalDetailsLines,
  terminalOutcomeOf,
} from "./pr-terminal-details";

export const PR_STATUS_WATCH_MAX_DISPATCH_ATTEMPTS = 3;
export const PR_STATUS_WATCH_LEASE_MS = 60_000;
const PR_STATUS_WATCH_HEARTBEAT_MS = 20_000;

type PrWatchSubmission = {
  backend: AppServerBackendKind;
  threadId: string;
  input: AppServerTurnInputItem[];
  origin: "automation";
  messageOrigin: AppServerThreadMessageOrigin;
  canAdmit?: () => Promise<boolean>;
};
type PrStatusWatchRegistry = {
  submitTurnIfIdle(params: PrWatchSubmission & { joinRunningTurn?: false }): Promise<{ status: "started" | "queued" | "busy"; turnId?: string }>;
  submitTurnIfIdle(params: PrWatchSubmission & { joinRunningTurn: true }): Promise<{ status: "started" | "queued" | "busy"; turnId?: string }>;
};

export type PrStatusWatchOutcome = "success" | "failure";

/**
 * What a merge/close watch wakes on. `dequeued`: the forge removed the PR
 * from its merge queue, so the merge the watch waits for will not happen
 * without a new attempt.
 */
export type PrTerminalWakeOutcome = "merged" | "closed" | "dequeued";

export function terminalWakeOutcomeOf(pr: PrSummary): PrTerminalWakeOutcome | undefined {
  const terminal = terminalOutcomeOf(pr);
  if (terminal) return terminal;
  return pr.mergeQueue?.state === "removed" && pr.mergeQueue.removedAt !== undefined
    ? "dequeued"
    : undefined;
}

/** The contact whose turn armed the watch, carried onto the turn it starts. */
function watchCausalContext(
  watch: ThreadPullRequestWatchSummary,
): CausalMessagingContext {
  return {
    ...(watch.causalMessagingSource ? { causalMessagingSource: watch.causalMessagingSource } : {}),
    ...(watch.causalMessagingAmbiguous ? { causalMessagingAmbiguous: true } : {}),
  };
}

/** Terminal details are immutable once read; keep a few for busy retries. */
const TERMINAL_DETAILS_CACHE_LIMIT = 32;

export class PrStatusWatchCoordinator {
  private readonly ownerId = createPrWatchOwnerId();
  private readonly terminalDetailsCache = new Map<string, PullRequestTerminalDetails>();
  private readonly heldQueueRemovals = new Map<string, number>();

  constructor(
    private readonly options: {
      store: PrStatusWatchStorage;
      registry: PrStatusWatchRegistry;
      isBackgroundPollingEnabled?: () => boolean;
      /**
       * Whether the watching thread's project lets PR watches wake it
       * (Forge Automation). A refused claim is released without spending an
       * attempt, so the watch still fires once the project allows it.
       */
      stackHold?: (pr: PrSummary, watch?: ThreadPullRequestWatchSummary) => Promise<string | undefined>;
      currentPr?: (key: string) => PrSummary | undefined;
      canStartChecksWake?: (thread: PrStatusWatchThreadRef) => boolean;
      allowsWatchDispatch?: (watch: ThreadPullRequestWatchSummary) => boolean;
      /** Reads merge details from the forge; a throw falls back to cached status. */
      fetchTerminalDetails?: (pr: PrSummary) => Promise<PullRequestTerminalDetails | undefined>;
      /**
       * Work PwrAgent does for the watching thread before it wakes, such as
       * releasing its sandboxes. Returns lines for the wake message. It must
       * bound its own time; a throw only drops the lines.
       */
      prepareTerminalWake?: (params: {
        watch: ThreadPullRequestWatchSummary;
        pr: PrSummary;
      }) => Promise<string[]>;
      /**
       * A thread's watches changed: one woke it, gave up, moved to a new
       * head, or lost its baseline. A throw is ignored.
       */
      onWatchesChanged?: (threads: PrStatusWatchThreadRef[]) => void | Promise<void>;
      /**
       * Brings stored watch keys up to the names status snapshots use, such
       * as a renamed repository's new name. Runs before every claim, so it
       * must return at once when nothing changed.
       */
      prepareClaims?: () => Promise<void>;
      now?: () => number;
    },
  ) {}

  async handleStatusSnapshot(
    pr: PrSummary,
    observedAt: number,
    failureCoveredThreadKeys: ReadonlySet<string> = new Set(),
  ): Promise<number> {
    if (this.options.isBackgroundPollingEnabled?.() === false) return 0;
    const terminal = terminalOutcomeOf(pr) !== undefined;
    // The terminal branch prepares claims itself, and so does a merge queue
    // removal, which wakes merge watches the same way.
    const wakesMergeWatches = terminalWakeOutcomeOf(pr) !== undefined;
    const dispatched = wakesMergeWatches
      ? await this.handleTerminalSnapshot(pr, observedAt)
      : 0;
    if (!wakesMergeWatches) await this.options.prepareClaims?.();
    const headSha = pr.headSha?.trim();
    if (!headSha) return dispatched;

    const prKey = buildPullRequestStatusKey(pr);
    const outcome = getPrStatusWatchOutcome(pr);
    const advanced = await this.options.store.advanceThreadPrStatusWatches({
      prKey,
      headSha,
      checksRunning: outcome === undefined,
      now: observedAt,
    });
    await this.notifyWatchesChanged(advanced.threads);
    if (!outcome) return dispatched;
    // A concluded PR can be polled without anyone waiting for this outcome.
    // Check after head moves and notifications, before observing live Git.
    if (this.options.stackHold && (!await this.options.store.hasActiveChecksWatch({ prKey, headSha, outcome })
      || await this.options.stackHold(pr))) return dispatched;

    const now = this.now();
    const failedCheckUrl = outcome === "failure" ? pr.failedCheckUrl : undefined;
    // Auto-fix handles a covered thread's failure, so the claim never hands
    // it a covered watch. That watch keeps waiting when it also asked for
    // success, so a later pass still wakes it; a failure-only one ends.
    const skipThreadKeys = outcome === "failure" ? failureCoveredThreadKeys : undefined;
    const { claims, threads: settled } = await this.options.store.claimThreadPrStatusWatches({
      prKey,
      headSha,
      outcome,
      now,
      ownerId: this.ownerId,
      leaseExpiresAt: now + PR_STATUS_WATCH_LEASE_MS,
      maxAttempts: PR_STATUS_WATCH_MAX_DISPATCH_ATTEMPTS,
      skipThreadsWithTerminalWatch: terminal,
      canClaim: this.options.canStartChecksWake,
      ...(failedCheckUrl ? { failedCheckUrl } : {}),
      ...(skipThreadKeys?.size ? { skipThreadKeys } : {}),
    });
    await this.notifyWatchesChanged(settled);
    for (const claim of claims) {
      await this.dispatchClaim(
        claim,
        pr,
        outcome,
        observedAt,
        failureCoveredThreadKeys,
      );
    }
    return dispatched + claims.length;
  }

  /**
   * Wake every thread whose merge/close watch matches this terminal PR, or
   * whose merge watch waited on a PR the merge queue removed.
   * Called from each status snapshot, and with cached status after a busy
   * thread goes idle or the app restarts, because the poller stops fetching
   * a PR once it is merged or closed.
   */
  async handleTerminalSnapshot(
    pr: PrSummary,
    observedAt: number,
    options: { fromSavedObservation?: boolean; pendingOnly?: boolean } = {},
  ): Promise<number> {
    if (this.options.isBackgroundPollingEnabled?.() === false) return 0;
    const outcome = terminalWakeOutcomeOf(pr);
    if (!outcome) return 0;
    await this.options.prepareClaims?.();
    const now = this.now();
    const retired = options.pendingOnly ? []
      : outcome === "dequeued"
        ? await this.options.store.observeThreadPrQueueRemovalWatches({
          pr, observedAt, removedAt: pr.mergeQueue!.removedAt!, now,
        })
        : await this.options.store.observeThreadPrTerminalWatches({ pr, observedAt, outcome, now });
    await this.notifyWatchesChanged(retired);
    const prKey = buildPullRequestStatusKey(pr);
    if (outcome === "dequeued") {
      const removedAt = pr.mergeQueue!.removedAt!;
      if (!options.pendingOnly && !retired.length && this.heldQueueRemovals.get(prKey) !== removedAt) return 0;
      if (await this.queueRemovalHeld(prKey, pr)) return 0;
      this.heldQueueRemovals.delete(prKey);
    } else {
      this.heldQueueRemovals.delete(prKey);
    }
    const claimed = await this.options.store.claimThreadPrTerminalWatches({
      prKey,
      now,
      ownerId: this.ownerId,
      leaseExpiresAt: now + PR_STATUS_WATCH_LEASE_MS,
      maxAttempts: PR_STATUS_WATCH_MAX_DISPATCH_ATTEMPTS,
    });
    // A watch its project holds back sleeps before any wake work, such as
    // sandbox cleanup, so it all happens once the project allows it.
    const claims: PrStatusWatchClaim[] = [];
    for (const claim of claimed) {
      if (!await this.claimIsActive(claim)) continue;
      if (this.options.allowsWatchDispatch?.(claim.watch) === false) {
        await this.options.store.releaseThreadPrStatusWatch({
          watchId: claim.watch.watchId,
          ownerId: this.ownerId,
          now: this.now(),
          spendAttempt: false,
          maxAttempts: PR_STATUS_WATCH_MAX_DISPATCH_ATTEMPTS,
        });
      } else {
        claims.push(claim);
      }
    }
    if (claims.length === 0) return 0;
    // Hold every lease across the forge read, so a slow lookup cannot let
    // another instance reclaim and deliver the same wake.
    const stopHeartbeats = claims.map((claim) =>
      this.startLeaseHeartbeat(claim.watch.watchId)
    );
    try {
      const detailReads = new Map<string, Promise<PullRequestTerminalDetails | undefined>>();
      const wakes = await Promise.all(claims.map(async (claim) => {
        const observation = claim.terminalObservation ?? { pr, observedAt };
        // The PR is still open: there are no merge details to read, and
        // nothing this thread made for the PR is done with yet.
        if (terminalWakeOutcomeOf(observation.pr) === "dequeued") {
          const fresh = this.options.currentPr?.(prKey) ?? pr;
          const latest = terminalWakeOutcomeOf(fresh) === "dequeued"
            && fresh.mergeQueue?.removedAt === observation.pr.mergeQueue?.removedAt;
          return { observation: latest ? { ...observation, pr: fresh } : observation, details: undefined, extraLines: [] };
        }
        const key = JSON.stringify(observation);
        let read = detailReads.get(key);
        if (!read) {
          const newlyObserved = retired.some((thread) =>
            thread.backend === claim.watch.backend && thread.threadId === claim.watch.threadId
          );
          read = this.resolveTerminalDetails(observation.pr, {
            cachedOnly: options.fromSavedObservation || !newlyObserved,
          });
          detailReads.set(key, read);
        }
        const details = await read;
        const extraLines = details ? await this.prepareTerminalWake(claim, observation.pr) : [];
        return { observation, details, extraLines };
      }));
      for (const [index, claim] of claims.entries()) {
        const { observation, details, extraLines } = wakes[index]!;
        await this.dispatchTerminalClaim(claim, observation.pr, details, observation.observedAt, extraLines);
      }
    } finally {
      for (const stop of stopHeartbeats) stop();
    }
    return claims.length;
  }

  private async queueRemovalHeld(prKey: string, pr: PrSummary, revalidateWake = false): Promise<boolean> {
    const fresh = this.options.currentPr?.(prKey) ?? pr;
    if (fresh.mergeQueue?.removedAt !== pr.mergeQueue?.removedAt || terminalWakeOutcomeOf(fresh) !== "dequeued") return true;
    if (fresh.headSha === pr.headSha && !await this.options.stackHold?.(fresh)) {
      if (!revalidateWake) return false;
      const latest = this.options.currentPr?.(prKey) ?? pr;
      if (terminalWakeOutcomeOf(latest) === "dequeued" && latest.headSha === pr.headSha
        && latest.mergeQueue?.removedAt === pr.mergeQueue?.removedAt
        && latest.mergeQueue?.removedReason === pr.mergeQueue?.removedReason) return false;
    }
    this.heldQueueRemovals.set(prKey, pr.mergeQueue!.removedAt!);
    if (this.heldQueueRemovals.size > 1024) this.heldQueueRemovals.delete(this.heldQueueRemovals.keys().next().value!);
    return true;
  }

  /** Forge details when available, else what cached status can say. */
  async resolveTerminalDetails(
    pr: PrSummary,
    options: { cachedOnly?: boolean } = {},
  ): Promise<PullRequestTerminalDetails | undefined> {
    const prKey = buildPullRequestStatusKey(pr);
    const outcome = terminalOutcomeOf(pr);
    if (!outcome) return undefined;
    // A PR can close, reopen, and close again: the time names the event.
    const cacheKey = JSON.stringify([prKey, outcome, pr.mergedAt ?? pr.closedAt ?? null]);
    const cached = this.terminalDetailsCache.get(cacheKey);
    if (cached) return cached;
    if (options.cachedOnly) {
      return fallbackTerminalDetails(pr, "Using the saved terminal observation.");
    }
    if (!this.options.fetchTerminalDetails) {
      return fallbackTerminalDetails(pr, "No forge lookup is configured.");
    }
    try {
      const details = await this.options.fetchTerminalDetails(pr);
      if (details?.outcome === outcome) {
        this.terminalDetailsCache.delete(cacheKey);
        this.terminalDetailsCache.set(cacheKey, details);
        while (this.terminalDetailsCache.size > TERMINAL_DETAILS_CACHE_LIMIT) {
          const oldest = this.terminalDetailsCache.keys().next().value;
          if (oldest === undefined) break;
          this.terminalDetailsCache.delete(oldest);
        }
        return details;
      }
      return fallbackTerminalDetails(
        pr,
        details
          ? `The forge reported the PR as ${details.outcome}, not ${outcome}.`
          : "The forge returned no merge details.",
      );
    } catch (error) {
      return fallbackTerminalDetails(
        pr,
        `The forge lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async prepareTerminalWake(
    claim: PrStatusWatchClaim,
    pr: PrSummary,
  ): Promise<string[]> {
    if (!await this.claimIsActive(claim)) return [];
    try {
      return await this.options.prepareTerminalWake?.({
        watch: claim.watch,
        pr,
      }) ?? [];
    } catch {
      return [];
    }
  }

  private async dispatchTerminalClaim(
    claim: PrStatusWatchClaim,
    pr: PrSummary,
    details: PullRequestTerminalDetails | undefined,
    observedAt: number,
    extraLines: string[],
  ): Promise<void> {
    if (!await this.claimIsActive(claim)) return;
    const release = async (spendAttempt: boolean) =>
      await this.releaseClaim(claim, spendAttempt);
    const outcome = terminalWakeOutcomeOf(pr);
    if (
      (!details && outcome !== "dequeued")
      || !outcome
      || this.options.isBackgroundPollingEnabled?.() === false
      || this.options.allowsWatchDispatch?.(claim.watch) === false
      || (outcome === "dequeued" && await this.queueRemovalHeld(claim.watch.prKey, pr))
    ) {
      await release(false);
      return;
    }
    try {
      const request: PrWatchSubmission = {
        backend: claim.watch.backend,
        threadId: claim.watch.threadId,
        input: [{
          type: "text",
          text: outcome === "dequeued" || !details
            ? buildPrQueueRemovalWatchPrompt({ pr, observedAt })
            : buildPrTerminalWatchPrompt({ details, observedAt, extraLines }),
        }],
        origin: "automation",
        messageOrigin: {
          kind: "pwragent",
          prAutomation: {
            kind: "watch",
            prKey: claim.watch.prKey,
            prNumber: claim.watch.prNumber,
            ...(claim.watch.prTitle
              ? { prTitle: claim.watch.prTitle }
              : {}),
            headSha: details?.headSha ?? pr.headSha ?? claim.watch.headSha,
            outcome,
            ...(outcome === "dequeued" && pr.mergeQueue?.removedReason === "merge_conflict"
              ? { eventKinds: ["merge-conflict"] }
              : {}),
          },
          ...watchCausalContext(claim.watch),
        },
      };
      const submission = outcome === "dequeued"
        ? await this.options.registry.submitTurnIfIdle({ ...request, canAdmit: async () => !await this.queueRemovalHeld(claim.watch.prKey, pr, true) })
        : await this.options.registry.submitTurnIfIdle({ ...request, joinRunningTurn: true });
      if (submission.status === "busy") {
        await release(false);
        return;
      }
      await this.options.store.finishThreadPrTerminalWatch({
        watchId: claim.watch.watchId,
        ownerId: this.ownerId,
        outcome,
        now: this.now(),
      });
      await this.notifyWatchesChanged([watchThreadRef(claim.watch)]);
    } catch {
      await release(true);
    }
  }

  private async dispatchClaim(
    claim: PrStatusWatchClaim,
    pr: PrSummary,
    outcome: PrStatusWatchOutcome,
    observedAt: number,
    failureCoveredThreadKeys: ReadonlySet<string>,
  ): Promise<void> {
    if (!await this.claimIsActive(claim)) return;
    if (
      this.options.isBackgroundPollingEnabled?.() === false
      || this.options.allowsWatchDispatch?.(claim.watch) === false
    ) {
      await this.releaseClaim(claim, false);
      return;
    }
    if (await this.options.stackHold?.(pr, claim.watch)) {
      await this.releaseClaim(claim, false);
      return;
    }
    const failedCheckUrl = outcome === "failure" ? pr.failedCheckUrl : undefined;
    const mergeConflict = checksWatchReportsMergeConflict(pr, outcome);
    const matchesWake = (current: PrSummary) => current.headSha === pr.headSha
      && getPrStatusWatchOutcome(current) === outcome
      && checksWatchReportsMergeConflict(current, outcome) === mergeConflict;
    const finish = async () => {
      const threads = await this.options.store.finishThreadPrStatusWatch({
        watchId: claim.watch.watchId,
        ownerId: this.ownerId,
        prKey: claim.watch.prKey,
        headSha: claim.watch.headSha,
        outcome,
        now: this.now(),
        ...(failedCheckUrl ? { failedCheckUrl } : {}),
        ...(outcome === "failure" && failureCoveredThreadKeys.size > 0
          ? { skipThreadKeys: failureCoveredThreadKeys }
          : {}),
      });
      await this.notifyWatchesChanged(threads);
    };
    const stopHeartbeat = this.startLeaseHeartbeat(claim.watch.watchId);
    try {
      const submission = await this.options.registry.submitTurnIfIdle({
        backend: claim.watch.backend,
        threadId: claim.watch.threadId,
        input: [{
          type: "text",
          text: buildPrStatusWatchPrompt({
            watch: claim.watch,
            pr,
            outcome,
            observedAt,
          }),
        }],
        origin: "automation",
        canAdmit: async () => {
          const fresh = this.options.currentPr?.(claim.watch.prKey) ?? pr;
          return matchesWake(fresh) && !await this.options.stackHold?.(fresh, claim.watch)
            && matchesWake(this.options.currentPr?.(claim.watch.prKey) ?? pr);
        },
        messageOrigin: {
          kind: "pwragent",
          prAutomation: {
            kind: "watch",
            prKey: claim.watch.prKey,
            prNumber: claim.watch.prNumber,
            ...(claim.watch.prTitle
              ? { prTitle: claim.watch.prTitle }
              : {}),
            headSha: claim.watch.headSha,
            outcome,
            ...(mergeConflict ? { eventKinds: ["merge-conflict"] } : {}),
          },
          ...watchCausalContext(claim.watch),
        },
      });
      if (submission.status === "busy") {
        await this.releaseClaim(claim, false);
        return;
      }
      await finish();
    } catch {
      await this.releaseClaim(claim, true);
    } finally {
      stopHeartbeat();
    }
  }

  private async claimIsActive(claim: PrStatusWatchClaim): Promise<boolean> {
    return await this.options.store.isThreadPrStatusWatchClaimActive({ watchId: claim.watch.watchId, ownerId: this.ownerId });
  }

  private async releaseClaim(
    claim: PrStatusWatchClaim,
    spendAttempt: boolean,
  ): Promise<void> {
    const status = await this.options.store.releaseThreadPrStatusWatch({
      watchId: claim.watch.watchId,
      ownerId: this.ownerId,
      now: this.now(),
      spendAttempt,
      maxAttempts: PR_STATUS_WATCH_MAX_DISPATCH_ATTEMPTS,
    });
    if (status === "failed") {
      await this.notifyWatchesChanged([watchThreadRef(claim.watch)]);
    }
  }

  private async notifyWatchesChanged(
    threads: PrStatusWatchThreadRef[],
  ): Promise<void> {
    if (threads.length === 0 || !this.options.onWatchesChanged) return;
    try {
      await this.options.onWatchesChanged(threads);
    } catch {
      // Indicators re-read on the next change; a missed refresh is harmless.
    }
  }

  private startLeaseHeartbeat(watchId: string): () => void {
    const timer = setInterval(() => {
      const now = this.now();
      void this.options.store.renewThreadPrStatusWatchLease({
        watchId,
        ownerId: this.ownerId,
        now,
        leaseExpiresAt: now + PR_STATUS_WATCH_LEASE_MS,
      }).catch(() => undefined);
    }, PR_STATUS_WATCH_HEARTBEAT_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

function watchThreadRef(
  watch: ThreadPullRequestWatchSummary,
): PrStatusWatchThreadRef {
  return {
    backend: watch.backend,
    threadId: watch.threadId,
    prKey: watch.prKey,
  };
}

export function getPrStatusWatchOutcome(
  pr: PrSummary,
): PrStatusWatchOutcome | undefined {
  if (pr.lifecycleState === "merged") return "success";
  if (pr.lifecycleState === "closed") return "failure";
  if (pr.mergeState === "conflicting") return "failure";
  if (pr.checksStillRunning) return undefined;
  const checkState = pr.checkState ?? pr.state;
  if (checkState === "failing") return "failure";
  if (checkState === "passing") return "success";
  return undefined;
}

function checksWatchReportsMergeConflict(pr: PrSummary, outcome: PrStatusWatchOutcome): boolean {
  return outcome === "failure" && pr.lifecycleState !== "closed" && pr.mergeState === "conflicting";
}

/** The wake a merge watch sends when the merge queue removes its PR. */
export function buildPrQueueRemovalWatchPrompt(params: {
  pr: PrSummary;
  observedAt: number;
}): string {
  const queue = params.pr.mergeQueue;
  const noun = mergeQueueNoun(queue?.kind);
  const name = `${params.pr.org}/${params.pr.repo}#${params.pr.number}`;
  const base = params.pr.baseRefName ? ` for ${params.pr.baseRefName}` : "";
  return [
    `PwrAgent resumed this thread because its pull request watch saw ${name} removed from the ${noun}${base}. It has not merged.`,
    "",
    "Pull request notification",
    `- Pull request: ${params.pr.url}`,
    ...(params.pr.title ? [`- Title: ${params.pr.title}`] : []),
    `- Reason: ${describeMergeQueueRemoval(queue) ?? `Removed from the ${noun}.`}`,
    ...(queue?.removedAt ? [`- Removed at: ${new Date(queue.removedAt).toISOString()}`] : []),
    ...(params.pr.headSha ? [`- Head: ${params.pr.headSha}`] : []),
    `- Observed at: ${new Date(params.observedAt).toISOString()}`,
    "",
    `The merge watch has ended. Report the removal. Fix the cause only if the operator's prior request covers it; then add the PR to the ${noun} again with merge_pull_request and arm a new merge watch. Do not poll the PR or create a monitor thread.`,
  ].join("\n");
}

export function buildPrTerminalWatchPrompt(params: {
  details: PullRequestTerminalDetails;
  observedAt: number;
  /** Lines from work PwrAgent already did, such as sandbox cleanup. */
  extraLines?: string[];
}): string {
  const merged = params.details.outcome === "merged";
  const extraLines = params.extraLines ?? [];
  return [
    `PwrAgent resumed this thread because its pull request watch saw the PR ${
      merged ? "merged" : "closed without merge"
    }.`,
    "",
    "Pull request notification",
    ...formatTerminalDetailsLines(params.details),
    `- Observed at: ${new Date(params.observedAt).toISOString()}`,
    ...extraLines,
    "",
    (extraLines.length > 0
      ? "PwrAgent has already acted on the sandboxes listed above: do not stop or delete them yourself, and report any it could not clean up. Release anything else this thread created only for this PR, unless the operator asked to keep it. "
      : "Release what this thread created only for this PR, such as a Sandboxer sandbox used to test it, unless the operator asked to keep it. ")
      + (merged
        ? "Report the merge, and continue only if the operator's prior request asked for follow-up after it lands."
        : "Report the close, and do not reopen or recreate the PR unless the operator asked for that.")
      + " Do not poll the PR or create a monitor thread.",
  ].join("\n");
}

function buildPrStatusWatchPrompt(params: {
  watch: ThreadPullRequestWatchSummary;
  pr: PrSummary;
  outcome: PrStatusWatchOutcome;
  observedAt: number;
}): string {
  const checkState = params.pr.checkState ?? params.pr.state ?? "unknown";
  // A skipped-only head passes so its watch can end, but nothing ran.
  const nothingTested = params.outcome === "success"
    && params.pr.checksAllSkipped === true
    && params.pr.lifecycleState !== "merged";
  return [
    "PwrAgent resumed this thread because its one-shot pull request watch completed.",
    "",
    "Pull request notification",
    `- PR: ${params.watch.prKey}`,
    `- URL: ${params.watch.prUrl}`,
    ...(params.watch.prTitle ? [`- Title: ${params.watch.prTitle}`] : []),
    `- Watched head SHA: ${params.watch.headSha}`,
    `- Outcome: ${params.outcome}`,
    `- Check state: ${checkState}`,
    ...(nothingTested
      ? ["- Checks: every check at this head was skipped, so nothing was tested"]
      : []),
    `- Merge state: ${params.pr.mergeState ?? "unknown"}`,
    `- Lifecycle state: ${params.pr.lifecycleState ?? "open"}`,
    `- Observed at: ${new Date(params.observedAt).toISOString()}`,
    "",
    nothingTested
      ? "Report that every check on the watched head was skipped, so CI tested nothing; do not report it as passing. Continue only if the operator's prior request requires another action. Do not poll CI or create a monitor thread."
      : params.outcome === "success"
        ? "Report that the watched PR checks succeeded and continue only if the operator's prior request requires another action. Do not poll CI or create a monitor thread."
        : "Report the failure unless the prior request already authorized you to investigate or repair it. Verify current provider state before changing code, and do not create a polling or monitor loop.",
  ].join("\n");
}
