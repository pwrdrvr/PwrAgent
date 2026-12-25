import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { FederationCapability, FederationPeerSummary, FederationShutdownNotice } from "@pwragent/shared/contracts/federation";
import { Pwf3CoreFeature, Pwf3GrantScope, Pwf3PeerRole, Pwf3ProfileId } from "@pwragent/shared/contracts/pwf3";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { FederationRouter } from "../federation/federation-router";
import type { FederationGatewayConnection } from "../federation/federation-transport";
import { bindApplication } from "../federation/pwf3-application";
import type { CarrierConfig } from "../federation/pwf3-carrier-host";
import { ProductionPolicy } from "../federation/pwf3-production-policy";
import * as appState from "../state/app-state";
import { desktopFederationState } from "../storage/desktop-federation-storage";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const FULL_CAPABILITIES: FederationCapability[] = [
  "thread_navigation",
  "thread_detail",
  "turn_control",
  "gateway_relay",
  "shutdown_notice",
];

type DstOp = "connect" | "replace" | "shutdown-notice" | "disconnect";

const dstOp = fc.constantFrom<DstOp>("connect", "replace", "shutdown-notice", "disconnect");

let tempRoot = "";

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "pwf3-gateway-replacement-dst-"));
});

afterAll(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

function makeGatewaySession(peer: string, id: number): Session {
  const controller = new AbortController();
  const binding = Buffer.alloc(32);
  binding.writeUInt32BE(id, 0);
  let rpcId = 0;
  return {
    peer,
    localId: "gateway",
    role: Pwf3PeerRole.gateway,
    peerRole: Pwf3PeerRole.dual,
    sessionBindingId: binding,
    signal: controller.signal,
    directorySignal: controller.signal,
    features: Pwf3CoreFeature.CORE_NATIVE | Pwf3CoreFeature.CORE_PEER_DIR_DELTA | Pwf3CoreFeature.CORE_CARRIER_UPGRADE,
    profiles: new Map<number, number>([
      [Pwf3ProfileId.NAVIGATION, 3],
      [Pwf3ProfileId.THREADS_CORE, 5],
      [Pwf3ProfileId.CONNECT, 5],
    ]),
    receiveScopes: 8191n | Pwf3GrantScope.SCOPE_PEER_ADMIN,
    peerReceiveScopes: 8191n | Pwf3GrantScope.SCOPE_PEER_ADMIN,
    scopes: 8191n | Pwf3GrantScope.SCOPE_PEER_ADMIN,
    close: () => {
      if (!controller.signal.aborted) controller.abort();
    },
    allocateRpcId: () => ++rpcId,
    onConnectNarrowed: () => {},
    sendPeerDirDelta: () => {},
    send: () => {},
    retireDirectStream: () => {},
    streamSignal: () => controller.signal,
  } as unknown as Session;
}

interface WatchRecord {
  session: Session;
  topic: string;
  suspended: boolean;
  onEvent: (event: unknown) => void;
  onFail: () => void;
}

interface ThreadSubRecord {
  session: Session;
  suspended: boolean;
  onFail: () => void;
  onReady: () => void;
}

async function runDstScenario(ops: readonly DstOp[], scheduler: fc.Scheduler) {
  const clock = createSimulatedClock();
  const initialized = vi.spyOn(appState, "isAppStateInitialized").mockReturnValue(false);
  const profile = vi.spyOn(desktopFederationState, "read").mockReturnValue(undefined);
  const peer = "peer_alpha";
  const carrier = {} as CarrierConfig;
  const router = new FederationRouter({ localInstanceId: "gateway" });

  let activeSession: Session | undefined;
  let nextId = 1;
  let shutdownRevision = 0;
  let staleShutdownClears = 0;
  let staleStreamClears = 0;
  let spuriousDisconnectStatuses = 0;
  let expectingReplacement = false;

  const watches: WatchRecord[] = [];
  const threadSubs: ThreadSubRecord[] = [];
  const activeSessionsByPeer = new Map<string, Session>();

  const runtime = Object.assign(new DesktopFederationRuntime(), {
    stopping: false,
    localInstanceId: "gateway",
    router,
    readRuntimeConfig: () => ({}),
    receiverPermissions: () => undefined,
    celestialIconFor: () => undefined,
    declareMemberRole: () => {},
    scheduleOutpostModelProxyReconcileIfConfigured: () => {},
    publishHealthChanged: () => {},
    visiblePeers: () => [{
      id: peer,
      label: "Peer Alpha",
      role: "client" as const,
      status: "connected" as const,
      capabilities: FULL_CAPABILITIES,
    }],
  }) as unknown as DesktopFederationRuntime;

  const internal = runtime as unknown as {
    application: unknown;
    shutdown: {
      disconnected(peerId: string): void;
      snapshot(): Array<{ instanceId: string; notice: FederationShutdownNotice }>;
    };
    nativeWatches: Map<string, Map<string, { signal?: AbortSignal; suspend(): void }>>;
    nativeEventSubscriptions: {
      routes: Map<string, AbortSignal | undefined>;
    };
    registerGatewayConnection(connection: unknown): void;
    unregisterGatewayConnection(connection: unknown): void;
    setEventSubscriptions(consumerId: string, subscriptions: readonly unknown[]): unknown;
  };

  // Spy on shutdown.disconnected to catch stale old-session abort callbacks
  // wiping live peer shutdown state after replacement.
  let replacingInProgress = false;
  const originalShutdownDisconnected = internal.shutdown.disconnected.bind(internal.shutdown);
  internal.shutdown.disconnected = (peerId: string) => {
    // Expected once inside registerGatewayConnection -> shutdown.connected(peer).
    // Any call triggered by a superseded session's watch failure is a bug.
    if (peerId === peer && !replacingInProgress && activeSession && !activeSession.signal.aborted) {
      staleShutdownClears++;
    }
    originalShutdownDisconnected(peerId);
  };

  const stopStatus = runtime.onPeerStatusChanged((instanceId, status) => {
    if (instanceId === peer && status === "disconnected" && expectingReplacement) {
      spuriousDisconnectStatuses++;
    }
  });

  const app = bindApplication(new ProductionPolicy(), carrier, {
    originRoot: join(tempRoot, "dst-origins"),
    routing: {
      local: "gateway",
      revoked: () => false,
      next: (id: string) => (router.getConnection(id) ? id : undefined),
      source: (id: string, via: string) => (id === peer && via === peer && router.getConnection(id) ? FULL_CAPABILITIES : undefined),
    },
    full: (id: string) => id === peer,
    capabilities: (id: string) => (id === peer ? FULL_CAPABILITIES : undefined),
    resourceCheckoutProtocol: () => undefined,
    sessionAttached: (session: Session) => {
      if (session.peer) activeSessionsByPeer.set(session.peer, session);
    },
    connected: (connection: FederationGatewayConnection) => {
      replacingInProgress = true;
      try {
        internal.registerGatewayConnection(connection);
      } finally {
        replacingInProgress = false;
      }
    },
    disconnected: (connection: FederationGatewayConnection) => internal.unregisterGatewayConnection(connection),
    callbacks: () => ({ onEnvelope: () => {} }),
    directory: () => [],
    todos: async () => [],
    dependencies: async () => [],
    permissions: () => ({ remoteShells: true, portForwarding: true, filePush: true }),
    services() { throw new Error("unused"); },
    pty: () => undefined,
    output() {},
  } as unknown as Parameters<typeof bindApplication>[2]);

  // Attach a thin client adapter using the real sessionAttached map, wrapping
  // watchOwner/subscribeThread resume & abort seams under fc.scheduler.
  internal.application = Object.assign(app, {
    client(targetPeer: string) {
      const session = activeSessionsByPeer.get(targetPeer);
      if (!session || session.signal.aborted || !router.getConnection(targetPeer)) return undefined;
      return {
        threadsVersion: 5,
        sessionSignal: session.signal,
        watchOwner(topic: string, onEvent: (event: unknown) => void, onFail: () => void) {
          const record: WatchRecord = { session, topic, suspended: false, onEvent, onFail };
          watches.push(record);
          const onAbort = () => {
            if (!record.suspended) {
              // Real session abort fails the watch synchronously or on resume reject.
              record.onFail();
            }
          };
          session.signal.addEventListener("abort", onAbort, { once: true });
          return {
            suspend() {
              record.suspended = true;
              session.signal.removeEventListener("abort", onAbort);
            },
            resume: () => scheduler.schedule(Promise.resolve(), `watch:${topic}:s${nextId}`),
          };
        },
        subscribeThread(
          _thread: { backend: string; threadId: string },
          _onTurn: unknown,
          onFail: () => void,
          _onReset: () => void,
          onReady: () => void,
        ) {
          const record: ThreadSubRecord = { session, suspended: false, onFail, onReady };
          threadSubs.push(record);
          const onAbort = () => {
            if (!record.suspended) {
              // If this fires while a newer session is already active, record it.
              if (activeSession && activeSession !== session && !activeSession.signal.aborted) {
                staleStreamClears++;
              }
              record.onFail();
            }
          };
          session.signal.addEventListener("abort", onAbort, { once: true });
          return {
            suspend() {
              record.suspended = true;
              session.signal.removeEventListener("abort", onAbort);
            },
            resume: () => scheduler.schedule(Promise.resolve().then(() => {
              if (!record.suspended && !session.signal.aborted) record.onReady();
            }), `thread-sub:s${nextId}`),
          };
        },
      };
    },
  });

  // Register a desired transcript subscription so replacement exercises both
  // nativeWatches and nativeEventSubscriptions simultaneously.
  internal.setEventSubscriptions("dst-consumer", [{
    sourceInstanceId: peer,
    eventClasses: ["transcript", "navigation"],
    threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "t1" }] },
  }]);

  try {
    for (const op of ops) {
      clock.advance(50);
      if (op === "connect" || op === "replace") {
        const hadLive = Boolean(activeSession && !activeSession.signal.aborted);
        if (op === "replace" && !hadLive) continue;
        const prior = activeSession;
        const session = makeGatewaySession(peer, nextId++);
        activeSession = session;
        expectingReplacement = hadLive;
        carrier.ready!(session);
        expectingReplacement = false;

        if (prior) expect(prior.signal.aborted).toBe(true);
        // Immediately after carrier.ready returns (before any microtask drains),
        // nativeWatches and nativeEventSubscriptions must already point to the
        // live incoming session, never the superseded aborted one.
        const peerWatches = internal.nativeWatches.get(peer);
        expect(peerWatches?.get("shutdown")?.signal).toBe(session.signal);
        expect(internal.nativeEventSubscriptions.routes.get(peer)).toBe(session.signal);
      } else if (op === "shutdown-notice") {
        if (!activeSession || activeSession.signal.aborted) continue;
        const currentWatch = [...watches].reverse().find(
          w => w.session === activeSession && w.topic === "shutdown" && !w.suspended,
        );
        if (!currentWatch) continue;
        shutdownRevision++;
        currentWatch.onEvent({
          interest: "shutdown",
          sentAt: clock.now(),
          notice: {
            shutdownId: "shut-1",
            revision: shutdownRevision,
            state: "scheduled",
            reason: "quit",
            deadlineAt: clock.now() + 60_000,
          },
        });
        expect(internal.shutdown.snapshot().some(entry => entry.instanceId === peer)).toBe(true);
      } else if (op === "disconnect") {
        if (!activeSession || activeSession.signal.aborted) continue;
        const closing = activeSession;
        activeSession = undefined;
        closing.close();
      }
      await drainSchedulerUntil(scheduler, () => scheduler.count() === 0);
      expect({
        staleShutdownClears,
        staleStreamClears,
        spuriousDisconnectStatuses,
      }).toEqual({
        staleShutdownClears: 0,
        staleStreamClears: 0,
        spuriousDisconnectStatuses: 0,
      });
    }
  } finally {
    stopStatus();
    activeSession?.close();
    app.dispose();
    initialized.mockRestore();
    profile.mockRestore();
    clock.restore();
  }
}

it("DST: fences stale watches and thread streams across arbitrary gateway session replacements", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(dstOp, { minLength: 1, maxLength: 20, size: "max" }),
      fc.scheduler(),
      async (ops, scheduler) => {
        await runDstScenario(ops, scheduler);
      },
    ),
    { numRuns: dstRunCount(25) },
  );
});

it("DST regression: replacing a draining peer session never triggers stale shutdown or stream teardown", async () => {
  await fc.assert(
    fc.asyncProperty(fc.scheduler(), async scheduler => {
      await runDstScenario(["connect", "shutdown-notice", "replace"], scheduler);
    }),
    { numRuns: 5 },
  );
});

/**
 * Measures total `visiblePeers` row projections across `peerCount` staggered
 * leaf-peer session replacements (e.g. QUIC upgrades) on a real gateway
 * `DesktopFederationRuntime` + `OwnerDirectory`.
 */
function measureLeafReplacementDirectoryVisits(peerCount: number) {
  vi.useFakeTimers();
  const initialized = vi.spyOn(appState, "isAppStateInitialized").mockReturnValue(true);
  const profile = vi.spyOn(desktopFederationState, "read").mockReturnValue(undefined);
  const carrier = {} as CarrierConfig;
  const router = new FederationRouter({ localInstanceId: "gateway" });
  const peerIds = Array.from({ length: peerCount }, (_, index) => `leaf_${index}`);
  const rowsById = new Map<string, FederationPeerSummary>(
    peerIds.map(id => [id, {
      id,
      label: id,
      role: "client",
      status: "connected",
      capabilities: ["thread_navigation"],
    }]),
  );

  let rowVisits = 0;
  const runtime = Object.assign(new DesktopFederationRuntime(), {
    stopping: false,
    localInstanceId: "gateway",
    router,
    readRuntimeConfig: () => ({}),
    receiverPermissions: () => undefined,
    celestialIconFor: () => undefined,
    reconcileCelestialAssignments: () => {},
    shortNames: { reconcile: () => {}, announce: () => {} },
    declareMemberRole: () => {},
    scheduleOutpostModelProxyReconcileIfConfigured: () => {},
    visiblePeers: (only?: ReadonlySet<string>) => {
      const selected = only
        ? [...only].map(id => rowsById.get(id)).filter((row): row is FederationPeerSummary => Boolean(row))
        : [...rowsById.values()];
      rowVisits += selected.length;
      return selected;
    },
  });

  const internal = runtime as unknown as {
    application: unknown;
    registerGatewayConnection(connection: unknown): void;
    unregisterGatewayConnection(connection: unknown): void;
    broadcastPeerDirectory(keys?: Iterable<string>): void;
  };

  const app = bindApplication(new ProductionPolicy(), carrier, {
    originRoot: join(tempRoot, `scaling-${peerCount}`),
    routing: {
      local: "gateway",
      revoked: () => false,
      next: (id: string) => (router.getConnection(id) ? id : undefined),
      source: () => undefined,
    },
    full: (id: string) => rowsById.has(id),
    capabilities: (id: string) => (rowsById.has(id) ? ["thread_navigation"] : undefined),
    resourceCheckoutProtocol: () => undefined,
    connected: (connection: FederationGatewayConnection) => internal.registerGatewayConnection(connection),
    disconnected: (connection: FederationGatewayConnection) => internal.unregisterGatewayConnection(connection),
    callbacks: () => ({ onEnvelope: () => {} }),
    directory: () => [],
    todos: async () => [],
    dependencies: async () => [],
    permissions: () => ({ remoteShells: false, portForwarding: false, filePush: false }),
    services() { throw new Error("unused"); },
    pty: () => undefined,
    output() {},
  } as unknown as Parameters<typeof bindApplication>[2]);
  internal.application = Object.assign(app, { client: () => undefined });

  try {
    let nextId = 1;
    // Initial connect of all N leaf peers and warm flush of OwnerDirectory.
    for (const id of peerIds) {
      carrier.ready!(makeGatewaySession(id, nextId++));
    }
    vi.advanceTimersByTime(200);

    // Now perform 1 staggered session replacement per leaf peer (>100ms apart
    // so each replacement flushes its own OwnerDirectory publication).
    rowVisits = 0;
    for (const id of peerIds) {
      carrier.ready!(makeGatewaySession(id, nextId++));
      vi.advanceTimersByTime(150);
    }
    return rowVisits;
  } finally {
    app.dispose();
    initialized.mockRestore();
    profile.mockRestore();
    vi.useRealTimers();
  }
}

it("scaling: staggered leaf session replacements project O(N) directory rows, not O(N^2)", () => {
  const visits8 = measureLeafReplacementDirectoryVisits(8);
  const visits16 = measureLeafReplacementDirectoryVisits(16);
  const visits32 = measureLeafReplacementDirectoryVisits(32);

  // Each leaf replacement without relayed source entries must invalidate only
  // that peer's row (1 visit per replacement -> N visits across N peers).
  expect(visits8).toBe(8);
  expect(visits16).toBe(16);
  expect(visits32).toBe(32);
  expect(visits32 / visits8).toBeLessThanOrEqual(5);
});

it("relay hub replacement still reconciles and broadcasts removed downstream peers", () => {
  vi.useFakeTimers();
  const initialized = vi.spyOn(appState, "isAppStateInitialized").mockReturnValue(true);
  const profile = vi.spyOn(desktopFederationState, "read").mockReturnValue(undefined);
  const carrier = {} as CarrierConfig;
  const router = new FederationRouter({ localInstanceId: "gateway" });
  const advertisedDownstream = new Map<string, FederationPeerSummary>([
    ["downstream_1", {
      id: "downstream_1",
      label: "Downstream 1",
      role: "client",
      status: "connected",
      capabilities: ["thread_navigation"],
    }],
  ]);

  const observedKeys: Array<ReadonlySet<string> | undefined> = [];
  const runtime = Object.assign(new DesktopFederationRuntime(), {
    stopping: false,
    localInstanceId: "gateway",
    router,
    readRuntimeConfig: () => ({}),
    receiverPermissions: () => undefined,
    celestialIconFor: () => undefined,
    reconcileCelestialAssignments: () => {},
    shortNames: { reconcile: () => {}, announce: () => {} },
    declareMemberRole: () => {},
    scheduleOutpostModelProxyReconcileIfConfigured: () => {},
    visiblePeers: (only?: ReadonlySet<string>) => {
      observedKeys.push(only ? new Set(only) : undefined);
      return [];
    },
  });

  const internal = runtime as unknown as {
    application: unknown;
    remotePeerDirectoriesBySource: Map<string, Map<string, FederationPeerSummary>>;
    registerGatewayConnection(connection: unknown): void;
    unregisterGatewayConnection(connection: unknown): void;
  };

  const app = bindApplication(new ProductionPolicy(), carrier, {
    originRoot: join(tempRoot, "hub-replacement"),
    routing: {
      local: "gateway",
      revoked: () => false,
      next: (id: string) => (router.getConnection(id) ? id : undefined),
      source: () => undefined,
    },
    full: (id: string) => id === "hub_1",
    capabilities: (id: string) => (id === "hub_1" ? FULL_CAPABILITIES : undefined),
    resourceCheckoutProtocol: () => undefined,
    connected: (connection: FederationGatewayConnection) => internal.registerGatewayConnection(connection),
    disconnected: (connection: FederationGatewayConnection) => internal.unregisterGatewayConnection(connection),
    callbacks: () => ({ onEnvelope: () => {} }),
    directory: () => [],
    todos: async () => [],
    dependencies: async () => [],
    permissions: () => ({ remoteShells: false, portForwarding: false, filePush: false }),
    services() { throw new Error("unused"); },
    pty: () => undefined,
    output() {},
  } as unknown as Parameters<typeof bindApplication>[2]);
  internal.application = Object.assign(app, { client: () => undefined });

  try {
    carrier.ready!(makeGatewaySession("hub_1", 1));
    vi.advanceTimersByTime(200);
    internal.remotePeerDirectoriesBySource.set("hub_1", advertisedDownstream);
    observedKeys.length = 0;

    carrier.ready!(makeGatewaySession("hub_1", 2));
    vi.advanceTimersByTime(200);

    // Relay hub replacement deleted its source map and must perform a full
    // directory sweep (`only === undefined`) so removed downstream rows broadcast.
    expect(internal.remotePeerDirectoriesBySource.has("hub_1")).toBe(false);
    expect(observedKeys).toContain(undefined);
  } finally {
    app.dispose();
    initialized.mockRestore();
    profile.mockRestore();
    vi.useRealTimers();
  }
});
