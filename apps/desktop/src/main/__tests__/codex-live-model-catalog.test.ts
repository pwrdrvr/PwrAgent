import { describe, expect, it, vi } from "vitest";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { createCodexAppServerGenerationPool } from "../codex-app-server/app-server-generation-pool";
import type { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { getOwnerHostServices, installOwnerHostServices } from "../owner-host";
import { createOutpostRuntimePolicy } from "../owner-runtime-policy";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import { createOverlayStoreMock } from "./helpers/backend-registry-fixture";

const minute = 60_000;
const hour = 60 * minute;
const sol = { id: "gpt-6.2-sol", current: true, reasoningEfforts: ["medium", "high"] };
// Contrived catalog row, not an observation of Astra on Codex 0.177.0.
const astra = {
  id: "gpt-6.3-astra",
  label: "GPT-6.3-Astra",
  defaultReasoningEffort: "high",
  reasoningEfforts: ["high", "max"],
  serviceTiers: ["priority"],
  supportsFast: true,
  supportsAudio: true,
  supportsImage: true,
};

async function createFixture() {
  let models: BackendModelOption[] = [sol];
  let running = true;
  const getInitializeResult = vi.fn(async () => ({
    serverInfo: { name: "Codex App Server", version: "0.177.0" },
    userAgent: "codex_cli_rs/0.177.0 (fixture)",
    methods: ["model/list"],
  }));
  const listModels = vi.fn(async () => models);
  const listModelsIfRunning = vi.fn(async () => running ? models : undefined);
  const pool = createCodexAppServerGenerationPool(() => ({
    getInitializeResult,
    listModels,
    listModelsIfRunning,
    hasAppServerProcess: () => running,
    readAccount: async () => ({ type: "chatgpt", planType: "pro" }),
    readRateLimits: async () => [],
    listThreads: async () => [],
    close: async () => { running = false; },
    onNotification: () => () => undefined,
    onRequest: () => () => undefined,
    onAppServerUnexpectedExit: () => () => undefined,
  }) as unknown as CodexAppServerClient, {
    isThreadBusy: () => false,
    isThreadPinned: () => false,
    onLiveTick: async (): Promise<void> => registry.revalidateLiveCodexModelCatalog(),
  });
  const registry = createDesktopBackendRegistry({
    codexClient: pool,
    overlayStore: createOverlayStoreMock(),
    discoverLocalAcpAgents: async () => [],
    isBootstrapMode: () => false,
    isCodexBootstrapDeferred: () => false,
    resolveCodexDiscoveryPending: () => false,
    resolveCodexRuntimeCommand: async () => ({ command: "codex", version: "0.177.0" }),
  });
  await registry.refreshProvidersAtStartup(issueProviderDiscoveryPermit("startup"));
  const statusUpdate = vi.fn();
  registry.onEvent((event) => {
    if (event.notification.method === "backend/providerStatus/updated") statusUpdate();
  });
  const readModels = async () => (await registry.listBackends({ includeUnavailable: true }))
    .backends.find((backend) => backend.kind === "codex")?.launchpadOptions?.models;
  return {
    registry,
    readModels,
    listModels,
    listModelsIfRunning,
    statusUpdate,
    getInitializeResult,
    setModels(next: BackendModelOption[]) { models = next; },
    stop() { running = false; },
  };
}

describe("the live Codex model catalog", () => {
  it("updates a healthy owner once at the deadline and shares the catalog with all readers", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const fixture = await createFixture();
    try {
      fixture.setModels([sol, astra]);
      await vi.advanceTimersByTimeAsync(hour - minute);
      expect(await fixture.readModels()).toMatchObject([sol]);
      expect(fixture.listModelsIfRunning).not.toHaveBeenCalled();

      let resolveCatalog!: (models: BackendModelOption[]) => void;
      fixture.listModelsIfRunning.mockImplementationOnce(() => new Promise((resolve) => {
        resolveCatalog = resolve;
      }));
      await vi.advanceTimersByTimeAsync(2 * minute);
      expect(fixture.listModelsIfRunning).toHaveBeenCalledTimes(1);
      for (const readers of [1, 8, 32]) {
        const catalogs = await Promise.all(Array.from({ length: readers }, fixture.readModels));
        expect(catalogs.every((catalog) => catalog?.length === 1)).toBe(true);
      }
      expect(fixture.listModels).toHaveBeenCalledTimes(1);
      resolveCatalog([sol, astra]);
      await vi.advanceTimersByTimeAsync(0);
      expect(await fixture.readModels()).toMatchObject([sol, { ...astra, current: false }]);
      await expect(registryModules(fixture.registry).threadModelSettings.assertRequestedThreadModelAvailable({
        backend: "codex", threadId: "live-model-catalog", model: astra.id,
      })).resolves.toBeUndefined();
      expect(fixture.statusUpdate).toHaveBeenCalledTimes(1);
      expect(fixture.getInitializeResult).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(hour);
      expect(fixture.listModelsIfRunning).toHaveBeenCalledTimes(2);
      expect(fixture.statusUpdate).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.registry.close();
      vi.useRealTimers();
    }
  });

  it.each(["promotion", "settings refresh", "shutdown"] as const)("discards a slow read after %s", async (event) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const fixture = await createFixture();
    try {
      let resolveCatalog!: (models: BackendModelOption[]) => void;
      fixture.listModelsIfRunning.mockImplementationOnce(() => new Promise((resolve) => {
        resolveCatalog = resolve;
      }));
      await vi.advanceTimersByTimeAsync(hour);
      expect(fixture.listModelsIfRunning).toHaveBeenCalledTimes(1);
      const promotedModel = { id: "gpt-6.1-sol" };
      fixture.setModels([sol, promotedModel]);
      if (event === "promotion") {
        fixture.registry.constructionPorts().handleCodexAppServerGenerationPromoted({
          generation: 2,
          reason: "selection-changed",
        });
        await vi.advanceTimersByTimeAsync(0);
      } else if (event === "settings refresh") {
        await fixture.registry.listBackends(
          { refreshModels: "codex" },
          issueProviderDiscoveryPermit("settings-user-action"),
        );
      } else {
        await fixture.registry.close();
      }
      const events = fixture.statusUpdate.mock.calls.length;
      resolveCatalog([astra]);
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.statusUpdate).toHaveBeenCalledTimes(events);
      if (event !== "shutdown") {
        expect((await fixture.readModels())?.map((model) => model.id)).toEqual([sol.id, promotedModel.id]);
      }
    } finally {
      await fixture.registry.close();
      vi.useRealTimers();
    }
  });

  it("does not read the first-party catalog when the owner disables OpenAI", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const host = getOwnerHostServices();
    installOwnerHostServices({
      ...host,
      runtimePolicy: createOutpostRuntimePolicy({ PWRAGENT_OUTPOST_OPENAI_PROVIDER: "off" }),
    });
    const fixture = await createFixture();
    try {
      await vi.advanceTimersByTimeAsync(2 * hour);
      expect(fixture.listModels).not.toHaveBeenCalled();
      expect(fixture.listModelsIfRunning).not.toHaveBeenCalled();
    } finally {
      await fixture.registry.close();
      installOwnerHostServices(host);
      vi.useRealTimers();
    }
  });

  it("recovers on the background cadence after an explicit refresh loses its response", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const fixture = await createFixture();
    try {
      fixture.listModels.mockRejectedValueOnce(new Error("transient explicit model/list failure"));
      await expect(fixture.registry.listBackends(
        { refreshModels: "codex" },
        issueProviderDiscoveryPermit("settings-user-action"),
      )).rejects.toThrow("transient explicit model/list failure");
      expect(await fixture.readModels()).toMatchObject([sol]);
      fixture.setModels([sol, astra]);
      await vi.advanceTimersByTimeAsync(hour);
      expect(fixture.listModelsIfRunning).toHaveBeenCalledTimes(1);
      expect(await fixture.readModels()).toMatchObject([sol, { id: astra.id }]);
      expect(fixture.statusUpdate).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.registry.close();
      vi.useRealTimers();
    }
  });

  it("retains the newly published models if a defaults reader captured the previous catalog", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const fixture = await createFixture();
    try {
      let resolveCatalog!: (models: BackendModelOption[]) => void;
      fixture.listModelsIfRunning.mockImplementationOnce(() => new Promise((resolve) => {
        resolveCatalog = resolve;
      }));
      await vi.advanceTimersByTimeAsync(hour);
      expect(fixture.listModelsIfRunning).toHaveBeenCalledTimes(1);
      resolveCatalog([sol, astra]);
      await fixture.registry.constructionPorts().resolveModelSettings("codex", { model: sol.id });
      expect(await fixture.readModels()).toMatchObject([sol, { id: astra.id }]);

      // A failed read during promotion uses the retained catalog.
      fixture.listModels.mockRejectedValueOnce(new Error("replacement model/list unavailable"));
      fixture.registry.constructionPorts().handleCodexAppServerGenerationPromoted({
        generation: 2,
        reason: "selection-changed",
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(await fixture.readModels()).toMatchObject([sol, { id: astra.id }]);

      const later = { id: "future-codex-model" };
      fixture.setModels([sol, astra, later]);
      await vi.advanceTimersByTimeAsync(hour);
      expect(fixture.listModelsIfRunning).toHaveBeenCalledTimes(2);
      expect(await fixture.readModels()).toMatchObject([sol, { id: astra.id }, later]);
    } finally {
      await fixture.registry.close();
      vi.useRealTimers();
    }
  });

  it("retains the previous catalog on failure and backs off without reopening a stopped server", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const fixture = await createFixture();
    try {
      fixture.listModelsIfRunning.mockRejectedValueOnce(new Error("transient model/list failure"));
      await vi.advanceTimersByTimeAsync(hour);
      expect(fixture.listModelsIfRunning).toHaveBeenCalledTimes(1);
      expect(await fixture.readModels()).toMatchObject([sol]);
      expect(fixture.statusUpdate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4 * minute);
      expect(fixture.listModelsIfRunning).toHaveBeenCalledTimes(1);
      fixture.setModels([sol, astra]);
      await vi.advanceTimersByTimeAsync(minute);
      expect(fixture.listModelsIfRunning).toHaveBeenCalledTimes(2);
      expect(await fixture.readModels()).toMatchObject([sol, { id: astra.id }]);

      fixture.stop();
      await vi.advanceTimersByTimeAsync(2 * hour);
      expect(fixture.listModelsIfRunning).toHaveBeenCalledTimes(2);
      expect(fixture.getInitializeResult).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.registry.close();
      vi.useRealTimers();
    }
  });
});
