// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopApiKeySnapshotEntry } from "@pwragent/shared/api-keys";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { ProviderEnvOverlay, ProviderEnvOverlays } from "@pwragent/shared/provider-env-overlays";
import { chooseSelectOption } from "../../../test/select";
import { ProviderEnvironmentSettings, providerEnvRowProblems } from "../ProviderEnvironmentSettings";

afterEach(() => {
  cleanup();
});

const BEDROCK_KEY: DesktopApiKeySnapshotEntry = {
  id: "ak_bedrock0001",
  provider: "custom",
  name: "Bedrock team token",
  fingerprint: "ABSK…7Qf2",
  valueSha256Prefix: "0123abcd",
  allowedFeatures: ["agent_environment"],
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  secretStored: true,
  boundFeatures: [],
};

function snapshot(overlays?: ProviderEnvOverlays): DesktopSettingsSnapshot {
  return {
    fetchedAt: Date.UTC(2026, 11, 15),
    configPath: "/tmp/config.toml",
    secretStorage: { available: true, backend: "safeStorage", encrypted: true },
    apiKeys: {
      keys: [BEDROCK_KEY],
      legacySlots: {
        audioTranscription: false,
        openaiDecisions: false,
        decisionJev: false,
        decisionLocal: false,
        researchMathos: false,
        codexModelProviderIds: [],
      },
    },
    models: {
      codex: { providers: [] },
      ...(overlays ? { providerEnvOverlays: overlays } : {}),
    },
  } as unknown as DesktopSettingsSnapshot;
}

function renderSection(overlays?: ProviderEnvOverlays) {
  const onSave = vi.fn(async (_overlay: ProviderEnvOverlay) => true);
  render(
    <ProviderEnvironmentSettings
      backendId="claude"
      providerLabel="Claude Code"
      snapshot={snapshot(overlays)}
      saving={false}
      onSave={onSave}
    />,
  );
  return { onSave };
}

describe("ProviderEnvironmentSettings", () => {
  it("adds a preset's rows and saves the vault key as its id", async () => {
    const { onSave } = renderSection();
    fireEvent.click(screen.getByRole("button", { name: "Amazon Bedrock" }));
    expect((screen.getByRole("textbox", { name: "Name of CLAUDE_CODE_USE_BEDROCK" }) as HTMLInputElement).value)
      .toBe("CLAUDE_CODE_USE_BEDROCK");

    fireEvent.click(screen.getByRole("button", { name: "Save environment and models" }));
    expect(await screen.findByText("Choose a vault key.")).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();

    chooseSelectOption(
      screen.getByRole("combobox", { name: "Vault key for AWS_BEARER_TOKEN_BEDROCK" }),
      "Bedrock team token · ABSK…7Qf2",
    );
    fireEvent.click(screen.getByRole("button", { name: "Save environment and models" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toEqual({
      env: [
        { name: "CLAUDE_CODE_USE_BEDROCK", value: { kind: "literal", value: "1" } },
        { name: "AWS_REGION", value: { kind: "literal", value: "us-east-1" } },
        { name: "AWS_BEARER_TOKEN_BEDROCK", value: { kind: "secretRef", apiKeyId: "ak_bedrock0001" } },
      ],
      customModels: [],
    });
  });

  it("refuses a key typed as a plain value and offers the vault instead", async () => {
    const { onSave } = renderSection();
    fireEvent.click(screen.getByRole("button", { name: "Add variable" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name of variable 1" }), { target: { value: "ANTHROPIC_AUTH_TOKEN" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Value of ANTHROPIC_AUTH_TOKEN" }), { target: { value: "gw_live_1234" } });
    expect(screen.getByText(/ANTHROPIC_AUTH_TOKEN holds a credential/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save environment and models" }));
    expect(onSave).not.toHaveBeenCalled();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Name of ANTHROPIC_AUTH_TOKEN");
  });

  it("shows a saved row whose vault key was deleted without waiting for an edit", () => {
    renderSection({
      claude: {
        env: [{ name: "AWS_BEARER_TOKEN_BEDROCK", value: { kind: "secretRef", apiKeyId: "ak_deleted0001" } }],
        customModels: [],
      },
    });
    expect(screen.getByText("This vault key was deleted. Choose another.")).toBeTruthy();
  });

  it("keeps each row's own controls when an earlier row is removed", () => {
    renderSection({
      claude: {
        env: ["FIRST_VAR", "SECOND_VAR", "THIRD_VAR"].map((name) => ({ name, value: { kind: "literal" as const, value: "" } })),
        customModels: [],
      },
    });
    const second = screen.getByRole("textbox", { name: "Name of SECOND_VAR" }) as HTMLInputElement;
    second.focus();
    fireEvent.click(screen.getByRole("button", { name: "Remove FIRST_VAR" }));
    expect((document.activeElement as HTMLInputElement).value).toBe("SECOND_VAR");
    expect(document.activeElement).toBe(second);
  });

  it("gives every row its own key after a removal is discarded", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      renderSection({
        claude: {
          env: ["FIRST_VAR", "SECOND_VAR"].map((name) => ({ name, value: { kind: "literal" as const, value: "" } })),
          customModels: [],
        },
      });
      fireEvent.click(screen.getByRole("button", { name: "Remove FIRST_VAR" }));
      fireEvent.click(screen.getByRole("button", { name: "Discard environment and models changes" }));
      expect(screen.getAllByRole("textbox", { name: /^Name of / }).map((input) => (input as HTMLInputElement).value))
        .toEqual(["FIRST_VAR", "SECOND_VAR"]);
      expect(errors.mock.calls.filter(([message]) => String(message).includes("same key"))).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it("explains that turn keys stop working with another endpoint", () => {
    renderSection({
      claude: { env: [{ name: "ANTHROPIC_BASE_URL", value: { kind: "literal", value: "https://openrouter.ai/api" } }], customModels: [] },
    });
    expect(screen.getByRole("note").textContent).toContain("Claude turn keys are off with this setup.");
  });

  it("adds a custom model and saves it with the rows", async () => {
    const { onSave } = renderSection({
      claude: { env: [{ name: "CLAUDE_CODE_USE_VERTEX", value: { kind: "literal", value: "1" } }], customModels: [] },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Model ID" }), { target: { value: "claude-opus-4-1@20250805" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Label (optional)" }), { target: { value: "Opus 4.1 · Vertex" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Context window (tokens)" }), { target: { value: "200,000" } });
    fireEvent.click(screen.getByRole("button", { name: "Add model" }));
    expect(screen.getByText("claude-opus-4-1@20250805")).toBeTruthy();

    fireEvent.change(screen.getByRole("textbox", { name: "Model ID" }), { target: { value: "claude-opus-4-1@20250805" } });
    fireEvent.click(screen.getByRole("button", { name: "Add model" }));
    expect(screen.getByRole("alert").textContent).toContain("is already in the list");

    fireEvent.click(screen.getByRole("button", { name: "Save environment and models" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].customModels).toEqual([
      { id: "claude-opus-4-1@20250805", label: "Opus 4.1 · Vertex", contextWindow: 200000 },
    ]);
  });
});

describe("providerEnvRowProblems work", () => {
  // The editor recomputes row problems on every render; each vault row used
  // to scan every row for the base URL and every key for its own.
  it.each([8, 16, 32])("reads %i rows a fixed number of times each", (count) => {
    let reads = 0;
    const rows = Array.from({ length: count }, (_, index) => ({
      name: `ROW${index}_TOKEN`,
      value: { kind: "secretRef" as const, apiKeyId: `ak_${String(index).padStart(10, "0")}` },
    }));
    const env = new Proxy(rows, {
      get(target, property, receiver) {
        if (typeof property === "string" && /^\d+$/.test(property)) reads++;
        return Reflect.get(target, property, receiver);
      },
    });
    const keys = rows.map((row) => ({ ...BEDROCK_KEY, id: row.value.apiKeyId }));
    providerEnvRowProblems("claude", { env, customModels: [] }, keys);
    expect(reads).toBeLessThanOrEqual(12 * count);
  });
});
