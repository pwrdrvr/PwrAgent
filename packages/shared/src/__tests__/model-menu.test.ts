import { describe, expect, it } from "vitest";
import { buildModelMenu, findModelOption, splitModelMenuOptions } from "../model-menu";

describe("model menu options", () => {
  it("groups a mixed catalog with at most two ID reads per entry", () => {
    let reads = 0;
    const models = ["gpt-6.2-astra", "@local/gpt-7-astra", "gpt-6.3-astra", "gpt-6.1-sol"].map((id) => ({
      get id() {
        reads++;
        return id;
      },
    }));
    const menu = buildModelMenu({ kind: "codex", models });
    expect(reads).toBeLessThanOrEqual(2 * models.length);
    expect(menu.other).toEqual([models[0]]);
  });

  it("moves older Astra and legacy Terra together when 6.3 Astra arrives", () => {
    const models = ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-5.6-terra"].map((id) => ({ id }));
    expect(buildModelMenu({ kind: "codex", models }).other).toEqual(models.slice(1));
  });

  it("supersedes base Sol even when 6.1 is missing on an existing thread", () => {
    const models = ["gpt-5.6-luna", "gpt-6.2-sol", "gpt-6-sol", "@openrouter/gpt-5.6-sol"].map((id) => ({ id }));
    const menu = buildModelMenu({ kind: "codex", models, thread: { model: "gpt-5.6-luna" } });
    expect(menu.other).toEqual([models[0], models[2]]);
  });

  it.each([
    ["gpt-6-astra", "gpt-6.3-astra"],
    ["gpt-6.2-astra", "GPT-7.0-Astra"],
    ["gpt-6.1-sol", "gpt-6.2-sol"],
    ["gpt-6-sol", "gpt-6.2-sol"],
  ])("moves %s only when its own catalog offers %s", (old, replacement) => {
    const previous = { id: old, current: true };
    const newer = { id: replacement };
    const external = { ...newer, providerId: "local" };
    expect(splitModelMenuOptions("codex", [previous, external])).toEqual({ primary: [previous, external], other: [] });
    expect(splitModelMenuOptions("codex", [previous, newer])).toEqual({ primary: [newer], other: [previous] });
  });

  it("keeps both Astras before 6.3 and ignores previews and replacements in another family", () => {
    const models = ["gpt-6.2-astra", "gpt-6-astra", "gpt-6.3-astra-preview", "gpt-7-sol"].map((id) => ({ id }));
    expect(splitModelMenuOptions("codex", models)).toEqual({ primary: models, other: [] });
  });

  it.each(["gpt-6.1-sol", "gpt-6.1-terra"])("moves GPT-6-Sol under Other when %s is available", (id) => {
    const models = [{ id: "gpt-6-sol", current: true }, { id }];
    const result = splitModelMenuOptions("codex", models);
    expect(result.primary).toEqual([models[1]]);
    expect(result.other).toEqual([models[0]]);
    expect(models).toHaveLength(2);
  });

  it("keeps GPT-6-Sol primary when no replacement is offered", () => {
    const models = [{ id: "gpt-6-astra" }, { id: "gpt-6-sol" }, { id: "gpt-6-luna" }, { id: "gpt-5.6-sol" }];
    expect(splitModelMenuOptions("codex", models)).toEqual({ primary: models.slice(0, 3), other: models.slice(3) });
  });

  it("keeps old catalogs and unknown models available", () => {
    const models = [{ id: "gpt-5.6-sol" }, { id: "gpt-5.5" }, { id: "future-model" }];
    expect(splitModelMenuOptions("codex", models)).toEqual({ primary: models, other: [] });
  });

  // Shrunk from the picker properties, which found the review card and the
  // automation editor listing GPT-5.5-Codex beside GPT-6-Astra.
  it("moves a GPT-5.5 variant under Other once a GPT-6 model is offered", () => {
    const models = [{ id: "gpt-6-astra" }, { id: "gpt-5.5-codex" }];
    expect(splitModelMenuOptions("codex", models)).toEqual({ primary: [models[0]], other: [models[1]] });
  });

  it("does not apply Codex grouping to custom providers or ACP models", () => {
    const models = [{ id: "gpt-6.1-terra", providerId: "local" }, { id: "gpt-6-sol", providerId: "local" }];
    expect(splitModelMenuOptions("codex", models)).toEqual({ primary: models, other: [] });
    const acpModels = [{ id: "gpt-6.1-terra" }, { id: "gpt-6-sol" }, { id: "gpt-5.6-sol" }];
    expect(splitModelMenuOptions("acp:test", acpModels)).toEqual({ primary: acpModels, other: [] });
  });

  it("uses the Claude catalog's Other flags", () => {
    const models = [{ id: "opus" }, { id: "old-opus", other: true }];
    expect(splitModelMenuOptions("claude", models)).toEqual({ primary: [models[0]], other: [models[1]] });
  });

  const catalog = [
    { id: "gpt-6-astra" },
    { id: "gpt-6.1-sol" },
    { id: "gpt-6-sol" },
    { id: "gpt-5.6-terra" },
    { id: "@bonsai/ternary", providerId: "bonsai", providerLabel: "PrismML Bonsai" },
    { id: "@llama/qwen", providerId: "llama" },
    { id: "@bonsai/ternary-small", providerId: "bonsai", providerLabel: "PrismML Bonsai" },
  ];

  it("titles each Codex model provider's models in a group of their own", () => {
    expect(buildModelMenu({ kind: "codex", models: catalog })).toEqual({
      primary: [catalog[0], catalog[1]],
      other: [catalog[2], catalog[3]],
      providerGroups: [
        { providerId: "bonsai", label: "PrismML Bonsai", models: [catalog[4], catalog[6]] },
        { providerId: "llama", label: "llama", models: [catalog[5]] },
      ],
    });
  });

  it("offers an existing Codex thread only its own provider's models", () => {
    expect(buildModelMenu({ kind: "codex", models: catalog, thread: { model: "gpt-6.1-sol" } }))
      .toEqual({ primary: [catalog[0], catalog[1]], other: [catalog[2], catalog[3]], providerGroups: [] });
    expect(buildModelMenu({ kind: "codex", models: catalog, thread: { model: "@bonsai/ternary" } }))
      .toEqual({ primary: [catalog[4], catalog[6]], other: [], providerGroups: [] });
  });

  it("keeps every model of providers that fix nothing per thread", () => {
    const models = [{ id: "opus" }, { id: "old-opus", other: true }];
    expect(buildModelMenu({ kind: "claude", models, thread: { model: "opus" } }))
      .toEqual({ primary: [models[0]], other: [models[1]], providerGroups: [] });
  });

  it("keeps another backend's model whose id looks qualified in its own list", () => {
    const models = [{ id: "@cf/meta/llama-3.1" }, { id: "kimi-k3" }];
    expect(buildModelMenu({ kind: "acp:kimi", models }))
      .toEqual({ primary: models, other: [], providerGroups: [] });
    // A Codex catalog still files an unlabelled qualified id under its provider.
    expect(buildModelMenu({ kind: "codex", models: [{ id: "gpt-6-sol" }, { id: "@mathos/x" }] }).providerGroups)
      .toEqual([{ providerId: "mathos", label: "mathos", models: [{ id: "@mathos/x" }] }]);
  });
});

describe("findModelOption", () => {
  const options = [{ id: "opus" }, { id: "claude-sonnet-4-6[1m]" }, { id: "claude-opus-4-6" }];

  it("prefers the exact id", () => {
    expect(findModelOption([...options, { id: "claude-sonnet-4-6" }], "claude-sonnet-4-6")).toEqual({ id: "claude-sonnet-4-6" });
  });

  it("finds a Claude model's one row across the [1m] context suffix, both ways", () => {
    // A thread saved before Claude's X and X[1m] rows merged, or before the
    // Context window setting changed, still finds its model.
    expect(findModelOption(options, "claude-sonnet-4-6")).toEqual({ id: "claude-sonnet-4-6[1m]" });
    expect(findModelOption(options, "claude-opus-4-6[1M]")).toEqual({ id: "claude-opus-4-6" });
  });

  it("selects the Default context window's row for a bare id saved before the explicit 200k row", () => {
    const paired = [
      { id: "claude-opus-5-5[200k]" },
      { id: "claude-opus-5-5[1m]", defaultContextVariant: true },
    ];
    expect(findModelOption(paired, "claude-opus-5-5")).toEqual(paired[1]);
    expect(findModelOption(paired, "claude-opus-5-5[200k]")).toEqual(paired[0]);
    const standardDefault = [{ id: "opus[200k]", defaultContextVariant: true }, { id: "opus[1m]" }];
    expect(findModelOption(standardDefault, "opus")).toEqual(standardDefault[0]);
    expect(findModelOption(standardDefault, "opus[1m]")).toEqual(standardDefault[1]);
  });

  it("matches nothing for an unknown or missing id", () => {
    expect(findModelOption(options, "claude-haiku-4-5")).toBeUndefined();
    expect(findModelOption(options, undefined)).toBeUndefined();
  });
});
