import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import type {
  FederationNavigationPageRequest,
  NavigationQuery,
  NavigationQueryPage,
} from "@pwragent/shared/contracts/navigation";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { FederationCoordinator } from "../federation/federation-coordinator";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { network } from "./helpers/pwf3-desktop-network";

const sampleQueries: readonly NavigationQuery[] = [
  { kind: "lens", lens: "inbox" },
  { kind: "lens", lens: "attention" },
  { kind: "directory-index" },
  { kind: "directory", directoryKey: "dir-1" },
  { kind: "children", parent: { backend: "codex", threadId: "t1" } },
  { kind: "group-members", roots: [{ backend: "codex", threadId: "t1" }] },
  { kind: "exact", identities: [{ backend: "codex", threadId: "t1" }] },
  { kind: "search", text: "pwf3" },
  { kind: "model-inventory" },
  { kind: "messaging-threads" },
  { kind: "messaging-projects" },
  { kind: "star-map", filters: {} },
  { kind: "star-map-geometry" },
];

const sampleConsumers = [
  "main-sidebar",
  "remote-window",
  "agent-tool",
  "exact-link",
  "messaging-browse",
  "search",
] as const;

describe("PWF3 navigation routing and subscription resilience", () => {
  it("routes every navigation query kind and consumer to the native engine when available", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...sampleQueries),
        fc.constantFrom(...sampleConsumers),
        (query, consumer) => {
          const request: FederationNavigationPageRequest = {
            protocol: 2,
            consumer,
            query,
          };
          const nativeEngine = {
            history: vi.fn(),
            turns: { start: vi.fn(), submit: vi.fn(), get: vi.fn() },
            sidebar: vi.fn(),
            queue: vi.fn(),
            selectedDetail: vi.fn(),
            renameThread: vi.fn(),
          };
          const legacy = vi.fn(() => {
            throw new Error("Native operation required");
          });

          const selected = FederationCoordinator.sidebar(request, {
            available: () => nativeEngine,
            legacy,
          });
          expect(selected).toBe(nativeEngine);
          expect(legacy).not.toHaveBeenCalled();
        },
      ),
    );
  });

  it.each([false, true])(
    "serves directory-index, directory, and exact queries over native PWF3 via remoteNavigationReader (gateway %s)",
    async (routed) => {
      const graph = await network(routed);
      const counts = { total: 1, active: 0, unread: 0, review: 0 };
      const workspacePage: NavigationQueryPage = {
        protocol: 2,
        queryKey: "directory-index:all",
        generation: "rev-1",
        ownerEpoch: "owner/epoch-1",
        countsRevision: "rev-1",
        counts,
        coverage: { state: "complete" },
        entries: [],
        directories: [
          {
            key: "directory:/repo/PwrAgnt",
            label: "PwrAgnt",
            path: "/repo/PwrAgnt",
            kind: "directory",
            counts,
            pinnedRootCount: 0,
            unpinnedRootCount: 1,
            launchpadPresent: false,
          },
        ],
        complete: true,
      };
      const getNavigationQueryPage = vi.fn(async () => workspacePage);
      Object.assign(graph.owner.desktop.backend, { getNavigationQueryPage });

      const runtime = new DesktopFederationRuntime();
      Object.assign(runtime, {
        application: graph.viewer.engine,
      });

      const target = { scope: "remote" as const, instanceId: "owner" };
      for (const request of [
        { protocol: 2 as const, consumer: "main-sidebar" as const, query: { kind: "directory-index" as const } },
        { protocol: 2 as const, consumer: "main-sidebar" as const, query: { kind: "directory" as const, directoryKey: "directory:/repo/PwrAgnt" } },
        {
          protocol: 2 as const,
          consumer: "remote-window" as const,
          query: { kind: "exact" as const, identities: [{ backend: "codex" as const, threadId: "t1", ownerInstanceId: "owner" }] },
        },
      ]) {
        const read = runtime.remoteNavigationReader(target, request);
        const result = await read(request);
        expect(result.directories?.[0]?.key).toBe("directory:/repo/PwrAgnt");
        expect(result.generation).toBe("rev-1");
      }

      expect(getNavigationQueryPage).toHaveBeenCalledTimes(3);
      expect(graph.legacy).not.toHaveBeenCalled();
    },
  );

  it("never throws CommandError uncaught or falls back to legacy envelopes during subscription sync", () => {
    const runtime = new DesktopFederationRuntime();
    const sendEnvelopeToTarget = vi.fn();
    const clearNativeWatches = vi.fn();
    Object.assign(runtime, {
      localInstanceId: "pwr_local",
      canOriginateNotification: () => true,
      awaitingAdvertisedRoute: () => false,
      remotePeerSupportsThreadSelection: () => true,
      sendEnvelopeToTarget,
      clearNativeWatches,
      router: {
        getConnection: () => ({ wireVersion: 3, capabilities: ["shutdown_notice"] }),
      },
      application: {
        client: () => {
          throw new CommandError(WireErrorCode.ERR_SCOPE_DENIED);
        },
      },
    });

    expect(() =>
      runtime.setEventSubscriptions("remote-thread-summaries", [
        { sourceInstanceId: "pwr_contained_or_closing", eventClasses: ["navigation"] },
      ]),
    ).not.toThrow();

    expect(() =>
      (runtime as unknown as { syncNativeControl(peer: string): void }).syncNativeControl(
        "pwr_contained_or_closing",
      ),
    ).not.toThrow();

    // Denied/unavailable native routes must never fall back to legacy envelopes.
    expect(sendEnvelopeToTarget).not.toHaveBeenCalled();
    expect(clearNativeWatches).toHaveBeenCalled();
  });

  it("installs the complete nextPeers directory before disconnecting dropped relayed peers", () => {
    const runtime = new DesktopFederationRuntime();
    const peerA = "pwr_a";
    const peerB = "pwr_b";
    const observedDirectorySizes: number[] = [];
    const observedPeerBPresent: boolean[] = [];

    const internal = runtime as unknown as {
      localInstanceId: string;
      remotePeerDirectory: Map<string, unknown>;
      remotePeerRoutes: Map<string, string>;
      remotePeerSources: Map<string, string>;
      remotePeerDirectoriesBySource: Map<string, Map<string, unknown>>;
      remoteThreadSummaryCache: { invalidate(peerId: string): void };
      reconcileRemotePeerDirectory(options: { storedById: Map<string, unknown> }): void;
    };
    internal.localInstanceId = "pwr_local";
    internal.remotePeerDirectory.set(peerA, {
      id: peerA, label: "Peer A", role: "client", status: "connected", capabilities: [],
    });
    internal.remotePeerDirectory.set(peerB, {
      id: peerB, label: "Peer B", role: "client", status: "connected", capabilities: [],
    });
    internal.remotePeerRoutes.set(peerB, "pwr_gateway");
    internal.remotePeerSources.set(peerB, "pwr_gateway");
    internal.remotePeerDirectoriesBySource.set(
      "pwr_gateway",
      new Map([
        [peerA, { id: peerA, label: "Peer A", role: "client", status: "disconnected", capabilities: [] }],
        [peerB, { id: peerB, label: "Peer B", role: "client", status: "connected", capabilities: [] }],
      ]),
    );
    Object.assign(runtime, {
      router: {
        getConnection: (id: string) =>
          id === "pwr_gateway" ? { peerId: "pwr_gateway", capabilities: ["gateway_relay"] } : undefined,
        listConnections: () => [],
      },
      isAuthorizedPeerDirectorySource: () => true,
      isPeerLocallyRevoked: () => false,
      publishPeerStatus: () => false,
      publishPeerLabelsChanged: () => undefined,
      publishHealthChanged: () => undefined,
      restoreSubscriptions: () => undefined,
      scheduleOutpostModelProxyReconcileIfConfigured: () => undefined,
      recordRecentPeerDisconnect: () => undefined,
      remoteThreadSummaryCache: {
        invalidate: () => {
          observedDirectorySizes.push(internal.remotePeerDirectory.size);
          observedPeerBPresent.push(internal.remotePeerDirectory.has(peerB));
        },
      },
    });

    internal.reconcileRemotePeerDirectory({ storedById: new Map() });

    expect(observedDirectorySizes).toEqual([2]);
    expect(observedPeerBPresent).toEqual([true]);
  });
});
