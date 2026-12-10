import { timingSafeEqual } from "node:crypto";
import type { FederationPeerRole } from "@pwragent/shared/contracts/federation";
import {
  DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST,
  DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT,
  type OutpostModelProxyConfig,
  type OutpostModelProxyRuntimeSnapshot,
  type OutpostModelProxyStatusCode,
  type OutpostModelProxyStatusEntry,
} from "@pwragent/shared/outpost-model-proxy";
import {
  createActiveOutpostProxyRoute,
  OutpostModelProxyListener,
  type ActiveOutpostProxyRoute,
  type OutpostProxyLogFn,
} from "./outpost-model-proxy-server";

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
  readConfigs: () => readonly OutpostModelProxyConfig[];
  readPlaceholder: (proxyId: string) => Promise<{ value?: string; error?: string }>;
  resolveApiKey: (proxy: OutpostModelProxyConfig) => Promise<OutpostModelProxyApiKeyLookup>;
  readFederationGate: () => OutpostModelProxyFederationGate;
  authorizePeer: (peerId: string) => OutpostModelProxyPeerCheck;
  log?: OutpostProxyLogFn;
  onStatusChanged?: (snapshot: OutpostModelProxyRuntimeSnapshot) => void;
  now?: () => number;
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

function samePlaceholder(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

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
  private readonly listeners = new Map<string, OutpostModelProxyListener>();
  private readonly metricsByProxyId = new Map<string, ProxyMetrics>();
  private statusByProxyId = new Map<string, OutpostModelProxyStatusEntry>();
  private orderedIds: string[] = [];
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly deps: OutpostModelProxyManagerDeps) {}

  snapshot(): OutpostModelProxyRuntimeSnapshot {
    const proxies: OutpostModelProxyStatusEntry[] = [];
    for (const id of this.orderedIds) {
      const entry = this.statusByProxyId.get(id);
      if (!entry) continue;
      const metrics = this.metricsByProxyId.get(id);
      proxies.push({
        ...entry,
        requestCount: metrics?.requestCount ?? 0,
        rejectedCount: metrics?.rejectedCount ?? 0,
        ...(metrics?.lastStartedAt !== undefined ? { lastStartedAt: metrics.lastStartedAt } : {}),
        ...(metrics?.lastRequestAt !== undefined ? { lastRequestAt: metrics.lastRequestAt } : {}),
        ...(metrics?.lastRejectionReason ? { lastRejectionReason: metrics.lastRejectionReason } : {}),
        ...(metrics?.lastRejectionAt !== undefined ? { lastRejectionAt: metrics.lastRejectionAt } : {}),
      });
    }
    return { proxies };
  }

  reconcile(): Promise<OutpostModelProxyRuntimeSnapshot> {
    this.stopped = false;
    const run = this.queue
      .catch(() => undefined)
      .then(() => this.reconcileNow());
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const run = this.queue
      .catch(() => undefined)
      .then(() => this.stopAllListeners());
    this.queue = run;
    await run;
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

  private async reconcileNow(): Promise<OutpostModelProxyRuntimeSnapshot> {
    if (this.stopped) {
      await this.stopAllListeners();
      return this.snapshot();
    }

    const hadState = this.orderedIds.length > 0 || this.listeners.size > 0;
    const configs = this.deps.readConfigs();
    const validIds = new Set(configs.map((config) => config.id));
    for (const id of [...this.metricsByProxyId.keys()]) {
      if (!validIds.has(id)) this.metricsByProxyId.delete(id);
    }

    const gate = this.deps.readFederationGate();
    const nextStatus = new Map<string, OutpostModelProxyStatusEntry>();
    const nextOrderedIds = configs.map((config) => config.id);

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
        id: config.id,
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
      await this.stopAllListeners();
      for (const config of configs) {
        const listenHost = config.listenHost || DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST;
        const listenPort = config.listenPort ?? DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT;
        const peer = this.deps.authorizePeer(config.authorizedPeerId);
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
      this.orderedIds = nextOrderedIds;
      this.statusByProxyId = nextStatus;
      const snapshot = this.snapshot();
      if (hadState || nextOrderedIds.length > 0) {
        this.deps.onStatusChanged?.(snapshot);
      }
      return snapshot;
    }

    type PendingRoute = {
      config: OutpostModelProxyConfig;
      listenHost: string;
      listenPort: number;
      peer: OutpostModelProxyPeerCheck;
      route: ActiveOutpostProxyRoute;
    };
    const pendingByEndpoint = new Map<string, PendingRoute[]>();

    for (const config of configs) {
      const listenHost = config.listenHost || DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST;
      const listenPort = config.listenPort ?? DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT;
      const peer = this.deps.authorizePeer(config.authorizedPeerId);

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

      const placeholderResult = await this.deps.readPlaceholder(config.id);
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

      const apiKeyResult = await this.deps.resolveApiKey(config);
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

    // Fail closed if two proxies on the same listener share a placeholder token.
    const runnableByEndpoint = new Map<string, PendingRoute[]>();
    for (const [key, entries] of pendingByEndpoint) {
      const duplicateIds = new Set<string>();
      for (let i = 0; i < entries.length; i += 1) {
        for (let j = i + 1; j < entries.length; j += 1) {
          if (samePlaceholder(entries[i]!.route.placeholderBuffer, entries[j]!.route.placeholderBuffer)) {
            duplicateIds.add(entries[i]!.config.id);
            duplicateIds.add(entries[j]!.config.id);
          }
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

    // Stop listeners that no longer have any runnable routes.
    for (const [key, listener] of [...this.listeners.entries()]) {
      if (!runnableByEndpoint.has(key)) {
        this.listeners.delete(key);
        await listener.stop().catch(() => undefined);
      }
    }

    // Start or update listeners for each endpoint with runnable routes.
    for (const [key, entries] of runnableByEndpoint) {
      const { listenHost, listenPort } = entries[0]!;
      const routes = entries.map((entry) => entry.route);
      let listener = this.listeners.get(key);
      if (listener && listener.boundPort !== undefined) {
        listener.updateRoutes(routes);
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
      }

      listener = new OutpostModelProxyListener(listenHost, listenPort, routes, {
        authorizePeer: (peerId) => {
          const check = this.deps.authorizePeer(peerId);
          return { authorized: check.authorized, ...(check.code ? { code: check.code } : {}) };
        },
        log: this.log,
        activity: {
          onRequestForwarded: (proxyId) => {
            const metrics = this.metricsFor(proxyId);
            metrics.requestCount += 1;
            metrics.lastRequestAt = this.now();
          },
          onRequestRejected: (proxyId, reason) => {
            if (!proxyId) return;
            const metrics = this.metricsFor(proxyId);
            metrics.rejectedCount += 1;
            metrics.lastRejectionReason = reason;
            metrics.lastRejectionAt = this.now();
          },
        },
      });

      try {
        const { boundPort } = await listener.start();
        if (this.stopped) {
          await listener.stop().catch(() => undefined);
          return this.snapshot();
        }
        this.listeners.set(key, listener);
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

    this.orderedIds = nextOrderedIds;
    this.statusByProxyId = nextStatus;
    const snapshot = this.snapshot();
    if (hadState || nextOrderedIds.length > 0) {
      this.deps.onStatusChanged?.(snapshot);
    }
    return snapshot;
  }
}
