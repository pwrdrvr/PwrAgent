import { matchesMcpElicitationCompletion } from "@pwragent/shared/mcp-elicitation-purpose";
import type {
  AppServerNotification,
  AppServerPendingRequestNotification,
  AppServerReadThreadResponse,
  AppServerThreadTurnMetadata,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { PendingQuestionnaireState } from "../features/thread-detail/questionnaire";
import type { PendingMcpInteractionState } from "../features/thread-detail/mcp-elicitation";

export type ThreadAutoCompactionStatus = Extract<
  AppServerNotification,
  { method: "thread/autoCompaction/updated" }
>["params"];

/** Phases where PwrAgent's own compaction is open. */
export function isAutoCompactionActive(status: ThreadAutoCompactionStatus | undefined): boolean {
  return status?.phase === "steering" || status?.phase === "starting" || status?.phase === "compacting";
}

export type ThreadLiveLifecycleVersion = { revision: number; turnRevision: number };
export type PendingRequestResolution =
  | { requestId: string }
  | { elicitationId: string; serverName?: string; requestId?: string };

export function resolvesHydratedRequest(resolution: PendingRequestResolution, pending?: AppServerPendingRequestNotification): boolean {
  if (!pending) return false;
  if ("elicitationId" in resolution) {
    return pending.method === "mcpServer/elicitation/request" && pending.params.mode === "url"
      && matchesMcpElicitationCompletion(pending.params, resolution);
  }
  return resolution.requestId === pending.params.requestId;
}

export type ThreadHydrationAttempt = {
  resolutions?: PendingRequestResolution[];
  requestVersion: number;
  lifecycle?: ThreadLiveLifecycleVersion;
};
export type ThreadHydrationState =
  | { phase: "idle"; requestVersion: number }
  | { phase: "loading"; requestVersion: number; attempt: ThreadHydrationAttempt };

export function transitionThreadHydration(
  current: ThreadHydrationState = { phase: "idle", requestVersion: 0 },
  event:
    | { type: "begin"; lifecycle?: ThreadLiveLifecycleVersion }
    | { type: "invalidate" }
    | { type: "settle"; attempt: ThreadHydrationAttempt },
): ThreadHydrationState {
  if (event.type === "settle") {
    return current.phase === "loading" && current.attempt === event.attempt
      ? { phase: "idle", requestVersion: current.requestVersion }
      : current;
  }
  const requestVersion = current.requestVersion + 1;
  return event.type === "invalidate"
    ? { phase: "idle", requestVersion }
    : { phase: "loading", requestVersion, attempt: { requestVersion, lifecycle: event.lifecycle } };
}

export function isCurrentHydration(
  current: ThreadHydrationState | undefined,
  attempt: ThreadHydrationAttempt,
): boolean {
  // Keep the version after settle: React may apply the queued session update later.
  return current?.requestVersion === attempt.requestVersion;
}

export function hydrationLifecycleChanged(
  attempt: ThreadHydrationAttempt,
  live: ThreadLiveLifecycleVersion | undefined,
  responseActive: boolean,
  backendReportedActive: boolean | undefined,
): boolean {
  // A compatible status signal supplies no turn ID or pending interaction.
  const compatibleActiveStatus =
    (attempt.lifecycle?.turnRevision ?? 0) === (live?.turnRevision ?? 0)
    && responseActive
    && backendReportedActive === true;
  return attempt.lifecycle?.revision !== live?.revision && !compatibleActiveStatus;
}

export type ThreadActiveTurnState = {
  activeTurnId?: string;
  activeTurnStartedAt?: number;
  backendReportedActive?: boolean;
  confirmedActiveTurnId?: string;
};

export function transitionHydratedActiveTurn(
  current: ThreadActiveTurnState,
  event: {
    clear: boolean;
    pendingTurnId?: string;
    adoptTurn?: AppServerThreadTurnMetadata;
    backendReportedActive?: boolean;
  },
): ThreadActiveTurnState {
  const activeTurnId = event.pendingTurnId
    ?? (event.clear ? undefined : event.adoptTurn?.id ?? current.activeTurnId);
  const activeTurnStartedAt = event.pendingTurnId
    ? current.activeTurnId === event.pendingTurnId ? current.activeTurnStartedAt : undefined
    : event.clear ? undefined
      : event.adoptTurn
        ? event.adoptTurn.startedAt
          ?? (current.activeTurnId === event.adoptTurn.id ? current.activeTurnStartedAt : undefined)
        : current.activeTurnStartedAt;
  const confirmedActiveTurnId = event.pendingTurnId
    ?? (event.clear
      ? undefined
      : event.adoptTurn?.id
        ?? (activeTurnId && current.confirmedActiveTurnId === activeTurnId
          ? current.confirmedActiveTurnId
          : undefined));
  return {
    activeTurnId,
    activeTurnStartedAt,
    backendReportedActive: Boolean(event.pendingTurnId) || event.backendReportedActive,
    confirmedActiveTurnId,
  };
}

export type ThreadPendingInteractionState = {
  pendingMcpInteraction?: PendingMcpInteractionState;
  pendingRequest?: AppServerPendingRequestNotification;
  pendingUserInput?: PendingQuestionnaireState;
  pendingStatusText?: string;
};

export function transitionHydratedInteractions(
  current: ThreadPendingInteractionState,
  event: {
    clearThinking: boolean;
    clearInteraction: boolean;
    backendReportedActive?: boolean;
    hydrated?: ThreadPendingInteractionState;
  },
): ThreadPendingInteractionState {
  const clear = event.clearThinking || event.clearInteraction;
  return {
    pendingMcpInteraction: clear ? undefined : event.hydrated ? event.hydrated.pendingMcpInteraction : current.pendingMcpInteraction,
    pendingRequest: clear ? undefined : event.hydrated ? event.hydrated.pendingRequest : current.pendingRequest,
    pendingUserInput: clear ? undefined : event.hydrated ? event.hydrated.pendingUserInput : current.pendingUserInput,
    pendingStatusText: event.hydrated?.pendingStatusText
      ?? (event.clearThinking ? undefined
        : event.clearInteraction ? event.backendReportedActive ? "Thinking" : undefined
          : current.pendingStatusText),
  };
}

export type HydrationThinkingSettlementInput = {
  lifecycleChangedDuringRead: boolean;
  recoveringStream: boolean;
  isRemoteThread: boolean;
  responseThreadStatus: AppServerReadThreadResponse["threadStatus"];
  activeTurnId: string | undefined;
  confirmedActiveTurnId: string | undefined;
  backendReportedActive: boolean | undefined;
  expectOwnUpdate: boolean;
  hasOptimisticActiveTurn: boolean;
  lastTouchedAt: number;
  now: number;
  ownUpdateIdleGraceMs: number;
  hasThinkingReasons: boolean;
  pendingReviewSubmissions: boolean;
  hydratedPendingInteraction: boolean;
  workflowApproval: boolean;
  responseHasActiveTurnCompleted: boolean;
  responseHasActiveTurnInProgress: boolean;
  retainedResponseHasActiveTurnInProgress: boolean;
  hasTrailingInProgressTurn: boolean;
  hasInProgressReviewTurn: boolean;
  rawResponseHasActiveTurnCompleted: boolean;
};

export type HydrationThinkingSettlementResult = {
  activeTurnCompletedInResponse: boolean;
  ownUpdateSettlesAt: number;
  ownUpdateStillSettling: boolean;
  reviewUpdateStillSettling: boolean;
  backendReportedActive: boolean | undefined;
  shouldClearStaleThinking: boolean;
};

/**
 * Pure hydration settlement decision shared between `useThreadSessionState`
 * and PWF3 lifecycle DST tests so grace-window and stale-thinking rules stay
 * identical across production and simulation.
 */
export function evaluateHydrationThinkingSettlement(
  input: HydrationThinkingSettlementInput,
): HydrationThinkingSettlementResult {
  const responseThreadInactive =
    input.responseThreadStatus === "idle" || input.responseThreadStatus === "notLoaded";
  const activeTurnCompletedInResponse =
    !input.lifecycleChangedDuringRead
    && input.responseThreadStatus !== "active"
    && Boolean(input.activeTurnId)
    && input.responseHasActiveTurnCompleted
    && !input.hasTrailingInProgressTurn;
  const ownUpdateSettlesAt = input.lastTouchedAt + input.ownUpdateIdleGraceMs;
  const withinOwnUpdateGrace =
    input.now >= input.lastTouchedAt && input.now < ownUpdateSettlesAt;
  const ownUpdateStillSettling =
    !input.recoveringStream
    && input.expectOwnUpdate
    && !input.hasOptimisticActiveTurn
    && (
      input.retainedResponseHasActiveTurnInProgress
      || (
        input.isRemoteThread
        && Boolean(input.activeTurnId && input.confirmedActiveTurnId === input.activeTurnId)
      )
    )
    && !input.rawResponseHasActiveTurnCompleted
    && withinOwnUpdateGrace;
  const reviewUpdateStillSettling =
    !input.recoveringStream
    && input.expectOwnUpdate
    && input.hasInProgressReviewTurn
    && !input.responseHasActiveTurnCompleted
    && withinOwnUpdateGrace;
  const backendReportedActive =
    input.responseThreadStatus === "active"
      ? true
      : (responseThreadInactive || activeTurnCompletedInResponse)
        && !ownUpdateStillSettling
        && !reviewUpdateStillSettling
        ? false
        : input.backendReportedActive;
  const shouldClearStaleThinking =
    (responseThreadInactive || activeTurnCompletedInResponse)
    && input.hasThinkingReasons
    && !input.pendingReviewSubmissions
    && (!input.hydratedPendingInteraction || (input.workflowApproval && Boolean(input.activeTurnId)))
    && !ownUpdateStillSettling
    && !reviewUpdateStillSettling
    && !input.responseHasActiveTurnInProgress;
  return {
    activeTurnCompletedInResponse,
    ownUpdateSettlesAt,
    ownUpdateStillSettling,
    reviewUpdateStillSettling,
    backendReportedActive,
    shouldClearStaleThinking,
  };
}
