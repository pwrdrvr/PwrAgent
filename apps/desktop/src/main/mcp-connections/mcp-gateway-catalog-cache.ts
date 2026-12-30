import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpGatewayTool } from "./mcp-gateway-catalog";

export class GatewayCatalogInvalidatedError extends Error {
  constructor() {
    super("The MCP connection changed during discovery. Search again.");
    this.name = "GatewayCatalogInvalidatedError";
  }
}

export function isGatewayCatalogInvalidatedError(error: unknown): error is GatewayCatalogInvalidatedError {
  return error instanceof GatewayCatalogInvalidatedError;
}

export type GatewayCatalogCacheKey = {
  generation: number;
  credentialGeneration?: number;
  sessionKey: string;
  consentEpoch: string | undefined;
  displayName: string;
  scriptIdentity: string;
  listChanged: boolean;
};

export type GatewayCatalogPayload = {
  tools: readonly McpGatewayTool[];
  names: readonly string[];
  expiresAt?: number;
  /** Credential actually used by any private page, including a 401 retry. */
  credentialGeneration?: number;
};

export type CachedGatewayToolList = GatewayCatalogPayload & {
  key: GatewayCatalogCacheKey;
  fetchedAt: number;
};

type PendingGatewayCatalogRead = {
  key: GatewayCatalogCacheKey;
  controller: AbortController;
  waiters: number;
  currentPage: number;
  evicted: boolean;
  promise: Promise<CachedGatewayToolList>;
};

function sameCacheKey(left: GatewayCatalogCacheKey, right: GatewayCatalogCacheKey): boolean {
  return left.generation === right.generation
    && left.sessionKey === right.sessionKey
    && left.consentEpoch === right.consentEpoch
    && left.displayName === right.displayName
    && left.scriptIdentity === right.scriptIdentity
    && left.listChanged === right.listChanged;
}

/**
 * Strictly in-memory, session-scoped (`WeakMap<Client, ...>`) catalog cache
 * and in-flight read coalescer for gateway `tools/list` sweeps.
 *
 * Every entry is bound to the live `Client`, grant `token`, connection
 * `generation`, session revision key, thread `consentEpoch`, display name,
 * and script identity. Never persisted to disk.
 */
export class McpGatewayCatalogCache {
  private readonly entries = new WeakMap<Client, Map<string, CachedGatewayToolList>>();
  private readonly pendingReads = new WeakMap<Client, Map<string, PendingGatewayCatalogRead>>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  private isFresh(entry: CachedGatewayToolList, key: GatewayCatalogCacheKey, ttlMs: number): boolean {
    if (!sameCacheKey(entry.key, key)) return false;
    if (entry.credentialGeneration !== undefined && entry.credentialGeneration !== key.credentialGeneration) return false;
    if (key.listChanged && entry.expiresAt === undefined) return true;
    const now = this.now();
    if (entry.expiresAt !== undefined && now >= entry.expiresAt) return false;
    const ageMs = now - entry.fetchedAt;
    return ageMs >= 0 && ageMs < ttlMs;
  }

  /**
   * Return a fresh cached catalog for `(client, token, key)`, join an
   * identical in-flight read, or start one upstream read shared by all
   * concurrent waiters for the same key.
   */
  async read(
    client: Client,
    token: string,
    key: GatewayCatalogCacheKey,
    options: {
      ttlMs: number;
      fetch: (signal: AbortSignal, setPage: (page: number) => void) => Promise<GatewayCatalogPayload>;
      canStore: (payload: GatewayCatalogPayload) => boolean;
      wait: (promise: Promise<CachedGatewayToolList>, getPage: () => number) => Promise<CachedGatewayToolList>;
    },
  ): Promise<{ entry: CachedGatewayToolList; cached: boolean }> {
    const clientEntries = this.entries.get(client);
    const cached = clientEntries?.get(token);
    if (cached && this.isFresh(cached, key, options.ttlMs)) {
      return { entry: cached, cached: true };
    }
    if (cached) {
      clientEntries?.delete(token);
      if (clientEntries && clientEntries.size === 0) {
        this.entries.delete(client);
      }
    }

    let clientReads = this.pendingReads.get(client);
    if (!clientReads) {
      clientReads = new Map();
      this.pendingReads.set(client, clientReads);
    }
    let pending = clientReads.get(token);
    // A completed public catalog can survive a refresh. An in-flight read
    // has no known scope yet, so only share it within one authorization.
    if (!pending || pending.evicted || !sameCacheKey(pending.key, key)
      || pending.key.credentialGeneration !== key.credentialGeneration) {
      if (pending && !pending.evicted) {
        pending.evicted = true;
        pending.controller.abort(new GatewayCatalogInvalidatedError());
      }
      const controller = new AbortController();
      const created: PendingGatewayCatalogRead = {
        key,
        controller,
        waiters: 0,
        currentPage: 1,
        evicted: false,
        promise: undefined as unknown as Promise<CachedGatewayToolList>,
      };
      created.promise = options.fetch(controller.signal, (page) => {
        created.currentPage = page;
      }).then((payload) => {
        const stored: CachedGatewayToolList = {
          ...payload,
          key,
          fetchedAt: this.now(),
        };
        if (
          !created.evicted
          && !controller.signal.aborted
          && this.pendingReads.get(client)?.get(token) === created
          && options.canStore(payload)
        ) {
          let map = this.entries.get(client);
          if (!map) {
            map = new Map();
            this.entries.set(client, map);
          }
          map.set(token, stored);
        }
        return stored;
      }).finally(() => {
        const active = this.pendingReads.get(client);
        if (active?.get(token) === created) {
          active.delete(token);
          if (active.size === 0) {
            this.pendingReads.delete(client);
          }
        }
      });
      // Waiters may detach early on cancel/deadline; prevent unhandled rejections.
      void created.promise.catch(() => undefined);
      clientReads.set(token, created);
      pending = created;
    }

    pending.waiters += 1;
    try {
      const entry = await options.wait(pending.promise, () => pending.currentPage);
      return { entry, cached: false };
    } finally {
      pending.waiters -= 1;
      if (pending.waiters === 0) {
        const active = this.pendingReads.get(client);
        if (active?.get(token) === pending) {
          active.delete(token);
          if (active.size === 0) {
            this.pendingReads.delete(client);
          }
        }
        pending.evicted = true;
        if (!pending.controller.signal.aborted) {
          pending.controller.abort(new DOMException("All MCP catalog discovery waiters left.", "AbortError"));
        }
      }
    }
  }

  /** Evict all cached catalogs and abort/fence in-flight reads for a `Client`. */
  evictClient(client: Client): void {
    this.entries.delete(client);
    const reads = this.pendingReads.get(client);
    if (reads) {
      this.pendingReads.delete(client);
      for (const read of reads.values()) {
        read.evicted = true;
        if (!read.controller.signal.aborted) {
          read.controller.abort(new GatewayCatalogInvalidatedError());
        }
      }
    }
  }

  /** Evict cached catalog and abort/fence in-flight read for one `(client, token)`. */
  evictToken(client: Client, token: string): void {
    const clientEntries = this.entries.get(client);
    if (clientEntries) {
      clientEntries.delete(token);
      if (clientEntries.size === 0) {
        this.entries.delete(client);
      }
    }
    const reads = this.pendingReads.get(client);
    const read = reads?.get(token);
    if (read) {
      reads?.delete(token);
      if (reads && reads.size === 0) {
        this.pendingReads.delete(client);
      }
      read.evicted = true;
      if (!read.controller.signal.aborted) {
        read.controller.abort(new GatewayCatalogInvalidatedError());
      }
    }
  }
}
