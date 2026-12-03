import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { AutomationDetail } from "@pwragent/shared/contracts/automations";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import type {
  InboundPreviewMessage,
  MessagingChannelKind,
  MessagingPairingEntry,
} from "@pwragent/shared/contracts/messaging";
import type { McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ReadDesktopMessagingSettingsResponse } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../../lib/desktop-api";
import { appStyleRules } from "../../../styles/__tests__/css-style-rules";
import { chooseSelectOption, selectOptionLabels } from "../../../test/select";
import {
  CURRENT_CODEX_MODEL_LABELS,
  SUPERSEDED_CODEX_MODEL_LABELS,
  codexCatalogModels,
  composerDropdownOptionLabels,
} from "../../../test/model-catalog";
import {
  chooseEffort,
  chooseModelSettingsOption,
  effortStops,
  modelSettingsOptionNames,
  modelSettingsPill,
  openModelSettings,
} from "../../../test/model-settings";
import { AutomationEditor, INBOUND_PROVIDER_LABELS } from "../AutomationEditor";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/**
 * The conversation fields are searchable pickers, not `<select>`s: open the
 * field, then click the row. Both waits matter — the authorized lists arrive
 * from an async settings read, so the trigger appears late, and the rows only
 * exist while the panel is open.
 */
async function openConversationPicker(field: string): Promise<void> {
  fireEvent.click(
    await screen.findByRole("button", { name: new RegExp(`^${field}: `) }),
  );
}

async function pickConversation(field: string, option: RegExp) {
  await openConversationPicker(field);
  fireEvent.click(await screen.findByRole("option", { name: option }));
}

/**
 * Wait until the editor's state is actually on `provider`. It starts on
 * Telegram and moves to the first enabled provider one render after the
 * settings arrive, and the Provider list is no evidence of that: it offers
 * the enabled providers a render before the state moves to one.
 * Telegram's scope control renders only while the state is Telegram, so its
 * departure is. Without this, a picker opened in that gap is Telegram's, and
 * it remounts — closing its panel — when the switch lands.
 */
async function waitForInboundProvider(provider: MessagingChannelKind): Promise<void> {
  if (provider === "telegram") return;
  await waitFor(() =>
    expect(
      screen.queryByRole("group", { name: "Telegram scope" }),
    ).not.toBeInTheDocument(),
  );
}

/**
 * Wait for the settings read to offer `label` as a provider, then pick it.
 * The Provider field lists only enabled providers, and the list arrives
 * after the first render.
 */
async function chooseProvider(label: string): Promise<void> {
  await waitFor(() =>
    expect(selectOptionLabels(screen.getByLabelText(/^Provider(?::|$)/))).toContain(label),
  );
  chooseSelectOption(screen.getByLabelText(/^Provider(?::|$)/), label);
}

/** Manual entry is an action beside the list, not one of its options. */
async function pickManualEntry(field: string, action: RegExp) {
  await openConversationPicker(field);
  fireEvent.click(await screen.findByRole("button", { name: action }));
}

describe("AutomationEditor", () => {
  it("submits a coalescing interval automation for the assigned Agent", async () => {
    const onSubmit = vi.fn(async () => undefined);

    render(
      <AutomationEditor
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Check email" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Check email and summarize anything urgent." },
    });
    fireEvent.change(screen.getByLabelText("Every"), {
      target: { value: "5" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      kind: "create",
      request: {
        backend: "codex",
        backlogPolicy: "coalesce",
        enabled: true,
        executionProfile: undefined,
        gate: undefined,
        name: "Check email",
        outputActions: [{ id: "agent-context", kind: "agent_context" }],
        schedule: {
          every: 5,
          kind: "interval",
          unit: "minutes",
        },
        taskPrompt: "Check email and summarize anything urgent.",
        threadId: "thread-1",
        triggers: [
          {
            id: "schedule",
            kind: "schedule",
            schedule: {
              every: 5,
              kind: "interval",
              unit: "minutes",
            },
          },
        ],
      },
    });
  });

  it("lists the run model the way the composer does: current first, superseded under Other", async () => {
    const onSubmit = vi.fn(async () => undefined);
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(fakeSettings({ enabled: {} }), codexCatalogModels())}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    const panel = openModelSettings("Automation model");
    await waitFor(() =>
      expect(within(panel).getByRole("option", { name: "GPT-6.1-Sol" })).toBeInTheDocument(),
    );
    expect(modelSettingsOptionNames("Model", "Automation model")).toEqual([
      "Inherit Agent model",
      ...CURRENT_CODEX_MODEL_LABELS,
      "Ternary-Bonsai-27B",
    ]);
    const list = within(panel).getByRole("listbox", { name: "Model" });
    expect(within(list).getByRole("group", { name: "PrismML Bonsai (local)" }))
      .toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "Other" }));
    const other = within(panel).getByRole("listbox", { name: "Model: Other" });
    expect(composerDropdownOptionLabels(other)).toEqual(SUPERSEDED_CODEX_MODEL_LABELS);
    fireEvent.click(within(other).getByRole("option", { name: "GPT-5.6-Luna" }));
    expect(modelSettingsPill("Automation model")).toHaveAttribute("data-model", "gpt-5.6-luna");
  });

  it("picks the run provider in the model pill and drops a model the new catalog lacks", async () => {
    const onSubmit = vi.fn(async () => undefined);
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(fakeSettings({ enabled: {} }), codexCatalogModels())}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    const panel = openModelSettings("Automation model");
    await waitFor(() =>
      expect(within(panel).getByRole("option", { name: "GPT-6.1-Sol" })).toBeInTheDocument(),
    );
    expect(modelSettingsOptionNames("Provider", "Automation model")[0])
      .toBe("Inherit Agent provider (Codex)");
    chooseModelSettingsOption("Model", "GPT-6.1-Sol", "Automation model");
    chooseEffort("high", "Automation model");
    expect(effortStops("Automation model")).toEqual(["low", "medium", "high"]);
    // Inherit is the effort bar's default chip.
    chooseEffort("Inherit", "Automation model");
    expect(modelSettingsPill("Automation model")).not.toHaveAttribute("data-effort");
    chooseEffort("high", "Automation model");
    chooseModelSettingsOption("Provider", "Codex", "Automation model");
    expect(modelSettingsPill("Automation model")).toHaveAttribute("data-provider", "codex");
    // Codex still lists the model, so both choices stay.
    expect(modelSettingsPill("Automation model")).toHaveAttribute("data-model", "gpt-6.1-sol");
    expect(modelSettingsPill("Automation model")).toHaveAttribute("data-effort", "high");
  });

  it("submits an inbound Slack trigger with execution overrides and source reply output", async () => {
    const onSubmit = vi.fn(async () => undefined);

    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({ enabled: { slack: true, telegram: true } }),
        )}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Investigate Datadog" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Investigate the alert and summarize likely causes." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    await chooseProvider("Slack");
    fireEvent.change(screen.getByLabelText("Channel ID"), {
      target: { value: "C123" },
    });
    fireEvent.change(screen.getByLabelText("Value"), {
      target: { value: "Datadog monitor alert" },
    });
    fireEvent.click(
      screen.getByLabelText("Also broadcast the reply to the channel"),
    );
    // Run settings are the composer's chip dropdowns: click the chip, then
    // pick an option from its listbox.
    fireEvent.click(screen.getByRole("button", { name: /^Automation access(?::|$)/ }));
    fireEvent.click(screen.getByRole("option", { name: "Full Access" }));
    const panel = openModelSettings("Automation model");
    await waitFor(() =>
      expect(within(panel).getByRole("option", { name: "gpt-5" })).toBeInTheDocument(),
    );
    chooseModelSettingsOption("Model", "gpt-5", "Automation model");
    chooseEffort("high", "Automation model");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    chooseSelectOption(screen.getByLabelText("Max runs per hour"), "5/hr");
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      kind: "create",
      request: expect.objectContaining({
        backend: "codex",
        maxRunsPerHour: 5,
        executionProfile: {
          executionMode: "full-access",
          model: "gpt-5",
          reasoningEffort: "high",
        },
        name: "Investigate Datadog",
        outputActions: [
          { id: "agent-context", kind: "agent_context" },
          {
            broadcast: true,
            destination: "source_thread",
            id: "source-thread-reply",
            kind: "source_message",
          },
        ],
        schedule: undefined,
        taskPrompt: "Investigate the alert and summarize likely causes.",
        threadId: "thread-1",
        triggers: [
          {
            conversation: {
              channel: "slack",
              conversationId: "C123",
              conversationKind: "channel",
            },
            // Derived from the conversation, so a second source gets its own
            // id and re-saving this one writes the same id again.
            id: "inbound-message:slack::C123",
            includeThreadReplies: false,
            kind: "inbound_message",
            name: 'text contains "Datadog monitor alert"',
            conditionGroup: {
              join: "all",
              conditions: [
                {
                  id: expect.any(String),
                  field: "message_text",
                  operator: "contains",
                  values: ["Datadog monitor alert"],
                },
              ],
            },
          },
        ],
      }),
    });
  });

  it("submits prior-run lookback bounds when enabled", async () => {
    const onSubmit = vi.fn(async () => undefined);
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(fakeSettings({ enabled: { slack: true } }))}
        mode={{ assignment: { backend: "codex", threadId: "thread-1" }, kind: "create" }}
        threads={[]}
        onCancel={() => {}}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Escalation-aware triage" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "If this happened before, raise the urgency." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    await chooseProvider("Slack");
    fireEvent.change(screen.getByLabelText("Channel ID"), {
      target: { value: "C123" },
    });
    fireEvent.change(screen.getByLabelText("Value"), {
      target: { value: "ERROR" },
    });

    fireEvent.click(
      screen.getByLabelText("Show this run the outcomes of its own recent runs"),
    );
    chooseSelectOption(screen.getByLabelText("Include up to"), "10 runs");
    chooseSelectOption(screen.getByLabelText("No older than"), "1 hour");
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      kind: "create",
      request: expect.objectContaining({
        priorRunLookback: { maxRuns: 10, maxAgeMs: 60 * 60 * 1000 },
      }),
    });
  });

  it("collapses the filter and throttling stages for a schedule trigger", async () => {
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(fakeSettings({ enabled: { slack: true } }))}
        mode={{ assignment: { backend: "codex", threadId: "thread-1" }, kind: "create" }}
        threads={[]}
        onCancel={() => {}}
        onSubmit={async () => undefined}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    expect(screen.getByRole("heading", { name: "Filters" })).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Coalescing & rate limit" }),
    ).toBeInTheDocument();

    // A schedule has nothing to filter and nothing to batch, so those stages
    // disappear rather than rendering empty. The remaining stages renumber via
    // a CSS counter, which is why no stage carries a hard-coded number.
    fireEvent.click(screen.getByRole("button", { name: "Schedule" }));
    expect(screen.queryByRole("heading", { name: "Filters" })).toBeNull();
    expect(
      screen.queryByRole("heading", { name: "Coalescing & rate limit" }),
    ).toBeNull();
    expect(screen.getByRole("heading", { name: "Trigger" })).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "AI evaluation" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Where results go" }),
    ).toBeInTheDocument();
  });

  it("picks the coalescing window from presets and keeps a saved window outside them", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const automation: AutomationDetail = {
      backend: "codex",
      threadId: "thread-1",
      id: "auto-1",
      name: "Slack alerts",
      status: "enabled",
      triggers: [
        {
          id: "t",
          kind: "inbound_message",
          conversation: { channel: "slack", conversationId: "C0IN" },
          textFilter: { mode: "contains", text: "ERROR" },
        },
      ],
      scheduleSummary: "On inbound message",
      backlogPolicy: "coalesce",
      inboundCoalesceWindowMs: 45_000,
      updatedAt: 1,
      createdAt: 1,
      taskPrompt: "Investigate.",
      outputActions: [{ id: "agent-context", kind: "agent_context" }],
    };

    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(fakeSettings({ enabled: { slack: true } }))}
        mode={{ kind: "edit", automation }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    // 45 seconds is not a preset. It is offered in order among them, so the
    // field shows what is saved instead of the nearest preset.
    const windowField = screen.getByLabelText("Coalesce window");
    expect(windowField).toHaveAttribute("data-value", "45");
    expect(windowField).toHaveTextContent("45 seconds");
    expect(selectOptionLabels(windowField)).toEqual([
      "Off",
      "15 seconds",
      "30 seconds",
      "45 seconds",
      "1 minute",
      "2 minutes",
      "5 minutes",
      "15 minutes",
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ inboundCoalesceWindowMs: 45_000 }),
      }),
    );

    chooseSelectOption(windowField, "Off");
    // The saved window stays offered, so the operator can go back to it.
    expect(selectOptionLabels(windowField)).toContain("45 seconds");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ inboundCoalesceWindowMs: 0 }),
      }),
    );
  });

  it("edits the run timeout and daily run limit beside the last 24 hours' count", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const automation: AutomationDetail = {
      backend: "codex",
      threadId: "thread-1",
      id: "auto-limits",
      name: "Triage",
      status: "paused",
      pausedReason: "daily_run_limit",
      triggers: [
        {
          id: "schedule",
          kind: "schedule",
          schedule: { kind: "interval", every: 1, unit: "hours" },
        },
      ],
      schedule: { kind: "interval", every: 1, unit: "hours" },
      scheduleSummary: "Every hour",
      backlogPolicy: "coalesce",
      runTimeoutMs: 30 * 60 * 1000,
      dailyRunLimit: 10,
      runsInLast24Hours: 10,
      updatedAt: 1,
      createdAt: 1,
      taskPrompt: "Triage the queue.",
      outputActions: [{ id: "agent-context", kind: "agent_context" }],
    };

    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(fakeSettings({ enabled: {} }))}
        mode={{ kind: "edit", automation }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    const timeoutField = screen.getByLabelText("Run timeout");
    const limitField = screen.getByLabelText("Daily run limit");
    expect(timeoutField).toHaveTextContent("30 min");
    expect(limitField).toHaveTextContent("10 runs");
    expect(screen.getByTestId("automation-daily-run-count")).toHaveTextContent(
      "10 of 10 runs in the last 24 hours · paused at its daily run limit",
    );

    chooseSelectOption(timeoutField, "No timeout");
    chooseSelectOption(limitField, "25 runs");
    expect(screen.getByTestId("automation-daily-run-count")).toHaveTextContent(
      "10 of 25 runs in the last 24 hours",
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    // "No timeout" clears the saved timeout rather than leaving it in place.
    expect(onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ runTimeoutMs: null, dailyRunLimit: 25 }),
      }),
    );
  });

  it("re-saves a coalescing window that is not a whole number of seconds", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const automation: AutomationDetail = {
      backend: "codex",
      threadId: "thread-1",
      id: "auto-1",
      name: "Slack alerts",
      status: "enabled",
      triggers: [
        {
          id: "t",
          kind: "inbound_message",
          conversation: { channel: "slack", conversationId: "C0IN" },
          textFilter: { mode: "contains", text: "ERROR" },
        },
      ],
      scheduleSummary: "On inbound message",
      backlogPolicy: "coalesce",
      inboundCoalesceWindowMs: 400,
      updatedAt: 1,
      createdAt: 1,
      taskPrompt: "Investigate.",
      outputActions: [{ id: "agent-context", kind: "agent_context" }],
    };

    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(fakeSettings({ enabled: { slack: true } }))}
        mode={{ kind: "edit", automation }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    // Rounding to whole seconds would load 400ms as Off and save 0.
    expect(screen.getByLabelText("Coalesce window")).toHaveAttribute(
      "data-value",
      "0.4",
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ inboundCoalesceWindowMs: 400 }),
      }),
    );
  });

  it("offers a Slack channel picker from authorized channels", async () => {
    const onSubmit = vi.fn(async () => undefined);

    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({
            enabled: { slack: true },
            slackChannels: [{ displayName: "Alerts", id: "C0ALERTS" }],
          }),
        )}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Slack alerts" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Investigate the alert." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    await chooseProvider("Slack");
    await pickConversation("Conversation", /Alerts/);
    fireEvent.change(screen.getByLabelText("Value"), {
      target: { value: "ERROR" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "create",
        request: expect.objectContaining({
          triggers: [
            expect.objectContaining({
              conversation: expect.objectContaining({
                channel: "slack",
                conversationId: "C0ALERTS",
              }),
            }),
          ],
        }),
      }),
    );
  });

  it.each(["telegram", "discord", "slack", "mattermost", "feishu", "line"] as const)("saves %s DM contacts with recipient identity", async (provider) => {
    const onSubmit = vi.fn(async () => undefined);

    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({
            enabled: { [provider]: true },
            users: [{ displayName: "Peer", id: "peer-id" }],
          }),
        )}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Slack alerts" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Investigate the alert." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    await waitForInboundProvider(provider);
    await pickConversation("Conversation", /Peer/);
    fireEvent.change(screen.getByLabelText("Value"), {
      target: { value: "ERROR" },
    });
    chooseSelectOption(
      screen.getByLabelText("Where should the result go?"),
      "Send to a different conversation",
    );
    chooseSelectOption(
      screen.getByLabelText("Destination provider"),
      INBOUND_PROVIDER_LABELS[provider] ?? provider,
    );
    await pickConversation("Destination", /Peer/);
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "create",
        request: expect.objectContaining({
          outputActions: expect.arrayContaining([
            expect.objectContaining({
              kind: "messaging_target",
              target: expect.objectContaining({ channel: provider, conversationId: "peer-id", recipientUserId: "peer-id", conversationKind: "dm" }),
            }),
          ]),
          triggers: [
            expect.objectContaining({
              conversation: expect.objectContaining({
                channel: provider,
                conversationId: "peer-id",
                recipientUserId: "peer-id",
                conversationKind: "dm",
              }),
            }),
          ],
        }),
      }),
    );
  });

  it("submits an inbound Telegram trigger scoped to a specific topic", async () => {
    const onSubmit = vi.fn(async () => undefined);

    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({
            enabled: { telegram: true },
            telegramGroups: [{ displayName: "Ops Room", id: "-1001234567890" }],
          }),
        )}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Investigate Telegram alert" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Investigate this Telegram report." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));

    // The funnel itself explains the pipeline now: each stage carries a
    // lead-in verb, and the connectors say what survives into the next stage.
    expect(
      screen.getByRole("heading", { name: "Trigger" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Filters" })).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Coalescing & rate limit" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "AI evaluation" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Where results go" }),
    ).toBeInTheDocument();
    await pickConversation("Conversation", /Ops Room/);
    fireEvent.click(screen.getByRole("button", { name: "Specific topic" }));
    fireEvent.change(screen.getByLabelText("Topic ID"), {
      target: { value: "42" },
    });
    fireEvent.change(screen.getByLabelText("Value"), {
      target: { value: "automation alert" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      kind: "create",
      request: expect.objectContaining({
        backend: "codex",
        name: "Investigate Telegram alert",
        triggers: [
          expect.objectContaining({
            conversation: {
              channel: "telegram",
              conversationId: "42",
              conversationKind: "topic",
              parentId: "-1001234567890",
              parentTitle: "Ops Room",
            },
            conditionGroup: {
              join: "all",
              conditions: [
                {
                  id: expect.any(String),
                  field: "message_text",
                  operator: "contains",
                  values: ["automation alert"],
                },
              ],
            },
          }),
        ],
      }),
    });
  });

  it("only lists enabled providers and surfaces authorized groups", async () => {
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({
            enabled: { telegram: true },
            telegramGroups: [{ displayName: "Ops Room", id: "-100777" }],
          }),
        )}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    // The Provider list renders its options only while open, so read it
    // through the trigger rather than querying the document for them.
    await waitFor(() =>
      expect(selectOptionLabels(screen.getByLabelText(/^Provider(?::|$)/))).not.toContain(
        "Slack",
      ),
    );
    expect(selectOptionLabels(screen.getByLabelText(/^Provider(?::|$)/))).toContain(
      "Telegram",
    );
    // The authorized group is a row inside the conversation picker, so it is
    // listed once the field is opened.
    await openConversationPicker("Conversation");
    expect(screen.getByRole("option", { name: /Ops Room/ })).toBeInTheDocument();
  });

  it("offers authorized DMs beside channels, in their own section", async () => {
    // Every provider keeps an `authorizedUserIds` list; leaving it out meant an
    // automation could never watch or answer a direct message.
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({
            enabled: { slack: true },
            slackChannels: [{ id: "C_ORCHARD", displayName: "orchard-planning" }],
            slackUsers: [{ id: "D_AVERY", displayName: "Avery Quill" }],
          }),
        )}
        mode={{ kind: "create" }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    await openConversationPicker("Conversation");
    const listbox = screen.getByRole("listbox");
    expect(
      within(listbox)
        .getAllByRole("group")
        .map((group) => group.getAttribute("aria-label")),
    ).toEqual(["Authorized channels", "Direct messages from"]);
    expect(
      within(listbox).getByRole("option", { name: /Avery Quill/ }),
    ).toBeInTheDocument();
  });

  it("shows a DM's platform ID in the picker, never the dm: marker", async () => {
    // `dm:` is how the editor marks a contact in its own state. The mono ID
    // column exists so two same-named rows can be told apart by something
    // durable, and `dm:U_AVERY` is not an identifier anyone can paste into
    // Slack — nor one the search box should be matching against.
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({
            enabled: { slack: true },
            slackChannels: [{ id: "C_ORCHARD", displayName: "orchard-planning" }],
            slackUsers: [
              { id: "U_AVERY", displayName: "Avery Quill" },
              { id: "U_NAMELESS" },
            ],
          }),
        )}
        mode={{ kind: "create" }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    await openConversationPicker("Conversation");
    const listbox = screen.getByRole("listbox");
    expect(listbox.textContent).not.toContain("dm:");
    expect(
      within(listbox).getByRole("option", { name: /Avery Quill/ }),
    ).toHaveTextContent("U_AVERY");
    // A contact with no display name is labelled with its own ID. Repeating it
    // in the ID column reads as a second, different identifier.
    expect(
      within(listbox)
        .getByRole("option", { name: /U_NAMELESS/ })
        .textContent?.match(/U_NAMELESS/g),
    ).toHaveLength(1);
  });

  it("saves a manually entered DM as a recipient, not as a channel", async () => {
    // Manual entry could only ever build a channel, so a DM ID typed here
    // saved `conversationKind: "channel"` — which the matcher rejects against
    // every real DM on Slack, Mattermost, Feishu and Discord. The automation
    // looked saved and enabled and never ran, and nothing said why.
    const onSubmit = vi.fn(async () => undefined);

    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(fakeSettings({ enabled: { slack: true } }))}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "DM triage" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Summarize what they asked for." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    // Not the Provider field. The editor starts on Telegram and moves to the
    // first enabled provider in an effect one render after the Slack-only
    // option list arrives, so the field offers Slack while the form below it
    // is still Telegram's. "Channel ID" is only rendered once the state itself
    // is Slack.
    await screen.findByLabelText("Channel ID");
    fireEvent.click(screen.getByRole("button", { name: "Direct message" }));
    // The field asks for the sender's member ID, because that is what the
    // matcher compares — not the D... conversation ID the channel hint names.
    fireEvent.change(screen.getByLabelText("Member ID"), {
      target: { value: "U03QW7ELB19" },
    });
    fireEvent.change(screen.getByLabelText("Value"), {
      target: { value: "deploy" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          triggers: [
            expect.objectContaining({
              conversation: {
                channel: "slack",
                conversationId: "U03QW7ELB19",
                conversationKind: "dm",
                recipientUserId: "U03QW7ELB19",
              },
            }),
          ],
        }),
      }),
    );
  });

  it("keeps a typed ID when the manual surface kind is switched", async () => {
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(fakeSettings({ enabled: { slack: true } }))}
        mode={{ kind: "create" }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    // Waits on the Slack field, not the Provider field — see the test above.
    fireEvent.change(await screen.findByLabelText("Channel ID"), {
      target: { value: "U03QW7ELB19" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Direct message" }));
    expect(screen.getByLabelText("Member ID")).toHaveValue("U03QW7ELB19");
    fireEvent.click(screen.getByRole("button", { name: "Channel" }));
    expect(screen.getByLabelText("Channel ID")).toHaveValue("U03QW7ELB19");
  });

  it("drops the Telegram destination topic field for a DM", async () => {
    // A 1:1 DM has no forum topics, and `buildDestinationSnapshot` returns
    // before it reads the topic at all — so an operator could fill the field
    // in and have Save discard it without a word.
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({
            enabled: { telegram: true },
            telegramGroups: [{ displayName: "Ops Room", id: "-100" }],
            users: [{ displayName: "Avery Quill", id: "4242" }],
          }),
        )}
        mode={{ kind: "create" }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    chooseSelectOption(
      screen.getByLabelText("Where should the result go?"),
      "Send to a different conversation",
    );
    await pickConversation("Destination", /Ops Room/);
    expect(
      screen.getByLabelText("Destination topic ID (optional)"),
    ).toBeInTheDocument();
    await pickConversation("Destination", /Avery Quill/);
    expect(
      screen.queryByLabelText("Destination topic ID (optional)"),
    ).not.toBeInTheDocument();
  });

  it("gives the destination picker its own row for every provider", async () => {
    // The results card is the narrow half of a two-card row. Sharing a row
    // with the capped Provider column left the picker ~90px — "Orch…" for
    // "Orchard Ops". jsdom does no layout, so the oracle is app.css itself:
    // some top-level rule the picker's field matches must span the grid row.
    // Telegram and Slack fill the destination list from different settings,
    // so each provider's row is checked, not just the default one.
    const spansRow = (element: Element) =>
      appStyleRules.some(
        (rule) =>
          rule.atRules.length === 0
          && /grid-column:\s*1\s*\/\s*-1/.test(rule.body)
          && rule.selectors.some((selector) => element.matches(selector)),
      );

    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({
            enabled: { slack: true, telegram: true },
            telegramGroups: [{ displayName: "Orchard Ops", id: "-100" }],
            slackChannels: [{ displayName: "orchard-ops", id: "C0001" }],
          }),
        )}
        mode={{ kind: "create" }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    chooseSelectOption(
      screen.getByLabelText("Where should the result go?"),
      "Send to a different conversation",
    );
    for (const provider of ["telegram", "slack"] as const) {
      const label = INBOUND_PROVIDER_LABELS[provider] ?? provider;
      chooseSelectOption(screen.getByLabelText("Destination provider"), label);
      // Otherwise the Slack pass could re-measure Telegram's still-mounted row.
      expect(screen.getByLabelText("Destination provider")).toHaveTextContent(
        label,
      );
      const trigger = await screen.findByRole("button", {
        name: /^Destination: /,
      });
      const field = trigger.closest(".automation-field--picker");
      expect(field, provider).not.toBeNull();
      expect(spansRow(field as Element), provider).toBe(true);
    }
  });

  it("includes an MCP allowlist in the execution profile", async () => {
    const onSubmit = vi.fn(async () => undefined);

    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({ enabled: { telegram: true } }),
        )}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Datadog incident bot" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Investigate using Datadog." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    fireEvent.change(screen.getByLabelText("Group ID"), {
      target: { value: "-1001234567890" },
    });
    fireEvent.change(screen.getByLabelText("Value"), {
      target: { value: "ERROR" },
    });
    const mcpInput = screen.getByLabelText("Allowed MCP servers");
    fireEvent.change(mcpInput, { target: { value: "datadog" } });
    fireEvent.keyDown(mcpInput, { key: "Enter" });
    fireEvent.change(mcpInput, { target: { value: "aws-readonly" } });
    fireEvent.keyDown(mcpInput, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      kind: "create",
      request: expect.objectContaining({
        executionProfile: { mcpAllowlist: ["datadog", "aws-readonly"] },
      }),
    });
  });

  it("offers MCP Gateway connections and saves the pick by id", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const connection = (
      id: string,
      displayName: string,
      enabled: boolean,
    ): McpConnectionStatus => ({
      id,
      displayName,
      serverUrl: `https://mcp.example.com/${id}`,
      authMode: "oauth",
      kind: "remote",
      enabled,
      createdAt: 1,
      updatedAt: 1,
      state: "ready",
      configured: true,
    });
    const desktopApi = {
      ...fakeDesktopApi(fakeSettings({ enabled: { telegram: true } })),
      listMcpConnections: vi.fn(async () => ({
        connections: [
          connection("datadog", "Datadog", true),
          connection("parked", "Parked Service", false),
        ],
      })),
    } as DesktopApi;

    render(
      <AutomationEditor
        desktopApi={desktopApi}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Datadog incident bot" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Investigate using Datadog." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    fireEvent.change(screen.getByLabelText("Group ID"), {
      target: { value: "-1001234567890" },
    });
    fireEvent.change(screen.getByLabelText("Value"), {
      target: { value: "ERROR" },
    });
    fireEvent.focus(screen.getByLabelText("Allowed MCP servers"));
    expect(await screen.findByText("PwrAgent gateway")).toBeInTheDocument();
    expect(screen.queryByText("Parked Service")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Datadog/ }));
    expect(
      screen.getByRole("button", { name: "Remove Datadog" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      kind: "create",
      request: expect.objectContaining({
        executionProfile: { mcpAllowlist: ["datadog"] },
      }),
    });
  });

  it("drafts a task prompt from a plain description", async () => {
    const draftAutomationPrompt = vi.fn(async () => ({
      status: "generated" as const,
      prompt: "Investigate the alert in the incoming message and summarize it.",
    }));
    const desktopApi = {
      readMessagingSettings: async () => fakeSettings({ enabled: { telegram: true } }),
      draftAutomationPrompt,
    } as unknown as DesktopApi;

    render(
      <AutomationEditor
        desktopApi={desktopApi}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Help me write a prompt" }),
    );
    fireEvent.change(
      screen.getByLabelText("Describe what you want the automation to do"),
      { target: { value: "tell me what's wrong when Datadog alerts" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Draft prompt" }));

    await waitFor(() =>
      expect(draftAutomationPrompt).toHaveBeenCalledWith({
        description: "tell me what's wrong when Datadog alerts",
      }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Task prompt")).toHaveValue(
        "Investigate the alert in the incoming message and summarize it.",
      ),
    );
  });

  it("captures a Telegram topic via a pairing code", async () => {
    let pairingListener:
      | ((event: { at: number; entry: MessagingPairingEntry }) => void)
      | undefined;
    const approve = vi.fn(async () => ({
      added: true,
      entry: { id: "pair-1" } as MessagingPairingEntry,
    }));
    const desktopApi = {
      readMessagingSettings: async () => fakeSettings({ enabled: { telegram: true } }),
      generateMessagingPairingToken: async () => ({
        entry: { id: "pair-1" } as MessagingPairingEntry,
        expiresAt: 0,
        message: "Send this code: ABC123",
        token: "ABC123",
      }),
      onMessagingPairingChanged: (
        callback: (event: { at: number; entry: MessagingPairingEntry }) => void,
      ) => {
        pairingListener = callback;
        return () => undefined;
      },
      approveMessagingPairing: approve,
      rejectMessagingPairing: async () => ({ entry: { id: "pair-1" } }),
    } as unknown as DesktopApi;

    render(
      <AutomationEditor
        desktopApi={desktopApi}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    fireEvent.click(
      screen.getByRole("button", { name: /Register with a code/ }),
    );
    expect(await screen.findByText(/Send this code: ABC123/)).toBeInTheDocument();
    // The code is copyable (the app root sets user-select: none).
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();

    await waitFor(() => expect(pairingListener).toBeDefined());
    act(() => {
      pairingListener!({
        at: 1,
        entry: {
          id: "pair-1",
          observedChat: {
            bucketId: "-100999",
            id: "42",
            kind: "topic",
            parentId: "-100999",
            parentTitle: "Ops",
            title: "Incidents",
          },
        } as MessagingPairingEntry,
      });
    });

    expect(
      await screen.findByText(/Captured Incidents and authorized/),
    ).toBeInTheDocument();
    expect((screen.getByLabelText("Group ID") as HTMLInputElement).value).toBe(
      "-100999",
    );
    expect((screen.getByLabelText("Topic ID") as HTMLInputElement).value).toBe(
      "42",
    );
    await waitFor(() =>
      expect(approve).toHaveBeenCalledWith({ entryId: "pair-1" }),
    );
  });

  it("previews live messages and highlights ones the filter matches", async () => {
    let previewListener: ((message: InboundPreviewMessage) => void) | undefined;
    const desktopApi = {
      readMessagingSettings: async () => fakeSettings({ enabled: { telegram: true } }),
      startInboundPreview: vi.fn(async () => ({ ok: true })),
      stopInboundPreview: vi.fn(async () => undefined),
      onInboundPreviewMessage: (
        callback: (message: InboundPreviewMessage) => void,
      ) => {
        previewListener = callback;
        return () => undefined;
      },
    } as unknown as DesktopApi;
    const onSubmit = vi.fn(async () => undefined);

    render(
      <AutomationEditor
        desktopApi={desktopApi}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    fireEvent.change(screen.getByLabelText("Group ID"), {
      target: { value: "-100" },
    });
    fireEvent.change(screen.getByLabelText("Value"), {
      target: { value: "ERROR" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Preview live messages" }),
    );

    await waitFor(() =>
      expect(desktopApi.startInboundPreview).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: "-100", provider: "telegram" }),
      ),
    );

    act(() => {
      previewListener?.({
        actor: { displayName: "Datadog", isBot: true, platformUserId: "B1" },
        conversationId: "-100",
        id: "m1",
        provider: "telegram",
        receivedAt: 1,
        text: "ERROR api latency",
      });
      previewListener?.({
        actor: { displayName: "Alice", platformUserId: "U2" },
        conversationId: "-100",
        id: "m2",
        provider: "telegram",
        receivedAt: 2,
        text: "good morning",
      });
    });

    const matching = await screen.findByText("ERROR api latency");
    const nonMatching = screen.getByText("good morning");
    const matchRow = matching.closest(".automation-preview__item");
    expect(matchRow).toHaveClass("is-match");
    expect(
      nonMatching.closest(".automation-preview__item"),
    ).not.toHaveClass("is-match");

    // The sender ID is visible (not just the display name) and copyable, and
    // "Use sender" adds that sender as a condition rather than making the
    // operator copy an opaque platform id into a text box.
    expect(matchRow).toHaveTextContent("B1");
    fireEvent.click(
      matchRow!.querySelector(".automation-preview__use-sender") as Element,
    );
    const senderChips = screen.getAllByRole("listitem").filter((item) =>
      item.classList.contains("automation-sender-chip"),
    );
    expect(senderChips).toHaveLength(1);
    expect(senderChips[0]).toHaveTextContent("Datadog");

    // The resolved display name must survive the round trip: it is stamped
    // onto the condition at submit so reopening the editor (and the list
    // screen's trigger summary) shows "Datadog", not the raw platform id.
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Label persistence" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Investigate." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const submitted = (onSubmit.mock.calls[0] as unknown[])[0] as {
      request: {
        triggers: Array<{
          name?: string;
          conditionGroup?: {
            conditions: Array<{ field: string; valueLabels?: Record<string, string> }>;
          };
        }>;
      };
    };
    const senderCondition =
      submitted.request.triggers[0]?.conditionGroup?.conditions.find(
        (entry) => entry.field === "sender",
      );
    expect(senderCondition?.valueLabels).toEqual({ B1: "Datadog" });
    expect(submitted.request.triggers[0]?.name).toContain("Datadog");
    // The plain-language summary lives on the funnel connector below the
    // Filters stage, so it states what survives into the next stage.
    expect(
      screen.getByText(/sender is Datadog/i, {
        selector: ".automation-flow__caption",
      }),
    ).toBeInTheDocument();
  });

  it("offers a topic picker from known topics and submits its name", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const desktopApi = {
      readMessagingSettings: async () =>
        fakeSettings({
          enabled: { telegram: true },
          telegramGroups: [{ displayName: "Ops Room", id: "-100" }],
        }),
      listInboundTopics: async () => ({
        topics: [{ id: "42", title: "Incidents" }],
      }),
    } as unknown as DesktopApi;

    render(
      <AutomationEditor
        desktopApi={desktopApi}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Incident bot" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Investigate." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    await pickConversation("Conversation", /Ops Room/);
    fireEvent.click(screen.getByRole("button", { name: "Specific topic" }));
    await pickConversation("Topic", /Incidents/);
    fireEvent.change(screen.getByLabelText("Value"), {
      target: { value: "ERROR" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      kind: "create",
      request: expect.objectContaining({
        triggers: [
          expect.objectContaining({
            conversation: {
              channel: "telegram",
              conversationId: "42",
              conversationKind: "topic",
              parentId: "-100",
              title: "Incidents",
              parentTitle: "Ops Room",
            },
          }),
        ],
      }),
    });
  });

  it("emits only an Agent-context action for agent-only result mode", async () => {
    const onSubmit = vi.fn(async () => undefined);

    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({
            enabled: { telegram: true },
            telegramGroups: [{ displayName: "Ops Room", id: "-100" }],
          }),
        )}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Quiet incident memory" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Record the incident for later." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    await pickConversation("Conversation", /Ops Room/);
    fireEvent.change(screen.getByLabelText("Value"), {
      target: { value: "ERROR" },
    });
    chooseSelectOption(
      screen.getByLabelText("Where should the result go?"),
      "Only the Agent (no message back)",
    );
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      kind: "create",
      request: expect.objectContaining({
        outputActions: [{ id: "agent-context", kind: "agent_context" }],
      }),
    });
  });

  it("clears a stale topic when the group changes", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const desktopApi = {
      readMessagingSettings: async () =>
        fakeSettings({
          enabled: { telegram: true },
          telegramGroups: [{ displayName: "Ops Room", id: "-100" }],
        }),
      listInboundTopics: async () => ({
        topics: [{ id: "42", title: "Incidents" }],
      }),
    } as unknown as DesktopApi;

    render(
      <AutomationEditor
        desktopApi={desktopApi}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Topic reset" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Investigate." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    await pickConversation("Conversation", /Ops Room/);
    fireEvent.click(screen.getByRole("button", { name: "Specific topic" }));
    await pickConversation("Topic", /Incidents/);
    // Switch the group to manual entry — the previously chosen topic must clear.
    await pickManualEntry("Conversation", /Enter Group ID manually/);
    fireEvent.change(screen.getByLabelText("Group ID"), {
      target: { value: "-200" },
    });
    fireEvent.change(screen.getByLabelText("Value"), {
      target: { value: "ERROR" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    // Topic was cleared, so submit is blocked rather than sending a stale topic.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Enter a topic ID or switch to Whole group.",
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("sends the result to a different conversation via messaging_target", async () => {
    const onSubmit = vi.fn(async () => undefined);

    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({
            enabled: { telegram: true },
            telegramGroups: [{ displayName: "Ops Room", id: "-100" }],
          }),
        )}
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Datadog to ops channel" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Investigate and report." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    await pickConversation("Conversation", /Ops Room/);
    fireEvent.change(screen.getByLabelText("Value"), {
      target: { value: "ERROR" },
    });
    chooseSelectOption(
      screen.getByLabelText("Where should the result go?"),
      "Send to a different conversation",
    );
    await pickManualEntry("Destination", /Enter Group ID manually/);
    fireEvent.change(screen.getByLabelText("Destination group ID"), {
      target: { value: "-200" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      kind: "create",
      request: expect.objectContaining({
        outputActions: [
          { id: "agent-context", kind: "agent_context" },
          {
            id: "messaging-target",
            kind: "messaging_target",
            target: {
              channel: "telegram",
              conversationId: "-200",
              conversationKind: "channel",
            },
          },
        ],
      }),
    });
  });

  it("preselects a saved destination channel on edit so its title survives re-save", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const automation: AutomationDetail = {
      backend: "codex",
      threadId: "thread-1",
      id: "auto-1",
      name: "Slack alerts",
      status: "enabled",
      triggers: [
        {
          id: "t",
          kind: "inbound_message",
          conversation: { channel: "slack", conversationId: "C0IN" },
          textFilter: { mode: "contains", text: "ERROR" },
        },
      ],
      scheduleSummary: "On inbound message",
      backlogPolicy: "coalesce",
      updatedAt: 1,
      createdAt: 1,
      taskPrompt: "Investigate.",
      outputActions: [
        { id: "agent-context", kind: "agent_context" },
        {
          id: "messaging-target",
          kind: "messaging_target",
          target: {
            channel: "slack",
            conversationId: "C0ALERTS",
            conversationKind: "channel",
            title: "Alerts",
          },
        },
      ],
    };

    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({
            enabled: { slack: true },
            slackChannels: [{ displayName: "Alerts", id: "C0ALERTS" }],
          }),
        )}
        mode={{ kind: "edit", automation }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    // Once channels load, the saved destination is preselected in the dropdown
    // (not "Enter manually"), so selectedDestGroup resolves.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /^Destination: / }),
      ).toHaveAccessibleName(/Alerts/),
    );

    // Re-saving without touching the destination must keep its friendly title.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "update",
        request: expect.objectContaining({
          outputActions: expect.arrayContaining([
            expect.objectContaining({
              kind: "messaging_target",
              target: expect.objectContaining({
                channel: "slack",
                conversationId: "C0ALERTS",
                title: "Alerts",
              }),
            }),
          ]),
        }),
      }),
    );
  });

  it("preselects the saved trigger channel on edit so its title survives re-save", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const automation: AutomationDetail = {
      backend: "codex",
      threadId: "thread-1",
      id: "auto-1",
      name: "Search bots",
      status: "enabled",
      triggers: [
        {
          id: "t",
          kind: "inbound_message",
          conversation: {
            channel: "slack",
            conversationId: "C2LE02620",
            conversationKind: "channel",
            title: "t-search-bots",
          },
          conditionGroup: {
            join: "any",
            conditions: [
              {
                id: "c1",
                field: "sender",
                operator: "is_one_of",
                values: ["B1"],
                valueLabels: { B1: "spinnaker" },
              },
            ],
          },
        },
      ],
      scheduleSummary: "On inbound message",
      backlogPolicy: "coalesce",
      updatedAt: 1,
      createdAt: 1,
      taskPrompt: "Investigate.",
      outputActions: [{ id: "agent-context", kind: "agent_context" }],
    };

    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({
            enabled: { slack: true },
            slackChannels: [{ displayName: "t-search-bots", id: "C2LE02620" }],
          }),
        )}
        mode={{ kind: "edit", automation }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    // Once the channel catalog loads, the saved trigger conversation is
    // preselected by name — not left on "Enter Channel ID manually…" showing
    // the raw platform id.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /^Conversation: / }),
      ).toHaveAccessibleName(/t-search-bots/),
    );

    // Re-saving without touching the channel must keep its friendly title.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "update",
        request: expect.objectContaining({
          triggers: [
            expect.objectContaining({
              conversation: expect.objectContaining({
                conversationId: "C2LE02620",
                title: "t-search-bots",
              }),
            }),
          ],
        }),
      }),
    );
  });

  it("offers Agents first and regular threads on the Threads tab", async () => {
    const onSubmit = vi.fn(async () => undefined);

    render(
      <AutomationEditor
        mode={{ kind: "create" }}
        threads={[
          {
            executionMode: "default",
            id: "agent-thread",
            inbox: { inInbox: false },
            linkedDirectories: [],
            source: "codex",
            title: "Agent transcript",
            titleSource: "explicit",
            updatedAt: 1,
            agent: {
              name: "Inbox Agent",
              instructionLineCount: 0,
              instructionsTooLong: false,
              updatedAt: 1,
            },
          },
          {
            executionMode: "default",
            id: "ordinary-thread",
            inbox: { inInbox: false },
            linkedDirectories: [],
            source: "acp:gemini",
            title: "Ordinary work",
            titleSource: "explicit",
            updatedAt: 1,
          },
        ]}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    expect(screen.getByLabelText("Agent")).toHaveTextContent("Choose Agent");
    fireEvent.click(screen.getByLabelText("Agent"));
    expect(screen.getByRole("option", { name: /Inbox Agent/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Ordinary work/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Threads" }));
    expect(screen.getByRole("option", { name: /Ordinary work/ })).toBeInTheDocument();
  });

  // The Agent picker floats over the form. It used to stay open there until
  // an option or the trigger was pressed: outside presses and Escape did
  // nothing. Each step is checked against a model of when it should be open.
  type AgentPickerStep = "trigger" | "inside" | "outside" | "escape";
  function replayAgentPicker(steps: readonly AgentPickerStep[]): void {
    render(
      <AutomationEditor
        mode={{ kind: "create" }}
        threads={[]}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );
    try {
      let open = false;
      const press = (target: Element) => {
        fireEvent.pointerDown(target);
        fireEvent.click(target);
      };
      for (const [index, step] of steps.entries()) {
        if (step === "trigger") {
          press(screen.getByLabelText("Agent"));
          open = !open;
        } else if (step === "inside") {
          // A tab switches the list but keeps the picker.
          const tab = screen.queryByRole("tab", { name: "Threads" });
          if (tab === null) continue;
          press(tab);
        } else if (step === "outside") {
          press(screen.getByLabelText("Name"));
          open = false;
        } else {
          fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
          open = false;
        }
        expect({
          step: `${index}: ${step}`,
          open: screen.queryByRole("tab", { name: "Threads" }) !== null,
        }).toEqual({ step: `${index}: ${step}`, open });
      }
    } finally {
      cleanup();
    }
  }

  it("closes the Agent picker on a press outside it, and keeps it for one inside", () =>
    replayAgentPicker(["trigger", "inside", "outside", "trigger", "trigger"]));

  it("closes the Agent picker on Escape", () => replayAgentPicker(["trigger", "escape"]));

  it("agrees with the Agent picker's open/closed model for any sequence of presses", () => {
    const step = fc.constantFrom<AgentPickerStep>("trigger", "inside", "outside", "escape");
    fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 8 }), replayAgentPicker), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });

  it("explains Agents and supports deferring Agent setup while drafting", async () => {
    const onSubmit = vi.fn(async () => undefined);

    render(
      <AutomationEditor
        mode={{ kind: "create" }}
        threads={[]}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "What is an Agent?" }));
    expect(screen.getByRole("note")).toHaveTextContent(
      "thread that is allowed to receive Automation responses",
    );

    fireEvent.click(screen.getByLabelText("Agent"));
    fireEvent.click(screen.getByRole("option", { name: /I'll set this up later/ }));
    expect(screen.getByLabelText("Agent")).toHaveTextContent(
      "I'll set this up later...",
    );
    fireEvent.click(screen.getByLabelText("Agent"));
    expect(screen.getByRole("option", { name: /I'll set this up later/ }))
      .toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByLabelText("Agent"));
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Draft automation" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Run once I pick the Agent." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Choose an Agent before saving",
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("can reassign an existing automation to another Agent", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const automation = buildAutomation({
      threadId: "old-thread",
    });

    render(
      <AutomationEditor
        mode={{ automation, kind: "edit" }}
        threads={[
          buildThread({
            agentName: "Old Jarvis",
            id: "old-thread",
            title: "Old Jarvis transcript",
          }),
          buildThread({
            agentName: "New Jarvis",
            id: "new-thread",
            title: "New Jarvis transcript",
          }),
        ]}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    expect(screen.getByLabelText("Agent")).toHaveTextContent("Old Jarvis");
    fireEvent.click(screen.getByLabelText("Agent"));
    fireEvent.click(screen.getByRole("option", { name: /New Jarvis/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      kind: "update",
      request: expect.objectContaining({
        automationId: "automation-1",
        backend: "codex",
        threadId: "new-thread",
      }),
    });
  });

  it("labels an assigned Agent without exposing the raw thread id as primary text", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const automation = buildAutomation({
      threadId: "019ed770-c7e9-7031-a4d4-87b9f47ec3e9",
    });

    render(
      <AutomationEditor
        mode={{ automation, kind: "edit" }}
        threads={[]}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    expect(screen.getByLabelText("Agent")).toHaveTextContent(
      "Current assigned Agent",
    );
    expect(screen.getByLabelText("Agent")).not.toHaveTextContent(
      "019ed770-c7e9-7031-a4d4-87b9f47ec3e9",
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      kind: "update",
      request: expect.objectContaining({
        backend: "codex",
        threadId: "019ed770-c7e9-7031-a4d4-87b9f47ec3e9",
      }),
    });
  });

  it("offers existing Codex threads for Agent promotion", () => {
    const ordinaryCodexThread = buildThread({
      id: "ordinary-thread",
      title: "Incident triage",
    });

    render(
      <AutomationEditor
        mode={{ kind: "create" }}
        threads={[ordinaryCodexThread]}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByLabelText("Agent"));
    fireEvent.click(screen.getByRole("tab", { name: "Threads" }));

    expect(
      screen.queryByRole("option", { name: /Incident triage/ }),
    ).toBeInTheDocument();
  });

  it("promotes a regular thread to an Agent and selects it", async () => {
    const onPromoteThread = vi.fn(async () => ({
      backend: "acp:gemini" as const,
      threadId: "ordinary-thread",
    }));
    const onSubmit = vi.fn(async () => undefined);
    const ordinaryThread = buildThread({
      id: "ordinary-thread",
      source: "acp:gemini",
      title: "Incident triage",
    });

    render(
      <AutomationEditor
        mode={{ kind: "create" }}
        threads={[ordinaryThread]}
        onCancel={() => undefined}
        onPromoteThread={onPromoteThread}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(screen.getByLabelText("Agent"));
    fireEvent.click(screen.getByRole("tab", { name: "Threads" }));
    fireEvent.click(screen.getByRole("option", { name: /Incident triage/ }));

    await waitFor(() => expect(onPromoteThread).toHaveBeenCalledTimes(1));
    expect(onPromoteThread).toHaveBeenCalledWith(ordinaryThread);
    expect(screen.getByLabelText("Agent")).toHaveTextContent("Incident triage");

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Summarize incidents" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Summarize recent incident context." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      kind: "create",
      request: expect.objectContaining({
        backend: "acp:gemini",
        threadId: "ordinary-thread",
      }),
    });
  });

  it("preserves ACP backend ids when selecting an Agent", async () => {
    const onSubmit = vi.fn(async () => undefined);

    render(
      <AutomationEditor
        mode={{ kind: "create" }}
        threads={[
          buildThread({
            agentName: "Qwen Agent",
            id: "thread-1",
            source: "acp:qwen",
            title: "Qwen transcript",
          }),
        ]}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Check Qwen" },
    });
    fireEvent.click(screen.getByLabelText("Agent"));
    fireEvent.click(screen.getByRole("option", { name: /Qwen Agent/ }));
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Run this through Qwen." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      kind: "create",
      request: expect.objectContaining({
        backend: "acp:qwen",
        threadId: "thread-1",
      }),
    });
  });

  it("shows inline validation instead of submitting an invalid interval", async () => {
    const onSubmit = vi.fn(async () => undefined);

    render(
      <AutomationEditor
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Bad interval" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Try to run too often." },
    });
    fireEvent.change(screen.getByLabelText("Every"), {
      target: { value: "0" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Interval must be a whole number greater than zero.",
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("submits gate configuration when enabled", async () => {
    const onSubmit = vi.fn(async () => undefined);

    render(
      <AutomationEditor
        mode={{
          assignment: { backend: "codex", threadId: "thread-1" },
          kind: "create",
        }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Check email" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Check email and summarize anything urgent." },
    });
    fireEvent.click(screen.getByLabelText("Run script before starting"));
    fireEvent.change(screen.getByLabelText("Command"), {
      target: { value: "node scripts/check-mail.js" },
    });
    fireEvent.change(screen.getByLabelText("Gate working directory"), {
      target: { value: "/tmp/mail-agent" },
    });
    fireEvent.change(screen.getByLabelText("Timeout ms"), {
      target: { value: "120000" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          gate: {
            command: "node scripts/check-mail.js",
            cwd: "/tmp/mail-agent",
            timeoutMs: 120000,
          },
        }),
      }),
    );
  });
});

describe("AutomationEditor Discord channels", () => {
  // Discord authorizes servers, not channels, so the settings snapshot has no
  // channel list — before this the Discord picker offered DMs and nothing else.
  const OPS_SERVER = "1480556454498009353";
  const LAB_SERVER = "1480556454498009363";

  const discordApi = (
    listDiscordThreadPermissionChannels: DesktopApi["listDiscordThreadPermissionChannels"],
    servers: Array<{ id: string; displayName?: string }> = [
      { id: OPS_SERVER, displayName: "Ops" },
    ],
  ): DesktopApi => ({
    ...fakeDesktopApi(
      fakeSettings({ enabled: { discord: true }, discordServers: servers }),
    ),
    listDiscordThreadPermissionChannels,
  });

  it("lists channels from authorized servers and saves one as the trigger", async () => {
    const onSubmit = vi.fn(async () => undefined);
    // Channel IDs are snowflakes, unique across all of Discord. The two server
    // IDs differ only in their last two digits, so each server's channels get
    // their own IDs: shared ones collide as picker keys, and a save of Lab's
    // #alerts would pass the Ops assertion below.
    const channelIds: Record<string, { alerts: string; general: string }> = {
      [OPS_SERVER]: { alerts: "1480556454498009371", general: "1480556454498009372" },
      [LAB_SERVER]: { alerts: "1480556454498009381", general: "1480556454498009382" },
    };
    const list = vi.fn(async ({ guildId }: { guildId: string }) => ({
      guildId,
      guildName: guildId === OPS_SERVER ? "Ops" : "Lab",
      status: "ok" as const,
      channels: [
        { id: channelIds[guildId].alerts, kind: "text" as const, name: "alerts" },
        { id: channelIds[guildId].general, kind: "text" as const, name: "general" },
      ],
    }));
    render(
      <AutomationEditor
        desktopApi={discordApi(list, [
          { id: OPS_SERVER, displayName: "Ops" },
          { id: LAB_SERVER, displayName: "Lab" },
        ])}
        mode={{ assignment: { backend: "codex", threadId: "thread-1" }, kind: "create" }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Ops alerts" } });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Triage the alert." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    await openConversationPicker("Conversation");
    const listbox = screen.getByRole("listbox");
    // Two servers both have a #general; the server trailing each name tells
    // them apart, and the channel's own name leads so a long server name
    // cannot push it out of the row.
    const rows = within(listbox).getAllByRole("option").map((option) => [
      option.querySelector(".project-picker__row-name")?.textContent,
      option.querySelector(".messaging-surface-picker__context")?.textContent,
    ]);
    expect(rows).toEqual(expect.arrayContaining([["general", "Ops"], ["general", "Lab"]]));
    expect(
      within(listbox).getAllByRole("group").map((group) => group.getAttribute("aria-label")),
    ).toEqual(["Channels in authorized servers"]);
    fireEvent.click(within(listbox).getByRole("option", { name: /^alerts\s*Ops/ }));
    // The closed field reads like the row: the name alone would not say which
    // server's channel was chosen.
    expect(
      screen.getByRole("button", { name: "Conversation: alerts, Ops" }),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "ERROR" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(list).toHaveBeenCalledTimes(2);
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          triggers: [
            expect.objectContaining({
              conversation: {
                channel: "discord",
                conversationId: "148055645449800937" + "1",
                conversationKind: "channel",
                title: "Ops / alerts",
              },
            }),
          ],
        }),
      }),
    );
  });

  it("names the server Discord would not list, and keeps the others", async () => {
    const list = vi.fn(async ({ guildId }: { guildId: string }) =>
      guildId === OPS_SERVER
        ? {
            guildId,
            guildName: "Ops",
            status: "ok" as const,
            channels: [{ id: "1480556454498009371", kind: "text" as const, name: "alerts" }],
          }
        : {
            guildId,
            status: "failed" as const,
            channels: [],
            errorMessage: "Missing Access",
          });
    render(
      <AutomationEditor
        desktopApi={discordApi(list, [
          { id: OPS_SERVER, displayName: "Ops" },
          { id: LAB_SERVER, displayName: "Lab" },
        ])}
        mode={{ kind: "create" }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    expect(
      await screen.findByText(/Some channels could not be listed\. Lab: Missing Access\./),
    ).toBeInTheDocument();
    await openConversationPicker("Conversation");
    expect(screen.getByRole("option", { name: /^alerts\s*Ops/ })).toBeInTheDocument();
  });

  it("says once that there is no bot token, not once per server", async () => {
    const list = vi.fn(async ({ guildId }: { guildId: string }) => ({
      guildId,
      status: "unset" as const,
      channels: [],
    }));
    render(
      <AutomationEditor
        desktopApi={discordApi(list, [
          { id: OPS_SERVER, displayName: "Ops" },
          { id: LAB_SERVER, displayName: "Lab" },
        ])}
        mode={{ kind: "create" }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    const hint = await screen.findByText(/Discord has no bot token/);
    expect(hint.textContent?.match(/no bot token/g)).toHaveLength(1);
  });

  it("explains an empty list when no server is authorized", async () => {
    const list = vi.fn();
    render(
      <AutomationEditor
        desktopApi={discordApi(list, [])}
        mode={{ kind: "create" }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    expect(
      await screen.findByText(/none are authorized yet/),
    ).toBeInTheDocument();
    expect(list).not.toHaveBeenCalled();
  });

  it("does not ask Discord for channels until Discord is chosen", async () => {
    const list = vi.fn(async ({ guildId }: { guildId: string }) => ({
      guildId,
      status: "ok" as const,
      channels: [],
    }));
    render(
      <AutomationEditor
        desktopApi={{
          ...fakeDesktopApi(
            fakeSettings({
              enabled: { slack: true, discord: true },
              discordServers: [{ id: OPS_SERVER, displayName: "Ops" }],
            }),
          ),
          listDiscordThreadPermissionChannels: list,
        }}
        mode={{ kind: "create" }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    await screen.findByLabelText("Channel ID");
    expect(list).not.toHaveBeenCalled();
    chooseSelectOption(screen.getByLabelText(/^Provider(?::|$)/), "Discord");
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
  });
});

describe("AutomationEditor DM wording", () => {
  it("describes a contact trigger by its sender and a contact result by its recipient", async () => {
    render(
      <AutomationEditor
        desktopApi={{
          ...fakeDesktopApi(
            fakeSettings({
              enabled: { slack: true },
              slackUsers: [{ id: "U_AVERY", displayName: "Avery Quill" }],
            }),
          ),
          startInboundPreview: vi.fn(async () => ({ ok: true })),
          stopInboundPreview: vi.fn(async () => ({ ok: true })),
          onInboundPreviewMessage: vi.fn(() => () => undefined),
        } as unknown as DesktopApi}
        mode={{ kind: "create" }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    await pickConversation("Conversation", /Avery Quill/);
    // The matcher compares the sender, so the trigger is about who wrote it.
    expect(screen.getByText("every direct message from Avery Quill")).toBeInTheDocument();
    // History refusal for a contact DM is knowable before opening the preview.
    expect(
      screen.getByText(/History can't be read back for a contact's direct messages/),
    ).toBeInTheDocument();

    chooseSelectOption(
      screen.getByLabelText("Where should the result go?"),
      "Send to a different conversation",
    );
    await pickConversation("Destination", /Avery Quill/);
    expect(
      screen.getByText(
        "The result is sent to Avery Quill as a direct message, instead of back where the trigger fired.",
      ),
    ).toBeInTheDocument();
  });

  it("points a new destination at an enabled provider, not the Telegram default", async () => {
    // The destination started on "telegram" and nothing moved it. With
    // Telegram disabled the select DISPLAYED Slack — its first option — while
    // the state stayed Telegram, and a Slack channel ID saved as a Telegram
    // target.
    const onSubmit = vi.fn(async () => undefined);
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(fakeSettings({ enabled: { slack: true } }))}
        mode={{ assignment: { backend: "codex", threadId: "thread-1" }, kind: "create" }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Relay" } });
    fireEvent.change(screen.getByLabelText("Task prompt"), { target: { value: "Relay it." } });
    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    fireEvent.change(await screen.findByLabelText("Channel ID"), {
      target: { value: "C0INBOUND" },
    });
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "ERROR" } });
    chooseSelectOption(
      screen.getByLabelText("Where should the result go?"),
      "Send to a different conversation",
    );
    fireEvent.change(await screen.findByLabelText("Destination channel ID"), {
      target: { value: "C0RESULTS" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          outputActions: expect.arrayContaining([
            expect.objectContaining({
              kind: "messaging_target",
              target: expect.objectContaining({
                channel: "slack",
                conversationId: "C0RESULTS",
              }),
            }),
          ]),
        }),
      }),
    );
  });

  it("warns where a platform setting decides whether a group trigger sees anything", async () => {
    // Telegram's Group Privacy (and Feishu's group-message permission) keep
    // ordinary group messages from reaching the bot at all. Nothing errors;
    // the automation just never fires, so the editor says so.
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({
            enabled: { telegram: true },
            telegramGroups: [{ displayName: "Ops Room", id: "-100" }],
            users: [{ displayName: "Avery Quill", id: "4242" }],
          }),
        )}
        mode={{ kind: "create" }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    await pickConversation("Conversation", /Ops Room/);
    expect(screen.getByText(/Group Privacy is turned off in @BotFather/)).toBeInTheDocument();
    // A DM is not subject to group privacy.
    await pickConversation("Conversation", /Avery Quill/);
    expect(screen.queryByText(/Group Privacy/)).not.toBeInTheDocument();
  });

  it("keeps a saved Discord automation on Discord while settings load", async () => {
    // Before settings arrive the editor's provider list is a Slack/Telegram
    // placeholder. Correcting against it moved every saved Discord trigger
    // onto Slack, and Save wrote a Slack trigger holding a Discord channel ID.
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({ enabled: { slack: true, discord: true } }),
        )}
        mode={{
          automation: buildAutomation({
            triggers: [
              {
                id: "inbound",
                kind: "inbound_message",
                conversation: {
                  channel: "discord",
                  conversationId: "1480556454498009371",
                  conversationKind: "channel",
                  title: "Ops / alerts",
                },
              },
            ],
          }),
          kind: "edit",
        }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    await waitFor(() =>
      expect(selectOptionLabels(screen.getByLabelText(/^Provider(?::|$)/))).toHaveLength(2),
    );
    // Discord's example ID is a snowflake; Slack's is C0123ABCD.
    expect(screen.getByLabelText("Channel ID")).toHaveAttribute(
      "placeholder",
      "e.g. 123456789012345678",
    );
    expect(screen.getByLabelText("Channel ID")).toHaveValue("1480556454498009371");
    // The destination defaults to the trigger's provider and must not have
    // been moved by the placeholder either.
    chooseSelectOption(
      screen.getByLabelText("Where should the result go?"),
      "Send to a different conversation",
    );
    expect(await screen.findByLabelText("Destination channel ID")).toHaveAttribute(
      "placeholder",
      "e.g. 123456789012345678",
    );
  });

  it("asks each provider for the ID it actually uses", async () => {
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(fakeSettings({ enabled: { feishu: true } }))}
        mode={{ kind: "create" }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    // A Feishu group is addressed by chat_id; a person by open_id.
    expect(await screen.findByLabelText("Chat ID")).toHaveAttribute(
      "placeholder",
      "e.g. oc_a0553eda9014c201e6969b478895c230",
    );
    fireEvent.click(screen.getByRole("button", { name: "Direct message" }));
    expect(screen.getByLabelText("Open ID")).toBeInTheDocument();
  });
});

function buildAutomation(overrides: Partial<AutomationDetail> = {}): AutomationDetail {
  return {
    backend: "codex",
    backlogPolicy: "coalesce",
    createdAt: 1,
    id: "automation-1",
    name: "Check email",
    schedule: {
      every: 5,
      kind: "interval",
      unit: "minutes",
    },
    scheduleSummary: "every 5 minutes",
    status: "enabled",
    taskPrompt: "Check email.",
    threadId: "thread-1",
    triggers: [
      {
        id: "schedule",
        kind: "schedule",
        schedule: {
          every: 5,
          kind: "interval",
          unit: "minutes",
        },
      },
    ],
    outputActions: [{ id: "agent-context", kind: "agent_context" }],
    updatedAt: 1,
    ...overrides,
  };
}

describe("AutomationEditor with several watched conversations", () => {
  const senderFilter = {
    join: "any" as const,
    conditions: [
      {
        id: "c1",
        field: "sender" as const,
        operator: "is_one_of" as const,
        values: ["B1"],
        valueLabels: { B1: "spinnaker" },
      },
    ],
  };

  function multiSourceAutomation(): AutomationDetail {
    return {
      backend: "codex",
      threadId: "thread-1",
      id: "auto-1",
      name: "Alerts and metrics",
      status: "enabled",
      triggers: [
        {
          // The id every automation written before multi-source carries.
          id: "inbound-message",
          kind: "inbound_message",
          name: "sender is spinnaker",
          conversation: {
            channel: "slack",
            conversationId: "C0ALERTS",
            conversationKind: "channel",
            title: "f-alerts",
          },
          conditionGroup: senderFilter,
        },
        {
          id: "inbound-message:slack::C0METRICS",
          kind: "inbound_message",
          name: "sender is spinnaker",
          conversation: {
            channel: "slack",
            conversationId: "C0METRICS",
            conversationKind: "channel",
            title: "f-metrics",
          },
          conditionGroup: senderFilter,
        },
      ],
      scheduleSummary: "inbound from f-alerts, f-metrics: sender is spinnaker",
      backlogPolicy: "coalesce",
      updatedAt: 1,
      createdAt: 1,
      taskPrompt: "Investigate.",
      outputActions: [{ id: "agent-context", kind: "agent_context" }],
    };
  }

  const slackCatalog = () =>
    fakeDesktopApi(
      fakeSettings({
        enabled: { slack: true },
        slackChannels: [
          { displayName: "f-alerts", id: "C0ALERTS" },
          { displayName: "f-metrics", id: "C0METRICS" },
        ],
      }),
    );

  function submittedTriggers(onSubmit: ReturnType<typeof vi.fn>) {
    const [submission] = onSubmit.mock.calls[0] as Array<{
      request: { triggers: Array<Record<string, unknown>> };
    }>;
    return submission.request.triggers;
  }

  async function startSlackInboundDraft(): Promise<void> {
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Alerts and metrics" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt"), {
      target: { value: "Investigate." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    await chooseProvider("Slack");
  }

  it("keeps every watched conversation, its id, and its title when re-saved", async () => {
    const onSubmit = vi.fn(async () => undefined);
    render(
      <AutomationEditor
        desktopApi={slackCatalog()}
        mode={{ kind: "edit", automation: multiSourceAutomation() }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    // The first conversation fills the picker; the second is listed beside it
    // instead of being silently dropped.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /^Conversation: / }),
      ).toHaveAccessibleName(/f-alerts/),
    );
    const watching = screen.getByRole("list", { name: "Watching" });
    expect(within(watching).getByText("f-metrics")).toBeInTheDocument();
    expect(
      screen.getByText("every message in f-alerts, f-metrics", {
        selector: ".automation-flow__caption",
      }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const triggers = submittedTriggers(onSubmit);
    expect(triggers).toHaveLength(2);
    // Unchanged sources keep their stored ids, including the legacy fixed one.
    expect(triggers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "inbound-message",
          conversation: expect.objectContaining({
            conversationId: "C0ALERTS",
            title: "f-alerts",
          }),
          conditionGroup: senderFilter,
        }),
        expect.objectContaining({
          id: "inbound-message:slack::C0METRICS",
          conversation: expect.objectContaining({
            conversationId: "C0METRICS",
            title: "f-metrics",
          }),
          conditionGroup: senderFilter,
        }),
      ]),
    );
  });

  it("stops watching a conversation removed from the list", async () => {
    const onSubmit = vi.fn(async () => undefined);
    render(
      <AutomationEditor
        desktopApi={slackCatalog()}
        mode={{ kind: "edit", automation: multiSourceAutomation() }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Stop watching f-metrics" }),
    );
    expect(screen.queryByRole("list", { name: "Watching" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(submittedTriggers(onSubmit)).toEqual([
      expect.objectContaining({
        id: "inbound-message",
        conversation: expect.objectContaining({ conversationId: "C0ALERTS" }),
      }),
    ]);
  });

  it("watches another channel and saves one trigger per conversation with one filter", async () => {
    const onSubmit = vi.fn(async () => undefined);
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(fakeSettings({ enabled: { slack: true } }))}
        mode={{ assignment: { backend: "codex", threadId: "thread-1" }, kind: "create" }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );
    await startSlackInboundDraft();

    // Nothing to add until the fields name a conversation.
    expect(
      screen.queryByRole("button", { name: "Watch another conversation" }),
    ).toBeNull();
    fireEvent.change(screen.getByLabelText("Channel ID"), {
      target: { value: "C1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Watch another conversation" }));
    // The first conversation moves to the list and the fields clear for the next.
    expect(screen.getByLabelText("Channel ID")).toHaveValue("");
    expect(
      within(screen.getByRole("list", { name: "Watching" })).getByText("C1"),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Channel ID"), {
      target: { value: "C2" },
    });
    fireEvent.change(screen.getByLabelText("Value"), {
      target: { value: "ERROR" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const triggers = submittedTriggers(onSubmit);
    expect(triggers).toHaveLength(2);
    const shared = {
      kind: "inbound_message",
      name: 'text contains "ERROR"',
      includeThreadReplies: false,
      conditionGroup: expect.objectContaining({
        conditions: [expect.objectContaining({ values: ["ERROR"] })],
      }),
    };
    expect(triggers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ...shared,
          id: "inbound-message:slack::C1",
          conversation: expect.objectContaining({ conversationId: "C1" }),
        }),
        expect.objectContaining({
          ...shared,
          id: "inbound-message:slack::C2",
          conversation: expect.objectContaining({ conversationId: "C2" }),
        }),
      ]),
    );
  });

  it("saves the watched list when the fields are left empty after Watch another", async () => {
    const onSubmit = vi.fn(async () => undefined);
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(fakeSettings({ enabled: { slack: true } }))}
        mode={{ assignment: { backend: "codex", threadId: "thread-1" }, kind: "create" }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );
    await startSlackInboundDraft();
    fireEvent.change(screen.getByLabelText("Channel ID"), {
      target: { value: "C1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Watch another conversation" }));
    fireEvent.change(screen.getByLabelText("Value"), {
      target: { value: "ERROR" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Conversation ID is required.")).toBeNull();
    expect(submittedTriggers(onSubmit)).toEqual([
      expect.objectContaining({
        conversation: expect.objectContaining({ conversationId: "C1" }),
      }),
    ]);
  });

  it("watches a contact's DMs beside a channel, subscribing each by its own identity", async () => {
    const automation = multiSourceAutomation();
    automation.triggers = [
      automation.triggers[0]!,
      {
        id: "inbound-message:slack:dm:U0AVERY",
        kind: "inbound_message",
        name: "sender is spinnaker",
        conversation: {
          channel: "slack",
          conversationId: "U0AVERY",
          conversationKind: "dm",
          recipientUserId: "U0AVERY",
          title: "Avery",
        },
        conditionGroup: senderFilter,
      },
    ];
    const onSubmit = vi.fn(async () => undefined);
    const desktopApi = {
      ...slackCatalog(),
      startInboundPreview: vi.fn(async () => ({ ok: true })),
      stopInboundPreview: vi.fn(async () => undefined),
      onInboundPreviewMessage: () => () => undefined,
    } as unknown as DesktopApi;
    render(
      <AutomationEditor
        desktopApi={desktopApi}
        mode={{ kind: "edit", automation }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    // A person listed beside channels says it is a DM.
    const watching = await screen.findByRole("list", { name: "Watching" });
    expect(within(watching).getByText("Avery (DM)")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Preview live messages" }));
    await waitFor(() =>
      expect(desktopApi.startInboundPreview).toHaveBeenCalledTimes(2),
    );
    // The contact is previewed as a contact — by sender — not as a
    // conversation whose ID happens to be a user ID.
    expect(desktopApi.startInboundPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "U0AVERY",
        conversationKind: "dm",
        recipientUserId: "U0AVERY",
      }),
    );
    expect(desktopApi.startInboundPreview).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "C0ALERTS", provider: "slack" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(submittedTriggers(onSubmit)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "inbound-message" }),
        expect.objectContaining({
          id: "inbound-message:slack:dm:U0AVERY",
          conversation: expect.objectContaining({ recipientUserId: "U0AVERY" }),
        }),
      ]),
    );
  });

  it("keeps the direct-message caption when the only source is a contact chip", async () => {
    const automation = multiSourceAutomation();
    automation.triggers = [
      {
        id: "inbound-message:slack:dm:U0AVERY",
        kind: "inbound_message",
        conversation: {
          channel: "slack",
          conversationId: "U0AVERY",
          conversationKind: "dm",
          recipientUserId: "U0AVERY",
          title: "Avery",
        },
        conditionGroup: senderFilter,
      },
    ];
    render(
      <AutomationEditor
        desktopApi={slackCatalog()}
        mode={{ kind: "edit", automation }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Watch another conversation" }),
    );
    // The fields are empty now; the contact lives only in the chips.
    expect(
      screen.getByText("every direct message from Avery", {
        selector: ".automation-flow__caption",
      }),
    ).toBeInTheDocument();
  });

  it("keeps a source's stored id even when a new source derives the same one", async () => {
    // B's stored id is what the new manual C9 source would derive. B is
    // unchanged, so B keeps it and the NEW source is the one that yields.
    const automation = multiSourceAutomation();
    automation.triggers = [
      automation.triggers[0]!,
      {
        id: "inbound-message:slack::C9",
        kind: "inbound_message",
        name: "sender is spinnaker",
        conversation: {
          channel: "slack",
          conversationId: "C0METRICS",
          conversationKind: "channel",
          title: "f-metrics",
        },
        conditionGroup: senderFilter,
      },
    ];
    const onSubmit = vi.fn(async () => undefined);
    render(
      <AutomationEditor
        desktopApi={slackCatalog()}
        mode={{ kind: "edit", automation }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    await pickManualEntry("Conversation", /Enter Channel ID manually/);
    fireEvent.change(screen.getByLabelText("Channel ID"), {
      target: { value: "C9" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(submittedTriggers(onSubmit)).toEqual([
      expect.objectContaining({
        id: "inbound-message:slack::C9:2",
        conversation: expect.objectContaining({ conversationId: "C9" }),
      }),
      expect.objectContaining({
        id: "inbound-message:slack::C9",
        conversation: expect.objectContaining({ conversationId: "C0METRICS" }),
      }),
    ]);
  });

  it("opens a listed conversation for editing and keeps the list's order", async () => {
    const onSubmit = vi.fn(async () => undefined);
    render(
      <AutomationEditor
        desktopApi={slackCatalog()}
        mode={{ kind: "edit", automation: multiSourceAutomation() }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    const watching = await screen.findByRole("list", { name: "Watching" });
    fireEvent.click(await within(watching).findByRole("button", { name: "Edit f-metrics" }));

    // f-metrics is now the one in the fields; f-alerts went back into the list
    // where it stood, and can be reopened the same way.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /^Conversation: / }),
      ).toHaveAccessibleName(/f-metrics/),
    );
    expect(
      within(watching).getByRole("button", { name: "Edit f-alerts" }),
    ).toBeInTheDocument();
    expect(
      within(watching).getByText("f-metrics").closest("li"),
    ).toHaveAttribute("aria-current", "true");

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(submittedTriggers(onSubmit)).toEqual([
      expect.objectContaining({
        id: "inbound-message",
        conversation: expect.objectContaining({ title: "f-alerts" }),
      }),
      expect.objectContaining({
        id: "inbound-message:slack::C0METRICS",
        conversation: expect.objectContaining({ title: "f-metrics" }),
      }),
    ]);
  });

  it("cancels adding a conversation and reopens the one before it", async () => {
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(fakeSettings({ enabled: { slack: true } }))}
        mode={{ assignment: { backend: "codex", threadId: "thread-1" }, kind: "create" }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );
    await startSlackInboundDraft();
    fireEvent.change(screen.getByLabelText("Channel ID"), {
      target: { value: "C1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Watch another conversation" }));
    expect(screen.getByLabelText("Channel ID")).toHaveValue("");
    expect(
      within(screen.getByRole("list", { name: "Watching" })).getByText(
        "New conversation",
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Discard this conversation" }));

    expect(screen.getByLabelText("Channel ID")).toHaveValue("C1");
    // Back to one source, which needs no list.
    expect(screen.queryByRole("list", { name: "Watching" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Watch another conversation" }),
    ).toBeInTheDocument();
  });

  it("will not abandon a half-filled conversation to open another", async () => {
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(fakeSettings({ enabled: { telegram: true } }))}
        mode={{ assignment: { backend: "codex", threadId: "thread-1" }, kind: "create" }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Inbound message" }));
    fireEvent.change(await screen.findByLabelText("Group ID"), {
      target: { value: "-100" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Watch another conversation" }));
    fireEvent.change(screen.getByLabelText("Group ID"), {
      target: { value: "-200" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Specific topic" }));

    fireEvent.click(
      within(screen.getByRole("list", { name: "Watching" })).getByRole("button", {
        name: "Edit -100",
      }),
    );

    // Said beside the list that was clicked, not at the foot of the form.
    const notice = await screen.findByRole("alert");
    expect(notice).toHaveTextContent("Enter a topic ID or switch to Whole group.");
    expect(notice.closest(".automation-sources__watching")).not.toBeNull();
    expect(screen.getByLabelText("Group ID")).toHaveValue("-200");
  });

  it("keeps a reopened Telegram topic's names when it is saved again", async () => {
    const automation = multiSourceAutomation();
    automation.triggers = [
      automation.triggers[0]!,
      {
        id: "inbound-message:telegram:-1001:680",
        kind: "inbound_message",
        name: "sender is spinnaker",
        conversation: {
          channel: "telegram",
          conversationId: "680",
          conversationKind: "topic",
          parentId: "-1001",
          parentTitle: "Ops Room",
          title: "Deploys",
        },
        conditionGroup: senderFilter,
      },
    ];
    const onSubmit = vi.fn(async () => undefined);
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(
          fakeSettings({
            enabled: { slack: true, telegram: true },
            slackChannels: [{ displayName: "f-alerts", id: "C0ALERTS" }],
          }),
        )}
        mode={{ kind: "edit", automation }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    const watching = await screen.findByRole("list", { name: "Watching" });
    fireEvent.click(
      await within(watching).findByRole("button", { name: "Edit Telegram · Ops Room / Deploys" }),
    );
    // Neither catalog names this group or topic, so only the stored titles can.
    expect(screen.getByLabelText("Topic ID")).toHaveValue("680");

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(submittedTriggers(onSubmit)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "inbound-message:telegram:-1001:680",
          conversation: expect.objectContaining({
            conversationId: "680",
            parentId: "-1001",
            parentTitle: "Ops Room",
            title: "Deploys",
          }),
        }),
      ]),
    );
  });

  it("lists a source on a disabled provider without opening it, and saves it as stored", async () => {
    const telegramTopic = {
      id: "inbound-message:telegram:-1001:680",
      kind: "inbound_message" as const,
      name: "sender is spinnaker",
      conversation: {
        channel: "telegram" as const,
        conversationId: "680",
        conversationKind: "topic" as const,
        parentId: "-1001",
        parentTitle: "Ops Room",
        title: "Deploys",
      },
      conditionGroup: senderFilter,
    };
    const automation = multiSourceAutomation();
    automation.triggers = [automation.triggers[0]!, telegramTopic];
    const onSubmit = vi.fn(async () => undefined);
    // Telegram is not enabled: opening the topic would move it onto Slack.
    render(
      <AutomationEditor
        desktopApi={slackCatalog()}
        mode={{ kind: "edit", automation }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    const watching = await screen.findByRole("list", { name: "Watching" });
    await waitFor(() =>
      expect(
        within(watching).queryByRole("button", { name: /^Edit Telegram/ }),
      ).toBeNull(),
    );
    expect(
      within(watching).getByText("Telegram · Ops Room / Deploys"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(submittedTriggers(onSubmit)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: telegramTopic.id,
          conversation: telegramTopic.conversation,
        }),
      ]),
    );
  });

  it.each(["immediate", "deferred"] as const)("keeps the list order when a source before the edited one is removed (%s settings)", async (settingsDelivery) => {
    const automation = multiSourceAutomation();
    automation.triggers = [
      ...automation.triggers,
      {
        id: "inbound-message:slack::C0DEPLOYS",
        kind: "inbound_message",
        name: "sender is spinnaker",
        conversation: {
          channel: "slack",
          conversationId: "C0DEPLOYS",
          conversationKind: "channel",
          title: "f-deploys",
        },
        conditionGroup: senderFilter,
      },
    ];
    const desktopApi = slackCatalog();
    const settings = await desktopApi.readMessagingSettings!();
    const settingsRead = Promise.withResolvers<ReadDesktopMessagingSettingsResponse>();
    desktopApi.readMessagingSettings = () => settingsRead.promise;
    if (settingsDelivery === "immediate") settingsRead.resolve(settings);
    const onSubmit = vi.fn(async () => undefined);
    render(
      <AutomationEditor
        desktopApi={desktopApi}
        mode={{ kind: "edit", automation }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    const watching = await screen.findByRole("list", { name: "Watching" });
    if (settingsDelivery === "deferred") {
      // Stored sources render before settings authorize their edit actions.
      expect(within(watching).getByText("f-metrics")).toBeInTheDocument();
      expect(within(watching).queryByRole("button", { name: "Edit f-metrics" })).toBeNull();
      settingsRead.resolve(settings);
    }
    fireEvent.click(await within(watching).findByRole("button", { name: "Edit f-metrics" }));
    expect(within(watching).getByText("f-metrics").closest("li"))
      .toHaveAttribute("aria-current", "true");
    fireEvent.click(
      within(watching).getByRole("button", { name: "Stop watching f-alerts" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(
      submittedTriggers(onSubmit).map(
        (trigger) => (trigger.conversation as { title?: string }).title,
      ),
    ).toEqual(["f-metrics", "f-deploys"]);
  });

  it("stops watching the edited conversation even when it is also listed", async () => {
    const automation = multiSourceAutomation();
    automation.triggers = [
      ...automation.triggers,
      {
        id: "inbound-message:slack::C0DEPLOYS",
        kind: "inbound_message",
        name: "sender is spinnaker",
        conversation: {
          channel: "slack",
          conversationId: "C0DEPLOYS",
          conversationKind: "channel",
          title: "f-deploys",
        },
        conditionGroup: senderFilter,
      },
    ];
    const onSubmit = vi.fn(async () => undefined);
    render(
      <AutomationEditor
        desktopApi={slackCatalog()}
        mode={{ kind: "edit", automation }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    // Point the fields at f-metrics, which is already listed.
    await pickConversation("Conversation", /f-metrics/);
    const watching = screen.getByRole("list", { name: "Watching" });
    fireEvent.click(
      within(watching).getByRole("button", { name: "Stop watching f-metrics" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(
      submittedTriggers(onSubmit).map(
        (trigger) => (trigger.conversation as { title?: string }).title,
      ),
    ).toEqual(["f-deploys"]);
  });

  it("moves focus to the fields when the clicked control goes away", async () => {
    render(
      <AutomationEditor
        desktopApi={fakeDesktopApi(fakeSettings({ enabled: { slack: true } }))}
        mode={{ assignment: { backend: "codex", threadId: "thread-1" }, kind: "create" }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );
    await startSlackInboundDraft();
    fireEvent.change(screen.getByLabelText("Channel ID"), {
      target: { value: "C1" },
    });
    const add = screen.getByRole("button", { name: "Watch another conversation" });
    add.focus();
    fireEvent.click(add);

    await waitFor(() => expect(screen.getByLabelText(/^Provider(?::|$)/)).toHaveFocus());
  });

  it("previews live messages from every watched conversation and says which one", async () => {
    let previewListener: ((message: InboundPreviewMessage) => void) | undefined;
    const desktopApi = {
      readMessagingSettings: async () => fakeSettings({ enabled: { slack: true } }),
      startInboundPreview: vi.fn(async () => ({ ok: true })),
      stopInboundPreview: vi.fn(async () => undefined),
      onInboundPreviewMessage: (
        callback: (message: InboundPreviewMessage) => void,
      ) => {
        previewListener = callback;
        return () => undefined;
      },
    } as unknown as DesktopApi;
    render(
      <AutomationEditor
        desktopApi={desktopApi}
        mode={{ assignment: { backend: "codex", threadId: "thread-1" }, kind: "create" }}
        onCancel={() => undefined}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );
    await startSlackInboundDraft();
    fireEvent.change(screen.getByLabelText("Channel ID"), {
      target: { value: "C1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Watch another conversation" }));
    fireEvent.change(screen.getByLabelText("Channel ID"), {
      target: { value: "C2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview live messages" }));

    await waitFor(() =>
      expect(desktopApi.startInboundPreview).toHaveBeenCalledTimes(2),
    );
    expect(desktopApi.startInboundPreview).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "C1", provider: "slack" }),
    );
    expect(desktopApi.startInboundPreview).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "C2", provider: "slack" }),
    );

    const post = (id: string, conversationId: string, text: string) => ({
      actor: { displayName: "Datadog", platformUserId: "B1" },
      conversationId,
      id,
      provider: "slack" as const,
      receivedAt: 1,
      text,
    });
    act(() => {
      previewListener?.(post("m1", "C1", "disk full"));
      previewListener?.(post("m2", "C2", "p99 over budget"));
      previewListener?.(post("m3", "C9", "not watched"));
    });

    const fromC1 = (await screen.findByText("disk full")).closest(
      ".automation-preview__item",
    );
    const fromC2 = screen.getByText("p99 over budget").closest(
      ".automation-preview__item",
    );
    expect(fromC1).toHaveTextContent("in C1");
    expect(fromC2).toHaveTextContent("in C2");
    expect(screen.queryByText("not watched")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Stop preview" }));
    await waitFor(() =>
      expect(desktopApi.stopInboundPreview).toHaveBeenCalledTimes(2),
    );
  });
});

/** `displayName` is optional in the real snapshot: PwrAgent does not always
 *  have a name for an authorized contact, and a row for one it cannot name is
 *  a case the picker has to render. */
type AuthorizedEntry = { displayName?: string; id: string };

function fakeSettings(params: {
  enabled: Partial<Record<MessagingChannelKind, boolean>>;
  users?: AuthorizedEntry[];
  telegramGroups?: AuthorizedEntry[];
  slackChannels?: AuthorizedEntry[];
  slackUsers?: AuthorizedEntry[];
  discordServers?: AuthorizedEntry[];
}): ReadDesktopMessagingSettingsResponse {
  const provider = (kind: MessagingChannelKind) => ({
    enabled: { value: Boolean(params.enabled[kind]) },
    authorizedUserIds: { value: params.users ?? [] },
    authorizedConversations: { value: [] },
    authorizedChats: { value: [] },
    authorizedGroups: { value: [] },
    authorizedRooms: { value: [] },
  });
  return {
    snapshot: {
      messaging: {
        telegram: {
          authorizedUserIds: { value: params.users ?? [] },
          enabled: { value: Boolean(params.enabled.telegram) },
          authorizedSupergroups: { value: params.telegramGroups ?? [] },
        },
        slack: {
          enabled: { value: Boolean(params.enabled.slack) },
          authorizedChannels: { value: params.slackChannels ?? [] },
          authorizedUserIds: { value: params.slackUsers ?? params.users ?? [] },
        },
        discord: {
          ...provider("discord"),
          authorizedGuilds: { value: params.discordServers ?? [] },
        },
        mattermost: provider("mattermost"),
        feishu: provider("feishu"),
        line: provider("line"),
      },
    },
  } as unknown as ReadDesktopMessagingSettingsResponse;
}

function fakeDesktopApi(
  settings: ReadDesktopMessagingSettingsResponse,
  models: BackendModelOption[] = [
    {
      id: "gpt-5",
      reasoningEfforts: ["low", "medium", "high"],
    },
    { id: "gpt-5.4-mini" },
  ],
): DesktopApi {
  return {
    readMessagingSettings: async () => settings,
    // The execution Model/Reasoning selects are populated from this catalog —
    // the same source the composer reads — so tests that pick a model exercise
    // the real wiring instead of a hardcoded list.
    listBackends: async () => ({
      fetchedAt: 0,
      backends: [
        {
          kind: "codex",
          label: "Codex",
          available: true,
          methods: [],
          capabilities: {},
          executionModes: [],
          launchpadOptions: {
            models,
            reasoningEfforts: ["low", "medium", "high"],
          },
        },
      ],
    }),
  } as unknown as DesktopApi;
}

function buildThread(params: {
  agentName?: string;
  id: string;
  source?: AppServerBackendKind;
  title: string;
}): NavigationThreadSummary {
  return {
    agent: params.agentName
      ? {
          name: params.agentName,
          instructionLineCount: 0,
          instructionsTooLong: false,
          updatedAt: 1,
        }
      : undefined,
    executionMode: "default",
    id: params.id,
    inbox: { inInbox: false },
    linkedDirectories: [],
    source: params.source ?? "codex",
    title: params.title,
    titleSource: "explicit",
    updatedAt: 1,
  };
}
