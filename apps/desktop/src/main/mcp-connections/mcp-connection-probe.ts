import type { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ProbeMcpConnectionResponse } from "@pwragent/shared/contracts/mcp-connections";
import { MCP_CONNECTION_PROBE_TIMEOUT_MS } from "./mcp-connection-timeouts";
import { GITHUB_MCP_PUBLIC_HOST, githubMcpServerUrlHost } from "@pwragent/shared/github-mcp";
import { isMcpIpcUrl } from "@pwragent/shared/mcp-ipc-url";
import { usableRemoteMcpDisplayName } from "@pwragent/shared/mcp-paste-parser";
import { createMcpIpcTransport } from "./mcp-ipc-http";
import { McpHttpResponseError, readMcpHttpResponse } from "./mcp-http-response";
import { discoverMcpHttp } from "./mcp-modern-http";
import { MCP_MODERN_VERSION, modernMcpError, modernServer } from "./mcp-modern-protocol";
import { isMcpError, isStreamableHttpError, mcpClient, mcpClientAuth } from "./mcp-sdk";

type ServerInfo = { title?: unknown; name?: unknown };

/**
 * A server's own name for itself, from initialize's `serverInfo`: its title,
 * else its name, cleaned for display. Absent when neither is usable.
 */
export function mcpServerInfoDisplayName(info: ServerInfo | undefined): string | undefined {
  return usableRemoteMcpDisplayName(info?.title) ?? usableRemoteMcpDisplayName(info?.name);
}

async function probeIpc(serverUrl: string, executable?: string): Promise<ProbeMcpConnectionResponse> {
  const { Client } = await mcpClient.load();
  let transport: StreamableHTTPClientTransport;
  try {
    transport = await createMcpIpcTransport(serverUrl, { executable });
  } catch (error) {
    return { ok: false, problem: "not_a_url", message: error instanceof Error ? error.message : String(error) };
  }
  const client = new Client({ name: "PwrAgent", version: "probe" }, { capabilities: {} });
  const signal = AbortSignal.timeout(MCP_CONNECTION_PROBE_TIMEOUT_MS);
  const abort = (): void => { void transport.close().catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    await client.connect(transport, { signal, timeout: MCP_CONNECTION_PROBE_TIMEOUT_MS });
    return {
      ok: true, serverUrl, authMode: "none", serverName: mcpServerInfoDisplayName(client.getServerVersion()),
    };
  } catch (error) {
    if (isStreamableHttpError(error) && error.code === 401) {
      return { ok: true, serverUrl, authMode: "none", needsIpcBearer: true };
    }
    return {
      ok: false, problem: "unreachable",
      message: `Local HTTP MCP connection failed. Approve access in the server app if required; browser OAuth is unavailable for IPC. ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    signal.removeEventListener("abort", abort);
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  }
}

/**
 * Words that begin a stdio MCP server command rather than a URL.
 *
 * Most servers an operator has already run are launched this way, and the
 * managed gateway cannot host one: it holds OAuth credentials for a remote
 * endpoint. Recognizing the shape lets the screen say where that server
 * belongs instead of reporting an OAuth discovery failure for it.
 */
const STDIO_COMMAND_HEADS = new Set([
  "npx",
  "node",
  "bunx",
  "bun",
  "deno",
  "uv",
  "uvx",
  "python",
  "python3",
  "pipx",
  "docker",
  "cargo",
  "go",
  "sh",
  "bash",
  "cmd",
  "pwsh",
  "powershell",
]);

function looksLikeStdioCommand(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const head = trimmed.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  if (STDIO_COMMAND_HEADS.has(head)) return true;
  // A bare path with arguments is a command line too: `./server --port 3000`.
  return /\s-{1,2}\w/.test(trimmed) && !/^https?:\/\//i.test(trimmed);
}

function parseProbeUrl(value: string): URL | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (!url.hostname) return undefined;
  return url;
}

/**
 * Whether `normalizeMcpServerUrl` would accept this address.
 *
 * The two-step flow is only worth having if Check is authoritative: a probe
 * that reports success for an address `create` then refuses replaces one
 * confusing failure with two. Plain `http:` is the case that reaches here --
 * discovery can succeed over it, and the registry still rejects it.
 */
function isStorableProbeUrl(url: URL): boolean {
  if (url.protocol === "https:") return true;
  return url.hostname === "127.0.0.1"
    || url.hostname === "localhost"
    || url.hostname === "[::1]";
}

type InitializeProbe =
  | { kind: "mcp"; serverName?: string }
  | { kind: "oauth_challenge"; scheme?: string; status: number }
  | { kind: "not_mcp" }
  | { kind: "incompatible_protocol"; message: string }
  | { kind: "unreachable"; detail: string };

/**
 * Use the same discovery request as the gateway. An older server still
 * gets its initialize probe within the original deadline.
 *
 * This is the one question that separates "wrong URL" from "right URL, auth
 * PwrAgent cannot hold". A 401 means it is an MCP server behind auth; a
 * JSON-RPC result means it is an MCP server that wanted no auth at all; HTML
 * or a 404 means it is not one.
 */
async function probeInitialize(
  url: URL,
  fetchFn: FetchLike,
  extraHeaders?: Readonly<Record<string, string>>,
): Promise<InitializeProbe> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    MCP_CONNECTION_PROBE_TIMEOUT_MS,
  );
  try {
    const clientInfo = { name: "PwrAgent", version: "probe" };
    const discovery = await discoverMcpHttp(url, fetchFn, clientInfo, controller.signal, extraHeaders);
    if (discovery.kind === "modern") {
      return { kind: "mcp", serverName: mcpServerInfoDisplayName(modernServer(discovery.result)?.info) };
    }
    if (discovery.kind === "rejected") {
      const { status, challenge } = discovery;
      if (status !== 401 && status !== 403) return { kind: "not_mcp" };
      return { kind: "oauth_challenge", status, scheme: challenge?.split(/[\s,]/, 1)[0]?.toLowerCase() };
    }
    controller.signal.throwIfAborted();
    const initialize = {
      jsonrpc: "2.0" as const, id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
    };
    const response = await fetchFn(url, {
      method: "POST",
      headers: {
        ...extraHeaders,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(initialize),
      signal: controller.signal,
    });
    if (!response.ok) void response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403) {
      const challenge = response.headers.get("www-authenticate") ?? undefined;
      return {
        kind: "oauth_challenge",
        scheme: challenge?.split(/[\s,]/, 1)[0]?.toLowerCase(),
        status: response.status,
      };
    }
    if (!response.ok) return { kind: "not_mcp" };
    const reply = await readMcpHttpResponse(response, initialize, controller.signal);
    if ("error" in reply) return { kind: "not_mcp" };
    return { kind: "mcp", serverName: mcpServerInfoDisplayName(reply.result.serverInfo as ServerInfo | undefined) };
  } catch (error) {
    if (isMcpError(error) && (modernMcpError(error.code) || error.code === -32601)) {
      const message = error.code === -32022
        ? `The server rejected MCP ${MCP_MODERN_VERSION} and offered no compatible version.`
        : error.code === -32021 ? "The server requires an MCP capability this client does not offer."
        : error.code === -32020 ? "The server rejected the MCP discovery headers."
        : "The server did not recognize the MCP discovery request.";
      return { kind: "incompatible_protocol", message };
    }
    if (error instanceof McpHttpResponseError) return { kind: "not_mcp" };
    return {
      kind: "unreachable",
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Decide whether the gateway can hold this endpoint, without writing a record.
 *
 * OAuth discovery is the authoritative check, because it is exactly what
 * `authorize` will run. The initialize probe only exists to explain a
 * discovery failure in terms the operator can act on.
 */
export async function probeMcpConnectionUrl(
  serverUrl: string,
  fetchFn: FetchLike,
  options: { ipcExecutable?: string; headers?: Readonly<Record<string, string>> } = {},
): Promise<ProbeMcpConnectionResponse> {
  if (isMcpIpcUrl(serverUrl)) return await probeIpc(serverUrl.trim(), options.ipcExecutable);
  if (looksLikeStdioCommand(serverUrl)) {
    return {
      ok: false,
      problem: "looks_like_stdio",
      message:
        "That is a command, not a URL. Add it as a local command instead; a person sets those up in Settings → Plugins & MCPs.",
    };
  }
  const githubHost = githubMcpServerUrlHost(serverUrl);
  if (githubHost) {
    // Discovery finds GitHub's sign-in server, which has no dynamic client
    // registration, and a bearer header is not something a Server URL
    // connection can send. The GitHub option signs in with gh or a token.
    return {
      ok: false,
      problem: "github_server",
      githubHost,
      message: githubHost === GITHUB_MCP_PUBLIC_HOST
        ? "That is GitHub's MCP server. A person sets it up with the GitHub option in Settings → Plugins & MCPs, which signs in with the GitHub CLI or a token."
        : `That is GitHub's MCP server for ${githubHost}. Set it up as GitHub Enterprise, which signs in with gh for ${githubHost} or a token.`,
    };
  }
  const url = parseProbeUrl(serverUrl);
  if (!url) {
    return {
      ok: false,
      problem: "not_a_url",
      message: "Enter an https:// address for a remote MCP server.",
    };
  }
  if (!isStorableProbeUrl(url)) {
    return {
      ok: false,
      problem: "not_a_url",
      message: `PwrAgent only stores MCP servers reached over HTTPS, so ${url.host} cannot be added over plain http.`,
    };
  }

  const hasHeaders = Boolean(options.headers && Object.keys(options.headers).length > 0);
  if (hasHeaders) {
    const initialize = await probeInitialize(url, fetchFn, options.headers);
    if (initialize.kind === "incompatible_protocol") return { ok: false, problem: initialize.kind, message: initialize.message };
    if (initialize.kind === "mcp") {
      return {
        ok: true,
        serverUrl: url.href,
        authMode: "none",
        headersAccepted: true,
        ...(initialize.serverName ? { serverName: initialize.serverName } : {}),
      };
    }
    if (initialize.kind === "unreachable") {
      return {
        ok: false,
        problem: "unreachable",
        message: `PwrAgent could not reach ${url.host}. Check the address and that the server is running.`,
      };
    }
    if (initialize.kind === "not_mcp") {
      return {
        ok: false,
        problem: "not_mcp",
        message: `${url.host} answered, but not as an MCP server. Check that the address includes the server's MCP path.`,
      };
    }
    // Headers were sent and rejected (401/403). Fall through to OAuth discovery
    // in case the server uses OAuth alongside extra headers; otherwise report.
  }

  try {
    const { discoverOAuthServerInfo } = await mcpClientAuth.load();
    const discovered = await discoverOAuthServerInfo(url, { fetchFn });
    const serverName = usableRemoteMcpDisplayName(discovered.resourceMetadata?.resource_name);
    const hasRegistrationEndpoint = Boolean(
      discovered.authorizationServerMetadata?.registration_endpoint,
    );
    const issuer = discovered.authorizationServerMetadata?.issuer
      ?? (typeof discovered.authorizationServerUrl === "string"
        ? discovered.authorizationServerUrl
        : undefined);
    return {
      ok: true,
      serverUrl: url.href,
      authMode: "oauth",
      ...(serverName ? { serverName } : {}),
      ...(issuer ? { issuer } : {}),
      ...(!hasRegistrationEndpoint ? { requiresCustomOAuthClient: true } : {}),
    };
  } catch {
    // Discovery failing is not yet an answer: the initialize probe below
    // decides whether the address is wrong, unreachable, open, or header-authenticated.
  }

  if (hasHeaders) {
    return {
      ok: false,
      problem: "unsupported_auth",
      message: `${url.host} rejected the configured HTTP headers. Check your token or API key and try again.`,
    };
  }

  const initialize = await probeInitialize(url, fetchFn);
  if (initialize.kind === "incompatible_protocol") return { ok: false, problem: initialize.kind, message: initialize.message };
  if (initialize.kind === "unreachable") {
    return {
      ok: false,
      problem: "unreachable",
      message: `PwrAgent could not reach ${url.host}. Check the address and that the server is running.`,
    };
  }
  if (initialize.kind === "not_mcp") {
    return {
      ok: false,
      problem: "not_mcp",
      message: `${url.host} answered, but not as an MCP server. Check that the address includes the server's MCP path.`,
    };
  }
  if (initialize.kind === "oauth_challenge") {
    // Protected endpoint with no OAuth discovery: guide the operator to add
    // static/secret HTTP headers (e.g. Authorization: Bearer or X-API-Key).
    return {
      ok: true,
      serverUrl: url.href,
      authMode: "none",
      requiresHeaders: true,
      httpStatus: initialize.status,
    };
  }
  return {
    ok: true,
    serverUrl: url.href,
    authMode: "none",
    ...(initialize.serverName ? { serverName: initialize.serverName } : {}),
  };
}
