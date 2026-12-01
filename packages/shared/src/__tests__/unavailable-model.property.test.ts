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
  it("round-trips formatted unavailable-model admission errors across serialization", () => {
    fc.assert(fc.property(
      identifierArb,
      identifierArb,
      fc.array(identifierArb, { maxLength: 6 }),
      (backend, model, availableModels) => {
        const message = formatUnavailableModelMessage({ backend, model, availableModels });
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
});
