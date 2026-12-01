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
  it("saves global default choices and explains the active scope clearly", async () => {
    const onSaveGlobalDefault = vi.fn(
      async (_mode: ProviderAutomationGlobalDefaultMode) => true,
    );
    render(
      <AgentDispatchDefaultsSettings
        globalDefault={{ value: "allow", source: "default" }}
        policies={{}}
        statuses={{}}
        onSaveGlobalDefault={onSaveGlobalDefault}
      />,
    );

    expect(screen.getByText("Agent dispatch")).toBeInTheDocument();
    expect(screen.getByText("Automatic")).toBeInTheDocument();

    const trigger = screen.getByRole("combobox", {
      name: "Global agent dispatch default",
    });
    await act(async () => {
      fireEvent.click(trigger);
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("option", { name: /To-do cards for handoffs/i }),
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
  it("renders provider policy restriction distinctly from operator workflow preferences and saves updated modes", async () => {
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

    const trigger = screen.getByRole("combobox", {
      name: "Antigravity agent dispatch policy",
    });
    await act(async () => {
      fireEvent.click(trigger);
    });
    const requireOption = screen.getByRole("option", {
      name: /Require click for all runs/i,
    });
    await act(async () => {
      fireEvent.click(requireOption);
    });

    expect(onSave).toHaveBeenCalledWith({
      "acp:antigravity": {
        provider: "acp:antigravity",
        mode: "require_human_dispatch",
      },
    });
  });

  it("shows inherited global To-do card workflow and lets a provider override to automatic or handoff-only", async () => {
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
      screen.getByText(/Task monitors, managed reviews, Research workers/i),
    ).toBeInTheDocument();

    const trigger = screen.getByRole("combobox", {
      name: "Gemini agent dispatch policy",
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

  it("prunes pure default inherit_policy entries without attestation when reset", async () => {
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

    const trigger = screen.getByRole("combobox", {
      name: "Codex agent dispatch policy",
    });
    await act(async () => {
      fireEvent.click(trigger);
    });
    const inheritOption = screen.getByRole("option", {
      name: /Follow default \(Run automatically\)/i,
    });
    await act(async () => {
      fireEvent.click(inheritOption);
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
      name: "Antigravity agent dispatch policy",
    });
    await act(async () => {
      fireEvent.click(trigger);
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("option", { name: /To-do cards for handoffs/i }),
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
        screen.getByRole("combobox", { name: "Antigravity agent dispatch policy" }),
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
});
