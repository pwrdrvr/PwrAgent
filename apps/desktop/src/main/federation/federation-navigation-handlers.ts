import type { DetailContext, SidebarContext } from "@pwragent/owner-core/owner-capabilities";
import type { FederationRequestEnvelope } from "@pwragent/shared/contracts/federation";
import type {
  NavigationLaunchpadConfigRequest,
  NavigationLaunchpadConfigResponse,
  NavigationQueryPage,
  NavigationQueryRequest,
  FederationNavigationPageRequest,
  NavigationQueueProjection,
  NavigationQueueProjectionRequest,
  NavigationSelectedDetailRequest,
  NavigationSelectedDetailResponse,
} from "@pwragent/shared/contracts/navigation";
import { FEDERATION_BACKEND_METHODS } from "@pwragent/federation/federation-backend-methods";
import type { FederationRouter } from "./federation-router";
import type { FederationRpcRequestOptions } from "./federation-rpc";
import { FederationNavigationPageDeltas } from "./federation-navigation-page-deltas";

export type NavigationBackendRequestOptions = FederationRpcRequestOptions & {
  /** Native transport demand. Never read from a request's serialized params. */
  localConsumerId?: string;
  detailContext?: DetailContext & { connectionId: number };
  sidebarContext?: SidebarContext & { connectionId: number };
};

// Stable for overlapping requests on one authenticated connection, including
// routed requests. A replacement must never join its predecessor's load.
const connectionIds = new WeakMap<object, number>();
let nextConnectionId = 0;

function connectionId(connection: object) {
  let id = connectionIds.get(connection);
  if (id === undefined) {
    id = ++nextConnectionId;
    connectionIds.set(connection, id);
  }
  return id;
}

export type DetailAuthority = (request: FederationRequestEnvelope, peer: string) =>
  Pick<DetailContext, "current" | "signal"> | undefined;

export type NavigationBackendOperations = {
  getNavigationQueryPage?(request: NavigationQueryRequest, options?: NavigationBackendRequestOptions): Promise<NavigationQueryPage>;
  getNavigationSelectedDetail?(request: NavigationSelectedDetailRequest, options?: NavigationBackendRequestOptions): Promise<NavigationSelectedDetailResponse>;
  getNavigationQueueProjection?(request: NavigationQueueProjectionRequest, options?: NavigationBackendRequestOptions): Promise<NavigationQueueProjection>;
  getNavigationLaunchpadConfig?(request: NavigationLaunchpadConfigRequest, options?: NavigationBackendRequestOptions): Promise<NavigationLaunchpadConfigResponse>;
};

/** Both transports register these handlers; only the native transport supplies local context. */
export function registerNavigationBackendHandlers(params: {
  router: FederationRouter;
  backend: NavigationBackendOperations;
  detailAuthority?: DetailAuthority;
  sidebarAuthority?: (envelope: FederationRequestEnvelope, peer: string) => (() => boolean) | undefined;
  localContext?: (envelope: FederationRequestEnvelope) => { consumerId: string } | undefined;
}): void {
  const options = (envelope: FederationRequestEnvelope): NavigationBackendRequestOptions => {
    const local = params.localContext?.(envelope);
    return {
      deadlineAt: envelope.deadlineAt,
      requesterInstanceId: envelope.sourceInstanceId,
      ...(local ? { localConsumerId: local.consumerId } : {}),
    };
  };
  if (params.backend.getNavigationQueryPage) {
    const deltas = new FederationNavigationPageDeltas();
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.getNavigationQueryPage, async (envelope, sourcePeerId) => {
      const { ownerPageBase, reuseOwnerMetadata, ...request } = envelope.params as FederationNavigationPageRequest;
      if (request.inventory === "viewer" && !params.localContext?.(envelope)) {
        throw new Error("Viewer navigation inventory is available only on its local machine.");
      }
      const connection = sourcePeerId && params.router.getConnection(sourcePeerId);
      const access = options(envelope);
      if (!params.localContext && request.consumer === "main-sidebar") {
        if (!sourcePeerId || !connection) throw new Error("Missing sidebar connection");
        const principal = envelope.sourceInstanceId;
        const session = params.sidebarAuthority?.(envelope, sourcePeerId);
        access.sidebarContext = {
          connectionId: connectionId(connection),
          owner: params.router.localInstanceId, principal, deadlineAt: envelope.deadlineAt,
          route: principal === sourcePeerId ? [principal] : [principal, sourcePeerId],
          current: () => ({
            navigation: params.router.getConnection(sourcePeerId) === connection
              && params.router.authenticatesOrigin(envelope, sourcePeerId) && connection.capabilities.includes("thread_navigation")
              && (session ? session() : connection.wireVersion !== 3),
            git: true, // Legacy navigation has no separate Git projection grant.
          }),
        };
      }
      const read = async (query: NavigationQueryRequest) => {
        const page = await params.backend.getNavigationQueryPage!(query, access);
        // Coalesced readers can have different session lifetimes.
        if (access.sidebarContext && !access.sidebarContext.current().navigation) throw new Error("Sidebar permission withdrawn");
        return page;
      };
      if (connection && !params.localContext && request.consumer === "main-sidebar" && typeof ownerPageBase === "string"
        && ownerPageBase.length <= 128 && connection.capabilities.includes("navigation_page_deltas_v1")) {
        // Pins offer both proofs. A matching complete revision skips fingerprinting;
        // otherwise the token can still save the unchanged siblings.
        const pins = request.readReason === "pins" && request.query.kind === "group-members";
        const page = await read({ ...request,
          completeBaselineRevision: pins || ownerPageBase === "" ? request.completeBaselineRevision : undefined,
          retainedRange: undefined, windowPageBase: undefined });
        // The pin cache retains only complete groups. A group growing past
        // one page may still reuse the complete base it just outgrew.
        if (page.unchanged || (pins && !page.complete && ownerPageBase === "")) return page;
        return deltas.encode(envelope.sourceInstanceId, connection, { ...request, ownerPageBase, reuseOwnerMetadata }, page);
      }
      return read(request);
    });
  }
  if (params.backend.getNavigationSelectedDetail || params.backend.getNavigationQueueProjection) {
    const read = async (envelope: FederationRequestEnvelope, peer?: string) => {
      const access = options(envelope);
      let workspace = false;
      if (!params.localContext) {
        const connection = peer && params.router.getConnection(peer);
        if (!connection || !peer) throw new Error("Missing detail connection");
        const session = params.detailAuthority?.(envelope, peer);
        const principal = envelope.sourceInstanceId;
        if (session?.signal) access.signal = session.signal;
        access.detailContext = {
          connectionId: connectionId(connection), owner: params.router.localInstanceId, principal,
          route: peer === principal ? [peer] : [principal, peer],
          deadlineAt: envelope.deadlineAt, ...(access.signal && { signal: access.signal }),
          current: () => {
            const grants = session?.current();
            return {
              detail: params.router.getConnection(peer) === connection && params.router.authenticatesOrigin(envelope, peer)
                && connection.capabilities.includes("thread_detail") && (grants?.detail ?? connection.wireVersion !== 3),
              git: grants?.git ?? connection.wireVersion !== 3,
            };
          },
        };
        const grants = access.detailContext.current();
        if (!grants.detail) throw new Error("Detail permission denied");
        workspace = grants.git;
      }
      if (envelope.method === FEDERATION_BACKEND_METHODS.getNavigationQueueProjection) {
        const result = await params.backend.getNavigationQueueProjection!(
          envelope.params as NavigationQueueProjectionRequest, access);
        if (access.detailContext && !access.detailContext.current().detail) throw new Error("Queue permission withdrawn");
        return result;
      }
      const request = envelope.params as NavigationSelectedDetailRequest;
      const result = await params.backend.getNavigationSelectedDetail!(
        envelope.method === FEDERATION_BACKEND_METHODS.getNavigationThreadLinkDetail
          ? { ...request, lookup: "thread-link" } : request, access);
      const grants = access.detailContext?.current();
      if (grants && (!grants.detail || workspace && !grants.git)) throw new Error("Detail permission withdrawn");
      return result;
    };
    if (params.backend.getNavigationSelectedDetail) {
      params.router.registerHandler(FEDERATION_BACKEND_METHODS.getNavigationSelectedDetail, read);
      params.router.registerHandler(FEDERATION_BACKEND_METHODS.getNavigationThreadLinkDetail, read);
    }
    if (params.backend.getNavigationQueueProjection) {
      params.router.registerHandler(FEDERATION_BACKEND_METHODS.getNavigationQueueProjection, read);
    }
  }
  if (params.backend.getNavigationLaunchpadConfig) {
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.getNavigationLaunchpadConfig, (envelope) =>
      params.backend.getNavigationLaunchpadConfig!(envelope.params as NavigationLaunchpadConfigRequest, options(envelope)));
  }
}
