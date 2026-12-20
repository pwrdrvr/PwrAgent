import type {
  AppServerBackendKind,
  AppServerReviewTarget,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type {
  NavigationLaunchpadDefaults,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { ReviewAfterAction, ReviewRunMode, StartReviewRequest } from "@pwragent/shared/contracts/agent";
import type { MessagingBindingRecord, MessagingCapabilityProfile, MessagingDeliveryResult, MessagingInboundEvent, MessagingPendingIntentRecord, MessagingSurfaceIntent, MessagingSurfaceRef } from "@pwragent/messaging-interface";
import type { MessagingBackendBridge } from "./messaging-adapter";
import type { MessagingControllerLogger, MessagingDeliveryGuard } from "./messaging-backend-event-helpers";
import type { MessagingRequestSource, MessagingStoreLike } from "./messaging-storage";
import type { MessagingThreadContext } from "./messaging-thread-state";

export type MessagingReviewSubmission = {
  binding: MessagingBindingRecord;
  event: MessagingInboundEvent;
  cwd?: string;
  runMode?: ReviewRunMode;
  afterReview?: ReviewAfterAction;
  reviewBackend?: AppServerBackendKind;
  reviewerLabel?: string;
  model?: string;
  reasoningEffort?: string;
  targetSurface?: MessagingSurfaceRef;
  pendingIntentId?: string;
  todoId?: string;
} & ({ target: AppServerReviewTarget } | { pullRequestArgs: string });

export interface MessagingReviewHost {
  readonly rememberHumanMessagingSource: (binding: MessagingBindingRecord, event: MessagingInboundEvent) => MessagingRequestSource | undefined;
  readonly readBoundWorkspaceContext: (binding: MessagingBindingRecord) => Promise<MessagingThreadContext>;
  readonly readBoundThreadConfiguration: (binding: MessagingBindingRecord) => Promise<{ kind: "thread"; thread: NavigationThreadSummary; defaults: NavigationLaunchpadDefaults }>;
  readonly storePendingIntent: (intent: MessagingSurfaceIntent, binding?: MessagingBindingRecord, event?: MessagingInboundEvent, options?: { expiresAt?: number }) => Promise<MessagingPendingIntentRecord>;
  readonly deliver: (intent: MessagingSurfaceIntent, binding?: MessagingBindingRecord, event?: MessagingInboundEvent, guard?: MessagingDeliveryGuard) => Promise<MessagingDeliveryResult>;
  readonly newIntentId: (prefix: string) => string;
  readonly getBackendSummary: (backend: AppServerBackendKind, federationTarget?: FederationTarget) => Promise<BackendSummary | undefined>;
  readonly admitTodoReview: (binding: MessagingBindingRecord, todoId: string, request: StartReviewRequest) => Promise<"started" | "scheduled">;
  readonly finishTodoReviewSetup: (binding: MessagingBindingRecord, event: MessagingInboundEvent, pendingIntentId: string) => Promise<"restored" | "superseded" | "unavailable">;
}

export interface MessagingReviewContext {
  readonly store: Pick<MessagingStoreLike, "updatePendingIntentIfActive" | "getBinding" | "getPendingIntent" | "deletePendingIntent">;
  readonly backend: Pick<MessagingBackendBridge, "submitReview" | "listBackends">;
  readonly capabilityProfile: MessagingCapabilityProfile;
  readonly now: () => number;
  readonly logger: MessagingControllerLogger;
  readonly host: () => MessagingReviewHost;
}
