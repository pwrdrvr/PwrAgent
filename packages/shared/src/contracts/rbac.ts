import type { MessagingChannelKind } from "./messaging";
import type { MutateThreadToolArgs } from "./thread-tools";
import { isForgeWriteToolName } from "./forge-agent-tools";

/**
 * Additive RBAC for messaging-platform actors (issue #260).
 *
 * This module is the single source of truth for the permission catalog, the
 * built-in role definitions, and the pure permission-resolution engine. It
 * lives in `@pwragent/shared` so BOTH the desktop main process (which enforces
 * per-action capability checks) and the renderer (which draws the Access
 * Control graph) import ONE implementation without a dependency-boundary
 * violation — shared is the leaf everyone may depend on.
 *
 * The model, in one paragraph: permissions are atomic capability IDs; roles
 * bundle them; actors and buckets attach to roles per messaging platform. An
 * actor's effective permissions are the UNION of every role reachable from
 * every attachment that matches. There are no deny rules (strictly additive,
 * AWS-IAM style). An actor that matches no permission-granting role is
 * default-denied.
 *
 * RBAC is a SECOND authorization layer that composes with — and never replaces
 * — the provider admission gate (e.g. Slack's `authorizeInbound`). The provider
 * gate answers "may this actor reach the bot at all"; RBAC answers "what may an
 * admitted actor do".
 */

// ---------------------------------------------------------------------------
// Permission catalog
// ---------------------------------------------------------------------------

/**
 * Stable atomic capability IDs. These are contractually load-bearing: once
 * shipped, a permission ID must not change meaning, because it is persisted in
 * custom role definitions under `[messaging.rbac]` in the per-profile
 * `config.toml`. Add new IDs; never repurpose old ones. The catalog is
 * documented for operators in `docs/messaging-rbac.md` — update it when
 * adding a permission.
 */
export type MessagingPermissionId =
  // Baseline conversational — the floor a Limited Chat User keeps.
  | "message.reply"
  | "elicitation.answer"
  // Session / thread control.
  | "thread.status.view"
  | "thread.resume"
  | "thread.new"
  | "thread.detach"
  | "thread.monitor"
  // Per-thread settings mutations (non-full-access).
  | "thread.settings.model"
  | "thread.settings.reasoning"
  | "thread.settings.fast_mode"
  | "thread.settings.tool_updates"
  | "thread.settings.streaming"
  | "thread.settings.response_mode"
  | "thread.settings.permissions_mode"
  | "thread.settings.execution_mode"
  | "thread.settings.name"
  | "thread.settings.skills"
  // Turn control.
  | "thread.control.stop"
  | "thread.control.compact"
  | "thread.control.handoff"
  | "thread.control.archive"
  | "thread.control.organize"
  | "thread.control.schedule"
  // Mid-turn interactive surfaces.
  | "approval.respond.default"
  | "approval.respond.escalation"
  // Agent-driven dynamic tools ("manage this instance" surface). These let the
  // AGENT — acting for the messaging user — reach BEYOND the bound thread, so
  // they are a distinct privilege from operating one's own thread. Gating them
  // prevents unintended cross-thread information disclosure and privilege
  // escalation (e.g. a chat user asking the agent to search every thread or
  // inject a message into another thread).
  | "tools.thread_inspection"
  | "tools.thread_orchestration"
  | "tools.instance_management"
  | "tools.instance_lifecycle"
  | "tools.messaging_profile_settings"
  // Publishes as the operator's GitHub or GitLab account: pull and merge requests, comments,
  // reviews, issues and merges through PwrAgent's own forge tools.
  | "tools.forge_write"
  // Escalation-equivalent — near-complete control of the host. Danger.
  | "thread.execution.full_access"
  // Federation SCOPE. Orthogonal to every permission above: those say WHAT an
  // actor may do, this says WHERE. Required in addition to the action's own
  // permission whenever the target thread lives on another instance.
  | "federation.remote_control";

export type MessagingPermissionDanger = "med" | "high";

export type MessagingPermissionGroup =
  | "conversation"
  | "session"
  | "settings"
  | "control"
  | "interactive"
  | "tools"
  | "danger";

export type MessagingPermissionDescriptor = {
  id: MessagingPermissionId;
  /** Short human label for the Access Control UI. */
  label: string;
  /** One-line description shown under the label. */
  description: string;
  group: MessagingPermissionGroup;
  danger?: MessagingPermissionDanger;
};

/**
 * The full permission catalog, in display order. Drives the permissions column
 * of the Access Control graph and the drift-guard test. Keep in sync with
 * `MessagingPermissionId`.
 */
export const MESSAGING_PERMISSION_CATALOG: readonly MessagingPermissionDescriptor[] = [
  {
    id: "message.reply",
    label: "Reply to the agent",
    description: "Send a plain message turn to a bound thread.",
    group: "conversation",
  },
  {
    id: "elicitation.answer",
    label: "Answer questions",
    description: "Respond to the agent's elicitation prompts.",
    group: "conversation",
  },
  {
    id: "thread.status.view",
    label: "View thread status",
    description: "Read the binding status card and transcript.",
    group: "session",
  },
  {
    id: "thread.resume",
    label: "Resume a thread",
    description: "Attach this conversation to an existing thread.",
    group: "session",
  },
  {
    id: "thread.new",
    label: "Start a new thread",
    description: "Open a new thread from a project.",
    group: "session",
  },
  {
    id: "thread.detach",
    label: "Detach a thread",
    description: "Unbind this conversation from its thread.",
    group: "session",
  },
  {
    id: "thread.monitor",
    label: "Monitor threads",
    description: "Watch recent threads once per minute.",
    group: "session",
  },
  {
    id: "thread.settings.model",
    label: "Change model",
    description: "Set the thread's model.",
    group: "settings",
  },
  {
    id: "thread.settings.reasoning",
    label: "Change reasoning effort",
    description: "Set the thread's reasoning effort.",
    group: "settings",
  },
  {
    id: "thread.settings.fast_mode",
    label: "Toggle fast mode",
    description: "Trade quality for speed on the thread.",
    group: "settings",
  },
  {
    id: "thread.settings.tool_updates",
    label: "Change tool-update mode",
    description: "Set how tool activity streams.",
    group: "settings",
  },
  {
    id: "thread.settings.streaming",
    label: "Change streaming mode",
    description: "Set how responses stream.",
    group: "settings",
  },
  {
    id: "thread.settings.response_mode",
    label: "Change response mode",
    description:
      "Set whether the bot answers every message or only when mentioned.",
    group: "settings",
  },
  {
    id: "thread.settings.permissions_mode",
    label: "Change permissions mode",
    description: "Switch the sandbox/default permissions mode (non-full-access).",
    group: "settings",
  },
  {
    id: "thread.settings.execution_mode",
    label: "Change execution mode",
    description: "Switch the sandbox/network execution mode (non-full-access).",
    group: "settings",
  },
  {
    id: "thread.settings.name",
    label: "Rename thread",
    description: "Sync the thread name to the conversation.",
    group: "settings",
  },
  {
    id: "thread.settings.skills",
    label: "Manage skills",
    description: "Change the thread's enabled skills.",
    group: "settings",
  },
  {
    id: "thread.control.stop",
    label: "Stop a turn",
    description: "Interrupt the running turn.",
    group: "control",
  },
  {
    id: "thread.control.compact",
    label: "Compact a thread",
    description: "Compact the thread's context.",
    group: "control",
  },
  {
    id: "thread.control.handoff",
    label: "Hand off a thread",
    description: "Move a thread between local/worktree/branches.",
    group: "control",
  },
  {
    id: "thread.control.archive",
    label: "Archive a thread",
    description:
      "Archive a thread and remove the worktrees PwrAgent created for it, or restore an archived one.",
    group: "control",
    danger: "med",
  },
  {
    id: "thread.control.organize",
    label: "Pin and mark read",
    description: "Pin or unpin a thread, and mark it read or unread.",
    group: "control",
  },
  {
    id: "thread.control.schedule",
    label: "Schedule messages",
    description:
      "Queue a message to the bound thread for later, list or cancel the queue, and let the agent schedule its own follow-up.",
    group: "control",
  },
  {
    id: "approval.respond.default",
    label: "Respond to approvals",
    description: "Approve or deny non-escalation approval requests.",
    group: "interactive",
  },
  {
    id: "approval.respond.escalation",
    label: "Respond to escalations",
    description: "Approve or deny network / exec / filesystem escalations.",
    group: "interactive",
    danger: "med",
  },
  {
    id: "tools.thread_inspection",
    label: "Agent: inspect threads",
    description:
      "Let the agent search and read OTHER threads (search_threads, read_thread, thread status, PRs).",
    group: "tools",
    danger: "med",
  },
  {
    id: "tools.thread_orchestration",
    label: "Agent: orchestrate threads",
    description:
      "Let the agent inject messages into other threads, hand off tasks, and attach directories.",
    group: "tools",
    danger: "med",
  },
  {
    id: "tools.instance_management",
    label: "Agent: manage this instance",
    description:
      "Let the agent manage PwrAgent itself and inspect automations (manage_pwragent).",
    group: "tools",
    danger: "med",
  },
  {
    id: "tools.instance_lifecycle",
    label: "Agent: update and restart PwrAgent",
    description:
      "Allow a designated Agent to check, download, install, restart or stop its local PwrAgent instance for an authenticated actor.",
    group: "tools",
    danger: "high",
  },
  {
    id: "tools.messaging_profile_settings",
    label: "Agent: change the Development Working Updates default",
    description:
      "Let the agent read and change the local profile's Working Updates default for bound Development threads.",
    group: "tools",
    danger: "med",
  },
  {
    id: "tools.forge_write",
    label: "Agent: change GitHub and GitLab",
    description:
      "Let the agent open and edit pull requests, merge requests and issues, comment, review and merge as the operator's GitHub or GitLab account.",
    group: "tools",
    danger: "med",
  },
  {
    id: "thread.execution.full_access",
    label: "Codex Full Access",
    description:
      "Select or resume into full-access execution — near-complete control of the host.",
    group: "danger",
    danger: "high",
  },
  {
    id: "federation.remote_control",
    label: "Reach other instances",
    description:
      "Browse and drive threads that live on federated peers, not just this machine.",
    group: "danger",
    danger: "high",
  },
];

/** Every permission ID, in catalog order. */
export const ALL_MESSAGING_PERMISSIONS: readonly MessagingPermissionId[] =
  MESSAGING_PERMISSION_CATALOG.map((descriptor) => descriptor.id);

// ---------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------

export type RbacRoleDefinition = {
  /** Stable ID. Built-in IDs are reserved; custom roles must not reuse them. */
  id: string;
  name: string;
  description?: string;
  /** Built-in roles are code constants, never persisted. */
  builtIn: boolean;
  /** True when the role includes an escalation-equivalent permission. */
  danger?: boolean;
  permissions: MessagingPermissionId[];
};

/** Reserved built-in role IDs. */
export const RBAC_BUILT_IN_ROLE_IDS = {
  admin: "admin",
  powerUser: "power_user",
  powerUserTools: "power_user_tools",
  chatUser: "chat_user",
  limitedChatUser: "limited_chat_user",
} as const;

/**
 * Whether a role's permission set makes it escalation-equivalent. A role that
 * can select full access or control the app lifecycle must carry the danger marker (drives
 * the danger badge + the mandatory two-factor grant acknowledgment).
 */
export function roleIsDangerous(
  permissions: readonly MessagingPermissionId[],
): boolean {
  return permissions.includes("thread.execution.full_access") || permissions.includes("tools.instance_lifecycle");
}

/**
 * Whether `roleId` is a reserved built-in id.
 *
 * Built-in roles are code constants, never persisted, and `allRoles()` lists
 * them BEFORE custom roles — so a persisted role reusing a built-in id would
 * win the `roleById` map in `resolveEffectivePermissions` and silently
 * redefine that built-in (e.g. a hand-edited `chat_user` granting full
 * access). The IPC path already refuses to write reserved ids; the store uses
 * this to drop them on READ too, so hand-edited config can't shadow a
 * built-in. Callers that surface the drop should say which ids were ignored
 * rather than failing the whole policy — the built-in still resolves
 * correctly, only the impostor is discarded.
 */
export function isBuiltInRbacRoleId(roleId: string): boolean {
  return (Object.values(RBAC_BUILT_IN_ROLE_IDS) as string[]).includes(roleId);
}

/**
 * Power User: everything a thread operator needs EXCEPT approving escalations
 * and selecting full access. Enumerated explicitly (not computed) so a newly
 * added permission is opt-in for Power User rather than silently granted.
 */
const POWER_USER_PERMISSIONS: MessagingPermissionId[] = [
  "message.reply",
  "elicitation.answer",
  "thread.status.view",
  "thread.resume",
  "thread.new",
  "thread.detach",
  "thread.monitor",
  "thread.settings.model",
  "thread.settings.reasoning",
  "thread.settings.fast_mode",
  "thread.settings.tool_updates",
  "thread.settings.streaming",
  "thread.settings.response_mode",
  "thread.settings.permissions_mode",
  "thread.settings.execution_mode",
  "thread.settings.name",
  "thread.settings.skills",
  "thread.control.stop",
  "thread.control.compact",
  "thread.control.handoff",
  "thread.control.organize",
  "thread.control.schedule",
  "approval.respond.default",
];

/**
 * Power User + Tools: a Power User who is ALSO trusted to let the agent reach
 * beyond the bound thread (search/read/orchestrate other threads, manage the
 * instance). Kept separate from Power User so granting the cross-thread/agent
 * surface is a deliberate choice, not the default for anyone who can drive a
 * thread.
 */
const POWER_USER_TOOLS_PERMISSIONS: MessagingPermissionId[] = [
  ...POWER_USER_PERMISSIONS,
  "tools.thread_inspection",
  "tools.thread_orchestration",
  "tools.instance_management",
  "tools.forge_write",
];

const CHAT_USER_PERMISSIONS: MessagingPermissionId[] = [
  "message.reply",
  "elicitation.answer",
  "thread.status.view",
];

const LIMITED_CHAT_USER_PERMISSIONS: MessagingPermissionId[] = [
  "message.reply",
  "elicitation.answer",
];

/**
 * Built-in roles. Admin is computed as the WHOLE catalog so it never silently
 * loses a newly added capability; the others are explicit lists so new
 * permissions are opt-in for them.
 */
export const BUILT_IN_ROLES: readonly RbacRoleDefinition[] = [
  {
    id: RBAC_BUILT_IN_ROLE_IDS.admin,
    name: "Admin",
    description: "Full capability, including Codex Full Access.",
    builtIn: true,
    danger: true,
    permissions: [...ALL_MESSAGING_PERMISSIONS],
  },
  {
    id: RBAC_BUILT_IN_ROLE_IDS.powerUser,
    name: "Power User",
    description:
      "Start, resume, and control threads and their settings. No full access, no escalation approvals.",
    builtIn: true,
    permissions: POWER_USER_PERMISSIONS,
  },
  {
    id: RBAC_BUILT_IN_ROLE_IDS.powerUserTools,
    name: "Power User + Tools",
    description:
      "Power User, plus letting the agent search/read/orchestrate other threads and manage the instance.",
    builtIn: true,
    permissions: POWER_USER_TOOLS_PERMISSIONS,
  },
  {
    id: RBAC_BUILT_IN_ROLE_IDS.chatUser,
    name: "Chat User",
    description: "Chat with mounted threads and answer questions. Read-only otherwise.",
    builtIn: true,
    permissions: CHAT_USER_PERMISSIONS,
  },
  {
    id: RBAC_BUILT_IN_ROLE_IDS.limitedChatUser,
    name: "Limited Chat User",
    description: "Reply and answer questions only. No control buttons.",
    builtIn: true,
    permissions: LIMITED_CHAT_USER_PERMISSIONS,
  },
];

// ---------------------------------------------------------------------------
// Subjects + attachments
// ---------------------------------------------------------------------------

/**
 * A bucket subject represents a whole set of admitted-but-unnamed actors that a
 * Slack access mode lets in:
 *   - `channel_any_user`     → `channelUserAccessMode: "any_channel_user"`
 *   - `dm_any_workspace_user`→ `dmAccessMode: "any_workspace_user"`
 */
export type RbacBucketKind = "channel_any_user" | "dm_any_workspace_user";

export type RbacSubject =
  | { kind: "actor"; platform: MessagingChannelKind; actorId: string }
  | {
      kind: "bucket";
      platform: MessagingChannelKind;
      bucket: RbacBucketKind;
      /** Optional: narrow a channel bucket to a single conversation id. */
      scopeId?: string;
    };

/** One subject → roles edge. Additive: a subject may hold several roles. */
export type RbacAttachment = {
  subject: RbacSubject;
  roleIds: string[];
  /**
   * Optional friendly label for the UI (e.g. the actor's display name at the
   * time the attachment was made). Not load-bearing for resolution.
   */
  displayName?: string;
};

// ---------------------------------------------------------------------------
// Resolution engine (pure)
// ---------------------------------------------------------------------------

/**
 * Which bucket admission path (if any) admitted this actor. The desktop
 * controller derives this from the provider gate outcome so the resolver knows
 * whether a bucket attachment is eligible to match.
 */
export type RbacAdmittedVia = {
  channelBucket?: boolean;
  dmBucket?: boolean;
};

export type RbacResolveInput = {
  platform: MessagingChannelKind;
  actorId: string;
  conversationId?: string;
  admittedVia?: RbacAdmittedVia;
  /** Built-in ∪ custom roles, resolved by the caller. */
  roles: readonly RbacRoleDefinition[];
  attachments: readonly RbacAttachment[];
};

export type RbacResolution = {
  permissions: Set<MessagingPermissionId>;
  /** Distinct role IDs that matched and resolved to a definition. */
  roleIds: string[];
  /** The subjects (named actor and/or buckets) that matched. */
  matchedSubjects: RbacSubject[];
  /** True when no permission is granted — default-deny. */
  rejected: boolean;
};

function subjectMatches(
  subject: RbacSubject,
  input: RbacResolveInput,
): boolean {
  if (subject.platform !== input.platform) {
    return false;
  }
  if (subject.kind === "actor") {
    return subject.actorId === input.actorId;
  }
  // Bucket: only eligible when the actor was actually admitted via that path.
  if (subject.bucket === "channel_any_user") {
    if (!input.admittedVia?.channelBucket) {
      return false;
    }
    if (subject.scopeId !== undefined) {
      return subject.scopeId === input.conversationId;
    }
    return true;
  }
  if (subject.bucket === "dm_any_workspace_user") {
    return Boolean(input.admittedVia?.dmBucket);
  }
  return false;
}

/**
 * Resolve an actor's effective permissions. Pure — no I/O, no clock, no
 * randomness. The union of every role reachable from every matching subject.
 * Default-deny: an actor matching no permission-granting role gets an empty set
 * and `rejected: true`.
 */
export function resolveEffectivePermissions(
  input: RbacResolveInput,
): RbacResolution {
  const roleById = new Map<string, RbacRoleDefinition>();
  for (const role of input.roles) {
    const existing = roleById.get(role.id);
    if (existing?.builtIn && !role.builtIn) {
      continue;
    }
    roleById.set(role.id, role);
  }

  const permissions = new Set<MessagingPermissionId>();
  const matchedRoleIds = new Set<string>();
  const matchedSubjects: RbacSubject[] = [];

  for (const attachment of input.attachments) {
    if (!subjectMatches(attachment.subject, input)) {
      continue;
    }
    matchedSubjects.push(attachment.subject);
    for (const roleId of attachment.roleIds) {
      const role = roleById.get(roleId);
      if (!role) {
        continue;
      }
      matchedRoleIds.add(role.id);
      for (const permission of role.permissions) {
        permissions.add(permission);
      }
    }
  }

  return {
    permissions,
    roleIds: [...matchedRoleIds],
    matchedSubjects,
    rejected: permissions.size === 0,
  };
}

// ---------------------------------------------------------------------------
// Action → permission lookup tables (shared by enforcement + render-time
// filtering so the two can never drift).
// ---------------------------------------------------------------------------

/**
 * Command verb → required permission. `help` is intentionally absent (ungated:
 * it only explains the command surface and helps a user understand what they
 * lack). `agent` shares the `resume` permission — it is the agent-thread
 * variant of the same browse-and-bind capability.
 *
 * Keyed by plain string (not the desktop `MessagingCommandVerb` union) so this
 * leaf module stays free of any desktop dependency; the desktop verb union is a
 * string subtype, so call sites still type-check. The drift-guard test lives in
 * the desktop package, which can import the real catalog and assert coverage.
 */
const COMMAND_VERB_PERMISSIONS: Record<string, MessagingPermissionId> = {
  resume: "thread.resume",
  agent: "thread.resume",
  new: "thread.new",
  // Both halves of the scheduling surface: `/schedule` queues a message for
  // the bound thread, `/scheduled` lists and cancels the queue.
  schedule: "thread.control.schedule",
  scheduled: "thread.control.schedule",
  status: "thread.status.view",
  todos: "thread.status.view",
  continue: "message.reply",
  review: "message.reply",
  // `/p` sends a saved prompt to the bound thread as a message.
  p: "message.reply",
  detach: "thread.detach",
  monitor: "thread.monitor",
};

export function permissionForCommandVerb(
  verb: string,
): MessagingPermissionId | undefined {
  return Object.hasOwn(COMMAND_VERB_PERMISSIONS, verb)
    ? COMMAND_VERB_PERMISSIONS[verb]
    : undefined;
}

/**
 * Status-card / handoff / questionnaire action id → required permission.
 *
 * Every `status:*` and `handoff:*` action a binding status card can render is
 * mapped here. The full-access nuance for `status:set-permissions` /
 * `status:set-runtime-mode` (requiring `thread.execution.full_access` when the
 * TARGET is full-access) is handled at the enforcement call site, not here —
 * this table returns the baseline settings permission.
 *
 * Approval actions are deliberately NOT in this table: they split between
 * `approval.respond.default` and `approval.respond.escalation` based on the
 * pending request, so the controller resolves them explicitly.
 */
export const STATUS_ACTION_PERMISSIONS: Record<string, MessagingPermissionId> = {
  "status:refresh": "thread.status.view",
  "status:todos": "thread.status.view",
  "status:model": "thread.settings.model",
  "status:set-model": "thread.settings.model",
  "status:reasoning": "thread.settings.reasoning",
  "status:set-reasoning": "thread.settings.reasoning",
  "status:fast": "thread.settings.fast_mode",
  "status:tool-updates": "thread.settings.tool_updates",
  "status:set-tool-updates": "thread.settings.tool_updates",
  "status:streaming": "thread.settings.streaming",
  "status:response-mode": "thread.settings.response_mode",
  "status:set-response-mode": "thread.settings.response_mode",
  "status:permissions": "thread.settings.permissions_mode",
  "status:set-permissions": "thread.settings.permissions_mode",
  "status:runtime-mode": "thread.settings.execution_mode",
  "status:set-runtime-mode": "thread.settings.execution_mode",
  "status:sync-name": "thread.settings.name",
  "status:skills": "thread.settings.skills",
  "status:detach": "thread.detach",
  "status:compact": "thread.control.compact",
  "status:stop": "thread.control.stop",
  "status:handoff": "thread.control.handoff",
  // As for mutate_thread's lock fields: a lock parks the thread for someone
  // else's work, and only who may hand a thread off may park it.
  "status:lock": "thread.control.handoff",
};

/**
 * Resolve any button/callback action id to its required permission for
 * render-time filtering. Returns `undefined` for actions that are ungated here
 * (help/cancel/nav) or handled specially (approvals). Prefix rules:
 *   - `command:<verb>` → command table
 *   - `status:*`       → status table
 *   - `handoff:*`      → `thread.control.handoff`
 *   - `questionnaire:*`→ `elicitation.answer`
 */
export function permissionForActionId(
  actionId: string,
): MessagingPermissionId | undefined {
  if (actionId.startsWith("command:")) {
    return permissionForCommandVerb(actionId.slice("command:".length));
  }
  if (actionId === "claude:continue-session" || actionId === "review:summary:start") {
    return "message.reply";
  }
  if (actionId.startsWith("handoff:")) {
    return "thread.control.handoff";
  }
  if (actionId.startsWith("questionnaire:")) {
    return "elicitation.answer";
  }
  // Model submenu navigation carries the entry button's permission, including
  // callbacks delivered before an actor's model-settings access was revoked.
  if (actionId.startsWith("status:model:")) {
    return "thread.settings.model";
  }
  // Every skills sub-action (select / remove / paging / search) is gated on the
  // same permission as the `status:skills` entry button, so the sub-nav can't
  // be driven — or drift ungated — by an actor who can't open the browser.
  if (actionId.startsWith("skills:")) {
    return "thread.settings.skills";
  }
  // Pinned to-do navigator actions: read/paging stays on status view; closing
  // cards requires organize; pre-dispatch config and dispatch map to the
  // matching thread/tool permissions.
  if (actionId.startsWith("todo:")) {
    return permissionForTodoActionId(actionId);
  }
  return Object.hasOwn(STATUS_ACTION_PERMISSIONS, actionId)
    ? STATUS_ACTION_PERMISSIONS[actionId]
    : undefined;
}

function permissionForTodoActionId(
  actionId: string,
): MessagingPermissionId | undefined {
  switch (actionId) {
    case "todo:blockers":
    case "todo:prev":
    case "todo:next":
    case "todo:refresh":
    case "todo:back":
    case "todo:config:back":
    case "todo:full-access:cancel":
      return "thread.status.view";
    case "todo:item:complete":
    case "todo:dismiss":
    case "todo:done":
      return "thread.control.organize";
    case "todo:config:provider":
    case "todo:config:set-provider":
    case "todo:config:model":
    case "todo:config:set-model":
      return "thread.settings.model";
    case "todo:config:reasoning":
    case "todo:config:set-reasoning":
      return "thread.settings.reasoning";
    case "todo:config:speed":
    case "todo:config:set-speed":
      return "thread.settings.fast_mode";
    case "todo:config:machine":
    case "todo:config:set-machine":
      return "federation.remote_control";
    case "todo:config:access":
    case "todo:config:set-access":
      return "thread.settings.execution_mode";
    case "todo:config:work-mode":
    case "todo:config:set-work-mode":
    case "todo:config:placement":
    case "todo:config:set-placement":
    case "todo:dispatch:start_thread":
    case "todo:reconcile:start_thread":
      return "thread.new";
    case "todo:dispatch:send_message":
      return "tools.thread_orchestration";
    case "todo:dispatch:merge_pull_request":
    case "todo:dispatch:add_forge_hands_off_rule":
      return "tools.forge_write";
    // A review, or marking a held prerequisite done, resumes the card's own thread.
    case "todo:dispatch:start_review":
    case "todo:dispatch:mark_dependency_done":
      return "message.reply";
    case "todo:full-access:accept":
    case "todo:full-access:dismiss":
      return "thread.execution.full_access";
    default:
      if (actionId.startsWith("todo:config:model:")) {
        return "thread.settings.model";
      }
      return "thread.status.view";
  }
}

/**
 * The dynamic-tool categories the agent can invoke on the desktop (matching the
 * dispatch in the backend registry). These execute for BOTH the Codex and Grok
 * backends through the same request chokepoint.
 */
export type MessagingDynamicToolCategory =
  | "automation_inspection"
  | "thread_inspection"
  | "forge"
  | "app_management"
  | "thread_orchestration"
  | "messaging_context"
  | "federation_placement"
  | "mcp_connections"
  | "star_map";

/**
 * Map a dynamic-tool call to the permission a messaging-originated turn must
 * hold for the agent to run it. Returns `undefined` for tools that are always
 * allowed (they can't reach beyond the current conversation).
 *
 * The gate is category-level EXCEPT where a tool doesn't fit its catalog:
 *   - thread_inspection is READ-ONLY → `tools.thread_inspection` (search / read /
 *     status). Writes in that catalog are re-homed:
 *       · `mutate_thread` returns `undefined` here — it changes thread settings
 *         (model, reasoning, fast mode, rename, execution mode) and is gated
 *         PER FIELD via `permissionsForThreadMutation`, at parity with the
 *         status-card buttons (including the Full Access danger gate).
 *       · `attach_thread_pull_request` and `detach_thread_pull_request` manage
 *         PR attachments alongside `watch_thread_pull_request` → `tools.thread_inspection`.
 *       · `mark_project_read` changes seen state → `thread.control.organize`.
 *       · `manage_thread_reactions` inspects/edits emoji reactions →
 *         `thread.control.organize`.
 *       · `schedule_follow_up` queues a later turn on the calling thread →
 *         `thread.control.schedule`, as `/schedule` and `/scheduled` do.
 *       · `notify_operator` raises a notice for the operator now or later,
 *         stored as a scheduled action on the calling thread →
 *         `thread.control.schedule`.
 *       · `apply_thread_maintenance` archives threads and removes checkouts →
 *         `thread.control.archive`. `scan_thread_maintenance` reads only, and
 *         `open_thread_maintenance` only shows a dialog on this machine, so
 *         both stay on `tools.thread_inspection`.
 *   - forge: reads → `tools.thread_inspection`; writes (pull requests,
 *     comments, reviews, issues, merge) → `tools.forge_write`.
 *   - thread_orchestration → `tools.thread_orchestration` (inject messages, handoff, attach dirs)
 *   - app_management / automation_inspection → `tools.instance_management`
 *   - messaging_context: `get_current_messaging_surface` is benign (ungated);
 *     `rename_current_messaging_conversation` changes the current surface name
 *     → `thread.settings.name`;
 *     `send_private_response` is also ungated (terminal private text);
 *     `send_messaging_file` delivers a local file to the current surface →
 *     `message.reply`; `attach_thread_here` binds a conversation to a thread
 *     → `thread.resume`.
 */
export function permissionForDynamicTool(
  category: MessagingDynamicToolCategory,
  tool: string,
): MessagingPermissionId | undefined {
  switch (category) {
    case "thread_inspection":
      if (tool === "handle_pending_thread_messages") return "tools.thread_orchestration";
      if (tool === "rename_current_thread") {
        return "thread.settings.name";
      }
      if (tool === "mark_project_read" || tool === "manage_thread_reactions") {
        return "thread.control.organize";
      }
      if (tool === "apply_thread_maintenance") {
        return "thread.control.archive";
      }
      if (tool === "mutate_thread" || tool === "mutate_threads") {
        // Handled per-field by permissionsForThreadMutation (args-aware).
        return undefined;
      }
      if (tool === "schedule_follow_up") {
        // The agent's own `/schedule`: the same permission as the command.
        return "thread.control.schedule";
      }
      if (tool === "notify_operator") {
        // A notice the operator gets now or later, as a scheduled action on
        // the calling thread: the follow-up's permission.
        return "thread.control.schedule";
      }
      if (tool === "attach_thread_pull_request" || tool === "detach_thread_pull_request") {
        return "tools.thread_inspection";
      }
      return "tools.thread_inspection";
    case "forge":
      return isForgeWriteToolName(tool) ? "tools.forge_write" : "tools.thread_inspection";
    case "thread_orchestration":
      if (tool === "register_thread_worktree") return "thread.control.archive";
      return "tools.thread_orchestration";
    case "federation_placement":
      return tool === "create_instance_thread" ? "thread.new" : "tools.thread_inspection";
    case "automation_inspection":
    case "app_management":
    case "mcp_connections":
      return "tools.instance_management";
    case "messaging_context":
      if (tool === "get_messaging_working_updates_default" || tool === "set_messaging_working_updates_default") {
        return "tools.messaging_profile_settings";
      }
      if (tool === "rename_current_messaging_conversation") {
        return "thread.settings.name";
      }
      if (tool === "attach_thread_here" || tool === "attach_thread_to_surface") {
        return "thread.resume";
      }
      if (tool === "list_messaging_surfaces") {
        return "tools.thread_inspection";
      }
      if (tool === "send_messaging_file" || tool === "list_messaging_attachments" || tool === "export_messaging_attachment") {
        return "message.reply";
      }
      return undefined;
    case "star_map":
      return "tools.thread_inspection";
    default:
      return undefined;
  }
}

/**
 * The mutating fields of a `mutate_thread` call — derived from the tool's own
 * arg type (minus the non-mutating envelope fields) so the two CANNOT drift.
 * Add a new mutable field to `MutateThreadToolArgs` and the
 * `THREAD_MUTATION_FIELD_PERMISSIONS` map below fails to compile until you gate
 * it, closing the "new field ships ungated" hazard.
 *
 * The omitted fields SELECT the thread or control execution rather than change
 * thread state, so they carry no per-field permission of their own:
 *   - `backend` / `threadId` / `dryRun` / `waitForCleanup` — plain envelope /
 *     execution control (`waitForCleanup` is only accepted with `archive: true`,
 *     which already requires `thread.control.archive`).
 *   - `instanceId` / `includeRemote` — federation targeting. `includeRemote`
 *     defaults to TRUE, so a messaging-originated `mutate_thread` already
 *     resolves across connected peers unless the caller opts out. Which
 *     *fields* may change is gated below; whether the target may live on
 *     ANOTHER INSTANCE is a separate axis this catalog does not yet model —
 *     see the federation-scope gap noted in `docs/messaging-rbac.md`. Gating a
 *     selector as if it were a mutation would be the wrong shape; the scope
 *     needs its own permission, checked where the remote target is resolved.
 */
export type ThreadMutationFields = Omit<
  MutateThreadToolArgs,
  "backend" | "threadId" | "dryRun" | "waitForCleanup" | "instanceId" | "includeRemote"
>;

/**
 * Compile-time exhaustiveness guard: every mutable field accepted by
 * `mutate_threads` must exist in `ThreadMutationFields` so RBAC per-field
 * permission checks can never silently miss a newly added bulk mutation field.
 */
type BulkThreadMutationFields = Omit<
  import("./thread-tools").MutateThreadsToolArgs,
  "targets" | "dryRun" | "waitForCleanup" | "includeRemote"
>;
type AssertBulkFieldsSubsetOfSingle = keyof BulkThreadMutationFields extends keyof ThreadMutationFields
  ? true
  : never;
const _assertBulkThreadMutationFieldsMapped: AssertBulkFieldsSubsetOfSingle = true;
void _assertBulkThreadMutationFieldsMapped;

type ThreadMutationFieldRule = (value: unknown) => MessagingPermissionId[];

/**
 * Every mutable field → the permission(s) it requires, at parity with the
 * status-card buttons. `Record<keyof ThreadMutationFields, ...>` makes this
 * exhaustive: a new field added to `MutateThreadToolArgs` is a compile error
 * here until mapped. `executionMode: "full-access"` double-gates on the
 * escalation-equivalent danger permission, mirroring the controller.
 */
const THREAD_MUTATION_FIELD_PERMISSIONS: Record<
  keyof ThreadMutationFields,
  ThreadMutationFieldRule
> = {
  title: () => ["thread.settings.name"],
  model: () => ["thread.settings.model"],
  serviceTier: () => ["thread.settings.model"],
  reasoningEffort: () => ["thread.settings.reasoning"],
  fastMode: () => ["thread.settings.fast_mode"],
  executionMode: (value) =>
    value === "full-access"
      ? ["thread.settings.execution_mode", "thread.execution.full_access"]
      : ["thread.settings.execution_mode"],
  // Relinking a thread to another checkout is the status card's Move to
  // Project, which that card gates on handoff.
  projectPath: () => ["thread.control.handoff"],
  // Both directions: a restore brings back worktrees an archive removed.
  archive: () => ["thread.control.archive"],
  pinned: () => ["thread.control.organize"],
  unread: () => ["thread.control.organize"],
  // A lock refuses every turn on the thread, the operator's included, and
  // exists to park a thread whose worktree went to another agent. That is a
  // handoff decision, not organizing, so it takes the handoff permission.
  locked: () => ["thread.control.handoff"],
  lockNote: () => ["thread.control.handoff"],
  settled: () => ["thread.control.organize"],
  // Grouping is sidebar organization, like a pin.
  parentThreadId: () => ["thread.control.organize"],
  parentBackend: () => ["thread.control.organize"],
  detachFromParent: () => ["thread.control.organize"],
};

/**
 * The permissions a `mutate_thread` call requires — the union of the per-field
 * rules for every field it actually sets. The caller must require the actor to
 * hold ALL returned permissions.
 */
/**
 * Whether dynamic-tool arguments EXPLICITLY reach for another instance.
 *
 * The federation-aware thread tools (`search_threads`, `get_thread_status`,
 * `read_thread`, `mutate_thread`, …) all accept `instanceId` (target a named
 * peer) and `includeRemote` (widen resolution beyond this machine). When either
 * is set deliberately, the call needs `federation.remote_control` on top of the
 * tool's own permission.
 *
 * KNOWN LIMIT: `includeRemote` DEFAULTS to true at the resolution layer, so a
 * call that simply omits it can still land on a peer's thread. We cannot prove
 * that here — this check is synchronous and pre-resolution, and the id alone
 * doesn't say which instance owns it. Closing the ambient case belongs at the
 * resolution site, which is why the bind/status/reply chokepoints in the
 * controller gate on the RESOLVED binding rather than trusting this alone.
 */
export function toolArgsTargetRemoteInstance(
  args: Record<string, unknown> | null | undefined,
): boolean {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return false;
  }
  const instanceId = Object.hasOwn(args, "instanceId") ? args.instanceId : undefined;
  if (typeof instanceId === "string" && instanceId.trim().length > 0) {
    return true;
  }
  if (Object.hasOwn(args, "targets") && Array.isArray(args.targets)) {
    for (const target of args.targets) {
      if (!target || typeof target !== "object" || Array.isArray(target)) continue;
      const targetRecord = target as Record<string, unknown>;
      const targetInstanceId = Object.hasOwn(targetRecord, "instanceId")
        ? targetRecord.instanceId
        : undefined;
      if (typeof targetInstanceId === "string" && targetInstanceId.trim().length > 0) {
        return true;
      }
    }
  }
  return Object.hasOwn(args, "includeRemote") && args.includeRemote === true;
}

export function permissionsForThreadMutation(
  args: Record<string, unknown> | null | undefined,
): MessagingPermissionId[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return [];
  }
  const required = new Set<MessagingPermissionId>();
  for (const field of Object.keys(
    THREAD_MUTATION_FIELD_PERMISSIONS,
  ) as (keyof ThreadMutationFields)[]) {
    if (!Object.hasOwn(args, field)) continue;
    const value = args[field];
    if (value === undefined) continue;
    for (const permission of THREAD_MUTATION_FIELD_PERMISSIONS[field](value)) {
      required.add(permission);
    }
  }
  return [...required];
}

// ---------------------------------------------------------------------------
// Persisted policy shape + IPC contracts
// ---------------------------------------------------------------------------

/**
 * The RBAC policy as persisted per-profile under `[messaging.rbac]` in
 * `config.toml` (custom roles + attachments only; built-in roles are code
 * constants). `enforced` gates the whole system: when false (or when the
 * policy is absent entirely), the controller runs in legacy-compatible mode
 * where every admitted actor is implicitly Admin.
 */
export type RbacPolicy = {
  policyVersion: number;
  enforced: boolean;
  /** Custom roles only. */
  roles: RbacRoleDefinition[];
  attachments: RbacAttachment[];
};

export const RBAC_POLICY_VERSION = 1;

export function emptyRbacPolicy(): RbacPolicy {
  return {
    policyVersion: RBAC_POLICY_VERSION,
    enforced: false,
    roles: [],
    attachments: [],
  };
}

/** Read the full policy (built-in ∪ custom roles + attachments + catalog). */
export type ReadRbacPolicyResponse = {
  enforced: boolean;
  /** Built-in roles first, then custom. */
  roles: RbacRoleDefinition[];
  attachments: RbacAttachment[];
  permissionCatalog: readonly MessagingPermissionDescriptor[];
  /**
   * True when RBAC data exists on disk but could not be parsed, so the store
   * failed closed: enforcement locked ON with zero attachments (every actor
   * default-denied). The pane surfaces a repair callout instead of showing a
   * puzzlingly empty enforced graph.
   */
  failClosed?: boolean;
  /**
   * Reserved built-in role ids found on persisted roles and discarded on read
   * (a hand-edit trying to redefine a built-in). Present only when non-empty;
   * the pane warns so the drop is visible rather than silent.
   */
  ignoredReservedRoleIds?: string[];
};

export type WriteRbacRoleRequest = {
  role: RbacRoleDefinition;
  /**
   * Required when the role includes `thread.execution.full_access`: the
   * operator must type the confirmation phrase. Enforced main-side.
   */
  fullAccessAcknowledgment?: string;
};

export type WriteRbacRoleResponse = {
  ok: boolean;
  error?: string;
};

export type DeleteRbacRoleRequest = { roleId: string };
export type DeleteRbacRoleResponse = { ok: boolean; error?: string };

export type WriteRbacAttachmentRequest = {
  attachment: RbacAttachment;
};
export type WriteRbacAttachmentResponse = { ok: boolean; error?: string };

export type DeleteRbacAttachmentRequest = {
  subject: RbacSubject;
};
export type DeleteRbacAttachmentResponse = { ok: boolean; error?: string };

export type SetRbacEnforcedRequest = {
  enforced: boolean;
  /** When enabling for the first time, seed from these synthesized attachments. */
  synthesizedAttachments?: RbacAttachment[];
};
export type SetRbacEnforcedResponse = { ok: boolean; error?: string };

/**
 * A subject PwrAgent already knows about from its messaging config: every
 * authorized actor per platform, plus the wide bucket subjects that a Slack
 * access mode opens. Feeds the Actors column of the graph and the attachment
 * editor without the operator having to type IDs.
 */
export type RbacKnownSubject = {
  subject: RbacSubject;
  displayName?: string;
  /** True for the wide bucket subjects (any-channel-user / any-workspace DM). */
  bucket?: boolean;
};

export type ReadRbacKnownSubjectsResponse = {
  subjects: RbacKnownSubject[];
};

/** A fully-resolved edge for the visualizer: which subject reaches which permission via which role. */
export type RbacGraphEdge = {
  subject: RbacSubject;
  roleId: string;
  permission: MessagingPermissionId;
};

export type ResolveRbacGraphResponse = {
  edges: RbacGraphEdge[];
  /** Subjects that hold no permission-granting role (default-deny terminals). */
  rejectedSubjects: RbacSubject[];
};

/** The typed phrase an operator must enter to add full access to a custom role. */
export const RBAC_FULL_ACCESS_ACKNOWLEDGMENT_PHRASE =
  "I understand this gives the actor near-complete control of this machine";
