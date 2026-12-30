import type { FetchLike, Transport, TransportSendOptions } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, JSONRPCRequest, RequestId, Result } from "@modelcontextprotocol/sdk/types.js";
import { mcpDiscoveryContext, mcpRequestSignalContext } from "./mcp-discovery";
import { McpHttpResponseError, readMcpHttpResponse } from "./mcp-http-response";
import { isMcpRoutingHeader, McpRoutingError, mcpRoutingHeaders, type McpHeaderBinding } from "./mcp-http-routing";
import { MCP_MODERN_VERSION, modernMcpError, modernMcpMetadata, modernServer } from "./mcp-modern-protocol";
import { McpReauthorizationRequiredError } from "./mcp-oauth-session-coordinator";
import { mcpTypes } from "./mcp-sdk";

type Discovery =
  | { kind: "modern"; result: Result }
  | { kind: "legacy" }
  | { kind: "invalid"; status: number }
  | { kind: "rejected"; status: number; challenge?: string };

function post(
  url: URL,
  fetchFn: FetchLike,
  request: JSONRPCRequest,
  signal: AbortSignal,
  bindings?: readonly McpHeaderBinding[],
  extraHeaders?: Readonly<Record<string, string>>,
): Promise<Response> {
  signal.throwIfAborted();
  const headers = mcpRoutingHeaders(request, bindings);
  headers.set("MCP-Protocol-Version", MCP_MODERN_VERSION);
  for (const [name, value] of Object.entries(extraHeaders ?? {})) {
    if (!isMcpRoutingHeader(name)) headers.set(name, value);
  }
  return fetchFn(url, { method: "POST", headers, body: JSON.stringify(request), signal });
}

/**
 * Only discovery can select the legacy handshake. A failed call, malformed
 * result or authentication challenge must never replay a tool on another wire.
 */
export async function discoverMcpHttp(
  url: URL,
  fetchFn: FetchLike,
  clientInfo: { name: string; version: string },
  signal: AbortSignal,
  extraHeaders?: Readonly<Record<string, string>>,
): Promise<Discovery> {
  const { McpError, SUPPORTED_PROTOCOL_VERSIONS } = await mcpTypes.load();
  const request: JSONRPCRequest = {
    jsonrpc: "2.0", id: "pwragent-discover", method: "server/discover",
    params: { _meta: modernMcpMetadata(clientInfo) },
  };
  const response = await post(url, fetchFn, request, signal, undefined, extraHeaders);
  const { status } = response;
  const legacyStatus = status === 400 || status === 404 || status === 405;
  if (!response.ok && !legacyStatus) {
    void response.body?.cancel().catch(() => undefined);
    return { kind: "rejected", status, challenge: response.headers.get("www-authenticate") ?? undefined };
  }
  const reply = await readMcpHttpResponse(response, request, signal).catch((error: unknown) => {
    signal.throwIfAborted();
    if (legacyStatus) return undefined;
    if (error instanceof McpHttpResponseError) return null;
    throw error;
  });
  if (reply === undefined) return { kind: "legacy" };
  if (!reply) return { kind: "invalid", status };
  if ("error" in reply) {
    const { code, data } = reply.error;
    if (code === -32022 && data && typeof data === "object" && "supported" in data
      && Array.isArray(data.supported) && !data.supported.includes(MCP_MODERN_VERSION)
      && data.supported.some((version) => SUPPORTED_PROTOCOL_VERSIONS.includes(version))) {
      return { kind: "legacy" };
    }
    if (modernMcpError(code) || (status === 404 && code === -32601)) {
      throw new McpError(code, "The server rejected MCP discovery.");
    }
    return { kind: "legacy" };
  }
  if (!response.ok || !modernServer(reply.result)) {
    return { kind: "invalid", status };
  }
  return { kind: "modern", result: reply.result };
}

/**
 * One server, independent POST responses. This revision has no session id,
 * background GET, resume token or DELETE. The SDK's cancellation notification
 * stays local and aborts just the corresponding fetch and response reader.
 */
export class McpModernHttpTransport implements Transport {
  onclose?: Transport["onclose"];
  onerror?: Transport["onerror"];
  onmessage?: Transport["onmessage"];
  private readonly requests = new Map<RequestId, AbortController>();
  private closed = false;

  constructor(
    private readonly url: URL,
    private readonly fetchFn: FetchLike,
    readonly discovery: Result,
  ) {}

  async start(): Promise<void> {
    if (this.closed) throw new Error("The MCP HTTP transport is closed.");
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const request of this.requests.values()) request.abort();
    this.requests.clear();
    this.onclose?.();
  }

  async send(message: JSONRPCMessage, _options?: TransportSendOptions, bindings?: readonly McpHeaderBinding[]): Promise<void> {
    if (this.closed) throw new Error("The MCP HTTP transport is closed.");
    if (!("method" in message)) throw new Error("Unexpected MCP response from the client.");
    if (!("id" in message)) {
      const id = message.params?.requestId;
      if (message.method === "notifications/cancelled" && (typeof id === "number" || typeof id === "string")) {
        this.requests.get(id)?.abort();
      }
      return;
    }
    const { id } = message;
    if (this.requests.has(id)) throw new Error("Duplicate active MCP request id.");
    const controller = new AbortController();
    const caller = mcpDiscoveryContext.getStore()?.signal ?? mcpRequestSignalContext.getStore();
    const signal = caller ? AbortSignal.any([controller.signal, caller]) : controller.signal;
    this.requests.set(id, controller);
    try {
      const response = await post(this.url, this.fetchFn, message, signal, bindings);
      const reply = await readMcpHttpResponse(response, message, signal, (entry) => this.onmessage?.(entry))
        .catch((error: unknown) => {
          if (response.ok || signal.aborted) throw error;
          throw new McpHttpResponseError(`The MCP endpoint rejected the request (HTTP ${response.status}).`);
        });
      signal.throwIfAborted();
      if (!response.ok && !("error" in reply)) throw new McpHttpResponseError("Unexpected MCP result on a failed HTTP request.");
      this.onmessage?.(reply);
    } catch (error) {
      // Cancellation already retired this id. The coordinator requires its
      // own typed error to gate reauthorization, never an upstream RPC code.
      if (signal.aborted || error instanceof McpReauthorizationRequiredError) throw error;
      // The v1 SDK retains both callbacks when send rejects. Complete a
      // failed POST by id so a pooled session does not accumulate handlers.
      // Only our own protocol diagnostics can cross the gateway.
      this.onmessage?.({ jsonrpc: "2.0", id, error: {
        code: error instanceof McpRoutingError ? -32602 : -32603,
        message: error instanceof McpRoutingError || error instanceof McpHttpResponseError
          ? error.message : "The MCP HTTP request failed.",
      } });
    } finally {
      this.requests.delete(id);
    }
  }
}
