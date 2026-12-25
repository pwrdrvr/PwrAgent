import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import { Pwf3CoreFeature, Pwf3GrantScope, Pwf3PeerRole, Pwf3ProfileId } from "@pwragent/shared/contracts/pwf3";
import type { CarrierConfig } from "../federation/pwf3-carrier-host";
import { bindDesktopEngine } from "../federation/pwf3-desktop-engine";
import { ProductionPolicy } from "../federation/pwf3-production-policy";
import type { FederationGatewayConnection } from "../federation/federation-transport";

type Step =
  | "connect"
  | "replace"
  | "replace-close-new"
  | "replace-throw"
  | "disconnect"
  | "close-stale"
  | "connect-unauthenticated";

const step = fc.constantFrom<Step>(
  "connect",
  "replace",
  "replace-close-new",
  "replace-throw",
  "disconnect",
  "close-stale",
  "connect-unauthenticated",
);

const FULL_CAPABILITIES: FederationCapability[] = [
  "thread_navigation",
  "thread_detail",
  "turn_control",
  "gateway_relay",
  "peer_roles_v1",
];

let tempRoot = "";

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "pwf3-session-replacement-"));
});

afterAll(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

function makeSession(peer: string, id: number): { session: Session; controller: AbortController } {
  const controller = new AbortController();
  const binding = Buffer.alloc(32);
  binding.writeUInt32BE(id, 0);
  let rpcId = 0;
  const session = {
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
  } as unknown as Session;
  return { session, controller };
}

/**
 * Drives the real `bindDesktopEngine` + `bindApplication` + `ConnectBridge`
 * against a faithful router model that enforces the exact same replacement
 * guard as `DesktopFederationRuntime.unregisterGatewayConnection`:
 * `activeConnection?.sendEnvelope !== connection.sendEnvelope`.
 */
function replay(steps: readonly Step[]) {
  const peer = "peer_alpha";
  const unauthenticatedPeer = "device-unauth";
  const policy = new ProductionPolicy();
  const carrier = {} as CarrierConfig;
  const connectBridge = new ConnectBridge();

  let activeConnection: FederationGatewayConnection | undefined;
  let activeSession: Session | undefined;
  let nextMode: "normal" | "close-new" | "throw" = "normal";
  let unwindingThrow = false;
  let pendingNewSession: Session | undefined;
  let expectingReplacement = false;
  let disconnectedTransitions = 0;
  const splitBrainErrors: string[] = [];
  const allSessions: Session[] = [];
  const retiredSessions: Session[] = [];

  const checkNoSplitBrain = (phase: string) => {
    if (!engine) return;
    const nav = engine.navigation(peer);
    if (nav && !activeConnection) {
      splitBrainErrors.push(`${phase}: navigation(${peer}) exists while router has no active connection`);
    }
    try {
      const client = engine.client(peer);
      if (activeConnection && !client && !unwindingThrow) {
        splitBrainErrors.push(`${phase}: router has active connection but client(${peer}) returned undefined`);
      }
      if (!activeConnection && client) {
        splitBrainErrors.push(`${phase}: router has no active connection but client(${peer}) returned a handle`);
      }
    } catch (error) {
      splitBrainErrors.push(`${phase}: client(${peer}) threw ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  let engine: ReturnType<typeof bindDesktopEngine> | undefined;
  const stopBridgeWatch = connectBridge.onSummaryPolicyChanged(() => {
    checkNoSplitBrain("connectBridge.refresh");
  });

  engine = bindDesktopEngine(policy, carrier, {
    connectBridge,
    originRoot: join(tempRoot, "origins"),
    routing: {
      local: "gateway",
      revoked: () => false,
      next: id => (id === peer && activeConnection ? peer : undefined),
      source: (id, via) => (id === peer && via === peer && activeConnection ? FULL_CAPABILITIES : undefined),
    },
    full: id => id === peer,
    capabilities: id => (id === peer ? FULL_CAPABILITIES : undefined),
    resourceCheckoutProtocol: () => undefined,
    connected(connection) {
      const previous = activeConnection;
      activeConnection = connection;
      // During host.connected(newConnection), links/client/peerRoles must
      // already see the new session (never the superseded one or undefined).
      if (pendingNewSession && !pendingNewSession.signal.aborted) {
        const client = engine!.client(peer);
        if (client?.sessionSignal !== pendingNewSession.signal) {
          splitBrainErrors.push("host.connected: client.sessionSignal does not match incoming session");
        }
        if (!engine!.peerRoles(peer)) {
          splitBrainErrors.push("host.connected: peerRoles(peer) unavailable for live incoming session");
        }
      }
      checkNoSplitBrain("host.connected");
      if (nextMode === "close-new") {
        nextMode = "normal";
        connection.close();
        return;
      }
      if (nextMode === "throw") {
        nextMode = "normal";
        activeConnection = previous;
        unwindingThrow = true;
        throw new Error("simulated host.connected failure");
      }
    },
    disconnected(connection) {
      if (activeConnection?.sendEnvelope !== connection.sendEnvelope) {
        // Superseded connection closing after replacement registered.
        checkNoSplitBrain("host.disconnected(superseded)");
        return;
      }
      activeConnection = undefined;
      if (expectingReplacement) {
        disconnectedTransitions++;
      }
      // Mirrors unregisterGatewayConnection -> publishPeerStatus("disconnected")
      // -> remoteThreadSummaryCache.invalidate -> setEventSubscriptions -> client(peer).
      checkNoSplitBrain("host.disconnected(active)");
    },
    callbacks: () => ({ onEnvelope: vi.fn() }),
    directory: () => [],
    todos: async () => [],
    dependencies: async () => [],
    permissions: () => ({
      remoteShells: true,
      portForwarding: true,
      filePush: true,
      remoteFilePull: true,
      remoteTurnControl: true,
    }) as unknown as Parameters<typeof bindDesktopEngine>[2]["permissions"] extends () => infer R ? R : never,
    services() { throw new Error("unused"); },
    pty: () => undefined,
    output() {},
    desktop: {
      registry: {
        onEvent: () => () => {},
        onBackendEvent: () => () => {},
      },
      backend: {},
      preview: { readPreview: async () => ({ bytes: Buffer.alloc(0), path: "" }) },
      turnViewers: { accepted: () => {}, queueEntryChanged: () => {} },
    } as unknown as Parameters<typeof bindDesktopEngine>[2]["desktop"],
  });

  let nextId = 1;
  try {
    for (const op of steps) {
      expectingReplacement = false;
      nextMode = "normal";
      if (op === "connect" || op === "replace" || op === "replace-close-new" || op === "replace-throw") {
        const hadLive = Boolean(activeSession && !activeSession.signal.aborted);
        if ((op === "replace" || op === "replace-close-new" || op === "replace-throw") && !hadLive) {
          continue;
        }
        const prior = activeSession;
        const { session } = makeSession(peer, nextId++);
        allSessions.push(session);
        pendingNewSession = session;
        expectingReplacement = hadLive && op !== "replace-close-new" && op !== "replace-throw";
        if (op === "replace-close-new") nextMode = "close-new";
        if (op === "replace-throw") nextMode = "throw";

        let threw = false;
        try {
          carrier.ready!(session);
        } catch {
          threw = true;
        }
        pendingNewSession = undefined;
        expectingReplacement = false;
        unwindingThrow = false;

        if (op === "replace-throw") {
          expect(threw).toBe(true);
          // Even when host.connected throws, the superseded session must close
          // and must not leak alongside the failed attachment.
          if (prior) {
            expect(prior.signal.aborted).toBe(true);
            retiredSessions.push(prior);
          }
          session.close();
          if (activeConnection) {
            // Reset router model after simulated throw rolled back activeConnection.
            activeConnection = undefined;
          }
          activeSession = undefined;
        } else if (op === "replace-close-new") {
          if (prior) {
            expect(prior.signal.aborted).toBe(true);
            retiredSessions.push(prior);
          }
          expect(session.signal.aborted).toBe(true);
          activeSession = undefined;
        } else {
          if (prior) {
            expect(prior.signal.aborted).toBe(true);
            retiredSessions.push(prior);
          }
          activeSession = session;
          // ConnectBridge must see the live peer cleanly without a duplicate-link conflict.
          expect(connectBridge.contribution(peer)).toBe("open");
        }
      } else if (op === "disconnect") {
        if (!activeSession || activeSession.signal.aborted) continue;
        const closing = activeSession;
        activeSession = undefined;
        closing.close();
        retiredSessions.push(closing);
        expect(connectBridge.contribution(peer)).toBe("none");
      } else if (op === "close-stale") {
        const stale = retiredSessions.at(-1);
        stale?.close();
      } else if (op === "connect-unauthenticated") {
        const { session } = makeSession(unauthenticatedPeer, nextId++);
        allSessions.push(session);
        carrier.ready!(session);
        session.close();
      }

      checkNoSplitBrain(`post-step(${op})`);
      // Every session other than the current active one must be aborted.
      for (const session of allSessions) {
        if (session !== activeSession) {
          expect(session.signal.aborted).toBe(true);
        }
      }
      expect({
        disconnectedTransitions,
        splitBrainErrors,
      }).toEqual({
        disconnectedTransitions: 0,
        splitBrainErrors: [],
      });
    }
  } finally {
    stopBridgeWatch();
    engine.dispose();
  }
}

it("replaces live gateway sessions without split-brain client errors or spurious disconnect transitions", () => {
  fc.assert(
    fc.property(fc.array(step, { minLength: 1, maxLength: 30, size: "max" }), replay),
    { numRuns: Number(process.env.MBT_RUNS ?? 60) },
  );
});

it.each<[string, Step[]]>([
  ["QUIC upgrade replacing a live session", ["connect", "replace"]],
  ["replacement aborted synchronously inside host.connected", ["connect", "replace-close-new"]],
  ["replacement whose host.connected throws synchronously", ["connect", "replace-throw"]],
  ["replacement followed by stale close and clean disconnect", ["connect", "replace", "close-stale", "disconnect"]],
])("preserves atomic replacement invariants for %s", (_, steps) => {
  replay(steps);
});
