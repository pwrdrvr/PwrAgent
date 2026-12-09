import type {
  FactoryAutopilotEngine,
  FactoryAutopilotSideEffect,
  FactoryAutopilotTransitionResult,
} from "@pwragent/owner-core/factory-autopilot-engine";
import {
  buildManagedReviewScope,
  buildStewardAutoFixPrompt,
  buildStewardUndoNote,
  type FactoryReviewFindingInput,
  type ManagedReviewRoundScope,
} from "@pwragent/owner-core/factory-autopilot-review";
import type { AppServerReviewFinding } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type {
  FactoryReviewComment,
  FactoryRun,
} from "@pwragent/shared/factory-autopilot";
import type { FactoryReviewTriageSnapshot } from "@pwragent/shared/factory-review-triage";

export interface FactoryAutopilotStewardPorts {
  /** Checks whether `ancestorOid` is a true Git ancestor of `descendantOid` (false on rebase/force-push). */
  checkCommitAncestor?(input: {
    run: FactoryRun;
    ancestorOid: string;
    descendantOid: string;
  }): Promise<boolean>;

  /** Optional Tier-1 fast triage gate run before dispatching a full coding-agent review. */
  runReviewTriage?(input: {
    run: FactoryRun;
    headOid: string;
    round: number;
  }): Promise<
    | FactoryReviewTriageSnapshot
    | { snapshot: FactoryReviewTriageSnapshot; transition?: FactoryAutopilotTransitionResult }
    | undefined
  >;

  /** Starts a pinned managed review for the run's current head commit. */
  startPinnedReview(input: {
    run: FactoryRun;
    scope: ManagedReviewRoundScope;
  }): Promise<{ reviewId: string; threadRef?: string } | undefined>;

  /** Dispatches a Steward auto-fix turn addressing findings and human/bot comments. */
  dispatchStewardFix(input: {
    run: FactoryRun;
    headOid: string;
    round: number;
    prompt: string;
    findings: FactoryReviewFindingInput[];
    comments: FactoryReviewComment[];
  }): Promise<{ threadRef?: string; turnId?: string } | undefined>;

  /** Posts an undo note comment on the PR after a Steward push. */
  postUndoNote?(input: {
    run: FactoryRun;
    headOid: string;
    undoNote: string;
  }): Promise<void>;

  /**
   * Optional singleton per-repo Refinery authority check for unowned PRs.
   * Locally owned threads run Semi-auto/Steward on their owning host; unowned
   * PR triage/review requires Refinery authority so peers never double-review.
   */
  isRefineryAuthorized?: (
    run: FactoryRun,
  ) => Promise<{ authorized: boolean; detail?: string }> | { authorized: boolean; detail?: string };

  /** Called when an ingested review produces a state transition (e.g. advancing to Land). */
  onTransition?: (result: FactoryAutopilotTransitionResult) => void | Promise<void>;

  /** Optional logger for non-fatal dispatch failures. */
  onError?: (message: string, details?: Record<string, unknown>) => void;
  now?: () => number;
}

export interface FactoryAutopilotSteward {
  handleTransition(transition: FactoryAutopilotTransitionResult): Promise<void>;
  ingestThreadReview(projectKey: string, runId: string, review: ThreadReview, headOid: string, threadRef?: string): Promise<FactoryAutopilotTransitionResult>;
  ingestManagedReviewFindings(input: {
    projectKey: string;
    runId: string;
    reviewId: string;
    headOid: string;
    findings: readonly AppServerReviewFinding[];
    threadRef?: string;
    spendUsd?: number;
  }): Promise<FactoryAutopilotTransitionResult>;
  recordReviewFailure(input: {
    projectKey: string;
    runId: string;
    reason: string;
  }): Promise<FactoryAutopilotTransitionResult>;
  recordStewardPush(input: {
    projectKey: string;
    runId: string;
    previousHeadOid?: string;
    headOid: string;
    summary: string;
    undoNote?: string;
    threadRef?: string;
    spendUsd?: number;
  }): Promise<FactoryAutopilotTransitionResult>;
}

/**
 * Connects Factory Autopilot's Slice 2 review & steward effects (`start_review`
 * and `start_auto_fix`) to pinned managed review, Review Auto-fix, and
 * idempotent PR undo notes. Never dispatches in observe or off mode.
 */
export function createFactoryAutopilotSteward(
  engine: FactoryAutopilotEngine,
  ports: FactoryAutopilotStewardPorts,
): FactoryAutopilotSteward {
  const now = ports.now ?? Date.now;
  const startedReviews = new Set<string>();
  const startedFixes = new Set<string>();
  const postedUndoNotes = new Set<string>();

  function recordDispatchFailure(run: FactoryRun, role: "Reviewer" | "Steward", reason: string): void {
    try {
      engine.applyEvent(run.projectKey, run.id, {
        kind: "dispatch_failed",
        role,
        reason,
        at: now(),
      });
    } catch (error) {
      ports.onError?.("Factory Autopilot failed to record Steward/Reviewer dispatch failure", {
        runId: run.id,
        role,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function executeEffect(run: FactoryRun, effect: FactoryAutopilotSideEffect): Promise<void> {
    // Hard safety guard: observe and off modes NEVER execute side effects.
    if (run.policy.autopilot.mode !== "enforce") return;

    // Unowned PR triage/review requires singleton per-repo Refinery authority.
    const hasLocalOwnerThread = Boolean(
      run.linkedThread?.threadRef
      || run.threads.builder
      || run.threads.steward,
    );
    if (!hasLocalOwnerThread && ports.isRefineryAuthorized) {
      const refinery = await ports.isRefineryAuthorized(run);
      if (!refinery.authorized) {
        return;
      }
    }

    if (effect.kind === "start_review") {
      if (effect.round > run.review.maxRounds) return;
      const dedupKey = `${run.id}:${effect.headOid}:r${effect.round}`;
      if (startedReviews.has(dedupKey)) return;
      startedReviews.add(dedupKey);

      let triageAncestry: boolean | undefined;
      if (ports.runReviewTriage && run.policy.review.twoTierEnabled !== false) {
        try {
          const triageResult = await ports.runReviewTriage({
            run,
            headOid: effect.headOid,
            round: effect.round,
          });
          if (triageResult) {
            const snapshot = "snapshot" in triageResult ? triageResult.snapshot : triageResult;
            const transition = "snapshot" in triageResult && triageResult.transition
              ? triageResult.transition
              : engine.applyEvent(run.projectKey, run.id, {
                kind: "review_triage_completed",
                headOid: effect.headOid,
                triage: snapshot,
                at: now(),
              });
            if (transition.changed) {
              await handleTransition(transition);
              await ports.onTransition?.(transition);
            }
            const persistedTriage = transition.run.review.triage ?? snapshot;
            if (
              run.review.lastReviewedHeadOid
              && persistedTriage.headOid.toLowerCase() === effect.headOid.toLowerCase()
              && persistedTriage.lastReviewedHeadOid?.toLowerCase() === run.review.lastReviewedHeadOid.toLowerCase()
            ) {
              if (persistedTriage.scope === "delta") {
                triageAncestry = true;
              } else if (persistedTriage.scope === "full_fallback") {
                triageAncestry = false;
              }
            }
            const hasProtected =
              persistedTriage.protectedPaths.length > 0
              || persistedTriage.batches.some((batch) => batch.route === "human" || batch.alwaysHumanMatches.length > 0);
            const tier2AlreadySettled =
              !hasProtected
              && (persistedTriage.tier2SkippedClean
                || persistedTriage.verdict === "flags_cleared_by_agent"
                || persistedTriage.verdict === "comment"
                || persistedTriage.verdict === "request_changes");
            if (tier2AlreadySettled) {
              return;
            }
          }
        } catch (error) {
          ports.onError?.("Factory Autopilot Tier-1 review triage failed; falling back to pinned review", {
            runId: run.id,
            headOid: effect.headOid,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      let scopeOptions: { lastReviewedIsAncestor?: boolean } | undefined;
      if (triageAncestry !== undefined) {
        scopeOptions = { lastReviewedIsAncestor: triageAncestry };
      } else if (
        effect.round > 1
        && run.review.lastReviewedHeadOid
        && run.review.lastReviewedHeadOid !== effect.headOid
        && ports.checkCommitAncestor
      ) {
        const isAncestor = await ports.checkCommitAncestor({
          run,
          ancestorOid: run.review.lastReviewedHeadOid,
          descendantOid: effect.headOid,
        }).catch(() => false);
        scopeOptions = { lastReviewedIsAncestor: isAncestor };
      }

      const scope = buildManagedReviewScope(run, effect.headOid, effect.round, scopeOptions);
      try {
        const started = await ports.startPinnedReview({ run, scope });
        if (!started) {
          startedReviews.delete(dedupKey);
          recordDispatchFailure(run, "Reviewer", "Pinned managed review could not be started (missing base commit or workspace).");
          return;
        }
        if (started.threadRef) {
          engine.applyEvent(run.projectKey, run.id, {
            kind: "thread_bound",
            role: "reviewer",
            threadRef: started.threadRef,
            at: now(),
          });
        }
      } catch (error) {
        startedReviews.delete(dedupKey);
        const reason = error instanceof Error ? error.message : String(error);
        recordDispatchFailure(run, "Reviewer", reason);
        ports.onError?.("Factory Autopilot failed to start pinned managed review", {
          runId: run.id,
          headOid: effect.headOid,
          round: effect.round,
          error: reason,
        });
      }
      return;
    }

    if (effect.kind === "start_auto_fix") {
      if (effect.round > run.review.maxRounds) return;
      const commentIds = effect.comments.map((comment) => comment.id).sort().join(",");
      const dedupKey = `${run.id}:${effect.headOid}:r${effect.round}:${effect.findingKeys.join(",")}:${commentIds}`;
      if (startedFixes.has(dedupKey)) return;
      startedFixes.add(dedupKey);
      const prompt = buildStewardAutoFixPrompt({
        run,
        headOid: effect.headOid,
        round: effect.round,
        findings: effect.findings,
        comments: effect.comments,
      });
      try {
        const started = await ports.dispatchStewardFix({
          run,
          headOid: effect.headOid,
          round: effect.round,
          prompt,
          findings: effect.findings,
          comments: effect.comments,
        });
        if (!started) {
          startedFixes.delete(dedupKey);
          recordDispatchFailure(run, "Steward", "Steward auto-fix turn could not be started (thread busy or unavailable).");
          return;
        }
        if (started.threadRef) {
          engine.applyEvent(run.projectKey, run.id, {
            kind: "thread_bound",
            role: "steward",
            threadRef: started.threadRef,
            at: now(),
          });
        }
      } catch (error) {
        startedFixes.delete(dedupKey);
        const reason = error instanceof Error ? error.message : String(error);
        recordDispatchFailure(run, "Steward", reason);
        ports.onError?.("Factory Autopilot failed to dispatch Steward auto-fix", {
          runId: run.id,
          headOid: effect.headOid,
          round: effect.round,
          error: reason,
        });
      }
    }
  }

  async function handleTransition(transition: FactoryAutopilotTransitionResult): Promise<void> {
    if (transition.run.policy.autopilot.mode !== "enforce") return;
    for (const effect of transition.effects) {
      if (effect.kind === "start_review" || effect.kind === "start_auto_fix") {
        await executeEffect(transition.run, effect);
      }
    }
  }

  async function ingestThreadReview(
    projectKey: string,
    runId: string,
    review: ThreadReview,
    headOid: string,
    threadRef?: string,
  ): Promise<FactoryAutopilotTransitionResult> {
    const findings: FactoryReviewFindingInput[] = review.items
      .filter((item) => item.status === "open")
      .map((item) => ({
        path: item.codeLocation?.absolute_file_path,
        line: item.codeLocation?.line_range?.start,
        severity: mapFindingPriority(item.priority),
        summary: item.title || (item.body ?? "").slice(0, 160),
      }));

    const transition = engine.applyEvent(projectKey, runId, {
      kind: "review_completed",
      headOid,
      reviewId: review.id,
      findings,
      threadRef,
      at: now(),
    });
    if (transition.changed) {
      await handleTransition(transition);
      await ports.onTransition?.(transition);
    }
    return transition;
  }

  async function ingestManagedReviewFindings(input: {
    projectKey: string;
    runId: string;
    reviewId: string;
    headOid: string;
    findings: readonly AppServerReviewFinding[];
    threadRef?: string;
    spendUsd?: number;
  }): Promise<FactoryAutopilotTransitionResult> {
    const mapped: FactoryReviewFindingInput[] = input.findings.map((finding) => ({
      path: finding.code_location?.absolute_file_path,
      line: finding.code_location?.line_range?.start,
      severity: mapFindingPriority(finding.priority),
      summary: finding.title || finding.body.slice(0, 160),
    }));
    const transition = engine.applyEvent(input.projectKey, input.runId, {
      kind: "review_completed",
      headOid: input.headOid,
      reviewId: input.reviewId,
      findings: mapped,
      threadRef: input.threadRef,
      spendUsd: input.spendUsd,
      at: now(),
    });
    if (transition.changed) {
      await handleTransition(transition);
      await ports.onTransition?.(transition);
    }
    return transition;
  }

  async function recordReviewFailure(input: {
    projectKey: string;
    runId: string;
    reason: string;
  }): Promise<FactoryAutopilotTransitionResult> {
    const transition = engine.applyEvent(input.projectKey, input.runId, {
      kind: "dispatch_failed",
      role: "Reviewer",
      reason: input.reason,
      at: now(),
    });
    if (transition.changed) {
      await ports.onTransition?.(transition);
    }
    return transition;
  }

  async function recordStewardPush(input: {
    projectKey: string;
    runId: string;
    previousHeadOid?: string;
    headOid: string;
    summary: string;
    undoNote?: string;
    threadRef?: string;
    spendUsd?: number;
  }): Promise<FactoryAutopilotTransitionResult> {
    const undoNote = input.undoNote?.trim() || buildStewardUndoNote(input.headOid);
    const transition = engine.applyEvent(input.projectKey, input.runId, {
      kind: "steward_pushed",
      previousHeadOid: input.previousHeadOid,
      headOid: input.headOid,
      summary: input.summary,
      undoNote,
      threadRef: input.threadRef,
      spendUsd: input.spendUsd,
      at: now(),
    });
    if (transition.changed && transition.run.policy.autopilot.mode === "enforce" && ports.postUndoNote) {
      const resolvedUndo = buildStewardUndoNote(input.headOid, transition.run.prNumber);
      const undoKey = `${transition.run.id}:${input.headOid}`;
      if (!postedUndoNotes.has(undoKey)) {
        postedUndoNotes.add(undoKey);
        try {
          await ports.postUndoNote({
            run: transition.run,
            headOid: input.headOid,
            undoNote: input.undoNote?.trim() || resolvedUndo,
          });
        } catch (error) {
          postedUndoNotes.delete(undoKey);
          ports.onError?.("Factory Autopilot failed to post Steward undo note", {
            runId: transition.run.id,
            headOid: input.headOid,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    return transition;
  }

  return {
    handleTransition,
    ingestThreadReview,
    ingestManagedReviewFindings,
    recordReviewFailure,
    recordStewardPush,
  };
}

function mapFindingPriority(priority: number | undefined): "blocker" | "important" | "nit" {
  if (priority === undefined || priority <= 1) return "blocker";
  if (priority === 2) return "important";
  return "nit";
}
