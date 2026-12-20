import { expect, it, vi } from "vitest";
import { mcpClientStreamableHttp } from "../mcp-connections/mcp-sdk";

it.each(["\r", "\n"])("bounds delimiter searches for SSE lines ending in %j before a distant CRLF", async (eol) => {
  const { StreamableHTTPClientTransport } = await mcpClientStreamableHttp.load();
  const events = Array.from({ length: 32 }, (_, i) => ({
    jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "雪", progress: i },
  }));
  const reply = { jsonrpc: "2.0", id: 1, result: {} };
  const body = events.map(event => `data: ${JSON.stringify(event)}${eol}${eol}`).join("")
    + `event: message\r\ndata: ${JSON.stringify(reply)}\r\n\r\n`;
  const transport = new StreamableHTTPClientTransport(new URL("https://fixture.invalid/mcp"), {
    fetch: async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
  });
  const done = Promise.withResolvers<void>();
  const received: unknown[] = [];
  transport.onmessage = message => {
    received.push(message);
    if ("result" in message) done.resolve();
  };
  transport.onerror = done.reject;
  await transport.start();
  // A search for the other delimiter used to revisit the rest of the response on every line.
  let scanned = 0;
  const indexOf = String.prototype.indexOf;
  const search = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (this: string, needle, start = 0) {
    const found = indexOf.call(this, needle, start);
    if ((needle === "\r" || needle === "\n") && this === body) {
      scanned += (found < 0 ? this.length : found + 1) - start;
    }
    return found;
  });
  try {
    await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    await done.promise;
  } finally {
    search.mockRestore();
    await transport.close();
  }
  expect(received).toEqual([...events, reply]);
  expect(scanned).toBeLessThanOrEqual(4 * body.length);
});
