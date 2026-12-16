import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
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
  type EmbeddingDraft,
} from "../EmbeddingsSettings";
import { EMBEDDINGS_FOCUS, modelServiceEntries } from "../provider-kinds";

// Only the fields this screen, its key picker and its test block read.
function snapshot(embeddings?: EmbeddingSettings, embeddingsKeyPresent?: boolean): DesktopSettingsSnapshot {
  return {
    secretStorage: { available: true, backend: "safeStorage", encrypted: true },
    apiKeys: { keys: [] },
    models: {
      ...(embeddings ? { embeddings } : {}),
      ...(embeddingsKeyPresent === undefined ? {} : { embeddingsKeyPresent }),
    },
  } as unknown as DesktopSettingsSnapshot;
}

/** A desktop API that records every method the screen touches. */
function recordingApi() {
  const calls: string[] = [];
  const api = new Proxy({}, {
    get: (_target, name) => {
      if (typeof name !== "string" || name === "then") return undefined;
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

function renderScreen(saved?: EmbeddingSettings, keyPresent?: boolean) {
  const onSave = vi.fn(async (_settings: EmbeddingSettings) => true);
  const { api, calls } = recordingApi();
  const view = (next?: EmbeddingSettings) => (
    <EmbeddingsScreen snapshot={snapshot(next, keyPresent)} desktopApi={api} saving={false} onSave={onSave} />
  );
  const result = render(view(saved));
  return { onSave, calls, rerender: (next?: EmbeddingSettings) => result.rerender(view(next)) };
}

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
    expect(embeddingSettingsFromDraft(draft({ provider: "off", model: "ignored" })))
      .toEqual({ ok: true, settings: { provider: "off" } });
  });

  it("accepts only numeric loopback addresses for Local and stores the canonical base URL", () => {
    for (const endpoint of ["http://localhost:8080/v1", "http://192.168.1.4:8080/v1", "https://example.com/v1"]) {
      const result = embeddingSettingsFromDraft(draft({ provider: "local", endpoint }));
      expect(result.ok, endpoint).toBe(false);
      if (!result.ok) expect(result.error.field).toBe("endpoint");
    }
    expect(embeddingSettingsFromDraft(draft({ provider: "local", endpoint: "http://127.0.0.1:8080" }))).toEqual({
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
    }));
    expect(http.ok).toBe(false);
    const local = embeddingSettingsFromDraft(draft({ provider: "local", apiKeyId: "key_1" }));
    expect(local).toMatchObject({ ok: true });
    expect(local.ok ? local.settings.apiKeyId : "unreached").toBeUndefined();
    const custom = embeddingSettingsFromDraft(draft({
      provider: "custom", endpoint: "https://embed.example.com/v1", model: "m", dimensions: "8", apiKeyId: "key_1",
    }));
    expect(custom).toMatchObject({ ok: true, settings: { endpoint: "https://embed.example.com/v1", apiKeyId: "key_1" } });
  });

  it("never stores an endpoint for the fixed hosted providers", () => {
    const result = embeddingSettingsFromDraft(draft({
      provider: "openrouter", endpoint: "https://elsewhere.example/v1", model: "openai/text-embedding-3-small", dimensions: "512",
    }));
    expect(result).toMatchObject({ ok: true });
    expect(result.ok ? result.settings.endpoint : "unreached").toBeUndefined();
  });

  it("bounds dimensions by the OpenAI model and leaves them optional only for OpenAI", () => {
    expect(embeddingSettingsFromDraft(draft({ provider: "openai", dimensions: "1536" })).ok).toBe(true);
    expect(embeddingSettingsFromDraft(draft({ provider: "openai", dimensions: "1537" })).ok).toBe(false);
    expect(embeddingSettingsFromDraft(draft({ provider: "openai", model: "text-embedding-3-large", dimensions: "3072" })).ok)
      .toBe(true);
    for (const dimensions of ["0", "-4", "1.5", "1e3", ""]) {
      const result = embeddingSettingsFromDraft(draft({ provider: "local", dimensions }));
      expect(result.ok, dimensions).toBe(false);
    }
    expect(embeddingSettingsFromDraft(draft({ provider: "local", dimensions: String(EMBEDDING_LIMITS.maxDimensions + 1) })).ok)
      .toBe(false);
  });

  it("measures prefixes in UTF-8 bytes, not characters", () => {
    const half = "é".repeat(EMBEDDING_LIMITS.maxPrefixBytes / 2);
    expect(embeddingSettingsFromDraft(draft({ provider: "local", queryPrefix: half })).ok).toBe(true);
    const result = embeddingSettingsFromDraft(draft({ provider: "local", documentPrefix: `${half}é` }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.field).toBe("documentPrefix");
  });

  it("stores agent access only as the provider's own scope", () => {
    expect(embeddingSettingsFromDraft(draft({ provider: "openai", agentAccess: true })))
      .toMatchObject({ ok: true, settings: { mcpAccess: "openai" } });
    expect(embeddingSettingsFromDraft(draft({ provider: "local", agentAccess: true })))
      .toMatchObject({ ok: true, settings: { mcpAccess: "local" } });
    expect(embeddingSettingsFromDraft(draft({ provider: "openai" })))
      .toMatchObject({ ok: true, settings: { mcpAccess: "off" } });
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

  it("shows the local setup help only for Local", () => {
    renderScreen();
    expect(screen.queryByLabelText("llama-server command")).toBeNull();
    chooseProvider("Local");
    expect(screen.getByLabelText("llama-server command")).toHaveTextContent("--pooling last -ub 8192");
  });
});

describe("Embeddings nav entry", () => {
  const entry = (saved?: EmbeddingSettings, keyPresent?: boolean) =>
    modelServiceEntries(snapshot(saved, keyPresent)).find((service) => service.focus === EMBEDDINGS_FOCUS);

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
