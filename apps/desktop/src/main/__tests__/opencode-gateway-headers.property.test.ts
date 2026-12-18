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
// Every value opens with a distinctive core, so finding the core in the
// staged file means the value leaked. The tails are text OpenCode's loader
// treats specially: JSON syntax, and its own `{env:}` and `{file:}` forms.
const SPECIAL = fc.constantFrom("", "\"", "\\", "\\\"", " {file:/etc/hosts}", "{env:HOME}", "}{", "\\u007b");
const VALUE = fc.tuple(fc.stringMatching(/^[A-Za-z0-9]{6,20}$/u), SPECIAL)
  .map(([core, tail]) => `secret-${core}${tail}`);
const HEADERS = fc.dictionary(fc.constantFrom("Authorization", "X-Team", "X-Org", "api-key"), VALUE, { maxKeys: 4 });
const QUERY = fc.uniqueArray(
  fc.tuple(
    fc.constantFrom("api-version", "team", "region"),
    fc.constantFrom("2025-04-01", "x y", "", "a\"b", "{env:HOME}", "{file:/etc/hosts}"),
  ),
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

/**
 * The config OpenCode 1.19 reads: it replaces each `{env:NAME}` in the raw
 * file text (falling back to its own environment, which here holds nothing
 * of ours), then each `{file:...}` with that file's text, then parses.
 */
function openCodeLoads(runtime: OpenCodeRuntimeConfig): OpenCodeRuntimeConfig["config"] {
  const text = JSON.stringify(runtime.config, null, 2)
    .replace(/\{env:([^}]+)\}/gu, (_, name: string) => runtime.env[name] ?? "")
    .replace(/\{file:[^}]+\}/gu, "FILE CONTENTS");
  return JSON.parse(text) as OpenCodeRuntimeConfig["config"];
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
      const loaded = runtime ? openCodeLoads(runtime) : undefined;
      for (const entry of cases) {
        for (const value of [entry.key, ...Object.values(entry.gateway?.headers ?? {})]) {
          if (value) expect(staged).not.toContain(/^secret-[A-Za-z0-9]+/u.exec(value)![0]);
        }
        const runsOnOpenCode = entry.provider.harnesses!.includes("opencode");
        if (!runsOnOpenCode) {
          expect(runtime?.config.provider[entry.provider.id]).toBeUndefined();
          continue;
        }
        for (const placeholder of Object.values(runtime!.config.provider[entry.provider.id].options.headers ?? {})) {
          expect(placeholder).toMatch(/^\{env:[A-Z0-9_]+\}$/u);
        }
        const options = loaded!.provider[entry.provider.id].options;
        // The provider's own key is its Authorization header, so a gateway
        // Authorization beside it (only a pre-vault key can get there) is left out.
        const headers = Object.fromEntries(Object.entries(entry.gateway?.headers ?? {})
          .filter(([name]) => !entry.key || name.toLowerCase() !== "authorization"));
        expect(options.headers).toEqual(Object.keys(headers).length ? headers : undefined);
        const query = Object.fromEntries(entry.gateway?.query ?? []);
        expect(options.queryParams).toEqual(Object.keys(query).length ? query : undefined);
        // The provider's own key still reaches OpenCode unchanged.
        expect(options.apiKey).toBe(entry.key);
      }
    }), { numRuns: RUNS });
  });
});
