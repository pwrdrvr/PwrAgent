import fc from "fast-check";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { DynamicToolSpec } from "@pwrdrvr/codex-app-server-protocol/v2";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openResourceCheckoutStore } from "@pwragent/sqlite-storage/resource-checkout-store";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import type { AgentToolHttpMcpServerConfig } from "../agent-tools/agent-tool-mcp-server";
import { createResourceCheckoutToolHandler } from "../agent-tools/pwragent-resource-checkout-agent-tools";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { PWRAGENT_AGENT_TOOLS_HTTP_MCP_SERVER_NAME } from "../app-server/codex-thread-config";
import * as machineEvidence from "../resource-checkouts/checkout-machine-evidence";
import { disposeResourceCheckouts, initializeResourceCheckouts } from "../resource-checkouts/checkout-runtime";
import { DesktopResourceCheckoutService } from "../resource-checkouts/resource-checkout-service";
import {
  createAcpAgentStoreMock,
  createAcpSessionStoreMock,
  createKimiAgentRecord,
  createOverlayStoreMock,
  emitCompletedTurn,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";

const ADVERTISED_RESOURCE_CHECKOUT_TOOLS = [
  "resource_checkout_discover",
  "resource_checkout_acquire",
  "resource_checkout_action",
  "resource_checkout_status",
  "resource_checkout_handoff",
  "resource_checkout_execute",
  "resource_checkout_publish",
] as const;

const RESOURCE_CHECKOUT_TOOLS = [
  ...ADVERTISED_RESOURCE_CHECKOUT_TOOLS,
  "resource_checkout_wait",
] as const;

const CHECKOUT_CLEANUP_TOOLS = ["resource_checkout_action", "resource_checkout_status"];
type CheckoutTool = (typeof RESOURCE_CHECKOUT_TOOLS)[number];

function flattenTools(specs: DynamicToolSpec[]): Array<{ name: string; deferLoading?: boolean }> {
  return specs.flatMap((spec) => (spec.type === "namespace" ? spec.tools : [spec]));
}

/**
 * Rule: Federation/local resource checkout tools follow the configured
 * predicate across every agent surface (Codex dynamic tools + tool search, and the
 * PwrAgent MCP server used by Claude and ACP).
 *
 * - While the predicate is false (including when no predicate is passed),
 *   threads without outstanding checkouts see no tools. Cleanup still reaches
 *   the authority through a live turn, including with a stale tool catalog.
 * - While the flag is on, all checkout tools are advertised/listed and live calls
 *   reach the checkout handler. Without tool discovery, the Codex tools load
 *   eagerly so a provider without search can use them.
 */
describe("resource checkout tool gate", () => {
  it("defaults to off when setResourceCheckoutHandler receives no enabled predicate", async () => {
    const codexClient = new MockBackendClient({ threads: [] });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
    });
    onTestFinished(() => registry.close());
    const handler = vi.fn(async () => ({ ok: true }));
    registry.setResourceCheckoutHandler(handler);

    const catalog = registry as unknown as {
      buildCodexParentDynamicTools: (tokenMiser: boolean) => Promise<DynamicToolSpec[]>;
    };
    const codexTools = flattenTools(await catalog.buildCodexParentDynamicTools(false))
      .filter((tool) => tool.name.startsWith("resource_checkout_"));
    expect(codexTools).toHaveLength(0);

    await registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "turn/started",
        params: { threadId: "t-default", turnId: "turn-1", turn: { id: "turn-1" } },
      },
    });
    const response = await codexClient.emitRequest({
      method: "item/tool/call",
      params: {
        threadId: "t-default",
        turnId: "turn-1",
        callId: "call-1",
        requestId: "call-1",
        namespace: "pwragent",
        tool: "resource_checkout_discover",
        arguments: {},
      },
    } as AppServerPendingRequestNotification);
    expect(response).toMatchObject({ success: false });
    expect(handler).not.toHaveBeenCalled();
  });

  it("gates Codex discovery and dynamic tool dispatch across arbitrary toggle sequences", async () => {
    let enabled = false;
    const codexClient = new MockBackendClient({ threads: [] });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
    });
    onTestFinished(() => registry.close());

    const handler = vi.fn(async () => []);
    registry.setResourceCheckoutHandler(handler, undefined, () => enabled);
    await registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "turn/started",
        params: { threadId: "t-codex", turnId: "turn-codex", turn: { id: "turn-codex" } },
      },
    });

    const catalog = registry as unknown as {
      buildCodexParentDynamicTools: (tokenMiser: boolean) => Promise<DynamicToolSpec[]>;
    };

    const stepArb = fc.record({
      nextEnabled: fc.boolean(),
      tool: fc.constantFrom<CheckoutTool>(...RESOURCE_CHECKOUT_TOOLS),
    });

    let callSeq = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 1, maxLength: 8 }),
        async (steps) => {
          for (const step of steps) {
            enabled = step.nextEnabled;
            handler.mockClear();

            const advertised = flattenTools(await catalog.buildCodexParentDynamicTools(false))
              .filter((tool) => tool.name.startsWith("resource_checkout_"));
            expect(advertised).toHaveLength(enabled ? ADVERTISED_RESOURCE_CHECKOUT_TOOLS.length : 0);
            expect(advertised.map(({ name }) => name)).not.toContain("resource_checkout_wait");
            expect(advertised.every((tool) => tool.deferLoading === true)).toBe(true);

            const id = `codex-call-${++callSeq}`;
            const toolToCall = enabled ? "resource_checkout_discover" : step.tool;
            const response = await codexClient.emitRequest({
              method: "item/tool/call",
              params: {
                threadId: "t-codex",
                turnId: "turn-codex",
                callId: id,
                requestId: id,
                namespace: "pwragent",
                tool: toolToCall,
                arguments: toolToCall === "resource_checkout_status"
                  ? { resourceId: "machine:fixture:cpu", idempotencyKey: "request" }
                  : {},
              },
            } as AppServerPendingRequestNotification);

            if (enabled || toolToCall === "resource_checkout_status") {
              expect(response).toMatchObject({ success: true });
              expect(handler).toHaveBeenCalledTimes(1);
            } else {
              expect(response).toMatchObject({ success: false });
              expect(handler).not.toHaveBeenCalled();
            }
          }
        },
      ),
      {
        numRuns: 25,
        examples: [[[{ nextEnabled: true, tool: "resource_checkout_discover" }]]],
      },
    );
  });

  it("lets disabled Codex threads clean up through a stale action tool", async () => {
    let enabled = true;
    const codexClient = new MockBackendClient({ threads: [] });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
    });
    onTestFinished(() => registry.close());
    const handler = vi.fn(async () => ({ outcome: "accepted" }));
    registry.setResourceCheckoutHandler(handler, undefined, () => enabled);
    await registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "turn/started",
        params: { threadId: "holder", turnId: "turn-1", turn: { id: "turn-1" } },
      },
    });
    enabled = false;

    let callSeq = 0;
    await fc.assert(fc.asyncProperty(
      fc.constantFrom("release", "cancel_request", "request", "extend", "register_definition"),
      fc.uuid(),
      async (kind, idempotencyKey) => {
        handler.mockClear();
        const callId = `cleanup-${++callSeq}`;
        const args = {
          action: {
            kind, idempotencyKey, resourceId: "machine:fixture:cpu", allocationId: "allocation",
            generation: 1, queueEntryId: "queue",
          },
        };
        const response = await codexClient.emitRequest({
          method: "item/tool/call",
          params: {
            threadId: "holder", turnId: "turn-1", callId, requestId: callId,
            namespace: "pwragent", tool: "resource_checkout_action", arguments: args,
          },
        } as AppServerPendingRequestNotification);
        if (kind === "release" || kind === "cancel_request") {
          expect(response).toMatchObject({ success: true });
          expect(handler).toHaveBeenCalledExactlyOnceWith("resource_checkout_action", args, expect.objectContaining({
            backend: "codex", threadId: "holder", turnId: "turn-1",
          }));
        } else {
          expect(response).toMatchObject({ success: false });
          expect(handler).not.toHaveBeenCalled();
        }
      },
    ), { numRuns: 25, examples: [["release", "00000000-0000-4000-8000-000000000000"]] });
  });

  it.each([
    { refresh: false, initial: false, atTurn: false },
    { refresh: false, initial: true, atTurn: true },
    { refresh: false, initial: false, atTurn: true },
    { refresh: true, initial: false, atTurn: false },
    { refresh: true, initial: false, atTurn: true },
  ])("limits Codex search to delivered checkout tools ($refresh, $initial, $atTurn)", async ({ refresh, initial, atTurn }) => {
    let enabled = initial;
    const codexClient = new MockBackendClient({
      threads: [],
      serverCapabilities: refresh
        ? { codeModeOutputReducer: { protocolVersion: 1, dynamicToolsResumeField: "dynamicTools" } }
        : {},
    });
    const registry = createDesktopBackendRegistry({ codexClient, overlayStore: createOverlayStoreMock() });
    onTestFinished(() => registry.close());
    registry.setResourceCheckoutHandler(async () => ({}), undefined, () => enabled);
    const { threadId } = await registry.startThread({ backend: "codex", cwd: os.tmpdir() });
    enabled = atTurn;
    const { turnId } = await registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "Render" }] });
    await registry.publishLocalEvent({
      backend: "codex", notification: { method: "turn/started", params: { threadId, turnId, turn: { id: turnId } } },
    });
    const delivered = codexClient.lastStartTurnParams?.dynamicTools ?? codexClient.lastStartThreadParams?.dynamicTools;
    enabled = true;
    const query = "resource_checkout_discover resource_checkout_publish";
    const response = await codexClient.emitRequest({
      method: "item/tool/call",
      params: { threadId, turnId, callId: "find", requestId: "find", namespace: "pwragent", tool: "tool_search", arguments: { query } },
    } as AppServerPendingRequestNotification) as { contentItems: Array<{ text: string }> };
    const found = JSON.parse(response.contentItems[0].text).tools as Array<{ name: string; codeModeName: string }>;
    const received = flattenTools(delivered as DynamicToolSpec[]).map((tool) => tool.name);
    for (const tool of query.split(" ")) {
      expect(found.some(({ codeModeName }) => codeModeName === `pwragent__${tool}`)).toBe(received.includes(tool));
    }
  });

  it.each([
    { scenario: "legacy", enabled: true, expected: ADVERTISED_RESOURCE_CHECKOUT_TOOLS.filter((name) => name !== "resource_checkout_publish") },
    { scenario: "legacy", enabled: false, expected: CHECKOUT_CLEANUP_TOOLS },
    { scenario: "unknown", enabled: true, expected: [] },
    { scenario: "goal", enabled: true, expected: [] },
    { scenario: "refreshed", enabled: true, expected: ADVERTISED_RESOURCE_CHECKOUT_TOOLS },
  ])("uses the frozen catalog for $scenario search (enabled $enabled)", async ({ scenario, enabled, expected }) => {
    const codexClient = new MockBackendClient({
      threads: [],
      serverCapabilities: scenario === "refreshed"
        ? { codeModeOutputReducer: { protocolVersion: 1, dynamicToolsResumeField: "dynamicTools" } }
        : {},
    });
    const overlayStore = createOverlayStoreMock({ overlays: { "codex:old": {
      backend: "codex", threadId: "old", extraLinkedDirectories: [], codexCapabilityToolNames: ["tool_search", "handoff_task"],
    } } });
    const registry = createDesktopBackendRegistry({ codexClient, overlayStore });
    onTestFinished(() => registry.close());
    let available = false;
    registry.setResourceCheckoutHandler(async () => ({}), undefined, () => available, () => scenario === "legacy");
    const threadId = scenario === "goal" || scenario === "refreshed"
      ? (await registry.startThread({ backend: "codex", cwd: os.tmpdir() })).threadId
      : scenario === "legacy" ? "old" : "unrecorded";
    available = enabled;
    let turnId = "continuation";
    if (scenario === "legacy" || scenario === "refreshed") {
      const started = await registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "Render" }] });
      if (scenario === "legacy") turnId = started.turnId;
      else await emitCompletedTurn(registry, "codex", threadId, started.turnId);
    }
    await registry.publishLocalEvent({
      backend: "codex", notification: { method: "turn/started", params: { threadId, turnId, turn: { id: turnId } } },
    });
    const response = await codexClient.emitRequest({
      method: "item/tool/call",
      params: { threadId, turnId, callId: "search", requestId: "search", namespace: "pwragent", tool: "tool_search",
        arguments: { query: RESOURCE_CHECKOUT_TOOLS.join(" ") } },
    } as AppServerPendingRequestNotification) as { contentItems: Array<{ text: string }> };
    const found = JSON.parse(response.contentItems[0].text).tools as Array<{ name: string }>;
    expect(found.map(({ name }) => name).filter((name) => name.startsWith("resource_checkout_")).sort()).toEqual([...expected].sort());
  });

  it("keeps a held checkout discoverable and releasable by its owner after a tool refresh", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-checkout-gate-"));
    const service = new DesktopResourceCheckoutService({
      viewer: { instanceId: "fixture", instanceLabel: "Fixture", profile: "default", machineId: "fixture" },
      machineStore: openResourceCheckoutStore(path.join(root, "machine.db"), "fixture"),
      bindings: [], now: () => 1, requestPeer: async () => { throw new Error("No peers"); }, warn: () => {},
    });
    onTestFinished(async () => {
      await service.close();
      rmSync(root, { recursive: true, force: true });
    });

    let enabled = true;
    const codexClient = new MockBackendClient({
      threads: [],
      serverCapabilities: { codeModeOutputReducer: { protocolVersion: 1, dynamicToolsResumeField: "dynamicTools" } },
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
    });
    onTestFinished(() => registry.close());
    registry.setResourceCheckoutHandler(
      createResourceCheckoutToolHandler(service), undefined, () => enabled,
      (backend, threadId) => service.hasAgentCheckoutToCleanUp(backend, threadId),
    );

    const { threadId: holder } = await registry.startThread({ backend: "codex", cwd: root });
    const checkoutTools = (specs: unknown) => flattenTools(specs as DynamicToolSpec[])
      .filter((tool) => tool.name.startsWith("resource_checkout_"));
    const initialTools = checkoutTools(codexClient.lastStartThreadParams?.dynamicTools);
    expect(initialTools.map(({ name }) => name)).toEqual(ADVERTISED_RESOURCE_CHECKOUT_TOOLS);
    expect(initialTools.every(({ deferLoading }) => deferLoading === true)).toBe(true);

    const resourceId = "machine:fixture:cpu";
    const checkout = await service.perform({
      kind: "request", resourceId, idempotencyKey: "request", expectedDurationMs: 5_000, purpose: "Fixture work",
    }, service.threadActor("codex", holder));
    if (checkout.outcome !== "granted") throw new Error("Expected a granted checkout.");

    enabled = false;
    const { turnId } = await registry.startTurn({ backend: "codex", threadId: holder, input: [{ type: "text", text: "Release the checkout." }] });
    const cleanupTools = checkoutTools(codexClient.lastStartTurnParams?.dynamicTools);
    expect(cleanupTools.map(({ name }) => name)).toEqual(CHECKOUT_CLEANUP_TOOLS);
    await registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "turn/started",
        params: { threadId: holder, turnId, turn: { id: turnId } },
      },
    });

    await registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "turn/started",
        params: { threadId: "other-thread", turnId: "other-turn", turn: { id: "other-turn" } },
      },
    });
    const release = (threadId: string, id: string) => codexClient.emitRequest({
      method: "item/tool/call",
      params: {
        threadId, turnId: id, callId: threadId, requestId: threadId,
        namespace: "pwragent", tool: "resource_checkout_action",
        arguments: { action: {
          kind: "release", resourceId, idempotencyKey: "release",
          allocationId: checkout.allocationId, generation: checkout.generation,
        } },
      },
    } as AppServerPendingRequestNotification);

    const denied = await release("other-thread", "other-turn");
    expect(denied).toMatchObject({
      contentItems: [{ type: "inputText", text: expect.stringContaining("not_authorized") }],
    });
    expect(await service.status(service.threadActor("codex", holder), resourceId, "request"))
      .toMatchObject({ state: "granted" });

    expect(await release(holder, turnId)).toMatchObject({
      contentItems: [{ type: "inputText", text: expect.stringContaining('"outcome": "accepted"') }],
    });
    expect(await service.status(service.threadActor("codex", holder), resourceId, "request"))
      .toMatchObject({ state: "ended" });
  });

  it.each(["native", "mcp"] as const)("enables checkout on the next turn of an already running stock %s thread", async (transport) => {
    let enabled = false;
    const codexClient = new MockBackendClient({ threads: [], serverCapabilities: {} });
    const registry = createDesktopBackendRegistry({
      codexClient, overlayStore: createOverlayStoreMock(), resolveCodexAgentToolsMcp: () => transport === "mcp",
      codexAgentToolsNativeIpc: transport === "native",
    });
    const clients: McpClient[] = [];
    onTestFinished(async () => {
      for (const client of clients) await client.close();
      await registry.close();
    });
    const handler = vi.fn(async () => [{ resourceId: "machine:fixture:cpu" }]);
    registry.setResourceCheckoutHandler(handler, undefined, () => enabled);
    const identity = await registry.startThread({ backend: "codex", cwd: os.tmpdir() });
    const { threadId } = identity;
    const start = async () => {
      const { turnId } = await registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "Render" }] });
      await registry.publishLocalEvent({
        backend: "codex", notification: { method: "turn/started", params: { threadId, turnId, turn: { id: turnId } } },
      });
      return turnId;
    };
    const connect = async () => {
      const servers = (codexClient.lastStartTurnParams?.config?.mcp_servers ?? {}) as Record<string, unknown>;
      const server = servers[PWRAGENT_AGENT_TOOLS_HTTP_MCP_SERVER_NAME] as { url: string; http_headers: Record<string, string> };
      expect(server?.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
      const client = new McpClient({ name: "codex-toggle", version: "1.0.0" });
      clients.push(client);
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.http_headers } }));
      return client;
    };
    const first = await start();
    if (transport === "mcp") {
      const client = await connect();
      expect((await client.listTools()).tools.some(tool => tool.name.startsWith("resource_checkout_"))).toBe(false);
    } else {
      const delivered = flattenTools(codexClient.lastStartThreadParams?.dynamicTools as DynamicToolSpec[]);
      expect(delivered.some(tool => tool.name.startsWith("resource_checkout_"))).toBe(false);
      expect(codexClient.lastStartTurnParams?.config?.mcp_servers).toBeUndefined();
    }
    await emitCompletedTurn(registry, "codex", threadId, first);
    enabled = true;
    const second = await start();
    // A subscribed stock session ignores overrides until it is unloaded and resumed.
    expect(codexClient.lastStartTurnParams?.reloadThreadForMcpConfig).toBe("if_supported");
    expect(codexClient.lastStartTurnParams?.dynamicTools).toBeUndefined();
    const client = await connect();
    const tools = (await client.listTools()).tools.map(tool => tool.name);
    expect(tools.filter(name => name.startsWith("resource_checkout_")).sort()).toEqual([...ADVERTISED_RESOURCE_CHECKOUT_TOOLS].sort());
    const invoke = (name: string) => client.callTool({ name, arguments: {}, _meta: { threadId } });
    if (transport === "native") {
      expect(tools).toHaveLength(ADVERTISED_RESOURCE_CHECKOUT_TOOLS.length);
      expect((await invoke("list_reviews")).isError).toBe(true);
      expect(codexClient.lastStartTurnParams?.additionalContext?.pwragent_capabilities?.value).toContain("resource_checkout_discover");
      expect(codexClient.lastStartTurnParams?.additionalContext?.pwragent_capabilities?.value).toContain(PWRAGENT_AGENT_TOOLS_HTTP_MCP_SERVER_NAME);
    }
    expect((await invoke("resource_checkout_discover")).isError).not.toBe(true);
    // Legacy resource_checkout_wait is hidden from listing/search but still callable directly.
    expect((await invoke("resource_checkout_wait")).isError).not.toBe(true);
    expect(handler).toHaveBeenCalledTimes(2);
    await emitCompletedTurn(registry, "codex", threadId, second);
    await start();
    expect(codexClient.lastStartTurnParams?.reloadThreadForMcpConfig).toBeUndefined();
    enabled = false;
    expect((await invoke("resource_checkout_discover")).isError).toBe(true);
    expect(handler).toHaveBeenCalledTimes(2);
    expect((await client.listTools()).tools.some(tool => tool.name.startsWith("resource_checkout_"))).toBe(false);
  });

  it("defers a supplemental checkout catalog until the stock thread can resume", async () => {
    const client = new MockBackendClient({ threads: [], serverCapabilities: {} });
    let pending = true;
    Object.assign(client, { hasPendingFirstTurn: () => pending });
    const registry = createDesktopBackendRegistry({ codexClient: client, overlayStore: createOverlayStoreMock() });
    onTestFinished(() => registry.close());
    let enabled = false;
    registry.setResourceCheckoutHandler(async () => [], undefined, () => enabled);
    const { threadId } = await registry.startThread({ backend: "codex", cwd: os.tmpdir() });
    enabled = true;
    const start = () => registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "Render" }] });
    const first = await start();
    expect(client.lastStartTurnParams?.reloadThreadForMcpConfig).toBeUndefined();
    expect(client.lastStartTurnParams?.config?.mcp_servers).toBeUndefined();
    await emitCompletedTurn(registry, "codex", threadId, first.turnId);
    pending = false;
    await start();
    expect(client.lastStartTurnParams?.reloadThreadForMcpConfig).toBe("if_supported");
  });

  it("publishes and checks out a new resource through the running Codex thread's HTTP MCP registration", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "checkout-mcp-"));
    const machineId = "mach_00000000-0000-4000-8000-000000000001";
    vi.stubEnv("PWRAGENT_HOME", root);
    vi.stubEnv("PWRAGENT_PROFILE", "studio");
    const evidence = vi.spyOn(machineEvidence, "readMachineCheckoutEvidence").mockResolvedValue({ hostBinding: "fixture" });
    writeFileSync(path.join(root, "machine-id"), machineId);
    const client = new McpClient({ name: "codex-checkout-fixture", version: "1.0.0" });
    const codexClient = new MockBackendClient({ threads: [] });
    const registry = createDesktopBackendRegistry({
      codexClient, overlayStore: createOverlayStoreMock(), resolveCodexAgentToolsMcp: () => true,
    });
    onTestFinished(async () => {
      await client.close();
      await registry.close();
      await disposeResourceCheckouts();
      evidence.mockRestore();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    });
    let enabled = false;
    const resourceCheckoutRevision = vi.fn();
    const service = await initializeResourceCheckouts({
      resourceCheckoutRevision,
      localFederationInstanceId: () => "studio", resourceCheckoutPeers: () => new Map(),
      setResourceCheckoutHandler() {}, setFactoryCpuHandler() {}, onPeerStatusChanged: () => () => {},
    } as unknown as Parameters<typeof initializeResourceCheckouts>[0], undefined, false, undefined, () => enabled);
    registry.setResourceCheckoutHandler(createResourceCheckoutToolHandler(service), undefined, () => enabled);
    const { threadId } = await registry.startThread({ backend: "codex", cwd: root });
    const { turnId } = await registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "Render" }] });
    await registry.publishLocalEvent({
      backend: "codex", notification: { method: "turn/started", params: { threadId, turnId, turn: { id: turnId } } },
    });
    const servers = codexClient.lastStartTurnParams?.config?.mcp_servers as Record<string, unknown>;
    const name = Object.keys(servers).find((id) => id.startsWith("pwragent_apps_"))!;
    const server = servers[name] as { url: string; http_headers: Record<string, string> };
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.http_headers } }));
    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain("resource_checkout_publish");
    enabled = true;
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("resource_checkout_publish");
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args, _meta: { threadId } });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      return JSON.parse((result.content as Array<{ text: string }>)[0].text);
    };
    const resourceId = "gpu:m5-max-metal";
    const store = path.join(root, "federation-resource-checkouts.db");
    expect(existsSync(store)).toBe(false);
    expect(JSON.stringify(await call("resource_checkout_discover", {}))).not.toContain(resourceId);
    writeFileSync(path.join(root, "resource-checkout-authorities.json"), JSON.stringify({
      version: 1, allowAgentDrafts: false, domains: [{
        canonicalKey: resourceId, authorityMachineId: machineId, authorityInstanceId: "studio",
        displayName: "M5 Max Metal", kindLabel: "GPU", capacity: 1, epoch: 1, revision: 2, updatedAt: 2,
        maxHoldMs: 14_400_000, queueOrder: "fifo",
      }],
    }));
    const args = { resourceId, revision: 2 };
    const publish = (caller: string) => client.callTool({ name: "resource_checkout_publish", arguments: args, _meta: { threadId: caller } });
    expect((await publish("unbound")).isError).toBe(true);
    enabled = false;
    expect((await publish(threadId)).isError).toBe(true);
    expect(existsSync(store)).toBe(false);
    enabled = true;
    resourceCheckoutRevision.mockClear();
    expect(await call("resource_checkout_publish", args)).toMatchObject({ outcome: "accepted" });
    expect(resourceCheckoutRevision).toHaveBeenCalled();
    expect(existsSync(store)).toBe(true);
    expect(JSON.stringify(await call("resource_checkout_discover", {}))).toContain(resourceId);
    const grant = await call("resource_checkout_acquire", { resourceId, purpose: "Render", expectedDurationMs: 60_000 });
    expect(grant.outcome).toBe("granted");
    expect(await call("resource_checkout_action", { action: grant.releaseAction })).toMatchObject({ outcome: "accepted" });
  });

  it("gates the MCP registration delivered to ACP across flag and checkout changes", async () => {
    let enabled = false;
    let hasCheckout = false;
    const backend = "acp:kimi" as const;
    const threadId = "kimi-session-1";
    const client = new McpClient({ name: "acp-checkout-gate-fixture", version: "1.0.0" });
    const promptStarted = Promise.withResolvers<void>();
    const finishPrompt = Promise.withResolvers<void>();
    const transport = new class extends FakeAcpAgentTransport {
      override async request(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
        if (method === "session/new") {
          // Connect as the provider receives the registration, before it
          // assigns the session ID that the registry must bind it to.
          const servers = (params?.mcpServers ?? []) as AgentToolHttpMcpServerConfig[];
          const server = servers.find(({ name, type }) => name === "pwragent" && type === "http");
          if (!server) throw new Error("ACP session/new did not receive the PwrAgent HTTP MCP registration.");
          const headers = Object.fromEntries(server.headers.map(({ name, value }) => [name, value]));
          await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }));
        }
        if (method === "session/prompt") {
          promptStarted.resolve();
          await finishPrompt.promise;
          this.emitSessionUpdate(threadId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Done." },
          });
          return { stopReason: "end_turn" };
        }
        return await super.request(method, params, timeoutMs);
      }
    }({
      initialize: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
      "session/new": { sessionId: threadId },
    });
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore: createOverlayStoreMock(),
      acpAgentStore: createAcpAgentStoreMock([createKimiAgentRecord(backend)]),
      acpSessionStore: createAcpSessionStoreMock([]),
      createAcpTransport: () => transport,
      threadTitleGenerationService: null,
    });
    onTestFinished(async () => {
      finishPrompt.resolve();
      try {
        await client.close();
      } finally {
        await registry.close();
      }
    });

    const handler = vi.fn(async () => []);
    registry.setResourceCheckoutHandler(
      handler, undefined, () => enabled,
      (ownerBackend, ownerThreadId) => hasCheckout && ownerBackend === backend && ownerThreadId === threadId,
    );

    const thread = await registry.startThread({ backend, cwd: "/repo", executionMode: "default" });
    expect(thread.threadId).toBe(threadId);
    const searchCheckoutTools = async () => {
      const result = await client.callTool({
        name: "tool_search", arguments: { query: RESOURCE_CHECKOUT_TOOLS.join(" ") },
      });
      const { tools } = result.structuredContent as { tools: Array<{ name: string }> };
      return tools.map(({ name }) => name).filter((name) => name.startsWith("resource_checkout_")).sort();
    };
    const invoke = (toolName: CheckoutTool, args: object) => client.callTool({
      name: "call_pwragent_tool", arguments: { toolName, arguments: args },
    });
    const discover = () => invoke("resource_checkout_discover", {});
    expect((await client.listTools()).tools.filter(({ name }) => name.startsWith("resource_checkout_"))).toEqual([]);

    enabled = true;
    expect(await discover()).toMatchObject({ isError: true });
    expect(handler).not.toHaveBeenCalled();

    const { turnId } = await registry.startTurn({
      backend, threadId, input: [{ type: "text", text: "Check resources" }],
    });
    await promptStarted.promise;
    const context = expect.objectContaining({ backend, threadId, turnId });
    const allTools = [...ADVERTISED_RESOURCE_CHECKOUT_TOOLS].sort();
    expect((await client.listTools()).tools.filter(({ name }) => name.startsWith("resource_checkout_"))).toEqual([]);
    expect(await searchCheckoutTools()).toEqual(allTools);
    expect((await discover()).isError).not.toBe(true);
    expect(handler).toHaveBeenCalledExactlyOnceWith("resource_checkout_discover", {}, context);
    // Legacy resource_checkout_wait stays callable by exact name even though search omits it.
    handler.mockClear();
    expect((await invoke("resource_checkout_wait", { resourceId: "machine:fixture:cpu", idempotencyKey: "k1" })).isError).not.toBe(true);
    expect(handler).toHaveBeenCalledExactlyOnceWith("resource_checkout_wait", { resourceId: "machine:fixture:cpu", idempotencyKey: "k1" }, context);

    // Disabling the flag hides the catalog immediately for a nonholder on this connection.
    enabled = false;
    expect(await searchCheckoutTools()).toEqual([]);
    handler.mockClear();
    expect(await discover()).toMatchObject({ isError: true });
    expect(handler).not.toHaveBeenCalled();

    enabled = true;
    expect(await searchCheckoutTools()).toEqual(allTools);

    // The same client can still call cleanup tools from its previous search.
    hasCheckout = true;
    expect(await searchCheckoutTools()).toEqual(allTools);
    enabled = false;
    const resourceId = "machine:fixture:cpu";
    const status = { resourceId, idempotencyKey: "request" };
    const request = {
      action: { kind: "request", resourceId, idempotencyKey: "new", purpose: "Fixture work", expectedDurationMs: 5_000 },
    };
    for (const ownsCheckout of [true, false]) {
      hasCheckout = ownsCheckout;
      expect(await searchCheckoutTools()).toEqual(ownsCheckout ? CHECKOUT_CLEANUP_TOOLS : []);
      handler.mockClear();
      // A stale direct call can still check the final status after the checkout disappears.
      const result = ownsCheckout
        ? await invoke("resource_checkout_status", status)
        : await client.callTool({ name: "resource_checkout_status", arguments: status });
      expect(result.isError).not.toBe(true);
      expect(handler).toHaveBeenCalledExactlyOnceWith("resource_checkout_status", status, context);

      handler.mockClear();
      for (const name of RESOURCE_CHECKOUT_TOOLS.filter((tool) => tool !== "resource_checkout_status")) {
        const args = name === "resource_checkout_action" ? request : {};
        expect(await invoke(name, args)).toMatchObject({ isError: true });
        expect(await client.callTool({ name, arguments: args })).toMatchObject({ isError: true });
      }
      expect(handler).not.toHaveBeenCalled();

      if (ownsCheckout) {
        for (const action of [
          { kind: "release", resourceId, idempotencyKey: "release", allocationId: "grant", generation: 1 },
          { kind: "cancel_request", resourceId, idempotencyKey: "cancel", queueEntryId: "queued" },
        ]) {
          handler.mockClear();
          const args = { action };
          expect((await invoke("resource_checkout_action", args)).isError).not.toBe(true);
          expect(handler).toHaveBeenCalledExactlyOnceWith("resource_checkout_action", args, context);
        }
      }
    }

    enabled = true;
    expect(await searchCheckoutTools()).toEqual(allTools);
    handler.mockClear();
    expect((await discover()).isError).not.toBe(true);
    expect(handler).toHaveBeenCalledExactlyOnceWith("resource_checkout_discover", {}, context);

    const turnFinished = Promise.withResolvers<string>();
    const unsubscribe = registry.onEvent((event) => {
      const { notification } = event;
      if (event.backend === backend
        && (notification.method === "turn/completed" || notification.method === "turn/failed" || notification.method === "turn/cancelled")
        && notification.params.threadId === threadId && notification.params.turnId === turnId) {
        turnFinished.resolve(notification.method);
      }
    });
    onTestFinished(unsubscribe);
    finishPrompt.resolve();
    expect(await turnFinished.promise).toBe("turn/completed");
    handler.mockClear();
    expect(await discover()).toMatchObject({ isError: true });
    expect(handler).not.toHaveBeenCalled();
  });
});
