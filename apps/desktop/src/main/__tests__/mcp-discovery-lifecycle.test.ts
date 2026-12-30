import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpGatewayTool } from "../mcp-connections/mcp-gateway-catalog";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { MCP_GATEWAY_CATALOG_TTL_MS } from "../mcp-connections/mcp-connection-timeouts";
import { McpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import { McpDiscovery, mcpDiscoveryContext } from "../mcp-connections/mcp-discovery";
import { McpConnectionRegistry } from "../mcp-connections/mcp-connection-registry";
import { mcpClient, mcpClientStreamableHttp, mcpTypes } from "../mcp-connections/mcp-sdk";
import { verbatimElicitRequestSchema } from "../mcp-connections/mcp-upstream-elicitation";
const logs = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("../log", () => ({ getMainLogger: () => logs }));

const services: McpConnectionGatewayService[] = [];
const directories: string[] = [];
const secret = "fixture-access-token-never-log";
// An ordinary remote OAuth connection over Streamable HTTP.
const REMOTE_URL = "http://127.0.0.1:41733/mcp";
const grant = { connectionId: "fixture-remote", threadId: JSON.stringify(["gateway", "codex", "fixture-thread"]) };

type Internals = {
  grants: Map<string, typeof grant>;
  upstreamStarts: Map<string, unknown>;
  upstreamSessions: Map<string, unknown>;
  dispatchBridgeOperation: (token: string, bridgeGrant: typeof grant, operation: string, params: unknown, signal: AbortSignal, deadlineAt?: number) => Promise<unknown>;
};

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-mcp-discovery-"));
  directories.push(directory);
  const registry = new McpConnectionRegistry({ configPath: path.join(directory, "config.toml") });
  const remote = registry.create({ displayName: "Fixture remote", serverUrl: REMOTE_URL });
  if (remote.id !== grant.connectionId) throw new Error(`Unexpected fixture id ${remote.id}`);
  let initializeMs = 0;
  let listMs = 0;
  let callMs: number | undefined;
  let failure: "http503" | "http504" | "reset" | "sdk" | undefined;
  let pageCount = 1;
  const posts: Array<{ method: string; signal?: AbortSignal | null; at: number }> = [];
  const fetchFn = vi.fn(async (_url: string | URL, init?: RequestInit) => {
    if (init?.method === "GET") return new Response(null, { status: 405 });
    const request = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: { cursor?: string } };
    posts.push({ method: request.method, signal: init?.signal, at: Date.now() });
    if (request.method === "server/discover") return new Response("Initialize first", { status: 400 });
    if (request.method.startsWith("notifications/")) return new Response(null, { status: 202 });
    const delayMs = request.method === "initialize" ? initializeMs : request.method === "tools/call" ? callMs ?? listMs : listMs;
    if (delayMs) await new Promise<void>((resolve, reject) => {
      const abort = (): void => { clearTimeout(timer); reject(init?.signal?.reason); };
      const timer = setTimeout(() => { init?.signal?.removeEventListener("abort", abort); resolve(); }, delayMs);
      if (init?.signal?.aborted) abort();
      else init?.signal?.addEventListener("abort", abort, { once: true });
    });
    if (request.method === "initialize" && failure) {
      if (failure === "http503" || failure === "http504") return new Response(`private body ${secret}`, { status: failure === "http503" ? 503 : 504 });
      if (failure === "reset") throw new TypeError(`fetch failed ${secret}`, { cause: Object.assign(new Error("private cause"), { code: "ECONNRESET" }) });
      return Response.json({ jsonrpc: "2.0", id: request.id, error: { code: -32001, message: `private SDK error ${secret}` } });
    }
    const page = Number(request.params?.cursor ?? 1);
    const result = request.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0.0" } }
      : request.method === "tools/call" ? { content: [{ type: "text", text: "fixture result" }] }
      : { tools: [{ name: `lookup_${page}`, inputSchema: { type: "object" } }], ...(page < pageCount ? { nextCursor: String(page + 1) } : {}) };
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  });
  let storedCredential: string | undefined = JSON.stringify({ version: 1, credentials: {
    [remote.id]: { resourceUrl: REMOTE_URL, tokens: { access_token: secret, token_type: "bearer" } },
  } });
  const service = new McpConnectionGatewayService({
    registry, leaseManager: null, readGatewaySelection: async () => [grant.connectionId], fetchFn,
    settings: {
      resolvePwrSnapMcpCredential: async () => undefined,
      resolvePwrGitMcpCredential: async () => undefined,
      resolveMcpConnectionCredentials: async () => storedCredential,
      clearPwrSnapMcpCredential: async () => undefined,
      clearPwrGitMcpCredential: async () => undefined,
      clearMcpConnectionCredentials: async () => { storedCredential = undefined; },
      savePwrSnapMcpCredential: async () => undefined,
      saveMcpConnectionCredentials: async (value: string) => { storedCredential = value; },
    },
  });
  services.push(service);
  const internals = service as unknown as Internals;
  internals.grants.set("fixture", grant);
  return {
    service, internals, posts,
    configure(options: { initializeMs?: number; listMs?: number; callMs?: number; failure?: typeof failure; pageCount?: number }) {
      initializeMs = options.initializeMs ?? 0;
      listMs = options.listMs ?? 0;
      callMs = options.callMs;
      failure = options.failure;
      pageCount = options.pageCount ?? 1;
    },
    run(operation = "gateway/tools/list", signal = new AbortController().signal, deadlineAt = Date.now() + 60_000, params: unknown = {}) {
      return internals.dispatchBridgeOperation("fixture", grant, operation, params, signal, deadlineAt);
    },
  };
}

// The gateway loads the SDK on first use, and a module import finishes on
// real I/O that fake timers cannot advance. Load it first, so each case's
// clock measures discovery rather than racing a cold import.
beforeAll(async () => {
  await Promise.all([mcpTypes.load(), mcpClient.load(), mcpClientStreamableHttp.load(), verbatimElicitRequestSchema.load()]);
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(async () => {
  await Promise.all(services.splice(0).map(async (service) => await service.close()));
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe("MCP discovery lifecycle with the real SDK and a fake HTTP endpoint", () => {
  it("keeps routine discovery and HTTP traces out of the default log across pages", async () => {
    const f = fixture();
    f.configure({ pageCount: 3 });
    await expect(f.run()).resolves.toHaveLength(3);
    const traceMessages = [
      "MCP initialization waiter joined",
      "MCP discovery phase started",
      "MCP discovery phase completed",
      "MCP HTTP request started",
    ];
    for (const message of traceMessages) {
      expect(logs.info.mock.calls.map(([name]) => name)).not.toContain(message);
      expect(logs.debug.mock.calls.map(([name]) => name)).toContain(message);
    }
  });

  it("answers native startup after a 35-second initialize with accurate capabilities", async () => {
    const f = fixture();
    f.configure({ initializeMs: 35_000 });
    const startup = f.run("describe");
    await vi.advanceTimersByTimeAsync(35_000);
    await expect(startup).resolves.toMatchObject({ tools: true, resources: false, prompts: false });
    expect(logs.info).toHaveBeenCalledWith("MCP discovery phase completed", expect.objectContaining({ phase: "initialize", elapsedMs: 35_000 }));
    expect(f.posts.some((post) => post.method === "tools/list")).toBe(false);
    await expect(f.run()).resolves.toMatchObject([{ toolName: "lookup_1" }]);
    expect(f.posts.filter((post) => post.method === "initialize")).toHaveLength(1);
  });

  it("includes a 10-second initialize in the deadline for a 55-second list", async () => {
    const f = fixture();
    f.configure({ initializeMs: 10_000, listMs: 55_000 });
    const result = f.run().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toMatchObject({ data: { kind: "deadline", phase: "tools/list", page: 1, elapsedMs: 60_000 } });
    expect(f.posts.find((post) => post.method === "tools/list")?.signal?.aborted).toBe(true);
    const status = (await f.service.listConnections()).find((connection) => connection.id === grant.connectionId);
    expect(status).toMatchObject({ configured: true, state: "ready", discovery: { state: "failed", lastFailure: { message: expect.stringContaining("tools/list") } } });
    f.configure({});
    await expect(f.run()).resolves.toMatchObject([{ toolName: "lookup_1" }]);
    expect((await f.service.listConnections()).find((connection) => connection.id === grant.connectionId)?.discovery)
      .toMatchObject({ state: "ready", lastSuccessAt: expect.any(Number), lastFailure: expect.any(Object) });
  });

  it("shares initialization while isolating one cancelled waiter", async () => {
    const f = fixture();
    f.configure({ initializeMs: 35_000 });
    const controller = new AbortController();
    const first = f.run("gateway/tools/list", controller.signal).catch((error: unknown) => error);
    const sibling = f.run();
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect(await first).toMatchObject({ data: { kind: "cancelled", phase: "initialize" } });
    expect(f.posts.find((post) => post.method === "initialize")?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(35_000);
    await expect(sibling).resolves.toMatchObject([{ toolName: "lookup_1" }]);
    expect(f.posts.filter((post) => post.method === "initialize")).toHaveLength(1);
  });

  it.each(["cancel", "deadline"])("cleans an abandoned initialize after %s and retries independently", async (mode) => {
    const f = fixture();
    f.configure({ initializeMs: 1_000_000 });
    const controller = new AbortController();
    const result = f.run("gateway/tools/list", controller.signal).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    if (mode === "cancel") controller.abort();
    else await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toMatchObject({ data: { kind: mode === "cancel" ? "cancelled" : "deadline", phase: "initialize" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.posts.find((post) => post.method === "initialize")?.signal?.aborted).toBe(true);
    expect(f.internals.upstreamStarts.size).toBe(0);
    expect(f.internals.upstreamSessions.size).toBe(0);
    f.configure({});
    await expect(f.run()).resolves.toMatchObject([{ toolName: "lookup_1" }]);
    expect(f.posts.filter((post) => post.method === "initialize")).toHaveLength(2);
  });

  it("isolates later tool POSTs from inherited registration context and cancelled siblings", async () => {
    const f = fixture();
    await f.run();
    const abandoned = new AbortController();
    abandoned.abort();
    const registration = new McpDiscovery(grant.connectionId, Date.now() + 60_000, abandoned.signal);
    const params = { name: "lookup_1", arguments: {} };
    try {
      await expect(mcpDiscoveryContext.run(registration, async () => await f.run("tools/call", undefined, undefined, params)))
        .resolves.toMatchObject({ content: [{ text: "fixture result" }] });
    } finally {
      registration.close();
    }
    f.configure({ listMs: 1_000_000 });
    const controller = new AbortController();
    const waiting = f.run("tools/call", controller.signal, undefined, params).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    const post = f.posts.filter((post) => post.method === "tools/call").at(-1);
    f.configure({});
    await expect(f.run("tools/call", undefined, undefined, params)).resolves.toMatchObject({ content: [{ text: "fixture result" }] });
    controller.abort();
    expect(await waiting).toBeInstanceOf(Error);
    expect(post?.signal?.aborted).toBe(true);
    expect(f.internals.upstreamSessions.size).toBe(1);
    await expect(f.run("tools/call", undefined, undefined, params)).resolves.toMatchObject({ content: [{ text: "fixture result" }] });
  });

  it("keeps a gateway execution RPC alive beyond the discovery budget", async () => {
    const f = fixture();
    const base = { connectionId: grant.connectionId, scopeKey: grant.threadId, signal: new AbortController().signal };
    let tools: McpGatewayTool[] | undefined;
    const discovery = f.service.requestGatewayToolOperation({ ...base, operation: "gateway/tools/list" }).then((result) => { tools = result as McpGatewayTool[]; });
    await vi.waitFor(() => expect(tools).toBeDefined());
    await discovery;
    // Expire the non-listChanged catalog cache so the call revalidates upstream.
    await vi.advanceTimersByTimeAsync(MCP_GATEWAY_CATALOG_TTL_MS);
    f.configure({ listMs: 10_000, callMs: 90_000 });
    const listCount = f.posts.filter((post) => post.method === "tools/list").length;
    let result: unknown;
    let error: unknown;
    const call = f.service.requestGatewayToolOperation({
      ...base, operation: "gateway/tools/call", invocation: { ...tools![0], arguments: {} },
    }).then((value) => { result = value; }, (cause: unknown) => { error = cause; });
    await vi.waitFor(() => expect(f.posts.filter((post) => post.method === "tools/list")).toHaveLength(listCount + 1));
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(f.posts.some((post) => post.method === "tools/call")).toBe(true));
    await vi.advanceTimersByTimeAsync(61_000);
    // Includes 10 seconds validating the catalog and 61 seconds executing.
    // The short discovery deadline must not close this execution socket.
    expect(error).toBeUndefined();
    expect(result).toBeUndefined();
    expect(f.posts.find((post) => post.method === "tools/call")?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(29_000);
    await vi.waitFor(() => expect(result).toMatchObject({ content: [{ text: "fixture result" }] }));
    await call;
    expect(error).toBeUndefined();
  });

  it("still bounds gateway call catalog validation before executing a tool", async () => {
    const f = fixture();
    const base = { connectionId: grant.connectionId, scopeKey: grant.threadId, signal: new AbortController().signal };
    let tools: McpGatewayTool[] | undefined;
    const discovery = f.service.requestGatewayToolOperation({ ...base, operation: "gateway/tools/list" }).then((result) => { tools = result as McpGatewayTool[]; });
    await vi.waitFor(() => expect(tools).toBeDefined());
    await discovery;
    // Expire the non-listChanged catalog cache so the call must revalidate upstream.
    await vi.advanceTimersByTimeAsync(MCP_GATEWAY_CATALOG_TTL_MS);
    f.configure({ listMs: 65_000, callMs: 0 });
    const listCount = f.posts.filter((post) => post.method === "tools/list").length;
    let error: unknown;
    const call = f.service.requestGatewayToolOperation({
      ...base, operation: "gateway/tools/call", invocation: { ...tools![0], arguments: {} },
    }).catch((cause: unknown) => { error = cause; });
    await vi.waitFor(() => expect(f.posts.filter((post) => post.method === "tools/list")).toHaveLength(listCount + 1));
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(error).toMatchObject({ data: { kind: "deadline", phase: "tools/list" } }));
    await call;
    expect(f.posts.some((post) => post.method === "tools/call")).toBe(false);
  });

  it("keeps one deadline across initialization and paginated listing", async () => {
    const f = fixture();
    f.configure({ initializeMs: 10_000, listMs: 20_000, pageCount: 4 });
    const result = f.run().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toMatchObject({ data: { kind: "deadline", phase: "tools/list", page: 3 } });
    expect(f.posts.filter((post) => post.method === "tools/list")).toHaveLength(3);
  });

  it.each([
    ["http503", { kind: "upstream_http", status: 503, errorName: "StreamableHTTPError" }],
    ["http504", { kind: "upstream_http", status: 504 }],
    ["sdk", { kind: "sdk_timeout", code: -32001 }],
    ["reset", { kind: "upstream_network", networkCode: "ECONNRESET" }],
  ] as const)("returns sanitized, distinct diagnostics for %s", async (failure, diagnostic) => {
    const f = fixture();
    f.configure({ failure });
    const error = await f.run().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({ data: { ...diagnostic, connectionId: grant.connectionId, phase: "initialize", discoveryId: expect.any(String) } });
    expect(String(error)).not.toContain(secret);
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(JSON.stringify(logs.warn.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(logs.info.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(logs.debug.mock.calls)).not.toContain(secret);
    expect(f.internals.upstreamStarts.size).toBe(0);
  });

  it.each(["expired", "aborted"] as const)(
    "does not dispatch upstream tools/list when caller discovery is already %s",
    async (mode) => {
      const f = fixture();
      // Open the upstream session first via describe so tools/list has not been called yet.
      await expect(f.run("describe")).resolves.toMatchObject({ tools: true });
      expect(f.posts.filter((post) => post.method === "tools/list")).toHaveLength(0);
      const client = (f.internals.upstreamSessions.get("fixture") as { client: unknown }).client;
      const controller = new AbortController();
      if (mode === "aborted") controller.abort(new DOMException("Cancelled.", "AbortError"));
      const deadlineAt = mode === "expired" ? Date.now() - 1 : Date.now() + 60_000;
      const discovery = new McpDiscovery(grant.connectionId, deadlineAt, controller.signal);
      try {
        const readGatewayCatalog = (f.service as unknown as {
          readGatewayCatalog: (token: string, bridgeGrant: typeof grant, c: unknown, d: McpDiscovery) => Promise<unknown>;
        }).readGatewayCatalog.bind(f.service);
        const error = await readGatewayCatalog("fixture", grant, client, discovery).catch((cause: unknown) => cause);
        expect(error).toMatchObject({
          data: { kind: mode === "expired" ? "deadline" : "cancelled", phase: "tools/list", page: 1 },
        });
        expect(f.posts.filter((post) => post.method === "tools/list")).toHaveLength(0);
      } finally {
        discovery.close();
      }
    },
  );

  it("does not log local catalog invalidation or validation errors as upstream_error warnings", async () => {
    const f = fixture();
    await expect(f.run("describe")).resolves.toMatchObject({ tools: true });
    const session = f.internals.upstreamSessions.get("fixture") as {
      client: { listTools: () => Promise<{ tools: Array<{ name: string; inputSchema: { type: string } }> }> };
    };
    vi.spyOn(session.client, "listTools").mockResolvedValueOnce({
      tools: [
        { name: "dup", inputSchema: { type: "object" } },
        { name: "dup", inputSchema: { type: "object" } },
      ],
    });
    logs.warn.mockClear();
    const first = f.run("gateway/tools/list");
    const second = f.run("gateway/tools/list");
    await expect(first).rejects.toThrow("duplicate tool names");
    await expect(second).rejects.toThrow("duplicate tool names");
    expect(logs.warn.mock.calls.some(([, fields]) => (fields as { kind?: string } | undefined)?.kind === "upstream_error")).toBe(false);
  });
});
