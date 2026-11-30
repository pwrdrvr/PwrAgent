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
});
