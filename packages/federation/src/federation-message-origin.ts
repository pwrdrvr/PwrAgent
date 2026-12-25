import { threadTodoMessageOriginFromUnknown } from "@pwragent/shared/contracts/thread-todos";
import { type AppServerThreadMessageOrigin, type MessagingCausalSourceRef } from "@pwragent/shared/contracts/normalized-app-server";
import { type CelestialIconId } from "@pwragent/shared/contracts/celestial";

export type ResolvedSourceInstance = {
  label: string;
  celestialIcon?: CelestialIconId;
};

/**
 * A messaging contact's input over PWF3. The wire names no messaging machine,
 * so a peer cannot claim that another one, or this owner, vouches for the
 * contact. This owner runs no controller for the contact. Without a source to
 * ask the peer about, mark the turn ambiguous, or its tools would run with the
 * operator's authority.
 */
export function authenticateMessagingOrigin(
  claimed: {
    messaging?: AppServerThreadMessageOrigin["messaging"];
    source?: Omit<MessagingCausalSourceRef, "instanceId">;
  },
  sourceInstanceId: string,
): AppServerThreadMessageOrigin {
  const { messaging, source } = claimed;
  return {
    kind: "messaging",
    ...(source ? { causalMessagingSource: { ...source, instanceId: sourceInstanceId } }
      : { causalMessagingAmbiguous: true }),
    ...(messaging && { messaging }),
  };
}

export function authenticateMessageOrigin(params: {
  messageOrigin: AppServerThreadMessageOrigin | undefined;
  resolveSourceInstance?: (
    instanceId: string,
  ) => ResolvedSourceInstance | undefined;
  sourceInstanceId: string;
}): AppServerThreadMessageOrigin | undefined {
  const sourceThread = params.messageOrigin?.sourceThread;
  if (!params.messageOrigin || !sourceThread) {
    if (params.messageOrigin?.threadTodo === undefined) return params.messageOrigin;
    // A to-do marker names the thread that raised the card; without one it is noise.
    const { threadTodo: _threadTodo, ...messageOrigin } = params.messageOrigin;
    return messageOrigin;
  }

  let sourceInstance: ResolvedSourceInstance | undefined;
  try {
    sourceInstance = params.resolveSourceInstance?.(params.sourceInstanceId);
  } catch {
    // The authenticated instance id remains useful when display metadata is
    // temporarily unavailable. Never fall back to caller-provided identity.
  }

  const { threadTodo: rawThreadTodo, ...messageOrigin } = params.messageOrigin;
  const threadTodo = messageOrigin.kind === "agent"
    ? threadTodoMessageOriginFromUnknown(rawThreadTodo)
    : undefined;
  return {
    ...messageOrigin,
    ...(threadTodo ? { threadTodo } : {}),
    sourceThread: {
      backend: sourceThread.backend,
      instanceId: params.sourceInstanceId,
      ...(sourceInstance?.label
        ? { instanceLabel: sourceInstance.label }
        : {}),
      ...(sourceInstance?.celestialIcon
        ? { celestialIcon: sourceInstance.celestialIcon }
        : {}),
      threadId: sourceThread.threadId,
      ...(sourceThread.messageId ? { messageId: sourceThread.messageId } : {}),
      ...(typeof sourceThread.turnId === "string" ? { turnId: sourceThread.turnId } : {}),
      ...(typeof sourceThread.rootTurnId === "string" ? { rootTurnId: sourceThread.rootTurnId } : {}),
      ...(sourceThread.title ? { title: sourceThread.title } : {}),
    },
  };
}

