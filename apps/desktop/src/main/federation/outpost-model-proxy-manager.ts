import crypto from "node:crypto";
import type { ProxyDeclaration } from "./outpost-model-sync";
import { isLocalCodexModelProvider, type CodexModelProviderSettings, type ModelProviderHarness } from "@pwragent/shared/codex-model-providers";
import type { FederationPeerRole } from "@pwragent/shared/contracts/federation";
import {
  DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST,
  DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT,
  validateOutpostModelProxyListenHost,
  outpostProxyGrantId,
  outpostProxyPeers,
  type OutpostModelProxyConfig,
  type OutpostModelProxyListenerRejection,
  type OutpostModelProxyRuntimeSnapshot,
  type OutpostModelProxyStatusCode,
  type OutpostModelProxyStatusEntry,
} from "@pwragent/shared/outpost-model-proxy";
import {
  createActiveOutpostProxyRoute,
  OutpostModelProxyListener,
  type ActiveOutpostProxyRoute,
  type OutpostProxyActivityHooks,
  type OutpostProxyLogFn,
  type OutpostProxyPeerAuthorization,
} from "./outpost-model-proxy-server";

export type OutpostModelProxyListenerHandle = {
  readonly boundPort: number | undefined;
  start(): Promise<{ boundPort: number }>;
  retainRoutes?(allowed: (route: ActiveOutpostProxyRoute) => boolean): void;
  updateRoutes(nextRoutes: readonly ActiveOutpostProxyRoute[]): void;
  stop(): Promise<void>;
};

export type OutpostModelProxyPeerCheck = {
  authorized: boolean;
  code?: "peer_not_enrolled" | "peer_revoked";
  label?: string;
  role?: FederationPeerRole;
  connected?: boolean;
};

export type OutpostModelProxyFederationGate =
  | { allowed: true }
  | { allowed: false; reason: "federation_disabled" | "standby"; detail: string };

export type OutpostModelProxyApiKeyLookup =
  | { status: "ok"; value: string; keyId: string }
  | { status: "missing" | "unreadable" | "ineligible"; reason: string };

export type OutpostModelProxyManagerDeps = {
  readConfigs: () => readonly ProxyGrant[];
  /** Optional raw (unexpanded) proxy configs so `all_outposts = true` with 0 enrolled peers still surfaces a status row. */
  readRawConfigs?: () => readonly OutpostModelProxyConfig[];
  /** Optional current Federation mode so empty `all_outposts` diagnostics distinguish Client mode from Gateway/Dual mode. */
  readFederationMode?: () => "disabled" | "client" | "gateway" | "dual";
  sync?: (byPeer: Map<string, ProxyDeclaration[]>) => void;
  provisioning?: (peer: string, proxyId: string) => Pick<OutpostModelProxyStatusEntry, "provisioning" | "provisioningReason" | "provisionedAt" | "provisioningError">;
  readPlaceholder: (proxyId: string) => Promise<{ value?: string; error?: string }>;
  /**
   * Optional batch placeholder reader invoked at most once per reconcile pass
   * to avoid O(P) Secure Storage decryptions when multiple proxies are configured.
   */
  readPlaceholders?: () => Promise<{ placeholders: Record<string, string>; error?: string }>;
  resolveApiKey: (proxy: OutpostModelProxyConfig) => Promise<OutpostModelProxyApiKeyLookup>;
  readFederationGate: () => OutpostModelProxyFederationGate;
  authorizePeer: (peerId: string) => OutpostModelProxyPeerCheck;
  log?: OutpostProxyLogFn;
  onStatusChanged?: (snapshot: OutpostModelProxyRuntimeSnapshot) => void;
  now?: () => number;
  /** Optional listener factory used by deterministic simulation tests. */
  createListener?: (
    listenHost: string,
    listenPort: number,
    initialRoutes: readonly ActiveOutpostProxyRoute[],
    options: {
      authorizePeer: (peerId: string) => OutpostProxyPeerAuthorization;
      log: OutpostProxyLogFn;
      activity?: OutpostProxyActivityHooks;
    },
  ) => OutpostModelProxyListenerHandle;
};

type ProxyMetrics = {
  requestCount: number;
  rejectedCount: number;
  lastStartedAt?: number;
  lastRequestAt?: number;
  lastRejectionReason?: string;
  lastRejectionAt?: number;
};

function endpointKey(host: string, port: number): string {
  return `${host}:${port}`;
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

type ProxyGrant = OutpostModelProxyConfig
  & Pick<ProxyDeclaration, "models" | "discoverModels" | "contextWindowCap" | "harnesses" | "local">;

export function expandOutpostProxyGrants(
  proxies: readonly OutpostModelProxyConfig[],
  providers: readonly {
    id: string;
    baseUrl: string;
    models?: string[];
    discoverModels?: boolean;
    contextWindowCap?: number;
    harnesses?: ModelProviderHarness[];
    local?: boolean;
    compatibility?: CodexModelProviderSettings["compatibility"];
  }[],
  enrolled: readonly string[] = [],
): ProxyGrant[] {
  const providersById = new Map(providers.map((provider) => [provider.id, provider]));
  return proxies.flatMap((proxy) => {
    const linked = proxy.codexProviderId ? providersById.get(proxy.codexProviderId) : undefined;
    const upstreamUrl = proxy.codexProviderId ? linked?.baseUrl ?? "" : proxy.upstreamUrl;
    const linkedLocal = linked && isLocalCodexModelProvider(linked) ? true : linked?.local;
    return outpostProxyPeers(proxy, enrolled).map((peer) => ({
      ...proxy,
      id: outpostProxyGrantId(proxy.id, peer),
      authorizedPeerId: peer,
      upstreamUrl,
      ...(linked?.models ? { models: linked.models } : {}),
      ...(linked?.discoverModels !== undefined ? { discoverModels: linked.discoverModels } : {}),
      ...(linked?.contextWindowCap !== undefined ? { contextWindowCap: linked.contextWindowCap } : {}),
      ...(linked?.harnesses ? { harnesses: linked.harnesses } : {}),
      ...(linkedLocal !== undefined ? { local: linkedLocal } : {}),
    }));
  });
}

function statusEntriesEqual(
  prev: OutpostModelProxyStatusEntry | undefined,
  next: OutpostModelProxyStatusEntry,
): boolean {
  if (!prev) return false;
  return (
    prev.id === next.id
    && prev.name === next.name
    && prev.authorizedPeerId === next.authorizedPeerId
    && prev.authorizedPeerLabel === next.authorizedPeerLabel
    && prev.authorizedPeerRole === next.authorizedPeerRole
    && prev.authorizedPeerConnected === next.authorizedPeerConnected
    && prev.upstreamOrigin === next.upstreamOrigin
    && prev.listenHost === next.listenHost
    && prev.listenPort === next.listenPort
    && prev.boundPort === next.boundPort
    && prev.state === next.state
    && prev.code === next.code
    && prev.actionableMessage === next.actionableMessage
    && prev.lastError === next.lastError
  );
}

function statusesChanged(
  prevOrderedIds: readonly string[],
  prevStatus: ReadonlyMap<string, OutpostModelProxyStatusEntry>,
  nextOrderedIds: readonly string[],
  nextStatus: ReadonlyMap<string, OutpostModelProxyStatusEntry>,
): boolean {
  if (prevOrderedIds.length !== nextOrderedIds.length) return true;
  for (let i = 0; i < nextOrderedIds.length; i += 1) {
    const id = nextOrderedIds[i]!;
    if (prevOrderedIds[i] !== id) return true;
    const nextEntry = nextStatus.get(id);
    if (!nextEntry || !statusEntriesEqual(prevStatus.get(id), nextEntry)) {
      return true;
    }
  }
  return false;
}

type PendingStopTask = {
  kind: "stop";
  generation: number;
  resolveStop: Array<() => void>;
  supersededReconciles: Array<(snapshot: OutpostModelProxyRuntimeSnapshot) => void>;
};

type PendingReconcileTask = {
  kind: "reconcile";
  generation: number;
  promise: Promise<OutpostModelProxyRuntimeSnapshot>;
  resolve: (snapshot: OutpostModelProxyRuntimeSnapshot) => void;
  reject: (error: unknown) => void;
};

type PendingManagerTask = PendingStopTask | PendingReconcileTask;

function formatBindError(host: string, port: number, error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const detail = code || (error instanceof Error ? error.message : String(error));
  if (code === "EADDRINUSE") {
    return `Port ${host}:${port} is already in use (EADDRINUSE). Stop any leftover manual proxy (such as model-key-proxy.mjs) or choose another port, then retry.`;
  }
  if (code === "EACCES") {
    return `Permission denied binding ${host}:${port} (EACCES). Choose an unprivileged port above 1024.`;
  }
  if (code === "EADDRNOTAVAIL") {
    return `Listen address ${host} is not available on this host (EADDRNOTAVAIL). Use 127.0.0.1 or an active interface IP.`;
  }
  return `Could not bind ${host}:${port} (${detail}). Check the listen address and port, then retry.`;
}

/**
 * Owns the in-process HTTP/WebSocket listeners serving contained Outpost model
 * proxies from host PwrAgent. Reads non-secret routing from profile config and
 * credentials (upstream API keys + placeholders) strictly from host Secure
 * Storage, enforcing per-Outpost Federation peer authorization on every request.
 */
export class OutpostModelProxyManager {
  private readonly listeners = new Map<string, OutpostModelProxyListenerHandle>();
  private readonly listenerRouteDigests = new Map<string, string>();
  private readonly metricsByProxyId = new Map<string, ProxyMetrics>();
  private readonly listenerRejectionsByEndpoint = new Map<string, OutpostModelProxyListenerRejection>();
  private statusByProxyId = new Map<string, OutpostModelProxyStatusEntry>();
  private orderedIds: string[] = [];
  private readonly pendingTasks: PendingManagerTask[] = [];
  private pumpRunning = false;
  private listeningByPeer?: ReadonlyMap<string, ProxyDeclaration[]>;
  private readonly selectedPeers = new WeakMap<readonly string[], ReadonlySet<string>>();
  private generation = 0;
  private stopped = false;

  constructor(private readonly deps: OutpostModelProxyManagerDeps) {}

  /**
   * Returns all configured and currently bound TCP ports owned by Outpost
   * model proxies so Federation port-forwarding can refuse forwarding to them.
   */
  activeAndConfiguredPorts(): number[] {
    const ports = new Set<number>();
    for (const config of [...this.deps.readConfigs(), ...(this.deps.readRawConfigs?.() ?? [])]) {
      const port = config.listenPort ?? DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT;
      if (port > 0) ports.add(port);
    }
    for (const listener of this.listeners.values()) {
      if (listener.boundPort !== undefined && listener.boundPort > 0) {
        ports.add(listener.boundPort);
      }
    }
    return [...ports];
  }

  snapshot(): OutpostModelProxyRuntimeSnapshot {
    const proxies: OutpostModelProxyStatusEntry[] = [];
    for (const id of this.orderedIds) {
      const entry = this.statusByProxyId.get(id);
      if (!entry) continue;
      const metrics = this.metricsByProxyId.get(id);
      proxies.push({
        ...entry,
        ...(entry.state === "listening" ? this.deps.provisioning?.(entry.authorizedPeerId, entry.id) : {}),
        requestCount: metrics?.requestCount ?? 0,
        rejectedCount: metrics?.rejectedCount ?? 0,
        ...(metrics?.lastStartedAt !== undefined ? { lastStartedAt: metrics.lastStartedAt } : {}),
        ...(metrics?.lastRequestAt !== undefined ? { lastRequestAt: metrics.lastRequestAt } : {}),
        ...(metrics?.lastRejectionReason ? { lastRejectionReason: metrics.lastRejectionReason } : {}),
        ...(metrics?.lastRejectionAt !== undefined ? { lastRejectionAt: metrics.lastRejectionAt } : {}),
      });
    }
    const listenerRejections = [...this.listenerRejectionsByEndpoint.values()]
      .filter((entry) => entry.rejectedCount > 0);
    return {
      proxies,
      ...(listenerRejections.length > 0 ? { listenerRejections } : {}),
    };
  }

  private includesPeer(ids: readonly string[], peerId: string): boolean {
    // DesktopConfigStore freezes each snapshot. Never cache a mutable roster.
    if (!Object.isFrozen(ids)) return ids.includes(peerId);
    let selected = this.selectedPeers.get(ids);
    if (!selected) {
      selected = new Set(ids);
      this.selectedPeers.set(ids, selected);
    }
    return selected.has(peerId);
  }

  // A transport change alone does not change the listening routes. Replay
  // only this peer's declarations, falling back to a full reconcile for a
  // new enrollment, a degraded grant or a concurrent settings change.
  refreshPeerConnection(peerId: string, connected: boolean, proxies: readonly OutpostModelProxyConfig[]): ProxyDeclaration[] | undefined {
    if (this.pumpRunning || !this.listeningByPeer || !this.deps.readFederationGate().allowed) return undefined;
    const rows = this.listeningByPeer.get(peerId) ?? [];
    const expected = new Set(proxies.filter((proxy) => proxy.enabled !== false
      && (proxy.allOutposts || proxy.authorizedPeerId === peerId
        || (proxy.additionalPeerIds && this.includesPeer(proxy.additionalPeerIds, peerId))))
      .map((proxy) => proxy.id));
    if (expected.size !== rows.length || rows.some((row) => !expected.has(row.id))) return undefined;
    const peer = this.deps.authorizePeer(peerId);
    if (!peer.authorized) return undefined;
    for (const row of rows) {
      const entry = this.statusByProxyId.get(outpostProxyGrantId(row.id, peerId));
      if (entry) {
        entry.authorizedPeerConnected = connected;
        entry.authorizedPeerLabel = peer.label;
        entry.authorizedPeerRole = peer.role;
      }
    }
    return rows;
  }

  // A single pass may contain many providers for the same peer. Never share
  // this cache across passes or with the live request authorization callback.
  private peerChecksForPass() {
    const peers = new Map<string, OutpostModelProxyPeerCheck>();
    return (id: string) => {
      let peer = peers.get(id);
      if (!peer) {
        peer = this.deps.authorizePeer(id);
        peers.set(id, peer);
      }
      return peer;
    };
  }

  reconcile(): Promise<OutpostModelProxyRuntimeSnapshot> {
    this.listeningByPeer = undefined;
    // Cut revoked streams synchronously, even when the pump is waiting for
    // Secure Storage or another endpoint to bind.
    if (this.listeners.size) {
      const checkPeer = this.peerChecksForPass();
      const allowed = new Map(this.deps.readConfigs().filter((config) => config.enabled !== false)
        .map((config) => [config.id, config]));
      const open = this.deps.readFederationGate().allowed;
      for (const listener of this.listeners.values()) {
        listener.retainRoutes?.((route) => {
          const config = allowed.get(route.id);
          return open && config?.authorizedPeerId === route.authorizedPeerId
            && config.upstreamUrl === route.upstreamUrl && checkPeer(route.authorizedPeerId).authorized;
        });
      }
    }
    const last = this.pendingTasks[this.pendingTasks.length - 1];
    if (last?.kind === "reconcile") {
      return last.promise;
    }
    if (this.stopped) {
      this.stopped = false;
      this.generation += 1;
    }
    let resolve!: (snapshot: OutpostModelProxyRuntimeSnapshot) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<OutpostModelProxyRuntimeSnapshot>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.pendingTasks.push({
      kind: "reconcile",
      generation: this.generation,
      promise,
      resolve,
      reject,
    });
    this.ensurePumpRunning();
    return promise;
  }

  stop(): Promise<void> {
    this.listeningByPeer = undefined;
    this.stopped = true;
    this.generation += 1;
    const superseded: Array<(snapshot: OutpostModelProxyRuntimeSnapshot) => void> = [];
    const last = this.pendingTasks[this.pendingTasks.length - 1];
    if (last?.kind === "reconcile") {
      this.pendingTasks.pop();
      superseded.push(last.resolve);
    }
    const existingStop = this.pendingTasks[this.pendingTasks.length - 1];
    if (existingStop?.kind === "stop") {
      existingStop.generation = this.generation;
      existingStop.supersededReconciles.push(...superseded);
      return new Promise<void>((resolve) => {
        existingStop.resolveStop.push(resolve);
      });
    }
    return new Promise<void>((resolve) => {
      this.pendingTasks.push({
        kind: "stop",
        generation: this.generation,
        resolveStop: [resolve],
        supersededReconciles: superseded,
      });
      this.ensurePumpRunning();
    });
  }

  private ensurePumpRunning(): void {
    if (this.pumpRunning) return;
    this.pumpRunning = true;
    void this.runPump();
  }

  private async runPump(): Promise<void> {
    try {
      while (this.pendingTasks.length > 0) {
        const task = this.pendingTasks.shift()!;
        if (task.kind === "stop") {
          await this.stopAllListeners();
          const stoppedSnapshot = this.snapshot();
          for (const resolveReconcile of task.supersededReconciles) {
            resolveReconcile(stoppedSnapshot);
          }
          for (const resolveStop of task.resolveStop) {
            resolveStop();
          }
          continue;
        }
        try {
          const snapshot = await this.reconcileNow(task.generation);
          const next = this.pendingTasks[0];
          if (next?.kind === "reconcile") void next.promise.then(task.resolve, task.reject);
          else task.resolve(snapshot);
        } catch (error) {
          task.reject(error);
        }
      }
    } finally {
      this.pumpRunning = false;
      if (this.pendingTasks.length > 0) {
        this.ensurePumpRunning();
      }
    }
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private log: OutpostProxyLogFn = (event, fields) => {
    this.deps.log?.(event, fields);
  };

  private metricsFor(proxyId: string): ProxyMetrics {
    let metrics = this.metricsByProxyId.get(proxyId);
    if (!metrics) {
      metrics = { requestCount: 0, rejectedCount: 0 };
      this.metricsByProxyId.set(proxyId, metrics);
    }
    return metrics;
  }

  private async stopAllListeners(): Promise<void> {
    const active = [...this.listeners.entries()];
    this.listeners.clear();
    this.listenerRouteDigests.clear();
    this.listenerRejectionsByEndpoint.clear();
    await Promise.all(active.map(([, listener]) => listener.stop().catch(() => undefined)));
    for (const [id, entry] of this.statusByProxyId) {
      if (entry.state === "listening") {
        this.statusByProxyId.set(id, {
          ...entry,
          boundPort: undefined,
          state: "stopped",
          code: "federation_disabled",
          actionableMessage: "Host PwrAgent stopped the Outpost model proxy listener.",
        });
      }
    }
  }

  private async reconcileNow(runGeneration: number): Promise<OutpostModelProxyRuntimeSnapshot> {
    if (runGeneration !== this.generation || this.stopped) {
      return this.snapshot();
    }

    const checkPeer = this.peerChecksForPass();
    const previousOrderedIds = this.orderedIds;
    const previousStatus = this.statusByProxyId;
    const configs = this.deps.readConfigs();
    const expandedProxyIds = new Set(configs.map((config) => config.id.split(":")[0]!));
    const unexpandedAllOutposts = (this.deps.readRawConfigs?.() ?? []).filter((config) =>
      config.allOutposts === true && !expandedProxyIds.has(config.id));
    const validIds = new Set([
      ...configs.map((config) => config.id),
      ...unexpandedAllOutposts.map((config) => config.id),
    ]);
    for (const id of [...this.metricsByProxyId.keys()]) {
      if (!validIds.has(id)) this.metricsByProxyId.delete(id);
    }

    const gate = this.deps.readFederationGate();
    const federationMode = this.deps.readFederationMode?.();
    const nextStatus = new Map<string, OutpostModelProxyStatusEntry>();
    const nextOrderedIds = [
      ...configs.map((config) => config.id),
      ...unexpandedAllOutposts.map((config) => config.id),
    ];

    const makeStatus = (
      config: OutpostModelProxyConfig,
      listenHost: string,
      listenPort: number,
      peer: OutpostModelProxyPeerCheck | undefined,
      fields: {
        state: "listening" | "degraded" | "stopped";
        code: OutpostModelProxyStatusCode;
        actionableMessage: string;
        boundPort?: number;
        lastError?: string;
      },
    ): OutpostModelProxyStatusEntry => {
      const metrics = this.metricsFor(config.id);
      return {
        id: config.id.split(":")[0]!,
        name: config.name,
        authorizedPeerId: config.authorizedPeerId,
        ...(peer?.label ? { authorizedPeerLabel: peer.label } : {}),
        ...(peer?.role ? { authorizedPeerRole: peer.role } : {}),
        ...(peer?.connected !== undefined ? { authorizedPeerConnected: peer.connected } : {}),
        upstreamOrigin: originOf(config.upstreamUrl),
        listenHost,
        listenPort,
        ...(fields.boundPort !== undefined ? { boundPort: fields.boundPort } : {}),
        state: fields.state,
        code: fields.code,
        actionableMessage: fields.actionableMessage,
        requestCount: metrics.requestCount,
        rejectedCount: metrics.rejectedCount,
        ...(metrics.lastStartedAt !== undefined ? { lastStartedAt: metrics.lastStartedAt } : {}),
        ...(metrics.lastRequestAt !== undefined ? { lastRequestAt: metrics.lastRequestAt } : {}),
        ...(metrics.lastRejectionReason ? { lastRejectionReason: metrics.lastRejectionReason } : {}),
        ...(metrics.lastRejectionAt !== undefined ? { lastRejectionAt: metrics.lastRejectionAt } : {}),
        ...(fields.lastError ? { lastError: fields.lastError } : {}),
      };
    };

    if (!gate.allowed) {
      const hadRejections = this.listenerRejectionsByEndpoint.size > 0;
      await this.stopAllListeners();
      if (runGeneration !== this.generation) {
        return this.snapshot();
      }
      for (const config of [...configs, ...unexpandedAllOutposts]) {
        let listenHost = config.listenHost || DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST;
        try {
          listenHost = validateOutpostModelProxyListenHost(config.listenHost);
        } catch {
          // Keep raw string for display while stopped/degraded.
        }
        const listenPort = config.listenPort ?? DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT;
        const peer = checkPeer(config.authorizedPeerId);
        if (config.enabled === false) {
          nextStatus.set(config.id, makeStatus(config, listenHost, listenPort, peer, {
            state: "stopped",
            code: "disabled",
            actionableMessage: "Proxy is disabled in settings.",
          }));
          continue;
        }
        nextStatus.set(config.id, makeStatus(config, listenHost, listenPort, peer, {
          state: gate.reason === "standby" ? "stopped" : "degraded",
          code: gate.reason,
          actionableMessage: gate.detail,
        }));
      }
      const changed = statusesChanged(previousOrderedIds, previousStatus, nextOrderedIds, nextStatus);
      this.orderedIds = nextOrderedIds;
      this.statusByProxyId = nextStatus;
      const snapshot = this.snapshot();
      if (changed || hadRejections) {
        this.deps.onStatusChanged?.(snapshot);
      }
      return snapshot;
    }

    type PendingRoute = {
      config: ProxyGrant;
      listenHost: string;
      listenPort: number;
      peer: OutpostModelProxyPeerCheck;
      route: ActiveOutpostProxyRoute;
    };
    const pendingByEndpoint = new Map<string, PendingRoute[]>();
    const keys = new Map<string, OutpostModelProxyApiKeyLookup>();
    let batchPlaceholders: { placeholders: Record<string, string>; error?: string } | undefined;

    const readBatch = this.deps.readPlaceholders?.bind(this.deps);
    const preparePlaceholders = readBatch && (() => readBatch().catch(() => ({
      placeholders: {}, error: "Could not prepare proxy placeholders in Secure Storage.",
    })));
    // When a grant disappears, retire its token even if every remaining
    // route is disabled or unauthorized and skips the lazy read below.
    if (preparePlaceholders && previousOrderedIds.some((id) => !validIds.has(id))) {
      batchPlaceholders = await preparePlaceholders();
      if (runGeneration !== this.generation) return this.snapshot();
    }

    for (const config of configs) {
      const listenPort = config.listenPort ?? DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT;
      const peer = checkPeer(config.authorizedPeerId);
      let listenHost: string;
      try {
        listenHost = validateOutpostModelProxyListenHost(config.listenHost);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const rawHost = config.listenHost || DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST;
        nextStatus.set(config.id, makeStatus(config, rawHost, listenPort, peer, {
          state: config.enabled === false ? "stopped" : "degraded",
          code: config.enabled === false ? "disabled" : "bind_failed",
          actionableMessage: config.enabled === false ? "Proxy is disabled in settings." : message,
          ...(config.enabled === false ? {} : { lastError: message }),
        }));
        continue;
      }

      if (config.enabled === false) {
        nextStatus.set(config.id, makeStatus(config, listenHost, listenPort, peer, {
          state: "stopped",
          code: "disabled",
          actionableMessage: "Proxy is disabled in settings.",
        }));
        continue;
      }

      if (!peer.authorized) {
        const code = peer.code === "peer_revoked" ? "peer_revoked" : "peer_not_enrolled";
        const peerLabel = peer.label || config.authorizedPeerId;
        const actionableMessage = code === "peer_revoked"
          ? `Authorized Outpost peer "${peerLabel}" is revoked in Federation. Requests are refused until you select an active enrolled Outpost.`
          : `Authorized Outpost peer "${peerLabel}" is not enrolled in Federation. Enroll the Outpost or update the authorized peer.`;
        nextStatus.set(config.id, makeStatus(config, listenHost, listenPort, peer, {
          state: "degraded",
          code,
          actionableMessage,
        }));
        continue;
      }

      let placeholderResult: { value?: string; error?: string };
      if (preparePlaceholders) {
        if (!batchPlaceholders) {
          batchPlaceholders = await preparePlaceholders();
          if (runGeneration !== this.generation) {
            return this.snapshot();
          }
        }
        placeholderResult = batchPlaceholders.error
          ? { error: batchPlaceholders.error }
          : { value: batchPlaceholders.placeholders[config.id] };
      } else {
        placeholderResult = await this.deps.readPlaceholder(config.id);
        if (runGeneration !== this.generation) {
          return this.snapshot();
        }
      }
      if (placeholderResult.error) {
        nextStatus.set(config.id, makeStatus(config, listenHost, listenPort, peer, {
          state: "degraded",
          code: "placeholder_unreadable",
          actionableMessage: `Could not read placeholder token from Secure Storage: ${placeholderResult.error}`,
          lastError: placeholderResult.error,
        }));
        continue;
      }
      if (!placeholderResult.value) {
        nextStatus.set(config.id, makeStatus(config, listenHost, listenPort, peer, {
          state: "degraded",
          code: "missing_placeholder",
          actionableMessage: "No placeholder token is stored in Secure Storage. Generate a placeholder or import the Outpost's existing one.",
        }));
        continue;
      }

      const proxyId = config.id.split(":")[0]!;
      const apiKeyResult = keys.get(proxyId) ?? await this.deps.resolveApiKey(config).catch(() => ({
        status: "unreadable" as const, reason: "Could not access the upstream key in Secure Storage.",
      }));
      keys.set(proxyId, apiKeyResult);
      if (runGeneration !== this.generation) {
        return this.snapshot();
      }
      if (apiKeyResult.status !== "ok") {
        const code: OutpostModelProxyStatusCode =
          apiKeyResult.status === "missing"
            ? "missing_api_key"
            : apiKeyResult.status === "ineligible"
              ? "api_key_ineligible"
              : "api_key_unreadable";
        nextStatus.set(config.id, makeStatus(config, listenHost, listenPort, peer, {
          state: "degraded",
          code,
          actionableMessage: apiKeyResult.reason,
          lastError: apiKeyResult.reason,
        }));
        continue;
      }

      if (placeholderResult.value === apiKeyResult.value) {
        nextStatus.set(config.id, makeStatus(config, listenHost, listenPort, peer, {
          state: "degraded",
          code: "api_key_ineligible",
          actionableMessage: "Generate a distinct placeholder for this Outpost.",
        }));
        continue;
      }
      let route: ActiveOutpostProxyRoute;
      try {
        route = createActiveOutpostProxyRoute({
          id: config.id,
          authorizedPeerId: config.authorizedPeerId,
          upstreamUrl: config.upstreamUrl,
          apiKey: apiKeyResult.value,
          placeholder: placeholderResult.value,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        nextStatus.set(config.id, makeStatus(config, listenHost, listenPort, peer, {
          state: "degraded",
          code: "bind_failed",
          actionableMessage: `Invalid proxy upstream configuration: ${message}`,
          lastError: message,
        }));
        continue;
      }

      const key = endpointKey(listenHost, listenPort);
      const list = pendingByEndpoint.get(key) ?? [];
      list.push({ config, listenHost, listenPort, peer, route });
      pendingByEndpoint.set(key, list);
    }

    for (const config of unexpandedAllOutposts) {
      const listenPort = config.listenPort ?? DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT;
      let listenHost: string;
      try {
        listenHost = validateOutpostModelProxyListenHost(config.listenHost);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const rawHost = config.listenHost || DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST;
        nextStatus.set(config.id, makeStatus(config, rawHost, listenPort, undefined, {
          state: config.enabled === false ? "stopped" : "degraded",
          code: config.enabled === false ? "disabled" : "bind_failed",
          actionableMessage: config.enabled === false ? "Proxy is disabled in settings." : message,
          ...(config.enabled === false ? {} : { lastError: message }),
        }));
        continue;
      }
      if (config.enabled === false) {
        nextStatus.set(config.id, makeStatus(config, listenHost, listenPort, undefined, {
          state: "stopped",
          code: "disabled",
          actionableMessage: "Proxy is disabled in settings.",
        }));
        continue;
      }
      const actionableMessage = federationMode === "client"
        ? `Federation is in Client mode, so no Outposts are directly enrolled here and port ${listenPort} is not listening. Switch to Dual mode and enroll local Outposts here, or share this provider from your gateway.`
        : `No Outposts are directly enrolled on this host yet, so port ${listenPort} is not listening. Enroll an Outpost in Federation to start serving automatically.`;
      nextStatus.set(config.id, makeStatus(config, listenHost, listenPort, undefined, {
        state: "degraded",
        code: "no_enrolled_outposts",
        actionableMessage,
      }));
    }

    // Fail closed if two proxies on the same listener share a placeholder token.
    const runnableByEndpoint = new Map<string, PendingRoute[]>();
    for (const [key, entries] of pendingByEndpoint) {
      const duplicateIds = new Set<string>();
      // Keep one representative per distinct token, even if every grant
      // repeats it. Only compare bytes within a matching digest bucket.
      const owners = new Map<string, ActiveOutpostProxyRoute[]>();
      for (const { route } of entries) {
        const token = route.placeholderBuffer;
        const digest = crypto.hash("sha256", token, "hex");
        const bucket = owners.get(digest);
        if (!bucket) {
          owners.set(digest, [route]);
          continue;
        }
        const owner = bucket.find((candidate) => candidate.placeholderBuffer.length === token.length
          && crypto.timingSafeEqual(candidate.placeholderBuffer, token));
        if (owner) {
          duplicateIds.add(owner.id);
          duplicateIds.add(route.id);
        } else {
          bucket.push(route);
        }
      }
      const runnable: PendingRoute[] = [];
      for (const entry of entries) {
        if (duplicateIds.has(entry.config.id)) {
          nextStatus.set(entry.config.id, makeStatus(entry.config, entry.listenHost, entry.listenPort, entry.peer, {
            state: "degraded",
            code: "duplicate_placeholder",
            actionableMessage: `Another proxy on ${entry.listenHost}:${entry.listenPort} uses the same placeholder token. Rotate one placeholder so each Outpost has a distinct token.`,
          }));
        } else {
          runnable.push(entry);
        }
      }
      if (runnable.length > 0) {
        runnableByEndpoint.set(key, runnable);
      }
    }

    if (this.pendingTasks.length) return this.snapshot();
    let rejectionsChanged = false;
    // Stop listeners that no longer have any runnable routes.
    for (const [key, listener] of [...this.listeners.entries()]) {
      if (!runnableByEndpoint.has(key)) {
        this.listeners.delete(key);
        this.listenerRouteDigests.delete(key);
        if (this.listenerRejectionsByEndpoint.delete(key)) {
          rejectionsChanged = true;
        }
        await listener.stop().catch(() => undefined);
        if (runGeneration !== this.generation) {
          return this.snapshot();
        }
      }
    }

    const digestRoutes = (routes: readonly ActiveOutpostProxyRoute[]): string =>
      crypto
        .createHash("sha256")
        .update(
          routes
            .map((route) => `${route.id}\0${route.authorizedPeerId}\0${route.placeholder}`)
            .sort()
            .join("\n"),
        )
        .digest("hex");

    // Start or update listeners for each endpoint with runnable routes.
    for (const [key, entries] of runnableByEndpoint) {
      if (runGeneration !== this.generation) {
        return this.snapshot();
      }
      if (this.pendingTasks.length) return this.snapshot();
      const { listenHost, listenPort } = entries[0]!;
      const routes = entries.map((entry) => entry.route);
      const nextRouteDigest = digestRoutes(routes);
      let listener = this.listeners.get(key);
      if (listener && listener.boundPort !== undefined) {
        const previousDigest = this.listenerRouteDigests.get(key);
        listener.updateRoutes(routes);
        this.listenerRouteDigests.set(key, nextRouteDigest);
        if (previousDigest !== nextRouteDigest) {
          if (this.listenerRejectionsByEndpoint.delete(key)) {
            rejectionsChanged = true;
          }
        }
        for (const entry of entries) {
          const metrics = this.metricsFor(entry.config.id);
          metrics.lastStartedAt ??= this.now();
          const peerLabel = entry.peer.label || entry.config.authorizedPeerId;
          nextStatus.set(entry.config.id, makeStatus(entry.config, listenHost, listenPort, entry.peer, {
            state: "listening",
            code: "listening",
            boundPort: listener.boundPort,
            actionableMessage: `Listening on ${listenHost}:${listener.boundPort} for ${peerLabel}.`,
          }));
        }
        continue;
      }

      if (listener) {
        this.listeners.delete(key);
        await listener.stop().catch(() => undefined);
        if (runGeneration !== this.generation) {
          return this.snapshot();
        }
      }

      const listenerOptions = {
        authorizePeer: (peerId: string) => {
          const check = this.deps.authorizePeer(peerId);
          return { authorized: check.authorized, ...(check.code ? { code: check.code } : {}) };
        },
        log: this.log,
        activity: {
          onRequestForwarded: (proxyId: string) => {
            const metrics = this.metricsFor(proxyId);
            metrics.requestCount += 1;
            metrics.lastRequestAt = this.now();
            if (this.listenerRejectionsByEndpoint.delete(key)) {
              this.deps.onStatusChanged?.(this.snapshot());
            }
          },
          onRequestRejected: (proxyId: string | undefined, reason: string) => {
            if (!proxyId) {
              const existing = this.listenerRejectionsByEndpoint.get(key);
              const nextCount = (existing?.rejectedCount ?? 0) + 1;
              this.listenerRejectionsByEndpoint.set(key, {
                listenHost,
                listenPort: listener?.boundPort ?? listenPort,
                rejectedCount: nextCount,
                lastReason: reason,
                lastRejectedAt: this.now(),
              });
              // Notify immediately on the first unmatched rejection (and periodically
              // thereafter) so Settings surfaces the placeholder-mismatch alert live.
              if (nextCount === 1 || nextCount % 5 === 0) {
                this.deps.onStatusChanged?.(this.snapshot());
              }
              return;
            }
            const metrics = this.metricsFor(proxyId);
            metrics.rejectedCount += 1;
            metrics.lastRejectionReason = reason;
            metrics.lastRejectionAt = this.now();
          },
        },
      };
      listener = this.deps.createListener
        ? this.deps.createListener(listenHost, listenPort, routes, listenerOptions)
        : new OutpostModelProxyListener(listenHost, listenPort, routes, listenerOptions);

      try {
        const { boundPort } = await listener.start();
        if (runGeneration !== this.generation || this.pendingTasks.length) {
          await listener.stop().catch(() => undefined);
          return this.snapshot();
        }
        this.listeners.set(key, listener);
        this.listenerRouteDigests.set(key, nextRouteDigest);
        const startedAt = this.now();
        for (const entry of entries) {
          const metrics = this.metricsFor(entry.config.id);
          metrics.lastStartedAt = startedAt;
          const peerLabel = entry.peer.label || entry.config.authorizedPeerId;
          nextStatus.set(entry.config.id, makeStatus(entry.config, listenHost, listenPort, entry.peer, {
            state: "listening",
            code: "listening",
            boundPort,
            actionableMessage: `Listening on ${listenHost}:${boundPort} for ${peerLabel}.`,
          }));
        }
      } catch (error) {
        await listener.stop().catch(() => undefined);
        if (runGeneration !== this.generation) {
          return this.snapshot();
        }
        const message = formatBindError(listenHost, listenPort, error);
        this.log("bind_failed", {
          listenHost,
          listenPort,
          error: (error as NodeJS.ErrnoException | undefined)?.code
            || (error instanceof Error ? error.message : String(error)),
        });
        for (const entry of entries) {
          nextStatus.set(entry.config.id, makeStatus(entry.config, listenHost, listenPort, entry.peer, {
            state: "degraded",
            code: "bind_failed",
            actionableMessage: message,
            lastError: message,
          }));
        }
      }
    }

    if (runGeneration !== this.generation) {
      return this.snapshot();
    }
    const changed = statusesChanged(previousOrderedIds, previousStatus, nextOrderedIds, nextStatus);
    this.orderedIds = nextOrderedIds;
    this.statusByProxyId = nextStatus;
    if (this.deps.sync && this.pendingTasks.length === 0) {
      const byPeer = new Map<string, ProxyDeclaration[]>();
      for (const entries of runnableByEndpoint.values()) {
        for (const { route, config } of entries) {
          const status = nextStatus.get(route.id);
          if (!status?.boundPort || status.state !== "listening") continue;
          const rows = byPeer.get(route.authorizedPeerId) ?? [];
          rows.push({
            id: status.id, name: status.name, port: status.boundPort, placeholder: route.placeholder,
            ...(config.models ? { models: config.models } : {}),
            ...(config.discoverModels !== undefined ? { discoverModels: config.discoverModels } : {}),
            ...(config.contextWindowCap !== undefined ? { contextWindowCap: config.contextWindowCap } : {}),
            ...(config.harnesses ? { harnesses: config.harnesses } : {}),
            ...(config.local !== undefined ? { local: config.local } : {}),
          });
          byPeer.set(route.authorizedPeerId, rows);
        }
      }
      this.listeningByPeer = byPeer;
      this.deps.sync(byPeer);
    }
    const snapshot = this.snapshot();
    if (changed || rejectionsChanged) {
      this.deps.onStatusChanged?.(snapshot);
    }
    return snapshot;
  }
}
