import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationLaunchpadDefaults } from "@pwragent/shared/contracts/navigation";
import type { AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import { normalizeImageFile } from "../../../lib/image-normalization";
import { chooseEffort, chooseModelSettingsOption, modelSettingsPill } from "../../../test/model-settings";
import { FactoryProjectBrief } from "../FactoryProjectBrief";

vi.mock("../../../lib/image-normalization", () => ({
  normalizeImageFile: vi.fn(),
}));

const aster = { key: "directory:/example/aster", label: "Aster", path: "/example/aster" };
const PILL = "Model for the planning thread";

const backends = [
  {
    kind: "codex",
    label: "Codex",
    available: true,
    capabilities: { createThread: true },
    launchpadOptions: {
      models: [
        { id: "gpt-5.5", label: "GPT-5.5", current: true, supportsReasoning: true, reasoningEfforts: ["low", "medium", "high"] },
        { id: "gpt-5.5-mini", label: "GPT-5.5 mini", supportsReasoning: true, reasoningEfforts: ["low", "medium"] },
      ],
      reasoningEfforts: ["low", "medium", "high"],
    },
  },
  {
    kind: "claude",
    label: "Claude",
    available: true,
    capabilities: { createThread: true },
    launchpadOptions: {
      models: [
        { id: "claude-opus-5-5", label: "Opus 5.5", current: true, supportsReasoning: true, reasoningEfforts: ["low", "high", "max"] },
      ],
    },
  },
] as unknown as BackendSummary[];

function pasteImage(input: HTMLElement, file: File): void {
  fireEvent.paste(input, {
    clipboardData: {
      files: [file],
      getData: () => "",
      items: [{ getAsFile: () => file, kind: "file", type: file.type }],
      types: ["Files"],
    },
  });
}

function briefApi(defaults: NavigationLaunchpadDefaults) {
  const materializeDirectoryLaunchpad = vi.fn(async (_request: unknown) => ({ backend: defaults.backend, threadId: "planned" }));
  const api = {
    getNavigationLaunchpadConfig: vi.fn(async () => ({ defaults })),
    materializeDirectoryLaunchpad,
    submitThreadReply: vi.fn(async () => ({ queueStatus: "started" })),
    openFactoryThread: vi.fn(async () => {}),
    listBackends: vi.fn(),
  };
  return { api, materializeDirectoryLaunchpad };
}

describe("FactoryProjectBrief", () => {
  beforeEach(() => {
    vi.mocked(normalizeImageFile).mockImplementation(async (file) => ({
      conversionPath: "renderer",
      dataUrl: `data:image/png;base64,${file.name}`,
      height: 24,
      mimeType: "image/png",
      original: { height: 24, mimeType: file.type, name: file.name, size: file.size, width: 32 },
      size: file.size,
      width: 32,
    }));
  });
  afterEach(() => vi.clearAllMocks());

  // The old panel showed "New worktree · Isolated" while starting in the
  // project's own work mode, had no way to attach a screenshot, and always
  // started on the project's default model. Each choice on the panel must be
  // what the start request carries.
  it("starts the planning thread with the pasted screenshots, chosen workspace, model and effort", async () => {
    const { api, materializeDirectoryLaunchpad } = briefApi({
      backend: "codex", executionMode: "default", workMode: "local", model: "gpt-5.5", reasoningEffort: "high",
    });
    render(<FactoryProjectBrief project={aster} api={api as never} backends={backends} />);
    await waitFor(() => expect(modelSettingsPill(PILL)).toBeVisible());

    const input = screen.getByRole("textbox", { name: "What should Aster deliver?" });
    fireEvent.change(input, { target: { value: "Fix the brief panel" } });
    await act(async () => {
      pasteImage(input, new File(["a"], "shot-1.png", { type: "image/png" }));
    });
    await waitFor(() => expect(screen.getAllByRole("img", { name: /shot-1/ })).toHaveLength(1));

    fireEvent.click(screen.getByRole("button", { name: "New worktree" }));
    expect(screen.getByRole("button", { name: "New worktree" })).toHaveAttribute("aria-pressed", "true");
    chooseModelSettingsOption("Model", /GPT-5\.5 mini/, PILL);
    chooseEffort("low", PILL);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Draft specification" }));
    });
    expect(await screen.findByText("Brief delivered to the planning thread.")).toBeVisible();
    expect(materializeDirectoryLaunchpad).toHaveBeenCalledOnce();
    const request = materializeDirectoryLaunchpad.mock.calls[0]![0] as {
      launchpad: NavigationLaunchpadDefaults;
      requiredWorkMode?: string;
      input: AppServerTurnInputItem[];
    };
    expect(request.requiredWorkMode).toBe("worktree");
    expect(request.launchpad).toEqual(expect.objectContaining({
      backend: "codex", workMode: "worktree", model: "gpt-5.5-mini", reasoningEffort: "low",
    }));
    expect(request.input[0]).toEqual({ type: "text", text: expect.stringContaining("Fix the brief panel") });
    expect(request.input.slice(1)).toEqual([
      { type: "image", name: "shot-1.png", url: "data:image/png;base64,shot-1.png" },
    ]);
  });

  it("switches provider through the launchpad rules and keeps the project's local checkout by default", async () => {
    const { api, materializeDirectoryLaunchpad } = briefApi({
      backend: "codex", executionMode: "default", workMode: "local", model: "gpt-5.5", reasoningEffort: "high",
    });
    render(<FactoryProjectBrief project={aster} api={api as never} backends={backends} />);
    await waitFor(() => expect(modelSettingsPill(PILL)).toBeVisible());
    chooseModelSettingsOption("Provider", "Claude", PILL);
    await waitFor(() => expect(modelSettingsPill(PILL)).toHaveAccessibleName(/Claude/));

    fireEvent.change(screen.getByRole("textbox", { name: "What should Aster deliver?" }), {
      target: { value: "Plan the rollout" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Draft specification" }));
    });
    const request = materializeDirectoryLaunchpad.mock.calls[0]![0] as {
      launchpad: NavigationLaunchpadDefaults;
      requiredWorkMode?: string;
    };
    expect(request.requiredWorkMode).toBeUndefined();
    expect(request.launchpad.backend).toBe("claude");
    expect(request.launchpad.workMode).toBe("local");
    // Codex-only settings never ride along to another provider.
    expect(request.launchpad.model).not.toBe("gpt-5.5");
  });
});
