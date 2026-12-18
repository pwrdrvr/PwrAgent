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
        { id: "gpt-5.5", label: "GPT-5.5", current: true, supportsFast: true, supportsReasoning: true, reasoningEfforts: ["low", "medium", "high"] },
        { id: "gpt-5.5-mini", label: "GPT-5.5 mini", supportsFast: false, supportsReasoning: true, reasoningEfforts: ["low", "medium"] },
        { id: "gpt-text", label: "GPT Text", supportsFast: false, supportsImage: false, supportsReasoning: true, reasoningEfforts: ["low"] },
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

type StartRequest = {
  launchpad: NavigationLaunchpadDefaults;
  requiredWorkMode?: string;
  input: AppServerTurnInputItem[];
};

function briefApi(defaults: NavigationLaunchpadDefaults) {
  const materializeDirectoryLaunchpad = vi.fn(async (_request: unknown) => ({ backend: defaults.backend, threadId: "planned" }));
  const api = {
    getNavigationLaunchpadConfig: vi.fn(async (_request?: unknown): Promise<{ defaults: NavigationLaunchpadDefaults }> => ({ defaults })),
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

  // Rule (PWR-549 P2-09): once the brief is delivered there is exactly one
  // primary next step, Open planning thread; Board and Project to-dos are
  // links, and View on Board really opens the Board.
  it("offers one primary next step after delivery and a real Board link", async () => {
    const { api } = briefApi({ backend: "codex", executionMode: "default", workMode: "local", model: "gpt-5.5" });
    const onOpenBoard = vi.fn();
    const { container } = render(
      <FactoryProjectBrief project={aster} api={api as never} backends={backends}
        onOpenBoard={onOpenBoard} onOpenDecisions={() => {}} />,
    );
    await waitFor(() => expect(modelSettingsPill(PILL)).toBeVisible());
    fireEvent.change(screen.getByRole("textbox", { name: "What should Aster deliver?" }), {
      target: { value: "Validate upload checksums while streaming" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Draft specification" }));
    });
    expect(await screen.findByText("Brief delivered to the planning thread.")).toBeVisible();

    const primaries = container.querySelectorAll(".button--primary");
    expect([...primaries].map((button) => button.textContent)).toEqual(["Open planning thread"]);
    for (const name of ["View on Board", "View Project to-dos", "Another brief"]) {
      expect(screen.getByRole("button", { name })).toHaveClass("factory-link-btn");
    }
    fireEvent.click(screen.getByRole("button", { name: "View on Board" }));
    expect(onOpenBoard).toHaveBeenCalledOnce();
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

  async function sendBrief(text: string) {
    fireEvent.change(screen.getByRole("textbox", { name: "What should Aster deliver?" }), { target: { value: text } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Draft specification" }));
    });
  }

  // Rule: the start never asks a model for a speed it cannot run.
  it("drops Fast mode and the priority tier when the picked model cannot go fast", async () => {
    const { api, materializeDirectoryLaunchpad } = briefApi({
      backend: "codex", executionMode: "default", workMode: "local", model: "gpt-5.5", fastMode: true, serviceTier: "priority",
    });
    render(<FactoryProjectBrief project={aster} api={api as never} backends={backends} />);
    await waitFor(() => expect(modelSettingsPill(PILL)).toBeVisible());
    chooseModelSettingsOption("Model", /GPT-5\.5 mini/, PILL);
    await sendBrief("Plan it");
    const request = materializeDirectoryLaunchpad.mock.calls[0]![0] as StartRequest;
    expect(request.launchpad.model).toBe("gpt-5.5-mini");
    expect(request.launchpad.fastMode).toBeUndefined();
    expect(request.launchpad.serviceTier).toBeUndefined();
  });

  // Rule: a failed defaults read is not reported once a send has read them.
  it("clears a failed defaults read once a send reads them, and shows the model pill", async () => {
    const { api } = briefApi({ backend: "codex", executionMode: "default", workMode: "local", model: "gpt-5.5" });
    api.getNavigationLaunchpadConfig.mockRejectedValueOnce(new Error("Owner busy"));
    render(<FactoryProjectBrief project={aster} api={api as never} backends={backends} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Owner busy");
    await sendBrief("Plan it");
    expect(await screen.findByText("Brief delivered to the planning thread.")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  // Rule: the workspace toggle never shows a mode the start will not use.
  it("shows no work mode as chosen until the project's own is read", async () => {
    let resolve!: (value: { defaults: NavigationLaunchpadDefaults }) => void;
    const { api } = briefApi({ backend: "codex", executionMode: "default", workMode: "worktree" });
    api.getNavigationLaunchpadConfig.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    render(<FactoryProjectBrief project={aster} api={api as never} backends={backends} />);
    for (const name of ["Local", "New worktree"]) {
      expect(screen.getByRole("button", { name })).toHaveAttribute("aria-pressed", "false");
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
    await act(async () => {
      resolve({ defaults: { backend: "codex", executionMode: "default", workMode: "worktree" } });
    });
    expect(screen.getByRole("button", { name: "New worktree" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Local" })).toBeEnabled();
  });

  // Rule: an image error ends when the model can take images, and a paste
  // never clears a send failure.
  it("keeps attachment errors apart from send errors", async () => {
    const { api, materializeDirectoryLaunchpad } = briefApi({
      backend: "codex", executionMode: "default", workMode: "local", model: "gpt-text",
    });
    materializeDirectoryLaunchpad.mockRejectedValueOnce(new Error("Provider busy"));
    render(<FactoryProjectBrief project={aster} api={api as never} backends={backends} />);
    await waitFor(() => expect(modelSettingsPill(PILL)).toBeVisible());
    await sendBrief("Plan it");
    expect(screen.getByRole("alert")).toHaveTextContent("Provider busy");

    const input = screen.getByRole("textbox", { name: "What should Aster deliver?" });
    await act(async () => {
      pasteImage(input, new File(["a"], "shot.png", { type: "image/png" }));
    });
    const alerts = () => screen.getAllByRole("alert").map((alert) => alert.textContent);
    expect(alerts()).toEqual(expect.arrayContaining([
      expect.stringContaining("doesn't support image attachments"),
      "Provider busy",
    ]));
    chooseModelSettingsOption("Model", /GPT-5\.5 mini/, PILL);
    await waitFor(() => expect(alerts()).toEqual(["Provider busy"]));
  });

  // Rule: a promoted brief reaches the editor even when it arrives with a
  // project change.
  it("loads a promoted brief that arrives together with a project change", async () => {
    const other = { key: "directory:/example/borealis", label: "Borealis", path: "/example/borealis" };
    const { api } = briefApi({ backend: "codex", executionMode: "default", workMode: "local" });
    const view = render(<FactoryProjectBrief project={aster} api={api as never} backends={backends} />);
    view.rerender(
      <FactoryProjectBrief project={other} api={api as never} backends={backends} initialBrief="Revert #42" initialBriefNonce={7} />,
    );
    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: "What should Borealis deliver?" })).toHaveTextContent("Revert #42");
    });
  });
});
