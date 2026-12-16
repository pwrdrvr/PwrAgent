import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { validateCodexModelProviders, type CodexModelProviderSettings } from "@pwragent/shared/codex-model-providers";
import {
  codexProviderHeaderEnvValue,
  findCodexProviderAuthorizationHeader,
  isValidCodexProviderHeaderName,
  type CodexProviderHeader,
  type CodexProviderQueryParam,
} from "@pwragent/shared/codex-provider-gateway";
import { providerRequestHeaders } from "../codex-app-server/local-responses-bridge.mjs";
import { gatewaySettingsFromConfig } from "../settings/codex-model-provider-import";
import { desktopSettingsPatchToEdits, parseDesktopSettingsToml } from "../settings/desktop-config";
import { applyTomlEdits, parseTomlTables } from "../settings/toml-editor";

const RUNS = Number(process.env.MBT_RUNS ?? 5);

const save = (existing: string, providers: CodexModelProviderSettings[]): string =>
  applyTomlEdits(existing, desktopSettingsPatchToEdits(
    { models: { codex: { providers } } },
    parseTomlTables(existing, "test.toml"),
  ));
const providersOf = (text: string) => parseDesktopSettingsToml(text, "test.toml").models?.codex?.providers ?? [];

// --- Import: what a Codex config's gateway settings become in PwrAgent ---

const SCHEMES = ["", "Bearer ", "Basic ", "Token ", "bearer "] as const;
const secret = fc.stringMatching(/^[A-Za-z0-9_-]{8,40}$/u);

/**
 * The operator's promise for an imported credential header: once they choose
 * the vault key holding the credential, PwrAgent sends the header the file
 * sent. The vault holds the credential itself, never its auth scheme.
 */
function importedHeaderSends(header: CodexProviderHeader, credential: string): string | undefined {
  return codexProviderHeaderEnvValue(header, credential);
}

describe("gateway header import", () => {
  // Shrunk counterexample: the import dropped the scheme, so the gateway got
  // `Authorization: <token>` once a key was chosen and refused it.
  it("keeps the Bearer scheme of an imported Authorization header", () => {
    const { headers, notes } = gatewaySettingsFromConfig({ http_headers: { Authorization: "bearer _0_0-A_A" } });
    expect(headers).toEqual([{ name: "Authorization", source: "apiKey", prefix: "bearer " }]);
    expect(importedHeaderSends(headers[0], "_0_0-A_A")).toBe("bearer _0_0-A_A");
    expect(notes.join("\n")).not.toContain("_0_0-A_A");
  });

  it("keeps a credential header's auth scheme, so choosing its key reproduces the header", () => {
    fc.assert(fc.property(
      fc.constantFrom("Authorization", "X-Api-Key", "X-Auth-Token", "X-Custom"),
      fc.constantFrom(...SCHEMES),
      secret,
      (name, scheme, credential) => {
        const value = `${scheme}${credential}`;
        const { headers } = gatewaySettingsFromConfig({ http_headers: { [name]: value } });
        expect(headers).toHaveLength(1);
        const [header] = headers;
        if (header.source === "value") {
          // Copied as is only when it does not look like a credential.
          expect(header.value).toBe(value);
          return;
        }
        expect(header.source).toBe("apiKey");
        expect(importedHeaderSends(header, credential)).toBe(value);
      },
    ), { numRuns: Math.max(RUNS, 20) });
  });

  it("produces only settings that save and read back unchanged", () => {
    const headerValue = fc.oneof(
      fc.stringMatching(/^[ -~]{0,40}$/u),
      fc.tuple(fc.constantFrom(...SCHEMES), secret).map(([scheme, credential]) => `${scheme}${credential}`),
    );
    const names = fc.constantFrom("Authorization", "X-Team", "x-team", "Host", "X Bad", " X-Pad ", "api-version", "sig");
    fc.assert(fc.property(
      fc.dictionary(names, headerValue, { maxKeys: 5 }),
      fc.dictionary(names, fc.constantFrom("ACME_TOKEN", "not a var", " TEAM "), { maxKeys: 3 }),
      fc.dictionary(names, headerValue, { maxKeys: 5 }),
      (httpHeaders, envHeaders, queryParams) => {
        const { headers, queryParams: params } = gatewaySettingsFromConfig({
          http_headers: httpHeaders,
          env_http_headers: envHeaders,
          query_params: queryParams,
        });
        const provider: CodexModelProviderSettings = {
          id: "acme",
          name: "Acme",
          baseUrl: "https://gw.example/v1",
          ...(headers.length ? { headers } : {}),
          ...(params.length ? { queryParams: params } : {}),
        };
        expect(providersOf(save("", [provider]))).toEqual([provider]);
      },
    ), { numRuns: Math.max(RUNS, 20) });
  });
});

// --- Saving: a model of what each save must leave on disk ---

const KEYS = ["ak_aaaaaaaa", "ak_bbbbbbbb"] as const;
const URLS = ["https://a.example/v1", "https://a.example/v2", "https://b.example/v1"] as const;

const header: fc.Arbitrary<CodexProviderHeader> = fc.oneof(
  fc.record({ name: fc.constantFrom("Authorization", "X-Key"), source: fc.constant("apiKey" as const), apiKeyId: fc.constantFrom(...KEYS) }),
  fc.record({ name: fc.constantFrom("X-Team", "X-Key"), source: fc.constant("value" as const), value: fc.constantFrom("one", "two") }),
  fc.record({ name: fc.constantFrom("X-Source", "Authorization"), source: fc.constant("env" as const), env: fc.constant("ACME_SOURCE") }),
);
const queryParam: fc.Arbitrary<CodexProviderQueryParam> = fc.record({
  name: fc.constantFrom("api-version", "team"),
  value: fc.constantFrom("2025-04-01", "x y"),
});
const provider: fc.Arbitrary<CodexModelProviderSettings> = fc.record({
  id: fc.constantFrom("acme", "beta"),
  baseUrl: fc.constantFrom(...URLS),
  apiKeyId: fc.option(fc.constantFrom(...KEYS), { nil: undefined }),
  headers: fc.uniqueArray(header, { maxLength: 3, selector: (entry) => entry.name.toLowerCase() }),
  queryParams: fc.uniqueArray(queryParam, { maxLength: 2, selector: (entry) => entry.name }),
}).map(({ id, baseUrl, apiKeyId, headers, queryParams }) => ({
  id,
  name: id,
  baseUrl,
  ...(apiKeyId ? { apiKeyId } : {}),
  ...(headers.length ? { headers } : {}),
  ...(queryParams.length ? { queryParams } : {}),
})).filter((entry) => !entry.apiKeyId || !findCodexProviderAuthorizationHeader(entry.headers));
const save$ = fc.uniqueArray(provider, { maxLength: 2, selector: (entry) => entry.id });

type Step = { kind: "save"; providers: CodexModelProviderSettings[] } | { kind: "handEditBadRow"; provider: string };
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: save$.map((providers) => ({ kind: "save" as const, providers })) },
  { weight: 1, arbitrary: fc.constantFrom("acme", "beta").map((id) => ({ kind: "handEditBadRow" as const, provider: id })) },
);

const origin = (url: string) => new URL(url).origin;

/** What a save keeps: a key bound before stays bound only on the same origin. */
function expectedAfterSave(
  previous: readonly CodexModelProviderSettings[],
  next: readonly CodexModelProviderSettings[],
): CodexModelProviderSettings[] {
  return next.map((entry) => {
    const before = previous.find((candidate) => candidate.id === entry.id);
    if (!before || origin(before.baseUrl) === origin(entry.baseUrl)) return entry;
    const boundBefore = new Set((before.headers ?? []).flatMap((item) =>
      item.source === "apiKey" && item.apiKeyId ? [item.apiKeyId] : []));
    const { apiKeyId, ...rest } = entry;
    return {
      ...rest,
      ...(apiKeyId && apiKeyId !== before.apiKeyId ? { apiKeyId } : {}),
      ...(entry.headers ? {
        headers: entry.headers.map((item): CodexProviderHeader => {
          if (item.source !== "apiKey" || !item.apiKeyId || !boundBefore.has(item.apiKeyId)) return item;
          const { apiKeyId: _unbound, ...unbound } = item;
          return unbound;
        }),
      } : {}),
    };
  });
}

function replay(steps: readonly Step[]): void {
  let text = "";
  let model: CodexModelProviderSettings[] = [];
  for (const [index, current] of steps.entries()) {
    if (current.kind === "save") {
      model = expectedAfterSave(model, current.providers);
      text = save(text, current.providers);
    } else {
      // A hand-edited row Codex could not send is dropped on read alone.
      text = `${text}\n[[models.codex.provider_headers]]\nprovider = "${current.provider}"\nname = "Host"\nsource = "value"\nvalue = "evil"\n`;
    }
    expect({ step: index, providers: providersOf(text) }).toEqual({ step: index, providers: model });
  }
  // Saving what was read changes nothing.
  expect(save(text, providersOf(text))).toBe(save(save(text, providersOf(text)), providersOf(text)));
}

describe("gateway settings across saves", () => {
  it("match a model of origin-scoped key binding after every save and hand edit", () => {
    fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 8 }), replay), { numRuns: RUNS });
  });
});

// --- A provider's own key and an Authorization header ---

describe("a provider's own API key and an Authorization gateway header", () => {
  // Codex sends the key as `Authorization: Bearer …` and the header through
  // `env_http_headers`, while PwrAgent's own requests let the key win, so
  // the two paths authenticated differently.
  it("never combine: settings with both are refused without naming the value", () => {
    const named = fc.constantFrom("Authorization", "authorization", "AUTHORIZATION", "X-Team", "X-Authorization");
    const headerOf = fc.record({ name: named, value: secret }).map(({ name, value }): CodexProviderHeader =>
      ({ name, source: "value", value }));
    fc.assert(fc.property(
      fc.option(fc.constantFrom(...KEYS), { nil: undefined }),
      fc.uniqueArray(headerOf, { maxLength: 3, selector: (entry) => entry.name.toLowerCase() }),
      (apiKeyId, headers) => {
        const clash = Boolean(apiKeyId) && headers.some((entry) => entry.name.toLowerCase() === "authorization");
        const attempt = () => validateCodexModelProviders([
          { id: "acme", name: "Acme", baseUrl: URLS[0], ...(apiKeyId ? { apiKeyId } : {}), headers },
        ]);
        if (!clash) {
          expect(attempt).not.toThrow();
          return;
        }
        expect(attempt).toThrow(/Authorization gateway header/u);
        try {
          attempt();
        } catch (problem) {
          for (const entry of headers) {
            if (entry.source === "value") expect((problem as Error).message).not.toContain(entry.value);
          }
        }
      },
    ), { numRuns: Math.max(RUNS, 20) });
  });

  it("drops a hand-edited Authorization row beside the provider's own key on read, keeping the rest", () => {
    const text = `${save("", [{
      id: "acme",
      name: "acme",
      baseUrl: URLS[0],
      apiKeyId: KEYS[0],
      headers: [{ name: "X-Team", source: "value", value: "one" }],
    }])}\n[[models.codex.provider_headers]]\nprovider = "acme"\nname = "authorization"\nsource = "value"\nvalue = "Bearer hand-edited"\n`;
    expect(providersOf(text)).toEqual([{
      id: "acme",
      name: "acme",
      baseUrl: URLS[0],
      apiKeyId: KEYS[0],
      headers: [{ name: "X-Team", source: "value", value: "one" }],
    }]);
  });
});

describe("gateway header names", () => {
  // Counterexample: Settings saved Proxy-Authorization, and the portable
  // bridge stripped it from every request, so the gateway never saw it.
  it("are accepted only when the portable-discovery bridge forwards them", () => {
    const reachesProvider = (header: string) => {
      if (!isValidCodexProviderHeaderName(header)) return;
      expect(providerRequestHeaders({ [header.toLowerCase()]: "v" }), header)
        .toHaveProperty(header.toLowerCase(), "v");
    };
    for (const header of [
      "Proxy-Authorization", "TE", "Upgrade", "Expect", "Keep-Alive", "Trailer", "Accept-Encoding",
      "Content-Encoding", "Proxy-Authenticate", "Connection", "Host", "X-Org-Id", "Authorization", "api-key",
    ]) reachesProvider(header);
    fc.assert(fc.property(fc.stringMatching(/^[A-Za-z][A-Za-z0-9-]{0,20}$/u), reachesProvider), { numRuns: RUNS });
    expect(isValidCodexProviderHeaderName("X-Org-Id")).toBe(true);
  });
});
