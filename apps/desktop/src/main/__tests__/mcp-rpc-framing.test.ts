import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { ConnectionRpcClient } from "../mcp-connections/mcp-connection-rpc-client";

const connect = vi.hoisted(() => vi.fn());
vi.mock("node:net", async (original) => ({ ...await original<typeof import("node:net")>(), connect }));

it("dispatches a full attach reply and the next event from one read in order", async () => {
  const socket = Object.assign(new PassThrough(), { unref: vi.fn() });
  connect.mockReturnValueOnce(socket);
  const events: unknown[] = [];
  const attached = new ConnectionRpcClient("fixture", "token").attach(1000, event => events.push(event));
  const reply = '{"ok":true}'.padEnd(1024 * 1024 - 1);
  const event = { method: "notifications/tools/list_changed" };
  socket.write(reply);
  socket.write("\n" + JSON.stringify({ event }) + "\n");
  await expect(attached).resolves.toBe(true);
  expect(events).toEqual([event]);
  socket.destroy();
});

it("searches only fresh input while receiving a fragmented RPC result", async () => {
  const socket = new PassThrough();
  const ready = Promise.withResolvers<void>();
  connect.mockImplementationOnce(() => { ready.resolve(); return socket; });
  const response = new ConnectionRpcClient("fixture", "token").request("fixture");
  await ready.promise;
  const result = "🐈".repeat(128);
  const payload = Buffer.from(JSON.stringify({ ok: true, result }) + "\n");
  const search = vi.spyOn(String.prototype, "indexOf");
  let scanned = 0;
  try {
    for (let i = 0; i < payload.length; i += 17) socket.write(payload.subarray(i, i + 17));
    search.mock.calls.forEach(([needle, start], index) => {
      if (needle === "\n") scanned += String(search.mock.contexts[index]).length - (start ?? 0);
    });
  } finally {
    search.mockRestore();
  }
  await expect(response).resolves.toBe(result);
  expect(scanned).toBeLessThanOrEqual(payload.length);
  expect(socket.destroyed).toBe(true);
});
