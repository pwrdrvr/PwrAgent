import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  clampOtlpExportIntervalMs,
  normalizeOtlpEndpoint,
  OTLP_COLLECTOR_PRESETS,
  OTLP_EXPORT_INTERVAL_MAX_MS,
  OTLP_EXPORT_INTERVAL_MIN_MS,
} from "../otlp-export";

describe("OTLP export endpoint rules", () => {
  it("property: without the launch opt-in, only loopback collectors are accepted", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("http", "https"),
        fc.domain(),
        fc.integer({ min: 1, max: 65_535 }),
        (scheme, host, port) => {
          const result = normalizeOtlpEndpoint(`${scheme}://${host}:${port}`);
          if (host === "localhost") expect(result.ok).toBe(true);
          else expect(result).toEqual({ ok: false, reason: "loopback_required" });
        },
      ),
    );
  });

  it("property: credentials, queries and fragments never pass, even with the remote opt-in", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("http://127.0.0.1:4318", "https://collector.example.test"),
        fc.constantFrom("user:pass@", "token@"),
        fc.constantFrom("", "?key=x", "#frag"),
        (base, credentials, suffix) => {
          const url = base.replace("://", `://${credentials}`) + suffix;
          expect(normalizeOtlpEndpoint(url, { allowRemote: true }).ok).toBe(false);
        },
      ),
    );
  });

  it.each([
    ["http://127.0.0.1:4318/", "http://127.0.0.1:4318"],
    ["http://[::1]:4318/v1/traces", "http://[::1]:4318"],
    [" http://localhost:18889 ", "http://localhost:18889"],
  ])("normalizes %s to its base URL", (input, endpoint) => {
    expect(normalizeOtlpEndpoint(input)).toEqual({ ok: true, endpoint });
  });

  it("requires HTTPS for a remote collector that the launch environment allows", () => {
    expect(normalizeOtlpEndpoint("http://collector.example.test", { allowRemote: true }))
      .toEqual({ ok: false, reason: "remote_requires_https" });
    expect(normalizeOtlpEndpoint("https://collector.example.test", { allowRemote: true }).ok).toBe(true);
  });

  it("property: intervals clamp into range and fall back to the default", () => {
    fc.assert(
      fc.property(fc.double(), (value) => {
        const clamped = clampOtlpExportIntervalMs(value);
        expect(clamped).toBeGreaterThanOrEqual(OTLP_EXPORT_INTERVAL_MIN_MS);
        expect(clamped).toBeLessThanOrEqual(OTLP_EXPORT_INTERVAL_MAX_MS);
      }),
    );
    expect(clampOtlpExportIntervalMs(undefined)).toBe(15_000);
  });

  it("offers only loopback presets whose commands bind the collector to loopback", () => {
    for (const preset of OTLP_COLLECTOR_PRESETS) {
      expect(normalizeOtlpEndpoint(preset.endpoint)).toEqual({ ok: true, endpoint: preset.endpoint });
      for (const publish of preset.command.matchAll(/-p (\S+)/g)) {
        expect(publish[1]).toMatch(/^127\.0\.0\.1:/);
      }
    }
  });
});
