import { describe, expect, it } from "vitest";
import {
  extractServerInfoIconSrc,
  mcpFaviconCandidates,
  McpServerIconCache,
  registrableDomain,
  sanitizeInlineIconDataUrl,
  stdioIconCacheKey,
} from "../mcp-connections/mcp-server-icons";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const TINY_PNG_BYTES = Buffer.from(TINY_PNG_BASE64, "base64");

describe("mcp-server-icons", () => {
  it("computes favicon candidates with registrable-domain fallback and multi-label TLD safety", () => {
    expect(mcpFaviconCandidates(new URL("https://mcp.linear.app/mcp"))).toEqual([
      "https://mcp.linear.app/favicon.ico",
      "https://linear.app/favicon.ico",
    ]);
    expect(mcpFaviconCandidates(new URL("https://mcp.acme.co.uk/mcp"))).toEqual([
      "https://mcp.acme.co.uk/favicon.ico",
      "https://acme.co.uk/favicon.ico",
    ]);
    expect(registrableDomain("co.uk")).toBeUndefined();
    expect(registrableDomain("127.0.0.1")).toBeUndefined();
    expect(registrableDomain("localhost")).toBeUndefined();
  });

  it("validates inline data:image URLs and rejects oversized or non-image payloads", () => {
    const valid = `data:image/png;base64,${TINY_PNG_BASE64}`;
    expect(sanitizeInlineIconDataUrl(valid)).toBe(valid);
    expect(sanitizeInlineIconDataUrl("data:text/html;base64,PHNjcmlwdD4=")).toBeUndefined();
    const oversized = `data:image/png;base64,${Buffer.alloc(25 * 1024, 1).toString("base64")}`;
    expect(sanitizeInlineIconDataUrl(oversized)).toBeUndefined();
  });

  it("extracts serverInfo.icons src per MCP 2025-11-25 initialize payload", () => {
    expect(
      extractServerInfoIconSrc({
        name: "Linear",
        icons: [{ src: "https://mcp.linear.app/icon.png", mimeType: "image/png" }],
      }),
    ).toBe("https://mcp.linear.app/icon.png");
    expect(extractServerInfoIconSrc({ name: "Plain" })).toBeUndefined();
  });

  it("caches inline advertised icons without network I/O and ignores cross-origin advertised icons", async () => {
    let calls = 0;
    const cache = new McpServerIconCache({
      fetchFn: async () => {
        calls += 1;
        return new Response(TINY_PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
      },
    });

    const inline = `data:image/png;base64,${TINY_PNG_BASE64}`;
    const stored = await cache.rememberAdvertisedIcon("https://mcp.example.com/mcp", inline);
    expect(stored).toBe(inline);
    expect(cache.peek("https://mcp.example.com/mcp")).toBe(inline);
    expect(calls).toBe(0);

    // Cross-origin advertised icon must never be fetched.
    const crossOrigin = await cache.rememberAdvertisedIcon(
      "https://mcp.example.com/mcp",
      "https://evil.example.net/tracker.png",
    );
    expect(crossOrigin).toBeUndefined();
    expect(calls).toBe(0);
  });

  it("fetches favicon with fallback, rejects cross-origin redirects and >24 KiB responses, and respects TTLs", async () => {
    let now = 1_000_000;
    const requested: string[] = [];
    const cache = new McpServerIconCache({
      now: () => now,
      fetchFn: async (input) => {
        const url = String(input);
        requested.push(url);
        if (url === "https://mcp.acme.example/favicon.ico") {
          // Cross-origin redirect must be rejected, causing fallback to registrable domain.
          return new Response(null, {
            status: 302,
            headers: { location: "https://cdn.other.example/icon.png" },
          });
        }
        if (url === "https://acme.example/favicon.ico") {
          return new Response(TINY_PNG_BYTES, {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        if (url === "https://huge.example/favicon.ico") {
          return new Response(Buffer.alloc(30 * 1024, 2), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const icon = await cache.resolveFavicon("https://mcp.acme.example/mcp");
    expect(icon).toBe(`data:image/png;base64,${TINY_PNG_BASE64}`);
    expect(requested).toEqual([
      "https://mcp.acme.example/favicon.ico",
      "https://acme.example/favicon.ico",
    ]);

    // Second lookup hits cache without another fetch.
    expect(await cache.resolveFavicon("https://mcp.acme.example/mcp")).toBe(icon);
    expect(requested).toHaveLength(2);

    // Oversized response is rejected and cached as a miss.
    expect(await cache.resolveFavicon("https://huge.example/mcp")).toBeUndefined();
    expect(cache.hasFresh("https://huge.example/mcp")).toBe(true);

    // After 10m miss TTL, miss expires; hit TTL is 6h so hit stays fresh.
    now += 11 * 60_000;
    expect(cache.hasFresh("https://huge.example/mcp")).toBe(false);
    expect(cache.hasFresh("https://mcp.acme.example/mcp")).toBe(true);

    cache.forget("https://mcp.acme.example/mcp");
    expect(cache.peek("https://mcp.acme.example/mcp")).toBeUndefined();
  });

  it("resolves local stdio, IPC, and loopback app icons with caching, deduplication, and forget-epoch safety", async () => {
    const appIcon = `data:image/png;base64,${TINY_PNG_BASE64}`;
    let stdioCalls = 0;
    let loopbackCalls = 0;
    let ipcCalls = 0;
    let releaseRace!: () => void;

    const cache = new McpServerIconCache({
      fetchFn: async () => new Response("not found", { status: 404 }),
      localAppIcons: {
        resolveForStdioCommand: async (command) => {
          stdioCalls += 1;
          if (command === "/Applications/Race.app/Contents/MacOS/race") {
            await new Promise<void>((resolve) => {
              releaseRace = resolve;
            });
            return appIcon;
          }
          return command.includes("PwrDisk.app") ? appIcon : undefined;
        },
        resolveForLoopbackUrl: async (url) => {
          loopbackCalls += 1;
          return url.port === "51733" ? appIcon : undefined;
        },
        resolveForIpcUrl: async () => {
          ipcCalls += 1;
          return appIcon;
        },
      },
    });

    const pwrDiskKey = stdioIconCacheKey("/Applications/PwrDisk.app/Contents/MacOS/pwrdisk", ["mcp"]);
    const [first, second] = await Promise.all([
      cache.resolveLocalCommandIcon(pwrDiskKey, "/Applications/PwrDisk.app/Contents/MacOS/pwrdisk", ["mcp"]),
      cache.resolveLocalCommandIcon(pwrDiskKey, "/Applications/PwrDisk.app/Contents/MacOS/pwrdisk", ["mcp"]),
    ]);
    expect(first).toBe(appIcon);
    expect(second).toBe(appIcon);
    expect(stdioCalls).toBe(1);
    expect(cache.peek(pwrDiskKey)).toBe(appIcon);

    // Loopback URLs fall back to local listener app icon when favicon returns 404.
    expect(await cache.resolveFavicon("http://127.0.0.1:51733/mcp")).toBe(appIcon);
    expect(loopbackCalls).toBe(1);

    // Non-loopback URLs never invoke local loopback process discovery.
    expect(await cache.resolveFavicon("https://no-icon.example/mcp")).toBeUndefined();
    expect(loopbackCalls).toBe(1);

    // Local IPC endpoints resolve through localAppIcons.
    expect(await cache.resolveLocalIpcIcon("unix:///tmp/pwrsnap-mcp-501/mcp.sock")).toBe(appIcon);
    expect(ipcCalls).toBe(1);

    // Inline advertised icon works on stdio keys without network I/O.
    const inlineKey = stdioIconCacheKey("/usr/local/bin/custom-mcp");
    expect(await cache.rememberAdvertisedIcon(inlineKey, appIcon)).toBe(appIcon);
    expect(cache.peek(inlineKey)).toBe(appIcon);

    // Forgetting an in-flight local icon lookup never resurrects it.
    const raceKey = stdioIconCacheKey("/Applications/Race.app/Contents/MacOS/race");
    const pending = cache.resolveLocalCommandIcon(raceKey, "/Applications/Race.app/Contents/MacOS/race");
    await Promise.resolve();
    cache.forget(raceKey);
    releaseRace();
    await pending;
    expect(cache.peek(raceKey)).toBeUndefined();
    expect(cache.hasFresh(raceKey)).toBe(false);
  });
});
