import { latestRecordedFailure, latestReplayError, recordedTurnError, threadTurnError, type ThreadTurnError } from "@pwragent/shared/turn-error";
import { ThreadMessageCursors } from "./thread-message-cursors";
import { exportThreadMessage, type ThreadMessageExportHost } from "./thread-message-export";
import type { RegistryHostPorts } from "./registry-host-ports";
import { randomUUID } from "node:crypto";
import { parseManageThreadReactionsToolArgs } from "@pwragent/agent-tools/pwragent-thread-reaction-tools";
import { MAX_THREAD_REACTIONS } from "@pwragent/shared/thread-reactions";
import { truncateThreadDependencyTitle } from "@pwragent/shared/contracts/thread-dependencies";
import { threadArchiveRefusalText } from "@pwragent/shared/contracts/thread-settle";
import type { ThreadTurnQueue } from "@pwragent/owner-core/thread-turn-queue";
import {
  DEFAULT_THREAD_INSPECTION_RECENT_LIMIT,
  DEFAULT_THREAD_INSPECTION_SEARCH_LIMIT,
  MAX_BULK_THREAD_MUTATION_TARGETS,
  MAX_THREAD_INSPECTION_SEARCH_LIMIT,
  type BulkThreadMutationTargetResult,
  type GetThreadStatusToolArgs,
  type ManageThreadReactionsToolArgs,
  type MutateThreadParentV1Request,
  type MutateThreadToolArgs,
  type MutateThreadsToolArgs,
  type PendingThreadApprovalSummary,
  type PendingThreadHandoffSummary,
  type PendingThreadWorkspaceMoveSummary,
  type PwrAgentThreadInspectionRequest,
  type PwrAgentThreadInspectionResponse,
  type ReadThreadToolArgs,
  type ThreadInspectionSummary,
  type ThreadMutationAppliedChange,
  type ThreadReadResult,
} from "@pwragent/shared/contracts/thread-tools";
import {
  buildThreadIdentityKey,
  isAppServerBackendKind,
  type MessagingThreadBindingSummary,
  type SetThreadLockResponse,
  type ThreadLock,
  type ThreadLockSource,
  type ThreadOverlayState,
} from "@pwragent/shared/contracts/navigation";
import { buildThreadMarkdownLink, buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { isThreadExecutionMode } from "@pwragent/shared/thread-execution-mode";
import { isThreadLockRefusal, normalizeThreadLockNote } from "@pwragent/shared/thread-lock";
import {
  isThreadSearchContentMode,
  isThreadSearchSemanticMode,
  type ThreadSearchFilters,
  type ThreadSearchResult,
} from "@pwragent/shared/contracts/thread-search";
import { threadSeenWatermark } from "@pwragent/shared/inbox";
import {
  type AppServerBackendKind,
  type AppServerPendingRequestNotification,
  type AppServerReadThreadResponse,
  type AppServerThreadSummary,
  type AppServerToolRequestUserInputResponse,
  type ArchiveThreadRequest,
  type HandoffThreadWorkspaceRequest,
  type HandoffThreadWorkspaceResponse,
  type RestoreThreadRequest,
  type RestoreThreadResponse,
  type ThreadExecutionMode,
  type WorktreeLockedKept,
} from "@pwragent/shared/contracts/normalized-app-server";
import { type FederationInstanceId } from "@pwragent/shared/contracts/federation";
import {
  type SetThreadExecutionModeRequest,
  type SetThreadExecutionModeResponse,
  type SetThreadModelSettingsRequest,
  type SetThreadModelSettingsResponse,
  type SubmitServerRequestRequest,
} from "@pwragent/shared/contracts/agent";
import { type ThreadMaintenanceRules } from "@pwragent/shared/thread-maintenance";
import { checkAgentAccessRequest } from "../agent-tools/agent-access-ceiling";
import { messagingSourceDenialMessage } from "../agent-tools/app-management-authorization";
import type {
  PwrAgentFederatedThreadInspectionResult,
  PwrAgentFederatedThreadMutationHandler,
  PwrAgentFederatedThreadMutationResult,
  PwrAgentFederatedThreadReactionsHandler,
  PwrAgentFederatedThreadReactionsResult,
} from "../agent-tools/pwragent-thread-agent-tools";
import {
  planThreadMaintenanceApply,
  summarizeThreadMaintenanceRun,
  summarizeThreadMaintenanceScan,
  threadMaintenanceConfirmationQuestion,
} from "../agent-tools/thread-maintenance-tool-results";
import { THREAD_MAINTENANCE_TOOL_WAIT_MS, ThreadMaintenanceToolScans } from "../agent-tools/thread-maintenance-tool-scans";
import { getMainLogger } from "../log";
import { compareBindingsByCreation } from "../messaging/core/messaging-binding-thread-match";
import { getDesktopMessagingStore } from "../messaging/desktop-messaging-store";
import { toMessagingThreadBindingSummary } from "../messaging/messaging-bindings-snapshot";
import { createThreadSearchStorage, type MessagingStoreLike } from "../storage/desktop-runtime-storage";
import { ProviderTranscriptThreadSearchAdapter, registryTranscriptReader } from "../thread-search/thread-search-provider-adapters";
import type { EmbeddingService } from "@pwragent/owner-core/embeddings";
import { ThreadSearchService } from "../thread-search/thread-search-service";
import type { RegistryHandlers } from "./backend-registry-handlers";
import { readRecord } from "./backend-registry-notification-values";
import {
  ACTIVE_TURN_HANDOFF_ERROR,
  PENDING_APPROVAL_GUIDANCE,
  THREAD_MAINTENANCE_CONFIRM_APPROVE_LABEL,
  THREAD_MAINTENANCE_CONFIRM_QUESTION_ID,
} from "./backend-registry-runtime-helpers";
import type {
  MessagingArchiveCleanupStore,
  PendingServerRequest,
  ThreadMaintenanceToolHandler,
} from "./backend-registry-types";
import type { ForgeToolBridge } from "./forge-tool-bridge";
import type { GitWorkingStateService } from "./git-working-state-service";
import type { RegistryContext, RegistryHost } from "./registry-context";
import {
  DEFAULT_THREAD_INSPECTION_READ_ENTRY_CHARS,
  DEFAULT_THREAD_INSPECTION_READ_LIMIT,
  MAX_THREAD_INSPECTION_READ_ENTRY_CHARS,
  MAX_THREAD_INSPECTION_READ_LIMIT,
  MAX_THREAD_PARENT_CHECK_DEPTH,
  buildThreadInspectionDateRange,
  clampInteger,
  dedupeThreadInspectionThreadSummaries,
  federatedThreadInspectionFailure,
  filterThreadInspectionSummaries,
  nonEmptyStringArray,
  normalizeThreadInspectionSearchRanks,
  readThreadInspectionBackend,
  readThreadMutationModelSettings,
  readThreadMessagePage,
  threadInspectionFailure,
  toThreadInspectionSearchSummary,
  toThreadInspectionSummary,
  toThreadInspectionSummaryFromNavigation,
  toThreadInspectionSummaryFromSearchResult,
  toThreadReadEntrySummary,
  toThreadReadMessageSummary,
  truncateThreadInspectionText,
} from "./thread-inspection-summaries";
import { buildPendingRequestKey } from "./thread-turn-keys";
import { toThreadReadEvaluation } from "./thread-usage-math";

function inspectionError(read: AppServerReadThreadResponse, maxChars = 4096): ThreadTurnError | undefined {
  const replay = latestReplayError(read.replay);
  const saved = read.lastError;
  // Prefer the reconciled record for the same turn. A compact provider
  // snapshot can still name an older turn after a live failure was saved.
  const error = saved && replay && saved.turnId !== replay.turnId
    && saved.occurredAt !== undefined && replay.occurredAt !== undefined && saved.occurredAt > replay.occurredAt
    ? saved : replay ?? saved;
  if (!error || typeof error.message !== "string" || typeof error.turnId !== "string") return undefined;
  return threadTurnError(error.turnId, {
    ...error, message: error.message.length <= maxChars ? error.message : truncateThreadInspectionText(error.message, maxChars),
  }, error.occurredAt);
}

// The registry's logger name, so moved log lines read as they did.
const backendRegistryLog = getMainLogger("pwragent:backend-registry");

/** The inspection bindings the composition root supplies at construction. */
export type ThreadInspectionToolsHandlers = Pick<RegistryHandlers,
  | "federatedThreadMutationHandler"
  | "federatedThreadReactionsHandler"
  | "threadMaintenanceToolHandler"
>;

/** Collaborators the composition root builds for this module. */
export interface ThreadInspectionToolsDependencies {
  readonly forgeToolBridge: ForgeToolBridge;
  readonly threadInspectionSearchService: ThreadSearchService | null | undefined;
  readonly threadMaintenanceToolScans?: ThreadMaintenanceToolScans;
}

/**
 * Registry-owned state and thread operations the inspection tools read or
 * call. The registry's construction ports satisfy it; this module never
 * imports the registry.
 */
export interface ThreadInspectionToolsHost extends ThreadMessageExportHost, Pick<RegistryHostPorts,
  "dynamicToolPermissionDenied" | "isReviewFixTurn" | "listThreads" | "ownerRelativeInstanceId" | "readCausalMessagingContext"
  | "readThread" | "renameThread" | "resolveAgentCallerExecutionMode"
  | "threadHasActiveTurn"
  | "archiveThread"
> {
  readonly pendingServerRequests: Map<string, PendingServerRequest>;
  readonly agentThreadActions: RegistryHandlers["agentThreadActions"];
  threadSettleBusy?(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): "running" | "queued" | undefined;
  readonly federationHandler: RegistryHandlers["federationHandler"];
  readonly federatedThreadInspectionHandler: RegistryHandlers["federatedThreadInspectionHandler"];
  readonly threadDependencyToolHandler: RegistryHandlers["threadDependencyToolHandler"];
  readonly agentFollowUpToolHandler: RegistryHandlers["agentFollowUpToolHandler"];
  readonly agentNotificationToolHandler: RegistryHandlers["agentNotificationToolHandler"];
  /** A managed Research worker, which works to its run's deadline and no later. */
  isResearchWorker(thread: { backend: AppServerBackendKind; threadId: string }): boolean;
  isThreadSearchVisible(backend: AppServerBackendKind, threadId: string, includeArchived: boolean): boolean;
  readonly threadPrAutoDispatchHandler: RegistryHandlers["threadPrAutoDispatchHandler"];
  readonly threadTurnQueue: ThreadTurnQueue;
  readonly gitWorkingStateService: GitWorkingStateService;
  readonly messagingStore: MessagingArchiveCleanupStore | null | undefined;
  restoreThread(request: RestoreThreadRequest): Promise<RestoreThreadResponse>;
  handoffThreadWorkspace(request: HandoffThreadWorkspaceRequest): Promise<HandoffThreadWorkspaceResponse>;
  setThreadExecutionMode(params: SetThreadExecutionModeRequest): Promise<SetThreadExecutionModeResponse>;
  setThreadModelSettings(params: SetThreadModelSettingsRequest): Promise<SetThreadModelSettingsResponse>;
  setThreadLock(
    request: { backend: AppServerBackendKind; threadId: string; locked: boolean; note?: string },
    origin: { source: ThreadLockSource; sourceInstanceId?: FederationInstanceId },
    options?: { resumeQueue?: boolean },
  ): Promise<SetThreadLockResponse>;
  setThreadsLock?(
    request: {
      threads: readonly { backend: AppServerBackendKind; threadId: string }[];
      locked: boolean;
      note?: string;
    },
    origin: { source: ThreadLockSource; sourceInstanceId?: FederationInstanceId },
    options?: { resumeQueue?: boolean },
  ): Promise<Array<SetThreadLockResponse & { changed: boolean; error?: string }>>;
  withArchiveCleanupBatch?<T>(work: () => Promise<T>): Promise<T>;
  writeThreadLock(
    identity: { backend: AppServerBackendKind; threadId: string },
    lock: ThreadLock | undefined,
  ): Promise<void>;
  getQueuedExecutionModesSnapshot(): Record<
    string,
    { mode: ThreadExecutionMode; queuedAt: number } | undefined
  >;
  getPendingThreadHandoffsForInspection(params?: {
    backend?: AppServerBackendKind | "all";
    query?: string;
    sourceThreadId?: string;
    limit?: number;
  }): PendingThreadHandoffSummary[];
  getPendingThreadWorkspaceMovesForInspection(params?: {
    backend?: AppServerBackendKind | "all";
    query?: string;
    sourceThreadId?: string;
    limit?: number;
  }): PendingThreadWorkspaceMoveSummary[];
}

/**
 * The operations that route a named instanceId through federation. Each takes
 * includeRemote, which widens it beyond this instance. mark_project_read
 * resolves this instance's own id itself.
 */
const ROUTED_OPERATIONS: ReadonlySet<PwrAgentThreadInspectionRequest["operation"]> = new Set([
  "search_threads", "get_thread_status", "read_thread", "export_thread_message", "manage_thread_reactions", "mutate_thread",
]);

/**
 * The thread inspection domain of the backend registry: the agent tools that
 * search, read and report on threads, mutate a thread's settings, grouping
 * and lifecycle, run thread maintenance, and dispatch the PR, dependency and
 * project-read tools to their owners.
 */
export class ThreadInspectionTools {
  private readonly messageCursors = new ThreadMessageCursors();
  private readonly context: RegistryContext;
  private readonly host: RegistryHost<ThreadInspectionToolsHost>;
  private readonly forgeToolBridge: ForgeToolBridge;

  constructor(
    context: RegistryContext,
    handlers: ThreadInspectionToolsHandlers,
    dependencies: ThreadInspectionToolsDependencies,
    host: RegistryHost<ThreadInspectionToolsHost>,
  ) {
    this.context = context;
    this.host = host;
    this.forgeToolBridge = dependencies.forgeToolBridge;
    this.federatedThreadMutationHandler = handlers.federatedThreadMutationHandler;
    this.federatedThreadReactionsHandler = handlers.federatedThreadReactionsHandler;
    this.threadMaintenanceToolHandler = handlers.threadMaintenanceToolHandler;
    this.threadMaintenanceToolScans = dependencies.threadMaintenanceToolScans;
    this.threadInspectionSearchService = dependencies.threadInspectionSearchService;
  }

  private federatedThreadMutationHandler:
    | PwrAgentFederatedThreadMutationHandler
    | undefined;
  private federatedThreadReactionsHandler:
    | PwrAgentFederatedThreadReactionsHandler
    | undefined;
  private threadMaintenanceToolHandler: ThreadMaintenanceToolHandler | undefined;
  private threadMaintenanceToolScans: ThreadMaintenanceToolScans | undefined;
  /** Null turns search off; undefined builds the transcript search on first use. */
  threadInspectionSearchService: ThreadSearchService | null | undefined;

  // Federation needs the registry before it can supply routed owner bindings.
  setFederatedThreadMutationHandler(
    handler: PwrAgentFederatedThreadMutationHandler | null | undefined,
  ): void {
    this.federatedThreadMutationHandler = handler ?? undefined;
  }

  // Federation needs the registry before it can supply routed owner bindings.
  setFederatedThreadReactionsHandler(
    handler: PwrAgentFederatedThreadReactionsHandler | null | undefined,
  ): void {
    this.federatedThreadReactionsHandler = handler ?? undefined;
  }

  // The app-server service needs the registry before it can supply this owner binding.
  setThreadMaintenanceToolHandler(handler: ThreadMaintenanceToolHandler | undefined): void {
    this.threadMaintenanceToolHandler = handler;
    this.threadMaintenanceToolScans = handler ? new ThreadMaintenanceToolScans({
      scan: async (request) => await handler.scan(request),
      getScan: (scanId) => handler.getScan(scanId),
    }) : undefined;
  }

  /**
   * An agent can name this instance's own thread by this instance's id. That
   * thread is local: federation has no peer with this instance's id, so the
   * read, status, search or mutation must not be routed to one. Naming this
   * instance still means this instance only, so no peer is asked either.
   */
  private ownerRelativeRequest(request: PwrAgentThreadInspectionRequest): PwrAgentThreadInspectionRequest {
    if (!ROUTED_OPERATIONS.has(request.operation)) return request;
    const args = request.args as { instanceId?: unknown; includeRemote?: unknown } | undefined;
    // includeRemote false with an instanceId is refused whoever it names.
    if (!args || args.includeRemote === false) return request;
    if (typeof args.instanceId !== "string" || !args.instanceId.trim()) return request;
    if (this.host().ownerRelativeInstanceId(args.instanceId) !== undefined) return request;
    const { instanceId: _instanceId, ...local } = args;
    return { ...request, args: { ...local, includeRemote: false } } as PwrAgentThreadInspectionRequest;
  }

  /** What the operator has yet to answer on a thread, for get_thread_status. */
  private pendingApprovalsForInspection(
    backend: AppServerBackendKind,
    threadId: string,
    includeMessages: boolean,
  ): PendingThreadApprovalSummary[] {
    const approvals: PendingThreadApprovalSummary[] = [];
    for (const pending of this.host().pendingServerRequests.values()) {
      const request = pending.notification;
      if (pending.backend !== backend || request.params.threadId !== threadId) continue;
      const params = request.method === "mcpServer/elicitation/request" ? readRecord(request.params) : undefined;
      approvals.push({
        method: request.method,
        ...(typeof params?.serverName === "string" ? { serverName: params.serverName } : {}),
        // Another thread's prompt can quote its work; only the asker sees it.
        ...(includeMessages && typeof params?.message === "string" ? { message: params.message } : {}),
      });
    }
    return approvals;
  }

  async handleThreadInspectionRequest(
    named: PwrAgentThreadInspectionRequest,
  ): Promise<PwrAgentThreadInspectionResponse> {
    const request = this.ownerRelativeRequest(named);
    if (request.operation === "search_threads") {
      const backend = readThreadInspectionBackend(request.args.backend);
      if (request.args.backend !== undefined && !backend) {
        return {
          ok: false,
          error: {
            code: "invalid_arguments",
            message: "backend must be all or a known PwrAgent backend.",
          },
        };
      }
      const instanceId = request.args.instanceId?.trim();
      const includeRemote = request.args.includeRemote !== false;
      if (Object.hasOwn(request.args, "instanceId") && !instanceId) {
        return threadInspectionFailure(
          "invalid_arguments",
          "instanceId must be a non-empty string when provided.",
        );
      }
      if (instanceId && !includeRemote) {
        return threadInspectionFailure(
          "invalid_arguments",
          "instanceId cannot be used when includeRemote is false.",
        );
      }
      const hasQuery = Boolean(request.args.query?.trim());
      if (
        request.args.contentMode !== undefined &&
        !isThreadSearchContentMode(request.args.contentMode)
      ) {
        return {
          ok: false,
          error: {
            code: "invalid_arguments",
            message: "contentMode must be metadata, available, or required.",
          },
        };
      }
      if (
        request.args.semanticMode !== undefined &&
        !isThreadSearchSemanticMode(request.args.semanticMode)
      ) {
        return {
          ok: false,
          error: {
            code: "invalid_arguments",
            message: "semanticMode must be disabled, available, or required.",
          },
        };
      }
      const limit = clampInteger(
        request.args.limit,
        hasQuery
          ? DEFAULT_THREAD_INSPECTION_SEARCH_LIMIT
          : DEFAULT_THREAD_INSPECTION_RECENT_LIMIT,
        MAX_THREAD_INSPECTION_SEARCH_LIMIT,
      );
      if (instanceId) {
        return await this.mergeFederatedThreadSearchResults({
          args: request.args,
          context: request.context,
          instanceId,
          includeRemote,
          limit,
          localResponse: {
            ok: true,
            data: {
              threads: [],
              totalCount: 0,
              limit,
              truncated: false,
            },
          },
        });
      }
      const pendingHandoffs = this.host().getPendingThreadHandoffsForInspection({
        backend,
        query: request.args.query,
        sourceThreadId: request.context.threadId,
        limit,
      });
      const pendingWorkspaceMoves =
        this.host().getPendingThreadWorkspaceMovesForInspection({
          backend,
          query: request.args.query,
          sourceThreadId: request.context.threadId,
          limit,
        });
      const searchService = this.getThreadInspectionSearchService();
      if (searchService) {
        const projectKeys = nonEmptyStringArray(request.args.projectKeys);
        const directoryPaths = nonEmptyStringArray(request.args.directoryPaths);
        const models = nonEmptyStringArray(request.args.models);
        const filters: ThreadSearchFilters = {
          ...(backend ? { backend } : {}),
          includeArchived: request.args.includeArchived === true,
          ...(projectKeys ? { projectKeys } : {}),
          ...(directoryPaths ? { directoryPaths } : {}),
          ...(models ? { models } : {}),
          ...buildThreadInspectionDateRange({
            updatedAfter: request.args.updatedAfter,
            updatedBefore: request.args.updatedBefore,
          }),
        };
        const searchLimit =
          request.args.agentOnly === true
            ? MAX_THREAD_INSPECTION_SEARCH_LIMIT
            : limit;
        const filterInventory = request.args.agentOnly === true
          ? (threads: AppServerThreadSummary[]) => this.agentThreads(threads)
          : undefined;
        const response = await searchService.search({
          ...(request.args.query !== undefined ? { query: request.args.query } : {}),
          filters,
          limit: searchLimit,
          ...(request.args.contentMode
            ? { contentMode: request.args.contentMode }
            : {}),
          ...(request.args.semanticMode
            ? { semanticMode: request.args.semanticMode }
            : {}),
        }, undefined, { caller: "search_threads", callId: request.context.callId }, filterInventory);
        const enriched = await this.enrichThreadSearchResults(response.results);
        const filtered =
          request.args.agentOnly === true
            ? enriched.filter((thread) => Boolean(thread.agent))
            : enriched;
        const threads = filtered
          .slice(0, limit)
          .map(toThreadInspectionSearchSummary);
        return await this.mergeFederatedThreadSearchResults({
          args: request.args,
          context: request.context,
          instanceId,
          includeRemote,
          limit,
          localResponse: {
            ok: true,
            data: {
              threads,
              totalCount: filtered.length,
              limit,
              truncated: response.truncated === true || filtered.length > limit,
              ...(pendingHandoffs.length ? { pendingHandoffs } : {}),
              ...(pendingWorkspaceMoves.length ? { pendingWorkspaceMoves } : {}),
              query: response.query,
              searchedScopes: response.searchedScopes,
              unavailableScopes: response.unavailableScopes,
              contentMode: response.contentMode,
              semanticMode: response.semanticMode,
            },
          },
        });
      }
      const listBackend = backend === "all" ? undefined : backend;
      const activeThreads = await this.host().listThreads({
        backend: listBackend,
        archived: false,
        callerReason: "agent-thread-inspection",
      });
      const threads =
        request.args.includeArchived === true
          ? dedupeThreadInspectionThreadSummaries([
              ...activeThreads,
              ...(await this.host().listThreads({
                backend: listBackend,
                archived: true,
                callerReason: "agent-thread-inspection:archived",
              })),
            ])
          : activeThreads;
      const enriched = await this.enrichThreadInspectionSummaries(threads);
      const filtered = filterThreadInspectionSummaries(enriched, {
        agentOnly: request.args.agentOnly === true,
        query: request.args.query,
      });
      return await this.mergeFederatedThreadSearchResults({
        args: request.args,
        context: request.context,
        instanceId,
        includeRemote,
        limit,
        localResponse: {
          ok: true,
          data: {
            threads: filtered.slice(0, limit).map(toThreadInspectionSearchSummary),
            totalCount: filtered.length,
            limit,
            truncated: filtered.length > limit,
            ...(pendingHandoffs.length ? { pendingHandoffs } : {}),
            ...(pendingWorkspaceMoves.length ? { pendingWorkspaceMoves } : {}),
          },
        },
      });
    }

    if (request.operation === "get_thread_status") {
      return await this.handleGetThreadStatusInspectionRequest(
        {
          ...request.args,
          backend: request.args.backend ?? request.context.backend,
          threadId: request.args.threadId ?? request.context.threadId,
        },
        request.context,
      );
    }

    if (request.operation === "read_thread" || request.operation === "export_thread_message") {
      return await this.handleReadThreadInspectionRequest(request);
    }

    if (request.operation === "attach_thread_pull_request") {
      return await this.forgeToolBridge.handleAttachThreadPullRequestInspectionRequest({
        ...request.args,
        backend: request.args.backend ?? request.context.backend,
        threadId: request.args.threadId ?? request.context.threadId,
      });
    }

    if (request.operation === "detach_thread_pull_request") {
      return await this.forgeToolBridge.handleDetachThreadPullRequestInspectionRequest({
        ...request.args,
        backend: request.args.backend ?? request.context.backend,
        threadId: request.args.threadId ?? request.context.threadId,
      });
    }

    if (request.operation === "check_thread_pull_request_status") {
      if (!this.forgeToolBridge.pullRequestStatusTool) {
        return {
          ok: false,
          error: {
            code: "unsupported_operation",
            message: "Pull request status checks are not available.",
          },
        };
      }
      return await this.forgeToolBridge.pullRequestStatusTool(
        {
          ...request.args,
          backend: request.args.backend ?? request.context.backend,
          threadId: request.args.threadId ?? request.context.threadId,
        },
        request.context,
      );
    }

    if (request.operation === "watch_thread_pull_request") {
      if (!this.forgeToolBridge.pullRequestWatchTool) {
        return {
          ok: false,
          error: {
            code: "unsupported_operation",
            message: "Pull request completion watches are not available.",
          },
        };
      }
      // Only arming a watch stores its requester; list and cancel do not.
      const provenance = (request.args.action ?? "watch") === "watch"
        ? await this.host().readCausalMessagingContext(request.context)
        : undefined;
      return await this.forgeToolBridge.pullRequestWatchTool({
        ...request.args,
        backend: request.args.backend ?? request.context.backend,
        threadId: request.args.threadId ?? request.context.threadId,
      }, provenance);
    }

    if (request.operation === "manage_thread_dependencies") {
      const host = this.host();
      if (!host.threadDependencyToolHandler) return threadInspectionFailure("unsupported_operation", "Thread dependencies are not available.");
      // The resumed turn may have lost the plan to compaction, so an agent must
      // write it down. This message is worded for an agent; the desktop
      // service refuses a blank plan from the operator's dialog too.
      if (request.args.action === "create"
        && (typeof request.args.continuation !== "string" || !request.args.continuation.trim())) {
        return threadInspectionFailure("invalid_arguments", "Provide continuation: the concrete steps this thread should take when the prerequisites are met, written so a reader without this conversation can act on them.");
      }
      return await host.threadDependencyToolHandler({
        ...request.args,
        ...(request.args.action === "create" && Array.isArray(request.args.conditions)
          ? { conditions: await this.withDependencyTitles(request.args.conditions) }
          : {}),
        backend: request.args.backend ?? request.context.backend,
        threadId: request.args.threadId ?? request.context.threadId,
      }, await this.host().readCausalMessagingContext(request.context), `agent:${request.context.backend}:${request.context.threadId}`);
    }

    if (request.operation === "schedule_follow_up") {
      const host = this.host();
      if (!host.agentFollowUpToolHandler) return threadInspectionFailure("unsupported_operation", "Follow-ups are not available.");
      // As handoff_task: a worker's time and worker limit belong to its run.
      // A follow-up would wake it past the run's deadline.
      if (host.isResearchWorker(request.context)) {
        return threadInspectionFailure("forbidden", "Research workers cannot schedule follow-ups; a run ends at its deadline. Post a finding and let the coordinating thread decide what to check later.");
      }
      // The thread is the caller's. Arguments cannot name another thread,
      // an actor or a role; the turn's stored origin supplies the contact.
      const provenance = await host.readCausalMessagingContext(request.context);
      const targetThread = { backend: request.context.backend, threadId: request.context.threadId };
      const reviewFix = host.isReviewFixTurn(request.context);
      const invokingTurnId = request.context.turnId?.trim() || undefined;
      return reviewFix || invokingTurnId
        ? await host.agentFollowUpToolHandler(request.args, targetThread, provenance, {
            ...(reviewFix ? { reviewFix: true } : {}),
            ...(invokingTurnId ? { invokingTurnId } : {}),
          })
        : await host.agentFollowUpToolHandler(request.args, targetThread, provenance);
    }

    if (request.operation === "notify_operator") {
      const host = this.host();
      if (!host.agentNotificationToolHandler) return threadInspectionFailure("unsupported_operation", "Operator notices are not available.");
      // A worker reports to its coordinating thread, which decides what
      // reaches the operator.
      if (host.isResearchWorker(request.context)) {
        return threadInspectionFailure("forbidden", "Research workers cannot notify the operator. Post a finding and let the coordinating thread decide.");
      }
      return await host.agentNotificationToolHandler(
        request.args,
        { backend: request.context.backend, threadId: request.context.threadId },
      );
    }

    if (request.operation === "mark_project_read") {
      const args = request.args;
      if (typeof args.projectKey !== "string" || !args.projectKey.trim()
        || (args.instanceId !== undefined && (typeof args.instanceId !== "string" || !args.instanceId.trim()))
        || Object.keys(args).some((key) => key !== "projectKey" && key !== "instanceId")) {
        return threadInspectionFailure("invalid_arguments", "Provide an exact projectKey and optional nonempty instanceId.");
      }
      const host = this.host();
      if (!host.agentThreadActions?.markProjectRead) {
        return threadInspectionFailure("unsupported_operation", "Project mark-read is unavailable on this instance.");
      }
      try {
        const projectRead = await host.agentThreadActions.markProjectRead({
          projectKey: args.projectKey,
          ...(args.instanceId !== undefined ? { instanceId: args.instanceId.trim() } : {}),
        });
        return { ok: true, data: { projectRead } };
      } catch (error) {
        return threadInspectionFailure("internal_error", error instanceof Error ? error.message : String(error));
      }
    }

    if (request.operation === "scan_thread_maintenance"
      || request.operation === "apply_thread_maintenance"
      || request.operation === "open_thread_maintenance") {
      return await this.handleThreadMaintenanceToolRequest(request);
    }

    if (request.operation === "rename_current_thread") {
      const args = request.args;
      if (typeof args.title !== "string" || !args.title.trim() || args.title.length > 200
        || Object.keys(args).some((key) => key !== "title")) {
        return threadInspectionFailure("invalid_arguments", "Provide only a title between 1 and 200 characters.");
      }
      return await this.handleMutateThreadInspectionRequest({
        backend: request.context.backend,
        threadId: request.context.threadId,
        includeRemote: false,
        title: args.title,
      }, request.context);
    }

    if (request.operation === "manage_thread_reactions") {
      return await this.handleManageThreadReactionsRequest(
        request.args,
        request.context,
      );
    }

    if (request.operation === "mutate_thread") {
      return await this.handleMutateThreadInspectionRequest(
        request.args,
        request.context,
      );
    }

    if (request.operation === "mutate_threads") {
      return await this.handleMutateThreadsInspectionRequest(
        request.args,
        request.context,
      );
    }

    return {
      ok: false,
      error: {
        code: "unsupported_operation",
        message: "Unsupported PwrAgent thread inspection operation.",
      },
    };
  }

  private async handleThreadMaintenanceToolRequest(
    request: Extract<PwrAgentThreadInspectionRequest, {
      operation: "scan_thread_maintenance" | "apply_thread_maintenance" | "open_thread_maintenance";
    }>,
  ): Promise<PwrAgentThreadInspectionResponse> {
    // Every answer must reach the agent within one MCP request's limit.
    const callStartedAt = Date.now();
    const handler = this.threadMaintenanceToolHandler;
    const scans = this.threadMaintenanceToolScans;
    if (!handler || !scans) return threadInspectionFailure("unsupported_operation", "Thread maintenance is unavailable on this instance.");
    const args = (request.args ?? {}) as Record<string, unknown>;
    const allowed = (keys: string[]) => Object.keys(args).every((key) => keys.includes(key));
    const projectKey = args.projectKey;
    if (projectKey !== undefined && (typeof projectKey !== "string" || !projectKey.trim())) {
      return threadInspectionFailure("invalid_arguments", "projectKey must be a nonempty project path.");
    }
    try {
      if (request.operation === "open_thread_maintenance") {
        if (!allowed(["projectKey"])) return threadInspectionFailure("invalid_arguments", "Pass only an optional projectKey.");
        const opened = handler.open(typeof projectKey === "string" ? { projectKey: projectKey.trim() } : {});
        return { ok: true, data: { maintenanceDialog: { opened } } };
      }
      if (request.operation === "scan_thread_maintenance") {
        if (!allowed(["projectKey", "rules", "scanId"])) return threadInspectionFailure("invalid_arguments", "Pass only projectKey, rules and scanId.");
        const rules = args.rules;
        if (rules !== undefined && (!rules || typeof rules !== "object" || Array.isArray(rules))) {
          return threadInspectionFailure("invalid_arguments", "rules must be an object.");
        }
        const scanId = args.scanId;
        if (scanId !== undefined && (typeof scanId !== "string" || !scanId.trim())) {
          return threadInspectionFailure("invalid_arguments", "scanId must be the nonempty scanId of an earlier scan.");
        }
        if (scanId !== undefined && (projectKey !== undefined || rules !== undefined)) {
          return threadInspectionFailure("invalid_arguments", "Pass scanId alone to read a scan, or projectKey and rules to start one.");
        }
        const outcome = typeof scanId === "string"
          ? await scans.read(scanId.trim(), THREAD_MAINTENANCE_TOOL_WAIT_MS)
          : await scans.start({
            ...(typeof projectKey === "string" ? { projectKey: projectKey.trim() } : {}),
            ...(rules ? { rules: rules as Partial<ThreadMaintenanceRules> } : {}),
          }, THREAD_MAINTENANCE_TOOL_WAIT_MS);
        const run = handler.getRun();
        switch (outcome.kind) {
          case "finished":
            return { ok: true, data: { maintenanceScan: summarizeThreadMaintenanceScan(outcome.scan, run) } };
          case "running":
            return { ok: true, data: { maintenanceScanPending: {
              scanId: outcome.scanId, running: true, startedAt: outcome.startedAt,
              ...(outcome.projectKey ? { projectKey: outcome.projectKey } : {}),
              ...(run ? { run: summarizeThreadMaintenanceRun(run) } : {}),
              guidance: "The scan is still running in PwrAgent and changes nothing. Call scan_thread_maintenance with only this scanId to read it. "
                + `Each call waits up to ${THREAD_MAINTENANCE_TOOL_WAIT_MS / 1_000} seconds. Do not start another scan.`,
            } } };
          case "failed":
            return threadInspectionFailure("internal_error", `The scan failed: ${outcome.message}`);
          case "missing":
            return threadInspectionFailure("not_found", "That scan is no longer available. Call scan_thread_maintenance again.");
        }
      }
      if (!allowed(["scanId", "archive", "removeCheckouts", "trashCheckouts", "removeEmptyFolders", "hibernate", "dryRun"])) {
        return threadInspectionFailure("invalid_arguments", "Pass only scanId, archive, removeCheckouts, trashCheckouts, removeEmptyFolders, hibernate and dryRun.");
      }
      const applyArgs = request.args as import("@pwragent/shared/contracts/thread-tools").ApplyThreadMaintenanceToolArgs;
      if (typeof applyArgs.scanId !== "string" || !applyArgs.scanId.trim()) {
        return threadInspectionFailure("invalid_arguments", "Pass the scanId from scan_thread_maintenance.");
      }
      for (const key of ["archive", "removeCheckouts", "trashCheckouts", "hibernate"] as const) {
        if (applyArgs[key] !== undefined && !Array.isArray(applyArgs[key])) {
          return threadInspectionFailure("invalid_arguments", `${key} must be an array.`);
        }
      }
      const scan = handler.getScan(applyArgs.scanId.trim());
      if (!scan) return threadInspectionFailure("not_found", "That scan is no longer available. Call scan_thread_maintenance again.");
      const plan = planThreadMaintenanceApply(applyArgs, scan, {
        backend: request.context.backend, threadId: request.context.threadId,
      });
      if ("error" in plan) return threadInspectionFailure("invalid_arguments", plan.error);
      if (applyArgs.dryRun === true) return { ok: true, data: { maintenancePlan: plan.summary, dryRun: true } };
      if (handler.getRun()?.running) {
        return threadInspectionFailure("forbidden", "Thread maintenance is already running. Wait for it, then scan again.");
      }
      const approved = await this.requestThreadMaintenanceConfirmation({
        backend: request.context.backend,
        threadId: request.context.threadId,
        turnId: request.context.turnId,
        itemId: request.context.callId,
        requestId: `thread-maintenance:${scan.scanId}:${request.context.callId?.trim() || randomUUID()}`,
        question: threadMaintenanceConfirmationQuestion(plan.summary),
      });
      if (!approved) {
        return threadInspectionFailure("forbidden", "The operator declined this thread maintenance run. Do not retry it. Ask the operator what to change.");
      }
      const { done } = handler.start(plan.request);
      // The operator's answer to the card counts against the same limit.
      const waitMs = Math.max(0, THREAD_MAINTENANCE_TOOL_WAIT_MS - (Date.now() - callStartedAt));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited = await Promise.race([
        done,
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), waitMs); }),
      ]).finally(() => clearTimeout(timer));
      const run = waited ?? handler.getRun();
      if (!run) return threadInspectionFailure("internal_error", "Thread maintenance did not report a run.");
      return { ok: true, data: { maintenanceRun: summarizeThreadMaintenanceRun(run) } };
    } catch (error) {
      return threadInspectionFailure("internal_error", error instanceof Error ? error.message : String(error));
    }
  }

  /** One approve-or-cancel card on the calling thread. Resolves false on
   * anything but an explicit approval. */
  async requestThreadMaintenanceConfirmation(params: {
    backend: AppServerBackendKind;
    threadId: string;
    turnId?: string;
    itemId?: string;
    requestId: string;
    question: string;
    header?: string;
    approveLabel?: string;
    approveDescription?: string;
  }): Promise<boolean> {
    const key = buildPendingRequestKey({ backend: params.backend, threadId: params.threadId, requestId: params.requestId });
    const notification: AppServerPendingRequestNotification = {
      method: "item/tool/requestUserInput",
      params: {
        threadId: params.threadId,
        ...(params.turnId ? { turnId: params.turnId } : {}),
        ...(params.itemId ? { itemId: params.itemId } : {}),
        requestId: params.requestId,
        questions: [{
          id: THREAD_MAINTENANCE_CONFIRM_QUESTION_ID,
          header: params.header ?? "Thread maintenance",
          question: params.question,
          isOther: false,
          isSecret: false,
          options: [
            { label: params.approveLabel ?? THREAD_MAINTENANCE_CONFIRM_APPROVE_LABEL,
              description: params.approveDescription ?? "Run exactly these changes. Each item is checked again first." },
            { label: "Cancel", description: "Change nothing." },
          ],
        }],
      },
    };
    const response = await new Promise<SubmitServerRequestRequest["response"]>((resolve, reject) => {
      this.host().pendingServerRequests.set(key, { backend: params.backend, notification, resolve, reject });
      void this.context.emit({ backend: params.backend, notification }).catch((error) => {
        backendRegistryLog.error("failed to publish thread maintenance confirmation; keeping request pending", {
          backend: params.backend, threadId: params.threadId, requestId: params.requestId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });
    const answers = (response as AppServerToolRequestUserInputResponse)?.answers?.[THREAD_MAINTENANCE_CONFIRM_QUESTION_ID]?.answers;
    return Array.isArray(answers) && answers.length === 1
      && answers[0] === (params.approveLabel ?? THREAD_MAINTENANCE_CONFIRM_APPROVE_LABEL);
  }

  private async mergeFederatedThreadSearchResults(params: {
    args: Extract<
      PwrAgentThreadInspectionRequest,
      { operation: "search_threads" }
    >["args"];
    context: PwrAgentThreadInspectionRequest["context"];
    instanceId?: string;
    includeRemote: boolean;
    limit: number;
    localResponse: Extract<PwrAgentThreadInspectionResponse, { ok: true }>;
  }): Promise<PwrAgentThreadInspectionResponse> {
    const host = this.host();
    if (!params.includeRemote || !host.federationHandler) {
      return params.localResponse;
    }
    const localData = params.localResponse.data;
    if (!("threads" in localData)) {
      return params.localResponse;
    }

    const hasUnsupportedRemoteFilters =
      params.args.agentOnly === true
      || Boolean(nonEmptyStringArray(params.args.directoryPaths))
      || Boolean(nonEmptyStringArray(params.args.models))
      || params.args.contentMode === "required"
      || params.args.semanticMode === "required";
    if (hasUnsupportedRemoteFilters) {
      if (params.instanceId) {
        return threadInspectionFailure(
          "invalid_arguments",
          "instanceId cannot be combined with local-only Agent, directory, model, required transcript, or required semantic filters.",
        );
      }
      return params.localResponse;
    }

    const backend = readThreadInspectionBackend(params.args.backend);
    const projectKeys = nonEmptyStringArray(params.args.projectKeys);
    const response = await host.federationHandler({
      operation: "search_federation_threads",
      context: params.context,
      args: {
        query: params.args.query?.trim() ?? "",
        scope: "remote",
        ...(backend ? { backend } : {}),
        ...(params.args.includeArchived === true
          ? { includeArchived: true }
          : {}),
        ...(projectKeys ? { projectKeys } : {}),
        ...(params.args.updatedAfter !== undefined
          ? { updatedAfter: params.args.updatedAfter }
          : {}),
        ...(params.args.updatedBefore !== undefined
          ? { updatedBefore: params.args.updatedBefore }
          : {}),
        ...(params.instanceId ? { instanceId: params.instanceId } : {}),
        limit: params.limit,
      },
    });
    if (!response.ok) {
      if (params.instanceId) {
        return threadInspectionFailure(
          response.error.code === "turn_start_failed"
            ? "internal_error"
            : response.error.code,
          response.error.message,
        );
      }
      return params.localResponse;
    }
    if (!("results" in response.data)) {
      return params.localResponse;
    }

    const remoteThreads = response.data.results
      .map(
        (entry): ThreadInspectionSummary => ({
          backend: entry.backend,
          threadId: entry.threadId,
          instanceId: entry.instanceId,
          instanceLabel: entry.instanceLabel,
          threadLink: entry.threadLink,
          title: entry.title,
          updatedAt: entry.updatedAt,
          archivedAt: entry.archivedAt,
          projectKey: entry.projectKey,
          linkedDirectories: [],
          score: entry.score,
        }),
      );
    const localThreads = normalizeThreadInspectionSearchRanks(
      params.instanceId ? [] : localData.threads,
    );
    const normalizedRemoteThreads = normalizeThreadInspectionSearchRanks(
      remoteThreads,
    );
    const threads = [...localThreads, ...normalizedRemoteThreads]
      .sort(
        (left, right) =>
          (right.score ?? 0) - (left.score ?? 0)
          || (right.updatedAt ?? right.createdAt ?? 0)
            - (left.updatedAt ?? left.createdAt ?? 0),
      );
    const totalCount = (params.instanceId ? 0 : localData.totalCount)
      + response.data.totalCount;
    return {
      ok: true,
      data: {
        ...localData,
        threads: threads.slice(0, params.limit),
        totalCount,
        truncated:
          localData.truncated
          || response.data.truncated
          || totalCount > params.limit,
        searchedInstances: response.data.searchedInstances,
        federationFailures: response.data.failures,
      },
    };
  }

  /**
   * Agents usually register dependencies from ids alone. Save each
   * prerequisite's current title so the operator's rail and the continuation
   * prompt name it. Best effort: an unknown thread keeps its id.
   */
  private async withDependencyTitles<T>(conditions: T[]): Promise<T[]> {
    type Untitled = { backend: AppServerBackendKind; threadId: string };
    const untitled = (condition: unknown): condition is Untitled =>
      Boolean(condition) && typeof condition === "object"
      && typeof (condition as { backend?: unknown }).backend === "string"
      && typeof (condition as { threadId?: unknown }).threadId === "string"
      && (condition as { title?: unknown }).title === undefined
      // A peer's thread or "something else" is not in this machine's list.
      && (condition as { subject?: unknown }).subject === undefined
      && (condition as { target?: unknown }).target === undefined
      && (condition as { ciRun?: unknown }).ciRun === undefined;
    const missing = (conditions as unknown[]).filter(untitled);
    if (missing.length === 0) return conditions;
    const titles = new Map<string, string>();
    for (const backend of new Set(missing.map((condition) => condition.backend))) {
      try {
        const wanted = new Set(missing.filter((condition) => condition.backend === backend).map((condition) => condition.threadId));
        for (const thread of await this.host().listThreads({ backend, archived: false, callerReason: "thread-dependency-titles" })) {
          if (!wanted.has(thread.id)) continue;
          const title = truncateThreadDependencyTitle(thread.title.trim());
          if (title) titles.set(JSON.stringify([backend, thread.id]), title);
        }
      } catch {
        // Titles are display-only; registration validates the thread itself.
      }
    }
    return conditions.map((condition) => {
      if (!untitled(condition)) return condition;
      const title = titles.get(JSON.stringify([condition.backend, condition.threadId]));
      return title ? { ...condition, title } : condition;
    });
  }

  private async handleGetThreadStatusInspectionRequest(
    args: GetThreadStatusToolArgs & {
      backend: AppServerBackendKind;
      threadId: string;
    },
    context: PwrAgentThreadInspectionRequest["context"],
  ): Promise<PwrAgentThreadInspectionResponse> {
    if (!isAppServerBackendKind(args.backend)) {
      return threadInspectionFailure(
        "invalid_arguments",
        "backend must be a known PwrAgent backend.",
      );
    }
    const threadId = args.threadId.trim();
    const instanceId = args.instanceId?.trim();
    const includeRemote = args.includeRemote !== false;
    if (!threadId) {
      return threadInspectionFailure("invalid_arguments", "threadId is required.");
    }
    if (Object.hasOwn(args, "instanceId") && !instanceId) {
      return threadInspectionFailure(
        "invalid_arguments",
        "instanceId must be a non-empty string when provided.",
      );
    }
    if (instanceId && !includeRemote) {
      return threadInspectionFailure(
        "invalid_arguments",
        "instanceId cannot be used when includeRemote is false.",
      );
    }

    let localError: unknown;
    if (!instanceId) {
      try {
        const activeThreads = await this.host().listThreads({
          backend: args.backend,
          archived: false,
          callerReason: "agent-thread-inspection",
        });
        let candidateThreads = activeThreads.filter(
          (thread) => thread.id === threadId,
        );
        let archived = false;
        if (candidateThreads.length === 0) {
          archived = true;
          candidateThreads = (
            await this.host().listThreads({
              backend: args.backend,
              archived: true,
              callerReason: "agent-thread-inspection:archived",
            })
          ).filter((thread) => thread.id === threadId);
        }
        const [summary] =
          await this.enrichThreadInspectionSummaries(candidateThreads);
        if (summary) {
          const read = await this.host().readThread({
            backend: args.backend,
            includeTurns: false,
            limit: 0,
            threadId,
          }).catch(() => undefined);
          const status = read?.threadStatus ?? read?.replay.threadStatus;
          const failure = !read ? latestRecordedFailure((await this.context.stores.threads.getThreadOverlayState({
            backend: args.backend, threadId,
          }))?.turnFailureLog) : undefined;
          const lastError = read ? inspectionError(read) : failure ? recordedTurnError(failure) : undefined;
          const queueKey = buildThreadIdentityKey(args.backend, threadId);
          const queued = this.host().getQueuedExecutionModesSnapshot()[queueKey];
          const pendingHandoffs = this.host().getPendingThreadHandoffsForInspection({
            backend: args.backend,
            sourceThreadId: threadId,
          });
          const pendingWorkspaceMoves =
            this.host().getPendingThreadWorkspaceMovesForInspection({
              backend: args.backend,
              sourceThreadId: threadId,
            });
          const prAutomation =
            await this.host().threadPrAutoDispatchHandler?.inspect?.(
              {
                backend: args.backend,
                threadId,
              },
              context,
            );
          const pendingMessages = this.host().threadTurnQueue.pendingAgentMessages(
            { backend: args.backend, threadId },
            { backend: context.backend, threadId: context.threadId },
          ).map(({ entry, ...receipt }) => ({
            ...receipt,
            queueEntryId: entry.id,
            createdAt: entry.createdAt,
            promptPreview: truncateThreadInspectionText(
              entry.input.flatMap(item => item.type === "text" ? [item.text] : []).join("\n"), 240,
            ),
          }));
          const pendingApprovals = this.pendingApprovalsForInspection(
            args.backend,
            threadId,
            context.backend === args.backend && context.threadId === threadId,
          );
          return {
            ok: true,
            data: {
              thread: {
                ...summary,
                archived,
                status,
                ...(lastError ? { lastError } : {}),
                queuedExecutionMode: queued?.mode,
                queuedExecutionModeAt: queued?.queuedAt,
                pendingMessages,
                ...(prAutomation ? { prAutomation } : {}),
                ...(pendingApprovals.length
                  ? { pendingApprovals, pendingApprovalGuidance: PENDING_APPROVAL_GUIDANCE }
                  : {}),
                ...(pendingHandoffs.length ? { pendingHandoffs } : {}),
                ...(pendingWorkspaceMoves.length
                  ? { pendingWorkspaceMoves }
                  : {}),
              },
            },
          };
        }
      } catch (error) {
        localError = error;
      }
    }

    const host = this.host();
    if (includeRemote && host.federatedThreadInspectionHandler) {
      try {
        const remote = await host.federatedThreadInspectionHandler({
          backend: args.backend,
          threadId,
          ...(instanceId ? { instanceId } : {}),
          limit: 0,
          includeTurns: false,
        });
        if (remote) {
          const lastError = inspectionError(remote.read);
          const summary = remote.summary
            ? toThreadInspectionSummaryFromNavigation(remote.summary)
            : toThreadInspectionSummary(remote.thread, undefined, undefined);
          return {
            ok: true,
            data: {
              thread: {
                ...summary,
                instanceId: remote.instanceId,
                instanceLabel: remote.instanceLabel,
                ...(remote.archived !== undefined ? { archived: remote.archived } : {}),
                threadLink: buildThreadMarkdownLink({
                  backend: args.backend,
                  threadId,
                  instanceId: remote.instanceId,
                  title: summary.title,
                }),
                ...(lastError ? { lastError } : {}),
                status:
                  remote.read.threadStatus
                  ?? remote.read.replay.threadStatus,
              },
            },
          };
        }
      } catch (error) {
        return federatedThreadInspectionFailure(error);
      }
    }

    if (localError) {
      return federatedThreadInspectionFailure(localError);
    }

    return threadInspectionFailure(
      "not_found",
      `Thread ${args.backend}:${threadId} was not found${
        includeRemote ? " locally or on a connected Federation peer" : " locally"
      }.`,
    );
  }

  private async handleManageThreadReactionsRequest(
    rawArgs: ManageThreadReactionsToolArgs,
    context: PwrAgentThreadInspectionRequest["context"],
  ): Promise<PwrAgentThreadInspectionResponse> {
    const parsed = parseManageThreadReactionsToolArgs(rawArgs, {
      backend: context.backend,
      threadId: context.threadId,
    });
    if (!parsed.ok) {
      return threadInspectionFailure("invalid_arguments", parsed.message);
    }
    const {
      action,
      backend,
      threadId,
      targetsCaller,
      instanceId,
      includeRemote,
      dryRun,
      mutation,
    } = parsed.value;

    let localError: unknown;
    let localOverlay: ThreadOverlayState | undefined;
    let handleLocally = false;

    if (!instanceId) {
      if (targetsCaller) {
        handleLocally = true;
      } else {
        // Check the indexed local overlay table first (O(1)) so targeting
        // existing local threads never scans full active/archived listings.
        localOverlay = await this.context.stores.threads.getThreadOverlayState({
          backend,
          threadId,
        });
        if (localOverlay) {
          handleLocally = true;
        } else {
          try {
            handleLocally = await this.hasLocalThread({ backend, threadId });
          } catch (error) {
            localError = error;
          }
        }
      }
    }

    if (handleLocally) {
      if (!mutation) {
        const overlay = localOverlay ?? await this.context.stores.threads.getThreadOverlayState({
          backend,
          threadId,
        });
        return {
          ok: true,
          data: {
            threadReactions: {
              action: "get",
              backend,
              threadId,
              reactions: [...(overlay?.reactions ?? [])],
              changed: false,
              dryRun: false,
            },
          },
        };
      }
      const mutateThreadReactions = this.host().agentThreadActions?.mutateThreadReactions;
      if (!mutateThreadReactions) {
        return threadInspectionFailure(
          "unsupported_operation",
          "Thread reaction mutations are not available in this PwrAgent host.",
        );
      }
      const result = await mutateThreadReactions({
        backend,
        threadId,
        mutation,
        dryRun,
        maxReactions: MAX_THREAD_REACTIONS,
      });
      if (!result.ok) {
        return threadInspectionFailure("invalid_arguments", result.message);
      }
      return {
        ok: true,
        data: {
          threadReactions: {
            action,
            backend,
            threadId,
            reactions: result.reactions,
            previousReactions: result.previousReactions,
            changed: result.changed,
            dryRun,
            ...(result.added.length ? { added: result.added } : {}),
            ...(result.removed.length ? { removed: result.removed } : {}),
          },
        },
      };
    }

    let remoteResult: PwrAgentFederatedThreadReactionsResult | undefined;
    if (includeRemote && this.federatedThreadReactionsHandler) {
      // An omitted instanceId can still resolve to a connected peer. Recheck
      // remote-control scope against the trusted invoking turn before touching
      // any peer.
      const denied = await this.host().dynamicToolPermissionDenied(
        context.backend,
        "thread_inspection",
        {
          threadId: context.threadId,
          turnId: context.turnId,
          tool: "manage_thread_reactions",
          arguments: { ...rawArgs, includeRemote: true },
        },
      );
      if (denied) {
        return threadInspectionFailure(
          "forbidden",
          messagingSourceDenialMessage(denied) ?? `Missing permission: ${denied}.`,
        );
      }
      try {
        remoteResult = await this.federatedThreadReactionsHandler({
          backend,
          threadId,
          ...(instanceId ? { instanceId } : {}),
          ...(mutation ? { mutation } : {}),
          dryRun,
        });
      } catch (error) {
        return federatedThreadInspectionFailure(error);
      }
    }

    if (remoteResult) {
      return {
        ok: true,
        data: {
          threadReactions: {
            action,
            backend,
            threadId,
            instanceId: remoteResult.instanceId,
            instanceLabel: remoteResult.instanceLabel,
            reactions: remoteResult.reactions,
            ...(remoteResult.previousReactions !== undefined
              ? { previousReactions: remoteResult.previousReactions }
              : {}),
            changed: remoteResult.changed,
            dryRun,
            ...(remoteResult.added?.length ? { added: remoteResult.added } : {}),
            ...(remoteResult.removed?.length ? { removed: remoteResult.removed } : {}),
          },
        },
      };
    }

    if (localError) {
      return federatedThreadInspectionFailure(localError);
    }

    return threadInspectionFailure(
      "not_found",
      `Thread ${backend}:${threadId} was not found${
        includeRemote ? " locally or on a connected Federation peer" : " locally"
      }.`,
    );
  }

  private async hasLocalThread(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<boolean> {
    const activeThreads = await this.host().listThreads({
      backend: params.backend,
      archived: false,
      callerReason: "agent-thread-inspection",
    });
    if (activeThreads.some((thread) => thread.id === params.threadId)) {
      return true;
    }
    const archivedThreads = await this.host().listThreads({
      backend: params.backend,
      archived: true,
      callerReason: "agent-thread-inspection:archived",
    });
    return archivedThreads.some((thread) => thread.id === params.threadId);
  }

  async readThreadInspectionSummaryForMutation(params: {
    backend: AppServerBackendKind;
    threadId: string;
    /** Bypass the list cache, for a change computed from `updatedAt`. */
    fresh?: boolean;
  }): Promise<ThreadInspectionSummary | undefined> {
    const activeThreads = await this.host().listThreads({
      backend: params.backend,
      archived: false,
      callerReason: "agent-thread-inspection",
      ...(params.fresh ? { forceRefresh: true } : {}),
    });
    let candidateThreads = activeThreads.filter(
      (thread) => thread.id === params.threadId,
    );
    let archived = false;
    if (candidateThreads.length === 0) {
      archived = true;
      candidateThreads = (
        await this.host().listThreads({
          backend: params.backend,
          archived: true,
          callerReason: "agent-thread-inspection:archived",
        })
      ).filter((thread) => thread.id === params.threadId);
    }
    const [summary] = await this.enrichThreadInspectionSummaries(candidateThreads);
    return summary ? { ...summary, archived } : undefined;
  }

  /**
   * Why `mutate_thread` would refuse a parent change, checked before anything
   * changes and on a dry run too. No `parent` means a detach.
   */
  private async checkThreadParentChange(params: {
    backend: AppServerBackendKind;
    threadId: string;
    threadLabel: string;
    parent?: { backend: AppServerBackendKind; threadId: string };
  }): Promise<PwrAgentThreadInspectionResponse | undefined> {
    if (!this.host().agentThreadActions?.setThreadParent) {
      return threadInspectionFailure(
        "internal_error",
        "Thread grouping is not available in this process.",
      );
    }
    if (!params.parent) {
      const overlay = await this.context.stores.threads.getThreadOverlayState({
        backend: params.backend,
        threadId: params.threadId,
      });
      return overlay?.parentThreadId?.trim()
        ? undefined
        : threadInspectionFailure(
            "invalid_arguments",
            `${params.threadLabel} is not a sub-thread.`,
          );
    }
    const parent = params.parent;
    const parentLabel = `Parent thread ${parent.backend}:${parent.threadId}`;
    // Only existence and archive state matter here, so the provider's own
    // lists answer it without an inspection summary's enrichment. A list
    // that fails is reported as such, not as a missing parent.
    let archived: boolean;
    try {
      const listed = async (archivedList: boolean) => (await this.host().listThreads({
        backend: parent.backend,
        archived: archivedList,
        callerReason: archivedList ? "agent-thread-parent:archived" : "agent-thread-parent",
      })).some((thread) => thread.id === parent.threadId);
      if (await listed(false)) {
        archived = false;
      } else if (await listed(true)) {
        archived = true;
      } else {
        return threadInspectionFailure(
          "not_found",
          `${parentLabel} was not found on this instance.`,
        );
      }
    } catch (error) {
      return federatedThreadInspectionFailure(error);
    }
    // An archived parent cannot own a live tray row.
    if (archived) {
      return threadInspectionFailure(
        "invalid_arguments",
        `${parentLabel} is archived.`,
      );
    }
    // The same walk the store repeats inside its write.
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const seen = new Set<string>();
    let cursor: { backend: AppServerBackendKind; threadId: string } | undefined = params.parent;
    while (cursor && seen.size < MAX_THREAD_PARENT_CHECK_DEPTH) {
      const key = buildThreadIdentityKey(cursor.backend, cursor.threadId);
      if (key === threadKey) {
        return threadInspectionFailure(
          "invalid_arguments",
          `${parentLabel} is a sub-thread of ${params.threadLabel}. A thread cannot become a sub-thread of its own sub-thread.`,
        );
      }
      if (seen.has(key)) break;
      seen.add(key);
      const overlay = await this.context.stores.threads.getThreadOverlayState(cursor);
      const nextId = overlay?.parentThreadId?.trim();
      cursor = nextId && !overlay!.parentThreadInstanceId
        ? { backend: overlay!.parentThreadBackend ?? cursor.backend, threadId: nextId }
        : undefined;
    }
    return undefined;
  }

  async mutateThreadParentV1(
    request: MutateThreadParentV1Request,
  ): Promise<PwrAgentThreadInspectionResponse> {
    if (typeof request.dryRun !== "boolean") {
      return threadInspectionFailure("invalid_arguments", "dryRun must be a boolean.");
    }
    // Whitelist the versioned fields: an inbound peer cannot forward another
    // mutation or a routing hint through this grouping-only method.
    return await this.handleMutateThreadInspectionRequest({
      backend: request.backend,
      threadId: request.threadId,
      ...(Object.hasOwn(request, "parentThreadId") ? { parentThreadId: request.parentThreadId } : {}),
      ...(Object.hasOwn(request, "parentBackend") ? { parentBackend: request.parentBackend } : {}),
      ...(Object.hasOwn(request, "detachFromParent") ? { detachFromParent: request.detachFromParent } : {}),
      dryRun: request.dryRun,
      includeRemote: false,
    });
  }

  private async handleMutateThreadInspectionRequest(
    args: MutateThreadToolArgs,
    context?: PwrAgentThreadInspectionRequest["context"],
  ): Promise<PwrAgentThreadInspectionResponse> {
    if (!isAppServerBackendKind(args.backend)) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: "backend must be a known PwrAgent backend.",
        },
      };
    }
    const threadId = args.threadId?.trim();
    if (!threadId) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: "threadId is required.",
        },
      };
    }
    const instanceId = args.instanceId?.trim();
    const includeRemote = args.includeRemote !== false;
    if (Object.hasOwn(args, "instanceId") && !instanceId) {
      return threadInspectionFailure(
        "invalid_arguments",
        "instanceId must be a non-empty string when provided.",
      );
    }
    if (instanceId && !includeRemote) {
      return threadInspectionFailure(
        "invalid_arguments",
        "instanceId cannot be used when includeRemote is false.",
      );
    }

    const dryRun = args.dryRun === true;

    let title: string | undefined;
    if (Object.hasOwn(args, "title")) {
      if (typeof args.title !== "string" || !args.title.trim()) {
        return {
          ok: false,
          error: {
            code: "invalid_arguments",
            message: "title must be a non-empty string when provided.",
          },
        };
      }
      title = args.title.trim();
    }

    const modelSettings = readThreadMutationModelSettings(args);
    if (modelSettings.error) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: modelSettings.error,
        },
      };
    }

    let executionMode: ThreadExecutionMode | undefined;
    if (Object.hasOwn(args, "executionMode")) {
      if (!isThreadExecutionMode(args.executionMode)) {
        return {
          ok: false,
          error: {
            code: "invalid_arguments",
            message: "executionMode must be default, auto, or full-access when provided.",
          },
        };
      }
      executionMode = args.executionMode;
      // The same ceiling for the caller's own thread, another local thread,
      // and a peer's: checked here, before the owner is resolved. Without a
      // calling thread there is no access to keep, so nothing above Default.
      const accessRefusal = checkAgentAccessRequest(
        context
          ? await this.host().resolveAgentCallerExecutionMode(context)
          : "default",
        { executionMode },
      );
      if (accessRefusal) {
        return threadInspectionFailure(accessRefusal.code, accessRefusal.message);
      }
    }

    let projectPath: string | undefined;
    if (Object.hasOwn(args, "projectPath")) {
      if (typeof args.projectPath !== "string" || !args.projectPath.trim()) {
        return threadInspectionFailure(
          "invalid_arguments",
          "projectPath must be a non-empty string when provided.",
        );
      }
      projectPath = args.projectPath.trim();
    }

    for (const field of ["archive", "pinned", "unread", "locked", "settled"] as const) {
      if (Object.hasOwn(args, field) && typeof args[field] !== "boolean") {
        return threadInspectionFailure(
          "invalid_arguments",
          field === "archive"
            ? "archive must be true to archive the thread or false to restore it."
            : `${field} must be a boolean when provided.`,
        );
      }
    }
    const archive = args.archive;
    if (Object.hasOwn(args, "waitForCleanup") && typeof args.waitForCleanup !== "boolean") {
      return threadInspectionFailure(
        "invalid_arguments",
        "waitForCleanup must be a boolean when provided.",
      );
    }
    if (args.waitForCleanup !== undefined && archive !== true) {
      return threadInspectionFailure(
        "invalid_arguments",
        "waitForCleanup is only valid when archive is true.",
      );
    }
    const backgroundCleanup = archive === true && args.waitForCleanup !== true;
    const pinned = args.pinned;
    const unread = args.unread;
    const settled = args.settled;
    const lockNoteProvided = Object.hasOwn(args, "lockNote");
    if (lockNoteProvided && typeof args.lockNote !== "string") {
      return threadInspectionFailure(
        "invalid_arguments",
        "lockNote must be a string when provided.",
      );
    }
    if (lockNoteProvided && args.locked === false) {
      return threadInspectionFailure(
        "invalid_arguments",
        "lockNote cannot be combined with locked false. Unlocking drops the note.",
      );
    }
    const lockNote = lockNoteProvided ? normalizeThreadLockNote(args.lockNote) ?? "" : undefined;
    const locked = args.locked ?? (lockNoteProvided ? true : undefined);

    let parentThreadId: string | undefined;
    if (Object.hasOwn(args, "parentThreadId")) {
      if (typeof args.parentThreadId !== "string" || !args.parentThreadId.trim()) {
        return threadInspectionFailure(
          "invalid_arguments",
          "parentThreadId must be a non-empty string when provided.",
        );
      }
      parentThreadId = args.parentThreadId.trim();
    }
    if (Object.hasOwn(args, "parentBackend")) {
      if (typeof args.parentBackend !== "string" || !isAppServerBackendKind(args.parentBackend)) {
        return threadInspectionFailure(
          "invalid_arguments",
          "parentBackend must be a known PwrAgent backend when provided.",
        );
      }
      if (parentThreadId === undefined) {
        return threadInspectionFailure(
          "invalid_arguments",
          "parentBackend requires parentThreadId.",
        );
      }
    }
    if (Object.hasOwn(args, "detachFromParent") && typeof args.detachFromParent !== "boolean") {
      return threadInspectionFailure(
        "invalid_arguments",
        "detachFromParent must be a boolean when provided.",
      );
    }
    const detachFromParent = args.detachFromParent === true;
    const parentBackend = parentThreadId !== undefined
      ? args.parentBackend ?? args.backend
      : undefined;
    if (parentThreadId !== undefined && detachFromParent) {
      return threadInspectionFailure(
        "invalid_arguments",
        "detachFromParent cannot be combined with parentThreadId.",
      );
    }
    if (parentThreadId === threadId && parentBackend === args.backend) {
      return threadInspectionFailure(
        "invalid_arguments",
        "A thread cannot be its own parent.",
      );
    }
    // A sub-thread carries no pin: the parent change clears it.
    if (parentThreadId !== undefined && pinned === true) {
      return threadInspectionFailure(
        "invalid_arguments",
        "pinned true cannot be combined with parentThreadId. A sub-thread is not pinned.",
      );
    }
    const parentChange = parentThreadId !== undefined || detachFromParent;

    const changes: ThreadMutationAppliedChange[] = [];
    if (title !== undefined) {
      changes.push({
        field: "title",
        status: dryRun ? "would_apply" : "applied",
        to: title,
      });
    }
    if (modelSettings.value) {
      changes.push({
        field: "model_settings",
        status: dryRun ? "would_apply" : "applied",
        to: modelSettings.value,
      });
    }
    if (executionMode !== undefined) {
      changes.push({
        field: "execution_mode",
        status: dryRun ? "would_apply" : "applied",
        to: executionMode,
      });
    }
    if (projectPath !== undefined) {
      changes.push({
        field: "project",
        status: dryRun ? "would_apply" : "applied",
        to: projectPath,
      });
    }
    if (archive !== undefined) {
      changes.push({
        field: "archive",
        status: dryRun ? "would_apply" : "applied",
        to: archive,
      });
    }
    if (pinned !== undefined) {
      changes.push({
        field: "pinned",
        status: dryRun ? "would_apply" : "applied",
        to: pinned,
      });
    }
    if (unread !== undefined) {
      changes.push({
        field: "unread",
        status: dryRun ? "would_apply" : "applied",
        to: unread,
      });
    }
    if (locked !== undefined) {
      changes.push({
        field: "locked",
        status: dryRun ? "would_apply" : "applied",
        to: locked,
      });
    }
    if (lockNote !== undefined) {
      changes.push({
        field: "lock_note",
        status: dryRun ? "would_apply" : "applied",
        to: lockNote,
      });
    }
    if (settled !== undefined) {
      changes.push({
        field: "settled",
        status: dryRun ? "would_apply" : "applied",
        to: settled,
      });
    }
    if (parentChange) {
      changes.push({
        field: "parent",
        status: dryRun ? "would_apply" : "applied",
        to: parentThreadId !== undefined
          ? { backend: parentBackend, threadId: parentThreadId }
          : null,
      });
    }

    if (changes.length === 0) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message:
            "At least one mutation field is required: title, model, serviceTier, reasoningEffort, fastMode, executionMode, projectPath, archive, pinned, unread, locked, lockNote, settled, parentThreadId, or detachFromParent.",
        },
      };
    }
    if (archive !== undefined && changes.length > 1) {
      return threadInspectionFailure(
        "invalid_arguments",
        "archive cannot be combined with other changes. Archive or restore the thread in a call of its own.",
      );
    }
    // The turn making this call runs in the invoking thread. Archiving it or
    // relinking its workspace would pull that thread out from under the turn
    // that still has to report the result.
    if (
      (archive === true || projectPath !== undefined)
      && context
      && !instanceId
      && args.backend === context.backend
      && threadId === context.threadId
    ) {
      return threadInspectionFailure(
        "forbidden",
        "mutate_thread cannot archive or move the thread running this turn.",
      );
    }

    let localError: unknown;
    let localSummary: ThreadInspectionSummary | undefined;
    if (!instanceId) {
      try {
        localSummary = await this.readThreadInspectionSummaryForMutation({
          backend: args.backend,
          threadId,
          // The seen watermark is the thread's last update: one read from a
          // cached list lands behind a newer update and leaves it unread.
          fresh: unread !== undefined,
        });
      } catch (error) {
        localError = error;
      }
    }
    const localOverlay = !instanceId && !localSummary
      ? await this.context.stores.threads.getThreadOverlayState({
          backend: args.backend,
          threadId,
        })
      : undefined;
    const mutateLocally = Boolean(localSummary || localOverlay);
    let remoteOwner: PwrAgentFederatedThreadMutationResult | undefined;
    if (!mutateLocally && includeRemote && this.federatedThreadMutationHandler) {
      if (parentChange && context) {
        // An omitted instanceId can still resolve to a peer. Recheck scope
        // with the trusted invoking turn before the handler can mutate it.
        const denied = await this.host().dynamicToolPermissionDenied(context.backend, "thread_inspection", {
          threadId: context.threadId,
          turnId: context.turnId,
          tool: "mutate_thread",
          arguments: { ...args, includeRemote: true },
        });
        if (denied) return threadInspectionFailure("forbidden", messagingSourceDenialMessage(denied) ?? `Missing permission: ${denied}.`);
      }
      try {
        remoteOwner = await this.federatedThreadMutationHandler({
          backend: args.backend,
          threadId,
          ...(instanceId ? { instanceId } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(modelSettings.value ? { modelSettings: modelSettings.value } : {}),
          ...(executionMode !== undefined ? { executionMode } : {}),
          ...(projectPath !== undefined ? { projectPath } : {}),
          ...(archive !== undefined ? { archive } : {}),
          ...(backgroundCleanup ? { backgroundCleanup: true } : {}),
          ...(pinned !== undefined ? { pinned } : {}),
          ...(unread !== undefined ? { unread } : {}),
          ...(locked !== undefined ? { locked } : {}),
          ...(lockNote !== undefined ? { lockNote } : {}),
          ...(settled !== undefined ? { settled } : {}),
          ...(parentThreadId !== undefined ? { parentThreadId, parentBackend } : {}),
          ...(detachFromParent ? { detachFromParent: true } : {}),
          dryRun,
        });
      } catch (error) {
        return federatedThreadInspectionFailure(error);
      }
    }
    if (!mutateLocally && !remoteOwner) {
      if (localError) {
        return federatedThreadInspectionFailure(localError);
      }
      return threadInspectionFailure(
        "not_found",
        `Thread ${args.backend}:${threadId} was not found${
          includeRemote ? " locally or on a connected Federation peer" : " locally"
        }.`,
      );
    }

    // Everything below is checked before anything changes, and on a dry run
    // too, so a preview tells the Agent what the real call would say.
    const threadLabel = `Thread ${args.backend}:${threadId}`;
    if (mutateLocally) {
      // Known only when the backend listed the thread; an overlay-only hit
      // leaves the question to the archive call itself.
      const archived = localSummary?.archived;
      if (archive === true && archived === true) {
        return threadInspectionFailure(
          "invalid_arguments",
          `${threadLabel} is already archived.`,
        );
      }
      if (archive === false && archived === false) {
        return threadInspectionFailure(
          "invalid_arguments",
          `${threadLabel} is not archived.`,
        );
      }
      // Archiving a thread mid-turn orphans the turn: the provider keeps
      // running work nothing will show.
      if (archive === true && this.host().threadHasActiveTurn(threadId, args.backend)) {
        return threadInspectionFailure(
          "forbidden",
          `${threadLabel} has a turn running. Stop it with stop_thread before archiving it.`,
        );
      }
      // Unread is a seen watermark behind the thread's last update, and a
      // thread with no update time has nothing to put it behind.
      if (unread === true && localSummary?.updatedAt === undefined) {
        return threadInspectionFailure(
          "invalid_arguments",
          `${threadLabel} has no update time to mark unread against.`,
        );
      }
      if (
        (pinned !== undefined || unread !== undefined)
        && !this.host().agentThreadActions
      ) {
        return threadInspectionFailure(
          "internal_error",
          "Pinning and read state are not available in this process.",
        );
      }
      if (settled !== undefined) {
        if (!this.host().agentThreadActions?.setThreadSettled) {
          return threadInspectionFailure(
            "unsupported_operation",
            "Thread settlement is not available in this PwrAgent host.",
          );
        }
        if (settled === true) {
          const settleBusy = this.host().threadSettleBusy?.({ backend: args.backend, threadId })
            ?? (this.host().threadHasActiveTurn(threadId, args.backend) ? "running" : undefined);
          if (settleBusy) {
            return threadInspectionFailure(
              "invalid_arguments",
              `Could not settle thread ${args.backend}:${threadId} (${settleBusy}).`,
            );
          }
        }
      }
      if (parentChange) {
        const refusal = await this.checkThreadParentChange({
          backend: args.backend,
          threadId,
          threadLabel,
          parent: parentThreadId !== undefined
            ? { backend: parentBackend!, threadId: parentThreadId }
            : undefined,
        });
        if (refusal) return refusal;
      }
    }

    let keptWorktrees: WorktreeLockedKept[] = remoteOwner?.keptWorktrees ?? [];
    let cleanupPending = remoteOwner?.cleanupPending === true;
    if (mutateLocally && archive !== undefined && !dryRun) {
      try {
        if (archive) {
          const archiveThread = this.host().agentThreadActions?.archiveThread
            ?? (async (request: ArchiveThreadRequest) =>
              await this.host().archiveThread(request));
          // An agent never sends an unlock approval: someone else's lock
          // keeps the worktree, and the result says so.
          const archived = await archiveThread({
            backend: args.backend,
            threadId,
            ...(backgroundCleanup ? { backgroundCleanup: true } : {}),
          });
          // The owner checks again under the thread's lock: work can start
          // after the check above.
          if (archived?.refusal) {
            return threadInspectionFailure(
              "forbidden",
              `${threadLabel} was not archived: ${threadArchiveRefusalText(archived.refusal)}.`,
            );
          }
          cleanupPending = archived?.cleanupPending === true;
          keptWorktrees = (archived?.cleanup ?? []).flatMap((item) => item.kept ? [item.kept] : []);
        } else {
          await this.host().restoreThread({ backend: args.backend, threadId });
        }
      } catch (error) {
        return federatedThreadInspectionFailure(error);
      }
    }

    // The parent lands first. The store repeats the loop check inside its
    // write, so a link made since the check above is refused before
    // anything else here has changed.
    if (mutateLocally && parentChange && !dryRun) {
      try {
        await this.host().agentThreadActions!.setThreadParent!({
          backend: args.backend,
          threadId,
          parentThreadId: parentThreadId ?? null,
          parentThreadBackend: parentBackend ?? null,
        });
      } catch (error) {
        return threadInspectionFailure(
          "invalid_arguments",
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    // An unlock lands before the move, which a lock refuses; a lock lands
    // last, after the move it would otherwise refuse. A refused move puts
    // the unlocked lock back as it was.
    // The queue the lock held resumes only after the move: a message started
    // in between would run in the old workspace and refuse the move.
    const unlockedLock = mutateLocally && locked === false && !dryRun
      ? (await this.host().setThreadLock({
          backend: args.backend,
          threadId,
          locked: false,
        }, { source: "agent_tool" }, { resumeQueue: false })).previousLock
      : undefined;

    // First, and before anything else changes: the destination is checked on
    // disk, and a move that fails should leave the title and settings as
    // they were rather than half the request applied.
    if (mutateLocally && projectPath !== undefined && !dryRun) {
      try {
        await this.host().handoffThreadWorkspace({
          backend: args.backend,
          threadId,
          direction: "to-project",
          targetPath: projectPath,
        });
      } catch (error) {
        if (unlockedLock) {
          await this.host().writeThreadLock({ backend: args.backend, threadId }, unlockedLock);
        }
        const message = error instanceof Error ? error.message : String(error);
        return threadInspectionFailure(
          message === ACTIVE_TURN_HANDOFF_ERROR ? "forbidden" : "invalid_arguments",
          message,
        );
      }
    }
    if (unlockedLock) {
      await this.host().threadTurnQueue.releaseHold({ backend: args.backend, threadId }, isThreadLockRefusal);
    }

    // Apply settlement before title/model/mode/pin/read/lock mutations so a
    // runtime settle refusal (for example a working subthread) does not leave
    // earlier mutations partially applied.
    if (mutateLocally && settled !== undefined && !dryRun) {
      const settleResult = await this.host().agentThreadActions!.setThreadSettled!({
        backend: args.backend,
        threadId,
        settled,
      });
      if (settleResult.refusal) {
        return threadInspectionFailure(
          "invalid_arguments",
          `Could not settle thread ${args.backend}:${threadId} (${settleResult.refusal}).`,
        );
      }
    }

    if (mutateLocally && title !== undefined && !dryRun) {
      await this.host().renameThread({
        backend: args.backend,
        threadId,
        name: title,
      }, {
        renameOrigin: "agent_tool",
      });
    }

    if (mutateLocally && modelSettings.value && !dryRun) {
      await this.host().setThreadModelSettings({
        backend: args.backend,
        threadId,
        ...modelSettings.value,
      });
    }

    if (mutateLocally && executionMode !== undefined && !dryRun) {
      await this.host().setThreadExecutionMode({
        backend: args.backend,
        threadId,
        executionMode,
      });
    }

    if (mutateLocally && pinned !== undefined && !dryRun) {
      await this.host().agentThreadActions?.setThreadPin({
        backend: args.backend,
        threadId,
        pinned,
      });
    }

    if (mutateLocally && unread !== undefined && !dryRun) {
      await this.host().agentThreadActions?.markThreadSeen({
        backend: args.backend,
        threadId,
        ...threadSeenWatermark(localSummary?.updatedAt, unread),
      });
    }

    if (mutateLocally && locked === true && !dryRun) {
      await this.host().setThreadLock({
        backend: args.backend,
        threadId,
        locked: true,
        ...(lockNote !== undefined ? { note: lockNote } : {}),
      }, { source: "agent_tool" });
    }

    const notes = [
      ...keptWorktrees.map((kept) => `${kept.lockReason
        ? `The worktree was kept because Git has it locked: ${kept.lockReason}`
        : "The worktree was kept because Git has it locked"}. The operator can unlock and remove it from the archive notice in PwrAgent: ${kept.worktreePath}`),
      ...(cleanupPending
        ? ["Worktree cleanup is running asynchronously in the background queue. Restoring the thread before cleanup finishes cancels pending removal."]
        : []),
    ];

    return {
      ok: true,
      data: {
        mutation: {
          backend: args.backend,
          threadId,
          ...(remoteOwner ? { instanceId: remoteOwner.instanceId, instanceLabel: remoteOwner.instanceLabel } : {}),
          dryRun,
          changes,
          ...(cleanupPending ? { cleanupPending: true } : {}),
          ...(keptWorktrees.length ? { keptWorktrees } : {}),
          ...(notes.length ? { notes } : {}),
        },
      },
    };
  }

  private async handleMutateThreadsInspectionRequest(
    args: MutateThreadsToolArgs,
    context?: PwrAgentThreadInspectionRequest["context"],
  ): Promise<PwrAgentThreadInspectionResponse> {
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return threadInspectionFailure("invalid_arguments", "Arguments must be an object.");
    }
    const allowedKeys: Record<keyof MutateThreadsToolArgs, true> = {
      targets: true,
      includeRemote: true,
      archive: true,
      waitForCleanup: true,
      settled: true,
      unread: true,
      pinned: true,
      locked: true,
      lockNote: true,
      dryRun: true,
    };
    const unsupportedKey = Object.keys(args).find((key) => !Object.hasOwn(allowedKeys, key));
    if (unsupportedKey) {
      return threadInspectionFailure(
        "invalid_arguments",
        `Unsupported bulk mutation field "${unsupportedKey}". mutate_threads supports targets, includeRemote, archive, waitForCleanup, settled, unread, pinned, locked, lockNote, and dryRun.`,
      );
    }
    if (!Array.isArray(args.targets) || args.targets.length === 0) {
      return threadInspectionFailure(
        "invalid_arguments",
        "targets must be a non-empty array of thread targets.",
      );
    }
    if (args.targets.length > MAX_BULK_THREAD_MUTATION_TARGETS) {
      return threadInspectionFailure(
        "invalid_arguments",
        `targets cannot exceed ${MAX_BULK_THREAD_MUTATION_TARGETS} items per call (received ${args.targets.length}).`,
      );
    }
    if (Object.hasOwn(args, "includeRemote") && typeof args.includeRemote !== "boolean") {
      return threadInspectionFailure("invalid_arguments", "includeRemote must be a boolean when provided.");
    }
    if (Object.hasOwn(args, "dryRun") && typeof args.dryRun !== "boolean") {
      return threadInspectionFailure("invalid_arguments", "dryRun must be a boolean when provided.");
    }
    const includeRemote = args.includeRemote !== false;
    const dryRun = args.dryRun === true;

    for (const field of ["archive", "settled", "unread", "pinned", "locked"] as const) {
      if (Object.hasOwn(args, field) && typeof args[field] !== "boolean") {
        return threadInspectionFailure(
          "invalid_arguments",
          field === "archive"
            ? "archive must be true to archive threads or false to restore them."
            : `${field} must be a boolean when provided.`,
        );
      }
    }
    const archive = args.archive;
    if (Object.hasOwn(args, "waitForCleanup") && typeof args.waitForCleanup !== "boolean") {
      return threadInspectionFailure("invalid_arguments", "waitForCleanup must be a boolean when provided.");
    }
    if (args.waitForCleanup !== undefined && archive !== true) {
      return threadInspectionFailure("invalid_arguments", "waitForCleanup is only valid when archive is true.");
    }
    const backgroundCleanup = archive === true && args.waitForCleanup !== true;
    const settled = args.settled;
    const unread = args.unread;
    const pinned = args.pinned;
    const lockNoteProvided = Object.hasOwn(args, "lockNote");
    if (lockNoteProvided && typeof args.lockNote !== "string") {
      return threadInspectionFailure("invalid_arguments", "lockNote must be a string when provided.");
    }
    if (lockNoteProvided && args.locked === false) {
      return threadInspectionFailure(
        "invalid_arguments",
        "lockNote cannot be combined with locked false. Unlocking drops the note.",
      );
    }
    const lockNote = lockNoteProvided ? normalizeThreadLockNote(args.lockNote) ?? "" : undefined;
    const locked = args.locked ?? (lockNoteProvided ? true : undefined);

    const changes: ThreadMutationAppliedChange[] = [];
    if (archive !== undefined) {
      changes.push({ field: "archive", status: dryRun ? "would_apply" : "applied", to: archive });
    }
    if (pinned !== undefined) {
      changes.push({ field: "pinned", status: dryRun ? "would_apply" : "applied", to: pinned });
    }
    if (unread !== undefined) {
      changes.push({ field: "unread", status: dryRun ? "would_apply" : "applied", to: unread });
    }
    if (locked !== undefined) {
      changes.push({ field: "locked", status: dryRun ? "would_apply" : "applied", to: locked });
    }
    if (lockNote !== undefined) {
      changes.push({ field: "lock_note", status: dryRun ? "would_apply" : "applied", to: lockNote });
    }
    if (settled !== undefined) {
      changes.push({ field: "settled", status: dryRun ? "would_apply" : "applied", to: settled });
    }
    if (changes.length === 0) {
      return threadInspectionFailure(
        "invalid_arguments",
        "At least one mutation field is required: archive, settled, unread, pinned, locked, or lockNote.",
      );
    }
    if (archive !== undefined && changes.length > 1) {
      return threadInspectionFailure(
        "invalid_arguments",
        "archive cannot be combined with other changes. Archive or restore threads in a call of their own.",
      );
    }
    if (settled === true && pinned === true) {
      return threadInspectionFailure(
        "invalid_arguments",
        "settled true and pinned true cannot be combined: pinning a thread un-settles it.",
      );
    }

    type NormalizedTarget = {
      index: number;
      backend: AppServerBackendKind;
      threadId: string;
      instanceId?: FederationInstanceId;
      explicitInstanceId: boolean;
      includeRemote: boolean;
    };

    const results: Array<BulkThreadMutationTargetResult | undefined> = new Array(args.targets.length);
    const seenKeys = new Set<string>();
    const validTargets: NormalizedTarget[] = [];

    for (let index = 0; index < args.targets.length; index += 1) {
      const raw = args.targets[index] as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        results[index] = {
          backend: "",
          threadId: "",
          status: "failed",
          code: "invalid_arguments",
          reason: "Target must be an object with backend and threadId.",
        };
        continue;
      }
      const record = raw as Record<string, unknown>;
      const rawBackend = typeof record.backend === "string" ? record.backend : "";
      const rawThreadId = typeof record.threadId === "string" ? record.threadId.trim() : "";
      const rawInstanceId = typeof record.instanceId === "string" ? record.instanceId.trim() : undefined;
      if (!isAppServerBackendKind(rawBackend)) {
        results[index] = {
          backend: rawBackend,
          threadId: rawThreadId,
          ...(rawInstanceId ? { instanceId: rawInstanceId } : {}),
          status: "failed",
          code: "invalid_arguments",
          reason: "backend must be a known PwrAgent backend.",
        };
        continue;
      }
      if (!rawThreadId) {
        results[index] = {
          backend: rawBackend,
          threadId: "",
          ...(rawInstanceId ? { instanceId: rawInstanceId } : {}),
          status: "failed",
          code: "invalid_arguments",
          reason: "threadId is required.",
        };
        continue;
      }
      if (Object.hasOwn(record, "instanceId")) {
        if (typeof record.instanceId !== "string" || !rawInstanceId) {
          results[index] = {
            backend: rawBackend,
            threadId: rawThreadId,
            status: "failed",
            code: "invalid_arguments",
            reason: "instanceId must be a non-empty string when provided.",
          };
          continue;
        }
        if (!includeRemote) {
          results[index] = {
            backend: rawBackend,
            threadId: rawThreadId,
            instanceId: rawInstanceId,
            status: "failed",
            code: "invalid_arguments",
            reason: "instanceId cannot be used when includeRemote is false.",
          };
          continue;
        }
      }
      let resolvedInstanceId = rawInstanceId;
      let targetIncludeRemote = includeRemote;
      if (rawInstanceId && this.host().ownerRelativeInstanceId?.(rawInstanceId) === undefined) {
        resolvedInstanceId = undefined;
        targetIncludeRemote = false;
      }
      const dedupKey = `${resolvedInstanceId ?? "local"}:${rawBackend}:${rawThreadId}`;
      if (seenKeys.has(dedupKey)) {
        results[index] = {
          backend: rawBackend,
          threadId: rawThreadId,
          ...(resolvedInstanceId ? { instanceId: resolvedInstanceId } : {}),
          status: "skipped",
          code: "duplicate_target",
          reason: "Duplicate target in this bulk request.",
        };
        continue;
      }
      seenKeys.add(dedupKey);
      if (
        archive === true
        && context
        && !resolvedInstanceId
        && rawBackend === context.backend
        && rawThreadId === context.threadId
      ) {
        results[index] = {
          backend: rawBackend,
          threadId: rawThreadId,
          status: "failed",
          code: "forbidden",
          reason: "mutate_threads cannot archive the thread running this turn.",
        };
        continue;
      }
      validTargets.push({
        index,
        backend: rawBackend,
        threadId: rawThreadId,
        ...(resolvedInstanceId ? { instanceId: resolvedInstanceId } : {}),
        explicitInstanceId: Boolean(resolvedInstanceId),
        includeRemote: targetIncludeRemote,
      });
    }

    // Load local active/archived listings and overlays once per distinct backend
    // instead of N separate listings.
    const localCandidatesByBackend = new Map<AppServerBackendKind, NormalizedTarget[]>();
    for (const target of validTargets) {
      if (target.instanceId) continue;
      const list = localCandidatesByBackend.get(target.backend) ?? [];
      list.push(target);
      localCandidatesByBackend.set(target.backend, list);
    }

    type LocalLookup = {
      activeById: Map<string, AppServerThreadSummary>;
      archivedById: Map<string, AppServerThreadSummary>;
      overlaysById: Record<string, ThreadOverlayState | undefined>;
      error?: unknown;
    };
    const localLookups = new Map<AppServerBackendKind, LocalLookup>();
    for (const [backend, targets] of localCandidatesByBackend) {
      const lookup: LocalLookup = {
        activeById: new Map(),
        archivedById: new Map(),
        overlaysById: {},
      };
      try {
        const activeThreads = await this.host().listThreads({
          backend,
          archived: false,
          callerReason: "agent-thread-inspection",
          ...(unread !== undefined ? { forceRefresh: true } : {}),
        });
        for (const thread of activeThreads) lookup.activeById.set(thread.id, thread);
        const missingFromActive = targets.some((target) => !lookup.activeById.has(target.threadId));
        if (missingFromActive) {
          const archivedThreads = await this.host().listThreads({
            backend,
            archived: true,
            callerReason: "agent-thread-inspection:archived",
          });
          for (const thread of archivedThreads) lookup.archivedById.set(thread.id, thread);
        }
      } catch (error) {
        lookup.error = error;
      }
      const threadIds = targets.map((target) => target.threadId);
      if (this.context.stores.threads.getThreadOverlayStates) {
        lookup.overlaysById = await this.context.stores.threads.getThreadOverlayStates({ backend, threadIds });
      } else {
        for (const threadId of threadIds) {
          lookup.overlaysById[threadId] = await this.context.stores.threads.getThreadOverlayState({ backend, threadId });
        }
      }
      localLookups.set(backend, lookup);
    }

    type ResolvedLocalTarget = NormalizedTarget & {
      summary?: AppServerThreadSummary;
      archived?: boolean;
      overlay?: ThreadOverlayState;
    };

    const localTargets: ResolvedLocalTarget[] = [];
    const remoteTargets: NormalizedTarget[] = [];

    for (const target of validTargets) {
      if (target.instanceId) {
        if (this.federatedThreadMutationHandler) {
          remoteTargets.push(target);
        } else {
          results[target.index] = {
            backend: target.backend,
            threadId: target.threadId,
            instanceId: target.instanceId,
            status: "failed",
            code: "not_found",
            reason: `Thread ${target.backend}:${target.threadId} was not found on the selected peer.`,
          };
        }
        continue;
      }
      const lookup = localLookups.get(target.backend)!;
      const activeSummary = lookup.activeById.get(target.threadId);
      const archivedSummary = activeSummary ? undefined : lookup.archivedById.get(target.threadId);
      const summary = activeSummary ?? archivedSummary;
      const archived = activeSummary ? false : archivedSummary ? true : undefined;
      const overlay = lookup.overlaysById[target.threadId];
      if (summary || overlay) {
        localTargets.push({ ...target, summary, archived, overlay });
        continue;
      }
      if (target.includeRemote && this.federatedThreadMutationHandler) {
        remoteTargets.push(target);
        continue;
      }
      if (lookup.error) {
        const failure = federatedThreadInspectionFailure(lookup.error);
        results[target.index] = {
          backend: target.backend,
          threadId: target.threadId,
          status: "failed",
          code: failure.ok ? "internal_error" : failure.error.code,
          reason: failure.ok ? "Failed to read local threads." : failure.error.message,
        };
        continue;
      }
      results[target.index] = {
        backend: target.backend,
        threadId: target.threadId,
        status: "failed",
        code: "not_found",
        reason: `Thread ${target.backend}:${target.threadId} was not found${
          target.includeRemote ? " locally or on a connected Federation peer" : " locally"
        }.`,
      };
    }

    // Pre-flight validation & idempotent skip detection for local targets.
    const host = this.host();
    const preflightNow = Date.now();
    const UNCHANGED_SEEN_REFRESH_MS = 5 * 60_000;
    const lockOnly = changes.every((change) => change.field === "locked" || change.field === "lock_note");
    const alreadyInStateReason = (threadLabel: string): string => {
      if (settled !== undefined && changes.length === 1) {
        return settled ? `${threadLabel} is already settled.` : `${threadLabel} is not settled.`;
      }
      if (pinned !== undefined && changes.length === 1) {
        return pinned ? `${threadLabel} is already pinned.` : `${threadLabel} is not pinned.`;
      }
      if (unread !== undefined && changes.length === 1) {
        return unread ? `${threadLabel} is already unread.` : `${threadLabel} is already read.`;
      }
      if (locked !== undefined && lockOnly) {
        return locked ? `${threadLabel} is already locked.` : `${threadLabel} is already unlocked.`;
      }
      return `${threadLabel} is already in the requested state.`;
    };
    const readyLocalTargets: ResolvedLocalTarget[] = [];
    for (const target of localTargets) {
      const threadLabel = `Thread ${target.backend}:${target.threadId}`;
      if (archive === true && target.archived === true) {
        results[target.index] = {
          backend: target.backend,
          threadId: target.threadId,
          status: "skipped",
          code: "already_in_state",
          reason: `${threadLabel} is already archived.`,
        };
        continue;
      }
      if (archive === false && target.archived === false) {
        results[target.index] = {
          backend: target.backend,
          threadId: target.threadId,
          status: "skipped",
          code: "already_in_state",
          reason: `${threadLabel} is not archived.`,
        };
        continue;
      }
      if (archive === true && host.threadHasActiveTurn(target.threadId, target.backend)) {
        results[target.index] = {
          backend: target.backend,
          threadId: target.threadId,
          status: "failed",
          code: "forbidden",
          reason: `${threadLabel} has a turn running. Stop it with stop_thread before archiving it.`,
        };
        continue;
      }
      if (unread === true && target.summary?.updatedAt === undefined) {
        results[target.index] = {
          backend: target.backend,
          threadId: target.threadId,
          status: "failed",
          code: "invalid_arguments",
          reason: `${threadLabel} has no update time to mark unread against.`,
        };
        continue;
      }
      if ((pinned !== undefined || unread !== undefined) && !host.agentThreadActions) {
        results[target.index] = {
          backend: target.backend,
          threadId: target.threadId,
          status: "failed",
          code: "internal_error",
          reason: "Pinning and read state are not available in this process.",
        };
        continue;
      }
      if (settled !== undefined) {
        if (!host.agentThreadActions?.setThreadsSettled && !host.agentThreadActions?.setThreadSettled) {
          results[target.index] = {
            backend: target.backend,
            threadId: target.threadId,
            status: "failed",
            code: "unsupported_operation",
            reason: "Thread settlement is not available in this PwrAgent host.",
          };
          continue;
        }
        if (settled === true) {
          const settleBusy = host.threadSettleBusy?.({ backend: target.backend, threadId: target.threadId })
            ?? (host.threadHasActiveTurn(target.threadId, target.backend) ? "running" : undefined);
          if (settleBusy) {
            results[target.index] = {
              backend: target.backend,
              threadId: target.threadId,
              status: "failed",
              code: "invalid_arguments",
              reason: `Could not settle thread ${target.backend}:${target.threadId} (${settleBusy}).`,
            };
            continue;
          }
        }
      }

      // Idempotency skip detection for single- and multi-field non-archive requests
      // (keeps dryRun and live execution aligned and avoids needless commits).
      if (archive === undefined) {
        const settledAlreadyInState = settled === undefined
          || (settled ? target.overlay?.settledAt !== undefined : target.overlay?.settledAt === undefined);
        const pinnedAlreadyInState = pinned === undefined
          || Boolean(target.overlay?.pinnedRank) === pinned;
        const unreadAlreadyInState = unread === undefined
          || (() => {
            if (!target.overlay) return false;
            const watermark = threadSeenWatermark(target.summary?.updatedAt, unread);
            const expectedSeenUpdatedAt = watermark.seenUpdatedAt ?? target.overlay.lastSeenUpdatedAt;
            return target.overlay.lastSeenUpdatedAt === expectedSeenUpdatedAt
              && target.overlay.lastSeenAt !== undefined
              && preflightNow - target.overlay.lastSeenAt < UNCHANGED_SEEN_REFRESH_MS
              && !(target.overlay.snoozedUntil !== undefined
                && preflightNow >= target.overlay.snoozedUntil
                && target.overlay.lastSeenAt < target.overlay.snoozedUntil);
          })();
        const currentLock = target.overlay?.lock;
        const lockedAlreadyInState = locked === undefined
          || (locked
            ? Boolean(currentLock) && (lockNote === undefined || (currentLock?.note ?? "") === lockNote)
            : !currentLock);
        if (settledAlreadyInState && pinnedAlreadyInState && unreadAlreadyInState && lockedAlreadyInState) {
          results[target.index] = {
            backend: target.backend,
            threadId: target.threadId,
            status: "skipped",
            code: "already_in_state",
            reason: alreadyInStateReason(threadLabel),
          };
          continue;
        }
      }

      if (dryRun) {
        results[target.index] = {
          backend: target.backend,
          threadId: target.threadId,
          status: "applied",
          changes,
        };
        continue;
      }
      readyLocalTargets.push(target);
    }

    // Execute local mutations when not dryRun.
    if (!dryRun && readyLocalTargets.length > 0) {
      if (archive !== undefined) {
        if (archive) {
          const archiveThread = host.agentThreadActions?.archiveThread
            ?? (async (request: ArchiveThreadRequest) => await host.archiveThread(request));
          const runArchives = async () => {
            for (const target of readyLocalTargets) {
              const threadLabel = `Thread ${target.backend}:${target.threadId}`;
              try {
                const archived = await archiveThread({
                  backend: target.backend,
                  threadId: target.threadId,
                  ...(backgroundCleanup ? { backgroundCleanup: true } : {}),
                });
                if (archived?.refusal) {
                  results[target.index] = {
                    backend: target.backend,
                    threadId: target.threadId,
                    status: "failed",
                    code: "forbidden",
                    reason: `${threadLabel} was not archived: ${threadArchiveRefusalText(archived.refusal)}.`,
                  };
                  continue;
                }
                const cleanupPending = archived?.cleanupPending === true;
                const keptWorktrees = (archived?.cleanup ?? []).flatMap((item) => item.kept ? [item.kept] : []);
                const notes = [
                  ...keptWorktrees.map((kept) => `${kept.lockReason
                    ? `The worktree was kept because Git has it locked: ${kept.lockReason}`
                    : "The worktree was kept because Git has it locked"}. The operator can unlock and remove it from the archive notice in PwrAgent: ${kept.worktreePath}`),
                  ...(cleanupPending
                    ? ["Worktree cleanup is running asynchronously in the background queue. Restoring the thread before cleanup finishes cancels pending removal."]
                    : []),
                ];
                results[target.index] = {
                  backend: target.backend,
                  threadId: target.threadId,
                  status: "applied",
                  changes,
                  ...(cleanupPending ? { cleanupPending: true } : {}),
                  ...(keptWorktrees.length ? { keptWorktrees } : {}),
                  ...(notes.length ? { notes } : {}),
                };
              } catch (error) {
                const failure = federatedThreadInspectionFailure(error);
                results[target.index] = {
                  backend: target.backend,
                  threadId: target.threadId,
                  status: "failed",
                  code: failure.ok ? "internal_error" : failure.error.code,
                  reason: failure.ok ? String(error) : failure.error.message,
                };
              }
            }
          };
          if (host.withArchiveCleanupBatch) {
            await host.withArchiveCleanupBatch(runArchives);
          } else {
            await runArchives();
          }
        } else {
          for (const target of readyLocalTargets) {
            try {
              await host.restoreThread({ backend: target.backend, threadId: target.threadId });
              results[target.index] = {
                backend: target.backend,
                threadId: target.threadId,
                status: "applied",
                changes,
              };
            } catch (error) {
              const failure = federatedThreadInspectionFailure(error);
              results[target.index] = {
                backend: target.backend,
                threadId: target.threadId,
                status: "failed",
                code: failure.ok ? "internal_error" : failure.error.code,
                reason: failure.ok ? String(error) : failure.error.message,
              };
            }
          }
        }
      } else {
        // Non-archive local mutations: batch SQLite commits per field in the same
        // order as mutate_thread and federated-thread-mutation-service (unlock ->
        // settled -> pinned -> unread -> lock).
        let activeTargets = [...readyLocalTargets];
        const changedIndices = new Set<number>();

        const applyLockStage = async (lockValue: boolean): Promise<void> => {
          if (activeTargets.length === 0) return;
          const nextActive: ResolvedLocalTarget[] = [];
          if (host.setThreadsLock) {
            try {
              const outcomes = await host.setThreadsLock(
                {
                  threads: activeTargets.map((target) => ({ backend: target.backend, threadId: target.threadId })),
                  locked: lockValue,
                  ...(lockValue && lockNote !== undefined ? { note: lockNote } : {}),
                },
                { source: "agent_tool" },
              );
              for (let i = 0; i < activeTargets.length; i += 1) {
                const target = activeTargets[i]!;
                const outcome = outcomes[i];
                if (outcome?.error) {
                  results[target.index] = {
                    backend: target.backend,
                    threadId: target.threadId,
                    status: "failed",
                    code: "internal_error",
                    reason: outcome.error,
                  };
                  continue;
                }
                if (outcome?.changed !== false) changedIndices.add(target.index);
                nextActive.push(target);
              }
            } catch (error) {
              const failure = federatedThreadInspectionFailure(error);
              for (const target of activeTargets) {
                results[target.index] = {
                  backend: target.backend,
                  threadId: target.threadId,
                  status: "failed",
                  code: failure.ok ? "internal_error" : failure.error.code,
                  reason: failure.ok ? String(error) : failure.error.message,
                };
              }
            }
          } else {
            for (const target of activeTargets) {
              try {
                await host.setThreadLock(
                  {
                    backend: target.backend,
                    threadId: target.threadId,
                    locked: lockValue,
                    ...(lockValue && lockNote !== undefined ? { note: lockNote } : {}),
                  },
                  { source: "agent_tool" },
                );
                changedIndices.add(target.index);
                nextActive.push(target);
              } catch (error) {
                const failure = federatedThreadInspectionFailure(error);
                results[target.index] = {
                  backend: target.backend,
                  threadId: target.threadId,
                  status: "failed",
                  code: failure.ok ? "internal_error" : failure.error.code,
                  reason: failure.ok ? String(error) : failure.error.message,
                };
              }
            }
          }
          activeTargets = nextActive;
        };

        if (locked === false) {
          await applyLockStage(false);
        }

        if (settled !== undefined && activeTargets.length > 0) {
          const nextActive: ResolvedLocalTarget[] = [];
          if (host.agentThreadActions?.setThreadsSettled) {
            try {
              const outcomes = await host.agentThreadActions.setThreadsSettled({
                threads: activeTargets.map((target) => ({
                  backend: target.backend,
                  threadId: target.threadId,
                  ...(target.summary?.updatedAt !== undefined ? { seenUpdatedAt: target.summary.updatedAt } : {}),
                })),
                settled,
              });
              for (let i = 0; i < activeTargets.length; i += 1) {
                const target = activeTargets[i]!;
                const outcome = outcomes[i];
                if (outcome?.error) {
                  results[target.index] = {
                    backend: target.backend,
                    threadId: target.threadId,
                    status: "failed",
                    code: "internal_error",
                    reason: outcome.error,
                  };
                  continue;
                }
                if (outcome?.refusal) {
                  results[target.index] = {
                    backend: target.backend,
                    threadId: target.threadId,
                    status: "failed",
                    code: "invalid_arguments",
                    reason: `Could not settle thread ${target.backend}:${target.threadId} (${outcome.refusal}).`,
                  };
                  continue;
                }
                if (outcome?.changed !== false) changedIndices.add(target.index);
                nextActive.push(target);
              }
            } catch (error) {
              const failure = federatedThreadInspectionFailure(error);
              for (const target of activeTargets) {
                results[target.index] = {
                  backend: target.backend,
                  threadId: target.threadId,
                  status: "failed",
                  code: failure.ok ? "internal_error" : failure.error.code,
                  reason: failure.ok ? String(error) : failure.error.message,
                };
              }
            }
          } else {
            for (const target of activeTargets) {
              try {
                const settleResult = await host.agentThreadActions!.setThreadSettled!({
                  backend: target.backend,
                  threadId: target.threadId,
                  settled,
                });
                if (settleResult.refusal) {
                  results[target.index] = {
                    backend: target.backend,
                    threadId: target.threadId,
                    status: "failed",
                    code: "invalid_arguments",
                    reason: `Could not settle thread ${target.backend}:${target.threadId} (${settleResult.refusal}).`,
                  };
                  continue;
                }
                changedIndices.add(target.index);
                nextActive.push(target);
              } catch (error) {
                const failure = federatedThreadInspectionFailure(error);
                results[target.index] = {
                  backend: target.backend,
                  threadId: target.threadId,
                  status: "failed",
                  code: failure.ok ? "internal_error" : failure.error.code,
                  reason: failure.ok ? String(error) : failure.error.message,
                };
              }
            }
          }
          activeTargets = nextActive;
        }

        if (pinned !== undefined && activeTargets.length > 0) {
          const nextActive: ResolvedLocalTarget[] = [];
          if (host.agentThreadActions?.setThreadsPin) {
            try {
              const outcomes = await host.agentThreadActions.setThreadsPin({
                threads: activeTargets.map((target) => ({ backend: target.backend, threadId: target.threadId })),
                pinned,
              });
              for (let i = 0; i < activeTargets.length; i += 1) {
                const target = activeTargets[i]!;
                const outcome = outcomes[i];
                if (outcome?.error) {
                  results[target.index] = {
                    backend: target.backend,
                    threadId: target.threadId,
                    status: "failed",
                    code: "internal_error",
                    reason: outcome.error,
                  };
                  continue;
                }
                if (outcome?.changed !== false) changedIndices.add(target.index);
                nextActive.push(target);
              }
            } catch (error) {
              const failure = federatedThreadInspectionFailure(error);
              for (const target of activeTargets) {
                results[target.index] = {
                  backend: target.backend,
                  threadId: target.threadId,
                  status: "failed",
                  code: failure.ok ? "internal_error" : failure.error.code,
                  reason: failure.ok ? String(error) : failure.error.message,
                };
              }
            }
          } else {
            for (const target of activeTargets) {
              try {
                await host.agentThreadActions!.setThreadPin({
                  backend: target.backend,
                  threadId: target.threadId,
                  pinned,
                });
                changedIndices.add(target.index);
                nextActive.push(target);
              } catch (error) {
                const failure = federatedThreadInspectionFailure(error);
                results[target.index] = {
                  backend: target.backend,
                  threadId: target.threadId,
                  status: "failed",
                  code: failure.ok ? "internal_error" : failure.error.code,
                  reason: failure.ok ? String(error) : failure.error.message,
                };
              }
            }
          }
          activeTargets = nextActive;
        }

        if (unread !== undefined && activeTargets.length > 0) {
          const nextActive: ResolvedLocalTarget[] = [];
          if (host.agentThreadActions?.markThreadsSeen) {
            try {
              const outcomes = await host.agentThreadActions.markThreadsSeen({
                threads: activeTargets.map((target) => ({
                  backend: target.backend,
                  threadId: target.threadId,
                  ...threadSeenWatermark(target.summary?.updatedAt, unread),
                })),
              });
              for (let i = 0; i < activeTargets.length; i += 1) {
                const target = activeTargets[i]!;
                const outcome = outcomes[i];
                if (outcome?.error) {
                  results[target.index] = {
                    backend: target.backend,
                    threadId: target.threadId,
                    status: "failed",
                    code: "internal_error",
                    reason: outcome.error,
                  };
                  continue;
                }
                if (outcome?.changed !== false) changedIndices.add(target.index);
                nextActive.push(target);
              }
            } catch (error) {
              const failure = federatedThreadInspectionFailure(error);
              for (const target of activeTargets) {
                results[target.index] = {
                  backend: target.backend,
                  threadId: target.threadId,
                  status: "failed",
                  code: failure.ok ? "internal_error" : failure.error.code,
                  reason: failure.ok ? String(error) : failure.error.message,
                };
              }
            }
          } else {
            for (const target of activeTargets) {
              try {
                await host.agentThreadActions!.markThreadSeen({
                  backend: target.backend,
                  threadId: target.threadId,
                  ...threadSeenWatermark(target.summary?.updatedAt, unread),
                });
                changedIndices.add(target.index);
                nextActive.push(target);
              } catch (error) {
                const failure = federatedThreadInspectionFailure(error);
                results[target.index] = {
                  backend: target.backend,
                  threadId: target.threadId,
                  status: "failed",
                  code: failure.ok ? "internal_error" : failure.error.code,
                  reason: failure.ok ? String(error) : failure.error.message,
                };
              }
            }
          }
          activeTargets = nextActive;
        }

        if (locked === true) {
          await applyLockStage(true);
        }

        for (const target of activeTargets) {
          if (!changedIndices.has(target.index)) {
            const threadLabel = `Thread ${target.backend}:${target.threadId}`;
            results[target.index] = {
              backend: target.backend,
              threadId: target.threadId,
              status: "skipped",
              code: "already_in_state",
              reason: alreadyInStateReason(threadLabel),
            };
            continue;
          }
          results[target.index] = {
            backend: target.backend,
            threadId: target.threadId,
            status: "applied",
            changes,
          };
        }
      }
    }

    // Execute remote targets independently so partial peer failures never abort
    // local or sibling peer targets.
    if (remoteTargets.length > 0 && this.federatedThreadMutationHandler) {
      let implicitRemoteDenied: string | null | undefined;
      if (context && remoteTargets.some((target) => !target.explicitInstanceId)) {
        implicitRemoteDenied = await host.dynamicToolPermissionDenied(context.backend, "thread_inspection", {
          threadId: context.threadId,
          turnId: context.turnId,
          tool: "mutate_threads",
          arguments: { ...args, includeRemote: true },
        });
      }
      for (const target of remoteTargets) {
        if (!target.explicitInstanceId && implicitRemoteDenied) {
          results[target.index] = {
            backend: target.backend,
            threadId: target.threadId,
            status: "failed",
            code: "forbidden",
            reason: messagingSourceDenialMessage(implicitRemoteDenied) ?? `Missing permission: ${implicitRemoteDenied}.`,
          };
          continue;
        }
        try {
          const remoteOwner = await this.federatedThreadMutationHandler({
            backend: target.backend,
            threadId: target.threadId,
            ...(target.instanceId ? { instanceId: target.instanceId } : {}),
            ...(archive !== undefined ? { archive } : {}),
            ...(backgroundCleanup ? { backgroundCleanup: true } : {}),
            ...(pinned !== undefined ? { pinned } : {}),
            ...(unread !== undefined ? { unread } : {}),
            ...(locked !== undefined ? { locked } : {}),
            ...(lockNote !== undefined ? { lockNote } : {}),
            ...(settled !== undefined ? { settled } : {}),
            dryRun,
          });
          if (!remoteOwner) {
            results[target.index] = {
              backend: target.backend,
              threadId: target.threadId,
              ...(target.instanceId ? { instanceId: target.instanceId } : {}),
              status: "failed",
              code: "not_found",
              reason: `Thread ${target.backend}:${target.threadId} was not found locally or on a connected Federation peer.`,
            };
            continue;
          }
          const cleanupPending = remoteOwner.cleanupPending === true;
          const keptWorktrees = remoteOwner.keptWorktrees ?? [];
          const notes = [
            ...keptWorktrees.map((kept) => `${kept.lockReason
              ? `The worktree was kept because Git has it locked: ${kept.lockReason}`
              : "The worktree was kept because Git has it locked"}. The operator can unlock and remove it from the archive notice in PwrAgent: ${kept.worktreePath}`),
            ...(cleanupPending
              ? ["Worktree cleanup is running asynchronously in the background queue. Restoring the thread before cleanup finishes cancels pending removal."]
              : []),
          ];
          results[target.index] = {
            backend: target.backend,
            threadId: target.threadId,
            instanceId: remoteOwner.instanceId,
            instanceLabel: remoteOwner.instanceLabel,
            status: "applied",
            changes,
            ...(cleanupPending ? { cleanupPending: true } : {}),
            ...(keptWorktrees.length ? { keptWorktrees } : {}),
            ...(notes.length ? { notes } : {}),
          };
        } catch (error) {
          const failure = federatedThreadInspectionFailure(error);
          const code = failure.ok ? "internal_error" : failure.error.code;
          const message = failure.ok ? String(error) : failure.error.message;
          const alreadyArchivedOrNotArchived = archive !== undefined
            && code === "invalid_arguments"
            && (message.endsWith("is already archived.") || message.endsWith("is not archived."));
          results[target.index] = {
            backend: target.backend,
            threadId: target.threadId,
            ...(target.instanceId ? { instanceId: target.instanceId } : {}),
            status: alreadyArchivedOrNotArchived ? "skipped" : "failed",
            code: alreadyArchivedOrNotArchived ? "already_in_state" : code,
            reason: message,
          };
        }
      }
    }

    const finalized: BulkThreadMutationTargetResult[] = results.map((entry, index) => entry ?? {
      backend: String((args.targets[index] as { backend?: unknown } | undefined)?.backend ?? ""),
      threadId: String((args.targets[index] as { threadId?: unknown } | undefined)?.threadId ?? ""),
      status: "failed",
      code: "internal_error",
      reason: "Bulk mutation target produced no outcome.",
    });

    let applied = 0;
    let skipped = 0;
    let failed = 0;
    let cleanupPendingCount = 0;
    for (const entry of finalized) {
      if (entry.status === "applied") applied += 1;
      else if (entry.status === "skipped") skipped += 1;
      else failed += 1;
      if (entry.cleanupPending) cleanupPendingCount += 1;
    }

    return {
      ok: true,
      data: {
        bulkMutation: {
          dryRun,
          summary: {
            total: finalized.length,
            applied,
            skipped,
            failed,
            cleanupPending: cleanupPendingCount,
          },
          results: finalized,
        },
      },
    };
  }

  private async handleReadThreadInspectionRequest(
    request: PwrAgentThreadInspectionRequest<"read_thread" | "export_thread_message">,
  ): Promise<PwrAgentThreadInspectionResponse> {
    const args: ReadThreadToolArgs = request.args;
    if (!isAppServerBackendKind(args.backend)) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: "backend must be a known PwrAgent backend.",
        },
      };
    }
    const threadId = args.threadId?.trim();
    if (!threadId) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: "threadId is required.",
        },
      };
    }
    const instanceId = args.instanceId?.trim();
    const includeRemote = request.operation === "export_thread_message"
      ? Boolean(instanceId) : args.includeRemote !== false;
    if (Object.hasOwn(args, "instanceId") && !instanceId) {
      return threadInspectionFailure(
        "invalid_arguments",
        "instanceId must be a non-empty string when provided.",
      );
    }
    if (instanceId && !includeRemote) {
      return threadInspectionFailure(
        "invalid_arguments",
        "instanceId cannot be used when includeRemote is false.",
      );
    }
    if (request.operation === "read_thread") {
      if (args.itemId !== undefined && (typeof args.itemId !== "string" || !args.itemId.trim()
        || (args.includeMessages === false && args.includeEntries === false))) {
        return threadInspectionFailure("invalid_arguments", "Provide a non-empty itemId and enable messages or entries.");
      }
      if (args.textOffset !== undefined && (args.itemId === undefined
        || !Number.isSafeInteger(args.textOffset) || args.textOffset < 0)) {
        return threadInspectionFailure("invalid_arguments", "textOffset requires itemId and must be a non-negative integer.");
      }
    }
    const before = args.before?.trim();
    const limit = clampInteger(
      args.limit,
      DEFAULT_THREAD_INSPECTION_READ_LIMIT,
      MAX_THREAD_INSPECTION_READ_LIMIT,
    );
    const maxCharsPerEntry = clampInteger(
      args.maxCharsPerEntry,
      DEFAULT_THREAD_INSPECTION_READ_ENTRY_CHARS,
      MAX_THREAD_INSPECTION_READ_ENTRY_CHARS,
    );
    if (request.operation === "read_thread" && args.textCursor !== undefined) {
      if (!args.itemId || typeof args.textCursor !== "string" || !args.textCursor) {
        return threadInspectionFailure("invalid_arguments", "Provide a valid textCursor with its itemId.");
      }
      return this.messageCursors.resume(request.context, args, maxCharsPerEntry);
    }
    const includeAccounting = request.operation === "read_thread" && args.includeEvaluation === true;

    let response: AppServerReadThreadResponse | undefined;
    let remote: PwrAgentFederatedThreadInspectionResult | undefined;
    let localError: unknown;
    if (!instanceId) {
      try {
        response = await this.host().readThread({
          backend: args.backend,
          threadId,
          includeTurns: true,
          includeAccounting,
          ...(before ? { before } : {}),
          limit,
        });
      } catch (error) {
        localError = error;
      }
    }
    const host = this.host();
    if (!response && includeRemote && host.federatedThreadInspectionHandler) {
      try {
        remote = await host.federatedThreadInspectionHandler({
          backend: args.backend,
          threadId,
          ...(instanceId ? { instanceId } : {}),
          ...(before ? { before } : {}),
          limit,
          includeTurns: true,
          includeAccounting,
        });
        response = remote?.read;
      } catch (error) {
        return federatedThreadInspectionFailure(error);
      }
    }
    if (!response) {
      if (localError) {
        const message =
          localError instanceof Error ? localError.message : String(localError);
        return threadInspectionFailure(
          /not found/i.test(message) ? "not_found" : "internal_error",
          message,
        );
      }
      return threadInspectionFailure(
        "not_found",
        `Thread ${args.backend}:${threadId} was not found${
          includeRemote ? " locally or on a connected Federation peer" : " locally"
        }.`,
      );
    }

    try {
      const replay = response.replay;
      // Only the source read crosses Federation. Extra fields on a read-only
      // read_thread call can never select the write path.
      if (request.operation === "export_thread_message") {
        return await exportThreadMessage(request, replay.messages, host);
      }
      const status = response.threadStatus ?? replay.threadStatus;
      const title = remote?.summary?.title ?? remote?.thread.title;
      const threadLinkRef = {
        backend: args.backend,
        threadId,
        ...(remote ? { instanceId: remote.instanceId } : {}),
      };
      const read: ThreadReadResult = {
        backend: args.backend,
        threadId,
        ...(response.tokenMiserEnabled !== undefined
          ? { tokenMiserEnabled: response.tokenMiserEnabled }
          : {}),
        ...(remote
          ? {
              instanceId: remote.instanceId,
              instanceLabel: remote.instanceLabel,
            }
          : {}),
        ...(title ? { title } : {}),
        threadUrl: buildThreadUrl(threadLinkRef),
        threadLink: buildThreadMarkdownLink({
          ...threadLinkRef,
          title,
        }),
        limit,
        ...(before ? { before } : {}),
        maxCharsPerEntry,
        pagination: replay.pagination,
        ...(args.includeStatus === false
          ? {}
          : status
            ? { status }
            : {}),
        ...(includeAccounting
          ? { evaluation: remote?.evaluation ?? toThreadReadEvaluation(response) }
          : {}),
      };
      const cursorFor = this.messageCursors.forRead(request.context, { ...read, status });
      if (args.itemId !== undefined) {
        return readThreadMessagePage(read, replay, args.itemId, args, cursorFor);
      }
      const lastError = inspectionError(response, maxCharsPerEntry);
      return {
        ok: true,
        data: {
          read: {
            ...read,
            ...(lastError ? { lastError } : {}),
            ...(args.includeEntries === false
              ? {}
              : {
                  // Owners page whole turns, so a page can hold more than
                  // `limit` entries. Keep its newest ones; clampInteger
                  // keeps `limit` at 1 or more.
                  entries: replay.entries
                    .slice(-limit)
                    .map((entry) =>
                      toThreadReadEntrySummary(
                        entry,
                        maxCharsPerEntry,
                        threadLinkRef,
                        title,
                        args.verbatim === true ? 0 : undefined,
                        cursorFor,
                      ),
                    ),
                }),
            ...(args.includeMessages === false
              ? {}
              : {
                  messages: replay.messages
                    .slice(-limit)
                    .map((message) =>
                      toThreadReadMessageSummary(
                        message,
                        maxCharsPerEntry,
                        threadLinkRef,
                        title,
                        args.verbatim === true ? 0 : undefined,
                        cursorFor,
                      ),
                    ),
                }),
            ...(args.includeEntries !== false && replay.entries.length > limit
              ? { omittedEntries: replay.entries.length - limit }
              : {}),
            ...(args.includeMessages !== false && replay.messages.length > limit
              ? { omittedMessages: replay.messages.length - limit }
              : {}),
            ...(replay.lastUserMessage
              ? {
                  lastUserMessage: truncateThreadInspectionText(
                    replay.lastUserMessage,
                    maxCharsPerEntry,
                  ),
                }
              : {}),
            ...(replay.lastAssistantMessage
              ? {
                  lastAssistantMessage: truncateThreadInspectionText(
                    replay.lastAssistantMessage,
                    maxCharsPerEntry,
                  ),
                }
              : {}),
          },
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: {
          code: /not found/i.test(message) ? "not_found" : "internal_error",
          message,
        },
      };
    }
  }

  searchEmbeddings?: EmbeddingService;

  private async agentThreads(threads: AppServerThreadSummary[]): Promise<AppServerThreadSummary[]> {
    const store = this.context.stores.threads;
    const byBackend = new Map<AppServerBackendKind, string[]>();
    for (const { source, id } of threads) {
      const ids = byBackend.get(source);
      if (ids) ids.push(id);
      else byBackend.set(source, [id]);
    }
    const agents = new Set<string>();
    for (const [backend, threadIds] of byBackend) {
      const overlays = store.getThreadListingOverlayStates
        ? await store.getThreadListingOverlayStates({ backend, threadIds })
        : await store.getThreadOverlayStates?.({ backend, threadIds });
      for (const threadId of threadIds) {
        const overlay = overlays ? overlays[threadId] : await store.getThreadOverlayState({ backend, threadId });
        if (overlay?.agent) agents.add(buildThreadIdentityKey(backend, threadId));
      }
    }
    return threads.filter((thread) => agents.has(buildThreadIdentityKey(thread.source, thread.id)));
  }

  private getThreadInspectionSearchService(): ThreadSearchService | null {
    if (this.threadInspectionSearchService !== undefined) {
      return this.threadInspectionSearchService;
    }
    this.threadInspectionSearchService = new ThreadSearchService(
      createThreadSearchStorage(),
      async ({ backend, archived }) =>
        await this.host().listThreads({
          backend,
          archived,
          callerReason: "agent-thread-inspection-search",
          enrichDirectories: false,
        }),
      new ProviderTranscriptThreadSearchAdapter(
        registryTranscriptReader(async (request) => await this.host().readThread(request)),
      ),
      () => this.searchEmbeddings,
      (backend, threadId, includeArchived) => this.host().isThreadSearchVisible(backend, threadId, includeArchived),
    );
    return this.threadInspectionSearchService;
  }

  private async enrichThreadSearchResults(
    results: ThreadSearchResult[],
  ): Promise<ThreadInspectionSummary[]> {
    return await Promise.all(
      results.map(async (result) => {
        const overlay = await this.context.stores.threads.getThreadOverlayState({
          backend: result.backend,
          threadId: result.threadId,
        });
        const messagingBindings = await this.getThreadInspectionMessagingBindings({
          backend: result.backend,
          threadId: result.threadId,
        });
        return toThreadInspectionSummaryFromSearchResult(
          result,
          await this.forgeToolBridge.projectCanonicalPullRequests(overlay),
          messagingBindings,
        );
      }),
    );
  }

  private async enrichThreadInspectionSummaries(
    threads: AppServerThreadSummary[],
  ): Promise<ThreadInspectionSummary[]> {
    return await Promise.all(
      threads.map(async (thread) => {
        const overlay = await this.context.stores.threads.getThreadOverlayState({
          backend: thread.source,
          threadId: thread.id,
        });
        const messagingBindings = await this.getThreadInspectionMessagingBindings({
          backend: thread.source,
          threadId: thread.id,
        });
        const worktreePath = thread.projectKey?.trim();
        const gitWorkingState =
          thread.gitWorkingState ??
          (worktreePath
            ? await this.host().gitWorkingStateService.readWorkingState(worktreePath).catch(
                () => undefined,
              )
            : undefined);
        return toThreadInspectionSummary(
          gitWorkingState ? { ...thread, gitWorkingState } : thread,
          await this.forgeToolBridge.projectCanonicalPullRequests(overlay),
          messagingBindings,
        );
      }),
    );
  }

  async getThreadInspectionMessagingBindings(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<MessagingThreadBindingSummary[] | undefined> {
    const store = this.resolveMessagingInspectionStore();
    if (!store) {
      return undefined;
    }
    try {
      const bindings = await store.findActiveBindingsForThread(params);
      if (bindings.length === 0) {
        return undefined;
      }
      // Chip order: creation, then id, as the sidebar and detail show it.
      return [...bindings].sort(compareBindingsByCreation).map(toMessagingThreadBindingSummary);
    } catch (error) {
      backendRegistryLog.warn("failed to resolve thread inspection messaging bindings", {
        backend: params.backend,
        error: error instanceof Error ? error.message : String(error),
        threadId: params.threadId,
      });
      return undefined;
    }
  }

  private resolveMessagingInspectionStore(): Pick<
    MessagingStoreLike,
    "findActiveBindingsForThread"
  > | undefined {
    const host = this.host();
    if (host.messagingStore === null) {
      return undefined;
    }
    if (host.messagingStore) {
      return host.messagingStore;
    }

    try {
      return getDesktopMessagingStore();
    } catch (error) {
      backendRegistryLog.debug("messaging store unavailable for thread inspection", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }
}
