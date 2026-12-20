import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BackendModelOption,
  BackendSummary,
  CodexModelProviderCatalogState,
} from "@pwragent/shared/contracts/backend";
import type {
  CodexModelProviderImportScan,
  CodexModelProviderSettings,
  CodexModelProviderTestResult,
  DesktopCodexModelProvider,
} from "@pwragent/shared/codex-model-providers";
import { CODEX_MODEL_PROVIDER_LIMIT, isValidCodexModelProviderId, usesPortableCodexToolDiscovery } from "@pwragent/shared/codex-model-providers";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../../lib/desktop-api";
import { chooseSelectOption } from "../../../test/select";
import {
  checkLabelContentNameMatch,
  checkNoNestedInteractive,
} from "../../../test/ui-interaction-invariants";
import {
  ModelProvidersSettings,
  slugifyProviderId,
} from "../CodexModelProvidersSettings";
import { describeProviderDefaultsStrip } from "../ModelsSettings";

afterEach(cleanup);

const refuseless: DesktopCodexModelProvider = {
  id: "refuseless",
  name: "Refuseless",
  baseUrl: "https://api.refuseless.example/v1",
  models: ["glm-5.3-abliterated"],
  rates: [{ model: "glm-5.3-abliterated", inputPerMillion: 2, outputPerMillion: 3, cachedInputPerMillion: 0.35 }],
  hasApiKey: true,
};

function renderSettings(
  providers: DesktopCodexModelProvider[] = [],
  scan?: CodexModelProviderImportScan,
  backends?: BackendSummary[],
  snapshot?: DesktopSettingsSnapshot,
  health?: { peers: unknown[]; outpostModelProxies: unknown[] },
  harness: "codex" | "opencode" = "codex",
) {
  const onSave = vi.fn(async (_providers: CodexModelProviderSettings[]) => true);
  const onRefresh = vi.fn(async () => undefined);
  const onRefreshCatalogs = vi.fn(async () => undefined);
  const setCodexModelProviderApiKey = vi.fn(async ({ providerId }: { providerId: string }) => ({ providerId, hasApiKey: true }));
  const createApiKey = vi.fn(async (req: { name: string }) => ({
    key: {
      id: "ak_codex000001",
      provider: "custom" as const,
      name: req.name,
      fingerprint: "sk-t…test",
      valueSha256Prefix: "01234567",
      allowedFeatures: ["codex_model_provider" as const],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      secretStored: true,
      boundFeatures: [],
    },
    snapshot: snapshot ?? ({
      secretStorage: { available: true, backend: "safeStorage", encrypted: true },
      apiKeys: {
        keys: [{
          id: "ak_codex000001",
          provider: "custom",
          name: req.name,
          fingerprint: "sk-t…test",
          valueSha256Prefix: "01234567",
          allowedFeatures: ["codex_model_provider"],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          secretStored: true,
          boundFeatures: [],
        }],
        legacySlots: {
          audioTranscription: false,
          openaiDecisions: false,
          decisionJev: false,
          decisionLocal: false,
          researchMathos: false,
          codexModelProviderIds: [],
        },
      },
      models: { codex: { providers } },
    } as unknown as DesktopSettingsSnapshot),
  }));
  const testCodexModelProvider = vi.fn(async (): Promise<CodexModelProviderTestResult> => ({
    models: { ok: true, count: 4 },
    responses: { ok: false, model: "glm-5.3-abliterated", error: "HTTP 404" },
    latencyMs: 120,
  }));
  const scanCodexModelProviderImports = vi.fn(async () => scan ?? { candidates: [], skipped: [] });
  const desktopApi = {
    readFederationHealth: async () => ({ health: health ?? { peers: [
      { id: "sibling", label: "Relayed runner", canRevoke: false, status: "connected", host: { outpost: { kind: "outpost" } } },
      { id: "outpost", label: "Build runner", canRevoke: true, status: "connected", host: { outpost: { kind: "outpost" } } },
    ] } }),
    setCodexModelProviderApiKey,
    createApiKey,
    testCodexModelProvider,
    ...(scan ? { scanCodexModelProviderImports } : {}),
  } as unknown as DesktopApi;
  const view = (current: DesktopCodexModelProvider[]) => (
    <ModelProvidersSettings
      harness={harness}
      backends={backends}
      desktopApi={desktopApi}
      snapshot={snapshot}
      providers={current}
      saving={false}
      onRefresh={onRefresh}
      onRefreshCatalogs={onRefreshCatalogs}
      onSave={onSave}
    />
  );
  const { rerender } = render(view(providers));
  return {
    /** The owner's list changing under an open form. */
    setProviders: (next: DesktopCodexModelProvider[]) => rerender(view(next)),
    onSave,
    onRefresh,
    onRefreshCatalogs,
    setCodexModelProviderApiKey,
    createApiKey,
    testCodexModelProvider,
    scanCodexModelProviderImports,
  };
}

it("saves selected Outposts with a Codex provider and never exposes a managed endpoint for editing", async () => {
  const snapshot = { federation: { memberRole: { value: "full" } } } as DesktopSettingsSnapshot;
  const { onSave } = renderSettings([refuseless, {
    ...refuseless, id: "managed", name: "Managed", managedByGateway: "gateway", baseUrl: "http://egress/secret/v1",
  }], undefined, undefined, snapshot);
  expect(screen.queryByText(/secret/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  fireEvent.click(screen.getByText("Selected"));
  fireEvent.click(await screen.findByRole("switch", { name: /Build runner/ }));
  fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
  await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.any(Array), [
    expect.objectContaining({ codexProviderId: "refuseless", authorizedPeerId: "outpost", upstreamUrl: "" }),
  ]));
});

it.each(["codex", "opencode"] as const)("locks the captured Outpost grant during a %s provider save", async (harness) => {
  const snapshot = { federation: { memberRole: { value: "full" } } } as DesktopSettingsSnapshot;
  const { onSave } = renderSettings([refuseless], undefined, undefined, snapshot, undefined, harness);
  const save = Promise.withResolvers<boolean>();
  onSave.mockReturnValueOnce(save.promise);
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  const sharing = screen.getByRole("radiogroup", { name: "Share with Outposts" });
  const radios = within(sharing).getAllByRole("radio");
  fireEvent.click(within(sharing).getByRole("radio", { name: "Selected" }));
  const outpost = await screen.findByRole("switch", { name: /Build runner/ });
  fireEvent.click(outpost);
  for (const control of [...radios, outpost]) expect(control).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
  try {
    expect(onSave).toHaveBeenCalledExactlyOnceWith(expect.any(Array), [
      expect.objectContaining({ codexProviderId: refuseless.id, authorizedPeerId: "outpost" }),
    ]);
    for (const radio of radios) expect.soft(radio).toBeDisabled();
    expect.soft(outpost).toBeDisabled();
  } finally {
    await act(async () => save.resolve(false));
  }
  for (const control of [...radios, outpost]) expect(control).toBeEnabled();
  expect(outpost).toHaveAttribute("aria-checked", "true");
});

it("does not clear a legacy key if sharing fails validation", async () => {
  const snapshot = { federation: { memberRole: { value: "full" } } } as DesktopSettingsSnapshot;
  const { onSave, setCodexModelProviderApiKey } = renderSettings([refuseless], undefined, undefined, snapshot);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Edit" })); });
  await chooseSelectOption(screen.getByRole("combobox", { name: "API key" }), "None");
  fireEvent.click(screen.getByText("Selected"));
  await screen.findByRole("switch", { name: /Build runner/ });
  fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
  expect(await screen.findByText(/Select at least one Outpost/)).toBeInTheDocument();
  expect(setCodexModelProviderApiKey).not.toHaveBeenCalled();
  expect(onSave).not.toHaveBeenCalled();
});

it.each([8, 16, 32])("indexes the roster and provisioning states once for %i enrolled peers", async (size) => {
  let grantReads = 0;
  let peerReads = 0;
  const ids = Array.from({ length: size }, (_, index) => `worker-${index}`);
  const snapshot = { federation: {
    memberRole: { value: "full" },
    outpostModelProxies: [{ id: "shared", codexProviderId: refuseless.id, allOutposts: true }],
  } } as DesktopSettingsSnapshot;
  renderSettings([refuseless], undefined, undefined, snapshot, {
    peers: ids.map((id) => ({
      get id() { peerReads++; return id; },
      label: id, canRevoke: true, status: "connected", host: { outpost: { kind: "outpost" } },
    })),
    outpostModelProxies: ids.map((authorizedPeerId) => ({
      get id() { grantReads++; return "shared"; },
      authorizedPeerId, provisioning: "synced",
    })),
  });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Edit" })); });
  expect(screen.getAllByText("Synced")).toHaveLength(size);
  expect.soft(grantReads).toBeLessThanOrEqual(size);
  expect(peerReads).toBeLessThanOrEqual(4 * size);
});

it("offers only directly enrolled Outposts for automatic sharing", async () => {
  const snapshot = { federation: { memberRole: { value: "full" } } } as DesktopSettingsSnapshot;
  renderSettings([refuseless], undefined, undefined, snapshot);
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  for (const mode of ["All enrolled", "Selected"]) {
    fireEvent.click(screen.getByText(mode));
    expect(await screen.findByRole("switch", { name: /Build runner/ })).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: /Relayed runner/ })).toBeNull();
    // The sibling stays visible, with why it can't be chosen and no control to try.
    expect(screen.getByText("Relayed runner")).toBeInTheDocument();
    expect(screen.getByText("Enrolled on your gateway. Share from there.")).toBeInTheDocument();
  }
});

const mathos: DesktopCodexModelProvider = {
  id: "mathos",
  name: "MathOS",
  baseUrl: "https://mathos.example/v1",
  hasApiKey: true,
};

it("lets the operator verify portable discovery, save it with native support false, and use normal provider settings", async () => {
  const { testCodexModelProvider, onSave } = renderSettings([{ ...refuseless, modelMetadata: [{ id: "glm-5.3-abliterated", supportsSearchTool: false }] }]);
  testCodexModelProvider.mockResolvedValue({
    models: { ok: true, count: 1 }, responses: { ok: true, model: "glm-5.3-abliterated" },
    discovery: { ok: false, model: "glm-5.3-abliterated", requests: 1, error: "Native search unsupported" },
    portableDiscovery: { ok: true, model: "glm-5.3-abliterated", requests: 3 },
  } as never);
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  fireEvent.click(screen.getByRole("combobox", { name: "Tool discovery" }));
  fireEvent.click(screen.getByRole("option", { name: "Portable" }));
  fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
  expect(onSave).not.toHaveBeenCalled();
  await screen.findByText(/verify portable discovery before saving/);
  fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
  await screen.findByText(/Verified through Codex for glm-5.3-abliterated/);
  fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
  await waitFor(() => expect(onSave).toHaveBeenCalledWith([expect.objectContaining({
    toolDiscovery: "portable", modelMetadata: [{ id: "glm-5.3-abliterated", supportsSearchTool: false, supportsPortableDiscovery: true }],
  })]));
});

// The runtime defaults every non-Bonsai provider to portable discovery unless
// native tool_search is verified for every known model, and the test then
// runs the portable fixture, so the row label and cost disclosure follow that.
it.each<[string, Partial<DesktopCodexModelProvider>, string, RegExp]>([
  ["a default provider without native search", { modelMetadata: [{ id: "glm-5.3-abliterated", supportsSearchTool: false }] },
    "Portable discovery (default, not verified)", /up to ten short \/responses requests and one \/chat\/completions request, .*When native tool discovery is unsupported, it also runs a read-only fixture through Codex/],
  ["a default provider with untested models", {},
    "Portable discovery (default, not verified)", /up to ten short/],
  ["a default provider whose portable fixture passed", { modelMetadata: [{ id: "glm-5.3-abliterated", supportsSearchTool: false, supportsPortableDiscovery: true }] },
    "Portable discovery verified (default)", /up to ten short/],
  ["a provider with native search on every model", { modelMetadata: [{ id: "glm-5.3-abliterated", supportsSearchTool: true }] },
    "Tool discovery enabled", /up to ten short/],
  ["an explicit Portable provider", { toolDiscovery: "portable", modelMetadata: [{ id: "glm-5.3-abliterated", supportsPortableDiscovery: false }] },
    "Portable discovery not verified", /up to ten short.*It also runs a read-only fixture through Codex/],
  ["a Bonsai provider", { compatibility: "bonsai" },
    "Tool discovery enabled", /up to five short requests/],
])("labels tool discovery and the test cost for %s", async (_name, patch, label, disclosure) => {
  renderSettings([{ ...refuseless, ...patch }]);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Edit" })); });
  expect(screen.getByText(new RegExp(`· ${label.replace(/[()]/g, "\\$&")}$`))).toBeInTheDocument();
  expect(screen.queryByText(/Tool discovery not enabled/)).toBeNull();
  expect(screen.getByText(/The test reads \/models/).textContent).toMatch(disclosure);
});

// The runtime decides from the saved provider alone, so a model the endpoint
// lists without saved metadata must not flip the label away from that decision.
it("labels discovery by the saved provider's routing, not by unsaved listed models", async () => {
  const saved: DesktopCodexModelProvider = {
    ...mathos,
    modelMetadata: [{ id: "deepseek-v4.1-flash", supportsSearchTool: true }],
  };
  expect(usesPortableCodexToolDiscovery(saved)).toBe(false);
  renderSettings([saved], undefined, [codexSummary([
    mathosModel("deepseek-v4.1-flash"),
    mathosModel("mistral-large-4-0"),
  ])]);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Edit" })); });
  const table = screen.getByRole("table", { name: "Provider models" });
  expect(within(table).getAllByText(/· Tool discovery enabled$/)).toHaveLength(2);
  expect(within(table).queryByText(/Portable discovery/)).toBeNull();
});

/** The owner's Codex summary after it read MathOS's `GET /models`. */
function codexSummary(
  models: BackendModelOption[],
  state: Partial<CodexModelProviderCatalogState> = {},
): BackendSummary {
  return {
    kind: "codex",
    launchpadOptions: { models },
    codexModelProviders: [{
      id: "mathos",
      name: "MathOS",
      status: "ready",
      listedCount: 0,
      discoveredCount: models.length,
      readAt: Date.now() - 3 * 60_000,
      ...state,
    }],
  } as unknown as BackendSummary;
}

function mathosModel(id: string, extra: Partial<BackendModelOption> = {}): BackendModelOption {
  return { id: `@mathos/${id}`, providerId: "mathos", providerLabel: "MathOS", supportsReasoning: false, ...extra };
}

const bonsaiSource = { label: "bonsai", configPath: "/home/me/.codex/profiles/bonsai/config.toml" };

const importScan: CodexModelProviderImportScan = {
  candidates: [
    {
      sourceId: "gpu",
      name: "Local Responses",
      baseUrl: "http://127.0.0.1:8080/v1",
      models: ["local-model"],
      local: true,
      needsApiKey: false,
      notes: [],
      sources: [bonsaiSource],
    },
    {
      sourceId: "refuseless",
      name: "Refuseless",
      baseUrl: "https://api.refuseless.example/v1",
      models: [],
      local: false,
      needsApiKey: true,
      apiKeyEnv: "REFUSELESS_API_KEY",
      notes: [],
      sources: [{ label: "Codex home", configPath: "/home/me/.codex/config.toml" }],
    },
  ],
  skipped: [{
    sourceId: "legacy",
    name: "Legacy chat",
    reason: "It uses wire_api = \"chat\". Codex 0.164 and later speak only the Responses API.",
    sources: [bonsaiSource],
  }],
};

describe("CodexModelProvidersSettings", () => {
  it("edits a provider context cap while retaining advertised capabilities and neighboring providers", async () => {
    const configured = { ...refuseless, contextWindowCap: 65536,
      modelMetadata: [{ id: "glm-5.3-abliterated", contextWindow: 1048576, supportsSearchTool: true }] };
    const { onSave } = renderSettings([configured, mathos]);
    fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]);
    expect(screen.getByLabelText("Context cap (tokens)")).toHaveValue("65536");
    expect(screen.getByText(/1,048,576 tokens advertised/u)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Context cap (tokens)"), { target: { value: "32768" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave.mock.calls[0][0]).toEqual([
      expect.objectContaining({ contextWindowCap: 32768, modelMetadata: configured.modelMetadata }),
      expect.not.objectContaining({ contextWindowCap: expect.anything() }),
    ]);
  });

  it.each(["", "65536.5", "0", "2000001"])("handles a cleared or invalid context cap %j without replacing discovery metadata", async (value) => {
    const { onSave } = renderSettings([{ ...refuseless, contextWindowCap: 65536 }]);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Context cap (tokens)"), { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
    if (value === "") {
      await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
      expect(onSave.mock.calls[0][0][0]).not.toHaveProperty("contextWindowCap");
    } else {
      expect(onSave).not.toHaveBeenCalled();
      expect(await screen.findByText("Context cap must be a whole number from 1,024 to 2,000,000 tokens.")).toBeInTheDocument();
    }
  });

  it("adds a provider with a key, models and rates, storing the key first", async () => {
    const { onSave, createApiKey } = renderSettings();
    fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
    fireEvent.click(screen.getByRole("button", { name: "Full editor" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Provider name" }), { target: { value: "Refuseless" } });
    expect(screen.getByRole("textbox", { name: "Provider ID" })).toHaveValue("refuseless");
    fireEvent.change(screen.getByRole("textbox", { name: "Base URL" }), { target: { value: "https://api.refuseless.example/v1/" } });
    fireEvent.click(screen.getByRole("button", { name: "+ Add key" }));
    fireEvent.change(screen.getByLabelText("API key", { selector: "input" }), { target: { value: "sk-test-codex-provider-0001" } });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(createApiKey).toHaveBeenCalled());
    fireEvent.change(screen.getByRole("textbox", { name: "Model id to add" }), { target: { value: "glm-5.3-abliterated" } });
    fireEvent.click(screen.getByRole("button", { name: "Add model" }));
    fireEvent.change(screen.getByRole("textbox", { name: "glm-5.3-abliterated input rate" }), { target: { value: "2" } });
    fireEvent.change(screen.getByRole("textbox", { name: "glm-5.3-abliterated output rate" }), { target: { value: "$3" } });
    fireEvent.click(screen.getByRole("button", { name: "Add and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave).toHaveBeenCalledWith([{
      id: "refuseless",
      name: "Refuseless",
      baseUrl: "https://api.refuseless.example/v1",
      models: ["glm-5.3-abliterated"],
      harnesses: ["codex"],
      rates: [{ model: "glm-5.3-abliterated", inputPerMillion: 2, outputPerMillion: 3 }],
      apiKeyId: "ak_codex000001",
    }]);
  });

  it("refuses a reserved id before writing anything", () => {
    const { onSave } = renderSettings();
    fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
    fireEvent.click(screen.getByRole("button", { name: "Full editor" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Provider ID" }), { target: { value: "openai" } });
    expect(screen.getByText(/"openai" is reserved/u)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add and reconnect" })).toBeDisabled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("shows a legacy stored key and clears it on Save when switched to None", async () => {
    const { onSave, setCodexModelProviderApiKey } = renderSettings([refuseless]);
    fireEvent.click(within(screen.getByRole("group", { name: "Codex model providers" })).getByRole("button", { name: "Edit" }));
    const keyPicker = screen.getByRole("combobox", { name: "API key" });
    expect(keyPicker).toHaveTextContent("Legacy Refuseless key");

    await chooseSelectOption(keyPicker, "None");
    fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(setCodexModelProviderApiKey).toHaveBeenCalledWith({ providerId: "refuseless" });
  });

  it("unbinds a named key when the provider base URL changes origin", async () => {
    const snap = {
      secretStorage: { available: true, backend: "safeStorage", encrypted: true },
      apiKeys: {
        keys: [{
          id: "ak_codex000001",
          provider: "custom",
          name: "Alpha Key",
          fingerprint: "sk-a…1234",
          valueSha256Prefix: "01234567",
          allowedFeatures: ["codex_model_provider"],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          secretStored: true,
          boundFeatures: [],
        }],
        legacySlots: {
          audioTranscription: false,
          openaiDecisions: false,
          decisionJev: false,
          decisionLocal: false,
          researchMathos: false,
          codexModelProviderIds: [],
        },
      },
      models: { codex: { providers: [] } },
    } as unknown as DesktopSettingsSnapshot;
    const { onSave } = renderSettings([{ ...refuseless, apiKeyId: "ak_codex000001" }], undefined, undefined, snap);
    fireEvent.click(within(screen.getByRole("group", { name: "Codex model providers" })).getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("combobox", { name: "API key" })).toHaveTextContent("Alpha Key · sk-a…1234");
    fireEvent.change(screen.getByRole("textbox", { name: "Base URL" }), { target: { value: "https://api.other-host.example/v1" } });
    expect(screen.getByText(/Endpoint origin changed/)).toBeInTheDocument();
    // Selecting a new key for the new origin and then editing the path on that same origin keeps the new key.
    await chooseSelectOption(screen.getByRole("combobox", { name: "API key" }), "Alpha Key · sk-a…1234");
    fireEvent.change(screen.getByRole("textbox", { name: "Base URL" }), { target: { value: "https://api.other-host.example/v2" } });
    expect(screen.getByRole("combobox", { name: "API key" })).toHaveTextContent("Alpha Key · sk-a…1234");
    expect(screen.queryByText(/Endpoint origin changed/)).not.toBeInTheDocument();

    // Switching back to None and testing connection sends useStoredApiKey: false.
    await chooseSelectOption(screen.getByRole("combobox", { name: "API key" }), "None");
    fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0]?.[0]?.[0]?.apiKeyId).toBeUndefined();
  });

  it("passes useStoredApiKey: false when testing after clearing a saved named key to None", async () => {
    const snap = {
      secretStorage: { available: true, backend: "safeStorage", encrypted: true },
      apiKeys: {
        keys: [{
          id: "ak_codex000001",
          provider: "custom",
          name: "Alpha Key",
          fingerprint: "sk-a…1234",
          valueSha256Prefix: "01234567",
          allowedFeatures: ["codex_model_provider"],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          secretStored: true,
          boundFeatures: [],
        }],
        legacySlots: {
          audioTranscription: false,
          openaiDecisions: false,
          decisionJev: false,
          decisionLocal: false,
          researchMathos: false,
          codexModelProviderIds: [],
        },
      },
      models: { codex: { providers: [] } },
    } as unknown as DesktopSettingsSnapshot;
    const { testCodexModelProvider } = renderSettings(
      [{ ...refuseless, hasApiKey: true, apiKeyId: "ak_codex000001" }],
      undefined,
      undefined,
      snap,
    );
    fireEvent.click(within(screen.getByRole("group", { name: "Codex model providers" })).getByRole("button", { name: "Edit" }));
    await chooseSelectOption(screen.getByRole("combobox", { name: "API key" }), "None");
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(testCodexModelProvider).toHaveBeenCalled());
    const call = (testCodexModelProvider.mock.calls as unknown as [{ apiKeyId?: string; useStoredApiKey?: boolean }][])[0]?.[0];
    expect(call?.apiKeyId).toBeUndefined();
    expect(call?.useStoredApiKey).toBe(false);
  });

  it("edits a provider without changing its id and keeps its stored key", async () => {
    const { onSave, setCodexModelProviderApiKey } = renderSettings([refuseless]);
    const list = screen.getByRole("group", { name: "Codex model providers" });
    expect(within(list).getByText("Refuseless")).toBeInTheDocument();
    fireEvent.click(within(list).getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("textbox", { name: "Provider ID" })).toHaveAttribute("readonly");
    fireEvent.change(screen.getByRole("textbox", { name: "Provider name" }), { target: { value: "Refuseless AI" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const { hasApiKey: _hasApiKey, ...saved } = refuseless;
    expect(onSave).toHaveBeenCalledWith([{ ...saved, name: "Refuseless AI" }]);
    expect(setCodexModelProviderApiKey).not.toHaveBeenCalled();
  });

  // Rule: a provider's form opens in that provider's own card, directly under
  // its row, so no other provider row sits between the Edit pressed and the
  // form it opened. Checked for every row of every list size up to the four a
  // Settings pane plausibly shows; a new provider's form comes after them all.
  it("opens each provider's form in its own card, right under the row whose Edit was pressed", () => {
    const providers = ["Alpha", "Bravo", "Charlie", "Delta"].map((name): DesktopCodexModelProvider => ({
      id: name.toLowerCase(),
      name,
      baseUrl: `https://${name.toLowerCase()}.example/v1`,
      hasApiKey: false,
    }));
    const follows = (a: Element, b: Element) =>
      Boolean(b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);
    for (let count = 1; count <= providers.length; count += 1) {
      const listed = providers.slice(0, count);
      for (const [index, provider] of listed.entries()) {
        renderSettings(listed);
        const list = screen.getByRole("group", { name: "Codex model providers" });
        const rowOf = (name: string) => within(list).getByText(name).closest(".settings-pathrow")!;
        fireEvent.click(within(rowOf(provider.name) as HTMLElement).getByRole("button", { name: "Edit" }));
        const form = screen.getByRole("group", { name: `Edit ${provider.name}` });
        const row = rowOf(provider.name);
        expect(form.closest(".codex-provider-card"), `${index + 1} of ${count}`).toBe(row.parentElement);
        expect(follows(form, row)).toBe(true);
        for (const other of listed.filter((entry) => entry !== provider)) {
          const otherRow = rowOf(other.name);
          // Before the edited row means before the form; after it means after.
          expect(follows(form, otherRow), `${other.name} vs ${provider.name}`).toBe(follows(row, otherRow));
        }
        expect(screen.getByRole("textbox", { name: "Provider name" })).toHaveFocus();
        cleanup();
      }
      renderSettings(listed);
      fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
      fireEvent.click(screen.getByRole("button", { name: "Full editor" }));
      const form = screen.getByRole("group", { name: "Add model provider" });
      const list = screen.getByRole("group", { name: "Codex model providers" });
      for (const entry of listed) {
        expect(follows(form, within(list).getByText(entry.name).closest(".settings-pathrow")!)).toBe(true);
      }
      expect(form.closest(".codex-provider-card")).not.toBeNull();
      cleanup();
    }
  });

  // Rule: while a form is open, it is on screen. An open draft disables every
  // Edit and hides Add, so a form with nowhere to render strands the pane.
  it("keeps an open form on screen after its provider leaves the list", () => {
    const { setProviders } = renderSettings([refuseless, mathos]);
    fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]!);
    // A removal whose key cleanup failed, or another window's edit.
    setProviders([mathos]);
    const form = screen.getByRole("group", { name: "Edit refuseless" });
    expect(form.closest(".codex-provider-card")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Add provider" })).toBeInTheDocument();
  });

  it("keeps Save, Cancel and Remove together in the form's sticky bar", () => {
    renderSettings([refuseless]);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const bar = screen.getByRole("button", { name: "Save and reconnect" }).closest(".codex-provider-editor__footer");
    expect(bar).not.toBeNull();
    for (const name of ["Cancel", "Remove provider"]) {
      expect(screen.getByRole("button", { name }).closest(".codex-provider-editor__footer")).toBe(bar);
    }
  });

  it("removes a provider and its key", async () => {
    const { onSave, setCodexModelProviderApiKey } = renderSettings([refuseless]);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove provider" }));
    await waitFor(() => expect(setCodexModelProviderApiKey).toHaveBeenCalledWith({ providerId: "refuseless" }));
    expect(onSave).toHaveBeenCalledWith([]);
  });

  it("reports a Responses API failure from the connection test", async () => {
    const { testCodexModelProvider } = renderSettings([refuseless]);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(testCodexModelProvider).toHaveBeenCalled());
    expect(await screen.findByText(/4 models · 120 ms/u)).toBeInTheDocument();
    expect(screen.getByText(/Codex needs Responses API compatibility/u)).toBeInTheDocument();
    expect(screen.getByText(/A passing check does not validate a full PwrAgent turn/u)).toBeInTheDocument();
  });

  it.each([true, false])("saves execution metadata for the chosen test model without changing the offered model list (discovery %s)", async (supported) => {
    const { onSave, testCodexModelProvider } = renderSettings([mathos], undefined, [codexSummary([
      mathosModel("other"), mathosModel("kimi"),
    ])]);
    testCodexModelProvider.mockImplementation(async () => ({
      models: { ok: true, count: 1, items: [{ id: "kimi", contextWindow: 262144, reasoningEfforts: ["low", "high"] }] },
      responses: { ok: true, model: "kimi", error: "" }, latencyMs: 1,
      discovery: { ok: supported, model: "kimi", requests: 3, ...(supported ? {} : { error: "Native search is unavailable" }) },
    }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Model to test" }));
    fireEvent.click(screen.getByRole("option", { name: "kimi" }));
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(testCodexModelProvider).toHaveBeenCalledWith({ provider: expect.objectContaining({ models: ["kimi"] }) }));
    await screen.findByText(supported ? "Verified for kimi" : "Native search is unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith([expect.objectContaining({ modelMetadata: [{
      id: "kimi", contextWindow: 262144, reasoningEfforts: ["low", "high"], supportsSearchTool: supported,
    }] })]));
    expect(onSave).toHaveBeenCalledWith([expect.not.objectContaining({ models: ["kimi"] })]);
  });

  it.each(["Base URL", "API key"])("ignores late metadata from a test after changing %s", async (field) => {
    const { onSave, testCodexModelProvider } = renderSettings([mathos]);
    let complete!: () => void;
    const result = { models: { ok: true, count: 1, items: [{ id: "kimi", contextWindow: 262144 }] },
      responses: { ok: true, model: "kimi", error: "" }, latencyMs: 1,
      discovery: { ok: true, model: "kimi", requests: 3 } };
    testCodexModelProvider.mockImplementation(async () => await new Promise((resolve) => { complete = () => resolve(result); }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    if (field === "Base URL") {
      fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "https://other.example/v1" } });
    } else {
      await chooseSelectOption(screen.getByRole("combobox", { name: "API key" }), "None");
    }
    await act(async () => { complete(); });
    expect(screen.queryByText("Verified for kimi")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith([expect.not.objectContaining({ modelMetadata: expect.anything() })]));
  });

  it("offers the providers Codex config files define and imports one into the form", async () => {
    const { onSave, setCodexModelProviderApiKey } = renderSettings([], importScan);
    const imports = await screen.findByRole("group", { name: "Providers in Codex config files" });
    expect(within(imports).getByText("Local Responses")).toBeInTheDocument();
    expect(within(imports).getByText(/Legacy chat/u)).toBeInTheDocument();
    expect(within(imports).getByText(/wire_api = "chat"/u)).toBeInTheDocument();
    fireEvent.click(within(imports).getByRole("button", { name: "Import Local Responses" }));
    expect(screen.queryByRole("group", { name: "Providers in Codex config files" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Provider name" })).toHaveValue("Local Responses");
    expect(screen.getByRole("textbox", { name: "Provider ID" })).toHaveValue("gpu");
    expect(screen.getByRole("textbox", { name: "Base URL" })).toHaveValue("http://127.0.0.1:8080/v1");
    expect(within(screen.getByRole("table", { name: "Provider models" })).getByText("local-model")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Runs locally" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByLabelText("API key")).toHaveValue("");
    expect(screen.getByText(/Imported from \/home\/me\/\.codex\/profiles\/bonsai\/config\.toml/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave).toHaveBeenCalledWith([{
      id: "gpu",
      name: "Local Responses",
      baseUrl: "http://127.0.0.1:8080/v1",
      models: ["local-model"],
      local: true,
    }]);
    expect(setCodexModelProviderApiKey).not.toHaveBeenCalled();
  });

  it("explains an unsupported Bonsai import without offering an import action, even if it was already added", async () => {
    const baseUrl = "http://127.0.0.1:18080/v1";
    const { onSave } = renderSettings([{ id: "bonsai", name: "Bonsai", baseUrl, hasApiKey: false }], {
      candidates: [],
      skipped: [{
        sourceId: "bonsai",
        name: "PrismML Bonsai (local)",
        baseUrl,
        reason: "Import cannot preserve its Responses compatibility bridge, model catalog, context limits, feature restrictions, or custom launcher. Keep using its working PwrAgent profile.",
        sources: [bonsaiSource],
      }],
    });
    const skipped = await screen.findByRole("list", { name: "Not importable" });
    expect(within(skipped).getByText(/Responses compatibility bridge/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Import PrismML Bonsai (local)" })).not.toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("preserves Bonsai's isolated compatibility and catalog when importing and editing", async () => {
    const candidate = {
      ...importScan.candidates[0], sourceId: "bonsai", name: "Bonsai", models: ["Bonsai.gguf"],
      compatibility: "bonsai" as const, catalogPath: "/profiles/bonsai/models.json",
      notes: ["Uses an isolated Codex runtime and Responses bridge."],
    };
    const { onSave } = renderSettings([], { candidates: [candidate], skipped: [] });
    fireEvent.click(await screen.findByRole("button", { name: "Import Bonsai" }));
    expect(screen.getByText(/isolated Codex runtime and Responses bridge/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith([expect.objectContaining({
      compatibility: "bonsai", catalogPath: "/profiles/bonsai/models.json",
    })]));
  });

  it.each(["cached", "tested", "import"])("saves and tests the discovered Bonsai alias after removing the old added path (%s)", async (source) => {
    const provider: DesktopCodexModelProvider = {
      id: "bonsai", name: "Bonsai", baseUrl: "http://127.0.0.1:18080/v1", hasApiKey: false,
      models: ["/models/Bonsai.gguf"], compatibility: "bonsai", catalogPath: "/profiles/bonsai/models.json",
    };
    const summary = codexSummary([
      { id: "@bonsai//models/Bonsai.gguf", providerId: "bonsai", supportsReasoning: false },
      { id: "@bonsai/bonsai2-27b", providerId: "bonsai", supportsReasoning: false },
    ], { id: "bonsai", name: "Bonsai", listedCount: 1, discoveredCount: 1 });
    const candidate = { ...importScan.candidates[0], sourceId: "bonsai", name: "Bonsai", models: provider.models!,
      baseUrl: provider.baseUrl, compatibility: "bonsai" as const, catalogPath: provider.catalogPath };
    const { onSave, testCodexModelProvider } = renderSettings(source === "import" ? [] : [provider],
      source === "import" ? { candidates: [candidate], skipped: [] } : undefined, [summary]);
    testCodexModelProvider.mockImplementation(async () => ({
      models: { ok: true, count: 1, items: [{ id: "bonsai2-27b" }] },
      responses: { ok: false, model: "bonsai2-27b", error: "Old catalog identity" }, latencyMs: 1,
    }));
    fireEvent.click(await screen.findByRole("button", { name: source === "import" ? "Import Bonsai" : "Edit" }));
    if (source !== "cached") {
      fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
      await screen.findByText("1 model from GET /models · from this test");
      testCodexModelProvider.mockClear();
    }
    fireEvent.click(screen.getByRole("button", { name: "Remove /models/Bonsai.gguf" }));
    expect(within(screen.getByRole("table", { name: "Provider models" })).getByText("bonsai2-27b")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(testCodexModelProvider).toHaveBeenCalledWith({ provider: expect.objectContaining({
      models: ["bonsai2-27b"], compatibility: "bonsai", catalogPath: provider.catalogPath,
    }) }));
    fireEvent.click(screen.getByRole("button", { name: source === "import" ? "Add and reconnect" : "Save and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith([expect.objectContaining({
      models: ["bonsai2-27b"], compatibility: "bonsai", catalogPath: provider.catalogPath,
    })]));
  });

  // Rule: endpoint model listings never opt a generic draft into the Bonsai
  // bridge. Check both catalog sources and every alias position for up to two
  // models, including a single advertised alias without compatibility proof.
  it("preserves generic execution when discovery advertises a Bonsai alias", async () => {
    for (const source of ["cached", "tested"]) {
      for (const ids of [["bonsai2-27b", "other"], ["other", "bonsai2-27b"], ["bonsai2-27b"]]) {
        const provider: DesktopCodexModelProvider = {
          id: "generic", name: "Generic", baseUrl: "http://127.0.0.1:8080/v1", hasApiKey: false,
        };
        const summary = codexSummary(ids.map((id) => ({
          id: `@generic/${id}`, providerId: "generic", supportsReasoning: false,
        })), { id: "generic", name: "Generic" });
        const { onSave, testCodexModelProvider } = renderSettings([provider], undefined, [summary]);
        testCodexModelProvider.mockImplementation(async () => ({
          models: { ok: true, count: ids.length, items: ids.map((id) => ({ id })) },
          responses: { ok: false, model: ids[0], error: "Compatibility not verified" }, latencyMs: 1,
        }));
        fireEvent.click(screen.getByRole("button", { name: "Edit" }));
        fireEvent.change(screen.getByRole("textbox", { name: "Provider name" }), { target: { value: "Generic updated" } });
        fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
        await waitFor(() => expect(testCodexModelProvider).toHaveBeenCalled());
        if (source === "tested") {
          await screen.findByText(`${ids.length} ${ids.length === 1 ? "model" : "models"} from GET /models · from this test`);
          testCodexModelProvider.mockClear();
          fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
          await waitFor(() => expect(testCodexModelProvider).toHaveBeenCalled());
        }
        const tested = (testCodexModelProvider.mock.calls as unknown as [{ provider: DesktopCodexModelProvider }][])[0][0];
        expect(tested.provider.models, `${source}: ${ids}`).toBeUndefined();
        expect(tested.provider.compatibility, `${source}: ${ids}`).toBeUndefined();
        fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
        await waitFor(() => expect(onSave).toHaveBeenCalled());
        const saved = (onSave.mock.calls as unknown as [DesktopCodexModelProvider[]][])[0][0];
        expect(saved[0].models, `${source}: ${ids}`).toBeUndefined();
        expect(saved[0].compatibility, `${source}: ${ids}`).toBeUndefined();
        cleanup();
      }
    }
  });

  it("asks for the key an imported provider needs and binds a named vault key", async () => {
    const { onSave, createApiKey } = renderSettings([], importScan);
    fireEvent.click(await screen.findByRole("button", { name: "Import Refuseless" }));
    expect(screen.getByText(/Codex read it from \$REFUSELESS_API_KEY\. Keys are not copied from files/u))
      .toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Runs locally" })).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByRole("button", { name: "+ Add key" }));
    fireEvent.change(screen.getByLabelText("API key", { selector: "input" }), { target: { value: "sk-pasted-imported-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(createApiKey).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Add and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0]?.[0]?.[0]?.apiKeyId).toBe("ak_codex000001");
  });

  it("hides an endpoint that is already a provider and picks a free id", async () => {
    const taken: DesktopCodexModelProvider = {
      id: "gpu",
      name: "Other GPU",
      baseUrl: "http://gpu.lan:8000/v1",
      hasApiKey: false,
    };
    renderSettings([refuseless, taken], importScan);
    const imports = await screen.findByRole("group", { name: "Providers in Codex config files" });
    expect(within(imports).queryByRole("button", { name: "Import Refuseless" })).not.toBeInTheDocument();
    fireEvent.click(within(imports).getByRole("button", { name: "Import Local Responses" }));
    expect(screen.getByRole("textbox", { name: "Provider ID" })).toHaveValue("gpu-2");
  });

  it("lists the models the endpoint returned, with their effort levels, and refreshes them", async () => {
    const { onRefreshCatalogs } = renderSettings([mathos], undefined, [codexSummary([
      mathosModel("deepseek-v4.1-flash", {
        label: "DeepSeek V4.1 Flash",
        supportsReasoning: true,
        reasoningEfforts: ["low", "high", "max", "ultramath"],
        defaultReasoningEffort: "high",
      }),
      mathosModel("mistral-large-4-0", { label: "Mistral Large 4.0" }),
    ])]);
    const list = screen.getByRole("group", { name: "Codex model providers" });
    // The closed row says what the last read found, not only typed ids.
    expect(within(list).getByText("2 models")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByText("2 models from GET /models · read 3m ago")).toBeInTheDocument();
    const table = screen.getByRole("table", { name: "Provider models" });
    expect(within(table).getByText("DeepSeek V4.1 Flash")).toBeInTheDocument();
    expect(within(table).getByLabelText("Effort levels: low, high, max, ultramath; default high")).toBeInTheDocument();
    expect(within(table).getByText("None listed")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(onRefreshCatalogs).toHaveBeenCalledTimes(1));
    expect(onRefreshCatalogs).toHaveBeenCalledWith("mathos");
    onRefreshCatalogs.mockRejectedValueOnce(new Error("The model list was read, but this window could not load it."));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText(/this window could not load it/u)).toBeInTheDocument();
  });

  it("keeps a 2,000-model catalog to 50 rows, finds a model by its words, and prices any of them", async () => {
    const models = Array.from({ length: 2_000 }, (_, index) => mathosModel(`vendor-${index % 40}/model-${index}`));
    models[1_234] = mathosModel("zai-org/glm-5.3", { label: "GLM 5.3" });
    const { onSave } = renderSettings([mathos], undefined, [codexSummary(models, { truncated: true })]);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const table = screen.getByRole("table", { name: "Provider models" });
    expect(within(table).getAllByRole("row")).toHaveLength(51);
    expect(screen.getByText(/Showing 50 of 2,000\. Type to narrow the list\./u)).toBeInTheDocument();
    expect(screen.getByText("2,000 models from GET /models (more not loaded) · read 3m ago")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Find a model" }), { target: { value: "5.3 glm" } });
    const narrowed = screen.getByRole("table", { name: "Provider models" });
    expect(within(narrowed).getAllByRole("row")).toHaveLength(2);
    fireEvent.change(within(narrowed).getByRole("textbox", { name: "zai-org/glm-5.3 input rate" }), { target: { value: "0.6" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Find a model" }), { target: { value: "no such model" } });
    expect(screen.getByText("No models match “no such model”.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    // The model gets a rate without being added to the provider's own list.
    expect(onSave).toHaveBeenCalledWith([{
      id: "mathos",
      name: "MathOS",
      baseUrl: "https://mathos.example/v1",
      rates: [{ model: "zai-org/glm-5.3", inputPerMillion: 0.6 }],
    }]);
  });

  it("shows a new provider's models from its connection test", async () => {
    const { testCodexModelProvider } = renderSettings();
    testCodexModelProvider.mockResolvedValueOnce({
      models: { ok: true, count: 1, items: [{ id: "kimi-k3.1-pro", label: "Kimi K3.1 Pro", reasoningEfforts: ["low", "high"] }] },
      responses: { ok: true, model: "kimi-k3.1-pro" },
      latencyMs: 90,
    } as never);
    fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
    fireEvent.click(screen.getByRole("button", { name: "Full editor" }));
    expect(screen.getByText("Test the connection to read the endpoint's models.")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Provider name" }), { target: { value: "MathOS" } });
    // Typed with a trailing slash, which the test's request drops.
    fireEvent.change(screen.getByRole("textbox", { name: "Base URL" }), { target: { value: "https://mathos.example/v1/" } });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    const table = await screen.findByRole("table", { name: "Provider models" });
    expect(within(table).getByText("Kimi K3.1 Pro")).toBeInTheDocument();
    expect(within(table).getByLabelText("Effort levels: low, high")).toBeInTheDocument();
    expect(screen.getByText("1 model from GET /models · from this test")).toBeInTheDocument();
    // A different URL is not what the test read.
    fireEvent.change(screen.getByRole("textbox", { name: "Base URL" }), { target: { value: "https://other.example/v1" } });
    expect(screen.queryByRole("table", { name: "Provider models" })).not.toBeInTheDocument();
  });

  it("offers only the added models when the endpoint's list is off", () => {
    renderSettings([{ ...mathos, discoverModels: false, models: ["prover-large"] }], undefined, [codexSummary([
      mathosModel("prover-large"),
    ], { status: "off" })]);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByText("Only the models added here are offered.")).toBeInTheDocument();
    const table = screen.getByRole("table", { name: "Provider models" });
    expect(within(table).getByText("prover-large")).toBeInTheDocument();
    expect(within(table).getByText("Added")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
  });

  it("never keeps rows hidden behind a filter that is no longer shown", () => {
    const models = Array.from({ length: 12 }, (_, index) => mathosModel(`model-${index}`));
    renderSettings([{ ...mathos, models: ["prover-large"] }], undefined, [codexSummary(models)]);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Find a model" }), { target: { value: "model-3" } });
    expect(within(screen.getByRole("table", { name: "Provider models" })).getAllByRole("row")).toHaveLength(2);
    // The list goes off: one added model is left, and the filter field goes.
    fireEvent.click(screen.getByRole("switch", { name: "List the endpoint's models" }));
    expect(screen.queryByRole("textbox", { name: "Find a model" })).not.toBeInTheDocument();
    expect(within(screen.getByRole("table", { name: "Provider models" })).getByText("prover-large")).toBeInTheDocument();
  });

  it("does not show the saved URL's models for an edited, untested URL", () => {
    renderSettings([mathos], undefined, [codexSummary([mathosModel("kimi-k3.1-pro")])]);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    // The same endpoint, spelled with a trailing slash, keeps its read.
    fireEvent.change(screen.getByRole("textbox", { name: "Base URL" }), { target: { value: "https://mathos.example/v1/" } });
    expect(screen.getByRole("table", { name: "Provider models" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Base URL" }), { target: { value: "https://other.example/v1" } });
    expect(screen.queryByRole("table", { name: "Provider models" })).not.toBeInTheDocument();
    expect(screen.getByText("Test the connection to read the endpoint's models.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
  });

  it("says a provider saved with its list off has not been read when the list is turned on", () => {
    renderSettings([{ ...mathos, discoverModels: false }], undefined, [codexSummary([], { status: "off" })]);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("switch", { name: "List the endpoint's models" }));
    expect(screen.getByText("Save, or test the connection, to read the endpoint's models.")).toBeInTheDocument();
    expect(screen.queryByText(/0 models from GET \/models/u)).not.toBeInTheDocument();
  });

  it("drops the rate of an added model when it is removed", async () => {
    const { onSave } = renderSettings([refuseless]);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove glm-5.3-abliterated" }));
    fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave).toHaveBeenCalledWith([{ id: "refuseless", name: "Refuseless", baseUrl: "https://api.refuseless.example/v1" }]);
  });

  it("derives an id from a name", () => {
    expect(slugifyProviderId("Refuseless AI")).toBe("refuseless-ai");
    expect(slugifyProviderId("42 Bonsai!")).toBe("bonsai");
  });

  it.each(["Ollama", "LM Studio", "OpenRouter"])("offers a free valid ID for preset %s", (preset) => {
    const taken = ["ollama-2", "lm-studio", "openrouter"];
    renderSettings(taken.map((id) => ({ ...refuseless, id })));
    fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
    fireEvent.click(screen.getByRole("button", { name: preset }));
    const id = screen.getByRole<HTMLInputElement>("textbox", { name: "Provider ID" }).value;
    expect(isValidCodexModelProviderId(id)).toBe(true);
    expect(taken).not.toContain(id);
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
  });

  it.each(["add", "key/ak_mathos01"])("explains capacity for registration action %s", (initialAction) => {
    const providers = Array.from({ length: CODEX_MODEL_PROVIDER_LIMIT }, (_, i) => ({ ...refuseless, id: "host" + i }));
    render(<ModelProvidersSettings harness="all" initialAction={initialAction} providers={providers}
      saving={false} onRefresh={vi.fn()} onSave={vi.fn()} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Remove a provider before adding another");
    expect(screen.getByRole("button", { name: "Add provider" })).toBeDisabled();
  });

  it.each([true, false])("checks a replacement key against untouched grants (allOutposts=%s)", async (allOutposts) => {
    const key = {
      provider: "custom", secretStored: true, boundFeatures: [], fingerprint: "sk-a…1234",
      allowedFeatures: ["codex_model_provider"],
    };
    const snapshot = {
      secretStorage: { available: true, encrypted: true, backend: "safeStorage" },
      apiKeys: {
        keys: [
          { ...key, id: "ak_original01", name: "Original", allowedFeatures: [...key.allowedFeatures, "outpost_model_proxy"] },
          { ...key, id: "ak_replaced01", name: "Replacement" },
        ],
        legacySlots: { codexModelProviderIds: [] },
      },
      federation: {
        memberRole: { value: "full" },
        outpostModelProxies: [{ id: "shared", codexProviderId: refuseless.id, allOutposts, authorizedPeerId: "outpost" }],
      },
    } as unknown as DesktopSettingsSnapshot;
    const { onSave } = renderSettings([{ ...refuseless, apiKeyId: "ak_original01" }], undefined, undefined, snapshot);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Edit" })); });
    await chooseSelectOption(screen.getByRole("combobox", { name: "API key" }), "Replacement · sk-a…1234");
    fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(/Allow Outpost model proxies/);
    fireEvent.click(screen.getByRole("radio", { name: "Off" }));
    fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith([
      expect.objectContaining({ apiKeyId: "ak_replaced01" }),
    ], []));
  });

  it("requires a deliberate harness choice for generic registration", async () => {
    const onSave = vi.fn(async () => true);
    render(<ModelProvidersSettings harness="all" providers={[]} saving={false}
      desktopApi={{ testCodexModelProvider: vi.fn() } as unknown as DesktopApi} onRefresh={vi.fn()} onSave={onSave} />);
    fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
    expect(screen.getByRole("dialog")).toContainElement(document.querySelector(".guided-setup--stable"));
    fireEvent.click(screen.getByRole("button", { name: "OpenRouter" }));
    expect(screen.getByRole("button", { name: "OpenRouter" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText(/The test reads/)).toHaveTextContent(/up to ten short.*read-only fixture through Codex/);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    for (const option of within(screen.getByRole("radiogroup", { name: "Runs on" })).getAllByRole("radio")) {
      expect(option).toHaveAttribute("aria-checked", "false");
    }
    fireEvent.click(screen.getByRole("radio", { name: "OpenCode" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Add and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith([
      expect.objectContaining({ baseUrl: "https://openrouter.ai/api/v1", harnesses: ["opencode"] }),
    ]));
  });

  it.each(["Ollama", "LM Studio"])("drops free local pricing after replacing %s with a remote URL", async (preset) => {
    const onSave = vi.fn(async (_providers: CodexModelProviderSettings[]) => true);
    render(<ModelProvidersSettings harness="opencode" providers={[]} saving={false}
      onRefresh={vi.fn()} onSave={onSave} />);
    fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
    fireEvent.click(screen.getByRole("button", { name: preset }));
    const baseUrl = "https://remote.example/v1";
    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: baseUrl } });
    for (let i = 0; i < 4; i++) fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Add and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith([expect.objectContaining({ baseUrl })]));
    expect(onSave.mock.calls[0][0][0].local).not.toBe(true);
  });

  it("renders OpenCode harness mode with OC rows, vault rows, vault promotion and direct Outpost sharing", async () => {
    const onSave = vi.fn(async () => true);
    const onRefresh = vi.fn(async () => undefined);
    const onManageApiKeys = vi.fn();
    const onReplaceVaultKey = vi.fn();
    const testCodexModelProvider = vi.fn(async () => ({
      models: { ok: true, count: 14 },
      responses: { ok: true, model: "fixture-reasoner", latencyMs: 120 },
      chatCompletions: { ok: true, model: "fixture-reasoner", latencyMs: 640, reasoningContent: true },
      latencyMs: 212,
    }));
    const openCodeBackend: BackendSummary = {
      kind: "acp:opencode",
      label: "OpenCode",
      available: true,
      capabilities: {} as BackendSummary["capabilities"],
      methods: {} as BackendSummary["methods"],
      executionModes: [],
      openCodeModelProviders: [
        {
          id: "refuseless",
          name: "Refuseless",
          label: "OC Refuseless",
          source: "provider",
          status: "ready",
          listedCount: 1,
          discoveredCount: 14,
          baseUrl: "https://api.refuseless.example/v1",
        },
        {
          id: "mathos",
          name: "MathOS",
          label: "OC MathOS",
          source: "vault",
          apiKeyId: "ak_mathos01",
          apiKeyName: "MathOS personal",
          baseUrl: "https://os.openmathmodel.org/v1",
          status: "ready",
          listedCount: 0,
          discoveredCount: 6,
        },
        {
          id: "openrouter",
          name: "OpenRouter",
          label: "OC OpenRouter",
          source: "vault",
          apiKeyId: "ak_or01",
          apiKeyName: "OpenRouter personal",
          baseUrl: "https://openrouter.ai/api/v1",
          status: "unavailable",
          listedCount: 0,
          error: "HTTP 401 Unauthorized",
        },
      ],
      openCodeSkippedKeys: [
        { apiKeyName: "Work OpenRouter", reason: "covered", coveredBy: "OC OpenRouter" },
        { apiKeyName: "LM Studio", reason: "no-base-url" },
        { apiKeyName: "Anthropic main", reason: "incompatible" },
      ],
    };
    const snapshot = {
      federation: { memberRole: { value: "full" }, mode: { value: "dual" }, outpostModelProxies: [] },
      secretStorage: { available: true, backend: "safeStorage", encrypted: true },
      apiKeys: {
        keys: [
          {
            id: "ak_mathos01",
            provider: "mathos",
            name: "MathOS personal",
            fingerprint: "nuc_…0001",
            valueSha256Prefix: "11111111",
            allowedFeatures: ["codex_model_provider", "outpost_model_proxy"],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            secretStored: true,
            boundFeatures: [],
          },
        ],
        legacySlots: {
          audioTranscription: false,
          openaiDecisions: false,
          decisionJev: false,
          decisionLocal: false,
          researchMathos: false,
          codexModelProviderIds: [],
        },
      },
      models: { codex: { providers: [refuseless] } },
    } as unknown as DesktopSettingsSnapshot;
    const desktopApi = {
      readFederationHealth: async () => ({ health: { peers: [
        { id: "runner", label: "Build runner", canRevoke: true, status: "connected", host: { outpost: { kind: "outpost" } } },
        { id: "remote", label: "Relayed", canRevoke: false, status: "connected", host: { outpost: { kind: "outpost" } } },
      ], outpostModelProxies: [] } }),
      testCodexModelProvider,
    } as unknown as DesktopApi;

    render(
      <ModelProvidersSettings
        harness="opencode"
        backends={[openCodeBackend]}
        desktopApi={desktopApi}
        snapshot={snapshot}
        providers={[refuseless]}
        saving={false}
        onManageApiKeys={onManageApiKeys}
        onReplaceVaultKey={onReplaceVaultKey}
        onRefresh={onRefresh}
        onSave={onSave}
      />,
    );

    expect(screen.getByText("OC Refuseless")).toBeInTheDocument();
    expect(screen.getByText("OC MathOS")).toBeInTheDocument();
    expect(screen.getByText("OC OpenRouter")).toBeInTheDocument();
    expect(screen.getByText("Keys not used")).toBeInTheDocument();
    expect(screen.getByText("Work OpenRouter")).toBeInTheDocument();
    expect(screen.getByText("LM Studio")).toBeInTheDocument();
    expect(screen.getByText("Anthropic main")).toBeInTheDocument();
    expect(screen.getByText("Codex or OpenCode?")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Manage API keys" }));
    expect(onManageApiKeys).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Replace key…" }));
    expect(onReplaceVaultKey).toHaveBeenCalledWith("ak_or01");

    // A vault key starts with its existing harness and can be shared here.
    fireEvent.click(screen.getByRole("button", { name: "Add as provider…" }));
    // The form says which key it came from; "New provider" alone hid that.
    expect(screen.getByText("New provider from “MathOS personal”")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "OpenCode" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("radiogroup", { name: "Share with Outposts" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));

    // Supporting both protocols must not opt a vault provider into Codex.
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(screen.getByText(/reasoning_content streamed/u)).toBeInTheDocument());
    expect(screen.getByText("/chat/completions")).toBeInTheDocument();
    expect(screen.getByText("Works on Codex and OpenCode.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("radio", { name: "OpenCode" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("radio", { name: "Selected" }));
    fireEvent.click(await screen.findByRole("switch", { name: "Build runner" }));
    expect(screen.queryByRole("switch", { name: "Relayed" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Add and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith([
      expect.objectContaining({ id: "refuseless" }),
      expect.objectContaining({ id: "mathos", apiKeyId: "ak_mathos01", harnesses: ["opencode"] }),
    ], [expect.objectContaining({ codexProviderId: "mathos", authorizedPeerId: "runner" })]));
  });

  it("Setup's Add provider opens a new draft and focuses its Name field", () => {
    // Setup sits above this section. Before the fix it revealed an element id
    // no `SettingsSection` renders, so nothing scrolled and focus stayed put.
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    try {
      const props = {
        harness: "opencode" as const,
        anchorId: "settings-opencode-model-providers",
        providers: [refuseless],
        saving: false,
        onRefresh: vi.fn(async () => undefined),
        onSave: vi.fn(async () => true),
      };
      const { rerender } = render(<ModelProvidersSettings {...props} openNewDraftSignal={0} />);
      expect(document.getElementById("settings-opencode-model-providers")).not.toBeNull();
      expect(screen.queryByRole("textbox", { name: "Provider name" })).not.toBeInTheDocument();

      rerender(<ModelProvidersSettings {...props} openNewDraftSignal={1} />);
      const name = screen.getByRole("textbox", { name: "Provider name" });
      expect(name).toHaveValue("");
      expect(name).toHaveFocus();
      expect(scrollIntoView).toHaveBeenCalled();
    } finally {
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it("shows vault-only OpenCode keys help line and harness chip on Codex screen", () => {
    const codexBackend: BackendSummary = {
      kind: "codex",
      label: "Codex",
      available: true,
      capabilities: {} as BackendSummary["capabilities"],
      methods: {} as BackendSummary["methods"],
      executionModes: [],
      codexModelProviders: [
        {
          id: "refuseless",
          name: "Refuseless",
          status: "ready",
          listedCount: 1,
          discoveredCount: 14,
          harnessSupport: "opencode-only",
        },
      ],
    };
    const openCodeBackend: BackendSummary = {
      kind: "acp:opencode",
      label: "OpenCode",
      available: true,
      capabilities: {} as BackendSummary["capabilities"],
      methods: {} as BackendSummary["methods"],
      executionModes: [],
      openCodeModelProviders: [
        {
          id: "mathos",
          name: "MathOS",
          label: "OC MathOS",
          source: "vault",
          status: "ready",
          listedCount: 0,
          discoveredCount: 6,
        },
      ],
    };
    renderSettings([refuseless], undefined, [codexBackend, openCodeBackend]);
    expect(screen.getByText("OpenCode only")).toBeInTheDocument();
    expect(screen.getByText(/1 API key runs only on OpenCode: OC MathOS/u)).toBeInTheDocument();
  });

  it("describes per-provider defaults and +N with own defaults in ProviderDefaultsStrip", () => {
    const openCodeBackend: BackendSummary = {
      kind: "acp:opencode",
      label: "OpenCode",
      available: true,
      capabilities: {} as BackendSummary["capabilities"],
      methods: {} as BackendSummary["methods"],
      executionModes: [
        { mode: "auto", label: "Auto", available: true },
        { mode: "default", label: "Default", available: true },
      ],
      launchpadOptions: {
        models: [
          { id: "refuseless/r2", label: "refuseless-r2", providerId: "refuseless", providerLabel: "OC Refuseless" },
          { id: "mathos/m1", label: "mathos-1", providerId: "mathos", providerLabel: "OC MathOS" },
          { id: "openrouter/m2", label: "or-2", providerId: "openrouter", providerLabel: "OC OpenRouter" },
        ],
      },
      openCodeModelProviders: [
        { id: "refuseless", name: "Refuseless", label: "OC Refuseless", source: "provider", status: "ready", listedCount: 0, discoveredCount: 1 },
        { id: "mathos", name: "MathOS", label: "OC MathOS", source: "vault", status: "ready", listedCount: 0, discoveredCount: 1 },
        { id: "openrouter", name: "OpenRouter", label: "OC OpenRouter", source: "vault", status: "ready", listedCount: 0, discoveredCount: 1 },
      ],
    };

    expect(
      describeProviderDefaultsStrip({
        backendKind: "acp:opencode",
        backends: [openCodeBackend],
        defaults: {
          "opencode-provider:refuseless": {
            model: "refuseless/r2",
            reasoningEffortsByModel: { "refuseless/r2": "high" },
          },
          "opencode-provider:mathos": {
            model: "mathos/m1",
            reasoningEffortsByModel: {},
          },
          "opencode-provider:openrouter": {
            model: "openrouter/m2",
            reasoningEffortsByModel: {},
          },
        },
      }),
    ).toEqual([
      // A new OpenCode thread opens on OpenCode's own entry (the Composer reads
      // `providerModelDefaults["acp:opencode"]`), so a provider's default never
      // leads the strip; it is one of the entries counted.
      "OpenCode · built-in default model",
      "+3 with own defaults",
    ]);

    expect(
      describeProviderDefaultsStrip({
        backendKind: "acp:opencode",
        backends: [openCodeBackend],
        defaults: {
          "acp:opencode": { model: "opencode/grok-code", reasoningEffortsByModel: {} },
          "opencode-provider:mathos": { model: "mathos/m1", reasoningEffortsByModel: {} },
        },
      }),
    ).toEqual([
      "opencode/grok-code",
      "+1 with own defaults",
    ]);

    expect(
      describeProviderDefaultsStrip({
        backendKind: "acp:opencode",
        backends: [openCodeBackend],
        defaults: {},
      }),
    ).toEqual([
      "OpenCode · built-in default model",
    ]);
  });

  it("keeps the OpenCode entry point selection after a matching test", async () => {
    const onSave = vi.fn(async () => true);
    const onRefresh = vi.fn(async () => undefined);
    const testCodexModelProvider = vi.fn(async (): Promise<CodexModelProviderTestResult> => ({
      models: { ok: true, count: 1, items: [{ id: "deepseek-v4" }] },
      responses: { ok: false, model: "deepseek-v4", error: "HTTP 404" },
      chatCompletions: { ok: true, model: "deepseek-v4", latencyMs: 32, reasoningContent: true },
      latencyMs: 25,
    }));
    render(
      <ModelProvidersSettings
        harness="opencode"
        desktopApi={{ testCodexModelProvider } as unknown as DesktopApi}
        providers={[]}
        saving={false}
        onRefresh={onRefresh}
        onSave={onSave}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
    fireEvent.click(screen.getByRole("button", { name: "Full editor" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Provider name" }), { target: { value: "DeepSeek" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Base URL" }), { target: { value: "https://api.deepseek.example/v1" } });

    const runsOnGroup = screen.getByRole("radiogroup", { name: "Runs on" });
    expect(within(runsOnGroup).getByRole("radio", { name: "OpenCode" })).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => {
      expect(within(runsOnGroup).getByRole("radio", { name: "OpenCode" })).toHaveAttribute("aria-checked", "true");
    });
    expect(await screen.findByText(/Suggested by test/u)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave).toHaveBeenCalledWith([
      expect.objectContaining({
        id: "deepseek",
        name: "DeepSeek",
        baseUrl: "https://api.deepseek.example/v1",
        harnesses: ["opencode"],
      }),
    ]);
  });

  it("starts on Codex when /responses passes and /chat/completions fails, and respects manual override", async () => {
    const { onSave, testCodexModelProvider } = renderSettings([]);
    testCodexModelProvider.mockResolvedValue({
      models: { ok: true, count: 1, items: [{ id: "o4-mini" }] },
      responses: { ok: true, model: "o4-mini" },
      chatCompletions: { ok: false, model: "o4-mini", error: "HTTP 404" },
      latencyMs: 18,
    });

    fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
    fireEvent.click(screen.getByRole("button", { name: "Full editor" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Provider name" }), { target: { value: "ResponsesOnly" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Base URL" }), { target: { value: "https://api.responses.example/v1" } });

    const runsOnGroup = screen.getByRole("radiogroup", { name: "Runs on" });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => {
      expect(within(runsOnGroup).getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");
    });

    // Manually choosing Both overrides the suggestion and is not clobbered by a re-test.
    fireEvent.click(within(runsOnGroup).getByRole("radio", { name: "Both" }));
    expect(within(runsOnGroup).getByRole("radio", { name: "Both" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByText(/Pre-filled from Test connection/u)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(testCodexModelProvider).toHaveBeenCalledTimes(2));
    expect(within(runsOnGroup).getByRole("radio", { name: "Both" })).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByRole("button", { name: "Add and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const saved = (onSave.mock.calls as unknown as [Array<{ id: string; harnesses?: string[] }>][])[0]![0]![0]!;
    expect(saved.id).toBe("responsesonly");
    // Default Both omits `harnesses` for backwards compatibility with older configs.
    expect(saved.harnesses).toBeUndefined();
  });

  it("loads saved explicit harnesses in the editor and keeps them intact across Test connection", async () => {
    const openCodeProvider: DesktopCodexModelProvider = {
      ...refuseless,
      harnesses: ["opencode"],
    };
    const { testCodexModelProvider } = renderSettings([openCodeProvider], undefined, undefined, undefined, undefined, "opencode");
    testCodexModelProvider.mockResolvedValue({
      models: { ok: true, count: 1, items: [{ id: "glm-5.3-abliterated" }] },
      responses: { ok: true, model: "glm-5.3-abliterated" },
      chatCompletions: { ok: true, model: "glm-5.3-abliterated" },
      latencyMs: 20,
    });

    expect(screen.getByText("OpenCode only")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const runsOnGroup = screen.getByRole("radiogroup", { name: "Runs on" });
    expect(within(runsOnGroup).getByRole("radio", { name: "OpenCode" })).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(testCodexModelProvider).toHaveBeenCalledTimes(1));
    expect(within(runsOnGroup).getByRole("radio", { name: "OpenCode" })).toHaveAttribute("aria-checked", "true");
  });

  it("warns when a manual Runs on choice includes a harness the last test ruled out, and hides Codex-only Tool discovery for OpenCode", async () => {
    const { testCodexModelProvider } = renderSettings([]);
    testCodexModelProvider.mockResolvedValue({
      models: { ok: true, count: 1, items: [{ id: "deepseek-v4" }] },
      responses: { ok: false, model: "deepseek-v4", error: "HTTP 404" },
      chatCompletions: { ok: true, model: "deepseek-v4" },
      latencyMs: 12,
    });

    fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
    fireEvent.click(screen.getByRole("button", { name: "Full editor" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Provider name" }), { target: { value: "DeepSeek" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Base URL" }), { target: { value: "https://api.deepseek.example/v1" } });
    expect(screen.getByRole("combobox", { name: "Tool discovery" })).toBeInTheDocument();

    const runsOnGroup = screen.getByRole("radiogroup", { name: "Runs on" });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await screen.findByText(/Suggested by test/u);
    expect(within(runsOnGroup).getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(runsOnGroup).getByRole("radio", { name: "OpenCode" }));
    // Tool discovery only changes how Codex loads tools.
    expect(screen.queryByRole("combobox", { name: "Tool discovery" })).not.toBeInTheDocument();
    expect(screen.queryByText(/can't use this endpoint/u)).not.toBeInTheDocument();

    fireEvent.click(within(runsOnGroup).getByRole("radio", { name: "Both" }));
    expect(screen.getByRole("combobox", { name: "Tool discovery" })).toBeInTheDocument();
    expect(screen.getByText("The last test found Codex can't use this endpoint. Its models may fail there."))
      .toBeInTheDocument();
    expect(screen.queryByText(/Pre-filled from Test connection/u)).not.toBeInTheDocument();

    // The verdict belongs to the tested URL, so a new URL drops the warning.
    fireEvent.change(screen.getByRole("textbox", { name: "Base URL" }), { target: { value: "https://api.other.example/v1" } });
    expect(screen.queryByText(/can't use this endpoint/u)).not.toBeInTheDocument();
  });

  it("marks a pinned harness chip as a warning when the last test found that harness cannot use the endpoint", async () => {
    const { testCodexModelProvider } = renderSettings([{ ...refuseless, harnesses: ["codex"] }]);
    testCodexModelProvider.mockResolvedValue({
      models: { ok: true, count: 1, items: [{ id: "glm-5.3-abliterated" }] },
      responses: { ok: false, model: "glm-5.3-abliterated", error: "HTTP 404" },
      chatCompletions: { ok: true, model: "glm-5.3-abliterated" },
      latencyMs: 20,
    });

    expect(screen.getByText("Codex only")).not.toHaveClass("settings-pathrow__chip--warn");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(screen.getByText(/can't use this endpoint/u)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Codex only")).toHaveClass("settings-pathrow__chip--warn");
  });

  it("preserves explicit Runs on choice across Base URL edits, reverts stale test suggestions on URL change, and cancels in-flight tests on openNewDraftSignal", async () => {
    let resolvePendingTest: ((value: CodexModelProviderTestResult) => void) | undefined;
    const testCodexModelProvider = vi.fn(() => new Promise<CodexModelProviderTestResult>((resolve) => {
      resolvePendingTest = resolve;
    }));
    const onSave = vi.fn(async () => true);
    const onRefresh = vi.fn(async () => undefined);
    const { rerender } = render(
      <ModelProvidersSettings
        harness="codex"
        openNewDraftSignal={0}
        desktopApi={{ testCodexModelProvider } as unknown as DesktopApi}
        providers={[]}
        saving={false}
        onRefresh={onRefresh}
        onSave={onSave}
      />,
    );

    // 1. Manual choice on a new draft survives Base URL edits and subsequent Test connection.
    fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
    fireEvent.click(screen.getByRole("button", { name: "Full editor" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Provider name" }), { target: { value: "Custom" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Base URL" }), { target: { value: "https://one.example/v1" } });
    const runsOnGroup = screen.getByRole("radiogroup", { name: "Runs on" });
    fireEvent.click(within(runsOnGroup).getByRole("radio", { name: "Codex" }));
    expect(within(runsOnGroup).getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");

    // Edit Base URL after explicit manual pick: manual choice stays Codex and is not clobbered by Test connection.
    fireEvent.change(screen.getByRole("textbox", { name: "Base URL" }), { target: { value: "https://two.example/v1" } });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await act(async () => {
      resolvePendingTest?.({
        models: { ok: true, count: 1, items: [{ id: "m1" }] },
        responses: { ok: false, model: "m1", error: "HTTP 404" },
        chatCompletions: { ok: true, model: "m1" },
      });
    });
    expect(within(runsOnGroup).getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: "Add and reconnect" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith([
      expect.objectContaining({ id: "custom", harnesses: ["codex"] }),
    ]));

    // 2. The suggestion clears and the Codex choice remains if Base URL changes afterward.
    fireEvent.click(await screen.findByRole("button", { name: "Add provider" }));
    fireEvent.click(screen.getByRole("button", { name: "Full editor" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Provider name" }), { target: { value: "Suggested" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Base URL" }), { target: { value: "https://old.example/v1" } });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await act(async () => {
      resolvePendingTest?.({
        models: { ok: true, count: 1, items: [{ id: "m1" }] },
        responses: { ok: false, model: "m1", error: "HTTP 404" },
        chatCompletions: { ok: true, model: "m1" },
      });
    });
    const nextGroup = screen.getByRole("radiogroup", { name: "Runs on" });
    expect(within(nextGroup).getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");
    expect(await screen.findByText(/Suggested by test/u)).toBeInTheDocument();

    fireEvent.change(screen.getByRole("textbox", { name: "Base URL" }), { target: { value: "https://new.example/v1" } });
    expect(within(nextGroup).getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByText(/Pre-filled from Test connection/u)).not.toBeInTheDocument();

    // 3. Incrementing openNewDraftSignal cancels an in-flight test from the prior draft.
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    const staleResolver = resolvePendingTest;
    rerender(
      <ModelProvidersSettings
        harness="codex"
        openNewDraftSignal={1}
        desktopApi={{ testCodexModelProvider } as unknown as DesktopApi}
        providers={[]}
        saving={false}
        onRefresh={onRefresh}
        onSave={onSave}
      />,
    );
    await act(async () => {
      staleResolver?.({
        models: { ok: true, count: 1, items: [{ id: "stale-model" }] },
        responses: { ok: false, model: "stale-model", error: "HTTP 404" },
        chatCompletions: { ok: true, model: "stale-model" },
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "Full editor" }));
    const freshGroup = screen.getByRole("radiogroup", { name: "Runs on" });
    expect(within(freshGroup).getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByText(/Pre-filled from Test connection/u)).not.toBeInTheDocument();
  });

  it("satisfies label-content-name, nested-interactive, rovingFocus keyboard, and Codex-only chip invariants on both harnesses", async () => {
    const codexOnlyProvider: DesktopCodexModelProvider = {
      ...refuseless,
      harnesses: ["codex"],
    };
    const onSave = vi.fn(async () => true);
    const onRefresh = vi.fn(async () => undefined);
    for (const harness of ["codex", "all"] as const) {
      cleanup();
      const { container } = render(
        <ModelProvidersSettings
          harness={harness}
          providers={[codexOnlyProvider]}
          saving={false}
          onRefresh={onRefresh}
          onSave={onSave}
        />,
      );
      expect(screen.getByText("Codex only")).toBeInTheDocument();
      expect(checkLabelContentNameMatch(container)).toEqual([]);
      expect(checkNoNestedInteractive(container)).toEqual([]);

      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      expect(checkNoNestedInteractive(container)).toEqual([]);

      const runsOnGroup = screen.getByRole("radiogroup", { name: "Runs on" });
      expect(checkLabelContentNameMatch(runsOnGroup)).toEqual([]);
      const codexRadio = within(runsOnGroup).getByRole("radio", { name: "Codex" });
      expect(codexRadio).toHaveAttribute("aria-checked", "true");
      codexRadio.focus();
      fireEvent.keyDown(codexRadio, { key: "ArrowRight" });
      expect(within(runsOnGroup).getByRole("radio", { name: "OpenCode" })).toHaveAttribute("aria-checked", "true");
      expect(document.activeElement).toBe(within(runsOnGroup).getByRole("radio", { name: "OpenCode" }));

      onSave.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
      await waitFor(() => expect(onSave).toHaveBeenCalledWith([
        expect.objectContaining({ id: "refuseless", harnesses: ["opencode"] }),
      ]));
    }
  });

  it("hides Codex portable-discovery copy and omits toolDiscovery from Test connection when Runs on is OpenCode", async () => {
    const portableProvider: DesktopCodexModelProvider = {
      ...refuseless,
      models: ["gpt-4.1-mini"],
      toolDiscovery: "portable",
    };
    const { testCodexModelProvider } = renderSettings([portableProvider]);
    testCodexModelProvider.mockResolvedValue({
      models: { ok: true, count: 1, items: [{ id: "gpt-4.1-mini" }] },
      responses: { ok: false, model: "gpt-4.1-mini", error: "HTTP 404" },
      chatCompletions: { ok: true, model: "gpt-4.1-mini" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    // While Both is selected, portable discovery copy and model row state are active.
    expect(screen.getByText(/read-only fixture through Codex/u)).toBeInTheDocument();
    expect(screen.getByText(/Portable discovery not verified/u)).toBeInTheDocument();

    // Switch to OpenCode-only: portable copy, Codex model-table label, and test payload toolDiscovery all disappear.
    const runsOnGroup = screen.getByRole("radiogroup", { name: "Runs on" });
    fireEvent.click(within(runsOnGroup).getByRole("radio", { name: "OpenCode" }));
    expect(screen.queryByText(/read-only fixture through Codex/u)).not.toBeInTheDocument();
    expect(screen.getByText(/up to five short requests/u)).toBeInTheDocument();
    expect(screen.queryByText(/Portable discovery not verified/u)).not.toBeInTheDocument();
    expect(screen.queryByText(/Tool discovery not enabled/u)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(testCodexModelProvider).toHaveBeenCalledTimes(1));
    const testedPayload = (testCodexModelProvider.mock.calls as unknown as [{ provider: { toolDiscovery?: string; harnesses?: string[] } }][])[0]![0]!;
    expect(testedPayload.provider.harnesses).toEqual(["opencode"]);
    expect(testedPayload.provider.toolDiscovery).toBeUndefined();

    // Switching back to Codex restores the saved portable toolDiscovery field and copy.
    fireEvent.click(within(runsOnGroup).getByRole("radio", { name: "Codex" }));
    expect(screen.getByText(/read-only fixture through Codex/u)).toBeInTheDocument();
    expect(screen.getByText(/Portable discovery not verified/u)).toBeInTheDocument();
  });

  it("preserves a saved Both provider's Runs on selection across Test connection and warns on conflict", async () => {
    const savedBoth: DesktopCodexModelProvider = {
      ...refuseless,
      harnesses: undefined,
    };
    const { testCodexModelProvider } = renderSettings([savedBoth]);
    testCodexModelProvider.mockResolvedValue({
      models: { ok: true, count: 1, items: [{ id: "qwen-coder" }] },
      responses: { ok: false, model: "qwen-coder", error: "HTTP 404" },
      chatCompletions: { ok: true, model: "qwen-coder" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const runsOnGroup = screen.getByRole("radiogroup", { name: "Runs on" });
    expect(within(runsOnGroup).getByRole("radio", { name: "Both" })).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(testCodexModelProvider).toHaveBeenCalledTimes(1));

    // Saved Both choice must NOT be silently overwritten to OpenCode; instead it surfaces the conflict warning.
    expect(within(runsOnGroup).getByRole("radio", { name: "Both" })).toHaveAttribute("aria-checked", "true");
    expect(within(runsOnGroup).getByRole("radio", { name: "OpenCode" })).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByText(/Pre-filled from Test connection/u)).not.toBeInTheDocument();
    expect(screen.getByText(/The last test found Codex can't use this endpoint/u)).toBeInTheDocument();
  });
});
