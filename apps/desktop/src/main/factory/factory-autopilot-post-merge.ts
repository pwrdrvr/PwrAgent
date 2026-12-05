import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  FactoryAutopilotEngine,
  FactoryAutopilotSideEffect,
  FactoryAutopilotTransitionResult,
} from "@pwragent/owner-core/factory-autopilot-engine";
import {
  appendChangelogEntryIdempotently,
  buildManagedReviewRevertEvalCase,
  buildRequesterMergeNotice,
  detectRevertCommitOnMain,
  formatChangelogEntry,
  upsertRevertEvalCohort,
  type MainBranchCommit,
  type ManagedReviewRevertEvalCase,
} from "@pwragent/owner-core/factory-autopilot-post-merge";
import type { FactoryRun } from "@pwragent/shared/factory-autopilot";

export interface FactoryAutopilotPostMergePorts {
  /** Sends a notification / ping to the requester after the PR merges. */
  notifyRequester(input: {
    run: FactoryRun;
    message: string;
  }): Promise<boolean>;

  /** Appends a changelog line for the merged PR (must be idempotent). */
  appendChangelog(input: {
    run: FactoryRun;
    entry: string;
    prNumber?: number;
  }): Promise<boolean>;

  /** Records a reverted PR into the managed-review eval cohort. */
  recordRevertEvalCase(input: {
    run: FactoryRun;
    evalCase: ManagedReviewRevertEvalCase;
    revert: MainBranchCommit;
  }): Promise<{ evalCaseId: string; cohortPath?: string } | undefined>;

  /** Optional alert when a revert is detected on main. */
  notifyRevert?: (input: {
    run: FactoryRun;
    revert: MainBranchCommit;
    evalCaseId?: string;
  }) => Promise<void>;

  onTransition?: (result: FactoryAutopilotTransitionResult) => void | Promise<void>;
  onError?: (message: string, details?: Record<string, unknown>) => void;
  now?: () => number;
}

export interface FactoryAutopilotPostMerge {
  handleTransition(transition: FactoryAutopilotTransitionResult): Promise<void>;
  observeMainCommits(input: {
    projectKey: string;
    commits: readonly MainBranchCommit[];
    effectiveMode?: "observe" | "semi_auto";
    repository?: { slug: string; id: string };
    active?: () => boolean;
  }): Promise<FactoryAutopilotTransitionResult[]>;
}

/**
 * Idempotently appends a merged PR line to a project's `CHANGELOG.md`.
 * Does not create a changelog if `createIfMissing` is false and none exists.
 */
export async function appendProjectChangelogFile(
  changelogPath: string,
  entry: string,
  prNumber?: number,
  options?: { createIfMissing?: boolean },
): Promise<boolean> {
  let existing = "";
  try {
    existing = await readFile(changelogPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (!options?.createIfMissing) return false;
  }
  const updated = appendChangelogEntryIdempotently(existing, entry, prNumber);
  if (!updated.changed) return false;
  await mkdir(path.dirname(changelogPath), { recursive: true });
  await writeFile(changelogPath, updated.content, "utf8");
  return true;
}

/**
 * Idempotently writes a revert case into a managed-review cohort JSON file
 * matching `evals/managed-review/cohorts/*.json` (`schemaVersion: 1`).
 */
export async function writeRevertEvalCaseToCohortFile(
  cohortPath: string,
  evalCase: ManagedReviewRevertEvalCase,
  repository: string,
  nowIso: string = new Date().toISOString(),
): Promise<{ evalCaseId: string; cohortPath: string; changed: boolean }> {
  let existing: string | undefined;
  try {
    existing = await readFile(cohortPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const upserted = upsertRevertEvalCohort(existing, evalCase, repository, nowIso);
  if (upserted.changed) {
    await mkdir(path.dirname(cohortPath), { recursive: true });
    await writeFile(cohortPath, `${JSON.stringify(upserted.cohort, null, 2)}\n`, "utf8");
  }
  return {
    evalCaseId: evalCase.id,
    cohortPath,
    changed: upserted.changed,
  };
}

/**
 * Connects Slice 6 post-merge side effects (`run_post_merge`, `record_revert_eval`)
 * and watches default-branch commits for reverts of merged Factory Autopilot runs.
 * Never mutates external state in observe or off mode.
 */
export function createFactoryAutopilotPostMerge(
  engine: FactoryAutopilotEngine,
  ports: FactoryAutopilotPostMergePorts,
): FactoryAutopilotPostMerge {
  const now = ports.now ?? Date.now;
  const handledPostMerge = new Set<string>();
  const handledRevertEval = new Set<string>();

  async function executeEffect(run: FactoryRun, effect: FactoryAutopilotSideEffect): Promise<void> {
    const mode = run.policy.autopilot.mode;
    if (mode !== "enforce" && mode !== "semi_auto") return;

    if (effect.kind === "run_post_merge") {
      if (handledPostMerge.has(run.id)) return;
      handledPostMerge.add(run.id);
      const notice = buildRequesterMergeNotice(run);
      const entry = formatChangelogEntry(run);
      let requesterNotified = false;
      let changelogAppended = false;
      try {
        requesterNotified = await ports.notifyRequester({ run, message: notice });
      } catch (error) {
        ports.onError?.("Factory Autopilot failed to notify requester after merge", {
          runId: run.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      try {
        changelogAppended = mode === "enforce" && await ports.appendChangelog({ run, entry, prNumber: run.prNumber });
      } catch (error) {
        ports.onError?.("Factory Autopilot failed to append changelog after merge", {
          runId: run.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      const completed = engine.applyEvent(run.projectKey, run.id, {
        kind: "post_merge_completed",
        mergeCommitOid: effect.mergeCommitOid,
        requesterNotified,
        requesterNotice: requesterNotified ? notice : undefined,
        changelogAppended,
        changelogEntry: changelogAppended ? entry : undefined,
        at: now(),
      });
      if (completed.changed) {
        await ports.onTransition?.(completed);
      }
      return;
    }

    if (effect.kind === "record_revert_eval") {
      const revertKey = `${run.id}:${effect.revertCommitOid}`;
      if (handledRevertEval.has(revertKey)) return;
      handledRevertEval.add(revertKey);
      const revert: MainBranchCommit = {
        oid: effect.revertCommitOid,
        subject: effect.revertSubject,
        body: effect.revertBody,
      };
      const evalCase = buildManagedReviewRevertEvalCase(run, revert);
      try {
        const recorded = mode === "enforce" ? await ports.recordRevertEvalCase({ run, evalCase, revert }) : undefined;
        if (recorded) {
          const updated = engine.applyEvent(run.projectKey, run.id, {
            kind: "main_revert_detected",
            revertCommitOid: effect.revertCommitOid,
            revertSubject: effect.revertSubject,
            revertBody: effect.revertBody,
            evalCaseId: recorded.evalCaseId,
            evalCohortPath: recorded.cohortPath,
            at: now(),
          });
          if (updated.changed) {
            await ports.onTransition?.(updated);
          }
        }
        await ports.notifyRevert?.({ run, revert, evalCaseId: recorded?.evalCaseId });
      } catch (error) {
        handledRevertEval.delete(revertKey);
        ports.onError?.("Factory Autopilot failed to capture revert eval case", {
          runId: run.id,
          revertCommitOid: effect.revertCommitOid,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async function handleTransition(transition: FactoryAutopilotTransitionResult): Promise<void> {
    for (const effect of transition.effects) {
      if (effect.kind === "run_post_merge" || effect.kind === "record_revert_eval") {
        await executeEffect(transition.run, effect);
      }
    }
  }

  async function observeMainCommits(input: {
    projectKey: string;
    commits: readonly MainBranchCommit[];
    effectiveMode?: "observe" | "semi_auto";
    repository?: { slug: string; id: string };
    active?: () => boolean;
  }): Promise<FactoryAutopilotTransitionResult[]> {
    if (input.commits.length === 0) return [];
    const runs = engine.listRuns(input.projectKey, 200);
    const mergedRuns = runs.filter((run) =>
      (run.prLifecycle === "merged" || Boolean(run.postMerge))
      && !run.postMerge?.revertCommitOid
      && (!input.repository || (run.repository.toLowerCase() === input.repository.slug.toLowerCase()
        && (run.source.kind !== "manual_pr" || run.source.repositoryId === input.repository.id))));
    if (mergedRuns.length === 0) return [];

    const transitions: FactoryAutopilotTransitionResult[] = [];
    for (const run of mergedRuns) {
      if (input.active && !input.active()) break;
      for (const commit of input.commits) {
        const match = detectRevertCommitOnMain(commit, run);
        if (!match.matched) continue;
        const transition = engine.applyEvent(run.projectKey, run.id, {
          kind: "main_revert_detected",
          effectiveMode: input.effectiveMode,
          revertCommitOid: commit.oid,
          revertSubject: commit.subject,
          revertBody: commit.body,
          at: now(),
        });
        if (transition.changed) {
          transitions.push(transition);
          await handleTransition(transition);
          await ports.onTransition?.(transition);
        }
        break;
      }
    }
    return transitions;
  }

  return {
    handleTransition,
    observeMainCommits,
  };
}
