import {
  createAcpAgentStoreMock,
  createAcpSessionStoreMock,
  createKimiAgentRecord,
  createOverlayStoreMock,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import type { AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import { parseUnavailableModelError } from "@pwragent/shared/unavailable-model";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";

type AdvertiseVia = "models" | "configOptions" | "customConfigOption" | "both";
type SetModelBehavior = "throw" | "silentIgnore";

type ScenarioConfig = {
  advertiseVia: AdvertiseVia;
  setModelBehavior: SetModelBehavior;
  catalogStale: boolean;
  overlayHasModel: boolean;
};

type Command =
  | { kind: "startThread"; model: string }
  | { kind: "startTurn"; explicitModel?: string }
  | { kind: "retireModel"; model: string }
  | { kind: "setModel"; model: string };

const MODELS_POOL: BackendModelOption[] = [
  { id: "gemini-4-neon", label: "Gemini 4 Neon", current: true, supportsReasoning: true, defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high"] },
  { id: "gemini-4-carbon", label: "Gemini 4 Carbon", supportsReasoning: true, defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high"] },
  { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", supportsReasoning: true, defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high"] },
  { id: "gemini-4-argon", label: "Gemini 4 Argon", supportsReasoning: true, defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high"] },
];

const MODEL_IDS = MODELS_POOL.map((model) => model.id);

function buildCapabilities(models: BackendModelOption[], advertiseVia: AdvertiseVia) {
  const optionId = advertiseVia === "customConfigOption" ? "selected_model" : "model";
  const configOptions = advertiseVia === "models"
    ? []
    : [{
        id: optionId,
        category: "model",
        label: "Model",
        type: "select" as const,
        currentValue: models[0]?.id,
        values: models.map((model) => ({ value: model.id, label: model.label })),
      }];
  const modelsField = advertiseVia === "configOptions" || advertiseVia === "customConfigOption"
    ? undefined
    : {
        currentModelId: models[0]?.id,
        availableModels: models,
      };
  return {
    schemaVersion: 1 as const,
    status: "discovered" as const,
    configOptions,
    ...(modelsField ? { models: modelsField } : {}),
  };
}

function buildWirePayload(models: BackendModelOption[], advertiseVia: AdvertiseVia) {
  const optionId = advertiseVia === "customConfigOption" ? "selected_model" : "model";
  const configOptions = advertiseVia === "models"
    ? undefined
    : [{
        id: optionId,
        category: "model",
        name: "Model",
        currentValue: models[0]?.id,
        values: models.map((model) => ({ value: model.id, label: model.label })),
      }];
  const wireModels = advertiseVia === "configOptions" || advertiseVia === "customConfigOption"
    ? undefined
    : {
        currentModelId: models[0]?.id,
        availableModels: models.map((model) => ({
          modelId: model.id,
          name: model.label,
        })),
      };
  return {
    ...(configOptions ? { configOptions } : {}),
    ...(wireModels ? { models: wireModels } : {}),
  };
}

async function replay(config: ScenarioConfig, commands: Command[]) {
  const baseRecord = createKimiAgentRecord("acp:antigravity");
  const initialLiveModels = MODELS_POOL.slice(0, 2); // neon, carbon
  const persistedModels = config.catalogStale ? [...MODELS_POOL] : [...initialLiveModels];
  let liveModels = [...initialLiveModels];

  const agentRecord = {
    ...baseRecord,
    registryId: "antigravity",
    name: "Antigravity",
    version: "1.5.19",
    runtimeCapabilities: {
      ...baseRecord.runtimeCapabilities,
      ...buildCapabilities(persistedModels, config.advertiseVia),
    },
  };

  let sessionSeq = 0;
  const liveRemoteSessions = new Set<string>();
  const transport = new FakeAcpAgentTransport();
  const baseRequest = transport.request.bind(transport);
  const promptCalls: Array<{ sessionId: string }> = [];

  vi.spyOn(transport, "request").mockImplementation(async (method, params, timeout) => {
    if (method === "initialize") {
      return {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { close: {} },
        },
      };
    }
    if (method === "session/new") {
      const sessionId = `agy-mbt-${++sessionSeq}`;
      liveRemoteSessions.add(sessionId);
      return {
        sessionId,
        ...buildWirePayload(liveModels, config.advertiseVia),
      };
    }
    if (method === "session/load") {
      const sessionId = String(params?.sessionId ?? "agy-existing");
      liveRemoteSessions.add(sessionId);
      return {
        sessionId,
        ...buildWirePayload(liveModels, config.advertiseVia),
      };
    }
    if (method === "session/set_config_option" || method === "session/set_model") {
      const targetModel = method === "session/set_model"
        ? String(params?.modelId ?? "")
        : String(params?.value ?? "");
      const isModelOption = method === "session/set_model"
        || params?.configId === "model"
        || params?.configId === "selected_model";
      if (isModelOption && !liveModels.some((model) => model.id === targetModel)) {
        if (config.setModelBehavior === "throw") {
          throw new Error(`json-rpc error (-32602): Unknown model: ${targetModel}`);
        }
        // Silent-ignore agent: succeeds without throwing, keeping its own default model.
        return buildWirePayload(liveModels, config.advertiseVia);
      }
      return await baseRequest(method, params, timeout);
    }
    if (method === "session/prompt") {
      promptCalls.push({ sessionId: String(params?.sessionId ?? "") });
      return { stopReason: "end_turn" };
    }
    if (method === "session/delete" || method === "session/close") {
      liveRemoteSessions.delete(String(params?.sessionId ?? ""));
      return {};
    }
    return await baseRequest(method, params, timeout);
  });

  const existingThreadId = "agy-existing";
  const initialThreadModel = "gemini-3.8-flash";
  const optionId = config.advertiseVia === "customConfigOption" ? "selected_model" : "model";
  const sessionRecords: AcpSessionMetadata[] = [
    {
      backendId: "acp:antigravity",
      sessionId: existingThreadId,
      cwd: "/repo",
      executionMode: "default",
      status: "idle",
      title: "Existing thread",
      createdAt: 1_000,
      updatedAt: 1_000,
      acpRuntime: config.advertiseVia === "configOptions" || config.advertiseVia === "customConfigOption"
        ? { configValues: { [optionId]: initialThreadModel }, updatedAt: 1_000 }
        : { currentModelId: initialThreadModel, updatedAt: 1_000 },
    },
  ];
  const overlayStore = createOverlayStoreMock();
  if (config.overlayHasModel) {
    await overlayStore.setThreadModelSettings({
      backend: "acp:antigravity",
      threadId: existingThreadId,
      model: initialThreadModel,
      reasoningEffort: "high",
    });
  }

  const baseSessionStore = createAcpSessionStoreMock(sessionRecords);
  const sessionStore = {
    ...baseSessionStore,
    deleteSession: (backendId: string, sessionId: string) => {
      const index = sessionRecords.findIndex(
        (record) => record.backendId === backendId && record.sessionId === sessionId,
      );
      if (index !== -1) sessionRecords.splice(index, 1);
    },
  };
  const agentStore = createAcpAgentStoreMock([agentRecord]);
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads: [] }),
    overlayStore,
    acpAgentStore: agentStore,
    acpSessionStore: sessionStore,
    threadTitleGenerationService: null,
    createAcpTransport: () => transport,
  });

  const acpBackend = (registry as unknown as { acpBackend: { getLaunchpadOptions: (backend: string) => unknown } }).acpBackend;
  const launchpadSpy = vi.spyOn(acpBackend, "getLaunchpadOptions");
  const completedTurnIds = new Set<string>();
  const turnCompletionWaiters = new Map<string, () => void>();
  const unsubscribeNotifications = registry.onEvent((event) => {
    if (
      event.backend === "acp:antigravity"
      && "notification" in event
      && (event.notification.method === "turn/completed"
        || event.notification.method === "turn/failed"
        || event.notification.method === "turn/cancelled")
    ) {
      const params = event.notification.params as { turnId?: string; turn?: { id?: string } };
      const turnId = params.turnId ?? params.turn?.id;
      if (!turnId) return;
      completedTurnIds.add(turnId);
      const waiter = turnCompletionWaiters.get(turnId);
      if (waiter) {
        turnCompletionWaiters.delete(turnId);
        waiter();
      }
    }
  });
  const waitForTurnCompleted = async (turnId: string): Promise<void> => {
    if (completedTurnIds.has(turnId)) return;
    await new Promise<void>((resolve) => {
      turnCompletionWaiters.set(turnId, resolve);
    });
  };

  let activeThreadId = existingThreadId;
  const overlayModelById = new Map<string, string>(
    config.overlayHasModel ? [[existingThreadId, initialThreadModel]] : [],
  );
  const sessionModelById = new Map<string, string>([[existingThreadId, initialThreadModel]]);

  try {
    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "retireModel") {
        if (liveModels.length > 1) {
          liveModels = liveModels.filter((model) => model.id !== cmd.model);
          agentStore.upsertInstalledAgent({
            ...agentStore.getInstalledAgent("acp:antigravity")!,
            runtimeCapabilities: {
              ...agentStore.getInstalledAgent("acp:antigravity")!.runtimeCapabilities,
              ...buildCapabilities(liveModels, config.advertiseVia),
            },
          });
        }
        continue;
      }

      if (cmd.kind === "startThread") {
        const expectedAvailable = liveModels.some((model) => model.id === cmd.model);
        const sessionsBefore = sessionStore.listSessions("acp:antigravity").map((s) => s.sessionId);
        const remoteSessionsBefore = new Set(liveRemoteSessions);
        let caughtError: unknown;
        let startedId: string | undefined;
        try {
          const response = await registry.startThread({
            backend: "acp:antigravity",
            cwd: "/repo",
            executionMode: "default",
            model: cmd.model,
          });
          startedId = response.threadId;
        } catch (error) {
          caughtError = error;
        }

        if (!expectedAvailable) {
          expect(
            { step, cmd, caughtError: caughtError instanceof Error ? caughtError.message : caughtError, startedId },
          ).toMatchObject({
            startedId: undefined,
          });
          const parsed = parseUnavailableModelError(
            caughtError instanceof Error ? caughtError.message : String(caughtError),
          );
          expect({ step, cmd, parsed }).toMatchObject({
            parsed: { backend: "acp:antigravity", model: cmd.model },
          });
          const sessionsAfter = sessionStore.listSessions("acp:antigravity").map((s) => s.sessionId);
          expect({ step, orphanCleanup: sessionsAfter }).toEqual({
            step,
            orphanCleanup: sessionsBefore,
          });
          expect({ step, remoteSessions: [...liveRemoteSessions] }).toEqual({
            step,
            remoteSessions: [...remoteSessionsBefore],
          });
        } else if (caughtError) {
          throw caughtError;
        } else if (startedId) {
          activeThreadId = startedId;
          overlayModelById.set(startedId, cmd.model);
          sessionModelById.set(startedId, cmd.model);
        }
        continue;
      }

      if (cmd.kind === "setModel") {
        const persistedBefore = acpBackend.getLaunchpadOptions("acp:antigravity") as { models?: Array<{ id: string }> } | undefined;
        const persistedIds = new Set((persistedBefore?.models ?? []).map((m) => m.id));
        const overlayBefore = await overlayStore.getThreadOverlayState({
          backend: "acp:antigravity",
          threadId: activeThreadId,
        });
        const expectedAvailableLive = liveModels.some((model) => model.id === cmd.model);
        const isStaleNoOp = persistedIds.has(cmd.model) && overlayBefore?.model === cmd.model;
        let caughtError: unknown;
        try {
          await registry.setThreadModelSettings({
            backend: "acp:antigravity",
            threadId: activeThreadId,
            model: cmd.model,
          });
          overlayModelById.set(activeThreadId, cmd.model);
          sessionModelById.set(activeThreadId, cmd.model);
        } catch (error) {
          caughtError = error;
        }
        if (!expectedAvailableLive && !isStaleNoOp) {
          const parsed = parseUnavailableModelError(
            caughtError instanceof Error ? caughtError.message : String(caughtError),
          );
          expect({ step, cmd, parsed }).toMatchObject({
            parsed: { backend: "acp:antigravity", model: cmd.model },
          });
        } else if (expectedAvailableLive) {
          expect(caughtError).toBeUndefined();
        }
        continue;
      }

      if (cmd.kind === "startTurn") {
        const effectiveModel =
          cmd.explicitModel
          ?? overlayModelById.get(activeThreadId)
          ?? sessionModelById.get(activeThreadId);
        const expectedAvailable = effectiveModel
          ? liveModels.some((model) => model.id === effectiveModel)
          : true;
        const promptsBefore = promptCalls.length;
        launchpadSpy.mockClear();
        const input: AppServerTurnInputItem[] = [{ type: "text", text: `Step ${step}` }];
        let caughtError: unknown;
        let startedTurnId: string | undefined;
        try {
          const started = await registry.startTurn({
            backend: "acp:antigravity",
            threadId: activeThreadId,
            input,
            ...(cmd.explicitModel ? { model: cmd.explicitModel } : {}),
          });
          startedTurnId = started.turnId;
        } catch (error) {
          caughtError = error;
        }

        if (!expectedAvailable) {
          expect({
            step,
            effectiveModel,
            promptsSent: promptCalls.length - promptsBefore,
            caughtError: caughtError instanceof Error ? caughtError.message : caughtError,
          }).toMatchObject({
            promptsSent: 0,
          });
          const parsed = parseUnavailableModelError(
            caughtError instanceof Error ? caughtError.message : String(caughtError),
          );
          expect({ step, effectiveModel, parsed }).toMatchObject({
            parsed: { backend: "acp:antigravity", model: effectiveModel },
          });
        } else {
          expect({ step, caughtError }).toEqual({ step, caughtError: undefined });
          if (startedTurnId) {
            await waitForTurnCompleted(startedTurnId);
          }
          expect(promptCalls.length).toBe(promptsBefore + 1);
          if (cmd.explicitModel !== undefined) {
            overlayModelById.set(activeThreadId, cmd.explicitModel);
          }
          if (effectiveModel) {
            sessionModelById.set(activeThreadId, effectiveModel);
          }
          // Scaling invariant: pre-turn model validation + resolution share one catalog read
          // (at most 1 pre-turn + 1 post-resume live check + 1 turn-origin lookup = 3 total).
          expect(launchpadSpy.mock.calls.length).toBeLessThanOrEqual(3);
        }
        const overlay = await overlayStore.getThreadOverlayState({
          backend: "acp:antigravity",
          threadId: activeThreadId,
        });
        expect({ step, model: overlay?.model }).toEqual({ step, model: overlayModelById.get(activeThreadId) });
      }
    }
  } finally {
    unsubscribeNotifications();
    await registry.close();
  }
}

const scenarioConfigArb: fc.Arbitrary<ScenarioConfig> = fc.record({
  advertiseVia: fc.constantFrom<AdvertiseVia>("models", "configOptions", "customConfigOption", "both"),
  setModelBehavior: fc.constantFrom<SetModelBehavior>("throw", "silentIgnore"),
  catalogStale: fc.boolean(),
  overlayHasModel: fc.boolean(),
});

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("startThread" as const), model: fc.constantFrom(...MODEL_IDS) }),
  fc.record({ kind: fc.constant("startTurn" as const), explicitModel: fc.option(fc.constantFrom(...MODEL_IDS), { nil: undefined }) }),
  fc.record({ kind: fc.constant("retireModel" as const), model: fc.constantFrom("gemini-4-carbon", "gemini-3.8-flash") }),
  fc.record({ kind: fc.constant("setModel" as const), model: fc.constantFrom(...MODEL_IDS) }),
);

describe("ACP unavailable-model lifecycle MBT", () => {
  // The replay kept the retired overlay model after an accepted explicit switch.
  it("uses the explicit model from an accepted turn on the next implicit turn", () =>
    replay(
      { advertiseVia: "models", setModelBehavior: "throw", catalogStale: false, overlayHasModel: true },
      [{ kind: "startTurn", explicitModel: "gemini-4-neon" }, { kind: "startTurn", explicitModel: undefined }],
    ));

  // Pinned counterexample: existing ACP thread with no overlay.model (only
  // session.acpRuntime holds the retired model) previously fell back to default.
  it("rejects a retired model recorded only on session.acpRuntime without overlay.model", () =>
    replay(
      { advertiseVia: "models", setModelBehavior: "throw", catalogStale: false, overlayHasModel: false },
      [{ kind: "startTurn", explicitModel: undefined }, { kind: "setModel", model: "gemini-4-neon" }],
    ));

  // Pinned counterexample: agent advertising models via a custom configOption id
  // and silently ignoring unknown model writes previously left an orphan session on default.
  it("rejects and cleans up stale-catalog startThread for custom configOption silent-ignore agents", () =>
    replay(
      { advertiseVia: "customConfigOption", setModelBehavior: "silentIgnore", catalogStale: true, overlayHasModel: false },
      [{ kind: "startThread", model: "gemini-3.8-flash" }, { kind: "startThread", model: "gemini-4-neon" }],
    ));

  // Pinned counterexample: failed stale-catalog setModel/session/load previously
  // overwrote session.acpRuntime to the agent's substituted default, letting the next turn run.
  it("preserves prior session.acpRuntime across failed stale-catalog load so retries do not silently substitute", () =>
    replay(
      { advertiseVia: "models", setModelBehavior: "throw", catalogStale: true, overlayHasModel: false },
      [{ kind: "setModel", model: "gemini-3.8-flash" }, { kind: "startTurn", explicitModel: undefined }],
    ));

  it("never silently substitutes unavailable models or leaks orphan sessions across catalog shapes and drift", async () => {
    await fc.assert(
      fc.asyncProperty(
        scenarioConfigArb,
        fc.array(commandArb, { minLength: 1, maxLength: 8, size: "max" }),
        replay,
      ),
      { numRuns: 5 },
    );
  });
});
