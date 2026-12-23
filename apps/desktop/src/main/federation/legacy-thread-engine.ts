import { materializeFederationThreadRead, type FederationThreadReadResponse } from "./federation-thread-read";
import { legacyDirectory } from "./legacy-directory";
import type { TranscriptSink } from "@pwragent/owner-core/owner-transcripts";
import type { TranscriptSubscribers } from "./transcript-subscribers";
import { FEDERATION_BACKEND_METHODS } from "@pwragent/federation/federation-backend-methods";
import type { FederationRouter } from "@pwragent/federation/federation-router";
import type { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import type { OwnerCapabilitiesHost, OwnerOperationContext, RenameThread, TurnContext } from "@pwragent/owner-core/owner-capabilities";
import { decideThreadAuthority } from "@pwragent/owner-core/thread-origin";
import type { FederationRequestEnvelope } from "@pwragent/shared/contracts/federation";
import type { RenameThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationQueueProjection, NavigationQueueProjectionRequest, FederationNavigationPageRequest, FederationNavigationPageResult, NavigationSelectedDetailRequest, NavigationSelectedDetailResponse } from "@pwragent/shared/contracts/navigation";
import type { FederationRpcRequestOptions } from "./federation-rpc";
import { admittedDetails, admittedQueues } from "../app-server/detail-admission";
import { NavigationQueryError } from "../app-server/navigation-query-store";
import { NAVIGATION_QUERY_MAX_RESULT_BYTES } from "@pwragent/shared/contracts/navigation";
import type { FederationWireTurnInputItem } from "./federation-turn-ingress";
import type { FederationProtocolEngine, HistoryEngine, TurnEngine } from "./federation-coordinator";
import { START_TURN_TIMEOUT_MS } from "./start-turn-timeout";

export function singleFlightRpcKey(method: string, params: unknown): string {
  return JSON.stringify([method, params], (key, value: unknown) => {
    if (key === "deadlineAt" || key === "diagnostic") return undefined;
    return value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : value;
  });
}

export class LegacyV2Engine implements FederationProtocolEngine {
  static directory = legacyDirectory;

  static transcript(index: TranscriptSubscribers, deliver: TranscriptSink["deliver"]): TranscriptSink {
    return {
      interested: event => !event.federationLocalOnly && !event.federationTarget && index.wantsDelta(event),
      deliver,
    };
  }

  constructor(private readonly rpc: FederationRpcEndpoint,
    private readonly prepare?: (input: Parameters<TurnEngine["start"]>[0]["input"]) => Promise<FederationWireTurnInputItem[]>) {}

  readonly history: HistoryEngine = async params => materializeFederationThreadRead(
    await this.rpc.request<FederationThreadReadResponse>({ method: FEDERATION_BACKEND_METHODS.readThread, params }),
  );

  readonly turns: TurnEngine = {
    start: async request => {
      const input = this.prepare ? await this.prepare(request.input) : request.input;
      return this.rpc.request({ method: FEDERATION_BACKEND_METHODS.startTurn, params: { ...request, input }, timeoutMs: START_TURN_TIMEOUT_MS });
    },
    // V1 inline inputs are part of the caller's hash. Never stage or qualify them.
    submit: params => this.rpc.request({ method: FEDERATION_BACKEND_METHODS.submitTurnRequest, params }),
    get: params => this.rpc.request({ method: FEDERATION_BACKEND_METHODS.getTurnRequest, params }),
  };

  sidebar(request: FederationNavigationPageRequest, options?: FederationRpcRequestOptions) {
    const method = FEDERATION_BACKEND_METHODS.getNavigationQueryPage;
    return this.rpc.request<FederationNavigationPageResult>({
      method, params: request, singleFlightKey: singleFlightRpcKey(method, request), ...options,
    });
  }

  async queue(request: NavigationQueueProjectionRequest, options?: FederationRpcRequestOptions) {
    const { federationTarget: _target, ref: { backend, threadId }, ...fields } = request;
    const params = { ...fields, ref: { backend, threadId } };
    const method = FEDERATION_BACKEND_METHODS.getNavigationQueueProjection;
    const response = await this.rpc.request<NavigationQueueProjection>({
      method, params, singleFlightKey: singleFlightRpcKey(method, params), ...options,
    });
    options?.signal?.throwIfAborted();
    const bytes = Buffer.byteLength(JSON.stringify(response));
    if (bytes > NAVIGATION_QUERY_MAX_RESULT_BYTES) {
      throw new NavigationQueryError("navigation_item_too_large", "Navigation page exceeds its result budget.");
    }
    const { codecBytes: _untrusted, ...result } = response;
    admittedQueues.set(result, bytes);
    return result;
  }

  async selectedDetail(request: NavigationSelectedDetailRequest, rpcOptions?: FederationRpcRequestOptions) {
    const { federationTarget: _target, ref: { backend, threadId }, ...fields } = request;
    const owner = { ...fields, ref: { backend, threadId } };
    const method = request.lookup === "thread-link"
      ? FEDERATION_BACKEND_METHODS.getNavigationThreadLinkDetail
      : FEDERATION_BACKEND_METHODS.getNavigationSelectedDetail;
    const params = request.lookup || request.collection
      ? owner
      : { ...owner, supportsPagedEnvironmentActionRuns: true };
    const response = await this.rpc.request<NavigationSelectedDetailResponse>({
      // Older peers must report an unsupported method instead of interpreting
      // a hover-card request as an ordinary selected-thread read.
      method,
      params,
      singleFlightKey: singleFlightRpcKey(method, params),
      ...rpcOptions,
    });
    // Charge even spoofed viewer fields before stripping them.
    if (Buffer.byteLength(JSON.stringify(response)) > NAVIGATION_QUERY_MAX_RESULT_BYTES) {
      throw new NavigationQueryError("navigation_item_too_large", "Navigation page exceeds its result budget.");
    }
    const { codecBytes: _untrusted, ...result } = response;
    admittedDetails.set(result, {});
    return result;
  }

  renameThread(request: RenameThread) {
    return this.rpc.request<RenameThreadResponse>({ method: FEDERATION_BACKEND_METHODS.renameThread, params: request });
  }
}

export type EnvelopeAuthority = (request: FederationRequestEnvelope, peer: string) =>
  (Pick<OwnerOperationContext, "threads" | "origin" | "signal" | "grants"> & {
    turnGrants?: TurnContext["current"];
  }) | undefined;

export function legacyTurnContext(params: { router: FederationRouter; envelopeAuthority?: EnvelopeAuthority },
  envelope: FederationRequestEnvelope, peer?: string, delegatedNamespace?: string): TurnContext {
  const principal = envelope.sourceInstanceId;
  const link = peer && params.router.getConnection(peer);
  const access = peer ? params.envelopeAuthority?.(envelope, peer) : undefined;
  return {
    owner: params.router.localInstanceId, principal, delegatedNamespace,
    route: !peer || principal === peer ? [principal] : [principal, peer],
    deadlineAt: envelope.deadlineAt, signal: access?.signal,
    current() {
      if (!peer || !link || params.router.getConnection(peer) !== link || (link.wireVersion === 3 && !access)) return;
      const live = access?.turnGrants?.();
      if (access && !live) return;
      return {
        control: link.capabilities.includes("turn_control") && (live?.control ?? true),
        durable: (live?.durable ?? true) && link.capabilities.includes("durable_turn_requests_v1"),
        attachments: (live?.attachments ?? true) && link.capabilities.includes("turn_input_blobs") && (link.wireVersion !== 3 || !!link.pwf3ThreadFiles?.canReceive()),
      };
    },
    allows: target => !access || access.threads.allows(() => [access.origin(target)]),
  };
}

export function registerLegacyThreads(router: FederationRouter, host: () => Pick<OwnerCapabilitiesHost, "threads">, authority?: EnvelopeAuthority) {
  router.registerHandler(FEDERATION_BACKEND_METHODS.renameThread, async (request, peer) => {
    const connection = peer && router.getConnection(peer);
    if (!peer || !connection) throw new Error("Missing rename connection");
    const principal = request.sourceInstanceId;
    const access = authority?.(request, peer);
    if (connection.wireVersion === 3 && !access) throw new Error("Missing request session");
    // Router has verified the source against this hop. Standalone / has
    // capability-based access and does not participate in origin stamping.
    return host().threads.rename({
      owner: router.localInstanceId, principal, route: principal === peer ? [principal] : [principal, peer],
      deadlineAt: request.deadlineAt,
      ...(access ?? {
        grants: { renameThread: connection.capabilities.includes("turn_control") },
        threads: decideThreadAuthority({ actor: principal, directAdmin: false, canOperate: true, fullThreadAccess: true }),
        origin: () => undefined,
      }),
    }, request.params as RenameThread);
  });
}
