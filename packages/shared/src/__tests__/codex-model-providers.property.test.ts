import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildCodexModelProviderConfigOverrides,
  evaluateCodexModelProviderTestVerdict,
  filterProvidersForHarness,
  providerRunsOnHarness,
  resolveModelProviderHarnesses,
  suggestedHarnessesFromTestVerdict,
  validateCodexModelProviders,
  type CodexModelProviderSettings,
  type ModelProviderHarness,
} from "../codex-model-providers";

describe("Bonsai alias compatibility properties", () => {
  it("recognizes the exact launcher alias on a single-model loopback provider without rewriting IDs or declaring pricing", () => {
    fc.assert(fc.property(
      fc.stringMatching(/^gpu[a-z0-9_-]{0,12}$/),
      fc.constantFrom("localhost", "127.0.0.1", "[::1]"),
      fc.integer({ min: 1024, max: 65535 }),
      fc.boolean(),
      (id, host, port, local) => {
        const raw = { id, baseUrl: `http://${host}:${port}/v1`, models: ["bonsai2-27b"], local };
        const [provider] = validateCodexModelProviders([raw]);
        expect(provider.compatibility).toBe("bonsai");
        expect(provider.models).toEqual(raw.models);
        expect(provider.local === true).toBe(local);
        expect(raw).not.toHaveProperty("compatibility");
      },
    ));
  });

  it("does not infer compatibility for arbitrary aliases, remote endpoints, or multiple models", () => {
    fc.assert(fc.property(fc.stringMatching(/^[a-z0-9_-]{1,16}$/), (suffix) => {
      for (const fields of [
        { baseUrl: "http://localhost:8080/v1", models: [`bonsai2-27b-${suffix}`] },
        { baseUrl: "https://models.example/v1", models: ["bonsai2-27b"] },
        { baseUrl: "http://localhost:8080/v1", models: ["bonsai2-27b", `other-${suffix}`] },
      ]) {
        expect(validateCodexModelProviders([{ id: "gpu", ...fields }])[0]).not.toHaveProperty("compatibility");
      }
    }));
  });
});

describe("per-provider harnesses properties", () => {
  const harnessSubsetArb = fc.constantFrom<ModelProviderHarness[] | undefined>(
    undefined,
    ["codex"],
    ["opencode"],
    ["codex", "opencode"],
    ["opencode", "codex"],
    ["codex", "codex"],
    ["opencode", "opencode"],
  );

  it("canonicalizes valid harnesses, defaults omitted to both, and filters Codex overrides accurately", () => {
    fc.assert(fc.property(
      fc.uniqueArray(
        fc.record({
          id: fc.stringMatching(/^prov[a-z0-9_-]{1,12}$/),
          name: fc.constantFrom("Alpha", "Beta", "Gamma", "Delta"),
          baseUrl: fc.constantFrom("https://a.example/v1", "https://b.example/v1", "http://127.0.0.1:8080/v1"),
          harnesses: harnessSubsetArb,
          hasKey: fc.boolean(),
        }),
        { selector: (entry) => entry.id, minLength: 0, maxLength: 8 },
      ),
      (entries) => {
        const validated = validateCodexModelProviders(entries.map(({ hasKey: _hasKey, ...rest }) => rest));
        const keys = new Set(entries.filter((entry) => entry.hasKey).map((entry) => entry.id));

        for (let i = 0; i < entries.length; i += 1) {
          const raw = entries[i]!;
          const provider = validated[i]!;
          const resolved = resolveModelProviderHarnesses(provider);
          if (raw.harnesses === undefined) {
            expect(provider.harnesses).toBeUndefined();
            expect(resolved).toEqual(["codex", "opencode"]);
          } else {
            const expected: ModelProviderHarness[] = [
              ...(raw.harnesses.includes("codex") ? ["codex" as const] : []),
              ...(raw.harnesses.includes("opencode") ? ["opencode" as const] : []),
            ];
            expect(provider.harnesses).toEqual(expected);
            expect(resolved).toEqual(expected);
          }
          expect(providerRunsOnHarness(provider, "codex")).toBe(resolved.includes("codex"));
          expect(providerRunsOnHarness(provider, "opencode")).toBe(resolved.includes("opencode"));
        }

        const codexOnly = filterProvidersForHarness(validated, "codex");
        const openCodeOnly = filterProvidersForHarness(validated, "opencode");
        expect(codexOnly.map((entry) => entry.id)).toEqual(
          validated.filter((entry) => providerRunsOnHarness(entry, "codex")).map((entry) => entry.id),
        );
        expect(openCodeOnly.map((entry) => entry.id)).toEqual(
          validated.filter((entry) => providerRunsOnHarness(entry, "opencode")).map((entry) => entry.id),
        );
        const overrides = buildCodexModelProviderConfigOverrides(validated, keys);
        for (const provider of validated) {
          const hasOverride = overrides.some((line) => line.startsWith(`model_providers.${provider.id}.`));
          expect(hasOverride).toBe(codexOnly.some((entry) => entry.id === provider.id));
        }
      },
    ));
  });

  it("falls back to both harnesses when resolveModelProviderHarnesses sees only unrecognized entries", () => {
    expect(resolveModelProviderHarnesses({ harnesses: undefined })).toEqual(["codex", "opencode"]);
    expect(resolveModelProviderHarnesses({ harnesses: [] })).toEqual(["codex", "opencode"]);
    expect(resolveModelProviderHarnesses({ harnesses: ["future-harness" as unknown as ModelProviderHarness] })).toEqual([
      "codex",
      "opencode",
    ]);
    expect(resolveModelProviderHarnesses({ harnesses: ["future-harness" as unknown as ModelProviderHarness, "opencode"] })).toEqual([
      "opencode",
    ]);
  });

  it("rejects empty or unrecognized harnesses in validateCodexModelProviders", () => {
    const base: CodexModelProviderSettings = { id: "refuseless", name: "Refuseless", baseUrl: "https://api.example/v1" };
    for (const invalid of [[], ["claude"], ["codex", "unknown"], "opencode", 42]) {
      expect(() => validateCodexModelProviders([{ ...base, harnesses: invalid }])).toThrow(/harnesses/u);
    }
  });

  it("maps connection test verdicts to suggested harnesses deterministically", () => {
    fc.assert(fc.property(
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      (responsesOk, chatOk, skipped) => {
        const result = skipped
          ? { responses: { ok: false, skipped: true }, chatCompletions: { ok: false, skipped: true } }
          : {
              responses: { ok: responsesOk, ...(responsesOk ? { model: "m" } : { error: "HTTP 404" }) },
              chatCompletions: { ok: chatOk, ...(chatOk ? { model: "m" } : { error: "HTTP 404" }) },
            };
        const verdict = evaluateCodexModelProviderTestVerdict(result, "Refuseless");
        const suggested = suggestedHarnessesFromTestVerdict(verdict);
        if (skipped || (!responsesOk && !chatOk)) {
          expect(suggested).toBeUndefined();
        } else if (responsesOk && chatOk) {
          expect(suggested).toEqual(["codex", "opencode"]);
        } else if (responsesOk) {
          expect(suggested).toEqual(["codex"]);
        } else {
          expect(suggested).toEqual(["opencode"]);
        }
      },
    ));
  });
});
