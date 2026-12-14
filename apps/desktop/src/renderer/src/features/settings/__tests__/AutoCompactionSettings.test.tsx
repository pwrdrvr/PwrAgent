import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { DesktopAutoCompactionRule } from "@pwragent/shared/auto-compaction";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { AutoCompactionSettings, autoCompactionRulesForProvider } from "../AutoCompactionSettings";

const antigravity = {
  kind: "acp:antigravity",
  label: "Antigravity",
  available: true,
  launchpadOptions: { models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }] },
} as unknown as BackendSummary;

const codex = {
  kind: "codex",
  label: "Codex",
  available: true,
  launchpadOptions: { models: [{ id: "gpt-5.4", label: "GPT-5.4" }] },
} as unknown as BackendSummary;

const claude = {
  kind: "claude",
  label: "Claude",
  available: true,
  launchpadOptions: { models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" }] },
} as unknown as BackendSummary;

function renderSection(
  saved: DesktopAutoCompactionRule[],
  backendId = "acp:antigravity",
  backends: readonly BackendSummary[] = [antigravity, codex, claude],
) {
  const onSave = vi.fn(async (_rules: DesktopAutoCompactionRule[]) => true);
  render(
    <AutoCompactionSettings
      backendId={backendId}
      providerLabel={backendId === "codex" ? "Codex" : backendId === "claude" ? "Claude" : "Antigravity"}
      backends={backends}
      saved={saved}
      saving={false}
      onSave={onSave}
    />,
  );
  return onSave;
}

describe("AutoCompactionSettings", () => {
  it("lists the Gemini default on Antigravity with its 512k budget and 410k trigger", () => {
    renderSection([]);
    expect(screen.getByText("Gemini models")).toBeInTheDocument();
    expect(screen.getByText("gemini-* · this provider · Default")).toBeInTheDocument();
    expect(screen.getByText("512k budget · 80% · 410k")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit Gemini models auto-compaction" }));
    expect(screen.queryByRole("button", { name: "Reset to default" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove rule" })).not.toBeInTheDocument();
  });

  it("saves an edit of the default as an override for this provider alone", async () => {
    const onSave = renderSection([{ provider: "codex", model: "gpt-5", enabled: true }]);
    fireEvent.click(screen.getByRole("button", { name: "Edit Gemini models auto-compaction" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Context budget (tokens)" }), {
      target: { value: "300,000" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Compact at (%)" }), { target: { value: "70" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]![0]).toEqual([
      { provider: "codex", model: "gpt-5", enabled: true },
      {
        provider: "acp:antigravity",
        model: "gemini-*",
        enabled: true,
        contextWindowTokens: 300_000,
        compactAtPercent: 70,
        idleBeforeCacheExpiry: true,
        idleCacheTtlMinutes: 5,
        idleLeadMinutes: 2,
        idleMinTokens: 150_000,
      },
    ]);
  });

  it("refuses a budget outside the accepted range and says why", () => {
    const onSave = renderSection([]);
    fireEvent.click(screen.getByRole("button", { name: "Edit Gemini models auto-compaction" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Context budget (tokens)" }), {
      target: { value: "5000000" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Budget must be a whole number from 16,384 to 2,000,000 tokens");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("saves a rule switched Off even when its hidden budget is out of range", async () => {
    const onSave = renderSection([]);
    fireEvent.click(screen.getByRole("button", { name: "Edit Gemini models auto-compaction" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Context budget (tokens)" }), {
      target: { value: "5000000" },
    });
    fireEvent.click(screen.getByRole("switch", { name: "Auto-compaction" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]![0]).toEqual([
      expect.objectContaining({ provider: "acp:antigravity", model: "gemini-*", enabled: false }),
    ]);
  });

  it("offers Reset to default on a provider override, which removes only that override", async () => {
    const onSave = renderSection([
      { provider: "acp:antigravity", model: "gemini-*", enabled: false },
      { provider: "codex", model: "gpt-5", enabled: true },
    ]);
    expect(screen.getByText("Off")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit Gemini models auto-compaction" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Reset to default" }));
    });
    expect(onSave).toHaveBeenCalledWith([
      { provider: "codex", model: "gpt-5", enabled: true },
    ]);
    expect(screen.queryByRole("button", { name: "Reset to default" })).not.toBeInTheDocument();
  });

  it("shows only each provider's own built-in defaults without leaking across providers", () => {
    renderSection([], "codex");
    expect(screen.queryByText("Gemini models")).not.toBeInTheDocument();
    expect(screen.getByText("GPT-6 models")).toBeInTheDocument();
    expect(screen.getByText("272k budget · 80% · 218k")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add a rule" })).toBeInTheDocument();
  });

  it("explains that Codex waits for the turn to end and offers no steering choice", () => {
    renderSection([{ provider: "codex", model: "gpt-5.4", enabled: true }], "codex");
    expect(screen.getByText(/PwrAgent compacts Codex threads between turns/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit GPT-5.4 auto-compaction" }));
    expect(screen.queryByText("During a turn")).not.toBeInTheDocument();
  });

  it("keeps one editor open at a time so a draft is never dropped by switching rows", () => {
    renderSection([{ provider: "acp:antigravity", model: "gemini-4-neon", enabled: true, contextWindowTokens: 300_000 }]);
    const neon = screen.getByRole("button", { name: "Edit Gemini 4 Neon auto-compaction" });
    const family = screen.getByRole("button", { name: "Edit Gemini models auto-compaction" });
    fireEvent.click(neon);
    expect(neon).toHaveAttribute("aria-expanded", "true");
    expect(neon).toBeEnabled();
    expect(family).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Add a rule" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(family).toBeEnabled();
    expect(screen.getByRole("button", { name: "Add a rule" })).toBeInTheDocument();
  });

  it("hides an every-provider rule a provider rule replaces and scopes built-in defaults to their own provider", () => {
    const rules = autoCompactionRulesForProvider([
      { provider: "*", model: "gpt-*", enabled: true, contextWindowTokens: 512_000 },
      { provider: "codex", model: "gpt-*", enabled: true, contextWindowTokens: 300_000 },
    ], "codex");
    expect(rules.every((rule) => rule.provider === "codex")).toBe(true);
    expect(rules.map((rule) => rule.model)).toEqual(["gpt-6*", "gpt-*"]);
    expect(autoCompactionRulesForProvider([], "acp:antigravity").map((rule) => rule.model)).toEqual(["gemini-*"]);
    expect(autoCompactionRulesForProvider([], "codex").map((rule) => rule.model)).toEqual(["gpt-6*"]);
    expect(autoCompactionRulesForProvider([], "claude")).toEqual([]);
    expect(autoCompactionRulesForProvider([], "acp:gemini")).toEqual([]);
  });

  it("shows only rules targeting the provider or all providers, without leaking another provider's default", () => {
    const ruleArb: fc.Arbitrary<DesktopAutoCompactionRule> = fc.record({
      provider: fc.constantFrom("*", "codex", "claude", "acp:antigravity", "acp:gemini"),
      model: fc.constantFrom("*", "gemini-*", "gpt-*", "gpt-6*", "claude-*", "gpt-5.4", "gemini-4-neon"),
      enabled: fc.boolean(),
    });
    const backends = ["codex", "claude", "acp:antigravity", "acp:gemini", "acp:opencode"] as const;
    const builtinBackends = new Set(["acp:antigravity", "codex"]);
    fc.assert(fc.property(
      fc.array(ruleArb, { maxLength: 6 }),
      (saved) => {
        for (const backendId of backends) {
          const visible = autoCompactionRulesForProvider(saved, backendId);
          const ownModels = new Set(saved.filter((rule) => rule.provider === backendId).map((rule) => rule.model));
          for (const model of ownModels) {
            expect(visible.some((rule) => rule.provider === backendId && rule.model === model)).toBe(true);
          }
          for (const rule of visible) {
            expect(rule.provider === backendId || rule.provider === "*").toBe(true);
            if (rule.provider === "*") {
              expect(ownModels.has(rule.model)).toBe(false);
            }
            if (rule.source === "builtin" || rule.overridesBuiltin) {
              expect(rule.provider).toBe(backendId);
              expect(builtinBackends.has(backendId)).toBe(true);
            }
          }
        }
      },
    ), { numRuns: 5 });
  });
});
