import type { DetailContext, SidebarContext } from "@pwragent/owner-core/owner-capabilities";
import type { FederationRequestEnvelope } from "@pwragent/shared/contracts/federation";
import {
  NAVIGATION_QUERY_MAX_PAGE_ROWS,
  NAVIGATION_QUERY_MAX_RESULT_BYTES,
  NAVIGATION_RANGE_REVALIDATION_MAX_PAGES,
  type NavigationLaunchpadConfigRequest,
  type NavigationLaunchpadConfigResponse,
  type NavigationQueryPage,
  type NavigationQueryRequest,
  type FederationNavigationPageRequest,
  type FederationNavigationPageResult,
  type FederationNavigationRangeBase,
  type FederationNavigationRangePage,
  type NavigationQueueProjection,
  type NavigationQueueProjectionRequest,
  type NavigationSelectedDetailRequest,
  type NavigationSelectedDetailResponse,
} from "@pwragent/shared/contracts/navigation";
import { FEDERATION_BACKEND_METHODS } from "@pwragent/federation/federation-backend-methods";
import type { FederationRouter } from "./federation-router";
import type { FederationRpcRequestOptions } from "./federation-rpc";
import { compactRangePage, compactRangeRows, FederationNavigationPageDeltas } from "./federation-navigation-page-deltas";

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

/** Shape only. Each token is the viewer's claim about its own copy, checked against owner fingerprints. */
function rangeBases(value: unknown): FederationNavigationRangeBase[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > NAVIGATION_RANGE_REVALIDATION_MAX_PAGES) return undefined;
  return value.every((base: Partial<FederationNavigationRangeBase> | null) => !!base && typeof base === "object"
    && Number.isSafeInteger(base.pageSize) && base.pageSize! >= 1 && base.pageSize! <= NAVIGATION_QUERY_MAX_PAGE_ROWS
    && typeof base.base === "string" && base.base.length <= 128
    && (base.reuseOwnerMetadata === undefined || base.reuseOwnerMetadata === true)) ? value : undefined;
}

/** One reply for a retained range. Each page continues this generation through the same
 * authorized read, following the owner's own cursors, so no viewer cursor steers the walk. */
async function revalidateRange(params: {
  request: NavigationQueryRequest;
  page: NavigationQueryPage;
  head: ReturnType<FederationNavigationPageDeltas["offer"]>;
  reuseRangeRows: boolean;
  bases: FederationNavigationRangeBase[];
  deadlineAt?: number;
  read(request: NavigationQueryRequest): Promise<NavigationQueryPage>;
  offer(request: FederationNavigationPageRequest, page: NavigationQueryPage): ReturnType<FederationNavigationPageDeltas["offer"]>;
  permitted(): boolean;
}): Promise<FederationNavigationPageResult> {
  const { request, page: first, head } = params;
  const startedAt = Date.now();
  // The head page is already owed. Spend at most half of what remains on more pages.
  const stopAt = params.deadlineAt === undefined ? Infinity : startedAt + (params.deadlineAt - startedAt) / 2;
  const pages: FederationNavigationRangePage[] = [head.result];
  const offers = [head];
  let bytes = head.bytes + Buffer.byteLength(",\"ownerRangePages\":[]");
  let previous = first;
  for (const { pageSize, base, reuseOwnerMetadata } of params.bases) {
    if (previous.complete || !previous.nextCursor || Date.now() >= stopAt) break;
    const continuation: NavigationQueryRequest = { ...request, cursor: previous.nextCursor, pageSize,
      readReason: request.readReason === "pins" ? "pins" : "continuation",
      anchor: undefined, completeBaselineRevision: undefined, retainedRange: undefined, windowPageBase: undefined };
    let next: NavigationQueryPage;
    try {
      next = await params.read(continuation);
    } catch {
      // An expired cursor, a busy owner or a withdrawn grant ends the batch. The viewer reads the rest.
      break;
    }
    if (next.unchanged || next.rangeUnchanged || next.generation !== first.generation
      || next.ownerEpoch !== first.ownerEpoch || next.queryKey !== first.queryKey) break;
    const offer = params.offer({ ...continuation, ownerPageBase: base, ...(reuseOwnerMetadata && { reuseOwnerMetadata }) }, next);
    const compact = compactRangePage(offer.result, first);
    const size = compact === offer.result ? offer.bytes : Buffer.byteLength(JSON.stringify(compact));
    if (bytes + size + 1 > NAVIGATION_QUERY_MAX_RESULT_BYTES) break;
    offer.commit();
    bytes += size + 1;
    pages.push(compact);
    offers.push(offer);
    previous = next;
  }
  // Pages read before a withdrawal must not leave with the head page.
  if (!params.permitted()) throw new Error("Sidebar permission withdrawn");
  if (pages.length === 1) return head.result;
  if (params.reuseRangeRows) compactRangeRows(pages, offers);
  return { ...pages[0]!, ownerRangePages: pages.slice(1) };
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
      const { ownerPageBase, reuseOwnerMetadata, ownerRange, reuseRangeRows, ...request } = envelope.params as FederationNavigationPageRequest;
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
        if (page.unchanged) return page;
        const head = deltas.offer(envelope.sourceInstanceId, connection, { ...request, ownerPageBase, reuseOwnerMetadata }, page);
        head.commit();
        const bases = rangeBases(ownerRange);
        if (!bases || request.cursor || request.anchor || page.complete || !page.nextCursor
          || !connection.capabilities.includes("navigation_range_revalidation_v1")) return head.result;
        return await revalidateRange({ request, page, head, bases, reuseRangeRows: reuseRangeRows === true, deadlineAt: envelope.deadlineAt, read,
          offer: (continuation, next) => deltas.offer(envelope.sourceInstanceId, connection, continuation, next),
          permitted: () => !access.sidebarContext || access.sidebarContext.current().navigation });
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
