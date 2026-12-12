import { ResearchService } from "@pwragent/owner-core/research-service";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MemoryResearchStorage } from "../../../../../packages/owner-core/src/__tests__/fixtures/research-memory-storage";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import { AgentToolRouter } from "../agent-tools/agent-tool-router";
import { buildCurrentTurnInputSourceTool } from "../agent-tools/current-turn-input-source-tool";
import { buildPwrAgentFederationToolRouter } from "../agent-tools/pwragent-federation-agent-tools";
import { buildResourceCheckoutToolDefinitions } from "../agent-tools/pwragent-resource-checkout-agent-tools";
import { buildResearchToolDefinitions } from "../agent-tools/pwragent-research-agent-tools";
import { createResearchAgentHandler } from "../research/research-runtime";

it("isolates the legacy placement MCP registration from the full catalog for the same thread", async () => {
  const identity = { backend: "codex" as const, threadId: "old-manager", turnId: "current-turn" };
  const handler = vi.fn(async () => ({ ok: true as const, data: { federationEnabled: true, instances: [], totalCount: 0 } }));
  const server = new AgentToolMcpServer({ verifyCodexThreadId: true, resolveCallContext: () => identity,
    resolveCatalogs: () => [
      { id: "federation", router: buildPwrAgentFederationToolRouter(handler) },
      { id: "thread_orchestration", router: new AgentToolRouter(buildResourceCheckoutToolDefinitions(async () => [])) },
    ] });
  const scoped = new Client({ name: "placement", version: "1" });
  const full = new Client({ name: "full", version: "1" });
  const checkout = new Client({ name: "checkout", version: "1" });
  const combined = new Client({ name: "combined", version: "1" });
  const connect = async (client: Client, scope: { federationPlacementOnly?: true; checkoutBridge?: "checkouts" | "checkouts_and_placement" } = {}) => {
    const { server: registration } = await server.registerClient({ ...identity, ...scope });
    await client.connect(new StreamableHTTPClientTransport(new URL(registration.url), { requestInit: {
      headers: Object.fromEntries(registration.headers.map(({ name, value }) => [name, value])),
    } }));
  };
  try {
    await connect(scoped, { federationPlacementOnly: true });
    await connect(checkout, { checkoutBridge: "checkouts" });
    await connect(combined, { checkoutBridge: "checkouts_and_placement" });
    await connect(full);
    expect((await full.listTools()).tools.some(({ name }) => name === "push_instance_file")).toBe(true);
    expect((await scoped.listTools()).tools.map(({ name }) => name)).toEqual([
      "create_instance_thread", "list_federation_instances", "list_instance_projects",
    ]);
    const checkoutTools = (await checkout.listTools()).tools.map(({ name }) => name);
    expect(checkoutTools).toContain("resource_checkout_discover");
    expect(checkoutTools.every(name => name.startsWith("resource_checkout_"))).toBe(true);
    expect((await combined.listTools()).tools.map(({ name }) => name)).toEqual([
      "create_instance_thread", "list_federation_instances", "list_instance_projects", ...checkoutTools,
    ]);
    expect(await checkout.callTool({ name: "list_federation_instances", arguments: {}, _meta: { threadId: identity.threadId } }))
      .toMatchObject({ isError: true });
    expect(await scoped.callTool({ name: "resource_checkout_discover", arguments: {}, _meta: { threadId: identity.threadId } }))
      .toMatchObject({ isError: true });
    expect(await scoped.callTool({ name: "push_instance_file", arguments: {}, _meta: { threadId: identity.threadId } }))
      .toMatchObject({ isError: true });
    expect(await scoped.callTool({ name: "list_federation_instances", arguments: {}, _meta: { threadId: "child" } }))
      .toMatchObject({ isError: true });
    expect(handler).not.toHaveBeenCalled();
    expect(await scoped.callTool({ name: "list_federation_instances", arguments: {}, _meta: { threadId: identity.threadId } }))
      .not.toMatchObject({ isError: true });
    expect(handler).toHaveBeenCalledOnce();
  } finally {
    await Promise.all([scoped.close(), full.close(), checkout.close(), combined.close()]);
    await server.close();
  }
});

it("retires a bound Antigravity HTTP registration without revoking ordinary, replacement, or peer clients", async () => {
  const server = new AgentToolMcpServer({
    resolveCatalogs: () => [],
    resolveCallContext: (context) => context.threadId
      ? { backend: context.backend, threadId: context.threadId, turnId: "turn" } : undefined,
  });
  const backend = "acp:antigravity";
  const post = async ({ server: config }: Awaited<ReturnType<AgentToolMcpServer["registerClient"]>>) => {
    const response = await fetch(config.url, {
      method: "POST",
      headers: {
        ...Object.fromEntries(config.headers.map(({ name, value }) => [name, value])),
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    await response.text();
    return response.status;
  };
  try {
    const first = await server.registerClient({ backend, sessionRegistration: true });
    first.bindThread("one");
    const ordinary = await server.registerClient({ backend, threadId: "one" });
    const [replacement, peer] = await Promise.all(["one", "two"].map((threadId) =>
      server.registerClient({ backend, threadId, sessionRegistration: true })));
    const clients = [first, ordinary, replacement!, peer!];
    expect(await Promise.all(clients.map(post))).toEqual([200, 200, 200, 200]);
    first.releaseSessionRegistration?.();
    expect(await Promise.all(clients.map(post))).toEqual([404, 200, 200, 200]);
  } finally {
    await server.close();
  }
});

it("dispatches a scoped Codex call only for the thread identified by its registration", async () => {
  const parent = { backend: "codex", threadId: "parent", turnId: "active-turn" } as const;
  const source = vi.fn(() => "desktop" as const);
  const router = new AgentToolRouter([buildCurrentTurnInputSourceTool(source)]);
  const server = new AgentToolMcpServer({
    verifyCodexThreadId: true,
    resolveCatalogs: () => [{ id: "app_management", router }],
    resolveCallContext: () => parent,
  });
  try {
    const { server: registration } = await server.registerClient(parent);
    const headers = Object.fromEntries(registration.headers.map(({ name, value }) => [name, value]));
    await fc.assert(fc.asyncProperty(
      fc.oneof(fc.constant(parent.threadId), fc.constant(undefined), fc.uuid()),
      async (threadId) => {
        source.mockClear();
        const response = await fetch(registration.url, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
            name: "get_current_turn_input_source",
            ...(threadId === undefined ? {} : { _meta: { threadId } }),
          } }),
        });
        expect(response.status).toBe(200);
        const data = (await response.text()).split("\n").find((line) => line.startsWith("data:"));
        expect(data).toBeDefined();
        const { result } = JSON.parse(data!.slice("data:".length));
        if (threadId === parent.threadId) {
          expect(result).toMatchObject({ structuredContent: { source: "desktop" } });
          expect(source).toHaveBeenCalledOnce();
        } else {
          expect(result).toMatchObject({ isError: true, structuredContent: { code: "forbidden" } });
          expect(source).not.toHaveBeenCalled();
        }
      },
    ), { examples: [[parent.threadId], [undefined], ["child"]], numRuns: 10 });
  } finally {
    await server.close();
  }
});

async function checkResearchCalls(
  backend: "claude" | "acp:grok", requestId: number | string, notes: [string, string], initializeAs: "none" | "object" | "batch",
) {
  const turn = { backend, threadId: "coordinator", turnId: "active-turn" };
  const coordinator = { ...turn, kind: "agent", callId: "start" } as const;
  const service = new ResearchService(new MemoryResearchStorage(), {
    ownerId: "owner", ownerPid: 123, ownerStartedAt: 500, isOwnerAlive: () => false, now: () => 1000,
    schedule: () => () => {}, changed: () => {}, onError: (error) => { throw error; },
    stop: async () => {}, notify: async () => ({}), cancelQueued: async () => ({}),
    spawn: async (_context, _task, _title, _mode, created) => {
      const worker = { backend, threadId: "worker", turnId: "worker-turn" };
      created(worker);
      return worker;
    },
  });
  const handle = createResearchAgentHandler(service, () => true, () => true);
  const callIds: Array<string | undefined> = [];
  const router = new AgentToolRouter(buildResearchToolDefinitions((name, args, context) => {
    callIds.push(context.callId);
    return handle(name, args, context);
  }));
  const server = new AgentToolMcpServer({
    resolveCatalogs: () => [{ id: "thread_orchestration", router }],
    resolveCallContext: () => turn,
  });
  try {
    const run = await service.start({ objective: "Investigate a queue race", workspaceMode: "none",
      approaches: [{ title: "Events", task: "Trace event order" }] }, coordinator);
    const { server: registration } = await server.registerClient(turn);
    const headers = Object.fromEntries(registration.headers.map(({ name, value }) => [name, value]));
    const post = (message: object | object[], sessionId?: string) => fetch(registration.url, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Connection: "close",
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
      },
      body: JSON.stringify(Array.isArray(message) ? message : { jsonrpc: "2.0", ...message }),
    });
    const readResult = async (response: Response) => {
      const body = await response.text();
      expect(response.status, body).toBe(200);
      const data = body.split("\n").find((line) => line.startsWith("data:"));
      expect(data, body).toBeDefined();
      return JSON.parse(data!.slice("data:".length));
    };
    if (initializeAs === "none") {
      const start = { id: requestId, method: "tools/call", params: { name: "research_start", arguments: {
        objective: "Investigate a second issue", workspaceMode: "none",
        approaches: [{ title: "Events", task: "Trace event order" }],
      } } };
      const replies = [await readResult(await post(start)), await readResult(await post(start))];
      const forbidden = { result: { isError: true, structuredContent: { code: "forbidden" } } };
      expect({ replies, calls: callIds.length, runs: service.summaries(coordinator).length }).toMatchObject({
        replies: [forbidden, forbidden],
        calls: 0,
        runs: 1,
      });
      return;
    }
    const initialize = async () => {
      const request = { jsonrpc: "2.0", id: 0, method: "initialize", params: {
        protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "research-fixture", version: "1" },
      } };
      const message = initializeAs === "batch" ? [request] : request;
      const response = await post(message);
      expect(response.status, await response.text()).toBe(200);
      const sessionId = response.headers.get("Mcp-Session-Id");
      expect(sessionId).toBeTruthy();
      const initialized = await post({ method: "notifications/initialized" }, sessionId!);
      expect(initialized.status).toBe(202);
      const repeated = await post(message, sessionId!);
      expect(repeated.status, await repeated.text()).toBe(400);
      return sessionId!;
    };
    const firstSession = await initialize();
    const secondSession = await initialize();
    // Separate HTTP connections carry independent calls and the replay, even
    // when the credentials, request IDs and research arguments match exactly.
    const update = async (note: string, sessionId: string) => readResult(await post({
      id: requestId, method: "tools/call",
        params: { name: "research_update", arguments: { runId: run.id,
          command: { action: "finding", approachId: "a1", kind: "note", text: note, paths: [] } } },
    }, sessionId));
    const replies = [await update(notes[0], firstSession), await update(notes[1], secondSession)];
    const revision = service.read(run.id, coordinator).revision;
    expect(await update(notes[1], secondSession)).toEqual(replies[1]);
    expect(callIds[2]).toBe(callIds[1]);
    expect(service.read(run.id, coordinator).revision).toBe(revision);

    // Each independent call must append a finding even when its request ID
    // and arguments match those of another call.
    expect({
      distinctCallIds: new Set(callIds).size,
      replies,
      findings: service.read(run.id, coordinator).findings.map(({ text }) => text).sort(),
    }).toEqual({
      distinctCallIds: 2,
      replies: notes.map(() => expect.objectContaining({
        id: requestId, result: expect.objectContaining({ structuredContent: expect.objectContaining({ runId: run.id }) }),
      })),
      findings: [...notes].sort(),
    });
  } finally {
    await server.close();
    service.close();
  }
}

it("applies independent MCP calls once each and returns the original receipt on a same-session retry", async () => {
  const note = fc.stringMatching(/^[a-z]{1,20}$/);
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("claude" as const, "acp:grok" as const),
    fc.oneof(fc.integer({ min: 1 }), fc.string()),
    fc.oneof(note.map((text): [string, string] => [text, text]), fc.tuple(note, note)),
    fc.constantFrom("object" as const, "batch" as const),
    checkResearchCalls,
  ), { numRuns: 25 });
});

it("refuses both deliveries of a sessionless research start before spawning workers", async () => {
  await fc.assert(fc.asyncProperty(fc.nat(), (requestId) => checkResearchCalls("claude", requestId, ["a", "a"], "none")), { numRuns: 10 });
});

it("deduplicates an identical research update only within its MCP session", async () => {
  await checkResearchCalls("claude", 1, ["a", "a"], "object");
});

it("establishes a session for singleton initialization and rejects its reinitialization", async () => {
  await checkResearchCalls("claude", 1, ["a", "a"], "batch");
});
