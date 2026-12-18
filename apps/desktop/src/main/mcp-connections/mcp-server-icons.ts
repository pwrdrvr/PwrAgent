import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { parseTrustedOAuthUrl } from "./mcp-oauth-client-policy";
import {
  createLocalMcpAppIconResolver,
  isLoopbackHostname,
  type LocalMcpAppIconResolver,
} from "./mcp-local-app-icons";

const MAX_ICON_BYTES = 24 * 1024;
const MAX_INLINE_DATA_URL_CHARS = Math.ceil((MAX_ICON_BYTES * 4) / 3) + 128;
const MAX_REDIRECTS = 2;
const LOOKUP_TIMEOUT_MS = 4_000;
const FOUND_TTL_MS = 6 * 60 * 60_000;
const MISSING_TTL_MS = 10 * 60_000;
const MAX_CACHE_ENTRIES = 256;

const ALLOWED_IMAGE_MIMES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/svg+xml",
]);

/** Common two-label public suffixes so `mcp.example.co.uk` falls back to `example.co.uk`, never `co.uk`. */
const MULTI_LABEL_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  "co.uk",
  "org.uk",
  "gov.uk",
  "ac.uk",
  "net.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.nz",
  "co.jp",
  "or.jp",
  "ne.jp",
  "com.br",
  "com.cn",
  "com.sg",
  "com.hk",
  "com.tw",
  "co.kr",
  "co.in",
  "com.mx",
  "co.za",
  "com.tr",
  "co.il",
]);

/**
 * Candidate favicon URLs for a remote MCP server: the server's own host first
 * (port included), then its registrable root domain on the default port (e.g.
 * `mcp.linear.app` -> `linear.app`).
 */
export function mcpFaviconCandidates(url: URL): string[] {
  const own = `${url.protocol}//${url.host}/favicon.ico`;
  const domain = registrableDomain(url.hostname);
  const fallback = domain ? `${url.protocol}//${domain}/favicon.ico` : undefined;
  return fallback && fallback !== own ? [own, fallback] : [own];
}

export function registrableDomain(hostname: string): string | undefined {
  const lower = hostname.toLowerCase().replace(/\.$/, "");
  if (!lower || lower === "localhost" || lower.endsWith(".localhost")) return undefined;
  if (lower.startsWith("[") || /^\d+(?:\.\d+){3}$/.test(lower)) return undefined;
  const labels = lower.split(".").filter(Boolean);
  if (labels.length < 2) return undefined;
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo)) {
    if (labels.length < 3) return undefined;
    return `${labels[labels.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

/** Validate an inline `data:image/...` URL advertised by an MCP server. */
export function sanitizeInlineIconDataUrl(src: string): string | undefined {
  const trimmed = src.trim();
  if (!trimmed || trimmed.length > MAX_INLINE_DATA_URL_CHARS) return undefined;
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  if (!match) return undefined;
  const mime = match[1]!.toLowerCase();
  if (!ALLOWED_IMAGE_MIMES.has(mime)) return undefined;
  const base64 = match[2]!.replace(/\s+/g, "");
  const decodedBytes = Math.floor((base64.length * 3) / 4);
  if (decodedBytes === 0 || decodedBytes > MAX_ICON_BYTES) return undefined;
  return `data:${mime};base64,${base64}`;
}

/**
 * Extract the first usable icon `src` from an MCP `initialize` `serverInfo`
 * payload (MCP 2025-11-25 `serverInfo.icons`).
 */
export function extractServerInfoIconSrc(serverInfo: unknown): string | undefined {
  if (!serverInfo || typeof serverInfo !== "object") return undefined;
  const icons = (serverInfo as { icons?: unknown }).icons;
  if (!Array.isArray(icons)) return undefined;
  for (const entry of icons) {
    if (!entry || typeof entry !== "object") continue;
    const src = (entry as { src?: unknown }).src;
    if (typeof src === "string" && src.trim().length > 0) {
      return src.trim();
    }
  }
  return undefined;
}

/** Stable cache key for a local stdio MCP server's resolved icon. */
export function stdioIconCacheKey(command: string, args: readonly string[] = []): string {
  return `stdio:${command}\0${args.join("\0")}`;
}

type CacheEntry = {
  at: number;
  icon?: string;
  advertisedSrc?: string;
};

/**
 * Server-side MCP server icon cache. Fetches server-advertised icons
 * (`serverInfo.icons`) or same-origin/registrable-domain `favicon.ico` images,
 * caps them to 24 KiB, follows only same-origin redirects, and returns `data:`
 * URLs so Electron renderers never fetch arbitrary hosts.
 */
export class McpServerIconCache {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<string | undefined>>();
  private readonly advertisedInFlight = new Map<string, Promise<string | undefined>>();
  private readonly candidateCache = new Map<string, CacheEntry>();
  private readonly candidateInFlight = new Map<string, Promise<string | undefined>>();
  private readonly keyEpochs = new Map<string, number>();
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly localAppIcons: LocalMcpAppIconResolver;

  constructor(options: {
    fetchFn?: FetchLike;
    now?: () => number;
    timeoutMs?: number;
    localAppIcons?: LocalMcpAppIconResolver;
  } = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? LOOKUP_TIMEOUT_MS;
    this.localAppIcons = options.localAppIcons ?? createLocalMcpAppIconResolver();
  }

  /** Return a fresh cached icon synchronously without starting network I/O. */
  peek(serverUrl: string): string | undefined {
    const entry = this.readFresh(this.cache, serverUrl);
    return entry?.icon;
  }

  /** Whether a fresh hit or miss is already cached for `serverUrl`. */
  hasFresh(serverUrl: string): boolean {
    return this.readFresh(this.cache, serverUrl) !== undefined;
  }

  /**
   * Resolve and cache a server-advertised icon from `initialize` `serverInfo`.
   * Inline `data:image/...` URLs are accepted without network I/O; relative or
   * same-origin URLs are fetched server-side with `redirect: "manual"`.
   * Cross-origin URLs are ignored.
   */
  async rememberAdvertisedIcon(
    serverUrl: string,
    advertisedSrc: string,
    headers?: Readonly<Record<string, string>>,
  ): Promise<string | undefined> {
    const trimmedSrc = advertisedSrc.trim();
    const fresh = this.readFresh(this.cache, serverUrl);
    if (fresh?.icon && fresh.advertisedSrc === trimmedSrc) {
      return fresh.icon;
    }
    const inline = sanitizeInlineIconDataUrl(trimmedSrc);
    if (inline) {
      this.store(this.cache, serverUrl, inline, trimmedSrc);
      return inline;
    }
    const base = parseTrustedOAuthUrl(serverUrl);
    if (!base) return undefined;
    let resolved: URL;
    try {
      resolved = new URL(trimmedSrc, base.href);
    } catch {
      return undefined;
    }
    if (resolved.origin !== base.origin) return undefined;
    const flightKey = `${serverUrl}\0${resolved.href}`;
    const existing = this.advertisedInFlight.get(flightKey);
    if (existing) return await existing;

    const epoch = this.keyEpoch(serverUrl);
    const promise = (async () => {
      const icon = await this.fetchImageDataUrl(resolved, headers);
      if (icon && this.keyEpoch(serverUrl) === epoch) {
        this.store(this.cache, serverUrl, icon, trimmedSrc);
      }
      return this.keyEpoch(serverUrl) === epoch ? icon : undefined;
    })();
    this.advertisedInFlight.set(flightKey, promise);
    try {
      return await promise;
    } finally {
      if (this.advertisedInFlight.get(flightKey) === promise) {
        this.advertisedInFlight.delete(flightKey);
      }
    }
  }

  /**
   * Look up a cached icon or fetch the server's favicon. Deduplicates
   * concurrent requests for the same URL and across endpoints sharing the same
   * favicon host, and bounds total runtime.
   */
  async resolveFavicon(serverUrl: string): Promise<string | undefined> {
    const fresh = this.readFresh(this.cache, serverUrl);
    if (fresh !== undefined) return fresh.icon;
    const existing = this.inFlight.get(serverUrl);
    if (existing) return await existing;

    const destination = parseTrustedOAuthUrl(serverUrl);
    if (!destination) return undefined;

    const epoch = this.keyEpoch(serverUrl);
    const promise = (async () => {
      try {
        for (const candidate of mcpFaviconCandidates(destination)) {
          const icon = await this.resolveCandidateFavicon(candidate);
          if (icon) {
            if (this.keyEpoch(serverUrl) === epoch) {
              this.store(this.cache, serverUrl, icon);
            }
            return this.keyEpoch(serverUrl) === epoch ? icon : undefined;
          }
        }
        if (isLoopbackHostname(destination.hostname)) {
          const localIcon = await this.localAppIcons.resolveForLoopbackUrl(destination);
          if (localIcon) {
            if (this.keyEpoch(serverUrl) === epoch) {
              this.store(this.cache, serverUrl, localIcon);
            }
            return this.keyEpoch(serverUrl) === epoch ? localIcon : undefined;
          }
        }
        if (this.keyEpoch(serverUrl) === epoch) {
          this.store(this.cache, serverUrl, undefined);
        }
        return undefined;
      } catch {
        if (this.keyEpoch(serverUrl) === epoch) {
          this.store(this.cache, serverUrl, undefined);
        }
        return undefined;
      }
    })();
    this.inFlight.set(serverUrl, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(serverUrl) === promise) {
        this.inFlight.delete(serverUrl);
      }
    }
  }

  /**
   * Look up a cached icon or resolve the desktop app icon associated with a
   * local stdio MCP command. Deduplicates concurrent lookups and respects
   * `forget()` epochs.
   */
  async resolveLocalCommandIcon(
    cacheKey: string,
    command: string,
    args: readonly string[] = [],
  ): Promise<string | undefined> {
    return await this.resolveCachedKey(cacheKey, async () =>
      await this.localAppIcons.resolveForStdioCommand(command, args));
  }

  /**
   * Look up a cached icon or resolve the desktop app icon associated with a
   * local `unix://` / `pipe://` IPC MCP endpoint.
   */
  async resolveLocalIpcIcon(serverUrl: string): Promise<string | undefined> {
    return await this.resolveCachedKey(serverUrl, async () =>
      await this.localAppIcons.resolveForIpcUrl(serverUrl));
  }

  private async resolveCachedKey(
    cacheKey: string,
    loader: () => Promise<string | undefined>,
  ): Promise<string | undefined> {
    const fresh = this.readFresh(this.cache, cacheKey);
    if (fresh !== undefined) return fresh.icon;
    const existing = this.inFlight.get(cacheKey);
    if (existing) return await existing;

    const epoch = this.keyEpoch(cacheKey);
    const promise = (async () => {
      try {
        const icon = await loader();
        if (this.keyEpoch(cacheKey) === epoch) {
          this.store(this.cache, cacheKey, icon);
        }
        return this.keyEpoch(cacheKey) === epoch ? icon : undefined;
      } catch {
        if (this.keyEpoch(cacheKey) === epoch) {
          this.store(this.cache, cacheKey, undefined);
        }
        return undefined;
      }
    })();
    this.inFlight.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(cacheKey) === promise) {
        this.inFlight.delete(cacheKey);
      }
    }
  }

  forget(serverUrl: string): void {
    this.keyEpochs.set(serverUrl, this.keyEpoch(serverUrl) + 1);
    this.cache.delete(serverUrl);
    this.inFlight.delete(serverUrl);
    const parsed = parseTrustedOAuthUrl(serverUrl);
    if (parsed) {
      for (const candidate of mcpFaviconCandidates(parsed)) {
        this.candidateCache.delete(candidate);
      }
    }
  }

  private keyEpoch(key: string): number {
    return this.keyEpochs.get(key) ?? 0;
  }

  private async resolveCandidateFavicon(candidateUrl: string): Promise<string | undefined> {
    const fresh = this.readFresh(this.candidateCache, candidateUrl);
    if (fresh !== undefined) return fresh.icon;
    const existing = this.candidateInFlight.get(candidateUrl);
    if (existing) return await existing;

    const promise = (async () => {
      try {
        const icon = await this.fetchImageDataUrl(new URL(candidateUrl));
        this.store(this.candidateCache, candidateUrl, icon);
        return icon;
      } catch {
        this.store(this.candidateCache, candidateUrl, undefined);
        return undefined;
      }
    })();
    this.candidateInFlight.set(candidateUrl, promise);
    try {
      return await promise;
    } finally {
      if (this.candidateInFlight.get(candidateUrl) === promise) {
        this.candidateInFlight.delete(candidateUrl);
      }
    }
  }

  private readFresh(store: Map<string, CacheEntry>, key: string): CacheEntry | undefined {
    const entry = store.get(key);
    if (!entry) return undefined;
    const ttl = entry.icon !== undefined ? FOUND_TTL_MS : MISSING_TTL_MS;
    if (this.now() - entry.at >= ttl) {
      store.delete(key);
      return undefined;
    }
    return entry;
  }

  private store(
    store: Map<string, CacheEntry>,
    key: string,
    icon: string | undefined,
    advertisedSrc?: string,
  ): void {
    if (store.has(key)) {
      store.delete(key);
    } else if (store.size >= MAX_CACHE_ENTRIES) {
      const oldest = store.keys().next().value;
      if (oldest !== undefined) store.delete(oldest);
    }
    store.set(key, {
      at: this.now(),
      icon,
      ...(advertisedSrc !== undefined ? { advertisedSrc } : {}),
    });
  }

  private async fetchImageDataUrl(
    initialUrl: URL,
    headers?: Readonly<Record<string, string>>,
  ): Promise<string | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    let url = initialUrl;
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const response = await this.fetchFn(url, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          ...(headers ? { headers } : {}),
        });
        const location = response.headers.get("location");
        if (response.status >= 300 && response.status < 400 && location) {
          await response.body?.cancel().catch(() => undefined);
          let next: URL;
          try {
            next = new URL(location, url.href);
          } catch {
            return undefined;
          }
          // Same-origin redirects only, preventing cross-site SSRF / private-network hops.
          if (next.origin !== url.origin) return undefined;
          url = next;
          continue;
        }
        const rawMime = (response.headers.get("content-type") ?? "")
          .split(";")[0]
          ?.trim()
          .toLowerCase() ?? "";
        const untypedIco = url.pathname.toLowerCase().endsWith(".ico")
          && (rawMime === "" || rawMime === "application/octet-stream");
        if (response.status !== 200 || (!ALLOWED_IMAGE_MIMES.has(rawMime) && !untypedIco)) {
          await response.body?.cancel().catch(() => undefined);
          return undefined;
        }
        const bytes = await readBoundedBytes(response, MAX_ICON_BYTES);
        if (!bytes || bytes.byteLength === 0) return undefined;
        const mime = ALLOWED_IMAGE_MIMES.has(rawMime) ? rawMime : "image/x-icon";
        return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
      }
      return undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}

async function readBoundedBytes(response: Response, limit: number): Promise<Uint8Array | undefined> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    return buffer.byteLength <= limit ? buffer : undefined;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}
