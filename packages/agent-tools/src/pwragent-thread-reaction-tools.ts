import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import type { FederationInstanceId } from "@pwragent/shared/contracts/federation";
import {
  isAppServerBackendKind,
  NAVIGATION_REACTION_MAX_LENGTH,
} from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ManageThreadReactionsToolArgs,
  PwrAgentThreadInspectionRequest,
  PwrAgentThreadInspectionResponse,
  ThreadReactionToolAction,
} from "@pwragent/shared/contracts/thread-tools";
import {
  MAX_THREAD_REACTIONS,
  normalizeThreadReactionEmoji,
  type ThreadReactionMutation,
} from "@pwragent/shared/thread-reactions";
import type {
  AgentToolDefinition,
  AgentToolDispatchResult,
} from "./agent-tool-definition.js";
import {
  agentToolFailure,
  agentToolSuccess,
} from "./agent-tool-definition.js";

export const PWRAGENT_THREAD_REACTION_TOOL_NAME = "manage_thread_reactions" as const;

export const PWRAGENT_THREAD_REACTION_ACTIONS: readonly ThreadReactionToolAction[] = [
  "get",
  "add",
  "remove",
  "set",
  "clear",
];

const THREAD_REACTION_ACTION_SET: ReadonlySet<string> = new Set(
  PWRAGENT_THREAD_REACTION_ACTIONS,
);

const ALLOWED_ARG_KEYS: ReadonlySet<string> = new Set([
  "action",
  "backend",
  "threadId",
  "instanceId",
  "includeRemote",
  "emoji",
  "emojis",
  "dryRun",
]);

export const PWRAGENT_THREAD_REACTION_TOOL_DESCRIPTION =
  "Read, add, remove, replace, or clear emoji reactions on a PwrAgent thread (for example, marking a thread with 👀 for a bug hunt or 🚀 for a review). "
  + "Omit backend and threadId to target the current thread. Pass instanceId for a known remote peer, or omit it to check locally first and resolve connected peers unless includeRemote is false. "
  + "Use action get to inspect current reactions, add to append emoji, remove to drop specific emoji, set to replace the entire list (or [] to clear), and clear to remove all reactions. "
  + `Pass a single Unicode emoji in emoji or an ordered array in emojis (at most ${MAX_THREAD_REACTIONS} unique emoji per thread; variation-selector variants like ❤ and ❤️ count as one). `
  + "Use dryRun true to preview without writing.";

export const PWRAGENT_THREAD_REACTION_TOOL_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: [...PWRAGENT_THREAD_REACTION_ACTIONS],
      description:
        "get reads current reactions; add appends emoji; remove drops listed emoji; set replaces the full reaction list; clear removes all reactions.",
    },
    backend: {
      type: "string",
      description:
        "Backend that owns the target thread. Defaults to the invoking thread's backend.",
    },
    threadId: {
      type: "string",
      description:
        "Target thread id. Defaults to the invoking thread id. Required when instanceId names a remote peer.",
    },
    instanceId: {
      type: "string",
      description:
        "Federation instance that owns the thread. Omit to check locally first, then connected peers.",
    },
    includeRemote: {
      type: "boolean",
      description:
        "Whether to resolve the thread across connected Federation peers when instanceId is omitted. Defaults to true.",
    },
    emoji: {
      type: "string",
      minLength: 1,
      maxLength: NAVIGATION_REACTION_MAX_LENGTH,
      description:
        "Single Unicode emoji (e.g. 👀 or 🚀) for add, remove, or set. Cannot be combined with emojis.",
    },
    emojis: {
      type: "array",
      maxItems: MAX_THREAD_REACTIONS,
      items: {
        type: "string",
        minLength: 1,
        maxLength: NAVIGATION_REACTION_MAX_LENGTH,
      },
      description:
        `Ordered list of Unicode emoji (up to ${MAX_THREAD_REACTIONS}) for add, remove, or set. Pass [] with set to clear. Cannot be combined with emoji.`,
    },
    dryRun: {
      type: "boolean",
      description:
        "When true, validate and preview the resulting reactions without persisting changes.",
    },
  },
};

export type ParsedManageThreadReactionsRequest = {
  action: ThreadReactionToolAction;
  backend: AppServerBackendKind;
  threadId: string;
  targetsCaller: boolean;
  instanceId?: FederationInstanceId;
  includeRemote: boolean;
  dryRun: boolean;
  mutation?: ThreadReactionMutation;
};

export type ParseManageThreadReactionsResult =
  | { ok: true; value: ParsedManageThreadReactionsRequest }
  | { ok: false; message: string };

export function parseManageThreadReactionsToolArgs(
  rawArgs: unknown,
  caller: { backend: AppServerBackendKind; threadId: string },
): ParseManageThreadReactionsResult {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return { ok: false, message: "Arguments must be an object." };
  }
  const args = rawArgs as Record<string, unknown>;
  for (const key of Object.keys(args)) {
    if (!ALLOWED_ARG_KEYS.has(key)) {
      return { ok: false, message: `Unsupported argument: ${key}.` };
    }
  }

  const action = args.action;
  if (typeof action !== "string" || !THREAD_REACTION_ACTION_SET.has(action)) {
    return {
      ok: false,
      message: `action must be one of: ${PWRAGENT_THREAD_REACTION_ACTIONS.join(", ")}.`,
    };
  }
  const typedAction = action as ThreadReactionToolAction;

  let backend: AppServerBackendKind = caller.backend;
  if (Object.hasOwn(args, "backend") && args.backend !== undefined) {
    if (typeof args.backend !== "string" || !isAppServerBackendKind(args.backend)) {
      return { ok: false, message: "backend must be a known PwrAgent backend when provided." };
    }
    backend = args.backend;
  }

  let explicitThreadId = false;
  let threadId = caller.threadId;
  if (Object.hasOwn(args, "threadId") && args.threadId !== undefined) {
    if (typeof args.threadId !== "string" || !args.threadId.trim()) {
      return { ok: false, message: "threadId must be a non-empty string when provided." };
    }
    threadId = args.threadId.trim();
    explicitThreadId = true;
  }

  let instanceId: FederationInstanceId | undefined;
  if (Object.hasOwn(args, "instanceId") && args.instanceId !== undefined) {
    if (typeof args.instanceId !== "string" || !args.instanceId.trim()) {
      return { ok: false, message: "instanceId must be a non-empty string when provided." };
    }
    instanceId = args.instanceId.trim();
  }

  if (Object.hasOwn(args, "includeRemote") && args.includeRemote !== undefined && typeof args.includeRemote !== "boolean") {
    return { ok: false, message: "includeRemote must be a boolean when provided." };
  }
  const includeRemote = args.includeRemote !== false;
  if (instanceId && !includeRemote) {
    return { ok: false, message: "instanceId cannot be used when includeRemote is false." };
  }
  if (instanceId && !explicitThreadId) {
    return { ok: false, message: "threadId is required when targeting a remote instanceId." };
  }

  if (Object.hasOwn(args, "dryRun") && args.dryRun !== undefined && typeof args.dryRun !== "boolean") {
    return { ok: false, message: "dryRun must be a boolean when provided." };
  }
  const dryRun = typedAction !== "get" && args.dryRun === true;

  const hasEmoji = Object.hasOwn(args, "emoji") && args.emoji !== undefined;
  const hasEmojis = Object.hasOwn(args, "emojis") && args.emojis !== undefined;
  if (hasEmoji && hasEmojis) {
    return { ok: false, message: "Pass either emoji or emojis, not both." };
  }

  const targetsCaller =
    !instanceId
    && backend === caller.backend
    && threadId === caller.threadId;

  if (typedAction === "get" || typedAction === "clear") {
    if (hasEmoji || hasEmojis) {
      return {
        ok: false,
        message: `emoji and emojis cannot be provided with action "${typedAction}".`,
      };
    }
    return {
      ok: true,
      value: {
        action: typedAction,
        backend,
        threadId,
        targetsCaller,
        ...(instanceId ? { instanceId } : {}),
        includeRemote,
        dryRun,
        ...(typedAction === "clear" ? { mutation: { action: "clear" } } : {}),
      },
    };
  }

  if (!hasEmoji && !hasEmojis) {
    return {
      ok: false,
      message: `action "${typedAction}" requires emoji or emojis.`,
    };
  }

  let rawList: unknown[];
  if (hasEmoji) {
    rawList = [args.emoji];
  } else {
    if (!Array.isArray(args.emojis)) {
      return { ok: false, message: "emojis must be an array of Unicode emoji strings." };
    }
    rawList = args.emojis;
  }

  if ((typedAction === "add" || typedAction === "remove") && rawList.length === 0) {
    return {
      ok: false,
      message: `action "${typedAction}" requires at least one emoji.`,
    };
  }
  if (rawList.length > MAX_THREAD_REACTIONS) {
    return {
      ok: false,
      message: `At most ${MAX_THREAD_REACTIONS} emoji can be passed in one call (received ${rawList.length}).`,
    };
  }

  const normalized: string[] = [];
  for (const item of rawList) {
    const emoji = normalizeThreadReactionEmoji(item);
    if (!emoji) {
      return {
        ok: false,
        message:
          "Each reaction must be a single Unicode emoji (e.g. 👀 or 🚀), not empty, plain text, a :shortcode:, or multiple emoji combined.",
      };
    }
    normalized.push(emoji);
  }

  return {
    ok: true,
    value: {
      action: typedAction,
      backend,
      threadId,
      targetsCaller,
      ...(instanceId ? { instanceId } : {}),
      includeRemote,
      dryRun,
      mutation: {
        action: typedAction,
        emojis: normalized,
      },
    },
  };
}

export function buildPwrAgentThreadReactionToolDefinition(
  handler:
    | ((
        request: PwrAgentThreadInspectionRequest<"manage_thread_reactions">,
      ) => PwrAgentThreadInspectionResponse | Promise<PwrAgentThreadInspectionResponse>)
    | undefined,
  options: { namespace?: string; unavailableMessage?: string } = {},
): AgentToolDefinition<typeof PWRAGENT_THREAD_REACTION_TOOL_NAME> {
  return {
    namespace: options.namespace ?? PWRAGENT_TOOL_NAMESPACE,
    name: PWRAGENT_THREAD_REACTION_TOOL_NAME,
    annotations: { readOnlyHint: false },
    description: PWRAGENT_THREAD_REACTION_TOOL_DESCRIPTION,
    inputSchema: PWRAGENT_THREAD_REACTION_TOOL_INPUT_SCHEMA,
    deferLoading: false,
    dispatch: async (args, context): Promise<AgentToolDispatchResult> => {
      if (!handler) {
        return agentToolFailure({
          code: "internal_error",
          message: options.unavailableMessage ?? "PwrAgent thread inspection is not available.",
        });
      }
      const response = await handler({
        operation: PWRAGENT_THREAD_REACTION_TOOL_NAME,
        context: {
          backend: context.backend,
          threadId: context.threadId,
          ...(context.turnId ? { turnId: context.turnId } : {}),
        },
        args: args as ManageThreadReactionsToolArgs,
      });
      if (response.ok) {
        return agentToolSuccess(response.data);
      }
      return agentToolFailure({
        code: response.error.code,
        message: response.error.message,
      });
    },
  };
}
