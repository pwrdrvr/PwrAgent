import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ApiKeyProvider, ApiKeyRecord } from "@pwragent/shared/api-keys";
import {
  classifyOpenCodeVaultRecords,
  OPENCODE_MATHOS_DEFAULT_BASE_URL,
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
            expect(["covered", "no-base-url", "incompatible"]).toContain(skip.reason);
            if (skip.reason === "covered") {
              expect(skip.coveredBy).toBeTruthy();
            }
          }
        },
      ),
      { numRuns: 50 },
    );
  });
});
