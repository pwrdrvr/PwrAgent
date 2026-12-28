import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { Bot, GrammyError, HttpError, InputFile } from "grammy";
import type {
  MessagingPrivateConversationResolveResult,
  MessagingAdapterState,
  MessagingAdapterAuthorizationUpdate,
  MessagingAdapterRenderingPreferencesUpdate,
  MessagingCapabilityProfile,
  MessagingRateLimitBucket,
  MessagingRateLimitCarryover,
  MessagingContentPart,
  MessagingAttachmentDescriptor,
  MessagingAttachmentDownloadRequest,
  MessagingAttachmentDownloadResult,
  MessagingCallbackHandleStore,
  MessagingConversationTitleSupportRequest,
  MessagingConversationTitleUpdateRequest,
  MessagingConversationTitleUpdateResult,
  MessagingDeliveryControl,
  MessagingDeliveryResult,
  MessagingDeliveryScope,
  MessagingDmPairingAddress,
  MessagingFilePart,
  MessagingImagePart,
  MessagingClientRateLimitStrategy,
  MessagingInboundEvent,
  MessagingInboundReceipt,
  MessagingInboundRejectedListener,
  MessagingManagedConversationActionRequest,
  MessagingManagedConversationActionResult,
  MessagingManagedConversationCreateRequest,
  MessagingManagedConversationCreateResult,
  MessagingManagedConversationRightsRequest,
  MessagingManagedConversationRightsResult,
  MessagingCommandVerb,
  MessagingChannelRef,
  MessagingRateLimitInfo,
  MessagingAuthorizationRejection,
  MessagingRejectedInboundEvent,
  MessagingResponseMode,
  MessagingSurfaceAction,
  MessagingSurfaceIntent,
} from "@pwragent/messaging-interface";
import {
  MessagingConnectionError,
  readAttachmentResponse,
  captureMessagingInboundReceipt,
  evictStaleStreamAnchors,
  looksLikePairingAttempt,
  layoutMessagingActionRows,
  MESSAGING_CALLBACK_HANDLE_TTL_MS,
  MESSAGING_COMMAND_CATALOG,
  MESSAGING_PAIRING_COMMAND,
  MESSAGING_PAIRING_TOKEN_PATTERN,
  MESSAGING_RETRY_AFTER_MAX_MS,
  MESSAGING_RATE_LIMIT_SAFETY_BUFFER_MS,
  MessagingRateLimitGate,
  messagingInlineImageBytes,
  notifyEachListener,
  notifyEachListenerAsync,
} from "@pwragent/messaging-interface";
import type { TelegramMessagingConfig } from "./telegram-config.ts";
import { scrubBotToken } from "./telegram-error.ts";
import {
  actionsForTelegramIntent,
  richMessageForTelegramIntent,
  richMessageForTelegramText,
  splitTelegramHtml,
  TELEGRAM_CALLBACK_DATA_LIMIT_BYTES,
  type TelegramInlineKeyboardMarkup,
  type TelegramInputRichMessage,
  type TelegramRichMessageMediaPart,
  textForTelegramIntent,
} from "./telegram-formatting.ts";
import {
  logTelegramInvalidIdentifier,
  validateTelegramCallbackData,
  validateTelegramCallbackQueryId,
  validateTelegramChatId,
  validateTelegramFileId,
  validateTelegramPositiveId,
  type TelegramIdentifierField,
} from "./validate-ids.ts";

const TELEGRAM_ALLOWED_UPDATES = ["message", "callback_query"];
const TELEGRAM_DM_PAIRING_PREFIX = "pair_";
const TELEGRAM_DM_PAIRING_COMMAND = `/start ${TELEGRAM_DM_PAIRING_PREFIX}`;
const TELEGRAM_STARTUP_RETRY_DELAYS_MS = [1_000, 3_000];
const TELEGRAM_STARTUP_IDENTITY_TIMEOUT_MS = 5_000;
const TELEGRAM_DEFAULT_TYPING_SIGNAL_LEASE_MS = 15_000;
const TELEGRAM_TYPING_SIGNAL_INTERVAL_MS = 4_000;
const TELEGRAM_PREVIEW_MIN_INTERVAL_MS = 1_000;
const TELEGRAM_MESSAGE_MIN_SPACING_MS = 1_100;
const TELEGRAM_RETRY_AFTER_FALLBACK_MS = 1_000;
const TELEGRAM_REPLY_WINDOW_MS = 60_000;
const TELEGRAM_GROUP_MAX_PER_WINDOW = 20;
const TELEGRAM_STREAM_GROUP_FAST_COUNT = 3;
const TELEGRAM_STREAM_GROUP_MEDIUM_COUNT = 6;
const TELEGRAM_STREAM_GROUP_FAST_INTERVAL_MS = 1_000;
const TELEGRAM_STREAM_GROUP_MEDIUM_INTERVAL_MS = 2_000;
const TELEGRAM_STREAM_GROUP_SLOW_INTERVAL_MS = 3_100;
const TELEGRAM_GENERAL_TOPIC_THREAD_ID = 1;

const TELEGRAM_COMMAND_DESCRIPTIONS: Record<MessagingCommandVerb, string> = {
  resume: "Resume or start a PwrAgent thread",
  agent: "Choose or create a PwrAgent Agent",
  new: "Start a new PwrAgent thread",
  status: "Show the current PwrAgent binding",
  todos: "Show open to-do cards for this thread",
  continue: "Continue a Claude thread after its session was deleted",
  detach: "Detach this chat from PwrAgent",
  monitor: "Monitor recent PwrAgent threads",
  schedule: "Schedule a message for this thread",
  scheduled: "List or manage scheduled messages",
  p: "Send a saved prompt to this thread",
  help: "Show available PwrAgent commands",
};

type TelegramDeliveryTarget = {
  chatId: number | string;
  messageId?: number;
  messageThreadId?: number;
};

type TelegramStreamAnchor = TelegramDeliveryTarget & { text: string; richHtml?: string; dirty?: true };

type TelegramReplyDelivery = {
  attempted: boolean;
  accepted: boolean;
  ambiguity?: "edit" | "send";
  write<T>(operation: () => Promise<T>, minIntervalMs?: number, editAnchor?: TelegramStreamAnchor): Promise<T>;
};

class TelegramReplyInterrupted extends Error {
  constructor(readonly reason: "preview" | "cancelled" | "revoked" | "stopped") {
    super(`Telegram reply interrupted (${reason}).`);
  }
}

class TelegramReplyRateLimited extends Error {
  constructor(readonly info: MessagingRateLimitInfo, cause: unknown) {
    super(info.message, { cause });
  }
}

type TelegramPendingStreamCleanup = {
  target: TelegramDeliveryTarget;
  retryAt: number;
  failures: number;
};

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

type TelegramTypingSignal = {
  interval: ReturnType<typeof setInterval>;
  signalId: number;
  timeout: ReturnType<typeof setTimeout>;
};

export type TelegramProviderLogger = {
  debug(message: string, data?: Record<string, unknown>): void;
  info?(message: string, data?: Record<string, unknown>): void;
  warn?(message: string, data?: Record<string, unknown>): void;
};

export type TelegramUser = {
  first_name?: string;
  id: number;
  is_bot?: boolean;
  last_name?: string;
  phone_number?: string;
  username?: string;
};

export type TelegramChat = {
  id: number;
  is_forum?: true;
  title?: string;
  type: "private" | "group" | "supergroup" | "channel";
  username?: string;
};

export type TelegramMessage = {
  animation?: {
    file_id: string;
    file_name?: string;
    file_size?: number;
    height?: number;
    mime_type?: string;
    width?: number;
  };
  caption?: string;
  chat: TelegramChat;
  date?: number;
  document?: {
    file_id: string;
    file_name?: string;
    file_size?: number;
    height?: number;
    mime_type?: string;
    width?: number;
  };
  forum_topic_closed?: Record<string, never>;
  forum_topic_created?: {
    icon_color?: number;
    icon_custom_emoji_id?: string;
    name: string;
  };
  forum_topic_edited?: {
    icon_custom_emoji_id?: string;
    name?: string;
  };
  forum_topic_reopened?: Record<string, never>;
  from?: TelegramUser;
  general_forum_topic_hidden?: Record<string, never>;
  general_forum_topic_unhidden?: Record<string, never>;
  is_topic_message?: true;
  message_id: number;
  message_thread_id?: number;
  photo?: Array<{
    file_id: string;
    file_size?: number;
    height?: number;
    width?: number;
  }>;
  pinned_message?: TelegramMessage;
  text?: string;
  video?: {
    file_id: string;
    mime_type?: string;
  };
  voice?: {
    file_id: string;
    mime_type?: string;
  };
};

export type TelegramCallbackQuery = {
  data?: string;
  from: TelegramUser;
  id: string;
  message?: TelegramMessage;
};

export type TelegramUpdate = {
  callback_query?: TelegramCallbackQuery;
  message?: TelegramMessage;
  update_id: number;
};

export type TelegramSendMessageRequest = {
  chat_id: number | string;
  disable_web_page_preview?: boolean;
  message_thread_id?: number;
  parse_mode?: "HTML";
  reply_markup?: TelegramInlineKeyboardMarkup;
  text: string;
};

export type TelegramEditMessageTextRequest = TelegramSendMessageRequest & {
  message_id: number;
  rich_message?: TelegramInputRichMessage;
};

export type TelegramDeleteMessageRequest = {
  chat_id: number | string;
  message_id: number;
};

export type TelegramSendRichMessageRequest = {
  chat_id: number | string;
  disable_notification?: boolean;
  message_thread_id?: number;
  reply_parameters?: { message_id: number };
  reply_markup?: TelegramInlineKeyboardMarkup;
  rich_message: TelegramInputRichMessage;
};

type TelegramGrammyInputRichMessage = Omit<TelegramInputRichMessage, "media"> & {
  media?: Array<{ id: string; media: { type: "photo" | "document"; media: string | InputFile } }>;
};

export type TelegramEditForumTopicRequest = {
  chat_id: number | string;
  message_thread_id: number;
  name: string;
};

export type TelegramCreateForumTopicRequest = {
  chat_id: number | string;
  name: string;
};

export type TelegramForumTopic = {
  icon_color?: number;
  icon_custom_emoji_id?: string;
  message_thread_id: number;
  name: string;
};

export type TelegramForumTopicActionRequest = {
  chat_id: number | string;
  message_thread_id: number;
};

export type TelegramChatMember = {
  can_delete_messages?: boolean;
  can_manage_topics?: boolean;
  is_member?: boolean;
  status: "creator" | "administrator" | "member" | "restricted" | "left" | "kicked";
};

export type TelegramSendPhotoRequest = {
  caption?: string;
  chat_id: number | string;
  message_thread_id?: number;
  parse_mode?: "HTML";
  filename?: string;
  photo: string | Uint8Array;
  reply_markup?: TelegramInlineKeyboardMarkup;
};

export type TelegramSendDocumentRequest = {
  caption?: string;
  chat_id: number | string;
  document: string | Uint8Array;
  filename?: string;
  message_thread_id?: number;
  parse_mode?: "HTML";
  reply_markup?: TelegramInlineKeyboardMarkup;
};

export type TelegramSendChatActionRequest = {
  action: "typing";
  chat_id: number | string;
  message_thread_id?: number;
};

export type TelegramSentMessage = {
  chat: TelegramChat;
  message_id: number;
};

export type TelegramPinChatMessageRequest = {
  chat_id: number | string;
  disable_notification?: boolean;
  message_id: number;
};

export type TelegramUnpinChatMessageRequest = {
  chat_id: number | string;
  message_id?: number;
};

export type TelegramBotApi = {
  answerCallbackQuery(params: {
    callback_query_id: string;
    text?: string;
  }): Promise<boolean>;
  closeForumTopic(request: TelegramForumTopicActionRequest): Promise<boolean>;
  createForumTopic(request: TelegramCreateForumTopicRequest): Promise<TelegramForumTopic>;
  deleteWebhook(params?: { drop_pending_updates?: boolean }, signal?: AbortSignal): Promise<boolean>;
  deleteForumTopic(request: TelegramForumTopicActionRequest): Promise<boolean>;
  deleteMessage?(request: TelegramDeleteMessageRequest): Promise<boolean>;
  editForumTopic(request: TelegramEditForumTopicRequest): Promise<boolean>;
  getChatMember(
    chatId: number | string,
    userId: number | string,
  ): Promise<TelegramChatMember>;
  editMessageText(request: TelegramEditMessageTextRequest): Promise<TelegramSentMessage>;
  getMe(signal?: AbortSignal): Promise<{
    id: number;
    is_bot: boolean;
    username?: string;
    can_read_all_group_messages?: boolean;
  }>;
  reopenForumTopic(request: TelegramForumTopicActionRequest): Promise<boolean>;
  getWebhookInfo(signal?: AbortSignal): Promise<{ url: string }>;
  getFile(fileId: string, signal?: AbortSignal): Promise<{ file_path?: string }>;
  pinChatMessage(request: TelegramPinChatMessageRequest): Promise<boolean>;
  sendChatAction(request: TelegramSendChatActionRequest): Promise<boolean>;
  sendDocument(request: TelegramSendDocumentRequest): Promise<TelegramSentMessage>;
  sendMessage(request: TelegramSendMessageRequest): Promise<TelegramSentMessage>;
  sendRichMessage?(request: TelegramSendRichMessageRequest): Promise<TelegramSentMessage>;
  sendPhoto(request: TelegramSendPhotoRequest): Promise<TelegramSentMessage>;
  setMyCommands(params: {
    commands: Array<{ command: string; description: string }>;
  }, signal?: AbortSignal): Promise<boolean>;
  unpinChatMessage(request: TelegramUnpinChatMessageRequest): Promise<boolean>;
};

export type TelegramBotLike = {
  api: TelegramBotApi;
  catch?(handler: (error: unknown) => void): void;
  handleUpdate?(update: TelegramUpdate): Promise<void>;
  on?(filter: string, handler: (context: unknown) => void | Promise<void>): void;
  start?(options?: { allowed_updates?: string[] }): Promise<void>;
  stop?(): void | Promise<void>;
};

export type TelegramGrammyBotLike = {
  api: {
    answerCallbackQuery(
      callbackQueryId: string,
      other?: { text?: string },
    ): Promise<boolean>;
    closeForumTopic(
      chatId: number | string,
      messageThreadId: number,
    ): Promise<boolean>;
    createForumTopic(
      chatId: number | string,
      name: string,
    ): Promise<TelegramForumTopic>;
    deleteWebhook(params?: { drop_pending_updates?: boolean }, signal?: AbortSignal): Promise<boolean>;
    deleteForumTopic(
      chatId: number | string,
      messageThreadId: number,
    ): Promise<boolean>;
    deleteMessage?(chatId: number | string, messageId: number): Promise<boolean>;
    editForumTopic(
      chatId: number | string,
      messageThreadId: number,
      other?: Omit<
        TelegramEditForumTopicRequest,
        "chat_id" | "message_thread_id"
      >,
    ): Promise<boolean>;
    editMessageText(
      chatId: number | string,
      messageId: number,
      text: string | TelegramGrammyInputRichMessage,
      other?: Omit<TelegramEditMessageTextRequest, "chat_id" | "message_id" | "text" | "rich_message">,
    ): Promise<TelegramSentMessage | boolean>;
    // Telegram's `User` allows `username` to be absent (non-bot users
    // can omit it). Grammy returns `UserFromGetMe` which always has
    // it set for bot accounts, but we keep the type optional here to
    // match `TelegramBotApi.getMe` and avoid a structural narrowing
    // surprise if grammy ever loosens the type.
    getMe(signal?: AbortSignal): Promise<{
      id: number;
      is_bot: boolean;
      username?: string;
      can_read_all_group_messages?: boolean;
    }>;
    reopenForumTopic(
      chatId: number | string,
      messageThreadId: number,
    ): Promise<boolean>;
    getChatMember(
      chatId: number | string,
      userId: number | string,
    ): Promise<TelegramChatMember>;
    getWebhookInfo(signal?: AbortSignal): Promise<{ url: string }>;
    getFile(fileId: string, signal?: AbortSignal): Promise<{ file_path?: string }>;
    pinChatMessage(
      chatId: number | string,
      messageId: number,
      other?: Omit<TelegramPinChatMessageRequest, "chat_id" | "message_id">,
    ): Promise<boolean>;
    sendChatAction(
      chatId: number | string,
      action: TelegramSendChatActionRequest["action"],
      other?: Omit<TelegramSendChatActionRequest, "chat_id" | "action">,
    ): Promise<boolean>;
    sendMessage(
      chatId: number | string,
      text: string,
      other?: Omit<TelegramSendMessageRequest, "chat_id" | "text">,
    ): Promise<TelegramSentMessage>;
    sendRichMessage?(
      chatId: number | string,
      richMessage: TelegramGrammyInputRichMessage,
      other?: Omit<TelegramSendRichMessageRequest, "chat_id" | "rich_message">,
    ): Promise<TelegramSentMessage>;
    sendDocument(
      chatId: number | string,
      document: InputFile | string,
      other?: Omit<TelegramSendDocumentRequest, "chat_id" | "document" | "filename">,
    ): Promise<TelegramSentMessage>;
    sendPhoto(
      chatId: number | string,
      photo: InputFile | string,
      other?: Omit<TelegramSendPhotoRequest, "chat_id" | "photo" | "filename">,
    ): Promise<TelegramSentMessage>;
    setMyCommands(
      commands: Array<{ command: string; description: string }>,
      other?: undefined,
      signal?: AbortSignal,
    ): Promise<boolean>;
    unpinChatMessage(
      chatId: number | string,
      messageId?: number,
      other?: Omit<TelegramUnpinChatMessageRequest, "chat_id" | "message_id">,
    ): Promise<boolean>;
  };
  catch?(handler: (error: unknown) => void): void;
  handleUpdate?(update: TelegramUpdate): Promise<void>;
  on?(filter: string, handler: (context: unknown) => void | Promise<void>): void;
  start?(options?: { allowed_updates?: string[] }): Promise<void>;
  stop?(): void | Promise<void>;
};

export type TelegramProviderAdapter = {
  authorizedActorIds: readonly string[];
  capabilityProfile: MessagingCapabilityProfile;
  channel: "telegram";
  clientRateLimitStrategy: MessagingClientRateLimitStrategy;
  readDmPairingAddress(): MessagingDmPairingAddress | undefined;
  readDmPairingAccountId(): string | undefined;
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
  downloadAttachment?(
    request: MessagingAttachmentDownloadRequest,
  ): Promise<MessagingAttachmentDownloadResult>;
  /**
   * Subscribe to fatal runtime errors that took the adapter offline
   * after a successful start — e.g. the long-poll loop exited because
   * Telegram returned a 409 Conflict (another bot instance is running).
   * Fired at most once per `start()` lifecycle and never on graceful
   * `stop()`. The host is expected to surface this to the user (e.g.
   * flip the platform status pill from green to red).
   */
  onRuntimeError?(listener: (reason: string) => void): () => void;
  onInboundRejected?(listener: MessagingInboundRejectedListener): () => void;
  setConversationTitle(
    request: MessagingConversationTitleUpdateRequest,
  ): Promise<MessagingConversationTitleUpdateResult>;
  supportsConversationTitle(
    request: MessagingConversationTitleSupportRequest,
  ): boolean;
  getManagedConversationRights(
    request: MessagingManagedConversationRightsRequest,
  ): Promise<MessagingManagedConversationRightsResult>;
  createManagedConversation(
    request: MessagingManagedConversationCreateRequest,
  ): Promise<MessagingManagedConversationCreateResult>;
  closeManagedConversation(
    request: MessagingManagedConversationActionRequest,
  ): Promise<MessagingManagedConversationActionResult>;
  reopenManagedConversation(
    request: MessagingManagedConversationActionRequest,
  ): Promise<MessagingManagedConversationActionResult>;
  deleteManagedConversation(
    request: MessagingManagedConversationActionRequest,
  ): Promise<MessagingManagedConversationActionResult>;
  start?(listener: (event: MessagingInboundEvent) => Promise<void>): Promise<void>;
  stop?(): Promise<void>;
};

export class TelegramAdapter implements TelegramProviderAdapter {
  readonly channel = "telegram" as const;
  readonly clientRateLimitStrategy: MessagingClientRateLimitStrategy = "direct";
  readonly capabilityProfile: MessagingCapabilityProfile = {
    conversationInput: {
      reportsBotMention: true,
    },
    actions: {
      maxActions: 100,
      maxActionsPerRow: 8,
      maxLabelLength: 64,
      supportsStyles: false,
      supportsDisabled: false,
      supportsLayoutHints: true,
      maxCallbackPayloadBytes: 64,
    },
    text: {
      supportsApprovalContinuation: true,
      maxLength: 4096,
      encoding: "utf8-bytes",
      markdownDialect: "html",
      supportsCodeBlocks: true,
      supportsBold: true,
      supportsItalic: true,
      supportsLinks: true,
      supportsInlineCode: true,
      maxCaptionLength: 1024,
      supportsMessageEdit: true,
    },
    inboundAttachments: {
      maxAttachmentCount: 10,
      maxDownloadBytes: 20 * 1024 * 1024,
      supportsDownload: true,
    },
    outboundAttachments: {
      maxUploadBytes: 50 * 1024 * 1024,
      supportsFileUpload: true,
      supportsImageUpload: true,
      supportsRemoteImageUrl: true,
    },
  };

  private defaultBot?: TelegramBotLike;
  /**
   * The bot's `@username` as returned by `getMe()`, lower-cased once
   * for case-insensitive prefix matching. Captured during `start()`.
   * Telegram usernames are derived from the bot's profile (not from
   * the bot token), so unlike `configuredBotId` this can't be
   * computed offline. Undefined when the adapter hasn't started yet
   * or `getMe()` failed at startup; in that case `@<bot> <verb>`
   * mention parsing is skipped (slash commands still work).
   */
  private botUsername?: string;
  private authenticatedBotId?: number;
  /**
   * `getMe().can_read_all_group_messages`: false while the bot's Group
   * Privacy is on. Telegram then delivers only commands, mentions, and
   * replies to the bot from a group — unless the bot is that group's admin —
   * so an automation on ordinary group traffic sees nothing, from anyone.
   * No adapter change can fix that; it is logged so the cause is findable.
   */
  private canReadAllGroupMessages?: boolean;
  private privacyWarningLogged = false;
  // Groups and supergroups an enabled automation or open editor preview
  // watches, pushed by the desktop runtime. There, a sender outside the actor
  // allowlist is forwarded observedOnly instead of dropped. A topic trigger
  // arrives with its group as a parent ID, so the group ID alone decides.
  private observedConversationIds = new Set<string>();
  private listener?: (event: MessagingInboundEvent) => Promise<void>;
  private readonly replyRateLimits = new MessagingRateLimitGate(() => this.now());
  private replyAbort = new AbortController();
  private readonly preparedReplyMarkup = new WeakMap<MessagingSurfaceIntent, {
    markup: TelegramInlineKeyboardMarkup;
    expiresAt: number;
  }>();
  // Sent messages per stream and topic. A response longer
  // than Telegram's 4096-byte limit rolls onto additional messages (element 1,
  // 2, …); `text` lets us skip re-editing an unchanged chunk. Cleared when the
  // final chunk lands.
  private streamSurfaces = new Map<
    string,
    TelegramStreamAnchor[] | "uncertain"
  >();
  // Obsolete messages have separate ownership from the delivered answer.
  // Retrying their deletion must never turn final delivery into a failure.
  private readonly streamCleanup = new Map<string, TelegramPendingStreamCleanup>();
  private streamCleanupTimer?: ReturnType<typeof setTimeout>;
  private streamCleanupTask?: Promise<void>;
  private streamCleanupStopped = false;
  /**
   * Per-process cache of forum topic names, keyed by
   * `${chatId}:${messageThreadId}`. Telegram's Bot API does not expose
   * a "fetch topic name" endpoint — the name only ships on the
   * `forum_topic_created` and `forum_topic_edited` service messages.
   * We capture those messages (which we otherwise ignore as service
   * traffic) so that subsequent regular messages in the same topic
   * can carry the topic name on their `MessagingChannelRef.title`.
   * This is what makes external renames-via-Telegram-client propagate
   * to the desktop chip.
   *
   * Bounded LRU (insertion-order Map + eviction at the cap). Cap is
   * generous — most users have under a few dozen active topics; the
   * cap protects against long-running sessions in extreme cases.
   * Worst case on eviction is one extra "Topic" placeholder until the
   * next `forum_topic_edited` message arrives.
   */
  private static readonly TOPIC_NAME_CACHE_CAP = 500;
  private readonly topicNameCache = new Map<string, string>();
  private readonly unauthorizedConversationLogKeys = new Set<string>();
  private readonly inboundRejectedListeners = new Set<MessagingInboundRejectedListener>();
  private readonly options: {
    api?: TelegramBotApi;
    bot?: TelegramBotLike;
    config: TelegramMessagingConfig;
    fetch?: FetchLike;
    logger?: TelegramProviderLogger;
    now?: () => number;
    pollOnStart?: boolean;
    store?: MessagingCallbackHandleStore;
    waitForReplyDelay?: (delayMs: number, signal: AbortSignal) => Promise<void>;
    waitForStartupDelay?: (delayMs: number, signal: AbortSignal) => Promise<void>;
  };
  private startPromise?: Promise<void>;
  private lifecycleGeneration = 0;
  private startupAbort?: AbortController;
  /**
   * `true` once `stop()` has been called; suppresses the runtime-error
   * fan-out for the polling-loop rejection that grammy raises as part
   * of normal shutdown.
   */
  private stopping = false;
  private readonly runtimeErrorListeners = new Set<(reason: string) => void>();
  private readonly rateLimitListeners = new Set<(info: MessagingRateLimitInfo) => void>();
  private typingSignalSequence = 0;
  private typingSignals = new Map<string, TelegramTypingSignal>();

  constructor(options: TelegramAdapter["options"]) {
    this.options = options;
  }

  get authorizedActorIds(): readonly string[] {
    return this.options.config.authorizedActorIds.map((contact) => contact.id);
  }

  updateObservedConversations(conversationIds: readonly string[]): void {
    this.observedConversationIds = new Set(conversationIds);
    this.warnIfPrivacyHidesObservedGroups();
  }

  private warnIfPrivacyHidesObservedGroups(): void {
    if (this.privacyWarningLogged || this.canReadAllGroupMessages !== false) return;
    // Group and supergroup chat IDs are negative; a user's private chat ID is
    // positive, and a topic trigger's own ID is a small positive thread ID.
    const groups = [...this.observedConversationIds].filter((id) => id.startsWith("-"));
    if (groups.length === 0) return;
    this.privacyWarningLogged = true;
    this.options.logger?.warn?.(
      "telegram group privacy is on; automations on these groups see only commands, mentions, and replies to the bot unless it is a group admin",
      { groupIds: groups },
    );
  }

  readCredentialMetadata(): { account?: string; detail?: string } | undefined {
    if (!this.botUsername) return undefined;
    return {
      account: `@${this.botUsername}`,
      detail: "api.telegram.org",
    };
  }

  readDmPairingAddress(): MessagingDmPairingAddress | undefined {
    const { authenticatedBotId, botUsername } = this;
    if (authenticatedBotId === undefined || !botUsername || !/^[a-z0-9_]{5,32}$/.test(botUsername)) {
      return undefined;
    }
    return {
      accountId: String(authenticatedBotId),
      linkForToken: (token) => `https://t.me/${botUsername}?start=${TELEGRAM_DM_PAIRING_PREFIX}${token}`,
    };
  }

  readDmPairingAccountId(): string | undefined {
    // Telegram bot tokens carry the stable account ID. Polling authenticates
    // with that token even when the optional username lookup times out.
    return this.authenticatedBotId === undefined
      ? this.configuredBotId() : String(this.authenticatedBotId);
  }

  readVerifiedBotAccountId(): string | undefined {
    return this.authenticatedBotId === undefined ? undefined : String(this.authenticatedBotId);
  }

  async updateAuthorization(update: MessagingAdapterAuthorizationUpdate): Promise<void> {
    if (update.responseMode !== undefined) {
      this.options.config.responseMode = update.responseMode;
    }
    this.options.config.authorizedActorIds = telegramContactsFromIds(
      update.authorizedActorIds,
      this.options.config.authorizedActorIds,
    );
    this.options.config.authorizedSupergroupIds = telegramContactsFromIds(
      update.authorizedConversationIds ?? [],
      this.options.config.authorizedSupergroupIds,
    );
    if (update.conversationResponseModes) {
      const responseModeById = new Map(
        update.conversationResponseModes.map((entry) => [
          entry.conversationId,
          entry.responseMode,
        ]),
      );
      this.options.config.authorizedSupergroupIds =
        this.options.config.authorizedSupergroupIds.map((contact) => {
          const { responseMode: _discard, ...rest } = contact;
          const responseMode = responseModeById.get(contact.id);
          return responseMode ? { ...rest, responseMode } : rest;
        });
    }
  }

  async updateRenderingPreferences(
    update: MessagingAdapterRenderingPreferencesUpdate,
  ): Promise<void> {
    if (update.streamingResponses !== undefined) {
      this.options.config.streamingResponses = update.streamingResponses;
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

  exportRateLimitCarryover(): MessagingRateLimitCarryover {
    return { blocks: this.replyRateLimits.activeBlocks() };
  }

  restoreRateLimitCarryover(carryover: MessagingRateLimitCarryover): void {
    const accountId = this.options.config.expectedBotAccountId ?? this.configuredBotId();
    const prefix = accountId ? `telegram:bot:${accountId}:` : "telegram:";
    this.replyRateLimits.restoreBlocks(carryover.blocks.filter((block) => block.id.startsWith(prefix) && (accountId !== undefined || !block.id.startsWith("telegram:bot:"))));
  }

  resolveDeliveryScope(intent: MessagingSurfaceIntent): MessagingDeliveryScope | undefined {
    const target = this.resolveTarget(intent);
    return target ? this.rateLimitScopeForTarget(target) : undefined;
  }

  async resolveDirectConversation(
    userId: string,
  ): Promise<MessagingPrivateConversationResolveResult> {
    if (!validateTelegramPositiveId(userId).ok) {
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

  async start(listener: (event: MessagingInboundEvent) => Promise<void>): Promise<void> {
    this.lifecycleGeneration += 1;
    this.startupAbort?.abort();
    const startup = new AbortController();
    this.startupAbort = startup;
    const { signal } = startup;
    const { configuredConnectionId, expectedBotAccountId } = this.options.config;
    this.authenticatedBotId = undefined;
    this.botUsername = undefined;
    this.listener = listener;
    if (this.replyAbort.signal.aborted) this.replyAbort = new AbortController();
    this.streamCleanupStopped = false;

    this.registerBotErrorHandler();
    this.registerBotHandlers();

    const tokenDiagnostics = telegramBotTokenDiagnostics(this.options.config.botToken);
    this.options.logger?.debug("telegram startup token diagnostics", tokenDiagnostics);

    const { api } = this.bot;
    try {
      const { me, unreachable } = await this.readStartupIdentity(api, signal, tokenDiagnostics);
      if (signal.aborted) return;
      this.authenticatedBotId = me?.is_bot && Number.isSafeInteger(me.id) && me.id > 0
        ? me.id : undefined;
      if ((configuredConnectionId !== undefined || expectedBotAccountId !== undefined)
        && (this.authenticatedBotId === undefined || String(this.authenticatedBotId) !== expectedBotAccountId)) {
        const message = "Telegram could not verify the bot account for this connection.";
        // No answer says nothing about which bot this is; try again later.
        throw unreachable ? new MessagingConnectionError(message) : new Error(message);
      }
      if (me?.username) {
        this.botUsername = me.username.toLowerCase();
        this.options.logger?.debug(
          `telegram captured bot username for mention parsing: @${this.botUsername}`,
        );
      }
      if (me?.can_read_all_group_messages !== undefined) {
        this.canReadAllGroupMessages = me.can_read_all_group_messages;
        this.warnIfPrivacyHidesObservedGroups();
      }
      await this.runStartupRequest("getWebhookInfo", () => api.getWebhookInfo(signal), signal, tokenDiagnostics);
      await this.runStartupRequest("deleteWebhook", () => api.deleteWebhook({
        drop_pending_updates: false,
      }, signal), signal, tokenDiagnostics);
      await this.runStartupRequest("setMyCommands", () => api.setMyCommands({
        commands: MESSAGING_COMMAND_CATALOG.map(({ verb }) => ({
          command: verb,
          description: TELEGRAM_COMMAND_DESCRIPTIONS[verb],
        })),
      }, signal), signal, tokenDiagnostics);
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      if (this.startupAbort === startup) this.startupAbort = undefined;
    }
    if (signal.aborted) return;

    if (this.options.pollOnStart !== false) {
      this.startPromise = this.bot.start?.({
        allowed_updates: [...TELEGRAM_ALLOWED_UPDATES],
      });
      // Eagerly handle rejection so it doesn't become unhandled if the
      // process exits before stop() can await startPromise. A rejection
      // after startup is a fatal runtime error (most often Telegram's
      // 409 Conflict when a second bot instance starts polling and
      // kicks ours off) — fan it out to runtime-error listeners so the
      // host can flip the platform status indicator. Suppress the
      // fan-out when we're in the middle of `stop()` because grammy
      // resolves/rejects the start promise as part of normal shutdown.
      this.startPromise?.catch((error) => {
        const reason = errorMessage(error);
        this.options.logger?.warn?.("telegram polling loop exited with error", {
          error: reason,
        });
        if (!this.stopping) {
          this.emitRuntimeError(reason);
        }
      });
    }
    this.scheduleStreamCleanup();
  }

  private async readStartupIdentity(
    api: TelegramBotApi,
    startupSignal: AbortSignal,
    tokenDiagnostics: Record<string, unknown>,
  ): Promise<{ me?: Awaited<ReturnType<TelegramBotApi["getMe"]>>; unreachable?: boolean }> {
    const lookup = new AbortController();
    const signal = AbortSignal.any([startupSignal, lookup.signal]);
    // Identity enables mention parsing. Bound the request and its retries
    // together so the remaining setup can proceed if identity is unavailable.
    try {
      return await Promise.race([
        this.runStartupRequest("getMe", () => api.getMe(signal), signal, tokenDiagnostics)
          .then((me) => ({ me }), (error: unknown) => ({
            unreachable: error instanceof MessagingConnectionError,
          })),
        this.waitForStartupDelay(TELEGRAM_STARTUP_IDENTITY_TIMEOUT_MS, signal).then(() => {
          if (!startupSignal.aborted) {
            this.options.logger?.warn?.("telegram getMe timed out; @-mention commands disabled", {
              timeoutMs: TELEGRAM_STARTUP_IDENTITY_TIMEOUT_MS,
            });
          }
          return { unreachable: true };
        }),
      ]);
    } finally {
      lookup.abort();
    }
  }

  private waitForStartupDelay(delayMs: number, signal: AbortSignal): Promise<void> {
    return this.options.waitForStartupDelay?.(delayMs, signal)
      ?? wait(delayMs, undefined, { signal });
  }

  private async runStartupRequest<T>(
    method: "getMe" | "getWebhookInfo" | "deleteWebhook" | "setMyCommands",
    request: () => Promise<T>,
    signal: AbortSignal,
    tokenDiagnostics: Record<string, unknown>,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      signal.throwIfAborted();
      try {
        return await request();
      } catch (error) {
        signal.throwIfAborted();
        const delayMs = TELEGRAM_STARTUP_RETRY_DELAYS_MS[attempt];
        if (delayMs === undefined || !isRetryableStartupError(error)) {
          const diagnostics = telegramHttpErrorDiagnostics(error);
          // The nested fetch error can contain the original credential URL.
          const failure = isTransientStartupError(error)
            ? new MessagingConnectionError(errorMessage(error), {
                cause: diagnostics.cause,
                retryAfterMs: telegramRetryAfterMs(error),
              })
            : new Error(errorMessage(error), { cause: diagnostics.cause });
          const warning = method === "getMe"
            ? "telegram getMe failed; @-mention commands disabled"
            : `telegram ${method} failed`;
          this.options.logger?.warn?.(warning, {
            error: failure.message,
            ...diagnostics,
            token: tokenDiagnostics,
          });
          throw failure;
        }
        await this.waitForStartupDelay(delayMs, signal);
      }
    }
  }

  onRuntimeError(listener: (reason: string) => void): () => void {
    this.runtimeErrorListeners.add(listener);
    return () => {
      this.runtimeErrorListeners.delete(listener);
    };
  }

  private emitRuntimeError(reason: string): void {
    notifyEachListener(this.runtimeErrorListeners, reason, (error) => {
      this.options.logger?.warn?.("telegram runtime-error listener threw", {
        error: errorMessage(error),
      });
    });
  }

  async stop(): Promise<void> {
    this.lifecycleGeneration += 1;
    this.startupAbort?.abort();
    this.replyAbort.abort();
    this.stopping = true;
    this.stopTypingSignals();
    this.streamCleanupStopped = true;
    if (this.streamCleanupTimer) clearTimeout(this.streamCleanupTimer);
    this.streamCleanupTimer = undefined;
    try {
      try {
        await this.bot.stop?.();
      } catch (error) {
        // grammy aborts the active long poll before making one final
        // getUpdates request to save the update offset. That confirmation
        // request can fail when the network is already disappearing during
        // app shutdown, but polling is stopped regardless. Cleanup must stay
        // best-effort instead of turning that expected network failure into
        // an unhandled rejection in the host process.
        this.options.logger?.warn?.("telegram bot stop failed", {
          error: errorMessage(error),
        });
      }
      await this.startPromise?.catch(() => undefined);
    } finally {
      this.startPromise = undefined;
      this.listener = undefined;
      this.botUsername = undefined;
      this.authenticatedBotId = undefined;
      this.runtimeErrorListeners.clear();
      this.stopping = false;
    }
  }

  async downloadAttachment(
    request: MessagingAttachmentDownloadRequest,
  ): Promise<MessagingAttachmentDownloadResult> {
    const opaque = request.attachment.state?.opaque;
    if (!opaque || typeof opaque !== "object" || Array.isArray(opaque)) {
      throw new Error("Telegram attachment download state is missing.");
    }
    const fileId = opaque.fileId;
    if (typeof fileId !== "string" || !fileId) {
      throw new Error("Telegram attachment file id is missing.");
    }
    const file = await this.bot.api.getFile(fileId, request.signal);
    if (!file.file_path) {
      throw new Error("Telegram did not return a downloadable file path.");
    }
    const response = await this.fetch(
      `https://api.telegram.org/file/bot${this.options.config.botToken}/${file.file_path}`,
      { signal: request.signal },
    );
    const data = await readAttachmentResponse(response, request.maxBytes, {
      http: `Telegram attachment download failed: ${response.status} ${response.statusText}`,
      limit: "Telegram attachment exceeds the configured download limit.",
    });
    return {
      data,
      fileName: request.attachment.name,
      mimeType: request.attachment.mimeType,
      sizeBytes: data.byteLength,
    };
  }

  async deliver(intent: MessagingSurfaceIntent, control?: MessagingDeliveryControl): Promise<MessagingDeliveryResult> {
    const { configuredConnectionId, expectedBotAccountId } = this.options.config;
    if (configuredConnectionId !== undefined && (
      intent.audit?.channel.connectionId !== configuredConnectionId
      || this.readVerifiedBotAccountId() !== expectedBotAccountId
    )) {
      return { channel: this.channel, deliveredAt: this.now(), outcome: "discarded" };
    }
    const target = this.resolveTarget(intent);
    if (!target) {
      return {
        channel: this.channel,
        deliveredAt: this.now(),
        errorMessage: "Telegram delivery target is missing.",
        outcome: "failed",
      };
    }
    const delivery = this.replyDelivery(target, intent, control);
    try {
      const result = await this.deliverSurface(intent, target, delivery);
      this.preparedReplyMarkup.delete(intent);
      return result;
    } catch (error) {
      if (error instanceof TelegramReplyInterrupted && !delivery.accepted) {
        this.preparedReplyMarkup.delete(intent);
        return {
          channel: this.channel, deliveredAt: this.now(), outcome: "discarded", surface: intent.targetSurface,
          ...(error.reason === "stopped" && !delivery.attempted ? { adapterStoppedBeforeWrite: true } : {}),
        };
      }
      if (intent.kind === "stream_update" && delivery.ambiguity === "send") {
        this.streamSurfaces.set(this.streamSurfaceKey(intent, target), "uncertain");
        evictStaleStreamAnchors(this.streamSurfaces);
      }
      const rateLimit = error instanceof TelegramReplyRateLimited ? error.info : undefined;
      if (!rateLimit?.retryable) this.preparedReplyMarkup.delete(intent);
      const failure = telegramDeliveryFailure(error);
      this.options.logger?.warn?.(
        `telegram deliver failed kind=${intent.kind} target=${target ? this.compactTypingTarget(target) : "missing"} error=${failure.errorMessage}`,
      );
      return {
        channel: this.channel,
        deliveredAt: this.now(),
        ...failure,
        outcome: "failed",
        ...(rateLimit ? { rateLimit } : {}),
        ...(delivery.accepted || delivery.ambiguity ? { fallbackUnsafe: true } : {}),
        surface: intent.targetSurface,
      };
    }
  }

  private async deliverSurface(
    intent: MessagingSurfaceIntent,
    target: TelegramDeliveryTarget,
    delivery: TelegramReplyDelivery,
  ): Promise<MessagingDeliveryResult> {
    if (!this.canWriteReply(target, intent)) {
      return { channel: this.channel, deliveredAt: this.now(), outcome: "discarded" };
    }

    if (intent.kind === "activity") {
      return await this.deliverActivity(intent, target);
    }

    if (intent.kind === "stream_update") {
      return await this.deliverStreamUpdate(intent, target, delivery);
    }

    if (intent.kind === "dismiss") {
      if (intent.delivery?.unpin && target.messageId) {
        await delivery.write(() => this.bot.api.unpinChatMessage({
          chat_id: target.chatId,
          message_id: target.messageId!,
        }), 0);
        return {
          channel: this.channel,
          deliveredAt: this.now(),
          outcome: "unpinned",
          surface: intent.targetSurface,
        };
      }
      return {
        channel: this.channel,
        deliveredAt: this.now(),
        outcome: "unsupported",
        surface: intent.targetSurface,
      };
    }

    const actions = actionsForTelegramIntent(intent);
    const replyMarkup = await this.buildReplyMarkup(intent, actions);
    const files = uploadableFileParts(intent);
    const text = files.length > 0 ? textForTelegramIntentWithoutFiles(intent) : textForTelegramIntent(intent);
    const mediaParts = richMediaParts(intent);
    const images = mediaParts.filter((part) => part.media.type === "photo");
    const sentMessages: TelegramSentMessage[] = [];
    let outcome: MessagingDeliveryResult["outcome"] = "presented";
    this.options.logger?.debug(
      `telegram deliver begin kind=${intent.kind} mode=${intent.delivery?.mode ?? "new"} target=${this.compactTypingTarget(target)} chars=${text.length} actions=${actions.length} images=${images.length} files=${files.length} preview="${compactPreview(text)}"`,
    );

    const richSentMessage = await this.tryDeliverRichMessage(
      richMessageForTelegramIntent(intent, mediaParts),
      intent.delivery?.mode === "update" ? target : { ...target, messageId: undefined },
      text,
      replyMarkup ?? (intent.delivery?.replaceMarkup ? { inline_keyboard: [] } : undefined),
      delivery,
    );
    if (richSentMessage) {
      sentMessages.push(richSentMessage);
      outcome = intent.delivery?.mode === "update" && target.messageId ? "updated" : "presented";
    } else if (
      intent.delivery?.mode === "update" &&
      target.messageId &&
      images.length === 0 &&
      files.length === 0 &&
      Buffer.byteLength(text || " ", "utf8") <= 4096
    ) {
      try {
        const markup = replyMarkup ?? (intent.delivery.replaceMarkup ? { inline_keyboard: [] } : undefined);
        sentMessages.push(await delivery.write(() => this.editReplyMessage({
          chat_id: target.chatId,
          disable_web_page_preview: true,
          message_id: target.messageId!,
          message_thread_id: target.messageThreadId,
          parse_mode: "HTML",
          reply_markup: markup,
          text: text || " ",
        })));
        outcome = "updated";
      } catch (error) {
        const code = telegramErrorCode(error);
        if (intent.delivery.fallback !== "present_new" || (code !== 400 && code !== 403 && code !== 404)) {
          throw error;
        }
        sentMessages.push(await delivery.write(() => this.bot.api.sendMessage({
          chat_id: target.chatId,
          disable_web_page_preview: true,
          message_thread_id: target.messageThreadId,
          parse_mode: "HTML",
          reply_markup: replyMarkup,
          text: text || " ",
        })));
        outcome = "presented_new";
      }
    } else if (mediaParts.length > 0) {
      const caption = text && Buffer.byteLength(text, "utf8") <= 1024 ? text : undefined;
      if (text && !caption) {
        for (const chunk of splitTelegramHtml(text)) {
          sentMessages.push(await delivery.write(() => this.bot.api.sendMessage({
            chat_id: target.chatId,
            disable_web_page_preview: true,
            message_thread_id: target.messageThreadId,
            parse_mode: "HTML",
            text: chunk,
          })));
        }
      }
      for (const [index, { media }] of mediaParts.entries()) {
        const common = {
          caption: index === 0 ? caption : undefined,
          chat_id: target.chatId,
          message_thread_id: target.messageThreadId,
          parse_mode: caption && index === 0 ? "HTML" as const : undefined,
          reply_markup: index === mediaParts.length - 1 ? replyMarkup : undefined,
          filename: media.filename,
        };
        sentMessages.push(await delivery.write(() => media.type === "photo"
          ? this.bot.api.sendPhoto({ ...common, photo: media.media })
          : this.bot.api.sendDocument({ ...common, document: media.media })));
      }
    } else {
      const chunks = splitTelegramHtml(text || " ");
      const lastChunkIndex = chunks.length - 1;
      for (const [index, chunk] of chunks.entries()) {
        sentMessages.push(
          await delivery.write(() => this.bot.api.sendMessage({
            chat_id: target.chatId,
            disable_web_page_preview: true,
            message_thread_id: target.messageThreadId,
            parse_mode: "HTML",
            reply_markup: index === lastChunkIndex ? replyMarkup : undefined,
            text: chunk,
          })),
        );
      }
    }

    const lastMessage = sentMessages.at(-1);
    if (intent.delivery?.pin && lastMessage) {
      try {
        await delivery.write(() => this.bot.api.pinChatMessage({
          chat_id: target.chatId,
          disable_notification: true,
          message_id: lastMessage.message_id,
        }), 0);
        outcome = "pinned";
      } catch (error) {
        // Keep the visible status message even if the chat cannot pin it.
        this.recordReplyRateLimit(error, target, false);
      }
    }

    this.options.logger?.debug(
      `telegram deliver done kind=${intent.kind} outcome=${outcome} format=${richSentMessage ? "rich" : "regular"} target=${this.compactTypingTarget(target)} messages=${sentMessages.length} lastMessage=${lastMessage?.message_id ?? "none"}`,
    );

    return {
      channel: this.channel,
      deliveredAt: this.now(),
      outcome,
      surface: lastMessage
        ? {
            channel: this.channel,
            id: String(lastMessage.message_id),
            state: {
              opaque: {
                chatId: target.chatId,
                messageId: lastMessage.message_id,
                messageThreadId: target.messageThreadId ?? null,
              },
            },
          }
        : undefined,
    };
  }

  private async deliverStreamUpdate(
    intent: Extract<MessagingSurfaceIntent, { kind: "stream_update" }>,
    target: TelegramDeliveryTarget,
    delivery: TelegramReplyDelivery,
  ): Promise<MessagingDeliveryResult> {
    if (
      intent.policy === "disabled" ||
      (
        this.options.config.streamingResponses !== true &&
        intent.policy !== "enabled"
      )
    ) {
      return {
        channel: this.channel,
        deliveredAt: this.now(),
        outcome: "discarded",
      };
    }

    // Split the accumulated stream text at Telegram's 4096-byte limit so a long
    // response rolls onto extra messages. Previously an oversized update was
    // discarded, which left a stale partial and duplicated the head once the
    // controller fell back to the (split) message path.
    let chunks = splitTelegramHtml(
      textForTelegramIntent(intent) || " ",
    );
    // Seed anchor 0 from a caller-supplied surface (restart-safety).
    const key = this.streamSurfaceKey(intent, target);
    const saved = this.streamSurfaces.get(key);
    if (saved === "uncertain") {
      // Telegram may have accepted a chunk whose ID we never received.
      return {
        channel: this.channel, deliveredAt: this.now(), outcome: "failed", fallbackUnsafe: true,
        errorMessage: "A prior Telegram stream write has an unknown outcome.",
      };
    }
    const anchors = saved ?? (target.messageId ? [{ ...target, text: "" }] : []);
    if (chunks.length === 0 && anchors.length === 0) {
      return { channel: this.channel, deliveredAt: this.now(), outcome: "discarded" };
    }

    // Own every persisted chunk before mutating it. A failed send or cleanup
    // must leave the remaining anchors available to the next stream update.
    this.streamSurfaces.set(key, anchors);
    evictStaleStreamAnchors(this.streamSurfaces);
    let firstOutcome: "presented" | "updated" | undefined;
    const rich = intent.stream.isFinal
      ? richMessageForTelegramText(intent.text, intent.markdown, intent.attribution)
      : undefined;
    const headAnchor = anchors[0];
    let richDelivered = Boolean(rich && !headAnchor?.dirty && headAnchor?.richHtml === rich.html);
    if (rich && !richDelivered) {
      const message = await this.tryDeliverRichMessage(
        rich,
        { ...target, messageId: headAnchor?.messageId },
        textForTelegramIntent(intent),
        undefined,
        delivery,
        headAnchor,
      );
      if (message) {
        anchors[0] = {
          chatId: target.chatId,
          messageId: message.message_id,
          messageThreadId: target.messageThreadId,
          text: "",
          richHtml: rich.html,
        };
        richDelivered = true;
        firstOutcome = headAnchor ? "updated" : "presented";
      }
    }
    // A final rich edit replaces the partial response in place. Reconcile
    // any extra partial chunks against that single durable message.
    if (richDelivered) chunks = [rich!.html];
    try {
      for (let index = 0; !richDelivered && index < chunks.length; index += 1) {
        const chunkText = chunks[index] ?? " ";
        const anchor = anchors[index];
        if (anchor?.messageId !== undefined) {
          if (!anchor.dirty && !anchor.richHtml && anchor.text === chunkText) {
            firstOutcome ??= "updated";
            continue;
          }
          await delivery.write(() => this.editReplyMessage({
            chat_id: anchor.chatId,
            disable_web_page_preview: true,
            message_id: anchor.messageId!,
            message_thread_id: anchor.messageThreadId,
            parse_mode: "HTML",
            text: chunkText,
          }), undefined, anchor);
          delete anchor.dirty;
          anchor.text = chunkText;
          delete anchor.richHtml;
          firstOutcome ??= "updated";
        } else {
          const message = await delivery.write(() => this.bot.api.sendMessage({
            chat_id: target.chatId,
            disable_web_page_preview: true,
            message_thread_id: target.messageThreadId,
            parse_mode: "HTML",
            text: chunkText,
          }));
          anchors[index] = {
            chatId: target.chatId,
            messageId: message.message_id,
            messageThreadId: target.messageThreadId,
            text: chunkText,
          };
          firstOutcome ??= "presented";
        }
      }
      // Transfer surplus messages out of the active stream before cleanup.
      // Regrowth must create fresh chunks, never reuse a pending deletion.
      for (const obsolete of anchors.splice(chunks.length).toReversed()) {
        if (obsolete.messageId === undefined) continue;
        const key = `${obsolete.chatId}:${obsolete.messageId}`;
        this.streamCleanup.set(key, {
          target: { chatId: obsolete.chatId, messageId: obsolete.messageId, messageThreadId: obsolete.messageThreadId },
          retryAt: this.now(),
          failures: 0,
        });
      }
      await this.flushStreamCleanup();
    } catch (error) {
      if (!(error instanceof TelegramReplyInterrupted)
        || (error.reason !== "preview" && error.reason !== "cancelled")
        || !delivery.accepted) {
        throw error;
      }
      // Keep accepted anchors. A final update can resume at its first missing chunk.
    }
    const head = anchors[0];
    if (!head) {
      // Keep an empty anchor set for a partial stream so a later update
      // cannot seed itself from a caller's now-deleted head surface.
      if (intent.stream.isFinal) this.streamSurfaces.delete(key);
      return { channel: this.channel, deliveredAt: this.now(), outcome: "updated" };
    }
    const surfaceTarget = {
      chatId: head.chatId,
      messageId: head.messageId!,
      messageThreadId: head.messageThreadId,
    };
    if (intent.stream.isFinal) {
      this.streamSurfaces.delete(key);
    }
    this.options.logger?.debug(
      `telegram stream update final=${intent.stream.isFinal} sequence=${intent.stream.sequence} format=${richDelivered ? "rich" : "regular"} chunks=${chunks.length} target=${this.compactTypingTarget(surfaceTarget)} stream=${intent.stream.key}`,
    );
    return {
      channel: this.channel,
      deliveredAt: this.now(),
      outcome: firstOutcome ?? "updated",
      surface: {
        channel: this.channel,
        id: String(surfaceTarget.messageId),
        state: {
          opaque: {
            chatId: surfaceTarget.chatId,
            messageId: surfaceTarget.messageId,
            messageThreadId: surfaceTarget.messageThreadId ?? null,
          },
        },
      },
    };
  }

  private async flushStreamCleanup(): Promise<void> {
    if (this.streamCleanupStopped || this.streamCleanup.size === 0) return;
    if (this.streamCleanupTask) return await this.streamCleanupTask;
    const task = this.runStreamCleanup(this.lifecycleGeneration);
    this.streamCleanupTask = task;
    try {
      await task;
    } finally {
      this.streamCleanupTask = undefined;
      this.scheduleStreamCleanup();
    }
  }

  private streamSurfaceKey(
    intent: Extract<MessagingSurfaceIntent, { kind: "stream_update" }>,
    target: TelegramDeliveryTarget,
  ): string {
    return `${this.typingSignalKey(target)}\u0000${intent.bindingId ?? ""}\u0000${intent.stream.key}`;
  }

  private async runStreamCleanup(generation: number): Promise<void> {
    for (const [key, cleanup] of this.streamCleanup) {
      if (this.streamCleanupStopped || generation !== this.lifecycleGeneration) return;
      if (cleanup.retryAt > this.now()) continue;
      const { target } = cleanup;
      if (!this.hasGroupGrant(target)) {
        this.streamCleanup.delete(key);
        continue;
      }
      const admission = this.replyRateLimits.admit(this.replyRateLimitBucket(target, 0));
      if (!admission.admitted) {
        cleanup.retryAt = admission.retryAt;
        continue;
      }
      // Reserve the slot before awaiting the API, so concurrent delivery sees
      // cleanup requests in flight. Rejected requests consume a slot as well.
      try {
        if (this.bot.api.deleteMessage) {
          const deleted = await this.bot.api.deleteMessage({
            chat_id: target.chatId,
            message_id: target.messageId!,
          });
          if (!deleted) throw new Error("Telegram did not delete the obsolete stream message.");
        } else {
          // Older injected APIs can clear stale content through the edit seam.
          await this.bot.api.editMessageText({
            chat_id: target.chatId,
            message_id: target.messageId!,
            message_thread_id: target.messageThreadId,
            text: "Response updated above.",
          });
        }
        this.streamCleanup.delete(key);
      } catch (error) {
        if (telegramErrorIncludes(error, "message to delete not found")
          || isTelegramMessageNotModifiedError(error)) {
          this.streamCleanup.delete(key);
        } else {
          cleanup.failures += 1;
          const backoffMs = Math.min(60_000, 1000 * 2 ** Math.min(cleanup.failures - 1, 6));
          cleanup.retryAt = this.now() + backoffMs;
          const rateLimit = this.recordReplyRateLimit(error, target, false);
          if (rateLimit?.retryAfterMs !== undefined) {
            cleanup.retryAt = Math.max(
              cleanup.retryAt,
              this.now() + rateLimit.retryAfterMs + MESSAGING_RATE_LIMIT_SAFETY_BUFFER_MS,
            );
          }
          this.options.logger?.warn?.(`telegram stream cleanup deferred target=${this.compactTypingTarget(target)} error=${errorMessage(error)}`);
        }
      }
    }
  }

  private scheduleStreamCleanup(): void {
    if (this.streamCleanupTimer) clearTimeout(this.streamCleanupTimer);
    this.streamCleanupTimer = undefined;
    if (this.streamCleanupStopped || this.streamCleanupTask || this.streamCleanup.size === 0) return;
    let retryAt = Infinity;
    for (const cleanup of this.streamCleanup.values()) retryAt = Math.min(retryAt, cleanup.retryAt);
    this.streamCleanupTimer = setTimeout(() => {
      this.streamCleanupTimer = undefined;
      void this.flushStreamCleanup();
    }, Math.max(1, retryAt - this.now()));
    this.streamCleanupTimer.unref?.();
  }

  private async tryDeliverRichMessage(
    richMessage: TelegramInputRichMessage | undefined,
    target: TelegramDeliveryTarget,
    fallbackText: string,
    replyMarkup: TelegramInlineKeyboardMarkup | undefined,
    delivery: TelegramReplyDelivery,
    editAnchor?: TelegramStreamAnchor,
  ): Promise<TelegramSentMessage | undefined> {
    if (!richMessage || !this.bot.api.sendRichMessage) return undefined;
    try {
      if (target.messageId !== undefined) {
        return await delivery.write(() => this.editReplyMessage({
          chat_id: target.chatId,
          message_id: target.messageId!,
          message_thread_id: target.messageThreadId,
          reply_markup: replyMarkup,
          rich_message: richMessage,
          text: fallbackText,
        }), undefined, editAnchor);
      }
      return await delivery.write(() => this.bot.api.sendRichMessage!({
        chat_id: target.chatId,
        message_thread_id: target.messageThreadId,
        reply_markup: replyMarkup,
        rich_message: richMessage,
      }));
    } catch (error) {
      // Only a definite API rejection permits regular fallback. A timeout may
      // have delivered remotely, and flooding errors require backpressure.
      if (telegramRetryAfterMs(error) !== undefined || !isTelegramRichMessageRejected(error)) throw error;
      this.options.logger?.warn?.(`telegram rich message rejected; using regular fallback error=${errorMessage(error)}`);
      return undefined;
    }
  }

  private async editReplyMessage(request: TelegramEditMessageTextRequest): Promise<TelegramSentMessage> {
    try {
      return await this.bot.api.editMessageText(request);
    } catch (error) {
      // Telegram confirms the requested edit is already visible.
      if (!isTelegramMessageNotModifiedError(error)) throw error;
      return { chat: { id: Number(request.chat_id), type: "private" }, message_id: request.message_id };
    }
  }

  async setConversationTitle(
    request: MessagingConversationTitleUpdateRequest,
  ): Promise<MessagingConversationTitleUpdateResult> {
    const title = sanitizeTelegramTopicName(request.title);
    const conversation = request.channel.conversation;
    const target =
      this.telegramStateFromChannel(conversation) ??
      this.telegramStateFromSurface(request.routingState);

    if (conversation.kind !== "topic" || !target?.messageThreadId) {
      return {
        channel: this.channel,
        conversation,
        errorMessage: "Telegram name sync is only available inside forum topics.",
        outcome: "unsupported",
        title,
        updatedAt: this.now(),
      };
    }

    try {
      await this.bot.api.editForumTopic({
        chat_id: target.chatId,
        message_thread_id: target.messageThreadId,
        name: title,
      });
      // Pre-populate the topic-name cache with the value we just set.
      // The gateway will also send a `forum_topic_edited` echo that
      // would update the cache, but writing here avoids a brief
      // window where the chip still shows the old name.
      this.topicNameCache.delete(
        this.topicCacheKey(target.chatId, target.messageThreadId),
      );
      this.topicNameCache.set(
        this.topicCacheKey(target.chatId, target.messageThreadId),
        title,
      );
      return {
        channel: this.channel,
        conversation: {
          ...conversation,
          title,
        },
        outcome: "updated",
        title,
        updatedAt: this.now(),
      };
    } catch (error) {
      return {
        channel: this.channel,
        conversation,
        errorMessage: errorMessage(error),
        outcome: "failed",
        title,
        updatedAt: this.now(),
      };
    }
  }

  supportsConversationTitle(
    request: MessagingConversationTitleSupportRequest,
  ): boolean {
    const conversation = request.channel.conversation;
    const target =
      this.telegramStateFromChannel(conversation)
      ?? this.telegramStateFromSurface(request.routingState);
    return conversation.kind === "topic" && Boolean(target?.messageThreadId);
  }

  async getManagedConversationRights(
    request: MessagingManagedConversationRightsRequest,
  ): Promise<MessagingManagedConversationRightsResult> {
    const conversation = request.channel.conversation;
    const target =
      this.telegramStateFromChannel(conversation) ??
      this.telegramStateFromSurface(request.routingState);
    if (!target) {
      return {
        channel: this.channel,
        conversation,
        errorMessage: "Telegram topic management needs a supergroup or topic target.",
        operations: unsupportedManagedTopicOperations("unsupported target"),
        outcome: "unsupported",
        updatedAt: this.now(),
      };
    }

    try {
      const me = await this.bot.api.getMe();
      const member = await this.bot.api.getChatMember(target.chatId, me.id);
      const isAdmin = member.status === "creator" || member.status === "administrator";
      const canManageTopics =
        member.status === "creator" || member.can_manage_topics === true;
      const canDeleteMessages =
        member.status === "creator" || member.can_delete_messages === true;
      return {
        channel: this.channel,
        conversation,
        operations: [
          {
            operation: "create_child",
            supported: isAdmin && canManageTopics,
            missingPermission: isAdmin && !canManageTopics ? "can_manage_topics" : undefined,
            reason: isAdmin ? undefined : "bot is not an administrator",
          },
          {
            operation: "close",
            supported: isAdmin && canManageTopics,
            missingPermission: isAdmin && !canManageTopics ? "can_manage_topics" : undefined,
            reason: isAdmin ? undefined : "bot is not an administrator",
          },
          {
            operation: "reopen",
            supported: isAdmin && canManageTopics,
            missingPermission: isAdmin && !canManageTopics ? "can_manage_topics" : undefined,
            reason: isAdmin ? undefined : "bot is not an administrator",
          },
          {
            operation: "delete",
            supported: isAdmin && canDeleteMessages,
            missingPermission: isAdmin && !canDeleteMessages ? "can_delete_messages" : undefined,
            reason: isAdmin ? undefined : "bot is not an administrator",
          },
        ],
        outcome: "ok",
        updatedAt: this.now(),
      };
    } catch (error) {
      return {
        channel: this.channel,
        conversation,
        errorMessage: errorMessage(error),
        operations: unsupportedManagedTopicOperations(errorMessage(error)),
        outcome: "failed",
        updatedAt: this.now(),
      };
    }
  }

  async authorizeRetainedSource(event: MessagingInboundEvent, verifyAccess = true): Promise<boolean | undefined> {
    if (event.channel.channel !== this.channel
      || event.channel.connectionId !== this.options.config.configuredConnectionId || event.actor.isBot
      || !this.isAuthorizedActor(event.actor.platformUserId)) return false;
    const conversation = event.channel.conversation;
    if (conversation.kind === "dm") return conversation.id === event.actor.platformUserId;
    const target = this.telegramStateFromChannel(conversation);
    if (!target || !this.options.config.authorizedSupergroupIds?.some((item) => item.id === String(target.chatId))) return false;
    if (!verifyAccess) return true;
    try {
      const member = await this.bot.api.getChatMember(target.chatId, event.actor.platformUserId);
      return member.status !== "left" && member.status !== "kicked"
        && (member.status !== "restricted" || member.is_member === true);
    } catch {
      return undefined;
    }
  }

  isAuthorizedNoticeDestination(channel: MessagingChannelRef): boolean {
    if (channel.channel !== this.channel || channel.connectionId !== this.options.config.configuredConnectionId) return false;
    const target = this.telegramStateFromChannel(channel.conversation);
    if (!target) return false;
    const id = String(target.chatId);
    return channel.conversation.kind === "dm" || channel.conversation.isDirectMessage
      ? this.isAuthorizedActor(id)
      : this.options.config.authorizedSupergroupIds?.some((contact) => contact.id === id) === true;
  }

  retainedSourceConnectionId(): string | undefined {
    return this.configuredBotId();
  }

  async createManagedConversation(
    request: MessagingManagedConversationCreateRequest,
  ): Promise<MessagingManagedConversationCreateResult> {
    const parent = request.parent.conversation;
    const target =
      this.telegramStateFromChannel(parent) ??
      this.telegramStateFromSurface(request.routingState);
    if (!target) {
      return {
        channel: this.channel,
        errorMessage: "Telegram topic creation needs a supergroup target.",
        outcome: "unsupported",
        updatedAt: this.now(),
      };
    }

    const title = sanitizeTelegramTopicName(request.title);
    try {
      const topic = await this.bot.api.createForumTopic({
        chat_id: target.chatId,
        name: title,
      });
      const conversation = {
        id: String(topic.message_thread_id),
        kind: "topic" as const,
        parentId: String(target.chatId),
        parentConversationId: String(target.chatId),
        parentTitle: parent.kind === "topic" ? parent.parentTitle : parent.title,
        title: topic.name,
      };
      this.topicNameCache.set(
        this.topicCacheKey(target.chatId, topic.message_thread_id),
        topic.name,
      );
      return {
        channel: this.channel,
        conversation,
        outcome: "created",
        routingState: {
          opaque: {
            chatId: target.chatId,
            messageThreadId: topic.message_thread_id,
          },
        },
        updatedAt: this.now(),
      };
    } catch (error) {
      return {
        channel: this.channel,
        errorMessage: errorMessage(error),
        outcome: "failed",
        updatedAt: this.now(),
      };
    }
  }

  async closeManagedConversation(
    request: MessagingManagedConversationActionRequest,
  ): Promise<MessagingManagedConversationActionResult> {
    return await this.applyManagedTopicAction(request, "close");
  }

  async reopenManagedConversation(
    request: MessagingManagedConversationActionRequest,
  ): Promise<MessagingManagedConversationActionResult> {
    return await this.applyManagedTopicAction(request, "reopen");
  }

  async deleteManagedConversation(
    request: MessagingManagedConversationActionRequest,
  ): Promise<MessagingManagedConversationActionResult> {
    return await this.applyManagedTopicAction(request, "delete");
  }

  private async applyManagedTopicAction(
    request: MessagingManagedConversationActionRequest,
    operation: "close" | "reopen" | "delete",
  ): Promise<MessagingManagedConversationActionResult> {
    const conversation = request.channel.conversation;
    const target =
      this.telegramStateFromChannel(conversation) ??
      this.telegramStateFromSurface(request.routingState);
    if (conversation.kind !== "topic" || !target?.messageThreadId) {
      return {
        channel: this.channel,
        conversation,
        errorMessage: "Telegram topic action needs a forum topic target.",
        operation,
        outcome: "unsupported",
        updatedAt: this.now(),
      };
    }

    try {
      const payload = {
        chat_id: target.chatId,
        message_thread_id: target.messageThreadId,
      };
      if (operation === "close") {
        await this.bot.api.closeForumTopic(payload);
      } else if (operation === "reopen") {
        await this.bot.api.reopenForumTopic(payload);
      } else {
        await this.bot.api.deleteForumTopic(payload);
      }
      return {
        channel: this.channel,
        conversation,
        operation,
        outcome: "updated",
        updatedAt: this.now(),
      };
    } catch (error) {
      return {
        channel: this.channel,
        conversation,
        errorMessage: errorMessage(error),
        operation,
        outcome: "failed",
        updatedAt: this.now(),
      };
    }
  }

  async handleUpdate(update: TelegramUpdate): Promise<void> {
    const receipt = captureMessagingInboundReceipt(
      this.now(),
      update.message ? telegramMessageSentAt(update.message) : undefined,
    );
    if (update.message) {
      await this.handleMessage(update.update_id, update.message, receipt);
      return;
    }

    if (update.callback_query) {
      await this.handleCallbackQuery(update.update_id, update.callback_query, receipt);
    }
  }

  private async handleMessage(
    updateId: number,
    message: TelegramMessage,
    receipt: MessagingInboundReceipt,
  ): Promise<void> {
    const listener = this.listener;
    if (!listener || !message.from) {
      return;
    }
    if (!this.validateMessageIdentifiers(updateId, message)) {
      return;
    }

    const serviceMessageReason = telegramServiceMessageReason(message);
    if (serviceMessageReason) {
      // Forum topic create/edit service messages carry the topic name
      // — capture it before the early-return so the next regular
      // message in that topic can populate `channel.conversation.title`
      // for the binding chip. Telegram has no other API to fetch this.
      this.captureForumTopicNameIfPresent(message);
      const logger = this.options.logger;
      const logServiceMessage =
        logger?.info?.bind(logger) ?? logger?.debug?.bind(logger);
      logServiceMessage?.("telegram inbound ignored service message", {
        chatId: message.chat.id,
        messageId: message.message_id,
        messageThreadId: message.message_thread_id,
        reason: serviceMessageReason,
        updateId,
      });
      return;
    }

    if (this.isOwnBotUser(message.from)) {
      this.captureForumTopicNameIfPresent(message);
      this.options.logger?.debug(
        `telegram inbound ignored update=${updateId} message=${message.message_id} reason=own_bot chat=${message.chat.id}`,
      );
      return;
    }
    if (this.hasMissingTopicId(updateId, message, message.from.id)) {
      return;
    }

    if (message.text?.startsWith(TELEGRAM_DM_PAIRING_COMMAND)) {
      const token = message.text.slice(TELEGRAM_DM_PAIRING_COMMAND.length);
      if (message.chat.type === "private" && MESSAGING_PAIRING_TOKEN_PATTERN.test(token)) {
        await listener({
          id: `telegram:update:${updateId}:message:${message.message_id}`,
          kind: "command",
          actor: this.actorFromUser(message.from),
          args: [token],
          channel: this.channelFromMessage(message),
          command: MESSAGING_PAIRING_COMMAND,
          rawText: `/${MESSAGING_PAIRING_COMMAND}`,
          ...receipt,
          routingState: this.routingStateFromMessage(message),
        });
      }
      return;
    }

    // `@<botusername> <verb>` text mention → command. Run BEFORE the
    // attachment branch so captions like `@PwrAgentBot resume` on a
    // photo/file/voice upload route to the command pathway too — the
    // user typed a verb, that intent wins over the incidental
    // attachment. Mirrors the Mattermost / Discord paths so users on
    // Telegram can invoke commands without the slash menu (helpful
    // when a phone keyboard doesn't surface custom commands or when
    // typing into a topic the user hasn't sent a slash to before).
    // Username matching is case-insensitive — Telegram usernames are
    // case-insensitive.
    const mentionCandidate = message.text ?? message.caption;
    // `isPairingMessage` uses the looser `looksLikePairingAttempt`
    // (not `extractMessagingPairingToken`) so a typo'd or
    // freshly-pasted-but-mangled pair-token attempt still routes
    // through to the runtime. The runtime's `handlePairingInbound`
    // does the strict validation downstream and either consumes
    // the token (valid) or replies with "That PwrAgent pairing
    // token is invalid or expired." (invalid). Silently dropping
    // here would leave the operator staring at the wizard with no
    // feedback — the worst possible outcome for someone trying to
    // authorize a fresh group conversation.
    const isPairingMessage = mentionCandidate
      ? looksLikePairingAttempt(mentionCandidate)
      : false;
    const mentionRemainder = mentionCandidate
      ? stripTelegramBotMention(mentionCandidate, this.botUsername)
      : undefined;
    const attachments = this.attachmentsFromMessage(message);
    const sourceUrl = telegramMessageUrl(message, this.botUsername);
    const authorization = isPairingMessage
      ? true
      : this.isAuthorizedMessageSource(message, {
          actionable:
            mentionRemainder !== undefined
            || Boolean(message.text?.startsWith("/")),
          // Everything the text branch below would turn into a command: a
          // slash command, `@bot /status` once the mention is stripped, and a
          // bare `@bot`, which becomes Help. Media never becomes a command.
          command:
            attachments.length === 0
            && (mentionRemainder === ""
              || /^\//.test(mentionRemainder ?? message.text ?? "")),
          receipt,
        });
    if (authorization === false) {
      return;
    }
    const observedOnly = authorization === "observed";
    if (
      mentionRemainder !== undefined &&
      mentionCandidate !== undefined &&
      // A bare mention caption has no command verb. Let the media
      // branch handle the upload so bound conversations can send it
      // to the thread; unbound conversations will get the
      // controller's normal "bind before attachments" response.
      !(mentionRemainder.length === 0 && attachments.length > 0)
    ) {
      if (mentionRemainder.length === 0) {
        this.options.logger?.debug(
          `telegram inbound mention-command update=${updateId} message=${message.message_id} chat=${message.chat.id} actor=${message.from.id} command=help preview="${compactPreview(mentionCandidate)}"`,
        );
        await listener({
          id: `telegram:update:${updateId}:message:${message.message_id}`,
          kind: "command",
          actor: this.actorFromUser(message.from),
          args: [],
          botMention: true,
          channel: this.channelFromMessage(message),
          command: "help",
          rawText: "/help",
          ...receipt,
          routingState: this.routingStateFromMessage(message),
          ...(sourceUrl ? { sourceUrl } : {}),
        });
        return;
      }
    }

    if (attachments.length > 0) {
      await listener({
        id: `telegram:update:${updateId}:message:${message.message_id}`,
        kind: "media",
        actor: this.actorFromUser(message.from),
        attachments,
        channel: this.channelFromMessage(message),
        disposition: attachments.some((attachment) => attachment.disposition === "available")
          ? "available"
          : "unsupported",
        media: {
          type: "file",
          name: attachments[0]?.name ?? "telegram-media",
          mimeType:
            message.document?.mime_type ??
            message.animation?.mime_type ??
            message.voice?.mime_type ??
            message.video?.mime_type,
          sizeBytes: attachments[0]?.sizeBytes,
        },
        ...receipt,
        routingState: this.routingStateFromMessage(message),
        ...(sourceUrl ? { sourceUrl } : {}),
        ...(mentionRemainder !== undefined ? { botMention: true } : {}),
        ...(observedOnly ? { observedOnly: true } : {}),
        text: mentionRemainder ?? message.caption,
      });
      return;
    }

    const inboundText = mentionRemainder ?? message.text;
    if (!inboundText) {
      return;
    }

    const commandMatch = /^\/([A-Za-z0-9_]+)(?:@\S+)?(?:\s+(.*))?$/.exec(inboundText);
    // Unreachable while `isAuthorizedMessageSource` never observes a command;
    // kept so that invariant failing can only drop a message, never run one.
    if (observedOnly && commandMatch) {
      return;
    }
    this.options.logger?.debug(
      `telegram inbound ${commandMatch ? "command" : "text"} update=${updateId} message=${message.message_id} chat=${message.chat.id} actor=${message.from.id} chars=${inboundText.length} preview="${compactPreview(inboundText)}"`,
    );
    await listener({
      id: `telegram:update:${updateId}:message:${message.message_id}`,
      kind: commandMatch ? "command" : "text",
      actor: this.actorFromUser(message.from),
      channel: this.channelFromMessage(message),
      ...(mentionRemainder !== undefined ? { botMention: true } : {}),
      ...(commandMatch
        ? {
            args: commandMatch[2]?.split(/\s+/).filter(Boolean) ?? [],
            command: commandMatch[1]?.toLowerCase() ?? "",
            rawText: inboundText,
          }
        : {
            text: inboundText,
            ...(observedOnly ? { observedOnly: true } : {}),
          }),
      ...receipt,
      routingState: this.routingStateFromMessage(message),
      ...(sourceUrl ? { sourceUrl } : {}),
    } as MessagingInboundEvent);
  }

  private async handleCallbackQuery(
    updateId: number,
    callbackQuery: TelegramCallbackQuery,
    receipt: MessagingInboundReceipt,
  ): Promise<void> {
    const listener = this.listener;
    const message = callbackQuery.message;
    if (!listener || !message) {
      return;
    }
    if (!this.validateCallbackIdentifiers(updateId, callbackQuery)) {
      return;
    }
    if (!this.isAuthorizedCallbackSource(callbackQuery, receipt)) {
      await this.bot.api.answerCallbackQuery({
        callback_query_id: callbackQuery.id,
      });
      return;
    }

    const missingTopicId = this.hasMissingTopicId(updateId, message, callbackQuery.from.id);
    await this.bot.api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      ...(missingTopicId ? { text: "Telegram did not identify this topic. Reopen it and try again." } : {}),
    });
    if (missingTopicId) {
      return;
    }

    const channel = this.channelFromMessage(message);
    const persistedBinding =
      callbackQuery.data && this.options.store
        ? await this.options.store.resolveCallbackHandle({
            actorId: String(callbackQuery.from.id),
            channel,
            handle: callbackQuery.data,
            now: this.now(),
          })
        : undefined;
    this.options.logger?.debug(
      `telegram inbound callback update=${updateId} callback=${callbackQuery.id} chat=${message.chat.id} actor=${callbackQuery.from.id} action=${persistedBinding?.actionId ?? "unresolved"}`,
    );
    const routingState = this.routingStateFromMessage(message);
    const messageThreadId = this.messageThreadIdFromMessage(message);
    const sourceUrl = telegramMessageUrl(message, this.botUsername);
    await listener({
      id: `telegram:update:${updateId}:callback:${callbackQuery.id}`,
      kind: "callback",
      actor: this.actorFromUser(callbackQuery.from),
      channel,
      interaction: {
        channel: this.channel,
        id: callbackQuery.data ?? "",
        state: {
          opaque: {
            callbackData: callbackQuery.data ?? null,
          },
        },
      },
      sourceSurface: {
        channel: this.channel,
        id: String(message.message_id),
        state: {
          opaque: {
            chatId: message.chat.id,
            messageId: message.message_id,
            messageThreadId: messageThreadId ?? null,
          },
        },
      },
      actionId: persistedBinding?.actionId,
      value: persistedBinding?.value,
      ...receipt,
      routingState,
      ...(sourceUrl ? { sourceUrl } : {}),
    });
  }

  private validateMessageIdentifiers(
    updateId: number,
    message: TelegramMessage,
    options: { requireActor: boolean } = { requireActor: true },
  ): boolean {
    return (
      this.validateIdentifier("update.update_id", updateId, validateTelegramPositiveId)
      && this.validateIdentifier("message.message_id", message.message_id, validateTelegramPositiveId)
      && this.validateIdentifier("chat.id", message.chat.id, validateTelegramChatId)
      && (!options.requireActor
        || this.validateIdentifier("user.id", message.from?.id, validateTelegramPositiveId))
      && (message.message_thread_id === undefined
        || this.validateIdentifier(
          "message.message_thread_id",
          message.message_thread_id,
          validateTelegramPositiveId,
        ))
      && this.validateMessageFileIds(message)
    );
  }

  private validateCallbackIdentifiers(
    updateId: number,
    callbackQuery: TelegramCallbackQuery,
  ): boolean {
    return (
      this.validateIdentifier("update.update_id", updateId, validateTelegramPositiveId)
      && this.validateIdentifier(
        "callback_query.id",
        callbackQuery.id,
        validateTelegramCallbackQueryId,
      )
      && this.validateIdentifier("user.id", callbackQuery.from.id, validateTelegramPositiveId)
      && this.validateIdentifier(
        "callback_query.data",
        callbackQuery.data,
        validateTelegramCallbackData,
      )
      && (!callbackQuery.message
        || this.validateMessageIdentifiers(updateId, callbackQuery.message, {
          requireActor: false,
        }))
    );
  }

  private validateMessageFileIds(message: TelegramMessage): boolean {
    const fileIds = [
      message.animation?.file_id,
      message.document?.file_id,
      message.video?.file_id,
      message.voice?.file_id,
      ...(message.photo?.map((photo) => photo.file_id) ?? []),
    ];
    for (const fileId of fileIds) {
      if (
        fileId !== undefined
        && !this.validateIdentifier("file_id", fileId, validateTelegramFileId)
      ) {
        return false;
      }
    }
    return true;
  }

  private validateIdentifier(
    field: TelegramIdentifierField,
    value: unknown,
    validator: (value: unknown) => ReturnType<typeof validateTelegramPositiveId>,
  ): boolean {
    const result = validator(value);
    if (result.ok) {
      return true;
    }
    logTelegramInvalidIdentifier({
      field,
      logger: this.options.logger,
      reason: result.reason,
      value,
    });
    return false;
  }

  /**
   * `"observed"` admits a message for automations and the editor preview only:
   * a non-command from a sender outside the actor allowlist, in an authorized
   * group that an enabled automation or open preview watches. The runtime
   * keeps observed traffic off every reply and command path.
   */
  private isAuthorizedMessageSource(
    message: TelegramMessage,
    options: { actionable: boolean; command: boolean; receipt: MessagingInboundReceipt },
  ): boolean | "observed" {
    const actorId = String(message.from?.id ?? "");
    if (!this.isAuthorizedActor(actorId)) {
      if (
        !options.command
        && (message.chat.type === "group" || message.chat.type === "supergroup")
        && this.observedConversationIds.has(String(message.chat.id))
        && this.isAuthorizedTelegramConversation(message.chat)
      ) {
        return "observed";
      }
      if (message.chat.type === "private" || options.actionable) {
        this.options.logger?.warn?.("telegram inbound ignored unauthorized actor", {
          actorId,
          chatId: String(message.chat.id),
          chatType: message.chat.type,
          actionable: options.actionable,
        });
        this.emitInboundRejected(this.rejectedEventFromMessage(message, {
          kind: options.actionable ? "command" : "text",
          reason: "unauthorized-actor",
          receipt: options.receipt,
        }));
      }
      return false;
    }

    if (!this.isAuthorizedTelegramConversation(message.chat)) {
      this.logUnauthorizedConversationOnce("message", message.chat);
      this.emitInboundRejected(this.rejectedEventFromMessage(message, {
        kind: options.actionable ? "command" : "text",
        reason: "unauthorized-conversation",
        receipt: options.receipt,
      }));
      return false;
    }
    return true;
  }

  private isAuthorizedCallbackSource(
    callbackQuery: TelegramCallbackQuery,
    receipt: MessagingInboundReceipt,
  ): boolean {
    const actorId = String(callbackQuery.from.id);
    const chat = callbackQuery.message?.chat;
    if (!this.isAuthorizedActor(actorId)) {
      this.options.logger?.warn?.("telegram callback ignored unauthorized actor", {
        actorId,
        chatId: chat ? String(chat.id) : undefined,
      });
      if (chat) {
        this.emitInboundRejected(this.rejectedEventFromCallback(callbackQuery, {
          reason: "unauthorized-actor",
          receipt,
        }));
      }
      return false;
    }
    if (chat && !this.isAuthorizedTelegramConversation(chat)) {
      this.logUnauthorizedConversationOnce("callback", chat);
      this.emitInboundRejected(this.rejectedEventFromCallback(callbackQuery, {
        reason: "unauthorized-conversation",
        receipt,
      }));
      return false;
    }
    return true;
  }

  private isAuthorizedActor(actorId: string): boolean {
    return this.options.config.authorizedActorIds.some(
      (contact) => contact.id === actorId,
    );
  }

  private isAuthorizedTelegramConversation(chat: TelegramChat): boolean {
    if (chat.type !== "supergroup" && chat.type !== "group") {
      return true;
    }
    const authorized = this.options.config.authorizedSupergroupIds ?? [];
    return authorized.some((contact) => contact.id === String(chat.id));
  }

  private logUnauthorizedConversationOnce(
    surface: "callback" | "message",
    chat: TelegramChat,
  ): void {
    const key = `${chat.type}:${chat.id}`;
    if (this.unauthorizedConversationLogKeys.has(key)) {
      return;
    }
    this.unauthorizedConversationLogKeys.add(key);
    this.options.logger?.warn?.("telegram inbound ignored unauthorized conversation", {
      chatId: String(chat.id),
      chatType: chat.type,
      surface,
    });
  }

  private attachmentsFromMessage(message: TelegramMessage): MessagingAttachmentDescriptor[] {
    const attachments: MessagingAttachmentDescriptor[] = [];
    if (message.document) {
      const mimeType = message.document.mime_type;
      const image = mimeType?.startsWith("image/");
      attachments.push({
        id: `telegram:file:${message.document.file_id}`,
        kind: image ? "image" : "file",
        name: message.document.file_name ?? "telegram-document",
        // Documents may be saved byte-for-byte even when no content preview is
        // supported. The controller enforces admission, count and byte limits.
        disposition: "available",
        height: message.document.height,
        mimeType,
        sizeBytes: message.document.file_size,
        state: {
          opaque: {
            fileId: message.document.file_id,
            provider: "telegram",
          },
        },
        width: message.document.width,
      });
    }

    if (message.photo && message.photo.length > 0) {
      const photo = [...message.photo].sort(
        (left, right) => (right.file_size ?? 0) - (left.file_size ?? 0),
      )[0]!;
      attachments.push({
        id: `telegram:photo:${photo.file_id}`,
        kind: "image",
        name: "telegram-photo.jpg",
        disposition: "available",
        height: photo.height,
        mimeType: "image/jpeg",
        sizeBytes: photo.file_size,
        state: {
          opaque: {
            fileId: photo.file_id,
            provider: "telegram",
          },
        },
        width: photo.width,
      });
    }

    if (message.animation) {
      attachments.push({
        id: `telegram:animation:${message.animation.file_id}`,
        kind: "gif",
        name: message.animation.file_name ?? "telegram-animation.gif",
        disposition: "available",
        height: message.animation.height,
        mimeType: message.animation.mime_type ?? "image/gif",
        sizeBytes: message.animation.file_size,
        state: {
          opaque: {
            fileId: message.animation.file_id,
            provider: "telegram",
          },
        },
        width: message.animation.width,
      });
    }

    if (message.voice) {
      attachments.push({
        id: `telegram:voice:${message.voice.file_id}`,
        kind: "audio",
        name: message.voice.mime_type ?? "telegram-voice",
        disposition: "unsupported",
        mimeType: message.voice.mime_type,
        reason: "audio attachments are not supported",
        state: {
          opaque: {
            fileId: message.voice.file_id,
            provider: "telegram",
          },
        },
      });
    }

    if (message.video) {
      attachments.push({
        id: `telegram:video:${message.video.file_id}`,
        kind: "video",
        name: message.video.mime_type ?? "telegram-video",
        disposition: "unsupported",
        mimeType: message.video.mime_type,
        reason: "video attachments are not supported",
        state: {
          opaque: {
            fileId: message.video.file_id,
            provider: "telegram",
          },
        },
      });
    }

    return attachments;
  }

  private async buildReplyMarkup(
    intent: MessagingSurfaceIntent,
    actions: MessagingSurfaceAction[],
  ): Promise<TelegramInlineKeyboardMarkup | undefined> {
    const now = this.now();
    const prepared = this.preparedReplyMarkup.get(intent);
    if (prepared && prepared.expiresAt > now) return prepared.markup;
    // Defensive caps from the adapter's own profile. Producers should
    // already have applied these via applyActionCapabilityLimits.
    const maxActions = this.capabilityProfile.actions?.maxActions ?? 100;
    const maxLabelLength = this.capabilityProfile.actions?.maxLabelLength ?? 64;
    const maxColumns = this.capabilityProfile.actions?.maxActionsPerRow ?? 8;
    const items = await Promise.all(
      actions
        .filter((action) => !action.disabled)
        .slice(0, maxActions)
        .map(async (action) => ({
          action,
          component: {
            text: action.label.length > maxLabelLength
              ? action.label.slice(0, maxLabelLength)
              : action.label,
            callback_data: await this.createCallbackData(intent, action),
          },
        })),
    );

    if (items.length === 0) {
      return undefined;
    }

    const markup = {
      inline_keyboard: layoutMessagingActionRows(items, {
        defaultColumns: intent.actionLayout?.columns ?? 1,
        maxColumns,
      }),
    };
    // The delivery queue replays the same routed intent after a safe 429.
    this.preparedReplyMarkup.set(intent, { markup, expiresAt: now + MESSAGING_CALLBACK_HANDLE_TTL_MS });
    return markup;
  }

  private async createCallbackData(
    intent: MessagingSurfaceIntent,
    action: MessagingSurfaceAction,
  ): Promise<string> {
    const handle = `tg:${createHash("sha256")
      .update(JSON.stringify([intent.id, action.id, action.value ?? null]))
      .digest("base64url")
      .slice(0, 18)}`;
    if (Buffer.byteLength(handle, "utf8") > TELEGRAM_CALLBACK_DATA_LIMIT_BYTES) {
      throw new Error("Telegram callback handle exceeds callback_data limit.");
    }

    if (this.options.store && intent.audit) {
      const now = this.now();
      await this.options.store.upsertCallbackHandle({
        id: telegramCallbackRecordId(handle, intent),
        actionId: action.id,
        allowedActorIds: callbackAllowedActorIds(intent),
        ...(intent.kind === "confirmation" && intent.callbackAudience ? { audience: intent.callbackAudience } : {}),
        bindingId: callbackBindingId(intent),
        channel: intent.audit.channel,
        createdAt: now,
        expiresAt: now + MESSAGING_CALLBACK_HANDLE_TTL_MS,
        handle,
        pendingIntentId: intent.id,
        browseSessionId: browseSessionIdForIntent(intent),
        surface: intent.targetSurface,
        updatedAt: now,
        value: action.value,
      });
    }
    return handle;
  }

  private resolveTarget(intent: MessagingSurfaceIntent): TelegramDeliveryTarget | undefined {
    if (intent.kind === "activity") {
      return (
        this.telegramStateFromSurface(intent.targetSurface?.state) ??
        (intent.audit?.channel
          ? this.telegramStateFromChannel(intent.audit.channel.conversation)
          : undefined)
      );
    }

    if (intent.delivery?.mode === "update" || intent.kind === "dismiss") {
      return (
        this.telegramStateFromSurface(intent.targetSurface?.state) ??
        (intent.audit?.channel
          ? this.telegramStateFromChannel(intent.audit.channel.conversation)
          : undefined)
      );
    }

    const sourceRelative = intent.delivery?.sourceRelative;
    return intent.audit?.channel
      ? this.telegramStateFromChannel(intent.audit.channel.conversation, sourceRelative)
      : this.telegramStateFromSurface(intent.targetSurface?.state);
  }

  private telegramStateFromChannel(
    channel: {
      id: string;
      parentId?: string;
    },
    sourceRelative?: "source_thread" | "source_channel",
  ): TelegramDeliveryTarget | undefined {
    if (channel.parentId) {
      // The source message lives inside a forum topic: parentId is the
      // supergroup and id is the topic's message_thread_id. A source_channel
      // reply targets the supergroup itself (the General topic) instead of the
      // originating topic; source_thread and the default reply inside the topic.
      if (sourceRelative === "source_channel") {
        return {
          chatId: parseTelegramIdentifier(channel.parentId),
        };
      }
      return {
        chatId: parseTelegramIdentifier(channel.parentId),
        messageThreadId: Number(channel.id),
      };
    }

    return {
      chatId: parseTelegramIdentifier(channel.id),
    };
  }

  private telegramStateFromSurface(
    state: MessagingAdapterState | undefined,
  ): TelegramDeliveryTarget | undefined {
    const opaque = state?.opaque;
    if (!opaque || typeof opaque !== "object" || Array.isArray(opaque)) {
      return undefined;
    }

    const chatId = opaque.chatId;
    const messageId = opaque.messageId;
    const messageThreadId = opaque.messageThreadId;
    if (typeof chatId !== "string" && typeof chatId !== "number") {
      return undefined;
    }

    return {
      chatId,
      messageId: typeof messageId === "number" ? messageId : undefined,
      messageThreadId:
        typeof messageThreadId === "number" ? messageThreadId : undefined,
    };
  }

  private async deliverActivity(
    intent: Extract<MessagingSurfaceIntent, { kind: "activity" }>,
    target: TelegramDeliveryTarget,
  ): Promise<MessagingDeliveryResult> {
    if (intent.activity !== "typing") {
      return {
        channel: this.channel,
        deliveredAt: this.now(),
        outcome: "unsupported",
      };
    }

    try {
      if (intent.state === "active") {
        await this.startTypingSignal(target, intent.leaseMs);
      } else {
        this.stopTypingSignal(target);
      }
      return {
        channel: this.channel,
        deliveredAt: this.now(),
        outcome: "signaled",
      };
    } catch (error) {
      return {
        channel: this.channel,
        deliveredAt: this.now(),
        errorMessage: errorMessage(error),
        outcome: "failed",
      };
    }
  }

  private async startTypingSignal(
    target: TelegramDeliveryTarget,
    leaseMs = TELEGRAM_DEFAULT_TYPING_SIGNAL_LEASE_MS,
  ): Promise<void> {
    const key = this.typingSignalKey(target);
    const existing = this.typingSignals.get(key);
    if (existing) {
      this.refreshTypingSignalLease(target, leaseMs);
      return;
    }

    const signalId = ++this.typingSignalSequence;
    const timeout = this.createTypingSignalTimeout(target, leaseMs, signalId);
    const interval = setInterval(() => {
      const current = this.typingSignals.get(key);
      if (!current || current.signalId !== signalId) {
        return;
      }
      void this.sendTypingSignal(target, signalId, "interval").catch((error) => {
        this.options.logger?.warn?.(
          `telegram sendChatAction typing failed signal=${signalId} source=interval target=${this.compactTypingTarget(target)} error=${errorMessage(error)}`,
        );
      });
    }, TELEGRAM_TYPING_SIGNAL_INTERVAL_MS);
    (interval as { unref?: () => void }).unref?.();
    this.typingSignals.set(key, {
      interval,
      signalId,
      timeout,
    });
    this.options.logger?.debug(
      `telegram typing started signal=${signalId} leaseMs=${leaseMs} target=${this.compactTypingTarget(target)}`,
    );

    try {
      await this.sendTypingSignal(target, signalId, "start");
    } catch (error) {
      if (this.typingSignals.get(key)?.signalId === signalId) {
        this.stopTypingSignal(target, "start_failed");
      }
      throw error;
    }
  }

  private stopTypingSignal(
    target: TelegramDeliveryTarget,
    reason = "idle",
  ): void {
    const key = this.typingSignalKey(target);
    const signal = this.typingSignals.get(key);
    if (!signal) {
      this.options.logger?.debug(
        `telegram typing stop skipped reason=${reason} target=${this.compactTypingTarget(target)}`,
      );
      return;
    }
    clearInterval(signal.interval);
    clearTimeout(signal.timeout);
    this.typingSignals.delete(key);
    this.options.logger?.debug(
      `telegram typing stopped signal=${signal.signalId} reason=${reason} target=${this.compactTypingTarget(target)}`,
    );
  }

  private stopTypingSignals(): void {
    for (const signal of this.typingSignals.values()) {
      clearInterval(signal.interval);
      clearTimeout(signal.timeout);
    }
    if (this.typingSignals.size > 0) {
      this.options.logger?.debug("telegram typing signals stopped", {
        count: this.typingSignals.size,
      });
    }
    this.typingSignals.clear();
  }

  private refreshTypingSignalLease(
    target: TelegramDeliveryTarget,
    leaseMs: number,
  ): void {
    const key = this.typingSignalKey(target);
    const signal = this.typingSignals.get(key);
    if (!signal) {
      return;
    }
    clearTimeout(signal.timeout);
    signal.timeout = this.createTypingSignalTimeout(target, leaseMs, signal.signalId);
    this.options.logger?.debug(
      `telegram typing lease refreshed signal=${signal.signalId} leaseMs=${leaseMs} target=${this.compactTypingTarget(target)}`,
    );
  }

  private createTypingSignalTimeout(
    target: TelegramDeliveryTarget,
    leaseMs: number,
    signalId: number,
  ): ReturnType<typeof setTimeout> {
    const timeout = setTimeout(() => {
      const current = this.typingSignals.get(this.typingSignalKey(target));
      if (!current || current.signalId !== signalId) {
        this.options.logger?.debug(
          `telegram typing expiry skipped signal=${signalId} leaseMs=${leaseMs} target=${this.compactTypingTarget(target)}`,
        );
        return;
      }
      this.options.logger?.debug(
        `telegram typing expired signal=${signalId} leaseMs=${leaseMs} target=${this.compactTypingTarget(target)}`,
      );
      this.stopTypingSignal(target, "lease_expired");
    }, leaseMs);
    (timeout as { unref?: () => void }).unref?.();
    return timeout;
  }

  private async sendTypingSignal(
    target: TelegramDeliveryTarget,
    signalId: number,
    source: "interval" | "start",
  ): Promise<void> {
    if (!this.hasGroupGrant(target) || this.replyRateLimits.isBlocked(this.rateLimitScopeForTarget(target).id)) return;
    this.options.logger?.debug(
      `telegram sendChatAction typing request signal=${signalId} source=${source} target=${this.compactTypingTarget(target)}`,
    );
    try {
      await this.bot.api.sendChatAction({
        action: "typing",
        chat_id: target.chatId,
        message_thread_id: target.messageThreadId,
      });
    } catch (error) {
      this.recordReplyRateLimit(error, target, false);
      throw error;
    }
    this.options.logger?.debug(
      `telegram sendChatAction typing ok signal=${signalId} source=${source} target=${this.compactTypingTarget(target)}`,
    );
  }

  private typingSignalKey(target: TelegramDeliveryTarget): string {
    return `${target.chatId}:${target.messageThreadId ?? ""}`;
  }

  private hasGroupGrant(target: TelegramDeliveryTarget): boolean {
    const chatId = String(target.chatId);
    return this.options.config.configuredConnectionId === undefined
      || !chatId.startsWith("-")
      || this.options.config.authorizedSupergroupIds?.some((contact) => contact.id === chatId) === true;
  }

  private canWriteReply(target: TelegramDeliveryTarget, intent: MessagingSurfaceIntent): boolean {
    if (this.hasGroupGrant(target)) return true;
    // Pairing feedback must reach a group before it has an access grant.
    return !intent.bindingId && !intent.audit?.bindingId && (
      intent.audit?.action === "pairing.reply" || intent.audit?.action === "pairing.approved"
      || intent.audit?.action === "pairing.rejected" || intent.audit?.action === "pairing.expired"
    );
  }

  private replyDelivery(
    target: TelegramDeliveryTarget,
    intent: MessagingSurfaceIntent,
    control?: MessagingDeliveryControl,
  ): TelegramReplyDelivery {
    const shutdown = this.replyAbort.signal;
    const signal = control?.signal ? AbortSignal.any([shutdown, control.signal]) : shutdown;
    const preview = intent.kind === "stream_update" && !intent.stream.isFinal;
    const delivery: TelegramReplyDelivery = {
      attempted: false,
      accepted: false,
      write: async <T>(
        operation: () => Promise<T>,
        minIntervalMs = TELEGRAM_MESSAGE_MIN_SPACING_MS,
        editAnchor?: TelegramStreamAnchor,
      ) => {
        const interval = preview && !delivery.attempted
          ? String(target.chatId).startsWith("-") ? telegramGroupStreamMinIntervalMs : TELEGRAM_PREVIEW_MIN_INTERVAL_MS
          : minIntervalMs;
        const bucket = this.replyRateLimitBucket(target, interval);
        let retried = false;
        while (true) {
          if (control?.signal?.aborted || control?.isCancelled()) throw new TelegramReplyInterrupted("cancelled");
          if (shutdown.aborted) throw new TelegramReplyInterrupted("stopped");
          if (!this.canWriteReply(target, intent)) throw new TelegramReplyInterrupted("revoked");
          const admission = this.replyRateLimits.admit(bucket);
          if (!admission.admitted) {
            if (preview) throw new TelegramReplyInterrupted("preview");
            const delayMs = Math.max(0, admission.retryAt - this.now());
            try {
              if (this.options.waitForReplyDelay) {
                await this.options.waitForReplyDelay(delayMs, signal);
              } else {
                await wait(delayMs, undefined, { signal });
              }
            } catch (error) {
              if (!signal.aborted) throw error;
            }
            continue;
          }
          delivery.attempted = true;
          try {
            const result = await operation();
            delivery.accepted = true;
            return result;
          } catch (error) {
            const info = this.recordReplyRateLimit(error, target, !delivery.accepted);
            if (!info) {
              if (!isDefiniteTelegramReplyRejection(error)) {
                delivery.ambiguity = editAnchor ? "edit" : "send";
                if (editAnchor) editAnchor.dirty = true;
              }
              throw error;
            }
            // A preview yields the next slot to newer content. Durable replies
            // can retry the rejected request once after partial success.
            if (preview && delivery.accepted) throw new TelegramReplyInterrupted("preview");
            if (!delivery.accepted || retried) throw new TelegramReplyRateLimited(info, error);
            retried = true;
          }
        }
      },
    };
    return delivery;
  }

  private replyRateLimitBucket(
    target: TelegramDeliveryTarget,
    minIntervalMs: MessagingRateLimitBucket["minIntervalMs"],
  ): MessagingRateLimitBucket {
    const { id, budget } = this.rateLimitScopeForTarget(target);
    return {
      id,
      intervalMs: budget.intervalMs,
      limit: budget.limit,
      minIntervalMs,
    };
  }

  private rateLimitScopeForTarget(
    target: TelegramDeliveryTarget,
  ): MessagingDeliveryScope & { budget: NonNullable<MessagingDeliveryScope["budget"]> } {
    const chatId = String(target.chatId);
    const policy = chatId.startsWith("-") ? "group" : "dm";
    const accountId = this.options.config.expectedBotAccountId ?? this.configuredBotId();
    return {
      platform: this.channel,
      id: accountId ? `telegram:bot:${accountId}:${policy}:${chatId}` : `telegram:${policy}:${chatId}`,
      kind: policy,
      label: policy === "group" ? `Telegram group ${compactIdentifier(chatId)}` : "Telegram DM",
      budget: {
        limit: policy === "group" ? TELEGRAM_GROUP_MAX_PER_WINDOW : 60,
        intervalMs: TELEGRAM_REPLY_WINDOW_MS,
        reserved: policy === "group" ? 5 : 0,
        minSpacingMs: TELEGRAM_MESSAGE_MIN_SPACING_MS,
        countStreamPartials: true,
      },
    };
  }

  private recordReplyRateLimit(
    error: unknown,
    target: TelegramDeliveryTarget,
    retryable: boolean,
  ): MessagingRateLimitInfo | undefined {
    const retryAfterMs = telegramRetryAfterMs(error);
    if (retryAfterMs === undefined) {
      return undefined;
    }
    const info: MessagingRateLimitInfo = {
      scope: this.rateLimitScopeForTarget(target),
      retryAfterMs,
      message: errorMessage(error),
      observedAt: this.now(),
      retryable,
    };
    this.replyRateLimits.recordRateLimit(
      info.scope.id, retryAfterMs + MESSAGING_RATE_LIMIT_SAFETY_BUFFER_MS,
    );
    this.emitRateLimit(info);
    return info;
  }

  private emitRateLimit(info: MessagingRateLimitInfo): void {
    notifyEachListener(this.rateLimitListeners, info);
  }

  private compactTypingTarget(target: TelegramDeliveryTarget): string {
    return target.messageThreadId
      ? `${target.chatId}/${target.messageThreadId}`
      : String(target.chatId);
  }

  private channelFromMessage(message: TelegramMessage): MessagingInboundEvent["channel"] {
    const { configuredConnectionId, expectedBotAccountId } = this.options.config;
    const connectionId = this.readVerifiedBotAccountId() === expectedBotAccountId
      ? configuredConnectionId : undefined;
    const scope = connectionId === undefined ? {} : { connectionId };
    // Private DMs don't carry a chat title — synthesize one from the
    // sender's first/last name so the chip renders as "DM: Alice"
    // instead of "DM: ?".
    const senderName =
      [message.from?.first_name, message.from?.last_name]
        .filter(Boolean)
        .join(" ") || undefined;
    const chatTitle = message.chat.title ?? senderName;

    const messageThreadId = this.messageThreadIdFromMessage(message);
    if (
      messageThreadId !== undefined &&
      messageThreadId !== TELEGRAM_GENERAL_TOPIC_THREAD_ID
    ) {
      // Topic-bound messages: title slot belongs to the topic itself.
      // Look up the cached topic name (populated from
      // `forum_topic_created` / `forum_topic_edited` service messages
      // — see `captureForumTopicNameIfPresent`). When the cache misses
      // (bot joined the chat after topic creation, no rename has
      // happened since), title stays undefined and the renderer falls
      // back to a literal "Topic" placeholder.
      const topicTitle = this.lookupTopicName(
        message.chat.id,
        messageThreadId,
      );
      return {
        channel: this.channel,
        ...scope,
        conversation: {
          id: String(messageThreadId),
          kind: "topic",
          parentId: String(message.chat.id),
          parentConversationId: String(message.chat.id),
          title: topicTitle,
          parentTitle: chatTitle,
        },
      };
    }

    return {
      channel: this.channel,
      ...scope,
      conversation: {
        id: String(message.chat.id),
        kind: message.chat.type === "private" ? "dm" : "channel",
        title: chatTitle,
      },
    };
  }

  private actorFromUser(user: TelegramMessage["from"]): MessagingInboundEvent["actor"] {
    return {
      platformUserId: String(user?.id ?? "unknown"),
      displayName: [user?.first_name, user?.last_name].filter(Boolean).join(" ") || undefined,
      isBot: user?.is_bot,
      phoneNumber: user?.phone_number,
      username: user?.username,
    };
  }

  private rejectedEventFromMessage(
    message: TelegramMessage,
    options: Pick<MessagingAuthorizationRejection, "kind" | "reason"> & {
      receipt: MessagingInboundReceipt;
    },
  ): MessagingAuthorizationRejection {
    return {
      id: `telegram:message:${message.message_id}:rejected`,
      kind: options.kind,
      actor: this.actorFromUser(message.from),
      channel: this.channelFromMessage(message),
      ...options.receipt,
      reason: options.reason,
      routingState: this.routingStateFromMessage(message),
    };
  }

  private rejectedEventFromCallback(
    callbackQuery: TelegramCallbackQuery,
    options: Pick<MessagingAuthorizationRejection, "reason"> & {
      receipt: MessagingInboundReceipt;
    },
  ): MessagingAuthorizationRejection {
    const message = callbackQuery.message;
    return {
      id: `telegram:callback:${callbackQuery.id}:rejected`,
      kind: "callback",
      actor: this.actorFromUser(callbackQuery.from),
      channel: message
        ? this.channelFromMessage(message)
        : {
            channel: this.channel,
            conversation: {
              id: String(callbackQuery.from.id),
              kind: "dm",
            },
          },
      ...options.receipt,
      reason: options.reason,
      ...(message ? { routingState: this.routingStateFromMessage(message) } : {}),
    };
  }

  private emitInboundRejected(event: MessagingRejectedInboundEvent): void {
    // Log only the event kind and reason, never the actor or conversation ids.
    void notifyEachListenerAsync(this.inboundRejectedListeners, event, (error) => {
      this.options.logger?.warn?.("telegram inbound-rejected listener failed", {
        error: errorMessage(error),
        kind: event.kind,
        reason: event.reason,
      });
    });
  }

  private isOwnBotUser(user: TelegramMessage["from"]): boolean {
    const botId = this.configuredBotId();
    return Boolean(botId && user?.is_bot && String(user.id) === botId);
  }

  private configuredBotId(): string | undefined {
    const id = this.options.config.botToken.split(":", 1)[0];
    return /^\d+$/.test(id) ? id : undefined;
  }

  private routingStateFromMessage(message: TelegramMessage): MessagingAdapterState {
    const messageThreadId = this.messageThreadIdFromMessage(message);
    return {
      opaque: {
        chatId: message.chat.id,
        messageThreadId: messageThreadId ?? null,
      },
    };
  }

  private messageThreadIdFromMessage(message: TelegramMessage): number | undefined {
    return message.message_thread_id ??
      (message.chat.type === "supergroup" && message.chat.is_forum === true
        ? TELEGRAM_GENERAL_TOPIC_THREAD_ID
        : undefined);
  }

  private hasMissingTopicId(updateId: number, message: TelegramMessage, actorId: number): boolean {
    // Telegram marks named topics with is_topic_message. General can omit both fields.
    if (message.is_topic_message !== true || message.message_thread_id !== undefined) {
      return false;
    }
    if (this.isAuthorizedActor(String(actorId)) && this.isAuthorizedTelegramConversation(message.chat)) {
      this.options.logger?.warn?.("telegram inbound ignored: topic ID is missing", {
        updateId,
        messageId: message.message_id,
      });
    }
    return true;
  }

  /**
   * Cache the forum topic name when a `forum_topic_created` or
   * `forum_topic_edited` service message arrives. Both messages carry
   * the topic id in `message_thread_id` and the new name on the
   * service-message payload. `forum_topic_edited.name` is optional
   * because rename messages can also change just the icon — we skip
   * those (no name → nothing to cache).
   */
  private captureForumTopicNameIfPresent(message: TelegramMessage): void {
    if (!message.message_thread_id) return;
    const name =
      message.forum_topic_created?.name ??
      message.forum_topic_edited?.name;
    if (!name) return;
    const key = this.topicCacheKey(message.chat.id, message.message_thread_id);
    // LRU: re-insert on update so the cache picks the genuinely-coldest
    // entry on eviction, not the one we just refreshed.
    this.topicNameCache.delete(key);
    this.topicNameCache.set(key, name);
    while (this.topicNameCache.size > TelegramAdapter.TOPIC_NAME_CACHE_CAP) {
      const oldest = this.topicNameCache.keys().next();
      if (oldest.done) break;
      this.topicNameCache.delete(oldest.value);
    }
  }

  private lookupTopicName(
    chatId: number | string,
    messageThreadId: number,
  ): string | undefined {
    const key = this.topicCacheKey(chatId, messageThreadId);
    const cached = this.topicNameCache.get(key);
    if (cached !== undefined) {
      // LRU touch — re-insert at the back so frequently-active topics
      // aren't evicted ahead of cold ones.
      this.topicNameCache.delete(key);
      this.topicNameCache.set(key, cached);
    }
    return cached;
  }

  /**
   * Cache key is platform-agnostic stringification of chat id +
   * topic id. The Telegram adapter sometimes hands us numeric chat
   * ids (gateway path) and sometimes string ids (HTTP target path);
   * both stringify to the same key.
   */
  private topicCacheKey(
    chatId: number | string,
    messageThreadId: number,
  ): string {
    return `${chatId}:${messageThreadId}`;
  }

  private registerBotHandlers(): void {
    if (!this.bot.on) {
      return;
    }
    this.bot.on("message", async (context) => {
      const update = context as {
        message?: TelegramMessage;
        update?: { update_id?: number };
      };
      if (update.message) {
        await this.handleUpdate({
          update_id: update.update?.update_id ?? this.now(),
          message: update.message,
        });
      }
    });
    this.bot.on("callback_query:data", async (context) => {
      const update = context as {
        callbackQuery?: TelegramCallbackQuery;
        update?: { update_id?: number };
      };
      if (update.callbackQuery) {
        await this.handleUpdate({
          update_id: update.update?.update_id ?? this.now(),
          callback_query: update.callbackQuery,
        });
      }
    });
  }

  private registerBotErrorHandler(): void {
    this.bot.catch?.((error) => {
      this.options.logger?.warn?.("telegram bot middleware failed", {
        error: errorMessage(error),
      });
    });
  }

  private get bot(): TelegramBotLike {
    if (this.options.bot) {
      return this.options.bot;
    }
    if (this.options.api) {
      return {
        api: this.options.api,
      };
    }
    this.defaultBot ??= adaptGrammyBot(
      new Bot(this.options.config.botToken) as unknown as TelegramGrammyBotLike,
    );
    return this.defaultBot;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private get fetch(): FetchLike {
    return this.options.fetch ?? fetch;
  }

}

function telegramMessageSentAt(message: TelegramMessage): number | undefined {
  return typeof message.date === "number" && Number.isFinite(message.date)
    ? message.date * 1000
    : undefined;
}

export function createTelegramAdapter(
  config: TelegramMessagingConfig,
  store?: MessagingCallbackHandleStore,
  logger?: TelegramProviderLogger,
): TelegramAdapter {
  return new TelegramAdapter({
    config,
    logger,
    store,
  });
}

function uploadableFileParts(intent: MessagingSurfaceIntent): MessagingFilePart[] {
  if (intent.kind !== "message") {
    return [];
  }

  return intent.parts.filter(
    (part): part is MessagingFilePart =>
      part.type === "file" && (part.data !== undefined || Boolean(part.url)),
  );
}

function telegramImagePayload(part: MessagingImagePart): { filename?: string; source: string | Uint8Array } | undefined {
  const inline = messagingInlineImageBytes(part);
  if (inline) return { filename: part.name ?? `image.${inline.extension}`, source: inline.data };
  if (!part.url) return undefined;
  const dataImage = parseDataImageUrl(part.url);
  return dataImage ? { ...dataImage, filename: part.name ?? dataImage.filename } : { source: part.url, filename: part.name };
}

function richMediaParts(intent: MessagingSurfaceIntent): TelegramRichMessageMediaPart[] {
  if (intent.kind !== "message") return [];
  return intent.parts.flatMap((part, partIndex): TelegramRichMessageMediaPart[] => {
    const id = `part_${partIndex}`;
    if (part.type === "image") {
      const payload = telegramImagePayload(part);
      return payload ? [{ partIndex, id, media: { type: "photo", media: payload.source, filename: payload.filename } }] : [];
    }
    if (part.type === "file" && (part.data !== undefined || part.url)) {
      return [{ partIndex, id, media: { type: "document", media: part.data ?? part.url!, filename: part.name } }];
    }
    return [];
  });
}

function grammyRichMessage(message: TelegramInputRichMessage): TelegramGrammyInputRichMessage {
  const { media, ...text } = message;
  return {
    ...text,
    ...(media ? { media: media.map(({ id, media }) => ({
      id,
      media: { type: media.type, media: typeof media.media === "string" ? media.media : new InputFile(media.media, media.filename) },
    })) } : {}),
  };
}

function unsupportedManagedTopicOperations(reason: string) {
  return ([
    "create_child",
    "close",
    "reopen",
    "delete",
  ] as const).map((operation) => ({
    operation,
    reason,
    supported: false,
  }));
}

function textForTelegramIntentWithoutFiles(intent: MessagingSurfaceIntent): string {
  if (intent.kind !== "message") {
    return textForTelegramIntent(intent);
  }

  return textForTelegramIntent({
    ...intent,
    parts: intent.parts.flatMap<MessagingContentPart>((part) => part.type !== "file" ? [part]
      : part.description ? [{ type: "text", text: `${part.name}: ${part.description}`, markdown: "plain" }] : []),
  });
}

function parseDataImageUrl(
  url: string,
): { filename: string; source: Uint8Array } | undefined {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i.exec(url);
  if (!match) {
    return undefined;
  }

  const mimeType = match[1]?.toLowerCase();
  const extension =
    mimeType === "image/jpeg"
      ? "jpg"
      : mimeType === "image/png"
        ? "png"
        : mimeType === "image/gif"
          ? "gif"
          : "img";
  return {
    filename: `assistant-image.${extension}`,
    source: new Uint8Array(Buffer.from(match[2] ?? "", "base64")),
  };
}

export function adaptGrammyBot(bot: TelegramGrammyBotLike): TelegramBotLike {
  return {
    api: {
      answerCallbackQuery: async (params) =>
        await bot.api.answerCallbackQuery(params.callback_query_id, {
          text: params.text,
        }),
      closeForumTopic: async (request) =>
        await bot.api.closeForumTopic(
          request.chat_id,
          request.message_thread_id,
        ),
      createForumTopic: async (request) =>
        await bot.api.createForumTopic(request.chat_id, request.name),
      deleteWebhook: async (params, signal) => await bot.api.deleteWebhook(params, signal),
      deleteForumTopic: async (request) =>
        await bot.api.deleteForumTopic(
          request.chat_id,
          request.message_thread_id,
        ),
      deleteMessage: bot.api.deleteMessage
        ? async (request) => await bot.api.deleteMessage!(request.chat_id, request.message_id)
        : undefined,
      editForumTopic: async (request) =>
        await bot.api.editForumTopic(
          request.chat_id,
          request.message_thread_id,
          {
            name: request.name,
          },
        ),
      getChatMember: async (chatId, userId) =>
        await bot.api.getChatMember(chatId, userId),
      editMessageText: async (request) => {
        const { chat_id, message_id, text, rich_message, ...other } = request;
        return coerceTelegramSentMessage(
          await bot.api.editMessageText(chat_id, message_id, rich_message ? grammyRichMessage(rich_message) : text, other),
          request,
        );
      },
      getMe: async (signal) => await bot.api.getMe(signal),
      reopenForumTopic: async (request) =>
        await bot.api.reopenForumTopic(
          request.chat_id,
          request.message_thread_id,
        ),
      getWebhookInfo: async (signal) => await bot.api.getWebhookInfo(signal),
      getFile: async (fileId, signal) => await bot.api.getFile(fileId, signal),
      pinChatMessage: async (request) => {
        const { chat_id, message_id, ...other } = request;
        return await bot.api.pinChatMessage(chat_id, message_id, other);
      },
      sendChatAction: async (request) => {
        const { chat_id, action, ...other } = request;
        return await bot.api.sendChatAction(chat_id, action, other);
      },
      sendMessage: async (request) => {
        const { chat_id, text, ...other } = request;
        return await bot.api.sendMessage(chat_id, text, other);
      },
      sendRichMessage: bot.api.sendRichMessage
        ? async (request) => {
            const { chat_id, rich_message, ...other } = request;
            return await bot.api.sendRichMessage!(chat_id, grammyRichMessage(rich_message), other);
          }
        : undefined,
      sendDocument: async (request) => {
        const { chat_id, document, filename, ...other } = request;
        const upload =
          typeof document === "string"
            ? document
            : new InputFile(Buffer.from(document), filename);
        return await bot.api.sendDocument(chat_id, upload, other);
      },
      sendPhoto: async (request) => {
        const { chat_id, filename, photo, ...other } = request;
        const upload =
          typeof photo === "string" ? photo : new InputFile(Buffer.from(photo), filename);
        return await bot.api.sendPhoto(chat_id, upload, other);
      },
      setMyCommands: async (params, signal) =>
        await bot.api.setMyCommands(params.commands, undefined, signal),
      unpinChatMessage: async (request) => {
        const { chat_id, message_id, ...other } = request;
        return await bot.api.unpinChatMessage(chat_id, message_id, other);
      },
    },
    catch: bot.catch?.bind(bot),
    handleUpdate: bot.handleUpdate?.bind(bot),
    on: bot.on?.bind(bot),
    start: bot.start?.bind(bot),
    stop: bot.stop?.bind(bot),
  };
}

function coerceTelegramSentMessage(
  result: TelegramSentMessage | boolean,
  request: TelegramEditMessageTextRequest,
): TelegramSentMessage {
  if (result && typeof result === "object") {
    return result;
  }
  return {
    chat: {
      id: Number(request.chat_id),
      type: "private",
    },
    message_id: request.message_id,
  };
}

function telegramMessageUrl(
  message: TelegramMessage,
  botUsername: string | undefined,
): string | undefined {
  if (message.chat.type === "private") {
    return botUsername
      ? `https://t.me/${encodeURIComponent(botUsername.replace(/^@/, ""))}`
      : undefined;
  }

  const username = message.chat.username;
  if (username) {
    const base = `https://t.me/${encodeURIComponent(username.replace(/^@/, ""))}`;
    return telegramMessageUrlWithBase(base, message);
  }

  if (
    message.chat.type !== "supergroup"
    && message.chat.type !== "channel"
  ) {
    return undefined;
  }
  const chatId = String(message.chat.id);
  if (!chatId.startsWith("-100") || chatId.length <= 4) {
    return undefined;
  }
  return telegramMessageUrlWithBase(
    `https://t.me/c/${chatId.slice(4)}`,
    message,
  );
}

function telegramMessageUrlWithBase(
  base: string,
  message: TelegramMessage,
): string {
  const url = new URL(`${base}/${message.message_id}`);
  if (message.message_thread_id) {
    url.searchParams.set("thread", String(message.message_thread_id));
  }
  return url.toString();
}

function parseTelegramIdentifier(value: string): number | string {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && String(numeric) === value ? numeric : value;
}

function browseSessionIdForIntent(intent: MessagingSurfaceIntent): string | undefined {
  return intent.kind === "thread_picker" ||
    intent.kind === "project_picker" ||
    intent.kind === "single_select" ||
    intent.kind === "confirmation"
    ? intent.browseSessionId
    : undefined;
}

function callbackAllowedActorIds(intent: MessagingSurfaceIntent): string[] {
  return intent.allowedActorIds && intent.allowedActorIds.length > 0
    ? intent.allowedActorIds
    : [intent.audit?.actor.platformUserId ?? "unknown"];
}

function telegramContactsFromIds(
  ids: readonly string[],
  previous:
    | readonly {
        id: string;
        displayName: string;
        responseMode?: MessagingResponseMode;
      }[]
    | undefined,
): { id: string; displayName: string; responseMode?: MessagingResponseMode }[] {
  const previousById = new Map((previous ?? []).map((contact) => [contact.id, contact]));
  return ids.map((id) => previousById.get(id) ?? { id, displayName: "" });
}

function callbackBindingId(intent: MessagingSurfaceIntent): string | undefined {
  return intent.audit?.bindingId ?? intent.bindingId;
}

function telegramCallbackRecordId(
  handle: string,
  intent: MessagingSurfaceIntent,
): string {
  const conversation = intent.audit?.channel.conversation;
  const deliveryScope = createHash("sha256")
    .update(
      JSON.stringify([
        intent.audit?.channel.channel ?? "telegram",
        conversation?.id ?? null,
        conversation?.parentId ?? null,
        intent.audit?.bindingId ?? intent.bindingId ?? null,
        ...(intent.audit?.channel.connectionId === undefined ? [] : [intent.audit?.channel.connectionId]),
      ]),
    )
    .digest("base64url")
    .slice(0, 18);
  return `telegram-callback:${handle}:${deliveryScope}`;
}

/**
 * If `text` starts with `@<botUsername>` (case-insensitive, optional
 * leading whitespace), return the rest of the message with that
 * prefix stripped and trimmed. Otherwise return `undefined`.
 *
 * Used to detect `@PwrAgent <verb>` text-mention commands so the
 * adapter can dispatch them through the same command pathway as
 * slash commands. Telegram usernames are case-insensitive (server
 * normalizes), so we lower-case both sides before comparing.
 *
 * Returns `undefined` when:
 *   - `botUsername` is unset (adapter hasn't `start()`'d yet, or
 *     `getMe()` failed at startup)
 *   - the message doesn't begin with the mention
 *   - a longer username token follows `@<botUsername>` (so
 *     `@pwragent2` doesn't match `@pwragent`)
 *
 * Returns an empty string when the mention is the entire message.
 * Callers treat that as the default help command.
 */
export function stripTelegramBotMention(
  text: string,
  botUsername: string | undefined,
): string | undefined {
  if (!botUsername) {
    return undefined;
  }
  const trimmedStart = text.replace(/^\s+/, "");
  const mention = `@${botUsername}`;
  if (trimmedStart.length < mention.length) {
    return undefined;
  }
  if (trimmedStart.slice(0, mention.length).toLowerCase() !== mention.toLowerCase()) {
    return undefined;
  }
  // Word-boundary check: anything after the mention prefix must be
  // whitespace or end-of-string. Telegram usernames are
  // [A-Za-z0-9_]{5,32}, so `@pwragent2` continuing with `2` would
  // be a different bot — not us.
  const after = trimmedStart.charAt(mention.length);
  if (after !== "" && !/\s/.test(after)) {
    return undefined;
  }
  const remainder = trimmedStart.slice(mention.length).trim();
  return remainder;
}

function sanitizeTelegramTopicName(title: string): string {
  const normalized = title.replace(/\s+/g, " ").trim();
  return Array.from(normalized || "PwrAgent thread").slice(0, 128).join("");
}

function telegramGroupStreamMinIntervalMs(deliveriesInWindow: number): number {
  if (deliveriesInWindow < TELEGRAM_STREAM_GROUP_FAST_COUNT) {
    return TELEGRAM_STREAM_GROUP_FAST_INTERVAL_MS;
  }
  if (deliveriesInWindow < TELEGRAM_STREAM_GROUP_MEDIUM_COUNT) {
    return TELEGRAM_STREAM_GROUP_MEDIUM_INTERVAL_MS;
  }
  return TELEGRAM_STREAM_GROUP_SLOW_INTERVAL_MS;
}

function errorMessage(error: unknown): string {
  return scrubBotToken(error instanceof Error ? error.message : String(error));
}

function telegramDeliveryFailure(error: unknown): Pick<MessagingDeliveryResult, "errorMessage" | "failureReason"> {
  if (telegramErrorIncludes(error, "topic_closed")) {
    return { errorMessage: "The target Telegram topic is closed." };
  }
  if (telegramErrorIncludes(error, "message thread not found") || telegramErrorIncludes(error, "topic_deleted")) {
    return {
      errorMessage: "Telegram could not find the target topic.",
      failureReason: "target_not_found",
    };
  }
  return { errorMessage: errorMessage(error) };
}

function isTelegramMessageNotModifiedError(error: unknown): boolean {
  return telegramErrorIncludes(error, "message is not modified");
}

function isTelegramRichMessageRejected(error: unknown): boolean {
  const code = telegramErrorCode(error);
  return code === 400 || code === 404 || code === 501;
}

function isDefiniteTelegramReplyRejection(error: unknown): boolean {
  const code = telegramErrorCode(error);
  return (code !== undefined && code >= 400 && code < 500)
    || isTelegramRichMessageRejected(error)
    || telegramErrorIncludes(error, "message is not editable");
}

function telegramErrorCode(error: unknown): number | undefined {
  return readNumberProperty(error, "error_code")
    ?? readNumberProperty(readErrorProperty(error), "error_code");
}

function telegramErrorIncludes(error: unknown, description: string): boolean {
  const text = [
    errorMessage(error),
    diagnosticErrorMessage(readErrorProperty(error)),
    readStringProperty(error, "description"),
    readStringProperty(readErrorProperty(error), "description"),
  ]
    .filter((message): message is string => Boolean(message))
    .join("\n")
    .toLowerCase();
  return text.includes(description);
}

function telegramRetryAfterMs(error: unknown): number | undefined {
  const code = telegramErrorCode(error);
  if (code !== undefined && code !== 429) return undefined;
  const seconds =
    telegramRetryAfterSeconds(error) ??
    telegramRetryAfterSeconds(readErrorProperty(error));
  if (seconds !== undefined && Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.ceil(seconds * 1_000), MESSAGING_RETRY_AFTER_MAX_MS);
  }
  return code === 429 ? TELEGRAM_RETRY_AFTER_FALLBACK_MS : undefined;
}

function telegramRetryAfterSeconds(value: unknown): number | undefined {
  return (
    readNumberProperty(value, "retry_after") ??
    readNumberProperty(readObjectProperty(value, "parameters"), "retry_after") ??
    readNumberProperty(
      readObjectProperty(readObjectProperty(value, "payload"), "parameters"),
      "retry_after",
    ) ??
    readNumberProperty(
      readObjectProperty(readObjectProperty(value, "response"), "parameters"),
      "retry_after",
    )
  );
}

function compactIdentifier(value: string): string {
  if (value.length <= 12) {
    return value;
  }
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function telegramBotTokenDiagnostics(token: string): Record<string, unknown> {
  const trimmed = token.trim();
  const [botId = "", secret = ""] = trimmed.split(":", 2);
  return {
    length: token.length,
    trimmedLength: trimmed.length,
    hasColon: trimmed.includes(":"),
    hasSurroundingWhitespace: token !== trimmed,
    hasAnyWhitespace: /\s/.test(token),
    botIdLength: botId.length,
    botIdIsNumeric: /^\d+$/.test(botId),
    secretLength: secret.length,
    secretPresent: secret.length > 0,
    matchesExpectedShape: /^\d+:[^\s:]+$/.test(trimmed),
  };
}

function isRetryableStartupError(error: unknown): boolean {
  if (error instanceof GrammyError) return error.error_code >= 500 && error.error_code < 600;
  if (!(error instanceof HttpError)) return false;
  const status = readNumberProperty(error.error, "status");
  return status === undefined || (status >= 500 && status < 600);
}

/** A rate limit is not worth an immediate retry, but it does pass. */
function isTransientStartupError(error: unknown): boolean {
  return isRetryableStartupError(error) || telegramErrorCode(error) === 429;
}

function telegramHttpErrorDiagnostics(error: unknown) {
  const inner = readErrorProperty(error);
  const status = readNumberProperty(inner, "status") ?? readNumberProperty(error, "status");
  const statusText =
    readStringProperty(inner, "statusText") ?? readStringProperty(error, "statusText");
  const code = readStringProperty(inner, "code") ?? readStringProperty(error, "code");
  const innerMessage = diagnosticErrorMessage(inner);
  return {
    ...(status !== undefined ? { status } : {}),
    ...(statusText !== undefined ? { statusText: scrubBotToken(statusText) } : {}),
    ...(code !== undefined ? { code: scrubBotToken(code) } : {}),
    ...(innerMessage !== undefined ? { cause: scrubBotToken(innerMessage) } : {}),
  };
}

function readErrorProperty(error: unknown): unknown {
  if (!error || typeof error !== "object" || !("error" in error)) {
    return undefined;
  }
  return (error as { error?: unknown }).error;
}

function readObjectProperty(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object" || !(key in value)) {
    return undefined;
  }
  const property = (value as Record<string, unknown>)[key];
  return property && typeof property === "object" ? property : undefined;
}

function diagnosticErrorMessage(error: unknown): string | undefined {
  if (error instanceof Error) {
    return error.message;
  }
  return typeof error === "string" ? error : undefined;
}

function readNumberProperty(value: unknown, key: string): number | undefined {
  if (!value || typeof value !== "object" || !(key in value)) {
    return undefined;
  }
  const property = (value as Record<string, unknown>)[key];
  return typeof property === "number" ? property : undefined;
}

function readStringProperty(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object" || !(key in value)) {
    return undefined;
  }
  const property = (value as Record<string, unknown>)[key];
  return typeof property === "string" ? property : undefined;
}

function compactPreview(text: string, limit = 96): string {
  const compact = text.replace(/\s+/g, " ").trim();
  const preview = compact.length > limit ? `${compact.slice(0, limit - 3)}...` : compact;
  return preview.replace(/["\\]/g, "\\$&");
}

function telegramServiceMessageReason(message: TelegramMessage): string | undefined {
  if (message.pinned_message) {
    return "pin";
  }
  if (message.forum_topic_created) {
    return "forum_topic_created";
  }
  if (message.forum_topic_edited) {
    return "forum_topic_edited";
  }
  if (message.forum_topic_closed) {
    return "forum_topic_closed";
  }
  if (message.forum_topic_reopened) {
    return "forum_topic_reopened";
  }
  if (message.general_forum_topic_hidden) {
    return "general_forum_topic_hidden";
  }
  if (message.general_forum_topic_unhidden) {
    return "general_forum_topic_unhidden";
  }
  return undefined;
}
