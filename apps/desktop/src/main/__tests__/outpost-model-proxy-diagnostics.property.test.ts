import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { FederationRouter } from "@pwragent/federation/federation-router";
import {
  FEDERATION_PROTOCOL_VERSION,
  OUTPOST_SELF_UPDATE_CAPABILITY,
  OUTPOST_SELF_UPDATE_METHOD,
  type TriggerOutpostUpdateResponse,
} from "@pwragent/shared/contracts/federation";
import {
  diagnoseOutpostModelProxySetup,
  type OutpostDiagnosticPeer,
  type OutpostModelProxyConfig,
} from "@pwragent/shared/outpost-model-proxy";
import {
  expandOutpostProxyGrants,
  OutpostModelProxyManager,
  type OutpostModelProxyFederationGate,
  type OutpostModelProxyListenerHandle,
} from "../federation/outpost-model-proxy-manager";
import type { ActiveOutpostProxyRoute, OutpostProxyActivityHooks } from "../federation/outpost-model-proxy-server";
import {
  detectOutpostInstallEnvironment,
  registerOutpostSelfUpdate,
} from "../federation/outpost-self-update";

const PEER_A = "4f9b407d-2bb9-4893-9b98-28b88952a3de";
const PEER_B = "91b33bc2-46c2-4cb7-911f-41f8665f95b7";
const GATEWAY_ID = "pwr_3d822fab-1b7c-4f8e-9d5a-c765d818ad97";

const MBT_RUNS = Number(process.env.MBT_RUNS ?? 10);

type ManagerCommand =
  | { kind: "mode"; mode: "disabled" | "client" | "gateway" | "dual" }
  | { kind: "allProxy"; enabled: boolean; listenHost: "127.0.0.1" | "0.0.0.0"; listenPort: 8787 | 8788 }
  | { kind: "clearAllProxy" }
  | { kind: "enroll"; peer: typeof PEER_A | typeof PEER_B }
  | { kind: "unenroll"; peer: typeof PEER_A | typeof PEER_B }
  | { kind: "rotatePlaceholder" }
  | { kind: "unmatched403"; port: 8787 | 8788 }
  | { kind: "forwardOk"; peer: typeof PEER_A | typeof PEER_B }
  | { kind: "reconcile" }
  | { kind: "stop" };

const managerCommandArb: fc.Arbitrary<ManagerCommand> = fc.oneof(
  fc.record({
    kind: fc.constant("mode" as const),
    mode: fc.constantFrom("disabled" as const, "client" as const, "gateway" as const, "dual" as const),
  }),
  fc.record({
    kind: fc.constant("allProxy" as const),
    enabled: fc.boolean(),
    listenHost: fc.constantFrom("127.0.0.1" as const, "0.0.0.0" as const),
    listenPort: fc.constantFrom(8787 as const, 8788 as const),
  }),
  fc.constant({ kind: "clearAllProxy" as const }),
  fc.record({ kind: fc.constant("enroll" as const), peer: fc.constantFrom(PEER_A, PEER_B) }),
  fc.record({ kind: fc.constant("unenroll" as const), peer: fc.constantFrom(PEER_A, PEER_B) }),
  fc.constant({ kind: "rotatePlaceholder" as const }),
  fc.record({ kind: fc.constant("unmatched403" as const), port: fc.constantFrom(8787 as const, 8788 as const) }),
  fc.record({ kind: fc.constant("forwardOk" as const), peer: fc.constantFrom(PEER_A, PEER_B) }),
  fc.constant({ kind: "reconcile" as const }),
  fc.constant({ kind: "stop" as const }),
);

async function replayManagerScenario(commands: readonly ManagerCommand[]): Promise<void> {
  let mode: "disabled" | "client" | "gateway" | "dual" = "gateway";
  let allProxy: OutpostModelProxyConfig | undefined;
  const enrolled = new Set<string>();
  let placeholderGen = 1;
  const placeholders = new Map<string, string>();
  const listeners = new Map<string, {
    host: string;
    port: number;
    routes: readonly ActiveOutpostProxyRoute[];
    activity?: OutpostProxyActivityHooks;
    active: boolean;
  }>();

  const readGate = (): OutpostModelProxyFederationGate =>
    mode === "disabled"
      ? { allowed: false, reason: "federation_disabled", detail: "Federation disabled." }
      : { allowed: true };

  const readRaw = (): OutpostModelProxyConfig[] => (allProxy ? [allProxy] : []);
  const readExpanded = () =>
    expandOutpostProxyGrants(
      readRaw(),
      [{ id: "refuseless", baseUrl: "https://api.refuseless.invalid/v1" }],
      mode === "gateway" || mode === "dual" ? [...enrolled] : [],
    );

  const statusEvents: Array<{ listenerRejections?: readonly { listenHost: string; listenPort: number; rejectedCount: number }[] }> = [];
  const manager = new OutpostModelProxyManager({
    readConfigs: readExpanded,
    readRawConfigs: readRaw,
    readFederationMode: () => mode,
    onStatusChanged: (snapshot) => {
      statusEvents.push({ listenerRejections: snapshot.listenerRejections });
    },
    readPlaceholder: async (grantId) => {
      if (!placeholders.has(grantId)) {
        placeholders.set(grantId, `ph_tok_${placeholderGen}_${grantId.slice(-6)}`);
      }
      return { value: placeholders.get(grantId) };
    },
    resolveApiKey: async () => ({ status: "ok", value: "sk-test-key", keyId: "ak_1" }),
    readFederationGate: readGate,
    authorizePeer: (peerId) =>
      enrolled.has(peerId)
        ? { authorized: true, label: peerId, role: "contained", connected: true }
        : { authorized: false, code: "peer_not_enrolled" },
    createListener: (host, port, initialRoutes, options): OutpostModelProxyListenerHandle => {
      const key = `${host}:${port}`;
      const record = { host, port, routes: initialRoutes, activity: options.activity, active: false };
      return {
        get boundPort() {
          return record.active ? port : undefined;
        },
        async start() {
          record.active = true;
          listeners.set(key, record);
          return { boundPort: port };
        },
        updateRoutes(nextRoutes) {
          record.routes = nextRoutes;
        },
        async stop() {
          record.active = false;
          if (listeners.get(key) === record) listeners.delete(key);
        },
      };
    },
  });

  // Oracle state for unmatched listener rejections per endpoint key.
  const expectedRejections = new Map<string, number>();
  // What each listening endpoint serves. A stale-token 403 describes the route
  // set it was refused against; once that set changes (a peer enrolls or
  // leaves, a token rotates), the alert no longer applies.
  const servedRoutes = new Map<string, string>();

  for (const [step, cmd] of commands.entries()) {
    switch (cmd.kind) {
      case "mode":
        mode = cmd.mode;
        await manager.reconcile();
        if (mode === "disabled") expectedRejections.clear();
        break;
      case "allProxy":
        allProxy = {
          id: "refuseless",
          name: "Refuseless",
          enabled: cmd.enabled,
          allOutposts: true,
          authorizedPeerId: "",
          codexProviderId: "refuseless",
          upstreamUrl: "",
          listenHost: cmd.listenHost,
          listenPort: cmd.listenPort,
        };
        await manager.reconcile();
        break;
      case "clearAllProxy":
        allProxy = undefined;
        await manager.reconcile();
        break;
      case "enroll":
        enrolled.add(cmd.peer);
        await manager.reconcile();
        break;
      case "unenroll":
        enrolled.delete(cmd.peer);
        await manager.reconcile();
        break;
      case "rotatePlaceholder":
        placeholderGen += 1;
        for (const key of [...placeholders.keys()]) {
          placeholders.set(key, `ph_tok_${placeholderGen}_${key.slice(-6)}`);
        }
        await manager.reconcile();
        // Rotating placeholders on an active listener invalidates prior stale-token 403 alerts.
        expectedRejections.clear();
        break;
      case "unmatched403": {
        const key = `127.0.0.1:${cmd.port}`;
        const active = listeners.get(key);
        if (active?.active) {
          active.activity?.onRequestRejected?.(undefined, "bad_placeholder_or_path");
          expectedRejections.set(key, (expectedRejections.get(key) ?? 0) + 1);
        }
        break;
      }
      case "forwardOk": {
        for (const [key, active] of listeners) {
          if (!active.active) continue;
          const match = active.routes.find((r) => r.authorizedPeerId === cmd.peer);
          if (match) {
            active.activity?.onRequestForwarded?.(match.id, 200);
            expectedRejections.delete(key);
          }
        }
        break;
      }
      case "reconcile":
        await manager.reconcile();
        break;
      case "stop":
        await manager.stop();
        expectedRejections.clear();
        break;
    }

    // Prune oracle rejections for any endpoint that is no longer listening.
    for (const key of [...expectedRejections.keys()]) {
      if (!listeners.get(key)?.active) expectedRejections.delete(key);
    }
    for (const key of [...servedRoutes.keys()]) {
      if (!listeners.get(key)?.active) servedRoutes.delete(key);
    }
    for (const [key, listener] of listeners) {
      if (!listener.active) continue;
      const served = listener.routes
        .map((route) => `${route.id}\0${route.authorizedPeerId}\0${route.placeholder}`)
        .sort()
        .join("\n");
      const previous = servedRoutes.get(key);
      if (previous !== undefined && previous !== served) expectedRejections.delete(key);
      servedRoutes.set(key, served);
    }

    const snap = manager.snapshot();

    // Promise 1: activeAndConfiguredPorts always includes configured all_outposts port (even when 0 enrolled).
    if (allProxy) {
      expect(manager.activeAndConfiguredPorts(), `step ${step}: activeAndConfiguredPorts`).toContain(
        allProxy.listenPort ?? 8787,
      );
    }

    // Promise 2: enabled all_outposts with invalid wildcard host MUST report bind_failed (not no_enrolled_outposts).
    if (cmd.kind !== "stop" && mode !== "disabled" && allProxy?.enabled && allProxy.listenHost === "0.0.0.0") {
      const entry = snap.proxies.find((p) => p.id === "refuseless");
      expect(entry?.code, `step ${step}: wildcard host code`).toBe("bind_failed");
    }

    // Promise 3: listenerRejections matches oracle exactly (no stale 403 after stop, forward, or placeholder rotation).
    const actualRej = new Map(
      (snap.listenerRejections ?? []).map((r) => [`${r.listenHost}:${r.listenPort}`, r.rejectedCount]),
    );
    expect(actualRej, `step ${step}: listenerRejections`).toEqual(expectedRejections);

    // Promise 4: whenever listenerRejections clears on placeholder rotation, onStatusChanged is emitted with empty rejections.
    if (cmd.kind === "rotatePlaceholder" && statusEvents.length > 0) {
      expect(statusEvents.at(-1)?.listenerRejections ?? []).toEqual([]);
    }
  }
}

describe("MBT: OutpostModelProxyManager rejections, ports, and all_outposts", () => {
  it("keeps activeAndConfiguredPorts, wildcard validation, and listenerRejections consistent across arbitrary sequences", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(managerCommandArb, { minLength: 1, maxLength: 20, size: "max" }),
        replayManagerScenario,
      ),
      { numRuns: MBT_RUNS },
    );
  });

  it("pinned counterexample: a new enrolled route clears the listener's stale-token 403s", async () => {
    // Enrolling B changes who the listener serves, so A's earlier unmatched
    // rejection no longer describes it; the manager drops it on the route change.
    await replayManagerScenario([
      { kind: "enroll", peer: PEER_A },
      { kind: "allProxy", enabled: true, listenHost: "127.0.0.1", listenPort: 8787 },
      { kind: "unmatched403", port: 8787 },
      { kind: "enroll", peer: PEER_B },
    ]);
  });

  it("pinned counterexample: reserves configured all_outposts port even when disabled with zero enrolled peers", async () => {
    await replayManagerScenario([
      { kind: "allProxy", enabled: false, listenHost: "127.0.0.1", listenPort: 8787 },
    ]);
  });

  it("pinned counterexample: reports bind_failed for wildcard listenHost on all_outposts with zero enrolled peers", async () => {
    await replayManagerScenario([
      { kind: "allProxy", enabled: true, listenHost: "0.0.0.0", listenPort: 8787 },
    ]);
  });

  it("pinned counterexample: clears stale unmatched HTTP 403 rejections when placeholders rotate", async () => {
    await replayManagerScenario([
      { kind: "enroll", peer: PEER_A },
      { kind: "allProxy", enabled: true, listenHost: "127.0.0.1", listenPort: 8787 },
      { kind: "unmatched403", port: 8787 },
      { kind: "rotatePlaceholder" },
    ]);
  });
});

describe("MBT: diagnoseOutpostModelProxySetup invariants", () => {
  const versionArb = fc.constantFrom(undefined, "1.6.15", "1.6.20", "1.6.21", "1.6.21-beta.1", "2.0.0");
  const peerArb: fc.Arbitrary<OutpostDiagnosticPeer> = fc.record({
    id: fc.uuid(),
    label: fc.constantFrom("Docker Outpost", "Linux VM", "Travel MacBook", "Windows Box"),
    role: fc.constantFrom("client" as const, "dual" as const),
    permissionRole: fc.constantFrom("full" as const, "contained" as const, undefined),
    status: fc.constantFrom("connected", "disconnected", "revoked"),
    capabilities: fc.subarray(["thread_navigation", "outpost_model_sync_v1", "outpost_self_update_v1"]),
    canRevoke: fc.boolean(),
    host: fc.option(
      fc.record({
        appVersion: versionArb,
        platform: fc.constantFrom("linux", "darwin", "win32", undefined),
        outpost: fc.option(
          fc.record({
            kind: fc.constant("outpost" as const),
            installKind: fc.constantFrom("docker" as const, "npm" as const, "unknown" as const),
            selfUpdateSupported: fc.boolean(),
          }),
          { nil: undefined },
        ),
      }),
      { nil: undefined },
    ),
  });

  const topologyArb = fc.record({
    federationMode: fc.constantFrom("disabled" as const, "client" as const, "gateway" as const, "dual" as const),
    localAppVersion: versionArb,
    localMemberRole: fc.constantFrom("full" as const, "contained" as const, undefined),
    gatewayPresent: fc.boolean(),
    gatewayConnected: fc.boolean(),
    gatewayHasSync: fc.boolean(),
    peers: fc.array(peerArb, { maxLength: 4 }),
    hasAllOutpostsProxy: fc.boolean(),
    proxyEnabled: fc.boolean(),
    unmatchedCount: fc.constantFrom(0, 1, 5),
  });

  it("enforces mode, containment, self-update safety, legacy-peer precision, and ID uniqueness", () => {
    fc.assert(
      fc.property(topologyArb, (input) => {
        const peers: OutpostDiagnosticPeer[] = [
          ...(input.gatewayPresent
            ? [{
                id: GATEWAY_ID,
                label: "Gateway Mac",
                role: "gateway" as const,
                status: input.gatewayConnected ? "connected" : "disconnected",
                capabilities: input.gatewayHasSync ? ["outpost_model_sync_v1"] : [],
                canRevoke: false,
              }]
            : []),
          ...input.peers,
        ];
        const proxies = input.hasAllOutpostsProxy
          ? [{
              id: "refuseless",
              name: "Refuseless",
              enabled: input.proxyEnabled,
              allOutposts: true,
              authorizedPeerId: "",
              listenHost: "127.0.0.1",
              listenPort: 8787,
            }]
          : [];
        const diagnostics = diagnoseOutpostModelProxySetup({
          federationMode: input.federationMode,
          localAppVersion: input.localAppVersion,
          localMemberRole: input.localMemberRole,
          gatewayId: input.gatewayPresent ? GATEWAY_ID : undefined,
          peers,
          proxies,
          runtime: input.unmatchedCount > 0
            ? {
                proxies: [],
                listenerRejections: [{
                  listenHost: "127.0.0.1",
                  listenPort: 8787,
                  rejectedCount: input.unmatchedCount,
                  lastReason: "bad_placeholder_or_path",
                  lastRejectedAt: 1_700_000_000_000,
                }],
              }
            : undefined,
        });

        // Unique diagnostic IDs.
        const ids = diagnostics.map((d) => d.id);
        expect(new Set(ids).size).toBe(ids.length);

        // Promise 5: when federation is disabled, never emit client_mode_topology or all_outposts_no_enrolled_peers.
        if (input.federationMode === "disabled") {
          expect(diagnostics.some((d) => d.code === "client_mode_topology")).toBe(false);
          expect(diagnostics.some((d) => d.code === "all_outposts_no_enrolled_peers")).toBe(false);
        }

        // Promise 6: contained local hosts must never be offered switch_to_dual or update_outpost actions.
        if (input.localMemberRole === "contained") {
          expect(diagnostics.some((d) => d.action === "switch_to_dual" || d.action === "update_outpost")).toBe(false);
        }

        // Promise 7 & 8: check every outpost_outdated diagnostic.
        const peerById = new Map(peers.map((p) => [p.id, p]));
        for (const d of diagnostics) {
          if (d.code === "outpost_outdated") {
            const peer = peerById.get(d.peerId!)!;
            expect(peer).toBeDefined();
            // Never falsely flag a disconnected or Windows non-outpost peer as a legacy Outpost.
            if (peer.host?.outpost?.kind !== "outpost") {
              expect(peer.status).toBe("connected");
              expect(peer.host?.platform).not.toBe("win32");
            }
          }
          if (d.action === "update_outpost") {
            const peer = peerById.get(d.peerId!)!;
            expect(input.localMemberRole).not.toBe("contained");
            expect(peer.canRevoke).toBe(true);
            expect(peer.status).toBe("connected");
            expect(peer.capabilities).toContain("outpost_self_update_v1");
            expect(peer.host?.outpost?.kind).toBe("outpost");
            expect(peer.host?.outpost?.installKind).not.toBe("docker");
            expect(peer.host?.outpost?.selfUpdateSupported).not.toBe(false);
          }
        }
      }),
      { numRuns: Math.max(20, MBT_RUNS) },
    );
  });

  it("pinned counterexample: does not flag disconnected or Windows contained peers as legacy Outposts", () => {
    const diagnostics = diagnoseOutpostModelProxySetup({
      federationMode: "gateway",
      localAppVersion: "1.6.21",
      peers: [
        {
          id: PEER_A,
          label: "Offline Contained Peer",
          role: "client",
          permissionRole: "contained",
          status: "disconnected",
          capabilities: [],
          canRevoke: true,
        },
        {
          id: PEER_B,
          label: "Windows Contained Peer",
          role: "client",
          permissionRole: "contained",
          status: "connected",
          capabilities: [],
          canRevoke: true,
          host: { platform: "win32", appVersion: "1.6.19" },
        },
      ],
      proxies: [],
    });
    expect(diagnostics.filter((d) => d.code === "outpost_outdated")).toEqual([]);
  });

  it("pinned counterexample: suppresses all_outposts_no_enrolled_peers when federation is disabled", () => {
    const diagnostics = diagnoseOutpostModelProxySetup({
      federationMode: "disabled",
      localAppVersion: "1.6.21",
      peers: [],
      proxies: [
        {
          id: "refuseless",
          name: "Refuseless",
          enabled: true,
          allOutposts: true,
          authorizedPeerId: "",
          listenHost: "127.0.0.1",
          listenPort: 8787,
        },
      ],
    });
    expect(diagnostics.some((d) => d.code === "all_outposts_no_enrolled_peers")).toBe(false);
    expect(diagnostics.some((d) => d.code === "client_mode_topology")).toBe(false);
  });

  it("pinned counterexample: never offers switch_to_dual or update_outpost actions on contained local hosts", () => {
    const diagnostics = diagnoseOutpostModelProxySetup({
      federationMode: "client",
      localAppVersion: "1.6.21",
      localMemberRole: "contained",
      gatewayId: GATEWAY_ID,
      peers: [
        {
          id: GATEWAY_ID,
          label: "Gateway Mac",
          role: "gateway",
          status: "connected",
          capabilities: ["outpost_model_sync_v1"],
          canRevoke: false,
        },
        {
          id: PEER_A,
          label: "Outpost",
          role: "client",
          permissionRole: "contained",
          status: "connected",
          capabilities: ["outpost_self_update_v1"],
          canRevoke: true,
          host: {
            appVersion: "1.6.20",
            platform: "linux",
            outpost: { kind: "outpost", installKind: "npm", selfUpdateSupported: true },
          },
        },
      ],
      proxies: [
        {
          id: "refuseless",
          name: "Refuseless",
          enabled: true,
          allOutposts: true,
          authorizedPeerId: "",
          listenHost: "127.0.0.1",
          listenPort: 8787,
        },
      ],
    });
    expect(diagnostics.some((d) => d.action === "switch_to_dual" || d.action === "update_outpost")).toBe(false);
  });
});

type SelfUpdateStep = "trigger" | "finishInstall" | "failInstall" | "fireTimer";

async function replaySelfUpdateSteps(steps: readonly SelfUpdateStep[]): Promise<{
  installCount: number;
  succeededCount: number;
  restartCount: number;
  replies: TriggerOutpostUpdateResponse[];
}> {
  vi.useFakeTimers();
  try {
    const replies: TriggerOutpostUpdateResponse[] = [];
    const router = new FederationRouter({
      localInstanceId: "outpost",
      peerRole: () => "full",
      methodCapabilities: { [OUTPOST_SELF_UPDATE_METHOD]: OUTPOST_SELF_UPDATE_CAPABILITY },
    });
    router.registerConnection({
      peerId: "gateway",
      capabilities: [OUTPOST_SELF_UPDATE_CAPABILITY],
      sendEnvelope: (env) => {
        if (env.kind === "response") replies.push(env.result as TriggerOutpostUpdateResponse);
      },
    });

    let installCount = 0;
    let succeededCount = 0;
    let pendingInstall: { resolve: () => void; reject: (err: Error) => void } | undefined;
    let restartCount = 0;
    const pendingRequests: Promise<unknown>[] = [];

    registerOutpostSelfUpdate(router, {
      pinnedGatewayOnOutpost: () => "gateway",
      currentVersion: () => "1.6.20",
      detectEnvironment: () => ({
        installKind: "npm",
        selfUpdateSupported: true,
        installPrefix: "/tmp/npm",
        globalInstall: false,
      }),
      runNpmInstall: () => {
        installCount += 1;
        return new Promise<void>((resolve, reject) => {
          pendingInstall = { resolve, reject };
        });
      },
      requestRestart: () => {
        restartCount += 1;
      },
      restartDelayMs: 500,
    });

    let reqId = 0;
    for (const step of steps) {
      if (step === "trigger") {
        reqId += 1;
        pendingRequests.push(
          router.routeEnvelope({
            sourcePeerId: "gateway",
            envelope: {
              kind: "request",
              id: `upd-${reqId}`,
              protocolVersion: FEDERATION_PROTOCOL_VERSION,
              createdAt: 1,
              sourceInstanceId: "gateway",
              targetInstanceId: "outpost",
              method: OUTPOST_SELF_UPDATE_METHOD,
              params: { targetVersion: "1.6.21" },
            },
          }),
        );
        await Promise.resolve();
      } else if (step === "finishInstall" && pendingInstall) {
        const current = pendingInstall;
        pendingInstall = undefined;
        succeededCount += 1;
        current.resolve();
        await Promise.all(pendingRequests.splice(0));
      } else if (step === "failInstall" && pendingInstall) {
        const current = pendingInstall;
        pendingInstall = undefined;
        current.reject(new Error("simulated npm failure"));
        await Promise.all(pendingRequests.splice(0));
      } else if (step === "fireTimer") {
        vi.advanceTimersByTime(500);
      }
    }
    if (pendingInstall) {
      const current = pendingInstall;
      pendingInstall = undefined;
      succeededCount += 1;
      current.resolve();
    }
    await Promise.all(pendingRequests);
    vi.advanceTimersByTime(500);

    return { installCount, succeededCount, restartCount, replies };
  } finally {
    vi.useRealTimers();
  }
}

describe("MBT: registerOutpostSelfUpdate concurrency and restart window", () => {
  it("completes at most one install and schedules at most one restart across concurrent, failed, and post-install triggers", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.constantFrom<SelfUpdateStep>("trigger", "finishInstall", "failInstall", "fireTimer"),
          { minLength: 2, maxLength: 12, size: "max" },
        ),
        async (steps) => {
          const result = await replaySelfUpdateSteps(steps);
          expect(result.succeededCount).toBeLessThanOrEqual(1);
          expect(result.restartCount).toBe(result.succeededCount);
          const updatedReplies = result.replies.filter((r) => r.status === "updated");
          expect(updatedReplies.length).toBe(result.succeededCount);
        },
      ),
      { numRuns: MBT_RUNS },
    );
  });

  it("pinned counterexample: rejects a second trigger during the post-install restart grace window", async () => {
    const result = await replaySelfUpdateSteps(["trigger", "finishInstall", "trigger"]);
    expect(result.installCount).toBe(1);
    expect(result.restartCount).toBe(1);
    expect(result.replies.map((r) => r.status)).toEqual(["updated", "failed"]);
  });

  it("pinned counterexample: allows retry after a failed install and resolves global npm bin symlinks", async () => {
    const result = await replaySelfUpdateSteps(["trigger", "failInstall", "trigger", "finishInstall"]);
    expect(result.installCount).toBe(2);
    expect(result.restartCount).toBe(1);
    expect(result.replies.map((r) => r.status)).toEqual(["failed", "updated"]);

    const env = detectOutpostInstallEnvironment({
      env: { INVOCATION_ID: "systemd-unit" },
      argv: ["node", "/opt/homebrew/bin/pwragent"],
      existsSync: (target) => target === "/opt/homebrew/bin",
      realpathSync: () => "/opt/homebrew/lib/node_modules/pwragent/bin/pwragent.js",
      isWritable: () => true,
    });
    expect(env).toEqual({
      installKind: "npm",
      selfUpdateSupported: true,
      installPrefix: "/opt/homebrew",
      globalInstall: true,
    });
  });
});
