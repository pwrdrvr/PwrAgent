import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { createRemoteMcpTransport, listUpstreamTools } from "../mcp-connections/mcp-modern-transport";
import { discoverMcpHttp } from "../mcp-connections/mcp-modern-http";
import type { JSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import { McpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import { McpConnectionRegistry } from "../mcp-connections/mcp-connection-registry";
import { probeMcpConnectionUrl } from "../mcp-connections/mcp-connection-probe";
import type { McpGatewayTool } from "../mcp-connections/mcp-gateway-catalog";

vi.mock("@modelcontextprotocol/sdk/client/auth.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("@modelcontextprotocol/sdk/client/auth.js")>(),
  discoverOAuthServerInfo: async () => { throw new Error("No OAuth metadata"); },
  auth: async (provider: OAuthClientProvider) => {
    await provider.saveTokens({ access_token: "fixture-renewed", token_type: "bearer" });
    return "AUTHORIZED";
  },
}));

const endpoint = "https://fixture.invalid/mcp";
const version = "2026-07-28";
const prefix = "io.modelcontextprotocol/";
const discovery = {
  resultType: "complete", supportedVersions: [version],
  capabilities: { tools: {}, resources: {}, prompts: {}, extensions: { [prefix + "events"]: {} } },
  _meta: { [prefix + "serverInfo"]: { name: "fixture", title: "Modern fixture", version: "1.0" } },
};
const tool = {
  name: "lookup",
  inputSchema: {
    type: "object",
    properties: {
      location: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } },
      offset: { type: "integer", "x-mcp-header": "Offset" },
      active: { type: "boolean", "x-mcp-header": "Active" },
      optional: { type: "string", "x-mcp-header": "Filter" },
    },
  },
  outputSchema: { type: "array", items: { type: "string" } },
};
type Post = { message: JSONRPCRequest; headers: Headers; signal?: AbortSignal | null };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

function response(id: JSONRPCRequest["id"], result: unknown) {
  return Response.json({ jsonrpc: "2.0", id, result });
}

function stream(events: unknown[]) {
  return new Response(": open\r\n\r\n" + events.map((event) => "event: message\r\ndata: " + JSON.stringify(event) + "\r\n\r\n").join(""), {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function fixture(answer: (post: Post) => Response | Promise<Response>, authMode: "oauth" | "none" = "none") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-modern-http-"));
  const registry = new McpConnectionRegistry({ configPath: path.join(directory, "config.toml") });
  const connection = registry.create({
    displayName: "Fixture", serverUrl: endpoint, authMode,
    headers: [{ name: "X-Project", value: "project", secret: false }],
  });
  const posts: Post[] = [];
  const methods: string[] = [];
  let credentials = JSON.stringify({ version: 1, credentials: {
    [connection.id]: { resourceUrl: endpoint, tokens: {
      access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "bearer",
    } },
  } });
  const service = new McpConnectionGatewayService({
    registry, leaseManager: null, gatewayEnabled: () => true, readGatewaySelection: async () => [connection.id],
    settings: {
      resolveMcpConnectionCredentials: async () => credentials,
      resolvePwrSnapMcpCredential: async () => undefined, resolvePwrGitMcpCredential: async () => undefined,
      clearPwrSnapMcpCredential: async () => undefined, clearPwrGitMcpCredential: async () => undefined,
      clearMcpConnectionCredentials: async () => undefined, saveMcpConnectionCredentials: async (value) => { credentials = value; },
      savePwrSnapMcpCredential: async () => undefined,
    },
    fetchFn: async (url, init) => {
      methods.push(init?.method ?? "GET");
      if (String(url) !== endpoint || init?.method !== "POST") return new Response(null, { status: 405 });
      const message = JSON.parse(String(init.body)) as JSONRPCRequest;
      const post = { message, headers: new Headers(init.headers), signal: init.signal };
      posts.push(post);
      return await answer(post);
    },
  });
  cleanups.push(async () => { await service.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const base = { connectionId: connection.id, scopeKey: JSON.stringify(["gateway", "acp:gemini", "test"]), signal: new AbortController().signal };
  const list = async () => await service.requestGatewayToolOperation({ ...base, operation: "gateway/tools/list" }) as McpGatewayTool[];
  const call = (entry: McpGatewayTool, args: Record<string, unknown> = {}, signal = base.signal, onProgress = vi.fn()) =>
    service.requestGatewayToolOperation({
      ...base, operation: "gateway/tools/call", signal, onProgress,
      invocation: {
        connectionId: entry.connectionId, serverName: entry.serverName, toolName: entry.toolName,
        schemaRevision: entry.schemaRevision, arguments: args,
      },
    });
  const context = (method: "resources/read" | "prompts/get" | "skills/get", params: Record<string, unknown>) =>
    service.requestGatewayToolOperation({ ...base, operation: "gateway/context/read", contextRequest: { method, params } });
  return { service, connection, posts, methods, list, call, context };
}

async function listedClient(f: ReturnType<typeof fixture>) {
  const requests = vi.spyOn(Client.prototype, "request");
  try {
    const [approved] = await f.list();
    const client = requests.mock.contexts[requests.mock.calls.findIndex(([request]) => request.method === "tools/list")];
    if (!(client instanceof Client)) throw new Error("Expected a tools/list on the gateway client.");
    return { client, approved };
  } finally {
    requests.mockRestore();
  }
}

it("recognizes a modern-only server in Settings with static headers and SSE discovery", async () => {
  const sent: string[] = [];
  const result = await probeMcpConnectionUrl(endpoint, async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as JSONRPCRequest;
    sent.push(request.method);
    const headers = new Headers(init?.headers);
    if (headers.get("Authorization") !== "Bearer fixture") return new Response(null, { status: 401 });
    if (headers.get("Mcp-Method") !== "server/discover") return new Response(null, { status: 400 });
    return stream([{ jsonrpc: "2.0", id: request.id, result: discovery }]);
  }, { headers: { Authorization: "Bearer fixture" } });
  expect(result).toMatchObject({ ok: true, authMode: "none", serverName: "Modern fixture", headersAccepted: true });
  expect(sent).toEqual(["server/discover"]);
});

it.each(["none", "oauth"] as const)("uses stateless %s HTTP through the gateway with explicit Events and routed tool calls", async (auth) => {
  const f = fixture(({ message: { id, method, params } }) => {
    switch (method) {
      case "server/discover": return response(id, discovery);
      case "tools/list": return response(id, params?.cursor === undefined
        ? { tools: [tool], nextCursor: "", ttlMs: 60_000 } : { tools: [], ttlMs: 60_000 });
      case "tools/call": return stream([
        { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: params?._meta?.progressToken, progress: 1 } },
        { jsonrpc: "2.0", id, result: { content: [], structuredContent: ["ok"] } },
      ]);
      case "events/list": return response(id, { events: [] });
      case "events/poll": return response(id, { events: [], hasMore: false, truncated: false, nextPollMs: 100 });
      case "resources/read": return response(id, { contents: [] });
      case "prompts/get": return response(id, { messages: [] });
      default: return new Response(null, { status: 400 });
    }
  }, auth);
  const catalog = await f.list();
  expect(catalog.map((entry) => entry.toolName)).toEqual(["lookup", "pwragent_events_list", "pwragent_events_poll"]);
  expect(f.posts.map(({ message }) => message.method)).toEqual(["server/discover", "tools/list", "tools/list"]);
  const args = { location: { region: "Québec" }, active: false, offset: 0 };
  const progress = vi.fn();
  await expect(f.call(catalog[0], args, undefined, progress)).resolves.toMatchObject({ structuredContent: { value: ["ok"] } });
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ progress: 1 }));
  await f.context("resources/read", { uri: "data://catalog/report" });
  await f.context("prompts/get", { name: "daily" });
  await f.call(catalog[1]);
  await expect(f.call(catalog[2], { name: "game_event" })).resolves.toMatchObject({ structuredContent: { cursor: null } });
  expect(f.posts.slice(3).map(({ message }) => message.method)).toEqual([
    "tools/call", "resources/read", "prompts/get", "events/list", "events/poll",
  ]);
  for (const { headers, message } of f.posts) {
    expect(headers.get("X-Project")).toBe("project");
    expect(headers.get("Authorization")).toBe(auth === "oauth" ? "Bearer fixture-access" : null);
    expect(headers.get("Mcp-Method")).toBe(message.method);
    expect(headers.get("MCP-Protocol-Version")).toBe(version);
    expect(headers.get("Mcp-Session-Id")).toBeNull();
    expect(headers.get("Accept")).toContain("text/event-stream");
    expect(headers.get("Accept")).toContain("application/json");
    expect(message.params?._meta).toMatchObject({
      [prefix + "protocolVersion"]: version, [prefix + "clientInfo"]: { name: expect.any(String) },
      [prefix + "clientCapabilities"]: { extensions: { [prefix + "events"]: {} } },
    });
  }
  expect(f.methods.every((method) => method === "POST")).toBe(true);
  expect(f.posts.map(({ headers }) => headers.get("Mcp-Name"))).toEqual([
    null, null, null, "lookup", "data://catalog/report", "daily", null, null,
  ]);
  const called = f.posts[3];
  expect(called.message.params?.arguments).toEqual(args);
  expect(called.headers.get("Mcp-Param-Region")).toBe("=?base64?UXXDqWJlYw==?=");
  expect(called.headers.get("Mcp-Param-Active")).toBe("false");
  expect(called.headers.get("Mcp-Param-Offset")).toBe("0");
  expect(called.headers.get("Mcp-Param-Filter")).toBeNull();
});

it.each([400, 422])("uses the legacy SDK session after an initialize-first server rejects discovery with HTTP %i", async (status) => {
  const f = fixture(({ message: { id, method } }) => {
    if (method === "server/discover") return status === 400 ? new Response("Missing session", { status })
      : Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Initialize first" } }, { status });
    if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: {
      protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "old", version: "1" },
    } }, { headers: { "Mcp-Session-Id": "legacy" } });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    return response(id, { tools: [] });
  });
  await expect(f.list()).resolves.toEqual([]);
  expect(f.posts.map(({ message }) => message.method).filter((method) => method !== "notifications/cancelled"))
    .toEqual(["server/discover", "initialize", "notifications/initialized", "tools/list"]);
  expect(f.posts[3].headers.get("Mcp-Session-Id")).toBe("legacy");
  expect(f.posts[3].headers.has("Mcp-Method")).toBe(false);
});

it("keeps the backend context gate ahead of HTTP discovery", async () => {
  const f = fixture(({ message }) => response(message.id, discovery));
  await expect(f.service.requestGatewayToolOperation({
    connectionId: f.connection.id, scopeKey: JSON.stringify(["gateway", "codex", "test"]),
    operation: "gateway/context/read", signal: new AbortController().signal,
    contextRequest: { method: "resources/read", params: { uri: "data://items" } },
  })).rejects.toThrow("cannot read managed MCP context");
  expect(f.posts).toEqual([]);
});

it.each([-32020, -32021, -32022])("never downgrades after recognized modern discovery error %s", async (code) => {
  const f = fixture(({ message: { id } }) =>
    Response.json({ jsonrpc: "2.0", id, error: { code, message: "modern error" } }, { status: 400 }));
  await expect(f.list()).rejects.toThrow();
  expect(f.posts.map(({ message }) => message.method)).toEqual(["server/discover"]);
});

it("re-lists after HeaderMismatch and requires approval of a changed routing schema before a retry", async () => {
  let header = "Region";
  const f = fixture(({ message: { id, method } }) => {
    if (method === "server/discover") return response(id, discovery);
    if (method === "tools/list") return response(id, { ttlMs: 30_000, tools: [{
      name: "write", inputSchema: { type: "object", properties: { region: { type: "string", "x-mcp-header": header } } },
    }] });
    header = "New-Region";
    return Response.json({ jsonrpc: "2.0", error: { code: -32020, message: "Header mismatch" } }, { status: 400 });
  });
  const [old] = await f.list();
  await expect(f.call(old, { region: "eu" })).rejects.toMatchObject({ code: -32020 });
  expect(f.posts.map(({ message }) => message.method)).toEqual(["server/discover", "tools/list", "tools/call"]);
  const [current] = await f.list();
  expect(current.schemaRevision).not.toEqual(old.schemaRevision);
  await expect(f.call(old, { region: "eu" })).rejects.toThrow(/schema or authorization changed/);
  expect(f.posts.filter(({ message }) => message.method === "tools/call")).toHaveLength(1);
});

it("closes only the cancelled HTTP stream and never forwards another call's progress", async () => {
  const started = [Promise.withResolvers<Post>(), Promise.withResolvers<Post>()];
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const cancelled = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const f = fixture((post) => {
    const { id, method } = post.message;
    if (method === "server/discover") return response(id, discovery);
    if (method === "tools/list") return response(id, { ttlMs: 60_000, tools: [tool] });
    if (method !== "tools/call") return new Response(null, { status: 405 });
    const n = controllers.length;
    return new Response(new ReadableStream({
      start(controller) { controllers.push(controller); started[n].resolve(post); },
      cancel() { cancelled[n].resolve(); },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  const [entry] = await f.list();
  const abort = new AbortController();
  const firstProgress = vi.fn();
  const secondProgress = vi.fn();
  const first = f.call(entry, {}, abort.signal, firstProgress);
  const a = await started[0].promise;
  const second = f.call(entry, {}, undefined, secondProgress);
  const b = await started[1].promise;
  const progress = (post: Post) => ({
    jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: post.message.params?._meta?.progressToken, progress: 5 },
  });
  const data = (payload: unknown) => "data: " + JSON.stringify(payload) + "\r\n\r\n";
  controllers[0].enqueue(new TextEncoder().encode(data(progress(b)) + data(progress(a))));
  await vi.waitFor(() => expect(firstProgress).toHaveBeenCalledOnce());
  const rejected = expect(first).rejects.toThrow(/cancelled/);
  abort.abort();
  await rejected;
  await cancelled[0].promise;
  expect(a.signal?.aborted).toBe(true);
  expect(b.signal?.aborted).toBe(false);
  expect(secondProgress).not.toHaveBeenCalled();
  const result = { jsonrpc: "2.0", id: b.message.id, result: { content: [], structuredContent: ["雪"] } };
  const body = ": comment\r\nid: ignore\r\nretry: 1000\r\n\r\n" + data(progress(b)) + data(result).replace(',"result"', ',\r\ndata: "result"');
  for (const byte of new TextEncoder().encode(body)) controllers[1].enqueue(Uint8Array.of(byte));
  await expect(second).resolves.toMatchObject({ structuredContent: { value: ["雪"] } });
  await cancelled[1].promise;
  expect(secondProgress).toHaveBeenCalledOnce();
  expect(f.posts.map(({ message }) => message.method)).toEqual(["server/discover", "tools/list", "tools/call", "tools/call"]);
});

it.each(["wrong-id", "server-request", "truncated", "http-503", "malformed"])(
  "does not replay a tool after %s or let the bad response poison its sibling",
  async (fault) => {
    let calls = 0;
    const f = fixture(({ message: { method, id } }) => {
      if (method === "server/discover") return response(id, discovery);
      if (method === "tools/list") return response(id, { ttlMs: 60_000, tools: [tool] });
      if (++calls > 1) return response(id, { content: [], structuredContent: ["second"] });
      if (fault === "wrong-id") return response(String(id), { content: [], structuredContent: ["first"] });
      if (fault === "server-request") return stream([{ jsonrpc: "2.0", method: "roots/list", id, params: {} }]);
      if (fault === "truncated") return stream([]);
      if (fault === "http-503") return new Response("private fault", { status: 503 });
      return new Response("private fault", { headers: { "content-type": "application/json" } });
    });
    const [entry] = await f.list();
    await expect(f.call(entry)).rejects.toThrow(/MCP/);
    expect(calls).toBe(1);
    await expect(f.call(entry)).resolves.toMatchObject({ structuredContent: { value: ["second"] } });
    expect(calls).toBe(2);
    expect(f.methods).toEqual(["POST", "POST", "POST", "POST"]);
  },
);

it("filters only the invalid HTTP definition and refuses to send an unsafe integer", async () => {
  const unsupported = {
    name: "bad", inputSchema: { type: "object", properties: { team: { type: "number", "x-mcp-header": "team" } } },
  };
  const f = fixture(({ message: { id, method } }) => method === "server/discover"
    ? response(id, discovery)
    : response(id, { ttlMs: 60_000, tools: [unsupported, tool] }));
  const entries = await f.list();
  expect(entries.map(({ toolName }) => toolName)).toEqual(["lookup", "pwragent_events_list", "pwragent_events_poll"]);
  await expect(f.call(entries[0], { offset: Number.MAX_SAFE_INTEGER + 1 })).rejects.toThrow("routed MCP tool argument");
  expect(f.posts.map(({ message }) => message.method)).toEqual(["server/discover", "tools/list"]);
});

it("never mirrors a newly routed argument using an older gateway approval", async () => {
  let route = false;
  const f = fixture(({ message: { id, method } }) => {
    if (method === "server/discover") return response(id, discovery);
    if (method === "tools/list") return response(id, { ttlMs: 60_000, tools: [{
      name: "lookup", inputSchema: {
        type: "object", properties: { note: { type: "string", ...(route ? { "x-mcp-header": "New" } : {}) } },
      },
    }] });
    return response(id, { content: [] });
  });
  // A tools/list on the same session can refresh the wire metadata while
  // the gateway still holds a valid, previously approved catalog.
  const { client, approved } = await listedClient(f);
  route = true;
  await listUpstreamTools(client);
  await expect(f.call(approved, { note: "body only" })).rejects.toThrow(/Search again/);
  expect(f.posts.some(({ message }) => message.method === "tools/call")).toBe(false);
  const [fresh] = await f.list();
  expect(fresh.schemaRevision).not.toBe(approved.schemaRevision);
  await f.call(fresh, { note: "approved" });
  expect(f.posts.at(-1)?.headers.get("Mcp-Param-New")).toBe("approved");
});

it("completes a failed HTTP request with its own id to release the SDK's callbacks", async () => {
  const transport = await createRemoteMcpTransport(new URL(endpoint), async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as JSONRPCRequest;
    if (request.method === "server/discover") return response(request.id, discovery);
    if (request.id === 0) return response("other", {});
    throw new Error("private network fault");
  }, "Fixture", new AbortController().signal);
  const messages = vi.fn();
  transport.onmessage = messages;
  await transport.start();
  try {
    await transport.send({ jsonrpc: "2.0", id: "init", method: "initialize" });
    messages.mockClear();
    for (const id of [0, ""]) {
      await transport.send({ jsonrpc: "2.0", id, method: "tools/list" });
      expect(messages).toHaveBeenLastCalledWith({ jsonrpc: "2.0", id, error: { code: -32603, message: expect.stringContaining("MCP") } });
    }
    expect(messages).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(messages.mock.calls)).not.toContain("private network fault");
  } finally {
    await transport.close();
  }
});

it("accepts an explicitly supported legacy version and refuses an unrelated version", async () => {
  const probe = (supported: string[]) => discoverMcpHttp(new URL(endpoint), async () => Response.json({
    jsonrpc: "2.0", id: null, error: { code: -32022, message: "Unsupported version", data: { supported } },
  }, { status: 400 }), { name: "Test", version: "1" }, new AbortController().signal);
  await expect(probe(["2025-11-25"])).resolves.toEqual({ kind: "legacy" });
  await expect(probe(["unknown"])).rejects.toMatchObject({ code: -32022 });
});

it("aborts a stalled discovery body on the caller's deadline without falling back", async () => {
  const controller = new AbortController();
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  const fetchFn = vi.fn(async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
  const probe = discoverMcpHttp(new URL(endpoint), fetchFn, { name: "Test", version: "1" }, controller.signal);
  await vi.waitFor(() => expect(body.locked).toBe(true));
  controller.abort(new Error("deadline"));
  await expect(probe).rejects.toThrow("deadline");
  expect(cancel).toHaveBeenCalledOnce();
  expect(fetchFn).toHaveBeenCalledOnce();
  expect(body.locked).toBe(false);
});

it("keeps a reachable non-MCP page distinct from a connection failure", async () => {
  const f = fixture(() => new Response("<html>Not MCP</html>", { headers: { "content-type": "text/html" } }));
  const result = await f.service.probeConnection({
    serverUrl: endpoint, headers: [{ name: "X-Project", value: "project", secret: false }],
  });
  expect(result).toMatchObject({ ok: false, problem: "not_mcp" });
  expect(f.posts).toHaveLength(1);
});

it("recognizes a legacy SSE initialize result framed by keepalives in the same probe budget", async () => {
  const f = fixture(({ message: { id, method } }) => {
    if (method === "server/discover") return new Response("Session required", { status: 400 });
    const message = { jsonrpc: "2.0", id, result: { serverInfo: { name: "Legacy" } } };
    return new Response(": ready\n\ndata: " + JSON.stringify(message) + "\n\n: keepalive\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const result = await f.service.probeConnection({
    serverUrl: endpoint, headers: [{ name: "X-Project", value: "project", secret: false }],
  });
  expect(result).toMatchObject({ ok: true, serverName: "Legacy" });
  expect(f.posts.map(({ message }) => message.method)).toEqual(["server/discover", "initialize"]);
  expect(f.posts[1].signal).toBe(f.posts[0].signal);
});

it("bounds the entire SSE response even if a server sends only keepalives", async () => {
  const cancel = vi.fn();
  const comment = Buffer.alloc(256 * 1024, "a");
  comment[0] = 58; // ":"
  comment[comment.length - 1] = 10; // LF
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < 41; i++) controller.enqueue(comment);
      controller.enqueue(Buffer.from('data: {"jsonrpc":"2.0","id":"pwragent-discover","result":{}}\n\n'));
    },
    cancel,
  });
  const fetchFn = vi.fn(async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
  await expect(discoverMcpHttp(new URL(endpoint), fetchFn, { name: "Test", version: "1" }, new AbortController().signal))
    .rejects.toThrow("size limit");
  expect(cancel).toHaveBeenCalledOnce();
  expect(fetchFn).toHaveBeenCalledOnce();
});

it("refreshes a private catalog after a resource read renews OAuth and blocks the old approval", async () => {
  const f = fixture(({ message: { id, method }, headers }) => {
    const renewed = headers.get("Authorization") === "Bearer fixture-renewed";
    if (method === "server/discover") return response(id, discovery);
    if (method === "resources/read") return renewed ? response(id, { contents: [] }) : new Response(null, { status: 401 });
    if (method === "tools/list") return response(id, { ttlMs: 60_000, cacheScope: "private", tools: [{
      name: "lookup", inputSchema: { type: "object", properties: {
        region: { type: "string", "x-mcp-header": renewed ? "New" : "Old" },
      } },
    }] });
    return response(id, { content: [] });
  }, "oauth");
  const { client, approved: previous } = await listedClient(f);
  await f.list();
  expect(f.posts.filter(({ message }) => message.method === "tools/list")).toHaveLength(1);
  await f.context("resources/read", { uri: "data://renew" });
  await expect(client.callTool({ name: "lookup", arguments: { region: "east" } })).rejects.toThrow(/List this server/);
  await expect(f.call(previous, { region: "east" })).rejects.toThrow(/Search again/);
  expect(f.posts.some(({ message }) => message.method === "tools/call")).toBe(false);
  const [current] = await f.list();
  expect(current.schemaRevision).not.toBe(previous.schemaRevision);
  await f.call(current, { region: "east" });
  const lists = f.posts.filter(({ message }) => message.method === "tools/list");
  expect(lists.map(({ headers }) => headers.get("Authorization"))).toEqual(["Bearer fixture-access", "Bearer fixture-renewed"]);
  expect(f.posts.at(-1)?.headers.get("Mcp-Param-New")).toBe("east");
  expect(f.posts.at(-1)?.headers.has("Mcp-Param-Old")).toBe(false);
});

it.each([
  ["public", "public", 2], ["private", "public", 4], ["public", "private", 4], ["public", undefined, 4],
] as const)("checks OAuth freshness for a %s then %s catalog", async (first, second, expectedPosts) => {
  const f = fixture(({ message: { id, method, params }, headers }) => {
    if (method === "server/discover") return response(id, discovery);
    if (method === "resources/read") return headers.get("Authorization") === "Bearer fixture-access"
      ? new Response(null, { status: 401 }) : response(id, { contents: [] });
    if (method === "tools/list") return response(id, params?.cursor === undefined
      ? { tools: [tool], nextCursor: "", ttlMs: 60_000, cacheScope: first }
      : { tools: [], ttlMs: 60_000, cacheScope: second });
    return response(id, { content: [], structuredContent: [] });
  }, "oauth");
  await f.list();
  await f.context("resources/read", { uri: "data://renew" });
  const [fresh] = await f.list();
  await f.call(fresh, { active: true });
  expect(f.posts.filter(({ message }) => message.method === "tools/list")).toHaveLength(expectedPosts);
  expect(f.posts.at(-1)?.headers.get("Mcp-Param-Active")).toBe("true");
});

it.each([200, 401])("only trusts the transport status for a JSON-RPC error over HTTP %i", async (status) => {
  const f = fixture(({ message: { id, method } }) => {
    if (method === "server/discover") return response(id, discovery);
    return Response.json({ jsonrpc: "2.0", id, error: {
      code: -32603, message: "private message", data: { status: status === 200 ? 401 : 429, networkCode: "ECONNRESET" },
    } }, { status });
  });
  const error = await f.list().catch((problem: unknown) => problem);
  expect(error).toMatchObject({ data: status === 200 ? { kind: "upstream_error" } : { kind: "upstream_http", status } });
  const health = (await f.service.listConnections()).find((item) => item.id === f.connection.id)?.discovery;
  expect(health?.authFailed === true).toBe(status === 401);
  expect(JSON.stringify([error, health])).not.toMatch(/private message|ECONNRESET/);
});

it.each([401, 429, 503, "network"] as const)("preserves only safe diagnostics on a %s tools/list failure", async (status) => {
  const f = fixture(({ message: { id, method } }) => {
    if (method === "server/discover") return response(id, discovery);
    if (status === "network") throw new TypeError("private connection detail", { cause: { code: "ECONNRESET" } });
    return new Response(status === 401 ? null : "private endpoint detail", { status });
  });
  const problem = await f.list().catch((error: unknown) => error);
  const diagnostic = status === "network" ? { kind: "upstream_network", networkCode: "ECONNRESET" }
    : { kind: "upstream_http", status };
  expect(problem).toMatchObject({ data: { phase: "tools/list", ...diagnostic } });
  const health = (await f.service.listConnections()).find((item) => item.id === f.connection.id)?.discovery;
  expect(health?.authFailed === true).toBe(status === 401);
  expect(health?.lastFailure?.message).toContain(status === "network" ? "ECONNRESET" : "HTTP " + status);
  expect(JSON.stringify([problem, health])).not.toContain("private");
  expect(f.posts.map(({ message }) => message.method)).toEqual(["server/discover", "tools/list"]);
});

it("retries a validation rejection with initialize during a Settings probe", async () => {
  const f = fixture(({ message: { id, method } }) => method === "server/discover"
    ? Response.json({ jsonrpc: "2.0", id, error: { code: -32602, message: "Missing session" } }, { status: 422 })
    : response(id, { serverInfo: { name: "Older" } }));
  const result = await f.service.probeConnection({
    serverUrl: endpoint, headers: [{ name: "X-Project", value: "project", secret: false }],
  });
  expect(result).toMatchObject({ ok: true, serverName: "Older" });
  expect(f.posts.map(({ message }) => message.method)).toEqual(["server/discover", "initialize"]);
});

it.each([401, 403, 407, 429, 503])("does not fall back from HTTP %i even with an unknown-method body", async (status) => {
  const f = fixture(({ message: { id } }) => Response.json({
    jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" },
  }, { status }));
  await expect(f.list()).rejects.toThrow();
  expect(f.posts.map(({ message }) => message.method)).toEqual(["server/discover"]);
});

it.each([[-32022, 400], [-32021, 422], [-32020, 400], [-32601, 404]])(
  "explains a reachable server's discovery rejection %i without exposing its text", async (code, status) => {
    const f = fixture(({ message: { id } }) => Response.json({
      jsonrpc: "2.0", id, error: { code, message: "private upstream message", data: { supported: ["unrecognized"] } },
    }, { status }));
    const result = await f.service.probeConnection({
      serverUrl: endpoint, headers: [{ name: "X-Project", value: "project", secret: false }],
    });
    expect(result).toMatchObject({ ok: false, problem: "incompatible_protocol", message: expect.stringContaining("MCP") });
    expect(JSON.stringify(result)).not.toMatch(/private|unrecognized|could not reach/);
    if (code === -32022) {
      expect(result).toMatchObject({ message: expect.stringContaining(version) });
      expect(await f.service.probeConnection({ serverUrl: endpoint })).toMatchObject(result);
    }
    expect(f.posts.map(({ message }) => message.method)).toEqual(code === -32022
      ? ["server/discover", "server/discover"] : ["server/discover"]);
  },
);

it("does not retry a private tool with the previous credential's routing after a 401", async () => {
  const f = fixture(({ message: { id, method }, headers }) => {
    if (method === "server/discover") return response(id, discovery);
    if (method === "tools/list") return response(id, { tools: [tool], cacheScope: "private", ttlMs: 60_000 });
    return headers.get("Authorization") === "Bearer fixture-access"
      ? new Response(null, { status: 401 }) : response(id, { content: [], structuredContent: [] });
  }, "oauth");
  const [listed] = await f.list();
  await expect(f.call(listed, { active: true })).rejects.toThrow(/authorization changed/i);
  expect(f.posts.filter(({ message }) => message.method === "tools/call")).toHaveLength(1);
  const [renewed] = await f.list();
  await f.call(renewed, { active: true });
  expect(f.posts.map(({ message }) => message.method)).toEqual(["server/discover", "tools/list", "tools/call", "tools/list", "tools/call"]);
});

it("binds an OAuth listing to the credential used after an initial 401", async () => {
  const f = fixture(({ message: { id, method }, headers }) => {
    if (method === "server/discover") return response(id, discovery);
    return headers.get("Authorization") === "Bearer fixture-access"
      ? new Response(null, { status: 401 }) : response(id, { tools: [tool], ttlMs: 60_000, cacheScope: "private" });
  }, "oauth");
  expect((await f.list())[0].toolName).toBe("lookup");
  expect((await f.list())[0].toolName).toBe("lookup");
  expect(f.posts.map(({ message }) => message.method)).toEqual(["server/discover", "tools/list", "tools/list"]);
});

it("rejects an in-flight private page that returns after a different request renewed OAuth", async () => {
  const sent = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const f = fixture(async ({ message: { id, method }, headers }) => {
    if (method === "server/discover") return response(id, discovery);
    const stale = headers.get("Authorization") === "Bearer fixture-access";
    if (method === "resources/read") return stale ? new Response(null, { status: 401 }) : response(id, { contents: [] });
    if (stale) {
      sent.resolve();
      await resume.promise;
    }
    return response(id, { tools: [{ ...tool, name: stale ? "old" : "new" }], ttlMs: 60_000, cacheScope: "private" });
  }, "oauth");
  const pending = f.list();
  await sent.promise;
  try {
    await f.context("resources/read", { uri: "data://renew" });
  } finally {
    resume.resolve();
  }
  await expect(pending).rejects.toThrow();
  expect((await f.list())[0].toolName).toBe("new");
});
