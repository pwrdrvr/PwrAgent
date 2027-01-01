import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import {
  factoryBudgetHold, type FactoryBudgetHold, type FactoryBudgetHoldContext, type FactoryLocalHold,
} from "@pwragent/shared/factory-budget-hold";
import { resolveLandedPullRequest } from "@pwragent/shared/landed-pull-request";
import { currentFactoryBoardSource } from "../factory/factory-board-checks";

type PhoneBudgetHold = FactoryBudgetHold & {
  merged: boolean;
  /** The phone shows this as a retry. Absent when the end of the hold does not help. */
  retryAt?: number;
};

/**
 * Budget holds for the phone and voice, against this owner's live budget. They are
 * built from amounts and fixed words, never from a note's own text, which can
 * carry private output. A `merged` branch waits for nothing. One reader serves
 * one snapshot, so a project's cost is read once however many branches it holds.
 */
export function connectFactoryBudgetHolds(now: number) {
  const source = currentFactoryBoardSource();
  const projects = new Map<string, Pick<FactoryBudgetHoldContext, "budget" | "assignment">>();
  function project(key: string) {
    let context = projects.get(key);
    if (!context) {
      context = { budget: source?.budget?.(key), assignment: source?.config().workflowLibrary?.assignments[key] };
      projects.set(key, context);
    }
    return context;
  }
  return (hold: FactoryLocalHold | undefined, thread: NavigationThreadSummary, projectKey: string | undefined): PhoneBudgetHold | undefined => {
    // Most rows have no budget hold. Read the cost only for one that does.
    if (!factoryBudgetHold(hold, {}, now)) return undefined;
    const merged = Boolean(resolveLandedPullRequest({
      prs: thread.prs, gitWorkingState: thread.gitWorkingState, branch: thread.observedGitBranch ?? thread.gitBranch,
      repositoryKey: thread.primaryGitRepository,
    }));
    const current = factoryBudgetHold(hold, {
      ...(projectKey && !merged ? project(projectKey) : {}),
      threadRef: buildThreadUrl({ backend: thread.source, threadId: thread.id }),
      resumeAt: "in Factory on this computer",
      ...(merged ? { finished: "The pull request for this branch merged" } : {}),
    }, now);
    return current && { ...current, merged,
      ...(current.state === "no_effect" || current.state === "over_limit" ? {} : { retryAt: current.until }) };
  };
}
