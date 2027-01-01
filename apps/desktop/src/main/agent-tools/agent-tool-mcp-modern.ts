import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import type { JSONRPCErrorResponse, RequestId } from "@modelcontextprotocol/sdk/types.js";

export const MODERN_MCP_VERSION = "2026-07-28";
const MCP_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const MCP_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
export const MCP_IDEMPOTENCY_KEY = "com.pwrdrvr.pwragent/idempotencyKey";

export const AGENT_MCP_SERVER_INFO = { name: PWRAGENT_TOOL_NAMESPACE, version: "1.0.0" };

const methods = new Set([
  "server/discover", "ping", "tools/list", "tools/call",
  "resources/list", "resources/templates/list", "resources/read", "skills/list", "skills/get",
]);

type RequestCheck = { kind: "legacy" } | { kind: "modern" }
  | { kind: "error"; status: 400 | 404; response: JSONRPCErrorResponse };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function metaFor(body: Record<string, unknown>): Record<string, unknown> {
  return record(body.params) && record(body.params._meta) ? body.params._meta : {};
}

function modernBody(value: unknown): boolean {
  if (!record(value)) return false;
  const meta = metaFor(value);
  return value.method === "server/discover" || Object.hasOwn(meta, MCP_PROTOCOL_VERSION)
    || Object.hasOwn(meta, MCP_CLIENT_CAPABILITIES);
}

function matchesName(header: string | null, value: string): boolean {
  if (header === null) return false;
  if (header.startsWith("=?base64?") && header.endsWith("?=")) {
    // Compare canonical encodings. Buffer's permissive decoder otherwise
    // accepts misplaced padding, non-base64 bytes and truncated input.
    const utf8 = Buffer.from(value, "utf8");
    return utf8.toString("utf8") === value && header === "=?base64?" + utf8.toString("base64") + "?=";
  }
  return header === value && /^[\t\x20-\x7e]*$/.test(value) && value.trim() === value;
}

function error(
  id: RequestId | undefined, code: number, message: string, data?: unknown,
): Extract<RequestCheck, { kind: "error" }> {
  return {
    kind: "error",
    status: code === -32601 ? 404 : 400,
    response: { jsonrpc: "2.0", ...(id !== undefined ? { id } : {}), error: { code, message, ...(data ? { data } : {}) } },
  };
}

/** Check each request independently, including a direct call without discovery.
 * Only HTTP mirrors routing fields in headers. No caller identity comes from
 * those headers or from a client's self-reported metadata. */
export function checkAgentMcpRequest(
  body: unknown, legacyVersions: readonly string[], headers?: Headers,
): RequestCheck {
  const version = headers?.get("Mcp-Protocol-Version");
  const modernHeader = version != null ? !legacyVersions.includes(version) : headers?.has("Mcp-Method");
  if (!modernHeader && !(Array.isArray(body) ? body.some(modernBody) : modernBody(body))) return { kind: "legacy" };
  // A failed POST parse has no value. Even JSON null is a parsed envelope.
  if (body === undefined) return error(undefined, -32700, "Parse error.");
  if (!record(body)) return error(undefined, -32600, "Expected a single MCP request.");
  const id = typeof body.id === "string" || (typeof body.id === "number" && Number.isSafeInteger(body.id))
    ? body.id : undefined;
  if (body.jsonrpc !== "2.0" || typeof body.method !== "string" || id === undefined) {
    return error(id, -32600, "Invalid MCP request.");
  }
  const method = body.method;
  const meta = metaFor(body);
  const requested = meta[MCP_PROTOCOL_VERSION];
  if (typeof requested !== "string" || !record(meta[MCP_CLIENT_CAPABILITIES]) || !record(body.params)) {
    return missingMetadata(id);
  }
  if (headers && (version !== requested || headers.get("Mcp-Method") !== method)) {
    return error(id, -32020, "MCP routing headers must match the request.");
  }
  if (requested !== MODERN_MCP_VERSION) {
    return error(id, -32022, "Unsupported protocol version.", {
      supported: [MODERN_MCP_VERSION, ...legacyVersions], requested,
    });
  }
  const params = body.params;
  const field = method === "resources/read" ? "uri" : method === "tools/call" || method === "prompts/get" ? "name" : undefined;
  if (field) {
    const value = params[field];
    if (typeof value !== "string") return error(id, -32602, "Expected a string " + field + ".");
    if (headers && !matchesName(headers.get("Mcp-Name"), value)) {
      return error(id, -32020, "Mcp-Name must match the request.");
    }
  }
  if (!methods.has(method)) return error(id, -32601, "Method not found.");
  // Every supported listing fits on one page. Check before the SDK's
  // string-only cursor schema can turn a bad parameter into an internal error.
  if (method.endsWith("/list") && params.cursor !== undefined) {
    return error(id, -32602, "Invalid cursor.");
  }
  // The SDK validates these two fields while decoding the JSON-RPC envelope.
  // Report bad metadata on just this request, even on a shared stdio stream.
  const progressToken = meta.progressToken;
  if (progressToken !== undefined && typeof progressToken !== "string" && !Number.isSafeInteger(progressToken)) {
    return error(id, -32602, "Invalid progress token.");
  }
  const relatedTask = meta["io.modelcontextprotocol/related-task"];
  if (relatedTask !== undefined && (!record(relatedTask) || typeof relatedTask.taskId !== "string")) {
    return error(id, -32602, "Invalid related task metadata.");
  }
  if (method === "tools/call" && params.arguments !== undefined && !record(params.arguments)) {
    return error(id, -32602, "Expected an arguments object.");
  }
  if (params.inputResponses !== undefined || params.requestState !== undefined || params.task !== undefined) {
    return error(id, -32602, "This server has no pending input or task for this request.");
  }
  return { kind: "modern" };
}

export function missingMetadata(id: RequestId) {
  return error(id, -32602, "MCP requests require protocolVersion and clientCapabilities in params._meta.");
}

export type AgentMcpRequest = { params?: { _meta?: Record<string, unknown> } };

export type McpRetryKeyResolution =
  | { kind: "none" }
  | { kind: "key"; key: string }
  | { kind: "conflict" }
  | { kind: "invalid" };

/** Matches JSON Schema `maxLength: 256` (Unicode code points) and nonblank `pattern: "\\S"`. */
export function isValidMcpIdempotencyKey(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && Array.from(value).length <= 256;
}

/**
 * Resolves an optional retry key from modern MCP `params._meta[MCP_IDEMPOTENCY_KEY]`
 * and/or the tool's `idempotencyKey` argument. Missing keys are allowed so MCP
 * 2026-07-28 clients that omit the optional field (such as Antigravity) can still
 * dispatch receipt-backed mutations with a fresh call ID; explicit malformed or
 * conflicting keys are still rejected.
 */
export function resolveMcpRetryKey(params: {
  modern: boolean;
  supportsRetryKey: boolean;
  metaHasKey: boolean;
  metaKey: unknown;
  argHasKey: boolean;
  argKey: unknown;
}): McpRetryKeyResolution {
  if (!params.modern || !params.supportsRetryKey) {
    return { kind: "none" };
  }
  const hasMeta = params.metaHasKey && params.metaKey !== undefined;
  const hasArg = params.argHasKey && params.argKey !== undefined;
  if (hasMeta && hasArg && params.metaKey !== params.argKey) {
    return { kind: "conflict" };
  }
  if (!hasMeta && !hasArg) {
    return { kind: "none" };
  }
  const key = hasArg ? params.argKey : params.metaKey;
  return isValidMcpIdempotencyKey(key) ? { kind: "key", key } : { kind: "invalid" };
}

export function usesModernMcp(request: AgentMcpRequest): boolean {
  return request.params?._meta?.[MCP_PROTOCOL_VERSION] === MODERN_MCP_VERSION;
}

/** The authenticated catalog can change across turns, even for one bearer. */
export function agentMcpResult<T extends object>(request: AgentMcpRequest, result: T, cacheable = true) {
  if (!usesModernMcp(request)) return result;
  const meta = "_meta" in result && record(result._meta) ? result._meta : {};
  return {
    ...result,
    resultType: "complete",
    ...(cacheable ? { ttlMs: 0, cacheScope: "private" } : {}),
    _meta: { ...meta, "io.modelcontextprotocol/serverInfo": AGENT_MCP_SERVER_INFO },
  };
}
