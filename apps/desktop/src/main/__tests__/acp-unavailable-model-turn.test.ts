import {
  createAcpAgentStoreMock,
  createAcpSessionStoreMock,
  createKimiAgentRecord,
  createOverlayStoreMock,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";
import { describe, expect, it, vi } from "vitest";
import type { AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";

const POST_RETIREMENT_MODELS = [
  { id: "gemini-4-neon", label: "Gemini 4 Neon", current: true, supportsReasoning: true, defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-4-carbon", label: "Gemini 4 Carbon", supportsReasoning: true, defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high"] },
  { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", supportsReasoning: true, defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high", "xhigh"] },
];

const POST_RETIREMENT_CONFIG_OPTIONS = [
  {
    id: "model",
    category: "model",
    name: "Model",
    currentValue: "gemini-4-neon",
    values: [
      { value: "gemini-4-neon", label: "Gemini 4 Neon" },
      { value: "gemini-4-carbon", label: "Gemini 4 Carbon" },
      { value: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
    ],
  },
];

function createAntigravityRecord(models: typeof POST_RETIREMENT_MODELS) {
  const base = createKimiAgentRecord("acp:antigravity");
  return {
    ...base,
    registryId: "antigravity",
    name: "Antigravity",
    version: "1.5.19",
    runtimeCapabilities: {
      ...base.runtimeCapabilities,
      schemaVersion: 1 as const,
      status: "discovered" as const,
      configOptions: [
        {
          id: "model",
          category: "model",
          label: "Model",
          type: "select" as const,
          currentValue: models[0]?.id,
          values: models.map((model) => ({ value: model.id, label: model.label })),
        },
      ],
      models: {
        currentModelId: models[0]?.id,
        availableModels: models,
      },
    },
  };
}

describe("ACP unavailable-model turn and session recovery", () => {
  it("refuses to silently substitute a retired Antigravity model on an existing thread", async () => {
    const transport = new FakeAcpAgentTransport();
    const requestSpy = vi.spyOn(transport, "request");
    const overlayStore = createOverlayStoreMock();
    const sessionStore = createAcpSessionStoreMock([
      {
        backendId: "acp:antigravity",
        sessionId: "agy-thread-retired",
        cwd: "/repo",
        executionMode: "default",
        status: "idle",
        title: "Old Flash thread",
        createdAt: 1_000,
        updatedAt: 1_000,
        acpRuntime: { currentModelId: "gemini-3.8-flash", updatedAt: 1_000 },
      },
    ]);
    await overlayStore.setThreadModelSettings({
      backend: "acp:antigravity",
      threadId: "agy-thread-retired",
      model: "gemini-3.8-flash",
      reasoningEffort: "high",
    });

    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore,
      acpAgentStore: createAcpAgentStoreMock([createAntigravityRecord(POST_RETIREMENT_MODELS)]),
      acpSessionStore: sessionStore,
      threadTitleGenerationService: null,
      createAcpTransport: () => transport,
    });
    try {
      const input: AppServerTurnInputItem[] = [{ type: "text", text: "Continue work" }];
      await expect(registry.startTurn({
        backend: "acp:antigravity",
        threadId: "agy-thread-retired",
        input,
      })).rejects.toThrow(
        'model="gemini-3.8-flash" is not available for backend="acp:antigravity"',
      );
      expect(requestSpy).not.toHaveBeenCalledWith("session/prompt", expect.anything(), expect.anything());
    } finally {
      await registry.close();
    }
  });

  it("cleans up the orphan session and reports unavailable model when a stale catalog lets a retired model reach startThread", async () => {
    const transport = new FakeAcpAgentTransport();
    const baseRequest = transport.request.bind(transport);
    const requestSpy = vi.spyOn(transport, "request").mockImplementation(async (method, params, timeout) => {
      if (method === "initialize") {
        return {
          protocolVersion: 1,
          agentCapabilities: {
            sessionCapabilities: { close: {} },
          },
        };
      }
      if (method === "session/new") {
        return {
          sessionId: "agy-orphan-1",
          configOptions: POST_RETIREMENT_CONFIG_OPTIONS,
        };
      }
      if (method === "session/set_config_option" && params?.configId === "model" && params?.value === "gemini-3.8-flash") {
        throw new Error("json-rpc error (-32602): Unknown model: gemini-3.8-flash");
      }
      return await baseRequest(method, params, timeout);
    });

    const staleModels = [
      ...POST_RETIREMENT_MODELS,
      { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", supportsReasoning: true, defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high"] },
    ];
    const records: Parameters<typeof createAcpSessionStoreMock>[0] = [];
    const baseSessionStore = createAcpSessionStoreMock(records);
    const sessionStore = {
      ...baseSessionStore,
      deleteSession: (backendId: string, sessionId: string) => {
        const index = records.findIndex((record) => record.backendId === backendId && record.sessionId === sessionId);
        if (index !== -1) records.splice(index, 1);
      },
    };
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore: createOverlayStoreMock(),
      acpAgentStore: createAcpAgentStoreMock([createAntigravityRecord(staleModels)]),
      acpSessionStore: sessionStore,
      threadTitleGenerationService: null,
      createAcpTransport: () => transport,
    });
    try {
      await expect(registry.startThread({
        backend: "acp:antigravity",
        cwd: "/repo",
        executionMode: "default",
        model: "gemini-3.8-flash",
      })).rejects.toThrow(
        'model="gemini-3.8-flash" is not available for backend="acp:antigravity"',
      );
      expect(sessionStore.getSession("acp:antigravity", "agy-orphan-1")).toBeUndefined();
      expect(sessionStore.listSessions("acp:antigravity")).toHaveLength(0);
      // Agent did not advertise session/delete, so cleanup falls back to session/close.
      expect(
        requestSpy.mock.calls.some(
          ([method, params]) => method === "session/close" && params?.sessionId === "agy-orphan-1",
        ),
      ).toBe(true);
    } finally {
      await registry.close();
    }
  });

  it("rejects an existing thread whose stale catalog refreshes during session/load without sending session/prompt", async () => {
    const transport = new FakeAcpAgentTransport();
    const baseRequest = transport.request.bind(transport);
    const requestSpy = vi.spyOn(transport, "request").mockImplementation(async (method, params, timeout) => {
      if (method === "session/load") {
        return {
          sessionId: "agy-stale-thread",
          configOptions: POST_RETIREMENT_CONFIG_OPTIONS,
        };
      }
      return await baseRequest(method, params, timeout);
    });

    const staleModels = [
      ...POST_RETIREMENT_MODELS,
      { id: "gemini-4-argon", label: "Gemini 4 Argon", supportsReasoning: true, defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high"] },
    ];
    const overlayStore = createOverlayStoreMock();
    await overlayStore.setThreadModelSettings({
      backend: "acp:antigravity",
      threadId: "agy-stale-thread",
      model: "gemini-4-argon",
      reasoningEffort: "high",
    });
    const sessionStore = createAcpSessionStoreMock([
      {
        backendId: "acp:antigravity",
        sessionId: "agy-stale-thread",
        cwd: "/repo",
        executionMode: "default",
        status: "idle",
        title: "Old Argon thread",
        createdAt: 1_000,
        updatedAt: 1_000,
        acpRuntime: { currentModelId: "gemini-4-argon", updatedAt: 1_000 },
      },
    ]);
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore,
      acpAgentStore: createAcpAgentStoreMock([createAntigravityRecord(staleModels)]),
      acpSessionStore: sessionStore,
      threadTitleGenerationService: null,
      createAcpTransport: () => transport,
    });
    try {
      const input: AppServerTurnInputItem[] = [{ type: "text", text: "Continue Argon work" }];
      await expect(registry.startTurn({
        backend: "acp:antigravity",
        threadId: "agy-stale-thread",
        input,
      })).rejects.toThrow(
        'model="gemini-4-argon" is not available for backend="acp:antigravity"',
      );
      expect(requestSpy).not.toHaveBeenCalledWith("session/prompt", expect.anything(), expect.anything());
    } finally {
      await registry.close();
    }
  });

  it("emits thread/acpRuntime/updated and restores prior session.acpRuntime on both unavailable-model turn rollback and non-catalog setThreadModelSettings failure", async () => {
    const transport = new FakeAcpAgentTransport();
    const baseRequest = transport.request.bind(transport);
    let failSetModelWithTransportError = false;
    vi.spyOn(transport, "request").mockImplementation(async (method, params, timeout) => {
      if (method === "session/load") {
        return {
          sessionId: "agy-rollback-thread",
          configOptions: POST_RETIREMENT_CONFIG_OPTIONS,
          models: {
            currentModelId: "gemini-4-neon",
            availableModels: POST_RETIREMENT_MODELS.map((model) => ({
              modelId: model.id,
              name: model.label,
            })),
          },
        };
      }
      if (
        (method === "session/set_model" || method === "session/set_config_option")
        && failSetModelWithTransportError
      ) {
        throw new Error("transient transport disconnect");
      }
      return await baseRequest(method, params, timeout);
    });

    const staleModels = [
      ...POST_RETIREMENT_MODELS,
      { id: "gemini-4-argon", label: "Gemini 4 Argon", supportsReasoning: true, defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high"] },
    ];
    const overlayStore = createOverlayStoreMock();
    const sessionStore = createAcpSessionStoreMock([
      {
        backendId: "acp:antigravity",
        sessionId: "agy-rollback-thread",
        cwd: "/repo",
        executionMode: "default",
        status: "idle",
        title: "Rollback thread",
        createdAt: 1_000,
        updatedAt: 1_000,
        acpRuntime: { currentModelId: "gemini-4-argon", updatedAt: 1_000 },
      },
    ]);
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore,
      acpAgentStore: createAcpAgentStoreMock([createAntigravityRecord(staleModels)]),
      acpSessionStore: sessionStore,
      threadTitleGenerationService: null,
      createAcpTransport: () => transport,
    });
    const runtimeEvents: Array<{ threadId: string; currentModelId?: string }> = [];
    const unsubscribe = registry.onEvent((event) => {
      if (
        event.backend === "acp:antigravity"
        && "notification" in event
        && event.notification.method === "thread/acpRuntime/updated"
      ) {
        const params = event.notification.params as {
          threadId: string;
          acpRuntime?: { currentModelId?: string };
        };
        runtimeEvents.push({
          threadId: params.threadId,
          currentModelId: params.acpRuntime?.currentModelId,
        });
      }
    });
    try {
      // 1. Stale-catalog startTurn fails after session/load refreshes catalog ->
      // restores prior acpRuntime and emits thread/acpRuntime/updated with gemini-4-argon.
      await expect(registry.startTurn({
        backend: "acp:antigravity",
        threadId: "agy-rollback-thread",
        input: [{ type: "text", text: "Continue" }],
      })).rejects.toThrow('model="gemini-4-argon" is not available for backend="acp:antigravity"');
      expect(sessionStore.getSession("acp:antigravity", "agy-rollback-thread")?.acpRuntime?.currentModelId)
        .toBe("gemini-4-argon");
      expect(runtimeEvents.at(-1)).toEqual({
        threadId: "agy-rollback-thread",
        currentModelId: "gemini-4-argon",
      });

      // 2. Non-catalog setRuntimeOption error in setThreadModelSettings also rolls back
      // session.acpRuntime and emits thread/acpRuntime/updated with gemini-4-argon.
      failSetModelWithTransportError = true;
      await expect(registry.setThreadModelSettings({
        backend: "acp:antigravity",
        threadId: "agy-rollback-thread",
        model: "gemini-4-carbon",
      })).rejects.toThrow("transient transport disconnect");
      expect(sessionStore.getSession("acp:antigravity", "agy-rollback-thread")?.acpRuntime?.currentModelId)
        .toBe("gemini-4-argon");
      expect(runtimeEvents.at(-1)).toEqual({
        threadId: "agy-rollback-thread",
        currentModelId: "gemini-4-argon",
      });
    } finally {
      unsubscribe();
      await registry.close();
    }
  });
});
