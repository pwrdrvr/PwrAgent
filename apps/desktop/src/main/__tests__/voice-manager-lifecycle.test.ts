import { describe, expect, it, vi } from "vitest";
import { buildPwrAgentFederationToolDefinitions } from "../agent-tools/pwragent-federation-agent-tools";
import { VOICE_MANAGER_EAGER_TOOLS } from "../agent-tools/pwragent-tool-search";
import { VOICE_MANAGER_AGENT_INSTRUCTIONS, VOICE_MANAGER_AGENT_NAME } from "../native-voice/voice-manager-thread";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";

function pwragentDynamicTools(specs: unknown) {
  if (!Array.isArray(specs)) return [];
  return specs.flatMap((spec) =>
    spec && typeof spec === "object" && (spec as { type?: string }).type === "namespace"
      ? ((spec as { tools?: Array<{ name: string; deferLoading?: boolean }> }).tools ?? [])
      : [],
  );
}

describe("Voice manager tool catalog refresh, rotation, and tool contracts", () => {
  it("loads VOICE_MANAGER_EAGER_TOOLS (including Factory tools) eagerly on a fresh Voice manager thread", async () => {
    const codexClient = new MockBackendClient({
      initializeResult: { userAgent: "codex/0.160.0" },
      serverCapabilities: {},
    });
    const overlayStore = createOverlayStoreMock();
    const registry = createDesktopBackendRegistry({ codexClient, overlayStore });
    registry.setPwrAgentFactoryHandler(async () => ({ ok: true, data: {} }) as never);
    try {
      await registry.startThread({
        backend: "codex",
        cwd: "/example/voice-manager",
        tokenMiserEnabled: false,
        agent: {
          name: VOICE_MANAGER_AGENT_NAME,
          instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS,
          instructionsDelivery: "workspace-file",
        },
      });
      const tools = pwragentDynamicTools(codexClient.lastStartThreadParams?.dynamicTools);
      const eager = new Set(tools.filter((t) => !t.deferLoading).map((t) => t.name));
      expect(eager.has("read_factory_state")).toBe(true);
      expect(eager.has("read_factory_pr_evidence")).toBe(true);
      expect(eager.has("focus_factory_item")).toBe(true);
      for (const name of VOICE_MANAGER_EAGER_TOOLS) {
        expect(eager.has(name)).toBe(true);
      }
    } finally {
      await registry.close();
    }
  });

  it("requests rotation on a stock Codex runtime when a remembered Voice manager thread lacks Factory tools", async () => {
    const threadId = "01a1a1f4-9707-72e1-87f5-7970f2fcce74";
    const codexClient = new MockBackendClient({
      initializeResult: { userAgent: "codex/0.160.0" },
      serverCapabilities: {},
    });
    const overlayStore = createOverlayStoreMock({
      overlays: {
        [`codex:${threadId}`]: {
          backend: "codex",
          threadId,
          executionMode: "default",
          extraLinkedDirectories: [],
          // Predates Factory tools: read_factory_pr_evidence was never registered on creation.
          codexCapabilityToolNames: ["tool_search", "read_operator_focus", "search_threads"],
          agent: {
            name: VOICE_MANAGER_AGENT_NAME,
            instructions: "Old instructions without Factory rules",
            instructionsDelivery: "workspace-file",
            instructionLineCount: 1,
            instructionsTooLong: false,
            updatedAt: 1,
          },
        },
      },
    });
    const registry = createDesktopBackendRegistry({ codexClient, overlayStore });
    registry.setPwrAgentFactoryHandler(async () => ({ ok: true, data: {} }) as never);
    try {
      const result = await registry.prepareVoiceManagerThread({
        threadId,
        instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS,
        requiredTools: [...VOICE_MANAGER_EAGER_TOOLS],
      });
      expect(result).toEqual({ status: "needs_rotation" });
      expect(codexClient.refreshThreadTools).not.toHaveBeenCalled();
    } finally {
      await registry.close();
    }
  });

  it("refreshes dynamic tools and injects updated instructions on a managed Codex runtime for a reused Voice manager thread", async () => {
    const threadId = "01a1a1f4-9707-72e1-87f5-7970f2fcce74";
    const injectSpy = vi.fn(async (_params: unknown) => {});
    const codexClient = Object.assign(new MockBackendClient({
      initializeResult: { userAgent: "pwragent-desktop/0.164.0-pwragent.1" },
      serverCapabilities: {
        codeModeOutputReducer: { protocolVersion: 1, dynamicToolsResumeField: "dynamicTools" },
      },
    }), {
      injectThreadItems: injectSpy,
    });
    const overlayStore = createOverlayStoreMock({
      overlays: {
        [`codex:${threadId}`]: {
          backend: "codex",
          threadId,
          executionMode: "default",
          extraLinkedDirectories: [],
          codexCapabilityToolNames: ["tool_search", "read_operator_focus"],
          agent: {
            name: VOICE_MANAGER_AGENT_NAME,
            instructions: "Stale instructions",
            instructionsDelivery: "workspace-file",
            instructionLineCount: 1,
            instructionsTooLong: false,
            updatedAt: 1,
          },
        },
      },
    });
    const registry = createDesktopBackendRegistry({ codexClient, overlayStore });
    registry.setPwrAgentFactoryHandler(async () => ({ ok: true, data: {} }) as never);
    try {
      const result = await registry.prepareVoiceManagerThread({
        threadId,
        instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS,
        requiredTools: [...VOICE_MANAGER_EAGER_TOOLS],
      });
      expect(result).toEqual({ status: "ready" });
      expect(codexClient.refreshThreadTools).toHaveBeenCalledOnce();
      const refreshedTools = pwragentDynamicTools(codexClient.refreshThreadTools.mock.calls[0][0].dynamicTools);
      const eagerNames = new Set(refreshedTools.filter((t) => !t.deferLoading).map((t) => t.name));
      expect(eagerNames.has("read_factory_pr_evidence")).toBe(true);
      expect(eagerNames.has("read_factory_state")).toBe(true);
      expect(eagerNames.has("focus_factory_item")).toBe(true);

      expect(injectSpy).toHaveBeenCalledOnce();
      const injected = JSON.stringify(injectSpy.mock.calls[0][0]);
      expect(injected).toContain("settle (settled=true) the superseded thread");

      const updatedOverlay = await overlayStore.getThreadOverlayState({ backend: "codex", threadId });
      expect(updatedOverlay?.codexCapabilityToolNames).toContain("read_factory_pr_evidence");
    } finally {
      await registry.close();
    }
  });

  it("does not double-deliver developerInstructions on a workspace-file manager thread, and clears legacy overrides with empty developerInstructions", async () => {
    const threadId = "01a1a1f4-9707-72e1-87f5-7970f2fcce74";
    const replaceSpy = vi.fn(async (_params: unknown) => {});
    const injectSpy = vi.fn(async (_params: unknown) => {});
    const codexClient = Object.assign(new MockBackendClient({
      initializeResult: { userAgent: "pwragent-desktop/0.164.0-pwragent.1" },
      serverCapabilities: {
        codeModeOutputReducer: { protocolVersion: 1, dynamicToolsResumeField: "dynamicTools" },
      },
    }), {
      replaceThreadDeveloperInstructions: replaceSpy,
      injectThreadItems: injectSpy,
    });
    const overlayStore = createOverlayStoreMock({
      overlays: {
        [`codex:${threadId}`]: {
          backend: "codex",
          threadId,
          executionMode: "default",
          extraLinkedDirectories: [],
          codexCapabilityToolNames: ["tool_search", "read_operator_focus"],
          agent: {
            name: VOICE_MANAGER_AGENT_NAME,
            instructions: "Stale instructions",
            instructionsDelivery: "workspace-file",
            instructionLineCount: 1,
            instructionsTooLong: false,
            updatedAt: 1,
          },
        },
        "codex:legacy-manager": {
          backend: "codex",
          threadId: "legacy-manager",
          executionMode: "default",
          extraLinkedDirectories: [],
          codexCapabilityToolNames: ["tool_search", "read_operator_focus"],
          agent: {
            name: VOICE_MANAGER_AGENT_NAME,
            instructions: "Legacy provider instructions",
            instructionLineCount: 1,
            instructionsTooLong: false,
            updatedAt: 1,
          },
        },
      },
    });
    const registry = createDesktopBackendRegistry({ codexClient, overlayStore });
    registry.setPwrAgentFactoryHandler(async () => ({ ok: true, data: {} }) as never);
    try {
      // Workspace-file delivered thread must refresh tools + inject update message
      // without setting developerInstructions (which would double-deliver AGENTS.md).
      const wsResult = await registry.prepareVoiceManagerThread({
        threadId,
        instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS,
        requiredTools: [...VOICE_MANAGER_EAGER_TOOLS],
      });
      expect(wsResult).toEqual({ status: "ready" });
      expect(replaceSpy).not.toHaveBeenCalled();
      expect(codexClient.refreshThreadTools).toHaveBeenCalledOnce();
      expect(injectSpy).toHaveBeenCalledOnce();

      // Legacy non-workspace-file thread clears developerInstructions ("") while
      // refreshing tools and injecting the update message.
      const legacyResult = await registry.prepareVoiceManagerThread({
        threadId: "legacy-manager",
        instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS,
        requiredTools: [...VOICE_MANAGER_EAGER_TOOLS],
      });
      expect(legacyResult).toEqual({ status: "ready" });
      expect(replaceSpy).toHaveBeenCalledOnce();
      const params = replaceSpy.mock.calls[0]![0] as {
        developerInstructions?: string;
        updateMessage?: string;
        dynamicTools?: unknown;
      };
      expect(params.developerInstructions).toBe("");
      expect(params.updateMessage).toContain("settle (settled=true) the superseded thread");
      const eagerNames = new Set(
        pwragentDynamicTools(params.dynamicTools).filter((t) => !t.deferLoading).map((t) => t.name),
      );
      expect(eagerNames.has("read_factory_pr_evidence")).toBe(true);
      const updatedOverlay = await overlayStore.getThreadOverlayState({ backend: "codex", threadId: "legacy-manager" });
      expect(updatedOverlay?.codexCapabilityToolNames).toContain("read_factory_pr_evidence");
    } finally {
      await registry.close();
    }
  });

  it("keeps HTTP MCP when clearing a legacy Voice manager's developer instructions", async () => {
    const threadId = "legacy-mcp-manager";
    const replace = vi.fn(async (_params: unknown) => {});
    const codexClient = Object.assign(new MockBackendClient({}), { replaceThreadDeveloperInstructions: replace });
    const overlayStore = createOverlayStoreMock({
      overlays: {
        [`codex:${threadId}`]: {
          backend: "codex", threadId, extraLinkedDirectories: [], codexAgentToolsMcp: true,
          agent: {
            name: VOICE_MANAGER_AGENT_NAME, instructions: "Legacy provider instructions",
            instructionLineCount: 1, instructionsTooLong: false, updatedAt: 1,
          },
        },
      },
    });
    const url = "http://127.0.0.1:8765/mcp";
    const registerClient = vi.fn(async () => ({
      server: { name: "pwragent_apps", type: "http" as const, url, headers: [{ name: "Authorization", value: "Bearer fixture" }] },
      bindThread: vi.fn(),
    }));
    const registry = createDesktopBackendRegistry({
      codexClient, overlayStore, codexAgentToolsNativeIpc: true,
      agentToolMcpServer: { registerClient, close: async () => {} },
    });
    try {
      const result = await registry.prepareVoiceManagerThread({ threadId, instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS, requiredTools: [] });
      expect(result).toEqual({ status: "ready" });
      expect(registerClient).toHaveBeenCalledWith(expect.objectContaining({ backend: "codex", threadId }));
      const params = replace.mock.calls[0]?.[0] as {
        developerInstructions?: string; config?: { mcp_servers?: Record<string, unknown> };
      } | undefined;
      expect(params?.developerInstructions).toBe("");
      expect(Object.values(params?.config?.mcp_servers ?? {})).toEqual([
        expect.objectContaining({ required: true, url, http_headers: { Authorization: "Bearer fixture" } }),
      ]);
    } finally {
      await registry.close();
    }
  });

  it("rotates when refreshThreadTools fails or is unavailable on a stale tool catalog, and skips when a turn is active", async () => {
    const threadId = "01a1a1f4-9707-72e1-87f5-7970f2fcce74";
    const codexClient = new MockBackendClient({
      initializeResult: { userAgent: "pwragent-desktop/0.164.0-pwragent.1" },
      serverCapabilities: {
        codeModeOutputReducer: { protocolVersion: 1, dynamicToolsResumeField: "dynamicTools" },
      },
    });
    const overlayStore = createOverlayStoreMock({
      overlays: {
        [`codex:${threadId}`]: {
          backend: "codex",
          threadId,
          executionMode: "default",
          extraLinkedDirectories: [],
          codexCapabilityToolNames: ["tool_search"],
          agent: {
            name: VOICE_MANAGER_AGENT_NAME,
            instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS,
            instructionsDelivery: "workspace-file",
            instructionLineCount: 1,
            instructionsTooLong: false,
            updatedAt: 1,
          },
        },
      },
    });
    const registry = createDesktopBackendRegistry({ codexClient, overlayStore });
    registry.setPwrAgentFactoryHandler(async () => ({ ok: true, data: {} }) as never);
    try {
      // refreshThreadTools throwing a transport/capability error triggers rotation.
      codexClient.refreshThreadTools.mockRejectedValueOnce(new Error("refresh unsupported"));
      await expect(registry.prepareVoiceManagerThread({
        threadId,
        instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS,
        requiredTools: [...VOICE_MANAGER_EAGER_TOOLS],
      })).resolves.toEqual({ status: "needs_rotation" });

      // Active-turn race error never triggers rotation.
      codexClient.refreshThreadTools.mockRejectedValueOnce(
        new Error("Wait for the current turn to finish or stop it, then change Agent thread status."),
      );
      await expect(registry.prepareVoiceManagerThread({
        threadId,
        instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS,
        requiredTools: [...VOICE_MANAGER_EAGER_TOOLS],
      })).resolves.toEqual({ status: "skipped_busy" });

      // An already-active turn skips without touching Codex or rotating.
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId, turnId: "turn-busy", turn: { id: "turn-busy" } },
        },
      });
      await expect(registry.prepareVoiceManagerThread({
        threadId,
        instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS,
        requiredTools: [...VOICE_MANAGER_EAGER_TOOLS],
      })).resolves.toEqual({ status: "skipped_busy" });
    } finally {
      await registry.close();
    }
  });

  it("documents no shell detour for create_instance_thread and PR branch ref vs raw commit SHA", () => {
    const createTool = buildPwrAgentFederationToolDefinitions(undefined)
      .find((tool) => tool.name === "create_instance_thread")!;
    expect(createTool.description).not.toContain("Read ~/.pwragent/AGENTS.md for startup preferences when it exists.");
    expect(createTool.description.toLowerCase()).toContain("never run shell commands");
    const branchDesc = ((createTool.inputSchema.properties as Record<string, { description?: string }>).branchName?.description) ?? "";
    expect(branchDesc).toContain("head branch");
    expect(branchDesc).toContain("raw commit SHA");
  });

  it("supports settled=true and settled=false in mutate_thread through agentThreadActions", async () => {
    const setThreadSettled = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thr-old",
      settled: true,
    }));
    const codexClient = new MockBackendClient({
      threads: [{
        id: "thr-old",
        title: "Old thread",
        titleSource: "explicit",
        source: "codex",
        linkedDirectories: [],
      }],
    });
    const overlayStore = createOverlayStoreMock();
    const registry = createDesktopBackendRegistry({ codexClient, overlayStore });
    registry.setAgentThreadActions({
      archiveThread: vi.fn(async () => ({ archived: true }) as never),
      setThreadPin: vi.fn(async () => ({ pinned: false }) as never),
      markThreadSeen: vi.fn(async () => ({}) as never),
      setThreadSettled,
    });
    const started = await registry.startThread({
      backend: "codex",
      cwd: "/example/voice-manager",
      tokenMiserEnabled: false,
      agent: {
        name: VOICE_MANAGER_AGENT_NAME,
        instructions: VOICE_MANAGER_AGENT_INSTRUCTIONS,
        instructionsDelivery: "workspace-file",
      },
    });
    const callerThreadId = started.threadId;
    await registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "turn/started",
        params: {
          threadId: callerThreadId,
          turnId: "turn-1",
          turn: { id: "turn-1" },
        },
      },
    });
    const callMutate = async (callId: string, args: Record<string, unknown>) => {
      const response = (await codexClient.emitRequest({
        method: "item/tool/call",
        params: {
          threadId: callerThreadId,
          turnId: "turn-1",
          callId,
          requestId: callId,
          namespace: "pwragent",
          tool: "mutate_thread",
          arguments: args,
        },
      } as never)) as {
        success: boolean;
        contentItems: Array<{ text: string }>;
      };
      return {
        success: response.success,
        payload: JSON.parse(response.contentItems[0]!.text),
      };
    };
    try {
      const response = await callMutate("call-settle-1", {
        backend: "codex",
        threadId: "thr-old",
        settled: true,
      });
      expect(response.success).toBe(true);
      expect(response.payload).toMatchObject({
        mutation: {
          backend: "codex",
          threadId: "thr-old",
          changes: [{ field: "settled", status: "applied", to: true }],
        },
      });
      expect(setThreadSettled).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thr-old",
        settled: true,
      });

      // Refusal from setLocalThreadSettled (e.g. subthread-working) must surface as an error
      // AND must not apply combined fields like locked=true partially.
      setThreadSettled.mockResolvedValueOnce({ settled: false, refusal: "subthread-working" } as never);
      const refused = await callMutate("call-settle-2", {
        backend: "codex",
        threadId: "thr-old",
        locked: true,
        settled: true,
      });
      expect(refused.success).toBe(false);
      expect(refused.payload).toMatchObject({
        code: "invalid_arguments",
        message: expect.stringContaining("subthread-working"),
      });
      const overlayAfterRefusal = await overlayStore.getThreadOverlayState({ backend: "codex", threadId: "thr-old" });
      expect(overlayAfterRefusal?.lock).toBeUndefined();

      // Pre-flight validation must also reject dryRun=true when the target thread is actively running.
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "thr-old", turnId: "turn-target", turn: { id: "turn-target" } },
        },
      });
      const dryRunRefused = await callMutate("call-settle-3", {
        backend: "codex",
        threadId: "thr-old",
        locked: true,
        settled: true,
        dryRun: true,
      });
      expect(dryRunRefused.success).toBe(false);
      expect(dryRunRefused.payload).toMatchObject({
        code: "invalid_arguments",
        message: expect.stringContaining("running"),
      });
      expect(setThreadSettled).toHaveBeenCalledTimes(2);
    } finally {
      await registry.close();
    }
  });
});
