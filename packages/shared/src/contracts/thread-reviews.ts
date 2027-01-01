import type { FederationRemoteTarget } from "./federation";
import type {
  AppServerBackendKind,
  AppServerReviewContext,
  AppServerReviewCouldNotRun,
  AppServerReviewFinding,
  AppServerReviewPullRequest,
} from "./normalized-app-server";
import { classifyDirectory } from "../directory-navigation";
import type { ThreadTodo, ThreadTodoProject } from "./thread-todos";

export const PWRAGENT_THREAD_REVIEW_OPERATION_NAMES = [
  "record_review", "list_reviews", "update_review_item", "update_review",
] as const;

/**
 * A review is a work-queue record, not a transcript copy: it keeps enough of
 * each finding to show the card and hand the work to an agent after the
 * transcript has scrolled away. These caps hold that copy to excerpts. See
 * "Tracked review findings" in docs/thread-history-persistence.md.
 */
export const THREAD_REVIEW_TEXT_LIMITS = { title: 300, summary: 1_000, body: 4_000 } as const;

export function reviewTextExcerpt(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

export type ThreadReviewStatus = "open" | "handled" | "dismissed";
/**
 * Where one finding stands. Each name says what was done: `addressed` (fixed,
 * with a note on what changed), `declined` (will not be fixed, with the
 * reason), or `deferred` (left for later, with the to-do card that tracks it).
 * See "Finding outcomes" in docs/thread-reviews.md.
 */
export type ThreadReviewItemStatus = "open" | "addressed" | "declined" | "deferred";
export const THREAD_REVIEW_ITEM_STATUSES: readonly ThreadReviewItemStatus[] = ["open", "addressed", "declined", "deferred"];
/**
 * Other names a finding update accepts. Records and peers written before
 * `declined` store `dismissed`. Claude Code's code review reports `fixed`,
 * `no_change_needed`, and `skipped` ("real but not applied"); it treats all
 * three as settled, so PwrAgent does too.
 */
export const THREAD_REVIEW_ITEM_STATUS_ALIASES: Readonly<Record<string, ThreadReviewItemStatus>> = {
  dismissed: "declined",
  fixed: "addressed",
  no_change_needed: "declined",
  skipped: "declined",
};
export type ThreadReviewIdentity = { backend: AppServerBackendKind; threadId: string; federationTarget?: FederationRemoteTarget };

export type ThreadReviewResolution = {
  note: string;
  /** A commit, PR comment, dismissal discussion, or other supporting URL. */
  url?: string;
  /** The to-do card a deferred finding waits on, as it was titled then. */
  todo?: { id: string; title: string };
  actor: "agent" | "user" | "system";
  at: number;
};

export type ThreadReviewItem = {
  id: string;
  title: string;
  body?: string;
  priority?: number;
  category?: AppServerReviewFinding["category"];
  codeLocation?: AppServerReviewFinding["code_location"];
  /** Original provider position when a partial import skipped damaged rows. */
  sourceIndex?: number;
  status: ThreadReviewItemStatus;
  createdAt: number;
  updatedAt: number;
  resolution?: ThreadReviewResolution;
};

export type ThreadReview = ThreadReviewIdentity & {
  id: string;
  /** Absent on records written before import provenance was tracked. */
  origin?: "automatic" | "explicit";
  /** Stable artifact id or external review URL/key; scoped to this thread. */
  sourceKey: string;
  sourceUrl?: string;
  title: string;
  summary?: string;
  context?: AppServerReviewContext;
  /**
   * Set when the reviewer could not review. Such a record has no findings,
   * stays open until run again or dismissed, and never covers a commit.
   */
  couldNotRun?: AppServerReviewCouldNotRun;
  status: ThreadReviewStatus;
  items: ThreadReviewItem[];
  createdAt: number;
  updatedAt: number;
  resolution?: ThreadReviewResolution;
  /**
   * The commit this review's findings were fixed through: the reviewed
   * checkout's HEAD, on the reviewed branch, when its findings were last
   * settled. Commits from `context.headCommit` up to it are review fixes, so
   * they do not make the pull request need another review. Owner-local.
   */
  fixedThroughCommit?: string;
  /**
   * The settlement `fixedThroughCommit` was read at: the review's
   * `resolution.at` then. Only a later settlement moves it, so editing a
   * settled finding never counts newer commits as fixes.
   */
  fixedThroughAt?: number;
};

/** A clean result settles itself. No findings were open while the checkout advanced. */
export function isAutomaticCleanReview(review: Pick<ThreadReview, "items"> & Partial<Pick<ThreadReview, "status" | "resolution">>): boolean {
  return review.status === "handled" && review.items.length === 0 && review.resolution?.actor === "system";
}

export type RecordThreadReviewInput = Pick<ThreadReview, "sourceKey" | "sourceUrl" | "title" | "summary" | "context" | "couldNotRun"> & {
  items: Array<Pick<ThreadReviewItem, "title" | "body" | "priority" | "category" | "codeLocation">>;
  /** Only a structured review with no findings is automatically handled. */
  clean?: boolean;
  createdAt?: number;
};

export type UpdateThreadReviewRequest = {
  federationTarget?: FederationRemoteTarget;
  id: string;
  itemId?: string;
  /** A finding also accepts a name in `THREAD_REVIEW_ITEM_STATUS_ALIASES`. */
  status: ThreadReviewStatus | ThreadReviewItemStatus;
  note?: string;
  url?: string;
  /** Required to defer a finding: the id of the to-do card that tracks it. */
  todoId?: string;
};

export type ListThreadReviewsRequest = Partial<ThreadReviewIdentity> & {
  status?: ThreadReviewStatus | "all";
};

/**
 * What a landed review's Auto-fix turn is doing, as its owner sees it.
 * A `queued` run carries `hold` while the owner holds the send for a reason
 * other than a running turn, such as a lower PR stack layer; without it, the
 * run waits for the current turn to end. `failed` carries the reason the
 * send could not start.
 */
export type ReviewAutoFixRun =
  | { phase: "queued"; at: number; hold?: string }
  | { phase: "running"; at: number }
  | { phase: "finished"; at: number }
  | { phase: "failed"; at: number; reason: string };

/** A thread's Auto-fix state, held in its owner's memory. */
export type ReviewAutoFixStatus = {
  /** Running reviews' turn ids that will auto-fix when they land. */
  armedTurnIds: string[];
  /** Each landed review's Auto-fix run, by review id. */
  runs: Record<string, ReviewAutoFixRun>;
  /**
   * The next instruction waiting on each review, by the running review's turn
   * id, then by its review id while it is fixed. Federation requires THREADS_CORE 25.
   */
  nextSteps?: Record<string, string>;
};

export type ReadReviewAutoFixRequest = ThreadReviewIdentity;

/** Turns Auto-fix off for one running review, and drops its next step. */
export type DisarmReviewAutoFixRequest = ThreadReviewIdentity & {
  turnId: string;
  /** Only an exact match authorizes discarding the step without recovery. */
  displayedStep?: string;
};

/** A finding status by its current name, or undefined when it names none. */
export function normalizeThreadReviewItemStatus(value: unknown): ThreadReviewItemStatus | undefined {
  if (typeof value !== "string") return undefined;
  if ((THREAD_REVIEW_ITEM_STATUSES as readonly string[]).includes(value)) return value as ThreadReviewItemStatus;
  return Object.hasOwn(THREAD_REVIEW_ITEM_STATUS_ALIASES, value) ? THREAD_REVIEW_ITEM_STATUS_ALIASES[value] : undefined;
}

/**
 * A review with each finding under its current status name. A record from an
 * older build, or from a peer that runs one, can still say `dismissed`.
 * Older owners also recorded checkout HEAD as a fix for clean results.
 * Ignore those markers on read without rewriting stored history.
 */
export function normalizeThreadReview<T extends Pick<ThreadReview, "items"> & Partial<ThreadReview>>(review: T): T {
  if ((review.fixedThroughCommit !== undefined || review.fixedThroughAt !== undefined)
    && isAutomaticCleanReview(review)) {
    const clean = { ...review };
    delete clean.fixedThroughCommit;
    delete clean.fixedThroughAt;
    return clean;
  }
  if (review.items.every((item) => (THREAD_REVIEW_ITEM_STATUSES as readonly string[]).includes(item.status))) return review;
  return {
    ...review,
    items: review.items.map((item) => {
      const status = normalizeThreadReviewItemStatus(item.status);
      return status && status !== item.status ? { ...item, status } : item;
    }),
  };
}

/** Every pull request a review covered: the list for several, else the one. */
export function reviewContextPullRequests(
  context: AppServerReviewContext | undefined,
): AppServerReviewPullRequest[] {
  if (context?.pullRequests?.length) return context.pullRequests;
  return context?.pullRequest ? [context.pullRequest] : [];
}

/**
 * What a review card is called. Stored titles are generic ("Code review"), so
 * the reviewed pull request or branch names it when the context recorded one;
 * deriving it here leaves existing records as they are.
 */
export function threadReviewDisplayTitle(review: Pick<ThreadReview, "title" | "context" | "couldNotRun">): string {
  if (review.couldNotRun) {
    const reviewed = threadReviewDisplayTitle({ title: "Code review", context: review.context });
    return reviewed === "Code review" ? "Review could not run" : `${reviewed} could not run`;
  }
  // An agent's own title for a recorded review says more than either.
  if (review.title !== "Code review") return review.title;
  const pullRequests = reviewContextPullRequests(review.context);
  if (pullRequests.length > 0) {
    return `Review of ${pullRequests.length > 1 ? "PRs" : "PR"} ${pullRequests.map((pr) => `#${pr.number}`).join(", ")}`;
  }
  const branch = review.context?.gitBranch;
  return branch ? `Review of ${branch}` : review.title;
}

/** Review cards share scope, counts, seen markers, and sorting with to-dos. */
export function threadReviewTodo(review: ThreadReview): ThreadTodo {
  const remaining = review.items.filter((item) => item.status === "open").length;
  const projectPath = review.context?.repositoryPath ?? review.context?.workspacePath;
  const detail = review.status !== "open"
    ? review.resolution?.note
    : review.couldNotRun
      ? review.couldNotRun.explanation
      : `${remaining} open ${remaining === 1 ? "finding" : "findings"}${review.summary ? ` · ${review.summary}` : ""}`;
  return {
    id: `review:${review.id}`,
    reviewId: review.id,
    backend: review.backend,
    threadId: review.threadId,
    kind: "review",
    status: review.status === "handled" ? "done" : review.status,
    title: threadReviewDisplayTitle(review),
    ...(detail !== undefined ? { detail } : {}),
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
    ...(review.status === "open" ? {} : { resolvedAt: review.updatedAt }),
    ...(projectPath ? { sourceProject: reviewProject(projectPath, review.context?.projectLabel) } : {}),
  };
}

/**
 * Keyed the way every other card's project is, so a review lands in the
 * Project lens of the thread it belongs to: canonical separators, a scratch
 * workspace under its `workspace:` root.
 */
function reviewProject(path: string, label: string | undefined): ThreadTodoProject {
  const descriptor = classifyDirectory({ id: path, label: label ?? path, path, kind: "local" });
  return {
    key: descriptor.key,
    path: descriptor.path ?? path,
    label: label ?? descriptor.label,
  };
}
