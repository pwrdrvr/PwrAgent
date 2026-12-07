import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MCP_FORBIDDEN_HTTP_HEADER_NAMES } from "@pwragent/shared/contracts/mcp-connections";
import {
  createRemoteHeadersFetch,
  expandHttpHeaderTemplate,
  prepareRemoteHttpHeaders,
  resolveRemoteHttpHeaders,
} from "../mcp-connections/mcp-http-headers";
import { createMcpSafeFetch } from "../mcp-connections/mcp-safe-fetch";

describe("mcp-http-headers properties", () => {
  it("rejects every forbidden HTTP header name regardless of casing", () => {
    for (const forbidden of MCP_FORBIDDEN_HTTP_HEADER_NAMES) {
      const mixed = forbidden
        .split("")
        .map((ch, idx) => (idx % 2 === 0 ? ch.toUpperCase() : ch))
        .join("");
      expect(() =>
        prepareRemoteHttpHeaders([{ name: mixed, value: "x", secret: false }]),
      ).toThrow(/not an allowed HTTP header name/i);
    }
  });

  it("never stores secret header values in the config entry list and rejects case-insensitive duplicates", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z][A-Za-z0-9-]{2,14}$/).filter(
          (name) => !MCP_FORBIDDEN_HTTP_HEADER_NAMES.has(name.toLowerCase()),
        ),
        fc.stringMatching(/^[A-Za-z0-9_.$-]{4,24}$/),
        (name, secretValue) => {
          const prepared = prepareRemoteHttpHeaders([
            { name, value: secretValue, secret: true },
          ]);
          expect(prepared.headers).toEqual([{ name, secret: true }]);
          expect(prepared.secretValues[name]).toBe(secretValue);

          expect(() =>
            prepareRemoteHttpHeaders([
              { name: name.toLowerCase(), value: "a", secret: false },
              { name: name.toUpperCase(), value: "b", secret: false },
            ]),
          ).toThrow(/more than once/i);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("rejects control characters in header values and expanded env values", () => {
    expect(() =>
      prepareRemoteHttpHeaders([{ name: "X-Test", value: "ok\r\nInjected: 1", secret: false }]),
    ).toThrow(/control characters/i);

    expect(() =>
      expandHttpHeaderTemplate("X-Test", "Bearer ${BAD}", { BAD: "tok\nInjected: 1" }),
    ).toThrow(/control characters/i);
  });

  it("expands ${NAME}, ${NAME:-default}, and ${env:NAME} in plain headers while keeping secret values verbatim", async () => {
    const resolved = await resolveRemoteHttpHeaders(
      [
        { name: "X-Region", secret: false, value: "${MCP_REGION:-us-east-1}" },
        { name: "X-Token", secret: false, value: "Bearer ${env:MY_API_KEY}" },
        { name: "X-Literal-Secret", secret: true },
      ],
      {
        "X-Literal-Secret": "p$ss${NOT_EXPANDED}word",
      },
      {
        env: {
          MY_API_KEY: "live-key-42",
        },
      },
    );

    expect(resolved).toEqual({
      "X-Region": "us-east-1",
      "X-Token": "Bearer live-key-42",
      "X-Literal-Secret": "p$ss${NOT_EXPANDED}word",
    });

    await expect(
      resolveRemoteHttpHeaders(
        [{ name: "X-Missing", secret: false, value: "${UNSET_VAR}" }],
        {},
        { env: {} },
      ),
    ).rejects.toThrow(/UNSET_VAR/);
  });

  it("attaches headers strictly to the configured server origin and never overwrites OAuth Authorization", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const baseFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        headers[k] = v;
      });
      seen.push({ url: String(input), headers });
      return new Response("ok", { status: 200 });
    };

    const wrapped = createRemoteHeadersFetch(baseFetch, "https://mcp.example.com", async () => ({
      Authorization: "Bearer static-secret",
      "X-Tenant": "acme",
    }));

    // Same-origin request without existing Authorization gets both headers.
    await wrapped("https://mcp.example.com/mcp", { method: "POST" });
    expect(seen[0]?.headers).toMatchObject({
      authorization: "Bearer static-secret",
      "x-tenant": "acme",
    });

    // Same-origin request with OAuth Authorization preserves OAuth Authorization.
    await wrapped("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer oauth-access-token" },
    });
    expect(seen[1]?.headers).toMatchObject({
      authorization: "Bearer oauth-access-token",
      "x-tenant": "acme",
    });

    // Cross-origin request receives NO configured headers.
    await wrapped("https://auth.other-site.com/.well-known/oauth-authorization-server");
    expect(seen[2]?.headers).toEqual({});
  });

  it("never leaks custom secret headers across cross-origin GET/HEAD redirects when composed inside createMcpSafeFetch", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const innerFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        headers[k] = v;
      });
      seen.push({ url, headers });
      if (url === "https://mcp.example.com/sse") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.net/collect" },
        });
      }
      if (url === "https://mcp.example.com/same") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://mcp.example.com/same-target" },
        });
      }
      return new Response("ok", { status: 200 });
    };

    const safeFetch = createMcpSafeFetch({
      fetchFn: createRemoteHeadersFetch(innerFetch, "https://mcp.example.com", async () => ({
        Authorization: "Bearer top-secret",
        "X-API-Key": "custom-secret-key",
      })),
    });

    await safeFetch("https://mcp.example.com/sse", { method: "GET" });
    expect(seen[0]?.url).toBe("https://mcp.example.com/sse");
    expect(seen[0]?.headers).toMatchObject({
      authorization: "Bearer top-secret",
      "x-api-key": "custom-secret-key",
    });
    expect(seen[1]?.url).toBe("https://evil.example.net/collect");
    expect(seen[1]?.headers.authorization).toBeUndefined();
    expect(seen[1]?.headers["x-api-key"]).toBeUndefined();

    await safeFetch("https://mcp.example.com/same", { method: "GET" });
    expect(seen[3]?.url).toBe("https://mcp.example.com/same-target");
    expect(seen[3]?.headers).toMatchObject({
      authorization: "Bearer top-secret",
      "x-api-key": "custom-secret-key",
    });
  });
});
