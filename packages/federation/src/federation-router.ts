import { containedFederationMethodAllowed, containedFederationNotificationAllowed } from "./federation-backend-methods";
import type {
  FederationBlobChunkEnvelope,
  FederationCapability,
  FederationPeerRole,
  FederationErrorEnvelope,
  FederationInstanceId,
  FederationNotificationEnvelope,
  FederationProtocolEnvelope,
  FederationRequestEnvelope,
  FederationResponseEnvelope,
  FederationServiceDataEnvelope,
} from "@pwragent/shared/contracts/federation";
import { FEDERATION_PROTOCOL_VERSION, THREAD_FILE_TRANSFER_PREFIX } from "@pwragent/shared/contracts/federation";
import { PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE } from "@pwragent/shared/provider-automation-policy";
import { DurableTurnRequestError } from "./errors";
import type { FederationEnvelopeSendCallbacks } from "./federation-outbound-queue";

export function carriesThreadFiles(envelope: FederationProtocolEnvelope): boolean {
  if (envelope.kind === "blob_chunk") return typeof envelope.transferId === "string" && envelope.transferId.startsWith(THREAD_FILE_TRANSFER_PREFIX);
  if (envelope.kind !== "request") return false;
  const input = (envelope.params as { input?: unknown } | null)?.input;
  return Array.isArray(input) && input.some((item) => item?.type === "federationBlob"
    && typeof item.transferId === "string" && item.transferId.startsWith(THREAD_FILE_TRANSFER_PREFIX));
}

const threadFilesDenied = "Thread files require PWF3 THREADS_CORE v2 and blob write on every hop.";

/** The attachment was refused before dispatch, so the request did not reach the next hop. */
export class ThreadFileGrantLost extends Error {}

/** Live grants relative to this endpoint, independent of which peer dialed. */
export interface Pwf3ThreadFilePolicy {
  canReceive(): boolean;
  canSend(): boolean;
}

export type FederationRouterConnection = {
  /** Local carrier identity. A standalone listener defaults to version 1. */
  wireVersion?: 1 | 3;
  /** Set by the authenticated session, never by advertised peer metadata. */
  pwf3ThreadFiles?: Pwf3ThreadFilePolicy;
  streamBarrier?: boolean;
  peerDirectoryPaging?: boolean;
  peerDirectoryDelta?: boolean;
  navigationQueryProtocol?: 2;
  resourceCheckoutProtocol?: 2;
  peerId: FederationInstanceId;
  capabilities: readonly FederationCapability[];
  /** Authenticated protocol support before the receiver's role restriction. */
  relaySupported?: boolean;
  sendEnvelope: (
    envelope: FederationProtocolEnvelope,
    callbacks?: FederationEnvelopeSendCallbacks,
  ) => void;
  disconnectSlowReader?: () => void;
  cancelEnvelope?: (envelopeId: string) => boolean;
  sendEnvelopeWithBackpressure?: (
    envelope: FederationProtocolEnvelope,
  ) => Promise<void>;
};

/** Local hooks run inside the owner's deduplicated creation operation. */
export interface FederationThreadCreation {
  authorizeParent(backend: string, threadId: string): void;
  onThreadMaterialized(thread: { backend: string; threadId: string }): void;
}

export type FederationRequestHandler = (
  envelope: FederationRequestEnvelope,
  /**
   * The authenticated peer the envelope arrived from. For direct connections
   * this matches `envelope.sourceInstanceId`; for gateway-relayed requests it
   * is the relaying gateway. Handlers that preserve end-to-end ownership
   * compare the two and verify the relay hop — the envelope field alone is
   * peer-asserted.
   */
  sourcePeerId?: FederationInstanceId,
  creation?: FederationThreadCreation,
) => Promise<unknown> | unknown;

/**
 * Runs synchronously while the envelope is routed, so notifications from one
 * peer reach it in arrival order. An authenticated origin is already checked.
 */
export type FederationNotificationHandler = (
  envelope: FederationNotificationEnvelope,
  sourcePeerId?: FederationInstanceId,
) => void;

/** Runs synchronously while the envelope is routed, like a notification handler. */
export type FederationServiceDataHandler = (
  envelope: FederationServiceDataEnvelope,
  sourcePeerId?: FederationInstanceId,
) => void;

export type FederationBlobChunkHandler = (
  envelope: FederationBlobChunkEnvelope,
  sourcePeerId?: FederationInstanceId,
) => Promise<void> | void;

export type FederationRouteResult =
  | { status: "handled"; response?: FederationResponseEnvelope }
  | { status: "relayed"; targetInstanceId: FederationInstanceId }
  | { status: "rejected"; code: string; message: string; cause?: unknown };

export class FederationRouter {
  private readonly connections = new Map<FederationInstanceId, FederationRouterConnection>();
  private readonly handlers = new Map<string, FederationRequestHandler>();
  private readonly notificationHandlers = new Map<string, FederationNotificationHandler>();
  private blobChunkHandler?: FederationBlobChunkHandler;
  private serviceDataHandler?: FederationServiceDataHandler;
  private readonly relayBlobTails = new Map<string, Promise<void>>();

  constructor(
    private readonly options: {
      localInstanceId: FederationInstanceId;
      isDraining?: () => boolean;
      methodCapabilities?: Record<string, FederationCapability>;
      authorizeRequest?: (request: FederationRequestEnvelope, peer: string, capability?: FederationCapability)
        => ((result: unknown) => void) | FederationThreadCreation | undefined;
      additionalRequiredCapabilities?: (
        envelope: FederationRequestEnvelope,
      ) => readonly FederationCapability[];
      /** The one authenticated upstream gateway allowed to forward envelopes
       * whose end-to-end origin differs from the transport peer. */
      trustedRelayPeerId?:
        | FederationInstanceId
        | (() => FederationInstanceId | undefined);
      /** Authenticated relay verification for downstream hubs (for example,
       * a dual-mode peer advertising its own connected clients). */
      authenticatesRelayedOrigin?: (
        claimedSourceInstanceId: FederationInstanceId,
        sourcePeerId: FederationInstanceId,
      ) => boolean;
      /** Next-hop direct peer to forward a relayed envelope to when
       * `targetInstanceId` is not directly connected to this router. */
      resolveRelayNextHop?: (
        targetInstanceId: FederationInstanceId,
      ) => FederationInstanceId | undefined;
      maxHopCount?: number;
      now?: () => number;
      /** Local receiver authority; never read this from an envelope or directory. */
      peerRole?: (peerId: FederationInstanceId) => FederationPeerRole;
      auditRefusal?: (event: FederationRefusalAudit) => void;
    },
  ) {}

  get localInstanceId() {
    return this.options.localInstanceId;
  }

  registerConnection(connection: FederationRouterConnection): void {
    this.connections.set(connection.peerId, connection);
  }

  getConnection(peerId: FederationInstanceId): FederationRouterConnection | undefined {
    return this.connections.get(peerId);
  }

  sameWireVersion(source: FederationInstanceId, destination: FederationInstanceId): boolean {
    const from = this.connections.get(source);
    const to = this.connections.get(destination);
    return !!from && !!to && (from.wireVersion ?? 1) === (to.wireVersion ?? 1);
  }

  listConnections(): FederationRouterConnection[] {
    return [...this.connections.values()];
  }

  sendToPeer(
    peerId: FederationInstanceId,
    envelope: FederationProtocolEnvelope,
    callbacks?: FederationEnvelopeSendCallbacks,
  ): boolean {
    const connection = this.connections.get(peerId);
    if (!connection) return false;
    if (carriesThreadFiles(envelope) && !connection.pwf3ThreadFiles?.canSend()) throw new Error(threadFilesDenied);
    if (callbacks) connection.sendEnvelope(envelope, callbacks);
    else connection.sendEnvelope(envelope);
    return true;
  }

  cancelPeerEnvelope(
    peerId: FederationInstanceId,
    envelopeId: string,
  ): boolean {
    const connection = this.connections.get(peerId);
    return connection?.cancelEnvelope?.(envelopeId) ?? false;
  }

  async sendToPeerWithBackpressure(
    peerId: FederationInstanceId,
    envelope: FederationProtocolEnvelope,
  ): Promise<boolean> {
    const connection = this.connections.get(peerId);
    if (!connection) return false;
    if (carriesThreadFiles(envelope) && !connection.pwf3ThreadFiles?.canSend()) throw new Error(threadFilesDenied);
    if (connection.sendEnvelopeWithBackpressure) {
      await connection.sendEnvelopeWithBackpressure(envelope);
    } else {
      connection.sendEnvelope(envelope);
    }
    return true;
  }

  unregisterConnection(peerId: FederationInstanceId): void {
    this.connections.delete(peerId);
  }

  registerHandler(method: string, handler: FederationRequestHandler): void {
    this.handlers.set(method, handler);
  }

  registerNotificationHandler(method: string, handler: FederationNotificationHandler): void {
    this.notificationHandlers.set(method, handler);
  }

  registerBlobChunkHandler(handler: FederationBlobChunkHandler): void {
    this.blobChunkHandler = handler;
  }

  registerServiceDataHandler(handler: FederationServiceDataHandler): void {
    this.serviceDataHandler = handler;
  }

  async routeEnvelope(params: Omit<FederationRouteParams, "beforeRefusalReply">): Promise<FederationRouteResult> {
    // The audit line is written before the refusal reply leaves, so a peer
    // that observes a refusal can never read an audit that lacks it.
    let audited = false;
    const audit = (code: string) => {
      if (audited || !params.sourcePeerId) return;
      audited = true;
      const sourceRole = this.options.peerRole?.(params.sourcePeerId) ?? "full";
      const relayedContained =
        sourceRole !== "contained"
        && this.isAuthenticatedContainedOrigin(params.envelope, params.sourcePeerId);
      this.options.auditRefusal?.({
        peerId: relayedContained ? params.envelope.sourceInstanceId : params.sourcePeerId,
        method: "method" in params.envelope ? params.envelope.method : params.envelope.kind,
        reason: refusalCodes.has(code) ? code : "other",
        role: relayedContained ? "contained" : sourceRole,
        createdAt: this.now(),
      });
    };
    const roleFailure = this.checkPeerRole(params.envelope, params.sourcePeerId, audit);
    const result = roleFailure ?? await this.routeAuthorizedEnvelope({ ...params, beforeRefusalReply: audit });
    if (result.status === "rejected") audit(result.code);
    return result;
  }

  private isAuthenticatedContainedOrigin(
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
  ): boolean {
    return (
      Boolean(envelope.sourceInstanceId)
      && envelope.sourceInstanceId !== sourcePeerId
      && this.authenticatesOrigin(envelope, sourcePeerId)
      && this.options.peerRole?.(envelope.sourceInstanceId) === "contained"
    );
  }

  /**
   * Hosts call before their fast notification paths; requests still use routeEnvelope.
   * `beforeRefusalReply` runs before the refusal is sent, so a host can audit first.
   */
  checkPeerRole(
    envelope: FederationProtocolEnvelope,
    sourcePeerId?: FederationInstanceId,
    beforeRefusalReply?: (code: string) => void,
  ): FederationRouteResult | undefined {
    if (!sourcePeerId) return;
    const sourceContained = this.options.peerRole?.(sourcePeerId) === "contained";
    const originContained =
      !sourceContained
      && this.isAuthenticatedContainedOrigin(envelope, sourcePeerId);
    if (!sourceContained && !originContained) return;
    const denied = envelope.kind === "request"
      ? originContained
        || !containedFederationMethodAllowed(envelope.method)
        || Boolean(envelope.targetInstanceId && envelope.targetInstanceId !== this.options.localInstanceId)
      : envelope.kind === "notification" ? !containedFederationNotificationAllowed(envelope.method)
      : envelope.kind === "blob_chunk";
    if (!denied) return;
    const failure = this.errorEnvelope(envelope, { code: "capability_denied", message: "Contained peer request is not allowed." });
    this.replyToSource({ sourcePeerId, beforeRefusalReply }, failure);
    return { status: "rejected", code: failure.error.code, message: failure.error.message };
  }

  private async routeAuthorizedEnvelope(params: FederationRouteParams): Promise<FederationRouteResult> {
    if (!this.authenticatesOrigin(params.envelope, params.sourcePeerId)) {
      const failure = this.errorEnvelope(params.envelope, {
        code: "relay_origin_mismatch",
        message: "Federation relay origin is not authenticated by this connection.",
      });
      this.replyToSource(params, failure);
      return {
        status: "rejected",
        code: failure.error.code,
        message: failure.error.message,
      };
    }
    if (params.sourcePeerId && carriesThreadFiles(params.envelope)) {
      const source = this.connections.get(params.sourcePeerId);
      if (!source?.pwf3ThreadFiles?.canReceive() || !source.capabilities.includes("turn_input_blobs")) return this.refuseThreadFiles(params);
    }
    const deadlineFailure = this.checkDeadline(params.envelope);
    if (deadlineFailure) {
      this.replyToSource(params, deadlineFailure);
      return {
        status: "rejected",
        code: deadlineFailure.error.code,
        message: deadlineFailure.error.message,
      };
    }

    if (params.envelope.kind === "request" && this.options.isDraining?.()) {
      const failure = this.errorEnvelope(params.envelope, {
        code: "instance_shutting_down",
        message: "This instance is preparing to shut down.",
      });
      this.replyToSource(params, failure);
      return { status: "rejected", code: failure.error.code, message: failure.error.message };
    }

    if (params.envelope.kind === "request") {
      const capabilityFailure = this.checkCapability(
        params.envelope,
        params.sourcePeerId,
      );
      if (capabilityFailure) {
        this.replyToSource(params, capabilityFailure);
        return {
          status: "rejected",
          code: capabilityFailure.error.code,
          message: capabilityFailure.error.message,
        };
      }
      const additionalCapabilityFailure = this.checkAdditionalCapabilities(
        params.envelope,
        params.sourcePeerId,
      );
      if (additionalCapabilityFailure) {
        this.replyToSource(params, additionalCapabilityFailure);
        return {
          status: "rejected",
          code: additionalCapabilityFailure.error.code,
          message: additionalCapabilityFailure.error.message,
        };
      }
    }
    if (
      params.envelope.kind === "blob_chunk"
      || params.envelope.kind === "service_data"
    ) {
      const capabilityFailure = this.checkBinaryEnvelopeCapability(
        params.envelope,
        params.sourcePeerId,
      );
      if (capabilityFailure) {
        this.replyToSource(params, capabilityFailure);
        return {
          status: "rejected",
          code: capabilityFailure.error.code,
          message: capabilityFailure.error.message,
        };
      }
    }

    if (
      params.envelope.targetInstanceId &&
      params.envelope.targetInstanceId !== this.options.localInstanceId
    ) {
      return this.relayEnvelope(params);
    }

    if (params.envelope.kind === "blob_chunk") {
      if (!this.blobChunkHandler) {
        return {
          status: "rejected",
          code: "blob_handler_unavailable",
          message: "Federation blob transfer is unavailable.",
        };
      }
      try {
        await this.blobChunkHandler(params.envelope, params.sourcePeerId);
        return { status: "handled" };
      } catch (error) {
        return {
          status: "rejected",
          code: "blob_transfer_failed",
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }

    if (params.envelope.kind === "service_data") {
      try {
        this.serviceDataHandler?.(params.envelope, params.sourcePeerId);
      } catch (error) {
        return {
          status: "rejected",
          code: "handler_failed",
          message: error instanceof Error ? error.message : String(error),
        };
      }
      return { status: "handled" };
    }

    if (params.envelope.kind === "notification") {
      const handler = this.notificationHandlers.get(params.envelope.method);
      try {
        handler?.(params.envelope, params.sourcePeerId);
      } catch (error) {
        return {
          status: "rejected",
          code: "handler_failed",
          message: error instanceof Error ? error.message : String(error),
        };
      }
      return { status: "handled" };
    }

    if (params.envelope.kind !== "request") {
      return { status: "handled" };
    }

    const handler = this.handlers.get(params.envelope.method);
    if (!handler) {
      const failure = this.errorEnvelope(params.envelope, {
        code: "method_not_found",
        message: `No federation handler registered for ${params.envelope.method}`,
      });
      this.replyToSource(params, failure);
      return {
        status: "rejected",
        code: failure.error.code,
        message: failure.error.message,
      };
    }

    try {
      const admission = params.sourcePeerId ? this.options.authorizeRequest?.(
        params.envelope, params.sourcePeerId, this.options.methodCapabilities?.[params.envelope.method],
      ) : undefined;
      const result = typeof admission === "object"
        ? await handler(params.envelope, params.sourcePeerId, admission)
        : await handler(params.envelope, params.sourcePeerId);
      if (typeof admission === "function") admission(result);
      const response: FederationResponseEnvelope = {
        id: `${params.envelope.id}:response`,
        kind: "response",
        requestId: params.envelope.id,
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: this.options.localInstanceId,
        targetInstanceId: params.envelope.sourceInstanceId,
        createdAt: this.now(),
        result,
      };
      this.replyToSource(params, response);
      return { status: "handled", response };
    } catch (error) {
      const errorCode =
        typeof error === "object" && error !== null && "code" in error
          ? (error as { code?: unknown }).code
          : undefined;
      const failure = this.errorEnvelope(params.envelope, {
        code: error instanceof FederationRoleDeniedError ? "capability_denied"
          : error instanceof DurableTurnRequestError ? error.code
            : errorCode === PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE
              ? PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE
              : "handler_failed",
        message: error instanceof Error ? error.message : String(error),
      });
      this.replyToSource(params, failure);
      return {
        status: "rejected",
        code: failure.error.code,
        message: failure.error.message,
        // In-process callers retain typed failures. The wire error above contains no cause.
        cause: error,
      };
    }
  }

  /**
   * Authenticate the claimed end-to-end source against the Noise-authenticated
   * transport peer. A direct peer must name itself. Only this instance's
   * configured upstream gateway or an authenticated downstream relay hub that
   * currently advertises the claimed source may preserve another source after a
   * relay hop.
   */
  authenticatesOrigin(
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId | undefined,
  ): boolean {
    if (!sourcePeerId) return true;
    if (!envelope.sourceInstanceId) return false;
    if (envelope.sourceInstanceId === sourcePeerId) return true;
    if ((envelope.hopCount ?? 0) < 1) return false;
    if (this.trustedRelayPeerId() === sourcePeerId) return true;
    return this.options.authenticatesRelayedOrigin?.(
      envelope.sourceInstanceId,
      sourcePeerId,
    ) ?? false;
  }

  private async relayEnvelope(params: FederationRouteParams): Promise<FederationRouteResult> {
    const targetInstanceId = params.envelope.targetInstanceId;
    if (!targetInstanceId) {
      return {
        status: "rejected",
        code: "missing_target",
        message: "Remote relay target is missing.",
      };
    }
    const hopCount = params.envelope.hopCount ?? 0;
    if (hopCount >= (this.options.maxHopCount ?? 4)) {
      const failure = this.errorEnvelope(params.envelope, {
        code: "relay_hop_limit",
        message: "Federation relay hop limit exceeded.",
      });
      this.replyToSource(params, failure);
      return {
        status: "rejected",
        code: failure.error.code,
        message: failure.error.message,
      };
    }

    const source = params.sourcePeerId ? this.connections.get(params.sourcePeerId) : undefined;
    if (params.sourcePeerId) {
      const containedReply = this.options.peerRole?.(params.sourcePeerId) === "contained"
        && ["response", "error", "notification"].includes(params.envelope.kind);
      if (!containedReply && !source?.capabilities.includes("gateway_relay")) {
        const failure = this.errorEnvelope(params.envelope, {
          code: "relay_not_authorized",
          message: "Source peer is not authorized to relay through this gateway.",
        });
        this.replyToSource(params, failure);
        return {
          status: "rejected",
          code: failure.error.code,
          message: failure.error.message,
        };
      }
    }

    const directTarget = this.connections.get(targetInstanceId);
    const nextHopId = directTarget
      ? targetInstanceId
      : this.options.resolveRelayNextHop?.(targetInstanceId);
    const target = nextHopId && nextHopId !== params.sourcePeerId
      ? this.connections.get(nextHopId)
      : undefined;
    if (!target) {
      const failure = this.errorEnvelope(params.envelope, {
        code: "target_unavailable",
        message: "Target federation peer is not connected.",
      });
      this.replyToSource(params, failure);
      return {
        status: "rejected",
        code: failure.error.code,
        message: failure.error.message,
      };
    }

    if (params.sourcePeerId && !this.sameWireVersion(params.sourcePeerId, target.peerId)) {
      const failure = this.errorEnvelope(params.envelope, {
        code: "protocol_mismatch",
        message: "Federation forwarding requires the same protocol on both hops.",
      });
      this.replyToSource(params, failure);
      return { status: "rejected", code: failure.error.code, message: failure.error.message };
    }
    const threadFiles = carriesThreadFiles(params.envelope);
    if (threadFiles && !target.pwf3ThreadFiles?.canSend()) return this.refuseThreadFiles(params);
    const relayed = { ...params.envelope, hopCount: hopCount + 1 };
    if (relayed.kind === "blob_chunk" && target.streamBarrier && params.forwardBlob) {
      await params.forwardBlob(target.peerId, relayed);
      return { status: "relayed", targetInstanceId };
    }
    // Only bulk data waits; control messages and replies bypass this queue.
    if (params.envelope.kind === "blob_chunk" && target.sendEnvelopeWithBackpressure) {
      if (target.streamBarrier) {
        await target.sendEnvelopeWithBackpressure(relayed);
        return { status: "relayed", targetInstanceId };
      }
      const key = JSON.stringify([params.envelope.sourceInstanceId, targetInstanceId, params.envelope.transferId]);
      const prior = this.relayBlobTails.get(key) ?? Promise.resolve();
      const work = prior.then(() => target.sendEnvelopeWithBackpressure!(relayed));
      this.relayBlobTails.set(key, work);
      try { await work; } finally {
        if (this.relayBlobTails.get(key) === work) this.relayBlobTails.delete(key);
      }
    } else {
      if (!target.streamBarrier && params.envelope.kind === "request" && params.envelope.method === "file.push.checkpoint") {
        const transferId = (params.envelope.params as { transferId?: string })?.transferId;
        const key = JSON.stringify([params.envelope.sourceInstanceId, targetInstanceId, transferId]);
        // This barrier follows its transfer's data through every relay. Other
        // requests, replies and heartbeats never join the bulk queue.
        await this.relayBlobTails.get(key);
      }
      if (source && threadFiles && relayed.kind === "request") {
        // The next hop can narrow its grant while this request waits to be written.
        // Never send the late refusal to a replacement session for the same peer.
        target.sendEnvelope(relayed, {
          onSendError: (error) => {
            if (error instanceof ThreadFileGrantLost && this.connections.get(source.peerId) === source) {
              this.refuseThreadFiles(params);
            }
          },
        });
      } else {
        target.sendEnvelope(relayed);
      }
    }
    return { status: "relayed", targetInstanceId };
  }

  private refuseThreadFiles(params: FederationRouteParams): FederationRouteResult {
    const failure = this.errorEnvelope(params.envelope, { code: "capability_denied", message: threadFilesDenied });
    this.replyToSource(params, failure);
    return { status: "rejected", code: failure.error.code, message: threadFilesDenied };
  }

  private checkCapability(
    envelope: FederationRequestEnvelope,
    sourcePeerId: FederationInstanceId | undefined,
  ): FederationErrorEnvelope | undefined {
    if (!sourcePeerId) return undefined;
    if (this.options.peerRole?.(sourcePeerId) === "contained"
      && (!containedFederationMethodAllowed(envelope.method)
        || (envelope.targetInstanceId && envelope.targetInstanceId !== this.options.localInstanceId))) {
      return this.errorEnvelope(envelope, { code: "capability_denied", message: "Contained peers cannot originate this request." });
    }
    const requiredCapability = this.options.methodCapabilities?.[envelope.method];
    if (!requiredCapability) return undefined;
    const source = this.connections.get(sourcePeerId);
    if (source?.capabilities.includes(requiredCapability)) return undefined;
    return this.errorEnvelope(envelope, {
      code: "capability_denied",
      message: `Method ${envelope.method} requires ${requiredCapability}.`,
    });
  }

  private checkBinaryEnvelopeCapability(
    envelope: FederationBlobChunkEnvelope | FederationServiceDataEnvelope,
    sourcePeerId: FederationInstanceId | undefined,
  ): FederationErrorEnvelope | undefined {
    if (!sourcePeerId) return undefined;
    if (this.options.peerRole?.(sourcePeerId) === "contained") {
      return this.errorEnvelope(envelope, { code: "capability_denied", message: "Contained peers cannot originate binary transfers." });
    }
    const required: FederationCapability =
      envelope.kind === "blob_chunk" ? (envelope.purpose === "file_push" ? "resumable_blobs" : "turn_input_blobs") : "service_forward_v2";
    const source = this.connections.get(sourcePeerId);
    if (source?.capabilities.includes(required)
      && (envelope.kind !== "blob_chunk" || envelope.purpose !== "file_push" || source.capabilities.includes("file_push"))) return undefined;
    return this.errorEnvelope(envelope, {
      code: "capability_denied",
      message: envelope.kind === "blob_chunk"
        ? `Federation blob transfer requires ${required}.`
        : "Federation service streams require service_forward_v2.",
    });
  }

  private checkAdditionalCapabilities(
    envelope: FederationRequestEnvelope,
    sourcePeerId: FederationInstanceId | undefined,
  ): FederationErrorEnvelope | undefined {
    if (!sourcePeerId) return undefined;
    const requiredCapabilities =
      this.options.additionalRequiredCapabilities?.(envelope) ?? [];
    const source = this.connections.get(sourcePeerId);
    const denied = requiredCapabilities.find(
      (capability) => !source?.capabilities.includes(capability),
    );
    if (!denied) return undefined;
    return this.errorEnvelope(envelope, {
      code: "capability_denied",
      message: `Method ${envelope.method} requires ${denied}.`,
    });
  }

  private checkDeadline(
    envelope: FederationProtocolEnvelope,
  ): FederationErrorEnvelope | undefined {
    if (envelope.deadlineAt === undefined || envelope.deadlineAt > this.now()) {
      return undefined;
    }
    return this.errorEnvelope(envelope, {
      code: "deadline_expired",
      message: "Federation request deadline expired.",
    });
  }

  private replyToSource(
    route: Omit<FederationRouteParams, "envelope">,
    envelope: FederationProtocolEnvelope,
  ): void {
    if (!route.sourcePeerId) return;
    const connection = this.connections.get(route.sourcePeerId);
    if (envelope.kind !== "error") {
      connection?.sendEnvelope(envelope);
      return;
    }
    // A failed audit write must not withhold the refusal; it still throws after.
    try {
      route.beforeRefusalReply?.(envelope.error.code);
    } finally {
      connection?.sendEnvelope(envelope);
    }
  }

  private errorEnvelope(
    envelope: FederationProtocolEnvelope,
    error: { code: string; message: string },
  ): FederationErrorEnvelope {
    return {
      id: `${envelope.id}:error`,
      kind: "error",
      requestId: envelope.kind === "request" ? envelope.id : undefined,
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: this.options.localInstanceId,
      targetInstanceId: envelope.sourceInstanceId,
      createdAt: this.now(),
      error,
    };
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private trustedRelayPeerId(): FederationInstanceId | undefined {
    const configured = this.options.trustedRelayPeerId;
    return typeof configured === "function" ? configured() : configured;
  }
}

type FederationRouteParams = {
  envelope: FederationProtocolEnvelope;
  sourcePeerId?: FederationInstanceId;
  forwardBlob?: (hop: FederationInstanceId, envelope: FederationBlobChunkEnvelope) => Promise<void>;
  /** Runs before an error reply is sent, so the refusal is audited first. */
  beforeRefusalReply?: (code: string) => void;
};

const refusalCodes = new Set([
  "capability_denied", "relay_origin_mismatch", "deadline_expired", "instance_shutting_down",
  "blob_handler_unavailable", "blob_transfer_failed", "handler_failed", "method_not_found",
  "missing_target", "relay_hop_limit", "relay_not_authorized", "target_unavailable",
  "protocol_mismatch", PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
]);

export type FederationRefusalAudit = {
  reason: string;
  peerId: FederationInstanceId;
  method: string;
  role: FederationPeerRole;
  createdAt: number;
};

export class FederationRoleDeniedError extends Error {}
