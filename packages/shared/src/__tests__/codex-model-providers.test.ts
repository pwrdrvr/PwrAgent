import { describe, expect, it } from "vitest";
import {
  attributeCodexProviderUsageLine,
  buildCodexModelProviderConfigOverrides,
  buildCodexModelProviderShellEnvOverrides,
  codexModelProviderApiKeyEnv,
  codexProviderIdOfModel,
  formatCodexProviderModelId,
  formatModelOptionLabel,
  isLoopbackCodexBaseUrl,
  isValidCodexModelProviderId,
  LOCAL_CODEX_PROVIDER_STREAM_IDLE_TIMEOUT_MS,
  modelOptionsForThreadProvider,
  parseCodexProviderModelId,
  resolveModelOptionReference,
  suggestCodexModelProviderId,
  validateCodexBaseUrl,
  validateCodexModelProviders,
  type CodexModelProviderSettings,
} from "../codex-model-providers";
import type { ThreadUsageLineRecord } from "../token-usage-pricing";

const refuseless: CodexModelProviderSettings = {
  id: "refuseless",
  name: "Refuseless",
  baseUrl: "https://api.refuseless.example/v1",
  models: ["glm-5.3-abliterated", "deepseek-v4.1-flash"],
  rates: [
    { model: "glm-5.3-abliterated", inputPerMillion: 2, outputPerMillion: 3, cachedInputPerMillion: 0.35 },
    { model: "deepseek-v4.1-flash", inputPerMillion: 0.22, outputPerMillion: 0.75 },
  ],
};

function usageLine(overrides: Partial<ThreadUsageLineRecord> = {}): ThreadUsageLineRecord {
  return {
    backend: "codex",
    cachedInputCostMicros: 1,
    cachedInputTokens: 200_000,
    createdAt: 1,
    currency: "USD",
    inputTokens: 1_200_000,
    model: "glm-5.3-abliterated",
    outputCostMicros: 1,
    outputTokens: 100_000,
    priceStatus: "priced",
    pricingCatalogId: "openai",
    pricingCatalogVersion: "9",
    provider: "openai",
    reasoningOutputTokens: 50_000,
    scope: "turn",
    source: "live",
    status: "completed",
    threadId: "thread-1",
    totalCostMicros: 3,
    totalTokens: 1_350_000,
    uncachedInputCostMicros: 1,
    uncachedInputTokens: 1_000_000,
    usageLineId: "line-1",
    ...overrides,
  } as ThreadUsageLineRecord;
}

describe("qualified model ids", () => {
  it("round trips a provider model and leaves Codex's own ids alone", () => {
    const id = formatCodexProviderModelId("refuseless", "glm-5.3-abliterated");
    expect(id).toBe("@refuseless/glm-5.3-abliterated");
    expect(parseCodexProviderModelId(id)).toEqual({ providerId: "refuseless", model: "glm-5.3-abliterated" });
    expect(parseCodexProviderModelId("gpt-5.5")).toEqual({ model: "gpt-5.5" });
    // A model id may itself contain a slash.
    expect(parseCodexProviderModelId("@local/qwen/qwen3-coder")).toEqual({ providerId: "local", model: "qwen/qwen3-coder" });
    expect(codexProviderIdOfModel(undefined)).toBeUndefined();
    expect(codexProviderIdOfModel("@bonsai/bonsai-2")).toBe("bonsai");
  });

  it("rejects reserved and malformed provider ids", () => {
    expect(isValidCodexModelProviderId("refuseless")).toBe(true);
    expect(isValidCodexModelProviderId("openai")).toBe(false);
    expect(isValidCodexModelProviderId("Refuseless")).toBe(false);
    expect(isValidCodexModelProviderId("1abc")).toBe(false);
    expect(isValidCodexModelProviderId("a".repeat(33))).toBe(false);
  });

  it("names each provider's key variable", () => {
    expect(codexModelProviderApiKeyEnv("my-glm")).toBe("PWRAGENT_CODEX_PROVIDER_MY_GLM_API_KEY");
  });
});

describe("validateCodexModelProviders", () => {
  it("normalizes a provider and its rates", () => {
    expect(validateCodexModelProviders([{
      id: " refuseless ",
      name: "",
      baseUrl: "https://api.refuseless.example/v1/",
      models: ["glm-5.3-abliterated", "glm-5.3-abliterated"],
      discoverModels: false,
      rates: [{ model: "glm-5.3-abliterated", inputPerMillion: 2 }],
    }])).toEqual([{
      id: "refuseless",
      name: "refuseless",
      baseUrl: "https://api.refuseless.example/v1",
      models: ["glm-5.3-abliterated"],
      discoverModels: false,
      rates: [{ model: "glm-5.3-abliterated", inputPerMillion: 2 }],
    }]);
  });

  it("refuses duplicate ids, reserved ids and unsafe URLs", () => {
    expect(() => validateCodexModelProviders([refuseless, refuseless])).toThrow(/used twice/);
    expect(() => validateCodexModelProviders([{ ...refuseless, id: "openai" }])).toThrow(/reserved/);
    expect(() => validateCodexBaseUrl("ftp://example.com")).toThrow();
    expect(() => validateCodexBaseUrl("https://user:secret@example.com/v1")).toThrow();
    expect(() => validateCodexBaseUrl("https://example.com/v1?key=1")).toThrow();
    expect(validateCodexBaseUrl("http://127.0.0.1:8080/v1")).toBe("http://127.0.0.1:8080/v1");
  });
});

describe("buildCodexModelProviderConfigOverrides", () => {
  it("defines a Responses provider and names a key only when one is stored", () => {
    expect(buildCodexModelProviderConfigOverrides([refuseless], new Set(["refuseless"]))).toEqual([
      "model_providers.refuseless.name=\"Refuseless\"",
      "model_providers.refuseless.base_url=\"https://api.refuseless.example/v1\"",
      "model_providers.refuseless.wire_api=\"responses\"",
      "model_providers.refuseless.requires_openai_auth=false",
      "model_providers.refuseless.env_key=\"PWRAGENT_CODEX_PROVIDER_REFUSELESS_API_KEY\"",
    ]);
    expect(buildCodexModelProviderShellEnvOverrides(["refuseless"])).toEqual([
      "shell_environment_policy.set.PWRAGENT_CODEX_PROVIDER_REFUSELESS_API_KEY=\"\"",
    ]);
    expect(buildCodexModelProviderConfigOverrides([refuseless], new Set()).some((entry) => entry.includes("env_key")))
      .toBe(false);
  });

  it("lets a loopback provider stay silent through a long prefill, and only a loopback one", () => {
    // Codex defaults to 300000 ms, which a long uncached llama.cpp prompt outlasts.
    expect(LOCAL_CODEX_PROVIDER_STREAM_IDLE_TIMEOUT_MS).toBe(900_000);
    const local = { id: "flint", name: "Flint", baseUrl: "http://127.0.0.1:8080/v1" };
    expect(buildCodexModelProviderConfigOverrides([local, refuseless], new Set())).toEqual([
      "model_providers.flint.name=\"Flint\"",
      "model_providers.flint.base_url=\"http://127.0.0.1:8080/v1\"",
      "model_providers.flint.wire_api=\"responses\"",
      "model_providers.flint.requires_openai_auth=false",
      "model_providers.flint.stream_idle_timeout_ms=900000",
      "model_providers.refuseless.name=\"Refuseless\"",
      "model_providers.refuseless.base_url=\"https://api.refuseless.example/v1\"",
      "model_providers.refuseless.wire_api=\"responses\"",
      "model_providers.refuseless.requires_openai_auth=false",
    ]);
  });
});

describe("attributeCodexProviderUsageLine", () => {
  it("moves usage off OpenAI and prices it at the provider's rates", () => {
    const line = attributeCodexProviderUsageLine(usageLine(), refuseless, "acct-1");
    expect(line).toMatchObject({
      provider: "refuseless",
      accountKey: "acct-1",
      model: "@refuseless/glm-5.3-abliterated",
      priceStatus: "priced",
      pricingCatalogId: "codex-model-provider",
      pricingRateId: "refuseless:glm-5.3-abliterated",
      // 1,000,000 × $2/M, 200,000 × $0.35/M, (100,000 + 50,000) × $3/M.
      uncachedInputCostMicros: 2_000_000,
      cachedInputCostMicros: 70_000,
      outputCostMicros: 450_000,
      totalCostMicros: 2_520_000,
    });
  });

  it("falls back to the input rate for cached input", () => {
    const line = attributeCodexProviderUsageLine(
      usageLine({ model: "@refuseless/deepseek-v4.1-flash" }),
      refuseless,
      undefined,
    );
    expect(line.cachedInputCostMicros).toBe(44_000);
    expect(line.accountKey).toBeUndefined();
  });

  it("records a model without a rate as unpriced, never at an OpenAI price", () => {
    const line = attributeCodexProviderUsageLine(usageLine({ model: "unknown-model" }), refuseless, "acct-1");
    expect(line).toMatchObject({
      provider: "refuseless",
      priceStatus: "unpriced",
      priceUnavailableReason: "missing-rate",
      totalCostMicros: 0,
    });
  });

  it.each(["bonsai-2", "bonsai2-27b", "/models/Bonsai.gguf"])("prices a declared local model %s at zero without rewriting its upstream ID", (model) => {
    const original = usageLine({ model });
    const line = attributeCodexProviderUsageLine(
      original,
      { id: "bonsai", name: "Bonsai", baseUrl: "http://127.0.0.1:8080/v1", local: true },
      undefined,
    );
    expect(line).toMatchObject({ priceStatus: "priced", totalCostMicros: 0, pricingRateId: "bonsai:local" });
    expect(line.model).toBe(`@bonsai/${model}`);
    expect(line.totalTokens).toBe(original.totalTokens);
    expect(original.model).toBe(model);
    expect(original.totalCostMicros).toBe(3);
  });

  it("keeps the catalog price for a second OpenAI API account with no rates", () => {
    const line = attributeCodexProviderUsageLine(
      usageLine({ model: "gpt-5.5", totalCostMicros: 99 }),
      { id: "work-openai", name: "Work OpenAI", baseUrl: "https://api.openai.com/v1" },
      "acct-2",
    );
    expect(line).toMatchObject({
      provider: "work-openai",
      accountKey: "acct-2",
      model: "@work-openai/gpt-5.5",
      pricingCatalogId: "openai",
      totalCostMicros: 99,
    });
  });
});

describe("model option references", () => {
  const options = [
    { id: "gpt-5.5", label: "GPT-5.5" },
    { id: "@refuseless/glm-5.3-abliterated", label: "glm-5.3-abliterated", providerId: "refuseless", providerLabel: "Refuseless" },
    { id: "@refuseless/glm-5.3-flash", label: "glm-5.3-flash", providerId: "refuseless", providerLabel: "Refuseless" },
    { id: "@other/glm-5.3-flash", label: "glm-5.3-flash", providerId: "other", providerLabel: "Other" },
  ];

  it("resolves an exact id, a provider and model name, or a unique model name", () => {
    expect(resolveModelOptionReference(options, "gpt-5.5").id).toBe("gpt-5.5");
    expect(resolveModelOptionReference(options, "Refuseless / GLM-5.3 abliterated").id)
      .toBe("@refuseless/glm-5.3-abliterated");
    expect(resolveModelOptionReference(options, "glm 5.3 abliterated").id)
      .toBe("@refuseless/glm-5.3-abliterated");
  });

  it("resolves reordered token-subset labels uniquely while rejecting ambiguous short names", () => {
    const astraCatalog = [
      { id: "gpt-6.2-astra", label: "GPT-6.2-Astra" },
      { id: "gpt-6-astra", label: "GPT-6-Astra" },
      { id: "gpt-6.1-sol", label: "GPT-6.1-Sol" },
      { id: "gpt-5.4", label: "GPT-5.4" },
      { id: "gpt-5.4-mini", label: "GPT-5.4-Mini" },
      { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
    ];
    expect(resolveModelOptionReference(astraCatalog, "Astra 6.2").id).toBe("gpt-6.2-astra");
    expect(resolveModelOptionReference(astraCatalog, "GPT-6.2-Astra").id).toBe("gpt-6.2-astra");
    expect(resolveModelOptionReference(astraCatalog, "GPT 6.2 Astra").id).toBe("gpt-6.2-astra");
    expect(resolveModelOptionReference(astraCatalog, "Astra 6").id).toBe("gpt-6-astra");
    expect(resolveModelOptionReference(astraCatalog, "Sol 6.1").id).toBe("gpt-6.1-sol");
    expect(resolveModelOptionReference(astraCatalog, "Opus 4.6").id).toBe("claude-opus-4-6");
    expect(resolveModelOptionReference(astraCatalog, "GPT-5.4").id).toBe("gpt-5.4");

    const ambiguous = resolveModelOptionReference(astraCatalog, "Astra");
    expect(ambiguous.id).toBeUndefined();
    expect(ambiguous.candidates.map((option) => option.id)).toEqual([
      "gpt-6.2-astra",
      "gpt-6-astra",
    ]);
    expect(resolveModelOptionReference(astraCatalog, "nonexistent 9.9").candidates).toEqual([]);

    // Symmetric dotted/dashed version matching even when no label repeats the version in the other punctuation.
    expect(resolveModelOptionReference([{ id: "claude-opus-4-6" }], "Opus 4.6").id).toBe("claude-opus-4-6");
    expect(resolveModelOptionReference([{ id: "claude-opus-4.6" }], "Opus 4-6").id).toBe("claude-opus-4.6");
    expect(resolveModelOptionReference([{ id: "claude-opus-14-6" }], "Opus 4.6").id).toBeUndefined();

    // Ambiguous Tier-2 normalized equality must return its candidates without falling through to Tier-3.
    const tier2Ambiguous = resolveModelOptionReference(
      [
        { id: "@p1/alpha", label: "Alpha" },
        { id: "@p2/alpha", label: "Alpha" },
        { id: "@p3/alpha-extra", label: "Alpha Extra" },
      ],
      "alpha",
    );
    expect(tier2Ambiguous.id).toBeUndefined();
    expect(tier2Ambiguous.candidates.map((option) => option.id)).toEqual(["@p1/alpha", "@p2/alpha"]);
  });

  it("refuses a name two providers serve and reports both", () => {
    const result = resolveModelOptionReference(options, "glm-5.3-flash");
    expect(result.id).toBeUndefined();
    expect(result.candidates.map((option) => option.id)).toEqual(["@refuseless/glm-5.3-flash", "@other/glm-5.3-flash"]);
    expect(resolveModelOptionReference(options, "Other glm-5.3-flash").id).toBe("@other/glm-5.3-flash");
  });

  it("labels provider models with their provider", () => {
    expect(formatModelOptionLabel(options[1])).toBe("Refuseless · glm-5.3-abliterated");
    expect(formatModelOptionLabel(options[0])).toBe("GPT-5.5");
  });

  it("offers an existing thread only its own provider's models", () => {
    expect(modelOptionsForThreadProvider(options, "gpt-5.5").map((option) => option.id)).toEqual(["gpt-5.5"]);
    expect(modelOptionsForThreadProvider(options, "@refuseless/glm-5.3-flash").map((option) => option.id))
      .toEqual(["@refuseless/glm-5.3-abliterated", "@refuseless/glm-5.3-flash"]);
  });
});

describe("suggestCodexModelProviderId", () => {
  it("keeps a valid free Codex key", () => {
    expect(suggestCodexModelProviderId("bonsai", new Set())).toBe("bonsai");
  });

  it("makes a Codex key valid", () => {
    expect(suggestCodexModelProviderId("My.Local Server!", new Set())).toBe("my-local-server");
    expect(suggestCodexModelProviderId("42-gpu", new Set())).toBe("gpu");
    expect(suggestCodexModelProviderId("---", new Set())).toBe("provider");
  });

  it("adds a suffix for a taken or reserved id", () => {
    expect(suggestCodexModelProviderId("bonsai", new Set(["bonsai", "bonsai-2"]))).toBe("bonsai-3");
    expect(suggestCodexModelProviderId("ollama", new Set())).toBe("ollama-2");
    const long = "a".repeat(40);
    const id = suggestCodexModelProviderId(long, new Set(["a".repeat(32)]));
    expect(id).toBe(`${"a".repeat(30)}-2`);
    expect(isValidCodexModelProviderId(id)).toBe(true);
  });
});

describe("isLoopbackCodexBaseUrl", () => {
  it.each([
    "http://127.0.0.1:18080/v1",
    "http://127.1.2.3/v1",
    "http://localhost:8080/v1",
    "http://gpu.localhost/v1",
    "http://[::1]:8080/v1",
    "http://[::ffff:127.0.0.1]/v1",
  ])("treats %s as this machine", (url) => {
    expect(isLoopbackCodexBaseUrl(url)).toBe(true);
  });

  it.each([
    "https://api.example.com/v1",
    "http://192.168.1.20:8080/v1",
    "http://localhost.example.com/v1",
    "http://128.0.0.1/v1",
    "not a url",
  ])("does not treat %s as this machine", (url) => {
    expect(isLoopbackCodexBaseUrl(url)).toBe(false);
  });
});
