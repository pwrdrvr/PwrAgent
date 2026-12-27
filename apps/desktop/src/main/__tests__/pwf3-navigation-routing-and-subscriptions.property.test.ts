import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import type {
  FederationNavigationPageRequest,
  NavigationQuery,
  NavigationQueryPage,
  NavigationQueryRequest,
} from "@pwragent/shared/contracts/navigation";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { lensMetadata } from "@pwragent/shared/contracts/pwf3-navigation-fields";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { FederationCoordinator } from "../federation/federation-coordinator";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { RemoteThreadSummaryCache } from "../federation/remote-thread-summary-cache";
import { projectCodexEnvironmentRuntimeForWire, projectWorkspaceFullRow } from "../app-server/pwf3-owner-projections";
import { runtime as wireCodexEnvironmentRuntime } from "@pwragent/shared/contracts/pwf3-selected-detail";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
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

function createTestSummaryCache(options: {
  onPeerInterestChanged: () => void;
  onPeersRead?: () => void;
}): RemoteThreadSummaryCache {
  return new RemoteThreadSummaryCache({
    peers: () => {
      options.onPeersRead?.();
      return [];
    },
    fetchSnapshot: vi.fn(),
    fetchArchivedThreads: vi.fn(async () => []),
    peerStatus: () => ({}),
    onPeerInterestChanged: () => {
      options.onPeerInterestChanged();
    },
  });
}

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

  it("falls back to nativeReader for navigation-only peers and preserves CommandError on non-lens workspace reads", async () => {
    const runtime = new DesktopFederationRuntime();
    const reader = {
      read: vi.fn(async () => ({
        ok: true as const,
        value: {
          kind: "Page" as const,
          collection_rev: new Uint8Array(32),
          resume_epoch: 1,
          items: [],
          metadata: encodeValue(lensMetadata, {
            counts: { total: 0, active: 0, unread: 0, review: 0 },
            coverage: { state: "complete" },
          }),
        },
      })),
      describe: vi.fn(),
      queue: vi.fn(),
      selected: vi.fn(),
    };
    const rpcFor = vi.fn(() => {
      throw new Error("legacy rpc must not be called");
    });
    Object.assign(runtime, {
      rpcFor,
      application: {
        client: () => {
          throw new CommandError(WireErrorCode.ERR_SCOPE_DENIED);
        },
        navigation: () => reader,
        reader: () => reader,
      },
    });

    const lensRead = runtime.remoteNavigationReader(
      { scope: "remote", instanceId: "pwr_nav_only" },
      { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" } },
    );
    const lensPage = await lensRead({ protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" } });
    expect(lensPage.entries).toEqual([]);
    expect(reader.read).toHaveBeenCalledTimes(1);

    const nonLensQueries = sampleQueries.filter((query) => query.kind !== "lens");
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...nonLensQueries), async (query) => {
        const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query };
        const read = runtime.remoteNavigationReader({ scope: "remote", instanceId: "pwr_nav_only" }, request);
        await expect(read(request)).rejects.toMatchObject({
          code: WireErrorCode.ERR_SCOPE_DENIED,
        });
      }),
      { numRuns: dstRunCount(20) },
    );
    expect(rpcFor).not.toHaveBeenCalled();
  });

  it("resolves application.client once per subscription sync and skips aborted sessions (counterexample)", () => {
    const runtime = new DesktopFederationRuntime();
    const abortController = new AbortController();
    const watchOwner = vi.fn(() => ({ suspend: vi.fn(), resume: vi.fn(async () => undefined) }));
    const subscribeThread = vi.fn(() => ({ suspend: vi.fn(), resume: vi.fn(async () => undefined) }));
    const client = {
      threadsVersion: 5,
      sessionSignal: abortController.signal,
      watchOwner,
      subscribeThread,
    };
    const clientSpy = vi.fn(() => client);
    const sendEnvelopeToTarget = vi.fn();

    Object.assign(runtime, {
      localInstanceId: "pwr_local",
      canOriginateNotification: () => true,
      awaitingAdvertisedRoute: () => false,
      remotePeerSupportsThreadSelection: () => true,
      sendEnvelopeToTarget,
      application: { client: clientSpy },
    });

    runtime.setEventSubscriptions("remote-window", [
      { sourceInstanceId: "pwr_peer_1", eventClasses: ["navigation", "todo_feed"] },
    ]);
    // Must not re-resolve application.client inside syncNativeWatches (prevents stale-client split-brain).
    expect(clientSpy).toHaveBeenCalledTimes(1);
    expect(watchOwner).toHaveBeenCalledTimes(1);
    expect(sendEnvelopeToTarget).not.toHaveBeenCalled();

    // Once sessionSignal is aborted, subscription sync must clear watches without starting new streams.
    abortController.abort();
    runtime.setEventSubscriptions("remote-window", [
      { sourceInstanceId: "pwr_peer_1", eventClasses: ["navigation", "agent_notifications"] },
    ]);
    expect(clientSpy).toHaveBeenCalledTimes(2);
    expect(watchOwner).toHaveBeenCalledTimes(1);
    expect(sendEnvelopeToTarget).not.toHaveBeenCalled();
  });

  it("updates all peers and refreshes native grants before disconnecting in disconnectAdvertisedPeers (counterexample)", () => {
    const runtime = new DesktopFederationRuntime();
    const gatewayId = "pwr_gateway";
    const peerIds = ["pwr_a", "pwr_b", "pwr_c"];
    const events: string[] = [];
    const connectedSnapshotsDuringInvalidation: number[] = [];

    const internal = runtime as unknown as {
      localInstanceId: string;
      gatewayInstanceId: string;
      remotePeerDirectory: Map<string, { id: string; label: string; role: string; status: string; capabilities: string[] }>;
      remotePeerRoutes: Map<string, string>;
      remotePeerSources: Map<string, string>;
      remotePeerDirectoriesBySource: Map<string, Map<string, unknown>>;
      disconnectAdvertisedPeers(reason: string): void;
    };
    internal.localInstanceId = "pwr_local";
    internal.gatewayInstanceId = gatewayId;
    for (const peerId of peerIds) {
      internal.remotePeerDirectory.set(peerId, {
        id: peerId, label: peerId, role: "client", status: "connected", capabilities: [],
      });
      internal.remotePeerRoutes.set(peerId, gatewayId);
      internal.remotePeerSources.set(peerId, gatewayId);
    }

    const cache = createTestSummaryCache({
      onPeerInterestChanged: () => {
        events.push("interest");
        connectedSnapshotsDuringInvalidation.push(
          [...internal.remotePeerDirectory.values()].filter((peer) => peer.status === "connected").length,
        );
      },
    });

    Object.assign(runtime, {
      router: { getConnection: () => undefined, listConnections: () => [] },
      safeListStoredPeersMap: () => new Map(),
      publishPeerStatus: () => false,
      restoreSubscriptions: () => undefined,
      application: {
        refreshNative: () => events.push("refreshNative"),
      },
      connectBridge: {
        refresh: () => events.push("connectBridge"),
      },
      remoteThreadSummaryCache: cache,
    });

    internal.disconnectAdvertisedPeers("Gateway closed.");

    expect(events).toEqual(["refreshNative", "connectBridge", "interest"]);
    expect(connectedSnapshotsDuringInvalidation).toEqual([0]);
    cache.dispose();
  });

  it("coalesces N-peer batch disconnects to O(1) subscription recomputations across N=8, 16, 32", () => {
    for (const peerCount of [8, 16, 32]) {
      for (const mode of ["reconcile", "gateway-drop"] as const) {
        const runtime = new DesktopFederationRuntime();
        const gatewayId = "pwr_gateway";
        let interestNotifications = 0;
        let navigationPeerScans = 0;

        const internal = runtime as unknown as {
          localInstanceId: string;
          gatewayInstanceId: string;
          remotePeerDirectory: Map<string, { id: string; label: string; role: string; status: string; capabilities: string[] }>;
          remotePeerRoutes: Map<string, string>;
          remotePeerSources: Map<string, string>;
          remotePeerDirectoriesBySource: Map<string, Map<string, unknown>>;
          reconcileRemotePeerDirectory(options: { storedById: Map<string, unknown> }): void;
          disconnectAdvertisedPeers(reason: string): void;
        };
        internal.localInstanceId = "pwr_local";
        internal.gatewayInstanceId = gatewayId;

        const peerIds = Array.from({ length: peerCount }, (_, i) => `pwr_peer_${i}`);
        for (const peerId of peerIds) {
          internal.remotePeerDirectory.set(peerId, {
            id: peerId, label: peerId, role: "client", status: "connected", capabilities: [],
          });
          internal.remotePeerRoutes.set(peerId, gatewayId);
          internal.remotePeerSources.set(peerId, gatewayId);
        }

        const cache = createTestSummaryCache({
          onPeersRead: () => {
            navigationPeerScans += 1;
          },
          onPeerInterestChanged: () => {
            interestNotifications += 1;
          },
        });

        Object.assign(runtime, {
          router: {
            getConnection: (id: string) =>
              mode === "reconcile" && id === gatewayId
                ? { peerId: gatewayId, capabilities: ["gateway_relay"] }
                : undefined,
            listConnections: () => [],
          },
          safeListStoredPeersMap: () => new Map(),
          isAuthorizedPeerDirectorySource: () => true,
          isPeerLocallyRevoked: () => false,
          publishPeerStatus: () => false,
          publishPeerLabelsChanged: () => undefined,
          publishHealthChanged: () => undefined,
          restoreSubscriptions: () => undefined,
          scheduleOutpostModelProxyReconcileIfConfigured: () => undefined,
          recordRecentPeerDisconnect: () => undefined,
          remoteThreadSummaryCache: cache,
        });

        if (mode === "reconcile") {
          internal.remotePeerDirectoriesBySource.set(gatewayId, new Map());
          internal.reconcileRemotePeerDirectory({ storedById: new Map() });
        } else {
          internal.disconnectAdvertisedPeers("Gateway offline.");
        }

        // Regardless of N (8, 16, 32), one batch disconnect triggers exactly 1 interest flush and 1 peer scan.
        expect(interestNotifications).toBe(1);
        expect(navigationPeerScans).toBe(1);
        cache.dispose();
      }
    }
  });

  it("handles interleaved directory reconciliations, subscription bursts, CommandErrors, and nav reads under fc.scheduler DST", async () => {
    const peerPool = ["pwr_alpha", "pwr_beta", "pwr_gamma", "pwr_delta"] as const;

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(
          fc.oneof(
            fc.record({
              op: fc.constant("reconcile" as const),
              connectedMask: fc.integer({ min: 0, max: 15 }),
              gatewayRoute: fc.constantFrom("pwr_gw_1", "pwr_gw_2"),
            }),
            fc.record({
              op: fc.constant("subscribe" as const),
              peer: fc.constantFrom(...peerPool),
              denied: fc.boolean(),
              aborted: fc.boolean(),
            }),
            fc.record({
              op: fc.constant("navRead" as const),
              peer: fc.constantFrom(...peerPool),
              query: fc.constantFrom<NavigationQuery>(
                { kind: "lens", lens: "inbox" },
                { kind: "directory-index" },
                { kind: "directory", directoryKey: "dir-1" },
                { kind: "exact", identities: [{ backend: "codex", threadId: "t1" }] },
              ),
              denied: fc.boolean(),
            }),
          ),
          { minLength: 8, maxLength: 20, size: "max" },
        ),
        async (scheduler, steps) => {
          const runtime = new DesktopFederationRuntime();
          const sendEnvelopeToTarget = vi.fn();
          const deniedPeers = new Set<string>();
          const abortedPeers = new Set<string>();
          let interestCalls = 0;

          const internal = runtime as unknown as {
            localInstanceId: string;
            remotePeerDirectory: Map<string, { id: string; label: string; role: string; status: string; capabilities: string[] }>;
            remotePeerRoutes: Map<string, string>;
            remotePeerSources: Map<string, string>;
            remotePeerDirectoriesBySource: Map<string, Map<string, { id: string; label: string; role: string; status: string; capabilities: string[] }>>;
            reconcileRemotePeerDirectory(options: { storedById: Map<string, unknown> }): void;
          };
          internal.localInstanceId = "pwr_local";

          let expectedConnectedInCurrentReconcile = 0;
          const observedConsistency: boolean[] = [];

          const cache = createTestSummaryCache({
            onPeerInterestChanged: () => {
              interestCalls += 1;
              const connectedCount = [...internal.remotePeerDirectory.values()].filter(
                (peer) => peer.status === "connected",
              ).length;
              observedConsistency.push(connectedCount === expectedConnectedInCurrentReconcile);
            },
          });

          const workspacePage = scheduler.scheduleFunction(async () => ({
            protocol: 2 as const,
            queryKey: "directory-index:all",
            generation: "1",
            countsRevision: "1",
            counts: { total: 0, active: 0, unread: 0, review: 0 },
            coverage: { state: "complete" as const },
            entries: [],
            directories: [],
            complete: true,
          }));
          const emptyLensMeta = encodeValue(lensMetadata, {
            counts: { total: 0, active: 0, unread: 0, review: 0 },
            coverage: { state: "complete" },
          });
          const scheduledLensRead = scheduler.scheduleFunction(async () => ({
            ok: true as const,
            value: {
              kind: "Page" as const,
              collection_rev: new Uint8Array(32),
              resume_epoch: "epoch-1",
              items: [],
              metadata: emptyLensMeta,
            },
          }));
          const nativeReader = {
            read: () => scheduledLensRead(),
            describe: vi.fn(),
            queue: vi.fn(),
            selected: vi.fn(),
          };

          Object.assign(runtime, {
            canOriginateNotification: () => true,
            awaitingAdvertisedRoute: () => false,
            remotePeerSupportsThreadSelection: () => true,
            sendEnvelopeToTarget,
            router: {
              getConnection: (id: string) =>
                id === "pwr_gw_1" || id === "pwr_gw_2"
                  ? { peerId: id, wireVersion: 3, capabilities: ["gateway_relay"] }
                  : undefined,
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
            remoteThreadSummaryCache: cache,
            application: {
              refreshNative: () => undefined,
              navigation: () => nativeReader,
              reader: () => nativeReader,
              client: (peer: string) => {
                if (deniedPeers.has(peer)) throw new CommandError(WireErrorCode.ERR_SCOPE_DENIED);
                const controller = new AbortController();
                if (abortedPeers.has(peer)) controller.abort();
                return {
                  peer,
                  threadsVersion: 5,
                  sessionSignal: controller.signal,
                  navigation: nativeReader,
                  workspacePage,
                  watchOwner: () => ({ suspend: () => undefined, resume: async () => undefined }),
                  subscribeThread: () => ({ suspend: () => undefined, resume: async () => undefined }),
                };
              },
            },
          });

          let completed = 0;
          const unexpectedErrors: unknown[] = [];
          const maxInterestPerReconcile: number[] = [];
          for (const step of steps) {
            void scheduler.schedule(Promise.resolve()).then(async () => {
              try {
                if (step.op === "reconcile") {
                  const entries = new Map<string, { id: string; label: string; role: string; status: string; capabilities: string[] }>();
                  let connected = 0;
                  for (let i = 0; i < peerPool.length; i++) {
                    const isConnected = ((step.connectedMask >> i) & 1) === 1;
                    if (isConnected) connected += 1;
                    entries.set(peerPool[i]!, {
                      id: peerPool[i]!,
                      label: peerPool[i]!,
                      role: "client",
                      status: isConnected ? "connected" : "disconnected",
                      capabilities: [],
                    });
                  }
                  expectedConnectedInCurrentReconcile = connected;
                  internal.remotePeerDirectoriesBySource.clear();
                  internal.remotePeerDirectoriesBySource.set(step.gatewayRoute, entries);
                  const beforeInterest = interestCalls;
                  internal.reconcileRemotePeerDirectory({ storedById: new Map() });
                  maxInterestPerReconcile.push(interestCalls - beforeInterest);
                } else if (step.op === "subscribe") {
                  if (step.denied) deniedPeers.add(step.peer);
                  else deniedPeers.delete(step.peer);
                  if (step.aborted) abortedPeers.add(step.peer);
                  else abortedPeers.delete(step.peer);
                  runtime.setEventSubscriptions("dst-consumer", [
                    { sourceInstanceId: step.peer, eventClasses: ["navigation", "todo_feed"] },
                  ]);
                } else {
                  if (step.denied) deniedPeers.add(step.peer);
                  else deniedPeers.delete(step.peer);
                  abortedPeers.delete(step.peer);
                  const req: FederationNavigationPageRequest = {
                    protocol: 2,
                    consumer: "main-sidebar",
                    query: step.query,
                  };
                  const readerFn = runtime.remoteNavigationReader(
                    { scope: "remote", instanceId: step.peer },
                    req,
                  );
                  try {
                    await readerFn(req);
                  } catch (error) {
                    // Expected only when a non-lens query hits a navigation-only (denied domain) peer.
                    if (!(step.denied && step.query.kind !== "lens")) {
                      unexpectedErrors.push(error);
                    }
                  }
                }
              } catch (error) {
                unexpectedErrors.push(error);
              } finally {
                completed += 1;
              }
            });
          }

          await drainSchedulerUntil(scheduler, () => completed === steps.length && scheduler.count() === 0);

          // Zero uncaught errors, zero legacy envelope fallback on PWF3 routes,
          // at most 1 batched interest flush per reconcile, and complete snapshot visibility.
          expect(unexpectedErrors).toEqual([]);
          expect(sendEnvelopeToTarget).not.toHaveBeenCalled();
          expect(maxInterestPerReconcile.every((count) => count <= 1)).toBe(true);
          expect(observedConsistency.every(Boolean)).toBe(true);
          cache.dispose();
        },
      ),
      { numRuns: dstRunCount(20) },
    );
  });

  it("strips provider-native _meta and unknown ACP agentCapabilities keys in native PWF3 listBackends", async () => {
    const graph = await network(false);
    Object.assign(graph.owner.desktop.backend, {
      listBackends: vi.fn(async () => ({
        fetchedAt: 1_700_000_000_000,
        backends: [
          {
            kind: "codex" as const,
            source: "builtin" as const,
            label: "OpenAI",
            available: true,
            methods: ["thread/start"],
            capabilities: {
              listThreads: true, createThread: true, resumeThread: true, renameThread: true,
              readThread: true, startTurn: true, interruptTurn: true, steerTurn: true,
              transcriptPagination: true, toolUse: true, approvalRequests: true, multiDirectoryThreads: true,
            },
            executionModes: [{ mode: "default" as const, label: "Default", available: true, isDefault: true }],
            launchpadOptions: {
              models: [{ id: "gpt-6-luna", label: "GPT-6 Luna", current: true }],
            },
          },
          {
            kind: "acp:antigravity" as const,
            source: "acp" as const,
            label: "Antigravity",
            available: true,
            acp: {
              registryId: "antigravity",
              distributionKinds: ["binary" as const],
              installStatus: "installed" as const,
              authStatus: "authenticated" as const,
              verificationStatus: "verified" as const,
              runtime: {
                schemaVersion: 1 as const,
                status: "discovered" as const,
                agentCapabilities: {
                  loadSession: true,
                  session: { list: true, resume: true, close: true, _meta: { extra: true } },
                  prompt: { image: true, audio: true, embeddedContext: true },
                  mcp: { http: true },
                  auth: { logout: true },
                  _meta: { antigravity: { tier: true, autoReview: true } },
                  raw: { loadSession: true, _meta: { antigravity: { tier: true } } },
                },
              },
            },
            methods: ["session/new", "session/prompt"],
            capabilities: {
              listThreads: true, createThread: true, resumeThread: true, renameThread: true,
              readThread: true, startTurn: true, interruptTurn: true, steerTurn: false,
              transcriptPagination: false, toolUse: true, approvalRequests: true, multiDirectoryThreads: true,
            },
            executionModes: [{ mode: "default" as const, label: "Default", available: true, isDefault: true }],
          },
        ],
      })),
    });

    const response = await graph.backend.listBackends({ includeUnavailable: true });
    expect(response.backends).toHaveLength(2);
    expect(response.backends[0]?.launchpadOptions?.models?.[0]?.id).toBe("gpt-6-luna");
    expect(response.backends[1]?.acp?.runtime?.agentCapabilities).toEqual({
      loadSession: true,
      session: { list: true, resume: true, close: true },
      prompt: { image: true, audio: true, embeddedContext: true },
      mcp: { http: true },
      auth: { logout: true },
    });
  });

  it("projects listBackends selector fields without ERR_INVALID_REQUEST across extra caller fields and reconnects", async () => {
    const graph = await network(false);
    const received: unknown[] = [];
    Object.assign(graph.owner.desktop.backend, {
      listBackends: vi.fn(async (query: unknown) => {
        received.push(query);
        return {
          fetchedAt: 1_700_000_000_000,
          backends: [{
            kind: "codex" as const,
            source: "builtin" as const,
            label: "OpenAI",
            available: true,
            methods: ["thread/start"],
            capabilities: {
              listThreads: true, createThread: true, resumeThread: true, renameThread: true,
              readThread: true, startTurn: true, interruptTurn: true, steerTurn: true,
              transcriptPagination: true, toolUse: true, approvalRequests: true, multiDirectoryThreads: true,
            },
            executionModes: [{ mode: "default" as const, label: "Default", available: true, isDefault: true }],
          }],
        };
      }),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.option(fc.boolean(), { nil: undefined }),
        fc.option(fc.boolean(), { nil: undefined }),
        fc.option(fc.boolean(), { nil: undefined }),
        fc.option(fc.constantFrom<"settings-user-action" | "setup-user-action">("settings-user-action", "setup-user-action"), { nil: undefined }),
        fc.dictionary(
          fc.string({ minLength: 1, maxLength: 16 }).filter((key) =>
            !["refreshRateLimits", "refreshAntigravityQuota", "includeUnavailable", "refreshModels", "discoveryIntent", "federationTarget"].includes(key),
          ),
          fc.oneof(fc.boolean(), fc.string({ maxLength: 16 }), fc.integer({ min: 0, max: 100 })),
          { maxKeys: 3 },
        ),
        async (includeUnavailable, refreshRateLimits, refreshAntigravityQuota, discoveryIntent, extras) => {
          received.length = 0;
          const request = {
            ...extras,
            ...(includeUnavailable !== undefined ? { includeUnavailable } : {}),
            ...(refreshRateLimits !== undefined ? { refreshRateLimits } : {}),
            ...(refreshAntigravityQuota !== undefined ? { refreshAntigravityQuota } : {}),
            ...(discoveryIntent !== undefined ? { discoveryIntent } : {}),
            federationTarget: { scope: "remote" as const, instanceId: "owner" },
          };
          const response = await graph.backend.listBackends(request as Parameters<typeof graph.backend.listBackends>[0]);
          expect(response.backends).toHaveLength(1);
          expect(received).toEqual([{
            ...(includeUnavailable !== undefined ? { includeUnavailable } : {}),
            ...(refreshRateLimits !== undefined ? { refreshRateLimits } : {}),
            ...(refreshAntigravityQuota === true ? { refreshAntigravityQuota: true } : {}),
            ...(discoveryIntent !== undefined ? { discoveryIntent } : {}),
          }]);
        },
      ),
      { numRuns: dstRunCount(20) },
    );

    await graph.reconnect();
    const afterReconnect = await graph.backend.listBackends({ includeUnavailable: true });
    expect(afterReconnect.backends).toHaveLength(1);
    expect(graph.legacy).not.toHaveBeenCalled();
  });

  it("strips legacy setupEnabled and arbitrary unregistered keys from codexEnvironmentRuntime before PWF3 encoding", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.dictionary(
          fc.string({ minLength: 1, maxLength: 24 }).filter((key) =>
            ![
              "environmentId", "environmentName", "executionTarget", "selectedActionIdByEnvironmentId",
              "cwd", "setupStatus", "setupCommand", "setupOutput", "setupExitCode", "setupDurationMs",
              "setupStartedAt", "setupFinishedAt", "setupFailureAcknowledgedAt", "actions", "actionRuns",
              "sourcePath", "actionId", "actionName", "actionCommand", "actionStatus", "actionPid",
              "actionStartedAt", "actionExitedAt", "actionExitCode", "actionExitSignal", "actionDurationMs",
            ].includes(key),
          ),
          fc.oneof(fc.boolean(), fc.string({ maxLength: 20 }), fc.integer({ min: 0, max: 100 })),
          { maxKeys: 4 },
        ),
        (setupEnabled, unknownExtras) => {
          const legacyRuntime = {
            ...unknownExtras,
            environmentId: "environment",
            environmentName: "PwrSnap",
            executionTarget: "local" as const,
            cwd: "/repo/PwrSnap",
            setupEnabled,
            shellEnvironment: { PATH: "/usr/bin" },
            actionOutput: "owner-local stdout",
          };
          const projected = projectCodexEnvironmentRuntimeForWire(legacyRuntime);
          expect(projected).not.toHaveProperty("setupEnabled");
          expect(projected).not.toHaveProperty("shellEnvironment");
          expect(projected).not.toHaveProperty("actionOutput");
          expect(() => wireCodexEnvironmentRuntime.parse(projected, "encode", [])).not.toThrow();

          const fullRow = projectWorkspaceFullRow({
            id: "t-legacy",
            source: "codex",
            title: "Legacy thread",
            titleSource: "explicit",
            updatedAt: 1_700_000_000_000,
            linkedDirectories: [],
            inbox: { inInbox: false },
            codexEnvironmentRuntime: legacyRuntime,
          } as unknown as Parameters<typeof projectWorkspaceFullRow>[0]);
          expect(fullRow.threadId).toBe("t-legacy");
        },
      ),
      { numRuns: dstRunCount(30) },
    );
  });

  it("allows sub-agent usage lines belonging to the queried parent thread in PWF3 usage.pricing while rejecting foreign threads", async () => {
    const graph = await network(false);
    const parentLine = {
      usageLineId: "line-parent",
      backend: "codex" as const,
      threadId: "parent-1",
      provider: "openai",
      currency: "USD" as const,
      priceStatus: "priced" as const,
      createdAt: 1_700_000_000_000,
      inputTokens: 100,
      uncachedInputTokens: 100,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 50,
      reasoningOutputTokens: 0,
      totalTokens: 150,
      inputCostMicros: 10,
      cachedInputCostMicros: 0,
      cacheWriteInputCostMicros: 0,
      outputCostMicros: 20,
      totalCostMicros: 30,
    };
    const subAgentLine = {
      ...parentLine,
      usageLineId: "line-child",
      threadId: "subagent-1",
      parentThreadId: "parent-1",
    };
    const foreignLine = {
      ...parentLine,
      usageLineId: "line-foreign",
      threadId: "unrelated-thread",
      parentThreadId: "unrelated-parent",
    };
    const familyResponse = {
      readAt: 1_700_000_000_000,
      members: [
        {
          backend: "codex" as const,
          threadId: "parent-1",
          title: "Parent",
          self: true,
          active: false,
          totalCostMicros: 60,
          usageLineCount: 2,
          unpricedUsageLineCount: 0,
        },
      ],
    };
    let returnedLines = [parentLine, subAgentLine];
    Object.assign(graph.owner.desktop.overlay, {
      readThreadPricing: vi.fn(async () => ({ lines: returnedLines, summaries: [] })),
    });
    Object.assign(graph.owner.desktop.backend, {
      readThreadFamilyPricing: vi.fn(async () => familyResponse),
    });

    const ok = await graph.backend.readThreadFamilyPricing({
      backend: "codex",
      threadId: "parent-1",
      lineageOnly: false,
    });
    expect(ok.members[0]?.threadId).toBe("parent-1");

    // Foreign lines belonging to a completely different thread must still be denied.
    returnedLines = [parentLine, foreignLine];
    await expect(
      graph.backend.readThreadFamilyPricing({
        backend: "codex",
        threadId: "parent-1",
        lineageOnly: false,
      }),
    ).rejects.toThrow("514");
  });

  it("strips ownerInstanceId from exact, children, and group-members workspace queries over PWF3", async () => {
    const graph = await network(false);
    const seenQueries: NavigationQueryRequest["query"][] = [];
    Object.assign(graph.owner.desktop.backend, {
      getNavigationQueryPage: vi.fn(async (request: NavigationQueryRequest) => {
        seenQueries.push(request.query);
        return {
          protocol: 2 as const,
          queryKey: "wire-query-test",
          generation: "gen-1",
          ownerEpoch: "epoch-1",
          countsRevision: "gen-1",
          counts: { total: 0, active: 0, unread: 0, review: 0 },
          coverage: { state: "complete" as const },
          entries: [],
          directories: [],
          complete: true,
        };
      }),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("exact" as const, "children" as const, "group-members" as const),
        fc.stringMatching(/^[a-z0-9_-]{3,16}$/),
        fc.stringMatching(/^[a-z0-9_-]{3,16}$/),
        async (kind, ownerInstanceId, threadId) => {
          const ref = { ownerInstanceId, backend: "codex" as const, threadId };
          const query: NavigationQueryRequest["query"] = kind === "exact"
            ? { kind: "exact", identities: [ref], includeAncestry: true, ancestryScope: "directory", resolveFromOwners: true }
            : kind === "children"
              ? { kind: "children", parent: ref, directoryKey: "dir-1" }
              : { kind: "group-members", roots: [ref], membershipOnly: true };
          const page = await graph.backend.getNavigationQueryPage({
            protocol: 2,
            consumer: "main-sidebar",
            pageSize: 100,
            query,
          });
          expect(page.complete).toBe(true);
          const received = seenQueries.at(-1);
          if (kind === "exact") {
            expect(received).toMatchObject({ kind: "exact", identities: [{ backend: "codex", threadId }] });
            expect(received).not.toHaveProperty("resolveFromOwners");
          } else if (kind === "children") {
            expect(received).toMatchObject({ kind: "children", parent: { backend: "codex", threadId } });
          } else {
            expect(received).toMatchObject({ kind: "group-members", roots: [{ backend: "codex", threadId }] });
          }
        },
      ),
      { numRuns: dstRunCount(24) },
    );
  });
});
