import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiKeyRecord } from "@pwragent/shared/api-keys";
import type { DesktopSettingsSnapshot, SettingsCredentialTestResult } from "@pwragent/shared/contracts/settings";
import {
  EMBEDDING_LIMITS,
  EMBEDDING_LOCAL_DEFAULT_ENDPOINT,
  EMBEDDING_QWEN_QUERY_PREFIX,
  type EmbeddingSettings,
} from "@pwragent/shared/embeddings";
import type { DesktopApi } from "../../../lib/desktop-api";
import {
  EmbeddingsScreen,
  embeddingDisclosure,
  embeddingProviderDefaults,
  embeddingSettingsFromDraft,
  usableEmbeddingKeyId,
  type EmbeddingDraft,
} from "../EmbeddingsSettings";
import { EMBEDDINGS_FOCUS, modelServiceEntries } from "../provider-kinds";

const CUSTOM_ENDPOINT = "https://embed.example.com/v1";

function apiKey(overrides: Partial<ApiKeyRecord> & Pick<ApiKeyRecord, "id" | "provider">): ApiKeyRecord {
  return {
    name: overrides.id,
    fingerprint: `fp-${overrides.id}`,
    valueSha256Prefix: "00000000",
    allowedFeatures: ["embeddings"],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

const NO_KEYS: readonly ApiKeyRecord[] = [];

type SnapshotOptions = {
  keyPresent?: boolean;
  keys?: readonly ApiKeyRecord[];
  configurationId?: string;
};

// Only the fields this screen, its key picker and its test block read.
function snapshot(embeddings?: EmbeddingSettings, options: SnapshotOptions = {}): DesktopSettingsSnapshot {
  return {
    secretStorage: { available: true, backend: "safeStorage", encrypted: true },
    apiKeys: { keys: options.keys ?? [] },
    models: {
      ...(embeddings ? { embeddings } : {}),
      ...(options.keyPresent === undefined ? {} : { embeddingsKeyPresent: options.keyPresent }),
      ...(options.configurationId === undefined ? {} : { embeddingsConfigurationId: options.configurationId }),
    },
  } as unknown as DesktopSettingsSnapshot;
}

/** A desktop API that records every method the screen touches. */
function recordingApi(overrides: Partial<DesktopApi> = {}) {
  const calls: string[] = [];
  const api = new Proxy({}, {
    get: (_target, name) => {
      if (typeof name !== "string" || name === "then") return undefined;
      const override = overrides[name as keyof DesktopApi];
      if (override) return override;
      if (name === "managedEmbeddings") return undefined;
      return vi.fn(async () => {
        calls.push(name);
        return undefined;
      });
    },
  }) as DesktopApi;
  return { api, calls };
}

function draft(overrides: Partial<EmbeddingDraft>): EmbeddingDraft {
  return { ...embeddingProviderDefaults(overrides.provider ?? "off"), ...overrides };
}

function renderScreen(
  saved?: EmbeddingSettings,
  options: SnapshotOptions = {},
  overrides: Partial<DesktopApi> = {},
) {
  const onSave = vi.fn(async (_settings: EmbeddingSettings) => true);
  const { api, calls } = recordingApi(overrides);
  const view = (next: EmbeddingSettings | undefined, nextOptions: SnapshotOptions) => (
    <EmbeddingsScreen snapshot={snapshot(next, nextOptions)} desktopApi={api} saving={false} onSave={onSave} />
  );
  const result = render(view(saved, options));
  return {
    onSave,
    calls,
    rerender: (next?: EmbeddingSettings, nextOptions: SnapshotOptions = options) => result.rerender(view(next, nextOptions)),
    unmount: result.unmount,
  };
}

/** Ids of the saved keys the picker offers; options read "name · fingerprint". */
function offeredKeyIds(keys: readonly ApiKeyRecord[]): string[] {
  fireEvent.click(screen.getByRole("combobox", { name: "API key" }));
  const options = screen.getAllByRole("option").map((option) => option.textContent ?? "");
  return keys
    .filter((key) => options.some((text) => text.startsWith(`${key.name} · ${key.fingerprint}`)))
    .map((key) => key.id);
}

function testResult(overrides: Partial<SettingsCredentialTestResult>): SettingsCredentialTestResult {
  return { kind: "embeddings", status: "failed", testedAt: 1, durationMs: 1, ...overrides };
}

const LOCAL_SAVED: EmbeddingSettings = {
  provider: "local", model: "Qwen3-Embedding-0.6B", dimensions: 1024, endpoint: EMBEDDING_LOCAL_DEFAULT_ENDPOINT,
};

function chooseProvider(label: string) {
  fireEvent.click(screen.getByRole("combobox", { name: "Embedding provider" }));
  fireEvent.click(screen.getByRole("option", { name: label }));
}

async function clickSave() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
  });
}

const agentSwitch = () => screen.queryByRole("switch", { name: /Let agents request embeddings/ });

afterEach(cleanup);

describe("embeddingSettingsFromDraft", () => {
  it("stores Off as the bare provider", () => {
    expect(embeddingSettingsFromDraft(draft({ provider: "off", model: "ignored" }), NO_KEYS))
      .toEqual({ ok: true, settings: { provider: "off" } });
  });

  it("accepts only numeric loopback addresses for Local and stores the canonical base URL", () => {
    for (const endpoint of ["http://localhost:8080/v1", "http://192.168.1.4:8080/v1", "https://example.com/v1"]) {
      const result = embeddingSettingsFromDraft(draft({ provider: "local", endpoint }), NO_KEYS);
      expect(result.ok, endpoint).toBe(false);
      if (!result.ok) expect(result.error.field).toBe("endpoint");
    }
    expect(embeddingSettingsFromDraft(draft({ provider: "local", endpoint: "http://127.0.0.1:8080" }), NO_KEYS)).toEqual({
      ok: true,
      settings: {
        provider: "local",
        model: "Qwen3-Embedding-0.6B",
        dimensions: 1024,
        endpoint: EMBEDDING_LOCAL_DEFAULT_ENDPOINT,
        queryPrefix: EMBEDDING_QWEN_QUERY_PREFIX,
        mcpAccess: "off",
      },
    });
  });

  it("requires HTTPS for Custom and never stores a key for Local", () => {
    const http = embeddingSettingsFromDraft(draft({
      provider: "custom", endpoint: "http://embed.example.com/v1", model: "m", dimensions: "8",
    }), NO_KEYS);
    expect(http.ok).toBe(false);
    const local = embeddingSettingsFromDraft(draft({ provider: "local", apiKeyId: "key_1" }), NO_KEYS);
    expect(local).toMatchObject({ ok: true });
    expect(local.ok ? local.settings.apiKeyId : "unreached").toBeUndefined();
    const custom = embeddingSettingsFromDraft(draft({
      provider: "custom", endpoint: CUSTOM_ENDPOINT, model: "m", dimensions: "8", apiKeyId: "key_1",
    }), [apiKey({ id: "key_1", provider: "custom", baseUrl: "https://embed.example.com" })]);
    expect(custom).toMatchObject({ ok: true, settings: { endpoint: "https://embed.example.com/v1", apiKeyId: "key_1" } });
  });

  it("refuses a key that is not usable for the chosen provider and address", () => {
    const draftFor = (provider: "openai" | "custom") => draft(provider === "custom"
      ? { provider, endpoint: CUSTOM_ENDPOINT, model: "m", dimensions: "8", apiKeyId: "key_1" }
      : { provider, apiKeyId: "key_1" });
    const unusable: Array<[string, "openai" | "custom", ApiKeyRecord[]]> = [
      ["missing", "openai", []],
      ["another provider", "openai", [apiKey({ id: "key_1", provider: "openrouter" })]],
      ["embeddings off", "openai", [apiKey({ id: "key_1", provider: "openai", allowedFeatures: [] })]],
      ["custom without a pin", "custom", [apiKey({ id: "key_1", provider: "custom" })]],
      ["pinned elsewhere", "custom", [apiKey({ id: "key_1", provider: "custom", baseUrl: "https://other.example.com" })]],
    ];
    for (const [name, provider, keys] of unusable) {
      const result = embeddingSettingsFromDraft(draftFor(provider), keys);
      expect(result.ok, name).toBe(false);
      if (!result.ok) expect(result.error.field, name).toBe("apiKeyId");
    }
    expect(embeddingSettingsFromDraft(draftFor("openai"), [apiKey({ id: "key_1", provider: "openai" })]))
      .toMatchObject({ ok: true, settings: { apiKeyId: "key_1" } });
  });

  it("never stores an endpoint for the fixed hosted providers", () => {
    const result = embeddingSettingsFromDraft(draft({
      provider: "openrouter", endpoint: "https://elsewhere.example/v1", model: "openai/text-embedding-3-small", dimensions: "512",
    }), NO_KEYS);
    expect(result).toMatchObject({ ok: true });
    expect(result.ok ? result.settings.endpoint : "unreached").toBeUndefined();
  });

  it("bounds dimensions by the OpenAI model and leaves them optional only for OpenAI", () => {
    expect(embeddingSettingsFromDraft(draft({ provider: "openai", dimensions: "1536" }), NO_KEYS).ok).toBe(true);
    expect(embeddingSettingsFromDraft(draft({ provider: "openai", dimensions: "1537" }), NO_KEYS).ok).toBe(false);
    expect(embeddingSettingsFromDraft(draft({ provider: "openai", model: "text-embedding-3-large", dimensions: "3072" }), NO_KEYS).ok)
      .toBe(true);
    for (const dimensions of ["0", "-4", "1.5", "1e3", ""]) {
      const result = embeddingSettingsFromDraft(draft({ provider: "local", dimensions }), NO_KEYS);
      expect(result.ok, dimensions).toBe(false);
    }
    expect(embeddingSettingsFromDraft(draft({ provider: "local", dimensions: String(EMBEDDING_LIMITS.maxDimensions + 1) }), NO_KEYS).ok)
      .toBe(false);
  });

  it("measures prefixes in UTF-8 bytes, not characters", () => {
    const half = "é".repeat(EMBEDDING_LIMITS.maxPrefixBytes / 2);
    expect(embeddingSettingsFromDraft(draft({ provider: "local", queryPrefix: half }), NO_KEYS).ok).toBe(true);
    const result = embeddingSettingsFromDraft(draft({ provider: "local", documentPrefix: `${half}é` }), NO_KEYS);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.field).toBe("documentPrefix");
  });

  it("stores agent access only as the provider's own scope", () => {
    expect(embeddingSettingsFromDraft(draft({ provider: "openai", agentAccess: true }), NO_KEYS))
      .toMatchObject({ ok: true, settings: { mcpAccess: "openai" } });
    expect(embeddingSettingsFromDraft(draft({ provider: "local", agentAccess: true }), NO_KEYS))
      .toMatchObject({ ok: true, settings: { mcpAccess: "local" } });
    expect(embeddingSettingsFromDraft(draft({ provider: "openai" }), NO_KEYS))
      .toMatchObject({ ok: true, settings: { mcpAccess: "off" } });
  });
});

describe("usableEmbeddingKeyId", () => {
  it("keeps a key only when the shared provider rule accepts it", () => {
    const keys = [
      apiKey({ id: "openai", provider: "openai" }),
      apiKey({ id: "openrouter", provider: "openrouter" }),
      apiKey({ id: "pinned", provider: "custom", baseUrl: "https://embed.example.com" }),
    ];
    expect(usableEmbeddingKeyId(keys, "openai", "", "openai")).toBe("openai");
    expect(usableEmbeddingKeyId(keys, "openai", "", "openrouter")).toBe("");
    expect(usableEmbeddingKeyId(keys, "openrouter", "", "openrouter")).toBe("openrouter");
    expect(usableEmbeddingKeyId(keys, "custom", CUSTOM_ENDPOINT, "pinned")).toBe("pinned");
    expect(usableEmbeddingKeyId(keys, "custom", "https://other.example.com/v1", "pinned")).toBe("");
    expect(usableEmbeddingKeyId(keys, "custom", "", "pinned")).toBe("");
    expect(usableEmbeddingKeyId(keys, "openai", "", "gone")).toBe("");
  });
});

describe("embeddingDisclosure", () => {
  it("names where text goes and who bills it for each provider", () => {
    expect(embeddingDisclosure("off", "")).toMatchObject({ destination: "Nowhere", cost: "None" });
    expect(embeddingDisclosure("openai", "")).toMatchObject({ destination: "api.openai.com", cost: "Per input token" });
    expect(embeddingDisclosure("openrouter", "")).toMatchObject({ destination: "openrouter.ai", cost: "Per input token" });
    expect(embeddingDisclosure("custom", "https://embed.example.com/v1"))
      .toMatchObject({ destination: "embed.example.com", cost: "Set by the service" });
    expect(embeddingDisclosure("local", "http://127.0.0.1:8080/v1"))
      .toMatchObject({ destination: "127.0.0.1:8080", cost: "Set by your server" });
    expect(embeddingDisclosure("custom", "http://embed.example.com/v1").destination).toBe("Enter an address");
  });
});

describe("EmbeddingsScreen", () => {
  it("saves the flat record through onSave alone, with no provider request", async () => {
    const { onSave, calls } = renderScreen();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    chooseProvider("Local");
    expect(screen.getByTestId("embeddings-destination")).toHaveTextContent("127.0.0.1:8080");
    expect(screen.getByTestId("embeddings-cost")).toHaveTextContent("Set by your server");
    await clickSave();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]).toEqual({
      provider: "local",
      model: "Qwen3-Embedding-0.6B",
      dimensions: 1024,
      endpoint: EMBEDDING_LOCAL_DEFAULT_ENDPOINT,
      queryPrefix: EMBEDDING_QWEN_QUERY_PREFIX,
      mcpAccess: "off",
    });
    expect(calls).toEqual([]);
  });

  it("shows the field error and saves nothing when the Local address is not loopback", async () => {
    const { onSave } = renderScreen();
    chooseProvider("Local");
    fireEvent.change(screen.getByRole("textbox", { name: "Embeddings base URL" }), {
      target: { value: "http://localhost:8080/v1" },
    });
    await clickSave();
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText(/not localhost/)).toBeInTheDocument();
  });

  it("offers agent access only for Local and OpenAI, off by default, with the OpenAI disclosure beside it", () => {
    renderScreen();
    expect(agentSwitch()).toBeNull();
    for (const label of ["OpenRouter", "Custom hosted"]) {
      chooseProvider(label);
      expect(agentSwitch(), label).toBeNull();
    }
    chooseProvider("Local");
    expect(agentSwitch()).toHaveAttribute("aria-checked", "false");
    chooseProvider("OpenAI");
    expect(agentSwitch()).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText(/Agents can send text to OpenAI \(api\.openai\.com\).*only in a Full Access turn/))
      .toBeInTheDocument();
  });

  it("turns agent access off again when the provider changes", async () => {
    const { onSave } = renderScreen();
    chooseProvider("Local");
    await act(async () => {
      fireEvent.click(agentSwitch()!);
    });
    expect(agentSwitch()).toHaveAttribute("aria-checked", "true");
    chooseProvider("OpenAI");
    expect(agentSwitch()).toHaveAttribute("aria-checked", "false");
    await clickSave();
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({ provider: "openai", mcpAccess: "off" });
  });

  it("does not carry a saved grant over to another provider", async () => {
    const { onSave } = renderScreen({
      provider: "local", model: "Qwen3-Embedding-0.6B", dimensions: 1024, endpoint: EMBEDDING_LOCAL_DEFAULT_ENDPOINT, mcpAccess: "local",
    });
    expect(agentSwitch()).toHaveAttribute("aria-checked", "true");
    chooseProvider("OpenAI");
    expect(agentSwitch()).toHaveAttribute("aria-checked", "false");
    chooseProvider("Local");
    // Back to the saved provider: its saved grant, and nothing to save.
    expect(agentSwitch()).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    chooseProvider("Off");
    await clickSave();
    expect(onSave.mock.calls[0]?.[0]).toEqual({ provider: "off" });
  });

  it("offers only keys the chosen provider can use, whatever the add-key default", () => {
    const keys = [
      apiKey({ id: "openai-on", provider: "openai" }),
      apiKey({ id: "openai-pinned", provider: "openai", baseUrl: "https://proxy.example.com" }),
      apiKey({ id: "openrouter-on", provider: "openrouter" }),
      apiKey({ id: "custom-pinned", provider: "custom", baseUrl: "https://embed.example.com" }),
      apiKey({ id: "custom-unpinned", provider: "custom" }),
    ];
    renderScreen({ provider: "openai" }, { keys });
    expect(offeredKeyIds(keys)).toEqual(["openai-on"]);
  });

  it("offers a Custom key only when it is pinned to the saved address", () => {
    const keys = [
      apiKey({ id: "openai-on", provider: "openai" }),
      apiKey({ id: "custom-pinned", provider: "custom", baseUrl: "https://embed.example.com" }),
      apiKey({ id: "custom-elsewhere", provider: "custom", baseUrl: "https://other.example.com" }),
      apiKey({ id: "custom-unpinned", provider: "custom" }),
    ];
    renderScreen({ provider: "custom", endpoint: CUSTOM_ENDPOINT, model: "m", dimensions: 8 }, { keys });
    expect(offeredKeyIds(keys)).toEqual(["custom-pinned"]);
  });

  it("starts a saved key the provider can no longer use unselected, says so, and saves without it", async () => {
    const keys = [apiKey({ id: "key_or", provider: "openrouter" })];
    const { onSave } = renderScreen({ provider: "openai", apiKeyId: "key_or" }, { keys });
    expect(screen.getByRole("combobox", { name: "API key" })).toHaveTextContent("None");
    expect(screen.getByText(/The saved key can no longer be used here/)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(agentSwitch()!);
    });
    await clickSave();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("apiKeyId");
  });

  it("shows a remembered test result only for the saved configuration", async () => {
    for (const [remembered, visible] of [
      [testResult({ configurationId: "cfg-1", errorMessage: "remembered failure" }), true],
      [testResult({ configurationId: "cfg-0", errorMessage: "remembered failure" }), false],
      [testResult({ errorMessage: "remembered failure" }), false],
    ] as const) {
      const view = renderScreen(LOCAL_SAVED, { configurationId: "cfg-1" }, {
        readLastSettingsCredentialTest: vi.fn(async () => remembered),
      });
      await act(async () => {});
      expect(screen.queryByText("remembered failure") !== null, remembered.configurationId ?? "none").toBe(visible);
      view.unmount();
    }
  });

  it("hides a test result once the saved configuration changes, including one that lands late", async () => {
    let finish: (result: SettingsCredentialTestResult) => void = () => undefined;
    const testSettingsCredentials = vi.fn(() => new Promise<SettingsCredentialTestResult>((resolve) => {
      finish = resolve;
    }));
    const view = renderScreen(LOCAL_SAVED, { configurationId: "cfg-1" }, {
      readLastSettingsCredentialTest: vi.fn(async () => undefined),
      testSettingsCredentials,
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Test" }));
    });
    expect(testSettingsCredentials).toHaveBeenCalledWith({ kind: "embeddings", configurationId: "cfg-1" });
    view.rerender({ ...LOCAL_SAVED, model: "other" }, { configurationId: "cfg-2" });
    await act(async () => {
      finish(testResult({ configurationId: "cfg-1", errorMessage: "late failure" }));
    });
    expect(screen.queryByText("late failure")).toBeNull();
  });

  it("describes the test text, the document prefix, and that no thread content is sent", () => {
    renderScreen({ ...LOCAL_SAVED, documentPrefix: "passage: " });
    expect(screen.getByText(/Sends one short fixed test text, with your document prefix, to the saved settings/))
      .toHaveTextContent("No thread content is sent.");
  });

  it("shows the local setup help only for Local", () => {
    renderScreen();
    expect(screen.queryByLabelText("llama-server command")).toBeNull();
    chooseProvider("Local");
    expect(screen.getByLabelText("llama-server command")).toHaveTextContent("--pooling last -ub 8192");
  });
});

describe("Embeddings nav entry", () => {
  const entry = (saved?: EmbeddingSettings, keyPresent?: boolean) =>
    modelServiceEntries(snapshot(saved, { keyPresent })).find((service) => service.focus === EMBEDDINGS_FOCUS);

  it("is a Direct API service that is off until configured", () => {
    expect(entry()).toMatchObject({ name: "Embeddings", kind: "direct-api", nav: { dot: "off", chip: "off" } });
  });

  it("needs no key for Local and flags a hosted provider without one", () => {
    const local = entry({ provider: "local", model: "m", dimensions: 8, endpoint: EMBEDDING_LOCAL_DEFAULT_ENDPOINT });
    expect(local?.nav).toEqual({});
    expect(entry({ provider: "openai" }, false)?.keyReady).toBe(false);
    expect(entry({ provider: "openai" }, true)?.keyReady).toBe(true);
  });
});

describe("managed local model settings", () => {
  it("discloses both pinned downloads before an explicit activation", async () => {
    const status = {
      model: { name: "BGE Small English v1.5", bytes: 67_582_560, context: 512 },
      runtime: { name: "llama.cpp b13435", bytes: 17_775_148 },
      selected: false, phase: "idle" as const, downloadedBytes: 0,
    };
    let current: import("@pwragent/shared/managed-embeddings").ManagedEmbeddingStatus = status;
    const setup = vi.fn(async (action: string) => {
      if (action === "enable") current = { ...status, phase: "downloading", downloadedBytes: 100 };
      return current;
    });
    renderScreen(undefined, {}, { managedEmbeddings: setup });
    expect(await screen.findByText("67.6 MB")).toBeVisible();
    expect(screen.getByText("17.8 MB")).toBeVisible();
    expect(setup.mock.calls.map(([action]) => action)).toEqual(["status"]);
    fireEvent.click(screen.getByRole("button", { name: "Set up local embeddings" }));
    expect(screen.getByText(/Downloads up to 85.4 MB/)).toBeVisible();
    expect(setup.mock.calls.map(([action]) => action)).toEqual(["status"]);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Download and enable" })));
    expect(setup.mock.calls.filter(([action]) => action === "enable")).toHaveLength(1);
    expect(screen.getByRole("progressbar", { name: "Local embedding download" })).toBeVisible();
  });
});
