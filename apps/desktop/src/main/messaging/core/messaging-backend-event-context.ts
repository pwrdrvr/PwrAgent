import type { MessagingReplyReceiptRequest } from "./messaging-outbound-delivery";
import type { MessagingTurns } from "./messaging-turn-state";
import { type QueueNoticeEvent } from "@pwragent/owner-core/queue-notice-lifecycle";
import { readProviderResponseBlockNotification } from "@pwragent/shared/provider-response-block";
import {
  type CodexAsyncQuestion,
  type CodexAsyncQuestionReply,
} from "@pwragent/shared/codex-async-questions";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { ThreadTodosChangedEvent } from "@pwragent/shared/contracts/thread-todos";
import type {
  ThreadIncomingWorkSummary,
  AppServerBackendKind,
  AppServerThreadGuardianReviewDetail,
  AppServerThreadMessageOrigin,
  AppServerThreadPlanEntry,
  ThreadIdentifier,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { AutomationRunOutputDecision } from "@pwragent/shared/contracts/automations";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type {
  MessagingBindingTargetKind,
  MessagingToolUpdateMode,
} from "@pwragent/shared/contracts/messaging";
import type { MessagingStoreLike } from "./messaging-storage";
import type { MessagingPrivateResponses } from "./messaging-private-response-state";
import type { MessagingBindingRecord, MessagingActiveTurnSummary, MessagingDeliveryResult, MessagingInboundEvent, MessagingImagePart, MessagingSurfaceRef, MessagingSurfaceIntent } from "@pwragent/messaging-interface";
import { type MessagingArtifact } from "./messaging-artifact-renderer.js";
import { type MessagingNavigationContext, type MessagingThreadContext } from "./messaging-thread-state.js";
import { MessagingToolUpdatePolicy, type MessagingToolUpdatePolicyDelivery } from "./messaging-tool-update-policy.js";
import { type MessagingQueuedTurnEntry } from "./messaging-queue-recoveries";
import type { MessagingTaskMonitorLifecycle, readExecutionModeQueuedParams, turnQueueUpdateForBackendEvent, AssistantStreamDelta, MessagingDeliveryGuard, MessagingCancellationSignal, AssistantMessageDeliveryIdentity, ActiveAgentMessagingOrigin, MessagingControllerLogger } from "./messaging-backend-event-helpers";

export interface MessagingBackendEventHost {
  readonly refreshStatusSurfacesForBackend: (backend: AppServerBackendKind, reason: string, federationTarget?: FederationTarget) => Promise<void>;
  readonly retireAnsweredAsyncQuestionnaires: (event: AgentEvent, threadId: ThreadIdentifier, replies: readonly CodexAsyncQuestionReply[]) => Promise<void>;
  readonly filterBindingsForChannel: (bindings: MessagingBindingRecord[]) => MessagingBindingRecord[];
  readonly deliver: (intent: MessagingSurfaceIntent, binding?: MessagingBindingRecord, event?: MessagingInboundEvent, guard?: MessagingDeliveryGuard, receipt?: MessagingReplyReceiptRequest) => Promise<MessagingDeliveryResult>;
  readonly newIntentId: (prefix: string) => string;
  readonly applySharedQueueNoticeEvent: (key: string, event: QueueNoticeEvent<MessagingQueuedTurnEntry>) => Promise<void>;
  readonly reconcileQueuedAgentMessagingOrigin: (params: { backend: AppServerBackendKind; threadId: ThreadIdentifier; update: NonNullable<ReturnType<typeof turnQueueUpdateForBackendEvent>>; }) => Promise<void>;
  readonly rememberContextUsageSummary: (event: AgentEvent) => void;
  readonly handleBackendRequestResolved: (event: AgentEvent) => Promise<void>;
  readonly handleBackendGuardianReview: (event: AgentEvent, review: AppServerThreadGuardianReviewDetail) => Promise<void>;
  readonly handleExecutionModeQueued: (backend: AppServerBackendKind, params: NonNullable<ReturnType<typeof readExecutionModeQueuedParams>>) => Promise<void>;
  readonly refreshStatusSurfacesForThread: (backend: AppServerBackendKind, threadId: ThreadIdentifier, reason: string, federationTarget?: FederationTarget) => Promise<void>;
  readonly handleExecutionModeQueueCleared: (backend: AppServerBackendKind, params: { threadId: ThreadIdentifier; reason: "applied" | "cancelled"; }) => Promise<void>;
  readonly bindingsForAgentTurn: (backend: AppServerBackendKind, threadId: ThreadIdentifier, turnId: string | undefined, persistentBindings: MessagingBindingRecord[]) => MessagingBindingRecord[];
  readonly getActiveTurn: (binding: MessagingBindingRecord) => MessagingActiveTurnSummary | undefined;
  readonly isTerminalPrivateResponseTurn: (backend: AppServerBackendKind, threadId: ThreadIdentifier, turnId: string | undefined) => boolean;
  readonly isPrivateResponseFallbackTurn: (backend: AppServerBackendKind, threadId: ThreadIdentifier, turnId: string | undefined) => boolean;
  readonly isPrivateReplyCompletionTurn: (backend: AppServerBackendKind, threadId: ThreadIdentifier, turnId: string | undefined) => boolean;
  readonly isAutomationTurn: (backend: AppServerBackendKind, threadId: ThreadIdentifier, turnId: string | undefined) => boolean;
  readonly deliveredThreadNoticeKeys: Set<string>;
  readonly resolveToolUpdateDefaultMode: (targetKind?: MessagingBindingTargetKind) => Promise<MessagingToolUpdateMode>;
  readonly toolUpdatePolicy: MessagingToolUpdatePolicy;
  readonly deliverToolUpdateDelivery: (delivery: MessagingToolUpdatePolicyDelivery, knownBinding?: MessagingBindingRecord) => Promise<void>;
  readonly deliverIncomingWork: (binding: MessagingBindingRecord, deliveryId: string, summary: ThreadIncomingWorkSummary) => Promise<void>;
  readonly suppressTaskMonitorLifecycle: (event: AgentEvent, threadId: ThreadIdentifier, lifecycle: MessagingTaskMonitorLifecycle, fallbackParentTurnId?: string) => boolean;
  readonly handleAutomationRunUpdated: (params: { automationName?: string; bindings: MessagingBindingRecord[]; errorMessage?: string; event: AgentEvent; failureReason?: string; finalText?: string; outputDecision?: AutomationRunOutputDecision; runId: string; status: string; suppressBindingBroadcast?: boolean; }) => Promise<void>;
  readonly handleAutomationTurnStarted: (params: { messageOrigin?: AppServerThreadMessageOrigin; automationName?: string; automationRunId?: string; backend: AppServerBackendKind; bindings: MessagingBindingRecord[]; threadId: ThreadIdentifier; turnId: string; suppressBindingBroadcast?: boolean; }) => Promise<void>;
  readonly handleAutomationTurnTerminal: (params: { automationRunId?: string; backend: AppServerBackendKind; bindings: MessagingBindingRecord[]; event: AgentEvent; finalText?: string; threadId: ThreadIdentifier; turnId: string; suppressBindingBroadcast?: boolean; }) => Promise<void>;
  readonly isAutomationTurnEvent: (event: AgentEvent, binding: MessagingBindingRecord, fallbackTurnId?: string) => boolean;
  readonly observeBackendTurn: MessagingTurns["observeBackend"];
  readonly setActiveTurn: (binding: MessagingBindingRecord, activeTurn: MessagingActiveTurnSummary) => void;
  readonly logBindingTurnStateChange: (binding: MessagingBindingRecord, previousTurn: MessagingActiveTurnSummary | undefined, nextTurn: MessagingActiveTurnSummary | undefined, reason: string) => void;
  readonly deliverToolActivityForBackendEvent: (event: AgentEvent, binding: MessagingBindingRecord, activeTurnId?: string) => Promise<void>;
  readonly flushToolUpdatesForBinding: (binding: MessagingBindingRecord, options: { clear: boolean; turnId?: string; }) => Promise<void>;
  readonly finalizeWorkingCard: (binding: MessagingBindingRecord, turnId: string, phase: "completed" | "failed") => Promise<void>;
  readonly clearTurnProse: (bindingId: string, turnId: string) => void;
  readonly turnProseKey: (bindingId: string, turnId: string) => string;
  readonly workingUpdateCancellationSignals: Map<string, MessagingCancellationSignal>;
  readonly workingUpdateDeliveries: Map<string, Set<Promise<MessagingDeliveryResult>>>;
  readonly workingUpdateSurfaces: Map<string, Map<string, MessagingSurfaceRef>>;
  readonly workingUpdateCancellationFailures: Set<string>;
  readonly waitForAssistantStreamDeliveriesForEvent: (event: AgentEvent, binding: MessagingBindingRecord) => Promise<void>;
  readonly discardAssistantStreamItemForEvent: (event: AgentEvent, binding: MessagingBindingRecord, itemId: string | undefined) => void;
  readonly deliverAssistantStreamUpdate: (delta: AssistantStreamDelta, binding: MessagingBindingRecord, options?: { bufferOnly?: boolean; }) => Promise<void>;
  readonly privateResponses: Pick<MessagingPrivateResponses, "hold" | "heldText" | "completeReply">;
  readonly deliverPrivateResponseFallback: (params: { binding: MessagingBindingRecord; event: AgentEvent; text: string; turnId: string; }) => Promise<void>;
  readonly takeBufferedAssistantTextForTerminalEvent: (event: AgentEvent, binding: MessagingBindingRecord) => string | undefined;
  readonly markAssistantMessageDelivered: (event: AgentEvent, binding: MessagingBindingRecord, text: string, identity?: AssistantMessageDeliveryIdentity) => boolean;
  readonly resolveAssistantMessageImages: (text: string, event: AgentEvent, binding: MessagingBindingRecord) => Promise<MessagingImagePart[]>;
  readonly deliverAssistantImages: (images: MessagingImagePart[], event: AgentEvent, binding: MessagingBindingRecord, identity?: AssistantMessageDeliveryIdentity, _deliveryClaimed?: boolean) => Promise<void>;
  readonly deliverAsyncQuestionnaire: (asyncQuestions: { itemId: string; questions: CodexAsyncQuestion[]; }, event: AgentEvent, binding: MessagingBindingRecord, turnId: string | undefined) => Promise<void>;
  readonly flushAssistantStreamForEvent: (event: AgentEvent, binding: MessagingBindingRecord, finalText: string) => Promise<boolean>;
  readonly deliverAssistantMessage: (text: string, event: AgentEvent, binding: MessagingBindingRecord, images?: MessagingImagePart[], identity?: AssistantMessageDeliveryIdentity, deliveryClaimed?: boolean, finalReply?: boolean) => Promise<void>;
  readonly deliverAssistantProseForBackendEvent: (event: AgentEvent, binding: MessagingBindingRecord, assistantText: string, activeTurnId?: string) => Promise<void>;
  readonly flushBufferedAssistantStreamsForTerminalEvent: (event: AgentEvent, binding: MessagingBindingRecord) => Promise<void>;
  readonly deliverTurnFailureMessage: (text: string, event: AgentEvent, binding: MessagingBindingRecord) => Promise<void>;
  readonly deliverResponseBlockedNotice: (responseBlock: NonNullable<ReturnType<typeof readProviderResponseBlockNotification>>, event: AgentEvent, binding: MessagingBindingRecord) => Promise<void>;
  readonly deliverArtifactForBinding: (params: { artifact: MessagingArtifact; binding: MessagingBindingRecord; intentId: string; }) => Promise<void>;
  readonly readPendingPlan: (params: { backend: AppServerBackendKind; federationTarget?: FederationTarget; threadId: ThreadIdentifier; }) => Promise<AppServerThreadPlanEntry | undefined>;
  readonly presentPlanReview: (plan: AppServerThreadPlanEntry, binding: MessagingBindingRecord) => Promise<void>;
  readonly closePlanReviews: (binding: MessagingBindingRecord) => Promise<void>;
  readonly renderAutomaticBindingStatus: (binding: MessagingBindingRecord, event?: MessagingInboundEvent, navigation?: MessagingNavigationContext) => Promise<MessagingBindingRecord>;
  readonly threadContextWithNameFromEvent: (binding: MessagingBindingRecord, event: AgentEvent) => Promise<MessagingThreadContext>;
  readonly signalTurnActivity: (binding: MessagingBindingRecord, activeTurn: MessagingActiveTurnSummary, options?: { force?: boolean; reason?: string; refreshMs?: number; }) => Promise<void>;
  readonly activeAgentMessagingOriginsByTurnKey: Map<string, ActiveAgentMessagingOrigin>;
  readonly completePrivateReplyContinuation: (bindingId: string) => Promise<void>;
  readonly forgetAutomationTurn: (backend: AppServerBackendKind, threadId: ThreadIdentifier, turnId: string) => void;
  readonly forgetAgentMessagingOrigin: (backend: AppServerBackendKind, threadId: ThreadIdentifier, turnId: string) => void;
  readonly handleThreadTodosChanged?: (event: ThreadTodosChangedEvent) => Promise<void>;
}

export interface MessagingBackendEventContext {
  readonly store: Pick<MessagingStoreLike, "findActiveBindingsForThread" | "revokeDefaultAgentAssignmentsForTarget">;
  readonly now: () => number;
  readonly logger: MessagingControllerLogger;
  readonly host: () => MessagingBackendEventHost;
}
