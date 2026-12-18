import { randomUUID } from "node:crypto";

export const MAX_ACP_MCP_BRIDGE_CONNECTIONS = 16;
export const MAX_ACP_MCP_BRIDGE_MESSAGE_BYTES = 8 * 1024 * 1024;
const MCP_DISCONNECT_TIMEOUT_MS = 5_000;

export type AcpMcpBridgeEndpoint = {
  serverId: string;
  url: string;
  headers?: Record<string, string>;
};

export type AcpMcpBridgeFetch = (
  url: string,
  init: {
    method: "POST" | "DELETE";
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

type BridgeConnection = {
  connectionId: string;
  sessionId?: string;
  endpoint: AcpMcpBridgeEndpoint;
  mcpSessionId?: string;
  protocolVersion?: string;
  handshakeChain: Promise<void>;
  activeControllers: Set<AbortController>;
};

export type AcpMcpBridgeOptions = {
  resolveEndpoint: (params: {
    sessionId?: string;
    serverId: string;
  }) => AcpMcpBridgeEndpoint | undefined;
  fetch?: AcpMcpBridgeFetch;
  maxConnections?: number;
  maxMessageBytes?: number;
};

/**
 * Bridges ACP MCP-over-ACP client requests (`mcp/connect`, `mcp/message`,
 * `mcp/disconnect`) to PwrAgent's local loopback Streamable HTTP MCP servers.
 *
 * Only loopback endpoints (`127.0.0.1`, `localhost`, `::1`) are accepted.
 * Initial requests on a connection serialize until `protocolVersion` is
 * negotiated; subsequent calls run concurrently and can be cancelled cleanly
 * when a session stops or closes.
 */
export class AcpMcpBridge {
  private readonly connections = new Map<string, BridgeConnection>();
  private readonly fetcher: AcpMcpBridgeFetch;
  private readonly maxConnections: number;
  private readonly maxMessageBytes: number;

  constructor(private readonly options: AcpMcpBridgeOptions) {
    this.maxConnections = options.maxConnections ?? MAX_ACP_MCP_BRIDGE_CONNECTIONS;
    this.maxMessageBytes = options.maxMessageBytes ?? MAX_ACP_MCP_BRIDGE_MESSAGE_BYTES;
    this.fetcher =
      options.fetch
      ?? (async (url, init) => {
        const response = await globalThis.fetch(url, init);
        return {
          ok: response.ok,
          status: response.status,
          headers: response.headers,
          text: () => response.text(),
        };
      });
  }

  connect(params: { sessionId?: string; serverId: string }): { connectionId: string } {
    if (this.connections.size >= this.maxConnections) {
      throw new Error("MCP-over-ACP connection limit exceeded");
    }
    const endpoint = this.options.resolveEndpoint(params);
    if (!endpoint) {
      throw new Error(`Unknown MCP-over-ACP server: ${params.serverId}`);
    }
    assertLoopbackHttpUrl(endpoint.url);
    const connectionId = `acp-mcp-${randomUUID()}`;
    this.connections.set(connectionId, {
      connectionId,
      sessionId: params.sessionId,
      endpoint,
      handshakeChain: Promise.resolve(),
      activeControllers: new Set(),
    });
    return { connectionId };
  }

  async sendMessage(params: {
    connectionId: string;
    message: Record<string, unknown>;
  }): Promise<unknown> {
    const connection = this.connections.get(params.connectionId);
    if (!connection) {
      throw new Error(`Unknown MCP-over-ACP connection: ${params.connectionId}`);
    }
    const serialized = JSON.stringify(params.message);
    if (Buffer.byteLength(serialized, "utf8") > this.maxMessageBytes) {
      throw new Error("MCP-over-ACP message exceeds maximum byte limit");
    }

    const execute = async (): Promise<unknown> => {
      if (!this.connections.has(params.connectionId)) {
        throw new Error(`MCP-over-ACP connection disconnected: ${params.connectionId}`);
      }
      const controller = new AbortController();
      connection.activeControllers.add(controller);
      try {
        const headers: Record<string, string> = {
          ...(connection.endpoint.headers ?? {}),
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(connection.mcpSessionId ? { "mcp-session-id": connection.mcpSessionId } : {}),
          ...(connection.protocolVersion ? { "mcp-protocol-version": connection.protocolVersion } : {}),
        };
        const response = await this.fetcher(connection.endpoint.url, {
          method: "POST",
          headers,
          body: serialized,
          signal: controller.signal,
        });
        const sessionHeader = response.headers.get("mcp-session-id");
        if (sessionHeader) {
          connection.mcpSessionId = sessionHeader;
        }
        const rawBody = await response.text();
        if (Buffer.byteLength(rawBody, "utf8") > this.maxMessageBytes) {
          throw new Error("MCP-over-ACP response exceeds maximum byte limit");
        }
        if (!response.ok) {
          throw new Error(`MCP-over-ACP HTTP ${response.status}: ${rawBody.slice(0, 300)}`);
        }
        if (!rawBody.trim()) {
          return {};
        }
        const parsed = parseMcpHttpBody(rawBody);
        if (
          params.message.method === "initialize"
          && parsed
          && typeof parsed === "object"
          && "result" in parsed
        ) {
          const result = (parsed as { result?: { protocolVersion?: unknown } }).result;
          if (typeof result?.protocolVersion === "string" && result.protocolVersion.trim()) {
            connection.protocolVersion = result.protocolVersion.trim();
          }
        }
        return parsed;
      } finally {
        connection.activeControllers.delete(controller);
      }
    };

    // Serialize until protocolVersion is negotiated, then allow concurrent calls.
    if (!connection.protocolVersion) {
      const resultPromise = connection.handshakeChain.then(execute, execute);
      connection.handshakeChain = resultPromise.then(() => undefined, () => undefined);
      return await resultPromise;
    }
    return await execute();
  }

  async disconnect(params: { connectionId: string }): Promise<void> {
    const connection = this.connections.get(params.connectionId);
    if (!connection) {
      return;
    }
    this.connections.delete(params.connectionId);
    for (const controller of connection.activeControllers) {
      controller.abort();
    }
    connection.activeControllers.clear();

    if (!connection.mcpSessionId) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MCP_DISCONNECT_TIMEOUT_MS);
    timer.unref?.();
    try {
      await this.fetcher(connection.endpoint.url, {
        method: "DELETE",
        headers: {
          ...(connection.endpoint.headers ?? {}),
          "mcp-session-id": connection.mcpSessionId,
          ...(connection.protocolVersion ? { "mcp-protocol-version": connection.protocolVersion } : {}),
        },
        signal: controller.signal,
      });
    } catch {
      // Best-effort upstream DELETE teardown; local connection is already removed.
    } finally {
      clearTimeout(timer);
    }
  }

  stopSessionCalls(sessionId: string): void {
    for (const connection of this.connections.values()) {
      if (connection.sessionId !== sessionId) continue;
      for (const controller of connection.activeControllers) {
        controller.abort();
      }
    }
  }

  async disposeSession(sessionId: string): Promise<void> {
    const ids = [...this.connections.values()]
      .filter((connection) => connection.sessionId === sessionId)
      .map((connection) => connection.connectionId);
    await Promise.all(ids.map((connectionId) => this.disconnect({ connectionId })));
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.connections.keys()];
    await Promise.all(ids.map((connectionId) => this.disconnect({ connectionId })));
  }
}

function assertLoopbackHttpUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid MCP-over-ACP URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported MCP-over-ACP URL protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === "localhost"
    || host === "127.0.0.1"
    || host === "::1"
    || host === "[::1]"
    || host.endsWith(".localhost");
  if (!isLoopback) {
    throw new Error(`MCP-over-ACP endpoint must be loopback: ${host}`);
  }
}

function parseMcpHttpBody(body: string): unknown {
  const trimmed = body.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed);
  }
  // Streamable HTTP may return SSE (`data: {...}\n\n`). Extract the last JSON data event.
  const lines = trimmed.split(/\r?\n/);
  let lastJson: unknown = {};
  for (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      lastJson = JSON.parse(payload);
    } catch {
      // Ignore non-JSON SSE keepalives.
    }
  }
  return lastJson;
}
