import type {
  FederationCapability,
  FederationRemoteTarget,
} from "@pwragent/shared/contracts/federation";
import { isRemoteFederationTarget } from "@pwragent/shared/contracts/federation";
import type {
  UnbindMessagingThreadRequest,
  UnbindMessagingThreadResponse,
} from "@pwragent/shared/contracts/messaging";
import {
  MESSAGING_BINDING_REVOKE_FORBIDDEN_MESSAGE,
  MESSAGING_BINDING_REVOKE_OFFLINE_MESSAGE,
  MESSAGING_BINDING_REVOKE_UNSUPPORTED_MESSAGE,
  MESSAGING_BINDING_REVOKE_FEDERATION_CAPABILITY,
  readFederationRevokeThreadMessagingBindingRequest,
  type FederationRevokeThreadMessagingBindingRequestV1,
  type FederationRevokeThreadMessagingBindingResultV1,
} from "@pwragent/shared/contracts/messaging-binding-revoke";
import { hasFederationErrorCode } from "@pwragent/federation/federation-rpc";
import { isFederationPeerUnavailableError } from "../federation/federation-peer-unavailable-error";

/** The federation runtime calls a viewer makes for a peer's Unbind. */
export type MessagingUnbindFederationRuntime = {
  connectedPeerTargets(): Array<{
    target: FederationRemoteTarget;
    capabilities: readonly FederationCapability[];
  }>;
  remoteBackend(target: FederationRemoteTarget): {
    revokeThreadMessagingBindingV1(
      request: FederationRevokeThreadMessagingBindingRequestV1,
    ): Promise<FederationRevokeThreadMessagingBindingResultV1>;
  };
};

/**
 * The instance that holds the binding a request names: the request's own
 * remote target, else, for a thread's chip, the peer the sending window
 * fronts. Undefined means this instance. A chip in a peer's window never
 * falls through to this instance's runtime, which holds none of the bindings
 * that window shows. A request naming no thread comes from Settings' route
 * list, which shows this instance's routes in every window.
 */
export function readMessagingUnbindOwner(
  request: Pick<UnbindMessagingThreadRequest, "federationTarget" | "threadId"> | undefined,
  windowTarget: FederationRemoteTarget | undefined,
): FederationRemoteTarget | undefined {
  const target = request?.federationTarget;
  if (target && isRemoteFederationTarget(target)) return target;
  return request?.threadId === undefined ? undefined : windowTarget;
}

/**
 * Sends a peer thread's Unbind to its owner, which revokes it through its
 * own pipeline. Each refusal explains itself: an offline owner, one that
 * predates the request, one that withholds turn control. A binding the owner
 * no longer has answers `revoked: false`.
 */
export async function unbindRemoteThreadMessagingBinding(
  request: UnbindMessagingThreadRequest,
  target: FederationRemoteTarget,
  runtime: MessagingUnbindFederationRuntime,
): Promise<UnbindMessagingThreadResponse> {
  const peer = runtime.connectedPeerTargets()
    .find((candidate) => candidate.target.instanceId === target.instanceId);
  if (!peer) throw new Error(MESSAGING_BINDING_REVOKE_OFFLINE_MESSAGE);
  if (!peer.capabilities.includes(MESSAGING_BINDING_REVOKE_FEDERATION_CAPABILITY)) {
    throw new Error(MESSAGING_BINDING_REVOKE_UNSUPPORTED_MESSAGE);
  }
  if (!peer.capabilities.includes("turn_control")) {
    throw new Error(MESSAGING_BINDING_REVOKE_FORBIDDEN_MESSAGE);
  }
  // The field policy forwards only the binding and its thread: never the
  // target, which would send the request on again.
  const owned = readFederationRevokeThreadMessagingBindingRequest(request);
  if (!owned) throw new Error("backend, threadId and bindingId are required to unbind a peer's thread.");
  let result: FederationRevokeThreadMessagingBindingResultV1;
  try {
    result = await runtime.remoteBackend(target).revokeThreadMessagingBindingV1(owned);
  } catch (error) {
    // A direct owner drops its route; a relayed one is refused by the
    // gateway before forwarding.
    if (isFederationPeerUnavailableError(error) || hasFederationErrorCode(error, "target_unavailable")) {
      throw new Error(MESSAGING_BINDING_REVOKE_OFFLINE_MESSAGE, { cause: error });
    }
    throw error;
  }
  return { revoked: result.outcome === "revoked", bindingId: request.bindingId };
}
