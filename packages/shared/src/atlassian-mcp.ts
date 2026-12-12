/**
 * Atlassian Rovo MCP server recognition.
 *
 * Factory reads Jira issues and Confluence pages only through an MCP
 * connection the operator configured in Settings, and only through PwrAgent's
 * MCP gateway. This module decides which connections are Atlassian ones; it
 * never handles credentials.
 *
 * The hosted server lives at `https://mcp.atlassian.com/v2/mcp`. Atlassian
 * retires the `/v1/` endpoints on 2027-03-01. Until then a v1 connection still
 * counts, because its tools have the same names. `atlassianMcpEndpointVersion`
 * tells the generations apart, and Settings asks the operator to move a v1
 * connection (`atlassianMcpConnectionUsesV1Endpoint`). Factory never does.
 */

// This package compiles without DOM or Node types. Every runtime it ships to
// (Electron main, renderer, Node tests) has the WHATWG URL global.
type ParsedUrl = {
  protocol: string;
  hostname: string;
  username: string;
  password: string;
  port: string;
  pathname: string;
  searchParams: { get(name: string): string | null };
};
declare const URL: new (input: string) => ParsedUrl;

export const ATLASSIAN_ROVO_MCP_V2_URL = "https://mcp.atlassian.com/v2/mcp";
export const ATLASSIAN_ROVO_MCP_HOST = "mcp.atlassian.com";

export type AtlassianMcpEndpointVersion = "v2" | "v1" | "unknown";

const ATLASSIAN_CONNECTION_NAME = /\b(?:atlassian|jira|rovo)\b/i;
const EMBEDDED_URL = /https:\/\/[^\s"'<>]+/gi;

function parseAtlassianUrl(value: string): ParsedUrl | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  let url: ParsedUrl;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  if (url.username || url.password) return undefined;
  if (url.port && url.port !== "443") return undefined;
  if (url.hostname.toLowerCase() !== ATLASSIAN_ROVO_MCP_HOST) return undefined;
  return url;
}

/** Whether a server URL is Atlassian's hosted Rovo MCP server (any endpoint version). */
export function isAtlassianMcpServerUrl(value: string): boolean {
  return parseAtlassianUrl(value) !== undefined;
}

/** Which Rovo MCP endpoint generation a server URL names. */
export function atlassianMcpEndpointVersion(value: string): AtlassianMcpEndpointVersion {
  const url = parseAtlassianUrl(value);
  if (!url) return "unknown";
  const firstSegment = url.pathname.split("/").find((segment: string) => segment.length > 0)?.toLowerCase();
  if (firstSegment === "v2") return "v2";
  if (firstSegment === "v1" || firstSegment === "sse" || firstSegment === "mcp") return "v1";
  return "unknown";
}

/** The minimal connection shape Atlassian recognition needs. */
export interface AtlassianMcpConnectionCandidate {
  enabled: boolean;
  displayName?: string;
  serverUrl?: string;
  stdio?: { args: readonly string[] };
}

/**
 * The Atlassian server URL a connection reaches: its own server URL, or the
 * URL a local proxy (for example `mcp-remote https://mcp.atlassian.com/v2/sse`)
 * forwards to.
 */
export function atlassianMcpConnectionUrl(
  connection: Pick<AtlassianMcpConnectionCandidate, "serverUrl" | "stdio">,
): string | undefined {
  if (typeof connection.serverUrl === "string" && isAtlassianMcpServerUrl(connection.serverUrl)) {
    return connection.serverUrl.trim();
  }
  for (const arg of connection.stdio?.args ?? []) {
    for (const match of arg.matchAll(EMBEDDED_URL)) {
      if (isAtlassianMcpServerUrl(match[0])) return match[0];
    }
  }
  return undefined;
}

/**
 * Whether an enabled connection is an Atlassian Rovo MCP connection.
 *
 * A remote connection counts only when its server is Atlassian's: a name that
 * says "Jira" on someone else's server does not make it Atlassian. A local
 * (stdio) connection counts when it proxies to Atlassian's server, or when
 * the operator named it Atlassian, Jira, or Rovo.
 */
export function isAtlassianMcpConnection(connection: AtlassianMcpConnectionCandidate): boolean {
  if (!connection.enabled) return false;
  if (atlassianMcpConnectionUrl(connection) !== undefined) return true;
  const remoteUrl = typeof connection.serverUrl === "string" ? connection.serverUrl.trim() : "";
  if (remoteUrl.length > 0) return false;
  return connection.stdio !== undefined && ATLASSIAN_CONNECTION_NAME.test(connection.displayName ?? "");
}

/**
 * Whether Settings should ask the operator to move a connection to the v2
 * endpoint: a configured, enabled Atlassian connection whose server (or the
 * server its local proxy forwards to) is a retiring v1 endpoint. Reads only
 * the connection's address, never its credentials.
 */
export function atlassianMcpConnectionUsesV1Endpoint(
  connection: AtlassianMcpConnectionCandidate & { configured: boolean },
): boolean {
  if (!connection.configured || !isAtlassianMcpConnection(connection)) return false;
  const url = atlassianMcpConnectionUrl(connection);
  return url !== undefined && atlassianMcpEndpointVersion(url) === "v1";
}
