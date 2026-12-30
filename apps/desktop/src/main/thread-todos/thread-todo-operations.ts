import { ThreadTodoError, type ViewerStartRequest } from "./thread-todo-service";
import { localMemberRole } from "../member-containment";
import { getOwnerHostServices } from "../owner-host";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ThreadTodo,
  ThreadTodoModelSettings,
  ListThreadTodoProjectsResponse,
  ListThreadTodoProjectsRequest,
  ListThreadTodosRequest,
  ListThreadTodosResponse,
  ResolveThreadTodoBatchRequest,
  ResolveThreadTodoBatchResponse,
  ResolveThreadTodoRequest,
  RunThreadTodoActionRequest,
  SetThreadTodoItemCheckedRequest,
  SetThreadTodoAccessRequest,
  SetThreadTodoProjectRequest,
  ThreadTodoMutationResponse,
  ThreadTodoFeedSnapshot,
  ListThreadTodoDispatchEnvironmentsRequest,
  ListThreadTodoDispatchEnvironmentsResponse,
  RaiseThreadTodoPlanRequest,
  ReviewThreadTodoCiDeploymentRequest,
} from "@pwragent/shared/contracts/thread-todos";
import type {
  DisarmReviewAutoFixRequest,
  ListThreadReviewsRequest,
  ReadReviewAutoFixRequest,
  UpdateThreadReviewRequest,
} from "@pwragent/shared/contracts/thread-reviews";
import type { CodexSpeed } from "@pwragent/shared/codex-speed";
import { isThreadExecutionMode } from "@pwragent/shared/thread-execution-mode";
import { acpNativeAccessLevel } from "@pwragent/shared/acp-permission-mode";
import { threadExecutionModeRank } from "@pwragent/shared/thread-todo-access";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import {
  parseThreadTodoItemTexts,
  parseThreadTodoMessageTarget,
  THREAD_TODO_TITLE_MAX_LENGTH,
  isThreadTodoMergeMethod,
  isThreadTodoResolution,
  isThreadTodoPlacement,
  isThreadTodoSeenExecutionMode,
  isThreadTodoStatus,
} from "@pwragent/shared/contracts/thread-todos";
import { threadReviewTodo } from "@pwragent/shared/contracts/thread-reviews";
import {
  getThreadTodoFeed,
  getThreadTodoService,
  listThreadTodoProjectCandidates,
  listThreadTodoProjects,
  raiseThreadTodoPlan,
  readThreadTodoPlacement,
  setThreadTodoProject,
} from "../thread-todos/thread-todo-runtime";
import { listThreadEnvironments, listThreadTodoDispatchEnvironments } from "../thread-todos/thread-todo-dispatch";
import { hydrateThreadTodosProjectIdentity } from "../thread-todos/thread-todo-projects";
import { getThreadReviewService } from "../thread-reviews/thread-review-runtime";
import { getReviewAutoFixArming, readReviewAutoFixStatus } from "../thread-reviews/review-auto-fix";
import { getDesktopBackendRegistry } from "../app-server/backend-registry";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { listThreadTodosForAvailableOwners, type TodoOwnerRef } from "../thread-todos/thread-todo-owners";

const SCOPED_MANAGED_OWNER_LIMIT = 32;

/**
 * To-dos need complete owner membership and titles. Share the sidebar's
 * provider listing without waiting for another caller's checkout scan.
 */
export async function listLocalTodoOwnerThreads() {
  const registry = getDesktopBackendRegistry();
  const request = {
    callerReason: "thread-todo-owners",
    enrichDirectories: false,
    skipPendingDirectoryEnrichment: true,
  };
  const threads = await registry.listThreads(request);
  if (!registry.isIncompleteThreadList(threads)) return threads;
  // Retry without replacing the sidebar's saved rows. Only a complete
  // provider inventory can update eligibility.
  return await registry.listThreads({ ...request, requireComplete: true });
}

/** Targeted single-owner lookup; avoids scanning the entire profile inventory. */
export async function resolveLocalTodoOwnerThread(owner: TodoOwnerRef) {
  const registry = getDesktopBackendRegistry();
  if (typeof registry.resolveLocalTodoOwner === "function") {
    return await registry.resolveLocalTodoOwner(owner);
  }
  if (typeof registry.resolveThread === "function") {
    return await registry.resolveThread(owner);
  }
  return (await listLocalTodoOwnerThreads()).find(
    (thread) => thread.source === owner.backend && thread.id === owner.threadId,
  );
}

/** Private managed sub-agent threads; their cards never reach the queue. */
export function readManagedTodoThreadKeys(keys?: readonly string[]): ReadonlySet<string> {
  const store = getDesktopOverlayStore();
  return keys === undefined
    ? store.readManagedSubAgentThreadKeys()
    : store.readManagedSubAgentThreadKeysForOwners(keys);
}

/**
 * The note an operator's click records, which the agent reads in
 * `list_reviews`. Reopening records none, so a repeated Reopen stays a no-op.
 */
function operatorReviewNote(
  request: Pick<UpdateThreadReviewRequest, "itemId" | "status">,
): string | undefined {
  switch (request.status) {
    case "open":
      return undefined;
    case "addressed":
      return "Marked addressed by operator.";
    case "handled":
      return "Marked handled by operator.";
    case "declined":
      return "Declined by operator.";
    case "deferred":
      // A deferral needs a to-do card, which an operator update never carries.
      return undefined;
    case "dismissed":
      // A finding's older name for declined, from a viewer that predates it.
      return request.itemId ? "Declined by operator." : "Dismissed by operator.";
  }
}

/** A review card's resolve or Undo, as a whole-review update. */
function reviewResolveRequest(
  id: string,
  status: UpdateThreadReviewRequest["status"],
): UpdateThreadReviewRequest {
  const note = operatorReviewNote({ status });
  return { id, status, ...(note ? { note } : {}) };
}

/** The owner-local thread an Auto-fix request names; peers cross with plain data. */
function reviewAutoFixThread(request: { backend?: unknown; threadId?: unknown }) {
  if (typeof request.threadId !== "string" || !request.threadId
    || typeof request.backend !== "string" || !isAppServerBackendKind(request.backend)) {
    throw new Error("A thread's backend and id are required.");
  }
  return { backend: request.backend, threadId: request.threadId };
}

/** Where a handoff's default environment comes from on this machine. */
const environmentDefaults: Parameters<typeof listThreadEnvironments>[2] = {
  readThreadEnvironmentId: async (thread) =>
    (await getDesktopBackendRegistry().readThreadHandoffSettings(thread)).codexEnvironmentRuntime?.environmentId,
  readProjectPresetId: async (directoryKey) =>
    (await getDesktopOverlayStore().getDirectoryLaunchpad({ directoryKey }))?.codexEnvironmentId,
};

/**
 * What a handoff card this thread raises in its own project would offer. Not
 * one of the operations below, because peers can call each of those by name.
 */
export async function listLocalThreadEnvironments(
  thread: { backend: AppServerBackendKind; threadId: string },
): Promise<ListThreadTodoDispatchEnvironmentsResponse> {
  return await listThreadEnvironments(
    thread,
    await readThreadTodoPlacement(getDesktopBackendRegistry(), thread),
    environmentDefaults,
  );
}

/**
 * `seenUpdatedAt` is the revision an owner-side caller already checked. The
 * service compares it again under its write lock, because another instance can
 * share this profile. It never comes from a request.
 */
export const localThreadTodoOperations = {
  listReviews: (request: ListThreadReviewsRequest = {}) => ({ reviews: getThreadReviewService().list(request) }),
  updateReview: (request: UpdateThreadReviewRequest, seenUpdatedAt?: number) => {
    const todo = request.status === "deferred" && request.todoId ? getThreadTodoService().get(request.todoId) : undefined;
    // The review service validates the identity again in its write transaction.
    const identity = todo && { backend: todo.backend, threadId: todo.threadId };
    return { review: getThreadReviewService().update({
      ...request, note: request.note ?? operatorReviewNote(request),
    }, "user", identity, todo, seenUpdatedAt) };
  },
  /** The thread's armed reviews and each landed review's Auto-fix run. */
  readReviewAutoFix: (request: ReadReviewAutoFixRequest) => ({
    status: readReviewAutoFixStatus(reviewAutoFixThread(request)),
  }),
  /** The operator's Don't auto-fix on one running review. */
  disarmReviewAutoFix: (request: DisarmReviewAutoFixRequest, beforeDiscard?: (step: string) => void) => {
    const thread = reviewAutoFixThread(request);
    if (typeof request.turnId !== "string" || !request.turnId) throw new Error("A review turn id is required.");
    return { disarmed: getReviewAutoFixArming().disarm(thread, request.turnId, beforeDiscard), status: readReviewAutoFixStatus(thread) };
  },
  listTodos: async (request: ListThreadTodosRequest = {}): Promise<ListThreadTodosResponse> => {
    const todos = getThreadTodoService();
    const raw = [
      ...todos.list(request),
      ...getThreadReviewService().list({
        ...request, status: request.status === "done" ? "handled" : request.status,
      }).map(threadReviewTodo),
    ].sort((a, b) => b.createdAt - a.createdAt);
    // Single-thread completed history (such as launched to-dos rendered in a
    // transcript) remains readable even when that thread is archived and does
    // not need a full provider inventory scan or open-card dispatch defaults.
    if (request.status === "done" && request.backend && request.threadId) {
      return {
        todos: raw,
        mergeMethods: todos.mergeMethodPreferences(),
      };
    }
    const singleThreadScoped = Boolean(request.backend && request.threadId);
    const available = await listThreadTodosForAvailableOwners(raw, {
      loadOwners: listLocalTodoOwnerThreads,
      ...(singleThreadScoped
        ? { resolveOwner: resolveLocalTodoOwnerThread, maxPointLookups: 1 }
        : {}),
      readManagedKeys: readManagedTodoThreadKeys,
      maxScopedManagedKeys: SCOPED_MANAGED_OWNER_LIMIT,
    });
    const withDefaults = await todos.withDispatchDefaults(available);
    const needsRepositoryHydration = withDefaults.some((todo) =>
      (todo.sourceProject && !todo.sourceProject.repositoryKey)
      || (todo.targetProject && !todo.targetProject.repositoryKey),
    );
    const hydrated = needsRepositoryHydration
      ? hydrateThreadTodosProjectIdentity(
          withDefaults,
          await listThreadTodoProjectCandidates().catch(() => []),
        )
      : withDefaults;
    return {
      todos: hydrated,
      mergeMethods: todos.mergeMethodPreferences(),
    };
  },
  /** Open cards at the live feed's revision; `thread/todos/delta` follows it. */
  snapshotFeed: async (_request: Record<string, never> = {}): Promise<ThreadTodoFeedSnapshot> =>
    await getThreadTodoFeed().snapshot(),
  resolveTodo: (request: ResolveThreadTodoRequest, seenUpdatedAt?: number): ThreadTodoMutationResponse => {
    // The status is written to the row as given, so it is checked here.
    if (!isThreadTodoStatus(request.status)) {
      throw new ThreadTodoError("invalid_arguments", `Unknown to-do status: ${String(request.status)}`);
    }
    return {
      todo: request.id.startsWith("review:")
        ? threadReviewTodo(getThreadReviewService().update(reviewResolveRequest(
            request.id.slice("review:".length),
            request.status === "done" ? "handled" : request.status,
          ), "user"))
        : getThreadTodoService().resolve({
            id: request.id,
            seenUpdatedAt,
            status: request.status,
            ...(isThreadTodoResolution(request.resolution)
              ? { resolution: request.resolution }
              : {}),
            ...(request.allowOpenItems === true ? { allowOpenItems: true } : {}),
          }),
    };
  },
  resolveTodosBatch: (
    request: ResolveThreadTodoBatchRequest,
    seenUpdatedAt?: ReadonlyMap<string, number>,
    options?: { atomic?: boolean },
  ): ResolveThreadTodoBatchResponse => {
    const rawItems = Array.isArray(request.items) ? request.items : [];
    const regularItems: Array<{
      id: string;
      status: "done" | "dismissed";
      resolution?: "handled_elsewhere" | "sent_here";
      allowOpenItems?: boolean;
      seenUpdatedAt?: number;
    }> = [];
    const reviewItems: Array<{ id: string; status: "done" | "dismissed" }> = [];
    const resolvedReviews: ThreadTodoMutationResponse["todo"][] = [];
    const failed: Array<{ id: string; error: string }> = [];

    for (const item of rawItems) {
      if (!item || typeof item.id !== "string" || !item.id.trim()) continue;
      if (item.status !== "done" && item.status !== "dismissed") {
        failed.push({ id: item.id, error: `Invalid batch status: ${String(item.status)}` });
        continue;
      }
      if (item.id.startsWith("review:")) {
        if (options?.atomic) {
          failed.push({ id: item.id, error: "Atomic batch resolution does not support review items." });
          continue;
        }
        reviewItems.push({ id: item.id, status: item.status });
        continue;
      }
      regularItems.push({
        id: item.id,
        status: item.status,
        seenUpdatedAt: seenUpdatedAt?.get(item.id),
        ...(isThreadTodoResolution(item.resolution) ? { resolution: item.resolution } : {}),
        ...(item.allowOpenItems === true ? { allowOpenItems: true } : {}),
      });
    }

    if (options?.atomic && failed.length > 0) {
      return { todos: [], failed };
    }
    for (const item of reviewItems) {
      try {
        resolvedReviews.push(
          threadReviewTodo(getThreadReviewService().update(reviewResolveRequest(
            item.id.slice("review:".length),
            item.status === "done" ? "handled" : item.status,
          ), "user")),
        );
      } catch (error) {
        failed.push({ id: item.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    const batchResult = regularItems.length > 0
      ? getThreadTodoService().resolveBatch(regularItems, options)
      : { todos: [], failed: [] };
    const allFailed = [...failed, ...batchResult.failed];
    return {
      todos: [...resolvedReviews, ...batchResult.todos],
      ...(allFailed.length > 0 ? { failed: allFailed } : {}),
    };
  },
  viewerStart: async (request: ViewerStartRequest): Promise<{ todo: ThreadTodo; token?: string }> => {
    if (!getOwnerHostServices().runtimePolicy || localMemberRole() !== "contained") {
      throw new Error("Only contained Outpost proposals start through the viewer.");
    }
    const service = getThreadTodoService();
    return request.phase === "claim"
      ? service.claimViewerStart(request, listThreadTodoProjectCandidates)
      : service.completeViewerStart(request);
  },
  runAction: async (
    request: RunThreadTodoActionRequest,
    seenUpdatedAt?: number,
  ): Promise<ThreadTodoMutationResponse> => {
    if (request.cyberAccessProgram !== undefined
      && (request.cyberAccessProgram !== "daybreakBlue" && request.cyberAccessProgram !== "daybreakRed"
        || request.modelSettings?.backend !== "codex" || !request.modelSettings.model)) {
      throw new ThreadTodoError("invalid_arguments", "Choose an OpenAI model and an available Daybreak program.");
    }
    const messageTarget = request.messageTarget === undefined ? undefined : parseThreadTodoMessageTarget(request.messageTarget);
    if (request.messageTarget !== undefined && !messageTarget) {
      throw new ThreadTodoError("invalid_arguments", "Choose a valid destination thread.");
    }
    return {
      todo: await getThreadTodoService().runAction(request.id, {
        seenUpdatedAt,
        ...(typeof request.seenPrompt === "string" ? { seenPrompt: request.seenPrompt } : {}),
        ...(request.startNewThread === true ? { startNewThread: true } : {}),
        ...(messageTarget ? { messageTarget } : {}),
        ...(isThreadTodoMergeMethod(request.mergeMethod)
          ? {
              mergeMethod: request.mergeMethod,
              rememberMergeMethod: request.rememberMergeMethod === true,
            }
          : {}),
        ...(typeof request.startOnInstanceId === "string"
          && request.startOnInstanceId.trim()
          ? { startOnInstanceId: request.startOnInstanceId.trim() }
          : {}),
        ...(request.allowOpenItems === true ? { allowOpenItems: true } : {}),
        ...(request.modelSettings ? { modelSettings: parseDispatchSettings(request.modelSettings) } : {}),
        ...(request.workMode === "local" || request.workMode === "worktree" ? { workMode: request.workMode } : {}),
        ...(isThreadTodoPlacement(request.placement) ? { placement: request.placement } : {}),
        ...(typeof request.environment === "string" && request.environment.trim()
          ? { environment: request.environment.trim() }
          : {}),
        ...(request.cyberAccessProgram ? { cyberAccessProgram: request.cyberAccessProgram } : {}),
        ...(isCodexSpeed(request.speed) ? { speed: request.speed } : {}),
        ...(isThreadTodoSeenExecutionMode(request.seenExecutionMode)
          ? { seenExecutionMode: request.seenExecutionMode }
          : {}),
        ...(typeof request.seenNativeAccessMode === "string"
          ? { seenNativeAccessMode: request.seenNativeAccessMode }
          : {}),
      }),
    };
  },
  /**
   * The operator's Approve on a CI approval card, on the card's owner. No
   * agent tool reaches this: only the To-do IPC and a peer's turn_control.
   */
  reviewCiDeployment: async (
    request: ReviewThreadTodoCiDeploymentRequest,
  ): Promise<ThreadTodoMutationResponse> => ({
    todo: await getThreadTodoService().reviewCiDeployment(parseCiDeploymentReview(request)),
  }),
  listDispatchEnvironments: async (
    request: ListThreadTodoDispatchEnvironmentsRequest,
  ): Promise<ListThreadTodoDispatchEnvironmentsResponse> => await listThreadTodoDispatchEnvironments(request, {
    getTodo: (id) => getThreadTodoService().get(id),
    listProjects: listThreadTodoProjectCandidates,
    ...environmentDefaults,
  }),
  listProjects: async (_request: ListThreadTodoProjectsRequest = {}): Promise<ListThreadTodoProjectsResponse> => ({
    projects: await listThreadTodoProjects(),
  }),
  setItemChecked: (request: SetThreadTodoItemCheckedRequest, seenUpdatedAt?: number): ThreadTodoMutationResponse => {
    if (typeof request.itemId !== "string" || typeof request.checked !== "boolean") {
      throw new ThreadTodoError("invalid_arguments", "A to-do step toggle needs a step id and a checked state.");
    }
    if (request.prerequisiteAcknowledgement) {
      const todo = getThreadTodoService().get(request.id);
      const item = todo?.items?.find((entry) => entry.id === request.itemId);
      if (!request.checked || todo?.status !== "open" || todo.action?.type !== "start_thread"
        || todo.updatedAt !== request.prerequisiteAcknowledgement.updatedAt
        || !item?.prerequisite || item.checked
        || item.text !== request.prerequisiteAcknowledgement.text) {
        throw new ThreadTodoError("conflict", "This prerequisite changed. Refresh and review it again.");
      }
    }
    return {
      todo: getThreadTodoService().setItemsChecked({
        id: request.id,
        prerequisiteAcknowledgement: request.prerequisiteAcknowledgement,
        check: request.checked ? [request.itemId] : [],
        uncheck: request.checked ? [] : [request.itemId],
        seenUpdatedAt,
      }),
    };
  },
  /** A viewer started a thread here from a card with steps. One commit. */
  raisePlan: async (
    request: RaiseThreadTodoPlanRequest,
    beforeWrite?: () => void,
    mayReplace?: (open: ThreadTodo) => boolean,
  ): Promise<ThreadTodoMutationResponse> => {
    const { backend, threadId, title } = request;
    if (!isBackendKind(backend) || typeof threadId !== "string" || !threadId.trim()
      || typeof title !== "string" || !title.trim()) {
      throw new ThreadTodoError("invalid_arguments", "A plan needs the started thread and its card's title.");
    }
    const items = parseThreadTodoItemTexts(request.items);
    if (!items.ok) throw new ThreadTodoError("invalid_arguments", items.message);
    if (items.value.length === 0) throw new ThreadTodoError("invalid_arguments", "A plan needs at least one step.");
    const plan = {
      // Clipped, not refused: the viewer has already told the thread its plan card exists.
      title: title.trim().slice(0, THREAD_TODO_TITLE_MAX_LENGTH),
      items: items.value,
    };
    return {
      todo: beforeWrite || mayReplace
        ? await raiseThreadTodoPlan(getDesktopBackendRegistry(), { backend, threadId }, plan, getThreadTodoService(), beforeWrite, mayReplace)
        : await raiseThreadTodoPlan(getDesktopBackendRegistry(), { backend, threadId }, plan),
    };
  },
  setAccess: (request: SetThreadTodoAccessRequest, seenUpdatedAt?: number): ThreadTodoMutationResponse => {
    if (!isThreadExecutionMode(request.executionMode)) {
      throw new ThreadTodoError("invalid_arguments", "A to-do's access must be default, auto or full-access.");
    }
    // Peers cross with plain data: keep only a provider and a mode id.
    const native = request.nativeAccessMode as { backend?: unknown; id?: unknown } | undefined;
    const backend = typeof native?.backend === "string" && isAppServerBackendKind(native.backend) ? native.backend : undefined;
    const modeId = typeof native?.id === "string" ? native.id.trim() : "";
    if (native !== undefined && (!backend || !modeId)) {
      throw new ThreadTodoError("invalid_arguments", "A to-do's agent mode needs a provider and a mode id.");
    }
    // The Full Access gate judges the stored mode, so a pick must not carry
    // more access than it: Yolo is stored at Full Access.
    const level = modeId ? acpNativeAccessLevel(modeId) : undefined;
    if (level && threadExecutionModeRank(level) > threadExecutionModeRank(request.executionMode)) {
      throw new ThreadTodoError("invalid_arguments", `An agent's ${modeId} mode needs the card's access to be ${level} or higher.`);
    }
    return {
      todo: getThreadTodoService().setAccess({
        id: request.id,
        executionMode: request.executionMode,
        seenUpdatedAt,
        ...(native && backend ? { nativeAccessMode: { backend, id: modeId } } : {}),
      }),
    };
  },
  setProject: async (
    request: SetThreadTodoProjectRequest,
    seenUpdatedAt?: number,
    beforeWrite?: () => void,
  ): Promise<ThreadTodoMutationResponse> => {
    const projectKey = request.projectKey;
    if (projectKey !== null && typeof projectKey !== "string") {
      throw new ThreadTodoError("invalid_arguments", "A to-do's project must be a project key or null.");
    }
    return {
      todo: await setThreadTodoProject({
        id: request.id,
        projectKey,
        seenUpdatedAt,
        ...(beforeWrite ? { beforeWrite } : {}),
      }),
    };
  },
};

/** Peers cross with plain data; only the fields the owner compares are kept. */
function parseCiDeploymentReview(value: unknown): ReviewThreadTodoCiDeploymentRequest {
  const request = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const { id, url, repository, runId, attempt, headSha, environments, environmentIds } = request;
  const positive = (entry: unknown): entry is number => Number.isSafeInteger(entry) && Number(entry) > 0;
  if (typeof id !== "string" || !id || typeof url !== "string" || typeof repository !== "string"
    || !positive(runId) || !positive(attempt) || typeof headSha !== "string" || !/^[0-9a-fA-F]{40,64}$/.test(headSha)
    || !Array.isArray(environments) || !environments.every((name) => typeof name === "string" && name.length > 0)
    || !Array.isArray(environmentIds) || !environmentIds.every(positive)
    // A card can merge several conditions' gates on one run; 64 bounds the copy, not the card.
    || environments.length === 0 || environments.length !== environmentIds.length || environments.length > 64) {
    throw new ThreadTodoError("invalid_arguments", "A deployment review needs the run, attempt, commit and environments the card showed.");
  }
  return {
    id, url, repository, runId, attempt, headSha,
    environments: environments as string[], environmentIds: environmentIds as number[],
  };
}

function isCodexSpeed(value: unknown): value is CodexSpeed {
  return value === "standard" || value === "fast" || value === "ultrafast";
}

function isBackendKind(value: unknown): value is AppServerBackendKind {
  return typeof value === "string" && (value === "codex" || value === "claude" || /^acp:.+/.test(value));
}

function parseDispatchSettings(value: unknown): ThreadTodoModelSettings {
  if (!value || typeof value !== "object") throw new ThreadTodoError("invalid_arguments", "Invalid dispatch model settings.");
  const { backend, model, reasoningEffort } = value as Record<string, unknown>;
  if (!isBackendKind(backend)
    || (model !== undefined && (typeof model !== "string" || !model.trim()))
    || (reasoningEffort !== undefined && (typeof reasoningEffort !== "string" || !reasoningEffort.trim()))) {
    throw new ThreadTodoError("invalid_arguments", "Invalid dispatch model settings.");
  }
  return { backend: backend as AppServerBackendKind,
    ...(typeof model === "string" ? { model } : {}),
    ...(typeof reasoningEffort === "string" ? { reasoningEffort } : {}),
  };
}
