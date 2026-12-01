import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  DesktopProviderAutomationStatus,
  ProviderAutomationPolicyTable,
} from "@pwragent/shared/provider-automation-policy";
import { ProviderAutomationPolicySettings } from "../ProviderAutomationPolicySettings";

describe("ProviderAutomationPolicySettings", () => {
  it("renders effective policy status, saves updated modes, and renders the PWR-271 extension slot", async () => {
    const onSave = vi.fn(async (_policies: ProviderAutomationPolicyTable) => true);
    const status: DesktopProviderAutomationStatus = {
      provider: "acp:antigravity",
      configuredMode: "inherit_policy",
      effectiveDecision: "require_human_dispatch",
      source: "provider_rule",
      ruleId: "antigravity-consumer-plan",
      reason: "Consumer plan requires direct operator dispatch.",
    };

    render(
      <ProviderAutomationPolicySettings
        backendId="acp:antigravity"
        providerLabel="Antigravity"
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

    expect(screen.getByText("Provider policy · operator click required")).toBeInTheDocument();
    expect(
      screen.getByText("Consumer plan requires direct operator dispatch."),
    ).toBeInTheDocument();
    expect(screen.getByTestId("provider-extension")).toHaveTextContent(
      "Extension for acp:antigravity (antigravity-consumer-plan)",
    );

    const trigger = screen.getByRole("combobox", {
      name: "Antigravity automated invocations policy",
    });
    await act(async () => {
      fireEvent.click(trigger);
    });
    const requireOption = screen.getByRole("option", {
      name: /Require operator click/i,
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

  it("prunes pure default inherit_policy entries without attestation when reset", async () => {
    const onSave = vi.fn(async (_policies: ProviderAutomationPolicyTable) => true);
    render(
      <ProviderAutomationPolicySettings
        variant="field"
        backendId="codex"
        providerLabel="Codex"
        policies={{
          codex: { provider: "codex", mode: "require_human_dispatch" },
          claude: { provider: "claude", mode: "require_human_dispatch" },
        }}
        onSave={onSave}
      />,
    );

    const trigger = screen.getByRole("combobox", {
      name: "Codex automated invocations policy",
    });
    await act(async () => {
      fireEvent.click(trigger);
    });
    const inheritOption = screen.getByRole("option", {
      name: /Follow provider policy/i,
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
      name: "Antigravity automated invocations policy",
    });
    await act(async () => {
      fireEvent.click(trigger);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("option", { name: /Require operator click/i }));
    });
    expect(onSave).toHaveBeenLastCalledWith({
      "acp:antigravity": {
        provider: "acp:antigravity",
        mode: "require_human_dispatch",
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
        screen.getByRole("combobox", { name: "Antigravity automated invocations policy" }),
      );
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("option", { name: /Follow provider policy/i }));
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
