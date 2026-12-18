import type { StartReviewRequest, StartReviewResponse } from "@pwragent/shared/contracts/agent";
import type { AppServerSkillSummary, AppServerThreadReviewEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { FactoryLaunchInput, FactoryLaunchOwner } from "../factory-automatic-scheduler";

export type LaunchRole = "investigation" | "review" | "repair";
export type LaunchTerminal = Parameters<FactoryLaunchOwner["onTerminal"]>[0];

export interface FactoryLaunchSpend {
  reserveSpend(request: {
    kind: LaunchRole;
    projectKey: string;
    threadRef: string;
    claimId: string;
    maxUsd: number;
    planDigest: string;
  }): Promise<(actualUsd: number) => Promise<void>>;
  maxTurnUsd(input: FactoryLaunchInput, role: LaunchRole, model: string): number | undefined;
}

export interface LaunchAttempt {
  id: string;
  role: LaunchRole;
  model: string;
  headOid: string;
  round: number;
  turnId: string;
  reviewThreadId?: string;
  reviewBackend?: FactoryLaunchInput["backend"];
  reviewId?: string;
  maxUsd: number;
}

export interface LaunchReviewPorts extends FactoryLaunchSpend {
  evidenceDir: string;
  /** Inspect the current worktree without fetching. Return the merge base of the two immutable commits. */
  inspect(input: FactoryLaunchInput): Promise<string>;
  verifySignedRange(input: FactoryLaunchInput, from: string, to: string, commits: string[]): Promise<void>;
  listSkills(input: FactoryLaunchInput): Promise<AppServerSkillSummary[]>;
  backendForModel?(model: string): Promise<FactoryLaunchInput["backend"]>;
  savedPrompt(input: FactoryLaunchInput): string;
  startTurn(input: FactoryLaunchInput, request: {
    id: string;
    prompt: string;
    model: string;
    repair?: ThreadReview;
  }): Promise<{ turnId: string }>;
  startReview(input: FactoryLaunchInput, request: StartReviewRequest): Promise<StartReviewResponse>;
  readReview(input: FactoryLaunchInput, attempt: LaunchAttempt): Promise<{
    entry: AppServerThreadReviewEntry;
    review?: ThreadReview;
  } | undefined>;
  readTurn(input: FactoryLaunchInput, attempt: LaunchAttempt): Promise<{
    status?: string;
    text?: string;
  } | undefined>;
}
