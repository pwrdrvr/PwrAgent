import type { MessagingAgentTools } from "../../messaging/core/messaging-agent-tools";
import type { MessagingAgentToolHost } from "../../messaging/core/messaging-agent-tool-context";
import type { MessagingMonitorWorkflow } from "../../messaging/core/messaging-monitor-workflow";
import type { MessagingMonitorHost } from "../../messaging/core/messaging-monitor-context";
import type { MessagingPendingRequestWorkflow } from "../../messaging/core/messaging-pending-request-workflow";
import type { MessagingPendingRequestHost } from "../../messaging/core/messaging-pending-request-context";
import type { MessagingTurns } from "../../messaging/core/messaging-turn-state";
import type { MessagingQueueRecoveries } from "../../messaging/core/messaging-queue-recoveries";
import type { MessagingTurnAdmission } from "../../messaging/core/messaging-turn-admission";
import type { MessagingAccessControl } from "../../messaging/core/messaging-access-control";
import type { MessagingAccessHost } from "../../messaging/core/messaging-access-context";
import type { MessagingBackendEventHost } from "../../messaging/core/messaging-backend-event-context";
import type { MessagingBackendEventRouter } from "../../messaging/core/messaging-backend-event-router";
import type { MessagingController } from "../../messaging/core/messaging-controller";
import type { MessagingPrivateResponses } from "../../messaging/core/messaging-private-response-state";
import type { MessagingPrivateReplyClaims } from "../../messaging/core/messaging-private-reply-claims";
import type { MessagingCallbackHandlers } from "../../messaging/core/messaging-callback-handlers";
import type { MessagingCallbackHost } from "../../messaging/core/messaging-callback-context";
import type { MessagingBindingService } from "../../messaging/core/messaging-binding-service";
import type { MessagingBindingHost } from "../../messaging/core/messaging-binding-context";
import type { MessagingInboundTurns } from "../../messaging/core/messaging-inbound-turns";
import type { MessagingInboundHost } from "../../messaging/core/messaging-inbound-context";
import type { MessagingReviewWorkflow } from "../../messaging/core/messaging-review-workflow";
import type { MessagingReviewHost } from "../../messaging/core/messaging-review-context";
import type { MessagingNewThreadWorkflow } from "../../messaging/core/messaging-new-thread-workflow";
import type { MessagingNewThreadHost } from "../../messaging/core/messaging-new-thread-context";
import type { MessagingTodoWorkflow } from "../../messaging/core/messaging-todo-workflow";

// Test-only access to the actual owner and the facade's late-bound host ports.
// No moved state or moved operation is accessed through the controller.
export function messagingModules(controller: MessagingController): {
  readonly turns: MessagingTurns;
  readonly queueRecoveries: MessagingQueueRecoveries;
  readonly admission: MessagingTurnAdmission;
  readonly access: MessagingAccessControl;
  readonly accessHost: () => MessagingAccessHost;
  readonly backendEvents: MessagingBackendEventRouter;
  readonly backendEventHost: () => MessagingBackendEventHost;
  readonly privateResponses: MessagingPrivateResponses;
  readonly privateReplyClaims: MessagingPrivateReplyClaims;
  readonly callbacks: MessagingCallbackHandlers;
  readonly callbackHost: () => MessagingCallbackHost;
  readonly bindings: MessagingBindingService;
  readonly bindingHost: () => MessagingBindingHost;
  readonly inbound: MessagingInboundTurns;
  readonly inboundHost: () => MessagingInboundHost;
  readonly reviews: MessagingReviewWorkflow;
  readonly reviewHost: () => MessagingReviewHost;
  readonly agentTools: MessagingAgentTools;
  readonly agentToolHost: () => MessagingAgentToolHost;
  readonly monitors: MessagingMonitorWorkflow;
  readonly monitorHost: () => MessagingMonitorHost;
  readonly pendingRequests: MessagingPendingRequestWorkflow;
  readonly pendingRequestHost: () => MessagingPendingRequestHost;
  readonly newThreads: MessagingNewThreadWorkflow;
  readonly newThreadHost: () => MessagingNewThreadHost;
  readonly todos: MessagingTodoWorkflow;
} {
  const ports = controller as unknown as {
    readonly turns: MessagingTurns;
    readonly queueRecoveries: MessagingQueueRecoveries;
    readonly turnAdmission: MessagingTurnAdmission;
    readonly accessControl: MessagingAccessControl;
    accessHost(): MessagingAccessHost;
    readonly backendEventRouter: MessagingBackendEventRouter;
    backendEventHost(): MessagingBackendEventHost;
    readonly privateResponses: MessagingPrivateResponses;
    readonly privateReplyClaims: MessagingPrivateReplyClaims;
    readonly callbackHandlers: MessagingCallbackHandlers;
    callbackHost(): MessagingCallbackHost;
    readonly bindingService: MessagingBindingService;
    bindingHost(): MessagingBindingHost;
    readonly inboundTurns: MessagingInboundTurns;
    inboundHost(): MessagingInboundHost;
    readonly reviewWorkflow: MessagingReviewWorkflow;
    reviewHost(): MessagingReviewHost;
    readonly agentToolWorkflow: MessagingAgentTools;
    agentToolHost(): MessagingAgentToolHost;
    readonly monitorWorkflow: MessagingMonitorWorkflow;
    monitorHost(): MessagingMonitorHost;
    readonly pendingRequests: MessagingPendingRequestWorkflow;
    pendingRequestHost(): MessagingPendingRequestHost;
    readonly newThreadWorkflow: MessagingNewThreadWorkflow;
    newThreadHost(): MessagingNewThreadHost;
    readonly todoWorkflow: MessagingTodoWorkflow;
  };
  return {
    turns: ports.turns,
    queueRecoveries: ports.queueRecoveries,
    admission: ports.turnAdmission,
    access: ports.accessControl,
    accessHost: () => ports.accessHost(),
    backendEvents: ports.backendEventRouter,
    backendEventHost: () => ports.backendEventHost(),
    privateResponses: ports.privateResponses,
    privateReplyClaims: ports.privateReplyClaims,
    callbacks: ports.callbackHandlers,
    callbackHost: () => ports.callbackHost(),
    bindings: ports.bindingService,
    bindingHost: () => ports.bindingHost(),
    inbound: ports.inboundTurns,
    inboundHost: () => ports.inboundHost(),
    reviews: ports.reviewWorkflow,
    reviewHost: () => ports.reviewHost(),
    agentTools: ports.agentToolWorkflow,
    agentToolHost: () => ports.agentToolHost(),
    monitors: ports.monitorWorkflow,
    monitorHost: () => ports.monitorHost(),
    pendingRequests: ports.pendingRequests,
    pendingRequestHost: () => ports.pendingRequestHost(),
    newThreads: ports.newThreadWorkflow,
    newThreadHost: () => ports.newThreadHost(),
    todos: ports.todoWorkflow,
  };
}
