import { createHash } from "node:crypto";
import type { Socket } from "node:net";
import * as http from "node:http";
import * as readline from "node:readline";
import { Duplex, PassThrough } from "node:stream";
import { json } from "node:stream/consumers";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { MaterializeDirectoryLaunchpadRequest } from "@pwragent/shared/contracts/agent";
import { expect, it, vi } from "vitest";
import { agentToolSuccess } from "../agent-tools/agent-tool-definition";
import { AgentToolMcpServer, type AgentToolHttpMcpServerConfig } from "../agent-tools/agent-tool-mcp-server";
import { buildAgentToolStdioServer } from "../agent-tools/agent-tool-mcp-stdio";
import { AgentToolRouter, type AgentMcpTool } from "../agent-tools/agent-tool-router";
import { buildCurrentTurnInputSourceTool } from "../agent-tools/current-turn-input-source-tool";
import { buildResearchToolDefinitions } from "../agent-tools/pwragent-research-agent-tools";
import { buildPwrAgentFederationToolDefinitions, buildPwrAgentFederationToolRouter } from "../agent-tools/pwragent-federation-agent-tools";
import {
  buildPwrAgentThreadOrchestrationToolDefinitions,
  buildPwrAgentThreadOrchestrationToolRouter,
} from "../agent-tools/pwragent-thread-orchestration-agent-tools";
import { buildPwrAgentToolGuideDefinition } from "../agent-tools/pwragent-tool-guide";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { LaunchpadCreationOperations } from "../app-server/launchpad-creation-operations";
import { buildRedirectTodoDedupeKey } from "../app-server/provider-automation-todo-redirect";
import { createFederationAgentToolsHandler } from "../federation/federation-agent-tools-service";
import { prepareJsonSchemaValidator } from "../mcp-connections/mcp-gateway-catalog";
import { createRemoteMcpTransport, listUpstreamTools } from "../mcp-connections/mcp-modern-transport";
import {
  createAgentOverlay,
  createOverlayStoreMock,
  emitStartedTurn,
  MockBackendClient,
  nonRepositoryCwd,
} from "./helpers/backend-registry-fixture";

const revision = "2026-07-28";
const protocol = "io.modelcontextprotocol/protocolVersion";
const capabilities = "io.modelcontextprotocol/clientCapabilities";
const serverInfo = "io.modelcontextprotocol/serverInfo";
const identity = { backend: "codex", threadId: "parent", turnId: "turn" } as const;
const sourceName = "get_current_turn_input_source";
const meta = { [protocol]: revision, [capabilities]: {}, threadId: identity.threadId };

function setup() {
  const source = vi.fn(() => "desktop" as const);
  const router = new AgentToolRouter([buildCurrentTurnInputSourceTool(source)]);
  const owner = new AgentToolMcpServer({
    verifyCodexThreadId: true,
    resolveCallContext: () => identity,
    resolveCatalogs: () => [{ id: "app_management", router }],
  });
  return { owner, source };
}

function request(method: string, params: object = {}, id: string | number = 1) {
  return { jsonrpc: "2.0", id, method, params: { _meta: meta, ...params } };
}

// Exercise the real SDK response stream after authentication. Cancelling the
// reader here fixes the ordering with respect to dispatch without TCP timing.
function streamCall(owner: AgentToolMcpServer) {
  owner["contextsByToken"].set("fixture", identity);
  return owner["handleMcpProtocolRequest"]({
    token: "fixture", clientContext: identity,
    request: new Request("http://127.0.0.1/mcp", {
      method: "POST", body: JSON.stringify(request("tools/call", { name: sourceName })),
      headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        "Mcp-Protocol-Version": revision, "Mcp-Method": "tools/call", "Mcp-Name": sourceName,
      },
    }),
  });
}

it.each(["authorization", "dispatch"])("honors an HTTP stream cancellation during %s", async (phase) => {
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const dispatch = vi.fn(async (_signal?: AbortSignal) => {
    paused.resolve();
    await resume.promise;
    return { ok: true as const, data: {} };
  });
  const router = new AgentToolRouter([{
    ...buildCurrentTurnInputSourceTool(() => "desktop"),
    dispatch: (_args, context) => dispatch(context.signal),
  }]);
  const owner = new AgentToolMcpServer({
    resolveCallContext: () => identity, resolveCatalogs: () => [{ id: "app_management", router }],
    authorizeToolCall: async () => {
      if (phase === "authorization") {
        paused.resolve();
        await resume.promise;
      }
      return undefined;
    },
  });
  try {
    const response = await streamCall(owner);
    await paused.promise;
    await response.body!.cancel();
    if (phase === "dispatch") expect(dispatch.mock.calls[0]?.[0]?.aborted).toBe(true);
    resume.resolve();
    await setImmediate();
    if (phase === "authorization") expect(dispatch).not.toHaveBeenCalled();
  } finally {
    resume.resolve();
    await owner.close();
  }
});

async function post(
  registration: AgentToolHttpMcpServerConfig,
  body: ReturnType<typeof request>,
  overrides: Record<string, string | undefined> = {},
  encodedBody = JSON.stringify(body),
) {
  const headers = new Headers(registration.headers.map(({ name, value }) => [name, value] as [string, string]));
  headers.set("Content-Type", "application/json");
  headers.set("Accept", "application/json, text/event-stream");
  headers.set("MCP-Protocol-Version", revision);
  headers.set("Mcp-Method", body.method);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) headers.delete(key);
    else headers.set(key, value);
  }
  const response = await fetch(registration.url, { method: "POST", headers, body: encodedBody });
  const text = await response.text();
  const stream = response.headers.get("Content-Type")?.startsWith("text/event-stream");
  const frames = stream ? text.split("\n").filter(line => line.startsWith("data:") && line.slice(5).trim())
    .map(line => JSON.parse(line.slice(5))) : [JSON.parse(text)];
  return { status: response.status, session: response.headers.get("Mcp-Session-Id"), reply: frames.at(-1), stream };
}

it("discovers the private catalog with per-request metadata and no session", async () => {
  const { owner } = setup();
  try {
    const { server } = await owner.registerClient(identity);
    const cache = { resultType: "complete", ttlMs: 0, cacheScope: "private", _meta: { [serverInfo]: { name: "pwragent" } } };
    const discovery = await post(server, request("server/discover"));
    expect(discovery).toMatchObject({ status: 200, session: null, reply: { id: 1, result: {
      ...cache, supportedVersions: expect.arrayContaining([revision]), capabilities: { tools: {} }, instructions: expect.any(String),
    } } });
    expect(await post(server, request("tools/list"))).toMatchObject({
      status: 200, session: null, reply: { result: { ...cache, tools: [{ name: sourceName }] } },
    });
  } finally {
    await owner.close();
  }
});

it.each(["server/discover", "skills/get", "resources/read", "tools/list"])(
  "does not return a private %s result after session revocation during policy lookup",
  async (method) => {
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const router = new AgentToolRouter([buildPwrAgentToolGuideDefinition()]);
    const owner = new AgentToolMcpServer({
      resolveCallContext: () => identity,
      resolveCatalogs: async () => {
        paused.resolve();
        await resume.promise;
        return [{ id: "app_management", router }];
      },
    });
    try {
      const registration = await owner.registerClient({ ...identity, sessionRegistration: true });
      const uri = "skill://tool-guide/SKILL.md";
      const pending = post(registration.server, request(method, { uri }), method === "resources/read" ? { "Mcp-Name": uri } : {});
      await paused.promise;
      registration.releaseSessionRegistration!();
      resume.resolve();
      const { reply } = await pending;
      expect(reply.result).toBeUndefined();
      expect(reply.error.code).toBe(-32600);
      expect(registration.readListedCheckoutTools?.()).toBeUndefined();
    } finally {
      resume.resolve();
      await owner.close();
    }
  },
);

it("accepts an inline call and rechecks the bound Codex thread on every HTTP request", async () => {
  const { owner, source } = setup();
  try {
    const { server } = await owner.registerClient(identity);
    const headers = { "Mcp-Name": sourceName };
    const call = request("tools/call", { name: sourceName }, "first");
    expect(await post(server, call, headers)).toMatchObject({
      status: 200, stream: true, session: null,
      reply: { id: "first", result: { resultType: "complete", structuredContent: { source: "desktop" } } },
    });
    const wrong = request("tools/call", { name: sourceName, _meta: { ...meta, threadId: "child" } });
    expect(await post(server, wrong, headers)).toMatchObject({
      status: 200, reply: { result: { isError: true, structuredContent: { code: "forbidden" } } },
    });
    expect(source).toHaveBeenCalledOnce();
  } finally {
    await owner.close();
  }
});

it("returns modern protocol errors before tool dispatch and preserves the request ID", async () => {
  const { owner, source } = setup();
  try {
    const { server } = await owner.registerClient(identity);
    const body = request("tools/call", { name: sourceName }, "r");
    const headers = { "Mcp-Name": sourceName };
    for (const bad of [
      {}, { "Mcp-Name": "other" }, { "Mcp-Name": "=?base64?**?=" },
      { ...headers, "Mcp-Method": "tools/list" }, { ...headers, "Mcp-Method": undefined },
      { ...headers, "MCP-Protocol-Version": undefined }, { ...headers, "MCP-Protocol-Version": "2025-11-25" },
    ]) {
      expect(await post(server, body, bad)).toMatchObject({ status: 400, reply: { id: "r", error: { code: -32020 } } });
    }
    expect(await post(server, request("tools/call", { name: sourceName, _meta: { [protocol]: revision } }), headers))
      .toMatchObject({ status: 400, reply: { id: 1, error: { code: -32602 } } });
    const unknown = request("server/discover", { _meta: { ...meta, [protocol]: "2099-04-01" } });
    expect(await post(server, unknown, { "MCP-Protocol-Version": "2099-04-01" })).toMatchObject({
      status: 400, reply: { id: 1, error: { code: -32022, data: {
        requested: "2099-04-01", supported: expect.arrayContaining([revision]),
      } } },
    });
    expect(await post(server, request("unknown/method"))).toMatchObject({
      status: 404, reply: { id: 1, error: { code: -32601 } },
    });
    for (const method of ["GET", "DELETE"]) {
      const headers = Object.fromEntries(server.headers.map(({ name, value }) => [name, value]));
      const response = await fetch(server.url, {
        method, headers: { ...headers, "Mcp-Protocol-Version": revision, Accept: "text/event-stream" },
      });
      await response.body?.cancel();
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("POST");
    }
    expect(source).not.toHaveBeenCalled();
  } finally {
    await owner.close();
  }
});

it("distinguishes malformed JSON from invalid envelopes on modern HTTP", async () => {
  const { owner } = setup();
  try {
    const { server } = await owner.registerClient(identity);
    for (const [body, code] of [["{", -32700], ["", -32700], ["null", -32600], ["{}", -32600]] as const) {
      expect(await post(server, request("server/discover"), {}, body)).toMatchObject({
        status: 400, reply: { jsonrpc: "2.0", error: { code } },
      });
    }
  } finally {
    await owner.close();
  }
});

async function openStdio(owner: AgentToolMcpServer) {
  const replies: unknown[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      replies.push(JSON.parse(chunk.toString()));
      done();
    },
  }) as Socket;
  socket.setTimeout = () => socket;
  owner["contextsByToken"].set("fixture", identity);
  owner["codexStdioTokens"].add("fixture");
  await owner["openCodexSession"](socket, "fixture", () => !socket.destroyed);
  const send = (...frames: object[]) => socket.emit("data", Buffer.from(frames.map(frame => JSON.stringify(frame) + "\n").join("")));
  return { socket, replies, send };
}

it("returns invalid params for malformed metadata without losing concurrent stdio requests", async () => {
  const { owner, source } = setup();
  const { socket, replies, send } = await openStdio(owner);
  try {
    send(request("tools/call", { name: sourceName }, "pending"),
      request("server/discover", { _meta: null }, 0),
      request("server/discover", { _meta: [] }, ""),
      request("tools/call", { name: sourceName, _meta: { ...meta, progressToken: null } }, 1),
      request("server/discover", { _meta: { ...meta, "io.modelcontextprotocol/related-task": {} } }, "bad-task"),
      request("tools/list", {}, "after"));
    await setImmediate();
    expect(socket.destroyed).toBe(false);
    expect(source).toHaveBeenCalledOnce();
    expect(replies).toHaveLength(6);
    for (const id of [0, "", 1, "bad-task"]) expect(replies).toContainEqual(expect.objectContaining({
      id, error: expect.objectContaining({ code: -32602 }),
    }));
    for (const id of ["pending", "after"]) expect(replies).toContainEqual(expect.objectContaining({
      id, result: expect.objectContaining({ resultType: "complete" }),
    }));
  } finally {
    socket.destroy();
    await owner.close();
  }
});

it("rejects non-string list cursors on HTTP and stdio without an internal SDK error", async () => {
  const { owner } = setup();
  const { socket, replies, send } = await openStdio(owner);
  try {
    const { server } = await owner.registerClient(identity);
    for (const cursor of [null, 1]) {
      const body = request("tools/list", { cursor });
      const reply = { id: body.id, error: { code: -32602 } };
      send(body);
      await setImmediate();
      expect.soft(replies.at(-1)).toMatchObject(reply);
      expect.soft(await post(server, body)).toMatchObject({ status: 400, reply });
    }
    expect(socket.destroyed).toBe(false);
  } finally {
    socket.destroy();
    await owner.close();
  }
});

it.each([0, "", 2])("cancels only the original stdio call when an ID is reused in one read (%j)", async (id) => {
  const { owner, source } = setup();
  const { socket, replies, send } = await openStdio(owner);
  try {
    send(request("tools/call", { name: sourceName }, id),
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } },
      request("tools/list", {}, id));
    await setImmediate();
    expect.soft(source).not.toHaveBeenCalled();
    expect(replies).toMatchObject([{ id, result: { tools: [{ name: sourceName }] } }]);
  } finally {
    socket.destroy();
    await owner.close();
  }
});

it("keeps the authenticated stdio channel open for version recovery, inline calls and cancellation", async () => {
  const { owner, source } = setup();
  const { socket, replies, send } = await openStdio(owner);
  try {
    send(request("server/discover", { _meta: { ...meta, [protocol]: "2099-04-01" } }, 0));
    await setImmediate();
    expect(replies).toMatchObject([{ id: 0, error: { code: -32022 } }]);
    send(request("tools/call", { name: sourceName }, 1));
    await setImmediate();
    expect(replies[1]).toMatchObject({ id: 1, result: { resultType: "complete", structuredContent: { source: "desktop" } } });
    send(request("tools/call", { name: sourceName }, 2),
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
    await setImmediate();
    send(request("server/discover", {}, 3));
    await setImmediate();
    expect(replies.slice(2)).toMatchObject([{ id: 3, result: { supportedVersions: expect.arrayContaining([revision]) } }]);
    send(request("tools/call", { name: sourceName, _meta: { threadId: identity.threadId } }, 4));
    await setImmediate();
    expect(replies.at(-1)).toMatchObject({ id: 4, error: { code: -32602 } });
    send(request("tools/list", {}, 5),
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 5 } });
    await setImmediate();
    expect(owner["codexCheckoutListings"].has("fixture")).toBe(false);
    send(request("tools/list", {}, 5));
    await setImmediate();
    expect(replies.at(-1)).toMatchObject({ id: 5, result: { tools: [{ name: sourceName }] } });
    expect(owner["codexCheckoutListings"].has("fixture")).toBe(true);
    expect(source).toHaveBeenCalledOnce();
    expect(socket.destroyed).toBe(false);
  } finally {
    socket.destroy();
    await owner.close();
  }
});

async function connectClient(client: Client, server: AgentToolHttpMcpServerConfig) {
  const transport = await createRemoteMcpTransport(new URL(server.url), (url, init) => {
    const headers = new Headers(init?.headers);
    for (const { name, value } of server.headers) headers.set(name, value);
    return fetch(url, { ...init, headers });
  }, "Fixture", new AbortController().signal);
  await client.connect(transport);
  return (await listUpstreamTools(client)).tools;
}

it("binds argument-only client retries to the same operation as native MCP metadata", async () => {
  const inputs: Record<string, Record<string, unknown>> = {
    create_instance_thread: { instanceId: "instance", projectKey: "project" },
    handoff_task: { task: "Inspect fixture" },
    move_thread_workspace: { direction: "local-to-worktree" },
    research_assign: { runId: "r", itemId: "i", expectedVersion: 1, task: "Inspect" },
    research_start: { objective: "Fixture", approaches: [{ title: "Study", task: "Inspect" }], workspaceMode: "none" },
    research_update: { runId: "r", command: { action: "finish" } },
    start_review: { target: { type: "baseBranch", branch: "main" } },
  };
  const definitions = [
    ...buildPwrAgentThreadOrchestrationToolDefinitions(undefined),
    ...buildPwrAgentFederationToolDefinitions(undefined),
    ...buildResearchToolDefinitions(async () => ({})),
  ];
  const router = new AgentToolRouter(definitions.map(tool => ({
    ...tool, dispatch: (args, context) => agentToolSuccess({ args, callId: context.callId }),
  })));
  const owner = new AgentToolMcpServer({
    verifyCodexThreadId: true,
    resolveCallContext: () => identity,
    resolveCatalogs: () => [{ id: "thread_orchestration", router }],
  });
  const client = new Client({ name: "Fixture", version: "1" });
  try {
    const { server } = await owner.registerClient(identity);
    const tools = await connectClient(client, server);
    const keyed = tools.filter(tool => Object.hasOwn(tool.inputSchema.properties as object, "idempotencyKey"));
    expect(keyed.map(tool => tool.name)).toEqual(Object.keys(inputs));
    const ids = new Set<string>();
    for (const { name, inputSchema } of keyed) {
      expect(inputSchema.properties).toMatchObject({ idempotencyKey: { type: "string", maxLength: 256 } });
      const args = inputs[name];
      const call = async (params: object, id: number) => (await post(server,
        request("tools/call", { name, ...params }, id), { "Mcp-Name": name })).reply.result.structuredContent;
      const unkeyedFirst = await call({ arguments: args }, 1);
      const unkeyedSecond = await call({ arguments: args }, 1);
      expect(unkeyedFirst).toEqual({ args, callId: expect.any(String) });
      expect(unkeyedSecond).toEqual({ args, callId: expect.any(String) });
      expect(unkeyedSecond.callId).not.toBe(unkeyedFirst.callId);
      expect(await call({ arguments: { ...args, idempotencyKey: " \t" } }, 1)).toMatchObject({ code: "forbidden" });
      expect(await call({ arguments: { ...args, idempotencyKey: "😀".repeat(257) } }, 1)).toMatchObject({ code: "forbidden" });
      expect(await call({ arguments: { ...args, idempotencyKey: null } }, 1)).toMatchObject({ code: "forbidden" });
      const idempotencyKey = "a".repeat(256);
      const native = await call({ arguments: args, _meta: { ...meta, "com.pwrdrvr.pwragent/idempotencyKey": idempotencyKey } }, 2);
      expect(native).toEqual({ args, callId: expect.any(String) });
      const validate = await prepareJsonSchemaValidator(inputSchema);
      expect(validate(args), name).toBeUndefined();
      expect(validate({ ...args, idempotencyKey: " \t" }), name).toBeDefined();
      const fromClient = async (key: string) => {
        const input = { ...args, idempotencyKey: key };
        expect(validate(input), name).toBeUndefined();
        return (await client.callTool({ name, arguments: input, _meta: { threadId: identity.threadId } })).structuredContent;
      };
      expect(await fromClient(idempotencyKey)).toEqual(native);
      const independent = await fromClient("second");
      expect(independent).toEqual({ args, callId: expect.any(String) });
      expect(independent).not.toEqual(native);
      expect(await fromClient("second")).toEqual(independent);
      ids.add(native.callId);
    }
    expect(ids.size).toBe(keyed.length);
    // A modern listing must not mutate the shared legacy and script definitions.
    expect(router.buildMcpTools().some(tool => Object.hasOwn(tool.inputSchema.properties as object, "idempotencyKey"))).toBe(false);
  } finally {
    await client.close();
    await owner.close();
  }
});

it("retries Code Mode handoffs through the registered MCP endpoint without duplicate work", async () => {
  const codexClient = new MockBackendClient({
    initializeResult: { methods: ["thread/start", "thread/list", "turn/start"] },
    threads: [{
      id: identity.threadId, title: "Fixture", titleSource: "explicit", source: "codex",
      linkedDirectories: [], updatedAt: 1000,
    }],
  });
  const registry = createDesktopBackendRegistry({
    codexClient,
    overlayStore: createOverlayStoreMock({ overlays: { "codex:parent": createAgentOverlay(identity.threadId) } }),
    createScratchProjectDirectory: async () => nonRepositoryCwd,
    threadTitleGenerationService: null,
    pdfToolMcpServer: null,
  });
  try {
    await emitStartedTurn(registry, identity.backend, identity.threadId, identity.turnId);
    const { server } = await registry["agentToolMcpServer"]!.registerClient(identity);
    const listing = await post(server, request("tools/list"));
    const tools: AgentMcpTool[] = listing.reply.result.tools;
    const name = "handoff_task";
    const tool = tools.find(candidate => candidate.name === name);
    if (!tool) throw new Error("Missing handoff_task");
    const validate = await prepareJsonSchemaValidator(tool.inputSchema);
    // Code Mode supplies only the arguments. The connector owns the envelope
    // and assigns each attempt a new JSON-RPC ID.
    let id = 0;
    const call = async (args: object, key?: string) => {
      const response = await post(server, request("tools/call", {
        name, arguments: args, _meta: { ...meta, "com.pwrdrvr.pwragent/idempotencyKey": key },
      }, ++id), { "Mcp-Name": name });
      return response.reply.result.structuredContent;
    };
    const args = { task: "Inspect fixture", workspaceMode: "none" };
    const handoff = { ...args, idempotencyKey: "child-1" };
    expect(validate(handoff)).toBeUndefined();
    // A raw MCP caller can skip client validation. A valid key must not
    // admit unknown fields or reserve a receipt for a malformed handoff.
    const malformed = { ...handoff, unexpected: true };
    expect(validate(malformed)).toBeDefined();
    expect(await call(malformed)).toMatchObject({ code: "invalid_arguments" });
    expect(await call({ ...args, unexpected: true }, handoff.idempotencyKey)).toMatchObject({ code: "invalid_arguments" });
    expect(codexClient.startTurnCalls).toHaveLength(0);
    const child = await call(handoff);
    expect(child).toMatchObject({ threadId: expect.any(String), handoffId: expect.any(String) });
    expect(await call(handoff)).toEqual(child);
    expect(await call({ ...handoff, task: "Different task" })).toMatchObject({ code: "invalid_arguments" });
    expect(codexClient.startTurnCalls).toHaveLength(1);
  } finally {
    await registry.close();
  }
});

it("rechecks Codex authority before replaying handoff and instance creation receipts", async () => {
  const codexClient = new MockBackendClient({});
  const registry = createDesktopBackendRegistry({
    codexClient, overlayStore: createOverlayStoreMock(), pdfToolMcpServer: null, threadTitleGenerationService: null,
  });
  // Keep real handoff admission and owner receipts, replacing the work behind them.
  const { threadWorkspaceService } = registryModules(registry);
  const handoff = vi.fn(async () => ({ ok: true, data: { ...identity, assigned: true } } as const));
  threadWorkspaceService["performHandoffTaskToThread"] = handoff;
  const owners = new Map(["pwr_a", "pwr_b"].map(id => [id, new LaunchpadCreationOperations()]));
  const create = vi.fn(async () => ({
    backend: "codex", threadId: "child", workMode: "local", executionMode: "default",
  } as const));
  const orchestration = buildPwrAgentThreadOrchestrationToolRouter(request => {
    if (request.operation !== "handoff_task") throw new Error("Unexpected operation");
    return threadWorkspaceService.handoffTaskToThread(request);
  });
  const directory = { key: "dir:/repo", kind: "directory", label: "Repo", path: "/repo", threadKeys: [], needsAttentionCount: 0 };
  const federation = buildPwrAgentFederationToolRouter(createFederationAgentToolsHandler({
    runtime: () => ({
      health: async () => ({
        instanceId: "pwr_viewer",
        peers: [...owners.keys()].map(id => ({ id, status: "connected", label: id, capabilities: ["thread_navigation"] })),
      }),
      remoteNavigationQueryPage: async () => ({ protocol: 2, complete: true, directories: [directory] }),
      remoteNavigationLaunchpadConfig: async () => ({
        protocol: 2, directoryKey: directory.key, defaults: { backend: "codex", executionMode: "default", workMode: "local" },
      }),
      remoteBackend: ({ instanceId }: { instanceId: string }) => ({
        materializeDirectoryLaunchpad: (request: MaterializeDirectoryLaunchpadRequest) =>
          owners.get(instanceId)!.run(request, "pwr_viewer", create),
      }),
      mountCreatedThreadOnTurnViewers: async () => [],
    }) as never,
  }));
  let allowed = true;
  const owner = new AgentToolMcpServer({
    verifyCodexThreadId: true, resolveCallContext: () => identity,
    resolveCatalogs: () => [
      { id: "thread_orchestration", router: orchestration },
      { id: "federation", router: federation },
    ],
    authorizeToolCall: () => allowed ? undefined : "Denied by policy",
  });
  const client = new Client({ name: "Fixture", version: "1" });
  const { threadId, turnId } = identity;
  try {
    await registry.publishLocalEvent({
      backend: "codex", notification: { method: "turn/started", params: { threadId, turnId, turn: { id: turnId } } },
    });
    await connectClient(client, (await owner.registerClient(identity)).server);
    for (const [name, args, work] of [
      ["handoff_task", { task: "Inspect fixture" }, handoff],
      ["create_instance_thread", { instanceId: "pwr_a", projectKey: directory.key, input: "Inspect fixture" }, create],
    ] as const) {
      const call = async (key: string, extra: object = {}, metadata: Record<string, unknown> = { threadId }) => (await client.callTool({
        name, arguments: { ...args, ...extra, idempotencyKey: key }, _meta: metadata,
      })).structuredContent;
      expect(await call("first", {}, { threadId: "other" })).toMatchObject({ code: "forbidden" });
      expect(await call("first", {}, { ...meta, "com.pwrdrvr.pwragent/idempotencyKey": "other" }))
        .toMatchObject({ code: "invalid_arguments" });
      expect(work).not.toHaveBeenCalled();
      const [first, concurrent] = await Promise.all([call("first"), call("first")]);
      expect(first).toMatchObject({ threadId: expect.any(String) });
      expect(concurrent).toEqual(first);
      allowed = false;
      expect(await call("first")).toMatchObject({ code: "forbidden" });
      allowed = true;
      expect(await call("first")).toEqual(first);
      if (name === "handoff_task") {
        expect(await call("first", { task: "Different" })).toMatchObject({ code: "invalid_arguments" });
      } else {
        expect(await call("first", { input: "Different" })).toMatchObject({ code: "invalid_arguments" });
        expect(await call("first", { instanceId: "pwr_b" })).toMatchObject({ code: "invalid_arguments" });
      }
      expect(work).toHaveBeenCalledOnce();
      expect(await call("second")).toMatchObject({ threadId: expect.any(String) });
      expect(work).toHaveBeenCalledTimes(2);
    }
    expect(codexClient.lastStartTurnParams).toBeUndefined();
  } finally {
    await client.close();
    await owner.close();
    await registry.close();
  }
});

it("preserves receipt identity across Codex stdio retries with new request IDs", async () => {
  const calls: Array<string | undefined> = [];
  const router = buildPwrAgentThreadOrchestrationToolRouter(({ context }) => {
    calls.push(context.callId);
    return { ok: true, data: { ...identity, assigned: true } };
  });
  const owner = new AgentToolMcpServer({
    verifyCodexThreadId: true,
    resolveCallContext: () => identity,
    resolveCatalogs: () => [{ id: "thread_orchestration", router }],
  });
  const { socket, replies, send } = await openStdio(owner);
  try {
    const args = { task: "Inspect fixture", idempotencyKey: "child-1" };
    for (const id of [1, 2]) {
      send(request("tools/call", { name: "handoff_task", arguments: args }, id));
      await vi.waitFor(() => expect(replies.at(-1)).toMatchObject({
        id, result: { structuredContent: { assigned: true } },
      }));
    }
    expect(calls).toEqual([expect.any(String), calls[0]]);
  } finally {
    socket.destroy();
    await owner.close();
  }
});

it("admits one auto-fix review across concurrent and later single-object Code Mode retries", async () => {
  const { threadId, turnId } = identity;
  const codexClient = new MockBackendClient({
    initializeResult: { methods: ["thread/start", "turn/start", "turn/interrupt", "review/start"] },
  });
  const registry = createDesktopBackendRegistry({
    codexClient, overlayStore: createOverlayStoreMock(), pdfToolMcpServer: null, threadTitleGenerationService: null,
  });
  const { managedReviewService, turnState } = registryModules(registry);
  const admit = vi.spyOn(managedReviewService, "startReviewFromAgentTool");
  const router = buildPwrAgentThreadOrchestrationToolRouter(req => {
    if (req.operation !== "start_review") throw new Error("Unexpected operation");
    return managedReviewService.startReviewFromAgentTool(req);
  });
  const args = {
    target: { type: "baseBranch", branch: "main" }, afterReview: "auto-fix",
    continuation: "Finish verification and open the PR.",
  };
  const authorized: unknown[] = [];
  const client = new Client({ name: "Fixture", version: "1" });
  const owner = new AgentToolMcpServer({
    verifyCodexThreadId: true,
    resolveCallContext: () => identity,
    resolveCatalogs: () => [{ id: "thread_orchestration", router }],
    authorizeToolCall: input => {
      authorized.push(input.arguments);
      return undefined;
    },
  });
  try {
    await registry.publishLocalEvent({
      backend: "codex", notification: { method: "turn/started", params: { threadId, turnId, turn: { id: turnId } } },
    });
    const { server } = await owner.registerClient(identity);
    await connectClient(client, server);
    const call = async (input: Record<string, unknown>, key?: string) => (await client.callTool({
      name: "start_review", arguments: input, _meta: { threadId, "com.pwrdrvr.pwragent/idempotencyKey": key },
    })).structuredContent;
    const keyed = { ...args, idempotencyKey: "review-1" };
    const nested = { _meta: { "com.pwrdrvr.pwragent/idempotencyKey": "nested" } };
    expect(await call({ ...args, ...nested })).toMatchObject({ code: "invalid_arguments" });
    for (const invalid of ["", " ", "x".repeat(257), 1, null]) {
      expect(await call({ ...args, idempotencyKey: invalid })).toMatchObject({ code: "forbidden" });
    }
    expect(await call(keyed, "different")).toMatchObject({ code: "invalid_arguments" });
    expect(await call({ ...keyed, unexpected: true })).toMatchObject({ code: "invalid_arguments" });
    expect(await call({ ...keyed, ...nested })).toMatchObject({ code: "invalid_arguments" });
    expect(admit).not.toHaveBeenCalled();
    expect(turnState.reviewQueue.list(identity)).toHaveLength(0);
    const [first, concurrent] = await Promise.all([call(keyed), call(keyed)]);
    expect(first).toMatchObject({ ...args, status: "scheduled", pendingReviewId: expect.any(String) });
    expect(concurrent).toEqual(first);
    expect(authorized.slice(-2)).toEqual([args, args]);
    expect(await call(keyed)).toEqual(first);
    expect(await call(keyed, "review-1")).toEqual(first);
    expect(await call({ ...keyed, continuation: "Different" })).toMatchObject({ code: "forbidden" });
    const queue = turnState.reviewQueue.list(identity);
    expect(queue).toMatchObject([
      { status: "scheduled", pendingReviewId: expect.any(String), request: args },
    ]);
    expect(first).toMatchObject({ pendingReviewId: queue[0].pendingReviewId });
    expect(codexClient.lastStartReviewParams).toBeUndefined();
    expect(codexClient.lastStartTurnParams).toBeUndefined();
  } finally {
    await client.close();
    await owner.close();
    await registry.publishLocalEvent({
      backend: "codex",
      notification: { method: "turn/cancelled", params: { threadId, turnId, turn: { id: turnId, status: "cancelled", output: [] } } },
    });
    await registry.close();
  }
});

it("reports invalid deferred handoff arguments before requiring a retry key, after checking permission", async () => {
  const turn = { ...identity, backend: "acp:antigravity" } as const;
  const handoff = vi.fn(() => ({ ok: true, data: { ...turn, assigned: true } } as const));
  const router = buildPwrAgentThreadOrchestrationToolRouter(handoff);
  let allowed = false;
  const owner = new AgentToolMcpServer({
    resolveCallContext: () => turn,
    resolveCatalogs: () => [{ id: "thread_orchestration", router }],
    authorizeToolCall: ({ tool }) => tool === "handoff_task" && !allowed ? "Denied by policy" : undefined,
  });
  try {
    const { server } = await owner.registerClient(turn);
    const call = async (task: unknown, key?: string, idempotencyKey?: string) => {
      const response = await post(server, request("tools/call", {
        name: "call_pwragent_tool",
        arguments: { toolName: "handoff_task", arguments: { task, idempotencyKey } },
        _meta: { ...meta, "com.pwrdrvr.pwragent/idempotencyKey": key },
      }), { "Mcp-Name": "call_pwragent_tool" });
      return response.reply.result.structuredContent;
    };
    expect(await call(8)).toMatchObject({ code: "forbidden" });
    expect(await call("Inspect the fixture", "one", "two")).toMatchObject({ code: "forbidden" });
    allowed = true;
    const search = await post(server, request("tools/call", {
      name: "tool_search", arguments: { query: "handoff_task" },
    }), { "Mcp-Name": "tool_search" });
    expect(search.reply.result.structuredContent.tools).toContainEqual(expect.objectContaining({
      name: "handoff_task",
      inputSchema: expect.objectContaining({ properties: expect.objectContaining({ idempotencyKey: expect.any(Object) }) }),
    }));
    expect(await call(8)).toMatchObject({ code: "invalid_arguments", message: expect.stringContaining("task") });
    expect(await call("Inspect the fixture", " ")).toMatchObject({ code: "forbidden", message: expect.stringContaining("idempotencyKey") });
    expect(handoff).not.toHaveBeenCalled();
    expect(await call("Inspect the fixture")).toMatchObject({ assigned: true });
    expect(handoff).toHaveBeenCalledOnce();
    expect(await call("Inspect the fixture", "one")).toMatchObject({ assigned: true });
    expect(handoff).toHaveBeenCalledTimes(2);
    expect(await call("Inspect the fixture", undefined, "two")).toMatchObject({ assigned: true });
    expect(handoff).toHaveBeenCalledTimes(3);
  } finally {
    await owner.close();
  }
});

it("reuses the redirect card key only for explicit message retries in the same registration and turn", async () => {
  const name = "send_message_to_thread";
  const target = { backend: "codex", threadId: "recipient" } as const;
  const cards = new Set<string>();
  let turnId = "first";
  const router = buildPwrAgentThreadOrchestrationToolRouter(({ operation, context }) => {
    if (operation !== name) throw new Error("Unexpected tool");
    const id = buildRedirectTodoDedupeKey({ operation, turnId: context.turnId, callId: context.callId })!;
    cards.add(id);
    return { ok: true, data: {
      ...target, redirectedToTodo: true, disposition: "redirected_to_todo", reason: "Operator required",
      message: "Redirected", todo: { id, title: "Review the message", actionType: "send_message" },
    } };
  });
  const owner = new AgentToolMcpServer({
    verifyCodexThreadId: true, resolveCallContext: () => ({ ...identity, turnId }),
    resolveCatalogs: () => [{ id: "thread_orchestration", router }],
  });
  try {
    const { server } = await owner.registerClient(identity);
    const send = (id: number, key?: string, endpoint = server) => post(endpoint, request("tools/call", {
      name, arguments: { ...target, prompt: "Check the fixture" },
      _meta: { ...meta, "com.pwrdrvr.pwragent/idempotencyKey": key },
    }, id), { "Mcp-Name": name });
    expect(await send(1, " ")).toMatchObject({ reply: { result: { isError: true } } });
    expect(cards.size).toBe(0);
    const first = await send(1, "retry");
    const retry = await send(2, "retry");
    expect(first.reply.result.structuredContent.todo.id).toEqual(expect.any(String));
    expect(retry.reply.result.structuredContent.todo.id).toBe(first.reply.result.structuredContent.todo.id);
    expect(cards.size).toBe(1);
    await send(2, "new");
    await send(2);
    await send(2);
    expect(cards.size).toBe(4);
    turnId = "next";
    await send(2, "retry");
    const replacement = await owner.registerClient({ ...identity, sessionRegistration: true });
    await send(2, "retry", replacement.server);
    expect(cards.size).toBe(6);
  } finally {
    await owner.close();
  }
});

it("scopes explicit receipt keys to an authorized turn even when JSON-RPC IDs change or repeat", async () => {
  const calls: Array<string | undefined> = [];
  let turn = "first";
  const router = new AgentToolRouter(buildResearchToolDefinitions(async (_name, _args, context) => {
    calls.push(context.callId);
    return { ok: true };
  }));
  const owner = new AgentToolMcpServer({
    resolveCallContext: () => ({ ...identity, turnId: turn }),
    resolveCatalogs: () => [{ id: "thread_orchestration", router }],
    authorizeToolCall: () => {
      if (turn === "ending") turn = "replacement";
      return undefined;
    },
    verifyCodexThreadId: true,
  });
  try {
    const { server } = await owner.registerClient(identity);
    const discovery = await post(server, request("server/discover"));
    expect(discovery.reply.result.instructions).toContain("com.pwrdrvr.pwragent/idempotencyKey");
    expect(discovery.reply.result.instructions).toContain("research_update");
    expect(discovery.reply.result.instructions).not.toContain("start_review");
    const update = (id: number, key?: string, endpoint = server) => post(endpoint, request("tools/call", {
      name: "research_update", arguments: { runId: "run", command: { action: "finish" } },
      _meta: { ...meta, "com.pwrdrvr.pwragent/idempotencyKey": key },
    }, id), { "Mcp-Name": "research_update" });
    for (const invalid of ["", " ", "a".repeat(257)]) {
      expect(await update(1, invalid)).toMatchObject({ reply: { result: { isError: true } } });
    }
    expect(calls).toHaveLength(0);
    await update(1, "operation-one");
    await update(2, "operation-one");
    await update(2, "operation-two");
    turn = "second";
    await update(2, "operation-two");
    const replacement = await owner.registerClient({ ...identity, sessionRegistration: true });
    await update(2, "operation-two", replacement.server);
    await update(2);
    turn = "ending";
    expect(await update(3, "operation-three")).toMatchObject({ reply: { result: { isError: true } } });
    expect(calls).toHaveLength(6);
    expect(calls[0]).toEqual(expect.any(String));
    expect(calls[0]).toBe(calls[1]);
    expect(new Set(calls).size).toBe(5);
  } finally {
    await owner.close();
  }
});

it("advertises only the authorized Skills surface and serves the bytes described by the manifest", async () => {
  const router = new AgentToolRouter([buildPwrAgentToolGuideDefinition()]);
  const scopes: Array<string | undefined> = [];
  const owner = new AgentToolMcpServer({
    resolveCallContext: () => identity,
    resolveCatalogs: (_context, scope) => {
      scopes.push(scope);
      return [{ id: "app_management", router }];
    },
  });
  const extension = "io.modelcontextprotocol/skills";
  const skills = { _meta: { ...meta, [capabilities]: { extensions: { [extension]: {} } } } };
  try {
    const { server } = await owner.registerClient(identity);
    const { server: scoped } = await owner.registerClient({ ...identity, federationPlacementOnly: true });
    const discovery = await post(server, request("server/discover"));
    expect(discovery.reply.result.capabilities).toMatchObject({ resources: {}, extensions: { [extension]: {} } });
    const hidden = await post(scoped, request("server/discover"));
    expect(hidden.reply.result.capabilities.extensions?.[extension]).toBeUndefined();
    scopes.length = 0;
    const uri = "skill://tool-guide/SKILL.md";
    const list = await post(server, request("skills/list", skills));
    const get = await post(server, request("skills/get", { ...skills, uri }));
    const manifest = get.reply.result.skill;
    expect(manifest).toMatchObject({ uri, frontmatter: { name: "tool-guide" } });
    expect(list.reply.result.skills).toContainEqual(manifest);
    const read = request("resources/read", { uri });
    const name = { "Mcp-Name": "=?base64?" + Buffer.from(uri).toString("base64") + "?=" };
    const contents = await post(server, read, name);
    expect(contents.reply.result).toMatchObject({ resultType: "complete", cacheScope: "private", contents: [{ uri }] });
    const text = contents.reply.result.contents[0].text;
    const digest = "sha256:" + createHash("sha256").update(text).digest("hex");
    expect(manifest.resources).toContainEqual(expect.objectContaining({ uri, digest, size: Buffer.byteLength(text) }));
    expect(await post(scoped, read, name)).toMatchObject({ reply: { error: { code: -32602 } } });
    expect(scopes).toEqual(["orientation", "orientation", "orientation"]);
  } finally {
    await owner.close();
  }
});

it("carries routing headers and typed errors through the restricted stdio to HTTP bridge", async () => {
  const source = vi.fn(() => "desktop" as const);
  const router = new AgentToolRouter([
    buildCurrentTurnInputSourceTool(source),
    {
      ...buildCurrentTurnInputSourceTool((context) => {
        context.reportProgress?.("Reading review");
        return "desktop";
      }),
      name: "list_reviews",
    },
  ]);
  const owner = new AgentToolMcpServer({
    verifyCodexThreadId: true,
    resolveCallContext: () => identity,
    resolveCatalogs: () => [{ id: "app_management", router }],
  });
  const stdin = new PassThrough();
  try {
    const { server } = await owner.registerClient({ ...identity, stdioFallback: true });
    const config = buildAgentToolStdioServer(server);
    const notifications: unknown[] = [];
    const replies = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>();
    const modules: Record<string, unknown> = { "node:http": http, "node:readline": readline, "node:stream/consumers": { json } };
    const forwarding = runInNewContext(config.args[1]!, {
      AbortController, AbortSignal, Buffer,
      require: (name: string) => modules[name],
      process: { env: config.env, stdin, stdout: { write: (line: string) => {
        const reply = JSON.parse(line);
        if (reply.method) notifications.push(reply);
        replies.get(reply.id)?.resolve(reply);
      } } },
    });
    const send = (id: number, method: string, params?: object) => {
      const reply = Promise.withResolvers<unknown>();
      replies.set(id, reply);
      stdin.write(JSON.stringify(request(method, params, id)) + "\n");
      return reply.promise;
    };
    expect(await send(1, "server/discover", { _meta: { ...meta, [protocol]: "2099-04-01" } }))
      .toMatchObject({ id: 1, error: { code: -32022 } });
    expect(await send(2, "server/discover")).toMatchObject({ id: 2, result: { resultType: "complete" } });
    expect(await send(3, "tools/call", { name: sourceName })).toMatchObject({
      id: 3, result: { isError: true, structuredContent: { code: "forbidden" } },
    });
    expect(source).not.toHaveBeenCalled();
    expect(await send(4, "resources/read", { uri: "skill://guide/résumé/SKILL.md" }))
      .toMatchObject({ id: 4, error: { code: -32602 } });
    expect.soft(await send(5, "tools/list", { _meta: { threadId: identity.threadId } }))
      .toMatchObject({ id: 5, error: { code: -32602 } });
    expect(await send(6, "tools/call", { name: "list_reviews", _meta: { ...meta, progressToken: 0 } }))
      .toMatchObject({ id: 6, result: { resultType: "complete", structuredContent: { source: "desktop" } } });
    expect(notifications).toMatchObject([{
      method: "notifications/progress", params: { progressToken: 0, progress: 1, message: "Reading review" },
    }]);
    stdin.end();
    await forwarding;
  } finally {
    stdin.destroy();
    await owner.close();
  }
});
