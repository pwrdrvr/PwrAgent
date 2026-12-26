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

const picker = () => screen.getByRole("combobox", { name: "Embedding model" });

function chooseProvider(label: string) {
  fireEvent.click(picker());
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
    chooseProvider("Your own server");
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
    chooseProvider("Your own server");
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
    chooseProvider("Your own server");
    expect(agentSwitch()).toHaveAttribute("aria-checked", "false");
    chooseProvider("OpenAI");
    expect(agentSwitch()).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText(/Agents can send text to OpenAI \(api\.openai\.com\).*only in a Full Access turn/))
      .toBeInTheDocument();
  });

  it("turns agent access off again when the provider changes", async () => {
    const { onSave } = renderScreen();
    chooseProvider("Your own server");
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
    chooseProvider("Your own server");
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
    chooseProvider("Your own server");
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
  type ManagedStatus = import("@pwragent/shared/managed-embeddings").ManagedEmbeddingStatus;
  const IDLE: ManagedStatus = {
    model: { name: "BGE Small English v1.5", bytes: 67_582_560, context: 512 },
    runtime: { name: "llama.cpp b13435", bytes: 17_775_148 },
    selected: false, phase: "idle", downloadedBytes: 0,
  };
  const TOTAL = IDLE.model.bytes + IDLE.runtime.bytes;
  const BGE = "BGE Small · On this device";
  const OPENAI_SAVED: EmbeddingSettings = { provider: "openai", model: "text-embedding-3-small", dimensions: 1536 };
  const MANAGED_SAVED: EmbeddingSettings = { provider: "local", managedLocal: true, mcpAccess: "off" };

  /** An owner that answers each action from `next`, and `status` with the last answer. */
  function owner(initial: ManagedStatus, next: Partial<Record<"enable" | "cancel", ManagedStatus>> = {}) {
    let current = initial;
    const request = vi.fn(async (action: string) => {
      if (action === "enable" && next.enable) current = next.enable;
      if (action === "cancel" && next.cancel) current = next.cancel;
      return current;
    });
    return {
      request,
      actions: () => request.mock.calls.map(([action]) => action).filter((action) => action !== "status"),
      set: async (status: ManagedStatus) => {
        current = status;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_100);
        });
      },
    };
  }

  const status = () => screen.getByTestId("embeddings-status");

  /** Opens the picker once the owner has answered, so the managed row is listed. */
  async function chooseManaged() {
    await screen.findByTestId("embeddings-status");
    await act(async () => {});
    picker().focus();
    chooseProvider(BGE);
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("recovers from a failed first status read and retains restart controls across a later failure", async () => {
    vi.useFakeTimers();
    const setup = owner({ ...IDLE, selected: true });
    setup.request.mockRejectedValueOnce(new Error("offline"));
    renderScreen(MANAGED_SAVED, {}, { managedEmbeddings: setup.request });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
    expect(screen.getByRole("button", { name: "Start local model" })).toBeVisible();
    setup.request.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByRole("button", { name: "Start local model" })).toBeVisible();
    await setup.set({ ...IDLE, selected: true, phase: "ready" });
    expect(screen.getByText("Ready")).toBeVisible();
    expect(setup.actions()).toEqual([]);
  });

  it("does not retry an unsupported owner's null status", async () => {
    vi.useFakeTimers();
    const request = vi.fn(async () => null);
    renderScreen(undefined, {}, { managedEmbeddings: request });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(request).toHaveBeenCalledOnce();
  });

  it("lists the managed model in the one picker, with its total, beside every other choice", async () => {
    const setup = owner(IDLE);
    renderScreen(OPENAI_SAVED, {}, { managedEmbeddings: setup.request });
    await act(async () => {});
    fireEvent.click(picker());
    const managed = screen.getByRole("option", { name: BGE });
    expect(managed).toHaveAccessibleDescription("Recommended · 85.4 MB download · no API key");
    expect(screen.getAllByRole("option")).toHaveLength(6);
    expect(screen.getByRole("group", { name: "On this device" })).toContainElement(managed);
    expect(screen.getByRole("group", { name: "Hosted · text leaves this device" }))
      .toContainElement(screen.getByRole("option", { name: "OpenAI" }));
    expect(setup.actions()).toEqual([]);
  });

  it("does not list the managed model where no owner runs it", async () => {
    renderScreen(OPENAI_SAVED);
    await act(async () => {});
    fireEvent.click(picker());
    expect(screen.queryByRole("option", { name: BGE })).toBeNull();
    expect(screen.getByRole("option", { name: "Your own server" })).toBeInTheDocument();
  });

  it("choosing it only asks: the sizes show, nothing downloads, and the saved provider stays in use", async () => {
    const setup = owner(IDLE);
    const { onSave, calls } = renderScreen(OPENAI_SAVED, {}, { managedEmbeddings: setup.request });
    await chooseManaged();
    expect(picker()).toHaveTextContent(BGE);
    expect(picker()).toHaveFocus();
    expect(setup.actions()).toEqual([]);
    expect(screen.getByText("Download 85.4 MB and enable?")).toBeVisible();
    expect(screen.getByText(/67\.6 MB model \+ 17\.8 MB runtime/)).toBeVisible();
    const confirm = screen.getByRole("button", { name: "Download and enable" });
    expect(confirm).toHaveAccessibleDescription(/OpenAI stays in use until this model answers a test input\./);
    expect(status()).toHaveTextContent("In use · OpenAI · text-embedding-3-small");
    // Nothing to save: the hosted fields, agent access and Save step aside.
    expect(screen.queryByTestId("embeddings-destination")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(agentSwitch()).toBeNull();
    expect(onSave).not.toHaveBeenCalled();
    // The saved provider's connection test may read its last result; nothing else runs.
    expect(calls.filter((name) => name !== "readLastSettingsCredentialTest")).toEqual([]);
  });

  it("downloads on Download and enable, shows progress with Cancel in the same place, and holds the picker", async () => {
    const setup = owner(IDLE, { enable: { ...IDLE, phase: "downloading", downloadedBytes: 41_900_000 } });
    renderScreen(OPENAI_SAVED, {}, { managedEmbeddings: setup.request });
    await chooseManaged();
    const confirm = screen.getByRole("button", { name: "Download and enable" });
    confirm.focus();
    await act(async () => fireEvent.click(confirm));
    expect(setup.actions()).toEqual(["enable"]);
    expect(screen.getByRole("progressbar", { name: "Download 49%" })).toBeVisible();
    expect(screen.getByText("41.9 MB of 85.4 MB")).toBeVisible();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(picker()).toBeDisabled();
    expect(status()).toHaveTextContent("In use · OpenAI");
  });

  it("cancels a download and returns to the consent without switching", async () => {
    const setup = owner(
      { ...IDLE, phase: "downloading", downloadedBytes: 1_000_000 },
      { cancel: IDLE },
    );
    renderScreen(OPENAI_SAVED, {}, { managedEmbeddings: setup.request });
    const cancel = await screen.findByRole("button", { name: "Cancel" });
    expect(picker()).toHaveTextContent(BGE);
    cancel.focus();
    await act(async () => fireEvent.click(cancel));
    expect(setup.actions()).toEqual(["cancel"]);
    expect(screen.getByRole("button", { name: "Download and enable" })).toHaveFocus();
    expect(status()).toHaveTextContent("In use · OpenAI");
  });

  it("leaves the consent without downloading and returns focus to the picker", async () => {
    const setup = owner(IDLE);
    renderScreen(undefined, {}, { managedEmbeddings: setup.request });
    await chooseManaged();
    expect(screen.getByRole("button", { name: "Download and enable" }))
      .toHaveAccessibleDescription(/Embeddings stay off until this model answers a test input\./);
    const cancel = screen.getByRole("button", { name: "Cancel" });
    cancel.focus();
    fireEvent.click(cancel);
    expect(screen.queryByText("Download 85.4 MB and enable?")).not.toBeInTheDocument();
    expect(picker()).toHaveTextContent("Off");
    expect(picker()).toHaveFocus();
    expect(setup.actions()).toEqual([]);
  });

  it("offers no Cancel while the setting is being written, and holds focus in the setup group", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const setup = owner({ ...IDLE, phase: "starting", downloadedBytes: TOTAL });
    renderScreen(OPENAI_SAVED, {}, { managedEmbeddings: setup.request });
    const cancel = await screen.findByRole("button", { name: "Cancel" });
    cancel.focus();
    await setup.set({ ...IDLE, phase: "activating", downloadedBytes: TOTAL });
    expect(screen.getByText("Saving the local model as your embeddings provider.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Local model setup" })).toHaveFocus();
  });

  it("keeps the saved provider after a failed setup and retries in the same place without a second consent", async () => {
    const setup = owner(
      { ...IDLE, phase: "failed", error: "Local embedding setup failed. Retry the download or start." },
      { enable: { ...IDLE, phase: "downloading", downloadedBytes: 0 } },
    );
    renderScreen(OPENAI_SAVED, {}, { managedEmbeddings: setup.request });
    await chooseManaged();
    expect(screen.getByText("Setup failed")).toBeVisible();
    expect(screen.getByText(/OpenAI is still in use\. Retrying may download both files again/)).toBeVisible();
    expect(status()).toHaveTextContent("In use · OpenAI");
    const retry = screen.getByRole("button", { name: "Try again" });
    retry.focus();
    await act(async () => fireEvent.click(retry));
    expect(setup.actions()).toEqual(["enable"]);
    expect(screen.queryByText(/and enable\?/)).not.toBeInTheDocument();
    expect(screen.getByText("Looking for verified files already on this device.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("starts a saved, stopped model without a second consent", async () => {
    const setup = owner({ ...IDLE, selected: true }, { enable: { ...IDLE, selected: true, phase: "starting" } });
    renderScreen(MANAGED_SAVED, {}, { managedEmbeddings: setup.request });
    const start = await screen.findByRole("button", { name: "Start local model" });
    expect(picker()).toHaveTextContent(BGE);
    expect(screen.getByText(/Starting may download both files again/)).toBeVisible();
    expect(status()).toHaveTextContent(`Stopped · ${BGE}`);
    await act(async () => fireEvent.click(start));
    expect(setup.actions()).toEqual(["enable"]);
    expect(screen.queryByText(/and enable\?/)).not.toBeInTheDocument();
  });

  it("reports Ready only for a selected, answering model", async () => {
    const setup = owner({ ...IDLE, selected: true, phase: "ready", downloadedBytes: TOTAL });
    renderScreen(MANAGED_SAVED, {}, { managedEmbeddings: setup.request });
    expect(await screen.findByText("Ready")).toBeVisible();
    expect(status()).toHaveTextContent(`In use · ${BGE}`);
    expect(screen.queryByTestId("embeddings-destination")).toBeNull();
    expect(agentSwitch()).toHaveAttribute("aria-checked", "false");
  });

  it("says why Start is unavailable while Embeddings has unsaved edits", async () => {
    const setup = owner({ ...IDLE, selected: true });
    renderScreen(MANAGED_SAVED, {}, { managedEmbeddings: setup.request });
    const start = await screen.findByRole("button", { name: "Start local model" });
    expect(start).toBeEnabled();
    await act(async () => {
      fireEvent.click(agentSwitch()!);
    });
    expect(start).toBeDisabled();
    expect(start).toHaveAccessibleDescription("Save or discard your Embeddings changes first.");
  });

  it("switches from the saved managed model to a hosted provider through the same picker", async () => {
    const setup = owner({ ...IDLE, selected: true, phase: "ready", downloadedBytes: TOTAL });
    const { onSave } = renderScreen(MANAGED_SAVED, {}, { managedEmbeddings: setup.request });
    await screen.findByText("Ready");
    chooseProvider("OpenAI");
    expect(screen.queryByTestId("managed-embeddings-ready")).toBeNull();
    expect(screen.getByTestId("embeddings-destination")).toHaveTextContent("api.openai.com");
    expect(status()).toHaveTextContent(`In use · ${BGE}`);
    await clickSave();
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({ provider: "openai", mcpAccess: "off" });
    expect(setup.actions()).toEqual([]);
  });
});
