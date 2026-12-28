import { decideThreadAuthority } from "@pwragent/owner-core/thread-origin";
import type { DurableTurnRequestService } from "@pwragent/owner-core/durable-turn-request-service";
import type { FederationProtocolEngine, TurnEngine } from "../federation/owner-operations";
import { timeHistory } from "../federation/pwf3-telemetry";
import { getDesktopNavigationQueryStore } from "./navigation-query-store";
import { isExplicitSettledPrRequest, navigationPullRequestProjection } from "./navigation-query-source";
import { createOwnerCapabilitiesHost, OwnerHistory, OwnerNavigationService, type SidebarContext, type SidebarSource, type OwnerCapabilitiesHost } from "@pwragent/owner-core/owner-capabilities";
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

type Registry = Pick<DesktopBackendRegistry, "renameThread"> & Partial<Pick<DesktopBackendRegistry, "onEvent" | "readThread">>;
type HistoryPort = Partial<Pick<DesktopBackendRegistry, "readThread" | "readHistoryTail">>;
const histories = new WeakMap<HistoryPort, OwnerHistory>();

export function ownerHistory(registry: HistoryPort) {
  let service = histories.get(registry);
  if (!service) {
    service = new OwnerHistory({
      async readHistoryTail(request) {
        if (!registry.readHistoryTail) return { kind: "unavailable", reason: "unsupported" };
        return timeHistory("tail", () => registry.readHistoryTail!(request));
      },
      readThread(request) {
        if (!registry.readThread) throw new Error("Missing owner history port");
        return registry.readThread(request);
      },
    });
    histories.set(registry, service);
  }
  return service;
}

const hosts = new WeakMap<Registry, OwnerCapabilitiesHost>();

// Desktop and headless share a registry lifetime. Do not start federation or
// open the registry eagerly to install a listener.
export function ownerCapabilities(registry: Registry): OwnerCapabilitiesHost {
  let host = hosts.get(registry);
  if (!host) {
    host = createOwnerCapabilitiesHost(registry, ownerNavigation, ownerHistory(registry));
    hosts.set(registry, host);
  }
  return host;
}

export function subscribeLocalTranscript(registry: Registry,
  deliver: import("@pwragent/owner-core/owner-transcripts").TranscriptSink["deliver"],
  onMembershipChange?: (flush: () => void) => () => void) {
  const { transcripts } = ownerCapabilities(registry);
  const stop = transcripts.subscribe({
    interested: () => true,
    deliver,
  });
  const detach = onMembershipChange?.(() => transcripts.stream.flush());
  return () => {
    detach?.();
    stop();
  };
}

export function localEngine(owner: string, host: OwnerCapabilitiesHost, source?: SidebarSource, ports?: {
  inbox?: DurableTurnRequestService;
  start?: TurnEngine["start"];
  nativePayloadHash?: string;
  /** A paired or delegated writer can lose its authority inside inbox admission. */
  current?: () => boolean;
}): FederationProtocolEngine {
  const context = (delegatedNamespace?: string) => ({
    owner, principal: owner, route: [owner], delegatedNamespace, allows: () => true,
    current: () => ports?.current && !ports.current() ? undefined : { control: true, durable: true, attachments: true },
  });
  return {
    history: request => host.history.readThread(request),
    turns: {
      async start(request) {
        const start = ports?.start;
        if (!start) throw new Error("Missing local turn port");
        return host.turns.start(context(), request, () => start(request));
      },
      async submit(request) {
        if (!ports?.inbox) throw new Error("Missing local inbox");
        return host.turns.submit(context(request.callerScope), ports.inbox, request, ports.nativePayloadHash);
      },
      async get(request) {
        if (!ports?.inbox) throw new Error("Missing local inbox");
        return host.turns.get(context(request.callerScope), ports.inbox, request);
      },
    },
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
