import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  UNAVAILABLE_MODEL_SWITCH_COST_NOTE,
  formatUnavailableModelMessage,
} from "@pwragent/shared/unavailable-model";
import { Composer } from "../Composer";
import { openModelSettings, modelSettingsPill } from "../../../test/model-settings";

const ANTIGRAVITY_BACKEND: BackendSummary = {
  kind: "acp:antigravity",
  source: "acp",
  label: "Antigravity",
  available: true,
  methods: ["session/new", "session/prompt"],
  capabilities: {
    listThreads: true,
    createThread: true,
    resumeThread: true,
    renameThread: true,
    readThread: true,
    startTurn: true,
    interruptTurn: true,
    steerTurn: true,
    transcriptPagination: false,
    toolUse: true,
    approvalRequests: true,
    multiDirectoryThreads: true,
  },
  executionModes: [
    { mode: "default", label: "Default Access", available: true, isDefault: true },
    { mode: "full-access", label: "Full Access", available: true },
  ],
  launchpadOptions: {
    models: [
      { id: "gemini-4-neon", label: "Gemini 4 Neon", current: true, supportsReasoning: true, defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high", "xhigh"] },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon", supportsReasoning: true, defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high"] },
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", supportsReasoning: true, defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high", "xhigh"] },
    ],
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    supportsFastMode: false,
  },
};

const RETIRED_MODEL_THREAD: NavigationThreadSummary = {
  id: "agy-retired-thread",
  source: "acp:antigravity",
  title: "Old Flash thread",
  titleSource: "explicit",
  linkedDirectories: [],
  inbox: { inInbox: false },
  executionMode: "default",
  model: "gemini-3.8-flash",
  reasoningEffort: "high",
};

describe("Composer unavailable-model recovery", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows an explicit unavailable-model notice with uncached context cost explanation and lets the operator switch models", async () => {
    const user = userEvent.setup();
    const onSetThreadModelSettings = vi.fn(async () => undefined);

    const { rerender } = render(
      <Composer
        backends={[ANTIGRAVITY_BACKEND]}
        skills={[]}
        thread={RETIRED_MODEL_THREAD}
        onSetThreadModelSettings={onSetThreadModelSettings}
      />,
    );

    const notice = screen.getByRole("group", { name: "Model unavailable" });
    expect(notice).toHaveTextContent('Model "gemini-3.8-flash" is not available for Antigravity.');
    expect(notice).toHaveTextContent(UNAVAILABLE_MODEL_SWITCH_COST_NOTE);
    expect(modelSettingsPill()).toHaveTextContent("gemini-3.8-flash (unavailable)");

    openModelSettings();
    expect(screen.getAllByText(new RegExp(UNAVAILABLE_MODEL_SWITCH_COST_NOTE))).toHaveLength(2);
    await user.click(screen.getByRole("option", { name: /Gemini 4 Neon/ }));
    expect(onSetThreadModelSettings).toHaveBeenCalledWith(expect.objectContaining({ model: "gemini-4-neon" }));

    rerender(
      <Composer
        backends={[ANTIGRAVITY_BACKEND]}
        skills={[]}
        thread={{ ...RETIRED_MODEL_THREAD, model: "gemini-4-neon" }}
        onSetThreadModelSettings={onSetThreadModelSettings}
      />,
    );
    expect(screen.queryByRole("group", { name: "Model unavailable" })).not.toBeInTheDocument();
    expect(modelSettingsPill()).toHaveTextContent("Gemini 4 Neon");
  });

  it("does not show an unavailable-model banner for Claude [1m] context variants matching the catalog", () => {
    const claudeBackend: BackendSummary = {
      ...ANTIGRAVITY_BACKEND,
      kind: "claude",
      source: undefined,
      label: "Claude",
      launchpadOptions: {
        models: [
          {
            id: "claude-sonnet-4-6",
            label: "Sonnet 4.6",
            current: true,
            supportsReasoning: true,
            defaultReasoningEffort: "high",
            reasoningEfforts: ["low", "medium", "high"],
          },
        ],
        reasoningEfforts: ["low", "medium", "high"],
        supportsFastMode: false,
      },
    };
    const claude1mThread: NavigationThreadSummary = {
      ...RETIRED_MODEL_THREAD,
      id: "claude-1m-thread",
      source: "claude",
      model: "claude-sonnet-4-6[1m]",
    };

    render(
      <Composer
        backends={[claudeBackend]}
        skills={[]}
        thread={claude1mThread}
      />,
    );

    expect(screen.queryByRole("group", { name: "Model unavailable" })).not.toBeInTheDocument();
    expect(modelSettingsPill()).toHaveTextContent("Sonnet 4.6");
    expect(modelSettingsPill()).not.toHaveTextContent("(unavailable)");
  });

  it("formats unavailable-model errors in the model-settings error row", () => {
    const rawError = formatUnavailableModelMessage({
      backend: "acp:antigravity",
      model: "gemini-4-argon",
      availableModels: ["gemini-4-neon"],
    });
    render(
      <Composer
        backends={[ANTIGRAVITY_BACKEND]}
        skills={[]}
        thread={{ ...RETIRED_MODEL_THREAD, model: "gemini-4-neon" }}
        threadModelSettingsError={rawError}
      />,
    );

    expect(screen.getByText("Model unavailable")).toBeInTheDocument();
    expect(screen.getByText(/Model "gemini-4-argon" is not available for Antigravity\./)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(UNAVAILABLE_MODEL_SWITCH_COST_NOTE))).toBeInTheDocument();
    expect(screen.queryByText(/backend="acp:antigravity"/)).not.toBeInTheDocument();
  });
});
