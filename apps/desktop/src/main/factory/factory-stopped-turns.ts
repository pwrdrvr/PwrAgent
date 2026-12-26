import {
  isStoppedTurnStatus, type FactoryStoppedTurn, type FactoryWorkflowRun, type FactoryWorkflowStep,
} from "@pwragent/shared/factory-workflow";

/** One launch check. `operator` means that a person asks for this step now, or approved the Open PR in progress. */
export type FactoryLaunchSelection = {
  step: FactoryWorkflowStep; resume: boolean; reconcileOnly: boolean; gate: boolean; operator: boolean;
};

type LatestTurn = { working: boolean; latestTurnId?: string; latestStatus?: string };

/** Threads whose latest turn didn't complete. Rebuilt from turn events and each launch check, never saved.
 * After a restart the operator decides again. */
export function createFactoryStoppedTurns(limit = 512) {
  const turns = new Map<string, FactoryStoppedTurn & { accepted?: boolean }>();

  function observe(thread: string, turnId: string | undefined, status: string | undefined) {
    if (turns.get(thread)?.turnId === turnId && isStoppedTurnStatus(status)) return;
    turns.delete(thread);
    if (!turnId || !isStoppedTurnStatus(status)) return;
    turns.set(thread, { turnId, status });
    if (turns.size > limit) turns.delete(turns.keys().next().value!);
  }

  return {
    observe,
    /** The turn that Factory waits on, unless the operator accepted it. */
    waiting(thread: string): FactoryStoppedTurn | undefined {
      const turn = turns.get(thread);
      return turn?.accepted ? undefined : turn;
    },
    /** The operator saw this turn stop and wants Factory to continue. A later turn needs its own decision. */
    accept(thread: string, turnId: string) {
      const turn = turns.get(thread);
      if (turn?.turnId === turnId) turn.accepted = true;
    },
    /** Decide from the thread's latest turn whether the step may go on.
     * A failed implementing turn can close its own claim, never a different turn's claim or a
     * verification or publication attempt on the same branch. An earlier Factory turn still stops
     * new work after the branch, base or settings change. */
    decide(thread: string, run: FactoryWorkflowRun | undefined, selected: FactoryLaunchSelection, latest: LatestTurn | undefined) {
      if (!latest) return { ready: false };
      const { working, latestTurnId, latestStatus } = latest;
      const { step, resume, reconcileOnly, gate, operator } = selected;
      // History without a status can't overrule the turn's own event.
      if (latestStatus && !working) observe(thread, latestTurnId, latestStatus);
      const stopped = isStoppedTurnStatus(latestStatus);
      const observed = stopped ? turns.get(thread) : undefined;
      if (observed && operator && !resume && !gate) observed.accepted = true;
      const accepted = stopped && (operator || observed?.accepted);
      const claimedTurn = run?.running?.turnId;
      const ownTurn = resume && claimedTurn ? latestTurnId === claimedTurn
        : !accepted && (resume || run?.log?.some((entry) => entry.attempt?.role !== "review" && entry.attempt?.turnId === latestTurnId));
      const failed = stopped && latestTurnId && ownTurn && !reconcileOnly
        && (!resume || step.kind === "prompt" || step.kind === "review")
        ? { status: "blocked" as const, reason: `Factory turn ${latestTurnId} ${latestStatus}.` }
        : undefined;
      return { failed, ready: !working && Boolean(reconcileOnly || failed || latestStatus === "completed" || accepted) };
    },
  };
}
