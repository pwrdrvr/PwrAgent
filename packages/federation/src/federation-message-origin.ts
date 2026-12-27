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
    fullAccess?: true;
  },
  sourceInstanceId: string,
): AppServerThreadMessageOrigin {
  const { messaging, source, fullAccess } = claimed;
  return {
    kind: "messaging",
    ...(source ? { causalMessagingSource: { ...source, instanceId: sourceInstanceId } }
      : { causalMessagingAmbiguous: true }),
    ...(messaging && { messaging }),
    ...(fullAccess && { fullAccessCleared: true as const }),
  };
}

/**
 * The contact behind a peer agent's message. The peer names the machine that
 * can verify the contact, which may be a third one or this owner. A false name
 * gains nothing: that machine must know the request, and the same message
 * without a contact would run with fewer limits. No name means the peer.
 */
function authenticateCausalSource(
  origin: AppServerThreadMessageOrigin | undefined,
  sourceInstanceId: string,
): AppServerThreadMessageOrigin | undefined {
  if (!origin?.causalMessagingSource) return origin;
  const { causalMessagingSource: source, ...rest } = origin;
  if (origin.causalMessagingAmbiguous) return rest;
  return { ...rest, causalMessagingSource: { ...source, instanceId: source.instanceId ?? sourceInstanceId } };
}

export function authenticateMessageOrigin(params: {
  messageOrigin: AppServerThreadMessageOrigin | undefined;
  resolveSourceInstance?: (
    instanceId: string,
  ) => ResolvedSourceInstance | undefined;
  sourceInstanceId: string;
}): AppServerThreadMessageOrigin | undefined {
  const claimed = authenticateCausalSource(params.messageOrigin, params.sourceInstanceId);
  const sourceThread = claimed?.sourceThread;
  if (!claimed || !sourceThread) {
    if (claimed?.threadTodo === undefined) return claimed;
    // A to-do marker names the thread that raised the card; without one it is noise.
    const { threadTodo: _threadTodo, ...messageOrigin } = claimed;
    return messageOrigin;
  }

  let sourceInstance: ResolvedSourceInstance | undefined;
  try {
    sourceInstance = params.resolveSourceInstance?.(params.sourceInstanceId);
  } catch {
    // The authenticated instance id remains useful when display metadata is
    // temporarily unavailable. Never fall back to caller-provided identity.
  }

  const { threadTodo: rawThreadTodo, ...messageOrigin } = claimed;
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

