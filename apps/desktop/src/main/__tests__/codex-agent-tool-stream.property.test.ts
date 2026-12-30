import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { PWRAGENT_MCP_HTTP_MAX_REQUEST_BYTES as limit } from "@pwragent/shared/contracts/agent-tools";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import { AgentToolRouter } from "../agent-tools/agent-tool-router";
import { buildCurrentTurnInputSourceTool } from "../agent-tools/current-turn-input-source-tool";
import * as flushes from "../util/response-flush";

function ping(id: number, bytes: number): Buffer {
  const line = JSON.stringify({ jsonrpc: "2.0", id, method: "ping", params: { text: "あ" } });
  const padding = " ".repeat(bytes - Buffer.byteLength(line) - 2);
  return Buffer.from(line + padding + "\r\n");
}

// The actual owner and SDK see the same requests regardless of how the
// socket partitions the byte stream. Only the authenticated peer is faked.
async function openSession(owner: AgentToolMcpServer) {
  owner["contextsByToken"].set("fixture", { backend: "codex", threadId: "thread" });
  owner["codexStdioTokens"].add("fixture");
  const replies: (string | number)[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      replies.push(JSON.parse(chunk.toString()).id);
      done();
    },
  }) as Socket;
  socket.setTimeout = () => socket;
  await owner["openCodexSession"](socket, "fixture", () => !socket.destroyed);
  socket.emit("data", Buffer.from(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fixture", version: "1" } },
  }) + "\n"));
  await setImmediate();
  expect(replies).toEqual([1]);
  socket.emit("data", Buffer.from('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'));
  return { socket, replies };
}

async function replay(chunks: Buffer[]) {
  const owner = new AgentToolMcpServer({ resolveCatalogs: () => [], resolveCallContext: () => undefined });
  const { socket, replies } = await openSession(owner);
  try {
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

function frame(method: string, params: object, id?: string | number) {
  return Buffer.from(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
}

const cancelCases = [2, 0, ""].flatMap((id) =>
  ["same read", "awaiting policy"].map((timing) => ({ id, timing })));

it.each(cancelCases)("cancels ID $id without dispatch or a pending flush ($timing)", async ({ id, timing }) => {
  const dispatch = vi.fn(() => "desktop" as const);
  const router = new AgentToolRouter([buildCurrentTurnInputSourceTool(dispatch)]);
  const policy = Promise.withResolvers<undefined>();
  const owner = new AgentToolMcpServer({
    resolveCatalogs: () => [{ id: "app_management", router }],
    resolveCallContext: () => ({ backend: "codex", threadId: "thread", turnId: "turn" }),
    authorizeToolCall: () => policy.promise,
  });
  const { socket, replies } = await openSession(owner);
  using created = vi.spyOn(flushes, "createResponseFlush");
  try {
    const call = frame("tools/call", { name: "get_current_turn_input_source", arguments: {} }, id);
    const cancel = frame("notifications/cancelled", { requestId: id });
    if (timing === "same read") {
      socket.emit("data", Buffer.concat([call, cancel]));
    } else {
      socket.emit("data", call);
      await setImmediate();
      expect(created).toHaveBeenCalledOnce();
      socket.emit("data", cancel);
    }
    policy.resolve(undefined);
    await setImmediate();
    expect.soft(dispatch).not.toHaveBeenCalled();
    expect(replies).toEqual([1]);
    if (timing === "same read") expect(created).not.toHaveBeenCalled();
    else await expect(created.mock.results[0]!.value.promise).rejects.toThrow("cancelled");
  } finally {
    socket.destroy();
    await owner.close();
  }
});

it("keeps legacy receipts tied to the typed wire ID across calls on the same session", async () => {
  const calls: (string | undefined)[] = [];
  const router = new AgentToolRouter([{
    ...buildCurrentTurnInputSourceTool(() => "desktop"),
    dispatch: (_args, context) => {
      calls.push(context.callId);
      return { ok: true as const, data: {} };
    },
  }]);
  const owner = new AgentToolMcpServer({
    resolveCatalogs: () => [{ id: "app_management", router }],
    resolveCallContext: () => ({ backend: "codex", threadId: "thread", turnId: "turn" }),
  });
  const { socket, replies } = await openSession(owner);
  try {
    const ids = [0, "0", "", 0];
    for (const id of ids) {
      socket.emit("data", frame("tools/call", { name: "get_current_turn_input_source" }, id));
      await setImmediate();
    }
    expect(replies).toEqual([1, ...ids]);
    expect(calls[0]).toEqual(expect.any(String));
    expect(calls[3]).toBe(calls[0]);
    expect(new Set(calls).size).toBe(3);
  } finally {
    socket.destroy();
    await owner.close();
  }
});

it("keeps the replacement checkout listing when a retired stream finishes last", async () => {
  const router = new AgentToolRouter([{
    ...buildCurrentTurnInputSourceTool(() => "desktop"), name: "resource_checkout_acquire",
  }]);
  const delayed = Promise.withResolvers<void>();
  let old = false;
  const owner = new AgentToolMcpServer({
    resolveCatalogs: async () => {
      if (!old) return [];
      await delayed.promise;
      return [{ id: "app_management", router }];
    },
    resolveCallContext: () => undefined,
  });
  const first = await openSession(owner);
  const replacement = await openSession(owner);
  try {
    old = true;
    first.socket.emit("data", frame("tools/list", {}, 2));
    await setImmediate();
    first.socket.destroy();
    old = false;
    replacement.socket.emit("data", frame("tools/list", {}, 3));
    await setImmediate();
    expect(replacement.replies).toEqual([1, 3]);
    expect(owner["codexCheckoutListings"].get("fixture")).toEqual([]);
    delayed.resolve();
    await setImmediate();
    expect(owner["codexCheckoutListings"].get("fixture")).toEqual([]);
  } finally {
    delayed.resolve();
    first.socket.destroy();
    replacement.socket.destroy();
    await owner.close();
  }
});
