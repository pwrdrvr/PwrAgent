import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  UNAVAILABLE_MODEL_SWITCH_COST_NOTE,
  formatUnavailableModelMessage,
  formatUnavailableModelRecoveryPrompt,
  parseUnavailableModelError,
} from "../unavailable-model";

const identifierArb = fc.stringMatching(/^[a-z0-9][a-z0-9._:@/-]{0,40}$/u);

describe("unavailable-model contract", () => {
  it("round-trips formatted unavailable-model admission errors across serialization, including large catalogs", () => {
    fc.assert(fc.property(
      identifierArb,
      identifierArb,
      fc.array(fc.stringMatching(/^[a-z0-9][a-z0-9._:@/-]{18,32}$/u), { maxLength: 250, size: "max" }),
      (backend, model, availableModels) => {
        const message = formatUnavailableModelMessage({ backend, model, availableModels });
        expect(message.length).toBeLessThanOrEqual(4_096);
        expect(parseUnavailableModelError(message)).toEqual({ backend, model });
      },
    ));
  });

  it("always names the unavailable model, provider, and uncached context cost for existing threads", () => {
    fc.assert(fc.property(
      identifierArb,
      identifierArb,
      (model, providerLabel) => {
        const prompt = formatUnavailableModelRecoveryPrompt({
          model,
          providerLabel,
          hasContext: true,
        });
        expect(prompt).toContain(model);
        expect(prompt).toContain(providerLabel);
        expect(prompt).toContain(UNAVAILABLE_MODEL_SWITCH_COST_NOTE);
      },
    ));
  });

  it("parses retired Antigravity and managed review unavailable-model messages", () => {
    expect(parseUnavailableModelError(
      'model="gemini-3.8-flash" is not available for backend="acp:antigravity". Available models: gemini-4-neon, gemini-4-carbon.',
    )).toEqual({
      backend: "acp:antigravity",
      model: "gemini-3.8-flash",
    });
    expect(parseUnavailableModelError(
      "Selected review model is not available for codex: gpt-5.1. Available models: gpt-6.2-astra",
    )).toEqual({
      backend: "codex",
      model: "gpt-5.1",
    });
    expect(parseUnavailableModelError("Authentication required")).toBeUndefined();
  });

  // Pinned counterexample from MBT: large catalogs (>160 models) previously
  // exceeded the 4,096-char cap and caused parseUnavailableModelError to return undefined.
  it("keeps formatted errors bounded and parsable for large 250-model catalogs and >4KiB prefixes", () => {
    const largeCatalog = Array.from(
      { length: 250 },
      (_, index) => `provider-${index % 8}/gemini-4-model-${String(index).padStart(4, "0")}`,
    );
    const formatted = formatUnavailableModelMessage({
      backend: "acp:antigravity",
      model: "gemini-3.8-flash",
      availableModels: largeCatalog,
    });
    expect(formatted.length).toBeLessThanOrEqual(4_096);
    expect(formatted).toMatch(/\(\+\d+ more\)/u);
    expect(parseUnavailableModelError(formatted)).toEqual({
      backend: "acp:antigravity",
      model: "gemini-3.8-flash",
    });

    const oversizedExternal = `model="gemini-3.8-flash" is not available for backend="acp:antigravity". Available models: ${largeCatalog.join(", ")}.`;
    expect(oversizedExternal.length).toBeGreaterThan(4_096);
    expect(parseUnavailableModelError(oversizedExternal)).toEqual({
      backend: "acp:antigravity",
      model: "gemini-3.8-flash",
    });
  });
});
