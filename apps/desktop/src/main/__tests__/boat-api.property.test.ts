import { EventEmitter } from "node:events";
import fs from "node:fs";
import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestListener,
  type RequestOptions,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoatApi, BoatApiError, createBoatHttpFetch } from "../mcp-connections/boat-api";
import { McpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import { McpConnectionRegistry } from "../mcp-connections/mcp-connection-registry";
import { createMcpSafeFetch } from "../mcp-connections/mcp-safe-fetch";
import type { McpStdioSecretVault } from "../mcp-connections/mcp-stdio-secret-vault";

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
  const services: McpConnectionGatewayService[] = [];
  const directories: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(services.splice(0).map(async (service) => await service.close()));
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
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

  function stubUndiciHeadersTimeout() {
    const cause = Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" });
    return vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed", { cause }));
  }

  it("bypasses globalThis.fetch with timeout: 0, handles binary streaming, 204/304, and Fetch redirect statuses", async () => {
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
        if (req.url === "/not-modified") {
          res.writeHead(304, { etag: "\"v1\"" });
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

    const globalFetchSpy = stubUndiciHeadersTimeout();
    const observedTimeouts: Array<number | undefined> = [];
    const trackedHttpRequest = ((
      url: string | URL,
      options: RequestOptions,
      callback?: (res: IncomingMessage) => void,
    ) => {
      observedTimeouts.push(options.timeout);
      return httpRequest(url, options, callback);
    }) as typeof httpRequest;

    const fetchFn = createBoatHttpFetch({ httpRequest: trackedHttpRequest });
    const safeFetch = createMcpSafeFetch({ fetchFn, connectionId: "builtin:boat" });

    // Delayed response headers succeed without ever touching Undici's globalThis.fetch.
    const slow = await safeFetch(`${baseUrl}/slow`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "echo hi" }),
      signal: AbortSignal.timeout(2_000),
    });
    expect(slow.status).toBe(200);
    expect(slow.headers.get("x-multi")).toBe("a, b");
    expect(await slow.json()).toEqual({ ok: true, echoed: JSON.stringify({ command: "echo hi" }) });
    expect(globalFetchSpy).not.toHaveBeenCalled();
    expect(observedTimeouts).toEqual([0]);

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

    // 204 and 304 return valid empty Responses, and 304 is not rejected under redirect: "error".
    const empty = await fetchFn(`${baseUrl}/empty`, { method: "DELETE" });
    expect(empty.status).toBe(204);
    expect(await empty.text()).toBe("");

    const notModified = await fetchFn(`${baseUrl}/not-modified`, { redirect: "error" });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("etag")).toBe("\"v1\"");
    expect(await notModified.text()).toBe("");

    // Fetch redirect statuses (301/302/303/307/308) refuse under redirect: "error" and surface under redirect: "manual".
    await expect(fetchFn(`${baseUrl}/redirect`, { redirect: "error" })).rejects.toThrow(TypeError);
    const manual = await fetchFn(`${baseUrl}/redirect`, { redirect: "manual" });
    expect(manual.status).toBe(302);
    expect(manual.headers.get("location")).toBe(`${baseUrl}/empty`);
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it("rejects the returned promise cleanly instead of throwing uncaught on out-of-range statuses (101/0) or malformed headers", async () => {
    const fakeRequest = (statusCode: number | undefined, rawHeaders: string[]) => ((
      _url: string | URL,
      _options: RequestOptions,
      callback?: (res: IncomingMessage) => void,
    ) => {
      const req = Object.assign(new EventEmitter(), {
        end: () => {
          queueMicrotask(() => {
            const res = Object.assign(new EventEmitter(), {
              statusCode,
              statusMessage: "",
              rawHeaders,
              resume: vi.fn(),
            }) as unknown as IncomingMessage;
            callback?.(res);
          });
        },
      }) as unknown as ClientRequest;
      return req;
    }) as typeof httpRequest;

    await expect(
      createBoatHttpFetch({ httpRequest: fakeRequest(101, []) })("http://127.0.0.1/upgrade"),
    ).rejects.toThrow(RangeError);
    await expect(
      createBoatHttpFetch({ httpRequest: fakeRequest(undefined, []) })("http://127.0.0.1/missing-status"),
    ).rejects.toThrow(RangeError);
    await expect(
      createBoatHttpFetch({ httpRequest: fakeRequest(200, ["bad header name", "value"]) })("http://127.0.0.1/bad-header"),
    ).rejects.toThrow(TypeError);
  });

  it("wires McpConnectionGatewayService Boat requests to createBoatHttpFetch by default rather than globalThis.fetch", async () => {
    const baseUrl = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, transport: "node-http" }));
    });
    const globalFetchSpy = stubUndiciHeadersTimeout();

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-boat-default-fetch-"));
    directories.push(directory);
    const registry = new McpConnectionRegistry({ configPath: path.join(directory, "config.toml") });
    const service = new McpConnectionGatewayService({
      registry,
      settings: {
        clearMcpConnectionCredentials: vi.fn(async () => undefined),
        clearPwrSnapMcpCredential: vi.fn(async () => undefined),
        resolveMcpConnectionCredentials: vi.fn(async () => undefined),
        resolvePwrSnapMcpCredential: vi.fn(async () => undefined),
        resolvePwrGitMcpCredential: vi.fn(async () => undefined),
        clearPwrGitMcpCredential: vi.fn(async () => undefined),
        saveMcpConnectionCredentials: vi.fn(async () => undefined),
        savePwrSnapMcpCredential: vi.fn(async () => undefined),
      },
      leaseManager: null,
      stdioSecrets: {
        read: async () => ({}),
        write: async () => undefined,
      } as unknown as McpStdioSecretVault,
    });
    services.push(service);

    const boatFetch = (service as unknown as { boat: { options: { fetchFn: FetchLike } } }).boat.options.fetchFn;
    const response = await boatFetch(`${baseUrl}/limits`, { method: "GET" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, transport: "node-http" });
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });
});
