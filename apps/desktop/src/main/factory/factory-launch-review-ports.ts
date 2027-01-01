import type { StartReviewRequest, StartReviewResponse } from "@pwragent/shared/contracts/agent";
import type { AppServerSkillSummary, AppServerThreadReviewEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { FactoryLaunchInput, FactoryLaunchOwner } from "../factory-automatic-scheduler";
import type { FactoryLaunchSettlement } from "./factory-launch-spend";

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
    unlimitedCoding?: boolean;
  }): Promise<FactoryLaunchSettlement>;
  maxTurnUsd(input: FactoryLaunchInput, role: LaunchRole, model: string): number | undefined;
}

export interface LaunchAttempt {
  id: string;
  claimId: string;
  role: LaunchRole;
  model: string;
  reasoningEffort?: string;
  headOid: string;
  round: number;
  turnId: string;
  reviewThreadId?: string;
  provider?: FactoryLaunchInput["backend"];
  reviewBackend?: FactoryLaunchInput["backend"];
  reviewId?: string;
  maxUsd: number;
  unlimitedCoding?: boolean;
}

export interface LaunchReviewPorts extends FactoryLaunchSpend {
  evidenceDir: string;
  mergeBase?(input: FactoryLaunchInput): Promise<string>;
  equivalent?(input: FactoryLaunchInput, source: { headOid: string; baseOid: string }): Promise<boolean>;
  mark?(input: FactoryLaunchInput, emoji: "👀" | "🚀" | "🔭", turnId: string): Promise<void>;
  clear?(input: FactoryLaunchInput, emojis: ("👀" | "🚀" | "🔭")[]): Promise<void>;
  ux?(input: FactoryLaunchInput): Promise<import("@pwragent/shared/factory-workflow").FactoryLaunchUxEvidence | undefined>;
  /** Inspect the current worktree without fetching. Return the merge base of the two immutable commits. */
  inspect(input: FactoryLaunchInput): Promise<string>;
  verifySignedRange(input: FactoryLaunchInput, from: string, to: string, commits: string[]): Promise<void>;
  listSkills(input: FactoryLaunchInput): Promise<AppServerSkillSummary[]>;
  select?(input: FactoryLaunchInput, role: LaunchRole, authorize?: () => Promise<void>): Promise<import("../factory-selection").CodingDecision>;
  backendForModel?(model: string): Promise<FactoryLaunchInput["backend"]>;
  savedPrompt(input: FactoryLaunchInput): string;
  startTurn(input: FactoryLaunchInput, request: {
    id: string;
    prompt: string;
    factoryAccountId?: string;
    model: string;
    reasoningEffort?: string;
    repair?: ThreadReview;
  }): Promise<{ turnId: string }>;
  startReview(input: FactoryLaunchInput, request: StartReviewRequest): Promise<StartReviewResponse>;
  active?(input: FactoryLaunchInput, attempt: LaunchAttempt): boolean;
  /** Read the terminal overlay without importing a review or recording findings. */
  reviewEnded?(input: FactoryLaunchInput, attempt: LaunchAttempt): Promise<boolean>;
  recordFixedThrough?(review: ThreadReview, headOid: string): ThreadReview | undefined;
  readReview(input: FactoryLaunchInput, attempt: LaunchAttempt): Promise<{
    entry: AppServerThreadReviewEntry;
    review?: ThreadReview;
  } | undefined>;
  readTurn(input: FactoryLaunchInput, attempt: LaunchAttempt): Promise<{
    status?: string;
    text?: string;
  } | undefined>;
}
