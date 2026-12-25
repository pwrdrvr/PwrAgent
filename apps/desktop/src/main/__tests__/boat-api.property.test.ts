import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { BoatApi, BoatApiError, createBoatHttpFetch } from "../mcp-connections/boat-api";
import { createMcpSafeFetch } from "../mcp-connections/mcp-safe-fetch";

function wrapCauseChain(leaf: Error, depth: number): Error {
  let current: Error = leaf;
  for (let i = 0; i < depth; i += 1) {
    current = new TypeError("fetch failed", { cause: current });
  }
  return current;
}

describe("BoatApi transport timeout classification", () => {
  it("reports transport timeout errors as timeouts rather than reachability failures, and keeps reachability errors distinct", async () => {
    const timeoutCode = fc.constantFrom(
      "UND_ERR_HEADERS_TIMEOUT",
      "UND_ERR_BODY_TIMEOUT",
      "UND_ERR_CONNECT_TIMEOUT",
      "ETIMEDOUT",
      "ESOCKETTIMEDOUT",
    );
    const unreachableCode = fc.constantFrom(
      "ECONNREFUSED",
      "ENOTFOUND",
      "ECONNRESET",
      "EHOSTUNREACH",
      "UND_ERR_SOCKET",
    );
    await fc.assert(fc.asyncProperty(
      fc.boolean(),
      timeoutCode,
      unreachableCode,
      fc.integer({ min: 0, max: 3 }),
      async (isTimeout, tCode, uCode, depth) => {
        const leaf = Object.assign(new Error(isTimeout ? "headers timeout" : "connection failed"), {
          code: isTimeout ? tCode : uCode,
        });
        const thrown = wrapCauseChain(leaf, depth);
        const api = new BoatApi({
          readKey: async () => "boat_test_0123456789abcdef",
          fetchFn: async () => { throw thrown; },
        });
        let caught: unknown;
        try {
          await api.request({ method: "POST", path: ["sandboxes", "bx_1", "commands"], body: { command: "sleep 400" }, timeoutMs: 630_000 });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(BoatApiError);
        expect((caught as BoatApiError).kind).toBe("unavailable");
        expect((caught as BoatApiError).message).toBe(
          isTimeout ? "Boat did not answer in time." : "Could not reach Boat.",
        );
      },
    ));
  });

  it("reports undici UND_ERR_HEADERS_TIMEOUT wrapped in TypeError as a timeout", async () => {
    const cause = Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" });
    const api = new BoatApi({
      readKey: async () => "boat_test_0123456789abcdef",
      fetchFn: async () => { throw new TypeError("fetch failed", { cause }); },
    });
    await expect(
      api.request({ method: "POST", path: ["sandboxes", "bx_1", "commands"], body: { command: "sleep 400" }, timeoutMs: 630_000 }),
    ).rejects.toThrow("Boat did not answer in time.");
  });
});

describe("createBoatHttpFetch", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(async (server) => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }));
  });

  async function startServer(handler: RequestListener): Promise<string> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
  }

  it("waits for delayed response headers up to the caller signal, handles binary streaming, empty statuses, and redirect modes", async () => {
    const baseUrl = await startServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        if (req.url === "/slow") {
          const timer = setTimeout(() => {
            res.writeHead(200, { "content-type": "application/json", "x-multi": ["a", "b"] });
            res.end(JSON.stringify({ ok: true, echoed: Buffer.concat(chunks).toString("utf8") }));
          }, 80);
          res.once("close", () => clearTimeout(timer));
          return;
        }
        if (req.url === "/binary") {
          const body = Buffer.concat(chunks);
          res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(body.byteLength) });
          res.end(body);
          return;
        }
        if (req.url === "/empty") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.url === "/redirect") {
          res.writeHead(302, { location: `${baseUrl}/empty` });
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    const fetchFn = createBoatHttpFetch();
    const safeFetch = createMcpSafeFetch({ fetchFn, connectionId: "builtin:boat" });

    // Delayed response headers succeed within the caller's timeout.
    const slow = await safeFetch(`${baseUrl}/slow`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "echo hi" }),
      signal: AbortSignal.timeout(2_000),
    });
    expect(slow.status).toBe(200);
    expect(slow.headers.get("x-multi")).toBe("a, b");
    expect(await slow.json()).toEqual({ ok: true, echoed: JSON.stringify({ command: "echo hi" }) });

    // Caller AbortSignal.timeout governs the deadline before headers arrive.
    await expect(
      fetchFn(`${baseUrl}/slow`, { method: "POST", signal: AbortSignal.timeout(20) }),
    ).rejects.toThrow();

    // Binary Uint8Array upload and streaming body download round-trip intact.
    const bytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    const binary = await fetchFn(`${baseUrl}/binary`, { method: "PUT", body: bytes });
    expect(binary.status).toBe(200);
    const reader = binary.body!.getReader();
    const received: Uint8Array[] = [];
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      received.push(part.value);
    }
    expect(new Uint8Array(Buffer.concat(received))).toEqual(bytes);

    // 204 returns a valid empty Response.
    const empty = await fetchFn(`${baseUrl}/empty`, { method: "DELETE" });
    expect(empty.status).toBe(204);
    expect(await empty.text()).toBe("");

    // redirect: "error" refuses 3xx; redirect: "manual" surfaces it cleanly.
    await expect(fetchFn(`${baseUrl}/redirect`, { redirect: "error" })).rejects.toThrow(TypeError);
    const manual = await fetchFn(`${baseUrl}/redirect`, { redirect: "manual" });
    expect(manual.status).toBe(302);
    expect(manual.headers.get("location")).toBe(`${baseUrl}/empty`);
  });
});
