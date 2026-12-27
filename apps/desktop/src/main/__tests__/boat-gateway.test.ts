import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import {
  boatSandboxStartAvailability,
  resolveMcpConnectionSetup,
} from "@pwragent/shared/contracts/mcp-connections";
import { BOAT_KEY_ARGS } from "../mcp-connections/boat-sign-in";
import { BoatConnection } from "../mcp-connections/boat-connection";
import { BOAT_TOOLS } from "../mcp-connections/boat-tools";
import { McpConnectionGatewayService, type McpConnectionGatewayServiceOptions } from "../mcp-connections/mcp-connection-gateway-service";
import { ConnectionRpcClient } from "../mcp-connections/mcp-connection-rpc-client";
import { McpConnectionRegistry } from "../mcp-connections/mcp-connection-registry";
import type { McpStdioSecretVault } from "../mcp-connections/mcp-stdio-secret-vault";
import { FAKE_HOST_KEY, fakeTunnelRuntime } from "./helpers/boat-tunnel-fake";
import { createOverlayStoreMock, createTestDesktopBackendRegistry, MockBackendClient } from "./helpers/backend-registry-fixture";
import { registryModules } from "../app-server/backend-registry-wiring";

/**
 * Boat end to end through the gateway: a pasted key is checked and vaulted,
 * a thread's tool call reaches Boat with that key attached by main, and
 * nothing the thread or a window gets back contains it.
 */

const KEY = "boat_live_0123456789abcdefSECRET";
const BOAT = "builtin:boat";

const services: McpConnectionGatewayService[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(services.splice(0).map(async (service) => await service.close()));
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

type Sent = { method: string; url: string; authorization: string | null; body?: Record<string, unknown> };

function fakeBoat(acceptedKey = KEY) {
  const sent: Sent[] = [];
  let next = 0;
  const fetchFn = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string"
      ? JSON.parse(init.body) as Record<string, unknown>
      : undefined;
    sent.push({
      method: init?.method ?? "GET",
      url: url.href,
      authorization: headers.get("authorization"),
      ...(body ? { body } : {}),
    });
    const answer = (status: number, value: Record<string, unknown>) =>
      new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if (headers.get("authorization") !== `Bearer ${acceptedKey}`) {
      return answer(401, { ok: false, code: "unauthorized", error: "bad key" });
    }
    const segments = url.pathname.replace("/api/v1/", "").split("/");
    if (segments[0] === "limits") {
      return answer(200, { ok: true, canStart: true, activeSandboxes: 0, maxActiveSandboxes: 5 });
    }
    if (segments[0] === "sandboxes" && segments.length === 1 && init?.method === "POST") {
      const id = `bx_${next++}`;
      return answer(200, {
        ok: true,
        // A careless server echoing the caller's key must not reach the agent.
        sandbox: { id, name: `box-${id}`, state: "ready", type: "small", sshEndpoint: `ssh://${KEY}@host` },
      });
    }
    if (segments[2] === "files") {
      return answer(200, {
        ok: true, path: "/app/theme.css", encoding: "utf8", size: 64,
        content: `box_shadow_blur_radius: 4px; /* ${KEY} */`,
      });
    }
    if (segments[2] === "sshkey") {
      return answer(200, { ok: true, machineIp: "203.0.113.10", sshUser: "user", hostKey: FAKE_HOST_KEY });
    }
    if (segments[2] === "host") {
      return answer(200, {
        ok: true, port: 3000, access: "private", isProtected: true,
        url: `https://${segments[1]}-3000.on.boat.dev/?_token=t`,
      });
    }
    // `ttlSeconds` is the length as set; `archiveAfter` is when it stops.
    return answer(200, {
      ok: true,
      sandbox: { id: segments[1], state: "ready", type: "small", ttlSeconds: 3600, archiveAfter: "2026-11-21T13:00:00Z" },
    });
  };
  return { fetchFn, sent };
}

/**
 * The action Boat requires for each request the tools make, from Boat's
 * scopes reference (docs.boat.dev/api-keys/scopes). Boat denies by default.
 */
function requiredAction(method: string, segments: readonly string[]): string {
  if (segments[0] === "limits") return "account.read";
  // Boat documents `snapshot.read` for reading; a save is taken to be a write.
  if (segments[0] === "saved-snapshots") return method === "GET" ? "snapshot.read" : "snapshot.write";
  if (segments.length === 1) return method === "POST" ? "sandbox.create" : "sandbox.read";
  if (segments.length === 2) {
    return method === "DELETE" ? "sandbox.delete" : method === "PATCH" ? "sandbox.update" : "sandbox.read";
  }
  switch (segments[2]) {
    case "commands": return "exec";
    case "files":
      if (segments[3] === "upload-url") return "file.write";
      return method === "PUT" ? "file.write" : "file.read";
    case "host": return "host";
    case "sshkey": return "ssh";
    case "stop": return "sandbox.stop";
    case "resume": return "sandbox.resume";
    case "fork": return "sandbox.fork";
    default: return "unknown";
  }
}

/** What Boat granted a `--preset full-sandbox` key on 2026-11-20. */
const FULL_SANDBOX_PRESET = [
  "sandbox.read", "sandbox.update", "sandbox.stop", "agent.prompt", "exec", "file.read", "file.write",
  "ssh", "desktop", "host", "snapshot.read", "snapshot.write", "account.read",
];

/** A Boat that checks the key's actions before anything else. */
function scopedBoat(actions: readonly string[]) {
  const boat = fakeBoat();
  const refused: string[] = [];
  const fetchFn = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const action = requiredAction(method, new URL(String(input)).pathname.replace("/api/v1/", "").split("/"));
    if (!actions.includes(action)) {
      refused.push(action);
      return new Response(
        JSON.stringify({ ok: false, code: "api_key_action_forbidden", error: "action not on key" }),
        { status: 403, headers: { "content-type": "application/json" } },
      );
    }
    return await boat.fetchFn(input, init);
  };
  return { fetchFn, sent: boat.sent, refused };
}

/** Arguments that pass each tool's own checks, for a sandbox the thread owns. */
function toolArguments(name: string, sandboxId: string): Record<string, unknown> {
  switch (name) {
    case "create_sandbox":
    case "list_sandboxes":
    case "list_snapshots":
    case "account_status": return {};
    case "save_snapshot": return { sandboxId, name: "deps" };
    case "get_snapshot": return { name: "deps" };
    case "exec": return { sandboxId, command: "true" };
    case "command_status":
    case "kill_command": return { sandboxId, processId: 1 };
    case "read_file": return { sandboxId, path: "/app/theme.css" };
    case "write_file": return { sandboxId, path: "/app/theme.css", content: "a" };
    case "list_files": return { sandboxId, path: "/app" };
    case "host_port":
    case "forward_port":
    case "close_port_forward": return { sandboxId, port: 3000 };
    case "extend_sandbox": return { sandboxId, ttlMinutes: 30 };
    default: return { sandboxId };
  }
}

function harness(
  boat: { fetchFn: ReturnType<typeof fakeBoat>["fetchFn"]; sent: Sent[] } = fakeBoat(),
  readGatewaySelection: McpConnectionGatewayServiceOptions["readGatewaySelection"] = async () => [BOAT],
) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-boat-gateway-"));
  directories.push(directory);
  const registry = new McpConnectionRegistry({ configPath: path.join(directory, "config.toml") });
  const stored = new Map<string, Record<string, string>>();
  const stdioSecrets = {
    read: async (connectionId: string) => stored.get(connectionId) ?? {},
    write: async (connectionId: string, values: Record<string, string>) => {
      stored.set(connectionId, values);
    },
  } as unknown as McpStdioSecretVault;
  type Row = { connectionId: string; sandboxId: string; threadId: string; backend?: string; status?: string };
  const rows: Row[] = [];
  const threadSandboxes = {
    recordCreated: (row: Row) => {
      rows.push({ ...row });
    },
    pendingForThread: (scope: { backend: string; threadId: string }) =>
      rows.filter((row) => row.threadId === scope.threadId && row.status === undefined),
    markOutcome: (outcome: { connectionId: string; sandboxId: string; status: string }) => {
      for (const row of rows) {
        if (row.connectionId === outcome.connectionId && row.sandboxId === outcome.sandboxId) {
          row.status = outcome.status;
        }
      }
    },
  };
  const tunnels = fakeTunnelRuntime();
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
    readGatewaySelection,
    fetchFn: boat.fetchFn,
    boatTunnelRuntime: tunnels.runtime,
    stdioSecrets,
    threadSandboxes: threadSandboxes as never,
  });
  services.push(service);
  const internals = service as unknown as {
    grants: Map<string, { connectionId: string; threadId?: string }>;
    dispatchBridgeOperation: (
      token: string,
      grant: { connectionId: string; threadId?: string },
      operation: unknown,
      params: unknown,
    ) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;
  };
  const call = async (threadId: string | undefined, name: string, args: Record<string, unknown> = {}) => {
    const token = `token-${threadId ?? "settings"}`;
    const grant = { connectionId: BOAT, ...(threadId === undefined ? {} : { threadId, backend: "codex" }) };
    internals.grants.set(token, grant);
    return await internals.dispatchBridgeOperation(token, grant, "tools/call", { name, arguments: args });
  };
  return { boat, call, registry, rows, service, stored, tunnels };
}

function nativeBridge(env: Record<string, string>) {
  return new ConnectionRpcClient(env.PWRAGENT_MCP_CONNECTION_SOCKET!, env.PWRAGENT_MCP_CONNECTION_TOKEN!);
}

describe("Boat through the MCP gateway", () => {
  it("keeps default Boat access when a Codex handoff lists tools before binding and resumes the bridge", async () => {
    const overlayStore = createOverlayStoreMock();
    const { boat, registry, rows, service } = harness(fakeBoat(), async (scope) =>
      (await overlayStore.getThreadOverlayState(scope))?.mcpConnectionIds ?? []);
    registry.setEnabled(BOAT, true);
    registry.setSelectForNewThreads(BOAT, true);
    const status = await service.connectBoat(KEY);
    vi.spyOn(service, "listConnections").mockResolvedValue([status]);
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "thread/list", "turn/start"] },
      threads: [{
        id: "parent", title: "Parent", titleSource: "explicit", source: "codex", linkedDirectories: [], updatedAt: 1,
      }],
    });
    const desktop = createTestDesktopBackendRegistry({
      codexClient, overlayStore, mcpConnectionService: service,
      createScratchProjectDirectory: async () => "/tmp/pwragent-boat-handoff",
      threadTitleGenerationService: null,
    });
    onTestFinished(() => desktop.close());
    const start = codexClient.startThread.bind(codexClient);
    let initialToken: string | undefined;
    vi.spyOn(codexClient, "startThread").mockImplementation(async (params) => {
      const servers = params?.config?.mcp_servers as Record<string, { env?: Record<string, string> }>;
      const name = Object.keys(servers).find((key) => servers[key]?.env?.PWRAGENT_MCP_CONNECTION_NAME === BOAT);
      const server = name && servers[name];
      if (!name || !server || !server.env) throw new Error("Missing native Boat bridge");
      initialToken = server.env.PWRAGENT_MCP_CONNECTION_TOKEN;
      const rpc = nativeBridge(server.env);
      const listed = await rpc.request("tools/list", {}) as { tools: Array<{ name: string }> };
      vi.spyOn(codexClient, "listMcpServers").mockResolvedValue([{
        name, authStatus: "oAuth", tools: listed.tools.map((tool) => tool.name),
      }]);
      await expect(rpc.request("tools/call", { name: "account_status" })).resolves.toMatchObject({ isError: true });
      return await start(params);
    });
    await desktop.publishLocalEvent({
      backend: "codex",
      notification: { method: "turn/started", params: { threadId: "parent", turnId: "turn", turn: { id: "turn" } } },
    });
    const response = await codexClient.emitRequest({
      method: "item/tool/call",
      params: {
        threadId: "parent", turnId: "turn", callId: "handoff", requestId: "handoff",
        namespace: "pwragent", tool: "handoff_task",
        arguments: { task: "Check Boat availability", title: "Boat", workspaceMode: "none" },
      },
    } as AppServerPendingRequestNotification);
    expect(response).toMatchObject({ success: true });
    const scope = { backend: "codex", threadId: "thread-1" } as const;
    const bound = await desktop.describeThreadMcpConnections(scope);
    expect(bound).not.toHaveProperty("authorizationFailures");
    expect(bound).toMatchObject({
      connections: [{
        connectionId: BOAT, configured: true, enabled: true, state: "ready", toolCount: BOAT_TOOLS.length,
        sessions: { native: "ready", gateway: "not_started" },
      }],
    });
    const resumed = await service.registerBridge(BOAT, scope.threadId, undefined, scope.backend);
    expect(resumed.server.env.PWRAGENT_MCP_CONNECTION_TOKEN).toBe(initialToken);
    const rpc = nativeBridge(resumed.server.env);
    boat.sent.length = 0;
    await expect(rpc.request("tools/call", { name: "account_status" })).resolves.toMatchObject({
      structuredContent: { canStart: true },
    });
    await rpc.request("tools/call", { name: "create_sandbox" });
    expect(rows).toMatchObject([{ ...scope, connectionId: BOAT, sandboxId: "bx_0" }]);
    expect(boat.sent.filter(({ method }) => method === "POST")).toHaveLength(1);
  });

  it("reports a local Boat denial independently of selection, transport and account health", async () => {
    const scope = { backend: "codex", threadId: "child" } as const;
    const overlayStore = createOverlayStoreMock();
    const select = (enabled: boolean) =>
      overlayStore.setThreadMcpConnectionIds({ ...scope, connectionIds: enabled ? [BOAT] : [] });
    const { boat, registry, service, stored } = harness(fakeBoat(), async (owner) =>
      (await overlayStore.getThreadOverlayState(owner))?.mcpConnectionIds ?? []);
    registry.setEnabled(BOAT, true);
    await service.connectBoat(KEY);
    const desktop = createTestDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }), overlayStore, mcpConnectionService: service,
    });
    onTestFinished(() => desktop.close());
    const report = () => desktop.describeThreadMcpConnections(scope);
    await select(true);
    const bridge = await service.registerBridge(BOAT, scope.threadId, undefined, scope.backend);
    const rpc = nativeBridge(bridge.server.env);
    const call = () => rpc.request("tools/call", { name: "account_status" });
    await rpc.request("tools/list", {});
    await select(false);
    boat.sent.length = 0;
    await expect(call()).resolves.toMatchObject({ isError: true });
    expect(boat.sent).toEqual([]);
    const failure = {
      connectionId: BOAT, displayName: "Boat", route: "native", reason: "not_selected", session: "ready",
    };
    // A stale native bridge can still issue requests after deselection.
    // Diagnostics must not put it back into the saved selection.
    await expect(report()).resolves.toMatchObject({ connections: [], authorizationFailures: [failure] });
    const agent = registryModules(desktop).threadMcpConnections;
    await expect(agent.handleAgentMcpConnectionRequest({
      operation: "manage_mcp_connections", args: { action: "describe_thread" }, context: scope,
    })).resolves.toMatchObject({ ok: true, data: { action: "describe_thread", authorizationFailures: [failure] } });
    expect((await service.listConnections()).find(({ id }) => id === BOAT))
      .toMatchObject({ state: "ready", configured: true, enabled: true });
    await select(true);
    await rpc.request("tools/list", {});
    await expect(report()).resolves.toMatchObject({
      connections: [{ connectionId: BOAT, state: "ready", sessions: { native: "ready" } }],
      authorizationFailures: [failure],
    });
    await expect(call()).resolves.toMatchObject({ structuredContent: { canStart: true } });
    expect(await report()).not.toHaveProperty("authorizationFailures");

    // A real HTTP 401 from the fixture must follow the stored-key path,
    // even when this exact bridge previously failed the local check.
    await select(false);
    await expect(call()).resolves.toMatchObject({ isError: true });
    await select(true);
    stored.set(BOAT, { BOAT_API_KEY: "boat_live_expired1234567890" });
    await expect(call()).resolves.toMatchObject({ isError: true, content: [{ text: expect.stringContaining("rejected") }] });
    const rejected = await report();
    expect(rejected).not.toHaveProperty("authorizationFailures");
    expect(rejected.connections).toMatchObject([{
      connectionId: BOAT, state: "reauthorization_required", configured: false, sessions: { native: "ready" },
    }]);
    expect(JSON.stringify(rejected)).not.toContain("boat_live_");
  });

  it.each(["search_mcp_tools", "call_mcp_tool"])("reports a host denial before %s reaches the Boat broker", async (tool) => {
    const scope = { backend: "codex", threadId: "worker" } as const;
    const overlayStore = createOverlayStoreMock();
    const select = (enabled: boolean) =>
      overlayStore.setThreadMcpConnectionIds({ ...scope, connectionIds: enabled ? [BOAT] : [] });
    const { registry, service, boat } = harness(fakeBoat(), async (owner) =>
      (await overlayStore.getThreadOverlayState(owner))?.mcpConnectionIds ?? []);
    registry.setEnabled(BOAT, true);
    await service.connectBoat(KEY);
    const codexClient = new MockBackendClient({ threads: [] });
    const desktop = createTestDesktopBackendRegistry({ codexClient, overlayStore, mcpConnectionService: service });
    onTestFinished(() => desktop.close());
    registryModules(desktop).turnState.registerTurn("codex:worker:turn");
    let next = 0;
    const invoke = (name: string, args: Record<string, unknown>) => {
      const callId = `boat-${++next}`;
      return codexClient.emitRequest({
        method: "item/tool/call",
        params: { threadId: "worker", turnId: "turn", callId, requestId: callId, namespace: "pwragent", tool: name, arguments: args },
      } as AppServerPendingRequestNotification);
    };
    const target = { query: "account_status", connectionId: BOAT };
    await select(true);
    const found = await invoke("search_mcp_tools", target);
    expect(found).toMatchObject({ success: true });
    const catalog = JSON.parse((found as { contentItems: Array<{ text: string }> }).contentItems[0]!.text);
    const { schemaRevision } = catalog.tools.find((entry: { toolName: string }) => entry.toolName === "account_status");
    await select(false);
    const dispatch = vi.spyOn(service, "requestGatewayToolOperation");
    boat.sent.length = 0;
    const args = tool === "search_mcp_tools" ? target : {
      connectionId: BOAT, toolName: "account_status", schemaRevision, arguments: {},
    };
    await expect(invoke(tool, args)).resolves.toMatchObject({ success: false });
    expect(dispatch).not.toHaveBeenCalled();
    expect(boat.sent).toEqual([]);
    await expect(desktop.describeThreadMcpConnections(scope)).resolves.toMatchObject({
      connections: [],
      authorizationFailures: [{ connectionId: BOAT, route: "gateway", reason: "not_selected", session: "ready" }],
    });
    await select(true);
    await expect(invoke("search_mcp_tools", target)).resolves.toMatchObject({ success: true });
    expect(await desktop.describeThreadMcpConnections(scope)).not.toHaveProperty("authorizationFailures");
    const key = JSON.stringify(["gateway", scope.backend, scope.threadId]);
    const lateDenial = service.observeGatewaySelection(BOAT, key);
    expect(lateDenial).toBeDefined();
    await expect(invoke("search_mcp_tools", target)).resolves.toMatchObject({ success: true });
    await lateDenial!();
    expect(await desktop.describeThreadMcpConnections(scope)).not.toHaveProperty("authorizationFailures");
  });

  it("reports delegated Boat denial only on the monitor's current execution binding", async () => {
    const { registry, service } = harness(fakeBoat(), async () => []);
    registry.setEnabled(BOAT, true);
    await service.connectBoat(KEY);
    const delegated = {
      selectionOwner: { backend: "claude", threadId: "parent" }, connectionIds: [BOAT], readOnly: true,
    };
    const scope = ["gateway", "codex", "worker"];
    const monitor = await service.registerBridge(BOAT, JSON.stringify([...scope, delegated]));
    const search = () => nativeBridge(monitor.server.env).request("gateway/tools/list", {});
    const state = async (id = "worker", backend: "codex" | "claude" = "codex") =>
      (await service.readThreadSessionStates(id, backend))[BOAT];
    await expect(search()).rejects.toThrow("no longer selected");
    expect(await state()).toMatchObject({ denied: ["gateway"] });
    expect(await state("parent", "claude")).not.toHaveProperty("denied");
    expect(await state("worker", "claude")).not.toHaveProperty("denied");
    const resumed = await service.registerBridge(BOAT, JSON.stringify(scope));
    expect(resumed.server.env.PWRAGENT_MCP_CONNECTION_TOKEN).not.toBe(monitor.server.env.PWRAGENT_MCP_CONNECTION_TOKEN);
    await expect(search()).rejects.toThrow("no longer selected");
    expect(await state()).not.toHaveProperty("denied");
    monitor.revoke();
    await expect(nativeBridge(resumed.server.env).request("gateway/tools/list", {})).rejects.toThrow("no longer selected");
    expect(await state()).toMatchObject({ denied: ["gateway"] });
  });

  it("tracks the gateway selection check separately from native Boat access", async () => {
    let selected = false;
    const { registry, service } = harness(fakeBoat(), async () => selected ? [BOAT] : []);
    registry.setEnabled(BOAT, true);
    await service.connectBoat(KEY);
    const gateway = await service.registerBridge(BOAT, JSON.stringify(["gateway", "codex", "child"]));
    const native = await service.registerBridge(BOAT, "child", undefined, "codex");
    const search = () => nativeBridge(gateway.server.env).request("gateway/tools/list", {});
    const call = () => nativeBridge(native.server.env).request("tools/call", { name: "account_status" });
    const state = async () => (await service.readThreadSessionStates("child", "codex"))[BOAT];
    await expect(search()).rejects.toThrow("no longer selected");
    expect(await state()).toEqual({ native: "not_started", gateway: "not_started", denied: ["gateway"] });
    await expect(call()).resolves.toMatchObject({ isError: true });
    expect(await state()).toMatchObject({ denied: ["native", "gateway"] });
    selected = true;
    await search();
    expect(await state()).toEqual({ native: "ready", gateway: "ready", denied: ["native"] });
    await call();
    expect(await state()).toEqual({ native: "ready", gateway: "ready" });
  });

  it.each(["before", "after"] as const)("checks the live selection when native discovery runs %s binding", async (discovery) => {
    const selected = new Set(["child"]);
    const { boat, registry, service } = harness(fakeBoat(), async ({ backend, threadId }) =>
      backend === "codex" && selected.has(threadId) ? [BOAT] : []);
    registry.setEnabled(BOAT, true);
    await service.connectBoat(KEY);
    const bridge = await service.registerBridge(BOAT, undefined, undefined, "codex", true);
    const rpc = nativeBridge(bridge.server.env);
    if (discovery === "before") await rpc.request("describe", {});
    bridge.bindThread("child");
    if (discovery === "after") await rpc.request("describe", {});
    await expect(rpc.request("tools/call", { name: "account_status" })).resolves.toMatchObject({
      structuredContent: { canStart: true },
    });
    // Neither a cached grant nor a new-thread default overrides an explicit opt-out.
    registry.setSelectForNewThreads(BOAT, true);
    selected.clear();
    boat.sent.length = 0;
    for (const name of ["account_status", "create_sandbox"]) {
      await expect(rpc.request("tools/call", { name })).resolves.toMatchObject({ isError: true });
    }
    expect(boat.sent).toHaveLength(0);
  });

  it("reports, authorizes and closes only the selected backend's native session", async () => {
    const { boat, registry, service } = harness(fakeBoat(), async ({ backend }) => backend === "codex" ? [BOAT] : []);
    registry.setEnabled(BOAT, true);
    await service.connectBoat(KEY);
    const codex = await service.registerBridge(BOAT, "same-id", undefined, "codex");
    const rpc = nativeBridge(codex.server.env);
    await rpc.request("tools/list", {});
    const claude = await service.registerBridge(BOAT, "same-id", undefined, "claude");
    const state = async (backend: "codex" | "claude") =>
      (await service.readThreadSessionStates("same-id", backend))[BOAT]?.native;
    expect(await state("claude")).toBe("not_started");
    boat.sent.length = 0;
    await expect(nativeBridge(claude.server.env).request("tools/call", { name: "account_status" }))
      .resolves.toMatchObject({ isError: true });
    expect(boat.sent).toHaveLength(0);
    await service.closeThreadSessions("same-id", [BOAT], "claude");
    expect(await state("codex")).toBe("ready");
    expect(await state("claude")).toBe("not_started");
    await expect(rpc.request("tools/call", { name: "account_status" }))
      .resolves.toMatchObject({ structuredContent: { canStart: true } });
  });

  it("checks a resumed native thread even when its bridge is new and Boat defaults on", async () => {
    const { boat, registry, service } = harness(fakeBoat(), async () => []);
    registry.setEnabled(BOAT, true);
    registry.setSelectForNewThreads(BOAT, true);
    await service.connectBoat(KEY);
    const bridge = await service.registerBridge(BOAT, "disabled", undefined, "codex");
    const rpc = nativeBridge(bridge.server.env);
    boat.sent.length = 0;
    const automation = { backend: "codex", threadId: "agent", granted: true } as const;
    expect(() => bridge.bindThread("disabled", automation)).toThrow("Invalid MCP automation binding");
    await expect(rpc.request("tools/call", { name: "account_status", arguments: { automation } }))
      .resolves.toMatchObject({ isError: true });
    expect(boat.sent).toEqual([]);
  });

  it("does not transfer Boat access if the grant changes during the selection read", async () => {
    const reading = Promise.withResolvers<void>();
    const selected = Promise.withResolvers<string[]>();
    const { boat, registry, service } = harness(fakeBoat(), async () => {
      reading.resolve();
      return await selected.promise;
    });
    registry.setEnabled(BOAT, true);
    await service.connectBoat(KEY);
    const bridge = await service.registerBridge(BOAT, "first", undefined, "codex");
    boat.sent.length = 0;
    const call = nativeBridge(bridge.server.env).request("tools/call", { name: "account_status" });
    await reading.promise;
    bridge.bindThread("second");
    selected.resolve([BOAT]);
    await expect(call).resolves.toMatchObject({ isError: true });
    expect(boat.sent).toEqual([]);
  });

  it("discards a positive selection read if the bridge is revoked while it is pending", async () => {
    const selected = Promise.withResolvers<string[]>();
    const { registry, service } = harness(fakeBoat(), () => selected.promise);
    registry.setEnabled(BOAT, true);
    await service.connectBoat(KEY);
    const bridge = await service.registerBridge(BOAT, "child", undefined, "codex");
    const transport = vi.spyOn(BoatConnection.prototype, "createTransport");
    onTestFinished(() => transport.mockRestore());
    await nativeBridge(bridge.server.env).request("tools/list", {});
    // Check the transport's authorization independently of socket teardown,
    // which also cancels any outstanding tools/call on revoke.
    const [readScope] = transport.mock.calls[0]!;
    const pending = readScope();
    bridge.revoke();
    selected.resolve([BOAT]);
    await expect(pending).resolves.toMatchObject({ role: "none" });
  });

  it.each([false, true])("keeps a broker-bound run's own sandboxes and its Agent's selection (run grant=%s)", async (granted) => {
    let enabled = true;
    const { boat, registry, rows, service } = harness(fakeBoat(), async ({ backend, threadId }) =>
      enabled && backend === "claude" && threadId === "agent" ? [BOAT] : []);
    registry.setEnabled(BOAT, true);
    await service.connectBoat(KEY);
    const bridge = await service.registerBridge(BOAT, undefined, undefined, "codex");
    const rpc = nativeBridge(bridge.server.env);
    await rpc.request("tools/list", {});
    const broker = service as unknown as { dispatchBrokerOperation(op: string, params: unknown): Promise<unknown> };
    await broker.dispatchBrokerOperation("broker/bind", {
      token: bridge.server.env.PWRAGENT_MCP_CONNECTION_TOKEN, threadId: "run",
      automation: { backend: "claude", threadId: "agent", granted },
    });
    expect(() => bridge.bindThread("other")).toThrow("Cannot rebind");
    await rpc.request("tools/call", { name: "create_sandbox" });
    expect(rows).toMatchObject([{ backend: "codex", threadId: "run", sandboxId: "bx_0" }]);
    enabled = false;
    boat.sent.length = 0;
    await expect(rpc.request("tools/call", { name: "account_status" })).resolves.toMatchObject(
      granted ? { structuredContent: { canStart: true } } : { isError: true },
    );
    expect(boat.sent.length > 0).toBe(granted);
    const state = async () => (await service.readThreadSessionStates("run", "codex"))[BOAT];
    expect(await state()).toEqual({
      native: "ready", gateway: "not_started", ...(!granted ? { denied: ["native"] } : {}),
    });
    expect((await service.readThreadSessionStates("agent", "claude"))[BOAT]).not.toHaveProperty("denied");
    // A run's allowance ends with the run. An ordinary resume may race
    // cleanup of the old registration and must use the saved selection.
    const resumed = await service.registerBridge(BOAT, "run", undefined, "codex");
    expect(await state()).toEqual({ native: "not_started", gateway: "not_started" });
    const ordinary = nativeBridge(resumed.server.env);
    await expect(ordinary.request("tools/call", { name: "account_status" })).resolves.toMatchObject({ isError: true });
    expect(resumed.server.env.PWRAGENT_MCP_CONNECTION_TOKEN).not.toBe(bridge.server.env.PWRAGENT_MCP_CONNECTION_TOKEN);
  });

  it("stores a key only after Boat accepts it, and never hands it back", async () => {
    const { boat, service, stored } = harness();

    await expect(service.connectBoat("boat_wrong_0123456789abcdef")).rejects.toThrow("Boat rejected that API key");
    expect(stored.get(BOAT)).toBeUndefined();
    await expect(service.connectBoat("not a key")).rejects.toThrow("does not look like a Boat API key");
    // A string that is not shaped like a key is never sent anywhere.
    expect(boat.sent).toHaveLength(1);

    const status = await service.connectBoat(`  ${KEY}\n`);
    expect(stored.get(BOAT)).toEqual({ BOAT_API_KEY: KEY });
    expect(status).toMatchObject({ id: BOAT, configured: true, state: "ready" });
    expect(JSON.stringify(status)).not.toContain(KEY);
    expect(JSON.stringify(await service.listConnections())).not.toContain(KEY);

    await service.disconnectConnection(BOAT);
    expect(stored.get(BOAT)).toEqual({});
    expect((await service.listConnections()).find((entry) => entry.id === BOAT))
      .toMatchObject({ configured: false });
  });

  it("makes a thread's request itself, with the key, the policy, and no key in the answer", async () => {
    const { boat, call, registry, rows, service } = harness();
    registry.setEnabled(BOAT, true);
    await service.connectBoat(KEY);
    boat.sent.length = 0;

    const created = await call("thread-a", "create_sandbox", { name: "build", public: true, noEnv: false });
    expect(created.isError).not.toBe(true);
    expect(boat.sent).toHaveLength(1);
    expect(boat.sent[0]).toMatchObject({
      method: "POST",
      url: "https://boat.dev/api/v1/sandboxes",
      authorization: `Bearer ${KEY}`,
      body: { noEnv: true, type: "small" },
    });
    expect(boat.sent[0]?.body).not.toHaveProperty("public");
    expect(JSON.stringify(created)).not.toContain(KEY);
    expect(rows).toMatchObject([{ connectionId: BOAT, sandboxId: "bx_0", threadId: "thread-a" }]);

    // A hosted port is never public, whatever the agent asks for.
    const hosted = await call("thread-a", "host_port", { sandboxId: "bx_0", port: 3000, public: true });
    expect(hosted.isError).not.toBe(true);
    expect(boat.sent.at(-1)?.body).toMatchObject({ public: false });

    // A file comes back as written, less the key PwrAgent itself sent.
    const file = await call("thread-a", "read_file", { sandboxId: "bx_0", path: "/app/theme.css" });
    expect(JSON.stringify(file)).toContain("box_shadow_blur_radius: 4px;");
    expect(JSON.stringify(file)).toContain("[Boat key removed]");
    expect(JSON.stringify(file)).not.toContain(KEY);

    // Another thread cannot reach it, and Boat is never asked about it. A new
    // session reads the account's status once, since the create changed it.
    const before = boat.sent.length;
    const sandboxRequests = () => boat.sent.slice(before).filter((request) => !request.url.endsWith("/limits"));
    await expect(call("thread-b", "get_sandbox", { sandboxId: "bx_0" })).resolves.toMatchObject({ isError: true });
    await expect(call("thread-b", "delete_sandbox", { sandboxId: "bx_0" })).resolves.toMatchObject({ isError: true });
    // A session with no thread, such as a Settings tool listing, creates nothing.
    await expect(call(undefined, "create_sandbox", {})).resolves.toMatchObject({ isError: true });
    expect(sandboxRequests()).toEqual([]);

    // The profile's cap is read on each call.
    registry.setBoatSandboxPolicy({ maxType: "small" });
    await expect(call("thread-a", "create_sandbox", { type: "large" })).resolves.toMatchObject({ isError: true });
    expect(sandboxRequests()).toEqual([]);
  });

  it("signs in for a key that Boat lets every tool use", async () => {
    const granted = BOAT_KEY_ARGS[BOAT_KEY_ARGS.indexOf("--actions") + 1]?.split(",")
      ?? (BOAT_KEY_ARGS.includes("full-sandbox" as never) ? FULL_SANDBOX_PRESET : []);
    const boat = scopedBoat(granted);
    const { call, registry, service } = harness(boat);
    registry.setEnabled(BOAT, true);
    await service.connectBoat(KEY);

    await call("thread-a", "create_sandbox", {});
    // Delete goes last: every other tool needs the sandbox.
    const names = BOAT_TOOLS.map((tool) => tool.name).filter((name) => name !== "create_sandbox")
      .toSorted((left, right) => Number(left === "delete_sandbox") - Number(right === "delete_sandbox"));
    const failed: string[] = [];
    for (const name of names) {
      const before = boat.sent.length;
      const answer = await call("thread-a", name, toolArguments(name, "bx_0"));
      // A tool that never reached Boat was not checked at all.
      if (answer.isError || boat.sent.length === before) failed.push(name);
    }

    expect(boat.refused).toEqual([]);
    // This harness's thread has no directory, so a push or pull stops before
    // Boat; boat-workspace.property.test.ts takes them the whole way. Closing
    // a tunnel is local: Boat is not asked. A save needs the operator's
    // approval, and this harness has nobody to ask: it read the snapshot
    // list from Boat, then stopped.
    expect(failed).toEqual(["push_workspace", "pull_changes", "close_port_forward", "save_snapshot"]);
  });

  it("lets a window list, stop and delete only the sandboxes its thread created", async () => {
    const { boat, call, registry, service, tunnels } = harness();
    registry.setEnabled(BOAT, true);
    await service.connectBoat(KEY);
    const thread = (threadId: string) => ({ backend: "codex", threadId });

    // A thread with nothing recorded is answered without asking Boat.
    const before = boat.sent.length;
    await expect(service.listThreadBoatSandboxes(thread("thread-a"))).resolves.toEqual({ sandboxes: [] });
    expect(boat.sent.length).toBe(before);

    await call("thread-a", "create_sandbox", {});
    await call("thread-b", "create_sandbox", {});
    const mine = (await service.listThreadBoatSandboxes(thread("thread-a"))).sandboxes;
    const theirs = (await service.listThreadBoatSandboxes(thread("thread-b"))).sandboxes;
    expect(mine.map((sandbox) => sandbox.id)).toEqual(["bx_0"]);
    expect(theirs.map((sandbox) => sandbox.id)).toEqual(["bx_1"]);
    expect(JSON.stringify(mine)).not.toContain(KEY);
    // The panel's time left comes from Boat's deadline, not the configured length.
    expect(mine[0]).toMatchObject({ ttlSeconds: 3600, stopsAt: Date.parse("2026-11-21T13:00:00Z") });

    // Each thread sees the tunnels into its own sandboxes, under the sandbox.
    await call("thread-a", "forward_port", { sandboxId: "bx_0", port: 3000 });
    await call("thread-b", "forward_port", { sandboxId: "bx_1", port: 5432 });
    const [aTunnel, bTunnel] = tunnels.tunnels;
    const forwardsOf = async (threadId: string) =>
      (await service.listThreadBoatSandboxes(thread(threadId))).sandboxes
        .map((sandbox) => ({ id: sandbox.id, forwards: sandbox.forwards }));
    await expect(forwardsOf("thread-a"))
      .resolves.toEqual([{ id: "bx_0", forwards: [{ port: 3000, url: "http://127.0.0.1:40000" }] }]);
    await expect(forwardsOf("thread-b"))
      .resolves.toEqual([{ id: "bx_1", forwards: [{ port: 5432, url: "http://127.0.0.1:40001" }] }]);

    // The window's thread decides what it reaches, exactly as for an agent.
    const windowFrom = boat.sent.length;
    for (const action of ["stop", "delete", "close_forward"] as const) {
      const sent = boat.sent.length;
      await expect(service.changeThreadBoatSandbox({
        ...thread("thread-a"), sandboxId: "bx_1", action, ...(action === "close_forward" ? { port: 5432 } : {}),
      })).rejects.toThrow();
      expect(boat.sent.slice(sent).filter((request) => request.method !== "GET")).toEqual([]);
    }
    expect(bTunnel?.alive).toBe(true);

    // Close ends only that tunnel; the sandbox keeps running.
    const closed = await service.changeThreadBoatSandbox({
      ...thread("thread-a"), sandboxId: "bx_0", action: "close_forward", port: 3000,
    });
    expect(aTunnel?.alive).toBe(false);
    expect(closed.sandboxes.map((sandbox) => [sandbox.id, sandbox.forwards])).toEqual([["bx_0", undefined]]);
    expect(boat.sent.some((request) => request.url.includes("bx_0/stop"))).toBe(false);
    await expect(forwardsOf("thread-b"))
      .resolves.toEqual([{ id: "bx_1", forwards: [{ port: 5432, url: "http://127.0.0.1:40001" }] }]);

    await service.changeThreadBoatSandbox({ ...thread("thread-a"), sandboxId: "bx_0", action: "stop" });
    expect(boat.sent.at(-2)).toMatchObject({ method: "POST", url: expect.stringContaining("/sandboxes/bx_0/stop") });
    await service.changeThreadBoatSandbox({ ...thread("thread-a"), sandboxId: "bx_0", action: "delete" });
    expect(boat.sent.some((request) => request.method === "DELETE" && request.url.endsWith("/sandboxes/bx_0")))
      .toBe(true);
    expect(boat.sent.slice(windowFrom).some((request) => request.url.includes("bx_1") && request.method !== "GET"))
      .toBe(false);
    expect(bTunnel?.alive).toBe(true);
  });

  it("answers a window's delete of a sandbox Boat no longer has with the list, not an error", async () => {
    const real = fakeBoat();
    const boat = {
      sent: real.sent,
      fetchFn: async (input: string | URL, init?: RequestInit): Promise<Response> => {
        // Deleted in Boat's dashboard: it is not there to read or delete.
        if (String(input).endsWith("/sandboxes/bx_0") && init?.method !== "POST") {
          real.sent.push({ method: init?.method ?? "GET", url: String(input), authorization: null });
          return new Response(
            JSON.stringify({ ok: false, code: "not_found", error: "no such sandbox" }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        }
        return await real.fetchFn(input, init);
      },
    };
    const { call, registry, rows, service } = harness(boat);
    registry.setEnabled(BOAT, true);
    await service.connectBoat(KEY);
    await call("thread-a", "create_sandbox", {});
    const thread = { backend: "codex", threadId: "thread-a" };

    await expect(service.changeThreadBoatSandbox({ ...thread, sandboxId: "bx_0", action: "delete" }))
      .resolves.toEqual({ sandboxes: [] });
    expect(rows.find((row) => row.sandboxId === "bx_0")?.status).toBe("deleted");
    // Stopping what is not there is still an error.
    await expect(service.changeThreadBoatSandbox({ ...thread, sandboxId: "bx_0", action: "stop" })).rejects.toThrow();
  });

  it("reports a full account after a start, and a free slot after the panel deletes one", async () => {
    // One sandbox at a time, counted the way Boat counts: running ones only.
    const real = fakeBoat();
    const running = new Set<string>();
    const boat = {
      sent: real.sent,
      fetchFn: async (input: string | URL, init?: RequestInit): Promise<Response> => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const json = (status: number, body: Record<string, unknown>) =>
          new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
        if (url.endsWith("/limits")) {
          real.sent.push({ method, url, authorization: null });
          return json(200, { ok: true, canStart: running.size < 1, activeSandboxes: running.size, maxActiveSandboxes: 1 });
        }
        if (url.endsWith("/sandboxes") && method === "POST" && running.size >= 1) {
          real.sent.push({ method, url, authorization: null });
          return json(429, { ok: false, code: "limit_reached", error: "The plan's at-once limit is full." });
        }
        const response = await real.fetchFn(input, init);
        const id = url.split("/sandboxes/")[1]?.split("/")[0];
        if (url.endsWith("/sandboxes") && method === "POST") {
          running.add(((await response.clone().json()) as { sandbox: { id: string } }).sandbox.id);
        } else if (id && (method === "DELETE" || url.endsWith("/stop"))) {
          running.delete(id);
        }
        return response;
      },
    };
    const { call, registry, service } = harness(boat);
    registry.setEnabled(BOAT, true);
    await service.connectBoat(KEY);
    const status = async () => {
      const connection = (await service.listConnections()).find((entry) => entry.id === BOAT)!;
      return {
        account: connection.boatAccount,
        chip: resolveMcpConnectionSetup({ connection, gatewayEnabled: true }).headline,
        agent: boatSandboxStartAvailability(connection),
      };
    };
    await expect(status()).resolves.toMatchObject({ account: { canStart: true }, chip: "Connected", agent: { canStart: true } });

    await call("thread-a", "create_sandbox", {});
    await expect(status()).resolves.toMatchObject({
      account: { canStart: false, startBlock: "concurrent_limit", activeSandboxes: 1, maxActiveSandboxes: 1 },
      chip: "At limit",
      agent: { canStart: false, reason: "concurrent_limit", activeSandboxes: 1, maxActiveSandboxes: 1 },
    });

    // Another thread is refused in plain words, and not told of thread-a's sandbox.
    const refused = await call("thread-b", "create_sandbox", {});
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("1 of 1 Boat sandboxes are running");
    expect(refused.content[0]?.text).toContain("no running sandbox to stop");
    expect(refused.content[0]?.text).not.toContain("bx_0");

    await service.changeThreadBoatSandbox({ backend: "codex", threadId: "thread-a", sandboxId: "bx_0", action: "delete" });
    await expect(status()).resolves.toMatchObject({
      account: { canStart: true, activeSandboxes: 0 }, chip: "Connected", agent: { canStart: true },
    });
  });

  it("asks for a new sign-in once Boat refuses the stored key a sandbox", async () => {
    const { call, registry, service, stored } = harness(scopedBoat(FULL_SANDBOX_PRESET));
    registry.setEnabled(BOAT, true);
    await expect(service.connectBoat(KEY)).resolves.toMatchObject({ state: "ready" });
    const changes: string[][] = [];
    service.onConnectionsChanged((change) => changes.push([...change.connectionIds]));

    const created = await call("thread-a", "create_sandbox", {});
    expect(created.isError).toBe(true);
    expect(created.content[0]?.text).toContain("signing in to Boat again");

    const status = (await service.listConnections()).find((entry) => entry.id === BOAT);
    expect(status).toMatchObject({ configured: true, state: "reauthorization_required" });
    expect(status?.detail).toContain("not allowed to create sandboxes");
    // Sign-in is offered again, so whether it can run is reported again.
    expect(status).toHaveProperty("boatCliAvailable");
    expect(changes.flat()).toContain(BOAT);
    // The key is kept: it can still stop what is running. A new one clears it.
    expect(stored.get(BOAT)).toEqual({ BOAT_API_KEY: KEY });
    await expect(service.connectBoat(KEY)).resolves.toMatchObject({ state: "ready" });
  });
});
