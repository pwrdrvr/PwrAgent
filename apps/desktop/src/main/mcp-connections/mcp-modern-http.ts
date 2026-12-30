import type { FetchLike, Transport, TransportSendOptions } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, JSONRPCRequest, RequestId, Result } from "@modelcontextprotocol/sdk/types.js";
import { discoveryFailure, mcpDiscoveryContext, mcpRequestSignalContext, McpTransportFailure } from "./mcp-discovery";
import { McpHttpResponseError, readMcpHttpResponse } from "./mcp-http-response";
import { isMcpRoutingHeader, McpRoutingError, mcpRoutingHeaders, type McpHeaderBinding } from "./mcp-http-routing";
import { MCP_MODERN_VERSION, modernMcpError, modernMcpMetadata, modernServer } from "./mcp-modern-protocol";
import { McpReauthorizationRequiredError, type McpOAuthSessionCoordinator } from "./mcp-oauth-session-coordinator";
import { mcpTypes } from "./mcp-sdk";

export type McpHttpSource = FetchLike | Pick<McpOAuthSessionCoordinator, "authorizedFetch" | "credentialGeneration">;

type Discovery =
  | { kind: "modern"; result: Result }
  | { kind: "legacy" }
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
  // Some initialize-first endpoints use another 4xx (notably 422) for
  // JSON-RPC validation. Only a protocol rejection can trigger that retry.
  const inspectValidation = status >= 400 && status < 500 && ![401, 403, 407, 408, 429].includes(status);
  const rejected = (): Discovery => ({ kind: "rejected", status, challenge: response.headers.get("www-authenticate") ?? undefined });
  if (!response.ok && !inspectValidation) {
    void response.body?.cancel().catch(() => undefined);
    return rejected();
  }
  const reply = await readMcpHttpResponse(response, request, signal).catch((error: unknown) => {
    signal.throwIfAborted();
    if (inspectValidation) return undefined;
    throw error;
  });
  if (!reply) return legacyStatus ? { kind: "legacy" } : rejected();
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
    if (!response.ok && !legacyStatus && ![-32600, -32601, -32602].includes(code)) return rejected();
    return { kind: "legacy" };
  }
  if (!response.ok || !modernServer(reply.result)) {
    throw new McpHttpResponseError("Invalid or incompatible MCP discovery result.");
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
    private readonly source: McpHttpSource,
    readonly discovery: Result,
  ) {}

  get credentialGeneration(): number | undefined {
    return typeof this.source === "function" ? undefined : this.source.credentialGeneration;
  }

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

  async send(
    message: JSONRPCMessage, _options?: TransportSendOptions,
    bindings?: readonly McpHeaderBinding[], expectedGeneration?: number,
  ): Promise<void> {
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
    const discovery = mcpDiscoveryContext.getStore();
    const caller = discovery?.signal ?? mcpRequestSignalContext.getStore();
    const signal = caller ? AbortSignal.any([controller.signal, caller]) : controller.signal;
    this.requests.set(id, controller);
    let failedStatus: number | undefined;
    try {
      let sentGeneration: number | undefined;
      const changed = () => new McpRoutingError("The MCP authorization changed. List tools again before calling.");
      const fetchFn = typeof this.source === "function" ? this.source : this.source.authorizedFetch((generation) => {
        // The coordinator may have refreshed in response to a 401. Check
        // each send, including retries, before reusing private routes.
        if (expectedGeneration !== undefined && expectedGeneration !== generation) throw changed();
        sentGeneration = generation;
      });
      const response = await post(this.url, fetchFn, message, signal, bindings);
      if (!response.ok) failedStatus = response.status;
      const reply = await readMcpHttpResponse(response, message, signal, (entry) => this.onmessage?.(entry))
        .catch((error: unknown) => {
          if (response.ok || signal.aborted) throw error;
          throw new McpHttpResponseError(`The MCP endpoint rejected the request (HTTP ${response.status}).`);
        });
      signal.throwIfAborted();
      if (message.method === "tools/list" && "result" in reply && sentGeneration !== undefined
        && (reply.result.cacheScope !== "public" || expectedGeneration !== undefined)) {
        if (sentGeneration !== this.credentialGeneration) throw changed();
        if (discovery) discovery.catalogCredentialGeneration = sentGeneration;
      }
      if (!response.ok && !("error" in reply)) throw new McpHttpResponseError("Unexpected MCP result on a failed HTTP request.");
      if (!response.ok && "error" in reply && message.method === "tools/list") {
        return this.onmessage?.({ jsonrpc: "2.0", id, error: {
          code: reply.error.code, message: "The MCP endpoint rejected the listing.", data: new McpTransportFailure(response.status),
        } });
      }
      this.onmessage?.(reply);
    } catch (error) {
      // Cancellation already retired this id. The coordinator requires its
      // own typed error to gate reauthorization, never an upstream RPC code.
      if (signal.aborted || error instanceof McpReauthorizationRequiredError) throw error;
      // The v1 SDK retains both callbacks when send rejects. Complete a
      // failed POST by id so a pooled session does not accumulate handlers.
      // Only our own protocol diagnostics can cross the gateway.
      const { networkCode } = discoveryFailure(error);
      const diagnostic = failedStatus ? new McpTransportFailure(failedStatus)
        : typeof networkCode === "string" ? new McpTransportFailure(undefined, networkCode) : undefined;
      this.onmessage?.({ jsonrpc: "2.0", id, error: {
        code: error instanceof McpRoutingError ? -32602 : -32603,
        ...(diagnostic ? { data: diagnostic } : {}),
        message: error instanceof McpRoutingError || error instanceof McpHttpResponseError
          ? error.message : "The MCP HTTP request failed.",
      } });
    } finally {
      this.requests.delete(id);
    }
  }
}
