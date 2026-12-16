import { describe, expect, it, vi } from "vitest";
import { probeMcpConnectionUrl } from "../mcp-connections/mcp-connection-probe";

const resourceMetadata = vi.hoisted(() => vi.fn<() => unknown>());

vi.mock("@modelcontextprotocol/sdk/client/auth.js", () => ({
  discoverOAuthServerInfo: vi.fn(async (url: URL) => {
    if (url.host === "oauth.example.com") {
      return {
        resourceMetadata: resourceMetadata(),
        authorizationServerUrl: "https://oauth.example.com",
        authorizationServerMetadata: {
          issuer: "https://oauth.example.com",
          registration_endpoint: "https://oauth.example.com/register",
        },
      };
    }
    if (url.host === "nodcr.example.com") {
      return {
        resourceMetadata: resourceMetadata(),
        authorizationServerUrl: "https://accounts.google.com",
        authorizationServerMetadata: {
          issuer: "https://accounts.google.com",
        },
      };
    }
    throw new Error("no OAuth metadata");
  }),
}));

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe("probeMcpConnectionUrl", () => {
  it("names where a stdio command belongs instead of failing discovery on it", async () => {
    const result = await probeMcpConnectionUrl(
      "npx -y @modelcontextprotocol/server-filesystem /tmp",
      vi.fn() as never,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem).toBe("looks_like_stdio");
    expect(result.message).toContain("Add it as a local command instead");
  });

  it("rejects text that is not a URL at all", async () => {
    const result = await probeMcpConnectionUrl("   ", vi.fn() as never);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem).toBe("not_a_url");
  });

  it("refuses plain http to a remote host that create would reject", async () => {
    const fetchFn = vi.fn();
    const result = await probeMcpConnectionUrl(
      "http://oauth.example.com/mcp",
      fetchFn as never,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem).toBe("not_a_url");
    expect(result.message).toContain("HTTPS");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("still allows a loopback http endpoint, as the registry does", async () => {
    const result = await probeMcpConnectionUrl(
      "http://127.0.0.1:51729/mcp",
      vi.fn(async () => jsonResponse({ jsonrpc: "2.0", result: { serverInfo: { name: "local-dev" } } })) as never,
    );
    expect(result).toEqual({
      ok: true,
      serverUrl: "http://127.0.0.1:51729/mcp",
      authMode: "none",
      serverName: "local-dev",
    });
  });

  it("accepts an endpoint that offers OAuth discovery with dynamic client registration", async () => {
    const result = await probeMcpConnectionUrl(
      "https://oauth.example.com/mcp",
      vi.fn() as never,
    );
    expect(result).toEqual({
      ok: true,
      serverUrl: "https://oauth.example.com/mcp",
      authMode: "oauth",
      issuer: "https://oauth.example.com",
    });
  });

  it.each([
    { label: "  Project Atlas  ", expected: "Project Atlas" },
    { label: "  ", expected: undefined },
    { label: 42, expected: undefined },
    { label: "MCP Server", expected: undefined },
    { label: "Atlas\nAdmin", expected: undefined },
    { label: "Atlas\u202eAdmin", expected: undefined },
    { label: "a".repeat(81), expected: undefined },
  ])("uses the same display text rule for resource_name and initialize title ($label)", async ({ label, expected }) => {
    resourceMetadata.mockReturnValueOnce({ resource_name: label });
    const fetchFn = vi.fn();
    const oauth = await probeMcpConnectionUrl("https://oauth.example.com/mcp", fetchFn);
    expect(oauth).toEqual({
      ok: true,
      serverUrl: "https://oauth.example.com/mcp",
      authMode: "oauth",
      issuer: "https://oauth.example.com",
      serverName: expected,
    });
    expect(fetchFn).not.toHaveBeenCalled();

    const open = await probeMcpConnectionUrl("https://open.example.com/mcp", async () =>
      jsonResponse({ jsonrpc: "2.0", result: { serverInfo: { title: label, name: "atlas-api" } } }),
    );
    expect(open).toMatchObject({ ok: true, authMode: "none", serverName: expected ?? "atlas-api" });
  });

  it("leaves the URL fallback available when neither initialize field is usable", async () => {
    const result = await probeMcpConnectionUrl("https://open.example.com/mcp", async () =>
      jsonResponse({ jsonrpc: "2.0", result: { serverInfo: { title: {}, name: "rmcp" } } }),
    );
    expect(result).toEqual({ ok: true, serverUrl: "https://open.example.com/mcp", authMode: "none" });
  });

  it("flags OAuth servers that lack dynamic client registration as requiring a custom OAuth client", async () => {
    resourceMetadata.mockReturnValueOnce({ resource_name: "Project Atlas" });
    const result = await probeMcpConnectionUrl(
      "https://nodcr.example.com/mcp",
      vi.fn() as never,
    );
    expect(result).toEqual({
      ok: true,
      serverUrl: "https://nodcr.example.com/mcp",
      authMode: "oauth",
      issuer: "https://accounts.google.com",
      serverName: "Project Atlas",
      requiresCustomOAuthClient: true,
    });
  });

  it("guides header-authenticated MCP servers (401 without OAuth discovery) and verifies supplied headers", async () => {
    const fetchFn = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("authorization") === "Bearer live-secret") {
        return jsonResponse({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "acme", title: "Acme API" } } });
      }
      return {
        ok: false,
        status: 401,
        headers: new Headers({ "www-authenticate": 'Bearer realm="mcp"' }),
        text: async (): Promise<string> => "",
      };
    }) as never;

    const unauth = await probeMcpConnectionUrl("https://api.example.com/mcp", fetchFn);
    expect(unauth).toEqual({
      ok: true,
      serverUrl: "https://api.example.com/mcp",
      authMode: "none",
      requiresHeaders: true,
      httpStatus: 401,
    });

    const authed = await probeMcpConnectionUrl("https://api.example.com/mcp", fetchFn, {
      headers: { Authorization: "Bearer live-secret" },
    });
    expect(authed).toEqual({
      ok: true,
      serverUrl: "https://api.example.com/mcp",
      authMode: "none",
      headersAccepted: true,
      serverName: "Acme API",
    });

    const badKey = await probeMcpConnectionUrl("https://api.example.com/mcp", fetchFn, {
      headers: { Authorization: "Bearer wrong" },
    });
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) {
      expect(badKey.problem).toBe("unsupported_auth");
    }
  });

  it("reports a reachable host that is not an MCP server", async () => {
    const fetchFn = vi.fn(async () => ({
      ok: false,
      status: 404,
      headers: new Headers(),
      text: async () => "<html></html>",
    })) as never;
    const result = await probeMcpConnectionUrl("https://www.example.com", fetchFn);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem).toBe("not_mcp");
  });

  it("accepts an open remote MCP server that requires no authorization", async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "local" } } }),
    ) as never;
    const result = await probeMcpConnectionUrl("https://open.example.com/mcp", fetchFn);
    expect(result).toEqual({
      ok: true,
      serverUrl: "https://open.example.com/mcp",
      authMode: "none",
      serverName: "local",
    });
  });

  it("reports an unreachable host", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    }) as never;
    const result = await probeMcpConnectionUrl("https://nope.example.com/mcp", fetchFn);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem).toBe("unreachable");
  });
});
