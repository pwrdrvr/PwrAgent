import type { ReviewAfterAction, ReviewRunMode } from "@pwragent/shared/contracts/agent";
import type { BackendCapabilities } from "@pwragent/shared/contracts/backend";
import type {
  AppServerBackendKind,
  AppServerReviewTarget,
  CodexEnvironmentExecutionTarget,
  AppServerThreadImagePart,
  AppServerThreadMessagePart,
  AppServerThreadSummary,
  ThreadIdentifier,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { BackendAcpSessionRuntimeState } from "@pwragent/shared/contracts/backend";
import type {
  LaunchpadWorkMode,
  NavigationDirectorySummary,
  NavigationDirectoryRow,
  NavigationRow,
  NavigationSnapshot,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { ModelSettingsRecent } from "@pwragent/shared/contracts/agent";
import type { ModelAccessPrograms } from "@pwragent/shared/codex-daybreak";
import type { ModelMenuEntry } from "@pwragent/shared/model-menu";
import type { PendingRequestApprovalContext } from "@pwragent/shared/pending-request-response";
import type { FederatedThreadRef, FederationTarget } from "@pwragent/shared/contracts/federation";
import type {
  MessagingBindingTargetKind,
  MessagingDeliveryScope,
  MessagingToolUpdateMode,
} from "@pwragent/shared/contracts/messaging";
export {
  measureMessageText,
  splitTextForDelivery,
  type MessageTextMeasure,
} from "./text-splitting";
export { readAttachmentResponse } from "./attachment-download";
export {
  MessagingConnectionError,
  isTransientMessagingConnectionError,
  messagingConnectionRetryAfterMs,
} from "./connection-errors";
export { evictStaleStreamAnchors } from "./stream-anchors";
export {
  MessagingRateLimitGate,
  type MessagingRateLimitAdmission,
  type MessagingRateLimitBlock,
  type MessagingRateLimitBucket,
  type MessagingRateLimitCarryover,
} from "./rate-limit-gate";
export { notifyEachListener, notifyEachListenerAsync } from "./listeners";
export {
  MESSAGING_RATE_LIMIT_SAFETY_BUFFER_MS,
  MESSAGING_RETRY_AFTER_MAX_MS,
  parseRetryAfterMs,
  retryAfterMsFromHttpHeaders,
  type MessagingHttpHeaderReader,
} from "./retry-after";
export {
  MESSAGING_COMMAND_CATALOG,
  MESSAGING_HELP_ACTION_COMMANDS,
  matchMessagingCommandVerb,
  type MessagingCommandCatalogEntry,
  type MessagingCommandSpec,
  type MessagingCommandVerb,
} from "./command-catalog";
// Re-export shared messaging primitives so consumers can pick either
// import path without seeing two parallel declarations.
export {
  MESSAGING_CONTACT_LABEL_MAX_LENGTH,
  sanitizeMessagingContactHandle,
  sanitizeMessagingContactLabel,
} from "@pwragent/shared/messaging-contact-labels";
export {
  MESSAGING_TOOL_UPDATE_MODES,
  type MessagingDegradationReason,
  type MessagingDeliveryScope,
  type MessagingDeliveryScopeBudget,
  type MessagingDeliveryScopeKind,
  type MessagingBindingTargetKind,
  type MessagingMissingPermissionDegradationReason,
  type MessagingPlatformHealth,
  type MessagingPlatformStatus,
  type MessagingPlatformStatusEvent,
  type MessagingRateLimitedDegradationReason,
  type MessagingReconnectingDegradationReason,
  type MessagingToolUpdateMode,
  type MessagingWarningDegradationReason,
} from "@pwragent/shared/contracts/messaging";
export {
  validateDiscordSnowflake,
  validateMattermostId,
  validateTelegramChatId,
  validateTelegramPositiveId,
  validateTelegramSupergroupId,
  type IdentifierValidationReason,
  type IdentifierValidationResult,
} from "@pwragent/shared/messaging-id-validation";

export const MESSAGING_SURFACE_INTENT_KINDS = [
  "activity",
  "message",
  "stream_update",
  "working_card",
  "status",
  "progress",
  "thread_picker",
  "project_picker",
  "single_select",
  "multi_select",
  "questionnaire",
  "review",
  "approval",
  "confirmation",
  "error",
  "dismiss",
] as const;

export const MESSAGING_INBOUND_EVENT_KINDS = [
  "text",
  "command",
  "callback",
  "media",
  "lifecycle",
] as const;

export const MESSAGING_PAIRING_COMMAND = "pair";
export const MESSAGING_PAIRING_COMMAND_ALIASES = [
  MESSAGING_PAIRING_COMMAND,
  "pwragent_pair",
] as const;
export const MESSAGING_PAIRING_TOKEN_PATTERN =
  /^[1-9A-HJ-NP-Za-km-z]{32}$/;
export const MESSAGING_PAIRING_SCAN_MAX_CHARS = 512;

export const MESSAGING_DELIVERY_OUTCOMES = [
  "presented",
  "updated",
  "presented_new",
  "signaled",
  "pinned",
  "unpinned",
  "dismissed",
  "discarded",
  "unsupported",
  "failed",
] as const;

export type MessagingSurfaceIntentKind =
  (typeof MESSAGING_SURFACE_INTENT_KINDS)[number];
export type MessagingInboundEventKind =
  (typeof MESSAGING_INBOUND_EVENT_KINDS)[number];
export type MessagingDeliveryOutcome =
  (typeof MESSAGING_DELIVERY_OUTCOMES)[number];
export type MessagingStreamingResponseMode = "inherit" | "enabled" | "disabled";

export function extractMessagingPairingToken(text: string): string | undefined {
  let previousToken: string | undefined;
  for (const token of pairingScanTokens(text)) {
    if (previousToken && isMessagingPairingCommand(previousToken)) {
      if (MESSAGING_PAIRING_TOKEN_PATTERN.test(token)) {
        return token;
      }
    }
    previousToken = token;
  }
  return undefined;
}

/**
 * Looser variant of `extractMessagingPairingToken` — returns true
 * when the text *looks like* a pairing attempt regardless of
 * whether the token itself parses as a valid 32-char base58 string.
 *
 * Provider adapters use this to decide whether to bypass the
 * "unauthorized conversation" drop: if the operator typed `pair
 * <something>` in a fresh group they're trying to authorize, we
 * want the runtime to see the message and reply with a useful
 * error ("That PwrAgent pairing token is invalid or expired.")
 * rather than silently dropping the message at the adapter layer.
 * The runtime's `handlePairingInbound` performs the strict token
 * validation downstream — adapters only need the heuristic to
 * route the candidate through.
 *
 * Matches when the first two whitespace-separated tokens are
 * `(/|@bot)?pair` + ANYTHING. Bot-mention prefixes are skipped, so
 * `@pwragent_bot pair garbage` also routes through.
 */
export function looksLikePairingAttempt(text: string): boolean {
  let previousToken: string | undefined;
  let skippedMention = false;
  for (const token of pairingScanTokens(text)) {
    if (!skippedMention && token.startsWith("@")) {
      // Bot mention — skip without recording as previousToken so
      // the `pair` keyword right after the @bot still triggers.
      skippedMention = true;
      continue;
    }
    if (previousToken && isMessagingPairingCommand(previousToken)) {
      // Any non-empty follow-up is enough — the runtime will
      // reject invalid tokens with a useful error message.
      return token.length > 0;
    }
    previousToken = token;
  }
  return false;
}

function* pairingScanTokens(text: string): Generator<string> {
  const scanLength = Math.min(text.length, MESSAGING_PAIRING_SCAN_MAX_CHARS);
  let tokenStart: number | undefined;
  for (let index = 0; index < scanLength; index += 1) {
    const char = text.charCodeAt(index);
    if (isAsciiWhitespace(char)) {
      if (tokenStart !== undefined) {
        yield text.slice(tokenStart, index);
        tokenStart = undefined;
      }
      continue;
    }
    tokenStart ??= index;
  }
  if (tokenStart !== undefined) {
    const token = text.slice(tokenStart, scanLength);
    if (scanLength === text.length || text.charCodeAt(scanLength) <= 0x20) {
      yield token;
    }
  }
}

export function isMessagingPairingCommand(command: string | undefined): boolean {
  if (!command) return false;
  const normalized = command.replace(/^\//, "").toLowerCase();
  return MESSAGING_PAIRING_COMMAND_ALIASES.some((alias) => alias === normalized);
}

function isAsciiWhitespace(charCode: number): boolean {
  // Includes the common ASCII whitespace plus Unicode whitespace
  // characters that mobile keyboards and copy-paste pipelines often
  // substitute for a plain space:
  //   U+00A0 NO-BREAK SPACE         — Telegram iOS sometimes pastes
  //                                   this between words.
  //   U+2007 FIGURE SPACE / U+2008  — narrow / punctuation space.
  //   U+2009 THIN SPACE
  //   U+200A HAIR SPACE
  //   U+202F NARROW NO-BREAK SPACE  — common in French autocorrect.
  //   U+205F MEDIUM MATHEMATICAL SP.
  //   U+3000 IDEOGRAPHIC SPACE      — CJK keyboards.
  // Without these, a `pair<NBSP><token>` paste tokenizes as one
  // long token and `extractMessagingPairingToken` fails to find
  // the command/token pair — silently dropping pairing attempts.
  if (charCode <= 0x20) {
    return charCode === 0x20
      || charCode === 0x09
      || charCode === 0x0a
      || charCode === 0x0b
      || charCode === 0x0c
      || charCode === 0x0d;
  }
  return charCode === 0x00a0
    || charCode === 0x2007
    || charCode === 0x2008
    || charCode === 0x2009
    || charCode === 0x200a
    || charCode === 0x202f
    || charCode === 0x205f
    || charCode === 0x3000;
}

export type MessagingRateLimitInfo = {
  retryAfterMs?: number;
  scope: MessagingDeliveryScope;
  /**
   * What the provider limit covers. `scope`, the default, cools off only
   * `scope`. `bucket` also cools off every scope that shares
   * `scope.bucketId`, for a limit on the whole bot or app rather than one
   * conversation. Without a `scope.bucketId`, `bucket` acts as `scope`.
   */
  appliesTo?: "scope" | "bucket";
  message?: string;
  observedAt?: number;
  /**
   * True only when replaying the same outbound intent cannot duplicate visible
   * platform side effects from the failed attempt.
   */
  retryable?: boolean;
};

/**
 * Describes where outbound 429 retry ownership lives for a provider client.
 * `sdk-managed` is diagnostic only; shipped adapters should externalize SDK
 * queues or use direct calls so the desktop budget can preserve priority slots.
 */
export type MessagingClientRateLimitStrategy =
  | "externalized"
  | "direct"
  | "sdk-managed";

export type MessagingReconnectInfo =
  | {
      state: "started";
      attemptCount?: number;
      lastFailureReason?: string;
      observedAt?: number;
    }
  | {
      state: "recovered";
      observedAt?: number;
    };

export type MessagingChannelKind =
  | "telegram"
  | "discord"
  | "slack"
  | "mattermost"
  | "feishu"
  | "googlechat"
  | "msteams"
  | "matrix"
  | "irc"
  | "imessage"
  | "signal"
  | "whatsapp"
  | "line"
  | "zalo"
  | "nextcloud-talk"
  | "synology-chat"
  | "twitch"
  | "nostr"
  | "qqbot"
  | "bluebubbles"
  | "tlon"
  | "voice-call"
  | "custom";

export type MessagingJsonPrimitive = string | number | boolean | null;
export type MessagingJsonValue =
  | MessagingJsonPrimitive
  | MessagingJsonValue[]
  | { [key: string]: MessagingJsonValue };

export type MessagingConversationKind = "dm" | "channel" | "thread" | "topic";

export type MessagingConversationRef = {
  id: string;
  kind: MessagingConversationKind;
  /**
   * True when this conversation is a 1:1 direct message or a child thread
   * inside one. Thread normalization must not discard the access and ambient
   * reply semantics inherited from its containing direct conversation.
   */
  isDirectMessage?: boolean;
  parentId?: string;
  /**
   * Normalized containing conversation used for scope inheritance. This is
   * separate from `parentId`, which remains part of some providers' persisted
   * conversation identity.
   */
  parentConversationId?: string;
  /**
   * The containing conversation's own `parentId` identity component. Some
   * providers include that value in persisted channel keys, so inheriting an
   * exact parent-conversation route must preserve it rather than infer it from
   * the child's differently-scoped `parentId`.
   */
  parentConversationParentId?: string;
  /**
   * Normalized workspace/server/team identifier. Providers populate this at
   * their boundary; workflow code must not recover it from opaque state.
   */
  workspaceId?: string;
  /**
   * Title of this conversation node (DM peer, channel, topic, thread).
   * Optional — adapters populate when the platform makes it cheap.
   */
  title?: string;
  /**
   * Title of the immediate parent conversation. Used by chip
   * breadcrumbs: Telegram topic → supergroup name; Discord channel →
   * guild name; Discord thread → parent channel name.
   */
  parentTitle?: string;
  /**
   * Two levels up. Today: Discord threads and categorized channels — the
   * guild name.
   */
  ancestorTitle?: string;
};

export type MessagingActorIdentity = {
  platformUserId: string;
  displayName?: string;
  phoneNumber?: string;
  username?: string;
  isBot?: boolean;
};

export type MessagingAdapterAuthorizationUpdate = {
  authorizedActorIds: readonly string[];
  /** Current metadata for authorized actors, when the host has it available. */
  authorizedActors?: readonly MessagingActorIdentity[];
  authorizedConversationIds?: readonly string[];
  conversationAuthorizationMode?: MessagingAuthorizationMode;
  conversationResponseModes?: readonly MessagingConversationResponseMode[];
  responseMode?: MessagingResponseMode;
  authorizedWorkspaceIds?: readonly string[];
  workspaceAuthorizationMode?: MessagingAuthorizationMode;
  dmAccessMode?: MessagingDmAccessMode;
  channelUserAccessMode?: MessagingChannelUserAccessMode;
  groupDmAccessMode?: MessagingGroupDmAccessMode;
};

export type MessagingResponseMode = "every_message" | "mention_only";
export type MessagingAuthorizationMode = "approved_only" | "allow_all";
/** Who may DM the bot directly (Slack). */
export type MessagingDmAccessMode =
  | "any_workspace_user"
  | "authorized_users"
  | "none";
/** Which senders in an authorized channel the bot responds to (Slack). */
export type MessagingChannelUserAccessMode =
  | "any_channel_user"
  | "authorized_users"
  | "none";
/** Whether the bot participates in Slack group DMs (mpim), and for whom. */
export type MessagingGroupDmAccessMode = "none" | "authorized_users";

/**
 * Locked-down default posture for Slack access modes. Single source of truth
 * shared by the adapter's fallbacks, the desktop settings resolvers, and the
 * env-only config loader so the four gates can never drift apart. A fresh
 * Slack config requires listed teams and channels, and only pre-authorized
 * users can DM or be responded to in channels.
 */
export const SLACK_TEAM_AUTHORIZATION_MODE_DEFAULT: MessagingAuthorizationMode =
  "approved_only";
export const SLACK_CHANNEL_AUTHORIZATION_MODE_DEFAULT: MessagingAuthorizationMode =
  "approved_only";
export const SLACK_DM_ACCESS_MODE_DEFAULT: MessagingDmAccessMode =
  "authorized_users";
export const SLACK_CHANNEL_USER_ACCESS_MODE_DEFAULT: MessagingChannelUserAccessMode =
  "authorized_users";
/** Group DMs are closed by default; the operator opts in explicitly. */
export const SLACK_GROUP_DM_ACCESS_MODE_DEFAULT: MessagingGroupDmAccessMode =
  "none";

export type MessagingConversationResponseMode = {
  conversationId: string;
  responseMode: MessagingResponseMode;
};

export type MessagingAdapterRenderingPreferencesUpdate = {
  liveWorkingCards?: boolean;
  streamingResponses?: boolean;
  toolUpdateDefaultMode?: MessagingToolUpdateMode;
};

export type MessagingManagedConversationOperation =
  | "create_child"
  | "close"
  | "reopen"
  | "delete";

export type MessagingManagedConversationOperationSupport = {
  operation: MessagingManagedConversationOperation;
  supported: boolean;
  missingPermission?: string;
  reason?: string;
};

export type MessagingManagedConversationRightsRequest = {
  actor?: MessagingActorIdentity;
  channel: MessagingChannelRef;
  routingState?: MessagingAdapterState;
  /**
   * Ephemeral platform surface that triggered the request. Unlike routing
   * state, hosts do not persist this reference on conversation bindings.
   */
  sourceSurface?: MessagingSurfaceRef;
};

export type MessagingManagedConversationRightsResult = {
  channel: MessagingChannelKind;
  conversation: MessagingConversationRef;
  errorMessage?: string;
  operations: MessagingManagedConversationOperationSupport[];
  outcome: "ok" | "unsupported" | "failed";
  updatedAt: number;
};

export type MessagingManagedConversationCreateRequest = {
  actor?: MessagingActorIdentity;
  parent: MessagingChannelRef;
  routingState?: MessagingAdapterState;
  /** Ephemeral source message used when the child must be created from it. */
  sourceSurface?: MessagingSurfaceRef;
  title: string;
};

export type MessagingManagedConversationCreateResult = {
  channel: MessagingChannelKind;
  conversation?: MessagingConversationRef;
  errorMessage?: string;
  outcome: "created" | "unsupported" | "failed";
  routingState?: MessagingAdapterState;
  updatedAt: number;
};

export type MessagingPrivateConversationResolveRequest = {
  actor: MessagingActorIdentity;
  /**
   * True when delivery must produce a conversation where this actor can reply.
   * Providers reject resolution when their inbound policy would deny that
   * continuation instead of promising an unusable reply route.
   */
  replyContinuationRequired?: boolean;
  source: MessagingChannelRef;
  routingState?: MessagingAdapterState;
};

export type MessagingPrivateConversationResolveResult = {
  channel: MessagingChannelKind;
  conversation?: MessagingConversationRef;
  errorMessage?: string;
  outcome: "resolved" | "unsupported" | "failed";
  routingState?: MessagingAdapterState;
  updatedAt: number;
};

export type MessagingManagedConversationActionRequest = {
  actor?: MessagingActorIdentity;
  channel: MessagingChannelRef;
  routingState?: MessagingAdapterState;
};

export type MessagingManagedConversationActionResult = {
  channel: MessagingChannelKind;
  conversation: MessagingConversationRef;
  errorMessage?: string;
  operation: Exclude<MessagingManagedConversationOperation, "create_child">;
  outcome: "updated" | "unsupported" | "failed";
  updatedAt: number;
};

export type MessagingChannelRef = {
  channel: MessagingChannelKind;
  /** Profile-local configured connection. Omitted on legacy singleton routes. */
  connectionId?: string;
  conversation: MessagingConversationRef;
};

/** Namespace a persisted routing key while preserving the legacy key verbatim. */
export function scopeMessagingRoutingKey(connectionId: string | undefined, key: string): string {
  return connectionId === undefined ? key : JSON.stringify([connectionId, key]);
}

export type MessagingAdapterState = {
  /**
   * Adapter-owned data needed to route, update, dismiss, or correlate a
   * channel surface. Core workflow code may persist and echo this value, but
   * must not parse it.
   */
  opaque: MessagingJsonValue;
};

export type MessagingSurfaceRef = {
  channel: MessagingChannelKind;
  id: string;
  state?: MessagingAdapterState;
};

export type MessagingInteractionRef = {
  channel: MessagingChannelKind;
  id: string;
  state?: MessagingAdapterState;
};

export type MessagingAuditContext = {
  actor: MessagingActorIdentity;
  bindingId?: string;
  channel: MessagingChannelRef;
  backend?: AppServerBackendKind;
  threadId?: ThreadIdentifier;
  action?: string;
  occurredAt: number;
};

export type MessagingMarkdownPolicy = "plain" | "light" | "markdown";

export type MessagingTextPart = {
  type: "text";
  text: string;
  markdown?: MessagingMarkdownPolicy;
};

export type MessagingImagePart = AppServerThreadImagePart & {
  source?: "assistant" | "user" | "system";
  /**
   * Preferred upload filename. Adapters that name their image uploads must use
   * this when present instead of a generated `assistant-image.png`-style name;
   * without it an operator-chosen name is lost on the way to the platform.
   */
  name?: string;
  /**
   * Raw image bytes, as an alternative to a base64 `data:` URL in `url`.
   *
   * Encoding a large image as a data URL costs several full copies of the file
   * in the main process: the base64 string is 4/3 the size, the producer holds
   * the source bytes, and the adapter decodes it straight back to bytes. A
   * 25 MB image measured at 5.66x its own size end to end. Producers with the
   * bytes already in hand should set these instead.
   *
   * A part carrying `data` sets `url` to the empty string, so any consumer
   * that has not been taught about this field skips it rather than treating a
   * placeholder as a remote image URL. Resolve both shapes through
   * `messagingInlineImageBytes`.
   */
  data?: Uint8Array;
  /** MIME type for `data`. Ignored when `data` is absent. */
  mimeType?: string;
};

const MESSAGING_IMAGE_EXTENSIONS = new Map<string, string>([
  ["image/gif", "gif"],
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
]);

export type MessagingInlineImageBytes = {
  data: Uint8Array;
  extension: string;
  mimeType: string;
};

/**
 * Read an image part's inline bytes when it carries them directly. Returns
 * undefined for a part that only has a `url`, so adapters keep their existing
 * `data:` URL parser as the fallback:
 *
 *     const image = messagingInlineImageBytes(part) ?? parseDataImageUrl(part.url);
 */
export function messagingInlineImageBytes(
  part: MessagingImagePart,
): MessagingInlineImageBytes | undefined {
  if (!part.data || part.data.byteLength === 0) {
    return undefined;
  }
  const mimeType = part.mimeType?.trim().toLowerCase() || "image/png";
  return {
    data: part.data,
    extension: MESSAGING_IMAGE_EXTENSIONS.get(mimeType)
      ?? messagingImageExtensionFromMimeType(mimeType),
    mimeType,
  };
}

/**
 * Derive a filename extension from an unrecognized image MIME type. The
 * subtype can carry parameters (`image/jpeg; charset=binary`) or a structuring
 * suffix (`image/svg+xml`), neither of which belongs in a filename.
 */
function messagingImageExtensionFromMimeType(mimeType: string): string {
  const subtype = mimeType
    .split("/")
    .at(-1)
    ?.split(";")[0]
    ?.split("+")[0]
    ?.trim();
  return subtype && /^[a-z0-9][a-z0-9.-]*$/u.test(subtype) ? subtype : "png";
}

export type MessagingFilePart = {
  type: "file";
  name: string;
  data?: Uint8Array;
  url?: string;
  mimeType?: string;
  sizeBytes?: number;
  description?: string;
};

export type MessagingContentPart =
  | MessagingTextPart
  | MessagingImagePart
  | MessagingFilePart;

export type MessagingActionStyle =
  | "primary"
  | "secondary"
  | "danger"
  | "navigation";

export type MessagingActionLayoutHint = {
  /**
   * Absolute row placement for providers with button rows. Actions with the same
   * row share a row when the provider supports it.
   */
  row?: number;
  /**
   * Optional ordering within an explicit row.
   */
  column?: number;
  /**
   * Start a new provider row before this action when rows are supported.
   */
  rowBreakBefore?: boolean;
  /**
   * Start a new provider row after this action when rows are supported.
   */
  rowBreakAfter?: boolean;
  /**
   * Prefer this action on a row by itself.
   */
  width?: "auto" | "full";
};

export type MessagingSurfaceAction = {
  id: string;
  label: string;
  description?: string;
  style?: MessagingActionStyle;
  layout?: MessagingActionLayoutHint;
  value?: MessagingJsonValue;
  disabled?: boolean;
  fallbackText?: string;
  /** Lower number = higher priority. Actions without priority are dropped first. */
  priority?: number;
};

export function layoutMessagingActionRows<T>(
  items: Array<{
    action: MessagingSurfaceAction;
    component: T;
  }>,
  options: {
    defaultColumns?: number;
    maxColumns: number;
    maxRows?: number;
  },
): T[][] {
  const maxColumns = Math.max(1, Math.floor(options.maxColumns));

  type ExplicitEntry = {
    action: MessagingSurfaceAction;
    component: T;
    index: number;
  };

  const rows: T[][] = [];
  let pendingAuto: Array<{
    action: MessagingSurfaceAction;
    component: T;
  }> = [];
  let pendingExplicit: { row: number; entries: ExplicitEntry[] } | null = null;

  const flushAuto = (): void => {
    if (pendingAuto.length === 0) {
      return;
    }
    rows.push(
      ...layoutAutomaticActionRows(pendingAuto, {
        defaultColumns: options.defaultColumns,
        maxColumns,
      }),
    );
    pendingAuto = [];
  };

  const flushExplicit = (): void => {
    if (!pendingExplicit) {
      return;
    }
    const components = pendingExplicit.entries
      .sort((left, right) => {
        const leftColumn = left.action.layout?.column;
        const rightColumn = right.action.layout?.column;
        if (typeof leftColumn === "number" && typeof rightColumn === "number") {
          return leftColumn - rightColumn;
        }
        if (typeof leftColumn === "number") {
          return -1;
        }
        if (typeof rightColumn === "number") {
          return 1;
        }
        return left.index - right.index;
      })
      .map((entry) => entry.component);
    rows.push(...chunkRow(components, maxColumns));
    pendingExplicit = null;
  };

  items.forEach((item, index) => {
    const row = item.action.layout?.row;
    if (typeof row === "number" && Number.isInteger(row) && row >= 0) {
      if (!pendingExplicit || pendingExplicit.row !== row) {
        flushAuto();
        flushExplicit();
        pendingExplicit = { row, entries: [] };
      }
      pendingExplicit.entries.push({ ...item, index });
    } else {
      flushExplicit();
      pendingAuto.push(item);
    }
  });
  flushAuto();
  flushExplicit();

  return typeof options.maxRows === "number" ? rows.slice(0, options.maxRows) : rows;
}

export type MessagingChoice = MessagingSurfaceAction & {
  recommended?: boolean;
};

function layoutAutomaticActionRows<T>(
  items: Array<{
    action: MessagingSurfaceAction;
    component: T;
  }>,
  options: {
    defaultColumns?: number;
    maxColumns: number;
  },
): T[][] {
  const defaultColumns = Math.max(
    1,
    Math.min(options.maxColumns, Math.floor(options.defaultColumns ?? options.maxColumns)),
  );
  const rows: T[][] = [];
  let currentRow: T[] = [];

  const flush = (): void => {
    if (currentRow.length === 0) {
      return;
    }
    rows.push(currentRow);
    currentRow = [];
  };

  for (const item of items) {
    const fullWidth = item.action.layout?.width === "full";
    if (item.action.layout?.rowBreakBefore || fullWidth) {
      flush();
    }

    currentRow.push(item.component);

    if (
      fullWidth
      || item.action.layout?.rowBreakAfter
      || currentRow.length >= defaultColumns
    ) {
      flush();
    }
  }

  flush();
  return rows.flatMap((row) => chunkRow(row, options.maxColumns));
}

function chunkRow<T>(row: T[], maxColumns: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < row.length; index += maxColumns) {
    chunks.push(row.slice(index, index + maxColumns));
  }
  return chunks;
}

export type MessagingPickerPage<TItem> = {
  items: TItem[];
  pageIndex: number;
  pageSize: number;
  totalItems?: number;
  filter?: string;
  actions: MessagingSurfaceAction[];
};

export type MessagingQuestionnaireQuestion = {
  id: string;
  header?: string;
  question: string;
  options: MessagingChoice[];
  allowFreeform?: boolean;
  /** Any number of options may be chosen; a choice toggles and never moves on. */
  multiSelect?: boolean;
  secret?: boolean;
};

export type MessagingQuestionnaireAnswer =
  | {
      kind: "option";
      optionId: string;
      value: string;
    }
  | {
      kind: "custom";
      value: string;
    }
  | {
      kind: "multi";
      /** In the order the options are listed. */
      optionIds: string[];
      /** The chosen options' values, in the same order. */
      values: string[];
      /** The operator's own answer beside the chosen options. */
      custom?: string;
      /** Every chosen value and the custom answer, for display. */
      value: string;
    };

/**
 * Choose or unchoose `optionId` on a multi-select question, keeping any
 * custom answer. Returns undefined for an option the question does not list.
 */
export function toggleMessagingQuestionnaireOption(
  question: MessagingQuestionnaireQuestion,
  answer: MessagingQuestionnaireAnswer | null | undefined,
  optionId: string,
): MessagingQuestionnaireAnswer | undefined {
  if (!question.options.some((option) => option.id === optionId)) return undefined;
  const chosen = new Set(answer?.kind === "multi" ? answer.optionIds : []);
  if (chosen.has(optionId)) chosen.delete(optionId);
  else chosen.add(optionId);
  return messagingMultiAnswer(
    question,
    question.options.filter((option) => chosen.has(option.id)).map((option) => option.id),
    answer?.kind === "multi" ? answer.custom : undefined,
  );
}

/** Set the custom answer of a multi-select question, keeping its choices. */
export function messagingMultiAnswerWithCustom(
  question: MessagingQuestionnaireQuestion,
  answer: MessagingQuestionnaireAnswer | null | undefined,
  custom: string,
): MessagingQuestionnaireAnswer {
  return messagingMultiAnswer(question, answer?.kind === "multi" ? answer.optionIds : [], custom);
}

function messagingMultiAnswer(
  question: MessagingQuestionnaireQuestion,
  optionIds: string[],
  custom: string | undefined,
): MessagingQuestionnaireAnswer {
  const chosen = question.options.filter((option) => optionIds.includes(option.id));
  const values = chosen.map((option) => typeof option.value === "string" ? option.value : option.label);
  const trimmed = custom?.trim();
  return {
    kind: "multi",
    optionIds: chosen.map((option) => option.id),
    values,
    ...(trimmed ? { custom: trimmed } : {}),
    value: [...values, ...(trimmed ? [trimmed] : [])].join(", "),
  };
}

export type MessagingQuestionnairePhase =
  | "answering"
  | "review"
  | "submitted"
  | "skipped";

export type MessagingApprovalDecision =
  | "accept"
  | "accept_for_session"
  | "accept_with_execpolicy_amendment"
  | "apply_network_policy_amendment"
  | "decline"
  | "cancel";

export type MessagingSurfacePresentationMode = "present" | "update" | "dismiss";

export type MessagingSurfaceDeliveryPolicy = {
  mode?: MessagingSurfacePresentationMode;
  pin?: boolean;
  replaceMarkup?: boolean;
  /**
   * Route relative to the inbound source event when delivery is initiated
   * without a persisted binding. Providers map this to native thread/channel
   * fields when supported.
   */
  sourceRelative?: "source_thread" | "source_channel";
  broadcastThreadReply?: boolean;
  unpin?: boolean;
  fallback?: "present_new" | "fail";
  /**
   * When true, adapters must fail the delivery if a file or image part could
   * not be uploaded. Ordinary replies may still post leftover text after a
   * best-effort upload miss.
   */
  requireAttachments?: boolean;
};

export type MessagingActionLayoutPolicy = {
  /**
   * Preferred automatic column count for actions without explicit row placement.
   * Providers may clamp or ignore this based on native limits.
   */
  columns?: number;
};

export type MessagingBaseSurfaceIntent = {
  id: string;
  kind: MessagingSurfaceIntentKind;
  actionLayout?: MessagingActionLayoutPolicy;
  audit?: MessagingAuditContext;
  allowedActorIds?: string[];
  bindingId?: string;
  createdAt: number;
  delivery?: MessagingSurfaceDeliveryPolicy;
  fallbackText?: string;
  requestContext?: {
    backend: AppServerBackendKind;
    method: string;
    requestId: string;
    elicitationId?: string;
    serverName?: string;
    threadId: ThreadIdentifier;
    turnId?: string;
  };
  targetSurface?: MessagingSurfaceRef;
};

export type MessagingResponseAttribution = {
  label: string;
  hint?: string;
};

export type MessagingMessageIntent = MessagingBaseSurfaceIntent & {
  kind: "message";
  /**
   * Optional bound Agent or thread identity plus secondary delivery context.
   */
  attribution?: MessagingResponseAttribution;
  parts: MessagingContentPart[];
  role?: "assistant" | "user" | "system";
};

export type MessagingStreamUpdateIntent = MessagingBaseSurfaceIntent & {
  kind: "stream_update";
  /**
   * Optional bound Agent or thread identity on the durable streamed response.
   */
  attribution?: MessagingResponseAttribution;
  stream: {
    isFinal: boolean;
    key: string;
    sequence: number;
    itemId?: string;
    turnId?: string;
  };
  delta?: string;
  markdown?: MessagingMarkdownPolicy;
  policy?: MessagingStreamingResponseMode;
  role?: "assistant" | "user" | "system";
  text: string;
};

export type MessagingWorkingCardIntent = MessagingBaseSurfaceIntent & {
  kind: "working_card";
  card: {
    displayHint: "timeline" | "plan" | "dense";
    fallbackPresentation?: {
      markdown: MessagingMarkdownPolicy;
      role: "assistant" | "system";
    };
    isFinal: boolean;
    key: string;
    phase: "queued" | "working" | "waiting" | "completed" | "failed";
    sequence: number;
    tasks: Array<{
      detail?: string;
      id: string;
      status: "pending" | "in_progress" | "complete" | "error" | "cancelled";
      title: string;
    }>;
  };
};

export type MessagingActivityIntent = MessagingBaseSurfaceIntent & {
  kind: "activity";
  activity: "typing";
  leaseMs?: number;
  /**
   * Optional richer conversation lifecycle for providers with a durable
   * agent-session surface. Providers without one continue to use `state`.
   */
  sessionState?: "processing" | "active" | "suspended" | "closed";
  state: "active" | "idle";
};

export type MessagingStatusIntent = MessagingBaseSurfaceIntent & {
  kind: "status";
  status: "idle" | "working" | "waiting" | "completed" | "failed";
  text: string;
  actions?: MessagingSurfaceAction[];
};

export type MessagingProgressIntent = MessagingBaseSurfaceIntent & {
  kind: "progress";
  label: string;
  detail?: string;
  value?: number;
  max?: number;
};

export type MessagingThreadPickerIntent = MessagingBaseSurfaceIntent & {
  kind: "thread_picker";
  browseSessionId?: string;
  navigation: Pick<NavigationSnapshot, "backend" | "fetchedAt" | "unchanged">;
  page: MessagingPickerPage<NavigationThreadSummary | AppServerThreadSummary | NavigationRow>;
  prompt: string;
};

export type MessagingProjectPickerIntent = MessagingBaseSurfaceIntent & {
  kind: "project_picker";
  browseSessionId?: string;
  navigation: Pick<NavigationSnapshot, "backend" | "fetchedAt" | "unchanged">;
  page: MessagingPickerPage<NavigationDirectorySummary | NavigationDirectoryRow>;
  prompt: string;
};

export type MessagingSingleSelectIntent = MessagingBaseSurfaceIntent & {
  kind: "single_select";
  browseSessionId?: string;
  prompt: string;
  choices: MessagingChoice[];
};

export type MessagingMultiSelectIntent = MessagingBaseSurfaceIntent & {
  kind: "multi_select";
  prompt: string;
  choices: MessagingChoice[];
  minSelected?: number;
  maxSelected?: number;
};

export type MessagingQuestionnaireIntent = MessagingBaseSurfaceIntent & {
  kind: "questionnaire";
  answers: Array<MessagingQuestionnaireAnswer | null>;
  currentIndex: number;
  phase: MessagingQuestionnairePhase;
  questions: MessagingQuestionnaireQuestion[];
  /**
   * Set when the agent asked without pausing its turn. No request is waiting
   * for the answer: it goes back to the thread as an ordinary message that
   * names the agent message holding the questions, and the operator may skip
   * the questions instead.
   */
  asyncReply?: {
    backend: AppServerBackendKind;
    itemId: string;
    threadId: ThreadIdentifier;
  };
  /**
   * Set when the card reviews a plan the agent proposed. Like an async
   * question, nothing waits on it: Approve and Request changes send ordinary
   * replies to the thread, and any other reply leaves the plan answered.
   */
  planReview?: MessagingPlanReview;
};

/**
 * A proposed plan awaiting the operator. `decide` offers Approve and Request
 * changes; `notes` takes the operator's next reply as the changes they want.
 * `outcome` says how the card ended: a decision sent from it, or `closed`
 * when the plan was answered elsewhere or work moved past it.
 */
export type MessagingPlanReview = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  planId: string;
  stage: "decide" | "notes";
  outcome?: "approved" | "changes-requested" | "closed";
};

export const MESSAGING_PLAN_REVIEW_APPROVE_ACTION_ID = "plan-review:approve";
export const MESSAGING_PLAN_REVIEW_REQUEST_CHANGES_ACTION_ID = "plan-review:request-changes";
export const MESSAGING_PLAN_REVIEW_BACK_ACTION_ID = "plan-review:back";

function messagingPlanReviewActions(review: MessagingPlanReview): MessagingSurfaceAction[] {
  if (review.outcome) return [];
  if (review.stage === "notes") {
    return [{
      id: MESSAGING_PLAN_REVIEW_BACK_ACTION_ID,
      label: "Back",
      style: "navigation",
      fallbackText: "back",
      priority: 1,
    }];
  }
  return [
    {
      id: MESSAGING_PLAN_REVIEW_APPROVE_ACTION_ID,
      label: "Approve",
      style: "primary",
      fallbackText: "approve",
      priority: 1,
    },
    {
      id: MESSAGING_PLAN_REVIEW_REQUEST_CHANGES_ACTION_ID,
      label: "Request changes",
      fallbackText: "request changes",
      priority: 2,
    },
  ];
}

function formatMessagingPlanReviewText(review: MessagingPlanReview): string {
  switch (review.outcome) {
    case "approved":
      return "Plan approved.";
    case "changes-requested":
      return "Changes requested. The agent will revise the plan.";
    case "closed":
      return "This plan is no longer waiting for review.";
    default:
      break;
  }
  return review.stage === "notes"
    ? "Request changes\n\nReply with what should change in the plan."
    : "Review the plan\n\nApprove it to start the work, or request changes.";
}

export type MessagingReviewPhase =
  | "run_mode"
  | "summary"
  | "workspace"
  | "target"
  | "base_branch"
  | "commit"
  | "custom"
  | "reviewer_provider"
  | "reviewer_model"
  | "reviewer_effort"
  | "pull_request"
  | "branch"
  | "path"
  | "code_review_effort"
  | "submitted";

export type MessagingReviewIntent = MessagingBaseSurfaceIntent & {
  kind: "review";
  title: string;
  body: string;
  actions: MessagingSurfaceAction[];
  allowFreeform?: boolean;
  review: {
    backend: AppServerBackendKind;
    threadId: ThreadIdentifier;
    phase: MessagingReviewPhase;
    /** Owner to-do that opened this picker. */
    todoId?: string;
    runMode?: ReviewRunMode;
    afterReview?: ReviewAfterAction;
    cwd?: string;
    repositoryPath?: string;
    workspaceSelectionRequired?: boolean;
    workspacePageIndex?: number;
    targetType?: AppServerReviewTarget["type"];
    target?: AppServerReviewTarget;
    /** Claude Code's `/code-review` effort, low to max; unset is high. */
    codeReviewLevel?: string;
    /**
     * Reviewer override picked from the configurator. Absent means the review
     * inherits the thread's own provider/model/reasoning — the summary shows
     * the inherited values either way, so this field is what distinguishes
     * "chosen" from "shown".
     */
    reviewer?: ModelSettingsRecent;
    /**
     * Providers on the owning instance that can run a review. Empty when the
     * instance predates reviewer overrides, which is what keeps the Provider
     * button off the summary rather than offering a choice that cannot land.
     */
    reviewerBackends?: {
      capabilities?: BackendCapabilities;
      backend: AppServerBackendKind;
      label: string;
      models: (ModelMenuEntry & {
        availableAccessPrograms?: ModelAccessPrograms;
        label: string;
        reasoningEfforts: string[];
      })[];
    }[];
  };
};

export function normalizeMessagingQuestionnaireIntent(
  intent: MessagingQuestionnaireIntent,
): MessagingQuestionnaireIntent {
  const questions = Array.isArray(intent.questions) ? intent.questions : [];
  const rawAnswers = Array.isArray(intent.answers) ? intent.answers : [];
  const answers = questions.map((_, index) => rawAnswers[index] ?? null);
  const currentIndex =
    Number.isInteger(intent.currentIndex) && intent.currentIndex >= 0
      ? Math.min(intent.currentIndex, Math.max(0, questions.length - 1))
      : 0;
  const phase = isMessagingQuestionnairePhase(intent.phase)
    ? intent.phase
    : "answering";

  return {
    ...intent,
    answers,
    currentIndex,
    phase,
    questions,
  };
}

export function messagingQuestionnaireActions(
  intent: MessagingQuestionnaireIntent,
): MessagingSurfaceAction[] {
  const normalized = normalizeMessagingQuestionnaireIntent(intent);
  if (normalized.phase === "submitted" || normalized.phase === "skipped") {
    return [];
  }
  if (normalized.planReview) {
    return messagingPlanReviewActions(normalized.planReview);
  }
  const skipActions: MessagingSurfaceAction[] = normalized.asyncReply
    ? [
        {
          id: "questionnaire:skip",
          label: "Skip",
          style: "navigation",
          fallbackText: "skip",
        },
      ]
    : [];

  if (normalized.phase === "review") {
    return [
      {
        id: "questionnaire:back",
        label: "Back",
        style: "navigation",
        fallbackText: "back",
      },
      {
        id: "questionnaire:submit",
        label: "Submit",
        style: "primary",
        fallbackText: "submit",
      },
      ...skipActions,
    ];
  }

  const question = normalized.questions[normalized.currentIndex];
  const answer = normalized.answers[normalized.currentIndex];
  const actions: MessagingSurfaceAction[] = (question?.options ?? []).map(
    (option) => ({
      ...option,
      label:
        messagingQuestionnaireOptionSelected(answer, option.id)
          ? `Selected: ${option.label}`
          : option.label,
    }),
  );

  if (normalized.currentIndex > 0) {
    actions.push({
      id: "questionnaire:back",
      label: "Back",
      style: "navigation",
      fallbackText: "back",
    });
  }
  if (messagingQuestionnaireAnswerComplete(answer)) {
    const isFinalQuestion = normalized.currentIndex >= normalized.questions.length - 1;
    actions.push({
      id: isFinalQuestion ? "questionnaire:submit" : "questionnaire:next",
      label: isFinalQuestion ? "Submit" : "Next",
      style: isFinalQuestion ? "primary" : "navigation",
      fallbackText: isFinalQuestion ? "submit" : "next",
    });
  }
  actions.push(...skipActions);

  return actions;
}

function messagingQuestionnaireOptionSelected(
  answer: MessagingQuestionnaireAnswer | null | undefined,
  optionId: string,
): boolean {
  if (answer?.kind === "multi") return answer.optionIds.includes(optionId);
  return answer?.kind === "option" && answer.optionId === optionId;
}

export function messagingQuestionnaireAnswerComplete(
  answer: MessagingQuestionnaireAnswer | null | undefined,
): boolean {
  return Boolean(answer?.value.trim());
}

export function messagingQuestionnaireAnswerDisplay(
  answer: MessagingQuestionnaireAnswer | null | undefined,
  options: { secret?: boolean } = {},
): string {
  if (!answer) {
    return "";
  }
  const value = answer.value.trim();
  if (!value) {
    return "";
  }
  if (options.secret && answer.kind === "custom") {
    return "Secret answer provided";
  }
  if (answer.kind === "multi") {
    return [...answer.values, ...(answer.custom ? [`Custom: ${answer.custom}`] : [])].join(", ");
  }
  return answer.kind === "custom" ? `Custom: ${value}` : value;
}

export function formatMessagingQuestionnaireText(
  intent: MessagingQuestionnaireIntent,
): string {
  const normalized = normalizeMessagingQuestionnaireIntent(intent);
  if (normalized.planReview) {
    return formatMessagingPlanReviewText(normalized.planReview);
  }
  if (normalized.phase === "skipped") {
    return [
      "Skipped questions",
      "",
      ...normalized.questions.map((question, index) =>
        `${index + 1}. ${[question.header, question.question].filter(Boolean).join(": ")}`
      ),
    ].join("\n");
  }
  if (normalized.phase === "review" || normalized.phase === "submitted") {
    const lines = [
      normalized.phase === "submitted" ? "Submitted answers" : "Review answers",
      "",
    ];
    normalized.questions.forEach((question, index) => {
      const title = [question.header, question.question]
        .filter(Boolean)
        .join(question.header && question.question ? ": " : "");
      lines.push(`${index + 1}. ${title}`);
      lines.push(
        `Answer: ${
          messagingQuestionnaireAnswerDisplay(normalized.answers[index], {
            secret: question.secret,
          }) || "No answer"
        }`,
      );
      if (index < normalized.questions.length - 1) {
        lines.push("");
      }
    });
    return lines.join("\n");
  }

  const question =
    normalized.questions[normalized.currentIndex] ?? normalized.questions[0];
  if (!question) {
    return "Input needed.";
  }

  const lines = [
    `Question ${normalized.currentIndex + 1} of ${normalized.questions.length}`,
    "",
  ];
  if (question.header) {
    lines.push(question.header);
  }
  lines.push(question.question);

  const answer = normalized.answers[normalized.currentIndex];
  if (question.multiSelect) {
    lines.push("", "Choose any that apply.");
  }
  question.options.forEach((option, index) => {
    const selected = messagingQuestionnaireOptionSelected(answer, option.id);
    lines.push("");
    lines.push(`${selected ? "[selected] " : ""}${index + 1}. ${option.label}`);
    if (option.description) {
      lines.push(`   ${option.description}`);
    }
  });

  if (question.allowFreeform) {
    lines.push(
      "",
      question.options.length > 0
        ? "Other: reply with a free-form answer."
        : "Reply with your answer.",
    );
  }

  const currentAnswer = messagingQuestionnaireAnswerDisplay(
    normalized.answers[normalized.currentIndex],
    { secret: question.secret },
  );
  if (currentAnswer) {
    lines.push("", `Current answer: ${currentAnswer}`);
  }

  return lines.join("\n");
}

function isMessagingQuestionnairePhase(
  value: unknown,
): value is MessagingQuestionnairePhase {
  return (
    value === "answering"
    || value === "review"
    || value === "submitted"
    || value === "skipped"
  );
}

export type MessagingApprovalIntent = MessagingBaseSurfaceIntent & {
  kind: "approval";
  /** Text replies must exactly match an action's per-card fallback, never a synonym. */
  textResponseKey?: string;
  /** Guardian denial override payload when approving a Codex auto-review denial. */
  guardianOverride?: {
    reviewId: string;
    event: Record<string, unknown>;
  };
  title: string;
  body: string;
  context?: PendingRequestApprovalContext;
  decisions: Array<
    MessagingSurfaceAction & {
      decision: MessagingApprovalDecision;
      response?: Record<string, unknown>;
    }
  >;
};

/**
 * Stable, transport-neutral context for a review that has been accepted or
 * queued. Providers may render the confirmation body directly today, while
 * preserving this structure lets future cards present the same facts without
 * reparsing user-facing copy.
 *
 * The target deliberately keeps only a safe target/ref descriptor. Raw custom
 * instructions, commit titles, workspace paths, and other review internals do
 * not belong in a messaging notification. Omitted model, reasoning effort,
 * and label values are intentionally unknown and must not be replaced with a
 * provider's guessed default.
 */
export type MessagingReviewStartTarget =
  | { type: "pullRequest"; url: string; headCommit?: string }
  | { type: "pullRequests"; urls: string[] }
  | { type: "branch"; branch: string }
  | { type: "path"; path: string }
  | { type: "uncommittedChanges" }
  | { type: "baseBranch"; branch: string }
  | { type: "commit"; sha: string }
  | { type: "custom" };

export type MessagingReviewStartNotification = {
  status: "started" | "scheduled";
  target: MessagingReviewStartTarget;
  reviewer: {
    /** The backend that will run the review, including an `acp:` prefix. */
    backend: AppServerBackendKind;
    /** Human-facing label from the owner's backend inventory, when known. */
    label?: string;
    /** Exact model id selected for this review or inherited from the thread. */
    model?: string;
    reasoningEffort?: string;
    /** Whether the reviewer came from the one-review override or the thread. */
    source: "override" | "thread_default";
  };
};

export type MessagingConfirmationIntent = MessagingBaseSurfaceIntent & {
  kind: "confirmation";
  attribution?: MessagingResponseAttribution;
  /** The workflow checks the admitted actor independently on every callback. */
  callbackAudience?: "conversation";
  browseSessionId?: string;
  title: string;
  body: string;
  actions: MessagingSurfaceAction[];
  /** Present only for the durable review-start notification contract. */
  reviewStart?: MessagingReviewStartNotification;
};

export type MessagingErrorIntent = MessagingBaseSurfaceIntent & {
  kind: "error";
  title: string;
  body: string;
  recoverable?: boolean;
};

export type MessagingDismissIntent = MessagingBaseSurfaceIntent & {
  kind: "dismiss";
  reason?: string;
  targetSurface: MessagingSurfaceRef;
};

export type MessagingSurfaceIntent =
  | MessagingActivityIntent
  | MessagingMessageIntent
  | MessagingStreamUpdateIntent
  | MessagingWorkingCardIntent
  | MessagingStatusIntent
  | MessagingProgressIntent
  | MessagingThreadPickerIntent
  | MessagingProjectPickerIntent
  | MessagingSingleSelectIntent
  | MessagingMultiSelectIntent
  | MessagingQuestionnaireIntent
  | MessagingReviewIntent
  | MessagingApprovalIntent
  | MessagingConfirmationIntent
  | MessagingErrorIntent
  | MessagingDismissIntent;

export const MESSAGING_CALLBACK_HANDLE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Control for provider writes that can wait after the intent was admitted. */
export type MessagingDeliveryControl = {
  isCancelled: () => boolean;
  signal?: AbortSignal;
};

export type MessagingDeliveryResult = {
  outcome: MessagingDeliveryOutcome;
  channel: MessagingChannelKind;
  surface?: MessagingSurfaceRef;
  /**
   * Native conversation where a reply to the delivered surface arrives.
   * Providers populate this only when they can identify a stable reply route
   * without workflow code parsing opaque adapter state.
   */
  continuation?: {
    channel: MessagingChannelRef;
    routingState?: MessagingAdapterState;
  };
  errorMessage?: string;
  /** A failed delivery may identify a destination that no longer exists. */
  failureReason?: "target_not_found";
  /** An accepted or unconfirmed write makes a new fallback message unsafe. */
  fallbackUnsafe?: true;
  /** The adapter stopped before any request for this intent reached the provider. */
  adapterStoppedBeforeWrite?: true;
  /**
   * Structured provider rate-limit feedback for this delivery attempt.
   * When present, the desktop controller should feed it back through
   * its external admission budget. The controller only replays the
   * intent when `rateLimit.retryable` is true.
   */
  rateLimit?: MessagingRateLimitInfo;
  deliveredAt: number;
};

export type MessagingConversationTitleUpdateRequest = {
  actor?: MessagingActorIdentity;
  channel: MessagingChannelRef;
  routingState?: MessagingAdapterState;
  title: string;
};

export type MessagingConversationTitleSupportRequest = Omit<
  MessagingConversationTitleUpdateRequest,
  "title"
>;

export type MessagingConversationTitleUpdateResult = {
  channel: MessagingChannelKind;
  conversation: MessagingConversationRef;
  errorMessage?: string;
  outcome: "updated" | "unsupported" | "failed";
  title: string;
  updatedAt: number;
};

export type MessagingInboundReceipt = {
  /**
   * Wall-clock time at the provider adapter's first inbound handler boundary.
   * Capture this before validation, authorization, enrichment, or any await.
   */
  receivedAt: number;
  /** Original sent time supplied by the provider, when available. */
  providerSentAt?: number;
};

export function captureMessagingInboundReceipt(
  receivedAt: number,
  providerSentAt?: number,
): MessagingInboundReceipt {
  if (!Number.isFinite(receivedAt)) {
    throw new Error("receivedAt must be a finite timestamp");
  }
  if (providerSentAt !== undefined && !Number.isFinite(providerSentAt)) {
    throw new Error("providerSentAt must be a finite timestamp when supplied");
  }
  return {
    receivedAt,
    ...(providerSentAt !== undefined ? { providerSentAt } : {}),
  };
}

export function assertMessagingInboundReceipt(
  event: { providerSentAt?: unknown; receivedAt?: unknown },
): asserts event is MessagingInboundReceipt {
  if (typeof event.receivedAt !== "number" || !Number.isFinite(event.receivedAt)) {
    throw new Error("Messaging provider omitted a finite first-boundary receivedAt timestamp.");
  }
  if (
    event.providerSentAt !== undefined
    && (typeof event.providerSentAt !== "number" || !Number.isFinite(event.providerSentAt))
  ) {
    throw new Error("Messaging provider supplied an invalid providerSentAt timestamp.");
  }
}

export type MessagingInboundBaseEvent = MessagingInboundReceipt & {
  id: string;
  kind: MessagingInboundEventKind;
  actor: MessagingActorIdentity;
  channel: MessagingChannelRef;
  /**
   * True when an event is available to automations/preview but not ordinary
   * Agent input: either an observed conversation admits a sender who fails
   * the per-user gate, or an authorized shared message lacks a required mention.
   * Observed-only
   * events must never reach the reply/command path — they exist so
   * automations and the editor's live preview can see channel traffic (bot
   * alerts especially) without widening who may command the bot.
   */
  observedOnly?: boolean;
  /**
   * Provider-generated HTTPS destination for the original message or, when
   * the platform cannot expose a message permalink, its conversation.
   */
  sourceUrl?: string;
  /**
   * True when the original platform message explicitly addressed the bot via
   * a textual @mention. Slash commands and button callbacks are already
   * explicit event kinds and do not need this marker.
   */
  botMention?: boolean;
  routingState?: MessagingAdapterState;
  /**
   * The platform message that produced this inbound event. This is distinct
   * from stable conversation routing state and must not be persisted as part
   * of a binding refresh.
   */
  sourceSurface?: MessagingSurfaceRef;
};

export type MessagingInboundChannelMetadataUpdate = {
  channel: MessagingChannelRef;
  eventId: string;
  observedAt: number;
  routingState?: MessagingAdapterState;
};

export type MessagingInboundChannelMetadataListener = (
  update: MessagingInboundChannelMetadataUpdate,
) => Promise<void> | void;

export type MessagingInboundRejectionReason =
  | "unauthorized-actor"
  | "unauthorized-conversation";

export type MessagingAuthorizationRejection = MessagingInboundReceipt & {
  id: string;
  kind: MessagingInboundEventKind;
  actor: MessagingActorIdentity;
  /**
   * True when the rejected platform message explicitly addressed the bot.
   * Hosts use this to distinguish actionable shared-channel attempts from
   * ambient conversation that should remain silent.
   */
  botMention?: boolean;
  channel: MessagingChannelRef;
  reason: MessagingInboundRejectionReason;
  routingState?: MessagingAdapterState;
};

export type MessagingAdapterValidationRejectionReason =
  | "callback-signature"
  | "callback-validity-window"
  | "callback-handle-unavailable"
  | "command-authentication"
  | "webhook-authentication";

/** A terminal adapter check failed. Carry only the local receipt and a fixed reason. */
export type MessagingAdapterValidationRejection = {
  kind: "validation";
  reason: MessagingAdapterValidationRejectionReason;
  receivedAt: number;
};

export type MessagingRejectedInboundEvent =
  | MessagingAuthorizationRejection
  | MessagingAdapterValidationRejection;

export type MessagingInboundRejectedListener = (
  event: MessagingRejectedInboundEvent,
) => Promise<void> | void;

export type MessagingAdapterDiagnosticEvent = {
  id: string;
  platform: MessagingChannelKind;
  summary: string;
  observedAt: number;
  actor?: MessagingActorIdentity;
  channel?: MessagingChannelRef;
  payload?: Record<string, MessagingJsonValue>;
};

export type MessagingAdapterDiagnosticListener = (
  event: MessagingAdapterDiagnosticEvent,
) => Promise<void> | void;

export type MessagingInboundTextEvent = MessagingInboundBaseEvent & {
  kind: "text";
  text: string;
};

export type MessagingInboundCommandEvent = MessagingInboundBaseEvent & {
  kind: "command";
  command: string;
  args: string[];
  rawText: string;
};

export type MessagingInboundCallbackEvent = MessagingInboundBaseEvent & {
  kind: "callback";
  interaction: MessagingInteractionRef;
  actionId?: string;
  value?: MessagingJsonValue;
};

export type MessagingAttachmentDisposition =
  | "available"
  | "rejected"
  | "unsupported";

export type MessagingAttachmentKind =
  | "file"
  | "image"
  | "gif"
  | "audio"
  | "video"
  | "unknown";

export type MessagingAttachmentDescriptor = {
  id: string;
  kind: MessagingAttachmentKind;
  name: string;
  disposition: MessagingAttachmentDisposition;
  description?: string;
  height?: number;
  mimeType?: string;
  reason?: string;
  sizeBytes?: number;
  state?: MessagingAdapterState;
  url?: string;
  width?: number;
};

export type MessagingInboundMediaEvent = MessagingInboundBaseEvent & {
  kind: "media";
  attachments: MessagingAttachmentDescriptor[];
  disposition: MessagingAttachmentDisposition;
  media?: MessagingFilePart | AppServerThreadMessagePart;
  text?: string;
};

export type MessagingInboundLifecycleEvent = MessagingInboundBaseEvent & {
  kind: "lifecycle";
  lifecycle:
    | "bound"
    | "detached"
    | "revoked"
    | "adapter_started"
    | "adapter_stopped"
    | "metadata_changed";
};

export type MessagingInboundEvent =
  | MessagingInboundTextEvent
  | MessagingInboundCommandEvent
  | MessagingInboundCallbackEvent
  | MessagingInboundMediaEvent
  | MessagingInboundLifecycleEvent;

export type MessagingPermissionsMode = "default" | "auto" | "full-access";

export type MessagingBindingPreferences = {
  acpRuntime?: BackendAcpSessionRuntimeState;
  codexEnvironmentActionId?: string | null;
  codexEnvironmentExecutionTarget?: CodexEnvironmentExecutionTarget;
  codexEnvironmentId?: string | null;
  /**
   * @deprecated Environment setup execution is config-driven from the selected
   * environment's setup script. This field is kept only for old persisted
   * messaging preference records.
   */
  codexEnvironmentSetupEnabled?: boolean;
  executionMode?: ThreadExecutionMode;
  fastMode?: boolean;
  model?: string;
  permissionsMode?: MessagingPermissionsMode;
  reasoningEffort?: string;
  /**
   * Per-binding override for shared-conversation input. When omitted, the
   * binding inherits the provider conversation's configured response mode.
   * DMs always accept ordinary text regardless of this preference.
   */
  responseMode?: MessagingResponseMode;
  serviceTier?: string;
  streamingResponses?: MessagingStreamingResponseMode;
  /**
   * Sticky once true: set when streaming has been enabled on this binding at
   * least once (observed by the desktop app). Keeps the per-thread streaming
   * control visible on this thread even after streaming is turned back off and
   * while the global "show streaming option" setting is off — so a thread that
   * had streaming on can always toggle it back. The global setting still governs
   * threads that never had streaming enabled.
   */
  streamingControlRevealed?: boolean;
  toolUpdateMode?: MessagingToolUpdateMode;
  updatedAt: number;
};

export type MessagingActiveTurnSummary = {
  turnId: string;
  status: "working" | "waiting" | "completed" | "failed" | "interrupted";
  startedAt?: number;
  updatedAt: number;
};

export type MessagingMonitorState = {
  enabled: boolean;
  intervalMs: number;
  lastRenderedAt?: number;
  pinnedThreadLimit?: number;
  recentThreadLimit?: number;
  showLastResponseSnippet?: boolean;
  showStatusLine?: boolean;
  updatedAt: number;
};

export type MessagingMonitorSubscriptionRecord = {
  id: string;
  channel: MessagingChannelRef;
  authorizedActorIds: string[];
  createdAt: number;
  updatedAt: number;
  revokedAt?: number;
  monitor: MessagingMonitorState;
  monitorSurface?: MessagingSurfaceRef;
};

export type MessagingManagedTopicSource =
  | "owned"
  | "created"
  | "observed"
  | "adopted"
  | "linked";

export type MessagingManagedTopicLifecycle =
  | "open"
  | "closed"
  | "deleted"
  | "unknown";

export type MessagingManagedTopicCleanupRecommendation =
  | "keep"
  | "adopt"
  | "close"
  | "delete"
  | "unknown";

export type MessagingManagedTopicRecord = {
  id: string;
  channel: MessagingChannelKind;
  supergroupId: string;
  topicId: string;
  conversation: MessagingConversationRef;
  authorizedActorIds: string[];
  createdAt: number;
  updatedAt: number;
  adoptedAt?: number;
  closedAt?: number;
  deletedAt?: number;
  lastObservedAt?: number;
  lifecycle: MessagingManagedTopicLifecycle;
  recommendation?: MessagingManagedTopicCleanupRecommendation;
  routingState?: MessagingAdapterState;
  source: MessagingManagedTopicSource;
  title?: string;
};

export type MessagingThreadTopicLinkRecord = {
  id: string;
  backend: AppServerBackendKind;
  channel: MessagingChannelKind;
  supergroupId: string;
  threadId: ThreadIdentifier;
  topicRecordId: string;
  createdAt: number;
  updatedAt: number;
};

export type MessagingTopicCleanupProposalAction =
  | "keep"
  | "close"
  | "delete";

export type MessagingTopicCleanupProposalItem = {
  id: string;
  action: MessagingTopicCleanupProposalAction;
  reason: string;
  topicRecordId: string;
  title?: string;
};

export type MessagingTopicCleanupProposalRecord = {
  id: string;
  channel: MessagingChannelKind;
  supergroupId: string;
  controlTopicRecordId?: string;
  authorizedActorIds: string[];
  createdAt: number;
  updatedAt: number;
  appliedAt?: number;
  expiresAt?: number;
  items: MessagingTopicCleanupProposalItem[];
  status: "pending" | "applied" | "expired" | "cancelled";
};

export type MessagingThreadDisplaySummary = {
  /**
   * Deprecated migration fallback only. Current thread display facts must be
   * resolved from the desktop navigation/backend state before rendering.
   */
  directoryPath?: string;
  projectLabel?: string;
  threadTitle?: string;
  worktreePath?: string;
};

export type MessagingPendingSkillSelection = {
  cwd?: string;
  description?: string;
  enabled?: boolean;
  name: string;
  path?: string;
  selectedActorId?: string;
  selectedAt: number;
  shortDescription?: string;
};

export type MessagingPrivateReplySource = {
  authorizedActorIds: string[];
  backend: AppServerBackendKind;
  channel: MessagingChannelRef;
  createdAt: number;
  displayName?: string;
  federatedThread?: FederatedThreadRef;
  id: string;
  routingState?: MessagingAdapterState;
  targetKind?: MessagingBindingTargetKind;
  threadId: ThreadIdentifier;
  updatedAt: number;
};

export type MessagingPrivateReplyContinuation = {
  createdAt: number;
  expiresAt: number;
  instructions: string;
  requestId?: string;
  requestSurface?: MessagingSurfaceRef;
  replyOptions?: Array<{ label: string; text: string }>;
  source: MessagingPrivateReplySource;
};

export type MessagingBindingRecord = {
  id: string;
  channel: MessagingChannelRef;
  targetKind?: MessagingBindingTargetKind;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  federatedThread?: FederatedThreadRef;
  authorizedActorIds: string[];
  routingState?: MessagingAdapterState;
  /**
   * Deprecated migration fallback only. Current turn activity is desktop runtime
   * state and must be resolved before rendering or acting.
   */
  activeTurn?: MessagingActiveTurnSummary;
  createdAt: number;
  updatedAt: number;
  revokedAt?: number;
  displayName?: string;
  monitor?: MessagingMonitorState;
  monitorSurface?: MessagingSurfaceRef;
  pinnedStatusSurface?: MessagingSurfaceRef;
  pinnedTodoSurface?: MessagingSurfaceRef;
  pendingSkillSelection?: MessagingPendingSkillSelection;
  /**
   * Restart-safe, one-shot route created when an Agent asks for a private
   * reply. The private response is supplied to the Agent, while its final
   * completion is delivered through `source`; the binding is then revoked.
   */
  privateReplyContinuation?: MessagingPrivateReplyContinuation;
  preferences?: MessagingBindingPreferences;
  /**
   * `on_demand` keeps implicitly-created bindings quiet until the user asks
   * for a status surface. Once a surface exists, ordinary refreshes may update
   * it. Omitted bindings retain the normal automatic status-card behavior.
   */
  statusPresentation?: "automatic" | "on_demand";
  statusSurface?: MessagingSurfaceRef;
  todoSurface?: MessagingSurfaceRef;
  threadDisplay?: MessagingThreadDisplaySummary;
};

export type MessagingObservedSurfaceRecord = {
  channel: MessagingChannelRef;
  firstSeenAt: number;
  lastSeenAt: number;
};

export type MessagingDefaultAgentTarget = {
  kind: "agent";
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
};

export type MessagingDefaultAgentScope =
  | {
      kind: "conversation";
      channel: MessagingChannelRef;
    }
  | {
      kind: "parent";
      channel: MessagingChannelKind;
      conversationId: string;
    }
  | {
      kind: "workspace";
      channel: MessagingChannelKind;
      workspaceId: string;
    }
  | {
      kind: "provider";
      channel: MessagingChannelKind;
    }
  | {
      kind: "profile";
    };

export type MessagingDefaultAgentAssignmentRecord = {
  id: string;
  scope: MessagingDefaultAgentScope;
  target: MessagingDefaultAgentTarget;
  /** Per-route override. Omitted assignments inherit the Agent-route default. */
  toolUpdateMode?: MessagingToolUpdateMode;
  createdAt: number;
  updatedAt: number;
  revokedAt?: number;
};

export type MessagingPendingIntentRecord = {
  id: string;
  bindingId?: string;
  channel?: MessagingChannelRef;
  intent: MessagingSurfaceIntent;
  allowedActorIds: string[];
  createdAt: number;
  expiresAt: number;
  surface?: MessagingSurfaceRef;
};

export type MessagingBrowseMode =
  | "recents"
  | "agents"
  | "projects"
  | "project_threads"
  | "new_project"
  | "new_thread_options";

export type MessagingBrowseLaunchAction =
  | "resume_thread"
  | "start_new_thread"
  | "start_new_agent_thread"
  | "assign_default_agent";

export type MessagingBrowseSelectedProject = {
  directoryKey?: string;
  federationTarget?: FederationTarget;
  label: string;
  path?: string;
};

export type MessagingBrowseReturnTarget = {
  launchAction: "resume_thread";
  mode: Exclude<MessagingBrowseMode, "new_project" | "new_thread_options">;
  pageIndex: number;
  preferences?: MessagingBindingPreferences;
  query?: string;
  directorySelector?: string;
  selectedProject?: MessagingBrowseSelectedProject;
};

export type MessagingBrowseSessionRecord = {
  id: string;
  allowedActorIds: string[];
  backend?: AppServerBackendKind;
  bindingId?: string;
  cancelDestination?: "help";
  channel: MessagingChannelRef;
  createdAt: number;
  expiresAt: number;
  fullAccessRiskAcceptedAt?: number;
  launchAction: MessagingBrowseLaunchAction;
  defaultAgentScope?: MessagingDefaultAgentScope;
  mode: MessagingBrowseMode;
  /** Profile-local preset chosen for this new Agent. Resolved again before starting. */
  agentPresetId?: string;
  pageIndex: number;
  pageSize: number;
  preferences?: MessagingBindingPreferences;
  query?: string;
  /** Exact key or path requested before its owner is resolved. */
  directorySelector?: string;
  returnTo?: MessagingBrowseReturnTarget;
  workMode?: LaunchpadWorkMode;
  branchName?: string;
  codexEnvironmentId?: string | null;
  codexEnvironmentExecutionTarget?: CodexEnvironmentExecutionTarget;
  /**
   * @deprecated Environment setup execution is config-driven from the selected
   * environment's setup script. This field is kept only for old persisted
   * browse sessions.
   */
  codexEnvironmentSetupEnabled?: boolean;
  codexEnvironmentActionId?: string;
  selectedProject?: MessagingBrowseSelectedProject;
  surface?: MessagingSurfaceRef;
  textInputExpiresAt?: number;
  updatedAt: number;
};

export type MessagingCallbackHandleRecord = {
  /** Present only while a single-use callback remains unclaimed. */
  nonce?: string;
  id: string;
  actionId: string;
  allowedActorIds: string[];
  audience?: "conversation";
  bindingId?: string;
  browseSessionId?: string;
  channel: MessagingChannelRef;
  createdAt: number;
  expiresAt: number;
  handle: string;
  pendingIntentId?: string;
  surface?: MessagingSurfaceRef;
  updatedAt: number;
  value?: MessagingJsonValue;
};

export type MessagingAttachmentDownloadRequest = {
  signal?: AbortSignal;
  attachment: MessagingAttachmentDescriptor;
  maxBytes: number;
};

export type MessagingAttachmentDownloadResult = {
  data: Uint8Array;
  fileName: string;
  mimeType?: string;
  sizeBytes: number;
};

export type MessagingActionCapabilities = {
  maxActions: number;
  maxActionsPerRow: number;
  maxRows?: number;
  maxLabelLength: number;
  supportsStyles: boolean;
  supportsDisabled: boolean;
  supportsLayoutHints: boolean;
  maxCallbackPayloadBytes: number;
};

export type MessagingTextEncoding = "utf8-bytes" | "utf16-units" | "characters";

export type MessagingMarkdownDialect =
  | "plain"
  | "html"
  | "slack-mrkdwn"
  | "feishu-md"
  | "discord-markdown"
  | "markdown";

export type MessagingTextCapabilities = {
  maxLength: number;
  /** Full approval proposals can span messages; controls appear only after all chunks. */
  supportsApprovalContinuation?: boolean;
  /** A rich approval card may have a smaller limit than an ordinary message. */
  maxApprovalLength?: number;
  encoding: MessagingTextEncoding;
  markdownDialect: MessagingMarkdownDialect;
  supportsCodeBlocks: boolean;
  supportsBold: boolean;
  supportsItalic: boolean;
  supportsLinks: boolean;
  supportsInlineCode: boolean;
  maxCaptionLength?: number;
  supportsMessageEdit: boolean;
};

/**
 * Inbound attachment capabilities — what we accept from the user. Read by
 * the desktop attachment processor when normalizing user-uploaded files
 * before they reach the agent.
 */
export type MessagingAttachmentCapabilities = {
  maxAttachmentCount?: number;
  maxDownloadBytes?: number;
  supportsDownload: boolean;
};

/**
 * Outbound attachment capabilities — what we can deliver to the user.
 *
 * Read by generic artifact producers such as Plan/Review surface delivery:
 * the agent artifact can ride out as a Markdown file attachment with a
 * truncated inline preview when the provider supports upload, or as an
 * inline-only fallback for text-only providers and oversized artifacts.
 */
export type MessagingOutboundAttachmentCapabilities = {
  maxUploadBytes?: number;
  supportsFileUpload: boolean;
  supportsImageUpload: boolean;
  supportsRemoteImageUrl: boolean;
};

export type MessagingConversationInputCapabilities = {
  /**
   * The adapter sets `botMention: true` on inbound text/media events that
   * explicitly mention the bot. Response-mode filtering may only offer or
   * enforce `mention_only` when this capability is true.
   */
  reportsBotMention?: boolean;
  /**
   * Shared conversations require an explicit bot mention before the platform
   * delivers messages to the adapter.
   */
  sharedConversationRequiresMention?: boolean;
  sharedConversationMentionInstruction?: string;
  sharedConversationStatusLine?: string;
};

/**
 * One person, bot, or app as the platform's own directory describes them.
 *
 * Deliberately the same field set as `MessagingInboundEvent["actor"]` so a
 * sender observed in a conversation and a sender found in the directory are
 * interchangeable to callers — the automation editor merges both into one list.
 */
export type MessagingDirectoryActor = {
  platformUserId: string;
  displayName?: string;
  username?: string;
  isBot?: boolean;
};

/**
 * Whether a provider can answer "who exists here?" beyond the actors we have
 * already observed. Providers that cannot (no directory endpoint, or one whose
 * scope we do not request) simply omit this, and callers fall back to the
 * senders they have seen.
 */
export type MessagingDirectoryCapabilities = {
  supportsActorSearch: boolean;
  /**
   * Operator-facing name for the source, e.g. "Slack directory". Shown as a
   * section heading so people understand where a suggestion came from and why
   * it might include someone who has never posted.
   */
  actorSearchLabel?: string;
};

export type MessagingDirectorySearchRequest = {
  /** Free-text query. An empty query asks for a reasonable default page. */
  query: string;
  /** Bias results toward members of this conversation when supported. */
  conversationId?: string;
  limit?: number;
};

export type MessagingDirectorySearchResult = {
  actors: MessagingDirectoryActor[];
  /**
   * True when the provider had more matches than `limit`. Callers surface this
   * as "keep typing to narrow" rather than implying the list is exhaustive.
   */
  truncated?: boolean;
};

export type MessagingCapabilityProfile = {
  /** Action/button capabilities. Omit for text-only providers (e.g., Signal). */
  actions?: MessagingActionCapabilities;
  text: MessagingTextCapabilities;
  conversationInput?: MessagingConversationInputCapabilities;
  /**
   * Directory lookup. Omit for providers with no searchable directory; callers
   * must degrade to observed senders rather than showing an empty search.
   */
  directory?: MessagingDirectoryCapabilities;
  /** Inbound attachment limits — read by the desktop attachment processor. */
  inboundAttachments?: MessagingAttachmentCapabilities;
  /**
   * Outbound attachment limits — read by Plan/Review artifact producers and
   * any future generic surfaces that can choose between file upload and text.
   */
  outboundAttachments?: MessagingOutboundAttachmentCapabilities;
};

const DEFAULT_TEXT_MODE_PAGE_SIZE = 20;
const DEFAULT_MAX_PAGE_SIZE = 8;

export function capabilityProfilePageSize(
  profile: MessagingCapabilityProfile,
  navActionCount: number,
  maxPageSize?: number,
): number {
  if (!profile.actions) {
    return DEFAULT_TEXT_MODE_PAGE_SIZE;
  }
  const available = profile.actions.maxActions - navActionCount;
  if (available <= 0) {
    // Nav buttons consume the entire action budget; no room for items.
    // Caller should fall back to text-only rendering.
    return 0;
  }
  const cap = maxPageSize ?? DEFAULT_MAX_PAGE_SIZE;
  return Math.min(available, cap);
}

/**
 * Returns true if the profile supports interactive actions and has at least
 * `minActions` slots available. Producers own the policy for what "enough
 * actions" means for their surface (e.g., status card needs ≥3, picker ≥2).
 */
export function capabilityProfileSupportsActionCount(
  profile: MessagingCapabilityProfile,
  minActions: number,
): boolean {
  if (!profile.actions) {
    return false;
  }
  return profile.actions.maxActions >= minActions;
}

/**
 * Apply a profile's action constraints to a producer-generated action list:
 *   1. Truncate label text to `actions.maxLabelLength` if the action would
 *      otherwise exceed it.
 *   2. If there are more actions than `actions.maxActions`, drop the
 *      lowest-priority ones (see `truncateActionsByPriority`).
 *
 * If the profile has no `actions` capability (text-only provider), returns
 * an empty array — the caller is expected to fall back to text rendering.
 *
 * Generic over `T extends MessagingSurfaceAction` so callers passing
 * discriminated subtypes (e.g., `MessagingApprovalDecision`,
 * `MessagingChoice`) get back the same subtype rather than the base.
 */
export function applyActionCapabilityLimits<T extends MessagingSurfaceAction>(
  actions: T[],
  profile: MessagingCapabilityProfile | undefined,
): T[] {
  if (!profile) {
    return actions;
  }
  if (!profile.actions) {
    return [];
  }
  const max = profile.actions.maxActions;
  const labelLimit = profile.actions.maxLabelLength;
  const limited = actions.length > max
    ? truncateActionsByPriority(actions, max)
    : actions;
  return limited.map((action) => {
    if (action.label.length <= labelLimit) {
      return action;
    }
    return { ...action, label: truncateMessagingLabel(action.label, labelLimit) };
  });
}

/**
 * Truncate a label/string to fit a character limit, appending an ellipsis
 * (`…`) when truncation occurs. Use for action labels, picker option text,
 * or anywhere a producer needs to fit text into a `maxLabelLength` budget.
 */
export function truncateMessagingLabel(label: string, limit: number): string {
  if (limit <= 1 || label.length <= limit) {
    return label.slice(0, limit);
  }
  // Reserve one character for an ellipsis marker so the truncation is visible.
  return `${label.slice(0, limit - 1)}…`;
}

export function truncateActionsByPriority<T extends MessagingSurfaceAction>(
  actions: T[],
  maxActions: number,
): T[] {
  if (actions.length <= maxActions) {
    return actions;
  }
  const indexed = actions.map((action, index) => ({ action, index }));
  indexed.sort((left, right) => {
    const lp = left.action.priority ?? Number.POSITIVE_INFINITY;
    const rp = right.action.priority ?? Number.POSITIVE_INFINITY;
    if (lp !== rp) {
      return lp - rp;
    }
    return left.index - right.index;
  });
  const keptIndices = new Set(indexed.slice(0, maxActions).map((entry) => entry.index));
  return actions.filter((_, index) => keptIndices.has(index));
}

export type MessagingCallbackHandleStore = {
  /** Atomically remove a matching nonce, retaining the handle for controller lookups. */
  consumeCallbackNonce?(id: string, nonce: string): Promise<boolean>;
  resolveCallbackHandle(params: {
    actorId: string;
    channel: MessagingChannelRef;
    handle: string;
    nonce?: string;
    now?: number;
  }): Promise<MessagingCallbackHandleRecord | undefined>;
  upsertCallbackHandle(
    callbackHandle: MessagingCallbackHandleRecord,
  ): Promise<MessagingCallbackHandleRecord>;
};

/** An authenticated provider account that can carry a DM pairing token in a link. */
export type MessagingDmPairingAddress = {
  accountId: string;
  linkForToken(token: string): string;
};

export type MessagingProviderSetupStore<State> = {
  /** Run setup exclusively for this account, durably recording each ownership change. */
  withAccount<Result>(
    accountId: string,
    run: (state: State, save: (next: State) => Promise<void>, assertCurrent: () => void) => Promise<Result>,
  ): Promise<Result>;
};

/* -----------------------------------------------------------------
 * Credential validation (Settings → Connection test)
 * -----------------------------------------------------------------
 *
 * Each messaging provider package exports a top-level
 * `validateCredentials(config) -> MessagingCredentialValidationResult`
 * function. The desktop main process dispatches to the right provider
 * via dynamic import keyed on `MessagingChannelKind`, so the
 * orchestration layer stays channel-neutral and provider SDKs stay
 * isolated to their own package.
 *
 * The probe MUST be non-disruptive — no polling started, no gateway
 * connected, no message sent. Telegram uses `grammy.Bot.api.getMe()`,
 * Discord uses `discord.js.REST.get(Routes.oauth2CurrentApplication())`. Both are
 * stateless REST calls that don't change adapter state.
 *
 * The result carries only public identity (bot username, account
 * name) — never the credential. Errors are clipped so the renderer
 * never shows a giant stack trace.
 *
 * See `docs/messaging-adapter-contract.md` § "Credential validation"
 * for the per-adapter contract.
 */
export type MessagingCredentialValidationStatus =
  /** Probe succeeded; account info is populated. */
  | "ok"
  /** Probe ran but the platform rejected the credential. */
  | "failed"
  /** No credential supplied. The dispatch layer normally short-circuits
   *  before reaching the provider, but providers MAY return this
   *  defensively if their config arrives empty. */
  | "unset";

export type MessagingCredentialValidationResult = {
  status: MessagingCredentialValidationStatus;
  /** Round-trip duration in ms, measured by the provider. */
  durationMs: number;
  /** Wall-clock ms when the probe finished. */
  testedAt: number;
  /** Public identity: bot username, account name, etc.
   *  Always already-public information; never a secret. */
  account?: string;
  /** Stable account identifier returned by the provider's authenticated probe. */
  providerAccountId?: string;
  /** Short human-readable detail for the test row sub-line.
   *  e.g. host, library version. */
  detail?: string;
  /** Failure detail when `status === "failed"`. Truncated by the
   *  provider to ≤ 240 chars so the renderer never surfaces a giant
   *  stack trace. */
  errorMessage?: string;
};

/** Maximum length of `errorMessage` returned from
 *  `validateCredentials`. Providers MUST clip to this length. */
export const MESSAGING_CREDENTIAL_VALIDATION_ERROR_LIMIT = 240;

/** Telegram-shaped probe input — just the bot token. */
export type TelegramCredentialValidationConfig = {
  botToken: string;
};

/** Discord-shaped probe input — just the bot token. */
export type DiscordCredentialValidationConfig = {
  botToken: string;
};

/** Mattermost-shaped probe input — bot token plus the server URL the
 *  probe should target. The provider hits `<serverUrl>/api/v4/users/me`
 *  with the bot token to confirm both the URL and the token. */
export type MattermostCredentialValidationConfig = {
  botToken: string;
  serverUrl: string;
};

/** Slack-shaped probe input — bot token plus the Socket Mode app-level
 *  token. `auth.test` proves the bot identity; `apps.connections.open`
 *  proves the xapp- token can open Socket Mode. */
export type SlackCredentialValidationConfig = {
  botToken: string;
  appToken?: string;
};

/* -----------------------------------------------------------------
 * Contact identity lookup (Settings → authorized contact rows)
 * -----------------------------------------------------------------
 *
 * Each provider package may export a top-level
 * `resolveContact(config, request) -> MessagingContactLookupResult`
 * function. The desktop main process dispatches to the right provider
 * via dynamic import, keeping provider SDKs out of the renderer and
 * desktop orchestration layer.
 *
 * The lookup is best-effort and read-only. Platform APIs can only
 * resolve identities the bot is allowed to see: Telegram Bot API
 * `getChat`, Discord REST `GET /users/{id}` / `GET /guilds/{id}`,
 * and Mattermost REST `GET /api/v4/users/{id}`.
 */
export type MessagingContactLookupKind =
  | "user"
  | "supergroup"
  | "guild"
  | "workspace"
  | "channel";

export type MessagingContactLookupRequest = {
  id: string;
  kind: MessagingContactLookupKind;
};

export type MessagingContactLookupStatus =
  | "ok"
  | "failed"
  | "not_found"
  | "unset"
  | "unsupported";

export type MessagingContactLookupResult = {
  status: MessagingContactLookupStatus;
  id: string;
  displayName?: string;
  handle?: string;
  detail?: string;
  errorMessage?: string;
};

/**
 * Helper providers can use to clip an error message to the contract
 * limit. Trims whitespace, replaces a tail with an ellipsis when over
 * the cap.
 */
export function clipMessagingValidationError(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= MESSAGING_CREDENTIAL_VALIDATION_ERROR_LIMIT) {
    return trimmed;
  }
  return `${trimmed.slice(0, MESSAGING_CREDENTIAL_VALIDATION_ERROR_LIMIT - 1)}…`;
}
