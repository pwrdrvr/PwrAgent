import { describe, expect, it } from "vitest";
import { describeModelOptions, isModelOptionSelections, resolveModelOptions } from "../model-option-selections";

describe("model option discovery and admission", () => {
  const model = { id: "sample", supportsReasoning: true, supportsFast: true };
  const catalog = { reasoningEfforts: ["low", "high"], serviceTiers: ["flex", "priority"] };

  it("accepts every advertised choice on the wire and through the local catalog", () => {
    const advertised = describeModelOptions("codex", model, catalog);
    expect(advertised.options?.map(({ id }) => id)).toEqual(["reasoningEffort", "serviceTier", "fastMode"]);
    for (const option of advertised.options!) {
      const choices = option.kind === "boolean" ? [false, true] : option.choices.map(({ value }) => value);
      for (const value of choices) {
        const modelOptions = { [option.id]: value };
        expect(resolveModelOptions("codex", model, { modelOptions }, catalog)).toEqual(modelOptions);
        expect(resolveModelOptions("codex", advertised, { modelOptions })).toEqual(modelOptions);
      }
    }
  });

  it("requires model support for Fast aliases and an explicit model menu for ultrafast", () => {
    const menu = { serviceTiers: ["flex", "fast", "priority", "ultrafast"] };
    for (const supportsFast of [false, true]) {
      const selected = { ...model, supportsFast };
      const expected = supportsFast ? ["flex", "fast", "priority"] : ["flex"];
      const advertised = describeModelOptions("codex", selected, menu);
      expect(advertised.serviceTiers).toEqual(expected);
      for (const serviceTier of menu.serviceTiers) {
        const resolve = () => resolveModelOptions("codex", selected, { modelOptions: { serviceTier } }, menu);
        if (expected.includes(serviceTier)) expect(resolve()).toEqual({ serviceTier });
        else expect(resolve).toThrow("serviceTier");
      }
    }
    expect(describeModelOptions("codex", { ...model, ...menu }).serviceTiers).toEqual(menu.serviceTiers);
  });

  it("withdraws the last advertised option when a refreshed model loses support", () => {
    const previous = describeModelOptions("codex", { id: "sample", supportsFast: true });
    const refreshed = describeModelOptions("codex", { ...previous, supportsFast: false });
    expect(refreshed.options ?? []).toEqual([]);
    expect(() => resolveModelOptions("codex", refreshed, { modelOptions: { fastMode: true } })).toThrow("fastMode");
  });

  it("accepts the legacy fast alias alongside the equivalent priority selection", () => {
    expect(resolveModelOptions("codex", model, {
      serviceTier: "fast", modelOptions: { serviceTier: "priority" },
    }, catalog)).toEqual({ serviceTier: "priority" });
  });

  it.each(["sandbox", "approvalPolicy", "constructor", "__proto__", "unlisted"])("rejects unadvertised %s", (id) => {
    expect(() => resolveModelOptions("codex", model, { modelOptions: { [id]: true } })).toThrow(id);
  });

  it("preserves false, refuses conflicts and checks the destination", () => {
    const modelOptions = { fastMode: false };
    expect(resolveModelOptions("codex", model, { modelOptions, fastMode: false })).toEqual(modelOptions);
    expect(() => resolveModelOptions("codex", model, { modelOptions, fastMode: true })).toThrow("conflicts");
    expect(() => resolveModelOptions("codex", model, { modelOptions, serviceTier: "priority" })).toThrow("Conflicting");
    expect(() => resolveModelOptions("claude", model, { modelOptions })).toThrow("fastMode");
    expect(() => resolveModelOptions("codex", undefined, { modelOptions })).toThrow("explicit model");
    expect(() => resolveModelOptions("codex", model, { modelOptions: { fastMode: "false" } })).toThrow("true, false");
  });

  it("rejects malformed selection maps", () => {
    for (const value of [null, [], true, { key: {} }, { key: 1 }, { "": true }]) {
      expect(isModelOptionSelections(value)).toBe(false);
    }
  });
});
