import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  validateCodexProviderHeaders,
  validateCodexProviderQueryParams,
} from "@pwragent/shared/codex-provider-gateway";
import {
  headersFromDrafts,
  queryParamsFromDrafts,
  type GatewayHeaderDraft,
  type GatewayQueryParamDraft,
} from "../CodexProviderGatewayFields";

const RUNS = Number(process.env.MBT_RUNS ?? 50);

/**
 * The rule: Settings explains a bad gateway row itself, by header name. Rows
 * its own checks accept must pass the shared validator unchanged; otherwise
 * Save surfaces the validator's config-path message instead
 * (`models.codex.providers[0].headers[0].value must be ...`).
 */
const text = (max: number) => fc.oneof(
  fc.string({ maxLength: 12 }),
  fc.constantFrom(" ", "\t", "a\nb", "\0"),
  fc.integer({ min: max - 2, max: max + 2 }).map((length) => "v".repeat(length)),
);

const headerRow: fc.Arbitrary<GatewayHeaderDraft> = fc.record({
  key: fc.constant("k"),
  name: fc.constantFrom("", "X-Team", "x-team", "Authorization", "Host", "Proxy-Authorization", "X Bad"),
  source: fc.constantFrom("value" as const, "env" as const, "apiKey" as const),
  value: text(4096),
  env: fc.constantFrom("", "ACME_TOKEN", "1BAD", "not a name"),
  apiKeyId: fc.constantFrom(undefined, "ak_gateway01"),
  prefix: fc.oneof(fc.constantFrom("", "Bearer ", "Token "), text(64)),
});

const paramRow: fc.Arbitrary<GatewayQueryParamDraft> = fc.record({
  key: fc.constant("k"),
  name: fc.constantFrom("", "api-version", "team", "bad name"),
  value: text(2048),
});

function accepted<T>(build: () => T): T | undefined {
  try {
    return build();
  } catch {
    return undefined;
  }
}

describe("gateway draft rows", () => {
  it("accept only headers the shared validator accepts unchanged", () => {
    fc.assert(fc.property(fc.array(headerRow, { maxLength: 4 }), (rows) => {
      const headers = accepted(() => headersFromDrafts(rows));
      if (headers === undefined) return;
      expect(validateCodexProviderHeaders(headers, "test")).toEqual(headers);
    }), { numRuns: RUNS });
  });

  it("accept only query parameters the shared validator accepts unchanged", () => {
    fc.assert(fc.property(fc.array(paramRow, { maxLength: 4 }), (rows) => {
      const params = accepted(() => queryParamsFromDrafts(rows));
      if (params === undefined) return;
      expect(validateCodexProviderQueryParams(params, "test")).toEqual(params);
    }), { numRuns: RUNS });
  });

  // Shrunk counterexamples from the properties above.
  it("explains an over-long value or prefix by header name", () => {
    const row = (patch: Partial<GatewayHeaderDraft>): GatewayHeaderDraft =>
      ({ key: "k", name: "X-Team", source: "value", value: "", env: "", prefix: "", ...patch });
    expect(() => headersFromDrafts([row({ value: "v".repeat(4097) })])).toThrow(/X-Team/u);
    expect(() => headersFromDrafts([row({ source: "apiKey", prefix: "p".repeat(65) })])).toThrow(/X-Team/u);
    expect(() => queryParamsFromDrafts([{ key: "k", name: "team", value: "v".repeat(2049) }])).toThrow(/team/u);
  });
});
