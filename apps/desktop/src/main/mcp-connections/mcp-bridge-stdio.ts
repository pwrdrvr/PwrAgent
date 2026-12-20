import type { Readable, Writable } from "node:stream";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { mcpSharedStdio } from "./mcp-sdk.js";
import { MCP_STDIO_MAX_MESSAGE_BYTES, McpStdioFrameReader } from "./mcp-stdio-frames.js";

/** The SDK wire format and error policy, with the wire limit applied to each line. */
export class BridgeStdioTransport implements Transport {
  onmessage?: Transport["onmessage"];
  onerror?: Transport["onerror"];
  onclose?: Transport["onclose"];
  private started = false;
  private closed = false;
  private readonly frames: McpStdioFrameReader;

  constructor(
    private readonly input: Readable = process.stdin,
    private readonly output: Writable = process.stdout,
    private readonly limit = MCP_STDIO_MAX_MESSAGE_BYTES,
  ) {
    this.frames = new McpStdioFrameReader(limit - 1); // Reserve LF.
  }

  async start(): Promise<void> {
    if (this.started || this.closed) throw new Error("MCP bridge transport cannot start twice.");
    this.started = true;
    await mcpSharedStdio.load();
    if (this.closed) return;
    this.input.on("error", this.onError);
    this.input.on("data", this.onData);
  }

  private readonly onError = (error: Error): void => this.onerror?.(error);

  private readonly onData = (chunk: Buffer): void => {
    try {
      const { deserializeMessage } = mcpSharedStdio.loaded()!;
      for (const frame of this.frames.push(chunk)) {
        if (frame.kind === "oversized") return this.overflow();
        try {
          this.onmessage?.(deserializeMessage(frame.text));
        } catch (error) {
          // A malformed line does not invalidate the following messages.
          this.onerror?.(error instanceof Error ? error : new Error(String(error)));
        }
        if (this.closed) return;
      }
      if (this.frames.skippingOversizedLine) this.overflow();
    } catch (error) {
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
      void this.close();
    }
  };

  private overflow(): void {
    this.onerror?.(new Error("ReadBuffer exceeded maximum size of " + this.limit + " bytes"));
    void this.close();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.input.off("data", this.onData);
    this.input.off("error", this.onError);
    if (!this.input.listenerCount("data")) this.input.pause();
    this.frames.clear();
    this.onclose?.();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const { serializeMessage } = await mcpSharedStdio.load();
    if (!this.output.write(serializeMessage(message))) {
      await new Promise<void>(resolve => this.output.once("drain", resolve));
    }
  }
}
