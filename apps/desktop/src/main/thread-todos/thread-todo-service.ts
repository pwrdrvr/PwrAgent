import { correctionOffer, dreamingOffer } from "./dreaming-offer";
import { isDreamingBuilderKey } from "@pwragent/shared/automation-savings";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { DIRECTOR_TODO_OWNER_PREFIX, isDirectorTodoOwner, type DirectorTodoDestination } from "@pwragent/shared/contracts/thread-todos";
import { pinnedRepositoryChanged, threadTodoProjectIdentity, type ThreadTodoProjectCandidate } from "./thread-todo-projects";
import { randomUUID } from "node:crypto";
import type {
  AppServerBackendKind,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  RunThreadTodoActionRequest,
  ListThreadTodosRequest,
  ReviewThreadTodoCiDeploymentRequest,
  ThreadTodo,
  ThreadTodoAction,
  ThreadTodoCiApproval,
  ThreadTodoItem,
  ThreadTodoMergeMethod,
  ThreadTodoModelSettings,
  ThreadTodoMessageTarget,
  ThreadTodoPlacement,
  ThreadTodoMergeMethodPreferences,
  ThreadTodoProject,
  ThreadTodoResolution,
  ThreadTodoSeenExecutionMode,
  ThreadTodoStartedThread,
  ThreadTodoStatus,
  ThreadTodosChangedEvent,
  ThreadTodoWorkMode,
} from "@pwragent/shared/contracts/thread-todos";
import type { CodexSpeed } from "@pwragent/shared/codex-speed";
import type { ThreadTodoNativeAccessMode } from "@pwragent/shared/thread-todo-access";
import {
  resolveInitialThreadContinueAfter,
  type InitialThreadContinueAfter,
  type ResolvedInitialThreadContinueAfter,
} from "@pwragent/shared/contracts/thread-dependencies";
import { pullRequestMergeMethods } from "@pwragent/shared/pull-request-merge-offer";
import {
  DEFAULT_THREAD_TODO_MERGE_METHOD,
  THREAD_TODO_MAX_OPEN_PER_THREAD,
  THREAD_TODO_PLACEMENT_LOCK_MESSAGES,
  THREAD_TODO_SETUP_FAILURE_MAX_LENGTH,
  THREAD_TODO_RESOLUTION_RESULTS,
  mergeThreadTodoItems,
  resolveThreadTodoPlacement,
  settleMergeMethod,
  threadTodoActionProject,
  threadTodoCiDeploymentReviewRequest,
  threadTodoKindForAction,
  threadTodoBlockingItems,
  threadTodoItemNoun,
  threadTodoStartActionForRun,
  threadTodoStartAccessChanged,
  threadTodoStartSummary,
  threadTodoSteps,
} from "@pwragent/shared/contracts/thread-todos";
import { PR_OFFER_RETIRE_RESULTS } from "../pr-status/pr-review-readiness";
import {
  OpenPullRequestCardIndex,
  extractPullRequestCardIdentity,
  terminalPullRequestDismissResult,
  terminalPullRequestRefusalMessage,
  type TerminalPullRequestCardMatch,
  type TerminalPullRequestLifecycle,
  type TerminalPullRequestLookup,
  type TerminalPullRequestObservation,
} from "./terminal-pr-merge-todos";
import type { ThreadTodoStorage } from "@pwragent/owner-core/thread-todo-storage";
import {
  THREAD_TODO_PLAN_DETAIL,
  THREAD_TODO_PLAN_KEY,
  threadTodoPlanTitle,
  type ThreadTodoPlan,
} from "./thread-todo-plan.js";

function correctionReview(todo: ThreadTodo) {
  return !todo.action && /^correction-[a-f0-9]{64}$/.test(todo.key ?? "");
}

type StartThreadAction = Extract<ThreadTodoAction, { type: "start_thread" }>;
export type AddThreadTodoAction =
  | Exclude<ThreadTodoAction, StartThreadAction>
  | (Omit<StartThreadAction, "continueAfter"> & {
      continueAfter?: InitialThreadContinueAfter | ResolvedInitialThreadContinueAfter;
    });

/**
 * The two actions that run in the main process. `start_review` is not here:
 * it opens the composer's own `/review` flow in the renderer, so the operator
 * still picks the target and reviewer. A queued review carries the card to
 * the scheduler, which resolves it once the review starts.
 */
export type ThreadTodoActionRunners = {
  sendMessage?: (params: {
    sourceBackend: AppServerBackendKind;
    sourceThreadId: string;
    target: ThreadTodoMessageTarget;
    prompt: string;
    todo: ThreadTodoDispatchCard;
  }) => Promise<{ summary: string }>;
  mergePullRequest: (params: {
    sourceBackend: AppServerBackendKind;
    sourceThreadId: string;
    cwd?: string;
    pullRequest: string;
    method: ThreadTodoMergeMethod;
    expectedHeadSha?: string;
    commitTitle?: string;
    commitMessage?: string;
  }) => Promise<{ summary: string }>;
  /**
   * Marks a held `marked_done` prerequisite of the card's own thread's wait
   * done, as the operator. The wait's owner refuses one no longer open.
   */
  markDependencyDone?: (params: {
    sourceBackend: AppServerBackendKind;
    sourceThreadId: string;
    dependencyId: string;
    conditionIndex: number;
  }) => Promise<{ summary: string }>;
  /** Saves a proposed hands-off rule to the raising thread's project. */
  addForgeHandsOffRule?: (params: {
    sourceBackend: AppServerBackendKind;
    sourceThreadId: string;
    repository: string;
    label?: string;
  }) => Promise<{ summary: string }>;
  /**
   * `crossProject` is true when the card is for a project other than the
   * raising thread's. `placement` is settled by then: a sub-thread is filed
   * under the source thread, and a cross-project start is always top-level.
   */
  startThread: (params: {
    phoneStart?: import("../federation/connect-start-admission").PhoneStart;
    /** After model, access and environment checks, immediately before dispatch. */
    claimBuilder?: (directory?: ThreadTodoProjectCandidate) => void;
    sourceBackend: AppServerBackendKind;
    sourceThreadId: string;
    cwd?: string;
    project?: ThreadTodoProject;
    crossProject: boolean;
    /** Absent is a sub-thread, unless the start is for another project. */
    placement?: ThreadTodoPlacement;
    action: StartThreadAction;
    todo: ThreadTodoDispatchCard;
    modelSettings?: ThreadTodoModelSettings;
    /** The card's plain steps, raised as the new thread's own card. */
    plan?: ThreadTodoPlan;
  } & ThreadTodoStartChoices) => Promise<ThreadTodoStartedThread & {
    dispatchSettings?: { settings: ThreadTodoModelSettings; source: ThreadTodoModelSettings };
    notice?: string;
  }>;
  /** The same, on a federation peer, in that peer's copy of `project`. */
  startThreadOnInstance?: (params: {
    phoneStart?: import("../federation/connect-start-admission").PhoneStart;
    remoteSource?: boolean;
    sourceExecutionMode?: ThreadExecutionMode;
    instanceId: string;
    sourceBackend: AppServerBackendKind;
    sourceThreadId: string;
    project?: ThreadTodoProject;
    crossProject: boolean;
    action: StartThreadAction;
    todo: ThreadTodoDispatchCard;
    /** Checked against the peer's catalog; absent uses the peer's defaults. */
    modelSettings?: ThreadTodoModelSettings;
    /**
     * A pinned card's remembered dispatch, which it shows when it names no
     * provider. Used without `modelSettings`, as far as the peer offers it.
     */
    rememberedSettings?: ThreadTodoModelSettings;
    /** Raised on the peer when it answers `threadTodos.raisePlan`. */
    plan?: ThreadTodoPlan;
  } & ThreadTodoStartChoices) => Promise<ThreadTodoInstanceStartedThread>;
};

export type ThreadTodoInstanceStartedThread = ThreadTodoStartedThread & {
  /** Added to the card's result, as when the peer could not honor its Where. */
  notice?: string;
};

/**
 * The card whose action sent a prompt, recorded on the message's origin. The
 * card is resolved by then, so this is display text, never a link.
 */
export type ThreadTodoDispatchCard = { id: string; title?: string };

/** What the operator chose on a handoff card besides its model. */
export type ThreadTodoStartChoices = {
  /** Replaces the card's own Where. */
  workMode?: ThreadTodoWorkMode;
  /** An environment id, or `none`. Absent keeps the default. */
  environment?: string;
  speed?: CodexSpeed;
  cyberAccessProgram?: RunThreadTodoActionRequest["cyberAccessProgram"];
};

export type AddThreadTodoInput = {
  title: string;
  detail?: string;
  /**
   * Step texts, already checked against the limits. Re-adding a key merges
   * them into the open card's steps (see mergeThreadTodoItems); leaving them
   * out keeps the card's steps as they are.
   */
  items?: string[];
  /**
   * What the operator must do before the action can run, merged like
   * `items`. Only these hold a start_thread card's Start back.
   */
  prerequisites?: string[];
  key?: string;
  action?: AddThreadTodoAction;
  /** The project name or path the thread named, resolved by the runtime. */
  project?: string;
  /** The exact instance for a machine-specific start proposal. */
  instanceId?: string;
};

/**
 * Changes to one field of a card's action. Absent leaves the field alone;
 * null clears an optional one back to its default.
 */
export type ThreadTodoActionPatch = {
  prompt?: string;
  title?: string | null;
  backend?: AppServerBackendKind | null;
  model?: string | null;
  reasoningEffort?: string | null;
  executionMode?: ThreadExecutionMode | null;
  workMode?: ThreadTodoWorkMode | null;
  placement?: ThreadTodoPlacement | null;
  continueAfter?: InitialThreadContinueAfter | ResolvedInitialThreadContinueAfter | null;
  pullRequest?: string;
};

export type UpdateThreadTodoInput = {
  title?: string;
  detail?: string | null;
  /** The card's steps restated, merged as add_todo merges them; [] clears. */
  items?: string[];
  /** The card's prerequisites restated, merged the same way; [] clears. */
  prerequisites?: string[];
  /** Step ids to tick, and to untick. */
  check?: string[];
  uncheck?: string[];
  /** A project name or path, resolved by the runtime; null for the thread's own. */
  project?: string | null;
  action?: ThreadTodoActionPatch;
};

/** The result of a Waiting on you card PwrAgent took down itself; the operator's Dismiss records none. */
const HOLD_CARD_WITHDRAWN = "No longer waiting on you.";

const START_THREAD_PATCH_FIELDS = [
  "prompt",
  "title",
  "backend",
  "model",
  "reasoningEffort",
  "executionMode",
  "workMode",
  "placement",
  "continueAfter",
] as const;

export class ThreadTodoError extends Error {
  constructor(
    readonly code:
      | "not_found"
      | "invalid_arguments"
      | "limit_reached"
      | "conflict"
      | "open_items",
    message: string,
  ) {
    super(message);
  }
}

/**
 * Approves the deployment gate the operator reviewed, on this owner's forge
 * sign-in. It re-reads GitHub and refuses unless the gate still matches;
 * see `approveGithubCiDeployment`.
 */
export type ThreadTodoCiDeploymentReviewer = (
  reviewed: ReviewThreadTodoCiDeploymentRequest,
) => Promise<{ environments: string[] }>;

export type ThreadTodoServiceOptions = {
  store: ThreadTodoStorage;
  readCiApprovals?: (todo: ThreadTodo, dependencyId: string) => ThreadTodoCiApproval[];
  runners?: ThreadTodoActionRunners;
  onChanged?: (event: ThreadTodosChangedEvent) => void;
  /** `[git] default_merge_method`, read when it is needed. */
  defaultMergeMethod?: () => ThreadTodoMergeMethod;
  now?: () => number;
  newId?: () => string;
};

export function isThreadTodoDraft(todo: ThreadTodo): boolean {
  return !todo.dependencyId && !todo.ownerKind && !todo.reviewId && !todo.ciApprovals?.length
    && (!todo.action || (todo.action.type === "start_thread"
      && !todo.action.continueAfter && !todo.action.directorDestination));
}

function startPlan(todo: ThreadTodo, action: StartThreadAction): ThreadTodoPlan | undefined {
  // Prerequisites belong to the operator. Only plain steps go to the new thread.
  const items = threadTodoSteps(todo).map((item) => item.text);
  return items.length ? { title: action.title ?? todo.title, items } : undefined;
}

// The card limits UTF-16 length and a PWFv3 todo.action label also
// limits UTF-8 bytes. Buffer.write stops at a complete code point.
function setupFailureLabel(message?: string): string | undefined {
  const text = message?.trim();
  if (!text) return undefined;
  const label = Buffer.alloc(1024);
  const length = label.write(text);
  return label.toString("utf8", 0, length).slice(0, THREAD_TODO_SETUP_FAILURE_MAX_LENGTH).replace(/[\uD800-\uDBFF]$/, "");
}

function startResult(started: ThreadTodoInstanceStartedThread) {
  const { backend, threadId, instanceId, instanceLabel } = started;
  const setupFailure = setupFailureLabel(started.setupFailure);
  const result = [
    threadTodoStartSummary({ instanceLabel, setupFailure }),
    ...(started.notice ? [started.notice] : []),
  ].join(". ");
  return {
    result,
    startedThread: {
      backend, threadId,
      ...(instanceId ? { instanceId } : {}),
      ...(instanceLabel ? { instanceLabel } : {}),
      ...(setupFailure ? { setupFailure } : {}),
    },
  };
}

export type ViewerStartRequest =
  | (RunThreadTodoActionRequest & { phase: "claim" })
  | { id: string; phase: "complete"; token: string; started?: ThreadTodoInstanceStartedThread; error?: string };

export class ThreadTodoService {
  private readonly viewerStarts = new Map<string, { token: string; instanceId: string; updatedAt: number; expiry: NodeJS.Timeout }>();
  private readonly store: ThreadTodoStorage;
  private readonly readCiApprovals: ThreadTodoServiceOptions["readCiApprovals"];
  private ciDeploymentReviewer: ThreadTodoCiDeploymentReviewer | undefined;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly running = new Set<string>();
  private prCardIndexLoaded = false;
  private readonly openPrCards = new OpenPullRequestCardIndex();
  private terminalPullRequestLookup: TerminalPullRequestLookup | undefined;
  private runners: ThreadTodoActionRunners | undefined;
  private readonly defaultMergeMethod: () => ThreadTodoMergeMethod;
  private onChanged: ((event: ThreadTodosChangedEvent) => void) | undefined;
  private readonly changeListeners = new Set<(event: ThreadTodosChangedEvent) => void>();

  constructor(options: ThreadTodoServiceOptions) {
    this.store = options.store;
    this.readCiApprovals = options.readCiApprovals;
    this.runners = options.runners;
    this.onChanged = options.onChanged;
    this.defaultMergeMethod = options.defaultMergeMethod
      ?? (() => DEFAULT_THREAD_TODO_MERGE_METHOD);
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
  }

  private readDispatchSettings: ((thread: { backend: AppServerBackendKind; threadId: string }) => Promise<
    Pick<NonNullable<ThreadTodo["dispatchDefaults"]>, "thread" | "threadSpeed" | "threadExecutionMode">
  >) | undefined;

  setDispatchSettingsReader(reader: NonNullable<ThreadTodoService["readDispatchSettings"]>): void {
    this.readDispatchSettings = reader;
  }

  /** Read once per owner, with the cards, so a remembered pick never flashes. */
  async withDispatchDefaults(todos: ThreadTodo[]): Promise<ThreadTodo[]> {
    const defaults = new Map<string, Promise<NonNullable<ThreadTodo["dispatchDefaults"]>>>();
    return Promise.all(todos.map(async (todo) => {
      if (todo.action?.type === "start_thread" && isDirectorTodoOwner(todo.threadId)) {
        return { ...todo, dispatchDefaults: { thread: { backend: todo.backend }, threadExecutionMode: "default" as const } };
      }
      if (!threadTodoStartActionForRun(todo.action, { startNewThread: true }) || !this.readDispatchSettings) return todo;
      const key = JSON.stringify([todo.backend, todo.threadId]);
      let pending = defaults.get(key);
      if (!pending) {
        pending = this.readDispatchSettings(todo).then((defaults) => {
          const lastDispatch = this.store.getThreadModelSettings(todo.backend, todo.threadId);
          return {
            ...defaults,
            ...(lastDispatch ? { lastDispatch } : {}),
          };
        });
        defaults.set(key, pending);
      }
      return { ...todo, dispatchDefaults: await pending };
    }));
  }

  /** Installed by the owner with its forge client; absent, the cards offer Review on GitHub alone. */
  setCiDeploymentReviewer(reviewer: ThreadTodoCiDeploymentReviewer | undefined): void {
    this.ciDeploymentReviewer = reviewer;
  }

  /**
   * Installed by the owner's PR status service so merge cards cannot be
   * created, reopened, or left errored for a pull request already known to be
   * merged or closed.
   */
  setTerminalPullRequestLookup(lookup: TerminalPullRequestLookup | undefined): void {
    this.terminalPullRequestLookup = lookup;
  }

  hasOpenPullRequestCards(): boolean {
    return this.ensureOpenPrCardIndex().size > 0;
  }

  /**
   * Dismisses every open merge card and `pr-offer:*` card matching any
   * terminal (`merged` or `closed`) pull request observation in one SQLite
   * transaction. Runs in `O(observations)` memory lookups with zero SQLite
   * reads or writes when no open merge/offer card matches.
   */
  dismissForTerminalPullRequests(
    observations: readonly TerminalPullRequestObservation[],
    options: {
      threadHasPullRequest?: (
        thread: { backend: AppServerBackendKind; threadId: string },
        observation: TerminalPullRequestObservation,
      ) => boolean;
    } = {},
  ): ThreadTodo[] {
    if (observations.length === 0) return [];
    const index = this.ensureOpenPrCardIndex();
    if (index.size === 0) return [];
    const matches = index.findMatches(observations, {
      skipIds: this.running,
      ...(options.threadHasPullRequest ? { threadHasPullRequest: options.threadHasPullRequest } : {}),
    });
    return this.dismissMatchedTerminalPullRequestCards(matches);
  }

  /**
   * Reconciles currently open merge and `pr-offer:*` cards against the
   * installed terminal-PR lookup in `O(openMergeCards)` time and at most one
   * SQLite commit. Used after bulk cache hydration, overlay seeding, and
   * repository-rename alias discovery to avoid scanning thousands of PRs.
   */
  reconcileOpenPullRequestCardsWithTerminalLookup(): ThreadTodo[] {
    const lookup = this.terminalPullRequestLookup;
    if (!lookup) return [];
    const index = this.ensureOpenPrCardIndex();
    if (index.size === 0) return [];
    const matches = new Map<string, TerminalPullRequestCardMatch>();
    for (const entry of index.values()) {
      if (this.running.has(entry.id)) continue;
      const lifecycleState = lookup(entry);
      if (lifecycleState) {
        matches.set(entry.id, { lifecycleState, isPrOffer: entry.isPrOffer });
      }
    }
    return this.dismissMatchedTerminalPullRequestCards(matches);
  }

  private ensureOpenPrCardIndex(): OpenPullRequestCardIndex {
    if (!this.prCardIndexLoaded) {
      this.openPrCards.clear();
      for (const todo of this.store.listOpenPullRequestCards()) {
        this.openPrCards.sync(todo);
      }
      this.prCardIndexLoaded = true;
    }
    return this.openPrCards;
  }

  private syncOpenPrCard(todo: ThreadTodo): void {
    if (!this.prCardIndexLoaded) return;
    this.openPrCards.sync(todo);
  }

  private lookupTerminalForTodo(
    todo: Pick<ThreadTodo, "backend" | "threadId" | "action" | "dependencyId" | "sourceProject" | "targetProject">,
  ): TerminalPullRequestLifecycle | undefined {
    const lookup = this.terminalPullRequestLookup;
    if (!lookup) return undefined;
    const identity = extractPullRequestCardIdentity(todo);
    return identity ? lookup(identity) : undefined;
  }

  private dismissMatchedTerminalPullRequestCards(
    matches: ReadonlyMap<string, TerminalPullRequestCardMatch>,
  ): ThreadTodo[] {
    if (matches.size === 0) return [];
    const now = this.now();
    const dismissed = this.store.transaction(() => {
      const updated: ThreadTodo[] = [];
      for (const [id, match] of matches) {
        if (this.running.has(id)) continue;
        const current = this.store.get(id);
        if (!current || current.status !== "open") {
          this.openPrCards.remove(id);
          continue;
        }
        updated.push(this.store.setStatus({
          id,
          status: "dismissed",
          now,
          result: { result: terminalPullRequestDismissResult(match.lifecycleState, match.isPrOffer) },
        }));
      }
      return updated;
    });
    if (dismissed.length === 0) return [];
    const notifiedThreads = new Set<string>();
    for (const todo of dismissed) {
      this.syncOpenPrCard(todo);
      const threadKey = JSON.stringify([todo.backend, todo.threadId]);
      if (notifiedThreads.has(threadKey)) continue;
      notifiedThreads.add(threadKey);
      this.emit(todo);
    }
    return dismissed;
  }

  private dismissForKnownTerminalPullRequest(
    todo: ThreadTodo,
    lifecycleState: TerminalPullRequestLifecycle,
  ): ThreadTodo {
    const isPrOffer = extractPullRequestCardIdentity(todo)?.isPrOffer === true;
    const dismissed = this.store.setStatus({
      id: todo.id,
      status: "dismissed",
      now: this.now(),
      result: { result: terminalPullRequestDismissResult(lifecycleState, isPrOffer) },
    });
    this.syncOpenPrCard(dismissed);
    this.emit(dismissed);
    return dismissed;
  }

  setRunners(runners: ThreadTodoActionRunners | undefined): void {
    this.runners = runners;
  }

  setOnChanged(
    listener: ((event: ThreadTodosChangedEvent) => void) | undefined,
  ): void {
    this.onChanged = listener;
  }

  addOnChangedListener(
    listener: (event: ThreadTodosChangedEvent) => void,
  ): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /**
   * Raise a card for the calling thread. An open card with the same key is
   * updated in place, so a thread that reports "ready for review" after every
   * turn keeps one card instead of stacking them.
   */
  add(params: {
    draftsOnly?: boolean;
    backend: AppServerBackendKind;
    threadId: string;
    cwd?: string;
    sourceProject?: ThreadTodoProject;
    targetProject?: ThreadTodoProject;
    input: AddThreadTodoInput;
    /** Refuses to replace an open card the caller did not name. Asked under the write lock. */
    mayReplace?: (open: ThreadTodo) => boolean;
  }): { todo: ThreadTodo; created: boolean } {
    const { backend, threadId, input, sourceProject } = params;
    const review = correctionOffer.getStore();
    if (review && (review.key !== input.key || review.actor.backend !== backend || review.actor.threadId !== threadId
      || input.action || input.items?.length || input.prerequisites?.length)) {
      throw new ThreadTodoError("conflict", "Dreaming corrections are for review only.");
    }
    const offer = isDreamingBuilderKey(input.key) ? dreamingOffer.getStore() : undefined;
    if (isDreamingBuilderKey(input.key) && (!offer || offer.actor.backend !== backend
      || offer.actor.threadId !== threadId || offer.card.key !== input.key || !this.store.registerBuilder)) {
      throw new ThreadTodoError("invalid_arguments", "This key is reserved for Dreaming proposals.");
    }
    const action: ThreadTodoAction | undefined =
      input.action?.type === "start_thread" && input.action.continueAfter
        ? {
            ...input.action,
            continueAfter: resolveInitialThreadContinueAfter(input.action.continueAfter, { backend, threadId }),
          }
        : input.action as ThreadTodoAction | undefined;
    const kind = threadTodoKindForAction(action);
    // Naming the thread's own project is not a target: there is nothing
    // to point at that the source does not already say.
    const targetProject = params.targetProject
      && params.targetProject.key !== sourceProject?.key
      ? params.targetProject
      : undefined;
    assertPlacementFitsProject(action?.type === "start_thread" ? action.placement : undefined, targetProject);
    const now = this.now();
    // Read and write in one transaction: a re-raise merges into the steps
    // the operator may be ticking from another window at the same moment.
    const result = this.store.transaction((): { todo: ThreadTodo; created: boolean } => {
      if (action?.type === "merge_pull_request") {
        const terminal = this.lookupTerminalForTodo({
          backend,
          threadId,
          action,
          sourceProject,
          targetProject,
        });
        if (terminal) {
          throw new ThreadTodoError("conflict", terminalPullRequestRefusalMessage(terminal));
        }
      }
      const existing = input.key
        ? this.store.findOpenByKey({ backend, threadId, key: input.key })
        : undefined;
      if (existing) {
        if (offer || review || correctionReview(existing)) throw new ThreadTodoError("conflict", "Dreaming has already offered this proposal.");
        const prior = existing.action?.type === "start_thread" ? existing.action.directorDestination : undefined;
        const next = action?.type === "start_thread" ? action.directorDestination : undefined;
        if ((prior || next) && (prior?.instanceId !== next?.instanceId || prior?.isLocal !== next?.isLocal
          || existing.targetProject?.key !== targetProject?.key
          || (existing.targetProject && targetProject && pinnedRepositoryChanged(existing.targetProject, targetProject)))) {
          throw new ThreadTodoError("conflict", "Use a new card key for a different machine or project.");
        }
        if (params.draftsOnly && !isThreadTodoDraft(existing)) {
          throw new ThreadTodoError("conflict", "Choose a different card key.");
        }
        if (params.mayReplace && !params.mayReplace(existing)) {
          throw new ThreadTodoError("conflict", "This to-do changed. Refresh and try again.");
        }
        if (this.running.has(existing.id)) throw new ThreadTodoError("conflict", "This to-do is already running.");
        const todo = this.store.replaceContent({
          id: existing.id,
          kind,
          title: input.title,
          detail: input.detail,
          items: input.items === undefined && input.prerequisites === undefined
            ? existing.items
            : mergeThreadTodoItems(
                existing.items,
                input.items,
                this.newId,
                input.prerequisites,
              ),
          action,
          cwd: params.cwd,
          sourceProject,
          targetProject,
          now,
        });
        return { todo, created: false };
      }
      if (this.store.countOpen({ backend, threadId }) >= THREAD_TODO_MAX_OPEN_PER_THREAD) {
        throw new ThreadTodoError(
          "limit_reached",
          `This thread already has ${THREAD_TODO_MAX_OPEN_PER_THREAD} open to-dos. Resolve some with resolve_todo, or reuse a key to update one.`,
        );
      }
      const id = this.newId();
      review?.claim?.(id);
      const todo = this.store.insert({
        id,
        backend,
        threadId,
        key: input.key,
        dreamingReview: review?.delivery,
        kind,
        title: input.title,
        detail: input.detail,
        items: mergeThreadTodoItems(
          undefined,
          input.items ?? [],
          this.newId,
          input.prerequisites ?? [],
        ),
        action,
        cwd: params.cwd,
        sourceProject,
        targetProject,
        now,
      });
      if (offer) this.store.registerBuilder!(offer.actor, offer.card, offer.evidence);
      return { todo, created: true };
    });
    this.syncOpenPrCard(result.todo);
    this.emit(result.todo, params.draftsOnly);
    return result;
  }

  addDirectorAccessProposal(params: {
    project: ThreadTodoProject;
    destination: DirectorTodoDestination;
    input: AddThreadTodoInput;
    action: StartThreadAction;
  }): { todo: ThreadTodo; created: boolean } {
    const { project, destination, input, action } = params;
    return this.add({
      backend: "codex",
      threadId: DIRECTOR_TODO_OWNER_PREFIX + JSON.stringify([destination.instanceId, project.key]),
      targetProject: project,
      // A new call may propose another task. It cannot replace a card an
      // operator may already be reviewing or have adjusted.
      input: { ...input, key: undefined, action: { ...action, directorDestination: destination, placement: "top_level" } },
    });
  }

  /** One durable reminder per Factory event, including after dismissal or a process restart. */
  raiseFactoryNotice(params: {
    owner?: { backend: AppServerBackendKind; threadId: string };
    sourceProject: ThreadTodoProject;
    key: string;
    title: string;
    detail: string;
  }): void {
    const { sourceProject, key, title, detail, owner } = params;
    // Project reminders share the existing table and feed. Their grouping key
    // is the project key and never identifies a harness thread.
    const scope = owner ?? { backend: "codex" as const, threadId: sourceProject.key };
    const dependencyId = `factory-notice:${key}`;
    const result = this.store.transaction(() => this.raiseForDependency({
      ...scope, sourceProject, cwd: sourceProject.path, key, title, detail, dependencyId,
    }));
    if (result.created) this.publish(result.todo);
  }

  /**
   * Withdraws open `factory-notice:*` cards created for over-broad Autopilot
   * runs or untracked projects. Never touches user-authored, agent-authored,
   * PR review/merge offer, or thread-owned cards outside the named `runIds`.
   */
  withdrawFactoryNotices(params: {
    projectKey?: string;
    runIds?: readonly string[];
    result: string;
  }): ThreadTodo[] {
    const runIdSet = new Set((params.runIds ?? []).filter((id) => id.length > 0));
    const projectKey = params.projectKey;
    if (runIdSet.size === 0 && !projectKey) return [];
    const open = this.store.list({ status: "open" });
    const matching = open.filter((todo) => {
      const dep = todo.dependencyId;
      if (!dep || !dep.startsWith("factory-notice:")) return false;
      for (const runId of runIdSet) {
        if (dep === `factory-notice:factory-merged-${runId}` || dep.startsWith(`factory-notice:factory-revert-${runId}-`)) {
          return true;
        }
      }
      if (projectKey && todo.sourceProject?.key === projectKey && todo.threadId === projectKey) {
        return true;
      }
      return false;
    });
    if (matching.length === 0) return [];
    const now = this.now();
    const withdrawn = this.store.transaction(() => {
      const updated: ThreadTodo[] = [];
      for (const todo of matching) {
        const next = this.store.setStatus({
          id: todo.id,
          status: "dismissed",
          now,
          result: { result: params.result },
        });
        if (next) updated.push(next);
      }
      return updated;
    });
    for (const todo of withdrawn) this.publish(todo);
    return withdrawn;
  }

  /**
   * The card a thread dependency raises for the operator. Synchronous so it
   * can share the dependency's claim transaction, and silent until
   * `publish`, after that transaction commits.
   *
   * A dependency raises one card for its lifetime: an existing card is
   * returned as it stands, even when the operator already resolved it. The
   * open-card cap does not apply. It guards against a looping turn calling
   * add_todo; a dependency fires once, after a prerequisite event, and a
   * thread holds at most 32 active registrations.
   */
  raiseForDependency(params: {
    backend: AppServerBackendKind;
    threadId: string;
    dependencyId: string;
    key: string;
    title: string;
    detail?: string;
    /**
     * A dependency offers Start thread; a finished wait offers to send its
     * steps; a prerequisite held on the operator offers to mark it done.
     */
    action?: StartThreadAction | Extract<ThreadTodoAction, { type: "send_message" | "mark_dependency_done" }>;
    items?: ThreadTodoItem[];
    cwd?: string;
    sourceProject?: ThreadTodoProject;
  }): { todo: ThreadTodo; created: boolean } {
    const existing = this.store.findByDependency(params.dependencyId);
    if (existing) return { todo: existing, created: false };
    // A card the thread raised itself with this key would block the insert.
    const keyed = this.store.findOpenByKey(params);
    const todo = this.store.insert({
      id: this.newId(),
      backend: params.backend,
      threadId: params.threadId,
      ...(keyed ? {} : { key: params.key }),
      kind: threadTodoKindForAction(params.action),
      title: params.title,
      detail: params.detail,
      action: params.action,
      ...(params.items?.length ? { items: params.items } : {}),
      cwd: params.cwd,
      sourceProject: params.sourceProject,
      dependencyId: params.dependencyId,
      now: this.now(),
    });
    return { todo, created: true };
  }

  /**
   * Makes one wait's "Waiting on you" cards current. Each desired card names
   * one hold in its `dependencyId`, so it is raised unless a card for that
   * exact hold exists, even one the operator dismissed. One withdrawn here is
   * opened again: the thread that showed the request no longer can. Every other open card
   * under `dependencyPrefix` on the thread is withdrawn, except one whose
   * action is running, which finishes on its own. One commit when anything
   * changes; nothing is written when the cards are already current.
   */
  syncDependencyHoldCards(params: {
    backend: AppServerBackendKind;
    threadId: string;
    dependencyPrefix: string;
    desired: readonly {
      dependencyId: string;
      key: string;
      title: string;
      detail: string;
      action: Extract<ThreadTodoAction, { type: "mark_dependency_done" }>;
      cwd?: string;
      sourceProject?: ThreadTodoProject;
    }[];
  }): void {
    const wanted = new Set(params.desired.map((card) => card.dependencyId));
    const stale = this.store.list({ status: "open", backend: params.backend, threadId: params.threadId })
      .filter((todo) => todo.dependencyId?.startsWith(params.dependencyPrefix) && !wanted.has(todo.dependencyId)
        && !this.running.has(todo.id));
    const missing: typeof params.desired[number][] = [];
    const withdrawn: ThreadTodo[] = [];
    for (const card of params.desired) {
      const existing = this.store.findByDependency(card.dependencyId);
      if (!existing) missing.push(card);
      else if (existing.status === "dismissed" && existing.result === HOLD_CARD_WITHDRAWN) withdrawn.push(existing);
    }
    if (stale.length === 0 && missing.length === 0 && withdrawn.length === 0) return;
    const now = this.now();
    const changed = this.store.transaction(() => [
      ...stale.flatMap((todo) => {
        const next = this.store.setStatus({ id: todo.id, status: "dismissed", now, result: { result: HOLD_CARD_WITHDRAWN } });
        return next ? [next] : [];
      }),
      ...withdrawn.map((todo) => this.store.setStatus({ id: todo.id, status: "open", now })),
      ...missing.map((card) => this.raiseForDependency({
        backend: params.backend, threadId: params.threadId, dependencyId: card.dependencyId, key: card.key,
        title: card.title, detail: card.detail, action: card.action,
        ...card.cwd ? { cwd: card.cwd } : {}, ...card.sourceProject ? { sourceProject: card.sourceProject } : {},
      }).todo),
    ]);
    for (const todo of changed) this.publish(todo);
  }

  /**
   * The checklist a thread started from a card works through: that card's
   * plain steps, as the new thread's own card keyed `plan`. One commit. The
   * card is a reminder, so the thread ticks its steps with update_todo and
   * can restate or resolve it; a repeat for the same thread merges into the
   * open card instead of adding one.
   */
  raisePlan(params: {
    backend: AppServerBackendKind;
    threadId: string;
    cwd?: string;
    sourceProject?: ThreadTodoProject;
    plan: ThreadTodoPlan;
    mayReplace?: (open: ThreadTodo) => boolean;
  }): ThreadTodo {
    return this.add({
      ...(params.mayReplace ? { mayReplace: params.mayReplace } : {}),
      backend: params.backend,
      threadId: params.threadId,
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(params.sourceProject ? { sourceProject: params.sourceProject } : {}),
      input: {
        title: threadTodoPlanTitle(params.plan.title),
        detail: THREAD_TODO_PLAN_DETAIL,
        key: THREAD_TODO_PLAN_KEY,
        items: params.plan.items,
      },
    }).todo;
  }

  /** The card automation raised for this dependency, including withdrawn cards. */
  findByDependency(dependencyId: string): ThreadTodo | undefined {
    return this.store.findByDependency(dependencyId);
  }

  /** The open card a thread holds under `key`, if any. */
  findOpenByKey(params: {
    backend: AppServerBackendKind;
    threadId: string;
    key: string;
  }): ThreadTodo | undefined {
    return this.store.findOpenByKey(params);
  }

  /**
   * Swaps the review or merge offer PwrAgent holds for one pull request, in
   * one commit: withdraws the card it replaces, then raises the new offer.
   * See docs/pr-review-readiness.md.
   *
   * Like a dependency card, each offer has one card for its lifetime:
   * `offerId` is stored as the card's dependency id, so an offer the
   * operator dismissed or ran is not raised again. A card PwrAgent itself
   * withdrew (its result is one of `withdrawnResults`) reopens instead. The
   * open-card cap does not apply: a thread holds at most one offer card per
   * pull request.
   */
  reconcileOffer(params: {
    backend: AppServerBackendKind;
    threadId: string;
    retire?: { id: string; result: string };
    raise?: {
      offerId: string;
      key: string;
      title: string;
      detail?: string;
      action: Extract<ThreadTodoAction, { type: "start_review" | "merge_pull_request" }>;
      cwd?: string;
      sourceProject?: ThreadTodoProject;
      withdrawnResults?: readonly string[];
    };
  }): { retired?: ThreadTodo; raised?: ThreadTodo } {
    const changed = this.store.transaction(() => {
      const result: { retired?: ThreadTodo; raised?: ThreadTodo } = {};
      const retiring = params.retire ? this.store.get(params.retire.id) : undefined;
      // A card whose merge is running finishes on its own.
      if (retiring?.status === "open" && !this.running.has(retiring.id)) {
        result.retired = this.store.setStatus({
          id: retiring.id,
          status: "dismissed",
          now: this.now(),
          result: { result: params.retire!.result },
        });
      }
      // A card whose merge is still running stays the only offer: the next
      // event reconciles again once the run ends.
      let raise = retiring?.status === "open" && !result.retired ? undefined : params.raise;
      if (raise) {
        const terminal = this.lookupTerminalForTodo({
          backend: params.backend,
          threadId: params.threadId,
          action: raise.action,
          dependencyId: raise.offerId,
          sourceProject: raise.sourceProject,
        });
        if (terminal) raise = undefined;
      }
      const earlier = raise ? this.store.findByDependency(raise.offerId) : undefined;
      if (
        raise
        && earlier?.status === "dismissed"
        && earlier.result !== undefined
        && raise.withdrawnResults?.includes(earlier.result)
        && !this.store.findOpenByKey({ backend: params.backend, threadId: params.threadId, key: raise.key })
      ) {
        this.store.setStatus({ id: earlier.id, status: "open", now: this.now() });
        result.raised = this.store.replaceContent({
          id: earlier.id,
          kind: threadTodoKindForAction(raise.action),
          title: raise.title,
          detail: raise.detail,
          items: earlier.items,
          action: raise.action,
          cwd: raise.cwd,
          sourceProject: raise.sourceProject,
          now: this.now(),
        });
      } else if (raise && !earlier) {
        const keyed = this.store.findOpenByKey({
          backend: params.backend,
          threadId: params.threadId,
          key: raise.key,
        });
        result.raised = this.store.insert({
          id: this.newId(),
          backend: params.backend,
          threadId: params.threadId,
          ...(keyed ? {} : { key: raise.key }),
          kind: threadTodoKindForAction(raise.action),
          title: raise.title,
          detail: raise.detail,
          action: raise.action,
          cwd: raise.cwd,
          sourceProject: raise.sourceProject,
          dependencyId: raise.offerId,
          now: this.now(),
        });
      }
      return result;
    });
    if (changed.retired) this.syncOpenPrCard(changed.retired);
    if (changed.raised) this.syncOpenPrCard(changed.raised);
    const todo = changed.raised ?? changed.retired;
    if (todo) this.emit(todo);
    return changed;
  }

  /** Announce a card written outside the service's own mutations. */
  publish(todo: ThreadTodo): void {
    this.emit(todo);
  }

  list(request: ListThreadTodosRequest = {}): ThreadTodo[] {
    const todos = this.store.list(request);
    const readCiApprovals = this.readCiApprovals;
    return todos.map((todo) => {
      // Older review offers stored a CI claim about the head that raised
      // them. Offers survive new heads and check runs, so hide that legacy
      // copy at read time without rewriting the card or its identity.
      if (todo.action?.type === "start_review" && todo.dependencyId?.startsWith("pr-offer:review:")
        && /^CI is green at [a-f\d]{7}, and no review covers this change yet\.$/.test(todo.detail ?? "")) {
        return { ...todo, detail: undefined };
      }
      if (!readCiApprovals || todo.status !== "open" || !todo.dependencyId) return todo;
      const ciApprovals = readCiApprovals(todo, todo.dependencyId);
      return ciApprovals.length > 0 ? { ...todo, ciApprovals } : todo;
    });
  }

  /** One open card's deployment gates, as `list` decorates it. */
  private ciApprovalsFor(todo: ThreadTodo): ThreadTodoCiApproval[] {
    return todo.status === "open" && !todo.action && todo.dependencyId && this.readCiApprovals
      ? this.readCiApprovals(todo, todo.dependencyId)
      : [];
  }

  /** The runs open approval cards are waiting on, for the owner's reconciler. */
  ciApprovalUrls(include: (todo: ThreadTodo) => boolean = () => true): string[] {
    return [...new Set(this.list({ status: "open" }).filter(include)
      .flatMap((todo) => (todo.ciApprovals ?? []).map((approval) => approval.url)))];
  }

  /**
   * The operator's Approve on a CI approval card. The request must match
   * the card as stored now, so a card whose milestone changed after the
   * operator saw it is refused before GitHub is asked. A refusal from the
   * reviewer, ours or GitHub's, stays on the card as its error.
   */
  async reviewCiDeployment(request: ReviewThreadTodoCiDeploymentRequest): Promise<ThreadTodo> {
    const todo = this.require(request.id);
    if (todo.status !== "open") throw new ThreadTodoError("conflict", "This to-do is already resolved.");
    const approval = this.ciApprovalsFor(todo).find((entry) => entry.url === request.url);
    if (!approval) throw new ThreadTodoError("invalid_arguments", "This to-do has no deployment gate for that run.");
    const shown = threadTodoCiDeploymentReviewRequest(todo, approval);
    if (!shown) {
      throw new ThreadTodoError("invalid_arguments", "This card cannot approve the gate here. Review it on GitHub.");
    }
    if (!sameCiDeploymentReview(shown, request)) {
      throw new ThreadTodoError("conflict", "This card's deployment gate changed after you saw it. Review it again.");
    }
    if (this.running.has(todo.id)) throw new ThreadTodoError("conflict", "This to-do's action is already running.");
    const reviewer = this.ciDeploymentReviewer;
    if (!reviewer) throw new Error("Deployment reviews are not available on this PwrAgent.");
    this.running.add(todo.id);
    try {
      // The owner's stored gate, not the viewer's copy, is what GitHub is asked to approve.
      const approved = await reviewer(shown);
      return this.finish(todo.id, { result: `Approved ${approved.environments.join(", ")} on GitHub` });
    } catch (error) {
      const failed = this.store.setError({
        id: todo.id,
        error: error instanceof Error ? error.message : String(error),
        now: this.now(),
      });
      this.emit(failed);
      return failed;
    } finally {
      this.running.delete(todo.id);
    }
  }

  /**
   * Resolves each open approval card whose every run GitHub no longer holds
   * at its gates, whoever reviewed them. `settled` names a run's result once
   * the owner has seen it settle; a card with a review running is left to it.
   */
  settleCiApprovals(settled: (approval: ThreadTodoCiApproval) => string | undefined): ThreadTodo[] {
    const resolved: ThreadTodo[] = [];
    for (const todo of this.list({ status: "open" })) {
      const approvals = todo.ciApprovals ?? [];
      if (approvals.length === 0 || this.running.has(todo.id)) continue;
      const results = approvals.map(settled);
      if (results.some((result) => result === undefined)) continue;
      resolved.push(this.finish(todo.id, { result: [...new Set(results)].join("; ") }));
    }
    return resolved;
  }

  /** The operator's last merge-method pick for a project, if any. */
  projectMergeMethod(projectKey: string): ThreadTodoMergeMethod | undefined {
    return this.store.getProjectMergeMethod(projectKey);
  }

  /**
   * Remember a merge-method pick for a project, as a pick from a card's menu
   * is. An agent's merge approval offers the same menu and shares the pick.
   */
  rememberProjectMergeMethod(projectKey: string, method: ThreadTodoMergeMethod): boolean {
    return this.store.setProjectMergeMethod({ directoryKey: projectKey, method, now: this.now() });
  }

  mergeMethodPreferences(): ThreadTodoMergeMethodPreferences {
    return {
      defaultMethod: this.defaultMergeMethod(),
      byProject: this.store.listProjectMergeMethods(),
    };
  }

  /** Operator resolve or reopen (Undo), from the card or the panel. */
  resolve(params: {
    draftsOnly?: boolean;
    id: string;
    status: ThreadTodoStatus;
    resolution?: ThreadTodoResolution;
    /** Complete it done although steps are unchecked. Dismiss never needs it. */
    allowOpenItems?: boolean;
    seenUpdatedAt?: number;
  }): ThreadTodo {
    const current = this.require(params.id);
    assertSeen(current, params.seenUpdatedAt);
    if (isDreamingBuilderKey(current.key) && params.resolution === "sent_here") {
      throw new ThreadTodoError("conflict", "Start this Dreaming repair in its own worktree.");
    }
    if (current.status === params.status) {
      return current;
    }
    if (params.status === "done" && !params.allowOpenItems) {
      assertNoBlockingItems(current);
    }
    // The run would write its result over this when it ends: a dismissed
    // card would come back done, or take the run's error after resolving.
    if (this.running.has(current.id)) {
      throw new ThreadTodoError("conflict", "This to-do's action is running now.");
    }
    if (params.status === "open") {
      if (isDreamingBuilderKey(current.key) && current.startedThread) {
        throw new ThreadTodoError("conflict", "This Dreaming proposal already started a builder.");
      }
      if (current.action?.type === "merge_pull_request" || extractPullRequestCardIdentity(current)?.isPrOffer) {
        const terminal = this.lookupTerminalForTodo(current);
        if (terminal) {
          throw new ThreadTodoError("conflict", terminalPullRequestRefusalMessage(terminal, {
            operation: "reopen",
            kind: current.action?.type === "start_review" ? "review" : "merge",
          }));
        }
      }
      if (current.key) {
        const conflicting = this.store.findOpenByKey({
          backend: current.backend,
          threadId: current.threadId,
          key: current.key,
        });
        if (conflicting) {
          throw new ThreadTodoError(
            "conflict",
            "The thread raised a newer card with the same key. Resolve that one instead.",
          );
        }
      }
    }
    const write = () => this.store.setStatus({
      id: params.id,
      status: params.status,
      now: this.now(),
      ...(params.status === "done" && params.resolution
        ? { result: { result: THREAD_TODO_RESOLUTION_RESULTS[params.resolution] } }
        : {}),
    });
    const todo = params.seenUpdatedAt === undefined && !correctionReview(current) ? write() : this.store.transaction(() => {
      const fresh = this.require(params.id);
      assertSeen(fresh, params.seenUpdatedAt);
      if (correctionReview(fresh) && fresh.status === "done" && this.store.hasDreamingSuccessor?.(fresh)) {
        throw new ThreadTodoError("conflict", "This adoption has a newer review. Resolve that review instead.");
      }
      return write();
    });
    this.syncOpenPrCard(todo);
    this.emit(todo, params.draftsOnly);
    return todo;
  }

  /**
   * Resolves multiple open local cards in one IMMEDIATE SQLite transaction
   * (1 commit total for N eligible cards; 0 commits when none are eligible).
   * A card that changed since the caller saw it refuses the whole batch.
   * When `atomic` is true, any unresolvable card refuses the entire batch with
   * zero cards mutated.
   */
  resolveBatch(items: readonly {
    id: string;
    status: Exclude<ThreadTodoStatus, "open">;
    resolution?: ThreadTodoResolution;
    allowOpenItems?: boolean;
    seenUpdatedAt?: number;
  }[], options?: { atomic?: boolean }): { todos: ThreadTodo[]; failed: Array<{ id: string; error: string }> } {
    if (items.length === 0) return { todos: [], failed: [] };
    const seen = new Set<string>();
    const uniqueItems = items.filter((item) => {
      if (!item.id || seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
    if (uniqueItems.length === 0) return { todos: [], failed: [] };

    const atomic = options?.atomic === true;
    const updated: ThreadTodo[] = [];
    const failed: Array<{ id: string; error: string }> = [];
    const now = this.now();
    const checkResolvable = (
      item: typeof uniqueItems[number],
      current: ThreadTodo | undefined,
    ): "write" | "noop" | { id: string; error: string } => {
      if (!current) return { id: item.id, error: "To-do not found." };
      if (current.status === item.status) return "noop";
      if (current.status !== "open") return { id: item.id, error: `To-do is already ${current.status}.` };
      if (this.running.has(current.id)) return { id: item.id, error: "This to-do's action is running now." };
      if (item.status === "done" && !item.allowOpenItems) {
        try {
          assertNoBlockingItems(current);
        } catch (error) {
          return { id: item.id, error: error instanceof Error ? error.message : String(error) };
        }
      }
      return "write";
    };

    // Check up-front whether any card actually needs a write so a no-op or
    // deterministically refused batch avoids even starting a write transaction
    // (0 SQLite commits), while still enforcing caller revision checks.
    const candidates = uniqueItems.filter((item) => {
      const current = this.store.get(item.id);
      if (item.seenUpdatedAt !== undefined) {
        if (!current) throw new ThreadTodoError("not_found", "To-do not found.");
        assertSeen(current, item.seenUpdatedAt);
      }
      const verdict = checkResolvable(item, current);
      if (verdict === "write") return true;
      if (verdict !== "noop") failed.push(verdict);
      return false;
    });

    if (atomic && failed.length > 0) {
      return { todos: [], failed };
    }
    if (candidates.length === 0) {
      return { todos: [], failed };
    }

    this.store.transaction(() => {
      const loaded = new Map<string, ThreadTodo>();
      for (const item of uniqueItems) {
        const current = this.store.get(item.id);
        if (item.seenUpdatedAt !== undefined) {
          if (!current) throw new ThreadTodoError("not_found", "To-do not found.");
          assertSeen(current, item.seenUpdatedAt);
        }
        if (current) loaded.set(item.id, current);
      }
      if (atomic) {
        // Validate every card under the write lock before writing any row so
        // an atomic batch never partially commits.
        const toWrite: typeof uniqueItems[number][] = [];
        for (const item of uniqueItems) {
          const verdict = checkResolvable(item, loaded.get(item.id));
          if (verdict === "write") toWrite.push(item);
          else if (verdict !== "noop") failed.push(verdict);
        }
        if (failed.length > 0) return;
        for (const item of toWrite) {
          updated.push(this.store.setStatus({
            id: item.id,
            status: item.status,
            now,
            ...(item.status === "done" && item.resolution
              ? { result: { result: THREAD_TODO_RESOLUTION_RESULTS[item.resolution] } }
              : {}),
          }));
        }
        return;
      }
      for (const item of candidates) {
        const verdict = checkResolvable(item, loaded.get(item.id));
        if (verdict !== "write") {
          if (verdict !== "noop") failed.push(verdict);
          continue;
        }
        const todo = this.store.setStatus({
          id: item.id,
          status: item.status,
          now,
          ...(item.status === "done" && item.resolution
            ? { result: { result: THREAD_TODO_RESOLUTION_RESULTS[item.resolution] } }
            : {}),
        });
        updated.push(todo);
      }
    });

    for (const todo of updated) {
      this.syncOpenPrCard(todo);
      this.emit(todo);
    }
    return { todos: updated, failed };
  }

  /** The thread resolves one of its own cards, by id or key. */
  resolveFromThread(params: {
    draftsOnly?: boolean;
    backend: AppServerBackendKind;
    threadId: string;
    id?: string;
    key?: string;
    status: Exclude<ThreadTodoStatus, "open">;
    /** The operator handed the card to this thread, which claims it first. */
    resolution?: "sent_here";
    allowOpenItems?: boolean;
  }): ThreadTodo {
    const target = this.findForThread(params);
    if (isDreamingBuilderKey(target.key) || correctionReview(target)) {
      throw new ThreadTodoError("conflict", "Only the operator can settle a Dreaming proposal.");
    }
    return this.resolve({
      draftsOnly: params.draftsOnly,
      id: target.id,
      status: params.status,
      ...(params.resolution ? { resolution: params.resolution } : {}),
      ...(params.allowOpenItems ? { allowOpenItems: true } : {}),
    });
  }

  /** A scheduled review completes its source card after provider acceptance. */
  resolveStartedReview(params: {
    backend: AppServerBackendKind;
    threadId: string;
    id: string;
    allowOpenItems?: boolean;
  }): void {
    const todo = this.findForThread(params);
    const suppressed = todo.status === "dismissed" && todo.result === PR_OFFER_RETIRE_RESULTS.review_running;
    if ((todo.status !== "open" && !suppressed) || todo.action?.type !== "start_review") return;
    this.resolve({ id: todo.id, status: "done", allowOpenItems: params.allowOpenItems });
  }

  validateMessagingReviewTodo(params: { backend: AppServerBackendKind; threadId: string; id: string }): void {
    const todo = this.findForThread(params);
    if (todo.status !== "open" || todo.action?.type !== "start_review") {
      throw new Error("That review to-do is no longer available to start.");
    }
    if (threadTodoBlockingItems(todo).length > 0) {
      throw new Error("Check the remaining required items on the review to-do before starting it.");
    }
  }

  /** Whether a card's main-process action is currently running. */
  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  /** Any card on this owner, by id. */
  get(id: string): ThreadTodo {
    return this.require(id);
  }

  /** One of the calling thread's cards, by id or by an open card's key. */
  findForThread(params: {
    draftsOnly?: boolean;
    backend: AppServerBackendKind;
    threadId: string;
    id?: string;
    key?: string;
  }): ThreadTodo {
    const target = params.id
      ? this.store.get(params.id)
      : params.key
        ? this.store.findOpenByKey({
            backend: params.backend,
            threadId: params.threadId,
            key: params.key,
          })
        : undefined;
    if (
      !target
      || (params.draftsOnly && !isThreadTodoDraft(target))
      || target.backend !== params.backend
      || target.threadId !== params.threadId
    ) {
      throw new ThreadTodoError(
        "not_found",
        "No to-do with that id or key belongs to this thread.",
      );
    }
    return target;
  }

  /**
   * Change some of an open card's fields and keep the rest, so "use another
   * model" does not make the thread restate the prompt. The runtime has
   * already resolved the project and checked the model. One commit, and it
   * clears a failed run's error, since the card now says something else.
   */
  update(params: {
    draftsOnly?: boolean;
    id: string;
    title?: string;
    detail?: string | null;
    /** Step texts restated; merged with the card's steps. [] clears them. */
    items?: string[];
    /** Prerequisite texts restated, merged the same way. */
    prerequisites?: string[];
    /** Step ids to tick and untick, after `items` is merged. */
    check?: string[];
    uncheck?: string[];
    /** Resolved project; null returns the card to its thread's project. */
    targetProject?: ThreadTodoProject | null;
    action?: ThreadTodoActionPatch;
    seenUpdatedAt?: number;
  }): ThreadTodo {
    const contentChanges = params.title !== undefined
      || params.detail !== undefined
      || params.items !== undefined
      || params.prerequisites !== undefined
      || params.targetProject !== undefined
      || (params.action !== undefined && Object.keys(params.action).length > 0);
    // Ticking steps changes nothing a running action reads, so it is
    // allowed while a merge or a handoff runs.
    if (!contentChanges) {
      return this.setItemsChecked({
        draftsOnly: params.draftsOnly,
        id: params.id,
        check: params.check ?? [],
        uncheck: params.uncheck ?? [],
        seenUpdatedAt: params.seenUpdatedAt,
      });
    }
    const todo = this.store.transaction(() => {
      const current = this.requireOpen(params.id);
      assertSeen(current, params.seenUpdatedAt);
      if (this.running.has(current.id)) {
        throw new ThreadTodoError("conflict", "This to-do's action is running now.");
      }
      if (isDreamingBuilderKey(current.key) || correctionReview(current)) {
        throw new ThreadTodoError("conflict", "Dreaming proposals cannot change project or content.");
      }
      return this.replaceOpenContent(current, params);
    });
    this.syncOpenPrCard(todo);
    this.emit(todo, params.draftsOnly);
    return todo;
  }

  /**
   * The operator's pick from a start card's Access menu. The pick is stored
   * on the card, so every window shows it and the owner applies it; starting
   * the card still passes the Full Access gate, which judges this stored
   * mode. One commit, and none when the card already says it.
   */
  setAccess(params: {
    id: string;
    executionMode: ThreadExecutionMode;
    nativeAccessMode?: ThreadTodoNativeAccessMode;
    seenUpdatedAt?: number;
  }): ThreadTodo {
    const before = this.requireOpen(params.id);
    assertSeen(before, params.seenUpdatedAt);
    if (isDreamingBuilderKey(before.key)) {
      throw new ThreadTodoError("conflict", "Dreaming repairs require Default Access.");
    }
    if (before.action?.type !== "start_thread") {
      throw new ThreadTodoError("invalid_arguments", "Only a card that starts a thread has access to choose.");
    }
    const sameNative = (action: StartThreadAction) => action.nativeAccessMode?.backend === params.nativeAccessMode?.backend
      && action.nativeAccessMode?.id === params.nativeAccessMode?.id;
    if (before.action.executionMode === params.executionMode && sameNative(before.action)) return before;
    const todo = this.store.transaction(() => {
      const current = this.requireOpen(params.id);
      assertSeen(current, params.seenUpdatedAt);
      if (this.running.has(current.id)) {
        throw new ThreadTodoError("conflict", "This to-do's action is running now.");
      }
      if (current.action?.type !== "start_thread") {
        throw new ThreadTodoError("invalid_arguments", "Only a card that starts a thread has access to choose.");
      }
      const { nativeAccessMode: _previous, ...rest } = current.action;
      return this.store.replaceContent({
        id: current.id,
        kind: current.kind,
        title: current.title,
        detail: current.detail,
        items: current.items ?? [],
        action: {
          ...rest,
          executionMode: params.executionMode,
          ...(params.nativeAccessMode ? { nativeAccessMode: { ...params.nativeAccessMode } } : {}),
        },
        targetProject: current.targetProject,
        now: this.now(),
      });
    });
    this.emit(todo);
    return todo;
  }

  /**
   * Tick and untick steps by id, from the card or an agent. One commit, and
   * none when every step already reads that way. Checking the last step does
   * not resolve the card: Done stays the operator's click.
   */
  setItemsChecked(params: {
    draftsOnly?: boolean;
    prerequisiteAcknowledgement?: { text: string; updatedAt: number };
    id: string;
    check: readonly string[];
    uncheck: readonly string[];
    seenUpdatedAt?: number;
  }): ThreadTodo {
    const both = params.check.filter((itemId) => params.uncheck.includes(itemId));
    if (both.length > 0) {
      throw new ThreadTodoError(
        "invalid_arguments",
        `Step ${both.join(", ")} cannot be both checked and unchecked.`,
      );
    }
    // Checked outside the transaction first, so a tick that changes
    // nothing (a repeat, or an agent restating) opens no transaction.
    const before = this.requireOpen(params.id);
    assertSeen(before, params.seenUpdatedAt);
    const unchanged = applyItemChecks(before.items ?? [], params.check, params.uncheck)
      .every((item, index) => item.checked === before.items?.[index]?.checked);
    if (unchanged) return before;
    const todo = this.store.transaction(() => {
      const current = this.requireOpen(params.id);
      assertSeen(current, params.seenUpdatedAt);
      if (params.prerequisiteAcknowledgement) {
        const item = current.items?.find((entry) => entry.id === params.check[0]);
        if (params.check.length !== 1 || params.uncheck.length !== 0
          || current.action?.type !== "start_thread" || !item?.prerequisite || item.checked
          || item.text !== params.prerequisiteAcknowledgement.text
          || current.updatedAt !== params.prerequisiteAcknowledgement.updatedAt) {
          throw new ThreadTodoError("conflict", "This prerequisite changed. Refresh and review it again.");
        }
      }
      return this.store.setItems({
        id: current.id,
        items: applyItemChecks(current.items ?? [], params.check, params.uncheck),
        now: this.now(),
      });
    });
    this.emit(todo, params.draftsOnly);
    return todo;
  }

  private requireOpen(id: string): ThreadTodo {
    const current = this.require(id);
    if (current.status !== "open") {
      throw new ThreadTodoError(
        "conflict",
        "This to-do is already resolved. Raise a new card with add_todo instead.",
      );
    }
    return current;
  }

  private replaceOpenContent(
    current: ThreadTodo,
    params: {
      title?: string;
      detail?: string | null;
      items?: string[];
      prerequisites?: string[];
      check?: string[];
      uncheck?: string[];
      targetProject?: ThreadTodoProject | null;
      action?: ThreadTodoActionPatch;
    },
  ): ThreadTodo {
    const merged = params.items === undefined && params.prerequisites === undefined
      ? current.items ?? []
      : mergeThreadTodoItems(current.items, params.items, this.newId, params.prerequisites);
    const items = applyItemChecks(merged, params.check ?? [], params.uncheck ?? []);
    if (params.targetProject !== undefined && current.action?.type === "start_thread" && current.action.directorDestination) {
      throw new ThreadTodoError("conflict", "This card is for its named project and machine. Propose a new card to change either.");
    }
    const action = patchAction(current.action, params.action, current);
    const targetProject = params.targetProject === undefined
      ? current.targetProject
      : params.targetProject !== null
        && params.targetProject.key !== current.sourceProject?.key
        ? params.targetProject
        : undefined;
    // Only a placement named in this change is checked: a proposal made
    // before the card moved to another project just no longer applies.
    assertPlacementFitsProject(params.action?.placement ?? undefined, targetProject);
    if (action?.type === "merge_pull_request") {
      const terminal = this.lookupTerminalForTodo({
        backend: current.backend,
        threadId: current.threadId,
        action,
        dependencyId: current.dependencyId,
        sourceProject: current.sourceProject,
        targetProject,
      });
      if (terminal) {
        throw new ThreadTodoError("conflict", terminalPullRequestRefusalMessage(terminal, {
          operation: "update",
          kind: "merge",
        }));
      }
    }
    return this.store.replaceContent({
      id: current.id,
      kind: current.kind,
      title: params.title ?? current.title,
      detail: params.detail === undefined ? current.detail : params.detail ?? undefined,
      items,
      action,
      targetProject,
      now: this.now(),
    });
  }

  private assertNoUnconfirmedStart(todo: ThreadTodo): void {
    if (this.viewerStarts.get(todo.id)?.updatedAt === todo.updatedAt) {
      throw new ThreadTodoError("conflict", "The previous launch is unconfirmed. Reconnect the original viewer or verify the destination and edit the proposal before starting again.");
    }
  }

  /** Reserve the exact reviewed proposal on its owner without making an outbound request. */
  async claimViewerStart(
    request: Extract<ViewerStartRequest, { phase: "claim" }>,
    listProjects: () => Promise<readonly ThreadTodoProjectCandidate[]>,
  ): Promise<{ todo: ThreadTodo; token: string }> {
    const { id } = request;
    const original = this.require(id);
    if (isDreamingBuilderKey(original.key)) {
      throw new ThreadTodoError("conflict", "Start a Dreaming builder on its project owner.");
    }
    const [[shown], projects] = await Promise.all([this.withDispatchDefaults([original]), listProjects()]);
    const todo = this.require(id);
    const action = todo.action;
    if (this.running.has(id)) throw new ThreadTodoError("conflict", "This to-do is already running.");
    if (todo.updatedAt !== original.updatedAt || todo.threadId !== original.threadId || todo.backend !== original.backend
      || todo.status !== "open" || action?.type !== "start_thread" || !isThreadTodoDraft(todo)
      || !request.startOnInstanceId || action.prompt !== request.seenPrompt
      || (!action.executionMode && (request.seenSourceExecutionMode ?? "default") !== (shown.dispatchDefaults?.threadExecutionMode ?? "default"))
      || threadTodoStartAccessChanged(action, request.seenExecutionMode, request.seenNativeAccessMode)) {
      throw new ThreadTodoError("conflict", "The proposal changed. Review it before starting.");
    }
    this.assertNoUnconfirmedStart(todo);
    const resolved = {
      ...todo,
      dispatchDefaults: shown.dispatchDefaults,
      ...(todo.sourceProject ? { sourceProject: threadTodoProjectIdentity(todo.sourceProject, projects) } : {}),
      ...(todo.targetProject ? { targetProject: threadTodoProjectIdentity(todo.targetProject, projects) } : {}),
    };
    if (request.allowOpenItems !== true) assertNoBlockingItems(todo);
    const token = randomUUID();
    this.running.add(id);
    // Release the edit lock on disconnect. Keep the receipt valid until the
    // card changes so a delayed completion can still settle this launch.
    const expiry = setTimeout(() => this.running.delete(id), 15 * 60_000);
    expiry.unref();
    this.viewerStarts.set(id, { token, instanceId: request.startOnInstanceId, updatedAt: todo.updatedAt, expiry });
    return { todo: resolved, token };
  }

  completeViewerStart(request: Extract<ViewerStartRequest, { phase: "complete" }>): { todo: ThreadTodo } {
    const { id, started } = request;
    const todo = this.require(id);
    // A lost reply can arrive again after the status has already committed.
    if (request.phase === "complete" && todo.status === "done" && started?.instanceId && todo.startedThread
      && started.backend === todo.startedThread.backend && started.threadId === todo.startedThread.threadId
      && started.instanceId === todo.startedThread.instanceId) return { todo };
    const pending = this.viewerStarts.get(id);
    if (request.phase !== "complete" || !pending || pending.token !== request.token
      || todo.status !== "open" || todo.updatedAt !== pending.updatedAt
      || (request.started && (request.started.instanceId !== pending.instanceId
        || typeof request.started.threadId !== "string" || !request.started.threadId.trim()
        || !isAppServerBackendKind(request.started.backend)))) {
      throw new ThreadTodoError("conflict", "This viewer start is no longer active.");
    }
    const completed = started
      ? this.finish(id, startResult(started))
      : this.store.setError({ id, error: request.error || "Start failed.", now: this.now() });
    clearTimeout(pending.expiry);
    this.viewerStarts.delete(id);
    this.running.delete(id);
    if (!started) this.emit(completed);
    return { todo: completed };
  }

  /** Only the operator's viewer has a route to the selected destination. */
  async startReviewedProposal(todo: ThreadTodo, request: RunThreadTodoActionRequest): Promise<ThreadTodoInstanceStartedThread> {
    const action = todo.action;
    const start = this.runners?.startThreadOnInstance;
    if (!start || !request.startOnInstanceId || action?.type !== "start_thread"
      || (!action.executionMode && (request.seenSourceExecutionMode ?? "default") !== (todo.dispatchDefaults?.threadExecutionMode ?? "default"))
      || action.prompt !== request.seenPrompt || !request.modelSettings || request.messageTarget
      || threadTodoStartAccessChanged(action, request.seenExecutionMode, request.seenNativeAccessMode)) {
      throw new ThreadTodoError("conflict", "Review the proposal and select a destination and model.");
    }
    return start({
      instanceId: request.startOnInstanceId,
      sourceBackend: todo.backend, sourceThreadId: todo.threadId,
      project: threadTodoActionProject(todo), crossProject: true, remoteSource: true,
      sourceExecutionMode: todo.dispatchDefaults?.threadExecutionMode,
      plan: startPlan(todo, action),
      action: { type: "start_thread", prompt: request.seenPrompt, executionMode: action.executionMode },
      todo: { id: todo.id, title: todo.title },
      modelSettings: request.modelSettings, speed: request.speed, cyberAccessProgram: request.cyberAccessProgram,
      environment: request.environment, workMode: request.workMode,
    });
  }

  /**
   * Run a card's main-process action. Success marks the card done with its
   * result. Failure keeps the card open with the error, so the operator can
   * read it and retry.
   */
  async runAction(
    id: string,
    options: {
      mergeMethod?: ThreadTodoMergeMethod;
      rememberMergeMethod?: boolean;
      seenPrompt?: string;
      phoneStart?: import("../federation/connect-start-admission").PhoneStart;
      startOnInstanceId?: string;
      startNewThread?: boolean;
      messageTarget?: ThreadTodoMessageTarget;
      modelSettings?: ThreadTodoModelSettings;
      /** A run that succeeds marks the card done, so it asks the same. */
      allowOpenItems?: boolean;
      /** The access the operator saw on a start card. */
      seenExecutionMode?: ThreadTodoSeenExecutionMode;
      /** The agent mode the operator saw picked on a start card. */
      seenNativeAccessMode?: string;
      /** The operator's placement, replacing the card's proposal. */
      placement?: ThreadTodoPlacement;
      seenUpdatedAt?: number;
    } & ThreadTodoStartChoices = {},
  ): Promise<ThreadTodo> {
    // The action runs from this copy, so one check of it is enough.
    const todo = this.require(id);
    assertSeen(todo, options.seenUpdatedAt);
    if (todo.status !== "open") {
      throw new ThreadTodoError("conflict", "This to-do is already resolved.");
    }
    const startAction = threadTodoStartActionForRun(todo.action, options);
    if (options.startNewThread && !startAction) {
      throw new ThreadTodoError("invalid_arguments", "Choose a handoff and a single destination to start a new thread.");
    }
    if (options.seenPrompt !== undefined && startAction?.prompt !== options.seenPrompt) {
      throw new ThreadTodoError("conflict", "The proposal changed. Review it before starting.");
    }
    const action = startAction ?? todo.action;
    if (!action || action.type === "start_review") {
      throw new ThreadTodoError(
        "invalid_arguments",
        "This to-do has no action that runs here.",
      );
    }
    // The desktop's Full Access gate judged the card the operator saw. An
    // agent can change a card's access at any time, so the start runs only
    // if the stored card still matches it.
    if (
      startAction && threadTodoStartAccessChanged(startAction, options.seenExecutionMode, options.seenNativeAccessMode)
    ) {
      throw new ThreadTodoError(
        "conflict",
        "This card's access changed after you saw it. Review it and start it again.",
      );
    }
    if (!options.allowOpenItems) {
      assertNoBlockingItems(todo);
    }
    if (this.running.has(id)) {
      throw new ThreadTodoError("conflict", "This to-do's action is already running.");
    }
    this.assertNoUnconfirmedStart(todo);
    const runners = this.runners;
    if (!runners) {
      throw new ThreadTodoError("invalid_arguments", "Thread to-do actions are not available.");
    }
    const directorDestination = action.type === "start_thread" ? action.directorDestination : undefined;
    const dispatchInstanceId = directorDestination
      ? directorDestination.isLocal ? undefined : directorDestination.instanceId
      : options.startOnInstanceId;
    if (directorDestination && (options.messageTarget || (options.startOnInstanceId && options.startOnInstanceId !== dispatchInstanceId))) {
      throw new ThreadTodoError("invalid_arguments", "Start this card on its named project and machine.");
    }
    const startOnInstance = action.type === "start_thread" && dispatchInstanceId
      ? runners.startThreadOnInstance
      : undefined;
    if (action.type === "start_thread" && dispatchInstanceId && !startOnInstance) {
      throw new ThreadTodoError("invalid_arguments", "Starting a thread on another PwrAgent is not available.");
    }
    const project = threadTodoActionProject(todo);
    // A target project is a different repository: run there, not in the
    // raising thread's workspace.
    const builder = isDreamingBuilderKey(todo.key);
    const cwd = builder ? project?.path : todo.targetProject ? todo.targetProject.path : todo.cwd;
    const crossProject = todo.targetProject !== undefined;
    const placement = startAction
      ? resolveThreadTodoPlacement({
          ...(options.placement ? { requested: options.placement } : {}),
          ...(startAction.placement ? { proposed: startAction.placement } : {}),
          crossProject,
          otherMachine: startOnInstance !== undefined,
        })
      : undefined;
    // A sub-thread needs its parent here, in the same project. Starting a
    // top-level thread instead would file it where the operator did not ask.
    if (placement?.refused) {
      throw new ThreadTodoError(
        "invalid_arguments",
        `${THREAD_TODO_PLACEMENT_LOCK_MESSAGES[placement.lock ?? "project"]} It cannot be a sub-thread of this thread.`,
      );
    }
    if (builder && (!cwd || dispatchInstanceId || options.messageTarget
      || options.workMode && options.workMode !== "worktree"
      || action.type !== "start_thread" || action.workMode !== "worktree" || action.executionMode !== "default")) {
      throw new ThreadTodoError("conflict", "Start this Dreaming repair in its own worktree with Default Access.");
    }
    const claimBuilder = (directory?: ThreadTodoProjectCandidate) => {
      if (!directory?.path || !project || directory.key !== project.key || directory.path !== cwd
        || pinnedRepositoryChanged(project, directory, true)
        || directory.kind !== "directory" || directory.localAvailability === "unconfigured") {
        throw new ThreadTodoError("not_found", "The original Dreaming project is no longer available.");
      }
      if (!this.store.claimDreamingBuilder?.(todo)) {
        throw new ThreadTodoError("conflict", "This Dreaming proposal changed or already launched. Check the original builder.");
      }
    };
    // The card's own title: the action's names the new thread, which shows it.
    const dispatchCard: ThreadTodoDispatchCard = { id: todo.id, title: todo.title };
    this.running.add(id);
    try {
      if (action.type === "send_message" || options.messageTarget) {
        if (action.type !== "send_message" && action.type !== "start_thread") {
          throw new ThreadTodoError("invalid_arguments", "Only a handoff can be sent to another thread.");
        }
        const target = options.messageTarget ?? (action.type === "send_message" ? action.target : undefined);
        if (!target || !runners.sendMessage) throw new Error("Sending a message is not available.");
        if (!target.instanceId && target.backend === todo.backend && target.threadId === todo.threadId) {
          throw new ThreadTodoError("invalid_arguments", "Use Do it here for this card's own thread.");
        }
        const sent = await runners.sendMessage({
          sourceBackend: todo.backend, sourceThreadId: todo.threadId, target, prompt: action.prompt,
          todo: dispatchCard,
        });
        const notice = action.type === "start_thread" && action.continueAfter
          ? "Continue After was not registered because the request was sent to an existing thread."
          : undefined;
        const result = notice
          ? (sent.summary.endsWith(".") ? `${sent.summary} ${notice}` : `${sent.summary}. ${notice}`)
          : sent.summary;
        return this.finish(id, { result });
      }
      if (action.type === "merge_pull_request") {
        const terminal = this.lookupTerminalForTodo(todo);
        if (terminal) {
          return this.dismissForKnownTerminalPullRequest(todo, terminal);
        }
        const method = settleMergeMethod({
          offered: pullRequestMergeMethods({ url: action.pullRequest }),
          requested: options.mergeMethod,
          remembered: project ? this.store.getProjectMergeMethod(project.key) : undefined,
          fallback: this.defaultMergeMethod(),
        });
        // Remembered before the merge runs: the pick is the operator's
        // preference whether or not this particular merge succeeds.
        if (options.mergeMethod && options.rememberMergeMethod && project) {
          this.store.setProjectMergeMethod({
            directoryKey: project.key,
            method: options.mergeMethod,
            now: this.now(),
          });
        }
        const merged = await runners.mergePullRequest({
          sourceBackend: todo.backend, sourceThreadId: todo.threadId,
          cwd,
          pullRequest: action.pullRequest,
          method,
          ...(action.expectedHeadSha ? { expectedHeadSha: action.expectedHeadSha } : {}),
          ...(action.commitTitle ? { commitTitle: action.commitTitle } : {}),
          ...(action.commitMessage !== undefined ? { commitMessage: action.commitMessage } : {}),
        });
        return this.finish(id, { result: merged.summary });
      }
      if (action.type === "add_forge_hands_off_rule") {
        if (!runners.addForgeHandsOffRule) throw new Error("Forge Automation is not available here.");
        const added = await runners.addForgeHandsOffRule({
          sourceBackend: todo.backend, sourceThreadId: todo.threadId,
          repository: action.repository,
          ...(action.label ? { label: action.label } : {}),
        });
        return this.finish(id, { result: added.summary });
      }
      if (action.type === "mark_dependency_done") {
        if (!runners.markDependencyDone) throw new Error("Continue After is not available here.");
        const marked = await runners.markDependencyDone({
          sourceBackend: todo.backend, sourceThreadId: todo.threadId,
          dependencyId: action.dependencyId, conditionIndex: action.conditionIndex,
        });
        return this.finish(id, { result: marked.summary });
      }
      if (action.type !== "start_thread") throw new Error("Unsupported to-do action.");
      const choices: ThreadTodoStartChoices = {
        ...(options.workMode ? { workMode: options.workMode } : {}),
        ...(options.environment ? { environment: options.environment } : {}),
        ...(options.cyberAccessProgram ? { cyberAccessProgram: options.cyberAccessProgram } : {}),
        ...(options.speed ? { speed: options.speed } : {}),
      };
      const plan = startPlan(todo, action);
      const rememberedSettings = action.backend
        ? undefined
        : this.store.getThreadModelSettings(todo.backend, todo.threadId);
      const started: Awaited<ReturnType<ThreadTodoActionRunners["startThread"]>> & Pick<ThreadTodoInstanceStartedThread, "notice"> = startOnInstance && dispatchInstanceId
        ? await startOnInstance({
            ...(options.phoneStart && { phoneStart: options.phoneStart }),
            instanceId: dispatchInstanceId,
            sourceBackend: todo.backend,
            sourceThreadId: todo.threadId,
            project,
            crossProject,
            action,
            todo: dispatchCard,
            // The thread's remembered dispatch was checked against this
            // machine's catalog, so only an explicit pick goes to a peer.
            ...(options.modelSettings ? { modelSettings: options.modelSettings } : {}),
            ...(directorDestination && rememberedSettings ? { rememberedSettings } : {}),
            ...(plan ? { plan } : {}),
            ...choices,
          })
        : await runners.startThread({
            ...(options.phoneStart && { phoneStart: options.phoneStart }),
            ...(builder ? { claimBuilder } : {}),
            sourceBackend: todo.backend,
            sourceThreadId: todo.threadId,
            cwd,
            project,
            crossProject,
            placement: placement?.placement ?? "sub_thread",
            action,
            todo: dispatchCard,
            modelSettings: options.modelSettings ?? rememberedSettings,
            ...(plan ? { plan } : {}),
            ...choices,
          });
      if (started.dispatchSettings && !isDirectorTodoOwner(todo.threadId)) {
        this.store.rememberDispatch(todo.backend, todo.threadId,
          started.dispatchSettings.settings, started.dispatchSettings.source);
      }
      return this.finish(id, startResult(started));
    } catch (error) {
      if (error instanceof ThreadTodoError && (options.phoneStart || builder && error.code === "conflict")) throw error;
      if (action.type === "merge_pull_request") {
        const terminal = this.lookupTerminalForTodo(todo);
        if (terminal) {
          return this.dismissForKnownTerminalPullRequest(todo, terminal);
        }
      }
      const failed = this.store.setError({
        id,
        error: error instanceof Error ? error.message : String(error),
        now: this.now(),
      });
      this.emit(failed);
      return failed;
    } finally {
      this.running.delete(id);
    }
  }

  dismissOpenForThread(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): void {
    const changed = this.store.dismissOpenForThread({
      ...params,
      now: this.now(),
    });
    if (changed > 0) {
      if (this.prCardIndexLoaded) {
        this.openPrCards.removeForThread(params.backend, params.threadId);
      }
      this.notifyChanged({ at: this.now(), ...params });
    }
  }

  private finish(
    id: string,
    result: { result: string; startedThread?: ThreadTodoStartedThread },
  ): ThreadTodo {
    const todo = this.store.setStatus({
      id,
      status: "done",
      now: this.now(),
      result,
    });
    this.syncOpenPrCard(todo);
    this.emit(todo);
    return todo;
  }

  private require(id: string): ThreadTodo {
    const todo = this.store.get(id);
    if (!todo) {
      throw new ThreadTodoError("not_found", "That to-do no longer exists.");
    }
    return todo;
  }

  private notifyChanged(event: ThreadTodosChangedEvent): void {
    this.onChanged?.(event);
    for (const listener of this.changeListeners) {
      listener(event);
    }
  }

  private emit(todo: ThreadTodo, viewerOnly = false): void {
    if (!this.running.has(todo.id)) this.viewerStarts.delete(todo.id);
    this.notifyChanged({
      ...(viewerOnly ? { viewerOnly: true } : {}),
      at: this.now(),
      backend: todo.backend,
      threadId: todo.threadId,
    });
  }
}

/** The operator reviewed exactly this gate: same run, attempt, commit and environments. */
function sameCiDeploymentReview(
  stored: ReviewThreadTodoCiDeploymentRequest,
  request: ReviewThreadTodoCiDeploymentRequest,
): boolean {
  return stored.url === request.url
    && stored.repository.toLowerCase() === String(request.repository).toLowerCase()
    && stored.runId === request.runId
    && stored.attempt === request.attempt
    && stored.headSha.toLowerCase() === String(request.headSha).toLowerCase()
    && Array.isArray(request.environments) && Array.isArray(request.environmentIds)
    && stored.environments.length === request.environments.length
    && stored.environments.every((name, index) => name === request.environments[index]
      && stored.environmentIds[index] === request.environmentIds[index]);
}

/**
 * `updatedAt` is a card's revision. A caller that names the one it saw is
 * refused once the card changed, also when another instance changed it.
 */
function assertSeen(todo: ThreadTodo, seenUpdatedAt: number | undefined): void {
  if (seenUpdatedAt !== undefined && todo.updatedAt !== seenUpdatedAt) {
    throw new ThreadTodoError("conflict", "This to-do changed. Refresh and try again.");
  }
}

/**
 * The completion rule: a card with unchecked blocking steps is not done, and
 * its action does not run (threadTodoBlockingItems). The message names each
 * open step and its id, so an agent can tick the ones that are finished or
 * say why the rest no longer apply.
 */
function assertNoBlockingItems(todo: ThreadTodo): void {
  const open = threadTodoBlockingItems(todo);
  if (open.length === 0) return;
  const steps = open.map((item) => `"${item.text}" (${item.id})`).join(", ");
  throw new ThreadTodoError(
    "open_items",
    `This to-do has ${open.length} unchecked ${threadTodoItemNoun(open)}: ${steps}. `
      + "Check finished steps with update_todo check, or pass allowOpenItems: true when the operator says the rest no longer apply.",
  );
}

function applyItemChecks(
  items: readonly ThreadTodoItem[],
  check: readonly string[],
  uncheck: readonly string[],
): ThreadTodoItem[] {
  const known = new Set(items.map((item) => item.id));
  const unknown = [...check, ...uncheck].filter((itemId) => !known.has(itemId));
  if (unknown.length > 0) {
    throw new ThreadTodoError(
      "invalid_arguments",
      `This to-do has no step with id ${unknown.join(", ")}. list_todos shows each step's id.`,
    );
  }
  return items.map((item) => {
    if (check.includes(item.id)) return { ...item, checked: true };
    if (uncheck.includes(item.id)) return { ...item, checked: false };
    return item;
  });
}

function patchAction(
  action: ThreadTodoAction | undefined,
  patch: ThreadTodoActionPatch | undefined,
  source: Pick<ThreadTodo, "backend" | "threadId">,
): ThreadTodoAction | undefined {
  if (!patch || Object.keys(patch).length === 0) {
    return action;
  }
  const fields = Object.keys(patch);
  if (action?.type === "send_message") {
    if (fields.some((field) => field !== "prompt")) {
      throw new ThreadTodoError("invalid_arguments", "A message card takes only prompt updates. Raise it again with the same key to change its destination.");
    }
    return patch.prompt ? { ...action, prompt: patch.prompt } : action;
  }
  if (action?.type === "add_forge_hands_off_rule") {
    if (fields.length > 0) {
      throw new ThreadTodoError(
        "invalid_arguments",
        "A hands-off rule card cannot be edited. Raise it again with the same key to change the rule.",
      );
    }
    return action;
  }
  // PwrAgent raised it for one held prerequisite; only it changes the card.
  if (action?.type === "mark_dependency_done") {
    if (fields.length > 0) {
      throw new ThreadTodoError("invalid_arguments", "A Waiting on you card cannot be edited. It follows the prerequisite's hold.");
    }
    return action;
  }
  if (action?.type === "merge_pull_request") {
    const misplaced = fields.filter((field) => field !== "pullRequest");
    if (misplaced.length > 0) {
      throw new ThreadTodoError(
        "invalid_arguments",
        `A merge card takes only pullRequest, not ${misplaced.join(", ")}.`,
      );
    }
    return patch.pullRequest ? { ...action, pullRequest: patch.pullRequest } : action;
  }
  if (action?.type === "start_thread") {
    if (patch.pullRequest !== undefined) {
      throw new ThreadTodoError(
        "invalid_arguments",
        "A handoff card has no pull request to change.",
      );
    }
    const next: StartThreadAction = { ...action };
    // The operator's agent-mode pick carried the card's old level. An agent
    // that names another access replaces it, and cannot keep a raised pick.
    if (patch.executionMode !== undefined) delete next.nativeAccessMode;
    for (const field of START_THREAD_PATCH_FIELDS) {
      const value = patch[field];
      if (value === undefined) continue;
      if (value === null) {
        // The prompt is required: null cannot clear it.
        if (field !== "prompt") delete (next as Record<string, unknown>)[field];
      } else if (field === "continueAfter") {
        next.continueAfter = resolveInitialThreadContinueAfter(
          value as InitialThreadContinueAfter,
          source,
        );
      } else {
        (next as Record<string, unknown>)[field] = value;
      }
    }
    return next;
  }
  throw new ThreadTodoError(
    "invalid_arguments",
    action
      ? "A review card has no action fields to change."
      : "A reminder has no action to change. Raise a new card with add_todo to add one.",
  );
}

/** add_todo and update_todo refuse a sub-thread proposed for another project. */
function assertPlacementFitsProject(
  placement: ThreadTodoPlacement | undefined,
  targetProject: ThreadTodoProject | undefined,
): void {
  if (placement === "sub_thread" && targetProject) {
    throw new ThreadTodoError(
      "invalid_arguments",
      `Work for ${targetProject.label} always starts as a top-level thread there, so placement cannot be sub_thread.`,
    );
  }
}
