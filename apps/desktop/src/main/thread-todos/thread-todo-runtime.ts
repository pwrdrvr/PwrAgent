import { AsyncLocalStorage } from "node:async_hooks";
import { getOptionalOwnerHostServices } from "../owner-host";
import { localMemberRole } from "../member-containment";
import { randomUUID } from "node:crypto";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { assertMergeNotHeld } from "../app-server/thread-dependency-merge-hold";
import { getProjectForgeAutomationIndex } from "../app-server/project-forge-automation-index";
import {
  buildProjectNeverMergeError,
  projectMergesPullRequest,
  resolveProjectNeverMergePolicy,
} from "@pwragent/shared/project-forge-automation";
import { ciApprovalsForDependency } from "../app-server/thread-dependency-ci-runs";
import { createThreadDependencyStorage } from "../storage/desktop-runtime-storage";
import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerBackendKind,
  AppServerThreadMessageOrigin,
  AppServerThreadReviewEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  CreateInstanceThreadResult,
  ListInstanceProjectsResult,
  PwrAgentFederationContext,
} from "@pwragent/shared/contracts/federation-tools";
import type {
  DirectorTodoDestination,
  RaiseThreadTodoPlanRequest,
  ThreadTodo,
  ThreadTodoMergeMethod,
  ThreadTodoModelSettings,
  ThreadTodoProject,
  ThreadTodoFeedDelta,
  ThreadTodosChangedEvent,
} from "@pwragent/shared/contracts/thread-todos";
import type { ThreadReview, ThreadReviewIdentity } from "@pwragent/shared/contracts/thread-reviews";
import {
  DEFAULT_THREAD_TODO_MERGE_METHOD,
  THREAD_TODO_SETUP_FAILURE_MAX_LENGTH,
  isDirectorTodoOwner,
  isThreadTodoScratch,
  resolveThreadTodoModelSettings,
  sameThreadTodoModelSettings,
  threadTodoPlacementParent,
  threadTodoProjectIsChoosable,
} from "@pwragent/shared/contracts/thread-todos";
import { resolveThreadParentKey } from "@pwragent/shared/subthreads";
import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import { buildThreadIdentityKey, isAcpBackendId, NAVIGATION_QUERY_MAX_PAGE_ROWS } from "@pwragent/shared/contracts/navigation";
import { acpRecordedNativeRequiredExecutionMode } from "@pwragent/shared/acp-permission-mode";
import { mergeAcpRuntimeState } from "../app-server/acp-backend-adapter";
import {
  exceedsRestrictedAcpLaunchAccess,
  promotesDefaultAcpLaunchToAuto,
} from "../app-server/acp-launch-access";
import { acpRuntimeModeDefaultsFromCapabilities } from "../app-server/thread-model-options";
import { findOfferedModelOption } from "@pwragent/shared/model-context-variant";
import { defaultModelOption } from "@pwragent/shared/model-defaults";
import { normalizePullRequestUrl } from "@pwragent/shared/pull-request-review";
import { resolveThreadTodoStartAccess } from "@pwragent/shared/thread-todo-access";
import {
  formatInitialContinueAfterPromptNote,
  isThreadDependencyLocalThreadCondition,
  resolveInitialThreadContinueAfter,
  truncateThreadDependencyTitle,
  type InitialThreadContinueAfter,
  type ResolvedInitialThreadContinueAfter,
} from "@pwragent/shared/contracts/thread-dependencies";
import { threadReviewTodo } from "@pwragent/shared/contracts/thread-reviews";
import { checkAgentAccessRequest } from "../agent-tools/agent-access-ceiling";
import type { LegacyParentResolver } from "../agent-tools/pwragent-thread-todo-agent-tools";
import { cyberProgramStanding, type CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import type { PwrAgentFederationHandler } from "../agent-tools/pwragent-federation-agent-tools.js";
import type { DesktopBackendRegistry } from "../app-server/backend-registry.js";
import { getMainLogger } from "../log.js";
import { buildPullRequestReferenceUrl } from "../pr-status/forge-reference";
import { resolveGitHubRepoForCheckoutAction } from "../pr-status/git-remote";
import { parsePrRefFromUrl } from "../pr-status/github-graphql-client";
import { mergeForgePullRequest } from "../pr-status/forge-thread-pull-request-merge";
import { GithubPrFetcher } from "../pr-status/github-pr-fetcher.js";
import { readPullRequestBase } from "../pr-status/pull-request-base-lookup";
import { createThreadTodoStorage } from "../storage/desktop-runtime-storage.js";
import {
  findExactThreadTodoProject,
  findPeerThreadTodoProject,
  hydrateThreadTodosProjectIdentity,
  readThreadTodoProjectIdentity,
  matchThreadTodoProject,
  pinnedRepositoryChanged,
  projectRepositoryFields,
  threadTodoProjectChoices,
  threadTodoProjectForDirectory,
  type ThreadTodoProjectCandidate,
} from "./thread-todo-projects.js";
import { resolveThreadTodoModel } from "./thread-todo-models.js";
import {
  resolveThreadTodoStartCwd,
  threadTodoDirectoryExists,
  resolveThreadTodoStartEnvironment,
  resolveThreadTodoStartSpeed,
} from "./thread-todo-dispatch.js";
import {
  ThreadTodoError,
  ThreadTodoService,
  isThreadTodoDraft,
  type AddThreadTodoAction,
  type AddThreadTodoInput,
  type ThreadTodoActionPatch,
  type ThreadTodoActionRunners,
} from "./thread-todo-service.js";
import { withThreadTodoPlanNote, type ThreadTodoPlan } from "./thread-todo-plan.js";
import { ThreadTodoFeed, type ThreadTodoFeedSource } from "./thread-todo-feed.js";
import {
  getThreadReviewService,
  setThreadReviewBroadcast,
  resetThreadReviewServiceForTests,
} from "../thread-reviews/thread-review-runtime";
import { completedThreadReview, reportedThreadReviewOutcomes } from "../thread-reviews/thread-review-events";
import { ThreadReviewError } from "../thread-reviews/thread-review-service";
import {
  getReviewAutoFixArming,
  getReviewAutoFixRuns,
  ReviewAutoFixDispatcher,
  reviewAutoFixMessage,
  setReviewAutoFixListener,
  setReviewFixNextSteps,
  type ReviewAutoFixDispatcherDeps,
  type ReviewAutoFixThread,
} from "../thread-reviews/review-auto-fix";

const threadTodoLog = getMainLogger("pwragent:thread-todos");

let service: ThreadTodoService | null = null;
let feed: ThreadTodoFeed | null = null;
let unsubscribeArchive: (() => void) | undefined;
let readDefaultMergeMethod: (() => ThreadTodoMergeMethod) | undefined;
let listProjectCandidates: ((key?: string) => Promise<ThreadTodoProjectCandidate[]>) | undefined;
const todoBeforeWrite = new AsyncLocalStorage<() => void>();

/** Runs an owner to-do mutation with a live pre-write guard (e.g. authority recheck) after async lookups. */
export function runWithTodoBeforeWrite<T>(beforeWrite: () => void, work: () => Promise<T>): Promise<T> {
  return todoBeforeWrite.run(beforeWrite, work);
}
/**
 * Says why a thread may not offer a merge for a pull request yet, or nothing
 * when it may. Set by the PR review-offer coordinator; see
 * docs/pr-review-readiness.md.
 */
type MergeOfferGate = (
  thread: { backend: AppServerBackendKind; threadId: string },
  pullRequest: string,
) => Promise<string | undefined>;
let mergeOfferGate: MergeOfferGate | undefined;

export function setThreadTodoMergeOfferGate(gate: MergeOfferGate | undefined): void {
  mergeOfferGate = gate;
}

async function resolveReviewPullRequestNumber(
  registry: Pick<DesktopBackendRegistry, "canonicalizeNavigationPullRequests">,
  thread: Pick<ThreadTodo, "backend" | "threadId">,
  cwd: string | undefined,
  number: number,
): Promise<string> {
  const [stored = []] = getDesktopOverlayStore().readNavigationPullRequests([thread]);
  const prs = stored.length ? await registry.canonicalizeNavigationPullRequests(stored) : [];
  const attached = new Map<string, string>();
  for (const pr of prs) {
    if (typeof pr?.url === "string" && parsePrRefFromUrl(pr.url)?.number === number) {
      const normalized = normalizePullRequestUrl(pr.url);
      attached.set(normalized.toLowerCase(), normalized);
    }
  }
  if (attached.size > 1) {
    throw new ThreadTodoError("invalid_arguments", `PR #${number} matches multiple attached PRs. Pass its full github.com URL.`);
  }
  const attachedUrl = attached.values().next().value;
  if (attachedUrl) return attachedUrl;

  if (cwd && Number.isSafeInteger(number)) {
    const repo = await resolveGitHubRepoForCheckoutAction(cwd);
    if (repo) {
      const url = buildPullRequestReferenceUrl({ provider: repo.host, org: repo.owner, repo: repo.repo, number });
      const pr = await new GithubPrFetcher().fetchPullRequestByUrl({ cwd, url });
      if (pr) return pr.url;
    }
  }
  throw new ThreadTodoError("invalid_arguments", `Could not resolve PR #${number} from this thread's attachments or repository. Pass its full github.com URL.`);
}

export function getThreadTodoService(): ThreadTodoService {
  if (!service) {
    const dependencies = createThreadDependencyStorage();
    service = new ThreadTodoService({
      store: createThreadTodoStorage(),
      readCiApprovals: (todo, id) => ciApprovalsForDependency(dependencies.get(todo.backend, todo.threadId, id), () => ({
        githubEnterpriseHosts: getDesktopSettingsService().resolveGithubEnterpriseHosts(),
      })),
      defaultMergeMethod: () =>
        readDefaultMergeMethod?.() ?? DEFAULT_THREAD_TODO_MERGE_METHOD,
    });
  }
  return service;
}

/** This owner's live open cards. Installed with the runtime. */
export function getThreadTodoFeed(): ThreadTodoFeed {
  if (!feed) throw new Error("To-dos are not available yet.");
  return feed;
}

export function disposeThreadTodoService(): void {
  feed = null;
  unsubscribeArchive?.();
  unsubscribeArchive = undefined;
  readDefaultMergeMethod = undefined;
  listProjectCandidates = undefined;
  service = null;
  resetThreadReviewServiceForTests();
}

export function resetThreadTodoServiceForTests(): void {
  disposeThreadTodoService();
}

/**
 * The projects a card's project menu offers. Empty before install. A failed
 * listing rejects, so the menu says so instead of showing no projects.
 */
export async function listThreadTodoProjects(key?: string): Promise<ThreadTodoProject[]> {
  return threadTodoProjectChoices(await (listProjectCandidates?.(key) ?? []), true);
}

/** The local Directories rows a card's project can match. Empty before install. */
export async function listThreadTodoProjectCandidates(key?: string): Promise<ThreadTodoProjectCandidate[]> {
  return await (listProjectCandidates?.(key) ?? []);
}

/**
 * The operator's pick from a card's project menu. A key the sidebar no
 * longer lists is refused rather than kept as a stale label, and so is any
 * pick on a review or merge card, whose project is fixed.
 */
export async function setThreadTodoProject(
  params: { id: string; projectKey: string | null; seenUpdatedAt?: number; beforeWrite?: () => void },
  deps: {
    todos?: Pick<ThreadTodoService, "get" | "update">;
    listProjects?: () => Promise<ThreadTodoProject[]>;
  } = {},
): Promise<ThreadTodo> {
  const todos = deps.todos ?? getThreadTodoService();
  const todo = todos.get(params.id);
  if (todo.action?.type === "start_thread" && todo.action.directorDestination) {
    throw new ThreadTodoError("invalid_arguments", "This card is for its named project and machine.");
  }
  if (!threadTodoProjectIsChoosable(todo)) {
    throw new ThreadTodoError("invalid_arguments", todo.action?.type === "add_forge_hands_off_rule"
      ? "A hands-off rule card adds the rule to its own thread's project."
      : todo.action?.type === "mark_dependency_done"
      ? "A Waiting on you card releases its own thread's wait."
      : "A review or merge card runs in its own thread's project.");
  }
  if (params.projectKey === null) {
    (params.beforeWrite ?? todoBeforeWrite.getStore())?.();
    return todos.update({ id: params.id, targetProject: null, seenUpdatedAt: params.seenUpdatedAt });
  }
  const projectKey = params.projectKey;
  const projects = deps.listProjects
    ? await deps.listProjects()
    : await listThreadTodoProjects(projectKey);
  const project = projects.find((candidate) => candidate.key === projectKey);
  if (!project) {
    throw new ThreadTodoError("not_found", "That project is no longer in the sidebar.");
  }
  (params.beforeWrite ?? todoBeforeWrite.getStore())?.();
  return todos.update({ id: params.id, targetProject: project, seenUpdatedAt: params.seenUpdatedAt });
}

/**
 * Where a card raised on this thread runs its Start thread, and the project
 * it files under, the way add_todo resolves them. Best effort: a missing
 * workspace or project leaves the card on the thread alone.
 */
export async function readThreadTodoPlacement(
  registry: Pick<DesktopBackendRegistry, "resolveThreadWorkspaceCwd" | "resolveThreadPrimaryDirectory">,
  thread: { backend: AppServerBackendKind; threadId: string },
): Promise<{ cwd?: string; sourceProject?: ThreadTodoProject }> {
  const [cwd, primaryDirectory] = await Promise.all([
    registry.resolveThreadWorkspaceCwd(thread.backend, thread.threadId)
      .catch(() => undefined),
    registry.resolveThreadPrimaryDirectory(thread.backend, thread.threadId)
      .catch(() => undefined),
  ]);
  const key = primaryDirectory ? classifyDirectory(primaryDirectory).key : undefined;
  const projects = key
    ? await (listProjectCandidates?.(key) ?? Promise.resolve([]))
      .catch((): ThreadTodoProjectCandidate[] => [])
    : [];
  const sourceProject = threadTodoProjectForDirectory(primaryDirectory, projects);
  return {
    ...(cwd ? { cwd } : {}),
    ...(sourceProject ? { sourceProject } : {}),
  };
}

/**
 * The merge-method pick for the project a thread's merge belongs to, the one
 * its to-do merge cards use, and how to keep a new pick. The project is the
 * one add_todo files the thread's cards under. Empty when the thread has no
 * project.
 */
export async function readProjectMergeMethodPreference(
  registry: Pick<DesktopBackendRegistry, "resolveThreadPrimaryDirectory">,
  thread: { backend: AppServerBackendKind; threadId: string },
): Promise<{ remembered?: ThreadTodoMergeMethod; remember?: (method: ThreadTodoMergeMethod) => void }> {
  const directory = await registry.resolveThreadPrimaryDirectory(thread.backend, thread.threadId)
    .catch(() => undefined);
  // The key comes from the directory alone; the project list adds labels.
  const projectKey = threadTodoProjectForDirectory(directory, [])?.key;
  if (!projectKey) return {};
  const todos = getThreadTodoService();
  const remembered = todos.projectMergeMethod(projectKey);
  return {
    ...(remembered ? { remembered } : {}),
    remember: (method) => {
      // Open merge cards relabel from a pick that changed no card.
      if (todos.rememberProjectMergeMethod(projectKey, method)) feed?.mergeMethodsChanged();
    },
  };
}

/**
 * Raises a started thread's plan card on this owner, filed where add_todo
 * would file a card the thread raised itself.
 */
export async function raiseThreadTodoPlan(
  registry: Pick<DesktopBackendRegistry, "resolveThreadWorkspaceCwd" | "resolveThreadPrimaryDirectory">,
  thread: { backend: AppServerBackendKind; threadId: string },
  plan: ThreadTodoPlan,
  todos: Pick<ThreadTodoService, "raisePlan"> = getThreadTodoService(),
  beforeWrite?: () => void,
  mayReplace?: (open: ThreadTodo) => boolean,
): Promise<ThreadTodo> {
  const placement = await readThreadTodoPlacement(registry, thread);
  (beforeWrite ?? todoBeforeWrite.getStore())?.();
  return todos.raisePlan({ ...thread, ...placement, plan, ...(mayReplace ? { mayReplace } : {}) });
}

/** A peer's plan cards, through `threadTodos.raisePlan`. */
export type ThreadTodoPeerPlans = {
  /** The peer advertises `thread_todo_plan`. */
  supports: (instanceId: string) => boolean;
  raise: (instanceId: string, request: RaiseThreadTodoPlanRequest) => Promise<unknown>;
};

/** Registers a card's Continue After wait on a locally started child thread. */
export type ThreadTodoContinueAfterRegistrar = (params: {
  backend: AppServerBackendKind;
  threadId: string;
  continueAfter: ResolvedInitialThreadContinueAfter;
}) => Promise<void>;

export async function resolveExactTodoProject(
  federation: PwrAgentFederationHandler,
  context: PwrAgentFederationContext,
  instanceId: string,
  projectKey: string,
): Promise<{
  project: ThreadTodoProject;
  destination: DirectorTodoDestination;
  backend?: AppServerBackendKind;
  backends?: ListInstanceProjectsResult["backends"];
}> {
  const response = await federation({ operation: "list_instance_projects", context, args: { instanceId, projectKey } });
  if (!response.ok) throw new ThreadTodoError("invalid_arguments", response.error.message);
  const listed = response.data as ListInstanceProjectsResult;
  const row = findExactThreadTodoProject(listed.projects, projectKey);
  if (!row || listed.instanceId !== instanceId || !listed.complete || listed.nextCursor) {
    throw new ThreadTodoError("invalid_arguments", "The named project is unavailable on that machine.");
  }
  return {
    project: { key: row.key, label: row.label, path: row.path, ...projectRepositoryFields(row) },
    destination: { instanceId, instanceLabel: listed.instanceLabel, isLocal: listed.isLocal },
    backend: row.backend,
    backends: listed.backends,
  };
}

export function addReviewNextStepCard(
  todos: ThreadTodoService, thread: ReviewAutoFixThread, placement: Awaited<ReturnType<typeof readThreadTodoPlacement>>,
  detail: string, step: string, key?: string,
) {
  try {
    todos.add({
      ...thread, ...placement,
      input: {
        ...(key && { key }), title: "Send the next step after review", detail,
        action: { type: "send_message", prompt: step, target: { ...thread } },
      },
    });
  } catch (error) {
    threadTodoLog.warn("could not save a review's next step", { threadId: thread.threadId, error: String(error) });
    throw new Error("The review's next step could not be saved.", { cause: error });
  }
}

/**
 * Connects the service to the registry: the agent tools raise cards through
 * it, and its main-process actions run through the registry, gh, and the
 * federation tools for a peer.
 */
export function installThreadTodoRuntime(params: {
  registry: DesktopBackendRegistry;
  broadcast: (
    event: ThreadTodosChangedEvent,
    options?: {
      skipNativeInvalidation?: boolean;
      nativeOnly?: boolean;
      feedEpoch?: string;
      feedRevision?: number;
    },
  ) => void;
  /** The local Directories lens rows, for naming and filing projects. */
  listProjects: (key?: string) => Promise<ThreadTodoProjectCandidate[]>;
  readReviewStackHold?: ReviewAutoFixDispatcherDeps["readStackHold"];
  canonicalizePrKey?: (key: string) => string;
  /** `[git] default_merge_method`. */
  readDefaultMergeMethod: () => ThreadTodoMergeMethod;
  /** The federation agent tools, which start threads on peers. */
  federation?: PwrAgentFederationHandler;
  /** The same tools sending one message origin, for a card's peer start. */
  federationWithOrigin?: (messageOrigin: AppServerThreadMessageOrigin, program?: CyberAccessProgram) => PwrAgentFederationHandler;
  /** Plan cards for threads started on a peer. */
  peerPlans?: ThreadTodoPeerPlans;
  /** Registers `action.continueAfter` on threads started on this machine. */
  registerContinueAfter?: ThreadTodoContinueAfterRegistrar;
  /** True when a picked federation instance id names this machine. */
  isLocalInstance?: (instanceId: string) => boolean;
  /** What the live card feed reads besides the services, and where it publishes. */
  feed: Pick<ThreadTodoFeedSource, "loadOwners" | "managedThreadKeys"> & {
    onDelta: (delta: ThreadTodoFeedDelta) => void;
  };
}): void {
  const { registry, listProjects, federation } = params;
  const todos = getThreadTodoService();
  const reviews = getThreadReviewService();
  feed = new ThreadTodoFeed({
    readOpenCards: (scope) => [
      ...todos.list({ ...scope, status: "open" }),
      ...reviews.list({ ...scope, status: "open" }).map(threadReviewTodo),
    ],
    loadOwners: params.feed.loadOwners,
    managedThreadKeys: params.feed.managedThreadKeys,
    withDispatchDefaults: async (cards) => {
      const withDefaults = await todos.withDispatchDefaults(cards);
      const needsRepositoryHydration = withDefaults.some((todo) =>
        (todo.sourceProject && !todo.sourceProject.repositoryKey)
        || (todo.targetProject && !todo.targetProject.repositoryKey),
      );
      if (!needsRepositoryHydration) return withDefaults;
      return hydrateThreadTodosProjectIdentity(withDefaults, await listProjects().catch(() => []));
    },
    mergeMethods: () => todos.mergeMethodPreferences(),
    onNoOpenCardDiff: (scope) => {
      broadcastWithFeed(scope ? { ...scope, at: Date.now() } : { at: Date.now() }, { nativeOnly: true });
    },
  }, params.feed.onDelta);
  const liveFeed = feed;
  const broadcastWithFeed = (
    event: ThreadTodosChangedEvent,
    options?: { skipNativeInvalidation?: boolean; nativeOnly?: boolean },
  ): void => {
    if (!liveFeed.isLive && !options?.skipNativeInvalidation && !options?.nativeOnly) {
      params.broadcast(event);
      return;
    }
    params.broadcast(event, {
      ...options,
      feedEpoch: liveFeed.epoch,
      feedRevision: liveFeed.currentRevision,
    });
  };
  // Markers stay for viewers that predate the feed and for review details.
  const changed = (event: ThreadTodosChangedEvent): void => {
    broadcastWithFeed(event, { skipNativeInvalidation: liveFeed.isLive });
    liveFeed.cardsChanged(event.backend === undefined ? undefined
      : { backend: event.backend, threadId: event.threadId });
  };
  setThreadReviewBroadcast(changed);
  // Tracking a review is a side effect of reading or finishing a new one. A review
  // that cannot be recorded must not fail the thread read or the event.
  const importReview = (
    identity: ThreadReviewIdentity,
    entry: AppServerThreadReviewEntry,
    source: "live" | "replay" = "replay",
    onFailure?: () => void,
  ): ThreadReview | undefined => {
    try {
      return reviews.importEntry(identity, entry, source);
    } catch (error) {
      onFailure?.();
      threadTodoLog.warn("could not track a completed review", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  };
  const raiseNextStepCard = (thread: ReviewAutoFixThread, reason: string, step: string) => {
    void readThreadTodoPlacement(registry, thread).then(placement => addReviewNextStepCard(todos, thread, placement, reason, step))
      .catch((error) => threadTodoLog.warn("could not raise a review's next step", { threadId: thread.threadId, error: String(error) }));
  };
  // A review started with auto-fix hands its open findings to the thread's
  // own agent as soon as it lands. Its own queue turn takes precedence over
  // pending messages at the review-to-fix boundary.
  const reviewAutoFix = getReviewAutoFixArming();
  reviewAutoFix.onStepUnsent = (thread, step) =>
    raiseNextStepCard(thread, "The review ended without reporting a result, so its next step was not sent.", step);
  const reviewAutoFixRuns = getReviewAutoFixRuns();
  // Viewers read the armed reviews and each run from the owner; a change
  // reaches them on the to-do change event they already reload on.
  setReviewAutoFixListener((thread) => broadcastWithFeed({ ...thread, at: Date.now() }));
  // Someone settling a finding has taken the review on, so a failed send no
  // longer needs saying.
  reviews.setOnUpdated((review) => {
    reviewAutoFixRuns.record(review, review.id, { kind: "reviewUpdated", at: Date.now() });
    if (!reviewAutoFixMessage(review)) {
      reviewAutoFixDispatcher.wake(review);
    }
  });
  const reviewAutoFixDispatcher = new ReviewAutoFixDispatcher({
    getReview: (id) => reviews.get(id),
    isThreadArchived: (thread) => registry.getThreadInfo(thread)?.archived === true,
    readStackHold: params.readReviewStackHold,
    threadHasActiveTurn: registry.getActiveTurnForThread
      ? (thread) => registry.getActiveTurnForThread(thread) !== undefined
      : undefined,
    suspendDispatch: registry.suspendTurnQueueDispatch
      ? (thread) => registry.suspendTurnQueueDispatch(thread)
      : undefined,
    submitTurn: (request) => registry.submitTurn(request),
    submitTurnIfIdle: (request) => registry.submitTurnIfIdle(request),
    recordRun: (thread, reviewId, event) => reviewAutoFixRuns.record(thread, reviewId, event),
    onHeld: (thread, reason) => threadTodoLog.debug("review Auto-fix held", { threadId: thread.threadId, reason }),
    onContinuationBlocked: raiseNextStepCard,
    onSendFailed: (thread, error) => threadTodoLog.warn("could not send a review's auto-fix", { error, threadId: thread.threadId }),
  });
  setReviewFixNextSteps((thread) => reviewAutoFixDispatcher.nextSteps(thread));
  readDefaultMergeMethod = params.readDefaultMergeMethod;
  todos.setOnChanged(changed);
  todos.setRunners(createThreadTodoRunners({
    registry,
    federation,
    ...(params.federationWithOrigin ? { federationWithOrigin: params.federationWithOrigin } : {}),
    listProjects,
    plans: {
      raiseHere: (thread, plan) => raiseThreadTodoPlan(registry, thread, plan, todos),
      ...(params.peerPlans ? { peer: params.peerPlans } : {}),
    },
    ...(params.registerContinueAfter ? { registerContinueAfter: params.registerContinueAfter } : {}),
    ...(params.isLocalInstance ? { isLocalInstance: params.isLocalInstance } : {}),
  }));
  todos.setDispatchSettingsReader(async (thread) => {
    const settings = await registry.readThreadHandoffSettings(thread);
    const threadSpeed = {
      ...optional("serviceTier", settings.serviceTier),
      ...optional("fastMode", settings.fastMode),
    };
    return {
      thread: {
        backend: thread.backend,
        ...(settings.model !== undefined ? { model: settings.model } : {}),
        ...(settings.reasoningEffort !== undefined ? { reasoningEffort: settings.reasoningEffort } : {}),
      },
      ...(getOptionalOwnerHostServices()?.runtimePolicy && localMemberRole() === "contained"
        ? { startThroughViewer: true as const } : {}),
      ...(Object.keys(threadSpeed).length > 0 ? { threadSpeed } : {}),
      ...(settings.parentThread ? { threadParent: settings.parentThread } : {}),
      ...(settings.executionMode !== undefined ? { threadExecutionMode: settings.executionMode } : {}),
    };
  });
  // An archived thread's cards have nothing left to act on.
  unsubscribeArchive?.();
  const unsubscribeEvents = registry.onEvent((event) => {
    if (event.federationTarget?.scope === "remote") return;
    // Owner membership, titles, PR attachments and dispatch defaults.
    liveFeed.handleBackendEvent(event);
    if (event.notification.method === "navigation/providerThreads/refreshed") {
      // Discovery and authentication recovery can make persisted owners
      // available without changing a card. The inventory spans backends.
      reviewAutoFixDispatcher.wake();
      broadcastWithFeed({ at: Date.now() });
      return;
    }
    let handledTerminalTurn = false;
    if (event.notification.method === "turn/completed"
      || event.notification.method === "turn/failed"
      || event.notification.method === "turn/cancelled") {
      handledTerminalTurn = true;
      const { threadId, turnId } = event.notification.params;
      const endedTurnIds = new Set<string>();
      if (typeof turnId === "string") endedTurnIds.add(turnId);
      if (typeof event.relatedReviewTurnId === "string") endedTurnIds.add(event.relatedReviewTurnId);
      for (const endedTurnId of endedTurnIds) {
        reviewAutoFix.turnEnded({ backend: event.backend, threadId }, endedTurnId, event.notification.method === "turn/completed");
      }
      reviewAutoFixDispatcher.onTurnEnded({ backend: event.backend, threadId }, endedTurnIds);
    }
    const status = event.notification.method === "thread/status/changed" ? event.notification.params.status : undefined;
    const queueStatus = event.notification.method === "thread/turnQueue/updated" ? event.notification.params.status : undefined;
    const queueEnded = queueStatus === "terminal" || queueStatus === "cancelled" || queueStatus === "failed";
    if (event.notification.method === "pullRequest/status/updated") {
      reviewAutoFixDispatcher.wakeForPullRequest(event.notification.params.prKey, event.navigationPullRequestKeyAliases);
    } else if (event.notification.method === "thread/stackHold/updated") {
      const { threadId } = event.notification.params;
      if (threadId) reviewAutoFixDispatcher.wakeForStackOperation({ backend: event.backend, threadId });
      else reviewAutoFixDispatcher.wake();
    } else if (event.notification.method === "thread/pullRequests/updated") {
      reviewAutoFixDispatcher.wake({ backend: event.backend, threadId: event.notification.params.threadId });
    } else if (!handledTerminalTurn && (event.notification.method === "thread/lock/updated"
      || (status && typeof status === "object" && "type" in status && status.type === "idle")
      || queueEnded)) {
      const threadId = "threadId" in event.notification.params && typeof event.notification.params.threadId === "string"
        ? event.notification.params.threadId : undefined;
      const thread = threadId ? { backend: event.backend, threadId } : undefined;
      if (queueEnded && thread) reviewAutoFixDispatcher.onThreadAvailable(thread);
      else reviewAutoFixDispatcher.wake(thread);
    }
    const completed = completedThreadReview(event);
    if (completed) {
      const review = importReview(completed.identity, completed.entry, "live");
      const resolvedReviewTurnId = completed.turnId
        ? registry.resolveReviewTurnId?.({ ...completed.identity, turnId: completed.turnId })
        : undefined;
      const reviewTurnId = resolvedReviewTurnId ?? completed.turnId;
      reviewAutoFix.takeOnCompletion(completed.identity, completed.turnId, resolvedReviewTurnId, (text, autoFix, requestedBy) => {
        if (review) reviewAutoFixDispatcher.onSuccessfulReview(review, reviewTurnId, text, autoFix, requestedBy);
      }, (requestedBy) => {
        if (review) reviewAutoFixDispatcher.onReviewLanded(review.id, completed.identity, reviewTurnId, requestedBy);
      });
    }
    const autoFixQueue = reviewAutoFixQueueEvent(event);
    if (autoFixQueue) {
      reviewAutoFixDispatcher.onFixQueue(
        autoFixQueue.thread, autoFixQueue.reviewId, autoFixQueue.status, autoFixQueue.terminalStatus,
      );
      reviewAutoFixRuns.record(autoFixQueue.thread, autoFixQueue.reviewId, {
        kind: "queue", status: autoFixQueue.status, at: Date.now(),
        ...(autoFixQueue.errorMessage ? { errorMessage: autoFixQueue.errorMessage } : {}),
      });
    }
    const reported = reportedThreadReviewOutcomes(event);
    if (reported) {
      try {
        reviews.applyReportedOutcomes(reported.identity, reported.sourceKey, reported.outcomes, params.canonicalizePrKey);
      } catch (error) {
        threadTodoLog.warn("could not record reported review outcomes", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (event.notification.method === "thread/pullRequests/updated"
      || event.notification.method === "thread/unarchived"
      || event.notification.method === "thread/name/updated"
      || event.notification.method === "thread/modelSettings/updated") {
      broadcastWithFeed({ backend: event.backend, threadId: event.notification.params.threadId, at: Date.now() });
    }
    if (event.notification.method !== "thread/archived") return;
    const archivedThread = { backend: event.backend, threadId: event.notification.params.threadId };
    reviewAutoFix.onThreadArchived(archivedThread);
    reviewAutoFixDispatcher.onThreadArchived(archivedThread);
    try {
      todos.dismissOpenForThread({
        backend: event.backend,
        threadId: event.notification.params.threadId,
      });
      for (const review of reviews.list({ backend: event.backend, threadId: event.notification.params.threadId }, { includeDetached: true })) {
        reviews.update({ id: review.id, status: "dismissed", note: "Thread archived." }, "system");
      }
    } catch (error) {
      threadTodoLog.warn("could not dismiss an archived thread's to-dos", {
        error: error instanceof Error ? error.message : String(error),
        threadId: event.notification.params.threadId,
      });
    } finally {
      // Ownership and titles are read-time projections too. Refresh even when
      // no tracked row changed (for example, an already archived legacy card).
      broadcastWithFeed({ backend: event.backend, threadId: event.notification.params.threadId, at: Date.now() });
    }
  });
  unsubscribeArchive = () => {
    unsubscribeEvents();
    reviewAutoFixDispatcher.dispose();
  };
  // A model the catalog does not list would start the handoff on the
  // default model without a word, so a card's model is settled when the
  // card is written. See resolveThreadTodoModel.
  const settleModel = async (
    thread: { backend: AppServerBackendKind; threadId: string },
    requested: { backend?: AppServerBackendKind; model?: string; reasoningEffort?: string },
  ): Promise<{ model?: string; reasoningEffort?: string }> => {
    if (!requested.backend && !requested.model && !requested.reasoningEffort) return {};
    const backend = requested.backend ?? thread.backend;
    const options = requested.backend
      ? await readThreadTodoDestinationCatalog(registry, backend)
      : await registry.readBackendModelOptions(backend).catch((error: unknown) => {
        threadTodoLog.warn("could not read models for a to-do", {
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      });
    // Only same-provider handoffs inherit the source model and effort.
    const threadModel = requested.model || backend !== thread.backend
      ? undefined
      : (await registry.readThreadHandoffSettings({
        backend: thread.backend,
        threadId: thread.threadId,
      }).catch(() => undefined))?.model;
    const model = requested.model ?? (backend !== thread.backend
      ? defaultModelOption(backend, options)?.id
      : undefined);
    const resolved = resolveThreadTodoModel(options, { ...requested, model }, threadModel, { requireCatalog: requested.backend !== undefined, backend });
    if (!resolved.ok) {
      throw new ThreadTodoError("invalid_arguments", resolved.message);
    }
    return { model: resolved.model, reasoningEffort: resolved.reasoningEffort };
  };
  // The same check against the catalog of the machine a card is pinned to.
  const settlePeerModel = async (
    thread: { backend: AppServerBackendKind; threadId: string },
    exact: Awaited<ReturnType<typeof resolveExactTodoProject>>,
    requested: { backend?: AppServerBackendKind; model?: string; reasoningEffort?: string },
  ): Promise<ThreadTodoModelSettings> => {
    const { model, reasoningEffort } = requested;
    const backend = requested.backend ?? thread.backend;
    const entry = exact.backends?.find((option) => option.backend === backend);
    if (!entry) {
      throw new ThreadTodoError("invalid_arguments", `Cannot verify ${backend} on ${exact.destination.instanceLabel}.`);
    }
    const models = entry.modelOptions ?? entry.models.map((id) => ({ id }));
    // An effort named alone runs on the model the card inherits, when this
    // machine has it.
    const inherited = reasoningEffort && !model && backend === thread.backend
      ? (await registry.readThreadHandoffSettings({ backend: thread.backend, threadId: thread.threadId })
        .catch(() => undefined))?.model
      : undefined;
    const resolved = resolveThreadTodoModel({ models }, { model, reasoningEffort },
      findOfferedModelOption(models, inherited)?.id ?? entry.defaultModel,
      { backend, requireCatalog: Boolean(model || reasoningEffort) });
    if (!resolved.ok) throw new ThreadTodoError("invalid_arguments", resolved.message);
    return { backend, ...optional("model", resolved.model), ...optional("reasoningEffort", resolved.reasoningEffort) };
  };
  const listProjectsForTodo = (): Promise<ThreadTodoProjectCandidate[]> =>
    listProjects().catch((error: unknown) => {
      threadTodoLog.warn("could not list projects for a to-do", {
        error: error instanceof Error ? error.message : String(error),
      });
      return [] as ThreadTodoProjectCandidate[];
    });
  listProjectCandidates = listProjects;
  const matchProject = (
    query: string,
    projects: readonly ThreadTodoProjectCandidate[],
  ): ThreadTodoProject => {
    const match = matchThreadTodoProject(query, projects);
    if (!match.ok) {
      throw new ThreadTodoError("invalid_arguments", match.message);
    }
    return match.project;
  };
  const resolveContinueAfter = (
    thread: { backend: AppServerBackendKind; threadId: string },
    spec: InitialThreadContinueAfter,
  ): ResolvedInitialThreadContinueAfter => {
    const resolved = resolveInitialThreadContinueAfter(spec, {
      ...thread,
      title: registry.getThreadInfo?.(thread)?.title,
    });
    return {
      ...resolved,
      conditions: resolved.conditions.map((condition) => {
        if (condition.title || !isThreadDependencyLocalThreadCondition(condition)) return condition;
        const title = registry.getThreadInfo?.({
          backend: condition.backend,
          threadId: condition.threadId,
        })?.title?.trim();
        return title ? { ...condition, title: truncateThreadDependencyTitle(title) } : condition;
      }),
    };
  };
  const settleAddInput = async (
    thread: { backend: AppServerBackendKind; threadId: string },
    input: AddThreadTodoInput,
  ): Promise<AddThreadTodoInput> => {
    const action = input.action;
    if (action?.type === "send_message") {
      // Discovery failures stay best effort, but a known archived destination
      // must not become a card the operator cannot send.
      const target = await Promise.resolve()
        .then(() => registry.locateThreadTodoMessageTarget(thread, action.target))
        .catch((error: unknown) => {
          if (error instanceof ThreadTodoError) throw error;
          return action.target;
        });
      return target === action.target ? input : { ...input, action: { ...action, target } };
    }
    if (action?.type !== "start_thread") return input;
    const { model, reasoningEffort } = await settleModel(thread, action);
    const { model: _model, reasoningEffort: _effort, continueAfter, ...rest } = action;
    return {
      ...input,
      action: {
        ...rest,
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(continueAfter ? { continueAfter: resolveContinueAfter(thread, continueAfter) } : {}),
      },
    };
  };
  const loadLegacyParents = async (): Promise<LegacyParentResolver> => {
    // Index the complete local inventory once, only for pre-backend links.
    type Candidate = { id: string; source: AppServerBackendKind; parentThreadId?: string };
    const byId = new Map<string, Map<string, Candidate>>();
    for (const { id, source, federation, archivedAt } of await params.feed.loadOwners()) {
      if (federation || archivedAt !== undefined) continue;
      const candidates = byId.get(id) ?? new Map<string, Candidate>();
      candidates.set(buildThreadIdentityKey(source, id), { id, source });
      byId.set(id, candidates);
    }
    return (child, parentThreadId) => {
      const candidates = byId.get(parentThreadId);
      if (!candidates) return undefined;
      const key = resolveThreadParentKey<Candidate>({
        id: child.threadId, source: child.backend, parentThreadId,
      }, candidates);
      return key ? candidates.get(key)?.source : undefined;
    };
  };
  // Batch only requests queued before the inventory starts. A later request
  // must see new providers and newly ambiguous IDs, even while a read runs.
  let batch: Promise<LegacyParentResolver> | undefined;
  registry.setPwrAgentThreadTodoHandler({
    loadLegacyParentResolver: () => batch ??= Promise.resolve().then(() => {
      batch = undefined;
      return loadLegacyParents();
    }),
    readParentSnapshot: (inspect) => getDesktopOverlayStore().readThreadParentSnapshot(inspect),
    reviews: {
      record: async (identity, input) => {
        const [cwd, directory, projects] = await Promise.all([
          registry.resolveThreadWorkspaceCwd(identity.backend, identity.threadId).catch(() => undefined),
          registry.resolveThreadPrimaryDirectory(identity.backend, identity.threadId).catch(() => undefined),
          listProjectsForTodo(),
        ]);
        const project = threadTodoProjectForDirectory(directory, projects);
        const workspacePath = cwd ?? project?.path;
        return reviews.record(identity, {
          ...input,
          ...(workspacePath ? { context: {
            workspacePath,
            ...(project ? { projectLabel: project.label, repositoryPath: project.path } : {}),
          } } : {}),
        });
      },
      list: (identity, status) => reviews.list({ ...identity, status }),
      contextFor: (identity, id) => reviews.contextFor(identity, id),
      hasMatchingReview: (identity, matches) => reviews.hasMatchingReview(identity, matches),
      update: (identity, request, context) => {
        // A deferral names a card this thread raised; the lookup refuses any other.
        let todo: { id: string; title: string } | undefined;
        if (request.todoId) {
          let card: ThreadTodo;
          try {
            card = todos.findForThread({ ...identity, id: request.todoId });
          } catch (error) {
            if (!(error instanceof ThreadTodoError)) throw error;
            throw new ThreadReviewError("not_found", "No to-do card with that todoId belongs to this thread.");
          }
          // A closed card tracks nothing; the finding would leave every queue.
          if (card.status !== "open") {
            throw new ThreadReviewError("conflict", "That to-do card is closed. Defer the finding to an open card.");
          }
          todo = card;
        }
        return reviews.updateWithOutcome(request, "agent", identity, todo && { id: todo.id, title: todo.title }, context?.beforeAddressingFinding);
      },
    },
    importReviews: (identity, entries) => {
      const failed: string[] = [];
      for (const entry of entries) importReview(identity, entry, "replay", () => { failed.push(entry.id); });
      return failed;
    },
    update: async (context, target, input) => {
      const current = todos.findForThread({ ...context, ...target });
      let action: ThreadTodoActionPatch | undefined = input.action;
      const touchesModel = action
        && (action.backend !== undefined || action.model !== undefined || action.reasoningEffort !== undefined);
      if (action && touchesModel && current.action?.type === "start_thread") {
        // Check the pair the card will hold, not just the changed half: a
        // new model may not offer the effort the card already names.
        const model = action.model === undefined
          ? current.action.model
          : action.model ?? undefined;
        const reasoningEffort = action.reasoningEffort === undefined
          ? current.action.reasoningEffort
          : action.reasoningEffort ?? undefined;
        const backend = action.backend === undefined ? current.action.backend : action.backend ?? undefined;
        const pin = current.action.directorDestination;
        let settled: { model?: string; reasoningEffort?: string };
        if (pin && !pin.isLocal) {
          if (!federation || !current.targetProject) {
            throw new ThreadTodoError("not_found", "The pinned destination is unavailable.");
          }
          const exact = await resolveExactTodoProject(federation, context, pin.instanceId, current.targetProject.key);
          if (exact.destination.isLocal || pinnedRepositoryChanged(current.targetProject, exact.project)) {
            throw new ThreadTodoError("conflict", "The pinned repository changed. Review a new proposal before editing.");
          }
          const peer = await settlePeerModel(current, exact, { backend, model, reasoningEffort });
          settled = peer;
          if (peer.model || peer.reasoningEffort) action = { ...action, backend: peer.backend };
        } else {
          settled = await settleModel(current, { backend, model, reasoningEffort });
        }
        action = {
          ...action,
          model: settled.model ?? null,
          reasoningEffort: settled.reasoningEffort ?? null,
        };
      }
      if (action?.continueAfter && current.action?.type === "start_thread") {
        action = {
          ...action,
          continueAfter: resolveContinueAfter(context, action.continueAfter),
        };
      }
      let targetProject: ThreadTodoProject | null | undefined;
      if (input.project === null) {
        targetProject = null;
      } else if (input.project !== undefined) {
        targetProject = matchProject(input.project, await listProjectsForTodo());
      }
      return todos.update({
        draftsOnly: context.draftsOnly,
        id: current.id,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.detail !== undefined ? { detail: input.detail } : {}),
        ...(input.items !== undefined ? { items: input.items } : {}),
        ...(input.prerequisites !== undefined ? { prerequisites: input.prerequisites } : {}),
        ...(input.check ? { check: input.check } : {}),
        ...(input.uncheck ? { uncheck: input.uncheck } : {}),
        ...(targetProject !== undefined ? { targetProject } : {}),
        ...(action ? { action } : {}),
      });
    },
    add: async (context, rawInput) => {
      if (registry.isPrivateDirectorWorker(context.backend, context.threadId)) {
        const action = rawInput.action;
        if (!federation || !registry.canDirectorOpenThread(context) || !rawInput.instanceId || !rawInput.project
          || action?.type !== "start_thread" || !action.executionMode || action.continueAfter) {
          throw new ThreadTodoError("invalid_arguments", "Director can only propose a higher-access start card for an exact project and machine.");
        }
        const mode = await registry.resolveAgentCallerExecutionMode(context);
        if (checkAgentAccessRequest(mode, action)?.code !== "forbidden") {
          throw new ThreadTodoError("invalid_arguments", "Use the project's normal start path when Director has sufficient access.");
        }
        const { project, destination, backend } = await resolveExactTodoProject(federation, context, rawInput.instanceId, rawInput.project);
        if (!registry.canDirectorOpenThread(context)) {
          throw new ThreadTodoError("conflict", "The Director turn has ended.");
        }
        const { continueAfter: _continueAfter, ...proposal } = action;
        return todos.addDirectorAccessProposal({
          project, destination, input: rawInput, action: { ...proposal, backend: action.backend ?? backend },
        });
      }
      if (rawInput.instanceId) {
        const action = rawInput.action;
        if (!federation || !rawInput.project || action?.type !== "start_thread" || action.placement === "sub_thread") {
          throw new ThreadTodoError("invalid_arguments", "For a machine-specific start_thread card, pass an exact project key from list_instance_projects and use top-level placement.");
        }
        const exact = await resolveExactTodoProject(federation, context, rawInput.instanceId, rawInput.project);
        const { project, destination } = exact;
        // Naming the machine changes where the thread starts, not what it
        // inherits. The project's own provider never replaces the raising
        // thread's. A model named alone is for that provider, and a peer
        // start carries a card's model only along with its provider.
        let settled: AddThreadTodoAction | undefined = action;
        if (destination.isLocal) {
          settled = (await settleAddInput(context, rawInput)).action;
        } else if (action.backend || action.model || action.reasoningEffort) {
          // A peer that could not list its providers cannot refute the
          // proposal; it validates the pair itself before creating the thread.
          settled = { ...action, ...(exact.backends
            ? await settlePeerModel(context, exact, action)
            : { backend: action.backend ?? context.backend }) };
        }
        if (settled?.type !== "start_thread") throw new Error("Expected a start_thread action.");
        // Keep the raising thread as owner. Reuse the exact destination on
        // the wire, never a caller-provided path or a synthetic Director ID.
        return todos.add({
          ...context, targetProject: project,
          input: { ...rawInput, action: { ...settled, directorDestination: destination, placement: "top_level" } },
        });
      }
      let input = await settleAddInput(context, rawInput);
      if (input.action?.type === "merge_pull_request" && mergeOfferGate && !context.bypassMergeOfferGate) {
        // A gate that cannot read the PR does not block the card.
        const refusal = await mergeOfferGate(
          { backend: context.backend, threadId: context.threadId },
          input.action.pullRequest,
        ).catch(() => undefined);
        if (refusal) throw new ThreadTodoError("conflict", refusal);
      }
      const [cwd, primaryDirectory, projects] = await Promise.all([
        registry.resolveThreadWorkspaceCwd(context.backend, context.threadId)
          .catch(() => undefined),
        registry.resolveThreadPrimaryDirectory(context.backend, context.threadId)
          .catch(() => undefined),
        listProjectsForTodo(),
      ]);
      const action = input.action;
      if (action?.type === "start_review" && action.pullRequest && /^[1-9]\d*$/.test(action.pullRequest)) {
        const pullRequest = await resolveReviewPullRequestNumber(registry, context, cwd, Number(action.pullRequest));
        input = { ...input, action: { ...action, pullRequest } };
      }
      const targetProject = input.project
        ? matchProject(input.project, projects)
        : undefined;
      return todos.add({
        ...context,
        cwd,
        sourceProject: threadTodoProjectForDirectory(primaryDirectory, projects),
        targetProject,
        input,
      });
    },
    list: (context, status) => {
      const cards = todos.list({ ...context, status });
      return context.draftsOnly ? cards.filter(isThreadTodoDraft) : cards;
    },
    resolve: (context, target) =>
      todos.resolveFromThread({ ...context, ...target }),
  });
}

/**
 * The settings a card shows as inherited that a peer's catalog can honor: the
 * provider with its model and effort, then without the effort, then the
 * provider's default model. Undefined leaves the peer's own default.
 */
function inheritedPeerSettings(
  settings: ThreadTodoModelSettings,
  backends: ListInstanceProjectsResult["backends"],
): ThreadTodoModelSettings | undefined {
  const { backend, model, reasoningEffort } = settings;
  const entry = backends?.find((option) => option.backend === backend);
  if (!entry) return undefined;
  const catalog = { models: entry.modelOptions ?? entry.models.map((id) => ({ id })) };
  for (const requested of [{ model, reasoningEffort }, { model }]) {
    const resolved = resolveThreadTodoModel(catalog, requested, entry.defaultModel, { backend, requireCatalog: true });
    if (resolved.ok) {
      return { backend, ...optional("model", resolved.model), ...optional("reasoningEffort", resolved.reasoningEffort) };
    }
  }
  return { backend };
}

/** The registry calls a to-do's Start thread makes. */
export type ThreadTodoRunnerRegistry = Pick<
  DesktopBackendRegistry,
  | "readThreadHandoffSettings" | "readBackendModelOptions" | "listBackends" | "renameThread" | "startThread" | "startTurn"
  | "sendThreadTodoMessage" | "buildThreadTodoMessageOrigin"
>;

/** An explicit card destination must be registered and have a usable catalog. */
async function readThreadTodoDestinationCatalog(
  registry: Pick<ThreadTodoRunnerRegistry, "listBackends" | "readBackendModelOptions">,
  backend: AppServerBackendKind,
) {
  const destination = (await registry.listBackends({ includeUnavailable: true })).backends
    .find((entry) => entry.kind === backend);
  if (!destination) throw new ThreadTodoError("invalid_arguments", `No registered backend named "${backend}".`);
  const catalog = await registry.readBackendModelOptions(backend);
  if (!catalog?.models?.length) {
    throw new ThreadTodoError("invalid_arguments", `Cannot validate models for ${destination.label}: its model catalog is unavailable.`);
  }
  return catalog;
}

/** Saves a hands-off rule card's rule; the owner's app-server service. */
export type ThreadTodoHandsOffRuleWriter = (request: {
  backend: AppServerBackendKind;
  threadId: string;
  repository: string;
  label?: string;
}) => Promise<{ summary: string }>;

let handsOffRuleWriter: ThreadTodoHandsOffRuleWriter | undefined;

/** Installed by the owner services, which hold Forge Automation. */
export function setThreadTodoHandsOffRuleWriter(writer: ThreadTodoHandsOffRuleWriter | undefined): void {
  handsOffRuleWriter = writer;
}

/** Marks a held prerequisite of the card's thread's wait done; the owner's Continue After. */
export type ThreadTodoDependencyMarker = (request: {
  backend: AppServerBackendKind;
  threadId: string;
  dependencyId: string;
  conditionIndex: number;
}) => Promise<{ summary: string }>;

let dependencyMarker: ThreadTodoDependencyMarker | undefined;

/** Installed by the owner services, which hold Continue After. */
export function setThreadTodoDependencyMarker(marker: ThreadTodoDependencyMarker | undefined): void {
  dependencyMarker = marker;
}

/**
 * The main-process actions behind a card's buttons: merging through gh, and
 * starting a thread here or, through the federation tools, on a peer.
 *
 * A started thread is a handoff, so whatever the card leaves unnamed comes
 * from the thread that raised it, as handoff_task does it: its access mode,
 * model, reasoning effort, and speed. Left to startThread, a card with no
 * model ran on the catalog's default model and in Default Access, whatever
 * the raising thread used.
 */
export function createThreadTodoRunners(params: {
  registry: ThreadTodoRunnerRegistry;
  federation?: PwrAgentFederationHandler;
  /**
   * The federation tools with one message origin: a peer start then labels
   * its prompt as the card's. Without it the start carries the default origin.
   */
  federationWithOrigin?: (messageOrigin: AppServerThreadMessageOrigin, program?: CyberAccessProgram) => PwrAgentFederationHandler;
  /**
   * This machine's Directories rows, whose origins find a card's project on
   * a peer that files it under another name.
   */
  listProjects?: (key?: string) => Promise<ThreadTodoProjectCandidate[]>;
  /**
   * Where a card's steps become the started thread's own `plan` card. A
   * start without them, or whose raise fails, sends the prompt alone.
   */
  plans?: {
    raiseHere: (thread: { backend: AppServerBackendKind; threadId: string }, plan: ThreadTodoPlan) => Promise<unknown>;
    peer?: ThreadTodoPeerPlans;
  };
  /** Registers `action.continueAfter` on locally started threads. */
  registerContinueAfter?: ThreadTodoContinueAfterRegistrar;
  /** True when a federation instance id names this machine. */
  isLocalInstance?: (instanceId: string) => boolean;
}): ThreadTodoActionRunners {
  const { registry, federation, plans, registerContinueAfter, isLocalInstance } = params;
  const registerCardContinueAfter = async (
    thread: { backend: AppServerBackendKind; threadId: string },
    continueAfter: ResolvedInitialThreadContinueAfter,
  ): Promise<string | undefined> => {
    if (!registerContinueAfter) {
      return "Continue After is not available on this PwrAgent and was not registered.";
    }
    try {
      await registerContinueAfter({ ...thread, continueAfter });
      return undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      threadTodoLog.warn("could not register the started thread's Continue After wait", {
        error: message,
        threadId: thread.threadId,
      });
      return `Continue After could not be registered: ${message}`;
    }
  };
  // A failed plan card leaves the start as it was before plan cards: the
  // prompt alone, which add_todo asks to carry the steps too.
  const raisePlan = async (
    raise: () => Promise<unknown>,
    thread: { threadId: string; instanceId?: string },
  ): Promise<boolean> => {
    try {
      await raise();
      return true;
    } catch (error) {
      threadTodoLog.warn("could not raise the started thread's plan card", {
        error: error instanceof Error ? error.message : String(error),
        threadId: thread.threadId,
        ...(thread.instanceId ? { instanceId: thread.instanceId } : {}),
      });
      return false;
    }
  };
  // Without them the peer is matched by name, as before.
  const listLocalProjects = async (key?: string): Promise<ThreadTodoProjectCandidate[]> =>
    await Promise.resolve().then(() => params.listProjects?.(key) ?? []).catch((error: unknown) => {
      threadTodoLog.warn("could not list projects to match a peer's copy", {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    });
  return {
    sendMessage: async (request) => {
      await registry.sendThreadTodoMessage(request);
      return { summary: `Sent to ${request.target.title ?? request.target.threadId}` };
    },
    mergePullRequest: async (request) => {
      // A card raised before the project was set to never merge, or by an
      // older build, must not land the PR either.
      const project = getProjectForgeAutomationIndex().resolveThread({
        backend: request.sourceBackend, threadId: request.sourceThreadId,
      });
      // The base comes from this owner's PR status; one not read yet counts
      // as a branch the project does not merge into.
      const never = resolveProjectNeverMergePolicy(project);
      if (never && !projectMergesPullRequest(project?.automation, readPullRequestBase(
        { backend: request.sourceBackend, threadId: request.sourceThreadId },
        request.pullRequest,
      ))) {
        throw new Error(buildProjectNeverMergeError(never));
      }
      const overlay = getDesktopOverlayStore();
      const assertNotHeld = (pullRequest: string) => assertMergeNotHeld(createThreadDependencyStorage().active(), {
        backend: request.sourceBackend, threadId: request.sourceThreadId, pullRequest,
      }, (thread) => overlay.readThreadPullRequestUrls(thread));
      assertNotHeld(request.pullRequest);
      return await mergeForgePullRequest({
        ...request, thread: { backend: request.sourceBackend, threadId: request.sourceThreadId },
        assertCanMerge: assertNotHeld, checkStackOrder: true,
      });
    },
    markDependencyDone: async (request) => {
      if (!dependencyMarker) throw new Error("Continue After is not available here.");
      return await dependencyMarker({
        backend: request.sourceBackend,
        threadId: request.sourceThreadId,
        dependencyId: request.dependencyId,
        conditionIndex: request.conditionIndex,
      });
    },
    addForgeHandsOffRule: async (request) => {
      if (!handsOffRuleWriter) throw new Error("Forge Automation is not available here.");
      return await handsOffRuleWriter({
        backend: request.sourceBackend,
        threadId: request.sourceThreadId,
        repository: request.repository,
        ...(request.label ? { label: request.label } : {}),
      });
    },
    startThread: async ({
      sourceBackend, sourceThreadId, cwd: requestedCwd, project, crossProject, placement, action, todo, modelSettings, workMode: chosenWorkMode, environment, speed, cyberAccessProgram, plan, claimBuilder, phoneStart,
    }) => {
      if (action.directorDestination && (!action.directorDestination.isLocal
        || !isLocalInstance?.(action.directorDestination.instanceId))) {
        throw new ThreadTodoError("not_found", "The selected machine is unavailable here.");
      }
      const source = isDirectorTodoOwner(sourceThreadId)
        ? { executionMode: "default" as const }
        : await registry.readThreadHandoffSettings({ backend: sourceBackend, threadId: sourceThreadId });
      const sourceSettings = {
        backend: sourceBackend, model: source.model, reasoningEffort: source.reasoningEffort,
      };
      const selected = resolveThreadTodoModelSettings({ thread: sourceSettings, action, pick: modelSettings }).settings;
      const catalog = action.backend
        ? await readThreadTodoDestinationCatalog(registry, selected.backend)
        : await registry.readBackendModelOptions(selected.backend);
      const validated = resolveThreadTodoModel(catalog, selected, undefined, { requireCatalog: action.backend !== undefined, backend: selected.backend });
      if (!validated.ok) throw new ThreadTodoError("invalid_arguments", validated.message);
      const chosen = { backend: selected.backend, model: validated.model, reasoningEffort: validated.reasoningEffort };
      const offered = catalog?.models?.find(option => option.id === chosen.model);
      if (cyberAccessProgram && (chosen.backend !== "codex" || !modelSettings?.model || chosen.model !== modelSettings.model
        || !offered || cyberProgramStanding(cyberAccessProgram, offered) === "denied")) {
        throw new ThreadTodoError("invalid_arguments", "The selected model no longer offers this Daybreak program.");
      }
      const proposesSettings = action.backend !== undefined || action.model !== undefined || action.reasoningEffort !== undefined;
      // Running what the card's agent proposed is not the operator's pick, so
      // the thread's next card keeps inheriting from the thread.
      const ranProposal = proposesSettings && sameThreadTodoModelSettings(
        chosen, resolveThreadTodoModelSettings({ thread: sourceSettings, action }).settings);
      const sameBackend = chosen.backend === sourceBackend;
      const inheritedSpeed = sameBackend ? source : undefined;
      // Use the same access derivation and catalog as the card.
      const destination = (await registry.listBackends({ includeUnavailable: true })).backends
        .find((backend) => backend.kind === chosen.backend);
      const access = resolveThreadTodoStartAccess({
        card: action,
        sourceBackend,
        sourceExecutionMode: source.executionMode,
        destination,
        destinationBackend: chosen.backend,
      });
      if (access.status === "refused") throw new ThreadTodoError("invalid_arguments", access.message);
      const executionMode = access.executionMode;
      const speedSettings = resolveThreadTodoStartSpeed({
        ...(destination ? { destination } : {}),
        ...(catalog ? { catalog } : {}),
        ...optional("model", chosen.model ?? defaultModelOption(chosen.backend, catalog)?.id),
        ...optional("requested", speed),
        ...optional("inherited", inheritedSpeed),
      });
      // A new Scratch target needs a fresh folder. A card raised inside
      // Scratch can still share its own current folder.
      const scratch = crossProject && isThreadTodoScratch(project);
      const workMode = scratch ? "local" : chosenWorkMode ?? action.workMode;
      // A runner called without a placement nests, as every start did
      // before placements existed; the service always names one.
      const parent = crossProject
        ? undefined
        : threadTodoPlacementParent(
            placement ?? "sub_thread",
            { backend: sourceBackend, threadId: sourceThreadId },
            source.parentThread,
          );
      const directorProject = action.directorDestination && project
        ? findExactThreadTodoProject(await listLocalProjects(project.key), project.key)
        : undefined;
      if (action.directorDestination && !directorProject?.path) {
        throw new ThreadTodoError("not_found", "The selected project is unavailable.");
      }
      if (directorProject && project && !scratch) {
        if (pinnedRepositoryChanged(project, directorProject)) {
          throw new ThreadTodoError("conflict", "The pinned repository changed. Review a new proposal before starting.");
        }
        if (!await threadTodoDirectoryExists(directorProject.path)) {
          throw new ThreadTodoError("not_found", `The checkout at ${directorProject.path} is unavailable. Restore it before starting.`);
        }
      }
      const cwd = scratch ? undefined : await resolveThreadTodoStartCwd(directorProject?.path
        ? { cwd: directorProject.path }
        : { cwd: requestedCwd, project });
      const codexEnvironment = scratch ? undefined : await resolveThreadTodoStartEnvironment({
        requested: environment,
        cwd,
        source: crossProject || cwd !== requestedCwd ? undefined : source.codexEnvironmentRuntime,
      });
      const settings = {
        executionMode,
        ...optional("model", chosen.model),
        ...optional("reasoningEffort", chosen.reasoningEffort),
        ...speedSettings,
        ...optional("cyberAccessProgram", cyberAccessProgram),
      };
      // Each run needs its own ID because the list retires ended starts.
      const startId = `thread-todo:${todo.id}:${randomUUID()}`;
      threadTodoLog.info("start thread workspace", {
        startId,
        sourceThreadId,
        requestedWorkMode: chosenWorkMode ?? null,
        proposedWorkMode: action.workMode ?? null,
      });
      const registered = claimBuilder && project
        ? findExactThreadTodoProject(await listLocalProjects(project.key), project.key) : undefined;
      const effectiveAccessMode = (() => {
        if (access.executionMode !== "default" || !isAcpBackendId(chosen.backend)) {
          return access.executionMode;
        }
        const runtimeCapabilities = destination?.acp?.runtime;
        if (exceedsRestrictedAcpLaunchAccess(
          { backend: chosen.backend, executionMode: access.executionMode, acpRuntime: access.acpRuntime },
          runtimeCapabilities,
        )) {
          return "full-access" as const;
        }
        const effectiveRuntime = mergeAcpRuntimeState(
          acpRuntimeModeDefaultsFromCapabilities(runtimeCapabilities, 0),
          access.acpRuntime,
        );
        if (promotesDefaultAcpLaunchToAuto({
          backend: chosen.backend,
          requestedRuntime: access.acpRuntime,
          effectiveRuntime,
          runtimeCapabilities,
          maxExecutionMode: "default",
        })) {
          return "auto" as const;
        }
        return acpRecordedNativeRequiredExecutionMode({
          backend: chosen.backend,
          acpRuntime: effectiveRuntime,
          runtimeCapabilities,
        }) ?? "default";
      })();
      if (phoneStart) {
        if (effectiveAccessMode !== "default") throw new ThreadTodoError("conflict", "The phone cannot raise access.");
        try { await phoneStart.admit(); }
        catch { throw new ThreadTodoError("conflict", "The phone can no longer start this card."); }
      }
      if (claimBuilder && effectiveAccessMode !== "default") {
        throw new ThreadTodoError("conflict", "A Dreaming repair must start with Default Access.");
      }
      // The one-use builder claim is the first irreversible effect of dispatch.
      claimBuilder?.(registered);
      const started = await registry.startThread({
        backend: chosen.backend,
        ...(cwd ? { cwd } : {}),
        ...settings,
        // A Dreaming repair must keep Default Access even if the provider's
        // session opens with different permissions than its catalog advertised.
        ...(claimBuilder || phoneStart
          ? { rejectExecutionModePromotion: true as const, maxExecutionMode: "default" as const }
          : {}),
        ...(access.acpRuntime ? { acpRuntime: { ...access.acpRuntime, updatedAt: Date.now() } } : {}),
        // The lists draw the card's thread as starting while its worktree
        // and setup run; the thread's own row takes the slot when it lands.
        pendingStart: {
          startId,
          prompt: action.prompt,
          // Keep the row title bounded when the card only has a prompt.
          title: action.title?.trim() || todo.title?.trim()
            || action.prompt.slice(0, PENDING_START_PROMPT_TITLE_MAX_LENGTH),
          ...(project ? { directoryKey: project.key, directoryLabel: project.label } : {}),
          // The card's tray in this thread reports the start until it lands.
          progressThread: { backend: sourceBackend, threadId: sourceThreadId },
        },
        // startThread prepares an environment only for a named work mode.
        ...(workMode || codexEnvironment ? { workMode: workMode ?? "local" } : {}),
        ...(codexEnvironment
          ? {
              codexEnvironmentRuntime: codexEnvironment.runtime,
              ...(codexEnvironment.rerunSetup ? { rerunCodexEnvironmentSetup: true } : {}),
            }
          : {}),
        // The cwd is the raising thread's checkout. Its branch carries that
        // thread's unpublished work, so a card's new worktree starts from
        // the default branch instead.
        // A card that says New worktree must not fall back to sharing the
        // raising thread's checkout.
        ...(workMode === "worktree"
          ? { worktreeBase: "default_branch" as const, requiredWorkMode: "worktree" as const }
          : {}),
        // A sub-thread is filed under the raising thread and a sibling under
        // its parent. The service has already made work for another project
        // top-level, as handoff_task does not group it either.
        ...(parent
          ? {
              parentThreadId: parent.threadId,
              parentThreadBackend: parent.backend,
              ...(parent.instanceId ? { parentThreadInstanceId: parent.instanceId } : {}),
            }
          : {}),
      });
      threadTodoLog.info("started thread", { startId, threadId: started.threadId });
      if (action.title) {
        try {
          await registry.renameThread({
            backend: started.backend,
            threadId: started.threadId,
            name: action.title,
          });
        } catch (error) {
          // The first turn still names the thread; a missing title is cosmetic.
          threadTodoLog.warn("could not name the handoff thread", {
            error: error instanceof Error ? error.message : String(error),
            threadId: started.threadId,
          });
        }
      }
      // Raised before the first turn, so the thread's first list_todos
      // finds it, and the prompt names it only once it exists.
      const planned = plan && plans
        ? await raisePlan(() => plans.raiseHere({ backend: started.backend, threadId: started.threadId }, plan), started)
        : false;
      // The operator sent the card's prompt, so the thread shows where it came from.
      const messageOrigin: AppServerThreadMessageOrigin = isDirectorTodoOwner(sourceThreadId)
        ? { kind: "agent", operatorApproved: true, threadTodo: todo }
        : await registry.buildThreadTodoMessageOrigin({ backend: sourceBackend, threadId: sourceThreadId, todo });
      const basePrompt = planned ? withThreadTodoPlanNote(action.prompt) : action.prompt;
      const initialPrompt = action.continueAfter && registerContinueAfter
        ? `${basePrompt.trimEnd()}\n\n${formatInitialContinueAfterPromptNote(action.continueAfter)}`
        : basePrompt;
      await registry.startTurn({
        backend: started.backend,
        threadId: started.threadId,
        input: [{ type: "text", text: initialPrompt }],
        messageOrigin,
        ...settings,
      });
      const continueAfterNotice = action.continueAfter
        ? await registerCardContinueAfter(
            { backend: started.backend, threadId: started.threadId },
            action.continueAfter,
          )
        : undefined;
      return {
        backend: started.backend, threadId: started.threadId,
        ...(ranProposal ? {} : { dispatchSettings: { settings: chosen, source: sourceSettings } }),
        // The thread still started and shows the setup's output; the card says so.
        ...(started.codexEnvironmentStartupFailure
          ? { setupFailure: started.codexEnvironmentStartupFailure.message }
          : {}),
        ...(continueAfterNotice ? { notice: continueAfterNotice } : {}),
      };
    },
    ...(federation
      ? {
          startThreadOnInstance: async ({
            phoneStart, remoteSource,
            sourceExecutionMode,
            instanceId,
            sourceBackend,
            sourceThreadId,
            project,
            crossProject,
            action,
            todo,
            modelSettings,
            rememberedSettings,
            workMode,
            environment,
            speed,
            cyberAccessProgram,
            plan,
          }) => {
            if (!project) {
              throw new Error("This to-do has no project to find on the other PwrAgent.");
            }
            // Older cards leave peer model defaults alone. An explicit
            // provider proposal travels with its model; the peer validates
            // it against its own catalog before creating the thread.
            if (speed === "ultrafast") {
              throw new ThreadTodoError("invalid_arguments", "Ultrafast cannot be requested on another PwrAgent. Choose Standard or Fast.");
            }
            const source = remoteSource || isDirectorTodoOwner(sourceThreadId)
              ? { executionMode: sourceExecutionMode ?? "default" as const, model: undefined, reasoningEffort: undefined }
              : await registry.readThreadHandoffSettings({ backend: sourceBackend, threadId: sourceThreadId });
            let destinationSettings = modelSettings ?? (action.backend
              ? resolveThreadTodoModelSettings({
                  thread: { backend: sourceBackend, model: source.model, reasoningEffort: source.reasoningEffort }, action,
                }).settings
              : undefined);
            const context: PwrAgentFederationContext = {
              backend: sourceBackend,
              threadId: sourceThreadId,
            };
            let counterpartKey: string;
            let peerProjectBackend: AppServerBackendKind | undefined;
            let peerBackends: ListInstanceProjectsResult["backends"];
            if (action.directorDestination) {
              if (action.directorDestination.isLocal || action.directorDestination.instanceId !== instanceId) {
                throw new ThreadTodoError("invalid_arguments", "Start this card on its named project and machine.");
              }
              const exact = await resolveExactTodoProject(federation, context, instanceId, project.key);
              if (exact.destination.isLocal) {
                throw new ThreadTodoError("not_found", "The named project is unavailable on that machine.");
              }
              if (pinnedRepositoryChanged(project, exact.project)) {
                throw new ThreadTodoError("conflict", "The pinned repository changed. Review a new proposal before starting.");
              }
              counterpartKey = exact.project.key;
              peerProjectBackend = exact.backend;
              peerBackends = exact.backends;
              // A client that sends no settings, such as a phone, still shows
              // the inherited ones. Keep what this machine's catalog offers.
              if (!destinationSettings && !remoteSource && !isDirectorTodoOwner(sourceThreadId)) {
                destinationSettings = inheritedPeerSettings(
                  rememberedSettings ?? { backend: sourceBackend, model: source.model, reasoningEffort: source.reasoningEffort }, peerBackends);
              }
            } else {
              // Match ordinary cards across all pages. A repository or label
              // match can take precedence over an earlier folder-name match.
              const localIdentity = remoteSource ? project : readThreadTodoProjectIdentity(project, listLocalProjects);
              const keys = new Set<string>();
              const candidates: ListInstanceProjectsResult["projects"] = [];
              const cursors = new Set<string>();
              let cursor: string | undefined;
              let projects: ListInstanceProjectsResult;
              do {
                const listed = await federation({
                  operation: "list_instance_projects",
                  context,
                  args: { instanceId, limit: NAVIGATION_QUERY_MAX_PAGE_ROWS, ...(cursor ? { cursor } : {}) },
                }, { skipBackendCatalog: peerBackends !== undefined });
                if (!listed.ok) throw new Error(listed.error.message);
                projects = listed.data as ListInstanceProjectsResult;
                if (typeof projects.complete !== "boolean" || projects.complete === Boolean(projects.nextCursor)) {
                  throw new Error("The peer project listing is not complete and cannot be continued.");
                }
                peerBackends ??= projects.backends;
                for (const candidate of projects.projects) {
                  if (keys.has(candidate.key)) {
                    throw new Error("The peer project listing changed before it was complete. Refresh the card and try again.");
                  }
                  keys.add(candidate.key);
                  candidates.push(candidate);
                }
                if (projects.complete) break;
                cursor = projects.nextCursor!;
                if (cursors.has(cursor)) throw new Error("The peer project listing cursor did not advance.");
                cursors.add(cursor);
              } while (cursor);
              const identity = await localIdentity;
              const counterpart = findPeerThreadTodoProject(identity, candidates);
              if (!counterpart) {
                const repository = identity.repositoryKey ?? identity.repositoryKeys?.[0];
                throw new Error(repository
                  ? `${projects.instanceLabel} has no checkout of ${repository} (${project.label} here).`
                  : `${projects.instanceLabel} has no project named ${project.label}.`);
              }
              counterpartKey = counterpart.key;
              peerProjectBackend = candidates.find((entry) => entry.key === counterpartKey)?.backend;
            }
            const peerDestinationBackend = destinationSettings?.backend ?? peerProjectBackend;
            const peerBackend = peerDestinationBackend
              ? peerBackends?.find((entry) => entry.backend === peerDestinationBackend)
              : undefined;
            // Peer starts carry PwrAgent execution modes only, checked against
            // the peer's catalog with the same rules the card shows.
            const peerAccess = peerDestinationBackend && peerBackend?.executionModes?.length
              ? resolveThreadTodoStartAccess({
                  card: action.executionMode ? { executionMode: action.executionMode } : {},
                  sourceBackend,
                  sourceExecutionMode: source.executionMode,
                  destination: {
                    kind: peerBackend.backend,
                    label: peerBackend.label,
                    executionModes: peerBackend.executionModes,
                  },
                  destinationBackend: peerDestinationBackend,
                  sameMachine: false,
                })
              : undefined;
            if (peerAccess?.status === "refused") {
              throw new ThreadTodoError("invalid_arguments", peerAccess.message);
            }
            const executionMode = peerAccess?.executionMode ?? action.executionMode ?? source.executionMode;
            // create_instance_thread's signed shape carries no steps, so a
            // peer that answers threadTodos.raisePlan gets them right after
            // the start; the thread's first tool call comes seconds later.
            // An older peer gets the prompt alone.
            const peerPlans = plans?.peer;
            const plannable = plan !== undefined && peerPlans?.supports(instanceId) === true;
            const willRegisterLocalContinueAfter =
              action.continueAfter !== undefined
              && registerContinueAfter !== undefined
              && isLocalInstance?.(instanceId) === true;
            const messageOrigin: AppServerThreadMessageOrigin = remoteSource || isDirectorTodoOwner(sourceThreadId)
              ? { kind: "agent", operatorApproved: true, threadTodo: todo }
              : await registry.buildThreadTodoMessageOrigin({ backend: sourceBackend, threadId: sourceThreadId, todo });
            if (cyberAccessProgram && !params.federationWithOrigin) {
              throw new ThreadTodoError("invalid_arguments", "Operator-approved Daybreak dispatch is unavailable.");
            }
            const createThread = params.federationWithOrigin?.(messageOrigin, cyberAccessProgram) ?? federation;
            const peerBasePrompt = plannable ? withThreadTodoPlanNote(action.prompt) : action.prompt;
            const peerPrompt = willRegisterLocalContinueAfter && action.continueAfter
              ? `${peerBasePrompt.trimEnd()}\n\n${formatInitialContinueAfterPromptNote(action.continueAfter)}`
              : peerBasePrompt;
            const scratch = isThreadTodoScratch(project);
            const workspaceMode = scratch ? "local" : workMode ?? action.workMode;
            // No title: create_instance_thread has none to set, and the
            // peer names the thread from its first turn.
            const created = await createThread({
              operation: "create_instance_thread",
              context,
              args: {
                instanceId,
                projectKey: counterpartKey,
                input: peerPrompt,
                executionMode,
                ...(destinationSettings
                  ? {
                      backend: destinationSettings.backend,
                      ...optional("model", destinationSettings.model),
                      ...optional("reasoningEffort", destinationSettings.reasoningEffort),
                    }
                  : {}),
                ...(speed ? { fastMode: speed === "fast" } : {}),
                ...(workspaceMode ? { workMode: workspaceMode } : {}),
                // As on this machine, the peer's checkout can sit on a branch
                // with another thread's unpublished work, and a card that
                // says New worktree must not fall back to sharing it.
                ...(workspaceMode === "worktree"
                  ? { worktreeBase: "default_branch" as const, requiredWorkMode: "worktree" as const }
                  : {}),
                ...(scratch ? { environment: "none" } : environment ? { environment } : {}),
                groupingMode: crossProject ? "none" : "subthread",
              },
            }, ...(phoneStart ? [{ phoneStart }] as const : []));
            if (!created.ok) {
              if (phoneStart && created.error.code !== "outcome_unknown") throw new ThreadTodoError("conflict", created.error.message);
              throw new Error(created.error.message);
            }
            const thread = created.data as CreateInstanceThreadResult;
            if (plannable && plan && plans && peerPlans) {
              // The instance picked can be this one, which raises its own.
              const started = { backend: thread.backend, threadId: thread.threadId };
              await raisePlan(() => thread.isLocal
                ? plans.raiseHere(started, plan)
                : peerPlans.raise(thread.instanceId, { ...started, title: plan.title, items: plan.items }),
              { threadId: thread.threadId, instanceId: thread.instanceId });
            }
            let continueAfterNotice: string | undefined;
            if (action.continueAfter) {
              continueAfterNotice = thread.isLocal
                ? await registerCardContinueAfter(
                    { backend: thread.backend, threadId: thread.threadId },
                    action.continueAfter,
                  )
                : `Continue After was not registered because the thread started on ${thread.instanceLabel}.`;
            }
            // An owner that predates requiredWorkMode falls back instead of
            // refusing. The thread exists by now, so say where it runs.
            const fellBack = workspaceMode === "worktree" && thread.workMode === "local";
            const notices = [
              ...(thread.turnStartFailure
                ? [`First ${thread.turnStartFailure.phase} failed. ${thread.turnStartFailure.message.slice(0, THREAD_TODO_SETUP_FAILURE_MAX_LENGTH)}`]
                : []),
              ...(fellBack
                ? [`${thread.instanceLabel} could not create a worktree. The thread runs in its project checkout.`]
                : []),
              ...(continueAfterNotice ? [continueAfterNotice] : []),
            ];
            return {
              backend: thread.backend,
              threadId: thread.threadId,
              ...(thread.isLocal && !remoteSource
                ? {}
                : { instanceId: thread.instanceId, instanceLabel: thread.instanceLabel }),
              ...(thread.codexEnvironmentStartupFailure ? { setupFailure: thread.codexEnvironmentStartupFailure.message } : {}),
              ...(notices.length > 0 ? { notice: notices.join(" ") } : {}),
            };
          },
        }
      : {}),
  };
}

/** Prompt text a starting row's title may carry; the row shows its first line. */
const PENDING_START_PROMPT_TITLE_MAX_LENGTH = 500;

function optional<K extends string, V>(
  key: K,
  value: V | undefined,
): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, V>);
}

/** A queue step of a review's Auto-fix turn, found by its message origin. */
function reviewAutoFixQueueEvent(event: AgentEvent): {
  thread: { backend: AppServerBackendKind; threadId: string };
  reviewId: string;
  status: string;
  terminalStatus?: string;
  errorMessage?: string;
} | undefined {
  if (event.notification.method !== "thread/turnQueue/updated") return undefined;
  const params = event.notification.params as {
    threadId?: unknown; status?: unknown; errorMessage?: unknown; terminalStatus?: unknown;
    messageOrigin?: AppServerThreadMessageOrigin;
  };
  const reviewId = params.messageOrigin?.reviewAutoFix?.reviewId;
  if (!reviewId || typeof params.threadId !== "string" || typeof params.status !== "string") return undefined;
  return {
    thread: { backend: event.backend, threadId: params.threadId },
    reviewId,
    status: params.status,
    ...(typeof params.terminalStatus === "string" ? { terminalStatus: params.terminalStatus } : {}),
    ...(typeof params.errorMessage === "string" ? { errorMessage: params.errorMessage } : {}),
  };
}
