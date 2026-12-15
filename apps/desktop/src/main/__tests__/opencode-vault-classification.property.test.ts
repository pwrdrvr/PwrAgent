import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ApiKeyProvider, ApiKeyRecord } from "@pwragent/shared/api-keys";
import type { ModelProviderHarness } from "@pwragent/shared/codex-model-providers";
import {
  buildOpenCodeCatalogSummary,
  buildOpenCodeProviderConfig,
  classifyOpenCodeVaultRecords,
  OPENCODE_MATHOS_DEFAULT_BASE_URL,
  readEligibleOpenCodeVaultEntries,
} from "../acp/opencode-provider-config";

describe("classifyOpenCodeVaultRecords", () => {
  it("property: partitions eligible unbound records into kept and skipped with one reason each", () => {
    const providerKinds: ApiKeyProvider[] = [
      "mathos",
      "openrouter",
      "custom",
      "anthropic",
      "google",
      "xai",
      "openai",
      "typesafe",
    ];
    const recordArb = fc.record({
      id: fc.stringMatching(/^ak_[a-z0-9]{6}$/),
      name: fc.constantFrom("MathOS Key", "Work OpenRouter", "LM Studio", "Anthropic Main", "Custom Lab", "OpenAI Key"),
      provider: fc.constantFrom(...providerKinds),
      allowed: fc.boolean(),
      baseUrl: fc.constantFrom(
        undefined,
        "",
        "https://api.custom-a.example/v1",
        "https://api.custom-b.example/v1",
        OPENCODE_MATHOS_DEFAULT_BASE_URL,
      ),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(recordArb, { selector: (r) => r.id, minLength: 0, maxLength: 10 }),
        fc.boolean(),
        (rawRecords, coverMathos) => {
          const records: ApiKeyRecord[] = rawRecords.map((raw) => ({
            id: raw.id,
            provider: raw.provider,
            name: raw.name,
            fingerprint: "sk-…1234",
            valueSha256Prefix: "01234567",
            allowedFeatures: raw.allowed ? ["codex_model_provider"] : ["audio_transcription"],
            ...(raw.provider === "custom" && raw.baseUrl ? { baseUrl: raw.baseUrl } : {}),
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          }));
          const coveredProviders = coverMathos
            ? [{ id: "mathos", name: "MathOS", baseUrl: OPENCODE_MATHOS_DEFAULT_BASE_URL }]
            : [];
          const result = classifyOpenCodeVaultRecords({ records, coveredProviders });

          const eligibleInput = records.filter((r) => r.allowedFeatures.includes("codex_model_provider"));
          // Exact partition: kept + skipped equals eligible unbound records.
          expect(result.kept.length + result.skipped.length).toBe(eligibleInput.length);

          // Every kept entry has a unique providerId and unique normalized endpoint.
          const keptEndpoints = new Set(result.kept.map((item) => item.target.baseUrl.toLowerCase()));
          expect(keptEndpoints.size).toBe(result.kept.length);
          const keptIds = new Set(result.kept.map((item) => item.providerId));
          expect(keptIds.size).toBe(result.kept.length);

          // Every skipped entry has exactly one valid reason; covered entries name what covered them.
          for (const skip of result.skipped) {
            expect(["covered", "no-base-url", "incompatible", "origin-mismatch"]).toContain(skip.reason);
            if (skip.reason === "covered") {
              expect(skip.coveredBy).toBeTruthy();
            }
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("property: the launched config and the Settings summary name the same vault entries", async () => {
    const recordArb = fc.record({
      id: fc.stringMatching(/^ak_[a-z0-9]{6}$/),
      name: fc.constantFrom("MathOS", "MathOS", "OpenRouter", "Lab", "Lab", ""),
      provider: fc.constantFrom<ApiKeyProvider>("mathos", "openrouter", "custom", "anthropic"),
      baseUrl: fc.constantFrom(
        undefined,
        "https://api.custom-a.example/v1",
        "https://api.custom-b.example/v1",
        OPENCODE_MATHOS_DEFAULT_BASE_URL,
      ),
      // A vault record whose secret is missing is never launched.
      hasSecret: fc.boolean(),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(recordArb, { selector: (r) => r.id, minLength: 0, maxLength: 8 }),
        // A configured provider at its own endpoint, bound to one of the keys.
        fc.option(fc.nat(), { nil: undefined }),
        // A saved provider whose base URL no longer parses still holds its id.
        fc.boolean(),
        async (rawRecords, boundIndex, staleMathosProvider) => {
          const records: ApiKeyRecord[] = rawRecords.map((raw) => ({
            id: raw.id,
            provider: raw.provider,
            name: raw.name,
            fingerprint: "sk-…1234",
            valueSha256Prefix: "01234567",
            allowedFeatures: ["codex_model_provider"],
            ...(raw.provider === "custom" && raw.baseUrl ? { baseUrl: raw.baseUrl } : {}),
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          }));
          const bound = boundIndex === undefined || records.length === 0
            ? undefined
            : records[boundIndex % records.length];
          const providers = [
            ...(bound ? [{ id: "proxy", name: "Proxy", baseUrl: "https://proxy.example/v1", apiKeyId: bound.id }] : []),
            ...(staleMathosProvider ? [{ id: "mathos", name: "Old MathOS", baseUrl: "not a url" }] : []),
          ];
          const withSecret = new Set(rawRecords.filter((raw) => raw.hasSecret).map((raw) => raw.id));

          const vaultEntries = await readEligibleOpenCodeVaultEntries({
            records,
            getSecret: async (secretName) =>
              [...withSecret].some((id) => secretName.endsWith(id)) ? "sk-test" : undefined,
            coveredProviders: providers,
            coveredBaseUrls: providers.map((provider) => provider.baseUrl),
          });
          const runtime = buildOpenCodeProviderConfig({ providers, providerKeys: {}, vaultEntries });
          const launched = Object.entries(runtime?.config.provider ?? {})
            .filter(([id]) => !providers.some((provider) => provider.id === id))
            .map(([id, entry]) => [id, entry.name]);

          const summary = buildOpenCodeCatalogSummary({
            providers,
            codexCatalogStates: [],
            vaultRecords: records,
            readStandaloneState: () => ({ status: "pending" }),
          });
          const shown = summary.openCodeModelProviders
            .filter((entry) => entry.source === "vault" && entry.apiKeyId && withSecret.has(entry.apiKeyId))
            .map((entry) => [entry.id, entry.name]);

          // A key bound to a configured provider is that provider's key, never
          // a second standalone entry, and each entry keeps one id on both sides.
          expect(launched).toEqual(shown);
          if (bound) {
            expect(summary.openCodeModelProviders.some((entry) => entry.apiKeyId === bound.id && entry.source === "vault"))
              .toBe(false);
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("example: a stale provider id does not shift a vault entry's launched id", async () => {
    // fast-check counterexample: the launched config allocated `mathos` while
    // Settings showed `mathos-2`, so the picker's models and the Settings row
    // named different providers.
    const record = (id: string): ApiKeyRecord => ({
      id,
      provider: "mathos",
      name: "MathOS",
      fingerprint: "sk-…1234",
      valueSha256Prefix: "01234567",
      allowedFeatures: ["codex_model_provider"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const records = [record("ak_bound1"), record("ak_free01")];
    const providers = [
      { id: "proxy", name: "Proxy", baseUrl: "https://proxy.example/v1", apiKeyId: "ak_bound1" },
      { id: "mathos", name: "Old MathOS", baseUrl: "not a url" },
    ];
    const vaultEntries = await readEligibleOpenCodeVaultEntries({
      records,
      getSecret: async () => "sk-test",
      coveredProviders: providers,
      coveredBaseUrls: providers.map((provider) => provider.baseUrl),
    });
    const runtime = buildOpenCodeProviderConfig({ providers, providerKeys: {}, vaultEntries });
    const summary = buildOpenCodeCatalogSummary({
      providers,
      codexCatalogStates: [],
      vaultRecords: records,
      readStandaloneState: () => ({ status: "pending" }),
    });

    expect(summary.openCodeModelProviders.map((entry) => [entry.id, entry.apiKeyId]))
      .toEqual([["proxy", "ak_bound1"], ["mathos-2", "ak_free01"]]);
    expect(Object.keys(runtime?.config.provider ?? {})).toEqual(["proxy", "mathos-2"]);
  });

  it("example: a key pinned to another origin says so rather than claiming it is incompatible", () => {
    const pinned: ApiKeyRecord = {
      id: "ak_pinned01",
      provider: "mathos",
      name: "Proxy MathOS",
      fingerprint: "sk-…1234",
      valueSha256Prefix: "01234567",
      allowedFeatures: ["codex_model_provider"],
      baseUrl: "https://mathos-proxy.example/v1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(classifyOpenCodeVaultRecords({ records: [pinned] }).skipped)
      .toEqual([{ apiKeyName: "Proxy MathOS", reason: "origin-mismatch" }]);
  });

  it("scaling: scoped vault refresh reads only the requested provider's secret instead of all M vault keys", async () => {
    const records: ApiKeyRecord[] = Array.from({ length: 40 }, (_, index) => ({
      id: `ak_custom_${index}`,
      provider: "custom",
      name: `Endpoint ${index}`,
      baseUrl: `https://api-${index}.example.com/v1`,
      fingerprint: `sk-…${String(index).padStart(4, "0")}`,
      valueSha256Prefix: `${String(index).padStart(8, "0")}`,
      allowedFeatures: ["codex_model_provider"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }));
    const full = classifyOpenCodeVaultRecords({ records });
    expect(full.kept).toHaveLength(40);
    const target = full.kept[27]!;

    let secretReads = 0;
    const entries = await readEligibleOpenCodeVaultEntries({
      records,
      getSecret: async () => {
        secretReads += 1;
        return "sk-secret";
      },
      onlyProviderIds: [target.providerId],
    });

    expect(secretReads).toBe(1);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.providerId).toBe(target.providerId);
    expect(entries[0]?.record.id).toBe(target.record.id);
  });

  it("example: a key bound to a Codex-only provider never leaks as a standalone OpenCode entry, while an unbound key at the same URL stays available", async () => {
    const makeRecord = (id: string, name: string): ApiKeyRecord => ({
      id,
      provider: "mathos",
      name,
      fingerprint: "sk-…1234",
      valueSha256Prefix: "01234567",
      allowedFeatures: ["codex_model_provider"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const boundKey = makeRecord("ak_bound1", "Codex MathOS Key");
    const unboundKey = makeRecord("ak_free01", "OpenCode MathOS Key");
    const codexOnlyProvider = {
      id: "mathos",
      name: "MathOS",
      baseUrl: OPENCODE_MATHOS_DEFAULT_BASE_URL,
      apiKeyId: boundKey.id,
      harnesses: ["codex"] as ModelProviderHarness[],
    };
    const records = [boundKey, unboundKey];
    const vaultEntries = await readEligibleOpenCodeVaultEntries({
      records,
      getSecret: async () => "sk-secret",
      coveredProviders: [codexOnlyProvider],
      coveredBaseUrls: [],
    });
    const runtime = buildOpenCodeProviderConfig({
      providers: [codexOnlyProvider],
      providerKeys: { mathos: "sk-bound" },
      vaultEntries,
    });
    const summary = buildOpenCodeCatalogSummary({
      providers: [codexOnlyProvider],
      codexCatalogStates: [],
      vaultRecords: records,
      readStandaloneState: () => ({ status: "pending" }),
    });

    // Codex-only provider is excluded from OpenCode, its bound key does not leak,
    // and the separate unbound key gets a non-colliding id (`mathos-2`) on both sides.
    expect(summary.excludedProviderIds).toEqual(["mathos"]);
    expect(summary.openCodeModelProviders.map((entry) => [entry.id, entry.source, entry.apiKeyId]))
      .toEqual([["mathos-2", "vault", unboundKey.id]]);
    expect(Object.keys(runtime?.config.provider ?? {})).toEqual(["mathos-2"]);
    expect(Object.values(runtime?.env ?? {})).not.toContain("sk-bound");
  });
});
