import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { PWRAGENT_MCP_HTTP_MAX_REQUEST_BYTES as limit } from "@pwragent/shared/contracts/agent-tools";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";

function ping(id: number, bytes: number): Buffer {
  const line = JSON.stringify({ jsonrpc: "2.0", id, method: "ping", params: { text: "あ" } });
  const padding = " ".repeat(bytes - Buffer.byteLength(line) - 2);
  return Buffer.from(line + padding + "\r\n");
}

// The actual owner and SDK see the same requests regardless of how the
// socket partitions the byte stream. Only the authenticated peer is faked.
async function replay(chunks: Buffer[]) {
  const owner = new AgentToolMcpServer({ resolveCatalogs: () => [], resolveCallContext: () => undefined });
  owner["contextsByToken"].set("fixture", { backend: "codex", threadId: "thread" });
  owner["codexStdioTokens"].add("fixture");
  const replies: number[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      replies.push(JSON.parse(chunk.toString()).id);
      done();
    },
  }) as Socket;
  socket.setTimeout = () => socket;
  try {
    await owner["openCodexSession"](socket, "fixture", () => !socket.destroyed);
    socket.emit("data", Buffer.from(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fixture", version: "1" } },
    }) + "\n"));
    await setImmediate();
    expect(replies).toEqual([1]);
    socket.emit("data", Buffer.from('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'));
    // Count only synchronous framing work, excluding fixture setup and SDK replies.
    const concat = vi.spyOn(Buffer, "concat");
    let copied: number;
    try {
      for (const chunk of chunks) socket.emit("data", chunk);
      copied = concat.mock.results.reduce((sum, result) => sum + (result.type === "return" ? result.value.length : 0), 0);
    } finally {
      concat.mockRestore();
    }
    await setImmediate();
    return { replies, copied, closed: socket.destroyed };
  } finally {
    socket.destroy();
    await owner.close();
  }
}

it("applies the request limit per line when a socket read also starts the next request", async () => {
  const bytes = Buffer.concat([ping(2, limit), ping(3, 128)]);
  const split = limit - 10;
  expect(await replay([bytes.subarray(0, split), bytes.subarray(split)]))
    .toMatchObject({ replies: [1, 2, 3], closed: false });
});

it("copies at most one line of input across all its fragments", async () => {
  const bytes = ping(2, 32 * 1024);
  const chunks = Array.from({ length: 64 }, (_, i) => bytes.subarray(i * 512, (i + 1) * 512));
  const result = await replay(chunks);
  expect(result.replies).toEqual([1, 2]);
  expect(result.copied).toBeLessThanOrEqual(bytes.length);
});

it("closes on an oversized partial request without waiting for a newline", async () => {
  expect(await replay([Buffer.alloc(limit + 1, 32)])).toMatchObject({ replies: [1], closed: true });
});
