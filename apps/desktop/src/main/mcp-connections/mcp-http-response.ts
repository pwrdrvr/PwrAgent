import type { JSONRPCMessage, JSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import { loadedMcpTypes } from "./mcp-sdk";

export class McpHttpResponseError extends Error {}

type Reply = Exclude<JSONRPCMessage, { method: string }>;

// Bound the whole POST response, including comments and intermediate progress.
// The connection RPC carrying the response back to a caller is also bounded.
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

/**
 * An SSE line can span arbitrary network chunks. Search only new characters,
 * remember CR at the chunk boundary, and join data fields once per event.
 */
class EventData {
  private tail = "";
  private afterCr = false;
  private fields: string[] = [];

  *push(chunk: string): Generator<string> {
    let start = 0;
    for (let i = 0; i < chunk.length; i += 1) {
      const char = chunk[i];
      if (this.afterCr) {
        this.afterCr = false;
        if (char === "\n") {
          start = i + 1;
          continue;
        }
      }
      if (char !== "\r" && char !== "\n") continue;
      this.afterCr = char === "\r";
      const line = this.tail + chunk.slice(start, i);
      this.tail = "";
      start = i + 1;
      if (!line) {
        const data = this.fields.join("\n");
        this.fields = [];
        if (data) yield data;
      } else if (line.startsWith("data:")) {
        this.fields.push(line.slice(line[5] === " " ? 6 : 5));
      } else if (line === "data") {
        this.fields.push("");
      }
      // Comments, event ids and retry instructions never cause another POST.
    }
    this.tail += chunk.slice(start);
  }
}

function envelope(text: string, request: JSONRPCRequest): JSONRPCMessage {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new McpHttpResponseError("Invalid JSON from the MCP endpoint.");
  }
  // A preflight error can omit the id. It belongs to this POST alone.
  if (value && typeof value === "object" && "error" in value && !("method" in value)
    && (!("id" in value) || value.id === null)) {
    value = { ...value, id: request.id };
  }
  const parsed = loadedMcpTypes().JSONRPCMessageSchema.safeParse(value);
  if (!parsed.success) throw new McpHttpResponseError("Invalid MCP response.");
  return parsed.data;
}

/** The request owns its stream. Never feed another request's reply or progress into the SDK. */
export async function readMcpHttpResponse(
  response: Response,
  request: JSONRPCRequest,
  signal: AbortSignal,
  notify?: (message: JSONRPCMessage) => void,
): Promise<Reply> {
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const events = type === "text/event-stream" ? new EventData() : undefined;
  const reader = response.body?.getReader();
  if (!reader) throw new McpHttpResponseError("Missing MCP response body.");
  const cancel = (): void => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let json = "";
  try {
    if (response.ok && !events && type !== "application/json") throw new McpHttpResponseError("Unexpected MCP response type.");
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      bytes += value?.byteLength ?? 0;
      if (bytes > MAX_RESPONSE_BYTES) throw new McpHttpResponseError("The MCP HTTP response exceeds the size limit.");
      const text = decoder.decode(value, { stream: !done });
      if (!events) json += text;
      for (const data of events ? events.push(text) : done ? [json] : []) {
        const message = envelope(data, request);
        if (!("method" in message)) {
          if (message.id !== request.id) throw new McpHttpResponseError("Mismatched MCP response id.");
          return message;
        }
        if (!events || "id" in message) throw new McpHttpResponseError("Unexpected request on an MCP HTTP response.");
        const token = request.params?._meta?.progressToken;
        if (message.method === "notifications/progress" && token !== undefined && message.params?.progressToken === token) {
          notify?.(message);
        }
      }
      if (done) throw new McpHttpResponseError("MCP stream ended without a result.");
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
