import crypto from "node:crypto";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  validateOutpostModelProxyListenHost,
  type OutpostModelProxyConfig,
  type OutpostModelProxyRuntimeSnapshot,
  type OutpostModelProxyStatusCode,
} from "@pwragent/shared/outpost-model-proxy";
import {
  expandOutpostProxyGrants,
  OutpostModelProxyManager,
  type OutpostModelProxyApiKeyLookup,
  type OutpostModelProxyFederationGate,
  type OutpostModelProxyListenerHandle,
  type OutpostModelProxyPeerCheck,
} from "../federation/outpost-model-proxy-manager";
import type { ActiveOutpostProxyRoute } from "../federation/outpost-model-proxy-server";

const PEER_A = "4f9b407d-2bb9-4893-9b98-28b88952a3de";
const PEER_B = "91b33bc2-46c2-4cb7-911f-41f8665f95b7";

type FakeListenerRecord = {
  id: number;
  host: string;
  port: number;
  routes: readonly ActiveOutpostProxyRoute[];
  started: boolean;
  stopped: boolean;
  boundPort: number | undefined;
  handle: OutpostModelProxyListenerHandle;
};

type SimEnv = {
  configs: OutpostModelProxyConfig[];
  gate: OutpostModelProxyFederationGate;
  peers: Map<string, OutpostModelProxyPeerCheck>;
  placeholders: Record<string, string>;
  placeholderError?: string;
  apiKeys: Map<string, OutpostModelProxyApiKeyLookup>;
  failingEndpoints: Set<string>;
};

function computeOracleCodes(
  env: SimEnv,
  stopped: boolean,
): Map<string, { state: "listening" | "degraded" | "stopped"; code: OutpostModelProxyStatusCode }> {
  const result = new Map<string, { state: "listening" | "degraded" | "stopped"; code: OutpostModelProxyStatusCode }>();
  if (stopped) return result;
  if (!env.gate.allowed) {
    for (const config of env.configs) {
      if (config.enabled === false) {
        result.set(config.id, { state: "stopped", code: "disabled" });
      } else {
        result.set(config.id, {
          state: env.gate.reason === "standby" ? "stopped" : "degraded",
          code: env.gate.reason,
        });
      }
    }
    return result;
  }

  const byEndpoint = new Map<string, Array<{ config: OutpostModelProxyConfig; placeholder: string }>>();
  for (const config of env.configs) {
    let host: string;
    try {
      host = validateOutpostModelProxyListenHost(config.listenHost);
    } catch {
      result.set(config.id, {
        state: config.enabled === false ? "stopped" : "degraded",
        code: config.enabled === false ? "disabled" : "bind_failed",
      });
      continue;
    }
    if (config.enabled === false) {
      result.set(config.id, { state: "stopped", code: "disabled" });
      continue;
    }
    const peer = env.peers.get(config.authorizedPeerId) ?? { authorized: false, code: "peer_not_enrolled" };
    if (!peer.authorized) {
      result.set(config.id, {
        state: "degraded",
        code: peer.code === "peer_revoked" ? "peer_revoked" : "peer_not_enrolled",
      });
      continue;
    }
    if (env.placeholderError) {
      result.set(config.id, { state: "degraded", code: "placeholder_unreadable" });
      continue;
    }
    const placeholder = env.placeholders[config.id];
    if (!placeholder) {
      result.set(config.id, { state: "degraded", code: "missing_placeholder" });
      continue;
    }
    const apiKey = env.apiKeys.get(config.id) ?? { status: "missing", reason: "No API key" };
    if (apiKey.status !== "ok") {
      result.set(config.id, {
        state: "degraded",
        code:
          apiKey.status === "missing"
            ? "missing_api_key"
            : apiKey.status === "ineligible"
              ? "api_key_ineligible"
              : "api_key_unreadable",
      });
      continue;
    }
    const key = `${host}:${config.listenPort ?? 8787}`;
    const list = byEndpoint.get(key) ?? [];
    list.push({ config, placeholder });
    byEndpoint.set(key, list);
  }

  for (const [key, entries] of byEndpoint) {
    const counts = new Map<string, number>();
    for (const entry of entries) {
      counts.set(entry.placeholder, (counts.get(entry.placeholder) ?? 0) + 1);
    }
    for (const entry of entries) {
      if ((counts.get(entry.placeholder) ?? 0) > 1) {
        result.set(entry.config.id, { state: "degraded", code: "duplicate_placeholder" });
      } else if (env.failingEndpoints.has(key)) {
        result.set(entry.config.id, { state: "degraded", code: "bind_failed" });
      } else {
        result.set(entry.config.id, { state: "listening", code: "listening" });
      }
    }
  }
  return result;
}

describe("OutpostModelProxyManager stateful MBT and async scheduler races", () => {
  it("never leaks listeners, matches the oracle after arbitrary async stop/reconcile interleavings, and avoids duplicate status broadcasts", async () => {
    const runs = Number(process.env.MBT_RUNS || 40);
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(
          fc.oneof(
            fc.constant({ kind: "reconcile" as const }),
            fc.constant({ kind: "stop" as const }),
            fc.constant({ kind: "tick" as const }),
            fc.constant({ kind: "drain" as const }),
            fc.record({
              kind: fc.constant("toggleGate" as const),
              mode: fc.constantFrom("allowed" as const, "standby" as const, "federation_disabled" as const),
            }),
            fc.record({
              kind: fc.constant("setPeer" as const),
              peerId: fc.constantFrom(PEER_A, PEER_B),
              state: fc.constantFrom("authorized" as const, "revoked" as const, "missing" as const),
              connected: fc.boolean(),
            }),
            fc.record({
              kind: fc.constant("setConfigs" as const),
              includeA: fc.boolean(),
              includeB: fc.boolean(),
              enabledA: fc.boolean(),
              enabledB: fc.boolean(),
              hostA: fc.constantFrom("127.0.0.1", "::1", "::0001", "0:0:0:0:0:0:0:1"),
              hostB: fc.constantFrom("127.0.0.1", "::1", "[::1]"),
              portA: fc.constantFrom(8787, 8788),
              portB: fc.constantFrom(8787, 8788),
            }),
            fc.record({
              kind: fc.constant("setPlaceholders" as const),
              a: fc.constantFrom(undefined, "ph_token_alpha_0001", "ph_token_shared_0001"),
              b: fc.constantFrom(undefined, "ph_token_beta_0002", "ph_token_shared_0001"),
              error: fc.constantFrom(undefined, "keychain locked"),
            }),
            fc.record({
              kind: fc.constant("setBindFail" as const),
              endpoint: fc.constantFrom("127.0.0.1:8787", "::1:8787"),
              fail: fc.boolean(),
            }),
          ),
          { minLength: 4, maxLength: 14 },
        ),
        async (scheduler, actions) => {
          const env: SimEnv = {
            configs: [],
            gate: { allowed: true },
            peers: new Map([
              [PEER_A, { authorized: true, label: "Outpost A", role: "contained", connected: true }],
              [PEER_B, { authorized: true, label: "Outpost B", role: "contained", connected: false }],
            ]),
            placeholders: {
              "proxy-a": "ph_token_alpha_0001",
              "proxy-b": "ph_token_beta_0002",
            },
            apiKeys: new Map([
              ["proxy-a", { status: "ok", value: "sk-key-a", keyId: "key-a" }],
              ["proxy-b", { status: "ok", value: "sk-key-b", keyId: "key-b" }],
            ]),
            failingEndpoints: new Set(),
          };

          let nextListenerId = 1;
          const allListeners: FakeListenerRecord[] = [];
          const activeByEndpoint = new Map<string, FakeListenerRecord>();
          const emittedEvents: Array<
            { kind: "snapshot"; snapshot: OutpostModelProxyRuntimeSnapshot } | { kind: "stop" }
          > = [];

          const manager = new OutpostModelProxyManager({
            readConfigs: () => env.configs.map((c) => ({ ...c })),
            readPlaceholder: async (proxyId) =>
              scheduler.schedule(Promise.resolve(
                env.placeholderError
                  ? { error: env.placeholderError }
                  : { value: env.placeholders[proxyId] },
              )),
            readPlaceholders: async () =>
              scheduler.schedule(Promise.resolve(
                env.placeholderError
                  ? { placeholders: {}, error: env.placeholderError }
                  : { placeholders: { ...env.placeholders } },
              )),
            resolveApiKey: async (proxy) =>
              scheduler.schedule(Promise.resolve(
                env.apiKeys.get(proxy.id) ?? { status: "missing", reason: "No API key" },
              )),
            readFederationGate: () => env.gate,
            authorizePeer: (peerId) =>
              env.peers.get(peerId) ?? { authorized: false, code: "peer_not_enrolled" },
            onStatusChanged: (snapshot) => {
              emittedEvents.push({ kind: "snapshot", snapshot });
            },
            now: () => 1_700_000_000_000,
            createListener: (host, port, initialRoutes) => {
              const endpoint = `${host}:${port}`;
              const record: FakeListenerRecord = {
                id: nextListenerId,
                host,
                port,
                routes: initialRoutes,
                started: false,
                stopped: false,
                boundPort: undefined,
                handle: {
                  get boundPort() {
                    return record.boundPort;
                  },
                  start: () =>
                    scheduler.schedule(Promise.resolve()).then(() => {
                      if (env.failingEndpoints.has(endpoint) || activeByEndpoint.has(endpoint)) {
                        const err = Object.assign(new Error("EADDRINUSE"), { code: "EADDRINUSE" });
                        throw err;
                      }
                      record.started = true;
                      record.boundPort = port;
                      activeByEndpoint.set(endpoint, record);
                      return { boundPort: port };
                    }),
                  updateRoutes: (nextRoutes) => {
                    record.routes = nextRoutes;
                  },
                  stop: () =>
                    scheduler.schedule(Promise.resolve()).then(() => {
                      record.stopped = true;
                      record.boundPort = undefined;
                      if (activeByEndpoint.get(endpoint) === record) {
                        activeByEndpoint.delete(endpoint);
                      }
                    }),
                },
              };
              nextListenerId += 1;
              allListeners.push(record);
              return record.handle;
            },
          });

          const inflight: Promise<unknown>[] = [];
          let lastControl: "reconcile" | "stop" | undefined;

          for (const action of actions) {
            switch (action.kind) {
              case "reconcile":
                lastControl = "reconcile";
                inflight.push(manager.reconcile());
                break;
              case "stop":
                lastControl = "stop";
                emittedEvents.push({ kind: "stop" });
                inflight.push(manager.stop());
                break;
              case "tick":
                if (scheduler.count() > 0) {
                  await scheduler.waitOne();
                }
                break;
              case "drain":
                if (inflight.length > 0) {
                  await scheduler.waitFor(Promise.all(inflight.splice(0)));
                }
                break;
              case "toggleGate":
                env.gate =
                  action.mode === "allowed"
                    ? { allowed: true }
                    : { allowed: false, reason: action.mode, detail: action.mode };
                break;
              case "setPeer":
                if (action.state === "missing") {
                  env.peers.delete(action.peerId);
                } else if (action.state === "revoked") {
                  env.peers.set(action.peerId, {
                    authorized: false,
                    code: "peer_revoked",
                    label: "Outpost",
                    role: "contained",
                    connected: false,
                  });
                } else {
                  env.peers.set(action.peerId, {
                    authorized: true,
                    label: "Outpost",
                    role: "contained",
                    connected: action.connected,
                  });
                }
                break;
              case "setConfigs": {
                const next: OutpostModelProxyConfig[] = [];
                if (action.includeA) {
                  next.push({
                    id: "proxy-a",
                    name: "Proxy A",
                    enabled: action.enabledA,
                    authorizedPeerId: PEER_A,
                    upstreamUrl: "https://api-a.invalid/v1",
                    listenHost: action.hostA,
                    listenPort: action.portA,
                    apiKeyId: "key-a",
                  });
                }
                if (action.includeB) {
                  next.push({
                    id: "proxy-b",
                    name: "Proxy B",
                    enabled: action.enabledB,
                    authorizedPeerId: PEER_B,
                    upstreamUrl: "https://api-b.invalid/v1",
                    listenHost: action.hostB,
                    listenPort: action.portB,
                    apiKeyId: "key-b",
                  });
                }
                env.configs = next;
                break;
              }
              case "setPlaceholders":
                env.placeholderError = action.error;
                env.placeholders = {
                  ...(action.a ? { "proxy-a": action.a } : {}),
                  ...(action.b ? { "proxy-b": action.b } : {}),
                };
                break;
              case "setBindFail":
                if (action.fail) env.failingEndpoints.add(action.endpoint);
                else env.failingEndpoints.delete(action.endpoint);
                break;
            }
          }

          // Issue one final settling control matching lastControl so env mutations
          // after the last trigger are reflected, then drain all scheduled tasks.
          if (lastControl === "stop") {
            inflight.push(manager.stop());
          } else {
            inflight.push(manager.reconcile());
          }

          await scheduler.waitFor(Promise.all(inflight));

          // Invariant 1: Every started listener that is not currently tracked in
          // activeByEndpoint MUST have been stopped (zero leaked sockets).
          for (const listener of allListeners) {
            const isActive = activeByEndpoint.get(`${listener.host}:${listener.port}`) === listener;
            if (!isActive && listener.started) {
              expect(listener.stopped).toBe(true);
            }
          }

          if (lastControl === "stop") {
            // Invariant 2a: After stop(), zero listeners remain bound.
            expect(activeByEndpoint.size).toBe(0);
          } else {
            // Invariant 2b: After reconcile(), snapshot agrees with the pure oracle.
            const snap = manager.snapshot();
            const expected = computeOracleCodes(env, false);
            expect(snap.proxies.map((p) => p.id)).toEqual(env.configs.map((c) => c.id));
            for (const entry of snap.proxies) {
              const want = expected.get(entry.id);
              expect(want).toBeDefined();
              expect({ state: entry.state, code: entry.code }).toEqual(want);
              if (entry.state === "listening") {
                expect(activeByEndpoint.has(`${entry.listenHost}:${entry.listenPort}`)).toBe(true);
              }
            }
            // No orphan active listeners exist for endpoints without a listening proxy.
            const expectedListeningEndpoints = new Set(
              snap.proxies
                .filter((p) => p.state === "listening")
                .map((p) => `${p.listenHost}:${p.listenPort}`),
            );
            expect([...activeByEndpoint.keys()].sort()).toEqual([...expectedListeningEndpoints].sort());
          }

          // Invariant 3: Consecutive onStatusChanged emissions without an intervening
          // stop() never repeat identical observable state.
          const normalizeObservable = (snapshot: OutpostModelProxyRuntimeSnapshot) =>
            snapshot.proxies.map((p) => ({
              id: p.id,
              state: p.state,
              code: p.code,
              boundPort: p.boundPort,
              listenHost: p.listenHost,
              listenPort: p.listenPort,
              authorizedPeerConnected: p.authorizedPeerConnected,
              authorizedPeerRole: p.authorizedPeerRole,
              authorizedPeerLabel: p.authorizedPeerLabel,
              actionableMessage: p.actionableMessage,
              lastError: p.lastError,
            }));
          let prevObservable: ReturnType<typeof normalizeObservable> | undefined;
          for (const event of emittedEvents) {
            if (event.kind === "stop") {
              prevObservable = undefined;
              continue;
            }
            const curr = normalizeObservable(event.snapshot);
            if (prevObservable !== undefined) {
              expect(curr).not.toEqual(prevObservable);
            }
            prevObservable = curr;
          }

          await scheduler.waitFor(manager.stop());
          expect(activeByEndpoint.size).toBe(0);
        },
      ),
      { numRuns: runs },
    );
  });

  it("does not leak a listener when stop() and a subsequent reconcile() race an in-flight bind", async () => {
    let resolveFirstBind!: (port: { boundPort: number }) => void;
    const firstBindPromise = new Promise<{ boundPort: number }>((resolve) => {
      resolveFirstBind = resolve;
    });
    const listenerEvents: string[] = [];
    let listenerSeq = 0;

    const manager = new OutpostModelProxyManager({
      readConfigs: () => [
        {
          id: "proxy-a",
          name: "Proxy A",
          authorizedPeerId: PEER_A,
          upstreamUrl: "https://api.invalid/v1",
          listenHost: "127.0.0.1",
          listenPort: 8787,
          apiKeyId: "key-a",
        },
      ],
      readPlaceholder: async () => ({ value: "ph_race_placeholder_01" }),
      readPlaceholders: async () => ({ placeholders: { "proxy-a": "ph_race_placeholder_01" } }),
      resolveApiKey: async () => ({ status: "ok", value: "sk-race", keyId: "key-a" }),
      readFederationGate: () => ({ allowed: true }),
      authorizePeer: () => ({ authorized: true, label: "Outpost A", role: "contained", connected: true }),
      createListener: (_host, port) => {
        listenerSeq += 1;
        const seq = listenerSeq;
        let bound: number | undefined;
        return {
          get boundPort() {
            return bound;
          },
          start: async () => {
            listenerEvents.push(`start:${seq}`);
            if (seq === 1) {
              const res = await firstBindPromise;
              bound = res.boundPort;
              return res;
            }
            bound = port;
            return { boundPort: port };
          },
          updateRoutes: () => {},
          stop: async () => {
            bound = undefined;
            listenerEvents.push(`stop:${seq}`);
          },
        };
      },
    });

    // 1. Start first reconcile; it pauses inside listener #1's start().
    const r1 = manager.reconcile();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(listenerEvents).toEqual(["start:1"]);

    // 2. While #1 is binding, call stop() and immediately call reconcile() again.
    //    Old mutable `this.stopped = false` blinded #1 to the intervening stop().
    const stopPromise = manager.stop();
    const r2 = manager.reconcile();

    // 3. Complete listener #1's bind; generation mismatch MUST stop #1 before #2 starts.
    resolveFirstBind({ boundPort: 8787 });
    await Promise.all([r1, stopPromise, r2]);

    expect(listenerEvents).toEqual(["start:1", "stop:1", "start:2"]);
    expect(manager.snapshot().proxies[0]).toMatchObject({ state: "listening", boundPort: 8787 });

    await manager.stop();
    expect(listenerEvents).toEqual(["start:1", "stop:1", "start:2", "stop:2"]);
  });

  it("collapses equivalent IPv6 host spellings onto one listener and detects duplicate placeholders", async () => {
    const boundHosts: string[] = [];
    const manager = new OutpostModelProxyManager({
      readConfigs: () => [
        {
          id: "proxy-a",
          name: "Proxy A",
          authorizedPeerId: PEER_A,
          upstreamUrl: "https://api-a.invalid/v1",
          listenHost: "::1",
          listenPort: 8787,
          apiKeyId: "key-a",
        },
        {
          id: "proxy-b",
          name: "Proxy B",
          authorizedPeerId: PEER_B,
          upstreamUrl: "https://api-b.invalid/v1",
          listenHost: "0:0:0:0:0:0:0:1",
          listenPort: 8787,
          apiKeyId: "key-b",
        },
      ],
      readPlaceholder: async () => ({ value: "ph_shared_ipv6_token_1" }),
      readPlaceholders: async () => ({
        placeholders: {
          "proxy-a": "ph_shared_ipv6_token_1",
          "proxy-b": "ph_shared_ipv6_token_1",
        },
      }),
      resolveApiKey: async () => ({ status: "ok", value: "sk-v6", keyId: "key" }),
      readFederationGate: () => ({ allowed: true }),
      authorizePeer: () => ({ authorized: true, label: "Outpost", role: "contained", connected: true }),
      createListener: (host, port) => {
        boundHosts.push(`${host}:${port}`);
        let bound: number | undefined;
        return {
          get boundPort() {
            return bound;
          },
          start: async () => {
            bound = port;
            return { boundPort: port };
          },
          updateRoutes: () => {},
          stop: async () => {
            bound = undefined;
          },
        };
      },
    });

    const dupSnap = await manager.reconcile();
    expect(dupSnap.proxies.map((p) => p.code)).toEqual(["duplicate_placeholder", "duplicate_placeholder"]);
    expect(boundHosts).toEqual([]);

    // With distinct placeholders, both canonicalize to ::1:8787 and share ONE listener.
    const distinctManager = new OutpostModelProxyManager({
      readConfigs: () => [
        {
          id: "proxy-a",
          name: "Proxy A",
          authorizedPeerId: PEER_A,
          upstreamUrl: "https://api-a.invalid/v1",
          listenHost: "::0001",
          listenPort: 8787,
          apiKeyId: "key-a",
        },
        {
          id: "proxy-b",
          name: "Proxy B",
          authorizedPeerId: PEER_B,
          upstreamUrl: "https://api-b.invalid/v1",
          listenHost: "[::1]",
          listenPort: 8787,
          apiKeyId: "key-b",
        },
      ],
      readPlaceholder: async () => ({}),
      readPlaceholders: async () => ({
        placeholders: {
          "proxy-a": "ph_distinct_ipv6_token_a",
          "proxy-b": "ph_distinct_ipv6_token_b",
        },
      }),
      resolveApiKey: async () => ({ status: "ok", value: "sk-v6", keyId: "key" }),
      readFederationGate: () => ({ allowed: true }),
      authorizePeer: () => ({ authorized: true, label: "Outpost", role: "contained", connected: true }),
      createListener: (host, port) => {
        boundHosts.push(`${host}:${port}`);
        let bound: number | undefined;
        return {
          get boundPort() {
            return bound;
          },
          start: async () => {
            bound = port;
            return { boundPort: port };
          },
          updateRoutes: () => {},
          stop: async () => {
            bound = undefined;
          },
        };
      },
    });

    const okSnap = await distinctManager.reconcile();
    expect(okSnap.proxies.map((p) => ({ host: p.listenHost, code: p.code }))).toEqual([
      { host: "::1", code: "listening" },
      { host: "::1", code: "listening" },
    ]);
    expect(boundHosts).toEqual(["::1:8787"]);
    await distinctManager.stop();
  });
});

describe("OutpostModelProxyManager deterministic scaling probes", () => {
  it.each([200, 400, 800])("indexes each of %i shared routes once per reconcile", async (count) => {
    const peers = Array.from({ length: 50 }, (_, i) => `peer-${i}`);
    const configs = expandOutpostProxyGrants(Array.from({ length: count / peers.length }, (_, i) => ({
      id: `provider-${i}`, name: `Provider ${i}`, authorizedPeerId: peers[0]!, additionalPeerIds: peers.slice(1),
      upstreamUrl: "https://api.invalid/v1", listenPort: 8787,
    })), []);
    const authorizePeer = vi.fn(() => ({ authorized: true, role: "contained" as const, connected: true }));
    const placeholders = Object.fromEntries(configs.map(({ id }, i) => [id, `ph_shared_${i}`]));
    const manager = new OutpostModelProxyManager({
      readConfigs: () => configs,
      readPlaceholder: async (id) => ({ value: placeholders[id] }),
      readPlaceholders: async () => ({ placeholders }),
      resolveApiKey: async () => ({ status: "ok", keyId: "fixture", value: "fixture-key" }),
      readFederationGate: () => ({ allowed: true }),
      authorizePeer,
      createListener: () => ({
        boundPort: 8787, start: async () => ({ boundPort: 8787 }), updateRoutes: () => {}, stop: async () => {},
      }),
    });
    const hashes = vi.spyOn(crypto, "hash");
    const comparisons = vi.spyOn(crypto, "timingSafeEqual");
    try {
      for (const duplicate of [false, true]) {
        if (duplicate) for (const config of configs) placeholders[config.id] = "ph_same_token";
        authorizePeer.mockClear();
        hashes.mockClear();
        comparisons.mockClear();
        const { proxies } = await manager.reconcile();
        expect(proxies).toHaveLength(count);
        expect(new Set(proxies.map((proxy) => proxy.code))).toEqual(new Set([duplicate ? "duplicate_placeholder" : "listening"]));
        expect.soft(authorizePeer).toHaveBeenCalledTimes(peers.length);
        expect(hashes).toHaveBeenCalledTimes(count);
        expect(comparisons).toHaveBeenCalledTimes(duplicate ? count - 1 : 0);
      }
    } finally {
      hashes.mockRestore();
      comparisons.mockRestore();
      await manager.stop();
    }
  });

  it.each([4, 8, 16])("performs O(1) batch placeholder decryptions for %i configured proxies and suppresses redundant status broadcasts", async (proxyCount) => {
    const configs: OutpostModelProxyConfig[] = [];
    const placeholders: Record<string, string> = {};
    for (let i = 0; i < proxyCount; i += 1) {
      const id = `proxy-${i}`;
      configs.push({
        id,
        name: `Proxy ${i}`,
        authorizedPeerId: PEER_A,
        upstreamUrl: `https://api-${i}.invalid/v1`,
        listenHost: "127.0.0.1",
        listenPort: 8800 + i,
        apiKeyId: `key-${i}`,
      });
      placeholders[id] = `ph_scaling_token_${String(i).padStart(4, "0")}`;
    }

    let batchDecryptCount = 0;
    let perProxyDecryptCount = 0;
    let statusBroadcastCount = 0;
    const manager = new OutpostModelProxyManager({
      readConfigs: () => configs,
      readPlaceholder: async (proxyId) => {
        perProxyDecryptCount += 1;
        return { value: placeholders[proxyId] };
      },
      readPlaceholders: async () => {
        batchDecryptCount += 1;
        return { placeholders: { ...placeholders } };
      },
      resolveApiKey: async (proxy) => ({ status: "ok", value: `sk-${proxy.id}`, keyId: proxy.apiKeyId! }),
      readFederationGate: () => ({ allowed: true }),
      authorizePeer: () => ({ authorized: true, label: "Outpost A", role: "contained", connected: true }),
      onStatusChanged: () => {
        statusBroadcastCount += 1;
      },
      createListener: (_host, port) => {
        let bound: number | undefined;
        return {
          get boundPort() {
            return bound;
          },
          start: async () => {
            bound = port;
            return { boundPort: port };
          },
          updateRoutes: () => {},
          stop: async () => {
            bound = undefined;
          },
        };
      },
    });

    await manager.reconcile();
    expect(batchDecryptCount).toBe(1);
    expect(perProxyDecryptCount).toBe(0);
    expect(statusBroadcastCount).toBe(1);

    // 10 repeated no-op reconciles must NOT broadcast any redundant health updates.
    for (let i = 0; i < 10; i += 1) {
      await manager.reconcile();
    }
    expect(statusBroadcastCount).toBe(1);
    expect(batchDecryptCount).toBe(11);
    expect(manager.activeAndConfiguredPorts()).toHaveLength(proxyCount);

    await manager.stop();
  });

  it.each([8, 16, 32])("coalesces %i concurrent burst reconcile() triggers into at most 2 executions", async (burstSize) => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let reconcilePassCount = 0;
    let statusBroadcastCount = 0;

    const manager = new OutpostModelProxyManager({
      readConfigs: () => [
        {
          id: "proxy-a",
          name: "Proxy A",
          authorizedPeerId: PEER_A,
          upstreamUrl: "https://api.invalid/v1",
          listenHost: "127.0.0.1",
          listenPort: 8787,
          apiKeyId: "key-a",
        },
      ],
      readPlaceholder: async () => ({ value: "ph_burst_token_0001" }),
      readPlaceholders: async () => {
        reconcilePassCount += 1;
        if (reconcilePassCount === 1) await gate;
        return { placeholders: { "proxy-a": "ph_burst_token_0001" } };
      },
      resolveApiKey: async () => ({ status: "ok", value: "sk-burst", keyId: "key-a" }),
      readFederationGate: () => ({ allowed: true }),
      authorizePeer: () => ({ authorized: true, label: "Outpost A", role: "contained", connected: true }),
      onStatusChanged: () => {
        statusBroadcastCount += 1;
      },
      createListener: (_host, port) => {
        let bound: number | undefined;
        return {
          get boundPort() {
            return bound;
          },
          start: async () => {
            bound = port;
            return { boundPort: port };
          },
          updateRoutes: () => {},
          stop: async () => {
            bound = undefined;
          },
        };
      },
    });

    const promises: Promise<OutpostModelProxyRuntimeSnapshot>[] = [];
    for (let i = 0; i < burstSize; i += 1) {
      promises.push(manager.reconcile());
    }
    releaseFirst();
    const results = await Promise.all(promises);

    // 1 in-flight + at most 1 coalesced trailing reconcile, regardless of burstSize.
    expect(reconcilePassCount).toBeLessThanOrEqual(2);
    expect(statusBroadcastCount).toBe(1);
    for (const result of results) {
      expect(result.proxies[0]).toMatchObject({ state: "listening", boundPort: 8787 });
    }
    await manager.stop();
  });
});
