import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { startBridge } from "../codex-app-server/local-responses-bridge.mjs";

const upstream = vi.hoisted(() => vi.fn());
vi.mock("node:http", async original => ({
  ...await original<typeof import("node:http")>(),
  request: upstream,
}));

it("scans a fragmented SSE data line once and flushes the final unterminated line", async () => {
  const line = 'data: {"text":"🐈' + "x".repeat(512) + '"}';
  const bytes = Buffer.from(line + "\r\n\r\ndata: [DONE]");
  const chunks = Array.from({ length: Math.ceil(bytes.length / 17) }, (_, i) => bytes.subarray(i * 17, i * 17 + 17));
  upstream.mockImplementationOnce((_url, _options, receive) => Object.assign(new EventEmitter(), {
    end: () => receive(Object.assign(chunks, { headers: { "content-type": "text/event-stream" }, statusCode: 200 })),
  }));
  const server = await startBridge("http://127.0.0.1:3000/v1");
  try {
    const port = (server.address() as { port: number }).port;
    const search = vi.spyOn(String.prototype, "indexOf");
    let scanned = 0;
    let text: string;
    try {
      const response = await fetch("http://127.0.0.1:" + port + "/v1/responses", {
        method: "POST", body: JSON.stringify({ model: "test", input: "hi" }),
      });
      text = await response.text();
      search.mock.calls.forEach(([needle], index) => {
        const source = String(search.mock.contexts[index]);
        if (needle === "\n" && source.startsWith("data: ")) scanned += source.length;
      });
    } finally {
      search.mockRestore();
    }
    expect(text).toBe(line + "\n\r\ndata: [DONE]\n");
    expect(scanned).toBeLessThanOrEqual(bytes.length);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
