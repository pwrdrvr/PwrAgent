import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { SocketModeClient } from "@slack/socket-mode";
import { SlackSocketDiagnostics } from "./slack-socket-diagnostics";
import type {
  AgentSessionStoppedEvent,
  AgentSessionTitleChangedEvent,
} from "@slack/types";
import {
  WebClient,
  type AgentsSessionsRenameResponse,
  type AgentsSessionsSetStatusResponse,
} from "@slack/web-api";
import type {
  MessagingActorIdentity,
  MessagingAdapterState,
  MessagingAdapterAuthorizationUpdate,
  MessagingAdapterRenderingPreferencesUpdate,
  MessagingAuthorizationMode,
  MessagingChannelUserAccessMode,
  MessagingDmAccessMode,
  MessagingGroupDmAccessMode,
  MessagingAttachmentDescriptor,
  MessagingAttachmentDownloadRequest,
  MessagingAttachmentDownloadResult,
  MessagingCallbackHandleRecord,
  MessagingCallbackHandleStore,
  MessagingCapabilityProfile,
  MessagingRateLimitCarryover,
  MessagingDirectoryActor,
  MessagingDirectorySearchRequest,
  MessagingDirectorySearchResult,
  MessagingChannelRef,
  MessagingClientRateLimitStrategy,
  MessagingConversationKind,
  MessagingConversationTitleSupportRequest,
  MessagingConversationTitleUpdateRequest,
  MessagingConversationTitleUpdateResult,
  MessagingDeliveryResult,
  MessagingDeliveryScope,
  MessagingInboundEvent,
  MessagingInboundReceipt,
  MessagingInboundRejectedListener,
  MessagingJsonValue,
  MessagingManagedConversationCreateRequest,
  MessagingManagedConversationCreateResult,
  MessagingManagedConversationRightsRequest,
  MessagingManagedConversationRightsResult,
  MessagingPrivateConversationResolveRequest,
  MessagingPrivateConversationResolveResult,
  MessagingRateLimitBucket,
  MessagingRateLimitInfo,
  MessagingRejectedInboundEvent,
  MessagingSurfaceAction,
  MessagingSurfaceIntent,
  MessagingSurfaceRef,
} from "@pwragent/messaging-interface";
import {
  readAttachmentResponse,
  captureMessagingInboundReceipt,
  evictStaleStreamAnchors,
  extractMessagingPairingToken,
  MessagingRateLimitGate,
  SLACK_CHANNEL_AUTHORIZATION_MODE_DEFAULT,
  SLACK_CHANNEL_USER_ACCESS_MODE_DEFAULT,
  SLACK_DM_ACCESS_MODE_DEFAULT,
  SLACK_GROUP_DM_ACCESS_MODE_DEFAULT,
  SLACK_TEAM_AUTHORIZATION_MODE_DEFAULT,
  messagingInlineImageBytes,
  notifyEachListener,
  notifyEachListenerAsync,
} from "@pwragent/messaging-interface";
import type {
  SlackAuthorizedContact,
  SlackMessagingConfig,
} from "./slack-config.ts";
import { buildSlackHomeView, type SlackHomeView } from "./slack-home.ts";
import {
  actionsForSlackIntent,
  buildSlackActionBlocks,
  buildSlackBlocksForIntent,
  clampSlackMessage,
  markdownToSlackMrkdwn,
  splitSlackTextForDelivery,
  textForSlackIntent,
  usesSlackStandardMarkdown,
  type SlackPostBody,
} from "./slack-formatting.ts";
import {
  logSlackInvalidIdentifier,
  validateSlackCallbackHandle,
  validateSlackBotId,
  validateSlackChannelId,
  validateSlackFileId,
  validateSlackMessageTs,
  validateSlackTeamId,
  validateSlackUserId,
} from "./validate-ids.ts";

const SLACK_CALLBACK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SLACK_SIGNED_VALUE_VERSION = 1;
const SLACK_INBOUND_EVENT_DEDUPE_TTL_MS = 5 * 60 * 1000;
const SLACK_INBOUND_EVENT_DEDUPE_MAX = 200;
// `users.list` is Tier 2 (~20 req/min) and returns the whole workspace, so the
// roster is cached and filtered locally instead of re-fetched per keystroke.
const SLACK_DIRECTORY_CACHE_TTL_MS = 10 * 60 * 1000;
const SLACK_DIRECTORY_PAGE_SIZE = 200;
// Bounds a very large workspace: 10 pages x 200 = 2,000 people, past which a
// name search is the wrong interaction anyway.
const SLACK_DIRECTORY_MAX_PAGES = 10;
const SLACK_WORKING_CARD_TOMBSTONE_MAX = 200;
const SLACK_WORKING_CARD_RETRY_MS = 3_000;
const SLACK_WORKING_CARD_STOP_MAX_FAILURES = 3;
const SLACK_AGENT_SESSION_PROCESSING_REFRESH_MS = 45 * 60 * 1000;
const SLACK_AGENT_SESSION_STREAMING_MESSAGES_MAX = 100;
const SLACK_WORKING_CARD_PLAN_TITLES = {
  queued: "Starting work",
  working: "Working on your request",
  waiting: "Waiting for your input",
  completed: "Work completed",
  failed: "Work failed",
} as const;
const SLACK_WORKING_CARD_BUCKETS = {
  start: { method: "chat.startStream", limit: 20 },
  append: { method: "chat.appendStream", limit: 100 },
  stop: { method: "chat.stopStream", limit: 20 },
} as const;

// The bucket workspace used before `auth.test` names the real workspace.
const SLACK_FALLBACK_WORKSPACE_ID = "configured-workspace";

export type SlackProviderLogger = {
  debug?: (message: string, data?: Record<string, unknown>) => void;
  info?: (message: string, data?: Record<string, unknown>) => void;
  warn?: (message: string, data?: Record<string, unknown>) => void;
  error?: (message: string, data?: Record<string, unknown>) => void;
};

export type SlackApi = {
  appendStream?(params: {
    channel: string;
    chunks: SlackStreamChunk[];
    ts: string;
  }): Promise<void>;
  setAssistantThreadStatus?(params: {
    channelId: string;
    loadingMessages?: string[];
    status: string;
    threadTs: string;
  }): Promise<void>;
  setAssistantThreadTitle?(params: {
    channelId: string;
    threadTs: string;
    title: string;
  }): Promise<void>;
  setAgentSessionStatus?(params: {
    channelId: string;
    initiatorUserId?: string;
    status: SlackAgentSessionStatus;
    threadTs: string;
  }): Promise<SlackAgentSessionInfo>;
  renameAgentSession?(params: {
    channelId: string;
    threadTs: string;
    title: string;
  }): Promise<SlackAgentSessionInfo>;
  authTest(): Promise<SlackAuthTestResult>;
  conversationsInfo?(params: { channel: string }): Promise<SlackConversationInfo | undefined>;
  /** Bounded membership check for an explicitly selected retained destination. */
  conversationHasMember?(params: { channel: string; userId: string }): Promise<boolean | undefined>;
  conversationsHistory?(params: {
    channel: string;
    limit?: number;
  }): Promise<SlackHistoryMessageInfo[]>;
  conversationsReplies?(params: {
    channel: string;
    limit?: number;
    ts: string;
  }): Promise<SlackThreadMessageInfo[]>;
  getPermalink?(params: {
    channel: string;
    messageTs: string;
  }): Promise<string | undefined>;
  deleteMessage(params: { channel: string; ts: string }): Promise<void>;
  downloadFile(params: { url: string; maxBytes: number; signal?: AbortSignal }): Promise<Uint8Array>;
  filesInfo(params: { file: string }, signal?: AbortSignal): Promise<SlackFileInfo | undefined>;
  postMessage(params: SlackPostBody): Promise<SlackMessageResult>;
  startStream?(params: {
    channel: string;
    chunks: SlackStreamChunk[];
    recipientTeamId?: string;
    recipientUserId?: string;
    taskDisplayMode: "timeline" | "plan";
    threadTs: string;
  }): Promise<SlackMessageResult>;
  stopStream?(params: {
    channel: string;
    chunks?: SlackStreamChunk[];
    sessionStatus?: SlackAgentSessionStatus;
    ts: string;
  }): Promise<void>;
  publishHomeView?(params: {
    userId: string;
    view: SlackHomeView;
  }): Promise<void>;
  updateMessage(params: SlackPostBody & { ts: string }): Promise<SlackMessageResult>;
  uploadFile?(params: {
    channel: string;
    data: Uint8Array;
    filename: string;
    mimeType?: string;
    threadTs?: string;
    title?: string;
  }): Promise<void>;
  usersInfo?(params: { user: string }): Promise<SlackUserInfo | undefined>;
  usersList?(params: {
    cursor?: string;
    limit?: number;
  }): Promise<SlackUserListPage>;
  botsInfo?(params: { bot: string }): Promise<{ name?: string } | undefined>;
};

export type SlackStreamChunk =
  | {
      details?: string;
      id: string;
      status: "pending" | "in_progress" | "complete" | "error";
      title: string;
      type: "task_update";
    }
  | {
      title: string;
      type: "plan_update";
    }
  | {
      text: string;
      type: "markdown_text";
    };

export type SlackUserListPage = {
  members?: SlackUserListMember[];
  responseMetadata?: { nextCursor?: string };
};

export type SlackUserListMember = SlackUserInfo & {
  deleted?: boolean;
  is_app_user?: boolean;
  is_bot?: boolean;
  profile?: SlackUserInfo["profile"] & { bot_id?: string };
};

export type SlackSocketClient = {
  disconnect(): Promise<void>;
  off?(event: string, listener: (payload: unknown) => void): unknown;
  on(event: string, listener: (payload: unknown) => void): unknown;
  removeAllListeners?(event?: string): unknown;
  start(): Promise<unknown>;
};

export type SlackAuthTestResult = {
  bot_id?: string;
  team?: string;
  team_id?: string;
  url?: string;
  user?: string;
  user_id?: string;
};

export type SlackMessageResult = {
  agentSession?: SlackAgentSessionInfo;
  channel?: string;
  ts?: string;
};

export type SlackAgentSessionStatus =
  | "active"
  | "processing"
  | "suspended"
  | "closed";

export type SlackAgentSessionInfo = {
  status?: SlackAgentSessionStatus;
  title?: string;
  warning?: string;
};

export type SlackConversationInfo = {
  is_archived?: boolean;
  is_member?: boolean;
  id?: string;
  name?: string;
  is_im?: boolean;
  is_mpim?: boolean;
};

export type SlackThreadMessageInfo = {
  agentSession?: SlackAgentSessionInfo;
  text?: string;
  ts?: string;
};

export type SlackHistoryMessageInfo = {
  agentSession?: SlackAgentSessionInfo;
  bot_id?: string;
  bot_profile?: { name?: string };
  subtype?: string;
  text?: string;
  ts?: string;
  user?: string;
  username?: string;
};

export type SlackFileInfo = {
  id?: string;
  mimetype?: string;
  name?: string;
  size?: number;
  title?: string;
  url_private?: string;
  url_private_download?: string;
};

export type SlackUserInfo = {
  id?: string;
  name?: string;
  profile?: {
    display_name?: string;
    real_name?: string;
  };
  real_name?: string;
};

type SlackUserProfile = {
  displayName?: string;
  username?: string;
};

type ValidatedSlackAgentSessionIds = {
  channelId: string;
  eventTs: string;
  teamId?: string;
  threadTs: string;
  userId: string;
};

export type SlackProviderAdapter = {
  authorizedActorIds: readonly string[];
  capabilityProfile: MessagingCapabilityProfile;
  channel: "slack";
  clientRateLimitStrategy: MessagingClientRateLimitStrategy;
  resolveDirectConversation?(userId: string): Promise<MessagingPrivateConversationResolveResult>;
  deliver(intent: MessagingSurfaceIntent): Promise<MessagingDeliveryResult>;
  resolveDeliveryScope?(intent: MessagingSurfaceIntent): MessagingDeliveryScope | undefined;
  onRateLimit?(listener: (info: MessagingRateLimitInfo) => void): () => void;
  exportRateLimitCarryover?(): MessagingRateLimitCarryover;
  restoreRateLimitCarryover?(carryover: MessagingRateLimitCarryover): void;
  updateAuthorization?(update: MessagingAdapterAuthorizationUpdate): Promise<void>;
  updateRenderingPreferences?(
    update: MessagingAdapterRenderingPreferencesUpdate,
  ): Promise<void>;
  downloadAttachment(
    request: MessagingAttachmentDownloadRequest,
  ): Promise<MessagingAttachmentDownloadResult>;
  getManagedConversationRights(
    request: MessagingManagedConversationRightsRequest,
  ): Promise<MessagingManagedConversationRightsResult>;
  createManagedConversation(
    request: MessagingManagedConversationCreateRequest,
  ): Promise<MessagingManagedConversationCreateResult>;
  resolvePrivateConversation(
    request: MessagingPrivateConversationResolveRequest,
  ): Promise<MessagingPrivateConversationResolveResult>;
  onInboundRejected?(listener: MessagingInboundRejectedListener): () => void;
  setConversationTitle(
    request: MessagingConversationTitleUpdateRequest,
  ): Promise<MessagingConversationTitleUpdateResult>;
  supportsConversationTitle(
    request: MessagingConversationTitleSupportRequest,
  ): boolean;
  start(listener: (event: MessagingInboundEvent) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
};

export type SlackAdapterOptions = {
  api?: SlackApi;
  callbackHandleStore: MessagingCallbackHandleStore;
  config: SlackMessagingConfig;
  logger?: SlackProviderLogger;
  now?: () => number;
  socketClient?: SlackSocketClient;
};

type SlackSurfaceOpaqueState = {
  channelId?: string;
  messageTimestamps?: string[];
  threadTs?: string;
  ts?: string;
  workingCardKey?: string;
};

type SlackWorkingCardMethod = keyof typeof SLACK_WORKING_CARD_BUCKETS;
type SlackWorkingCardIntent = Extract<
  MessagingSurfaceIntent,
  { kind: "working_card" }
>;
type SlackWorkingCardTask = SlackWorkingCardIntent["card"]["tasks"][number];

type SlackWorkingCardTarget = {
  channelId: string;
  channelRef: MessagingChannelRef;
  threadTs: string;
};

type SlackWorkingCardQueueState = {
  cancelled: boolean;
  deliveredTaskSlots: Map<number, string>;
  fallbackSurface?: MessagingSurfaceRef;
  lastDeliveredPhase?: Extract<
    MessagingSurfaceIntent,
    { kind: "working_card" }
  >["card"]["phase"];
  latest: SlackWorkingCardIntent;
  lastDeliveredSequence: number;
  nativeUnavailable?: boolean;
  nonRateFailureCount: number;
  pumping: boolean;
  retryMethod?: SlackWorkingCardMethod;
  retryTimer?: ReturnType<typeof setTimeout>;
  taskDisplayMode: "timeline" | "plan";
  target: SlackWorkingCardTarget;
  ts?: string;
};

type SlackInboundListener = (event: MessagingInboundEvent) => Promise<void>;

type SlackSocketEnvelope = {
  ack?: (response?: unknown) => Promise<void> | void;
  body?: unknown;
  event?: unknown;
};

type SlackEventsApiBody = {
  event?: unknown;
  team_id?: unknown;
};

type SlackMessageEvent = {
  attachments?: SlackMessageAttachment[];
  bot_id?: string;
  bot_profile?: SlackBotProfile;
  channel?: string;
  channel_type?: string;
  event_ts?: string;
  files?: SlackFileInfo[];
  subtype?: string;
  team?: string;
  text?: string;
  thread_ts?: string;
  ts?: string;
  type: "app_mention" | "message";
  user?: string;
};

type SlackMessageAttachment = {
  fallback?: string;
  text?: string;
  title?: string;
};

type SlackBotProfile = {
  name?: string;
};

type SlackAppHomeOpenedEvent = {
  tab?: "home" | "messages";
  type: "app_home_opened";
  user?: string;
};

type SlackAgentSessionEvent =
  | AgentSessionStoppedEvent
  | AgentSessionTitleChangedEvent;

type SlackBlockActionPayload = {
  actions?: Array<{ action_id?: string; value?: string }>;
  channel?: { id?: string; name?: string };
  container?: { thread_ts?: string; type?: string };
  message?: { ts?: string; thread_ts?: string };
  team?: { id?: string };
  type?: string;
  user?: { id?: string; name?: string; username?: string };
};

type SlackSlashCommandPayload = {
  channel_id?: string;
  channel_name?: string;
  command?: string;
  team_id?: string;
  text?: string;
  thread_ts?: string;
  trigger_id?: string;
  user_id?: string;
  user_name?: string;
};

export class SlackAdapter implements SlackProviderAdapter {
  readonly channel = "slack" as const;
  readonly clientRateLimitStrategy: MessagingClientRateLimitStrategy = "externalized";
  readonly capabilityProfile: MessagingCapabilityProfile = {
    conversationInput: {
      reportsBotMention: true,
    },
    actions: {
      // Slack Block Kit actions blocks allow at most 25 elements.
      // Source: https://docs.slack.dev/reference/block-kit/blocks/actions-block/
      maxActions: 25,
      // Slack does not expose explicit columns, but composing multiple
      // actions blocks gives stable rows. Five matches the existing
      // provider visual budget and keeps rows scannable.
      maxActionsPerRow: 5,
      maxRows: 5,
      // Slack button text max is 75 chars; clients may visually truncate
      // around 30. Source: Slack Block Kit button element reference.
      maxLabelLength: 75,
      supportsStyles: true,
      supportsDisabled: false,
      supportsLayoutHints: true,
      // Slack button `value` max is 2,000 chars.
      // Source: Slack Block Kit button element reference.
      maxCallbackPayloadBytes: 2_000,
    },
    text: {
      // Slack truncates `chat.postMessage` text above 40,000 chars.
      // Source: Slack `chat.postMessage` docs.
      maxLength: 40_000,
      encoding: "characters",
      markdownDialect: "markdown",
      supportsCodeBlocks: true,
      supportsBold: true,
      supportsItalic: true,
      supportsLinks: true,
      supportsInlineCode: true,
      supportsMessageEdit: true,
    },
    inboundAttachments: {
      maxAttachmentCount: 10,
      maxDownloadBytes: 100 * 1024 * 1024,
      supportsDownload: true,
    },
    outboundAttachments: {
      // Slack permits large file uploads, but 100 MB keeps parity with
      // the other providers and desktop attachment defaults.
      maxUploadBytes: 100 * 1024 * 1024,
      supportsFileUpload: true,
      supportsImageUpload: true,
      supportsRemoteImageUrl: true,
    },
    directory: {
      supportsActorSearch: true,
      actorSearchLabel: "Slack directory",
    },
  };
  private authorizedActorIdsValue: string[];

  private readonly api: SlackApi;
  private readonly callbackHandleStore: MessagingCallbackHandleStore;
  private readonly config: SlackMessagingConfig;
  private readonly logger: SlackProviderLogger;
  private readonly now: () => number;
  private readonly signingSecret: string;
  private readonly socketClient: SlackSocketClient | undefined;
  private readonly inboundRejectedListeners = new Set<MessagingInboundRejectedListener>();
  private readonly rateLimitListeners = new Set<(info: MessagingRateLimitInfo) => void>();
  private readonly conversationTitleCache = new Map<string, string | undefined>();
  // Caches whether a channel id is a multi-person DM (mpim / "group DM").
  private readonly conversationGroupDmCache = new Map<string, boolean>();
  private readonly recentInboundMessageEvents = new Map<string, number>();
  private readonly threadTitleCache = new Map<string, string | undefined>();
  private readonly userProfileCache = new Map<string, SlackUserProfile | undefined>();
  // Workspace roster for directory search. Slack offers no user-search
  // endpoint, so the list is fetched whole, cached, and filtered locally.
  private directoryRoster: MessagingDirectoryActor[] | undefined;
  private directoryRosterFetchedAt = 0;
  private directoryRosterInFlight: Promise<MessagingDirectoryActor[]> | undefined;
  private directoryLookupDisabled = false;
  // Conversations with an enabled inbound automation: all senders' messages
  // there are forwarded flagged observedOnly instead of being dropped by the
  // per-user access gate. Pushed by the desktop runtime; empty by default.
  private observedConversationIds = new Set<string>();
  // Bot display names, keyed by B… id. Seeded free from bot_profile on the
  // event when Slack includes it; otherwise lazily via bots.info (cached, and
  // self-disabling on missing_scope like the user-profile lookup above it).
  private readonly botNameCache = new Map<string, string | undefined>();
  private botInfoLookupDisabled = false;
  // Per-stream posted surfaces, keyed by `intent.stream.key`. Slack has no
  // "create-or-edit" primitive, so the first chunk posts a new message and
  // records its `ts` here; later chunks (and the final) edit it in place — the
  // post-new-then-edit pattern Telegram and Discord use. A response longer than
  // the active Slack block limit rolls onto additional anchors (element 1, 2,
  // …); `text` and `renderMode` let us skip re-editing a chunk only when neither
  // its content nor its Slack dialect changed. Cleared when the final stream
  // chunk lands.
  private readonly streamSurfaces = new Map<
    string,
    Array<{
      channelId: string;
      renderMode?: "markdown" | "mrkdwn";
      ts: string;
      threadTs?: string;
      text: string;
    }>
  >();
  private readonly workingCardStreams = new Map<string, SlackWorkingCardQueueState>();
  private readonly workingCardTombstones = new Map<string, number>();
  private readonly workingCardRateLimits: MessagingRateLimitGate;
  private botAccount: string | undefined;
  private botAccountDetail: string | undefined;
  private botId: string | undefined;
  private botUserId: string | undefined;
  private workspaceId: string | undefined;
  private agentSessionStatusDisabled = false;
  private agentSessionRenameDisabled = false;
  private assistantThreadStatusDisabled = false;
  private assistantThreadTitleDisabled = false;
  private readonly agentSessionStatuses = new Map<
    string,
    { signaledAt: number; status: SlackAgentSessionStatus }
  >();
  private conversationInfoLookupDisabled = false;
  private threadInfoLookupDisabled = false;
  private userInfoLookupDisabled = false;
  private listener: SlackInboundListener | undefined;
  private started = false;
  private lifecycleGeneration = 0;
  private socketLifecycleGeneration: number | undefined;
  private socketListenersAttached = false;
  private socketStartPending = false;

  constructor(options: SlackAdapterOptions) {
    this.config = options.config;
    this.logger = options.logger ?? {};
    this.now = options.now ?? Date.now;
    this.workingCardRateLimits = new MessagingRateLimitGate(this.now);
    this.callbackHandleStore = options.callbackHandleStore;
    this.authorizedActorIdsValue = options.config.authorizedActorIds.map(
      (actor) => actor.id,
    );
    this.signingSecret =
      options.config.signingSecret?.trim()
      || options.config.appToken?.trim()
      || options.config.botToken.trim()
      || randomBytes(32).toString("hex");
    this.api = options.api ?? createSlackApi(options.config.botToken);
    this.socketClient =
      options.socketClient
      ?? (options.config.inboundMode === "events"
        ? undefined
        : createSlackSocketClient(options.config.appToken, this.logger));
  }

  get authorizedActorIds(): readonly string[] {
    return this.authorizedActorIdsValue;
  }

  readCredentialMetadata(): { account?: string; detail?: string } | undefined {
    if (!this.botAccount && !this.botAccountDetail) return undefined;
    return {
      ...(this.botAccount ? { account: this.botAccount } : {}),
      ...(this.botAccountDetail ? { detail: this.botAccountDetail } : {}),
    };
  }

  updateObservedConversations(conversationIds: readonly string[]): void {
    this.observedConversationIds = new Set(conversationIds);
  }

  async updateAuthorization(update: MessagingAdapterAuthorizationUpdate): Promise<void> {
    const homeUserIds = new Set([
      ...this.authorizedActorIdsValue,
      ...update.authorizedActorIds,
    ]);
    this.authorizedActorIdsValue = [...update.authorizedActorIds];
    if (update.responseMode !== undefined) {
      this.config.responseMode = update.responseMode;
    }
    if (update.conversationAuthorizationMode !== undefined) {
      this.config.channelAuthorizationMode = update.conversationAuthorizationMode;
    }
    if (update.workspaceAuthorizationMode !== undefined) {
      this.config.teamAuthorizationMode = update.workspaceAuthorizationMode;
    }
    if (update.dmAccessMode !== undefined) {
      this.config.dmAccessMode = update.dmAccessMode;
    }
    if (update.channelUserAccessMode !== undefined) {
      this.config.channelUserAccessMode = update.channelUserAccessMode;
    }
    if (update.groupDmAccessMode !== undefined) {
      this.config.groupDmAccessMode = update.groupDmAccessMode;
    }
    this.config.authorizedActorIds = slackContactsFromIds(
      update.authorizedActorIds,
      this.config.authorizedActorIds,
      update.authorizedActors,
    );
    this.config.authorizedConversationIds = slackContactsFromIds(
      update.authorizedConversationIds ?? [],
      this.config.authorizedConversationIds,
    );
    if (update.conversationResponseModes) {
      const responseModeById = new Map(
        update.conversationResponseModes.map((entry) => [
          entry.conversationId,
          entry.responseMode,
        ]),
      );
      this.config.authorizedConversationIds =
        this.config.authorizedConversationIds.map((contact) => {
          const { responseMode: _discard, ...rest } = contact;
          const responseMode = responseModeById.get(contact.id);
          return responseMode ? { ...rest, responseMode } : rest;
        });
    }
    this.config.authorizedTeamIds = slackContactsFromIds(
      update.authorizedWorkspaceIds ?? [],
      this.config.authorizedTeamIds,
    );
    if (this.started) {
      await this.publishAppHomes([...homeUserIds]);
    }
  }

  async updateRenderingPreferences(
    update: MessagingAdapterRenderingPreferencesUpdate,
  ): Promise<void> {
    if (update.liveWorkingCards !== undefined) {
      this.config.liveWorkingCards = update.liveWorkingCards;
      if (!update.liveWorkingCards) {
        await this.cancelAllWorkingCards();
      }
    }
    if (update.streamingResponses !== undefined) {
      this.config.streamingResponses = update.streamingResponses;
    }
  }

  onInboundRejected(listener: MessagingInboundRejectedListener): () => void {
    this.inboundRejectedListeners.add(listener);
    return () => {
      this.inboundRejectedListeners.delete(listener);
    };
  }

  onRateLimit(listener: (info: MessagingRateLimitInfo) => void): () => void {
    this.rateLimitListeners.add(listener);
    return () => {
      this.rateLimitListeners.delete(listener);
    };
  }

  /** Slack's unexpired Retry-After blocks, for the adapter that replaces this one. */
  exportRateLimitCarryover(): MessagingRateLimitCarryover {
    return { blocks: this.workingCardRateLimits.activeBlocks() };
  }

  restoreRateLimitCarryover(carryover: MessagingRateLimitCarryover): void {
    this.workingCardRateLimits.restoreBlocks(carryover.blocks);
    this.adoptFallbackWorkspaceBuckets();
  }

  resolveDeliveryScope(intent: MessagingSurfaceIntent): MessagingDeliveryScope | undefined {
    if (intent.kind === "working_card") {
      const target = this.resolveTarget(intent);
      const state = this.workingCardStreams.get(intent.card.key);
      const nativeAvailable =
        this.config.liveWorkingCards === true
        && Boolean(target?.threadTs)
        && this.api.startStream !== undefined
        && this.api.appendStream !== undefined
        && this.api.stopStream !== undefined;
      // A terminal fallback is intentionally a no-op. Do not reserve ordinary
      // Slack message capacity or defer the authoritative final response for it.
      if (intent.card.isFinal && (!nativeAvailable || state?.nativeUnavailable)) {
        return undefined;
      }
      if (state?.nativeUnavailable) {
        return target ? this.rateLimitScopeForTarget(target) : undefined;
      }
      if (nativeAvailable) {
        return undefined;
      }
      return target ? this.rateLimitScopeForTarget(target) : undefined;
    }
    const target = this.resolveTarget(intent);
    return target ? this.rateLimitScopeForTarget(target) : undefined;
  }

  async resolveDirectConversation(
    userId: string,
  ): Promise<MessagingPrivateConversationResolveResult> {
    if (!validateSlackUserId(userId).ok) {
      return {
        channel: this.channel,
        outcome: "failed",
        updatedAt: this.now(),
        errorMessage: "Invalid direct-message recipient ID.",
      };
    }
    const conversationId = userId;
    return {
      channel: this.channel,
      conversation: { id: conversationId, kind: "dm", isDirectMessage: true },
      outcome: "resolved",
      updatedAt: this.now(),
    };
  }

  async start(listener: SlackInboundListener): Promise<void> {
    if (this.started) return;
    const lifecycleGeneration = ++this.lifecycleGeneration;
    this.listener = listener;
    const auth = await this.api.authTest();
    if (lifecycleGeneration !== this.lifecycleGeneration) {
      return;
    }
    this.botId = auth.bot_id;
    this.botUserId = auth.user_id;
    this.botAccount = auth.user ?? auth.user_id;
    this.botAccountDetail = auth.team ?? hostFromUrl(auth.url) ?? auth.team_id;
    this.workspaceId = auth.team_id;
    this.adoptFallbackWorkspaceBuckets();

    if (this.config.inboundMode === "events") {
      throw new Error("Slack Events API mode is not implemented yet; use Socket Mode");
    }
    if (!this.socketClient) {
      throw new Error("Slack Socket Mode requires an app token");
    }

    this.socketLifecycleGeneration = lifecycleGeneration;
    this.socketClient.on("slack_event", this.handleSlackEvent);
    this.socketClient.on("interactive", this.handleInteractive);
    this.socketClient.on("slash_commands", this.handleSlashCommand);
    this.socketListenersAttached = true;
    this.socketStartPending = true;
    await this.socketClient.start();
    if (lifecycleGeneration !== this.lifecycleGeneration) {
      await this.stopSocketLifecycle(lifecycleGeneration);
      return;
    }
    this.socketStartPending = false;
    this.started = true;
    // Existing PwrAgent Slack apps may have the Home tab enabled without an
    // `app_home_opened` subscription. Pre-publishing for configured users
    // replaces Slack's indefinite loading state as soon as the adapter starts;
    // the event handler below keeps the view fresh for apps that do subscribe.
    await this.publishAppHomes(this.authorizedActorIdsValue);
    if (lifecycleGeneration !== this.lifecycleGeneration) {
      await this.stopSocketLifecycle(lifecycleGeneration);
    }
  }

  async stop(): Promise<void> {
    this.lifecycleGeneration += 1;
    for (const state of this.workingCardStreams.values()) {
      state.cancelled = true;
      if (state.retryTimer) clearTimeout(state.retryTimer);
    }
    this.workingCardStreams.clear();
    this.workingCardTombstones.clear();
    this.workingCardRateLimits.clear();
    await this.stopSocketLifecycle();
    this.listener = undefined;
  }

  private async stopSocketLifecycle(
    lifecycleGeneration?: number,
  ): Promise<void> {
    if (
      lifecycleGeneration !== undefined
      && this.socketLifecycleGeneration !== lifecycleGeneration
    ) {
      return;
    }
    const socketStartPending = this.socketStartPending;
    const shouldDisconnect =
      this.started
      || this.socketListenersAttached
      || socketStartPending;
    try {
      if (this.socketListenersAttached) {
        this.socketClient?.off?.("slack_event", this.handleSlackEvent);
        this.socketClient?.off?.("interactive", this.handleInteractive);
        this.socketClient?.off?.("slash_commands", this.handleSlashCommand);
        this.socketListenersAttached = false;
      }
      if (shouldDisconnect) {
        await this.socketClient?.disconnect();
      }
    } finally {
      this.started = false;
      if (lifecycleGeneration !== undefined || !socketStartPending) {
        this.socketStartPending = false;
        this.socketLifecycleGeneration = undefined;
      }
    }
  }

  async deliver(intent: MessagingSurfaceIntent): Promise<MessagingDeliveryResult> {
    if (intent.kind === "activity") {
      return await this.deliverActivity(intent);
    }
    const deliveredAt = this.now();
    if (intent.kind === "dismiss") {
      return await this.deliverDismiss(intent);
    }
    if (intent.kind === "stream_update") {
      return await this.deliverStreamUpdate(intent);
    }
    if (intent.kind === "working_card") {
      return await this.deliverWorkingCard(intent);
    }

    const target = this.resolveTarget(intent);
    if (!target) {
      return {
        outcome: "failed",
        channel: this.channel,
        deliveredAt,
        errorMessage: "Slack delivery target is missing",
      };
    }

    const rawText = textForSlackIntent(intent);
    const text = clampSlackMessage(markdownToSlackMrkdwn(rawText));
    const actions = actionsForSlackIntent(intent);
    const callbackRecords: MessagingCallbackHandleRecord[] = [];
    const callbackBuilder = this.buildCallbackValueBuilder({
      records: callbackRecords,
      allowedActorIds: callbackAllowedActorIds(
        intent,
        this.authorizedActorIds[0] ?? "",
      ),
      bindingId: callbackBindingId(intent),
      channelRef: target.channelRef,
      intent,
    });
    const actionBlocks = buildSlackActionBlocks({
      actions,
      buildCallbackValue: callbackBuilder,
      capabilityProfile: this.capabilityProfile,
      layout: intent.actionLayout,
    });
    // Long assistant messages: split into several posts at clean boundaries so
    // neither a 12,000-char standard-Markdown block nor a legacy 3,000-char
    // section block truncates the tail. Remote images render on the final chunk;
    // file attachments and interactive/update surfaces retain the single-post
    // path because their placement and update semantics are more specialized.
    if (
      intent.kind === "message" &&
      (actionBlocks?.length ?? 0) === 0 &&
      intent.delivery?.mode !== "update" &&
      !intent.parts.some((part) => part.type === "file")
    ) {
      const chunks = splitSlackTextForDelivery(intent, rawText);
      if (chunks.length > 1) {
        return await this.deliverChunkedTextMessage({ intent, target, chunks });
      }
    }
    const blocks = buildSlackBlocksForIntent({
      actionBlocks,
      intent,
      text: rawText,
    });
    if (blocks.length > 50) {
      return {
        channel: this.channel,
        deliveredAt,
        outcome: "failed",
        errorMessage: "Slack content exceeds the message block limit.",
      };
    }
    const pickerFallbackText =
      (
        intent.kind === "thread_picker"
        || intent.kind === "project_picker"
        || intent.kind === "single_select"
        || intent.kind === "multi_select"
      )
        ? intent.fallbackText
        : undefined;
    const body: SlackPostBody = {
      channel: target.channelId,
      text:
        (pickerFallbackText
          ? clampSlackMessage(markdownToSlackMrkdwn(pickerFallbackText))
          : text)
        || intent.fallbackText
        || "PwrAgent",
      ...(blocks.length > 0 ? { blocks } : {}),
      ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
      ...(target.threadTs && intent.delivery?.broadcastThreadReply
        ? { reply_broadcast: true }
        : {}),
      unfurl_links: false,
      unfurl_media: false,
    };

    let deliveredSideEffects = false;
    try {
      const updated =
        intent.delivery?.mode === "update" && target.ts
          ? await this.api.updateMessage({ ...body, ts: target.ts })
          : undefined;
      const result = updated ?? (await this.api.postMessage(body));
      const channelId = result.channel ?? target.channelId;
      const ts = result.ts ?? target.ts;
      if (target.threadTs) {
        this.rememberAgentSession(channelId, target.threadTs, result.agentSession);
      }
      deliveredSideEffects = true;
      if (!ts) {
        return {
          outcome: "failed",
          channel: this.channel,
          deliveredAt: this.now(),
          errorMessage: "Slack did not return a message timestamp",
        };
      }

      // Posting to a user ID returns Slack's native DM ID. Persist handles
      // only after that destination is known, without requiring im:write.
      for (const record of callbackRecords) {
        const channelRef: MessagingChannelRef = {
          ...record.channel,
          conversation: { ...record.channel.conversation, id: channelId },
        };
        await this.callbackHandleStore.upsertCallbackHandle({
          ...record,
          id: slackCallbackRecordId(record.handle, { bindingId: record.bindingId, channelRef }),
          channel: channelRef,
        });
      }

      // Uploads follow the reply destination. A channel reply timestamp is not
      // a thread destination; using it here hides attachments under the reply.
      await this.uploadOutboundFiles({
        channelId,
        intent,
        threadTs: target.threadTs,
      });

      return {
        outcome: updated ? "updated" : "presented",
        channel: this.channel,
        deliveredAt: this.now(),
        continuation: slackReplyContinuation({
          channelId,
          channelRef: target.channelRef,
          rootTs: target.threadTs ?? ts,
        }),
        surface: {
          channel: this.channel,
          id: ts,
          state: {
            opaque: {
              channelId,
              ts,
              ...(target.threadTs ? { threadTs: target.threadTs } : {}),
            },
          },
        },
      };
    } catch (error) {
      const rateLimit = this.emitRateLimitFromError(error, target, {
        retryable: !deliveredSideEffects,
      });
      return {
        outcome: "failed",
        channel: this.channel,
        deliveredAt: this.now(),
        errorMessage: error instanceof Error ? error.message : String(error),
        ...(rateLimit ? { rateLimit } : {}),
      };
    }
  }

  async downloadAttachment(
    request: MessagingAttachmentDownloadRequest,
  ): Promise<MessagingAttachmentDownloadResult> {
    const opaque = readSlackAttachmentState(request.attachment.state);
    let file = opaque;
    if (!file?.url && request.attachment.id) {
      const validation = validateSlackFileId(request.attachment.id);
      if (!validation.ok) {
        throw new Error(`Invalid Slack file id: ${validation.reason}`);
      }
      const info = await this.api.filesInfo({ file: request.attachment.id }, request.signal);
      file = {
        fileId: info?.id ?? request.attachment.id,
        mimeType: info?.mimetype,
        name: info?.name ?? info?.title,
        size: info?.size,
        url: info?.url_private_download ?? info?.url_private,
      };
    }
    if (!file?.url) {
      throw new Error("Slack attachment is missing a private download URL");
    }
    const data = await this.api.downloadFile({
      signal: request.signal,
      url: file.url,
      maxBytes: request.maxBytes,
    });
    return {
      data,
      fileName: file.name ?? request.attachment.name,
      mimeType: file.mimeType ?? request.attachment.mimeType,
      sizeBytes: file.size ?? data.byteLength,
    };
  }

  async setConversationTitle(
    request: MessagingConversationTitleUpdateRequest,
  ): Promise<MessagingConversationTitleUpdateResult> {
    const target = slackAgentSessionTarget(request.channel, request.routingState);
    // Slack caps an Agent Session title at 200 characters and rejects the
    // whole call above it, so clamp on the way out the way the Discord and
    // Telegram adapters do. Callers upstream only collapse whitespace.
    const requestedTitle = normalizeSlackAgentSessionTitle(request.title);
    if (!target || !requestedTitle) {
      return {
        channel: this.channel,
        conversation: request.channel.conversation,
        outcome: "unsupported",
        title: request.title,
        updatedAt: this.now(),
      };
    }

    try {
      if (this.api.renameAgentSession && !this.agentSessionRenameDisabled) {
        try {
          const session = await this.api.renameAgentSession({
            channelId: target.channelId,
            threadTs: target.threadTs,
            title: requestedTitle,
          });
          const title = normalizeSlackAgentSessionTitle(session.title)
            ?? requestedTitle;
          this.threadTitleCache.set(
            slackAgentSessionKey(target.channelId, target.threadTs),
            title,
          );
          return {
            channel: this.channel,
            conversation: { ...request.channel.conversation, title },
            outcome: "updated",
            title,
            updatedAt: this.now(),
          };
        } catch (error) {
          if (!isSlackAgentSessionsUnsupportedError(error)) {
            throw error;
          }
          if (isSlackAgentSessionsCapabilityMissing(error)) {
            this.agentSessionRenameDisabled = true;
          }
          this.logger.warn?.("slack agent session rename unavailable; using compatibility bridge", {
            reason: slackErrorReason(error),
          });
        }
      }

      if (!this.api.setAssistantThreadTitle || this.assistantThreadTitleDisabled) {
        return {
          channel: this.channel,
          conversation: request.channel.conversation,
          outcome: "unsupported",
          title: request.title,
          updatedAt: this.now(),
        };
      }
      try {
        await this.api.setAssistantThreadTitle({
          channelId: target.channelId,
          threadTs: target.threadTs,
          title: requestedTitle,
        });
      } catch (error) {
        if (!isSlackAssistantThreadUnsupportedError(error)) {
          throw error;
        }
        this.assistantThreadTitleDisabled = true;
        return {
          channel: this.channel,
          conversation: request.channel.conversation,
          outcome: "unsupported",
          title: request.title,
          updatedAt: this.now(),
        };
      }
      this.threadTitleCache.set(
        slackAgentSessionKey(target.channelId, target.threadTs),
        requestedTitle,
      );
      return {
        channel: this.channel,
        conversation: {
          ...request.channel.conversation,
          title: requestedTitle,
        },
        outcome: "updated",
        title: requestedTitle,
        updatedAt: this.now(),
      };
    } catch (error) {
      return {
        channel: this.channel,
        conversation: request.channel.conversation,
        errorMessage: error instanceof Error ? error.message : String(error),
        outcome: "failed",
        title: request.title,
        updatedAt: this.now(),
      };
    }
  }

  supportsConversationTitle(
    request: MessagingConversationTitleSupportRequest,
  ): boolean {
    const agentRenameAvailable =
      typeof Reflect.get(this.api, "renameAgentSession") === "function";
    const assistantTitleAvailable =
      typeof Reflect.get(this.api, "setAssistantThreadTitle") === "function";
    const hasRenameApi =
      (agentRenameAvailable && !this.agentSessionRenameDisabled)
      || (assistantTitleAvailable
        && !this.assistantThreadTitleDisabled);
    return hasRenameApi
      && slackAgentSessionTarget(request.channel, request.routingState) !== undefined;
  }

  async getManagedConversationRights(
    request: MessagingManagedConversationRightsRequest,
  ): Promise<MessagingManagedConversationRightsResult> {
    const conversation = request.channel.conversation;
    const target = slackManagedThreadTarget(request.channel, request.routingState);
    const supported = target !== undefined;
    return {
      channel: this.channel,
      conversation,
      operations: [
        {
          operation: "create_child",
          supported,
          ...(!supported
            ? {
                reason: conversation.kind === "thread"
                  ? "Slack does not support nested threads"
                  : "the source message timestamp is unavailable",
              }
            : {}),
        },
      ],
      outcome: supported ? "ok" : "unsupported",
      updatedAt: this.now(),
    };
  }

  async authorizeRetainedSource(event: MessagingInboundEvent, verifyAccess = true): Promise<boolean | undefined> {
    if (event.channel.channel !== this.channel || event.actor.isBot) return false;
    const state = readSlackAdapterState(event.routingState);
    // A fresh channel lookup establishes current bot access and the actual DM
    // shape; do not reuse a months-old metadata cache as authorization.
    try {
      const isGroupDm = await this.resolveIsGroupDm({ channelId: event.channel.conversation.id });
      if (this.authorizeInbound({
        actor: event.actor,
        channel: event.channel,
        kind: "command",
        teamId: event.channel.conversation.workspaceId ?? state?.teamId,
        isGroupDm,
        reportRejection: false,
        routingState: event.routingState,
      }) !== true) return false;
      if (!verifyAccess) return true;
      if (!this.api.conversationsInfo) return undefined;
      const info = await this.api.conversationsInfo({ channel: event.channel.conversation.id });
      if (!info) return undefined;
      if (info.is_archived) return false;
      if (info.is_im) return true;
      if (info.is_member === false) return false;
      return await this.api.conversationHasMember?.({ channel: event.channel.conversation.id, userId: event.actor.platformUserId });
    } catch {
      return undefined;
    }
  }

  retainedSourceConnectionId(): string | undefined {
    return this.workspaceId && (this.botId || this.botUserId)
      ? `${this.workspaceId}:${this.botId ?? this.botUserId}` : undefined;
  }

  isAuthorizedNoticeDestination(channel: MessagingChannelRef): boolean {
    if (channel.channel !== this.channel) return false;
    const conversation = channel.conversation;
    if (conversation.kind === "dm" || conversation.isDirectMessage) return slackDmAccessMode(this.config) !== "none";
    const groupDm = this.conversationGroupDmCache.get(conversation.id);
    if (groupDm === true) return slackGroupDmAccessMode(this.config) !== "none";
    const listed = this.config.authorizedConversationIds?.some((contact) => contact.id === conversation.id) === true;
    // An old G-prefixed conversation can be a private channel or a group DM.
    if (groupDm === undefined && conversation.id.startsWith("G") && !listed) return false;
    return slackChannelUserAccessMode(this.config) !== "none"
      && (slackTeamAuthorizationMode(this.config) === "allow_all"
        || this.config.authorizedTeamIds?.some((team) => team.id === conversation.workspaceId) === true)
      && (slackChannelAuthorizationMode(this.config) === "allow_all" || listed);
  }

  async createManagedConversation(
    request: MessagingManagedConversationCreateRequest,
  ): Promise<MessagingManagedConversationCreateResult> {
    const target = slackManagedThreadTarget(request.parent, request.routingState);
    if (!target) {
      return {
        channel: this.channel,
        errorMessage: request.parent.conversation.kind === "thread"
          ? "Slack does not support nested threads."
          : "Slack thread creation needs the source message timestamp.",
        outcome: "unsupported",
        updatedAt: this.now(),
      };
    }
    // Slack has no separate create-thread API. A thread exists when the first
    // reply is posted, so return routing for the source message and let the
    // controller's initial status delivery materialize it through thread_ts.
    return {
      channel: this.channel,
      conversation: {
        id: target.channelId,
        kind: "thread",
        ...(request.parent.conversation.kind === "dm"
          || request.parent.conversation.isDirectMessage === true
          ? { isDirectMessage: true }
          : {}),
        parentId: target.threadTs,
        parentConversationId: request.parent.conversation.id,
        ...(request.parent.conversation.workspaceId
          ? { workspaceId: request.parent.conversation.workspaceId }
          : {}),
        ...(request.parent.conversation.title
          ? { parentTitle: request.parent.conversation.title }
          : {}),
        title: request.title,
      },
      outcome: "created",
      routingState: {
        opaque: {
          channelId: target.channelId,
          ...(target.teamId ? { teamId: target.teamId } : {}),
          threadTs: target.threadTs,
        },
      },
      updatedAt: this.now(),
    };
  }

  async resolvePrivateConversation(
    request: MessagingPrivateConversationResolveRequest,
  ): Promise<MessagingPrivateConversationResolveResult> {
    const validation = validateSlackUserId(request.actor.platformUserId);
    if (!validation.ok) {
      logSlackInvalidIdentifier({
        field: "user_id",
        logger: this.logger,
        reason: validation.reason,
        value: request.actor.platformUserId,
      });
      return {
        channel: this.channel,
        errorMessage: "Slack private delivery requires a valid user ID.",
        outcome: "failed",
        updatedAt: this.now(),
      };
    }
    if (request.actor.isBot) {
      return {
        channel: this.channel,
        errorMessage: "Slack private delivery is not available for bot actors.",
        outcome: "unsupported",
        updatedAt: this.now(),
      };
    }
    if (request.replyContinuationRequired) {
      const dmMode = slackDmAccessMode(this.config);
      const actorAuthorized = this.authorizedActorIds.includes(
        request.actor.platformUserId,
      );
      if (
        dmMode === "none"
        || (dmMode === "authorized_users" && !actorAuthorized)
      ) {
        return {
          channel: this.channel,
          errorMessage:
            "Slack DM access policy does not allow this user to reply to the private response.",
          outcome: "unsupported",
          updatedAt: this.now(),
        };
      }
    }
    return {
      channel: this.channel,
      conversation: {
        id: request.actor.platformUserId,
        isDirectMessage: true,
        kind: "dm",
        ...(request.source.conversation.workspaceId
          ? { workspaceId: request.source.conversation.workspaceId }
          : {}),
        ...(request.actor.displayName || request.actor.username
          ? { title: request.actor.displayName ?? request.actor.username }
          : {}),
      },
      outcome: "resolved",
      routingState: {
        opaque: {
          channelId: request.actor.platformUserId,
          ...(request.source.conversation.workspaceId
            ? { teamId: request.source.conversation.workspaceId }
            : {}),
        },
      },
      updatedAt: this.now(),
    };
  }

  private readonly handleSlackEvent = async (payload: unknown): Promise<void> => {
    const envelope = payload as SlackSocketEnvelope;
    const body = envelope.body as SlackEventsApiBody | undefined;
    const event = (envelope.event ?? body?.event) as
      | SlackMessageEvent
      | SlackAppHomeOpenedEvent
      | SlackAgentSessionEvent
      | undefined;
    const receipt = captureMessagingInboundReceipt(
      this.now(),
      event && (event.type === "message" || event.type === "app_mention")
        ? slackTimestampToMs(event.ts ?? event.event_ts)
        : undefined,
    );
    await envelope.ack?.();
    if (event?.type === "app_home_opened") {
      if (!event.tab || event.tab === "home") {
        await this.publishAppHome(event.user);
      }
      return;
    }
    if (event?.type === "agent_session_stopped") {
      await this.handleAgentSessionStopped(event, body?.team_id, receipt);
      return;
    }
    if (event?.type === "agent_session_title_changed") {
      await this.handleAgentSessionTitleChanged(event, body?.team_id, receipt);
      return;
    }
    if (!event || (event.type !== "message" && event.type !== "app_mention")) {
      return;
    }
    await this.handleMessageEvent(event, body?.team_id ?? event.team, receipt);
  };

  private async handleAgentSessionStopped(
    event: AgentSessionStoppedEvent,
    envelopeTeamId?: unknown,
    receipt: MessagingInboundReceipt = captureMessagingInboundReceipt(this.now()),
  ): Promise<void> {
    if (!this.listener) return;
    const ids = this.validateAgentSessionEventIds({
      channelId: event.channel,
      eventTs: event.event_ts,
      teamId: envelopeTeamId,
      threadTs: event.thread_ts,
      userId: event.user,
    });
    if (!ids) return;
    // Diagnostic correlation data, never the authority for which turn to
    // stop. Malformed or oversized values are dropped individually; they
    // must never discard the operator's Stop press.
    const streamingMessageTimestamps =
      this.readAgentSessionStreamingMessageTimestamps(
        event.streaming_message_ts,
      );
    // Slack has already moved the session out of its previous state, so the
    // local mirror is stale by definition. Drop it, or the controller's
    // stop-denied / stop-failed repair signal dedupes away against it.
    this.agentSessionStatuses.delete(
      slackAgentSessionKey(ids.channelId, ids.threadTs),
    );

    const { actor, channel, routingState } = this.minimalAgentSessionContext(ids);
    const authorization = this.authorizeInbound({
      actor,
      channel,
      kind: "callback",
      isGroupDm: await this.resolveIsGroupDm({ channelId: ids.channelId }),
      reportRejection: true,
      routingState,
      teamId: ids.teamId,
    });
    if (authorization !== true) return;

    const sourceSurface: MessagingSurfaceRef = {
      channel: this.channel,
      id: ids.threadTs,
      state: routingState,
    };
    await this.listener({
      id: this.newEventId("slack-agent-session-stopped"),
      kind: "callback",
      actionId: "status:stop",
      actor,
      channel,
      interaction: sourceSurface,
      sourceSurface,
      receivedAt: receipt.receivedAt,
      routingState,
      value: {
        source: "agent_session_stopped",
        streamingMessageTimestamps,
      },
    });
    this.enrichAgentSessionContext(ids);
  }

  private async handleAgentSessionTitleChanged(
    event: AgentSessionTitleChangedEvent,
    envelopeTeamId?: unknown,
    receipt: MessagingInboundReceipt = captureMessagingInboundReceipt(this.now()),
  ): Promise<void> {
    const ids = this.validateAgentSessionEventIds({
      channelId: event.channel,
      eventTs: event.event_ts,
      teamId: event.team_id ?? envelopeTeamId,
      threadTs: event.thread_ts,
      userId: event.user,
    });
    if (!ids) return;
    const title = normalizeSlackAgentSessionTitle(event.title);
    if (!title) return;
    if (!this.listener) return;

    const { actor, channel, routingState } = this.minimalAgentSessionContext(ids);
    const authorization = this.authorizeInbound({
      actor,
      channel,
      kind: "lifecycle",
      isGroupDm: await this.resolveIsGroupDm({ channelId: ids.channelId }),
      reportRejection: false,
      routingState,
      teamId: ids.teamId,
    });
    if (authorization !== true) return;
    // Cached only after authorization: a rejected event must not leave a
    // title behind for `lookupSlackThreadTitle` to hand to every later read.
    this.threadTitleCache.set(
      slackAgentSessionKey(ids.channelId, ids.threadTs),
      title,
    );
    await this.listener({
      id: this.newEventId("slack-agent-session-title-changed"),
      kind: "lifecycle",
      actor,
      channel: {
        ...channel,
        conversation: {
          ...channel.conversation,
          title,
        },
      },
      lifecycle: "metadata_changed",
      receivedAt: receipt.receivedAt,
      routingState,
    });
    this.enrichAgentSessionContext(ids);
  }

  private async publishAppHomes(userIds: readonly string[]): Promise<void> {
    const homeUserIds = [...new Set(userIds)].filter(
      (userId) => !validateSlackBotId(userId).ok,
    );
    await Promise.all(
      homeUserIds.map(
        async (userId) => await this.publishAppHome(userId),
      ),
    );
  }

  private async publishAppHome(userId: unknown): Promise<void> {
    if (!this.api.publishHomeView) return;
    const validation = validateSlackUserId(userId);
    if (!validation.ok) {
      logSlackInvalidIdentifier({
        field: "user_id",
        logger: this.logger,
        reason: validation.reason,
        value: userId,
      });
      return;
    }
    try {
      await this.api.publishHomeView({
        userId: userId as string,
        view: buildSlackHomeView({
          config: this.config,
          userId: userId as string,
        }),
      });
    } catch (error) {
      this.logger.warn?.("slack App Home publish failed", {
        reason: slackErrorReason(error),
      });
    }
  }

  private readonly handleInteractive = async (payload: unknown): Promise<void> => {
    const receipt = captureMessagingInboundReceipt(this.now());
    const envelope = payload as SlackSocketEnvelope;
    await envelope.ack?.();
    await this.handleBlockAction(envelope.body as SlackBlockActionPayload, receipt);
  };

  private readonly handleSlashCommand = async (payload: unknown): Promise<void> => {
    const receipt = captureMessagingInboundReceipt(this.now());
    const envelope = payload as SlackSocketEnvelope;
    await envelope.ack?.();
    await this.handleSlashPayload(envelope.body as SlackSlashCommandPayload, receipt);
  };

  private async handleMessageEvent(
    event: SlackMessageEvent,
    teamId?: unknown,
    receipt: MessagingInboundReceipt = captureMessagingInboundReceipt(this.now()),
  ): Promise<void> {
    if (!this.listener) return;
    if (
      (this.botId && event.bot_id === this.botId) ||
      (this.botUserId && event.user === this.botUserId)
    ) {
      return;
    }
    // "bot_message" is the subtype classic app integrations (Spinnaker,
    // Datadog, PagerDuty) post with — exactly the senders inbound automations
    // exist to watch. The subtype gate is for channel noise (joins, edits,
    // deletes), not for authored messages. Our own bot is already excluded by
    // the identity check above, so loops stay impossible.
    if (
      event.subtype
      && event.subtype !== "file_share"
      && event.subtype !== "bot_message"
    ) {
      return;
    }

    const ids = this.validateInboundMessageIds({
      botId: event.bot_id,
      channelId: event.channel,
      teamId,
      userId: event.user,
      ts: event.ts ?? event.event_ts,
    });
    if (!ids) return;
    if (this.isDuplicateMessageEvent(event, ids)) return;

    const actor = ids.botId
      ? await this.actorForSlackBot(ids.botId, event.bot_profile?.name)
      : await this.actorForSlackUser(ids.userId);
    const channel = await this.channelRefForSlack({
      channelId: ids.channelId,
      channelName: undefined,
      channelType: event.channel_type,
      peerTitle: actor.displayName ?? actor.username,
      teamId: ids.teamId,
      threadTs: event.thread_ts,
      ts: ids.ts,
    });
    const routingState = this.routingStateForChannel(channel, {
      teamId: ids.teamId,
      ts: ids.ts,
    });
    // Classic app messages carry their content in attachments (title/text)
    // with an empty top-level text — "Pipeline failed for CATALOGAPI" lives
    // there. Fold it in so text filters and automation prompts see what the
    // operator sees in Slack.
    const rawText = [event.text ?? "", slackAttachmentText(event.attachments)]
      .filter((part) => part.length > 0)
      .join("\n");
    const strippedText = stripBotMention(rawText, this.botUserId);
    // Slack's app_mention event is the authoritative addressed-to-us signal.
    // Also inspect message text because Slack can deliver the same post as both
    // app_mention and message, and either copy may win our deduplication race.
    const isMention = event.type === "app_mention" || strippedText !== rawText;
    const text = strippedText.trim();
    const isPairingMessage = Boolean(extractMessagingPairingToken(rawText));
    const command = isMention && text.length === 0
      ? { command: "help", args: [] }
      : parseCommand(text);
    const kind = command ? "command" : event.files?.length ? "media" : "text";

    const isGroupDm = await this.resolveIsGroupDm({
      channelId: ids.channelId,
      channelType: event.channel_type,
    });

    // Ambient group-DM messages are observable by automations, but must not
    // enter ordinary bound-thread input without an explicit invocation.
    const ambientGroupDm = isGroupDm && !isMention && !command && !isPairingMessage;

    const authorization = this.authorizeInbound({
      actor,
      botMention: isMention,
      channel,
      kind,
      isGroupDm,
      pairing: isPairingMessage,
      reportRejection:
        isMention
        || Boolean(command)
        || channel.conversation.kind === "dm"
        || channel.conversation.isDirectMessage === true,
      routingState,
      teamId: ids.teamId,
    });
    if (authorization === false) return;
    const observedOnly = authorization === "observed" || ambientGroupDm;
    // Observation is not authorization: a command from a sender who only
    // passed the observed-conversation gate must not execute.
    if (observedOnly && command) return;

    const sourceUrl = await this.sourceUrlForSlackMessage(ids);

    if (event.files?.length) {
      await this.listener({
        id: this.newEventId("slack-media"),
        kind: "media",
        actor,
        channel,
        ...receipt,
        routingState,
        sourceUrl,
        ...(isMention ? { botMention: true } : {}),
        ...(observedOnly ? { observedOnly: true } : {}),
        text: text || undefined,
        disposition: "available",
        attachments: event.files.flatMap((file) => this.describeFile(file)),
      });
      return;
    }

    if (command) {
      await this.listener({
        id: this.newEventId("slack-command"),
        kind: "command",
        actor,
        channel,
        ...receipt,
        routingState,
        sourceUrl,
        ...(isMention ? { botMention: true } : {}),
        command: command.command,
        args: command.args,
        rawText: isMention && text.length === 0 ? "/help" : text,
      });
      return;
    }

    if (!text) return;
    await this.listener({
      id: this.newEventId("slack-text"),
      kind: "text",
      actor,
      channel,
      ...receipt,
      routingState,
      sourceUrl,
      ...(isMention ? { botMention: true } : {}),
      ...(observedOnly ? { observedOnly: true } : {}),
      text,
    });
  }

  private async sourceUrlForSlackMessage(ids: {
    channelId: string;
    teamId?: string;
    ts: string;
  }): Promise<string> {
    const fallback = slackConversationUrl(ids.channelId, ids.teamId);
    if (!this.api.getPermalink) {
      return fallback;
    }
    try {
      return (await this.api.getPermalink({
        channel: ids.channelId,
        messageTs: ids.ts,
      })) ?? fallback;
    } catch {
      this.logger.debug?.(
        "slack inbound permalink lookup failed; using channel link",
      );
      return fallback;
    }
  }

  private async handleBlockAction(
    body: SlackBlockActionPayload,
    receipt: MessagingInboundReceipt,
  ): Promise<void> {
    if (!this.listener) return;
    const action = body.actions?.[0];
    const ids = this.validateInboundIds({
      channelId: body.channel?.id,
      teamId: body.team?.id,
      userId: body.user?.id,
      ts: body.message?.ts,
    });
    if (!ids || !action?.value) return;
    const signed = this.parseSignedCallbackValue(action.value, receipt.receivedAt);
    if (!signed) return;
    const handleValidation = validateSlackCallbackHandle(signed.handle);
    if (!handleValidation.ok) {
      logSlackInvalidIdentifier({
        field: "callback.value",
        logger: this.logger,
        reason: handleValidation.reason,
        value: signed.handle,
      });
      return;
    }

    const actor = await this.actorForSlackUser(
      ids.userId,
      body.user?.name ?? body.user?.username,
    );
    const channel = await this.channelRefForSlack({
      channelId: ids.channelId,
      channelName: body.channel?.name,
      peerTitle: actor.displayName ?? actor.username,
      teamId: ids.teamId,
      threadTs: body.message?.thread_ts ?? body.container?.thread_ts,
      ts: ids.ts,
    });
    const routingState = this.routingStateForChannel(channel, {
      teamId: ids.teamId,
      ts: ids.ts,
    });
    // Observation is not authorization: only strict `true` may run a callback.
    if (this.authorizeInbound({
      actor,
      channel,
      kind: "callback",
      isGroupDm: await this.resolveIsGroupDm({
        channelId: ids.channelId,
      }),
      routingState,
      teamId: ids.teamId,
    }) !== true) {
      return;
    }

    const record = await this.callbackHandleStore.resolveCallbackHandle({
      actorId: actor.platformUserId,
      channel,
      handle: signed.handle,
      now: this.now(),
    });
    if (!record) {
      this.logger.warn?.("slack callback handle unresolved", {
        actorId: actor.platformUserId,
        channelId: channel.conversation.id,
        conversationKind: channel.conversation.kind,
        handleHash: createHash("sha256").update(signed.handle).digest("hex").slice(0, 8),
      });
      this.emitInboundRejected({
        kind: "validation",
        reason: "callback-handle-unavailable",
        receivedAt: receipt.receivedAt,
      });
      return;
    }

    await this.listener({
      id: this.newEventId("slack-callback"),
      kind: "callback",
      actor,
      channel,
      ...receipt,
      routingState,
      interaction: {
        channel: this.channel,
        id: `${ids.channelId}:${ids.ts}:${action.action_id ?? "action"}`,
        state: routingState,
      },
      sourceSurface: {
        channel: this.channel,
        id: ids.ts,
        state: routingState,
      },
      sourceUrl: await this.sourceUrlForSlackMessage(ids),
      actionId: record.actionId,
      ...(record.value !== undefined ? { value: record.value } : {}),
    });
  }

  private async handleSlashPayload(
    body: SlackSlashCommandPayload,
    receipt: MessagingInboundReceipt,
  ): Promise<void> {
    if (!this.listener) return;
    const ids = this.validateInboundIds({
      channelId: body.channel_id,
      teamId: body.team_id,
      userId: body.user_id,
      ts: body.thread_ts ?? (this.now() / 1000).toFixed(6),
    });
    if (!ids || !body.command) return;
    const actor = await this.actorForSlackUser(ids.userId, body.user_name);
    const channel = await this.channelRefForSlack({
      channelId: ids.channelId,
      channelName: body.channel_name,
      peerTitle: actor.displayName ?? actor.username,
      teamId: ids.teamId,
      threadTs: body.thread_ts,
      ts: ids.ts,
    });
    const routingState = this.routingStateForChannel(channel, {
      teamId: ids.teamId,
      ...(body.thread_ts ? { ts: ids.ts } : {}),
    });
    // Observation is not authorization: only strict `true` may run a command.
    if (this.authorizeInbound({
      actor,
      channel,
      kind: "command",
      isGroupDm: await this.resolveIsGroupDm({
        channelId: ids.channelId,
      }),
      routingState,
      teamId: ids.teamId,
    }) !== true) {
      return;
    }
    const command = normalizeSlackSlashCommand(
      body.command,
      this.config.slashCommandPrefix,
    );
    const args = (body.text ?? "").trim().split(/\s+/).filter(Boolean);
    await this.listener({
      id: this.newEventId("slack-slash"),
      kind: "command",
      actor,
      channel,
      ...receipt,
      routingState,
      sourceUrl: slackConversationUrl(ids.channelId, ids.teamId),
      command,
      args,
      rawText: [body.command, body.text].filter(Boolean).join(" "),
    });
  }

  private async deliverDismiss(
    intent: Extract<MessagingSurfaceIntent, { kind: "dismiss" }>,
  ): Promise<MessagingDeliveryResult> {
    const target = readSlackSurfaceState(intent.targetSurface);
    if (target?.workingCardKey) {
      const state = this.workingCardStreams.get(target.workingCardKey);
      if (state) {
        state.cancelled = true;
        if (state.retryTimer) clearTimeout(state.retryTimer);
        this.workingCardStreams.delete(target.workingCardKey);
        this.recordWorkingCardTombstone(
          target.workingCardKey,
          state.latest.card.sequence,
        );
        const fallbackState = readSlackSurfaceState(state.fallbackSurface);
        const deleteTarget = state.ts
          ? { channelId: state.target.channelId, ts: state.ts }
          : fallbackState?.channelId && fallbackState.ts
            ? { channelId: fallbackState.channelId, ts: fallbackState.ts }
            : undefined;
        if (deleteTarget) {
          try {
            await this.api.deleteMessage({
              channel: deleteTarget.channelId,
              ts: deleteTarget.ts,
            });
          } catch (error) {
            const rateLimit = this.emitRateLimitFromError(
              error,
              state.target,
              { retryable: true },
            );
            return {
              outcome: "failed",
              channel: this.channel,
              deliveredAt: this.now(),
              errorMessage: error instanceof Error ? error.message : String(error),
              ...(rateLimit ? { rateLimit } : {}),
            };
          }
        }
      }
      return {
        outcome: "dismissed",
        channel: this.channel,
        deliveredAt: this.now(),
      };
    }
    const messageTimestamps = target?.messageTimestamps?.length
      ? target.messageTimestamps
      : target?.ts
        ? [target.ts]
        : [];
    if (!target?.channelId || messageTimestamps.length === 0) {
      return {
        outcome: "failed",
        channel: this.channel,
        deliveredAt: this.now(),
        errorMessage: "Slack dismiss target is missing",
      };
    }
    const channelId = target.channelId;
    let firstError: unknown;
    for (const ts of new Set(messageTimestamps)) {
      try {
        await this.api.deleteMessage({ channel: channelId, ts });
      } catch (error) {
        firstError ??= error;
      }
    }
    if (!firstError) {
      return {
        outcome: "dismissed",
        channel: this.channel,
        deliveredAt: this.now(),
      };
    }
    const rateLimit = this.emitRateLimitFromError(firstError, { channelId }, {
      retryable: true,
    });
    return {
      outcome: "failed",
      channel: this.channel,
      deliveredAt: this.now(),
      errorMessage:
        firstError instanceof Error ? firstError.message : String(firstError),
      ...(rateLimit ? { rateLimit } : {}),
    };
  }

  /**
   * Post a long message as several Slack messages, one per chunk, so
   * the content is never truncated at the 3000-char section-block limit. The
   * chunks are already boundary-split by the caller. Remote image blocks render
   * on the final chunk; uploads use the same destination as the text. Returns
   * the first message as the surface and records every posted timestamp in its
   * opaque state so a later dismissal retracts the complete delivery.
   */
  private async deliverChunkedTextMessage(params: {
    intent: Extract<MessagingSurfaceIntent, { kind: "message" }>;
    target: {
      channelId: string;
      channelRef: MessagingChannelRef;
      threadTs?: string;
    };
    chunks: string[];
  }): Promise<MessagingDeliveryResult> {
    let firstSurface: MessagingSurfaceRef | undefined;
    const messageTimestamps: string[] = [];
    let deliveredAny = false;
    try {
      for (const [index, chunk] of params.chunks.entries()) {
        const isLastChunk = index === params.chunks.length - 1;
        const chunkIntent = isLastChunk
          ? params.intent
          : {
              ...params.intent,
              parts: params.intent.parts.filter((part) => part.type !== "image"),
            };
        const blocks = buildSlackBlocksForIntent({ intent: chunkIntent, text: chunk });
        const result = await this.api.postMessage({
          channel: params.target.channelId,
          text: clampSlackMessage(markdownToSlackMrkdwn(chunk)) || "PwrAgent",
          ...(blocks.length > 0 ? { blocks } : {}),
          ...(params.target.threadTs ? { thread_ts: params.target.threadTs } : {}),
          unfurl_links: false,
          unfurl_media: false,
        });
        deliveredAny = true;
        if (params.target.threadTs) {
          this.rememberAgentSession(
            result.channel ?? params.target.channelId,
            params.target.threadTs,
            result.agentSession,
          );
        }
        const ts = result.ts;
        if (ts) {
          messageTimestamps.push(ts);
        }
        if (ts && !firstSurface) {
          firstSurface = {
            channel: this.channel,
            id: ts,
            state: {
              opaque: {
                channelId: result.channel ?? params.target.channelId,
                ts,
                ...(params.target.threadTs ? { threadTs: params.target.threadTs } : {}),
              },
            },
          };
        }
      }
      await this.uploadOutboundFiles({
        channelId: params.target.channelId,
        intent: params.intent,
        threadTs: params.target.threadTs,
      });
      if (firstSurface && messageTimestamps.length > 1) {
        const firstState = readSlackSurfaceState(firstSurface);
        firstSurface = {
          ...firstSurface,
          state: {
            opaque: {
              channelId: firstState?.channelId ?? params.target.channelId,
              messageTimestamps,
              ts: firstState?.ts ?? firstSurface.id,
              ...(firstState?.threadTs ? { threadTs: firstState.threadTs } : {}),
            },
          },
        };
      }
      return {
        outcome: "presented",
        channel: this.channel,
        deliveredAt: this.now(),
        ...(firstSurface
          ? {
              continuation: slackReplyContinuation({
                channelId: readSlackSurfaceState(firstSurface)?.channelId
                  ?? params.target.channelId,
                channelRef: params.target.channelRef,
                rootTs: params.target.threadTs ?? firstSurface.id,
              }),
            }
          : {}),
        ...(firstSurface ? { surface: firstSurface } : {}),
      };
    } catch (error) {
      const rateLimit = this.emitRateLimitFromError(
        error,
        params.target,
        { retryable: !deliveredAny },
      );
      return {
        outcome: "failed",
        channel: this.channel,
        deliveredAt: this.now(),
        errorMessage: error instanceof Error ? error.message : String(error),
        ...(rateLimit ? { rateLimit } : {}),
      };
    }
  }

  private async deliverStreamUpdate(
    intent: Extract<MessagingSurfaceIntent, { kind: "stream_update" }>,
  ): Promise<MessagingDeliveryResult> {
    if (
      intent.policy === "disabled" ||
      (this.config.streamingResponses !== true && intent.policy !== "enabled")
    ) {
      return {
        outcome: "discarded",
        channel: this.channel,
        deliveredAt: this.now(),
      };
    }
    const target = this.resolveTarget(intent);
    if (!target) {
      return {
        outcome: "failed",
        channel: this.channel,
        deliveredAt: this.now(),
        errorMessage: "Slack stream update target is missing",
      };
    }
    // Split accumulated stream text at the active Slack block limit so a long
    // response rolls onto additional messages instead of being truncated.
    // Greedy splitting keeps prefix chunks stable as text grows, so only the
    // last chunk is re-edited each tick and new ones are posted as the response
    // spills over.
    const chunks = splitSlackTextForDelivery(intent, intent.text);
    if (chunks.length === 0) {
      return {
        outcome: "discarded",
        channel: this.channel,
        deliveredAt: this.now(),
      };
    }
    const renderMode = usesSlackStandardMarkdown(intent) ? "markdown" : "mrkdwn";
    const threadTs = target.threadTs;
    // Seed anchor 0 from a caller-supplied surface `ts` (restart-safety: the
    // controller may hand us a surface we no longer have in memory) so the
    // first chunk edits it rather than posting a duplicate.
    const anchors =
      this.streamSurfaces.get(intent.stream.key) ??
      (target.ts
        ? [
            {
              channelId: target.channelId,
              ts: target.ts,
              text: "",
              ...(threadTs ? { threadTs } : {}),
            },
          ]
        : []);
    let firstOutcome: "presented" | "updated" | undefined;
    try {
      for (let index = 0; index < chunks.length; index += 1) {
        const chunk = chunks[index]!;
        const blocks = buildSlackBlocksForIntent({ intent, text: chunk });
        const anchor = anchors[index];
        if (anchor) {
          if (anchor.text === chunk && anchor.renderMode === renderMode) {
            firstOutcome ??= "updated";
            continue;
          }
          await this.api.updateMessage({
            channel: anchor.channelId,
            ts: anchor.ts,
            text: clampSlackMessage(markdownToSlackMrkdwn(chunk)),
            ...(blocks.length > 0 ? { blocks } : {}),
            ...(anchor.threadTs ? { thread_ts: anchor.threadTs } : {}),
          });
          anchor.text = chunk;
          anchor.renderMode = renderMode;
          firstOutcome ??= "updated";
        } else {
          const result = await this.api.postMessage({
            channel: target.channelId,
            text:
              clampSlackMessage(markdownToSlackMrkdwn(chunk))
              || intent.fallbackText
              || "PwrAgent",
            ...(blocks.length > 0 ? { blocks } : {}),
            ...(threadTs ? { thread_ts: threadTs } : {}),
            unfurl_links: false,
            unfurl_media: false,
          });
          const ts = result.ts;
          if (!ts) {
            return {
              outcome: "failed",
              channel: this.channel,
              deliveredAt: this.now(),
              errorMessage: "Slack did not return a message timestamp",
            };
          }
          anchors[index] = {
            channelId: result.channel ?? target.channelId,
            renderMode,
            ts,
            text: chunk,
            ...(threadTs ? { threadTs } : {}),
          };
          firstOutcome ??= "presented";
        }
      }
      // Interim stream updates use compact mrkdwn sections while the final
      // update uses larger standard-Markdown blocks. Finalization can therefore
      // consolidate several interim Slack messages into fewer rich messages;
      // remove the obsolete tail instead of leaving duplicate partial text in
      // the conversation.
      if (anchors.length > chunks.length) {
        while (anchors.length > chunks.length) {
          const obsolete = anchors[chunks.length]!;
          await this.api.deleteMessage({
            channel: obsolete.channelId,
            ts: obsolete.ts,
          });
          anchors.splice(chunks.length, 1);
        }
      }
      if (intent.stream.isFinal) {
        this.streamSurfaces.delete(intent.stream.key);
      } else {
        this.streamSurfaces.set(intent.stream.key, anchors);
        evictStaleStreamAnchors(this.streamSurfaces);
      }
      const head = anchors[0]!;
      const messageTimestamps = anchors.map((anchor) => anchor.ts);
      return {
        outcome: firstOutcome ?? "updated",
        channel: this.channel,
        deliveredAt: this.now(),
        surface: {
          channel: this.channel,
          id: head.ts,
          state: {
            opaque: {
              channelId: head.channelId,
              ...(messageTimestamps.length > 1 ? { messageTimestamps } : {}),
              ts: head.ts,
              ...(head.threadTs ? { threadTs: head.threadTs } : {}),
            },
          },
        },
      };
    } catch (error) {
      const rateLimit = this.emitRateLimitFromError(error, target, {
        retryable: true,
      });
      return {
        outcome: "failed",
        channel: this.channel,
        deliveredAt: this.now(),
        errorMessage: error instanceof Error ? error.message : String(error),
        ...(rateLimit ? { rateLimit } : {}),
      };
    }
  }

  private async deliverWorkingCard(
    intent: Extract<MessagingSurfaceIntent, { kind: "working_card" }>,
  ): Promise<MessagingDeliveryResult> {
    const deliveredAt = this.now();
    if (this.config.liveWorkingCards !== true) {
      return await this.deliverWorkingCardFallback(intent);
    }
    const target = this.resolveTarget(intent);
    const terminalSequence = this.workingCardTombstones.get(intent.card.key);
    if (terminalSequence !== undefined && intent.card.sequence <= terminalSequence) {
      return { outcome: "discarded", channel: this.channel, deliveredAt };
    }
    const current = this.workingCardStreams.get(intent.card.key);
    if (current && intent.card.sequence <= current.latest.card.sequence) {
      return { outcome: "discarded", channel: this.channel, deliveredAt };
    }
    if (current?.nativeUnavailable) {
      current.latest = intent;
      if (intent.card.isFinal) {
        this.workingCardStreams.delete(intent.card.key);
        this.recordWorkingCardTombstone(intent.card.key, intent.card.sequence);
        return { outcome: "discarded", channel: this.channel, deliveredAt };
      }
      return await this.deliverWorkingCardFallback(intent);
    }
    if (
      !target?.threadTs
      || !this.api.startStream
      || !this.api.appendStream
      || !this.api.stopStream
    ) {
      return await this.deliverWorkingCardFallback(intent);
    }
    const workingTarget: SlackWorkingCardTarget = {
      channelId: target.channelId,
      channelRef: target.channelRef,
      threadTs: target.threadTs,
    };
    const state: SlackWorkingCardQueueState = current ?? {
      cancelled: false,
      deliveredTaskSlots: new Map(),
      latest: intent,
      lastDeliveredSequence: 0,
      nonRateFailureCount: 0,
      pumping: false,
      taskDisplayMode: normalizeSlackTaskDisplayMode(intent.card.displayHint),
      target: workingTarget,
    };
    if (!current) {
      this.workingCardStreams.set(intent.card.key, state);
    } else {
      state.latest = intent;
      state.nonRateFailureCount = 0;
      if (intent.card.isFinal && state.retryMethod === "append" && state.retryTimer) {
        clearTimeout(state.retryTimer);
        state.retryTimer = undefined;
        state.retryMethod = undefined;
      }
    }
    this.startWorkingCardPump(intent.card.key, state);
    return {
      outcome: current ? "updated" : "presented",
      channel: this.channel,
      deliveredAt,
      surface: this.workingCardSurface(intent.card.key, state),
    };
  }

  private startWorkingCardPump(
    key: string,
    state: SlackWorkingCardQueueState,
  ): void {
    if (state.pumping || state.cancelled || state.retryTimer) return;
    void this.pumpWorkingCard(key, state).catch((error) => {
      this.logger.error?.("Slack Thinking Steps queue failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private async pumpWorkingCard(
    key: string,
    state: SlackWorkingCardQueueState,
  ): Promise<void> {
    if (state.pumping || state.cancelled) return;
    state.pumping = true;
    try {
      while (
        !state.cancelled
        && this.workingCardStreams.get(key) === state
      ) {
        const intent = state.latest;
        const method: SlackWorkingCardMethod = !state.ts
          ? "start"
          : intent.card.isFinal
            ? "stop"
            : "append";
        if (
          method === "append"
          && intent.card.sequence <= state.lastDeliveredSequence
        ) {
          return;
        }
        const chunks = this.workingCardChunks(intent, state);
        if (method === "append" && chunks.length === 0) {
          this.recordWorkingCardSnapshot(state, intent);
          continue;
        }
        const bucket = this.workingCardBucket(method, state.target);
        const admission = this.workingCardRateLimits.admit(bucket);
        if (!admission.admitted) {
          if (method === "append") {
            // Working Updates are disposable under pressure. Remember that
            // this sequence was considered without mutating the mounted slot
            // snapshot; a later admitted update can still reconcile directly
            // to its newest bounded card state. Never queue an append backlog.
            state.lastDeliveredSequence = intent.card.sequence;
            return;
          }
          this.scheduleWorkingCardPump(
            key,
            state,
            Math.max(0, admission.retryAt - this.now()),
            method,
          );
          return;
        }
        try {
          if (method === "start") {
            const result = await this.api.startStream!({
              channel: state.target.channelId,
              chunks,
              taskDisplayMode: state.taskDisplayMode,
              threadTs: state.target.threadTs,
              ...(intent.audit?.actor.platformUserId
                ? { recipientUserId: intent.audit.actor.platformUserId }
                : {}),
              ...(state.target.channelRef.conversation.workspaceId
                ? {
                    recipientTeamId:
                      state.target.channelRef.conversation.workspaceId,
                  }
                : {}),
            });
            if (!result.ts) {
              throw new Error("Slack chat.startStream returned no timestamp");
            }
            this.rememberAgentSession(
              state.target.channelId,
              state.target.threadTs,
              result.agentSession,
            );
            if (state.cancelled) {
              try {
                await this.api.deleteMessage({
                  channel: state.target.channelId,
                  ts: result.ts,
                });
              } catch (error) {
                this.logger.warn?.("Slack cancelled Thinking Steps card could not be removed", {
                  error: error instanceof Error ? error.message : String(error),
                });
              }
              return;
            }
            state.ts = result.ts;
            this.recordWorkingCardSnapshot(state, intent);
            state.nonRateFailureCount = 0;
            continue;
          }
          if (method === "append") {
            await this.api.appendStream!({
              channel: state.target.channelId,
              chunks,
              ts: state.ts!,
            });
            this.recordWorkingCardSnapshot(state, intent);
            state.nonRateFailureCount = 0;
            continue;
          }
          await this.api.stopStream!({
            channel: state.target.channelId,
            ...(chunks.length > 0 ? { chunks } : {}),
            sessionStatus: intent.card.phase === "waiting" ? "suspended" : "active",
            ts: state.ts!,
          });
          // Only record the mirror when `session_status` could actually have
          // been applied. On the Assistant-thread compatibility bridge the
          // field is inert, and recording it here would dedupe away the
          // turn-end signal that clears "is working on your request...".
          if (this.api.setAgentSessionStatus && !this.agentSessionStatusDisabled) {
            this.agentSessionStatuses.set(
              slackAgentSessionKey(
                state.target.channelId,
                state.target.threadTs,
              ),
              {
                signaledAt: this.now(),
                status: intent.card.phase === "waiting" ? "suspended" : "active",
              },
            );
          }
          this.workingCardStreams.delete(key);
          this.recordWorkingCardTombstone(key, intent.card.sequence);
          return;
        } catch (error) {
          if (state.cancelled) return;
          const retryAfterMs = retryAfterMsFromError(error);
          if (retryAfterMs !== undefined) {
            this.workingCardRateLimits.recordRateLimit(bucket.id, retryAfterMs);
            this.emitWorkingCardRateLimit(error, bucket, state.target, retryAfterMs);
            if (method === "append") {
              state.lastDeliveredSequence = intent.card.sequence;
              return;
            }
            this.scheduleWorkingCardPump(key, state, retryAfterMs, method);
            return;
          }
          state.nonRateFailureCount += 1;
          if (method === "start") {
            this.logger.warn?.(
              "Slack Thinking Steps stream unavailable; using text Working Update",
              { error: error instanceof Error ? error.message : String(error) },
            );
            // Flip the mode before awaiting the fallback so newer updates use
            // the classic path instead of being accepted into a dead stream.
            state.nativeUnavailable = true;
            const fallbackIntent = state.latest;
            const fallback = await this.deliverWorkingCardFallback(fallbackIntent, {
              controllerBudgeted: false,
            });
            state.fallbackSurface = fallback.surface;
            state.lastDeliveredSequence = fallbackIntent.card.sequence;
            return;
          }
          this.logger.warn?.("Slack Thinking Steps stream call failed; preserving open card", {
            error: error instanceof Error ? error.message : String(error),
            method: SLACK_WORKING_CARD_BUCKETS[method].method,
          });
          if (method === "append") {
            state.lastDeliveredSequence = intent.card.sequence;
            return;
          }
          if (state.nonRateFailureCount < SLACK_WORKING_CARD_STOP_MAX_FAILURES) {
            this.scheduleWorkingCardPump(
              key,
              state,
              SLACK_WORKING_CARD_RETRY_MS * state.nonRateFailureCount,
              method,
            );
            return;
          }
          await this.abandonWorkingCardAfterStopFailure(key, state, intent);
          return;
        }
      }
    } finally {
      state.pumping = false;
      if (
        !state.cancelled
        && !state.nativeUnavailable
        && !state.retryTimer
        && state.nonRateFailureCount < 2
        && this.workingCardStreams.get(key) === state
        && (
          !state.ts
          || state.latest.card.isFinal
          || state.latest.card.sequence > state.lastDeliveredSequence
        )
      ) {
        this.startWorkingCardPump(key, state);
      }
    }
  }

  private scheduleWorkingCardPump(
    key: string,
    state: SlackWorkingCardQueueState,
    delayMs: number,
    method: SlackWorkingCardMethod,
  ): void {
    if (state.cancelled || state.retryTimer) return;
    state.retryMethod = method;
    state.retryTimer = setTimeout(() => {
      state.retryTimer = undefined;
      state.retryMethod = undefined;
      this.startWorkingCardPump(key, state);
    }, delayMs);
  }

  private workingCardChunks(
    intent: SlackWorkingCardIntent,
    state: SlackWorkingCardQueueState,
  ): SlackStreamChunk[] {
    const phaseChanged = state.lastDeliveredPhase !== intent.card.phase;
    const chunks = intent.card.tasks
      .map((task, index) => this.workingCardTaskSlot(intent, task, index))
      .filter(
        (slot, index) =>
          state.deliveredTaskSlots.get(index) !== slot.fingerprint,
      )
      .map(({ fingerprint: _fingerprint, ...chunk }) => chunk);
    if (
      phaseChanged
      && state.taskDisplayMode === "plan"
    ) {
      chunks.unshift({
        type: "plan_update",
        title: SLACK_WORKING_CARD_PLAN_TITLES[intent.card.phase],
      });
    } else if (
      phaseChanged
      && intent.card.phase === "waiting"
    ) {
      chunks.unshift({
        type: "markdown_text",
        text: "*Waiting for your input*",
      });
    }
    if (intent.card.isFinal && intent.card.phase === "failed") {
      chunks.push({
        type: "task_update",
        id: workingCardTaskSlotId(intent.card.key, "terminal"),
        status: "error",
        title: "Turn failed",
      });
    }
    return chunks;
  }

  private recordWorkingCardSnapshot(
    state: SlackWorkingCardQueueState,
    intent: SlackWorkingCardIntent,
  ): void {
    state.deliveredTaskSlots.clear();
    for (const [index, task] of intent.card.tasks.entries()) {
      state.deliveredTaskSlots.set(index, this.workingCardTaskSlot(
        intent,
        task,
        index,
      ).fingerprint);
    }
    state.lastDeliveredPhase = intent.card.phase;
    state.lastDeliveredSequence = intent.card.sequence;
  }

  private workingCardTaskSlot(
    intent: SlackWorkingCardIntent,
    task: SlackWorkingCardTask,
    index: number,
  ): SlackStreamChunk & { fingerprint: string } {
    const details = [
      task.status === "cancelled" && !task.detail ? "Cancelled" : undefined,
      task.detail,
    ].filter(Boolean).join(" · ");
    const chunk: SlackStreamChunk = {
      type: "task_update",
      // Stable positional slots let a bounded controller snapshot replace
      // evicted tasks without leaving the old rows mounted in Slack.
      id: workingCardTaskSlotId(intent.card.key, index + 1),
      title: clampSlackTaskField(task.title),
      status: task.status === "cancelled" ? "complete" : task.status,
      ...(details ? { details: clampSlackTaskField(details) } : {}),
    };
    return {
      ...chunk,
      fingerprint: JSON.stringify([task.id, chunk]),
    };
  }

  private async abandonWorkingCardAfterStopFailure(
    key: string,
    state: SlackWorkingCardQueueState,
    intent: SlackWorkingCardIntent,
  ): Promise<void> {
    if (state.ts) {
      try {
        await this.api.deleteMessage({
          channel: state.target.channelId,
          ts: state.ts,
        });
      } catch (error) {
        this.logger.warn?.("Slack terminal Thinking Steps card could not be removed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.workingCardStreams.delete(key);
    this.recordWorkingCardTombstone(key, intent.card.sequence);
  }

  private workingCardBucket(
    method: SlackWorkingCardMethod,
    target: SlackWorkingCardTarget,
  ): MessagingRateLimitBucket {
    const definition = SLACK_WORKING_CARD_BUCKETS[method];
    const workspaceId =
      this.workspaceId
      ?? target.channelRef.conversation.workspaceId
      ?? this.botAccountDetail
      ?? SLACK_FALLBACK_WORKSPACE_ID;
    return {
      id: slackWorkspaceBucketId(workspaceId, definition.method),
      intervalMs: 60_000,
      limit: definition.limit,
      minIntervalMs: 1_000,
    };
  }

  /**
   * A 429 recorded before the workspace was known is keyed by the fallback
   * workspace. Once the real id is known, fold those buckets into it, so the
   * block still holds for the sends that now resolve to the real id.
   */
  private adoptFallbackWorkspaceBuckets(): void {
    const workspaceId = this.workspaceId ?? this.botAccountDetail;
    if (!workspaceId || workspaceId === SLACK_FALLBACK_WORKSPACE_ID) return;
    for (const { method } of Object.values(SLACK_WORKING_CARD_BUCKETS)) {
      this.workingCardRateLimits.moveBucket(
        slackWorkspaceBucketId(SLACK_FALLBACK_WORKSPACE_ID, method),
        slackWorkspaceBucketId(workspaceId, method),
      );
    }
  }

  private emitWorkingCardRateLimit(
    error: unknown,
    bucket: MessagingRateLimitBucket,
    target: SlackWorkingCardTarget,
    retryAfterMs: number,
  ): void {
    this.emitRateLimit({
      scope: {
        platform: this.channel,
        id: bucket.id,
        kind: "workspace",
        label: `Slack ${bucket.id.split(":").at(-1) ?? "stream"}`,
        budget: { limit: bucket.limit, intervalMs: bucket.intervalMs },
        parentId: this.rateLimitScopeForTarget(target).id,
      },
      retryAfterMs,
      message: error instanceof Error ? error.message : String(error),
      observedAt: this.now(),
      retryable: false,
    });
  }

  private workingCardSurface(
    key: string,
    state: SlackWorkingCardQueueState,
  ): MessagingSurfaceRef {
    return {
      channel: this.channel,
      id: `working-card:${key}`,
      state: {
        opaque: {
          channelId: state.target.channelId,
          threadTs: state.target.threadTs,
          workingCardKey: key,
          ...(state.ts ? { ts: state.ts } : {}),
        },
      },
    };
  }

  private recordWorkingCardTombstone(key: string, sequence: number): void {
    this.workingCardTombstones.delete(key);
    this.workingCardTombstones.set(key, sequence);
    while (this.workingCardTombstones.size > SLACK_WORKING_CARD_TOMBSTONE_MAX) {
      const oldest = this.workingCardTombstones.keys().next().value;
      if (oldest === undefined) break;
      this.workingCardTombstones.delete(oldest);
    }
  }

  private async cancelAllWorkingCards(): Promise<void> {
    const removals: Promise<void>[] = [];
    for (const [key, state] of this.workingCardStreams) {
      state.cancelled = true;
      if (state.retryTimer) clearTimeout(state.retryTimer);
      this.recordWorkingCardTombstone(key, state.latest.card.sequence);
      if (state.ts) {
        removals.push(
          this.api.deleteMessage({ channel: state.target.channelId, ts: state.ts })
            .catch((error) => {
              this.logger.warn?.("Slack disabled Thinking Steps card could not be removed", {
                error: error instanceof Error ? error.message : String(error),
              });
            }),
        );
      }
    }
    this.workingCardStreams.clear();
    await Promise.all(removals);
  }

  private async deliverWorkingCardFallback(
    intent: Extract<MessagingSurfaceIntent, { kind: "working_card" }>,
    options: { controllerBudgeted?: boolean } = {},
  ): Promise<MessagingDeliveryResult> {
    const fallbackText = intent.fallbackText?.trim();
    if (intent.card.isFinal || !fallbackText) {
      return {
        outcome: "discarded",
        channel: this.channel,
        deliveredAt: this.now(),
      };
    }
    const target = this.resolveTarget(intent);
    if (!target) {
      return {
        outcome: "failed",
        channel: this.channel,
        deliveredAt: this.now(),
        errorMessage: "Slack delivery target is missing",
      };
    }
    if (options.controllerBudgeted === false) {
      const scope = this.rateLimitScopeForTarget(target);
      const admission = this.workingCardRateLimits.admit({
        id: `${scope.id}:working-card-fallback`,
        intervalMs: scope.budget?.intervalMs ?? 60_000,
        // The first fallback happens asynchronously after controller
        // admission, so it gets one emergency write per channel/minute.
        // Later updates expose the degraded state through resolveDeliveryScope
        // and return to the controller's ordinary channel budget.
        limit: 1,
      });
      if (!admission.admitted) {
        return {
          outcome: "discarded",
          channel: this.channel,
          deliveredAt: this.now(),
        };
      }
    }
    return await this.deliver({
      ...intent,
      kind: "message",
      role: intent.card.fallbackPresentation?.role ?? "system",
      parts: [{
        type: "text",
        text: fallbackText,
        markdown: intent.card.fallbackPresentation?.markdown ?? "light",
      }],
    });
  }

  private resolveTarget(intent: MessagingSurfaceIntent):
    | {
        channelId: string;
        channelRef: MessagingChannelRef;
        threadTs?: string;
        ts?: string;
      }
    | undefined {
    const surfaceState = readSlackSurfaceState(intent.targetSurface);
    const auditChannel = intent.audit?.channel;
    const channelId = surfaceState?.channelId ?? auditChannel?.conversation.id;
    if (!channelId) return undefined;
    const sourceRelative = intent.delivery?.sourceRelative;
    // Slack requires every stream to reply to the user message that prompted
    // it. Channel-root Agent Route requests are not themselves thread
    // conversations, so their inbound message timestamp lives in the opaque
    // source surface rather than channel.parentId. Use that timestamp only for
    // Working Cards; ordinary and final replies keep their existing placement.
    const workingCardAnchorTs = intent.kind === "working_card"
      ? surfaceState?.ts
      : undefined;
    const threadTs =
      sourceRelative === "source_channel"
        ? undefined
        : sourceRelative === "source_thread"
          ? surfaceState?.threadTs ?? surfaceState?.ts ?? auditChannel?.conversation.parentId
          : surfaceState?.threadTs
            ?? auditChannel?.conversation.parentId
            ?? workingCardAnchorTs
            ?? (auditChannel?.conversation.kind === "thread"
              ? auditChannel.conversation.parentId
              : undefined);
    return {
      channelId,
      channelRef:
        auditChannel
        ?? {
          channel: this.channel,
          conversation: {
            id: channelId,
            kind: threadTs ? "thread" : "channel",
            ...(threadTs ? { parentId: threadTs } : {}),
          },
        },
      ...(threadTs ? { threadTs } : {}),
      ...(surfaceState?.ts ? { ts: surfaceState.ts } : {}),
    };
  }

  private rateLimitScopeForTarget(target: {
    channelId: string;
    channelRef?: MessagingChannelRef;
  }): MessagingDeliveryScope {
    const conversation = target.channelRef?.conversation;
    const isDm =
      conversation?.kind === "dm"
      || conversation?.isDirectMessage === true
      || target.channelId.startsWith("D");
    return {
      platform: this.channel,
      id: `slack:channel:${target.channelId}`,
      kind: isDm ? "dm" : "channel",
      label: isDm ? "Slack DM" : "Slack channel",
      // Slack budgets deliveries per channel over a sliding minute so a single
      // agent turn's normal burst (status update + final stream + assistant
      // message) is admitted instead of tripping slow mode on the 2nd send.
      // Channels mirror Discord (30/min, 5 reserved for the final answer);
      // DMs mirror Telegram DMs (60/min). Both stay comfortably under Slack's
      // ~1 msg/sec/channel sustained limit while tolerating in-turn bursts.
      budget: isDm
        ? { limit: 60, intervalMs: 60_000, reserved: 0 }
        : { limit: 30, intervalMs: 60_000, reserved: 5 },
    };
  }

  private emitRateLimitFromError(
    error: unknown,
    target: { channelId: string; channelRef?: MessagingChannelRef },
    options?: { retryable?: boolean },
  ): MessagingRateLimitInfo | undefined {
    const retryAfterMs = retryAfterMsFromError(error);
    if (retryAfterMs === undefined) {
      return undefined;
    }
    const info: MessagingRateLimitInfo = {
      scope: this.rateLimitScopeForTarget(target),
      retryAfterMs,
      message: error instanceof Error ? error.message : String(error),
      observedAt: this.now(),
      retryable: options?.retryable ?? false,
    };
    this.emitRateLimit(info);
    return info;
  }

  private emitRateLimit(info: MessagingRateLimitInfo): void {
    notifyEachListener(this.rateLimitListeners, info);
  }

  private buildCallbackValueBuilder(params: {
    allowedActorIds: string[];
    bindingId?: string;
    channelRef: MessagingChannelRef;
    intent: MessagingSurfaceIntent;
    records: MessagingCallbackHandleRecord[];
  }): (action: MessagingSurfaceAction) => string {
    return (action) => {
      const handle = `${this.channel}:${createHash("sha256")
        .update(JSON.stringify([params.intent.id, action.id, action.value ?? null]))
        .digest("base64url")
        .slice(0, 18)}`;
      const issuedAt = this.now();
      const sig = this.signCallbackValue(handle, params.intent.id, issuedAt);
      params.records.push({
        id: slackCallbackRecordId(handle, params),
        actionId: action.id,
        allowedActorIds: params.allowedActorIds,
        ...(params.intent.kind === "confirmation" && params.intent.callbackAudience
          ? { audience: params.intent.callbackAudience } : {}),
        bindingId: params.bindingId,
        channel: params.channelRef,
        createdAt: issuedAt,
        updatedAt: issuedAt,
        expiresAt: issuedAt + SLACK_CALLBACK_TTL_MS,
        handle,
        pendingIntentId: params.intent.id,
        ...(action.value !== undefined ? { value: action.value } : {}),
      });
      return JSON.stringify({
        v: SLACK_SIGNED_VALUE_VERSION,
        h: handle,
        i: params.intent.id,
        t: issuedAt,
        s: sig,
      });
    };
  }

  private parseSignedCallbackValue(
    value: string,
    receivedAt: number,
  ): { handle: string; intentId: string; issuedAt: number } | undefined {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return undefined;
    }
    const record = parsed as {
      h?: unknown;
      i?: unknown;
      s?: unknown;
      t?: unknown;
      v?: unknown;
    };
    if (
      record.v !== SLACK_SIGNED_VALUE_VERSION
      || typeof record.h !== "string"
      || typeof record.i !== "string"
      || typeof record.s !== "string"
      || typeof record.t !== "number"
    ) {
      return undefined;
    }
    const expected = this.signCallbackValue(record.h, record.i, record.t);
    if (!safeEqual(expected, record.s)) {
      this.logger.warn?.("slack callback signature rejected", {
        handleHash: createHash("sha256").update(record.h).digest("hex").slice(0, 8),
      });
      this.emitInboundRejected({ kind: "validation", reason: "callback-signature", receivedAt });
      return undefined;
    }
    return { handle: record.h, intentId: record.i, issuedAt: record.t };
  }

  private signCallbackValue(handle: string, intentId: string, issuedAt: number): string {
    return createHmac("sha256", this.signingSecret)
      .update(JSON.stringify([handle, intentId, issuedAt]))
      .digest("base64url")
      .slice(0, 32);
  }

  private validateInboundIds(params: {
    channelId: unknown;
    teamId?: unknown;
    ts?: unknown;
    userId: unknown;
  }): { channelId: string; teamId?: string; ts: string; userId: string } | undefined {
    const userValidation = validateSlackUserId(params.userId);
    if (!userValidation.ok) {
      logSlackInvalidIdentifier({
        field: "user_id",
        logger: this.logger,
        reason: userValidation.reason,
        value: params.userId,
      });
      return undefined;
    }
    const channelValidation = validateSlackChannelId(params.channelId);
    if (!channelValidation.ok) {
      logSlackInvalidIdentifier({
        field: "channel_id",
        logger: this.logger,
        reason: channelValidation.reason,
        value: params.channelId,
      });
      return undefined;
    }
    if (params.teamId !== undefined) {
      const teamValidation = validateSlackTeamId(params.teamId);
      if (!teamValidation.ok) {
        logSlackInvalidIdentifier({
          field: "team_id",
          logger: this.logger,
          reason: teamValidation.reason,
          value: params.teamId,
        });
        return undefined;
      }
    }
    const ts = typeof params.ts === "string" ? params.ts : `${this.now() / 1000}`;
    const tsValidation = validateSlackMessageTs(ts);
    if (!tsValidation.ok) {
      logSlackInvalidIdentifier({
        field: "message_ts",
        logger: this.logger,
        reason: tsValidation.reason,
        value: ts,
      });
      return undefined;
    }
    return {
      channelId: params.channelId as string,
      ...(params.teamId !== undefined ? { teamId: params.teamId as string } : {}),
      ts,
      userId: params.userId as string,
    };
  }

  private validateInboundMessageIds(params: {
    botId?: unknown;
    channelId: unknown;
    teamId?: unknown;
    ts?: unknown;
    userId?: unknown;
  }): { botId?: string; channelId: string; teamId?: string; ts: string; userId: string } | undefined {
    let senderId: string;
    if (typeof params.botId === "string" && params.botId) {
      const botValidation = validateSlackBotId(params.botId);
      if (!botValidation.ok) {
        logSlackInvalidIdentifier({
          field: "bot_id",
          logger: this.logger,
          reason: botValidation.reason,
          value: params.botId,
        });
        return undefined;
      }
      senderId = params.botId;
    } else {
      const userValidation = validateSlackUserId(params.userId);
      if (!userValidation.ok) {
        logSlackInvalidIdentifier({
          field: "user_id",
          logger: this.logger,
          reason: userValidation.reason,
          value: params.userId,
        });
        return undefined;
      }
      senderId = params.userId as string;
    }

    const channelValidation = validateSlackChannelId(params.channelId);
    if (!channelValidation.ok) {
      logSlackInvalidIdentifier({
        field: "channel_id",
        logger: this.logger,
        reason: channelValidation.reason,
        value: params.channelId,
      });
      return undefined;
    }
    if (params.teamId !== undefined) {
      const teamValidation = validateSlackTeamId(params.teamId);
      if (!teamValidation.ok) {
        logSlackInvalidIdentifier({
          field: "team_id",
          logger: this.logger,
          reason: teamValidation.reason,
          value: params.teamId,
        });
        return undefined;
      }
    }
    const ts = typeof params.ts === "string" ? params.ts : `${this.now() / 1000}`;
    const tsValidation = validateSlackMessageTs(ts);
    if (!tsValidation.ok) {
      logSlackInvalidIdentifier({
        field: "message_ts",
        logger: this.logger,
        reason: tsValidation.reason,
        value: ts,
      });
      return undefined;
    }

    return {
      channelId: params.channelId as string,
      ...(params.teamId !== undefined ? { teamId: params.teamId as string } : {}),
      ts,
      userId: senderId,
      ...(typeof params.botId === "string" && params.botId
        ? { botId: params.botId }
        : {}),
    };
  }

  private validateAgentSessionEventIds(params: {
    channelId: unknown;
    eventTs: unknown;
    teamId?: unknown;
    threadTs: unknown;
    userId: unknown;
  }): ValidatedSlackAgentSessionIds | undefined {
    const channelValidation = validateSlackChannelId(params.channelId);
    if (!channelValidation.ok) {
      logSlackInvalidIdentifier({
        field: "channel_id",
        logger: this.logger,
        reason: channelValidation.reason,
        value: params.channelId,
      });
      return undefined;
    }
    const userValidation = validateSlackUserId(params.userId);
    if (!userValidation.ok) {
      logSlackInvalidIdentifier({
        field: "user_id",
        logger: this.logger,
        reason: userValidation.reason,
        value: params.userId,
      });
      return undefined;
    }
    const threadValidation = validateSlackMessageTs(params.threadTs);
    if (!threadValidation.ok) {
      logSlackInvalidIdentifier({
        field: "message_ts",
        logger: this.logger,
        reason: threadValidation.reason,
        value: params.threadTs,
      });
      return undefined;
    }
    const eventTsValidation = validateSlackMessageTs(params.eventTs);
    if (!eventTsValidation.ok) {
      logSlackInvalidIdentifier({
        field: "event_ts",
        logger: this.logger,
        reason: eventTsValidation.reason,
        value: params.eventTs,
      });
      return undefined;
    }
    if (params.teamId !== undefined) {
      const teamValidation = validateSlackTeamId(params.teamId);
      if (!teamValidation.ok) {
        logSlackInvalidIdentifier({
          field: "team_id",
          logger: this.logger,
          reason: teamValidation.reason,
          value: params.teamId,
        });
        return undefined;
      }
    }
    return {
      channelId: params.channelId as string,
      eventTs: params.eventTs as string,
      ...(params.teamId !== undefined ? { teamId: params.teamId as string } : {}),
      threadTs: params.threadTs as string,
      userId: params.userId as string,
    };
  }

  /**
   * `streaming_message_ts` is correlation data, not the authority for which
   * turn to stop, so this never fails the event: a bad shape, an oversized
   * array, or one malformed element drops that data and keeps the Stop.
   * Failing closed here would silently discard a user's Stop press — for a
   * long-lived thread past the element cap, permanently.
   */
  private readAgentSessionStreamingMessageTimestamps(
    value: unknown,
  ): string[] {
    if (!Array.isArray(value)) {
      if (value !== undefined) {
        logSlackInvalidIdentifier({
          field: "streaming_message_ts",
          logger: this.logger,
          reason: "type",
          value,
        });
      }
      return [];
    }
    if (value.length > SLACK_AGENT_SESSION_STREAMING_MESSAGES_MAX) {
      logSlackInvalidIdentifier({
        field: "streaming_message_ts",
        logger: this.logger,
        reason: "length",
        value,
      });
    }
    const timestamps: string[] = [];
    for (const timestamp of value.slice(
      0,
      SLACK_AGENT_SESSION_STREAMING_MESSAGES_MAX,
    )) {
      const validation = validateSlackMessageTs(timestamp);
      if (!validation.ok) {
        logSlackInvalidIdentifier({
          field: "streaming_message_ts",
          logger: this.logger,
          reason: validation.reason,
          value: timestamp,
        });
        continue;
      }
      timestamps.push(timestamp as string);
    }
    return timestamps;
  }

  private authorizeInbound(params: {
    actor: MessagingActorIdentity;
    botMention?: boolean;
    channel: MessagingChannelRef;
    kind: MessagingInboundEvent["kind"];
    isGroupDm?: boolean;
    pairing?: boolean;
    reportRejection?: boolean;
    routingState?: MessagingAdapterState;
    teamId?: string;
  }): boolean | "observed" {
    if (params.pairing) return true;

    const actorAuthorized = this.authorizedActorIds.includes(
      params.actor.platformUserId,
    );
    const reject = (reason: "unauthorized-actor" | "unauthorized-conversation"): boolean => {
      if (params.reportRejection !== false) {
        this.emitInboundRejected({
          id: this.newEventId("slack-rejected"),
          kind: params.kind,
          actor: params.actor,
          ...(params.botMention ? { botMention: true } : {}),
          channel: params.channel,
          receivedAt: this.now(),
          reason,
          ...(params.routingState ? { routingState: params.routingState } : {}),
        });
      }
      return false;
    };

    // DMs are governed by the DM access mode alone — the team/channel gates
    // are about (shared) channel traffic and never apply to direct messages.
    if (
      params.channel.conversation.kind === "dm"
      || params.channel.conversation.isDirectMessage === true
    ) {
      const dmMode = slackDmAccessMode(this.config);
      if (dmMode === "none") return reject("unauthorized-conversation");
      if (dmMode === "authorized_users" && !actorAuthorized) {
        return reject("unauthorized-actor");
      }
      return true;
    }

    // Group DMs (multi-person IMs) have their own access mode, independent of
    // the team/channel gates — a Slack "team" is the workspace, not a group DM.
    // Closed by default; when opened, an authorized user may interact (the
    // caller additionally requires an @mention for messages) while unauthorized
    // senders are rejected regardless of who else is in the group DM.
    if (params.isGroupDm) {
      if (slackGroupDmAccessMode(this.config) === "none") {
        return reject("unauthorized-conversation");
      }
      if (!actorAuthorized) return reject("unauthorized-actor");
      return true;
    }

    // Channel / thread traffic must clear the team gate, then the
    // channel gate, then the per-user channel access mode.
    const allowedConversations = this.config.authorizedConversationIds?.map((item) => item.id)
      ?? [];
    const allowedTeams = this.config.authorizedTeamIds?.map((item) => item.id)
      ?? [];

    const teamAllowed = slackTeamAuthorizationMode(this.config) === "allow_all"
      || (params.teamId !== undefined && allowedTeams.includes(params.teamId));
    const conversationAllowed = slackChannelAuthorizationMode(this.config) === "allow_all"
      || allowedConversations.includes(params.channel.conversation.id);

    if (!teamAllowed || !conversationAllowed) {
      return reject("unauthorized-conversation");
    }

    const channelUserMode = slackChannelUserAccessMode(this.config);
    // A command is never observed: it is an attempt to steer the bot, and a
    // sender who may not do that is rejected — and reported — exactly as in a
    // conversation nothing watches. Observing it silently swallowed the
    // rejection the operator relies on to see who is trying.
    const observed = params.kind !== "command"
      && (this.observedConversationIds.has(params.channel.conversation.id)
        || (params.channel.conversation.parentId !== undefined
          && this.observedConversationIds.has(params.channel.conversation.parentId)));
    if (channelUserMode === "none") {
      return observed ? "observed" : reject("unauthorized-conversation");
    }
    if (channelUserMode === "authorized_users" && !actorAuthorized) {
      // The sender may not command the bot, but an enabled automation watches
      // this conversation — forward for observation only. This is what lets a
      // sender filter match Spinnaker/Datadog alerts without granting every
      // channel member the right to steer Agents.
      return observed ? "observed" : reject("unauthorized-actor");
    }
    return true;
  }

  private async channelRefForSlack(params: {
    channelId: string;
    channelName?: string;
    channelType?: string;
    peerTitle?: string;
    teamId?: string;
    threadTs?: string;
    ts: string;
  }): Promise<MessagingChannelRef> {
    const isThread = Boolean(params.threadTs && params.threadTs !== params.ts);
    const isDirectMessage =
      params.channelType === "im" || params.channelId.startsWith("D");
    const kind: MessagingConversationKind = isThread
      ? "thread"
      : isDirectMessage
        ? "dm"
        : "channel";
    const channelTitle =
      kind === "dm"
        ? params.peerTitle
        : normalizeSlackConversationTitle(params.channelName)
          ?? (await this.lookupSlackConversationTitle(params.channelId));
    const threadTitle = isThread && params.threadTs
      ? await this.lookupSlackThreadTitle(params.channelId, params.threadTs)
      : undefined;
    return {
      channel: this.channel,
      conversation: {
        id: params.channelId,
        kind,
        ...(isDirectMessage ? { isDirectMessage: true } : {}),
        ...(params.teamId ? { workspaceId: params.teamId } : {}),
        ...(kind === "dm" && channelTitle ? { title: channelTitle } : {}),
        ...(isThread && params.threadTs ? { parentId: params.threadTs } : {}),
        ...(isThread ? { parentConversationId: params.channelId } : {}),
        ...(kind === "channel" && channelTitle ? { title: channelTitle } : {}),
        ...(isThread && threadTitle ? { title: threadTitle } : {}),
        ...(isThread && channelTitle ? { parentTitle: channelTitle } : {}),
      },
    };
  }

  private routingStateForChannel(
    channel: MessagingChannelRef,
    options: {
      teamId?: string;
      ts?: string;
    } = {},
  ): MessagingAdapterState {
    return {
      opaque: {
        channelId: channel.conversation.id,
        ...(channel.conversation.parentId
          ? { threadTs: channel.conversation.parentId }
          : {}),
        ...(options.teamId ? { teamId: options.teamId } : {}),
        ...(options.ts ? { ts: options.ts } : {}),
      },
    };
  }

  private minimalAgentSessionContext(
    ids: ValidatedSlackAgentSessionIds,
  ): {
    actor: MessagingActorIdentity;
    channel: MessagingChannelRef;
    routingState: MessagingAdapterState;
  } {
    const contact = this.config.authorizedActorIds.find(
      (item) => item.id === ids.userId,
    );
    const profile = this.userProfileCache.get(ids.userId);
    const username = profile?.username ?? contact?.username;
    const displayName =
      profile?.displayName
      ?? contact?.displayName
      ?? username;
    const actor: MessagingActorIdentity = {
      platformUserId: ids.userId,
      ...(displayName ? { displayName } : {}),
      ...(username ? { username } : {}),
    };
    const directMessage = ids.channelId.startsWith("D");
    const parentTitle =
      this.conversationTitleCache.get(ids.channelId)
      ?? (directMessage ? displayName : undefined);
    const title = this.threadTitleCache.get(
      slackAgentSessionKey(ids.channelId, ids.threadTs),
    );
    const channel: MessagingChannelRef = {
      channel: this.channel,
      conversation: {
        id: ids.channelId,
        kind: "thread",
        ...(directMessage ? { isDirectMessage: true } : {}),
        ...(ids.teamId ? { workspaceId: ids.teamId } : {}),
        parentConversationId: ids.channelId,
        parentId: ids.threadTs,
        ...(parentTitle ? { parentTitle } : {}),
        ...(title ? { title } : {}),
      },
    };
    return {
      actor,
      channel,
      routingState: this.routingStateForChannel(channel, {
        teamId: ids.teamId,
        ts: ids.eventTs,
      }),
    };
  }

  private enrichAgentSessionContext(ids: ValidatedSlackAgentSessionIds): void {
    void (async () => {
      const actor = await this.actorForSlackUser(ids.userId);
      await this.channelRefForSlack({
        channelId: ids.channelId,
        channelType: ids.channelId.startsWith("D") ? "im" : undefined,
        peerTitle: actor.displayName ?? actor.username,
        teamId: ids.teamId,
        threadTs: ids.threadTs,
        ts: ids.eventTs,
      });
    })().catch((error) => {
      this.logger.debug?.("slack Agent Session context enrichment failed", {
        reason: slackErrorReason(error),
      });
    });
  }

  private async actorForSlackUser(
    userId: string,
    username?: string,
  ): Promise<MessagingActorIdentity> {
    const contact = this.config.authorizedActorIds.find((item) => item.id === userId);
    const profile = await this.lookupSlackUserProfile(userId);
    const resolvedUsername =
      profile?.username
      || contact?.username
      || username?.trim().replace(/^@/, "");
    const displayName =
      profile?.displayName
      || contact?.displayName
      || resolvedUsername;
    return {
      platformUserId: userId,
      ...(displayName ? { displayName } : {}),
      ...(resolvedUsername ? { username: resolvedUsername } : {}),
    };
  }

  private async actorForSlackBot(
    botId: string,
    eventProfileName?: string,
  ): Promise<MessagingActorIdentity> {
    const profileName = eventProfileName?.trim();
    if (profileName) {
      this.botNameCache.set(botId, profileName);
    }
    const contact = this.config.authorizedActorIds.find((item) => item.id === botId);
    const displayName =
      profileName
      ?? contact?.displayName
      ?? (await this.lookupSlackBotName(botId));
    return {
      platformUserId: botId,
      // The raw B… id is the last resort — an operator recognizes
      // "Spinnaker", not "B01TZS7V371".
      displayName: displayName ?? botId,
      isBot: true,
    };
  }

  private async lookupSlackBotName(botId: string): Promise<string | undefined> {
    if (this.botNameCache.has(botId)) {
      return this.botNameCache.get(botId);
    }
    if (this.botInfoLookupDisabled || !this.api.botsInfo) {
      this.botNameCache.set(botId, undefined);
      return undefined;
    }
    try {
      const bot = await this.api.botsInfo({ bot: botId });
      const name = bot?.name?.trim() || undefined;
      this.botNameCache.set(botId, name);
      return name;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason.includes("missing_scope")) {
        this.botInfoLookupDisabled = true;
        this.logger.warn?.("slack bot name lookup unavailable", {
          reason: "missing_scope",
        });
      }
      this.botNameCache.set(botId, undefined);
      return undefined;
    }
  }

  /**
   * Search the workspace directory.
   *
   * Slack has no server-side user search — `users.list` is the only listing
   * endpoint, it is rate-limited (Tier 2), and it returns the whole workspace.
   * So the roster is fetched once, cached for
   * {@link SLACK_DIRECTORY_CACHE_TTL_MS}, and filtered locally. That keeps
   * per-keystroke searching free after the first call instead of burning the
   * rate limit on every character typed.
   */
  async searchDirectoryActors(
    request: MessagingDirectorySearchRequest,
  ): Promise<MessagingDirectorySearchResult> {
    const limit = Math.max(1, Math.min(request.limit ?? 20, 100));
    const roster = await this.loadDirectoryRoster();
    if (roster.length === 0) return { actors: [] };

    const query = request.query.trim().toLowerCase();
    const matches = query.length === 0
      ? roster
      : roster.filter((actor) =>
          actor.displayName?.toLowerCase().includes(query)
          || actor.username?.toLowerCase().includes(query)
          || actor.platformUserId.toLowerCase() === query,
        );

    return {
      actors: matches.slice(0, limit),
      ...(matches.length > limit ? { truncated: true } : {}),
    };
  }

  private async loadDirectoryRoster(): Promise<MessagingDirectoryActor[]> {
    const now = this.now();
    if (this.directoryRoster && now - this.directoryRosterFetchedAt < SLACK_DIRECTORY_CACHE_TTL_MS) {
      return this.directoryRoster;
    }
    if (this.directoryLookupDisabled || !this.api.usersList) return [];
    // Concurrent keystrokes must not each start a roster fetch.
    if (this.directoryRosterInFlight) return this.directoryRosterInFlight;

    const fetchRoster = async (): Promise<MessagingDirectoryActor[]> => {
      const actors: MessagingDirectoryActor[] = [];
      let cursor: string | undefined;
      try {
        for (let page = 0; page < SLACK_DIRECTORY_MAX_PAGES; page += 1) {
          const response = await this.api.usersList?.({
            limit: SLACK_DIRECTORY_PAGE_SIZE,
            ...(cursor ? { cursor } : {}),
          });
          for (const member of response?.members ?? []) {
            const actor = toDirectoryActor(member);
            if (actor) actors.push(actor);
          }
          cursor = response?.responseMetadata?.nextCursor?.trim() || undefined;
          if (!cursor) break;
        }
        this.directoryRoster = actors;
        this.directoryRosterFetchedAt = this.now();
        return actors;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (reason.includes("missing_scope")) {
          // Without the scope this will never succeed; stop asking and let the
          // capability read false so the UI drops the directory section.
          this.directoryLookupDisabled = true;
          this.capabilityProfile.directory = { supportsActorSearch: false };
          this.logger.warn?.("slack directory lookup unavailable", {
            reason: "missing_scope",
            requiredScope: "users:read",
          });
        } else {
          this.logger.warn?.("slack directory lookup failed", { reason });
        }
        // Serve whatever roster we already had rather than emptying the picker
        // on a transient failure.
        return this.directoryRoster ?? [];
      } finally {
        this.directoryRosterInFlight = undefined;
      }
    };

    this.directoryRosterInFlight = fetchRoster();
    return this.directoryRosterInFlight;
  }

  private async lookupSlackUserProfile(
    userId: string,
  ): Promise<SlackUserProfile | undefined> {
    if (this.userProfileCache.has(userId)) {
      return this.userProfileCache.get(userId);
    }
    if (this.userInfoLookupDisabled || !this.api.usersInfo) {
      this.userProfileCache.set(userId, undefined);
      return undefined;
    }

    try {
      const user = await this.api.usersInfo({ user: userId });
      const displayName =
        user?.profile?.real_name?.trim()
        || user?.real_name?.trim()
        || user?.profile?.display_name?.trim()
        || undefined;
      const username = user?.name?.trim().replace(/^@/, "") || undefined;
      const profile = displayName || username
        ? { displayName, username }
        : undefined;
      this.userProfileCache.set(userId, profile);
      return profile;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason.includes("missing_scope")) {
        this.userInfoLookupDisabled = true;
        this.logger.warn?.("slack user profile lookup unavailable", {
          reason: "missing_scope",
          requiredScope: "users:read",
        });
      } else {
        this.logger.warn?.("slack user profile lookup failed", {
          reason,
          userHash: createHash("sha256").update(userId).digest("hex").slice(0, 8),
        });
      }
      this.userProfileCache.set(userId, undefined);
      return undefined;
    }
  }

  /**
   * Whether an inbound conversation is a Slack group DM (mpim). Message events
   * carry `channel_type: "mpim"` and can be classified synchronously; block
   * actions and slash commands do not, so we fall back to an authoritative
   * (cached) `conversations.info` lookup rather than guessing from the channel
   * name — group DMs have C- or G-prefixed ids and unreliable payload names.
   */
  private async resolveIsGroupDm(params: {
    channelId: string;
    channelType?: string;
  }): Promise<boolean> {
    if (isSlackGroupDm({ channelType: params.channelType })) {
      return true;
    }
    const cached = this.conversationGroupDmCache.get(params.channelId);
    if (cached !== undefined) return cached;
    if (this.conversationInfoLookupDisabled || !this.api.conversationsInfo) {
      return false;
    }
    try {
      const info = await this.api.conversationsInfo({ channel: params.channelId });
      const isGroupDm = info?.is_mpim === true;
      this.conversationGroupDmCache.set(params.channelId, isGroupDm);
      return isGroupDm;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason.includes("missing_scope")) {
        this.conversationInfoLookupDisabled = true;
      }
      return false;
    }
  }

  private async lookupSlackConversationTitle(
    channelId: string,
  ): Promise<string | undefined> {
    if (this.conversationTitleCache.has(channelId)) {
      return this.conversationTitleCache.get(channelId);
    }
    if (this.conversationInfoLookupDisabled || !this.api.conversationsInfo) {
      this.conversationTitleCache.set(channelId, undefined);
      return undefined;
    }

    try {
      const conversation = await this.api.conversationsInfo({ channel: channelId });
      const title = normalizeSlackConversationTitle(conversation?.name);
      this.conversationTitleCache.set(channelId, title);
      return title;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason.includes("missing_scope")) {
        this.conversationInfoLookupDisabled = true;
        this.logger.warn?.("slack conversation lookup unavailable", {
          reason: "missing_scope",
          requiredScopes: requiredConversationReadScopes(channelId),
        });
      } else {
        this.logger.warn?.("slack conversation lookup failed", {
          reason,
          channelHash: createHash("sha256").update(channelId).digest("hex").slice(0, 8),
        });
      }
      this.conversationTitleCache.set(channelId, undefined);
      return undefined;
    }
  }

  private async lookupSlackThreadTitle(
    channelId: string,
    threadTs: string,
  ): Promise<string | undefined> {
    const cacheKey = `${channelId}:${threadTs}`;
    if (this.threadTitleCache.has(cacheKey)) {
      return this.threadTitleCache.get(cacheKey);
    }
    if (this.threadInfoLookupDisabled || !this.api.conversationsReplies) {
      this.threadTitleCache.set(cacheKey, undefined);
      return undefined;
    }

    try {
      const messages = await this.api.conversationsReplies({
        channel: channelId,
        limit: 1,
        ts: threadTs,
      });
      const root = messages.find((message) => message.ts === threadTs) ?? messages[0];
      const title = normalizeSlackAgentSessionTitle(root?.agentSession?.title)
        ?? normalizeSlackThreadTitle(root?.text);
      this.threadTitleCache.set(cacheKey, title);
      return title;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason.includes("missing_scope")) {
        this.threadInfoLookupDisabled = true;
        this.logger.warn?.("slack thread root lookup unavailable", {
          reason: "missing_scope",
          requiredScope: requiredConversationHistoryScope(channelId),
        });
      } else {
        this.logger.warn?.("slack thread root lookup failed", {
          reason,
          channelHash: createHash("sha256").update(channelId).digest("hex").slice(0, 8),
          threadHash: createHash("sha256").update(threadTs).digest("hex").slice(0, 8),
        });
      }
      this.threadTitleCache.set(cacheKey, undefined);
      return undefined;
    }
  }

  private rememberAgentSession(
    channelId: string,
    threadTs: string,
    session: SlackAgentSessionInfo | undefined,
  ): void {
    if (!session) return;
    const key = slackAgentSessionKey(channelId, threadTs);
    const title = normalizeSlackAgentSessionTitle(session.title);
    if (title) {
      this.threadTitleCache.set(key, title);
    }
    const status = normalizeSlackAgentSessionStatus(session.status);
    if (status) {
      this.agentSessionStatuses.set(key, {
        signaledAt: this.now(),
        status,
      });
    }
  }

  /**
   * Fetch recent channel messages for the Automations editor live preview.
   * Best-effort: returns `[]` when the bot lacks `conversations.history` scope
   * or the call fails, so the preview simply falls back to going-forward
   * capture. Newest-first Slack history is reversed to oldest-first.
   */
  async fetchRecentMessages(request: {
    conversationId: string;
    limit?: number;
  }): Promise<MessagingInboundEvent[]> {
    const history = this.api.conversationsHistory?.bind(this.api);
    if (!history) return [];
    const channelId = request.conversationId;
    let messages: SlackHistoryMessageInfo[];
    try {
      messages = await history({
        channel: channelId,
        limit: Math.min(Math.max(request.limit ?? 15, 1), 50),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason.includes("missing_scope")) {
        this.logger.warn?.("slack history preview unavailable", {
          reason: "missing_scope",
          requiredScope: requiredConversationHistoryScope(channelId),
        });
      } else {
        this.logger.warn?.("slack history preview failed", { reason });
      }
      return [];
    }
    const events: MessagingInboundEvent[] = [];
    for (const message of messages) {
      const text = message.text;
      if (!text) continue;
      // Mirror the live handleMessageEvent filter so the preview reflects what
      // a trigger would actually fire on: skip PwrAgent's own posts, and skip
      // any subtype other than file_share (the only subtype the live tap
      // accepts). Without this the preview surfaces the bot's own output and
      // drops file_share messages that triggers DO match.
      if (
        (this.botId && message.bot_id === this.botId) ||
        (this.botUserId && message.user === this.botUserId)
      ) {
        continue;
      }
      if (
        message.subtype
        && message.subtype !== "file_share"
        && message.subtype !== "bot_message"
      ) {
        continue;
      }
      const actor = message.bot_id
        ? await this.actorForSlackBot(message.bot_id, message.bot_profile?.name)
        : message.user
          ? await this.actorForSlackUser(message.user, message.username)
          : undefined;
      if (!actor) continue;
      events.push({
        id: `slack:history:${channelId}:${message.ts ?? this.newEventId("slack-history")}`,
        kind: "text",
        actor,
        channel: {
          channel: this.channel,
          conversation: {
            id: channelId,
            kind: channelId.startsWith("D") ? "dm" : "channel",
            ...(channelId.startsWith("D") ? { isDirectMessage: true } : {}),
          },
        },
        receivedAt: slackTimestampToMs(message.ts) ?? this.now(),
        text,
      });
    }
    return events.reverse();
  }

  private describeFile(file: SlackFileInfo): MessagingAttachmentDescriptor[] {
    const fileIdValidation = validateSlackFileId(file.id);
    if (!file.id) {
      logSlackInvalidIdentifier({
        field: "file_id",
        logger: this.logger,
        reason: "empty",
        value: file.id,
      });
      return [];
    }
    if (!fileIdValidation.ok) {
      logSlackInvalidIdentifier({
        field: "file_id",
        logger: this.logger,
        reason: fileIdValidation.reason,
        value: file.id,
      });
      return [];
    }
    const mimeType = file.mimetype;
    return [
      {
        id: file.id,
        kind: kindForSlackMime(mimeType),
        name: file.name ?? file.title ?? file.id,
        disposition: "available",
        ...(mimeType ? { mimeType } : {}),
        ...(file.size !== undefined ? { sizeBytes: file.size } : {}),
        state: {
          opaque: {
            fileId: file.id,
            ...(file.url_private_download || file.url_private
              ? { url: file.url_private_download ?? file.url_private }
              : {}),
            ...(mimeType ? { mimeType } : {}),
            ...(file.name ?? file.title ? { name: file.name ?? file.title } : {}),
            ...(file.size !== undefined ? { size: file.size } : {}),
          },
        },
      },
    ];
  }

  private async uploadOutboundFiles(params: {
    channelId: string;
    intent: MessagingSurfaceIntent;
    threadTs?: string;
  }): Promise<void> {
    // An intent that carries `requireAttachments` must not report a successful
    // delivery when an attachment was silently skipped — the caller posted the
    // accompanying text before this ran, so a skip leaves text with no file.
    const requireAttachments =
      params.intent.delivery?.requireAttachments === true;
    if (!this.api.uploadFile || params.intent.kind !== "message") {
      if (requireAttachments) {
        throw new Error("Slack cannot upload files with this client.");
      }
      return;
    }
    for (const [index, part] of params.intent.parts.entries()) {
      const image = part.type === "image"
        ? messagingInlineImageBytes(part) ?? parseSlackDataImageUrl(part.url)
        : undefined;
      if (part.type !== "file" && part.type !== "image") continue;
      if (part.type === "image" && !image) {
        // A remote image URL renders through blocks instead of an upload, so
        // only an undecodable inline image is a genuine miss here.
        if (
          requireAttachments
          && (part.data !== undefined || part.url.startsWith("data:"))
        ) {
          throw new Error("Slack could not decode the requested image.");
        }
        continue;
      }
      const data = part.type === "file" ? part.data : image?.data;
      if (!data) {
        if (requireAttachments) {
          throw new Error("Slack could not read the requested attachment.");
        }
        continue;
      }
      const filename = part.type === "file"
        ? part.name
        : part.name ?? `image-${index + 1}.${image?.extension ?? "png"}`;
      await this.api.uploadFile({
        channel: params.channelId,
        data,
        filename,
        mimeType: part.type === "file" ? part.mimeType : image?.mimeType,
        threadTs: params.threadTs,
        title: part.type === "file"
          ? part.description ?? part.name
          : "alt" in part
            ? part.alt ?? filename
            : filename,
      });
    }
  }

  private async deliverActivity(
    intent: MessagingSurfaceIntent & { kind: "activity" },
  ): Promise<MessagingDeliveryResult> {
    if (intent.activity !== "typing") {
      return {
        channel: this.channel,
        deliveredAt: this.now(),
        outcome: "unsupported",
      };
    }

    const target = this.resolveTarget(intent);
    const threadTs = target?.threadTs ?? target?.ts;
    if (!target || !threadTs) {
      return {
        channel: this.channel,
        deliveredAt: this.now(),
        outcome: "discarded",
      };
    }

    const sessionStatus = intent.sessionState
      ?? (intent.state === "active" ? "processing" : "active");
    const sessionKey = slackAgentSessionKey(target.channelId, threadTs);
    const previous = this.agentSessionStatuses.get(sessionKey);
    if (
      previous?.status === sessionStatus
      && (
        sessionStatus !== "processing"
        || this.now() - previous.signaledAt < SLACK_AGENT_SESSION_PROCESSING_REFRESH_MS
      )
    ) {
      return {
        channel: this.channel,
        deliveredAt: this.now(),
        outcome: "signaled",
      };
    }

    try {
      if (this.api.setAgentSessionStatus && !this.agentSessionStatusDisabled) {
        try {
          const session = await this.api.setAgentSessionStatus({
            channelId: target.channelId,
            initiatorUserId:
              intent.audit?.actor.platformUserId !== "unknown"
                ? intent.audit?.actor.platformUserId
                : undefined,
            status: sessionStatus,
            threadTs,
          });
          this.rememberAgentSession(
            target.channelId,
            threadTs,
            session,
          );
          // The mirror must hold what Slack has, not what we asked for.
          // `rememberAgentSession` already recorded a status Slack echoed
          // back; only fill in the requested one when it echoed none.
          this.agentSessionStatuses.set(sessionKey, {
            signaledAt: this.now(),
            status: normalizeSlackAgentSessionStatus(session.status)
              ?? sessionStatus,
          });
          return {
            channel: this.channel,
            deliveredAt: this.now(),
            outcome: "signaled",
          };
        } catch (error) {
          if (!isSlackAgentSessionsUnsupportedError(error)) {
            throw error;
          }
          if (isSlackAgentSessionsCapabilityMissing(error)) {
            this.agentSessionStatusDisabled = true;
          }
          this.logger.warn?.("slack agent session status unavailable; using compatibility bridge", {
            reason: slackErrorReason(error),
            requiredScope: "chat:write",
          });
        }
      }

      if (!this.api.setAssistantThreadStatus || this.assistantThreadStatusDisabled) {
        return {
          channel: this.channel,
          deliveredAt: this.now(),
          outcome: "discarded",
        };
      }
      await this.api.setAssistantThreadStatus({
        channelId: target.channelId,
        status: sessionStatus === "processing" ? "is working on your request..." : "",
        threadTs,
      });
      this.agentSessionStatuses.set(sessionKey, {
        signaledAt: this.now(),
        status: sessionStatus,
      });
      return {
        channel: this.channel,
        deliveredAt: this.now(),
        outcome: "signaled",
      };
    } catch (error) {
      if (isSlackAssistantThreadUnsupportedError(error)) {
        this.assistantThreadStatusDisabled = true;
        this.logger.warn?.("slack assistant thread status unavailable", {
          reason: slackErrorReason(error),
          requiredScope: "chat:write or assistant:write",
        });
        return {
          channel: this.channel,
          deliveredAt: this.now(),
          outcome: "discarded",
        };
      }
      return {
        channel: this.channel,
        deliveredAt: this.now(),
        errorMessage: error instanceof Error ? error.message : String(error),
        outcome: "failed",
      };
    }
  }

  private isDuplicateMessageEvent(
    event: SlackMessageEvent,
    ids: { channelId: string; teamId?: string; ts: string; userId: string },
  ): boolean {
    const now = this.now();
    this.pruneRecentInboundMessageEvents(now);
    const key = [
      ids.teamId ?? "",
      ids.channelId,
      ids.userId,
      ids.ts,
      event.thread_ts ?? "",
      event.text ?? "",
      (event.files ?? []).map((file) => file.id ?? "").join(","),
    ].join("\u001f");
    if (this.recentInboundMessageEvents.has(key)) {
      return true;
    }
    this.recentInboundMessageEvents.set(key, now);
    return false;
  }

  private pruneRecentInboundMessageEvents(now: number): void {
    for (const [key, seenAt] of this.recentInboundMessageEvents) {
      if (
        now - seenAt > SLACK_INBOUND_EVENT_DEDUPE_TTL_MS
        || this.recentInboundMessageEvents.size > SLACK_INBOUND_EVENT_DEDUPE_MAX
      ) {
        this.recentInboundMessageEvents.delete(key);
      }
    }
  }

  private newEventId(prefix: string): string {
    return `${prefix}:${this.now()}:${randomBytes(6).toString("hex")}`;
  }

  private emitInboundRejected(event: MessagingRejectedInboundEvent): void {
    // Log only the event kind and reason, never the actor or conversation ids.
    void notifyEachListenerAsync(this.inboundRejectedListeners, event, (error) => {
      this.logger.warn?.("slack inbound-rejected listener failed", {
        error: error instanceof Error ? error.message : String(error),
        kind: event.kind,
        reason: event.reason,
      });
    });
  }
}

export function createSlackAdapter(
  config: SlackMessagingConfig,
  callbackHandleStore: MessagingCallbackHandleStore,
  logger: SlackProviderLogger,
): SlackAdapter {
  return new SlackAdapter({ config, callbackHandleStore, logger });
}

export function createSlackApi(botToken: string): SlackApi {
  const client = new WebClient(botToken, { rejectRateLimitedCalls: true });
  return {
    async startStream(params) {
      const response = await client.chat.startStream({
        channel: params.channel,
        chunks: params.chunks,
        thread_ts: params.threadTs,
        task_display_mode: params.taskDisplayMode,
        ...(params.recipientUserId
          ? { recipient_user_id: params.recipientUserId }
          : {}),
        ...(params.recipientTeamId
          ? { recipient_team_id: params.recipientTeamId }
          : {}),
      });
      return normalizeSlackMessageResult(response);
    },
    async appendStream(params) {
      await client.chat.appendStream({
        channel: params.channel,
        chunks: params.chunks,
        ts: params.ts,
      });
    },
    async stopStream(params) {
      await client.chat.stopStream({
        channel: params.channel,
        ts: params.ts,
        ...(params.chunks ? { chunks: params.chunks } : {}),
        ...(params.sessionStatus ? { session_status: params.sessionStatus } : {}),
      });
    },
    async authTest() {
      return (await client.auth.test()) as SlackAuthTestResult;
    },
    async setAssistantThreadStatus(params) {
      const assistant = client.assistant as unknown as {
        threads?: {
          setStatus(input: {
            channel_id: string;
            loading_messages?: string[];
            status: string;
            thread_ts: string;
          }): Promise<unknown>;
        };
      };
      if (!assistant.threads?.setStatus) {
        throw new Error("Slack assistant.threads.setStatus is unavailable");
      }
      await assistant.threads.setStatus({
        channel_id: params.channelId,
        ...(params.loadingMessages ? { loading_messages: params.loadingMessages } : {}),
        status: params.status,
        thread_ts: params.threadTs,
      });
    },
    async setAssistantThreadTitle(params) {
      await client.assistant.threads.setTitle({
        channel_id: params.channelId,
        thread_ts: params.threadTs,
        title: params.title,
      });
    },
    async setAgentSessionStatus(params) {
      const response = await client.apiCall(
        "agents.sessions.setStatus",
        {
          channel_id: params.channelId,
          status: params.status,
          thread_ts: params.threadTs,
          ...(params.initiatorUserId
            ? { initiator_user_id: params.initiatorUserId }
            : {}),
        },
      ) as AgentsSessionsSetStatusResponse;
      return {
        ...(normalizeSlackAgentSessionStatus(response.status ?? response.agent_status)
          ? {
              status: normalizeSlackAgentSessionStatus(
                response.status ?? response.agent_status,
              ),
            }
          : {}),
        ...(normalizeSlackAgentSessionTitle(response.title)
          ? { title: normalizeSlackAgentSessionTitle(response.title) }
          : {}),
        ...(typeof response.warning === "string"
          ? { warning: response.warning }
          : {}),
      };
    },
    async renameAgentSession(params) {
      const response = await client.apiCall(
        "agents.sessions.rename",
        {
          channel_id: params.channelId,
          thread_ts: params.threadTs,
          title: params.title,
        },
      ) as AgentsSessionsRenameResponse;
      return {
        ...(normalizeSlackAgentSessionTitle(response.title)
          ? { title: normalizeSlackAgentSessionTitle(response.title) }
          : {}),
        ...(typeof response.warning === "string"
          ? { warning: response.warning }
          : {}),
      };
    },
    async conversationsInfo(params) {
      const response = await client.conversations.info(params);
      return response.channel as SlackConversationInfo | undefined;
    },
    async conversationHasMember(params) {
      let cursor: string | undefined;
      // Authorization checks one selected channel, never unrelated chats.
      // A large membership list or missing scope is unknown, not permission.
      for (let page = 0; page < 5; page++) {
        const response = await client.conversations.members({ channel: params.channel, cursor, limit: 200 });
        if (response.members?.includes(params.userId)) return true;
        cursor = response.response_metadata?.next_cursor?.trim();
        if (!cursor) return false;
        if (cursor.length > 2048) return undefined;
      }
      return undefined;
    },
    async conversationsHistory(params) {
      const response = await client.conversations.history(params);
      return attachSlackAgentSession(
        (response.messages ?? []) as SlackHistoryMessageInfo[],
        readSlackAgentSessionFromResponse(response),
      );
    },
    async conversationsReplies(params) {
      const response = await client.conversations.replies(params);
      return attachSlackAgentSession(
        (response.messages ?? []) as SlackThreadMessageInfo[],
        readSlackAgentSessionFromResponse(response),
      );
    },
    async deleteMessage(params) {
      await client.chat.delete(params);
    },
    async downloadFile(params) {
      const response = await fetch(params.url, {
        signal: params.signal,
        headers: { Authorization: `Bearer ${botToken}` },
      });
      return readAttachmentResponse(response, params.maxBytes, {
        http: `Slack file download failed: HTTP ${response.status}`,
        limit: "Slack file exceeds configured download limit",
      });
    },
    async filesInfo(params, signal) {
      // Slack accepts fetch options per client. Keep this deadline local to
      // the lookup and prevent SDK retries after the slot has been released.
      const lookup = signal ? new WebClient(botToken, {
        rejectRateLimitedCalls: true,
        retryConfig: { retries: 0 },
        fetch: (url, init) => fetch(url, { ...init, signal }),
      }) : client;
      const response = await lookup.files.info(params);
      return response.file as SlackFileInfo | undefined;
    },
    async getPermalink(params) {
      const response = await client.chat.getPermalink({
        channel: params.channel,
        message_ts: params.messageTs,
      });
      return typeof response.permalink === "string"
        ? response.permalink
        : undefined;
    },
    async postMessage(params) {
      return normalizeSlackMessageResult(await client.chat.postMessage(
        params as unknown as Parameters<typeof client.chat.postMessage>[0],
      ));
    },
    async publishHomeView(params) {
      await client.views.publish({
        user_id: params.userId,
        view: params.view as unknown as Parameters<typeof client.views.publish>[0]["view"],
      });
    },
    async updateMessage(params) {
      return normalizeSlackMessageResult(await client.chat.update(
        params as unknown as Parameters<typeof client.chat.update>[0],
      ));
    },
    async usersInfo(params) {
      const response = await client.users.info(params);
      return response.user as SlackUserInfo | undefined;
    },
    async botsInfo(params) {
      const response = await client.bots.info({ bot: params.bot });
      const bot = response.bot as { name?: string } | undefined;
      return bot ? { name: bot.name } : undefined;
    },
    async usersList(params) {
      const response = await client.users.list({
        ...(params.cursor ? { cursor: params.cursor } : {}),
        ...(params.limit ? { limit: params.limit } : {}),
      });
      const metadata = (response as { response_metadata?: { next_cursor?: string } })
        .response_metadata;
      return {
        members: response.members as SlackUserListMember[] | undefined,
        ...(metadata?.next_cursor
          ? { responseMetadata: { nextCursor: metadata.next_cursor } }
          : {}),
      };
    },
    async uploadFile(params) {
      const files = client.files as unknown as {
        uploadV2(input: Record<string, unknown>): Promise<unknown>;
      };
      await files.uploadV2({
        channel_id: params.channel,
        file: Buffer.from(params.data),
        filename: params.filename,
        ...(params.mimeType ? { filetype: params.mimeType } : {}),
        ...(params.threadTs ? { thread_ts: params.threadTs } : {}),
        ...(params.title ? { title: params.title } : {}),
      });
    },
  };
}

export function createSlackSocketClient(
  appToken: string | undefined,
  logger: SlackProviderLogger = {},
): SlackSocketClient | undefined {
  if (!appToken?.trim()) {
    return undefined;
  }
  const diagnostics = new SlackSocketDiagnostics(logger, [appToken]);
  const client = new SocketModeClient({
    appToken,
    autoReconnectEnabled: true,
    logger: diagnostics.sdkLogger,
  });
  diagnostics.attach(client);
  return new SlackSocketModeConnection(client as unknown as SlackSocketModeClientWithDiscovery);
}

type SlackSocketModeClientWithDiscovery = SlackSocketClient & {
  retrieveWSSURL(): Promise<string>;
};

export class SlackSocketModeConnection implements SlackSocketClient {
  private lifecycleGeneration = 0;

  constructor(
    private readonly client: SlackSocketModeClientWithDiscovery,
  ) {
    // SocketModeClient.start() awaits apps.connections.open before it creates
    // `websocket`. Its public disconnect() cannot close anything during that
    // gap, so guard the SDK's discovery seam and reject before the suspended
    // start continuation can construct and connect a SlackWebSocket.
    const retrieveWSSURL = client.retrieveWSSURL.bind(client);
    client.retrieveWSSURL = async () => {
      const lifecycleGeneration = this.lifecycleGeneration;
      const url = await retrieveWSSURL();
      if (lifecycleGeneration !== this.lifecycleGeneration) {
        throw new Error("Slack Socket Mode startup was cancelled.");
      }
      return url;
    };
  }

  disconnect(): Promise<void> {
    this.lifecycleGeneration += 1;
    return this.client.disconnect();
  }

  off(event: string, listener: (payload: unknown) => void): unknown {
    return this.client.off?.(event, listener);
  }

  on(event: string, listener: (payload: unknown) => void): unknown {
    return this.client.on(event, listener);
  }

  removeAllListeners(event?: string): unknown {
    return this.client.removeAllListeners?.(event);
  }

  async start(): Promise<unknown> {
    this.lifecycleGeneration += 1;
    return await this.client.start();
  }
}

/**
 * Project a `users.list` member onto the shared directory actor shape.
 *
 * Deactivated accounts and Slackbot are dropped: an automation filtered on
 * someone who can no longer post would silently never fire. Bots and apps are
 * kept — they are the senders most alert automations actually target.
 */
function toDirectoryActor(
  member: SlackUserListMember,
): MessagingDirectoryActor | undefined {
  const platformUserId = member.id?.trim();
  if (!platformUserId) return undefined;
  if (member.deleted) return undefined;
  if (platformUserId === "USLACKBOT") return undefined;

  const displayName =
    member.profile?.real_name?.trim()
    || member.real_name?.trim()
    || member.profile?.display_name?.trim()
    || undefined;
  const username = member.name?.trim().replace(/^@/, "") || undefined;
  const isBot = Boolean(member.is_bot || member.is_app_user);
  // Inbound bot messages carry the app's BOT id (B…) as the actor, not the
  // bot's user id (U…) — so a sender filter built from the user id would never
  // match a single event. Suggest the id events actually carry.
  const botId = member.profile?.bot_id?.trim();
  return {
    platformUserId: isBot && botId ? botId : platformUserId,
    ...(displayName ? { displayName } : {}),
    ...(username ? { username } : {}),
    ...(isBot ? { isBot: true } : {}),
  };
}

/** Attachment content, bounded — a runaway integration can attach a lot. */
const MAX_ATTACHMENT_TEXT_CHARS = 4_000;

function slackAttachmentText(
  attachments: SlackMessageAttachment[] | undefined,
): string {
  if (!attachments || attachments.length === 0) return "";
  const parts: string[] = [];
  for (const attachment of attachments) {
    const title = attachment.title?.trim();
    const body = (attachment.text ?? attachment.fallback ?? "").trim();
    if (title) parts.push(title);
    if (body && body !== title) parts.push(body);
  }
  const joined = parts.join("\n");
  return joined.length > MAX_ATTACHMENT_TEXT_CHARS
    ? joined.slice(0, MAX_ATTACHMENT_TEXT_CHARS)
    : joined;
}

function hostFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function slackConversationUrl(channelId: string, teamId?: string): string {
  const url = new URL("https://slack.com/app_redirect");
  url.searchParams.set("channel", channelId);
  if (teamId) {
    url.searchParams.set("team", teamId);
  }
  return url.toString();
}

export function stripBotMention(text: string, botUserId: string | undefined): string {
  if (!botUserId) return text;
  const mention = `<@${botUserId}>`;
  const mentionIndex = findSlackMentionOutsideCode(text, mention);
  if (mentionIndex < 0) return text;

  const before = text.slice(0, mentionIndex);
  const after = text.slice(mentionIndex + mention.length);
  const trailingWhitespace = before.match(/[ \t]+$/u)?.[0] ?? "";
  const leadingWhitespace = after.match(/^[ \t]+/u)?.[0] ?? "";
  const prefix = before.slice(0, before.length - trailingWhitespace.length);
  const suffix = after.slice(leadingWhitespace.length);
  const prefixEndsLine = prefix.length === 0 || /[\r\n]$/u.test(prefix);
  const suffixStartsLine = suffix.length === 0 || /^[\r\n]/u.test(suffix);
  const needsSpace = !prefixEndsLine
    && !suffixStartsLine
    && Boolean(trailingWhitespace || leadingWhitespace);
  return `${prefix}${needsSpace ? " " : ""}${suffix}`;
}

function findSlackMentionOutsideCode(text: string, mention: string): number {
  let inFencedCode = false;
  let inInlineCode = false;
  for (let index = 0; index < text.length;) {
    if (!inInlineCode && text.startsWith("```", index)) {
      inFencedCode = !inFencedCode;
      index += 3;
      continue;
    }
    if (!inFencedCode && text[index] === "`") {
      inInlineCode = !inInlineCode;
      index += 1;
      continue;
    }
    if (!inFencedCode && !inInlineCode && text.startsWith(mention, index)) {
      return index;
    }
    index += 1;
  }
  return -1;
}

function clampSlackTaskField(value: string): string {
  return value.length <= 256 ? value : `${value.slice(0, 255)}…`;
}

function workingCardTaskSlotId(
  key: string,
  slot: number | "terminal",
): string {
  const keyHash = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return `pwragent:${keyHash}:${slot}`;
}

function parseCommand(text: string): { command: string; args: string[] } | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return undefined;
  const [commandWithSlash, ...args] = trimmed.split(/\s+/);
  const command = commandWithSlash?.replace(/^\//, "");
  return command ? { command, args } : undefined;
}

function normalizeSlackSlashCommand(
  command: string,
  prefix: string | undefined,
): string {
  const stripped = command.replace(/^\//, "").toLowerCase();
  const normalizedPrefix = prefix?.trim().toLowerCase() ?? "";
  if (normalizedPrefix && stripped.startsWith(normalizedPrefix)) {
    return stripped.slice(normalizedPrefix.length);
  }
  return stripped;
}

function readSlackSurfaceState(
  surface: MessagingSurfaceRef | undefined,
): SlackSurfaceOpaqueState | undefined {
  return readSlackOpaqueState(surface?.state?.opaque);
}

function readSlackAdapterState(
  state: MessagingAdapterState | undefined,
): SlackSurfaceOpaqueState & { teamId?: string } | undefined {
  return readSlackOpaqueState(state?.opaque);
}

function readSlackOpaqueState(
  opaque: MessagingJsonValue | undefined,
): SlackSurfaceOpaqueState & { teamId?: string } | undefined {
  if (!opaque || typeof opaque !== "object" || Array.isArray(opaque)) {
    return undefined;
  }
  const record = opaque as Record<string, MessagingJsonValue>;
  const messageTimestamps = Array.isArray(record.messageTimestamps)
    ? record.messageTimestamps
      .filter((value): value is string => typeof value === "string")
      .slice(0, 100)
    : [];
  return {
    ...(typeof record.channelId === "string" ? { channelId: record.channelId } : {}),
    ...(messageTimestamps.length > 0 ? { messageTimestamps } : {}),
    ...(typeof record.teamId === "string" ? { teamId: record.teamId } : {}),
    ...(typeof record.threadTs === "string" ? { threadTs: record.threadTs } : {}),
    ...(typeof record.ts === "string" ? { ts: record.ts } : {}),
    ...(typeof record.workingCardKey === "string"
      ? { workingCardKey: record.workingCardKey }
      : {}),
  };
}

function slackManagedThreadTarget(
  channel: MessagingChannelRef,
  routingState: MessagingAdapterState | undefined,
): { channelId: string; teamId?: string; threadTs: string } | undefined {
  if (channel.conversation.kind === "thread") {
    return undefined;
  }
  const state = readSlackAdapterState(routingState);
  const channelId = channel.conversation.id;
  const threadTs = state?.ts;
  if (
    !validateSlackChannelId(channelId).ok
    || (state?.channelId !== undefined && state.channelId !== channelId)
    || !validateSlackMessageTs(threadTs).ok
  ) {
    return undefined;
  }
  return {
    channelId,
    ...(state?.teamId && validateSlackTeamId(state.teamId).ok
      ? { teamId: state.teamId }
      : {}),
    threadTs: threadTs!,
  };
}

function slackAgentSessionTarget(
  channel: MessagingChannelRef,
  routingState: MessagingAdapterState | undefined,
): { channelId: string; threadTs: string } | undefined {
  const state = readSlackAdapterState(routingState);
  const channelId =
    state?.channelId
    ?? channel.conversation.parentConversationId
    ?? channel.conversation.id;
  // No `state.ts` fallback: that is the inbound message (or our own status
  // card) and is not an Agent Session root. Renaming a pseudo-thread built
  // from it targets the wrong conversation, so a non-thread surface stays
  // `unsupported`, matching `slackManagedThreadTarget`.
  const threadTs =
    state?.threadTs
    ?? channel.conversation.parentId;
  if (
    !validateSlackChannelId(channelId).ok
    || !validateSlackMessageTs(threadTs).ok
  ) {
    return undefined;
  }
  return { channelId, threadTs: threadTs! };
}

function slackAgentSessionKey(channelId: string, threadTs: string): string {
  return `${channelId}:${threadTs}`;
}

function callbackAllowedActorIds(
  intent: MessagingSurfaceIntent,
  fallbackActorId: string,
): string[] {
  if (intent.allowedActorIds && intent.allowedActorIds.length > 0) {
    return intent.allowedActorIds;
  }
  const actorId = intent.audit?.actor.platformUserId ?? fallbackActorId;
  return actorId ? [actorId] : ["unknown"];
}

function slackContactsFromIds(
  ids: readonly string[],
  previous: readonly SlackAuthorizedContact[] | undefined,
  actors?: readonly MessagingActorIdentity[],
): SlackAuthorizedContact[] {
  const previousById = new Map((previous ?? []).map((contact) => [contact.id, contact]));
  if (!actors) {
    return ids.map((id) => previousById.get(id) ?? { id, displayName: "" });
  }
  const actorById = new Map(
    actors.map((actor) => [actor.platformUserId, actor]),
  );
  return ids.map((id) => {
    const previousContact = previousById.get(id);
    const actor = actorById.get(id);
    if (!actor) return previousContact ?? { id, displayName: "" };
    return {
      id,
      displayName: actor.displayName ?? "",
      ...(actor.username ? { username: actor.username } : {}),
      ...(previousContact?.responseMode
        ? { responseMode: previousContact.responseMode }
        : {}),
    };
  });
}

// All four fall back to the shared locked-down defaults so the adapter's gate
// can never be looser than what the settings screen shows. Callers that want a
// broader posture must set the mode explicitly.
function slackTeamAuthorizationMode(
  config: SlackMessagingConfig,
): MessagingAuthorizationMode {
  return config.teamAuthorizationMode ?? SLACK_TEAM_AUTHORIZATION_MODE_DEFAULT;
}

function slackChannelAuthorizationMode(
  config: SlackMessagingConfig,
): MessagingAuthorizationMode {
  return (
    config.channelAuthorizationMode ?? SLACK_CHANNEL_AUTHORIZATION_MODE_DEFAULT
  );
}

function slackDmAccessMode(
  config: SlackMessagingConfig,
): MessagingDmAccessMode {
  return config.dmAccessMode ?? SLACK_DM_ACCESS_MODE_DEFAULT;
}

function slackChannelUserAccessMode(
  config: SlackMessagingConfig,
): MessagingChannelUserAccessMode {
  return config.channelUserAccessMode ?? SLACK_CHANNEL_USER_ACCESS_MODE_DEFAULT;
}

function slackGroupDmAccessMode(
  config: SlackMessagingConfig,
): MessagingGroupDmAccessMode {
  return config.groupDmAccessMode ?? SLACK_GROUP_DM_ACCESS_MODE_DEFAULT;
}

/**
 * Detect a Slack multi-person DM (mpim / "group DM") from the one synchronous
 * signal we can trust: message events carry `channel_type: "mpim"`. We do NOT
 * classify on the channel *name*: interactive (block action) and slash payloads
 * carry only a name, and a name is attacker-influenceable. Slack names group DMs
 * `mpdm-…`, but nothing stops a regular channel from being named `mpdm-…` too —
 * trusting that prefix would route such a channel through the looser group-DM
 * gate (`groupDmAccessMode` + authorized user), letting an authorized user slip
 * past the team/channel allowlists. Name-only paths resolve authoritatively via
 * `conversations.info.is_mpim` in `resolveIsGroupDm` instead.
 */
function isSlackGroupDm(params: { channelType?: string }): boolean {
  return params.channelType === "mpim";
}

function callbackBindingId(intent: MessagingSurfaceIntent): string | undefined {
  return intent.audit?.bindingId ?? intent.bindingId;
}

function slackReplyContinuation(params: {
  channelId: string;
  channelRef: MessagingChannelRef;
  rootTs: string;
}): NonNullable<MessagingDeliveryResult["continuation"]> {
  const sourceConversation = params.channelRef.conversation;
  return {
    channel: {
      channel: "slack",
      conversation: {
        id: params.channelId,
        isDirectMessage: true,
        kind: "thread",
        parentId: params.rootTs,
        parentConversationId: params.channelId,
        ...(sourceConversation.workspaceId
          ? { workspaceId: sourceConversation.workspaceId }
          : {}),
        ...(sourceConversation.title
          ? { parentTitle: sourceConversation.title }
          : {}),
      },
    },
    routingState: {
      opaque: {
        channelId: params.channelId,
        threadTs: params.rootTs,
        ...(sourceConversation.workspaceId
          ? { teamId: sourceConversation.workspaceId }
          : {}),
      },
    },
  };
}

function slackCallbackRecordId(
  handle: string,
  params: {
    bindingId?: string;
    channelRef: MessagingChannelRef;
  },
): string {
  const conversation = params.channelRef.conversation;
  const deliveryScope = createHash("sha256")
    .update(
      JSON.stringify([
        params.channelRef.channel,
        conversation.id,
        conversation.parentId ?? null,
        params.bindingId ?? null,
        ...(params.channelRef.connectionId === undefined ? [] : [params.channelRef.connectionId]),
      ]),
    )
    .digest("base64url")
    .slice(0, 18);
  return `slack-callback:${handle}:${deliveryScope}`;
}

function readSlackAttachmentState(
  state: MessagingAdapterState | undefined,
):
  | {
      fileId?: string;
      mimeType?: string;
      name?: string;
      size?: number;
      url?: string;
    }
  | undefined {
  const opaque = state?.opaque;
  if (!opaque || typeof opaque !== "object" || Array.isArray(opaque)) {
    return undefined;
  }
  const record = opaque as Record<string, MessagingJsonValue>;
  return {
    ...(typeof record.fileId === "string" ? { fileId: record.fileId } : {}),
    ...(typeof record.mimeType === "string" ? { mimeType: record.mimeType } : {}),
    ...(typeof record.name === "string" ? { name: record.name } : {}),
    ...(typeof record.size === "number" ? { size: record.size } : {}),
    ...(typeof record.url === "string" ? { url: record.url } : {}),
  };
}

function kindForSlackMime(mimeType: string | undefined): MessagingAttachmentDescriptor["kind"] {
  if (!mimeType) return "unknown";
  if (mimeType.startsWith("image/gif")) return "gif";
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("audio/")) return "audio";
  if (mimeType.startsWith("video/")) return "video";
  return "file";
}

function parseSlackDataImageUrl(
  url: string,
): { data: Uint8Array; extension: string; mimeType: string } | undefined {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/]+={0,2})$/iu.exec(url);
  if (!match) {
    return undefined;
  }
  const mimeType = match[1]?.toLowerCase();
  const payload = match[2];
  if (!mimeType || !payload) {
    return undefined;
  }
  const extension = mimeType === "image/jpeg"
    ? "jpg"
    : mimeType.split("/")[1]?.replace(/[^a-z0-9]/giu, "") || "png";
  return {
    data: Buffer.from(payload, "base64"),
    extension,
    mimeType,
  };
}

function normalizeSlackMessageResult(value: unknown): SlackMessageResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const record = value as Record<string, unknown>;
  const agentSession = readSlackAgentSessionFromResponse(record);
  return {
    ...(agentSession ? { agentSession } : {}),
    ...(typeof record.channel === "string" ? { channel: record.channel } : {}),
    ...(typeof record.ts === "string" ? { ts: record.ts } : {}),
  };
}

function readSlackAgentSession(value: unknown): SlackAgentSessionInfo | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const status = normalizeSlackAgentSessionStatus(record.status);
  const title = normalizeSlackAgentSessionTitle(record.title);
  if (!status && !title) return undefined;
  return {
    ...(status ? { status } : {}),
    ...(title ? { title } : {}),
  };
}

function readSlackAgentSessionFromResponse(
  value: unknown,
): SlackAgentSessionInfo | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const message = readPlainRecord(record.message);
  const nestedMessage = readPlainRecord(message?.message);
  return readSlackAgentSession(record.agent_session ?? record.agentSession)
    ?? readSlackAgentSession(message?.agent_session ?? message?.agentSession)
    ?? readSlackAgentSession(
      nestedMessage?.agent_session ?? nestedMessage?.agentSession,
    );
}

function attachSlackAgentSession<
  Message extends { agentSession?: SlackAgentSessionInfo },
>(
  messages: Message[],
  agentSession: SlackAgentSessionInfo | undefined,
): Message[] {
  if (messages.length === 0) return messages;
  return messages.map((message, index) => {
    const resolved = readSlackAgentSessionFromResponse(message)
      ?? (index === 0 ? agentSession : undefined);
    return resolved ? { ...message, agentSession: resolved } : message;
  });
}

function readPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function normalizeSlackAgentSessionStatus(
  value: unknown,
): SlackAgentSessionStatus | undefined {
  return value === "active"
    || value === "processing"
    || value === "suspended"
    || value === "closed"
    ? value
    : undefined;
}

function normalizeSlackAgentSessionTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized ? normalized.slice(0, 200) : undefined;
}

function normalizeSlackTaskDisplayMode(
  value: SlackWorkingCardIntent["card"]["displayHint"],
): "timeline" | "plan" {
  return value === "plan" ? "plan" : "timeline";
}

function normalizeSlackConversationTitle(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  const lower = normalized.toLowerCase();
  if (lower === "privategroup" || lower === "directmessage") return undefined;
  return normalized;
}

function normalizeSlackThreadTitle(value: string | undefined): string | undefined {
  const normalized = value
    ?.replace(/:[A-Za-z0-9_+-]+:/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return undefined;
  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

function requiredConversationReadScopes(channelId: string): string {
  if (channelId.startsWith("C")) return "channels:read";
  if (channelId.startsWith("D")) return "im:read";
  if (channelId.startsWith("G")) return "groups:read or mpim:read";
  return "channels:read/groups:read/im:read/mpim:read";
}

function requiredConversationHistoryScope(channelId: string): string {
  if (channelId.startsWith("C")) return "channels:history";
  if (channelId.startsWith("D")) return "im:history";
  if (channelId.startsWith("G")) return "groups:history or mpim:history";
  return "channels:history/groups:history/im:history/mpim:history";
}

function slackTimestampToMs(ts: string | undefined): number | undefined {
  if (!ts) return undefined;
  const seconds = Number.parseFloat(ts);
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined;
}

function retryAfterMsFromError(error: unknown): number | undefined {
  const explicitMilliseconds = readNumberProperty(error, "retryAfterMs");
  if (explicitMilliseconds !== undefined) {
    return Math.ceil(explicitMilliseconds);
  }
  const retryAfter =
    readNumberProperty(error, "retryAfter")
    ?? readNumberProperty(error, "retry_after");
  if (retryAfter !== undefined) {
    return retryAfter > 1_000 ? Math.ceil(retryAfter) : Math.ceil(retryAfter * 1000);
  }
  const status = readNumberProperty(error, "status") ?? readNumberProperty(error, "code");
  return status === 429 ? 1_000 : undefined;
}

/**
 * Fall back to the Assistant-thread bridge for *this* call. Covers both
 * workspace-wide capability gaps and per-conversation refusals such as
 * `not_an_agent_session`.
 */
function isSlackAgentSessionsUnsupportedError(error: unknown): boolean {
  const reason = slackErrorReason(error).toLowerCase();
  return isSlackAgentSessionsCapabilityMissing(error)
    || reason.includes("not_an_agent")
    || reason.includes("not an agent")
    || reason.includes("agent_not")
    || reason.includes("unsupported");
}

/**
 * Latch the capability off for the whole adapter. Only reasons that hold
 * for every conversation belong here: a per-conversation refusal such as
 * `not_an_agent_session` (an ordinary channel thread) or a per-call
 * `unsupported_arguments` must not disable Agent Sessions in the DMs where
 * the API works, because nothing ever clears these flags.
 */
function isSlackAgentSessionsCapabilityMissing(error: unknown): boolean {
  const reason = slackErrorReason(error).toLowerCase();
  return reason.includes("missing_scope")
    || reason.includes("feature_not_enabled")
    || reason.includes("method_not_supported")
    || reason.includes("unknown_method");
}

function isSlackAssistantThreadUnsupportedError(error: unknown): boolean {
  const reason = slackErrorReason(error).toLowerCase();
  return reason.includes("missing_scope")
    || reason.includes("not_assistant")
    || reason.includes("assistant_not")
    || reason.includes("not an assistant")
    || reason.includes("method_not_supported")
    || reason.includes("unsupported");
}

function slackErrorReason(error: unknown): string {
  const dataError = readNestedStringProperty(error, "data", "error");
  const dataNeeded = readNestedStringProperty(error, "data", "needed");
  const message = error instanceof Error ? error.message : String(error);
  return [dataError, dataNeeded, message].filter(Boolean).join(" ");
}

function readNumberProperty(value: unknown, key: string): number | undefined {
  if (!value || typeof value !== "object" || !(key in value)) {
    return undefined;
  }
  const property = (value as Record<string, unknown>)[key];
  return typeof property === "number" && Number.isFinite(property)
    ? property
    : undefined;
}

function readNestedStringProperty(
  value: unknown,
  parentKey: string,
  childKey: string,
): string | undefined {
  if (!value || typeof value !== "object" || !(parentKey in value)) {
    return undefined;
  }
  const parent = (value as Record<string, unknown>)[parentKey];
  if (!parent || typeof parent !== "object" || !(childKey in parent)) {
    return undefined;
  }
  const property = (parent as Record<string, unknown>)[childKey];
  return typeof property === "string" ? property : undefined;
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.byteLength === rightBuffer.byteLength
    && timingSafeEqual(leftBuffer, rightBuffer);
}

function slackWorkspaceBucketId(workspaceId: string, method: string): string {
  return `slack:workspace:${workspaceId}:${method}`;
}
