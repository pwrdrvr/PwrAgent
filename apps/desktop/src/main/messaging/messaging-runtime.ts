import { CONTAINED_OUTPOST_MESSAGING_OPERATIONS } from "@pwragent/federation/federation-backend-methods";
import { validateMessagingFileMetadata } from "@pwragent/agent-tools/messaging-outbound-file";
import { matchesAutomationConversation } from "@pwragent/shared/contracts/automations";
import { BUILT_IN_ROLES, permissionForDynamicTool, RBAC_BUILT_IN_ROLE_IDS, resolveEffectivePermissions } from "@pwragent/shared/contracts/rbac";
import { randomBytes, randomUUID } from "node:crypto";
import { renderSVG } from "uqr";
import type { MessagingDmPairingAddress } from "@pwragent/messaging-interface";
import { createMessagingRequestStorage, openMessagingConnectionStorage, withExistingMessagingConnectionBindings } from "../storage/desktop-messaging-storage";
import { setFederationMessagingDestinationHandler } from "../federation/federation-messaging-tools";
import type {
  MessagingController,
  MessagingControllerDeliveryBudgetEvent,
  MessagingControllerOptions,
} from "./core/messaging-controller";
import { isMessagingInteractivePendingRequest } from "./core/messaging-pending-request";
import { bindingMatchesFederationTarget } from "./core/messaging-backend-event-helpers";
import { isBindingShownOnThread } from "./core/messaging-binding-thread-match";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import { getRbacPolicyService } from "./rbac-policy-service";
import { getDesktopAutomationService } from "../automations/desktop-automation-service";
import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import type { MessagingStoreLike } from "./core/messaging-storage";
import { noteMessagingBindingsChange, setNamedMessagingBindingReader } from "./named-messaging-bindings";
import type {
  MessagingAdapter,
  MessagingBackendBridge,
  MessagingConversationTitleSupportRequest,
  MessagingConversationTitleUpdateRequest,
  MessagingConversationTitleUpdateResult,
} from "./core/messaging-adapter";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { ThreadTodosChangedEvent } from "@pwragent/shared/contracts/thread-todos";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  GenerateMessagingPairingTokenRequest,
  GenerateMessagingPairingTokenResponse,
  InboundPreviewMessage,
  ListMessagingPairingRequestsRequest,
  ListMessagingPairingRequestsResponse,
  MessagingDegradationReason,
  MessagingPairingEntry,
  MessagingPairingObservedActor,
  MessagingPairingObservedChat,
  MessagingPlatformHealth,
  MessagingPlatformStatus,
  MessagingPlatformStatusEvent,
  MessagingReconnectingDegradationReason,
  MessagingToolUpdateMode,
} from "@pwragent/shared/contracts/messaging";
import type { FederationEventSubscription } from "@pwragent/shared/contracts/federation";
import type {
  PwrAgentMessagingRequest,
  PwrAgentMessagingResponse,
  PwrAgentMessagingContext,
} from "@pwragent/shared/contracts/messaging-tools";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { beginUpdateBlockingWork, updateBlockingWorkIsHeld } from "../app-update-admission";
import { isAppUpdateCallback, type MessagingAppUpdateControls } from "./app-update-controls";
import type {
  MessagingBindingRecord,
  MessagingAdapterAuthorizationUpdate,
  MessagingAdapterDiagnosticEvent,
  MessagingAdapterRenderingPreferencesUpdate,
  MessagingAdapterValidationRejection,
  MessagingAuthorizationRejection,
  MessagingCapabilityProfile,
  MessagingDirectoryActor,
  MessagingChannelRef,
  MessagingChannelKind,
  MessagingClientRateLimitStrategy,
  MessagingCredentialValidationResult,
  MessagingDeliveryScope,
  MessagingInboundEvent,
  MessagingInboundChannelMetadataListener,
  MessagingInboundRejectedListener,
  MessagingManagedConversationActionRequest,
  MessagingManagedConversationActionResult,
  MessagingManagedConversationCreateRequest,
  MessagingManagedConversationCreateResult,
  MessagingManagedConversationRightsRequest,
  MessagingManagedConversationRightsResult,
  MessagingPrivateConversationResolveRequest,
  MessagingPrivateConversationResolveResult,
  MessagingRateLimitCarryover,
  MessagingRateLimitInfo,
  MessagingReconnectInfo,
  MessagingRejectedInboundEvent,
  MessagingSurfaceIntent,
} from "@pwragent/messaging-interface";
import {
  assertMessagingInboundReceipt,
  extractMessagingPairingToken,
  isMessagingPairingCommand,
  isTransientMessagingConnectionError,
  MESSAGING_PAIRING_COMMAND,
  MESSAGING_PAIRING_TOKEN_PATTERN,
  messagingConnectionRetryAfterMs,
} from "@pwragent/messaging-interface";
import { getMainLogger } from "../log";
import { AdapterStartRetries, type AdapterStartRetry } from "./adapter-start-retries";
import { getDesktopMessagingStore } from "./desktop-messaging-store";
import {
  type DesktopMessagingConfigLoadOptions,
  classifyDesktopMessagingChannelConfigUpdate,
  loadDesktopMessagingConfig,
  type DesktopMessagingConfig,
  type DesktopMessagingConfigChannel,
  type DesktopMessagingChannelConfigUpdate,
  type DesktopMessagingFullAccessControls,
} from "./messaging-config";
import {
  createMessagingResponseModeSnapshot,
  type MessagingResponseModeSnapshot,
} from "./messaging-response-mode";
import { DesktopMessagingBackendBridge } from "./desktop-backend-bridge";
import { resolveActiveProfilePath, resolvePwragentRoot } from "../profile";
import { MessagingOriginalAttachmentStore, type OriginalAttachmentConsumer } from "./core/messaging-original-attachment-store";
import { getMessagingOwner } from "../federation/owner-access";
import { getDesktopMessagingActivityLog } from "./desktop-messaging-activity-log";
import {
  activeInboundPreviewConversationIds,
  hasActiveInboundPreview,
  inboundEventToPreviewMessage,
  onInboundPreviewScopesChanged,
  publishInboundPreview,
} from "./inbound-preview-bus";
import { getDesktopMessagingPairingStore } from "./desktop-messaging-pairing-store";
import {
  configuredMessagingProviderIds,
  loadConfiguredMessagingAdapters,
} from "./provider-loader";
import {
  MessagingDeliveryBudget,
  type MessagingDeliveryPriority,
} from "./core/messaging-delivery-budget";
import { MessagingDeliveryLane } from "./core/messaging-delivery-lane";
import type {
  DiscoveryTool,
  DynamicToolPermissionCheck,
  DynamicToolPermissionResult,
  MessagingAgentToolService,
} from "./messaging-agent-tool-service";

export type DesktopMessagingAdapter = {
  readDmPairingAddress?(): MessagingDmPairingAddress | undefined;
  readDmPairingAccountId?(): string | undefined;
  readVerifiedBotAccountId?(): string | undefined;
  retainedSourceConnectionId?: MessagingAdapter["retainedSourceConnectionId"];
  authorizeRetainedSource?: MessagingAdapter["authorizeRetainedSource"];
  isAuthorizedNoticeDestination?: MessagingAdapter["isAuthorizedNoticeDestination"];
  authorizedActorIds: readonly string[];
  capabilityProfile: MessagingCapabilityProfile;
  channel: MessagingChannelKind;
  clientRateLimitStrategy?: MessagingClientRateLimitStrategy;
  readCredentialMetadata?(): MessagingCredentialMetadata | undefined;
  resolveDirectConversation?: MessagingAdapter["resolveDirectConversation"];
  deliver: MessagingAdapter["deliver"];
  resolveDeliveryScope?(intent: MessagingSurfaceIntent): MessagingDeliveryScope | undefined;
  downloadAttachment?: MessagingAdapter["downloadAttachment"];
  /**
   * Optional people/app directory search, gated by
   * `capabilityProfile.directory`. Providers without a searchable directory
   * omit it and callers fall back to senders already observed.
   */
  searchDirectoryActors?: MessagingAdapter["searchDirectoryActors"];
  /**
   * Push the set of conversations automations observe. Adapters forward all
   * senders' messages there flagged observedOnly instead of dropping them at
   * the per-user access gate.
   */
  updateObservedConversations?: (conversationIds: readonly string[]) => void;
  /**
   * Optional history fetch for the Automations editor live preview. Providers
   * that can read recent conversation messages (e.g. Slack) implement this;
   * others omit it and the preview falls back to going-forward capture.
   */
  fetchRecentMessages?: (request: {
    conversationId: string;
    limit?: number;
  }) => Promise<MessagingInboundEvent[]>;
  /**
   * Optional subscription for serious runtime errors after a successful
   * start (e.g. Telegram's 409 Conflict when a second bot instance starts
   * polling, or Mattermost's sustained reconnect failures). The runtime
   * flips platform health to `errored`; an adapter that keeps retrying can
   * later restore health by emitting `onReconnect({ state: "recovered" })`.
   */
  onRuntimeError?(listener: (reason: string) => void): () => void;
  onRateLimit?(listener: (info: MessagingRateLimitInfo) => void): () => void;
  /**
   * Provider throttle blocks (Retry-After) that have not expired. The runtime
   * reads them before stopping the adapter and hands them to its replacement
   * through `restoreRateLimitCarryover`, before that adapter starts.
   */
  exportRateLimitCarryover?(): MessagingRateLimitCarryover;
  restoreRateLimitCarryover?(carryover: MessagingRateLimitCarryover): void;
  onReconnect?(listener: (info: MessagingReconnectInfo) => void): () => void;
  onInboundRejected?(listener: MessagingInboundRejectedListener): () => void;
  onInboundChannelMetadata?(listener: MessagingInboundChannelMetadataListener): () => void;
  onDiagnostic?(listener: (event: MessagingAdapterDiagnosticEvent) => void): () => void;
  updateAuthorization?(update: MessagingAdapterAuthorizationUpdate): Promise<void>;
  updateRenderingPreferences?(
    update: MessagingAdapterRenderingPreferencesUpdate,
  ): Promise<void>;
  setConversationTitle?(
    request: MessagingConversationTitleUpdateRequest,
  ): Promise<MessagingConversationTitleUpdateResult>;
  supportsConversationTitle?(
    request: MessagingConversationTitleSupportRequest,
  ): boolean;
  getManagedConversationRights?(
    request: MessagingManagedConversationRightsRequest,
  ): Promise<MessagingManagedConversationRightsResult>;
  createManagedConversation?(
    request: MessagingManagedConversationCreateRequest,
  ): Promise<MessagingManagedConversationCreateResult>;
  resolvePrivateConversation?(
    request: MessagingPrivateConversationResolveRequest,
  ): Promise<MessagingPrivateConversationResolveResult>;
  closeManagedConversation?(
    request: MessagingManagedConversationActionRequest,
  ): Promise<MessagingManagedConversationActionResult>;
  reopenManagedConversation?(
    request: MessagingManagedConversationActionRequest,
  ): Promise<MessagingManagedConversationActionResult>;
  deleteManagedConversation?(
    request: MessagingManagedConversationActionRequest,
  ): Promise<MessagingManagedConversationActionResult>;
  start?(listener: (event: MessagingInboundEvent) => Promise<void>): Promise<void>;
  stop?(): Promise<void>;
};

export type MessagingCredentialMetadata = {
  account?: string;
  detail?: string;
};

export type DesktopMessagingAdapterFactory = (params: {
  config: DesktopMessagingConfig;
  store: MessagingStoreLike;
}) => DesktopMessagingAdapter[] | Promise<DesktopMessagingAdapter[]>;

export type DesktopMessagingConfigLoader = (
  options?: DesktopMessagingConfigLoadOptions,
) =>
  | DesktopMessagingConfig
  | Promise<DesktopMessagingConfig>;

export type MessagingAutomationInboundHandler = (
  event: Extract<MessagingInboundEvent, { kind: "media" | "text" }>,
) => Promise<boolean>;

/**
 * Pure predicate: would any inbound automation's filter match this event? Lets
 * the runtime keep delivering automation-matched messages even when the
 * @mention response mode would otherwise drop them. No side effects.
 */
export type MessagingAutomationInboundMatcher = (
  event: MessagingInboundEvent,
) => boolean;

type RunningMessagingAdapter = {
  adapter: DesktopMessagingAdapter;
  authorization: RunningMessagingAuthorization;
  config: DesktopMessagingConfig;
  controller: MessagingController;
  fingerprint: string;
  unsubscribeDiagnostic?: () => void;
  unsubscribeInboundRejected?: () => void;
  unsubscribeInboundChannelMetadata?: () => void;
  unsubscribeRateLimit?: () => void;
  unsubscribeReconnect?: () => void;
  unsubscribeRuntimeError?: () => void;
};

type RunningMessagingAuthorization = {
  actorIds: string[];
  actorIdSet: Set<string>;
};

type FullAccessPolicySnapshot = {
  controls: DesktopMessagingFullAccessControls;
  revision: number;
};

type MessagingAdmissionPolicySnapshot = Readonly<{
  managerToolUpdateDefaultMode: MessagingToolUpdateMode;
  pdfAnalysisEnabled: boolean;
  responseModes: Readonly<
    Record<MessagingChannelKind, MessagingResponseModeSnapshot>
  >;
  showStreamingOption: boolean;
  toolUpdateDefaultMode: MessagingToolUpdateMode;
}>;

function snapshotFullAccessControls(
  controls: DesktopMessagingFullAccessControls | undefined,
): DesktopMessagingFullAccessControls {
  if (!controls) {
    return {
      allowEscalation: false,
      allowThreadResume: false,
      warningPolicy: "always",
      authorizedUsers: {},
    };
  }
  const authorizedUsers: DesktopMessagingFullAccessControls["authorizedUsers"] = {};
  for (const [channel, contacts] of Object.entries(controls.authorizedUsers ?? {})) {
    authorizedUsers[channel as MessagingChannelKind] = contacts?.map(
      (contact) => ({ ...contact }),
    );
  }
  const warningPolicy =
    controls.warningPolicy === "always"
    || controls.warningPolicy === "dismissable"
    || controls.warningPolicy === "never"
      ? controls.warningPolicy
      : "always";
  return {
    allowEscalation: controls.allowEscalation === true,
    allowThreadResume: controls.allowThreadResume === true,
    warningPolicy,
    authorizedUsers,
    dismissWarning: controls.dismissWarning,
    canDismissWarning: controls.canDismissWarning,
  };
}

type RejectedInboundRoute = {
  backend: MessagingBindingRecord["backend"];
  bindingId?: string;
  destinationAgentName?: string;
  routeSource: "binding" | "default-agent";
  targetKind: NonNullable<MessagingBindingRecord["targetKind"]>;
  threadId: MessagingBindingRecord["threadId"];
};

type PendingAdapterStart = {
  // Started by the runtime itself, so newer settings may replace it at once.
  background: boolean;
  // This object is the attempt identity, not just a cancellation callback.
  // A late finally may remove only this channel's matching registration.
  cancel(reason: string): void;
};

type AdapterStartOutcome = "cancelled" | "failed" | "started";

class AdapterStartCancelledError extends Error {
  constructor(
    message: string,
    readonly startInvoked = true,
  ) {
    super(message);
    this.name = "AdapterStartCancelledError";
  }
}

class AdapterStartTimeoutError extends Error {
  constructor(channel: MessagingChannelKind, timeoutMs: number) {
    super(
      `${channel} adapter startup did not complete within ${formatDuration(timeoutMs)}.`,
    );
    this.name = "AdapterStartTimeoutError";
  }
}

const messagingLog = getMainLogger("pwragent:messaging");
const PAIRING_INSTANCE_ID = "default";
const PAIRING_ACCOUNT_PREFIX = "account:";
const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000;
const MIN_PAIRING_TTL_MS = 60 * 1000;
const MAX_PAIRING_TTL_MS = 30 * 60 * 1000;
const MAX_OUTSTANDING_PAIRING_TOKENS = 5;
const PAIRING_TOKEN_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const RATE_LIMIT_HEALTH_BUFFER_MS = 2_000;
const DELIVERY_BUDGET_WARNING_TTL_MS = 30_000;
const DELIVERY_BUDGET_DIAGNOSTIC_THROTTLE_MS = 30_000;
const REJECTED_ROUTE_AGENT_METADATA_TTL_MS = 60_000;
const ADAPTER_VALIDATION_ACTIVITY_INTERVAL_MS = 30 * 60 * 1000;
const ADAPTER_VALIDATION_ACTIVITY_RETRY_MS = 60 * 1000;
const ADAPTER_VALIDATION_ACTIVITY_SUMMARY = {
  "callback-validity-window": "Rejected callback outside its validity window",
  "callback-signature": "Rejected callback with an invalid signature",
  "callback-handle-unavailable": "Rejected callback with an unavailable action handle",
  "command-authentication": "Rejected command with invalid authentication",
  "webhook-authentication": "Rejected webhook with invalid authentication",
} satisfies Record<MessagingAdapterValidationRejection["reason"], string>;
const DEFAULT_ADAPTER_START_TIMEOUT_MS = 90_000;
const BACKGROUND_START_REPLACED = "Newer messaging settings replaced this start.";
const FAILED_START_STOP_TIMEOUT_MS = 3_000;
// How long a new start waits for an earlier adapter of the same platform to
// finish shutting down before it gives up and retries once that is done.
const PREVIOUS_ADAPTER_TEARDOWN_WAIT_MS = 3_000;
const CONFIGURABLE_MESSAGING_CHANNELS = [
  "discord",
  "feishu",
  "line",
  "mattermost",
  "slack",
  "telegram",
] as const satisfies readonly MessagingChannelKind[];

function snapshotMessagingAdmissionPolicy(
  config: DesktopMessagingConfig,
): MessagingAdmissionPolicySnapshot {
  const responseModes = Object.fromEntries(
    CONFIGURABLE_MESSAGING_CHANNELS.map((channel) => [
      channel,
      createMessagingResponseModeSnapshot({ channel, config }),
    ]),
  ) as Record<MessagingChannelKind, MessagingResponseModeSnapshot>;
  return Object.freeze({
    managerToolUpdateDefaultMode:
      config.managerToolUpdateDefaultMode ?? "show_none",
    pdfAnalysisEnabled: config.pdfAnalysisEnabled !== false,
    responseModes: Object.freeze(responseModes),
    showStreamingOption: config.showStreamingOption ?? false,
    toolUpdateDefaultMode: config.toolUpdateDefaultMode ?? "show_some",
  });
}

export type MessagingPairingChangedEvent = {
  at: number;
  entry: MessagingPairingEntry;
};

/**
 * Origin tag carried on `requestBindingRevoke` /
 * `requestBindingRevokeAllForThread` so subscribers and observability
 * can distinguish UI-initiated detaches from archive flows or
 * platform-side commands. Adding a new origin must NOT introduce a
 * platform branch — origins are routing-neutral metadata.
 */
export type BindingRevokeOrigin =
  | "ui"
  /** A peer's window asked this owner over Federation. */
  | "peer-ui"
  | "platform-command"
  | "thread-archive"
  | "thread-settle"
  | "permanent-failure";

export type BindingRevokeRequest = {
  bindingId: string;
  connectionId?: string;
  origin: BindingRevokeOrigin;
  /**
   * The thread whose chip named the binding. When present, a binding that
   * row does not show (`isBindingShownOnThread`) is left alone and reads as
   * already gone, so a stale or forged id cannot reach another thread's
   * conversation.
   */
  thread?: {
    backend: MessagingBindingRecord["backend"];
    threadId: MessagingBindingRecord["threadId"];
  };
};

export type BindingRevokeAllForThreadRequest = {
  backend: MessagingBindingRecord["backend"];
  threadId: MessagingBindingRecord["threadId"];
  origin: BindingRevokeOrigin;
  federationTarget?: FederationTarget;
};

export type BindingRevokeAllForThreadsRequest = {
  threads: ReadonlyArray<{
    backend: MessagingBindingRecord["backend"];
    threadId: MessagingBindingRecord["threadId"];
  }>;
  origin: BindingRevokeOrigin;
  federationTarget?: FederationTarget;
};

export type BindingRevokeResult = {
  /** True if the binding existed and was either retired by a
   * controller or removed via the runtime fallback. */
  revoked: boolean;
  /** True if a controller's adapter scoped the binding's channel and
   * delivered the platform-side retirement + confirmation. False
   * means the binding was removed from the store but no platform
   * notification was sent (e.g., messaging is currently disabled). */
  notifiedPlatform: boolean;
};

export type BindingRevokeAllForThreadResult = {
  /** Number of bindings revoked in total. */
  revokedCount: number;
  /** Number that were retired through a controller's platform
   * notification flow. The remainder were store-only fallbacks. */
  notifiedCount: number;
};

/**
 * Request payload for `requestCredentialValidation`. The runtime
 * routes by `channel` and forwards `credential` to the matching
 * provider package's `validateCredentials` function.
 *
 * The runtime is channel-neutral: it does not parse the credential,
 * does not branch on platform, and does not know which library each
 * provider uses. Adding a new platform means adding a new
 * dynamic-import case to `dispatchCredentialValidation` below — no
 * other changes to the runtime.
 */
export type CredentialValidationRequest =
  | { channel: "telegram"; credential: { botToken: string } }
  | { channel: "discord"; credential: { botToken: string } }
  | {
      channel: "mattermost";
      credential: { botToken: string; serverUrl: string };
    }
  | { channel: "slack"; credential: { botToken: string; appToken?: string } }
  | {
      channel: "feishu";
      credential: { appId: string; appSecret: string; tenantUrl: string };
    }
  | { channel: "line"; credential: { channelAccessToken: string } };

export class DesktopMessagingRuntime implements MessagingAgentToolService {
  private readonly originalAttachmentStore: MessagingOriginalAttachmentStore;
  private adapters: DesktopMessagingAdapter[] = [];
  private automationsChangedUnsubscribe?: () => void;
  private previewScopesChangedUnsubscribe?: () => void;
  private controllers: MessagingController[] = [];
  private readonly namedConnections = new Map<string, DesktopMessagingRuntime>();
  /** The revoke in progress for each binding id; see `revokeBinding`. */
  private readonly bindingRevokes = new Map<string, Promise<BindingRevokeResult>>();
  private readonly desiredConnections = new Map<string, string>();
  private connectionConfigRevision = 0;
  private latestConfigApplyRevision = 0;
  private pendingAllowStart = false;
  private currentConnectionConfig?: DesktopMessagingConfig;
  private appUpdateControls?: MessagingAppUpdateControls;
  private readonly runningAdapters = new Map<
    MessagingChannelKind,
    RunningMessagingAdapter
  >();
  private unsubscribeBackendEvents?: () => void;
  private started = false;
  /**
   * Per-platform health snapshot. Keyed by `MessagingChannelKind`. Updated
   * by `setPlatformHealth` and read by `getPlatformStatuses` for the
   * renderer's initial paint. Survives `stop()` so a paused state shows
   * `suspended` in the UI rather than disappearing.
   */
  private readonly platformStatuses = new Map<
    MessagingChannelKind,
    MessagingPlatformStatus
  >();
  private readonly platformCredentialMetadata = new Map<
    MessagingChannelKind,
    MessagingCredentialMetadata & { observedAt: number }
  >();
  private readonly platformDegradationReasons = new Map<
    MessagingChannelKind,
    Map<string, MessagingDegradationReason>
  >();
  private readonly platformDegradationTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly deliveryBudgetDiagnosticLastLoggedAt = new Map<string, number>();
  private readonly adapterValidationActivityNextAttemptAt = new Map<string, number>();
  // Rate-limit state outlives the adapter. A config change or a messaging
  // stop/start replaces the adapter and its controller, but the provider is
  // still limiting the bot, so the cool-off, slow mode and provider blocks
  // must hold for the replacement. Memory only: Retry-After windows are
  // short, and persisting them would add a commit per 429.
  private readonly deliveryBudgets = new Map<MessagingChannelKind, MessagingDeliveryBudget>();
  private readonly deliveryLanes = new Map<MessagingChannelKind, MessagingDeliveryLane>();
  // An adapter whose start the runtime gave up on (deadline, cancellation)
  // keeps starting, and may still connect. Until its start has settled and it
  // has been stopped again, no other adapter for the platform may start: many
  // providers allow one connection per bot, and two make them drop each
  // other in a loop. Settles when every such adapter is down.
  private readonly adapterTeardowns = new Map<MessagingChannelKind, Promise<void>>();
  private readonly startsAwaitingTeardown = new Set<MessagingChannelKind>();
  // The adapter that has started and not begun stopping, per platform: the
  // one a replaced controller may hand its work to. Set before the new
  // controller rehydrates monitors, so that work never waits on it.
  private readonly liveAdapters = new Map<MessagingChannelKind, DesktopMessagingAdapter>();
  // Platforms waiting to start again after the network or the provider was
  // unavailable. Every settings change, stop and quit clears it.
  private readonly startRetries = new AdapterStartRetries(
    (channel, retry) => this.retryStart(channel, retry),
  );
  // What the last applied settings asked for. A later start of one platform
  // uses this rather than loading settings again, which would lose a
  // session-only override.
  private appliedConfig?: DesktopMessagingConfig;
  // Settings waiting on the lifecycle queue. They start every platform
  // themselves, so a start of the runtime's own steps aside for them.
  private queuedConfigApplies = 0;
  private readonly liveAdapterWaiters = new Map<MessagingChannelKind, Set<() => void>>();
  private readonly rateLimitCarryovers = new Map<
    MessagingChannelKind,
    MessagingRateLimitCarryover
  >();
  private readonly rejectedRouteAgentNameCache = new Map<
    string,
    { expiresAt: number; value: Promise<string | undefined> }
  >();
  private readonly platformStatusListeners = new Set<
    (event: MessagingPlatformStatusEvent) => void
  >();
  private readonly pendingAdapterStarts = new Map<
    MessagingChannelKind,
    PendingAdapterStart
  >();
  private readonly pendingAdapterStartCancellationReasons = new Map<
    MessagingChannelKind,
    string
  >();
  private pendingAdapterStopReason?: string;
  private lifecycleQueue: Promise<void> = Promise.resolve();
  // Replaced as one object on the serialized config lifecycle. Controllers
  // only read this owned copy; a missing or failed lifecycle read installs the
  // deny/deny snapshot instead of preserving a previously allowed policy.
  private fullAccessPolicySnapshot: FullAccessPolicySnapshot = {
    controls: snapshotFullAccessControls(undefined),
    revision: 0,
  };
  private messagingAdmissionPolicySnapshot =
    snapshotMessagingAdmissionPolicy({});
  /**
   * Listeners notified whenever any controller mutates a binding
   * (create / refresh metadata / sync title / detach / revoke). The
   * payload is intentionally empty — listeners refetch the navigation
   * snapshot rather than diffing per-binding changes themselves.
   */
  private readonly bindingsChangedListeners = new Set<() => void>();
  /** Channels that already replayed interrupted automation runs. */
  private readonly interruptedRunReplayedChannels = new Set<MessagingChannelKind>();
  /** Remote peer instance IDs that currently have at least one active binding on this runtime. */
  private remoteBindingInstanceIds = new Set<string>();
  private readonly pairingChangedListeners = new Set<
    (event: MessagingPairingChangedEvent) => void
  >();

  constructor(
    private readonly options: {
      adapterFactory: DesktopMessagingAdapterFactory;
      backendBridge: MessagingBackendBridge & {
        onEvent?: (listener: (event: AgentEvent) => void | Promise<void>) => () => void;
        setRemoteEventSubscriptions?: (
          subscriptions: readonly FederationEventSubscription[],
        ) => void;
      };
      config: DesktopMessagingConfig | DesktopMessagingConfigLoader;
      readDevelopmentWorkingUpdatesDefault?: () => MessagingToolUpdateMode;
      workflowInboundHandler?: MessagingControllerOptions["workflowInboundHandler"];
      automationInboundHandler?: MessagingAutomationInboundHandler;
      automationInboundMatches?: MessagingAutomationInboundMatcher;
      /**
       * Interrupted-run updates the automation service published this boot.
       * They are published before channels connect, so each channel replays
       * them once when it first starts.
       */
      interruptedAutomationRunUpdates?: () => readonly AgentEvent[];
      /** Raises a reminder card when a final reply's delivery is in doubt. */
      raiseDeliveryCheck?: MessagingControllerOptions["raiseDeliveryCheck"];
      adapterStartTimeoutMs?: number;
      readSavedTelegramConnectionIds?: () => Promise<readonly string[]>;
      connection?: {
        id: string;
        accountId: string;
        isRegistered: () => boolean;
        storage: ReturnType<typeof openMessagingConnectionStorage>;
        syncFederationEventSubscriptions: () => Promise<void>;
      };
    },
  ) {
    this.originalAttachmentStore = new MessagingOriginalAttachmentStore(resolveActiveProfilePath(options.connection
      ? `state/messaging-connections/${options.connection.id}-attachments`
      : "state/messaging-original-attachments"));
    if (options.connection) return;
    setFederationMessagingDestinationHandler(async (operation, callerInstanceId, contained, consumeOriginal) => {
      const tool = operation?.kind === "authorize" ? operation.check?.tool : operation?.kind === "request" ? operation.request?.operation : undefined;
      if (contained && !(CONTAINED_OUTPOST_MESSAGING_OPERATIONS as readonly string[]).includes(tool ?? "")) {
        return { allowed: false, permission: "federation.remote_control" };
      }
      if (operation?.kind === "discover") {
        const context = { ...operation.context, requestingInstanceId: callerInstanceId, containedPeer: contained };
        if (contained || !context.causalMessagingSource
          || context.causalMessagingSource.instanceId !== getMessagingOwner().localFederationInstanceId()
          || !Array.isArray(operation.tools) || operation.tools.length > 512) return { allowed: false };
        const tools = operation.tools.filter(entry => typeof entry?.tool === "string" && entry.tool.length <= 96
          && typeof entry.category === "string" && entry.category.length <= 64
          && (entry.tool !== "send_messaging_file" || getMessagingOwner().receiverPermissions().filePush));
        return { allowed: false, visibleTools: await this.discoverTools(context, tools) };
      }
      if (operation?.kind === "authorize") {
        const context = { ...operation.context, requestingInstanceId: callerInstanceId, containedPeer: contained };
        if (!context.causalMessagingSource || context.causalMessagingSource.instanceId !== getMessagingOwner().localFederationInstanceId()
          || operation.check.threadId !== context.threadId || operation.check.backend !== context.backend
          || (operation.check.tool === "send_messaging_file" && !getMessagingOwner().receiverPermissions().filePush)) {
          return { allowed: false, permission: "federation.remote_control" };
        }
        return await this.authorizeRetainedTool(context, operation.check);
      }
      if (operation?.kind !== "request" || !operation.request?.context?.causalMessagingSource
        || !["get_current_location", "get_current_messaging_surface", "send_private_response", "rename_current_messaging_conversation", "attach_thread_here", "list_messaging_surfaces", "attach_thread_to_surface", "send_messaging_file", "list_messaging_attachments", "export_messaging_attachment", "inspect_messaging_pdfs", "search_messaging_pdf_text", "render_messaging_pdf_pages"].includes(operation.request.operation)
        || operation.request.context.causalMessagingSource.instanceId !== getMessagingOwner().localFederationInstanceId()) {
        return { ok: false, error: { code: "forbidden", message: "The destination must be resolved by its original messaging owner." } };
      }
      const request = { ...operation.request, context: { ...operation.request.context, requestingInstanceId: callerInstanceId, containedPeer: contained } };
      const permission = await this.authorizeRetainedTool(request.context, {
        ...request.context, category: "messaging_context", tool: request.operation, arguments: request.args,
      });
      if (!permission.allowed) return { ok: false, error: { code: "forbidden", message: "The original actor no longer authorizes this federated messaging operation." } };
      if (request.operation === "send_messaging_file") {
        const invalid = validateMessagingFileMetadata(request.args);
        if (invalid) return { ok: false, error: { code: invalid.code, message: invalid.message } };
        if (!operation.file) return { ok: false, error: { code: "forbidden", message: "A received file receipt is required; remote filesystem paths cannot be read on the messaging owner." } };
        let bytes: Uint8Array;
        try { bytes = await getMessagingOwner().consumeMessagingFile(callerInstanceId, operation.file); }
        catch { return { ok: false, error: { code: "forbidden", message: "No valid file receipt belongs to this source, or incoming files are disabled." } }; }
        return await this.handlePwrAgentMessagingRequest({ ...request, args: { ...request.args, path: "" } }, bytes);
      }
      if (operation.file) return { ok: false, error: { code: "invalid_arguments", message: "File receipts apply only to send_messaging_file." } };
      return await this.handlePwrAgentMessagingRequest(request, undefined, consumeOriginal);
    });
  }

  async start(): Promise<void> {
    const revision = ++this.connectionConfigRevision;
    this.pendingAllowStart = true;
    this.pendingAdapterStopReason = undefined;
    this.pendingAdapterStartCancellationReasons.clear();
    await this.enqueueLifecycle(async () => {
      const config = await this.loadConfigForLifecycle({
        logStartupEligibility: true,
      });
      this.pendingAllowStart = false;
      if (revision === this.connectionConfigRevision) this.updateDesiredConnections(config);
      await this.applyConfigWithFailureStatus(config);
    });
  }

  async stop(
    options: { preserveStartupFailures?: boolean } = {},
  ): Promise<void> {
    const reason = "Messaging was stopped while adapter startup was still pending.";
    this.pendingAdapterStopReason = reason;
    this.cancelPendingAdapterStarts(reason);
    this.startRetries.cancelAll();
    this.connectionConfigRevision++;
    this.pendingAllowStart = false;
    this.desiredConnections.clear();
    for (const runtime of this.namedConnections.values()) {
      runtime.cancelPendingAdapterStarts(reason);
      runtime.startRetries.cancelAll();
    }
    await this.enqueueLifecycle(async () => {
      await this.stopNow(options);
    });
  }

  async handlePwrAgentMessagingRequest(
    request: PwrAgentMessagingRequest,
    receivedFile?: Uint8Array,
    consumeOriginal?: OriginalAttachmentConsumer,
  ): Promise<PwrAgentMessagingResponse> {
    const sourceOwner = request.context.causalMessagingSource?.instanceId;
    if ((request.operation === "list_messaging_attachments" || request.operation === "export_messaging_attachment")
      && sourceOwner && sourceOwner !== getMessagingOwner().localFederationInstanceId()) {
      return await getMessagingOwner().requestMessagingAttachments(sourceOwner, request);
    }
    if (["list_messaging_surfaces", "attach_thread_to_surface"].includes(request.operation)
      && sourceOwner && sourceOwner !== getMessagingOwner().localFederationInstanceId()) {
      try {
        const result = await getMessagingOwner().requestMessagingDestination(sourceOwner, { kind: "request", request });
        return "ok" in result ? result : { ok: false, error: { code: "internal_error", message: "Unexpected messaging owner response." } };
      } catch {
        return { ok: false, error: { code: "peer_unavailable", message: "The original messaging owner is unavailable or requires a retained-destination upgrade." } };
      }
    }
    let firstNotFound: PwrAgentMessagingResponse | undefined;
    for (const controller of this.controllersForTurn(request.context)) {
      const response = await controller.handlePwrAgentMessagingRequest(request, receivedFile, consumeOriginal);
      if (response.ok) {
        return response;
      }
      if (response.error.code === "not_found") {
        firstNotFound ??= response;
        continue;
      }
      return response;
    }
    return firstNotFound ?? {
      ok: false,
      error: {
        code: "not_found",
        message: "No running messaging adapter has this Agent turn location.",
      },
    };
  }

  async discoverTools(context: PwrAgentMessagingContext, tools: DiscoveryTool[]): Promise<string[]> {
    if (!tools.length || tools.length > 512 || context.causalMessagingAmbiguous) return [];
    const source = context.causalMessagingSource;
    if (source?.instanceId && source.instanceId !== getMessagingOwner().localFederationInstanceId()) {
      try {
        const reply = await getMessagingOwner().requestMessagingDestination(source.instanceId, {
          kind: "discover", context, tools,
        });
        if ("allowed" in reply && !reply.allowed && Array.isArray(reply.visibleTools)
          && reply.visibleTools.length <= tools.length) return reply.visibleTools;
      } catch {
        // Older or unavailable owners cannot establish visibility.
      }
      return [];
    }
    const localSettings = source?.instanceId && !context.requestingInstanceId
      && source.instanceId === getMessagingOwner().knownLocalInstanceId();
    const candidates = tools.filter(t => localSettings
      || permissionForDynamicTool(t.category, t.tool) !== "tools.messaging_profile_settings");
    for (const controller of source ? this.controllersForTurn(context) : this.allControllers()) {
      const names = await controller.discoverTools(context, candidates);
      if (names) return names;
    }
    return source ? [] : candidates.map(t => t.tool);
  }

  async authorizeRetainedTool(
    context: PwrAgentMessagingContext,
    check: DynamicToolPermissionCheck,
  ): Promise<DynamicToolPermissionResult> {
    if (context.causalMessagingAmbiguous) return { allowed: false, denialReason: "ambiguous_messaging_source" };
    const sourceOwner = context.causalMessagingSource?.instanceId;
    if (permissionForDynamicTool(check.category, check.tool) === "tools.messaging_profile_settings"
      && (context.requestingInstanceId || !sourceOwner
        || sourceOwner !== getMessagingOwner().knownLocalInstanceId())) {
      return { allowed: false, permission: "tools.messaging_profile_settings" };
    }
    if (sourceOwner && sourceOwner !== getMessagingOwner().localFederationInstanceId()) {
      try {
        const result = await getMessagingOwner().requestMessagingDestination(sourceOwner, { kind: "authorize", context, check });
        if (check.category === "federation_placement" && "allowed" in result
          && result.allowed && result.federationPlacementAuthorized !== true) {
          return { allowed: false, permission: "placement authorization from the original messaging owner" };
        }
        return "allowed" in result ? result : { allowed: false, permission: "federation.remote_control" };
      } catch {
        return { allowed: false, permission: "federation.remote_control" };
      }
    }
    for (const controller of this.controllersForTurn(context)) {
      const result = await controller.authorizeRetainedTool(context, check);
      if (result.owns) return check.category === "federation_placement" && result.allowed
        ? { ...result, federationPlacementAuthorized: true }
        : result;
    }
    // Messaging attribution survives controller shutdown/restart. Missing
    // owners and unsupported providers never become desktop authority.
    return { allowed: false, denialReason: "unverified_messaging_source" };
  }

  checkDynamicToolPermission(
    check: DynamicToolPermissionCheck,
  ): DynamicToolPermissionResult {
    for (const controller of this.allControllers()) {
      const result = controller.checkDynamicToolPermission(check);
      if (result.owns) {
        return result.permission !== undefined
          ? { allowed: result.allowed, permission: result.permission }
          : { allowed: result.allowed };
      }
    }
    // No messaging controller started this turn → desktop-operator turn →
    // unrestricted (RBAC only governs messaging-originated agents). Note:
    // origins are controller-memory only, so a controller torn down mid-turn
    // makes its still-running turn land here too — see the "Known window"
    // note on MessagingController.checkDynamicToolPermission.
    return { allowed: true };
  }

  private async stopNow(
    options: { preserveStartupFailures?: boolean } = {},
  ): Promise<void> {
    this.startRetries.cancelAll();
    this.appliedConfig = undefined;
    if (this.namedConnections.size > 0) {
      await Promise.all([...this.namedConnections.values()].map((runtime) => runtime.stop()));
      this.namedConnections.clear();
      this.broadcastBindingsChanged();
      // Old asynchronous controller work keeps its own references until it
      // settles. Release the registry's handles without closing under it.
    }
    this.automationsChangedUnsubscribe?.();
    this.automationsChangedUnsubscribe = undefined;
    this.previewScopesChangedUnsubscribe?.();
    this.previewScopesChangedUnsubscribe = undefined;
    if (!this.started) {
      if (!options.preserveStartupFailures) {
        this.suspendPlatforms();
      }
      return;
    }
    this.started = false;

    this.unsubscribeBackendEvents?.();
    this.unsubscribeBackendEvents = undefined;
    if (!this.options.connection) this.options.backendBridge.setRemoteEventSubscriptions?.([]);
    const stoppedChannels = [...this.runningAdapters.keys()];
    await Promise.all(
      [...this.runningAdapters.values()].map(async (running) =>
        this.stopRunningAdapter(running)
      ),
    );
    this.runningAdapters.clear();
    this.adapters = [];
    this.controllers = [];
    this.rejectedRouteAgentNameCache.clear();
    // Mark each previously-running platform as suspended (not removed),
    // so the renderer keeps the icon visible with a gray dot — the user
    // knows it's configured but currently off.
    for (const channel of stoppedChannels) {
      const previous = this.platformStatuses.get(channel);
      const preserveStartupFailure =
        options.preserveStartupFailures && previous?.startupFailure === true;
      this.setPlatformHealth(channel, "suspended", {
        reason: preserveStartupFailure ? previous.reason : undefined,
        startupFailure: preserveStartupFailure || undefined,
      });
    }
    if (!options.preserveStartupFailures) {
      this.suspendPlatforms();
    }
  }

  async applyConfig(
    config: DesktopMessagingConfig,
    options: { allowStart?: boolean } = {},
  ): Promise<void> {
    this.connectionConfigRevision++;
    this.updateDesiredConnections(config);
    this.updatePendingAdapterStartIntent(config);
    this.cancelBackgroundAdapterStarts();
    this.queuedConfigApplies += 1;
    await this.enqueueLifecycle(async () => {
      this.queuedConfigApplies -= 1;
      await this.applyConfigWithFailureStatus(config, options);
    });
  }

  private async applyConfigWithFailureStatus(
    config: DesktopMessagingConfig,
    options: { allowStart?: boolean } = {},
  ): Promise<void> {
    if (this.options.connection) this.currentConnectionConfig = config;
    this.applyFullAccessPolicySnapshot(config);
    this.applyMessagingAdmissionPolicySnapshot(config);
    try {
      await this.applyConfigNow(config, options);
      await this.applyNamedConnections(config, options);
      this.suspendPlatforms(config);
    } catch (error) {
      // Config application can reject after adapters have already reported
      // enabled (for example, a post-start federation subscription sync).
      // Mark every configured platform before cleanup so the failure remains
      // visible even when stopNow subsequently suspends running adapters.
      const reason = error instanceof Error ? error.message : String(error);
      for (const platform of configuredMessagingProviderIds(config)) {
        this.setPlatformHealth(platform, "errored", {
          reason,
          startupFailure: true,
        });
      }
      throw error;
    }
  }

  /**
   * Report platforms as off: all of them, or those `config` leaves switched
   * off. A failed start leaves no running adapter behind, so stopping adapters
   * alone would keep its last error on a platform the operator has turned off.
   */
  private suspendPlatforms(config?: DesktopMessagingConfig): void {
    const configured = config && new Set<MessagingChannelKind>(
      configuredMessagingProviderIds(config),
    );
    for (const [platform, status] of this.platformStatuses) {
      if (configured?.has(platform)) continue;
      // Settings say nothing about a channel only the adapter factory knows.
      // Its own start and stop report its health.
      if (configured && !status.startupFailure
        && !CONFIGURABLE_MESSAGING_CHANNELS.some((channel) => channel === platform)) {
        continue;
      }
      if (status.health === "suspended" && !status.startupFailure) continue;
      this.setPlatformHealth(platform, "suspended");
    }
  }

  private async applyConfigNow(
    config: DesktopMessagingConfig,
    options: { allowStart?: boolean } = {},
  ): Promise<void> {
    if (config.enabled === false) {
      await this.stopNow();
      return;
    }

    if (!this.started) {
      if (options.allowStart === false) {
        return;
      }
      this.started = true;
      this.subscribeBackendEvents();
    }
    // Every configured platform that is not running starts below.
    this.startRetries.cancelAll();
    this.appliedConfig = config;

    const store = this.bindingStore();
    const configuredAdapters = await this.options.adapterFactory({
      config,
      store,
    });
    const nextAdapters = new Map<MessagingChannelKind, DesktopMessagingAdapter>();
    for (const adapter of configuredAdapters) {
      nextAdapters.set(adapter.channel, adapter);
    }

    const stoppedChannels: MessagingChannelKind[] = [];
    const hotUpdatedChannels: MessagingChannelKind[] = [];
    for (const [channel, running] of [...this.runningAdapters.entries()]) {
      const next = nextAdapters.get(channel);
      if (!next) {
        await this.stopRunningAdapter(running);
        this.runningAdapters.delete(channel);
        stoppedChannels.push(channel);
        continue;
      }

      if (!isDesktopMessagingConfigChannel(channel)) {
        const nextFingerprint = messagingAdapterConfigFingerprint(config, channel);
        if (running.fingerprint !== nextFingerprint) {
          await this.stopRunningAdapter(running);
          this.runningAdapters.delete(channel);
          stoppedChannels.push(channel);
        }
        continue;
      }

      const configUpdate = classifyDesktopMessagingChannelConfigUpdate(
        running.config,
        config,
        channel,
      );
      if (configUpdate.action === "unchanged") {
        continue;
      }

      const nextFingerprint = messagingAdapterConfigFingerprint(config, channel);
      if (
        configUpdate.action === "hot"
        && await this.hotApplyRunningAdapter(running, configUpdate, {
          config,
          fingerprint: nextFingerprint,
        })
      ) {
        hotUpdatedChannels.push(channel);
        continue;
      }

      if (configUpdate.action === "hot") {
        messagingLog.info(`${channel}: hot config update unsupported — restarting adapter`, {
          channel,
          changedFields: configUpdate.changedFields,
        });
      }

      if (running.fingerprint !== nextFingerprint) {
        await this.stopRunningAdapter(running);
        this.runningAdapters.delete(channel);
        stoppedChannels.push(channel);
      }
    }
    this.syncRunningAdapterLists();

    const startResults = await Promise.all(
      [...nextAdapters.entries()].map(async ([channel, adapter]) => {
        if (this.runningAdapters.has(channel)) {
          return { channel, unchanged: true };
        }

        const outcome = await this.startRunningAdapter({
          adapter,
          config,
          store,
        });
        return { channel, outcome, unchanged: false };
      }),
    );
    const startedChannels = startResults
      .filter((result) => !result.unchanged && result.outcome === "started")
      .map((result) => result.channel);
    const failedChannels = startResults
      .filter((result) => !result.unchanged && result.outcome === "failed")
      .map((result) => result.channel);
    const cancelledChannels = startResults
      .filter((result) => !result.unchanged && result.outcome === "cancelled")
      .map((result) => result.channel);

    this.syncRunningAdapterLists();

    const failedChannelSet = new Set<MessagingChannelKind>(failedChannels);
    for (const channel of stoppedChannels) {
      if (!this.runningAdapters.has(channel) && !failedChannelSet.has(channel)) {
        this.setPlatformHealth(channel, "suspended");
      }
    }

    if (
      startedChannels.length > 0
      || stoppedChannels.length > 0
      || failedChannels.length > 0
      || cancelledChannels.length > 0
      || hotUpdatedChannels.length > 0
    ) {
      messagingLog.info("messaging runtime config applied", {
        cancelled: cancelledChannels.length > 0 ? cancelledChannels : undefined,
        hotUpdated: hotUpdatedChannels.length > 0 ? hotUpdatedChannels : undefined,
        started: startedChannels.length > 0 ? startedChannels : undefined,
        stopped: stoppedChannels.length > 0 ? stoppedChannels : undefined,
        failed: failedChannels.length > 0 ? failedChannels : undefined,
      });
    } else if (this.runningAdapters.size === 0 && !config.telegramConnections?.length) {
      messagingLog.info(
        "messaging runtime started with no adapters — no platforms configured",
      );
    }
    await this.syncFederationEventSubscriptions();
  }

  private bindingStore(): MessagingStoreLike {
    return this.options.connection?.storage.bindings ?? getDesktopMessagingStore();
  }

  private pairingStore() {
    return this.options.connection?.storage.pairing ?? getDesktopMessagingPairingStore();
  }

  private allControllers(): MessagingController[] {
    return [
      ...this.controllers,
      ...[...this.namedConnections.values()].flatMap((runtime) =>
        runtime.options.connection?.isRegistered() ? runtime.controllers : []),
    ];
  }

  private controllersForTurn(context: PwrAgentMessagingContext): MessagingController[] {
    const source = context.causalMessagingSource;
    if (source?.connectionId === undefined) return this.controllers;
    const id = source.connectionId;
    const runtime = this.namedConnections.get(id);
    return runtime?.options.connection?.isRegistered() && runtime.options.connection.storage.requests.get(source)
      ? runtime.controllers : [];
  }

  private updateDesiredConnections(config: DesktopMessagingConfig): void {
    this.desiredConnections.clear();
    if (config.enabled === false) return;
    for (const connection of config.telegramConnections ?? []) {
      this.desiredConnections.set(connection.configuredConnectionId, connection.expectedBotAccountId);
    }
  }

  private async applyNamedConnections(
    config: DesktopMessagingConfig,
    options: { allowStart?: boolean },
  ): Promise<void> {
    if (this.namedConnections.size === 0 && !config.telegramConnections?.length) return;
    let bindingsChanged = false;
    for (const [id, runtime] of this.namedConnections) {
      if (runtime.options.connection?.isRegistered()) continue;
      this.namedConnections.delete(id);
      await runtime.stop();
      bindingsChanged = true;
    }
    if (!this.started || config.enabled === false) return;
    const {
      telegramConnections, telegram: _telegram, discord: _discord, slack: _slack,
      mattermost: _mattermost, feishu: _feishu, line: _line, ...common
    } = config;
    for (const telegram of telegramConnections ?? []) {
      const { configuredConnectionId: id, expectedBotAccountId: accountId } = telegram;
      const isRegistered = () => this.desiredConnections.get(id) === accountId;
      if (!isRegistered()) continue;
      let runtime = this.namedConnections.get(id);
      if (options.allowStart === false && !runtime) continue;
      const storage = runtime?.options.connection?.storage ?? openMessagingConnectionStorage(id);
      const grants = storage.pairing.readTelegramGrants(accountId);
      const scopedConfig = {
        ...common,
        telegram: {
          ...telegram,
          authorizedActorIds: [...(telegram.authorizedActorIds ?? []), ...grants.users],
          authorizedSupergroupIds: [...(telegram.authorizedSupergroupIds ?? []), ...grants.supergroups],
        },
        fullAccessControls: undefined,
      };
      if (!runtime) {
        // The connection's config loader runs only from its lifecycle, after construction.
        const connection = new DesktopMessagingRuntime({
          ...this.options,
          config: () => connection.currentConnectionConfig ?? scopedConfig,
          connection: { id, accountId, isRegistered, storage, syncFederationEventSubscriptions: () => this.syncFederationEventSubscriptions() },
        });
        runtime = connection;
        runtime.onBindingsChanged(() => this.broadcastBindingsChanged());
        runtime.onPlatformStatus((event) => {
          if (event.kind === "health-changed") {
            this.broadcastPlatformStatus({
              kind: "connection-health-changed", platform: "telegram", connectionId: id, at: event.at,
            });
          }
        });
        runtime.onPairingChanged((event) => {
          for (const listener of this.pairingChangedListeners) listener(event);
        });
        this.namedConnections.set(id, runtime);
        bindingsChanged = true;
      }
      await runtime.applyConfig(scopedConfig, options);
    }
    if (bindingsChanged) this.broadcastBindingsChanged();
    await this.syncFederationEventSubscriptions();
  }

  async applyLatestConfig(
    options: { allowStart?: boolean } = {},
  ): Promise<void> {
    const revision = ++this.connectionConfigRevision;
    const applyRevision = ++this.latestConfigApplyRevision;
    if (options.allowStart !== false) this.pendingAllowStart = true;
    await this.enqueueLifecycle(async () => {
      if (applyRevision !== this.latestConfigApplyRevision) return;
      const config = await this.loadConfigForLifecycle();
      if (applyRevision !== this.latestConfigApplyRevision) return;
      const allowStart = options.allowStart !== false || this.pendingAllowStart;
      this.pendingAllowStart = false;
      if (revision === this.connectionConfigRevision) this.updateDesiredConnections(config);
      await this.applyConfigWithFailureStatus(config, { ...options, allowStart });
    });
  }

  isEnabled(): boolean {
    return this.started;
  }

  failClosedFullAccessPolicy(): void {
    this.invalidateFullAccessPolicySnapshot();
  }

  /**
   * Subscribe to platform status transitions. Returns an unsubscribe.
   * Listeners receive every `health-changed` and `activity` event;
   * synchronous, off the runtime's event loop. The renderer uses this
   * to keep its `MessagingPlatformStatus[]` cache in sync without
   * polling.
   */
  onPlatformStatus(
    listener: (event: MessagingPlatformStatusEvent) => void,
  ): () => void {
    this.platformStatusListeners.add(listener);
    return () => {
      this.platformStatusListeners.delete(listener);
    };
  }

  /**
   * Snapshot of the current per-platform health. Used by the IPC
   * handler that backs the renderer's initial paint — the renderer
   * subscribes to the event stream right after to stay current.
   */
  getPlatformStatuses(): MessagingPlatformStatus[] {
    for (const platform of this.platformStatuses.keys()) {
      this.clearExpiredDegradationReasons(platform);
    }
    return [...this.platformStatuses.values()];
  }

  getPlatformCredentialMetadata(
    platform: MessagingChannelKind,
  ): (MessagingCredentialMetadata & { observedAt: number }) | undefined {
    const status = this.platformStatuses.get(platform);
    if (
      !this.runningAdapters.has(platform)
      || (status?.health !== "enabled" && status?.health !== "degraded")
    ) {
      return undefined;
    }
    return this.platformCredentialMetadata.get(platform);
  }

  /**
   * Whether a provider's adapter can read recent conversation history (Slack
   * today). Callers use this to tell "no history support" apart from "the
   * conversation is simply empty", which fetchRecentPreviewMessages cannot.
   */
  supportsPreviewHistory(
    provider: MessagingChannelKind,
    scope?: { connectionId?: string; parentId?: string; recipientUserId?: string },
  ): boolean {
    // History currently reads top-level conversation IDs, not contact IDs or thread roots.
    if (scope?.connectionId !== undefined || scope?.recipientUserId || scope?.parentId) return false;
    const adapter = this.adapters.find((entry) => entry.channel === provider);
    return Boolean(adapter?.fetchRecentMessages);
  }

  /**
   * Fetch recent messages for the Automations editor live preview. Delegates
   * to the provider adapter's optional history fetch (Slack today), maps to the
   * compact preview shape, and filters to the requested conversation scope.
   * Returns `[]` when the provider has no history support or the call fails.
   */
  async fetchRecentPreviewMessages(params: {
    provider: MessagingChannelKind;
    conversationId: string;
    parentId?: string;
    limit?: number;
  }): Promise<InboundPreviewMessage[]> {
    const adapter = this.adapters.find(
      (entry) => entry.channel === params.provider,
    );
    const fetch = adapter?.fetchRecentMessages?.bind(adapter);
    if (!adapter || !fetch) return [];
    let events: MessagingInboundEvent[];
    try {
      events = await fetch({
        conversationId: params.conversationId,
        ...(params.limit ? { limit: params.limit } : {}),
      });
    } catch {
      return [];
    }
    const messages: InboundPreviewMessage[] = [];
    for (const event of events) {
      const message = inboundEventToPreviewMessage(event);
      if (!message) continue;
      if (matchesAutomationConversation(
        { ...params, channel: params.provider },
        { ...message, channel: message.provider },
        message.actor.platformUserId,
      )) {
        messages.push({ ...message, origin: "history" });
      }
    }
    // Breadcrumb for "why is the preview showing X": records exactly which
    // conversation the provider was asked for and how much survived the
    // conversation-scope check, so a suspected cross-channel leak can be
    // ruled in or out from the profile log.
    messagingLog.debug("preview history backfill", {
      provider: params.provider,
      conversationId: params.conversationId,
      fetched: events.length,
      forwarded: messages.length,
    });
    return messages;
  }

  /**
   * Conversations an enabled inbound automation watches on this platform.
   * These become the adapter's observed set: all senders' messages there are
   * forwarded (flagged observedOnly) instead of dying at the per-user gate —
   * which is what lets a sender filter see bot alerts at all.
   */
  private collectAutomationObservedConversations(): Map<MessagingChannelKind, Set<string>> {
    const byPlatform = new Map<MessagingChannelKind, Set<string>>();
    try {
      for (const automation of getDesktopAutomationService().list({}).automations) {
        if (automation.status !== "enabled") continue;
        for (const trigger of automation.triggers) {
          if (trigger.kind !== "inbound_message"
            || trigger.conversation.connectionId !== this.options.connection?.id) continue;
          const platform = trigger.conversation.channel;
          const ids = byPlatform.get(platform) ?? new Set<string>();
          byPlatform.set(platform, ids);
          ids.add(trigger.conversation.conversationId);
          if (trigger.conversation.parentId) {
            ids.add(trigger.conversation.parentId);
          }
        }
      }
    } catch (error) {
      messagingLog.warn("failed to collect observed conversations", {
        error: error instanceof Error ? error.message : String(error),
      });
      return new Map();
    }
    return byPlatform;
  }

  /**
   * Re-push the observed-conversation sets to every running adapter: what
   * enabled automations watch, plus whatever an open editor preview is
   * watching, so the preview shows the senders the automation will see.
   * Runs on every automation change and every preview open or close, so the
   * automation list is read once per push, not once per adapter.
   */
  pushObservedConversations(): void {
    // Only when some adapter takes the set. Reading the list constructs the
    // automation service as a side effect, and the per-adapter optional call
    // this replaced never evaluated its argument for an adapter without the
    // method — so a runtime of such adapters never touched the service.
    if (!this.adapters.some((adapter) => adapter.updateObservedConversations)) return;
    const automationObserved = this.collectAutomationObservedConversations();
    for (const adapter of this.adapters) {
      try {
        adapter.updateObservedConversations?.([
          ...new Set([
            ...(automationObserved.get(adapter.channel) ?? []),
            ...activeInboundPreviewConversationIds(adapter.channel, this.options.connection?.id),
          ]),
        ]);
      } catch (error) {
        messagingLog.warn("failed to push observed conversations", {
          platform: adapter.channel,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Search a provider's directory for candidate senders.
   *
   * Returns an empty, `supported: false` result when the provider advertises
   * no directory capability. The capability is the gate — not the presence of
   * `searchDirectoryActors` — so an adapter that loses the scope at runtime can
   * turn the feature off in exactly one place and every caller follows.
   */
  async searchDirectoryActors(params: {
    provider: MessagingChannelKind;
    conversationId?: string;
    query: string;
    limit?: number;
  }): Promise<{
    actors: MessagingDirectoryActor[];
    label?: string;
    supported: boolean;
    truncated?: boolean;
  }> {
    const adapter = this.adapters.find((entry) => entry.channel === params.provider);
    const directory = adapter?.capabilityProfile.directory;
    const search = adapter?.searchDirectoryActors?.bind(adapter);
    if (!directory?.supportsActorSearch || !search) {
      return { actors: [], supported: false };
    }
    try {
      const result = await search({
        query: params.query,
        ...(params.conversationId ? { conversationId: params.conversationId } : {}),
        ...(params.limit ? { limit: params.limit } : {}),
      });
      return {
        actors: result.actors,
        supported: true,
        ...(directory.actorSearchLabel ? { label: directory.actorSearchLabel } : {}),
        ...(result.truncated ? { truncated: true } : {}),
      };
    } catch {
      // A directory outage must not break the picker — observed senders still
      // answer most searches.
      return { actors: [], supported: true };
    }
  }

  /**
   * Subscribe to bindings-changed events. Returns an unsubscribe.
   * Fires after any controller has mutated a binding (create, refresh
   * metadata, sync title, detach, revoke). Renderer-side IPC bridge
   * uses this to push a marker event so `useThreadNavigation`
   * refetches the navigation snapshot — that's where binding chips
   * live (issue #191).
   */
  onBindingsChanged(listener: () => void): () => void {
    this.bindingsChangedListeners.add(listener);
    return () => {
      this.bindingsChangedListeners.delete(listener);
    };
  }

  selectAppUpdateNoticeDelivery(binding: MessagingBindingRecord) {
    if (binding.channel.connectionId !== this.options.connection?.id) return undefined;
    const channel = binding.channel.channel;
    const running = this.runningAdapters.get(channel);
    if (!this.started || this.pendingAdapterStopReason || !running) return undefined;
    return (...args: Parameters<MessagingController["deliverAppUpdateNotice"]>) => {
      const [current, text, machine, guard, readyVersion] = args;
      return running.controller.deliverAppUpdateNotice(current, text, machine, {
        ...guard,
        isCancelled: () => guard.isCancelled() || !this.started
          || Boolean(this.pendingAdapterStopReason) || this.runningAdapters.get(channel) !== running
          || running.adapter.isAuthorizedNoticeDestination?.(current.channel) !== true,
      }, readyVersion);
    };
  }

  setAppUpdateControls(controls: MessagingAppUpdateControls | undefined): void {
    this.appUpdateControls = controls;
  }

  isAppUpdateConnectionCurrent(binding: MessagingBindingRecord, connectionId: string): boolean {
    return binding.channel.connectionId === this.options.connection?.id
      && this.runningAdapters.get(binding.channel.channel)?.adapter.retainedSourceConnectionId?.() === connectionId;
  }

  countUnsubmittedUpdateBlockingWork(): number {
    return this.allControllers().filter((controller) => controller.hasUnsubmittedUpdateBlockingWork()).length;
  }

  onPairingChanged(
    listener: (event: MessagingPairingChangedEvent) => void,
  ): () => void {
    this.pairingChangedListeners.add(listener);
    return () => {
      this.pairingChangedListeners.delete(listener);
    };
  }

  generatePairingToken(
    request: GenerateMessagingPairingTokenRequest,
    configuredTelegramAccountId?: string,
  ): GenerateMessagingPairingTokenResponse {
    if (request.connectionId !== undefined && !this.options.connection) {
      return this.requireNamedConnection(request.connectionId).generatePairingToken(request);
    }
    const connection = this.options.connection;
    if (connection && (request.platform !== "telegram" || request.instanceId !== undefined
      || !connection.isRegistered() || this.runningAdapters.get("telegram")?.adapter
        .readVerifiedBotAccountId?.() !== connection.accountId)) {
      throw new Error("Connect this Telegram bot before generating a pairing code.");
    }
    const now = Date.now();
    const ttlMs = clampPairingTtlMs(request.ttlMs);
    const defaultInstance = request.instanceId === undefined || request.instanceId === PAIRING_INSTANCE_ID;
    const adapter = this.runningAdapters.get(request.platform)?.adapter;
    const accountId = request.platform === "telegram" && defaultInstance
      ? connection?.accountId ?? configuredTelegramAccountId ?? adapter?.readDmPairingAccountId?.()
      : undefined;
    const address = request.scope === "user_dm" && accountId
      ? adapter?.readDmPairingAddress?.()
      : undefined;
    const instanceId = accountId
      ? `${PAIRING_ACCOUNT_PREFIX}${accountId}`
      : request.instanceId ?? PAIRING_INSTANCE_ID;
    const store = this.pairingStore();
    const outstanding = store.countOutstanding({
      platform: request.platform,
      instanceId,
      now,
    });
    if (outstanding >= MAX_OUTSTANDING_PAIRING_TOKENS) {
      throw new Error(
        `Too many active pairing tokens for ${request.platform}. Wait for one to expire or approve/reject a pending request.`,
      );
    }
    const token = generatePairingToken();
    const url = address && address.accountId === accountId ? address.linkForToken(token) : undefined;
    const dmLink = url ? {
      url,
      qrImage: `data:image/svg+xml,${encodeURIComponent(renderSVG(url, { border: 4 }))}`,
    } : undefined;
    const entry = store.create({
      token,
      platform: request.platform,
      instanceId,
      scope: request.scope,
      generatedAt: now,
      expiresAt: now + ttlMs,
    });
    this.recordPairingActivity(entry, "Generated pairing token");
    this.broadcastPairingChanged(entry);
    return {
      entry: this.scopePairingEntry(entry),
      token,
      expiresAt: entry.expiresAt,
      message: `${MESSAGING_PAIRING_COMMAND} ${token}`,
      ...(dmLink ? { dmLink } : {}),
    };
  }

  listPairingRequests(
    request: ListMessagingPairingRequestsRequest = {},
  ): ListMessagingPairingRequestsResponse {
    if (request.connectionId !== undefined && !this.options.connection) {
      return this.requireNamedConnection(request.connectionId).listPairingRequests(request);
    }
    return {
      entries: this.pairingStore().list({
        includeResolved: request.includeResolved,
        platform: request.platform,
        now: Date.now(),
      }).map((entry) => this.scopePairingEntry(entry)),
    };
  }

  private scopePairingEntry(entry: MessagingPairingEntry): MessagingPairingEntry {
    return this.options.connection ? { ...entry, connectionId: this.options.connection.id } : entry;
  }

  private requireNamedConnection(id: string): DesktopMessagingRuntime {
    const runtime = this.namedConnections.get(id);
    if (!runtime?.options.connection?.isRegistered()) throw new Error("This Telegram connection is unavailable.");
    return runtime;
  }

  getConnectionPairingStore(connectionId: string | undefined) {
    return connectionId === undefined
      ? this.pairingStore()
      : this.requireNamedConnection(connectionId).pairingStore();
  }

  /** Bindings and managed topics for one route; a named one only while it runs. */
  getConnectionBindingStore(connectionId: string | undefined): MessagingStoreLike {
    return connectionId === undefined
      ? this.bindingStore()
      : this.requireNamedConnection(connectionId).bindingStore();
  }

  getTelegramConnectionHealth(id: string): MessagingPlatformStatus | undefined {
    const runtime = this.namedConnections.get(id);
    return runtime?.options.connection?.isRegistered() ? runtime.platformStatuses.get("telegram") : undefined;
  }

  async deliverPairingOutcome(
    entry: MessagingPairingEntry,
    outcome: "approved" | "rejected" | "expired",
    options?: { text?: string },
  ): Promise<void> {
    if (entry.connectionId !== undefined && !this.options.connection) {
      const runtime = this.namedConnections.get(entry.connectionId);
      if (runtime?.options.connection?.isRegistered()) await runtime.deliverPairingOutcome(entry, outcome, options);
      return;
    }
    const running = this.runningAdapters.get(entry.platform);
    if (!running || !entry.observedActor || !entry.observedChat || this.getPairingAccountStatus(entry) !== "current") return;
    const text = options?.text
      ?? (outcome === "approved"
        ? "PwrAgent pairing approved."
        : outcome === "expired"
          ? "PwrAgent pairing expired."
          : "PwrAgent pairing rejected.");
    await running.adapter.deliver({
      id: `pairing:${outcome}:${entry.id}`,
      kind: "message",
      createdAt: Date.now(),
      parts: [{ type: "text", text }],
      audit: {
        actor: {
          platformUserId: entry.observedActor.id,
          displayName: entry.observedActor.displayName,
          phoneNumber: entry.observedActor.phoneNumber,
          username: entry.observedActor.username,
        },
        action: `pairing.${outcome}`,
        channel: {
          channel: entry.platform,
          ...(this.options.connection ? { connectionId: this.options.connection.id } : {}),
          conversation: {
            id: entry.observedChat.id,
            kind: entry.observedChat.kind,
            parentId: entry.observedChat.parentId,
            title: entry.observedChat.title,
            parentTitle: entry.observedChat.parentTitle,
          },
        },
        occurredAt: Date.now(),
      },
    });
  }

  getPairingAccountStatus(entry: MessagingPairingEntry): "current" | "different" | "unavailable" {
    if (entry.connectionId !== undefined && !this.options.connection) {
      const runtime = this.namedConnections.get(entry.connectionId);
      return runtime?.options.connection?.isRegistered() ? runtime.getPairingAccountStatus(entry) : "unavailable";
    }
    if (this.options.connection && (entry.connectionId !== this.options.connection.id
      || entry.platform !== "telegram" || !entry.instanceId.startsWith(PAIRING_ACCOUNT_PREFIX))) return "different";
    if (!entry.instanceId.startsWith(PAIRING_ACCOUNT_PREFIX)) return "current";
    const adapter = this.runningAdapters.get(entry.platform)?.adapter;
    const accountId = this.options.connection ? adapter?.readVerifiedBotAccountId?.() : adapter?.readDmPairingAccountId?.();
    if (accountId === undefined) return "unavailable";
    return entry.instanceId === `${PAIRING_ACCOUNT_PREFIX}${accountId}` ? "current" : "different";
  }

  /**
   * Public emitter so non-controller code (the unbind IPC handler in
   * `messaging-status.ts`, future bind paths) can fan out the same
   * event without reaching into the listener set directly.
   */
  notifyBindingsChanged(): void {
    this.broadcastBindingsChanged();
  }

  /**
   * Bus entry point for "the user wants this binding revoked,
   * source-of-request agnostic." Used by the desktop unbind IPC
   * handler today; future archive flows and CLI tools route through
   * the same call.
   *
   * The runtime fans the request out to every running controller.
   * The controller whose adapter owns the binding's channel runs the
   * platform-agnostic detach pipeline (retire status surface →
   * revoke in store → "Thread detached" confirmation). This keeps
   * the IPC layer free of any per-platform knowledge — adding Slack
   * / Mattermost requires zero changes here.
   *
   * If no controller's scope matches (e.g., messaging is currently
   * disabled, or the platform's adapter failed to start), the
   * runtime still revokes the binding in the store so the renderer
   * chip clears. Best-effort platform notification, guaranteed local
   * state cleanup.
   */
  async requestBindingRevoke(
    request: BindingRevokeRequest,
  ): Promise<BindingRevokeResult> {
    const runtime = request.connectionId === undefined ? this : this.namedConnections.get(request.connectionId);
    const revoke = async (store: MessagingStoreLike, owner?: DesktopMessagingRuntime) => {
      const binding = await store.getBinding(request.bindingId);
      if (!binding || binding.revokedAt || binding.channel.connectionId !== request.connectionId
        || (request.thread && !isBindingShownOnThread(binding, request.thread))) {
        return { revoked: false, notifiedPlatform: false };
      }
      return await (owner ?? this).revokeBinding(binding, request.origin, store, owner !== undefined);
    };
    if (runtime && (!runtime.options.connection || runtime.options.connection.isRegistered())) {
      return await revoke(runtime.bindingStore(), runtime);
    }
    if (request.connectionId && (await this.options.readSavedTelegramConnectionIds?.())?.includes(request.connectionId)) {
      const result = await withExistingMessagingConnectionBindings(request.connectionId, revoke);
      if (result) return result;
    }
    return { revoked: false, notifiedPlatform: false };
  }

  /**
   * Revoke one binding at a time. This window's Unbind, a peer's, an archive
   * and a settle can all ask for the same binding at once. Each waits for the
   * one before it and re-reads the binding, so only the first retires it and
   * posts "Thread detached"; the rest read as already gone.
   */
  private async revokeBinding(
    binding: MessagingBindingRecord,
    origin: BindingRevokeRequest["origin"],
    store = this.bindingStore(),
    notify = true,
  ): Promise<BindingRevokeResult> {
    const previous = this.bindingRevokes.get(binding.id);
    const turn = (async () => {
      await previous?.catch(() => undefined);
      const current = await store.getBinding(binding.id);
      if (!current || current.revokedAt) return { revoked: false, notifiedPlatform: false };
      return await this.retireBinding(current, origin, store, notify);
    })();
    this.bindingRevokes.set(binding.id, turn);
    try {
      return await turn;
    } finally {
      if (this.bindingRevokes.get(binding.id) === turn) this.bindingRevokes.delete(binding.id);
    }
  }

  private async retireBinding(
    binding: MessagingBindingRecord,
    origin: BindingRevokeRequest["origin"],
    store: MessagingStoreLike,
    notify: boolean,
  ): Promise<BindingRevokeResult> {
    const notifiedPlatform = notify && await this.dispatchRevokeToControllers(binding);
    if (!notifiedPlatform) {
      await store.revokeBinding({ bindingId: binding.id });
      await this.recordBindingUnbound(binding);
      this.broadcastBindingsChanged();
    }

    messagingLog.info("messaging binding revoke handled", {
      bindingId: binding.id,
      origin,
      backend: binding.backend,
      platform: binding.channel.channel,
      threadId: binding.threadId,
      notifiedPlatform,
    });

    return { revoked: true, notifiedPlatform };
  }

  /**
   * Bus entry point for "revoke every binding on this thread." Used
   * for the upcoming "Unbind all" context-menu item and for implicit
   * unbind-on-archive. Mirrors `requestBindingRevoke` semantics: per
   * binding, in-scope controller handles platform notification; any
   * unmatched binding falls back to store-only revoke.
   */
  async requestBindingRevokeAllForThread(
    request: BindingRevokeAllForThreadRequest,
  ): Promise<BindingRevokeAllForThreadResult> {
    let revokedCount = 0;
    let notifiedCount = 0;
    const handledConnections = new Set<string>();
    for (const runtime of [this, ...this.namedConnections.values()]) {
      if (runtime.options.connection && !runtime.options.connection.isRegistered()) continue;
      if (runtime.options.connection) handledConnections.add(runtime.options.connection.id);
      const bindings = await runtime.bindingStore().findActiveBindingsForThread({
        backend: request.backend,
        threadId: request.threadId,
      });
      for (const binding of bindings) {
        if (binding.channel.connectionId !== runtime.options.connection?.id) continue;
        if (!bindingMatchesFederationTarget(binding, request.federationTarget)) continue;
        const result = await runtime.revokeBinding(binding, request.origin);
        if (result.revoked) revokedCount++;
        if (result.notifiedPlatform) notifiedCount++;
      }
    }
    for (const id of await this.options.readSavedTelegramConnectionIds?.() ?? []) {
      if (handledConnections.has(id)) continue;
      revokedCount += await withExistingMessagingConnectionBindings(id, async (store) => {
        const bindings = await store.findActiveBindingsForThread({ backend: request.backend, threadId: request.threadId });
        let count = 0;
        for (const binding of bindings) {
          if (binding.channel.connectionId !== id) continue;
          if (!bindingMatchesFederationTarget(binding, request.federationTarget)) continue;
          if ((await this.revokeBinding(binding, request.origin, store, false)).revoked) count++;
        }
        return count;
      }) ?? 0;
    }
    return { revokedCount, notifiedCount };
  }

  /**
   * Batch entry point for revoking bindings across many settled threads (for
   * example `Settle Unpinned…`). Scans active bindings once per active runtime
   * and opens each offline connection database at most once instead of once
   * per settled thread.
   */
  async requestBindingRevokeAllForThreads(
    request: BindingRevokeAllForThreadsRequest,
  ): Promise<BindingRevokeAllForThreadResult> {
    if (request.threads.length === 0) return { revokedCount: 0, notifiedCount: 0 };
    if (request.threads.length === 1) {
      const [single] = request.threads;
      return await this.requestBindingRevokeAllForThread({
        backend: single!.backend,
        threadId: single!.threadId,
        origin: request.origin,
        federationTarget: request.federationTarget,
      });
    }
    const targetKeys = new Set(request.threads.map((thread) => buildThreadIdentityKey(thread.backend, thread.threadId)));
    let revokedCount = 0;
    let notifiedCount = 0;
    const handledConnections = new Set<string>();
    for (const runtime of [this, ...this.namedConnections.values()]) {
      if (runtime.options.connection && !runtime.options.connection.isRegistered()) continue;
      if (runtime.options.connection) handledConnections.add(runtime.options.connection.id);
      const bindings = await runtime.bindingStore().findActiveBindings();
      for (const binding of bindings) {
        if (binding.channel.connectionId !== runtime.options.connection?.id) continue;
        if (!bindingMatchesFederationTarget(binding, request.federationTarget)) continue;
        if (!targetKeys.has(buildThreadIdentityKey(binding.backend, binding.threadId))) continue;
        const result = await runtime.revokeBinding(binding, request.origin);
        if (result.revoked) revokedCount++;
        if (result.notifiedPlatform) notifiedCount++;
      }
    }
    for (const id of await this.options.readSavedTelegramConnectionIds?.() ?? []) {
      if (handledConnections.has(id)) continue;
      revokedCount += await withExistingMessagingConnectionBindings(id, async (store) => {
        const bindings = await store.findActiveBindings();
        let count = 0;
        for (const binding of bindings) {
          if (binding.channel.connectionId !== id) continue;
          if (!bindingMatchesFederationTarget(binding, request.federationTarget)) continue;
          if (!targetKeys.has(buildThreadIdentityKey(binding.backend, binding.threadId))) continue;
          if ((await this.revokeBinding(binding, request.origin, store, false)).revoked) count++;
        }
        return count;
      }) ?? 0;
    }
    return { revokedCount, notifiedCount };
  }

  async handleThreadTodosChanged(event: ThreadTodosChangedEvent): Promise<void> {
    await Promise.allSettled(
      this.allControllers().map(async (controller) => {
        try {
          await controller.handleThreadTodosChanged(event);
        } catch (error) {
          messagingLog.debug?.("messaging controller threadTodosChanged failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }),
    );
  }

  async listNamedBindings(thread?: { backend: AppServerBackendKind; threadId: string }, includeOffline = false): Promise<MessagingBindingRecord[]> {
    const bindings: MessagingBindingRecord[] = [];
    const read = async (id: string, store: MessagingStoreLike) => {
      const rows = thread ? await store.findActiveBindingsForThread(thread) : await store.findActiveBindings();
      bindings.push(...rows.filter((binding) => binding.channel.connectionId === id));
    };
    const handled = new Set<string>();
    for (const [id, child] of this.namedConnections) {
      if (!child.options.connection?.isRegistered()) continue;
      handled.add(id);
      await read(id, child.bindingStore());
    }
    if (includeOffline) {
      for (const id of await this.options.readSavedTelegramConnectionIds?.() ?? []) {
        if (!handled.has(id)) await withExistingMessagingConnectionBindings(id, (store) => read(id, store));
      }
    }
    return bindings;
  }

  /**
   * Bus entry point for the per-credential "Test" button on Settings →
   * Messaging. Routes to the matching provider package's
   * `validateCredentials(config)` via dynamic import — the provider is
   * loaded on first invocation and cached by Node's module registry,
   * so subsequent tests reuse the same imported module without
   * re-loading.
   *
   * The runtime stays channel-neutral: it does not import provider
   * packages statically, does not parse credentials, and does not
   * know which library (grammy / discord.js / etc.) each provider
   * uses for its smoke check. Adding a new platform means adding one
   * branch here and exporting `validateCredentials` from the new
   * provider package.
   *
   * NOTE: this path does NOT require the messaging runtime to be
   * `started()` — credential validation works regardless of whether
   * the platform is currently enabled. Loading the provider here also
   * does NOT spin up its full adapter (no polling, no gateway, no
   * store mutation). The provider's `validateCredentials` is a
   * stateless REST call.
   */
  async requestCredentialValidation(
    request: CredentialValidationRequest,
  ): Promise<MessagingCredentialValidationResult> {
    switch (request.channel) {
      case "telegram": {
        const telegramProvider = await import(
          "@pwragent/messaging-provider-telegram"
        );
        return await telegramProvider.validateCredentials(request.credential);
      }
      case "discord": {
        const discordProvider = await import(
          "@pwragent/messaging-provider-discord"
        );
        return await discordProvider.validateCredentials(request.credential);
      }
      case "mattermost": {
        const mattermostProvider = await import(
          "@pwragent/messaging-provider-mattermost"
        );
        return await mattermostProvider.validateCredentials(request.credential);
      }
      case "slack": {
        const slackProvider = await import("@pwragent/messaging-provider-slack");
        return await slackProvider.validateCredentials(request.credential);
      }
      case "feishu": {
        const feishuProvider = await import(
          "@pwragent/messaging-provider-feishu"
        );
        return await feishuProvider.validateCredentials(request.credential);
      }
      case "line": {
        const lineProvider = await import("@pwragent/messaging-provider-line");
        return await lineProvider.validateCredentials(request.credential);
      }
      default: {
        const exhaustive: never = request;
        throw new Error(
          `unknown credential validation channel: ${(exhaustive as { channel: string }).channel}`,
        );
      }
    }
  }

  private async enqueueLifecycle(
    operation: () => Promise<void>,
  ): Promise<void> {
    const run = this.lifecycleQueue.catch(() => undefined).then(operation);
    this.lifecycleQueue = run.then(
      () => undefined,
      () => undefined,
    );
    await run;
  }

  private cancelPendingAdapterStarts(reason: string): void {
    for (const pending of this.pendingAdapterStarts.values()) {
      pending.cancel(reason);
    }
  }

  /**
   * Stop waiting for a start the runtime made by itself. It can hang until the
   * start deadline, and settings the operator just saved must not wait for it.
   */
  private cancelBackgroundAdapterStarts(): void {
    for (const pending of this.pendingAdapterStarts.values()) {
      if (pending.background) pending.cancel(BACKGROUND_START_REPLACED);
    }
  }

  private updatePendingAdapterStartIntent(
    config: DesktopMessagingConfig,
  ): void {
    if (config.enabled === false) {
      const reason =
        "Messaging was disabled while adapter startup was still pending.";
      this.pendingAdapterStopReason = reason;
      this.cancelPendingAdapterStarts(reason);
      this.startRetries.cancelAll();
      return;
    }

    this.pendingAdapterStopReason = undefined;
    for (const channel of CONFIGURABLE_MESSAGING_CHANNELS) {
      if (messagingChannelConfig(config, channel)) {
        this.pendingAdapterStartCancellationReasons.delete(channel);
        continue;
      }
      const reason = `${channel} was disabled while adapter startup was still pending.`;
      this.pendingAdapterStartCancellationReasons.set(channel, reason);
      this.pendingAdapterStarts.get(channel)?.cancel(reason);
      this.startRetries.cancel(channel);
    }
  }

  private async shouldDropAmbientSharedMessage(params: {
    channel: MessagingChannelKind;
    event: MessagingInboundEvent;
    reportsBotMention: boolean;
    store: MessagingStoreLike;
  }): Promise<boolean> {
    const { event } = params;
    if (event.kind !== "text" && event.kind !== "media") {
      return false;
    }
    if (
      event.botMention
      || event.channel.conversation.kind === "dm"
      || event.channel.conversation.isDirectMessage === true
    ) {
      return false;
    }
    if (!params.reportsBotMention) {
      return false;
    }
    const binding = await params.store.findActiveBindingForChannel(event.channel);
    const responseMode = this.messagingAdmissionPolicySnapshot
      .responseModes[params.channel].resolve({
        bindingResponseMode: binding?.preferences?.responseMode,
        channelRef: event.channel,
      });
    if (responseMode !== "mention_only") {
      return false;
    }
    const [pendingIntent, browseSession] = await Promise.all([
      params.store.findActivePendingIntentForChannel({
        actorId: event.actor.platformUserId,
        channel: event.channel,
      }),
      params.store.findActiveBrowseSessionForChannel({
        actorId: event.actor.platformUserId,
        channel: event.channel,
      }),
    ]);
    if (pendingIntent || browseSession) {
      return false;
    }
    // @mention-only mode suppresses the bot's NORMAL replies, but it must not
    // starve features with their own per-message config. Keep delivering a
    // message when an editor is live-previewing trigger candidates, or when an
    // inbound automation's filter (conversation / sender / text) matches it —
    // the controller's own ambient gate still blocks a normal agent reply.
    // Check the O(1) preview flag before the automation matcher, which runs a
    // per-message query.
    if (hasActiveInboundPreview()) {
      return false;
    }
    if (this.options.automationInboundMatches?.(event)) {
      return false;
    }
    // The message is about to be dropped by mention-only mode after matching
    // no automation filter. This is the correct outcome for ordinary chatter,
    // but it is also exactly where a misconfigured filter (wrong sender id,
    // typo'd text) disappears without a trace — so leave a debug breadcrumb
    // an operator can find in the profile log.
    messagingLog.debug("mention-only drop: no automation filter matched", {
      platform: event.channel.channel,
      conversationId: event.channel.conversation.id,
      actorId: event.actor.platformUserId,
      actorIsBot: event.actor.isBot === true,
      kind: event.kind,
      textLength: "text" in event ? event.text?.length ?? 0 : 0,
    });
    return true;
  }

  private async startRunningAdapter(params: {
    adapter: DesktopMessagingAdapter;
    config: DesktopMessagingConfig;
    store: MessagingStoreLike;
    background?: boolean;
  }): Promise<AdapterStartOutcome> {
    const { adapter, config, store } = params;
    const connection = this.options.connection;
    const isConnectionAvailable = () => !connection || (
      connection.isRegistered()
      && adapter.channel === "telegram"
      && this.liveAdapters.get("telegram") === adapter
      && adapter.readVerifiedBotAccountId?.() === connection.accountId
    );
    const admitsChannel = (channel: MessagingChannelRef) =>
      channel.channel === adapter.channel
      && channel.connectionId === connection?.id
      && isConnectionAvailable();
    if (!(await this.previousAdapterIsDown(adapter.channel))) {
      return "failed";
    }
    // An unconfigured owner still needs the lightweight messaging runtime for
    // federation/file routing, but no controller workflow until an adapter starts.
    const { MessagingController } = await import("./core/messaging-controller");
    const authorizedActorIds = [...adapter.authorizedActorIds];
    const authorization: RunningMessagingAuthorization = {
      actorIds: authorizedActorIds,
      actorIdSet: new Set(authorizedActorIds),
    };
    const deliveryBudget = this.deliveryBudgetFor(adapter.channel);
    this.restoreRateLimitCarryover(adapter);
    if (adapter.clientRateLimitStrategy === "sdk-managed") {
      messagingLog.warn(`${adapter.channel}: SDK-managed rate-limit retries are enabled`, {
        channel: adapter.channel,
        clientRateLimitStrategy: adapter.clientRateLimitStrategy,
      });
    }
    const controller = new MessagingController({
      adapter,
      appUpdateControls: () => this.started && !this.pendingAdapterStopReason
        && this.runningAdapters.get(adapter.channel)?.adapter === adapter ? this.appUpdateControls : undefined,
      resolveAutoCompactionRules: () => getDesktopSettingsService().resolveAutoCompactionRules(),
      requestStore: connection?.storage.requests ?? createMessagingRequestStorage(),
      sourceInstanceId: getMessagingOwner().localFederationInstanceId(),
      attachmentPolicy: config.attachmentPolicy,
      authorizedActorIds,
      rbacPolicy: connection ? {
        isEnforcing: () => true,
        resolve: (input) => resolveEffectivePermissions({
          ...input,
          platform: adapter.channel,
          roles: BUILT_IN_ROLES,
          attachments: isConnectionAvailable() && authorization.actorIdSet.has(input.actorId) ? [{
            subject: { kind: "actor", platform: adapter.channel, actorId: input.actorId },
            roleIds: [RBAC_BUILT_IN_ROLE_IDS.powerUser],
          }] : [],
        }),
      } : getRbacPolicyService().providerFor(adapter.channel),
      workflowInboundHandler: this.options.workflowInboundHandler,
      automationInboundHandler: this.options.automationInboundHandler,
      onInboundPreview: (event) => publishInboundPreview(event),
      backend: this.options.backendBridge,
      channel: adapter.channel,
      connectionId: connection?.id,
      isConnectionAvailable: connection && isConnectionAvailable,
      isConnectionRegistered: connection?.isRegistered,
      isDeliveryAdapterAvailable: connection && ((selected) => {
        const live = this.liveAdapters.get("telegram");
        return connection.isRegistered() && live !== undefined && live === selected
          && live.readVerifiedBotAccountId?.() === connection.accountId;
      }),
      deliveryBudget,
      deliveryLane: this.deliveryLaneFor(adapter.channel),
      replacementAdapter: {
        now: () => this.runningAdapterNow(adapter.channel),
        settled: () => this.runningAdapterSettled(adapter.channel),
      },
      inputDebounceMs: config.inputDebounceMs,
      pdfAnalysisEnabled: () =>
        this.messagingAdmissionPolicySnapshot.pdfAnalysisEnabled,
      store,
      activityLog: getDesktopMessagingActivityLog,
      streamingResponsesDefault: streamingResponsesDefaultForChannel(
        config,
        adapter.channel,
      ),
      showStreamingOption: () =>
        this.messagingAdmissionPolicySnapshot.showStreamingOption,
      responseModeForConversation: (channel) =>
        this.messagingAdmissionPolicySnapshot
          .responseModes[adapter.channel]
          .resolve({ channelRef: channel }),
      toolUpdateDefaultMode: (targetKind) =>
        targetKind === "agent_thread"
          ? this.messagingAdmissionPolicySnapshot.managerToolUpdateDefaultMode
          : (this.options.readDevelopmentWorkingUpdatesDefault?.()
            ?? this.messagingAdmissionPolicySnapshot.toolUpdateDefaultMode),
      fullAccessControls: () => this.fullAccessPolicySnapshot.controls,
      fullAccessControlsSource: "runtime-snapshot",
      fullAccessPolicyRevision: () => this.fullAccessPolicySnapshot.revision,
      onBindingChanged: () => this.broadcastBindingsChanged(),
      raiseDeliveryCheck: this.options.raiseDeliveryCheck,
      onDeliveryBudgetEvent: (event) => {
        void this.handleDeliveryBudgetEvent(event);
      },
      onFullAccessPolicyViolation: (event) =>
        this.recordFullAccessPolicyViolation(adapter.channel, event),
      // Resolved per tool call, not at adapter start, and read through the
      // bridge rather than `getDesktopBackendRegistry()`: that getter builds a
      // registry with real machine ACP discovery, so touching it here would
      // make sending a file scan PATH, fetch releases, and probe a binary.
      outboundFileAccess: () => ({
        allowedRoots: [],
        privateStorageRoots: [
          ...(this.options.backendBridge.getLocalFilePrivateStorageRoots?.()
            ?? []),
          resolvePwragentRoot(),
        ],
      }),
      originalAttachmentStore: this.originalAttachmentStore,
    });

    let unsubscribeDiagnostic: (() => void) | undefined;
    let unsubscribeInboundRejected: (() => void) | undefined;
    let unsubscribeInboundChannelMetadata: (() => void) | undefined;
    try {
      unsubscribeDiagnostic = adapter.onDiagnostic?.((event) => {
        this.emitPlatformActivity(adapter.channel);
        messagingLog.info("messaging adapter diagnostic", {
          actorDisplayName: event.actor?.displayName,
          actorId: event.actor?.platformUserId,
          channel: adapter.channel,
          conversationId: event.channel?.conversation.id,
          conversationKind: event.channel?.conversation.kind,
          eventId: event.id,
          summary: event.summary,
        });
        this.recordDiagnosticActivity({
          platform: adapter.channel,
          summary: event.summary,
          createdAt: event.observedAt,
          conversation: event.channel?.conversation,
          actor: event.actor,
          payload: {
            eventId: event.id,
            ...(event.payload ?? {}),
          },
        });
      });
      unsubscribeInboundRejected = adapter.onInboundRejected?.(async (event) => {
        const channel = "channel" in event ? event.channel : undefined;
        if (connection ? !channel || !admitsChannel(channel) : channel?.connectionId !== undefined) return;
        await this.handleRejectedInbound(adapter.channel, event, store);
      });
      unsubscribeInboundChannelMetadata = adapter.onInboundChannelMetadata?.(async (update) => {
        if (!admitsChannel(update.channel)) return;
        await controller.handleInboundChannelMetadata(update);
      });
      this.setPlatformHealth(adapter.channel, "unknown");
      const handleInbound = async (event: MessagingInboundEvent) => {
        assertMessagingInboundReceipt(event);
        // Activity ping fires on every inbound, before authorization checks.
        this.emitPlatformActivity(adapter.channel);
        if (await this.handlePairingInbound(adapter, event, store)) {
          return;
        }
        // Provider adapters admit only conversation-authorized events. Remember
        // the surface before actor and ambient-message gates so an approved
        // channel remains selectable even when this sender cannot steer Agents.
        await this.recordObservedSurface(store, event.channel, event.receivedAt);
        if (
          (event.kind === "text" || event.kind === "media")
          && event.observedOnly === true
        ) {
          // Observed-only traffic exists for automations and the editor's
          // live preview; it must never reach the controller's reply/command
          // path — the sender failed the per-user gate or the shared message
          // did not explicitly address the bot.
          // A matching automation is its own narrow authorization context:
          // classify that event as routed without widening the sender's
          // adapter or RBAC permissions for any interactive messaging path.
          const automationMatched =
            this.options.automationInboundMatches?.(event) === true;
          this.recordActivityFromInbound(
            adapter.channel,
            event,
            automationMatched,
          );
          publishInboundPreview(event);
          if (automationMatched) {
            await this.options.automationInboundHandler?.(event);
          } else {
            messagingLog.debug(
              "observed-only message matched no automation filter",
              {
                platform: adapter.channel,
                conversationId: event.channel.conversation.id,
                actorId: event.actor.platformUserId,
                actorIsBot: event.actor.isBot === true,
              },
            );
          }
          return;
        }
        const authorized = authorization.actorIdSet.has(event.actor.platformUserId);
        if (
          authorized &&
          await this.shouldDropAmbientSharedMessage({
            channel: adapter.channel,
            event,
            reportsBotMention:
              adapter.capabilityProfile.conversationInput?.reportsBotMention ===
              true,
            store,
          })
        ) {
          return;
        }
        this.recordActivityFromInbound(adapter.channel, event, authorized);
        try {
          if (!authorized) {
            messagingLog.warn("messaging event rejected by authorization", {
              actorDisplayName: event.actor.displayName,
              actorId: event.actor.platformUserId,
              actorIsBot: event.actor.isBot,
              actorUsername: event.actor.username,
              authorizedActorCount: authorization.actorIds.length,
              channel: adapter.channel,
              conversationId: event.channel.conversation.id,
              conversationKind: event.channel.conversation.kind,
              eventId: event.id,
              eventKind: event.kind,
            });
          }
          await controller.handleInboundEvent(event);
        } catch (error) {
          messagingLog.error("messaging controller failed to handle inbound event", {
            actorDisplayName: event.actor.displayName,
            actorId: event.actor.platformUserId,
            channel: adapter.channel,
            conversationId: event.channel.conversation.id,
            conversationKind: event.channel.conversation.kind,
            error,
            eventId: event.id,
            eventKind: event.kind,
          });
        }
      };
      await this.startAdapterWithDeadline(adapter, async (event) => {
        if (!admitsChannel(event.channel)) return;
        if (event.kind === "callback" && isAppUpdateCallback(event)) return await handleInbound(event);
        if (updateBlockingWorkIsHeld()) {
          await controller.reportUpdateRestarting(event);
          return;
        }
        const endUpdateBlockingWork = beginUpdateBlockingWork();
        try { await handleInbound(event); }
        finally { endUpdateBlockingWork(); }
      }, params.background === true);
      if (connection && (!connection.isRegistered() || adapter.readVerifiedBotAccountId?.() !== connection.accountId)) {
        throw new Error("Telegram did not verify the configured bot identity.");
      }
    } catch (error) {
      try {
        unsubscribeDiagnostic?.();
      } catch {
        // Best effort cleanup after startup failure.
      }
      try {
        unsubscribeInboundRejected?.();
      } catch {
        // Best effort cleanup after startup failure.
      }
      try {
        unsubscribeInboundChannelMetadata?.();
      } catch {
        // Best effort cleanup after startup failure.
      }
      controller.dispose();
      const cancelled = error instanceof AdapterStartCancelledError;
      if (cancelled) {
        messagingLog.info(`${adapter.channel}: adapter startup cancelled`, {
          channel: adapter.channel,
          reason: error.message,
        });
        this.setPlatformHealth(adapter.channel, "suspended", {
          reason: error.message,
        });
      } else {
        this.reportStartFailure(adapter.channel, error);
      }
      if (!(error instanceof AdapterStartCancelledError && !error.startInvoked)) {
        await this.stopAdapterAfterFailedStart(adapter);
      }
      return cancelled ? "cancelled" : "failed";
    }

    this.startRetries.cancel(adapter.channel);
    this.markAdapterLive(adapter);
    const unsubscribeRuntimeError = adapter.onRuntimeError?.((reason) => {
      messagingLog.warn(`${adapter.channel}: adapter runtime error`, {
        channel: adapter.channel,
        reason,
      });
      this.setPlatformHealth(adapter.channel, "errored", { reason });
    });
    const unsubscribeRateLimit = adapter.onRateLimit?.((info) => {
      deliveryBudget.recordRateLimit(info);
      this.handleAdapterRateLimit(adapter.channel, info);
    });
    const unsubscribeReconnect = adapter.onReconnect?.((info) => {
      this.handleAdapterReconnect(adapter.channel, info);
    });

    try {
      await controller.startMonitoringForEnabledBindings();
    } catch (error) {
      messagingLog.warn(`${adapter.channel}: monitor rehydrate failed`, {
        channel: adapter.channel,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    this.runningAdapters.set(adapter.channel, {
      adapter,
      authorization,
      config,
      controller,
      fingerprint: messagingAdapterConfigFingerprint(config, adapter.channel),
      unsubscribeDiagnostic,
      unsubscribeInboundRejected,
      unsubscribeInboundChannelMetadata,
      unsubscribeRateLimit,
      unsubscribeReconnect,
      unsubscribeRuntimeError,
    });
    this.syncRunningAdapterLists();
    this.setPlatformHealth(adapter.channel, "enabled", {
      credentialMetadata: adapter.readCredentialMetadata?.(),
    });
    messagingLog.info(`${adapter.channel}: adapter started successfully`, {
      channel: adapter.channel,
    });
    await this.replayInterruptedAutomationRuns(adapter.channel, controller);
    await this.recoverDeliveryReceipts(adapter.channel, controller);
    return "started";
  }

  private async startAdapterWithDeadline(
    adapter: DesktopMessagingAdapter,
    listener: (event: MessagingInboundEvent) => Promise<void>,
    background: boolean,
  ): Promise<void> {
    const timeoutMs = Math.max(
      1,
      this.options.adapterStartTimeoutMs ?? DEFAULT_ADAPTER_START_TIMEOUT_MS,
    );
    let cancel: ((reason: string) => void) | undefined;
    let cancelled = false;
    const cancellation = new Promise<never>((_resolve, reject) => {
      cancel = (reason) => {
        if (cancelled) return;
        cancelled = true;
        reject(new AdapterStartCancelledError(reason));
      };
    });
    const pending: PendingAdapterStart = {
      background,
      cancel: (reason) => cancel?.(reason),
    };
    this.pendingAdapterStarts.set(adapter.channel, pending);
    const queuedCancellationReason = this.pendingAdapterStopReason
      ?? this.pendingAdapterStartCancellationReasons.get(adapter.channel)
      ?? (background && this.queuedConfigApplies > 0 ? BACKGROUND_START_REPLACED : undefined);
    if (queuedCancellationReason) {
      this.pendingAdapterStarts.delete(adapter.channel);
      throw new AdapterStartCancelledError(queuedCancellationReason, false);
    }

    const startPromise = Promise.resolve().then(async () => {
      await adapter.start?.(listener);
    });
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timeoutHandle = setTimeout(() => {
        reject(new AdapterStartTimeoutError(adapter.channel, timeoutMs));
      }, timeoutMs);
      if (timeoutHandle.unref) timeoutHandle.unref();
    });

    try {
      await Promise.race([startPromise, cancellation, timeout]);
    } catch (error) {
      if (
        error instanceof AdapterStartCancelledError
        || error instanceof AdapterStartTimeoutError
      ) {
        // Cancellation settles the admission race, not adapter.start itself.
        // Both late success and rejection still own cleanup of this adapter,
        // and the platform stays closed to new adapters until it is done.
        this.trackAdapterTeardown(
          adapter.channel,
          startPromise.then(
            async () => this.stopAdapterAfterLateStart(adapter),
            async () => this.stopAdapterAfterLateStart(adapter),
          ),
        );
      }
      throw error;
    } finally {
      clearTimeout(timeoutHandle);
      if (this.pendingAdapterStarts.get(adapter.channel) === pending) {
        this.pendingAdapterStarts.delete(adapter.channel);
      }
    }
  }

  private markAdapterLive(adapter: DesktopMessagingAdapter): void {
    this.liveAdapters.set(adapter.channel, adapter);
    const waiters = this.liveAdapterWaiters.get(adapter.channel);
    this.liveAdapterWaiters.delete(adapter.channel);
    for (const wake of waiters ?? []) wake();
  }

  /** The adapter running for a channel now, for a replaced controller's work. */
  private runningAdapterNow(
    channel: MessagingChannelKind,
  ): DesktopMessagingAdapter | undefined {
    return this.liveAdapters.get(channel);
  }

  /**
   * Like `runningAdapterNow`, once a restart in progress has produced the
   * replacement or finished without one. The wait also stops at the adapter
   * start deadline.
   */
  private async runningAdapterSettled(
    channel: MessagingChannelKind,
  ): Promise<DesktopMessagingAdapter | undefined> {
    const live = this.liveAdapters.get(channel);
    if (live) return live;
    let wake!: () => void;
    const appeared = new Promise<void>((resolve) => {
      wake = resolve;
    });
    let waiters = this.liveAdapterWaiters.get(channel);
    if (!waiters) {
      waiters = new Set();
      this.liveAdapterWaiters.set(channel, waiters);
    }
    waiters.add(wake);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(
        resolve,
        this.options.adapterStartTimeoutMs ?? DEFAULT_ADAPTER_START_TIMEOUT_MS,
      );
      if (timer.unref) timer.unref();
    });
    try {
      await Promise.race([
        this.lifecycleQueue.catch(() => undefined),
        appeared,
        deadline,
      ]);
    } finally {
      clearTimeout(timer);
      waiters.delete(wake);
    }
    return this.liveAdapters.get(channel);
  }

  private trackAdapterTeardown(
    channel: MessagingChannelKind,
    teardown: Promise<unknown>,
  ): void {
    const previous = this.adapterTeardowns.get(channel);
    const all: Promise<void> = Promise.all([previous, teardown]).then(
      () => undefined,
      () => undefined,
    );
    this.adapterTeardowns.set(channel, all);
    void all.then(() => {
      if (this.adapterTeardowns.get(channel) === all) {
        this.adapterTeardowns.delete(channel);
      }
    });
  }

  /**
   * Whether every earlier adapter for the platform has finished starting and
   * been stopped. Waits a short while; when that is not enough, reports the
   * platform errored, starts it once the earlier adapter is down, and
   * answers false. A start that never settles keeps the platform closed.
   */
  private async previousAdapterIsDown(
    channel: MessagingChannelKind,
  ): Promise<boolean> {
    const teardown = this.adapterTeardowns.get(channel);
    if (!teardown) return true;
    // A start is already set to run once the earlier adapter is down; another
    // wait here would only stall the lifecycle queue.
    const waited = this.startsAwaitingTeardown.has(channel)
      ? false
      : await this.waitForTeardown(teardown);
    if (waited && !this.adapterTeardowns.has(channel)) return true;
    const reason =
      "Waiting for the previous connection to shut down before connecting again.";
    messagingLog.warn(`${channel}: earlier adapter still starting; not connecting a second one`, {
      channel,
    });
    this.setPlatformHealth(channel, "errored", { reason });
    this.startAfterTeardown(channel);
    return false;
  }

  private async waitForTeardown(teardown: Promise<void>): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        teardown.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), PREVIOUS_ADAPTER_TEARDOWN_WAIT_MS);
          if (timer.unref) timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private startAfterTeardown(channel: MessagingChannelKind): void {
    const teardown = this.adapterTeardowns.get(channel);
    if (!teardown || this.startsAwaitingTeardown.has(channel)) return;
    this.startsAwaitingTeardown.add(channel);
    void teardown.then(async () => {
      this.startsAwaitingTeardown.delete(channel);
      if (!this.started) return;
      await this.enqueueLifecycle(() => this.startPlatformNow(channel));
    }).catch((error: unknown) => {
      messagingLog.warn(`${channel}: start after the previous adapter shut down failed`, {
        channel,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /**
   * Try platforms that wait to reconnect right away. Call it when the network
   * may be back; it does nothing for a platform that is running, switched off,
   * or down for a reason time does not fix.
   */
  retryFailedStartsNow(): void {
    this.startRetries.retryNow();
    for (const runtime of this.namedConnections.values()) runtime.retryFailedStartsNow();
  }

  /** The app is quitting: no platform may connect by itself any more. */
  endStartRetries(): void {
    this.startRetries.close();
    for (const runtime of this.namedConnections.values()) runtime.endStartRetries();
  }

  private retryStart(channel: MessagingChannelKind, retry: AdapterStartRetry): void {
    void this.enqueueLifecycle(async () => {
      if (!this.startRetries.isCurrent(channel, retry)) return;
      try {
        await this.startPlatformNow(channel, () => this.startRetries.isCurrent(channel, retry));
      } catch (error) {
        // The start never reached the adapter. Keep trying: nothing else would.
        if (this.startRetries.isCurrent(channel, retry)) {
          this.reportStartFailure(channel, error, { retry: true });
        }
      }
    }).catch((error: unknown) => {
      messagingLog.warn(`${channel}: reconnect attempt failed`, {
        channel,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /**
   * Start one platform with the settings already applied. Runs on the
   * lifecycle queue. Other platforms are left alone, so one waiting for the
   * network never restarts one whose credential was rejected.
   */
  private async startPlatformNow(
    channel: MessagingChannelKind,
    isWanted: () => boolean = () => true,
  ): Promise<void> {
    const config = this.appliedConfig;
    const connection = this.options.connection;
    const canStart = () => this.started && !this.runningAdapters.has(channel)
      && !this.startRetries.closed && this.queuedConfigApplies === 0
      && (!connection || connection.isRegistered()) && isWanted();
    if (!config || !canStart()) return;
    const store = this.bindingStore();
    const adapters = await this.options.adapterFactory({ config, store });
    const adapter = adapters.findLast((candidate) => candidate.channel === channel);
    if (!adapter || !canStart()) return;
    const outcome = await this.startRunningAdapter({ adapter, config, store, background: true });
    this.syncRunningAdapterLists();
    if (outcome !== "started") return;
    try {
      await this.syncFederationEventSubscriptions();
    } catch (error) {
      messagingLog.warn("federation event subscription sync failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Report a start that failed, and plan the next one if waiting can help. */
  private reportStartFailure(
    channel: MessagingChannelKind,
    error: unknown,
    options: { retry?: boolean } = {},
  ): void {
    const reason = error instanceof Error ? error.message : String(error);
    const canRetry = options.retry === true
      || error instanceof AdapterStartTimeoutError
      || isTransientMessagingConnectionError(error);
    const retry = canRetry
      ? this.startRetries.schedule(channel, messagingConnectionRetryAfterMs(error))
      : undefined;
    if (!retry) this.startRetries.cancel(channel);
    const details = {
      channel,
      error: reason,
      ...(retry ? { attempt: retry.attempt, retryInMs: retry.nextAttemptAt - Date.now() } : {}),
    };
    // An outage repeats this for as long as it lasts; one error is enough.
    if (retry && retry.attempt > 1) {
      messagingLog.warn(`${channel}: still unable to start adapter`, details);
    } else {
      messagingLog.error(`${channel}: failed to start adapter`, details);
    }
    this.setPlatformHealth(channel, "errored", {
      reason,
      reconnecting: retry && {
        kind: "reconnecting",
        key: degradationKey(channel, "reconnecting", "start"),
        attemptCount: retry.attempt,
        lastFailureReason: clipStatusText(reason),
        nextAttemptAt: retry.nextAttemptAt,
        startedAt: retry.failingSince,
      },
    });
  }

  private deliveryLaneFor(channel: MessagingChannelKind): MessagingDeliveryLane {
    let lane = this.deliveryLanes.get(channel);
    if (!lane) {
      lane = new MessagingDeliveryLane();
      this.deliveryLanes.set(channel, lane);
    }
    return lane;
  }

  private deliveryBudgetFor(channel: MessagingChannelKind): MessagingDeliveryBudget {
    let budget = this.deliveryBudgets.get(channel);
    if (!budget) {
      budget = new MessagingDeliveryBudget();
      this.deliveryBudgets.set(channel, budget);
    }
    return budget;
  }

  private restoreRateLimitCarryover(adapter: DesktopMessagingAdapter): void {
    const carryover = this.rateLimitCarryovers.get(adapter.channel);
    if (!carryover || carryover.blocks.length === 0) return;
    try {
      adapter.restoreRateLimitCarryover?.(carryover);
    } catch (error) {
      messagingLog.warn(`${adapter.channel}: rate-limit carryover restore threw`, {
        channel: adapter.channel,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Read an adapter's unexpired provider blocks before it stops. */
  private captureRateLimitCarryover(adapter: DesktopMessagingAdapter): void {
    let exported: MessagingRateLimitCarryover | undefined;
    try {
      exported = adapter.exportRateLimitCarryover?.();
    } catch (error) {
      messagingLog.warn(`${adapter.channel}: rate-limit carryover export threw`, {
        channel: adapter.channel,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (!exported) return;
    const now = Date.now();
    const merged = new Map<string, number>();
    const previous = this.rateLimitCarryovers.get(adapter.channel)?.blocks ?? [];
    for (const block of [...previous, ...exported.blocks]) {
      if (!(block.blockedUntil > now)) continue;
      merged.set(block.id, Math.max(merged.get(block.id) ?? 0, block.blockedUntil));
    }
    if (merged.size === 0) {
      this.rateLimitCarryovers.delete(adapter.channel);
      return;
    }
    this.rateLimitCarryovers.set(adapter.channel, {
      blocks: [...merged].map(([id, blockedUntil]) => ({ id, blockedUntil })),
    });
  }

  private async stopAdapterAfterFailedStart(
    adapter: DesktopMessagingAdapter,
  ): Promise<void> {
    this.captureRateLimitCarryover(adapter);
    const stopping = Promise.resolve().then(async () => adapter.stop?.());
    // The wait below is bounded; the platform still waits for the stop itself.
    this.trackAdapterTeardown(adapter.channel, stopping);
    try {
      await promiseWithTimeout(
        stopping,
        FAILED_START_STOP_TIMEOUT_MS,
        `${adapter.channel} adapter cleanup after failed startup`,
      );
    } catch (stopError) {
      messagingLog.warn(`${adapter.channel}: adapter stop after failed start threw`, {
        channel: adapter.channel,
        error: stopError instanceof Error ? stopError.message : String(stopError),
      });
    }
  }

  private async stopAdapterAfterLateStart(
    adapter: DesktopMessagingAdapter,
  ): Promise<void> {
    this.captureRateLimitCarryover(adapter);
    try {
      await adapter.stop?.();
      messagingLog.info(`${adapter.channel}: stopped adapter after late startup`, {
        channel: adapter.channel,
      });
    } catch (error) {
      messagingLog.warn(`${adapter.channel}: adapter stop after late start threw`, {
        channel: adapter.channel,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async hotApplyRunningAdapter(
    running: RunningMessagingAdapter,
    update: Extract<DesktopMessagingChannelConfigUpdate, { action: "hot" }>,
    next: {
      config: DesktopMessagingConfig;
      fingerprint: string;
    },
  ): Promise<boolean> {
    const { adapter } = running;
    if (update.authorization && !adapter.updateAuthorization) {
      return false;
    }
    if (update.renderingPreferences && !adapter.updateRenderingPreferences) {
      return false;
    }

    try {
      if (update.authorization) {
        await adapter.updateAuthorization?.(update.authorization);
        this.replaceRunningAuthorization(running, update.authorization.authorizedActorIds);
      }
      if (update.renderingPreferences) {
        await adapter.updateRenderingPreferences?.(update.renderingPreferences);
      }
    } catch (error) {
      messagingLog.warn(`${adapter.channel}: hot config update failed — restarting adapter`, {
        channel: adapter.channel,
        changedFields: update.changedFields,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }

    running.config = next.config;
    running.fingerprint = next.fingerprint;
    this.recordDiagnosticActivity({
      platform: adapter.channel,
      summary: `Hot-applied messaging config: ${adapter.channel}`,
      createdAt: Date.now(),
      payload: {
        mode: "hot-update",
        changedFields: [...update.changedFields],
      },
    });
    messagingLog.info(`${adapter.channel}: hot-applied messaging config`, {
      channel: adapter.channel,
      changedFields: update.changedFields,
    });
    return true;
  }

  private replaceRunningAuthorization(
    running: RunningMessagingAdapter,
    actorIds: readonly string[],
  ): void {
    running.authorization.actorIds.splice(
      0,
      running.authorization.actorIds.length,
      ...actorIds,
    );
    running.authorization.actorIdSet.clear();
    for (const actorId of actorIds) {
      running.authorization.actorIdSet.add(actorId);
    }
    running.controller.updateAuthorizedActorIds(actorIds);
  }

  private async stopRunningAdapter(running: RunningMessagingAdapter): Promise<void> {
    if (this.liveAdapters.get(running.adapter.channel) === running.adapter) {
      this.liveAdapters.delete(running.adapter.channel);
    }
    try {
      running.unsubscribeDiagnostic?.();
    } catch (error) {
      messagingLog.warn("messaging adapter diagnostic unsubscribe threw", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      running.unsubscribeRateLimit?.();
    } catch (error) {
      messagingLog.warn("messaging adapter rate-limit unsubscribe threw", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      running.unsubscribeReconnect?.();
    } catch (error) {
      messagingLog.warn("messaging adapter reconnect unsubscribe threw", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      running.unsubscribeRuntimeError?.();
    } catch (error) {
      messagingLog.warn("messaging adapter runtime-error unsubscribe threw", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      running.unsubscribeInboundChannelMetadata?.();
    } catch (error) {
      messagingLog.warn("messaging adapter inbound-metadata unsubscribe threw", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      running.unsubscribeInboundRejected?.();
    } catch (error) {
      messagingLog.warn("messaging adapter inbound-rejected unsubscribe threw", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    running.controller.dispose();
    this.captureRateLimitCarryover(running.adapter);
    const startedAt = Date.now();
    messagingLog.info("stopping messaging adapter", { channel: running.adapter.channel });
    await running.adapter.stop?.();
    messagingLog.info("messaging adapter stopped", {
      channel: running.adapter.channel,
      durationMs: Date.now() - startedAt,
    });
  }

  private subscribeBackendEvents(): void {
    if (this.unsubscribeBackendEvents) {
      return;
    }

    this.unsubscribeBackendEvents = this.options.backendBridge.onEvent?.(async (event) => {
      // When a remote owner settles a thread that has an active remote
      // messaging binding on this machine, revoke that matching binding too.
      // Fast-path gated by `remoteBindingInstanceIds` so unbound instances pay O(1).
      if (
        !this.options.connection
        && event.federationTarget?.scope === "remote"
        && this.remoteBindingInstanceIds.has(event.federationTarget.instanceId)
      ) {
        const settledIds = settledThreadIdsFromRemoteEvent(event);
        if (settledIds.length > 0) {
          try {
            await this.requestBindingRevokeAllForThreads({
              threads: settledIds.map((threadId) => ({ backend: event.backend, threadId })),
              origin: "thread-settle",
              federationTarget: event.federationTarget,
            });
          } catch (error) {
            messagingLog.warn("remote settled thread messaging cleanup failed", {
              backend: event.backend,
              instanceId: event.federationTarget.instanceId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
      await Promise.all(
        this.controllers.map(async (controller) => {
          try {
            if (isMessagingInteractivePendingRequest(event.notification)) {
              await controller.handleBackendPendingRequest(
                event.backend,
                event.notification,
                event.federationTarget,
              );
            } else {
              await controller.handleBackendEvent(event);
            }
          } catch (error) {
            messagingLog.error("messaging controller failed to handle backend event", {
              backend: event.backend,
              error,
              method: event.notification.method,
            });
          }
        }),
      );
    });
  }

  private async syncFederationEventSubscriptions(): Promise<void> {
    if (this.options.connection) {
      await this.options.connection.syncFederationEventSubscriptions();
      return;
    }
    if (!this.options.backendBridge.setRemoteEventSubscriptions) return;
    if (!this.started) {
      this.remoteBindingInstanceIds = new Set();
      this.options.backendBridge.setRemoteEventSubscriptions([]);
      return;
    }
    const threadsByInstanceId = new Map<
      string,
      Map<string, { backend: AppServerBackendKind; threadId: string }>
    >();
    for (const runtime of [this, ...this.namedConnections.values()]) {
      if (runtime.runningAdapters.size === 0
        || (runtime.options.connection && !runtime.options.connection.isRegistered())) continue;
      for (const binding of await runtime.bindingStore().findActiveBindings()) {
        if (
          runtime.runningAdapters.has(binding.channel.channel)
          && runtime.options.connection?.id === binding.channel.connectionId
          && binding.federatedThread?.target.scope === "remote"
        ) {
          const instanceId = binding.federatedThread.target.instanceId;
          const threads = threadsByInstanceId.get(instanceId) ?? new Map();
          threads.set(
            buildThreadIdentityKey(
              binding.federatedThread.backend,
              binding.federatedThread.threadId,
            ),
            {
              backend: binding.federatedThread.backend,
              threadId: binding.federatedThread.threadId,
            },
          );
          threadsByInstanceId.set(instanceId, threads);
        }
      }
    }
    this.remoteBindingInstanceIds = new Set(threadsByInstanceId.keys());
    this.options.backendBridge.setRemoteEventSubscriptions(
      [...threadsByInstanceId].map(([sourceInstanceId, threads]) => ({
        sourceInstanceId,
        eventClasses: [
          "navigation",
          "transcript",
          "pending_requests",
          "scheduled_actions",
        ],
        threadSelection: {
          kind: "threads",
          threads: [...threads.values()],
        },
      })),
    );
  }

  private syncRunningAdapterLists(): void {
    const running = [...this.runningAdapters.values()];
    this.adapters = running.map((record) => record.adapter);
    this.controllers = running.map((record) => record.controller);
    // Subscribed outside the try below: previews work with the automation
    // service unavailable, and a preview's observation must not depend on it.
    this.previewScopesChangedUnsubscribe ??= onInboundPreviewScopesChanged(
      () => this.pushObservedConversations(),
    );
    // The automation service may be unavailable (unit harnesses, an app
    // instance with automations disabled); messaging must start regardless —
    // observed sets simply stay empty.
    try {
      this.pushObservedConversations();
      if (!this.automationsChangedUnsubscribe) {
        this.automationsChangedUnsubscribe = getDesktopAutomationService()
          .onAutomationsChanged(() => this.pushObservedConversations());
      }
    } catch (error) {
      messagingLog.debug("observed-conversation sync unavailable", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Hands a channel's first controller the interrupted-run updates published
   * before it was listening. It runs after the controller joins
   * `controllers`, so an update published meanwhile also arrives live; the
   * controller's delivered-key set keeps that to one message. A restarted
   * channel does not replay again.
   */
  private async replayInterruptedAutomationRuns(
    channel: MessagingChannelKind,
    controller: MessagingController,
  ): Promise<void> {
    if (this.interruptedRunReplayedChannels.has(channel)) return;
    this.interruptedRunReplayedChannels.add(channel);
    let events: readonly AgentEvent[];
    try {
      events = this.options.interruptedAutomationRunUpdates?.() ?? [];
    } catch (error) {
      // The automation service is unavailable (unit harnesses, an instance
      // with automations disabled): the channel starts regardless.
      messagingLog.warn("interrupted automation runs unavailable", {
        channel,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    // One undeliverable notice must not drop the others.
    for (const event of events) {
      try {
        await controller.handleBackendEvent(event);
      } catch (error) {
        messagingLog.warn("interrupted automation run replay failed", {
          channel,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Sends the final replies and approval cards the last adapter for this
   * channel provably never sent, and flags the ones in doubt. It runs on
   * every start, so a launch and an adapter restart are covered alike.
   */
  private async recoverDeliveryReceipts(
    channel: MessagingChannelKind,
    controller: MessagingController,
  ): Promise<void> {
    try {
      await controller.recoverDeliveryReceipts();
    } catch (error) {
      messagingLog.warn("messaging delivery receipt recovery failed", {
        channel,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async dispatchRevokeToControllers(
    binding: MessagingBindingRecord,
  ): Promise<boolean> {
    for (const controller of this.controllers) {
      try {
        if (await controller.handleBindingRevokeRequest(binding)) {
          return true;
        }
      } catch (error) {
        messagingLog.error("messaging controller revoke handler threw", {
          bindingId: binding.id,
          platform: binding.channel.channel,
          error: error instanceof Error ? error.message : String(error),
        });
        // Swallow — try the next controller; if none handle, the
        // runtime fallback revokes from the store. We never want a
        // platform-side failure to leave the binding visibly attached
        // in the renderer.
      }
    }
    return false;
  }

  private async recordBindingUnbound(binding: MessagingBindingRecord): Promise<void> {
    const conversation = binding.channel.conversation;
    const occurredAt = Date.now();
    if (this.options.backendBridge.recordMessagingBindingTransition) {
      try {
        await this.options.backendBridge.recordMessagingBindingTransition({
          backend: binding.backend,
          threadId: binding.threadId,
          transition: {
            id: randomUUID(),
            action: "unbound",
            bindingId: binding.id,
            platform: binding.channel.channel,
            conversationKind: conversation.kind,
            conversationTitle: conversation.title,
            parentTitle: conversation.parentTitle,
            ancestorTitle: conversation.ancestorTitle,
            occurredAt,
          },
        });
      } catch (error) {
        messagingLog.warn("messaging binding-transition audit failed", {
          bindingId: binding.id,
          error: error instanceof Error ? error.message : String(error),
          threadId: binding.threadId,
        });
      }
    }
    this.recordBindingActivity("unbound", binding, occurredAt);
  }

  private broadcastBindingsChanged(): void {
    noteMessagingBindingsChange();
    void this.syncFederationEventSubscriptions().catch((error) => {
      messagingLog.warn("federation event subscription sync failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    for (const listener of this.bindingsChangedListeners) {
      try {
        listener();
      } catch (error) {
        messagingLog.error("messaging bindings-changed listener threw", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private broadcastPairingChanged(entry: MessagingPairingEntry): void {
    const event = { at: Date.now(), entry: this.scopePairingEntry(entry) };
    for (const listener of this.pairingChangedListeners) {
      try {
        listener(event);
      } catch (error) {
        messagingLog.error("messaging pairing-changed listener threw", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private setPlatformHealth(
    platform: MessagingChannelKind,
    health: MessagingPlatformHealth,
    options: {
      credentialMetadata?: MessagingCredentialMetadata;
      reason?: string;
      /** Set on `errored` while the runtime will start the platform again. */
      reconnecting?: MessagingReconnectingDegradationReason;
      startupFailure?: boolean;
    } = {},
  ): void {
    const at = Date.now();
    const previous = this.platformStatuses.get(platform);
    if (
      options.credentialMetadata
      && (options.credentialMetadata.account || options.credentialMetadata.detail)
    ) {
      this.platformCredentialMetadata.set(platform, {
        ...definedCredentialMetadata(options.credentialMetadata),
        observedAt: at,
      });
    } else if (health !== "enabled") {
      this.platformCredentialMetadata.delete(platform);
    }
    // The wait it reports ends with the next attempt, whatever comes of it.
    this.platformDegradationReasons.get(platform)
      ?.delete(degradationKey(platform, "reconnecting", "start"));
    const credentialMetadata = this.platformCredentialMetadata.get(platform);
    const {
      account: _previousAccount,
      detail: _previousDetail,
      ...previousWithoutCredentialMetadata
    } = previous ?? {};
    if (health === "enabled" || health === "suspended" || health === "errored") {
      if (health !== "enabled") {
        this.clearPlatformDegradationReasons(platform, { broadcast: false });
      } else {
        this.clearExpiredDegradationReasons(platform);
      }
    }
    if (options.reconnecting) {
      this.platformDegradationReasonsFor(platform)
        .set(options.reconnecting.key, options.reconnecting);
    }
    const degradationReasons = this.currentDegradationReasons(platform);
    const effectiveHealth =
      health === "enabled" && degradationReasons.length > 0 ? "degraded" : health;
    const next: MessagingPlatformStatus = {
      ...previousWithoutCredentialMetadata,
      platform,
      health: effectiveHealth,
      changedAt: at,
      ...definedCredentialMetadata(credentialMetadata ?? {}),
      reason: options.reason,
      startupFailure: options.startupFailure,
      degradationReasons,
      // Preserve the existing activity timestamp through health
      // transitions; activity is independent of health and shouldn't
      // be reset just because the user toggled messaging off.
      lastActivityAt: previous?.lastActivityAt,
    };
    this.platformStatuses.set(platform, next);
    this.broadcastPlatformStatus({
      kind: "health-changed",
      platform,
      health: effectiveHealth,
      ...definedCredentialMetadata(next),
      reason: options.reason,
      startupFailure: options.startupFailure,
      degradationReasons,
      at,
    });
  }

  private handleAdapterRateLimit(
    platform: MessagingChannelKind,
    info: MessagingRateLimitInfo,
  ): void {
    const observedAt = info.observedAt ?? Date.now();
    const retryAfterMs = Math.max(0, Math.floor(info.retryAfterMs ?? 0));
    // A bot-wide 429 pauses every conversation that shares the bucket, so
    // report it as one bot-wide reason rather than the conversation that
    // happened to receive it.
    const scope = rateLimitHealthScope(info);
    const key = degradationKey(platform, "rate-limited", scope.id);
    // Another 429 on the same key extends the reason; it never shortens it,
    // as the delivery budget's own cool-off never shortens.
    const previous = this.platformDegradationReasons.get(platform)?.get(key);
    const previousExpiresAt = previous ? degradationExpiresAt(previous) : undefined;
    const active = previous !== undefined
      && previousExpiresAt !== undefined
      && previousExpiresAt > observedAt;
    const startedAt = active ? Math.min(previous.startedAt, observedAt) : observedAt;
    const expiresAt = Math.max(
      active ? previousExpiresAt : 0,
      observedAt + retryAfterMs + RATE_LIMIT_HEALTH_BUFFER_MS,
    );
    this.addPlatformDegradationReason(platform, {
      kind: "rate-limited",
      key,
      message: clipStatusText(
        info.message ?? `Cool Off active for ${formatDurationForStatus(retryAfterMs)}.`,
      ),
      scope: sanitizeDeliveryScope(scope),
      // The wait that is left, which can be longer than this 429's own.
      retryAfterMs: Math.max(0, expiresAt - observedAt - RATE_LIMIT_HEALTH_BUFFER_MS),
      startedAt,
      expiresAt,
    });
    this.recordDiagnosticActivity({
      platform,
      summary: `Cool Off started: ${scope.id}`,
      createdAt: observedAt,
      payload: {
        type: "provider-cool-off",
        scope: sanitizeDeliveryScope(scope),
        retryAfterMs,
        expiresAt,
        message: clipStatusText(info.message),
      },
    });
  }

  private async handleDeliveryBudgetEvent(
    event: MessagingControllerDeliveryBudgetEvent,
  ): Promise<void> {
    // Normal inter-message spacing is not a platform degradation.
    if (event.reason === "pacing") return;
    const scopeId = event.scope?.id ?? "unknown";
    const reason = event.reason ?? (event.outcome === "deferred" ? "deferred" : "dropped");
    const retryDelayMs = event.retryAt !== undefined
      ? Math.max(0, event.retryAt - event.at)
      : undefined;
    const isCoolOff = reason === "cool-off";
    const modeLabel = isCoolOff ? "Cool Off" : "Slow Mode";
    const targetKey = deliveryBudgetTargetKey(event);

    const diagnosticKey = [
      event.channel,
      scopeId,
      targetKey,
      event.outcome,
      event.reason ?? "deferred",
      event.priority,
      event.intentKind,
    ].join("\0");
    const lastLoggedAt = this.deliveryBudgetDiagnosticLastLoggedAt.get(diagnosticKey);
    if (
      lastLoggedAt !== undefined &&
      event.at - lastLoggedAt < DELIVERY_BUDGET_DIAGNOSTIC_THROTTLE_MS
    ) {
      return;
    }
    this.deliveryBudgetDiagnosticLastLoggedAt.set(diagnosticKey, event.at);
    const localThreadTitle = await this.resolveDeliveryBudgetThreadTitle(event);
    const targetPhrase = describeDeliveryBudgetTarget(event, localThreadTitle);

    messagingLog.info("messaging delivery budget constrained", {
      bindingId: event.bindingId,
      channel: event.channel,
      intentId: event.intentId,
      intentKind: event.intentKind,
      outcome: event.outcome,
      priority: event.priority,
      reason,
      retryAt: event.retryAt,
      retryDelayMs,
      scopeId,
      slowModeActive: event.slowMode,
      threadId: event.threadId,
    });

    const expiresAt = event.outcome === "deferred"
      ? event.retryAt
      : event.at + DELIVERY_BUDGET_WARNING_TTL_MS;
    const key = degradationKey(
      event.channel,
      "warning",
      `delivery-budget:${scopeId}:${targetKey}`,
    );
    const priorityPhrase = describeDeliveryPriority(event.priority);
    this.addPlatformDegradationReason(event.channel, {
      kind: "warning",
      key,
      message: event.outcome === "deferred"
        ? `${modeLabel} active; holding ${priorityPhrase} for ${formatDurationForStatus(retryDelayMs ?? 0)}${targetPhrase}.`
        : `${modeLabel} active; dropped ${priorityPhrase} (${reason})${targetPhrase}.`,
      scope: event.scope ? sanitizeDeliveryScope(event.scope) : undefined,
      startedAt: event.at,
      expiresAt,
    });
    this.recordDiagnosticActivity({
      platform: event.channel,
      backend: event.backend,
      threadId: event.threadId,
      bindingId: event.bindingId,
      conversation: event.conversation,
      summary: event.outcome === "deferred"
        ? `${modeLabel} held ${priorityPhrase} for ${formatDurationForStatus(retryDelayMs ?? 0)}${targetPhrase}`
        : `${modeLabel} dropped ${priorityPhrase}: ${reason}${targetPhrase}`,
      createdAt: event.at,
      payload: {
        type: isCoolOff ? "cool-off" : "slow-mode",
        bindingId: event.bindingId,
        conversationKind: event.conversation?.kind,
        conversationParentId: event.conversation?.parentId,
        conversationTitle: event.conversation
          ? describeConversation(event.conversation)
          : undefined,
        intentId: event.intentId,
        intentKind: event.intentKind,
        localThreadTitle,
        outcome: event.outcome,
        priority: event.priority,
        reason,
        retryAt: event.retryAt,
        retryDelayMs,
        scope: event.scope ? sanitizeDeliveryScope(event.scope) : undefined,
        scopeId,
        scopeKind: event.scope?.kind,
        slowModeActive: event.slowMode,
        threadId: event.threadId,
      },
    });
  }

  private handleAdapterReconnect(
    platform: MessagingChannelKind,
    info: MessagingReconnectInfo,
  ): void {
    const key = degradationKey(platform, "reconnecting", "adapter");
    if (info.state === "recovered") {
      this.clearPlatformDegradationReason(platform, key);
      const previous = this.platformStatuses.get(platform);
      if (previous?.health === "errored") {
        const adapter = this.runningAdapters.get(platform)?.adapter;
        this.setPlatformHealth(platform, "enabled", {
          credentialMetadata: adapter?.readCredentialMetadata?.(),
        });
      }
      return;
    }
    this.addPlatformDegradationReason(platform, {
      kind: "reconnecting",
      key,
      attemptCount: info.attemptCount,
      lastFailureReason: clipStatusText(info.lastFailureReason),
      startedAt: info.observedAt ?? Date.now(),
    });
  }

  private async resolveDeliveryBudgetThreadTitle(
    event: MessagingControllerDeliveryBudgetEvent,
  ): Promise<string | undefined> {
    if (!event.backend || !event.threadId) {
      return undefined;
    }
    try {
      const backendBridge = this.options.backendBridge;
      if (!backendBridge.getNavigationSelectedDetail) return undefined;
      const ownerInstanceId = event.federationTarget?.scope === "remote" ? event.federationTarget.instanceId : undefined;
      const detail = await backendBridge.getNavigationSelectedDetail({
        protocol: 2, federationTarget: event.federationTarget,
        ref: { backend: event.backend, threadId: event.threadId, ...(ownerInstanceId ? { ownerInstanceId } : {}) },
      });
      if (detail.protocol !== 2 || detail.unchanged || detail.readiness !== "ready" || detail.identity !== "present"
        || detail.ref.backend !== event.backend || detail.ref.threadId !== event.threadId || detail.ref.ownerInstanceId !== ownerInstanceId
        || detail.thread?.source !== event.backend || detail.thread.id !== event.threadId) return undefined;
      const returnedOwner = detail.thread.federation?.ref.target;
      if (returnedOwner && (returnedOwner.scope === "remote" ? returnedOwner.instanceId : undefined) !== ownerInstanceId) return undefined;
      return clipStatusText(detail.thread.title);
    } catch (error) {
      messagingLog.debug("messaging budget diagnostic thread-title lookup failed", {
        backend: event.backend,
        error: error instanceof Error ? error.message : String(error),
        threadId: event.threadId,
      });
      return undefined;
    }
  }

  private addPlatformDegradationReason(
    platform: MessagingChannelKind,
    reason: MessagingDegradationReason,
  ): void {
    this.clearExpiredDegradationReasons(platform);
    const reasons = this.platformDegradationReasonsFor(platform);
    reasons.set(reason.key, reason);
    this.scheduleDegradationExpiry(platform, reason);
    this.refreshDegradedPlatformHealth(platform);
  }

  private clearPlatformDegradationReason(
    platform: MessagingChannelKind,
    key: string,
  ): void {
    const reasons = this.platformDegradationReasons.get(platform);
    if (!reasons?.delete(key)) {
      return;
    }
    this.clearDegradationTimer(platform, key);
    this.refreshDegradedPlatformHealth(platform);
  }

  private clearPlatformDegradationReasons(
    platform: MessagingChannelKind,
    options: { broadcast: boolean },
  ): void {
    const reasons = this.platformDegradationReasons.get(platform);
    if (!reasons || reasons.size === 0) {
      return;
    }
    for (const key of reasons.keys()) {
      this.clearDegradationTimer(platform, key);
    }
    reasons.clear();
    if (options.broadcast) {
      this.refreshDegradedPlatformHealth(platform);
    }
  }

  private clearExpiredDegradationReasons(platform: MessagingChannelKind): void {
    const reasons = this.platformDegradationReasons.get(platform);
    if (!reasons || reasons.size === 0) {
      return;
    }
    const now = Date.now();
    let mutated = false;
    for (const [key, reason] of [...reasons.entries()]) {
      const expiresAt = degradationExpiresAt(reason);
      if (expiresAt !== undefined && expiresAt <= now) {
        reasons.delete(key);
        this.clearDegradationTimer(platform, key);
        mutated = true;
      }
    }
    if (mutated) {
      this.refreshDegradedPlatformHealth(platform);
    }
  }

  private refreshDegradedPlatformHealth(platform: MessagingChannelKind): void {
    const previous = this.platformStatuses.get(platform);
    if (!previous || previous.health === "errored" || previous.health === "suspended") {
      return;
    }
    const degradationReasons = this.currentDegradationReasons(platform);
    const nextHealth: MessagingPlatformHealth =
      degradationReasons.length > 0 ? "degraded" : "enabled";
    const at = Date.now();
    this.platformStatuses.set(platform, {
      ...previous,
      health: nextHealth,
      changedAt: at,
      reason: nextHealth === "degraded" ? previous.reason : undefined,
      degradationReasons,
    });
    this.broadcastPlatformStatus({
      kind: "health-changed",
      platform,
      health: nextHealth,
      reason: nextHealth === "degraded" ? previous.reason : undefined,
      degradationReasons,
      at,
    });
  }

  private currentDegradationReasons(
    platform: MessagingChannelKind,
  ): MessagingDegradationReason[] {
    return [...(this.platformDegradationReasons.get(platform)?.values() ?? [])];
  }

  private platformDegradationReasonsFor(
    platform: MessagingChannelKind,
  ): Map<string, MessagingDegradationReason> {
    let reasons = this.platformDegradationReasons.get(platform);
    if (!reasons) {
      reasons = new Map();
      this.platformDegradationReasons.set(platform, reasons);
    }
    return reasons;
  }

  private scheduleDegradationExpiry(
    platform: MessagingChannelKind,
    reason: MessagingDegradationReason,
  ): void {
    const expiresAt = degradationExpiresAt(reason);
    if (expiresAt === undefined) {
      return;
    }
    const timerKey = degradationTimerKey(platform, reason.key);
    this.clearDegradationTimer(platform, reason.key);
    const delayMs = Math.max(0, expiresAt - Date.now());
    this.platformDegradationTimers.set(
      timerKey,
      setTimeout(() => {
        this.platformDegradationTimers.delete(timerKey);
        this.clearPlatformDegradationReason(platform, reason.key);
      }, delayMs),
    );
  }

  private clearDegradationTimer(
    platform: MessagingChannelKind,
    key: string,
  ): void {
    const timerKey = degradationTimerKey(platform, key);
    const timer = this.platformDegradationTimers.get(timerKey);
    if (!timer) {
      return;
    }
    clearTimeout(timer);
    this.platformDegradationTimers.delete(timerKey);
  }

  private emitPlatformActivity(platform: MessagingChannelKind): void {
    const at = Date.now();
    const previous = this.platformStatuses.get(platform);
    if (previous) {
      this.platformStatuses.set(platform, { ...previous, lastActivityAt: at });
    }
    this.broadcastPlatformStatus({ kind: "activity", platform, at });
  }

  private async handlePairingInbound(
    adapter: DesktopMessagingAdapter,
    event: MessagingInboundEvent,
    messagingStore: MessagingStoreLike,
  ): Promise<boolean> {
    const token = tokenFromInboundEvent(event);
    if (!token) return false;

    const now = Date.now();
    const store = this.pairingStore();
    const connection = this.options.connection;
    const accountId = connection ? adapter.readVerifiedBotAccountId?.() : adapter.readDmPairingAccountId?.();
    const lookup = { token, platform: adapter.channel, now };
    const accountEntry = accountId === undefined ? undefined : store.findMatchingPending({
      ...lookup,
      instanceId: `${PAIRING_ACCOUNT_PREFIX}${accountId}`,
    });
    const entry = accountEntry ?? (connection ? undefined
      : store.findMatchingPending({ ...lookup, instanceId: PAIRING_INSTANCE_ID }));
    if (!entry) {
      await this.deliverPairingReply(
        adapter,
        event,
        "That PwrAgent pairing token is invalid or expired.",
      );
      this.recordPairingAttemptActivity(adapter.channel, event, "Invalid pairing token");
      return true;
    }

    const scopeFailure = pairingScopeFailure(entry, event);
    if (scopeFailure) {
      const rejected = store.markStatus({
        entryId: entry.id,
        status: "rejected",
        failureReason: scopeFailure,
      }) ?? entry;
      this.recordPairingActivity(rejected, `Rejected pairing token: ${scopeFailure}`);
      this.broadcastPairingChanged(rejected);
      await this.deliverPairingReply(adapter, event, `Pairing rejected: ${scopeFailure}`);
      return true;
    }

    const observed = store.markObserved({
      entryId: entry.id,
      observedAt: now,
      actor: observedActorFromEvent(event),
      chat: observedChatFromEvent(event),
    }) ?? entry;
    await this.recordObservedSurface(messagingStore, event.channel, now);
    this.recordPairingActivity(observed, "Observed pairing token");
    this.broadcastPairingChanged(observed);
    await this.deliverPairingReply(
      adapter,
      event,
      "Pairing request received. Approve it in PwrAgent to finish.",
    );
    return true;
  }

  private async recordObservedSurface(
    store: MessagingStoreLike,
    channel: MessagingInboundEvent["channel"],
    observedAt = Date.now(),
  ): Promise<void> {
    try {
      await store.upsertObservedSurface?.(channel, observedAt);
    } catch (error) {
      messagingLog.warn("failed to remember observed messaging surface", {
        platform: channel.channel,
        conversationId: channel.conversation.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async deliverPairingReply(
    adapter: DesktopMessagingAdapter,
    event: MessagingInboundEvent,
    text: string,
  ): Promise<void> {
    try {
      await adapter.deliver({
        id: `pairing:reply:${event.id}:${Date.now()}`,
        kind: "message",
        createdAt: Date.now(),
        parts: [{ type: "text", text }],
        audit: {
          actor: event.actor,
          action: "pairing.reply",
          channel: event.channel,
          occurredAt: Date.now(),
        },
      });
    } catch (error) {
      messagingLog.warn("messaging pairing reply failed", {
        channel: adapter.channel,
        eventId: event.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private recordPairingActivity(entry: MessagingPairingEntry, summary: string): void {
    try {
      getDesktopMessagingActivityLog().record({
        platform: entry.platform,
        kind: "pairing",
        conversationId: entry.observedChat?.id,
        conversationTitle: entry.observedChat?.title,
        actorId: entry.observedActor?.id,
        actorDisplayName: entry.observedActor?.displayName,
        summary,
        payload: {
          pairingId: entry.id,
          scope: entry.scope,
          status: entry.status,
          instanceId: entry.instanceId,
          expiresAt: entry.expiresAt,
          failureReason: entry.failureReason,
          conversationKind: entry.observedChat?.kind,
          conversationParentId: entry.observedChat?.parentId,
          conversationParentTitle: entry.observedChat?.parentTitle,
          conversationBucketId: entry.observedChat?.bucketId,
          actorUsername: entry.observedActor?.username,
        },
      });
    } catch (error) {
      messagingLog.warn("messaging pairing activity write failed", {
        pairingId: entry.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private recordPairingAttemptActivity(
    platform: MessagingChannelKind,
    event: MessagingInboundEvent,
    summary: string,
  ): void {
    try {
      getDesktopMessagingActivityLog().record({
        platform,
        kind: "pairing",
        conversationId: event.channel.conversation.id,
        conversationTitle: event.channel.conversation.title,
        actorId: event.actor.platformUserId,
        actorDisplayName: event.actor.displayName,
        summary,
        payload: {
          eventId: event.id,
          eventKind: event.kind,
          conversationKind: event.channel.conversation.kind,
        },
      });
    } catch {
      // Best effort only.
    }
  }

  private recordBindingActivity(
    action: "bound" | "unbound",
    binding: MessagingBindingRecord,
    occurredAt: number,
  ): void {
    try {
      const conversation = binding.channel.conversation;
      getDesktopMessagingActivityLog().record({
        platform: binding.channel.channel,
        kind: "binding",
        backend: binding.backend,
        threadId: binding.threadId,
        bindingId: binding.id,
        conversationId: conversation.id,
        conversationTitle: conversation.title,
        summary: `Channel ${action}: ${describeConversation(conversation)} / ${binding.threadId}`,
        createdAt: occurredAt,
        payload: {
          action,
          conversationKind: conversation.kind,
          conversationParentId: conversation.parentId,
          parentTitle: conversation.parentTitle,
          ancestorTitle: conversation.ancestorTitle,
        },
      });
    } catch (error) {
      messagingLog.warn("messaging binding activity write failed", {
        action,
        bindingId: binding.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private recordDiagnosticActivity(params: {
    platform: MessagingChannelKind;
    backend?: AgentEvent["backend"];
    threadId?: string;
    bindingId?: string;
    conversation?: MessagingChannelRef["conversation"];
    actor?: { platformUserId: string; displayName?: string };
    summary: string;
    createdAt: number;
    payload: Record<string, unknown>;
  }): void {
    try {
      getDesktopMessagingActivityLog().record({
        platform: params.platform,
        kind: "diagnostic",
        backend: params.backend,
        threadId: params.threadId,
        bindingId: params.bindingId,
        conversationId: params.conversation?.id,
        conversationTitle: params.conversation
          ? describeConversation(params.conversation)
          : undefined,
        actorId: params.actor?.platformUserId,
        actorDisplayName: params.actor?.displayName,
        summary: params.summary,
        createdAt: params.createdAt,
        payload: params.payload,
      });
    } catch (error) {
      messagingLog.warn("messaging diagnostic activity write failed", {
        bindingId: params.bindingId,
        error: error instanceof Error ? error.message : String(error),
        platform: params.platform,
      });
    }
  }

  private recordActivityFromInbound(
    platform: MessagingChannelKind,
    event: MessagingInboundEvent,
    authorized: boolean,
  ): void {
    // Best-effort write — never throw out of the adapter listener path.
    // The activity log is observability, not the source of truth for
    // routing decisions, so a failed write means we lose a row, not a
    // misrouted message.
    try {
      const conversation = event.channel.conversation;
      const summary = authorized
        ? `Inbound from ${event.actor.displayName ?? event.actor.platformUserId}`
        : `Rejected inbound from ${event.actor.displayName ?? event.actor.platformUserId}`;
      getDesktopMessagingActivityLog().record({
        platform,
        kind: authorized ? "inbound-routed" : "inbound-rejected",
        conversationId: conversation.id,
        conversationTitle: conversation.title,
        actorId: event.actor.platformUserId,
        actorDisplayName: event.actor.displayName,
        summary,
        payload: {
          eventId: event.id,
          eventKind: event.kind,
          conversationKind: conversation.kind,
          conversationParentId: conversation.parentId,
          actorUsername: event.actor.username,
          actorIsBot: event.actor.isBot,
        },
      });
    } catch (error) {
      messagingLog.warn("messaging activity log write failed", {
        platform,
        eventId: event.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private recordActivityFromRejected(
    platform: MessagingChannelKind,
    event: MessagingAuthorizationRejection,
    route: RejectedInboundRoute,
  ): void {
    try {
      const conversation = event.channel.conversation;
      const actorName = event.actor.displayName ?? event.actor.platformUserId;
      const destinationName =
        route.destinationAgentName
        ?? route.threadId;
      const conversationName = describeRejectedConversation(platform, conversation);
      const attemptKind = event.botMention ? "@mention" : event.kind;
      getDesktopMessagingActivityLog().record({
        platform,
        kind: "inbound-rejected",
        backend: route.backend,
        threadId: route.threadId,
        bindingId: route.bindingId,
        conversationId: conversation.id,
        conversationTitle: conversation.title,
        actorId: event.actor.platformUserId,
        actorDisplayName: event.actor.displayName,
        summary:
          `Blocked ${attemptKind} to ${destinationName} from ${actorName}`
          + ` in ${conversationName}`,
        payload: {
          eventId: event.id,
          eventKind: event.kind,
          conversationKind: conversation.kind,
          conversationParentId: conversation.parentId,
          actorUsername: event.actor.username,
          actorIsBot: event.actor.isBot,
          conversationDisplayName: conversationName,
          rejectionReason: event.reason,
          destinationAgentName: route.destinationAgentName,
          destinationBackend: route.backend,
          destinationTargetKind: route.targetKind,
          destinationThreadId: route.threadId,
          routeSource: route.routeSource,
        },
      });
    } catch (error) {
      messagingLog.warn("messaging rejected activity log write failed", {
        platform,
        eventId: event.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async handleRejectedInbound(
    platform: MessagingChannelKind,
    event: MessagingRejectedInboundEvent,
    store: MessagingStoreLike,
  ): Promise<void> {
    if (event.kind === "validation") {
      this.recordAdapterValidationRejection(platform, event);
      return;
    }
    if (!isActionableRejectedInbound(event)) {
      return;
    }
    try {
      const route = await this.resolveRejectedInboundRoute(store, event);
      if (!route) {
        return;
      }
      this.emitPlatformActivity(platform);
      this.recordActivityFromRejected(platform, event, route);
      messagingLog.warn("actionable messaging event rejected for a routed destination", {
        actorDisplayName: event.actor.displayName,
        actorId: event.actor.platformUserId,
        actorIsBot: event.actor.isBot,
        actorUsername: event.actor.username,
        channel: platform,
        conversationId: event.channel.conversation.id,
        conversationKind: event.channel.conversation.kind,
        conversationDisplayName: describeRejectedConversation(
          platform,
          event.channel.conversation,
        ),
        conversationTitle: event.channel.conversation.title,
        destinationAgentName: route.destinationAgentName,
        destinationBackend: route.backend,
        destinationTargetKind: route.targetKind,
        destinationThreadId: route.threadId,
        eventId: event.id,
        eventKind: event.kind,
        reason: event.reason,
        routeSource: route.routeSource,
      });
    } catch (error) {
      messagingLog.warn("messaging rejected-event route resolution failed", {
        channel: platform,
        eventId: event.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private recordAdapterValidationRejection(
    platform: MessagingChannelKind,
    event: MessagingAdapterValidationRejection,
  ): void {
    if (!Object.hasOwn(ADAPTER_VALIDATION_ACTIVITY_SUMMARY, event.reason)
      || !Number.isFinite(event.receivedAt)) {
      return;
    }
    // The runtime survives adapter replacement. Key only on a configured
    // platform and a fixed reason, and use a monotonic clock for the limit.
    const key = `${platform}:${event.reason}`;
    const nextAttemptAt = this.adapterValidationActivityNextAttemptAt.get(key);
    if (nextAttemptAt !== undefined && performance.now() < nextAttemptAt) {
      return;
    }

    try {
      getDesktopMessagingActivityLog().record({
        platform,
        kind: "inbound-rejected",
        createdAt: event.receivedAt,
        summary: ADAPTER_VALIDATION_ACTIVITY_SUMMARY[event.reason],
        payload: {
          rejectionStage: "adapter-validation",
          rejectionReason: event.reason,
        },
      });
    } catch (error) {
      this.adapterValidationActivityNextAttemptAt.set(
        key, performance.now() + ADAPTER_VALIDATION_ACTIVITY_RETRY_MS,
      );
      messagingLog.warn("messaging adapter validation activity log write failed", {
        platform,
        reason: event.reason,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    this.adapterValidationActivityNextAttemptAt.set(
      key, performance.now() + ADAPTER_VALIDATION_ACTIVITY_INTERVAL_MS,
    );
    this.emitPlatformActivity(platform);
  }

  private async resolveRejectedInboundRoute(
    store: MessagingStoreLike,
    event: MessagingAuthorizationRejection,
  ): Promise<RejectedInboundRoute | undefined> {
    const binding = await store.findActiveBindingForChannel(event.channel);
    const assignment = binding
      ? undefined
      : await store.findActiveDefaultAgentAssignmentForChannel(event.channel);
    if (!binding && !assignment) {
      return undefined;
    }
    const backend = binding?.backend ?? assignment!.target.backend;
    const threadId = binding?.threadId ?? assignment!.target.threadId;
    return {
      backend,
      ...(binding ? { bindingId: binding.id } : {}),
      destinationAgentName: await this.resolveRejectedRouteAgentName(
        backend,
        threadId,
      ),
      routeSource: binding ? "binding" : "default-agent",
      targetKind: binding?.targetKind ?? "agent_thread",
      threadId,
    };
  }

  private async resolveRejectedRouteAgentName(
    backend: MessagingBindingRecord["backend"],
    threadId: MessagingBindingRecord["threadId"],
  ): Promise<string | undefined> {
    if (!this.options.backendBridge.readThreadAgentMetadata) {
      return undefined;
    }
    const key = buildThreadIdentityKey(backend, threadId);
    const now = Date.now();
    const cached = this.rejectedRouteAgentNameCache.get(key);
    if (cached && cached.expiresAt > now) {
      return await cached.value;
    }
    const value = this.options.backendBridge.readThreadAgentMetadata({
      backend,
      threadId,
    })
      .then((metadata) => clipStatusText(metadata?.name))
      .catch((error) => {
        messagingLog.debug("messaging rejected route Agent-name lookup failed", {
          backend,
          error: error instanceof Error ? error.message : String(error),
          threadId,
        });
        return undefined;
      });
    this.rejectedRouteAgentNameCache.set(key, {
      expiresAt: now + REJECTED_ROUTE_AGENT_METADATA_TTL_MS,
      value,
    });
    return await value;
  }

  private broadcastPlatformStatus(event: MessagingPlatformStatusEvent): void {
    for (const listener of this.platformStatusListeners) {
      try {
        listener(event);
      } catch (error) {
        messagingLog.error("messaging platform status listener threw", {
          error: error instanceof Error ? error.message : String(error),
          platform: event.platform,
          kind: event.kind,
        });
      }
    }
  }

  private recordFullAccessPolicyViolation(
    platform: MessagingChannelKind,
    event: {
      actorId: string;
      actorDisplayName?: string;
      backend?: MessagingBindingRecord["backend"];
      bindingId?: string;
      channel: MessagingInboundEvent["channel"];
      requestedAction: string;
      threadId?: MessagingBindingRecord["threadId"];
    },
  ): void {
    try {
      const conversation = event.channel.conversation;
      getDesktopMessagingActivityLog().record({
        platform,
        kind: "inbound-rejected",
        backend: event.backend,
        threadId: event.threadId,
        bindingId: event.bindingId,
        conversationId: conversation.id,
        conversationTitle: conversation.title,
        actorId: event.actorId,
        actorDisplayName: event.actorDisplayName,
        summary: "Rejected Full Access escalation request from messaging",
        payload: {
          conversationKind: conversation.kind,
          conversationParentId: conversation.parentId,
          policyViolation: true,
          requestedAction: event.requestedAction,
        },
      });
    } catch (error) {
      messagingLog.warn("messaging full-access policy activity write failed", {
        actorId: event.actorId,
        error: error instanceof Error ? error.message : String(error),
        platform,
      });
    }
  }

  private async loadConfig(
    options?: DesktopMessagingConfigLoadOptions,
  ): Promise<DesktopMessagingConfig> {
    return typeof this.options.config === "function"
      ? await this.options.config(options)
      : this.options.config;
  }

  private async loadConfigForLifecycle(
    options?: DesktopMessagingConfigLoadOptions,
  ): Promise<DesktopMessagingConfig> {
    try {
      return await this.loadConfig(options);
    } catch (error) {
      this.invalidateFullAccessPolicySnapshot();
      throw error;
    }
  }

  private applyFullAccessPolicySnapshot(config: DesktopMessagingConfig): void {
    const controls = snapshotFullAccessControls(config.fullAccessControls);
    const persistDismissal = controls.dismissWarning;
    if (persistDismissal) {
      controls.dismissWarning = async (params) => {
        await persistDismissal(params);
        this.rememberFullAccessWarningDismissal(params);
      };
    }
    this.fullAccessPolicySnapshot = {
      controls,
      revision: this.fullAccessPolicySnapshot.revision + 1,
    };
  }

  private applyMessagingAdmissionPolicySnapshot(
    config: DesktopMessagingConfig,
  ): void {
    this.messagingAdmissionPolicySnapshot =
      snapshotMessagingAdmissionPolicy(config);
  }

  private rememberFullAccessWarningDismissal(params: {
    actorId: string;
    channel: MessagingChannelKind;
  }): void {
    const current = this.fullAccessPolicySnapshot;
    const contacts = current.controls.authorizedUsers[params.channel];
    if (!contacts) return;
    let changed = false;
    const updatedContacts = contacts.map((contact) => {
      if (
        contact.id !== params.actorId
        || contact.fullAccessWarningDismissed === true
      ) {
        return contact;
      }
      changed = true;
      return {
        ...contact,
        fullAccessWarningDismissed: true,
      };
    });
    if (!changed) return;
    this.fullAccessPolicySnapshot = {
      controls: {
        ...current.controls,
        authorizedUsers: {
          ...current.controls.authorizedUsers,
          [params.channel]: updatedContacts,
        },
      },
      revision: current.revision + 1,
    };
  }

  private invalidateFullAccessPolicySnapshot(): void {
    this.fullAccessPolicySnapshot = {
      controls: snapshotFullAccessControls(undefined),
      revision: this.fullAccessPolicySnapshot.revision + 1,
    };
  }
}

let runtime: DesktopMessagingRuntime | null = null;

export function initializeDesktopMessagingRuntime(
  config?: DesktopMessagingConfig | DesktopMessagingConfigLoader,
  readDevelopmentWorkingUpdatesDefault?: () => MessagingToolUpdateMode,
): DesktopMessagingRuntime {
  if (!runtime) {
    runtime = new DesktopMessagingRuntime({
      adapterFactory: createConfiguredAdapters,
      backendBridge: new DesktopMessagingBackendBridge(
        undefined,
        getMessagingOwner(),
      ),
      config: config ?? (() => loadDesktopMessagingConfig()),
      readDevelopmentWorkingUpdatesDefault,
      readSavedTelegramConnectionIds: async () => {
        const { readSavedTelegramConnectionIds } = await import("../settings/config-store/saved-telegram-connection-ids");
        return readSavedTelegramConnectionIds();
      },
      workflowInboundHandler: (event, permitted) => getDesktopAutomationService().onWorkflowMessage(event, permitted),
      automationInboundHandler: (event) =>
        getDesktopAutomationService().handleMessagingInboundEvent(event),
      automationInboundMatches: (event) =>
        getDesktopAutomationService().matchesInboundEvent(event),
      interruptedAutomationRunUpdates: () =>
        getDesktopAutomationService().listInterruptedRunUpdates(),
      // Loaded on first use, like the controller, so starting messaging does
      // not pull in the to-do runtime.
      raiseDeliveryCheck: async (params) => {
        const { getThreadTodoService } = await import("../thread-todos/thread-todo-runtime");
        getThreadTodoService().add({
          backend: params.backend,
          threadId: params.threadId,
          input: { title: params.title, detail: params.detail, key: params.key },
        });
      },
    });
    setNamedMessagingBindingReader((thread, includeOffline) => runtime?.listNamedBindings(thread, includeOffline) ?? Promise.resolve([]));
  }

  return runtime;
}

export async function disposeDesktopMessagingRuntime(): Promise<void> {
  if (!runtime) {
    return;
  }

  const current = runtime;
  runtime = null;
  setNamedMessagingBindingReader(undefined);
  await current.stop();
}

export function resetDesktopMessagingRuntimeForTests(): void {
  runtime = null;
  setNamedMessagingBindingReader(undefined);
}

function createConfiguredAdapters(params: {
  config: DesktopMessagingConfig;
  store: MessagingStoreLike;
}): Promise<DesktopMessagingAdapter[]> {
  return loadConfiguredMessagingAdapters(params);
}

function messagingAdapterConfigFingerprint(
  config: DesktopMessagingConfig,
  channel: MessagingChannelKind,
): string {
  const channelConfig =
    channel === "telegram"
      ? config.telegram
      : channel === "discord"
        ? config.discord
        : channel === "mattermost"
          ? config.mattermost
          : channel === "slack"
            ? config.slack
            : channel === "line"
              ? config.line
            : undefined;

  return stableStringify({
    attachmentPolicy: config.attachmentPolicy,
    channelConfig,
    inputDebounceMs: config.inputDebounceMs,
  });
}

function isDesktopMessagingConfigChannel(
  channel: MessagingChannelKind,
): channel is DesktopMessagingConfigChannel {
  return channel === "telegram"
    || channel === "discord"
    || channel === "mattermost"
    || channel === "slack"
    || channel === "line";
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function clampPairingTtlMs(ttlMs: number | undefined): number {
  if (ttlMs === undefined) return DEFAULT_PAIRING_TTL_MS;
  if (!Number.isFinite(ttlMs)) return DEFAULT_PAIRING_TTL_MS;
  return Math.min(
    Math.max(Math.floor(ttlMs), MIN_PAIRING_TTL_MS),
    MAX_PAIRING_TTL_MS,
  );
}

function generatePairingToken(): string {
  const bytes = randomBytes(32);
  let token = "";
  for (let index = 0; token.length < 32; index += 1) {
    token += PAIRING_TOKEN_ALPHABET[bytes[index % bytes.length] % PAIRING_TOKEN_ALPHABET.length];
  }
  return token;
}

function tokenFromInboundEvent(event: MessagingInboundEvent): string | undefined {
  if (event.kind === "text") {
    return extractMessagingPairingToken(event.text);
  }
  if (event.kind === "command" && isMessagingPairingCommand(event.command)) {
    const candidate = event.args[0];
    return candidate && MESSAGING_PAIRING_TOKEN_PATTERN.test(candidate)
      ? candidate
      : undefined;
  }
  if (event.kind === "media" && event.text) {
    return extractMessagingPairingToken(event.text);
  }
  return undefined;
}

function pairingScopeFailure(
  entry: MessagingPairingEntry,
  event: MessagingInboundEvent,
): string | undefined {
  if (entry.scope === "observed") return undefined;

  const isDm = event.channel.conversation.kind === "dm";
  if (entry.scope === "user_dm" && !isDm) {
    return "token was generated for a DM but was pasted in a group/channel";
  }
  if (entry.scope === "user_in_group" && isDm) {
    return "token was generated for a user-in-group flow but was pasted in a DM";
  }
  if (entry.scope === "bucket" && isDm) {
    // Platform-neutral on purpose: this reply reaches Telegram supergroups,
    // Slack workspaces, Mattermost teams, Feishu tenants, and LINE groups as
    // well as Discord servers, so it must not name any one platform's noun.
    return "token was generated for a group/workspace bucket but was pasted in a DM";
  }
  return undefined;
}

function observedActorFromEvent(event: MessagingInboundEvent): MessagingPairingObservedActor {
  return {
    id: event.actor.platformUserId,
    displayName: event.actor.displayName,
    phoneNumber: event.actor.phoneNumber,
    username: event.actor.username,
  };
}

function observedChatFromEvent(event: MessagingInboundEvent): MessagingPairingObservedChat {
  const conversation = event.channel.conversation;
  return {
    id: conversation.id,
    kind: conversation.kind,
    title: conversation.title,
    parentId: conversation.parentId,
    parentTitle: conversation.parentTitle,
    ancestorTitle: conversation.ancestorTitle,
    bucketId: bucketIdFromEvent(event),
  };
}

function bucketIdFromEvent(event: MessagingInboundEvent): string | undefined {
  const opaque = event.routingState?.opaque;
  if (opaque && typeof opaque === "object" && !Array.isArray(opaque)) {
    const record = opaque as Record<string, unknown>;
    if (typeof record.guildId === "string" && record.guildId) {
      return record.guildId;
    }
    if (typeof record.chatId === "number" || typeof record.chatId === "string") {
      return String(record.chatId);
    }
    if (typeof record.teamId === "string" && record.teamId) {
      return record.teamId;
    }
  }
  return event.channel.conversation.parentId ?? event.channel.conversation.id;
}

function degradationKey(
  platform: MessagingChannelKind,
  kind: MessagingDegradationReason["kind"],
  id: string,
): string {
  return `${platform}:${kind}:${id}`;
}

function messagingChannelConfig(
  config: DesktopMessagingConfig,
  channel: MessagingChannelKind,
): unknown {
  switch (channel) {
    case "discord":
      return config.discord;
    case "feishu":
      return config.feishu;
    case "line":
      return config.line;
    case "mattermost":
      return config.mattermost;
    case "slack":
      return config.slack;
    case "telegram":
      return config.telegram;
    default:
      return undefined;
  }
}

async function promiseWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  operation: string,
): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(
        new Error(`${operation} did not complete within ${formatDuration(timeoutMs)}.`),
      );
    }, timeoutMs);
    if (timeoutHandle.unref) timeoutHandle.unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timeoutHandle);
  }
}

function formatDuration(durationMs: number): string {
  if (durationMs % 1000 === 0) {
    const seconds = durationMs / 1000;
    return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  }
  return `${durationMs} ms`;
}

function streamingResponsesDefaultForChannel(
  config: DesktopMessagingConfig,
  channel: MessagingChannelKind,
): boolean {
  switch (channel) {
    case "discord":
      return config.discord?.streamingResponses ?? false;
    case "mattermost":
      return config.mattermost?.streamingResponses ?? false;
    case "slack":
      return config.slack?.streamingResponses ?? false;
    case "telegram":
      return config.telegram?.streamingResponses ?? false;
    case "feishu":
      return config.feishu?.streamingResponses ?? false;
    // LINE has no message-edit API, so it never streams — the `default` false
    // is correct for it (there is no LINE streaming setting).
    default:
      return false;
  }
}

function definedCredentialMetadata(
  metadata: MessagingCredentialMetadata,
): MessagingCredentialMetadata {
  return {
    ...(metadata.account !== undefined ? { account: metadata.account } : {}),
    ...(metadata.detail !== undefined ? { detail: metadata.detail } : {}),
  };
}

function degradationTimerKey(
  platform: MessagingChannelKind,
  key: string,
): string {
  return `${platform}\0${key}`;
}

function degradationExpiresAt(
  reason: MessagingDegradationReason,
): number | undefined {
  return "expiresAt" in reason ? reason.expiresAt : undefined;
}

/**
 * The scope a rate-limit health reason describes. A bot-wide limit
 * (`appliesTo: "bucket"`) covers every conversation in the bucket, so it is
 * keyed and labelled by the bucket, not by the conversation that got the 429.
 */
function rateLimitHealthScope(info: MessagingRateLimitInfo): MessagingDeliveryScope {
  const bucketId = info.scope.bucketId;
  if (info.appliesTo !== "bucket" || !bucketId) {
    return info.scope;
  }
  return {
    platform: info.scope.platform,
    id: `bucket:${bucketId}`,
    kind: "global",
    label: "all conversations",
    bucketId,
  };
}

function sanitizeDeliveryScope(
  scope: MessagingDeliveryScope,
): MessagingDeliveryScope {
  return {
    ...scope,
    label: clipStatusText(scope.label),
    bucketId: clipStatusText(scope.bucketId),
  };
}

function describeDeliveryBudgetTarget(
  event: MessagingControllerDeliveryBudgetEvent,
  localThreadTitle?: string,
): string {
  const pieces: string[] = [];
  if (event.conversation) {
    pieces.push(`conversation ${shortIdentifier(describeConversation(event.conversation), 80)}`);
  } else if (event.bindingId) {
    pieces.push(`binding ${shortIdentifier(event.bindingId)}`);
  }
  if (localThreadTitle) {
    pieces.push(`thread ${shortIdentifier(localThreadTitle, 48)}`);
  } else if (event.threadId) {
    pieces.push(`thread ${shortIdentifier(event.threadId)}`);
  }
  if (event.scope && !event.conversation) {
    pieces.push(`${event.scope.kind} ${shortIdentifier(event.scope.label ?? event.scope.id, 48)}`);
  }
  return pieces.length > 0 ? ` for ${pieces.join(", ")}` : "";
}

function deliveryBudgetTargetKey(
  event: MessagingControllerDeliveryBudgetEvent,
): string {
  const pieces: string[] = [];
  if (event.bindingId) {
    pieces.push(`binding:${encodeURIComponent(event.bindingId)}`);
  }
  if (event.threadId) {
    pieces.push(`thread:${encodeURIComponent(event.threadId)}`);
  }
  return pieces.length > 0 ? pieces.join("|") : "scope";
}

function shortIdentifier(value: string, maxLength = 24): string {
  const normalized = clipStatusText(value) ?? value;
  if (normalized.length <= maxLength) {
    return normalized;
  }
  const prefixLength = Math.max(10, Math.ceil((maxLength - 3) * 0.6));
  const suffixLength = Math.max(8, maxLength - 3 - prefixLength);
  return `${normalized.slice(0, prefixLength)}...${normalized.slice(-suffixLength)}`;
}

function clipStatusText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const normalized = replaceAsciiControlCharacterRuns(value).trim();
  return normalized.length > 160 ? `${normalized.slice(0, 157)}...` : normalized;
}

function replaceAsciiControlCharacterRuns(value: string): string {
  let result = "";
  let replacingControlRun = false;
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    const isControl = codePoint <= 0x1f || codePoint === 0x7f;
    if (isControl) {
      if (!replacingControlRun) {
        result += " ";
      }
      replacingControlRun = true;
      continue;
    }
    replacingControlRun = false;
    result += character;
  }
  return result;
}

function describeConversation(
  conversation: MessagingChannelRef["conversation"],
): string {
  const pieces = [
    conversation.ancestorTitle,
    conversation.parentTitle,
    conversation.title,
  ].filter((piece): piece is string => Boolean(piece));
  return pieces.length > 0 ? pieces.join(" / ") : conversation.id;
}

function describeRejectedConversation(
  platform: MessagingChannelKind,
  conversation: MessagingChannelRef["conversation"],
): string {
  const description = describeConversation(conversation);
  if (
    platform === "slack"
    && conversation.kind !== "dm"
    && conversation.isDirectMessage !== true
  ) {
    return description.startsWith("#") ? description : `#${description}`;
  }
  return description;
}

function isActionableRejectedInbound(
  event: MessagingAuthorizationRejection,
): boolean {
  if (
    event.channel.conversation.kind === "dm"
    || event.channel.conversation.isDirectMessage === true
  ) {
    return true;
  }
  if (event.kind === "text" || event.kind === "media") {
    return event.botMention === true;
  }
  return true;
}

/**
 * Operator-legible name for a delivery priority. The raw tokens
 * (`critical_interactive`, `stream_partial`, …) are internal scheduling labels;
 * Messaging Activity rows should say what an operator recognizes. Notably an
 * approval/questionnaire delayed or dropped by the budget reads as
 * "approval / interactive prompt" so a starved approval surfaces a clear reason
 * instead of an opaque token (or nothing at all).
 */
function describeDeliveryPriority(priority: MessagingDeliveryPriority): string {
  switch (priority) {
    case "critical_interactive":
      return "approval / interactive prompt";
    case "final_turn":
      return "final response";
    case "user_command":
      return "command reply";
    case "routine_status":
      return "status update";
    case "tool_progress":
      return "tool progress";
    case "stream_partial":
      return "streaming update";
    default:
      return priority;
  }
}

function formatDurationForStatus(durationMs: number): string {
  const seconds = Math.max(0, Math.ceil(durationMs / 1000));
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.ceil(seconds / 60);
  return `${minutes}m`;
}

function settledThreadIdsFromRemoteEvent(event: AgentEvent): string[] {
  const n = event.notification;
  if (n.method === "thread/settled/updated") {
    const params = n.params as { threadId?: unknown; threadIds?: unknown; settledAt?: unknown };
    if (params?.settledAt === undefined) return [];
    const batch = Array.isArray(params.threadIds)
      ? params.threadIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    return batch.length > 0 ? batch : (typeof params.threadId === "string" && params.threadId ? [params.threadId] : []);
  }
  if (n.method === "navigation/invalidated") {
    const params = n.params as { sourceMethod?: unknown; threadId?: unknown; threadIds?: unknown; settled?: unknown };
    if (params?.sourceMethod !== "thread/settled/updated" || params?.settled !== true) return [];
    const batch = Array.isArray(params.threadIds)
      ? params.threadIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    return batch.length > 0 ? batch : (typeof params.threadId === "string" && params.threadId ? [params.threadId] : []);
  }
  return [];
}

/** Reading an owner cannot construct an unwired messaging runtime. */
export function getDesktopMessagingRuntime(): DesktopMessagingRuntime {
  if (!runtime) throw new Error("getDesktopMessagingRuntime is unavailable before startOwnerServices().");
  return runtime;
}
