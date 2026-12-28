// Messaging primitives that live in @pwragent/shared because shared internals
// (e.g. settings) need them. Everything else messaging-related — intents,
// surfaces, capability profile, attachments, callbacks — lives in
// @pwragent/messaging-interface, which re-exports these primitives so
// consumers see a single canonical type set.

import type {
  AppServerBackendKind,
  ThreadIdentifier,
} from "./normalized-app-server";
import type { FederatedThreadRef, FederationTarget } from "./federation";

export const MESSAGING_TOOL_UPDATE_MODES = [
  "show_none",
  "show_less",
  "show_some",
  "show_more",
  "show_all",
] as const;

export type MessagingToolUpdateMode = (typeof MESSAGING_TOOL_UPDATE_MODES)[number];
export const DEFAULT_DEVELOPMENT_WORKING_UPDATES_MODE: MessagingToolUpdateMode = "show_some";

export const MESSAGING_BINDING_TARGET_KINDS = ["thread", "agent_thread"] as const;

export type MessagingBindingTargetKind =
  (typeof MESSAGING_BINDING_TARGET_KINDS)[number];

export function isMessagingBindingTargetKind(
  value: unknown,
): value is MessagingBindingTargetKind {
  return (
    typeof value === "string" &&
    MESSAGING_BINDING_TARGET_KINDS.includes(value as MessagingBindingTargetKind)
  );
}

export function normalizeMessagingBindingTargetKind(
  value: unknown,
): MessagingBindingTargetKind {
  return isMessagingBindingTargetKind(value) ? value : "thread";
}

// String-literal primitives duplicated locally so shared/contracts/navigation.ts
// can describe MessagingThreadBindingSummary without importing
// @pwragent/messaging-interface (that would create a dependency
// cycle since messaging-interface depends on @pwragent/shared).
// Keeping these in lockstep with messaging-interface's copy is
// trivial — both are string-literal unions with no behavior.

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

export type MessagingConversationKind = "dm" | "channel" | "thread" | "topic";

export type MessagingDeliveryScopeKind =
  | "global"
  | "dm"
  | "group"
  | "channel"
  | "thread"
  | "topic"
  | "route"
  | "workspace"
  | "server"
  | "custom";

export type MessagingDeliveryScopeBudget = {
  limit: number;
  intervalMs: number;
  reserved?: number;
  /** Minimum spacing between capacity-consuming intents in this scope. */
  minSpacingMs?: number;
  /** Count stream previews against ordinary capacity. A discarded preview made no provider request. */
  countStreamPartials?: boolean;
};

export type MessagingDeliveryScope = {
  platform: MessagingChannelKind;
  id: string;
  kind: MessagingDeliveryScopeKind;
  label?: string;
  parentId?: string;
  /**
   * The provider rate-limit bucket this scope shares with other scopes, such
   * as every conversation of one bot account. A rate limit reported with
   * `appliesTo: "bucket"` cools off every scope with the same platform and
   * `bucketId`.
   */
  bucketId?: string;
  budget?: MessagingDeliveryScopeBudget;
};

type MessagingDegradationBase = {
  key: string;
  message?: string;
  scope?: MessagingDeliveryScope;
  startedAt: number;
};

export type MessagingRateLimitedDegradationReason = MessagingDegradationBase & {
  kind: "rate-limited";
  retryAfterMs?: number;
  expiresAt: number;
};

export type MessagingReconnectingDegradationReason = MessagingDegradationBase & {
  kind: "reconnecting";
  attemptCount?: number;
  lastFailureReason?: string;
  /**
   * Wall-clock ms of the next attempt, when this app plans it. The platform
   * is then `errored`, not `degraded`: nothing is connected meanwhile. It
   * stays on this machine, whose clock it was read from.
   */
  nextAttemptAt?: number;
};

export type MessagingMissingPermissionDegradationReason = MessagingDegradationBase & {
  kind: "missing-permission";
  bindingId?: string;
  permission?: string;
};

export type MessagingWarningDegradationReason = MessagingDegradationBase & {
  kind: "warning";
  expiresAt?: number;
};

export type MessagingDegradationReason =
  | MessagingRateLimitedDegradationReason
  | MessagingReconnectingDegradationReason
  | MessagingMissingPermissionDegradationReason
  | MessagingWarningDegradationReason;

/**
 * Health/lifecycle state for a single configured messaging platform.
 *   - `enabled`   adapter started successfully and is currently listening
 *   - `degraded` adapter is connected but temporarily constrained
 *   - `suspended` configured but stopped (user toggled messaging off)
 *   - `errored`   the adapter failed to start, or hit a fatal runtime error
 *   - `unknown`   we know the platform is configured but haven't observed
 *                 a transition yet (initial-load / pre-start state)
 */
export type MessagingPlatformHealth =
  | "enabled"
  | "degraded"
  | "suspended"
  | "errored"
  | "unknown";

/**
 * Snapshot of one platform's current state. Renderer holds an array
 * (one per configured platform) and updates it from
 * `MessagingPlatformStatusEvent`s.
 */
export type MessagingPlatformStatus = {
  platform: MessagingChannelKind;
  health: MessagingPlatformHealth;
  /** Wall-clock ms when the health last changed. */
  changedAt: number;
  /** Startup/config application rejected; survives cleanup suspension. */
  startupFailure?: boolean;
  /** Public identity observed at adapter startup, e.g. bot username. */
  account?: string;
  /** Short public detail for the identity, e.g. API host or workspace. */
  detail?: string;
  /** Human-readable failure reason for the UI tooltip and durable notice. */
  reason?: string;
  /** Transient provider/runtime reasons that make an enabled platform degraded. */
  degradationReasons?: MessagingDegradationReason[];
  /**
   * Wall-clock ms of the last sent or received message that the
   * runtime told us about. Used to keep the activity dot blinking for
   * a short tail (~2s) after the last event.
   */
  lastActivityAt?: number;
};

/**
 * Optional scoping for the platform-status read. A remote federationTarget
 * routes the read to the owning instance so a federation window renders the
 * peer's messaging state instead of this machine's.
 */
export type GetMessagingPlatformStatusesRequest = {
  federationTarget?: FederationTarget;
};

export type MessagingPlatformStatusEvent =
  | {
      kind: "connection-health-changed";
      platform: "telegram";
      connectionId: string;
      at: number;
    }
  | {
      kind: "health-changed";
      platform: MessagingChannelKind;
      health: MessagingPlatformHealth;
      account?: string;
      detail?: string;
      reason?: string;
      startupFailure?: boolean;
      degradationReasons?: MessagingDegradationReason[];
      at: number;
    }
  | {
      kind: "activity";
      platform: MessagingChannelKind;
      at: number;
    };

/** Persisted messaging activity log row. Capped per-platform with FIFO eviction. */
export type MessagingActivityKind =
  | "inbound-routed"
  | "inbound-rejected"
  | "inbound-ignored"
  | "pairing"
  | "outbound"
  | "binding"
  | "diagnostic"
  | "policy";

/**
 * Where an activity entry originated: a messaging platform, or the desktop
 * app itself. `"desktop"` covers rows produced by local-operator actions
 * (e.g. `policy` rows for Access Control edits that aren't scoped to one
 * platform); platform-scoped rows keep their real channel kind.
 */
export type MessagingActivityOrigin = MessagingChannelKind | "desktop";

export type MessagingActivityEntry = {
  id: number;
  platform: MessagingActivityOrigin;
  kind: MessagingActivityKind;
  /** Backend the entry routed to / from, if known. */
  backend?: AppServerBackendKind;
  /** Remote thread target for federation-routed messaging activity. */
  federatedThread?: FederatedThreadRef;
  threadId?: ThreadIdentifier;
  bindingId?: string;
  conversationId?: string;
  conversationTitle?: string;
  actorId?: string;
  actorDisplayName?: string;
  summary: string;
  createdAt: number;
  /**
   * Free-form bag of fields the row remembers without growing dedicated
   * columns. Renderer may show these in the activity detail panel;
   * consumers must treat the shape as opaque (current keys include
   * `eventId`, `eventKind`, `conversationKind`, `actorUsername`,
   * `actorIsBot`, plus any caller-provided extras).
   */
  payload?: Record<string, unknown>;
};

export type ListMessagingActivityRequest = {
  /** Most recent first. Default 100, capped at 500. */
  limit?: number;
  /** When set, only entries strictly newer than `sinceId` are returned. */
  sinceId?: number;
};

export type ListMessagingActivityResponse = {
  entries: MessagingActivityEntry[];
};

export type MessagingPlatformActivitySummary = {
  platform: MessagingChannelKind;
  /** Most recent inbound request observed for this provider. */
  lastRequestAt?: number;
  /** Most recent outbound response sent through this provider. */
  lastResponseAt?: number;
};

export type GetMessagingActivitySummaryResponse = {
  summaries: MessagingPlatformActivitySummary[];
};

/**
 * Unbind one conversation from the thread whose chip it is. Each field's
 * route to a peer owner is in `UNBIND_MESSAGING_THREAD_FIELD_POLICY`.
 */
export type UnbindMessagingThreadRequest = {
  connectionId?: string;
  bindingId: string;
  /**
   * The thread the chip was on. When present, only a binding that thread's
   * row shows is revoked. A peer owner requires it.
   */
  backend?: AppServerBackendKind;
  threadId?: ThreadIdentifier;
  /**
   * A peer's thread: its owner holds the binding and revokes it. A peer's
   * window may omit it, since main routes that window's requests to the
   * peer it fronts.
   */
  federationTarget?: FederationTarget;
};

export type UnbindMessagingThreadResponse = {
  /**
   * True when the binding existed and was revoked. False means it was
   * already gone on the instance that holds it.
   */
  revoked: boolean;
  /** Echoed for client-side cache eviction. */
  bindingId: string;
};

/**
 * Clear the per-binding Working Updates selection so bound conversations
 * inherit the profile default for their thread kind again.
 */
export type ResetMessagingToolUpdateBindingsRequest = {
  targetKind: MessagingBindingTargetKind;
};

export type ResetMessagingToolUpdateBindingsResponse = {
  /** Number of active bindings whose explicit Working Updates selection cleared. */
  bindingCount: number;
};

export type DesktopMessagingDefaultAgentScope =
  | {
      kind: "profile";
    }
  | {
      kind: "provider";
      platform: MessagingChannelKind;
    }
  | {
      kind: "workspace";
      platform: MessagingChannelKind;
      workspaceId: string;
    }
  | {
      kind: "parent";
      platform: MessagingChannelKind;
      conversationId: string;
    }
  | {
      kind: "conversation";
      platform: MessagingChannelKind;
      conversation: {
        id: string;
        kind: MessagingConversationKind;
        parentId?: string;
        parentConversationId?: string;
        parentConversationParentId?: string;
        workspaceId?: string;
        title?: string;
        parentTitle?: string;
        ancestorTitle?: string;
      };
    };

export type DesktopMessagingAgentRouteTarget = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  label: string;
  backendLabel: string;
  backendAvailable: boolean;
  available: boolean;
};

export type DesktopMessagingDefaultAgentRoute = {
  assignmentId: string;
  scope: DesktopMessagingDefaultAgentScope;
  target: DesktopMessagingAgentRouteTarget;
  toolUpdateMode?: MessagingToolUpdateMode;
  createdAt: number;
  updatedAt: number;
};

export type DesktopMessagingBindingRoute = {
  bindingId: string;
  connectionId?: string;
  platform: MessagingChannelKind;
  conversation: {
    id: string;
    kind: MessagingConversationKind;
    title?: string;
    parentTitle?: string;
    ancestorTitle?: string;
  };
  target: {
    backend?: AppServerBackendKind;
    backendLabel?: string;
    backendAvailable?: boolean;
    threadId: ThreadIdentifier;
    label: string;
    kind: MessagingBindingTargetKind;
  };
  createdAt: number;
  updatedAt: number;
};

export type DesktopMessagingObservedSurface = {
  platform: MessagingChannelKind;
  conversation: {
    id: string;
    kind: MessagingConversationKind;
    parentId?: string;
    parentConversationId?: string;
    parentConversationParentId?: string;
    workspaceId?: string;
    title?: string;
    parentTitle?: string;
    ancestorTitle?: string;
  };
  firstSeenAt: number;
  lastSeenAt: number;
};

export type ListMessagingRoutesResponse = {
  defaultAgents: DesktopMessagingDefaultAgentRoute[];
  bindings: DesktopMessagingBindingRoute[];
  eligibleAgents: DesktopMessagingAgentRouteTarget[];
  observedSurfaces: DesktopMessagingObservedSurface[];
};

export type SetMessagingDefaultAgentRequest = {
  assignmentId?: string;
  scope: DesktopMessagingDefaultAgentScope;
  target: {
    backend: AppServerBackendKind;
    threadId: ThreadIdentifier;
  };
  /** `null` clears an existing override; omitted preserves it when editing. */
  toolUpdateMode?: MessagingToolUpdateMode | null;
};

export type SetMessagingDefaultAgentResponse = {
  assignmentId: string;
};

export type ClearMessagingDefaultAgentRequest = {
  assignmentId: string;
};

export type ClearMessagingDefaultAgentResponse = {
  assignmentId: string;
  cleared: boolean;
};

export type SetMessagingEnabledRequest = {
  enabled: boolean;
};

export type SetMessagingEnabledResponse = {
  /** Effective runtime state after the toggle. */
  enabled: boolean;
  /** True when this process cannot use saved messaging as-is. */
  overridden: boolean;
  /** Human-readable explanation of the launch override, when applicable. */
  overrideReason?: string;
  /** Effective runtime-disabled reason after the toggle, when applicable. */
  disabledReason?: string;
  disabledReasonKind?:
    | "explicit_override"
    | "lease_held"
    | "no_runnable_adapters"
    | "runtime_stopped"
    | "startup_error"
    | "saved_disabled";
  leaseHolder?: {
    instanceId: string;
    processId?: number;
    cwdHint?: string;
    startedAt?: number;
  };
};

export type MessagingPairingScope = "user_dm" | "bucket" | "user_in_group" | "observed";

export type MessagingPairingStatus =
  | "pending"
  | "observed"
  | "approved"
  | "rejected"
  | "expired"
  | "consumed";

export type MessagingPairingObservedActor = {
  id: string;
  displayName?: string;
  phoneNumber?: string;
  username?: string;
};

export type MessagingPairingObservedChat = {
  id: string;
  kind: MessagingConversationKind;
  title?: string;
  parentId?: string;
  parentTitle?: string;
  ancestorTitle?: string;
  bucketId?: string;
};

export type MessagingPairingEntry = {
  connectionId?: string;
  id: string;
  platform: MessagingChannelKind;
  instanceId: string;
  scope: MessagingPairingScope;
  status: MessagingPairingStatus;
  generatedAt: number;
  expiresAt: number;
  observedAt?: number;
  observedActor?: MessagingPairingObservedActor;
  observedChat?: MessagingPairingObservedChat;
  failureReason?: string;
  /**
   * Approval targets that have already been applied for this observed
   * request. Lets the settings UI show which of user / channel / team
   * are done and keep the request card visible for the remaining ones
   * (Slack "approve user, then channel, then team" flow).
   */
  approvedTargets?: MessagingPairingApprovalTarget[];
};

export type GenerateMessagingPairingTokenRequest = {
  platform: MessagingChannelKind;
  connectionId?: string;
  instanceId?: string;
  scope: MessagingPairingScope;
  ttlMs?: number;
};

export type GenerateMessagingPairingTokenResponse = {
  entry: MessagingPairingEntry;
  message: string;
  token: string;
  expiresAt: number;
  dmLink?: { url: string; qrImage: string };
};

export type ListMessagingPairingRequestsRequest = {
  platform?: MessagingChannelKind;
  connectionId?: string;
  includeResolved?: boolean;
};

export type ListMessagingPairingRequestsResponse = {
  entries: MessagingPairingEntry[];
};

export type MessagingPairingApprovalTarget = "actor" | "conversation" | "team";

export type ApproveMessagingPairingRequest = {
  entryId: string;
  connectionId?: string;
  target?: MessagingPairingApprovalTarget;
  /**
   * When `false`, apply the approval but keep the request `observed` so
   * additional targets can be approved from the same card. Defaults to
   * consuming the request (the historical behavior).
   */
  consume?: boolean;
};

export type ApproveMessagingPairingResponse = {
  entry: MessagingPairingEntry;
  added: boolean;
};

export type TelegramPairingGrantKind = "users" | "supergroups";

export type RevokeTelegramPairingGrantRequest = {
  accountId: string;
  connectionId?: string;
  kind: TelegramPairingGrantKind;
  contactId: string;
};

export type RejectMessagingPairingRequest = {
  entryId: string;
  connectionId?: string;
};

export type RejectMessagingPairingResponse = {
  entry: MessagingPairingEntry;
};

/**
 * A compact, bounded view of a single inbound message, surfaced live to the
 * Automations editor so an operator can see which recent messages their
 * trigger filter would match. Providers that support it backfill recent
 * conversation history when the preview opens (marked `origin: "history"`);
 * everything else is captured going-forward while the preview is open.
 */
export type InboundPreviewMessage = {
  connectionId?: string;
  conversationKind?: MessagingConversationKind;
  isDirectMessage?: boolean;
  parentConversationId?: string;
  parentConversationParentId?: string;
  id: string;
  provider: MessagingChannelKind;
  conversationId: string;
  parentId?: string;
  receivedAt: number;
  /**
   * Absent for live-captured messages. History rows can be arbitrarily old —
   * a quiet channel's "recent 15" may reach back months — so the editor
   * shows their age instead of letting stale posts read as live traffic.
   */
  origin?: "history";
  actor: {
    platformUserId: string;
    displayName?: string;
    isBot?: boolean;
  };
  text: string;
};

/**
 * One candidate sender for the Automations filter picker.
 *
 * `source` records where the suggestion came from, because that is what tells
 * an operator whether an absent name means "hasn't posted here" or "isn't in
 * this workspace" — the picker groups by it rather than showing one flat list.
 */
export type MessagingSenderSuggestion = {
  platformUserId: string;
  displayName?: string;
  username?: string;
  isBot?: boolean;
  source: "conversation" | "automation_runs" | "directory";
};

export type SearchMessagingSendersRequest = {
  provider: MessagingChannelKind;
  /** The named connection to search. Absent searches the original route only. */
  connectionId?: string;
  conversationId?: string;
  /** Restrict past-run suggestions to one automation's history. */
  automationId?: string;
  query: string;
  limit?: number;
};

export type SearchMessagingSendersResponse = {
  suggestions: MessagingSenderSuggestion[];
  /**
   * False when the provider has no searchable directory (or we lack the
   * scope). The picker uses this to explain that results are limited to
   * senders already observed, instead of implying nobody matched.
   */
  directorySupported: boolean;
  /** Operator-facing name for the directory section, e.g. "Slack directory". */
  directoryLabel?: string;
  /** The provider had more directory matches than were returned. */
  directoryTruncated?: boolean;
};

export type StartInboundPreviewRequest = {
  connectionId?: string;
  conversationKind?: MessagingConversationKind;
  recipientUserId?: string;
  subscriptionId: string;
  provider: MessagingChannelKind;
  conversationId: string;
  parentId?: string;
};

export type StartInboundPreviewResponse = {
  ok: boolean;
  historySupported?: boolean;
};

export type StopInboundPreviewRequest = {
  subscriptionId: string;
};

/**
 * Known sub-conversations (Telegram forum topics) within a group, so the
 * Automations editor can offer a topic picker by name instead of asking the
 * operator to paste a numeric topic id. Backed by the managed-topic registry.
 */
export type ListInboundTopicsRequest = {
  provider: MessagingChannelKind;
  /** The named connection whose topics to list. Absent lists the original route's. */
  connectionId?: string;
  groupId: string;
};

export type InboundTopicOption = {
  id: string;
  title: string;
};

export type ListInboundTopicsResponse = {
  topics: InboundTopicOption[];
};

/**
 * The conversations one Telegram bot may watch or reply to, for the
 * Automations editor. Absent `connectionId` reads the original bot's route; a
 * named connection never borrows the original bot's audience.
 */
export type ListTelegramConnectionConversationsRequest = {
  connectionId?: string;
};

export type TelegramConnectionConversation = {
  id: string;
  displayName?: string;
};

export type ListTelegramConnectionConversationsResponse = {
  /**
   * `missing`: the connection was removed (or, for the original route, the
   * profile has no original bot). `disabled`: it is turned off. `offline`: it
   * is enabled but not running in this PwrAgent instance.
   */
  status: "available" | "missing" | "disabled" | "offline";
  supergroups: TelegramConnectionConversation[];
  users: TelegramConnectionConversation[];
};
