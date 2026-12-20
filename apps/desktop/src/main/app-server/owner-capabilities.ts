import { decideThreadAuthority } from "@pwragent/owner-core/thread-origin";
import type { FederationProtocolEngine } from "../federation/federation-coordinator";
import { getDesktopNavigationQueryStore } from "./navigation-query-store";
import { isExplicitSettledPrRequest, navigationPullRequestProjection } from "./navigation-query-source";
import { createOwnerCapabilitiesHost, OwnerNavigationService, type SidebarContext, type SidebarSource, type OwnerCapabilitiesHost } from "@pwragent/owner-core/owner-capabilities";
import { getDesktopNavigationDetailService } from "./navigation-detail-service";
import type { DesktopBackendRegistry } from "./backend-registry";

export const ownerNavigation = new OwnerNavigationService(({ signal }, request, source) =>
  getDesktopNavigationQueryStore().readPage({
    ...source, request, incremental: true,
    pullRequests: navigationPullRequestProjection({
      kind: request.query.kind, signal, backgroundValidation: true, backend: request.backend,
      explicitSettledDemand: isExplicitSettledPrRequest(request),
    }),
  }));

export function localDetailContext(owner: string, signal?: AbortSignal, deadlineAt?: number) {
  return { owner, principal: owner, route: [owner], signal, deadlineAt, current: () => ({ detail: true, git: true }) };
}

export function localSidebarContext(owner: string, signal?: AbortSignal, deadlineAt?: number): SidebarContext {
  return { owner, principal: owner, route: [owner], signal, deadlineAt, current: () => ({ navigation: true, git: true }) };
}

type Registry = Pick<DesktopBackendRegistry, "renameThread">;
const hosts = new WeakMap<Registry, OwnerCapabilitiesHost>();

// Desktop and headless share a registry lifetime. Do not start federation or
// open the registry eagerly to install a listener.
export function ownerCapabilities(registry: Registry): OwnerCapabilitiesHost {
  let host = hosts.get(registry);
  if (!host) {
    host = createOwnerCapabilitiesHost(registry, ownerNavigation);
    hosts.set(registry, host);
  }
  return host;
}

export function localEngine(owner: string, host: OwnerCapabilitiesHost, source?: SidebarSource): FederationProtocolEngine {
  return {
    sidebar: (request, options) => {
      if (!source) throw new Error("Missing local sidebar source");
      return host.navigation.sidebar(localSidebarContext(owner, options?.signal, options?.deadlineAt), request, source);
    },
    queue: async (request, options) => getDesktopNavigationDetailService().readQueueProjection(request, {
      service: host.navigation, context: localDetailContext(owner, options?.signal, options?.deadlineAt),
    }),
    selectedDetail: (request, options) => host.navigation.selectedDetail(
      localDetailContext(owner, options?.signal, options?.deadlineAt), request,
      { read: (query, demand) => getDesktopNavigationDetailService().readSelectedDetail(query, demand) },
    ),
    renameThread: request => host.threads.rename({
      owner, principal: owner, route: [owner], grants: { renameThread: true },
      threads: decideThreadAuthority({ actor: owner, directAdmin: true, canOperate: true, fullThreadAccess: true }),
      origin: () => undefined,
    }, request),
  };
}
