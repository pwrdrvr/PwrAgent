import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { defaultModelOption } from "@pwragent/shared/model-defaults";
import { buildLaunchpadOptions, resolveModelSettingsFromOptions } from "../app-server/thread-model-options";

describe("new-thread model defaults", () => {
  it("chooses an available 6.1 coding model regardless of catalog order or legacy default flags", () => {
    fc.assert(fc.property(
      fc.subarray(["gpt-6.1-terra", "gpt-6.1-sol"], { minLength: 1 }),
      fc.shuffledSubarray(["gpt-5.5", "gpt-5.6-terra", "gpt-6-sol", "gpt-6-astra"]),
      fc.boolean(),
      (modern, legacy, reverse) => {
        const ids = [...legacy, ...modern];
        if (reverse) ids.reverse();
        const options = buildLaunchpadOptions("codex", [
          ...ids.map((id) => ({ id, current: id === "gpt-5.6-terra", supportsReasoning: true })),
          { id: "@bonsai/local-model", providerId: "bonsai", current: true },
        ]);
        const selected = options?.models?.filter((model) => model.current) ?? [];
        expect(selected).toHaveLength(1);
        expect(modern).toContain(selected[0]!.id);
        expect(defaultModelOption("codex", options)?.id).toBe(selected[0]!.id);
      },
    ));
  });

  it("uses a 6.1 coding model before discovery on a fresh install", () => {
    const options = buildLaunchpadOptions("codex", []);
    expect(["gpt-6.1-terra", "gpt-6.1-sol"])
      .toContain(defaultModelOption("codex", options)?.id);
  });

  it("honors the advertised default when no preferred coding model is available", () => {
    fc.assert(fc.property(fc.constantFrom("codex", "claude"), fc.integer({ min: 0, max: 3 }), (backend, current) => {
      const models = Array.from({ length: 4 }, (_, index) => ({ id: `model-${index}`, current: index === current }));
      const options = buildLaunchpadOptions(backend, models);
      expect(defaultModelOption(backend, options)?.id).toBe(models[current]!.id);
    }));
  });

  it("never silently substitutes an explicit ACP model absent from a populated catalog", () => {
    fc.assert(fc.property(
      fc.constantFrom("acp:antigravity" as const, "acp:grok" as const, "acp:kimi" as const),
      fc.uniqueArray(fc.stringMatching(/^[a-z0-9][a-z0-9.-]{1,24}$/u), { minLength: 2, maxLength: 6 }),
      (backend, ids) => {
        const [retiredModel, ...availableIds] = ids;
        const options = buildLaunchpadOptions(
          backend,
          availableIds.map((id, index) => ({ id, current: index === 0, supportsReasoning: true, reasoningEfforts: ["low", "high"] })),
        );
        const resolved = resolveModelSettingsFromOptions(backend, options, {
          model: retiredModel,
          reasoningEffort: "high",
        });
        expect(resolved.model).toBe(retiredModel);
        expect(resolved.reasoningEffort).toBe("high");
      },
    ));
  });

  it.each(["gemini-3.8-flash", "gemini-4-argon"])("preserves retired Antigravity model %s instead of substituting Gemini 4 Neon", (retiredModel) => {
    const options = buildLaunchpadOptions("acp:antigravity", [
      { id: "gemini-4-neon", label: "Gemini 4 Neon", current: true, supportsReasoning: true, reasoningEfforts: ["low", "medium", "high", "xhigh"] },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon", supportsReasoning: true, reasoningEfforts: ["low", "medium", "high"] },
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", supportsReasoning: true, reasoningEfforts: ["low", "medium", "high", "xhigh"] },
    ]);
    const resolved = resolveModelSettingsFromOptions("acp:antigravity", options, {
      model: retiredModel,
      reasoningEffort: "high",
    });
    expect(resolved.model).toBe(retiredModel);
    expect(resolved.reasoningEffort).toBe("high");
  });
});
