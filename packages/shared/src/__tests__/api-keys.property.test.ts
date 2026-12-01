import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  API_KEY_EXPIRING_SOON_DAYS,
  API_KEY_FEATURES,
  API_KEY_MAX_COUNT,
  API_KEY_PROVIDERS,
  classifyApiKeyExpiry,
  compatibleFeaturesForProvider,
  compatibleProvidersForFeature,
  computeExpiryPresetDate,
  deriveApiKeyFingerprint,
  detectApiKeyProvider,
  detectJwtExpiresAt,
  didEndpointOriginChange,
  evaluateApiKeyEligibility,
  extractUrlOrigin,
  filterAllowedFeaturesForProvider,
  isFeatureCompatibleWithProvider,
  normalizeApiKeyRecords,
  parseApiKeyExpiresAt,
  suggestApiKeyName,
  validateApiKeyBaseUrl,
  validateApiKeyName,
  type ApiKeyProvider,
} from "../api-keys";

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function encodeBase64Url(text: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    bytes.push(text.charCodeAt(i) & 0xff);
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    const triple = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    out += B64_CHARS[(triple >> 18) & 63];
    out += B64_CHARS[(triple >> 12) & 63];
    if (b1 !== undefined) out += B64_CHARS[(triple >> 6) & 63];
    if (b2 !== undefined) out += B64_CHARS[triple & 63];
  }
  return out;
}

describe("api-keys properties", () => {
  it("display fingerprint never exposes the raw key and always masks at least 4 characters", () => {
    fc.assert(fc.property(
      fc.stringMatching(/^[A-Za-z0-9_.-]{1,120}$/),
      (rawKey) => {
        const fp = deriveApiKeyFingerprint(rawKey);
        expect(fp).not.toBe(rawKey);
        expect(fp.length).toBeLessThanOrEqual(24);
        if (rawKey.length <= 8) {
          expect(fp).toBe("••••");
        } else {
          expect(fp).toContain("…");
          expect(fp.endsWith(rawKey.slice(-4))).toBe(true);
          const visiblePrefixLen = fp.indexOf("…");
          const hiddenChars = rawKey.length - visiblePrefixLen - 4;
          expect(hiddenChars).toBeGreaterThanOrEqual(4);
        }
      },
    ));
  });

  it("prefix auto-detection distinguishes OpenRouter, Anthropic, OpenAI, MathOS, xAI, and Google", () => {
    const prefixTable: Array<[string, ApiKeyProvider]> = [
      ["sk-or-v1-", "openrouter"],
      ["sk-or-", "openrouter"],
      ["sk-ant-", "anthropic"],
      ["sk-proj-", "openai"],
      ["sk-svcacct-", "openai"],
      ["nuc_ak_", "mathos"],
      ["xai-", "xai"],
      ["AIza", "google"],
    ];
    fc.assert(fc.property(
      fc.constantFrom(...prefixTable),
      fc.stringMatching(/^[A-Za-z0-9_-]{8,40}$/),
      ([prefix, expectedProvider], tail) => {
        const key = `${prefix}${tail}`;
        expect(detectApiKeyProvider(key)).toBe(expectedProvider);
        expect(deriveApiKeyFingerprint(key)).toBe(`${prefix}…${key.slice(-4)}`);
      },
    ));

    // Generic sk- keys that do not match sk-or- or sk-ant- resolve to OpenAI.
    fc.assert(fc.property(
      fc.stringMatching(/^[A-Za-z0-9]{12,40}$/),
      (tail) => {
        fc.pre(!tail.startsWith("or") && !tail.startsWith("ant"));
        expect(detectApiKeyProvider(`sk-${tail}`)).toBe("openai");
      },
    ));
  });

  it("provider-feature compatibility registry is symmetric and filtering enforces compatibility without duplicates", () => {
    for (const provider of API_KEY_PROVIDERS) {
      const features = compatibleFeaturesForProvider(provider);
      expect(features.length).toBeGreaterThan(0);
      for (const feature of API_KEY_FEATURES) {
        expect(features.includes(feature)).toBe(
          compatibleProvidersForFeature(feature).includes(provider),
        );
        expect(isFeatureCompatibleWithProvider(provider, feature)).toBe(
          features.includes(feature),
        );
      }
    }

    fc.assert(fc.property(
      fc.constantFrom(...API_KEY_PROVIDERS),
      fc.array(fc.oneof(fc.constantFrom(...API_KEY_FEATURES), fc.string({ maxLength: 24 }))),
      (provider, rawFeatures) => {
        const filtered = filterAllowedFeaturesForProvider(provider, rawFeatures);
        expect(new Set(filtered).size).toBe(filtered.length);
        for (const feature of filtered) {
          expect(isFeatureCompatibleWithProvider(provider, feature)).toBe(true);
        }
      },
    ));
  });

  it("JWT exp detection round-trips valid JWTs locally and never throws on arbitrary input", () => {
    fc.assert(fc.property(
      fc.integer({ min: 946_684_800, max: 4_102_444_800 }),
      fc.stringMatching(/^[A-Za-z0-9_-]{1,24}$/),
      fc.stringMatching(/^[A-Za-z0-9_-]{0,40}$/),
      (exp, sub, sig) => {
        const header = encodeBase64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
        const payload = encodeBase64Url(JSON.stringify({ sub, exp }));
        const token = `${header}.${payload}.${sig}`;
        expect(detectJwtExpiresAt(token)).toBe(new Date(exp * 1000).toISOString());
      },
    ));

    fc.assert(fc.property(fc.string({ maxLength: 200 }), (arbitrary) => {
      const detected = detectJwtExpiresAt(arbitrary);
      if (detected !== undefined) {
        expect(parseApiKeyExpiresAt(detected)).toBeTypeOf("number");
      }
    }));
  });

  it("expiry classification obeys exact boundary thresholds and rejects impossible dates", () => {
    const MS_PER_DAY = 86_400_000;
    const nowMs = Date.UTC(2026, 5, 15, 12, 0, 0);
    fc.assert(fc.property(
      fc.integer({ min: -365, max: 400 }),
      (deltaDays) => {
        const targetMs = nowMs + deltaDays * MS_PER_DAY;
        const iso = new Date(targetMs).toISOString();
        const result = classifyApiKeyExpiry(iso, nowMs);
        if (deltaDays <= 0) {
          expect(result.state).toBe("expired");
        } else if (deltaDays <= API_KEY_EXPIRING_SOON_DAYS) {
          expect(result.state).toBe("expiring_soon");
        } else {
          expect(result.state).toBe("ok");
        }
      },
    ));

    expect(parseApiKeyExpiresAt("2026-02-31")).toBeUndefined();
    expect(parseApiKeyExpiresAt("2026-13-01")).toBeUndefined();
    expect(parseApiKeyExpiresAt("not-a-date")).toBeUndefined();
    expect(computeExpiryPresetDate("never", nowMs)).toBeUndefined();
    expect(computeExpiryPresetDate("30d", nowMs)).toBe("2026-07-15");
    expect(computeExpiryPresetDate("90d", nowMs)).toBe("2026-09-13");
    expect(computeExpiryPresetDate("1y", nowMs)).toBe("2027-06-15");
  });

  it("origin extraction ignores path, host case, and default port while detecting scheme/host/port changes", () => {
    fc.assert(fc.property(
      fc.constantFrom("http", "https"),
      fc.stringMatching(/^[a-z]{3,10}\.example\.com$/),
      fc.stringMatching(/^\/[a-z0-9/_-]{0,20}$/),
      fc.stringMatching(/^\/[a-z0-9/_-]{0,20}$/),
      (scheme, host, pathA, pathB) => {
        const defaultPort = scheme === "http" ? ":80" : ":443";
        const urlA = `${scheme}://${host}${pathA}`;
        const urlB = `${scheme}://${host.toUpperCase()}${defaultPort}${pathB}`;
        expect(didEndpointOriginChange(urlA, urlB)).toBe(false);
        expect(extractUrlOrigin(urlA)).toBe(extractUrlOrigin(urlB));

        const otherScheme = scheme === "http" ? "https" : "http";
        expect(didEndpointOriginChange(urlA, `${otherScheme}://${host}${pathA}`)).toBe(true);
        expect(didEndpointOriginChange(urlA, `${scheme}://other.${host}${pathA}`)).toBe(true);
        expect(didEndpointOriginChange(urlA, `${scheme}://${host}:8443${pathA}`)).toBe(true);
      },
    ));

    expect(validateApiKeyBaseUrl("https://user:pass@example.com/v1").ok).toBe(false);
    expect(validateApiKeyBaseUrl("https://example.com/v1?x=1").ok).toBe(false);
    expect(validateApiKeyBaseUrl("ftp://example.com").ok).toBe(false);
    expect(validateApiKeyBaseUrl("https://api.example.com/v1/")).toEqual({
      ok: true,
      value: "https://api.example.com/v1",
    });
  });

  it("evaluateApiKeyEligibility rejects keys disabled for a feature or pinned to a different origin", () => {
    const key = {
      provider: "custom" as const,
      allowedFeatures: ["codex_model_provider" as const],
      baseUrl: "https://api.alpha.example/v1",
    };
    expect(evaluateApiKeyEligibility(key, "codex_model_provider", "https://api.alpha.example/v2")).toEqual({
      compatible: true,
      enabled: true,
      originMismatch: false,
      eligible: true,
    });
    expect(evaluateApiKeyEligibility(key, "codex_model_provider", "https://api.beta.example/v1")).toEqual({
      compatible: true,
      enabled: true,
      originMismatch: true,
      eligible: false,
    });
    expect(evaluateApiKeyEligibility(key, "decision_local")).toEqual({
      compatible: true,
      enabled: false,
      originMismatch: false,
      eligible: false,
    });
    expect(evaluateApiKeyEligibility(key, "audio_transcription")).toEqual({
      compatible: false,
      enabled: false,
      originMismatch: false,
      eligible: false,
    });
  });

  it("suggestApiKeyName always produces a valid unique name for the provider", () => {
    fc.assert(fc.property(
      fc.constantFrom(...API_KEY_PROVIDERS),
      fc.array(
        fc.record({
          id: fc.stringMatching(/^ak_[a-z0-9]{10}$/),
          provider: fc.constantFrom(...API_KEY_PROVIDERS),
          name: fc.constantFrom("OpenAI", "OpenAI 2", "OpenAI 3", "TypeSafe", "Custom", "custom 2", "Work"),
        }),
        { maxLength: 15 },
      ),
      (provider, existing) => {
        const suggested = suggestApiKeyName(provider, existing);
        expect(validateApiKeyName(suggested, provider, existing)).toBeUndefined();
      },
    ));
  });

  it("normalizeApiKeyRecords enforces the max count, unique ids, unique names per provider, and feature compatibility", () => {
    fc.assert(fc.property(
      fc.array(
        fc.record({
          id: fc.integer({ min: 1, max: 90 }).map((n) => `ak_${String(n).padStart(10, "0")}`),
          provider: fc.constantFrom(...API_KEY_PROVIDERS),
          name: fc.integer({ min: 1, max: 80 }).map((n) => `Key ${n}`),
          fingerprint: fc.constant("sk-proj-…abcd"),
          valueSha256Prefix: fc.constant("01234567"),
          allowedFeatures: fc.array(fc.constantFrom(...API_KEY_FEATURES)),
          createdAt: fc.constant("2026-01-01T00:00:00.000Z"),
          updatedAt: fc.constant("2026-01-01T00:00:00.000Z"),
        }),
        { minLength: API_KEY_MAX_COUNT + 5, maxLength: API_KEY_MAX_COUNT + 20, size: "max" },
      ),
      (rawRows) => {
        const normalized = normalizeApiKeyRecords(rawRows);
        expect(normalized.length).toBeLessThanOrEqual(API_KEY_MAX_COUNT);
        const ids = new Set(normalized.map((entry) => entry.id));
        expect(ids.size).toBe(normalized.length);
        const providerNames = new Set(
          normalized.map((entry) => `${entry.provider}:${entry.name.toLowerCase()}`),
        );
        expect(providerNames.size).toBe(normalized.length);
        for (const entry of normalized) {
          for (const feature of entry.allowedFeatures) {
            expect(isFeatureCompatibleWithProvider(entry.provider, feature)).toBe(true);
          }
        }
      },
    ));
  });
});
