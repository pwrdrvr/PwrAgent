import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { CodexModelProviderSettings, ModelProviderHarness } from "@pwragent/shared/codex-model-providers";
import type { CodexProviderGatewayRequest } from "@pwragent/shared/codex-provider-gateway";
import { buildOpenCodeProviderConfig, type OpenCodeRuntimeConfig } from "../acp/opencode-provider-config";

const RUNS = Number(process.env.MBT_RUNS ?? 50);

// Ids that collide once upper-cased with - and _ folded, so header variables
// must still come out distinct.
const ID = fc.constantFrom("acme", "acme-gw", "acme_gw", "beta");
const HARNESSES = fc.constantFrom<ModelProviderHarness[]>(["codex"], ["opencode"], ["codex", "opencode"]);
// Every value is distinctive, so finding one in the staged file means it leaked.
const VALUE = fc.stringMatching(/^[A-Za-z0-9]{6,20}$/u).map((value) => `secret-${value}`);
const HEADERS = fc.dictionary(fc.constantFrom("Authorization", "X-Team", "X-Org", "api-key"), VALUE, { maxKeys: 4 });
const QUERY = fc.uniqueArray(
  fc.tuple(fc.constantFrom("api-version", "team", "region"), fc.constantFrom("2025-04-01", "x y", "")),
  { maxLength: 3, selector: ([name]) => name },
);

type Case = {
  provider: CodexModelProviderSettings;
  key?: string;
  gateway?: CodexProviderGatewayRequest;
};

const CASE: fc.Arbitrary<Case> = fc.record({
  id: ID,
  harnesses: HARNESSES,
  key: fc.option(VALUE, { nil: undefined }),
  gateway: fc.option(fc.record({ headers: HEADERS, query: QUERY }), { nil: undefined }),
}).map(({ id, harnesses, key, gateway }) => ({
  provider: { id, name: id, baseUrl: `https://${id.replace(/_/gu, "-")}.example/v1`, models: ["m"], harnesses },
  ...(key ? { key } : {}),
  ...(gateway ? { gateway } : {}),
}));

/** What OpenCode sends: each `{env:NAME}` placeholder read from the launch environment. */
function sentHeaders(runtime: OpenCodeRuntimeConfig, id: string): Record<string, string> | undefined {
  const headers = runtime.config.provider[id]?.options.headers;
  if (!headers) return undefined;
  return Object.fromEntries(Object.entries(headers).map(([name, placeholder]) => {
    const match = /^\{env:([A-Za-z0-9_]+)\}$/u.exec(placeholder);
    expect(match, `${id} ${name} is not an env placeholder`).not.toBeNull();
    return [name, runtime.env[match![1]]];
  }));
}

describe("OpenCode gateway headers", () => {
  it("send each OpenCode provider's resolved headers and query parameters, with no value in the staged file", () => {
    fc.assert(fc.property(fc.uniqueArray(CASE, { minLength: 1, maxLength: 4, selector: (entry) => entry.provider.id }), (cases) => {
      const runtime = buildOpenCodeProviderConfig({
        providers: cases.map((entry) => entry.provider),
        providerKeys: Object.fromEntries(cases.flatMap((entry) => entry.key ? [[entry.provider.id, entry.key]] : [])),
        gateways: Object.fromEntries(cases.flatMap((entry) => entry.gateway ? [[entry.provider.id, entry.gateway]] : [])),
      });
      const staged = JSON.stringify(runtime?.config ?? {});
      for (const entry of cases) {
        for (const value of [entry.key, ...Object.values(entry.gateway?.headers ?? {})]) {
          if (value) expect(staged).not.toContain(value);
        }
        const runsOnOpenCode = entry.provider.harnesses!.includes("opencode");
        if (!runsOnOpenCode) {
          expect(runtime?.config.provider[entry.provider.id]).toBeUndefined();
          continue;
        }
        const headers = entry.gateway?.headers ?? {};
        expect(sentHeaders(runtime!, entry.provider.id)).toEqual(Object.keys(headers).length ? headers : undefined);
        const query = Object.fromEntries(entry.gateway?.query ?? []);
        expect(runtime!.config.provider[entry.provider.id].options.queryParams)
          .toEqual(Object.keys(query).length ? query : undefined);
        // The provider's own key still reaches OpenCode unchanged.
        const apiKey = runtime!.config.provider[entry.provider.id].options.apiKey;
        expect(apiKey ? runtime!.env[/^\{env:([A-Z0-9_]+)\}$/u.exec(apiKey)![1]] : undefined).toBe(entry.key);
      }
    }), { numRuns: RUNS });
  });
});
