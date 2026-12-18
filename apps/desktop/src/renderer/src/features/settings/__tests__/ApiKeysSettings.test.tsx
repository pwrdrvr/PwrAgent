// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeApiKeySha256Prefix,
  type DesktopApiKeySnapshotEntry,
} from "@pwragent/shared/api-keys";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import { chooseSelectOption, selectOptionLabels } from "../../../test/select";
import { tabEscapes } from "../../../test/tab-walk";
import type { DesktopApi } from "../../../lib/desktop-api";
import { AddApiKeyDialog } from "../AddApiKeyDialog";
import { ApiKeyPicker } from "../ApiKeyPicker";
import { ApiKeysScreen } from "../ApiKeysSettings";

afterEach(() => {
  cleanup();
});

function encodeB64Url(text: string): string {
  return Buffer.from(text, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function makeSnapshot(overrides: {
  keys?: DesktopApiKeySnapshotEntry[];
  audioKeyId?: string;
  openaiDecisionsKeyId?: string;
  legacyAudio?: boolean;
  legacyOpenaiDecisions?: boolean;
} = {}): DesktopSettingsSnapshot {
  return {
    fetchedAt: Date.UTC(2026, 10, 1),
    configPath: "/tmp/config.toml",
    secretStorage: { available: true, backend: "safeStorage", encrypted: true },
    apiKeys: {
      keys: overrides.keys ?? [],
      legacySlots: {
        audioTranscription: overrides.legacyAudio ?? false,
        openaiDecisions: overrides.legacyOpenaiDecisions ?? false,
        decisionJev: false,
        decisionLocal: false,
        researchMathos: false,
        codexModelProviderIds: [],
      },
    },
    models: {
      audioTranscriptionApiKeyId: overrides.audioKeyId,
      openaiDecisions: {
        ...(overrides.openaiDecisionsKeyId ? { apiKeyId: overrides.openaiDecisionsKeyId } : {}),
        apiKey: { configured: Boolean(overrides.openaiDecisionsKeyId), source: "keychain", writable: true },
      },
      codex: { providers: [] },
    },
  } as unknown as DesktopSettingsSnapshot;
}

const SAMPLE_OPENAI_KEY: DesktopApiKeySnapshotEntry = {
  id: "ak_openai000001",
  provider: "openai",
  name: "Work OpenAI",
  note: "Production transcription and decisions project",
  fingerprint: "sk-proj-…4a9f",
  valueSha256Prefix: computeApiKeySha256Prefix("sk-proj-existingsecretvalue4a9f"),
  organizationId: "org-work",
  projectId: "proj_prod",
  expiresAt: "2020-01-01",
  expiresAtSource: "user",
  allowedFeatures: ["audio_transcription", "openai_decisions"],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  secretStored: true,
  boundFeatures: [
    { feature: "audio_transcription", label: "Audio transcription" },
    { feature: "openai_decisions", label: "OpenAI Decisions" },
  ],
};

describe("ApiKeysScreen, AddApiKeyDialog, and ApiKeyPicker (PWR-252)", () => {
  it("renders provider-grouped keys, legacy promotion, and delete confirmation listing all bound features", async () => {
    const deleteApiKey = vi.fn().mockResolvedValue({
      snapshot: makeSnapshot({ keys: [] }),
    });
    const promoteLegacyApiKey = vi.fn().mockResolvedValue({
      snapshot: makeSnapshot({ keys: [SAMPLE_OPENAI_KEY], legacyAudio: false }),
    });
    const onApplySnapshot = vi.fn();
    const desktopApi = {
      deleteApiKey,
      promoteLegacyApiKey,
      createApiKey: vi.fn(),
      updateApiKey: vi.fn(),
      rotateApiKey: vi.fn(),
      testApiKey: vi.fn(),
    } as unknown as DesktopApi;

    render(
      <ApiKeysScreen
        snapshot={makeSnapshot({ keys: [SAMPLE_OPENAI_KEY], legacyAudio: true })}
        desktopApi={desktopApi}
        saving={false}
        onApplySnapshot={onApplySnapshot}
      />,
    );

    expect(screen.getByText("Work OpenAI")).toBeTruthy();
    expect(screen.getByText("sk-proj-…4a9f")).toBeTruthy();
    expect(screen.getByText("Production transcription and decisions project")).toBeTruthy();
    expect(screen.getByText(/Expired/)).toBeTruthy();
    expect(screen.getByText("Legacy Audio transcription key")).toBeTruthy();

    // Promote legacy key
    fireEvent.click(screen.getByRole("button", { name: "Promote to named key" }));
    await waitFor(() => expect(promoteLegacyApiKey).toHaveBeenCalledWith({ feature: "audio_transcription" }));

    // Open Delete confirmation -> lists every bound feature
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Audio transcription");
    expect(dialog.textContent).toContain("OpenAI Decisions");
    expect(tabEscapes(dialog)).toEqual({ forward: [], backward: [] });

    fireEvent.click(screen.getByRole("button", { name: "Delete key" }));
    await waitFor(() => expect(deleteApiKey).toHaveBeenCalledWith({ id: "ak_openai000001" }));
    expect(onApplySnapshot).toHaveBeenCalled();
  });

  it("AddApiKeyDialog auto-detects provider, warns on duplicate paste, detects JWT exp, toggles Clear all / Select all, and tests key", async () => {
    const createApiKey = vi.fn<NonNullable<DesktopApi["createApiKey"]>>().mockResolvedValue({
      key: SAMPLE_OPENAI_KEY,
      snapshot: makeSnapshot({ keys: [SAMPLE_OPENAI_KEY] }),
    });
    const testApiKey = vi.fn().mockResolvedValue({
      ok: true,
      summary: "OpenRouter key verified.",
      detectedExpiresAt: "2027-08-01T00:00:00.000Z",
      detectedExpiresAtSource: "detected",
    });
    const onCreated = vi.fn();
    const onClose = vi.fn();
    const desktopApi = { createApiKey, testApiKey } as unknown as DesktopApi;

    render(
      <AddApiKeyDialog
        snapshot={makeSnapshot({ keys: [SAMPLE_OPENAI_KEY], audioKeyId: SAMPLE_OPENAI_KEY.id })}
        desktopApi={desktopApi}
        onCreated={onCreated}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(tabEscapes(dialog)).toEqual({ forward: [], backward: [] });

    const keyInput = screen.getByLabelText("API key") as HTMLInputElement;
    // Duplicate paste warning
    fireEvent.change(keyInput, { target: { value: "sk-proj-existingsecretvalue4a9f" } });
    expect(screen.getByText(/matches an existing saved key \(Work OpenAI\)/)).toBeTruthy();

    // Auto-binding hints: audio_transcription is already bound -> keeps current key; openai_decisions & research_harness_model are unbound -> auto-select
    expect(screen.getByText(/Available to pick \(keeps current key\)/)).toBeTruthy();
    expect(screen.getAllByText(/Will auto-select \(currently unset\)/).length).toBe(2);
    expect(screen.getByText("Available to pick in Embeddings")).toBeTruthy();

    // Compatible features start checked except opt-in Agent environment ->
    // 1-click Select all -> 1-click Clear all
    expect((screen.getByLabelText(/Audio transcription/) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Agent environment/) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    expect((screen.getByLabelText(/Agent environment/) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    expect((screen.getByLabelText(/Audio transcription/) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    expect((screen.getByLabelText(/Audio transcription/) as HTMLInputElement).checked).toBe(true);

    // JWT local exp detection
    const jwt = `${encodeB64Url(JSON.stringify({ alg: "HS256" }))}.${encodeB64Url(JSON.stringify({ exp: 1800000000 }))}.sig`;
    fireEvent.change(keyInput, { target: { value: jwt } });
    expect(screen.getByText("Detected")).toBeTruthy();

    // Prefix auto-detection switches provider to OpenRouter, clears stale JWT Detected expiry, and Test key detects expiry
    fireEvent.change(keyInput, { target: { value: "sk-or-v1-newopenrouterkey12345" } });
    expect(screen.getByText("Detected OpenRouter")).toBeTruthy();
    expect(screen.queryByText("Detected")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Test key" }));
    await waitFor(() => expect(testApiKey).toHaveBeenCalled());
    expect(screen.getByText(/OpenRouter key verified\./)).toBeTruthy();
    expect(screen.getByText("Detected")).toBeTruthy();

    // Submit saves key
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(createApiKey).toHaveBeenCalled());
    const [savedKey] = createApiKey.mock.calls[0]!;
    expect(savedKey.allowedFeatures).toContain("embeddings");
    expect(savedKey.bindFeatures ?? []).not.toContainEqual(expect.objectContaining({ feature: "embeddings" }));
    expect(onCreated).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("ApiKeyPicker shows env override, eligible keys, muted disabled keys with Enable…, and legacy promotion", async () => {
    const disabledOpenAIKey: DesktopApiKeySnapshotEntry = {
      ...SAMPLE_OPENAI_KEY,
      id: "ak_openai000002",
      name: "Audio-only OpenAI",
      fingerprint: "sk-proj-…9999",
      allowedFeatures: ["audio_transcription"],
      boundFeatures: [],
    };
    const updateApiKey = vi.fn().mockResolvedValue({
      snapshot: makeSnapshot({
        keys: [SAMPLE_OPENAI_KEY, { ...disabledOpenAIKey, allowedFeatures: ["audio_transcription", "openai_decisions"] }],
      }),
    });
    const promoteLegacyApiKey = vi.fn().mockResolvedValue({
      key: SAMPLE_OPENAI_KEY,
      snapshot: makeSnapshot({ keys: [SAMPLE_OPENAI_KEY] }),
    });
    const onSelectKeyId = vi.fn();
    const onApplySnapshot = vi.fn();

    render(
      <ApiKeyPicker
        label="API key"
        feature="openai_decisions"
        snapshot={makeSnapshot({
          keys: [SAMPLE_OPENAI_KEY, disabledOpenAIKey],
          legacyOpenaiDecisions: true,
        })}
        desktopApi={{
          createApiKey: vi.fn(),
          updateApiKey,
          promoteLegacyApiKey,
        } as unknown as DesktopApi}
        selectedKeyId={undefined}
        envOverrideName="PWRAGENT_OPENAI_DECISIONS_API_KEY"
        envOverrideActive
        legacyConfigured
        onSelectKeyId={onSelectKeyId}
        onApplySnapshot={onApplySnapshot}
      />,
    );

    // Env override notice
    expect(screen.getByText(/PWRAGENT_OPENAI_DECISIONS_API_KEY/)).toBeTruthy();

    // Muted sub-group lists Audio-only OpenAI with Enable… button
    expect(screen.getByText(/Audio-only OpenAI/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Enable…" }));
    await waitFor(() =>
      expect(updateApiKey).toHaveBeenCalledWith({
        id: "ak_openai000002",
        allowedFeatures: ["audio_transcription", "openai_decisions"],
      }),
    );
    expect(onSelectKeyId).toHaveBeenCalledWith("ak_openai000002");

    // Legacy promotion button
    fireEvent.click(screen.getByRole("button", { name: "Promote to named key" }));
    await waitFor(() =>
      expect(promoteLegacyApiKey).toHaveBeenCalledWith({ feature: "openai_decisions" }),
    );

    // Picker dropdown lists eligible key, legacy key, None, and + Add OpenAI key…
    const trigger = screen.getByRole("combobox", { name: "API key" });
    const labels = selectOptionLabels(trigger);
    expect(labels).toContain("Work OpenAI · sk-proj-…4a9f");
    expect(labels).toContain("Legacy OpenAI Decisions key");
    expect(labels).toContain("None");
    expect(labels).toContain("+ Add OpenAI key…");

    chooseSelectOption(trigger, "Work OpenAI · sk-proj-…4a9f");
    await waitFor(() => expect(onSelectKeyId).toHaveBeenCalledWith("ak_openai000001"));
  });

  it("ApiKeyPicker guards onCreated eligibility and RotateApiKeyDialog starts with blank expiration", async () => {
    const onSelectKeyId = vi.fn();
    const ineligibleKey: DesktopApiKeySnapshotEntry = {
      ...SAMPLE_OPENAI_KEY,
      id: "ak_openai000099",
      name: "Audio Only New",
      allowedFeatures: ["audio_transcription"],
    };
    const createApiKey = vi.fn(async () => ({
      key: ineligibleKey,
      snapshot: makeSnapshot({ keys: [SAMPLE_OPENAI_KEY, ineligibleKey] }),
    }));
    const rotateApiKey = vi.fn(async () => ({
      key: { ...SAMPLE_OPENAI_KEY, expiresAt: undefined, expiresAtSource: undefined },
      snapshot: makeSnapshot({ keys: [SAMPLE_OPENAI_KEY] }),
    }));

    render(
      <ApiKeyPicker
        deferBind
        label="API key"
        feature="openai_decisions"
        snapshot={makeSnapshot({ keys: [SAMPLE_OPENAI_KEY] })}
        desktopApi={{ createApiKey } as unknown as DesktopApi}
        selectedKeyId={undefined}
        onSelectKeyId={onSelectKeyId}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "+ Add key" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("API key"), {
      target: { value: "sk-proj-newkeyvalue00001234" },
    });
    // Uncheck OpenAI Decisions before saving -> key is ineligible for openai_decisions
    fireEvent.click(within(dialog).getByLabelText(/OpenAI Decisions/));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(createApiKey).toHaveBeenCalled());
    // deferBind omits openai_decisions from bindFeatures, and onCreated refuses to select ineligible key
    const createReq = (createApiKey.mock.calls as unknown as [{ bindFeatures?: Array<{ feature: string }> }][])[0]?.[0];
    expect(createReq?.bindFeatures?.some((b) => b.feature === "openai_decisions")).toBeFalsy();
    expect(onSelectKeyId).not.toHaveBeenCalled();

    cleanup();

    const expiredDetectedKey: DesktopApiKeySnapshotEntry = {
      ...SAMPLE_OPENAI_KEY,
      expiresAt: "2025-01-01",
      expiresAtSource: "detected",
    };
    render(
      <ApiKeysScreen
        snapshot={makeSnapshot({ keys: [expiredDetectedKey] })}
        desktopApi={{ rotateApiKey } as unknown as DesktopApi}
        saving={false}
        onApplySnapshot={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Rotate" }));
    const rotateDialog = screen.getByRole("dialog");
    const expiryInput = within(rotateDialog).getByLabelText("New expiration date") as HTMLInputElement;
    expect(expiryInput.value).toBe("");
    fireEvent.change(within(rotateDialog).getByLabelText("New API key"), {
      target: { value: "sk-proj-rotatedfreshkey9999" },
    });
    fireEvent.click(within(rotateDialog).getByRole("button", { name: "Rotate key" }));
    await waitFor(() =>
      expect(rotateApiKey).toHaveBeenCalledWith({
        id: expiredDetectedKey.id,
        value: "sk-proj-rotatedfreshkey9999",
        expiresAt: null,
      }),
    );
  });
});
