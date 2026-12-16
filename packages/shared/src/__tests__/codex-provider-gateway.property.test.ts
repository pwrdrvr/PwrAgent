import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildCodexModelProviderConfigOverrides,
  buildCodexModelProviderShellEnvOverrides,
  codexModelProviderPrivateEnvNames,
  validateCodexModelProviders,
  type CodexModelProviderSettings,
} from "../codex-model-providers";
import {
  codexProviderHeaderEnv,
  codexProviderHeaderEnvValue,
  looksLikeCredential,
  validateCodexProviderHeaders,
  validateCodexProviderQueryParams,
  withCodexProviderQueryParams,
  type CodexProviderHeader,
} from "../codex-provider-gateway";

// Every generated secret carries this marker, so a leak is a substring match.
const MARK = "ZQXSECRET";

// Authorization in either case: a provider with its own key must never send
// it twice (a key saved before named keys bypasses Settings' refusal).
const headerName = fc.oneof(
  fc.stringMatching(/^X-[A-Za-z][A-Za-z0-9-]{0,12}$/u),
  fc.constantFrom("Authorization", "authorization"),
);
const secretValue = fc.stringMatching(/^[A-Za-z0-9 ._~+/=-]{1,24}$/u).map((tail) => `${MARK}${tail.trim() || "v"}`);

const header: fc.Arbitrary<CodexProviderHeader> = fc.oneof(
  fc.record({ name: headerName, source: fc.constant("value" as const), value: secretValue }),
  fc.record({ name: headerName, source: fc.constant("env" as const), env: fc.stringMatching(/^[A-Z][A-Z0-9_]{0,15}$/u) }),
  fc.record({
    name: headerName,
    source: fc.constant("apiKey" as const),
    apiKeyId: fc.option(fc.stringMatching(/^ak_[a-z0-9]{8,12}$/u), { nil: undefined }),
    prefix: fc.option(fc.constantFrom("Bearer ", "Token "), { nil: undefined }),
  }).map((entry) => ({
    name: entry.name,
    source: "apiKey" as const,
    ...(entry.apiKeyId ? { apiKeyId: entry.apiKeyId } : {}),
    ...(entry.prefix ? { prefix: entry.prefix } : {}),
  })),
);

const provider = fc.record({
  id: fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/u).filter((id) => !["openai", "ollama", "lmstudio", "oss"].includes(id)),
  headers: fc.uniqueArray(header, { maxLength: 6, selector: (entry) => entry.name.toLowerCase() }),
  hasKey: fc.boolean(),
}).map(({ id, headers, hasKey }) => ({
  settings: { id, name: id, baseUrl: "https://gw.example/v1", headers } satisfies CodexModelProviderSettings,
  hasKey,
}));

describe("gateway headers reach Codex only through its environment", () => {
  it("never puts a header value or vault secret in Codex's arguments", () => {
    fc.assert(fc.property(fc.array(provider, { maxLength: 3 }), (entries) => {
      // Settings' check sees only named keys (`apiKeyId`); these keys stand
      // in for ones saved before named keys, which it cannot see.
      const providers = validateCodexModelProviders(entries.map((entry) => entry.settings)
        .filter((entry, index, all) => all.findIndex((other) => other.id === entry.id) === index));
      // The App Server environment: one value per PwrAgent-supplied header.
      const env: Record<string, string> = {};
      for (const settings of providers) {
        settings.headers?.forEach((entry, index) => {
          const value = codexProviderHeaderEnvValue(entry, `${MARK}vault${index}`);
          if (value) env[codexProviderHeaderEnv(settings.id, index)] = value;
        });
      }
      const hasEnv = (name: string) => Boolean(env[name]);
      const withKeys = new Set(entries.filter((entry) => entry.hasKey).map((entry) => entry.settings.id));
      const args = [
        ...buildCodexModelProviderConfigOverrides(providers, withKeys, hasEnv),
        ...buildCodexModelProviderShellEnvOverrides(withKeys, codexModelProviderPrivateEnvNames(providers, withKeys, hasEnv)),
      ];
      expect(args.join("\n")).not.toContain(MARK);
      // Every header with a value is named, unless it is an Authorization
      // header beside the provider's own key, and model commands never
      // inherit any of them.
      for (const settings of providers) {
        const tables = args.filter((arg) => arg.startsWith(`model_providers.${settings.id}.env_http_headers=`));
        settings.headers?.forEach((entry, index) => {
          const name = codexProviderHeaderEnv(settings.id, index);
          if (!env[name]) return;
          const authorizationBesideKey = withKeys.has(settings.id) && entry.name.toLowerCase() === "authorization";
          expect(tables.some((arg) => arg.includes(JSON.stringify(name))), `${settings.id} ${entry.name}`)
            .toBe(!authorizationBesideKey);
          expect(args).toContain(`shell_environment_policy.set.${name}=""`);
        });
        if (withKeys.has(settings.id)) {
          expect(tables.join("\n").toLowerCase(), settings.id).not.toContain('"authorization"');
        }
      }
    }));
  });

  // Shrunk counterexample: a key saved before named keys plus an
  // Authorization row made Codex send Authorization twice.
  it("leaves out an Authorization header beside the provider's own key", () => {
    const [settings] = validateCodexModelProviders([{
      id: "gw",
      name: "Gateway",
      baseUrl: "https://gw.example/v1",
      headers: [
        { name: "Authorization", source: "value", value: "Bearer gateway" },
        { name: "X-Team", source: "value", value: "tools" },
      ],
    }]);
    const args = buildCodexModelProviderConfigOverrides([settings], new Set(["gw"]), () => true).join("\n");
    expect(args).toContain(`"X-Team" = ${JSON.stringify(codexProviderHeaderEnv("gw", 1))}`);
    expect(args).not.toContain('"Authorization"');
  });

  it("leaves out a vault header whose key is missing instead of sending it empty", () => {
    const [settings] = validateCodexModelProviders([{
      id: "gw",
      name: "Gateway",
      baseUrl: "https://gw.example/v1",
      headers: [{ name: "Authorization", source: "apiKey", apiKeyId: "ak_missing01", prefix: "Bearer " }],
    }]);
    expect(codexProviderHeaderEnvValue(settings.headers![0], undefined)).toBeUndefined();
    expect(buildCodexModelProviderConfigOverrides([settings], new Set(), () => false).join("\n"))
      .not.toContain("env_http_headers");
  });
});

describe("codexProviderHeaderEnv", () => {
  it("gives distinct provider ids distinct variables, even when they differ only by - and _", () => {
    expect(codexProviderHeaderEnv("acme-gw", 0)).not.toBe(codexProviderHeaderEnv("acme_gw", 0));
    fc.assert(fc.property(
      fc.stringMatching(/^[a-z][a-z0-9_-]{0,12}$/u),
      fc.stringMatching(/^[a-z][a-z0-9_-]{0,12}$/u),
      fc.nat({ max: 31 }),
      (left, right, index) => {
        fc.pre(left !== right);
        expect(codexProviderHeaderEnv(left, index)).not.toBe(codexProviderHeaderEnv(right, index));
        expect(codexProviderHeaderEnv(left, index)).toMatch(/^[A-Z0-9_]+$/u);
      },
    ));
  });
});

describe("validation messages", () => {
  it("never echo a value", () => {
    fc.assert(fc.property(secretValue, fc.constantFrom("\n", "\r", "\0"), (value, breakChar) => {
      const bad = `${value}${breakChar}x`;
      const attempts = [
        () => validateCodexProviderHeaders([{ name: "X-Team", source: "value", value: bad }], "p"),
        () => validateCodexProviderHeaders([{ name: bad, source: "value", value: "ok" }], "p"),
        () => validateCodexProviderHeaders([{ name: "X-Team", source: "apiKey", prefix: bad }], "p"),
        () => validateCodexProviderQueryParams([{ name: "sig", value: bad }], "p"),
      ];
      for (const attempt of attempts) {
        expect(attempt).toThrow();
        try {
          attempt();
        } catch (error) {
          expect(String(error)).not.toContain(MARK);
        }
      }
    }));
  });

  it("refuses headers Codex or the HTTP stack set themselves", () => {
    for (const name of ["Host", "content-type", "Content-Length", "Transfer-Encoding", "Connection"]) {
      expect(() => validateCodexProviderHeaders([{ name, source: "value", value: "x" }], "p")).toThrow(/does not set itself/u);
    }
  });

  it("refuses a header name used twice in any letter case", () => {
    expect(() => validateCodexProviderHeaders([
      { name: "X-Team", source: "value", value: "a" },
      { name: "x-team", source: "env", env: "TEAM" },
    ], "p")).toThrow(/used twice/u);
  });
});

describe("looksLikeCredential", () => {
  it.each([
    ["Authorization", "anything"],
    ["X-Api-Key", "short"],
    ["api_key", "x"],
    ["X-Auth-Token", "x"],
    ["Cookie", "a=b"],
    ["sig", "x"],
    ["X-Custom", "Bearer abc"],
    ["X-Custom", "Basic dXNlcjpwYXNz"],
    ["X-Custom", "sk0123456789abcdefghijklmnop"],
  ])("treats %s: %s as a credential", (name, value) => {
    expect(looksLikeCredential(name, value)).toBe(true);
  });

  it.each([
    ["X-Acme-Team", "platform-tools"],
    ["api-version", "2025-04-01-preview"],
    ["X-Request-Source", "pwragent desktop"],
    ["OpenAI-Organization", "org-acme"],
  ])("copies %s: %s", (name, value) => {
    expect(looksLikeCredential(name, value)).toBe(false);
  });
});

describe("withCodexProviderQueryParams", () => {
  it("encodes names and values and keeps an existing query", () => {
    expect(withCodexProviderQueryParams("https://gw.example/v1/models", [["api-version", "2025-04-01 preview"]]))
      .toBe("https://gw.example/v1/models?api-version=2025-04-01%20preview");
    expect(withCodexProviderQueryParams("https://gw.example/v1/models?after=a", [["k", "v&w"]]))
      .toBe("https://gw.example/v1/models?after=a&k=v%26w");
    expect(withCodexProviderQueryParams("https://gw.example/v1", [])).toBe("https://gw.example/v1");
  });
});
