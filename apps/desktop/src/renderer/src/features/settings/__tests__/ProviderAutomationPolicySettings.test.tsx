import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  DesktopProviderAutomationStatus,
  ProviderAutomationGlobalDefaultMode,
  ProviderAutomationPolicyTable,
} from "@pwragent/shared/provider-automation-policy";
import {
  AgentDispatchDefaultsSettings,
  ProviderAutomationPolicySettings,
} from "../ProviderAutomationPolicySettings";

describe("AgentDispatchDefaultsSettings", () => {
  it("toggles global handoff-to-To-do routing without disabling PR or review auto-fix", async () => {
    const onSaveGlobalDefault = vi.fn(
      async (_mode: ProviderAutomationGlobalDefaultMode) => true,
    );
    const { rerender } = render(
      <AgentDispatchDefaultsSettings
        globalDefault={{ value: "allow", source: "default" }}
        policies={{}}
        statuses={{}}
        onSaveGlobalDefault={onSaveGlobalDefault}
      />,
    );

    expect(screen.getByText("Agent dispatch")).toBeInTheDocument();
    expect(screen.getByText("Automatic")).toBeInTheDocument();
    expect(
      screen.getByText(/PR auto-fix, review auto-fix, task monitors, managed reviews, and scheduled automations still run/i),
    ).toBeInTheDocument();

    const toggle = screen.getByRole("switch", {
      name: /Route agent handoffs to To-do cards/i,
    });
    expect(toggle).not.toBeChecked();

    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(onSaveGlobalDefault).toHaveBeenCalledWith(
      "require_human_for_agent_dispatch",
    );

    rerender(
      <AgentDispatchDefaultsSettings
        globalDefault={{
          value: "require_human_for_agent_dispatch",
          source: "config",
        }}
        policies={{}}
        statuses={{}}
        onSaveGlobalDefault={onSaveGlobalDefault}
      />,
    );
    expect(screen.getByText("To-do cards")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(
        screen.getByRole("switch", {
          name: /Route agent handoffs to To-do cards/i,
        }),
      );
    });
    expect(onSaveGlobalDefault).toHaveBeenLastCalledWith("allow");
  });

  it("offers one-click recovery when hand-edited config.toml globally blocks background automation", async () => {
    const onSaveGlobalDefault = vi.fn(
      async (_mode: ProviderAutomationGlobalDefaultMode) => true,
    );
    render(
      <AgentDispatchDefaultsSettings
        globalDefault={{ value: "require_human_dispatch", source: "config" }}
        policies={{}}
        statuses={{}}
        onSaveGlobalDefault={onSaveGlobalDefault}
      />,
    );

    expect(screen.getByText("All background runs blocked")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", {
          name: "Keep To-do cards, allow background auto-fix",
        }),
      );
    });
    expect(onSaveGlobalDefault).toHaveBeenCalledWith(
      "require_human_for_agent_dispatch",
    );
  });

  it("surfaces explicit per-provider overrides and active provider policy restrictions with navigation and reset", async () => {
    const onSavePolicies = vi.fn(async (_policies: ProviderAutomationPolicyTable) => true);
    const onOpenProvider = vi.fn();

    render(
      <AgentDispatchDefaultsSettings
        globalDefault={{
          value: "require_human_for_agent_dispatch",
          source: "config",
        }}
        policies={{
          codex: { provider: "codex", mode: "allow" },
        }}
        statuses={{
          codex: {
            provider: "codex",
            configuredMode: "allow",
            effectiveDecision: "allow",
            agentDispatchDecision: "allow",
            agentDispatchSource: "operator_override",
            source: "operator_override",
          },
          "acp:restricted": {
            provider: "acp:restricted",
            configuredMode: "inherit_policy",
            effectiveDecision: "require_human_dispatch",
            agentDispatchDecision: "require_human_dispatch",
            agentDispatchSource: "provider_rule",
            source: "provider_rule",
            ruleId: "provider-tos",
            reason: "Provider terms require operator dispatch.",
          },
        }}
        onSaveGlobalDefault={vi.fn(async () => true)}
        onSavePolicies={onSavePolicies}
        onOpenProvider={onOpenProvider}
      />,
    );

    expect(screen.getByText("Provider overrides")).toBeInTheDocument();
    expect(screen.getByText("Override")).toBeInTheDocument();
    expect(screen.getByText("Policy")).toBeInTheDocument();
    expect(
      screen.getByText(/Provider policy · operator click required/i),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Codex/i }));
    expect(onOpenProvider).toHaveBeenCalledWith("codex");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Reset overrides" }));
    });
    expect(onSavePolicies).toHaveBeenCalledWith({});
  });
});

describe("ProviderAutomationPolicySettings", () => {
  it("renders provider policy restriction distinctly and separates Block background automation from Agent handoffs", async () => {
    const onSave = vi.fn(async (_policies: ProviderAutomationPolicyTable) => true);
    const status: DesktopProviderAutomationStatus = {
      provider: "acp:antigravity",
      configuredMode: "inherit_policy",
      effectiveDecision: "require_human_dispatch",
      agentDispatchDecision: "require_human_dispatch",
      agentDispatchSource: "provider_rule",
      source: "provider_rule",
      ruleId: "antigravity-consumer-plan",
      reason: "Consumer plan requires direct operator dispatch.",
    };

    render(
      <ProviderAutomationPolicySettings
        backendId="acp:antigravity"
        providerLabel="Antigravity"
        globalDefault="allow"
        policies={{}}
        status={status}
        onSave={onSave}
        renderProviderExtension={(ctx) => (
          <div data-testid="provider-extension">
            Extension for {ctx.backendId} ({ctx.status?.ruleId})
          </div>
        )}
      />,
    );

    expect(
      screen.getByText("Provider policy · click required"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Consumer plan requires direct operator dispatch."),
    ).toBeInTheDocument();
    expect(screen.getByTestId("provider-extension")).toHaveTextContent(
      "Extension for acp:antigravity (antigravity-consumer-plan)",
    );

    // Turning on the distinct Block background automation switch writes require_human_dispatch.
    const blockSwitch = screen.getByRole("switch", {
      name: /Block background automation/i,
    });
    expect(blockSwitch).not.toBeChecked();
    await act(async () => {
      fireEvent.click(blockSwitch);
    });

    expect(onSave).toHaveBeenCalledWith({
      "acp:antigravity": {
        provider: "acp:antigravity",
        mode: "require_human_dispatch",
      },
    });
  });

  it("shows inherited global To-do card workflow and lets a provider override to automatic without touching background automation", async () => {
    const onSave = vi.fn(async (_policies: ProviderAutomationPolicyTable) => true);
    render(
      <ProviderAutomationPolicySettings
        variant="field"
        backendId="acp:gemini"
        providerLabel="Gemini"
        globalDefault="require_human_for_agent_dispatch"
        policies={{}}
        status={{
          provider: "acp:gemini",
          configuredMode: "inherit_policy",
          effectiveDecision: "allow",
          agentDispatchDecision: "require_human_dispatch",
          agentDispatchSource: "global_default",
          source: "global_default",
        }}
        onSave={onSave}
      />,
    );

    expect(
      screen.getByText("Global default · To-do cards"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/PR auto-fix, review auto-fix, task monitors, managed reviews, and scheduled automations still run/i),
    ).toBeInTheDocument();

    const trigger = screen.getByRole("combobox", {
      name: "Gemini agent handoffs policy",
    });
    expect(trigger).toHaveTextContent("Follow default (To-do cards)");

    await act(async () => {
      fireEvent.click(trigger);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("option", { name: /Run automatically/i }));
    });
    expect(onSave).toHaveBeenCalledWith({
      "acp:gemini": {
        provider: "acp:gemini",
        mode: "allow",
      },
    });
  });

  it("prunes pure default inherit_policy entries without attestation when turning Block background automation off", async () => {
    const onSave = vi.fn(async (_policies: ProviderAutomationPolicyTable) => true);
    render(
      <ProviderAutomationPolicySettings
        variant="field"
        backendId="codex"
        providerLabel="Codex"
        globalDefault="allow"
        policies={{
          codex: { provider: "codex", mode: "require_human_dispatch" },
          claude: { provider: "claude", mode: "require_human_dispatch" },
        }}
        onSave={onSave}
      />,
    );

    const blockSwitch = screen.getByRole("switch", {
      name: /Block background automation/i,
    });
    expect(blockSwitch).toBeChecked();
    await act(async () => {
      fireEvent.click(blockSwitch);
    });

    expect(onSave).toHaveBeenCalledWith({
      claude: { provider: "claude", mode: "require_human_dispatch" },
    });
  });

  it("drops allow-mode attestation when switching away from allow", async () => {
    const onSave = vi.fn(async (_policies: ProviderAutomationPolicyTable) => true);
    const attestation = {
      acknowledgedAt: "2026-11-30T10:00:00.000Z",
      confirmedAt: "2026-11-30T10:30:00.000Z",
      policyVersion: 1,
    };
    const { rerender } = render(
      <ProviderAutomationPolicySettings
        backendId="acp:antigravity"
        providerLabel="Antigravity"
        policies={{
          "acp:antigravity": {
            provider: "acp:antigravity",
            mode: "allow",
            attestation,
          },
        }}
        onSave={onSave}
      />,
    );

    const trigger = screen.getByRole("combobox", {
      name: "Antigravity agent handoffs policy",
    });
    await act(async () => {
      fireEvent.click(trigger);
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("option", { name: /Route to To-do cards/i }),
      );
    });
    expect(onSave).toHaveBeenLastCalledWith({
      "acp:antigravity": {
        provider: "acp:antigravity",
        mode: "require_human_for_agent_dispatch",
      },
    });

    rerender(
      <ProviderAutomationPolicySettings
        backendId="acp:antigravity"
        providerLabel="Antigravity"
        policies={{
          "acp:antigravity": {
            provider: "acp:antigravity",
            mode: "allow",
            attestation,
          },
        }}
        onSave={onSave}
      />,
    );
    await act(async () => {
      fireEvent.click(
        screen.getByRole("combobox", { name: "Antigravity agent handoffs policy" }),
      );
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("option", { name: /Follow default/i }),
      );
    });
    expect(onSave).toHaveBeenLastCalledWith({});
  });

  it("displays live concurrency status and saves/resets max concurrent turns", async () => {
    const onSave = vi.fn(async (_policies: ProviderAutomationPolicyTable) => true);
    const status: DesktopProviderAutomationStatus = {
      provider: "acp:antigravity",
      configuredMode: "inherit_policy",
      effectiveDecision: "allow",
      source: "default",
      inFlightCount: 8,
      queuedCount: 3,
      effectiveCap: 8,
    };

    render(
      <ProviderAutomationPolicySettings
        backendId="acp:antigravity"
        providerLabel="Antigravity"
        policies={{
          "acp:antigravity": {
            provider: "acp:antigravity",
            mode: "inherit_policy",
            maxConcurrentTurns: 8,
          },
        }}
        status={status}
        onSave={onSave}
      />,
    );

    expect(screen.getByText("8/8 running · 3 waiting")).toBeInTheDocument();

    const input = screen.getByLabelText("Antigravity max concurrent turns");
    expect(input).toHaveValue(8);

    await act(async () => {
      fireEvent.change(input, { target: { value: "4" } });
    });
    await act(async () => {
      fireEvent.blur(input);
    });
    expect(onSave).toHaveBeenLastCalledWith({
      "acp:antigravity": {
        provider: "acp:antigravity",
        mode: "inherit_policy",
        maxConcurrentTurns: 4,
      },
    });

    const resetButton = screen.getByRole("button", { name: "Unlimited" });
    await act(async () => {
      fireEvent.click(resetButton);
    });
    expect(onSave).toHaveBeenLastCalledWith({});
  });

  it("preserves per-provider max concurrent turns when resetting dispatch overrides globally", async () => {
    const onSavePolicies = vi.fn(
      async (_policies: ProviderAutomationPolicyTable) => true,
    );
    render(
      <AgentDispatchDefaultsSettings
        globalDefault={{
          value: "require_human_for_agent_dispatch",
          source: "config",
        }}
        policies={{
          codex: {
            provider: "codex",
            mode: "allow",
            maxConcurrentTurns: 3,
          },
          claude: {
            provider: "claude",
            mode: "require_human_dispatch",
          },
          "acp:antigravity": {
            provider: "acp:antigravity",
            mode: "inherit_policy",
            maxConcurrentTurns: 2,
          },
        }}
        onSavePolicies={onSavePolicies}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Reset overrides" }));
    });

    expect(onSavePolicies).toHaveBeenCalledWith({
      "acp:antigravity": {
        provider: "acp:antigravity",
        mode: "inherit_policy",
        maxConcurrentTurns: 2,
      },
      codex: {
        provider: "codex",
        mode: "inherit_policy",
        maxConcurrentTurns: 3,
      },
    });
  });
});
