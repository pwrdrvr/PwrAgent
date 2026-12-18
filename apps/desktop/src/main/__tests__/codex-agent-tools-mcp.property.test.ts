import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import {
  PWRAGENT_AGENT_TOOLS_HTTP_MCP_SERVER_NAME,
  PWRAGENT_AGENT_TOOLS_MCP_SERVER_NAME,
} from "../app-server/codex-thread-config";
import { MCP_CONNECTION_CODEX_TOOL_TIMEOUT_SECONDS } from "../mcp-connections/mcp-connection-timeouts";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { createAgentOverlay, createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";

const thread = { backend: "codex", threadId: "thread-1" } as const;
const input = [{ type: "text" as const, text: "Hello" }];
const commonConfig = {
  enabled: true, required: true, tool_timeout_sec: MCP_CONNECTION_CODEX_TOOL_TIMEOUT_SECONDS,
};

function transportFixture(options: {
  mcp?: boolean;
  nativeIpc?: boolean;
  relayUnavailable?: boolean;
  savedOverlay?: ThreadOverlayState;
  overlayStore?: ReturnType<typeof createOverlayStoreMock>;
  listedCheckoutTools?: readonly string[];
}) {
  let enabled = options.mcp ?? false;
  const codexClient = new MockBackendClient({
    initializeResult: { methods: ["thread/start", "thread/list", "thread/fork", "turn/start"] },
    serverCapabilities: { codeModeOutputReducer: { protocolVersion: 1, dynamicToolsResumeField: "dynamicTools" } },
  });
  const overlayStore = options.overlayStore ?? createOverlayStoreMock({
    overlays: options.savedOverlay ? { ["codex:thread-1"]: options.savedOverlay } : {},
  });
  const bindHttp = vi.fn();
  const bindStdio = vi.fn();
  const readListedCheckoutTools = () => options.listedCheckoutTools;
  const http = {
    url: "http://127.0.0.1:8765/mcp",
    http_headers: { Authorization: "Bearer owner-grant" },
  };
  const stdio = (grant: string) => ({
    command: "/bin/relay",
    args: ["--codex-stdio", "/tmp/owner.sock"] as [string, string],
    env: { PWRAGENT_CODEX_MCP_GRANT: grant },
  });
  const registerClient = vi.fn(async () => ({
    server: {
      name: "pwragent_apps", type: "http" as const, url: http.url,
      headers: [{ name: "Authorization", value: http.http_headers.Authorization }],
    },
    bindThread: bindHttp, readListedCheckoutTools,
  }));
  const registerCodexClient = vi.fn(async (context: { threadId?: string }) => {
    if (options.relayUnavailable) throw new Error("Native relay unavailable");
    return { server: stdio(context.threadId ? "bound" : "new"), bindThread: bindStdio, readListedCheckoutTools };
  });
  const registry = createDesktopBackendRegistry({
    codexClient,
    overlayStore,
    agentToolMcpServer: { registerCodexClient, registerClient, close: vi.fn(async () => {}) },
    resolveCodexAgentToolsMcp: () => enabled,
    codexAgentToolsNativeIpc: options.nativeIpc,
    createScratchProjectDirectory: async () => "/tmp/pwragent-codex-mcp",
  });
  return {
    registry, codexClient, overlayStore, registerClient, registerCodexClient, bindHttp, bindStdio,
    setMcp: (value: boolean) => { enabled = value; },
    httpServers: { [PWRAGENT_AGENT_TOOLS_HTTP_MCP_SERVER_NAME]: { ...commonConfig, ...http } },
    stdioServers: (grant: string) => ({ [PWRAGENT_AGENT_TOOLS_MCP_SERVER_NAME]: { ...commonConfig, ...stdio(grant) } }),
  };
}

it("resumes and forks a pre-upgrade HTTP thread when the native relay is unavailable", async () => {
  const fixture = transportFixture({
    savedOverlay: { ...thread, extraLinkedDirectories: [], codexAgentToolsMcp: true },
    nativeIpc: true,
    relayUnavailable: true,
  });
  const { registry, codexClient, overlayStore, registerClient, registerCodexClient } = fixture;
  try {
    await registry.startTurn({ ...thread, input });
    expect(codexClient.lastStartTurnParams?.config?.mcp_servers).toEqual(fixture.httpServers);
    expect(codexClient.lastStartTurnParams?.dynamicTools).toBeUndefined();
    const fork = await registry.forkThread({ backend: thread.backend, sourceThreadId: thread.threadId, workMode: "local" });
    expect(codexClient.lastForkThreadParams?.config?.mcp_servers).toEqual(fixture.httpServers);
    const forkOverlay = await overlayStore.getThreadOverlayState({ backend: thread.backend, threadId: fork.threadId });
    expect(forkOverlay?.codexAgentToolsMcp).toBe(true);
    expect(forkOverlay?.codexAgentToolsMcpTransport).toBeUndefined();
    expect(fixture.bindHttp).toHaveBeenCalledWith(fork.threadId);
    expect(registerClient).toHaveBeenCalledWith(expect.objectContaining(thread));
    expect(registerCodexClient).not.toHaveBeenCalled();
  } finally {
    await registry.close();
  }
});

it.each([
  { mcp: false, nativeIpc: false, transport: "dynamic" },
  { mcp: false, nativeIpc: true, transport: "dynamic" },
  { mcp: true, nativeIpc: false, transport: "http" },
  { mcp: true, nativeIpc: true, transport: "stdio" },
])("keeps a new $transport thread's transport after the MCP default changes", async ({ mcp, nativeIpc, transport }) => {
  const fixture = transportFixture({ mcp, nativeIpc, relayUnavailable: transport !== "stdio" });
  const { registry, codexClient, overlayStore } = fixture;
  try {
    expect((await registry.startThread({ backend: "codex" })).threadId).toBe(thread.threadId);
    const servers = (grant: string) => transport === "stdio" ? fixture.stdioServers(grant)
      : transport === "http" ? fixture.httpServers
      : undefined;
    const overlay = await overlayStore.getThreadOverlayState(thread);
    expect(overlay?.codexAgentToolsMcp === true).toBe(mcp);
    expect(overlay?.codexAgentToolsMcpTransport).toBe(transport === "stdio" ? "stdio" : undefined);
    expect(codexClient.lastStartThreadParams?.config?.mcp_servers).toEqual(servers("new"));
    expect(Boolean(codexClient.lastStartThreadParams?.dynamicTools)).toBe(!mcp);
    expect(fixture.bindHttp.mock.calls).toEqual(transport === "http" ? [[thread.threadId]] : []);
    expect(fixture.bindStdio.mock.calls).toEqual(transport === "stdio" ? [[thread.threadId]] : []);

    fixture.setMcp(!mcp);
    await registry.startTurn({ ...thread, input });
    expect(codexClient.lastStartTurnParams?.config?.mcp_servers).toEqual(servers("bound"));
    expect(Boolean(codexClient.lastStartTurnParams?.dynamicTools)).toBe(!mcp);
  } finally {
    await registry.close();
  }
});

it("retains native IPC after restart and permits HTTP on an explicit owner rollback", async () => {
  const initial = transportFixture({ mcp: true, nativeIpc: true });
  try {
    await initial.registry.startThread({ backend: "codex" });
  } finally {
    await initial.registry.close();
  }

  for (const nativeIpc of [true, false, true]) {
    const fixture = transportFixture({ nativeIpc, overlayStore: initial.overlayStore, relayUnavailable: !nativeIpc });
    try {
      await fixture.registry.startTurn({ ...thread, input });
      expect(fixture.codexClient.lastStartTurnParams?.config?.mcp_servers)
        .toEqual(nativeIpc ? fixture.stdioServers("bound") : fixture.httpServers);
      expect(fixture.codexClient.lastStartTurnParams?.dynamicTools).toBeUndefined();
      expect((await fixture.overlayStore.getThreadOverlayState(thread))?.codexAgentToolsMcpTransport).toBe("stdio");
    } finally {
      await fixture.registry.close();
    }
  }
});

it("applies the Settings native IPC switch at owner restart and rolls back with new-thread MCP off", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-native-ipc-"));
  const configPath = path.join(root, "config.toml");
  fs.writeFileSync(configPath, "[experimental]\ncodex_agent_tools_mcp = true\n");
  // Each settings service and registry pair stands for one owner lifetime.
  const boot = async (patch?: { codexAgentToolsMcp?: boolean; codexAgentToolsNativeIpc?: boolean }) => {
    const settings = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    if (patch) await settings.writeConfigPatchTargeted({ experimental: patch });
    return settings;
  };
  const overlayStore = createOverlayStoreMock({ overlays: {} });
  try {
    // A save in a running owner does not change the transport of its next thread.
    const first = await boot();
    const firstNativeIpc = first.pinCodexAgentToolsNativeIpc();
    await first.writeConfigPatchTargeted({ experimental: { codexAgentToolsNativeIpc: true } });
    const running = transportFixture({ mcp: true, nativeIpc: first.pinCodexAgentToolsNativeIpc(), overlayStore });
    try {
      expect(firstNativeIpc).toBe(false);
      await running.registry.startThread({ backend: "codex" });
      expect(running.codexClient.lastStartThreadParams?.config?.mcp_servers).toEqual(running.httpServers);
      expect((await overlayStore.getThreadOverlayState(thread))?.codexAgentToolsMcpTransport).toBeUndefined();
    } finally {
      await running.registry.close();
    }

    const restarted = await boot();
    const native = transportFixture({ mcp: true, nativeIpc: restarted.pinCodexAgentToolsNativeIpc(), overlayStore: createOverlayStoreMock({ overlays: {} }) });
    let nativeOverlay: ThreadOverlayState | undefined;
    try {
      await native.registry.startThread({ backend: "codex" });
      expect(native.codexClient.lastStartThreadParams?.config?.mcp_servers).toEqual(native.stdioServers("new"));
      nativeOverlay = await native.overlayStore.getThreadOverlayState(thread);
      expect(nativeOverlay?.codexAgentToolsMcpTransport).toBe("stdio");
    } finally {
      await native.registry.close();
    }

    // Both switches must be on: native IPC alone gives new threads dynamic tools.
    const mcpOff = await boot({ codexAgentToolsMcp: false });
    const dynamic = transportFixture({ mcp: mcpOff.resolveCodexAgentToolsMcp(), nativeIpc: mcpOff.pinCodexAgentToolsNativeIpc() });
    try {
      await dynamic.registry.startThread({ backend: "codex" });
      expect(dynamic.codexClient.lastStartThreadParams?.config?.mcp_servers).toBeUndefined();
      expect(dynamic.codexClient.lastStartThreadParams?.dynamicTools).toBeDefined();
    } finally {
      await dynamic.registry.close();
    }

    // Rollback stays available with new-thread MCP off: the native thread resumes over HTTP.
    const rolledBack = await boot({ codexAgentToolsNativeIpc: false });
    expect(rolledBack.resolveCodexAgentToolsMcp()).toBe(false);
    const fixture = transportFixture({
      mcp: rolledBack.resolveCodexAgentToolsMcp(),
      nativeIpc: rolledBack.pinCodexAgentToolsNativeIpc(),
      relayUnavailable: true,
      savedOverlay: nativeOverlay,
    });
    try {
      await fixture.registry.startTurn({ ...thread, input });
      expect(fixture.codexClient.lastStartTurnParams?.config?.mcp_servers).toEqual(fixture.httpServers);
      expect(fixture.registerCodexClient).not.toHaveBeenCalled();
    } finally {
      await fixture.registry.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("fails before submitting a native start or resumed turn when its relay is unavailable", async () => {
  const fixture = transportFixture({
    mcp: true, nativeIpc: true, relayUnavailable: true,
    savedOverlay: { ...thread, extraLinkedDirectories: [], codexAgentToolsMcp: true, codexAgentToolsMcpTransport: "stdio" },
  });
  try {
    await expect(fixture.registry.startThread({ backend: "codex" })).rejects.toThrow("Native relay unavailable");
    await expect(fixture.registry.startTurn({ ...thread, input })).rejects.toThrow("Native relay unavailable");
    expect(fixture.codexClient.lastStartThreadParams).toBeUndefined();
    expect(fixture.codexClient.lastStartTurnParams).toBeUndefined();
    expect(fixture.registerClient).not.toHaveBeenCalled();
  } finally {
    await fixture.registry.close();
  }
});

it.each([undefined, "stdio"] as const)("uses the saved transport during a checkout catalog refresh (%s)", async (savedTransport) => {
  const fixture = transportFixture({
    nativeIpc: true,
    relayUnavailable: savedTransport === undefined,
    savedOverlay: { ...thread, extraLinkedDirectories: [], codexAgentToolsMcp: true,
      ...(savedTransport ? { codexAgentToolsMcpTransport: savedTransport } : {}) },
    listedCheckoutTools: [],
  });
  try {
    fixture.registry.setResourceCheckoutHandler(async () => [], undefined, () => true);
    await fixture.registry.startTurn({ ...thread, input });
    expect(fixture.codexClient.lastStartTurnParams).toMatchObject({ reloadThreadForMcpConfig: "if_supported" });
    expect(fixture.codexClient.lastStartTurnParams?.config?.mcp_servers)
      .toEqual(savedTransport === "stdio" ? fixture.stdioServers("bound") : fixture.httpServers);
  } finally {
    await fixture.registry.close();
  }
});

it.each([
  { runtime: "stock", legacy: true, messaging: true, bridge: true },
  { runtime: "managed", legacy: true, messaging: true, bridge: false },
  { runtime: "stock", legacy: false, messaging: true, bridge: false },
  { runtime: "stock", legacy: true, messaging: false, bridge: false },
])("bridges only an older messaging Agent catalog on $runtime (legacy=$legacy, messaging=$messaging)", async (row) => {
  const identity = { backend: "codex" as const, threadId: "manager" };
  const codexClient = new MockBackendClient({ serverCapabilities: row.runtime === "managed"
    ? { codeModeOutputReducer: { protocolVersion: 1, dynamicToolsResumeField: "dynamicTools" } } : {} });
  const overlayStore = createOverlayStoreMock({ overlays: { "codex:manager": {
    ...createAgentOverlay(identity.threadId),
    codexCapabilityToolNames: row.legacy ? ["handoff_task"] : ["tool_search", "handoff_task"],
  } } });
  const registerClient = vi.fn(async () => ({
    server: { name: "pwragent", type: "http" as const, url: "http://127.0.0.1:9002/mcp", headers: [] },
    bindThread: vi.fn(),
  }));
  const registerCodexClient = vi.fn(async () => { throw new Error("Native IPC is unavailable"); });
  const registry = createDesktopBackendRegistry({ codexClient, overlayStore, codexAgentToolsNativeIpc: true,
    agentToolMcpServer: { registerClient, registerCodexClient, close: vi.fn(async () => {}) } });
  registry.setPwrAgentFederationHandler(async () => ({ ok: true, data: { federationEnabled: true, instances: [], totalCount: 0 } }));
  try {
    await registry.startTurn({ ...identity, input: [{ type: "text", text: "Delegate to another machine." }],
      ...(row.messaging ? { messageOrigin: { kind: "messaging" as const,
        causalMessagingSource: { ownerId: "profile", requestId: "request" } } } : {}),
    });
    expect(registerCodexClient).not.toHaveBeenCalled();
    if (row.bridge) {
      expect(registerClient).toHaveBeenCalledWith(expect.objectContaining({ ...identity, federationPlacementOnly: true }));
      expect(codexClient.lastStartTurnParams).toMatchObject({ reloadThreadForMcpConfig: true,
        additionalContext: { pwragent_capabilities: { value: expect.stringContaining("create_instance_thread") } } });
      expect(codexClient.lastStartTurnParams?.dynamicTools).toBeUndefined();
    } else {
      expect(registerClient).not.toHaveBeenCalled();
    }
  } finally { await registry.close(); }
});
