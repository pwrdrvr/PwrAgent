import type {
  CodexEnvironmentSetupProgressEvent,
  ThreadStartupStage,
  ThreadStartupStageId,
} from "./contracts/agent";

export type ThreadStartupStageChange = "begin" | "end" | "fail" | "skip";

/**
 * The steps after one change. Every result keeps these rules:
 * - each step appears at most once, in the order it began;
 * - at most one step is running, and it is the last one;
 * - no step ends before it began.
 *
 * - every change that does something raises `threadStartupStagesProgress`.
 *
 * `begin` ends the running step and starts `id`; a step already begun is left
 * as it is. `end`, `fail` and `skip` end `id` only while it is running; `skip`
 * is a worktree request that fell back to the checkout.
 */
export function changeThreadStartupStage(
  stages: readonly ThreadStartupStage[],
  id: ThreadStartupStageId,
  change: ThreadStartupStageChange,
  at: number,
): ThreadStartupStage[] {
  if (change === "begin") {
    if (stages.some((stage) => stage.id === id)) return [...stages];
    const ended = settleThreadStartupStages(stages, at);
    const previous = ended.at(-1);
    return [...ended, { id, startedAt: Math.max(at, previous?.endedAt ?? at) }];
  }
  return stages.map((stage) => stage.id === id && stage.endedAt === undefined
    ? endStage(stage, at, change === "fail" ? "failed" : change === "skip" ? "skipped" : undefined)
    : stage);
}

/**
 * How far a start has got: one for each step begun and one for each ended.
 * Reports can arrive out of order, so a viewer keeps the list with more.
 */
export function threadStartupStagesProgress(stages: readonly ThreadStartupStage[] | undefined): number {
  return stages?.reduce((total, stage) => total + (stage.endedAt === undefined ? 1 : 2), 0) ?? 0;
}

/** The later of two reported step lists from one start. */
export function newerThreadStartupStages(
  current: ThreadStartupStage[] | undefined,
  next: ThreadStartupStage[] | undefined,
): ThreadStartupStage[] | undefined {
  return threadStartupStagesProgress(next) > threadStartupStagesProgress(current) ? next : current;
}

/** Ends the running step, if any: the start finished, failed or was cancelled. */
export function settleThreadStartupStages(
  stages: readonly ThreadStartupStage[],
  at: number,
  outcome?: ThreadStartupStage["outcome"],
): ThreadStartupStage[] {
  return stages.map((stage) => stage.endedAt === undefined ? endStage(stage, at, outcome) : stage);
}

/**
 * The steps after one setup progress event. A setup run is its own step, timed
 * by the owner's command start. Output or a result without a `started` event
 * still begins the step, so a missed event cannot hide the run.
 */
export function applySetupProgressToStartupStages(
  stages: readonly ThreadStartupStage[],
  event: Pick<CodexEnvironmentSetupProgressEvent, "phase" | "at" | "startedAt" | "durationMs">,
): ThreadStartupStage[] {
  const startedAt = event.startedAt
    ?? (event.durationMs !== undefined ? event.at - event.durationMs : event.at);
  const begun = changeThreadStartupStage(stages, "setup", "begin", startedAt);
  if (event.phase === "completed") return changeThreadStartupStage(begun, "setup", "end", event.at);
  if (event.phase === "failed") return changeThreadStartupStage(begun, "setup", "fail", event.at);
  return begun;
}

function endStage(
  stage: ThreadStartupStage,
  at: number,
  outcome: ThreadStartupStage["outcome"] | undefined,
): ThreadStartupStage {
  return {
    ...stage,
    endedAt: Math.max(at, stage.startedAt),
    ...(outcome ? { outcome } : {}),
  };
}
