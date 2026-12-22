import type {
  FederationRevokeThreadMessagingBindingRequestV1,
  FederationRevokeThreadMessagingBindingResultV1,
} from "@pwragent/shared/contracts/messaging-binding-revoke";
import type { UnbindMessagingThreadRequest } from "@pwragent/shared/contracts/messaging";
import type {
  BindingRevokeOrigin,
  BindingRevokeResult,
  DesktopMessagingRuntime,
} from "./messaging-runtime";

export type ThreadBindingRevokeRuntime = Pick<DesktopMessagingRuntime, "requestBindingRevoke">;

/**
 * The owner's one Unbind step, for its own window and for a peer's. Both run
 * the runtime's revoke pipeline (retire the status surface, revoke in the
 * store, post "Thread detached", announce the change), scoped to the thread
 * whose chip named the binding.
 */
export async function revokeOwnedThreadMessagingBinding(
  runtime: ThreadBindingRevokeRuntime,
  request: Omit<UnbindMessagingThreadRequest, "federationTarget">,
  origin: BindingRevokeOrigin,
): Promise<BindingRevokeResult> {
  return await runtime.requestBindingRevoke({
    bindingId: request.bindingId,
    ...(request.connectionId === undefined ? {} : { connectionId: request.connectionId }),
    ...(request.backend !== undefined && request.threadId !== undefined
      ? { thread: { backend: request.backend, threadId: request.threadId } }
      : {}),
    origin,
  });
}

/**
 * A peer's Unbind on this owner. Federation has already required the peer's
 * `turn_control` grant and checked the thread's origin. The request names
 * the thread, so only a binding this owner's row for it shows is revoked; any
 * other id reads as already gone. No messaging role applies: like this
 * owner's own window, a peer's window acts for an operator, not a contact.
 */
export async function revokePeerThreadMessagingBinding(
  runtime: ThreadBindingRevokeRuntime,
  request: FederationRevokeThreadMessagingBindingRequestV1,
): Promise<FederationRevokeThreadMessagingBindingResultV1> {
  const result = await revokeOwnedThreadMessagingBinding(runtime, request, "peer-ui");
  return {
    outcome: result.revoked ? "revoked" : "not_found",
    notifiedPlatform: result.notifiedPlatform,
  };
}
