import { describe, expect, it, vi } from "vitest";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import type { CodexModelProviderSettings } from "@pwragent/shared/codex-model-providers";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { createCodexAppServerGenerationPool } from "../codex-app-server/app-server-generation-pool";
import type { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { getOwnerHostServices, installOwnerHostServices } from "../owner-host";
import { createOutpostRuntimePolicy } from "../owner-runtime-policy";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import { createOverlayStoreMock } from "./helpers/backend-registry-fixture";

const minute = 60_000;
const hour = 60 * minute;
// Rows from an account's own catalog name its access programs. Codex's
// built-in list, its answer before it has fetched one, names none.
const eligible = { cyber: ["standard" as const, "daybreakBlue" as const], daybreakAvailability: "available" as const };
const sol = { id: "gpt-6.2-sol", current: true, reasoningEfforts: ["medium", "high"], availableAccessPrograms: eligible };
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
  availableAccessPrograms: eligible,
};

async function createFixture(providers: CodexModelProviderSettings[] = [], initial: BackendModelOption[] = [sol]) {
  let models = initial;
  let running = true;
  let notify: ((notification: unknown) => unknown) | undefined;
  const readAccount = vi.fn(async () => ({ type: "chatgpt", planType: "pro" }));
  const providerFetch = vi.fn(async () => Response.json({ data: [] }));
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
    readAccount,
    readRateLimits: async () => [],
    listThreads: async () => [],
    close: async () => { running = false; },
    onNotification: (listener: (notification: unknown) => unknown) => {
      notify = listener;
      return () => undefined;
    },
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
    resolveCodexModelProviders: () => providers,
    resolveCodexModelProviderKeys: async () => ({}),
    codexModelProviderFetch: providerFetch,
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
    readAccount,
    providerFetch,
    async readCatalogs() {
      const admission = await registry.constructionPorts().getBackendLaunchpadOptions("codex", "thread-admission");
      return {
        picker: (await readModels())?.map(({ id }) => id),
        admission: admission?.models?.map(({ id }) => id),
      };
    },
    listModels,
    listModelsIfRunning,
    statusUpdate,
    getInitializeResult,
    setModels(next: BackendModelOption[]) { models = next; },
    announceAccount: () => notify?.({ method: "account/updated", params: { authMode: "chatgpt", planType: "pro" } }),
    stop() { running = false; },
  };
}

describe("the live Codex model catalog", () => {
  it("backs off while Codex only has its built-in list, and republishes nothing new", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const builtIn = [{ ...sol, availableAccessPrograms: undefined }, { id: "gpt-5.5", label: "GPT-5.5" }];
    const fixture = await createFixture([], builtIn);
    try {
      await vi.advanceTimersByTimeAsync(minute);
      expect(fixture.listModelsIfRunning).toHaveBeenCalledOnce();
      // 1, 2, 4, 9 and then every 10 minutes.
      await vi.advanceTimersByTimeAsync(2 * hour);
      expect(fixture.listModelsIfRunning.mock.calls.length).toBeLessThanOrEqual(16);
      expect(fixture.statusUpdate).not.toHaveBeenCalled();
      fixture.setModels([sol]);
      await vi.advanceTimersByTimeAsync(10 * minute);
      expect(await fixture.readModels()).toMatchObject([sol]);
      expect(fixture.statusUpdate).toHaveBeenCalledOnce();
      // Confirmed: back to the hourly read.
      const reads = fixture.listModelsIfRunning.mock.calls.length;
      await vi.advanceTimersByTimeAsync(45 * minute);
      expect(fixture.listModelsIfRunning).toHaveBeenCalledTimes(reads);
    } finally {
      await fixture.registry.close();
      vi.useRealTimers();
    }
  });

  it.each([1, 10, 40])("answers a burst of %i account announcements with a fixed number of reads and updates", async (count) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const fixture = await createFixture();
    try {
      for (let index = 0; index < count; index += 1) await fixture.announceAccount();
      await vi.advanceTimersByTimeAsync(minute);
      expect(await fixture.readModels()).toMatchObject([sol]);
      expect(fixture.listModelsIfRunning.mock.calls.length).toBeLessThanOrEqual(2);
      // Each read costs two updates: drop the old answer, publish the new one.
      expect(fixture.statusUpdate.mock.calls.length).toBeLessThanOrEqual(2 * fixture.listModelsIfRunning.mock.calls.length);
    } finally {
      await fixture.registry.close();
      vi.useRealTimers();
    }
  });

  it("does not republish the old account's access from a promotion that spans the login", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const refused = { ...sol, availableAccessPrograms: { cyber: ["standard" as const], daybreakAvailability: "enrollmentRequired" as const } };
    const fixture = await createFixture([], [refused]);
    try {
      const handshake = Promise.withResolvers<Awaited<ReturnType<typeof fixture.getInitializeResult>>>();
      const initialized = await fixture.getInitializeResult();
      fixture.getInitializeResult.mockReturnValueOnce(handshake.promise);
      fixture.registry.constructionPorts().handleCodexAppServerGenerationPromoted({ generation: 2, reason: "selection-changed" });
      await vi.advanceTimersByTimeAsync(0);
      fixture.setModels([sol]);
      await fixture.announceAccount();
      expect((await fixture.readModels())?.[0]?.availableAccessPrograms).toBeUndefined();
      const updates = fixture.statusUpdate.mock.calls.length;
      handshake.resolve(initialized);
      await vi.advanceTimersByTimeAsync(0);
      expect((await fixture.readModels())?.[0]?.availableAccessPrograms).toBeUndefined();
      expect(fixture.statusUpdate.mock.calls.length).toBeGreaterThan(updates);
      await vi.advanceTimersByTimeAsync(minute);
      expect(await fixture.readModels()).toMatchObject([sol]);
    } finally {
      await fixture.registry.close();
      vi.useRealTimers();
    }
  });

  it("serves the last published catalog to defaults while a failed Settings refresh recovers", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const fixture = await createFixture();
    try {
      fixture.listModels.mockRejectedValueOnce(new Error("settings offline"));
      await expect(fixture.registry.listBackends(
        { refreshModels: "codex" }, issueProviderDiscoveryPermit("settings-user-action"),
      )).rejects.toThrow("settings offline");
      const heartbeat = Promise.withResolvers<BackendModelOption[]>();
      fixture.listModelsIfRunning.mockReturnValueOnce(heartbeat.promise);
      await vi.advanceTimersByTimeAsync(hour);
      expect(fixture.listModelsIfRunning).toHaveBeenCalledOnce();
      await fixture.registry.constructionPorts().readCodexDefaultModelsOnce("thread-start-defaults");
      heartbeat.resolve([sol, astra]);
      await vi.advanceTimersByTimeAsync(0);
      const recovered = [sol.id, astra.id];
      expect(await fixture.readCatalogs()).toEqual({ picker: recovered, admission: recovered });
      expect(fixture.listModels).toHaveBeenCalledTimes(2);
      expect(fixture.statusUpdate).toHaveBeenCalledOnce();
    } finally {
      await fixture.registry.close();
      vi.useRealTimers();
    }
  });

  it.each(["success", "failure"])("ignores a late heartbeat %s across a plan change and retries on the next tick", async (outcome) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const fixture = await createFixture();
    try {
      const heartbeat = Promise.withResolvers<BackendModelOption[]>();
      fixture.listModelsIfRunning.mockReturnValueOnce(heartbeat.promise);
      await vi.advanceTimersByTimeAsync(hour);
      expect(fixture.listModelsIfRunning).toHaveBeenCalledOnce();
      fixture.readAccount.mockResolvedValue({ type: "chatgpt", planType: "plus" });
      const refreshed = await fixture.registry.listBackends({ refreshRateLimits: true });
      expect(refreshed.backends.find(({ kind }) => kind === "codex")?.account?.planType).toBe("plus");
      // The plan change itself drops the old plan's access from windows.
      await vi.advanceTimersByTimeAsync(0);
      const updates = fixture.statusUpdate.mock.calls.length;
      if (outcome === "success") heartbeat.resolve([{ id: "previous-plan" }]);
      else heartbeat.reject(new Error("previous account offline"));
      await vi.advanceTimersByTimeAsync(0);
      expect(await fixture.readCatalogs()).toEqual({ picker: [sol.id], admission: [sol.id] });
      expect(fixture.statusUpdate).toHaveBeenCalledTimes(updates);
      fixture.setModels([astra]);
      await vi.advanceTimersByTimeAsync(minute);
      expect(await fixture.readCatalogs()).toEqual({ picker: [astra.id], admission: [astra.id] });
      expect(fixture.listModelsIfRunning).toHaveBeenCalledTimes(2);
    } finally {
      await fixture.registry.close();
      vi.useRealTimers();
    }
  });

  it.each(["before", "after"])("keeps saved provider rows when a heartbeat completes %s fallback publication", async (order) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const provider = { id: "mathos", name: "MathOS", baseUrl: "http://127.0.0.1:18080/v1", models: ["old"] };
    const fixture = await createFixture([provider]);
    try {
      await vi.advanceTimersByTimeAsync(hour - minute);
      const heartbeat = Promise.withResolvers<BackendModelOption[]>();
      fixture.listModelsIfRunning.mockReturnValueOnce(heartbeat.promise);
      const endpoint = Promise.withResolvers<Response>();
      fixture.providerFetch.mockReturnValueOnce(endpoint.promise);
      fixture.listModels.mockRejectedValueOnce(new Error("model/list unavailable"));
      provider.models = ["saved"];
      const publication = fixture.registry.applyCodexModelProviderConfigChange();
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.providerFetch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(minute);
      expect(fixture.listModelsIfRunning).toHaveBeenCalledOnce();
      if (order === "before") {
        heartbeat.resolve([astra]);
        await vi.advanceTimersByTimeAsync(0);
      }
      endpoint.resolve(Response.json({ data: [{ id: "discovered" }] }));
      await publication;
      if (order === "after") {
        heartbeat.resolve([{ id: "superseded" }]);
        await vi.advanceTimersByTimeAsync(0);
      }
      const saved = ["@mathos/saved", "@mathos/discovered"];
      const expected = [order === "before" ? astra.id : sol.id, ...saved];
      expect(await fixture.readCatalogs()).toEqual({ picker: expected, admission: expected });
      // The endpoint alone cannot make the first-party catalog fresh.
      fixture.setModels([astra]);
      await vi.advanceTimersByTimeAsync(minute);
      expect(await fixture.readCatalogs()).toEqual({ picker: [astra.id, ...saved], admission: [astra.id, ...saved] });
      expect(fixture.listModelsIfRunning).toHaveBeenCalledTimes(order === "before" ? 1 : 2);
      expect(fixture.listModels).toHaveBeenCalledTimes(2);
      expect(fixture.providerFetch).toHaveBeenCalledTimes(2);
    } finally {
      await fixture.registry.close();
      vi.useRealTimers();
    }
  });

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
