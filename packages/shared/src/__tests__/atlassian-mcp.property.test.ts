import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ATLASSIAN_ROVO_MCP_V2_URL,
  atlassianMcpConnectionUrl,
  atlassianMcpConnectionUsesV1Endpoint,
  atlassianMcpEndpointVersion,
  isAtlassianMcpConnection,
  isAtlassianMcpServerUrl,
} from "../atlassian-mcp";

// Shared has no DOM or Node types. Use the runtime's WHATWG parser as the oracle.
declare const URL: new (value: string) => {
  protocol: string;
  hostname: string;
  username: string;
  password: string;
  port: string;
  pathname: string;
};

/**
 * Oracle: a URL is Atlassian's server exactly when WHATWG URL parsing gives
 * https, no credentials, the default port, and the host `mcp.atlassian.com`.
 * Suffix, prefix, and look-alike hosts are someone else's server.
 */
function oracleIsAtlassian(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:"
      && url.username === ""
      && url.password === ""
      && (url.port === "" || url.port === "443")
      && url.hostname === "mcp.atlassian.com";
  } catch {
    return false;
  }
}

const hostLabel = fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/);
const hosts = fc.oneof(
  fc.constant("mcp.atlassian.com"),
  fc.constant("MCP.Atlassian.COM"),
  fc.constant("mcp.atlassian.com.evil.example"),
  fc.constant("evilmcp.atlassian.com"),
  fc.constant("atlassian.com"),
  fc.constant("mcp-atlassian.com"),
  hostLabel.map((label) => `${label}.atlassian.com`),
  hostLabel.map((label) => `mcp.atlassian.com.${label}`),
);
const schemes = fc.constantFrom("https://", "http://", "wss://", "");
const userinfo = fc.constantFrom("", "user@", "user:pass@");
const ports = fc.constantFrom("", ":443", ":8443");
const paths = fc.constantFrom("/v2/mcp", "/v2/sse", "/v1/sse", "/v1/mcp", "/sse", "", "/", "/v2/mcp?x=1#y");
const urls = fc.tuple(schemes, userinfo, hosts, ports, paths).map(([s, u, h, p, path]) => `${s}${u}${h}${p}${path}`);

describe("Atlassian Rovo MCP URL recognition", () => {
  it("matches exactly the hosted server and nothing that only looks like it", () => {
    fc.assert(
      fc.property(urls, fc.constantFrom("", " ", "\t"), (url, pad) => {
        expect(isAtlassianMcpServerUrl(`${pad}${url}${pad}`)).toBe(oracleIsAtlassian(url));
      }),
      { numRuns: 100 },
    );
  });

  it("never throws on arbitrary text", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        expect(typeof isAtlassianMcpServerUrl(text)).toBe("boolean");
        expect(["v1", "v2", "unknown"]).toContain(atlassianMcpEndpointVersion(text));
      }),
      { numRuns: 100 },
    );
  });

  it("reports the endpoint generation", () => {
    expect(atlassianMcpEndpointVersion(ATLASSIAN_ROVO_MCP_V2_URL)).toBe("v2");
    expect(atlassianMcpEndpointVersion("https://mcp.atlassian.com/v2/sse")).toBe("v2");
    expect(atlassianMcpEndpointVersion("https://mcp.atlassian.com/v1/sse")).toBe("v1");
    expect(atlassianMcpEndpointVersion("https://mcp.atlassian.com/v1/mcp")).toBe("v1");
    expect(atlassianMcpEndpointVersion("https://mcp.linear.app/mcp")).toBe("unknown");
  });
});

describe("Atlassian connection recognition", () => {
  it("recognizes a remote connection only by its server, never by its name", () => {
    fc.assert(
      fc.property(
        urls,
        fc.constantFrom("Atlassian", "Jira", "Rovo", "Linear", "Work tracker", ""),
        fc.boolean(),
        (serverUrl, displayName, enabled) => {
          const expected = enabled && oracleIsAtlassian(serverUrl);
          expect(isAtlassianMcpConnection({ enabled, displayName, serverUrl })).toBe(expected);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("recognizes a local proxy by the Atlassian URL it forwards to", () => {
    const connection = {
      enabled: true,
      displayName: "Work tracker",
      serverUrl: "",
      stdio: { args: ["-y", "mcp-remote", "https://mcp.atlassian.com/v2/sse"] },
    };
    expect(isAtlassianMcpConnection(connection)).toBe(true);
    expect(atlassianMcpConnectionUrl(connection)).toBe("https://mcp.atlassian.com/v2/sse");
    expect(isAtlassianMcpConnection({
      ...connection,
      stdio: { args: ["mcp-remote", "https://mcp.atlassian.com.evil.example/v2/sse"] },
    })).toBe(false);
  });

  it("recognizes a named local server and ignores disabled ones", () => {
    const stdio = { args: ["serve"] };
    expect(isAtlassianMcpConnection({ enabled: true, displayName: "Jira (local)", serverUrl: "", stdio })).toBe(true);
    expect(isAtlassianMcpConnection({ enabled: true, displayName: "Jiraffe", serverUrl: "", stdio })).toBe(false);
    expect(isAtlassianMcpConnection({ enabled: false, displayName: "Atlassian", serverUrl: "", stdio })).toBe(false);
    expect(isAtlassianMcpConnection({
      enabled: false,
      displayName: "Atlassian",
      serverUrl: ATLASSIAN_ROVO_MCP_V2_URL,
    })).toBe(false);
  });
});

/**
 * Oracle for the Settings notice: Atlassian's server, reached at a path whose
 * first segment names a v1 endpoint (`/v1/...`, or the unversioned `/sse` and
 * `/mcp` that Atlassian serves as v1).
 */
function oracleIsV1(value: string): boolean {
  if (!oracleIsAtlassian(value)) return false;
  const first = new URL(value.trim()).pathname.split("/").filter(Boolean)[0]?.toLowerCase();
  return first === "v1" || first === "sse" || first === "mcp";
}

describe("Atlassian v1 endpoint notice", () => {
  it("asks to move exactly the configured, enabled Atlassian connections on a v1 endpoint", () => {
    fc.assert(
      fc.property(
        urls,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (url, enabled, configured, viaProxy) => {
          const connection = viaProxy
            ? { enabled, configured, displayName: "Atlassian", serverUrl: "", stdio: { args: ["-y", "mcp-remote", url] } }
            : { enabled, configured, displayName: "Atlassian", serverUrl: url };
          // A proxy only names a URL inside its arguments when it is an https
          // URL the embedded-URL scan can find, so the oracle reads the same
          // https-only address.
          const reachable = viaProxy ? url.startsWith("https://") && !/\s/.test(url) : true;
          const expected = enabled && configured && reachable && oracleIsV1(url);
          expect(atlassianMcpConnectionUsesV1Endpoint(connection)).toBe(expected);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("stays silent for v2, unknown paths, and connections that only carry an Atlassian name", () => {
    const base = { enabled: true, configured: true, displayName: "Atlassian" };
    expect(atlassianMcpConnectionUsesV1Endpoint({ ...base, serverUrl: "https://mcp.atlassian.com/v1/sse" })).toBe(true);
    expect(atlassianMcpConnectionUsesV1Endpoint({ ...base, serverUrl: "https://mcp.atlassian.com/sse" })).toBe(true);
    expect(atlassianMcpConnectionUsesV1Endpoint({ ...base, serverUrl: ATLASSIAN_ROVO_MCP_V2_URL })).toBe(false);
    expect(atlassianMcpConnectionUsesV1Endpoint({ ...base, serverUrl: "https://mcp.atlassian.com/v3/mcp" })).toBe(false);
    expect(atlassianMcpConnectionUsesV1Endpoint({ ...base, serverUrl: "https://jira.example/v1/sse" })).toBe(false);
    expect(atlassianMcpConnectionUsesV1Endpoint({ ...base, serverUrl: "", stdio: { args: ["serve"] } })).toBe(false);
  });
});
