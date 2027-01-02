import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  applyNavigationLaunchpadProviderExecutionModeDefaults,
  applyNavigationLaunchpadProviderSettingsPatch,
  changedProviderExecutionModeDefaultBackends,
  forgetLegacyDefaultLaunchpadExecutionModes,
  projectNavigationLaunchpadProviderSettings,
  resolveDefaultLaunchpadExecutionMode,
  type NavigationLaunchpadDefaults,
} from "../contracts/navigation";
import {
  highestExecutionModeAtOrBelow,
  THREAD_EXECUTION_MODES_BY_ACCESS,
  threadExecutionModeExceeds,
} from "../thread-execution-mode";
import type { ThreadExecutionMode } from "../contracts/normalized-app-server";

describe("launchpad access defaults", () => {
  it("starts Codex, Claude, Antigravity, and Grok with Full Access and other providers on Default Access", () => {
    expect(resolveDefaultLaunchpadExecutionMode("codex")).toBe("full-access");
    expect(resolveDefaultLaunchpadExecutionMode("claude")).toBe("full-access");
    expect(resolveDefaultLaunchpadExecutionMode("acp:antigravity")).toBe("full-access");
    expect(resolveDefaultLaunchpadExecutionMode("acp:grok")).toBe("full-access");
    expect(resolveDefaultLaunchpadExecutionMode("acp:kimi")).toBe("default");
    expect(resolveDefaultLaunchpadExecutionMode("acp:gemini")).toBe("default");
    expect(resolveDefaultLaunchpadExecutionMode("acp:opencode")).toBe("default");

    // Explicit provider defaults are preserved.
    expect(resolveDefaultLaunchpadExecutionMode("claude", {
      claude: { executionMode: "default" },
    })).toBe("default");
    expect(resolveDefaultLaunchpadExecutionMode("codex", {
      codex: { executionMode: "auto" },
    })).toBe("auto");
    expect(resolveDefaultLaunchpadExecutionMode("acp:grok", {
      "acp:grok": { executionMode: "default" },
    })).toBe("default");
    // Unsupported providers cannot be widened by a config entry.
    expect(resolveDefaultLaunchpadExecutionMode("acp:kimi", {
      "acp:kimi": { executionMode: "full-access" },
    })).toBe("default");
  });

  it("inherits base Codex access default for custom codex-provider:* keys unless overridden (B4)", () => {
    expect(
      resolveDefaultLaunchpadExecutionMode("codex-provider:local-vllm", {
        codex: { executionMode: "default" },
      }),
    ).toBe("default");
    expect(
      resolveDefaultLaunchpadExecutionMode("codex-provider:local-vllm", {
        codex: { executionMode: "default" },
        "codex-provider:local-vllm": { executionMode: "auto" },
      }),
    ).toBe("auto");
    expect(resolveDefaultLaunchpadExecutionMode("codex-provider:local-vllm", {})).toBe("full-access");
  });

  it("does not stamp unchosen built-in executionMode into providerSettings on a model-only patch (B5)", () => {
    const fresh: NavigationLaunchpadDefaults = {
      backend: "codex",
      executionMode: "full-access",
      providerSettings: {},
    };
    const afterModelPick = applyNavigationLaunchpadProviderSettingsPatch(fresh, {
      model: "gpt-6-sol",
    });
    expect(afterModelPick.providerSettings?.codex?.executionMode).toBeUndefined();
    const projectedWithDefault = projectNavigationLaunchpadProviderSettings(afterModelPick, {
      codex: { executionMode: "default" },
    });
    expect(projectedWithDefault.executionMode).toBe("default");
  });

  it("does not carry one provider's access into another on a backend switch", () => {
    const codex = projectNavigationLaunchpadProviderSettings({
      backend: "codex",
      executionMode: "default",
    } as NavigationLaunchpadDefaults);
    const claude = applyNavigationLaunchpadProviderSettingsPatch(codex, { backend: "claude" });
    expect(claude.executionMode).toBe("full-access");
    const kimi = applyNavigationLaunchpadProviderSettingsPatch(codex, { backend: "acp:kimi" });
    expect(kimi.executionMode).toBe("default");
    const back = applyNavigationLaunchpadProviderSettingsPatch(claude, { backend: "codex" });
    expect(back.executionMode).toBe("default");
  });

  it("detects explicit executionMode changes including unset -> full-access and propagates codex to custom providers", () => {
    // Unset -> explicit full-access MUST count as changed so existing launchpads update.
    expect(changedProviderExecutionModeDefaultBackends(
      {},
      {
        claude: { reasoningEffortsByModel: {}, executionMode: "full-access" },
        "acp:grok": { reasoningEffortsByModel: {}, executionMode: "full-access" },
        "acp:kimi": { reasoningEffortsByModel: {}, executionMode: "full-access" },
      },
    )).toEqual(["claude", "acp:grok"]);

    // Model-only change with no executionMode in either does NOT trigger access changes.
    expect(changedProviderExecutionModeDefaultBackends(
      { codex: { model: "old", reasoningEffortsByModel: {} } },
      { codex: { model: "new", reasoningEffortsByModel: {} } },
    )).toEqual([]);

    const launchpad = projectNavigationLaunchpadProviderSettings({
      backend: "codex",
      executionMode: "default",
      model: "gpt-6-sol",
    } as NavigationLaunchpadDefaults);
    const updated = applyNavigationLaunchpadProviderExecutionModeDefaults(
      launchpad,
      { claude: { reasoningEffortsByModel: {}, executionMode: "auto" } },
      ["claude"],
      true,
    );
    expect(updated).toMatchObject({ backend: "codex", executionMode: "default", model: "gpt-6-sol" });
    expect(updated.providerSettings?.claude).toEqual({ executionMode: "auto" });
  });

  it("legacy forgetLegacyDefaultLaunchpadExecutionModes stays scoped to Codex and Claude (B3)", () => {
    const legacy = {
      backend: "codex",
      executionMode: "default",
      providerSettings: {
        codex: { executionMode: "default", model: "gpt-6-sol" },
        claude: { executionMode: "default" },
        "acp:grok": { executionMode: "default" },
        "acp:antigravity": { executionMode: "default" },
      },
    } as NavigationLaunchpadDefaults;
    const migrated = forgetLegacyDefaultLaunchpadExecutionModes(legacy);
    expect(migrated.providerSettings?.["acp:grok"]).toEqual({ executionMode: "default" });
    expect(migrated.providerSettings?.["acp:antigravity"]).toEqual({ executionMode: "default" });
  });

  it("property: highestExecutionModeAtOrBelow never exceeds preferred or offered modes (Invariant 4)", () => {
    const modeArb = fc.constantFrom<ThreadExecutionMode>(...THREAD_EXECUTION_MODES_BY_ACCESS);
    fc.assert(
      fc.property(
        fc.uniqueArray(modeArb, { maxLength: 3 }),
        modeArb,
        (offered, preferred) => {
          const result = highestExecutionModeAtOrBelow(offered, preferred);
          if (result === undefined) {
            expect(offered.every((m) => threadExecutionModeExceeds(m, preferred))).toBe(true);
          } else {
            expect(offered).toContain(result);
            expect(threadExecutionModeExceeds(result, preferred)).toBe(false);
            for (const candidate of offered) {
              if (!threadExecutionModeExceeds(candidate, preferred)) {
                expect(threadExecutionModeExceeds(candidate, result)).toBe(false);
              }
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
