import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ApiKeyRecord } from "../api-keys";
import type { BackendModelOption } from "../contracts/backend";
import {
  PROVIDER_ENV_REDACTION_MARKER,
  evaluateProviderEnvKeyEligibility,
  isCredentialEnvName,
  isReservedProviderEnvName,
  mergeProviderCustomModels,
  mergeProviderEnv,
  parseProviderEnvOverlayTable,
  providerEnvOverlayTomlRows,
  redactProviderEnvSecrets,
  validateProviderCustomModels,
  validateProviderEnvEntries,
  type ProviderCustomModel,
  type ProviderEnvEntry,
  type ProviderEnvOverlay,
} from "../provider-env-overlays";

// Secrets as vault keys and harness errors spell them: real prefixes plus
// arbitrary code points, so a mask that only knows key shapes fails.
// A secret that shares characters with the mask itself can reappear across
// the mask's edge, so some secrets are cut from the mask.
const secretArb = fc.oneof(
  fc.string({ unit: "binary", minLength: 1, maxLength: 8 }),
  fc.stringMatching(/^(?:sk-ant-|sk-or-v1-|AIza|ABSK|gw_)[A-Za-z0-9_-]{4,24}$/),
  fc.tuple(fc.nat({ max: PROVIDER_ENV_REDACTION_MARKER.length - 1 }), fc.string({ maxLength: 2 }))
    .map(([start, tail]) => PROVIDER_ENV_REDACTION_MARKER.slice(start) + tail),
);

describe("redactProviderEnvSecrets", () => {
  it("never returns a resolved secret, however the text interleaves them", () => {
    fc.assert(fc.property(
      fc.array(secretArb, { minLength: 1, maxLength: 5 }),
      fc.array(fc.oneof(fc.string({ unit: "binary", maxLength: 6 }), fc.nat({ max: 20 })), { maxLength: 12 }),
      (secrets, parts) => {
        const text = parts.map((part) => typeof part === "number" ? secrets[part % secrets.length] : part).join("");
        const redacted = redactProviderEnvSecrets(text, secrets);
        for (const secret of secrets) expect(redacted.includes(secret)).toBe(false);
      },
    ));
  });

  it("leaves text that holds no secret unchanged", () => {
    fc.assert(fc.property(
      fc.array(secretArb, { maxLength: 4 }),
      fc.string({ unit: "binary", maxLength: 40 }),
      (secrets, text) => {
        fc.pre(secrets.every((secret) => !text.includes(secret)));
        expect(redactProviderEnvSecrets(text, secrets)).toBe(text);
      },
    ));
  });

  it("masks a key inside a harness error", () => {
    expect(redactProviderEnvSecrets("401: invalid token sk-ant-api03-abcdef for gateway", ["sk-ant-api03-abcdef"]))
      .toBe(`401: invalid token ${PROVIDER_ENV_REDACTION_MARKER} for gateway`);
  });

  it("prefers the longer of two overlapping secrets", () => {
    expect(redactProviderEnvSecrets("xabcdx", ["abc", "abcd"])).toBe(`x${PROVIDER_ENV_REDACTION_MARKER}x`);
  });

  it("withholds text when a mask would spell a secret across its edge", () => {
    // "AAA" becomes "[redacted]", whose last character and the following
    // "x" spell the second secret.
    const redacted = redactProviderEnvSecrets("AAAx", ["AAA", "]x"]);
    expect(redacted.includes("]x")).toBe(false);
    expect(redacted.includes("AAA")).toBe(false);
  });
});

const plainNameArb = fc.stringMatching(/^[A-Z][A-Z0-9_]{0,14}$/)
  .filter((name) => !isReservedProviderEnvName("claude", name) && !isCredentialEnvName(name));
const plainValueArb = fc.stringMatching(/^[A-Za-z0-9./:,@-]{0,24}$/)
  .filter((value) => !value.includes("://") && !/^(?:sk-|AIza|eyJ)/.test(value));
const keyIdArb = fc.stringMatching(/^ak_[A-Za-z0-9]{10}$/);
// A vault key for Claude needs a name its subprocess scrub removes.
const vaultNameArb = plainNameArb.map((name) => `${name}_TOKEN`)
  .filter((name) => !isReservedProviderEnvName("claude", name) && !/^(?:GITHUB|GH|GH_ENTERPRISE|GITHUB_ENTERPRISE)_TOKEN$/.test(name));

const entryArb: fc.Arbitrary<ProviderEnvEntry> = fc.oneof(
  fc.record({ name: plainNameArb, value: plainValueArb.map((value) => ({ kind: "literal" as const, value })) }),
  fc.record({ name: vaultNameArb, value: keyIdArb.map((apiKeyId) => ({ kind: "secretRef" as const, apiKeyId })) }),
);
const modelArb: fc.Arbitrary<ProviderCustomModel> = fc.record({
  id: fc.stringMatching(/^[a-z0-9][a-z0-9._:/@-]{0,30}$/),
  label: fc.option(fc.stringMatching(/^[A-Za-z0-9 .·-]{1,20}$/).map((label) => label.trim()).filter(Boolean), { nil: undefined }),
  contextWindow: fc.option(fc.integer({ min: 1_000, max: 10_000_000 }), { nil: undefined }),
}).map(({ id, label, contextWindow }) => ({
  id,
  ...(label ? { label } : {}),
  ...(contextWindow !== undefined ? { contextWindow } : {}),
}));

const overlayArb: fc.Arbitrary<ProviderEnvOverlay> = fc.record({
  env: fc.uniqueArray(entryArb, { maxLength: 8, selector: (entry) => entry.name.toUpperCase() }),
  customModels: fc.uniqueArray(modelArb, { maxLength: 6, selector: (model) => model.id.toLowerCase() }),
});

describe("provider env overlay TOML rows", () => {
  it("reads back what it writes, and writes a vault row as its id only", () => {
    fc.assert(fc.property(overlayArb, (overlay) => {
      expect(validateProviderEnvEntries("claude", overlay.env)).toEqual([]);
      expect(validateProviderCustomModels(overlay.customModels)).toEqual([]);
      const rows = providerEnvOverlayTomlRows(overlay);
      for (const row of rows.env) expect(Object.keys(row).sort()).toEqual(
        Object.hasOwn(row, "api_key_id") ? ["api_key_id", "name"] : ["name", "value"],
      );
      const read = parseProviderEnvOverlayTable("claude", { env: rows.env, custom_models: rows.customModels });
      expect(read).toEqual(overlay.env.length || overlay.customModels.length ? overlay : undefined);
    }));
  });

  it("skips each unreadable row and keeps the rest", () => {
    const read = parseProviderEnvOverlayTable("claude", {
      env: [
        { name: "AWS_REGION", value: "us-east-1" },
        { name: "BOTH", value: "x", api_key_id: "ak_0123456789" },
        { name: "PATH", value: "/tmp" },
        { name: "ANTHROPIC_AUTH_TOKEN", value: "sk-ant-api03-written-by-hand" },
        { name: "ANTHROPIC_AUTH_TOKEN", api_key_id: "ak_0123456789" },
        { name: "aws_region", value: "us-west-2" },
        "not a table",
      ],
      custom_models: [{ id: "us.anthropic.claude-opus-4-1-20250805-v1:0", context_window: 200000 }, { id: "bad id" }],
    });
    expect(read).toEqual({
      env: [
        { name: "AWS_REGION", value: { kind: "literal", value: "us-east-1" } },
        { name: "ANTHROPIC_AUTH_TOKEN", value: { kind: "secretRef", apiKeyId: "ak_0123456789" } },
      ],
      customModels: [{ id: "us.anthropic.claude-opus-4-1-20250805-v1:0", contextWindow: 200000 }],
    });
  });

  it("ignores env and custom_models keys of another shape", () => {
    expect(parseProviderEnvOverlayTable("claude", { env: "CLAUDE_CODE_USE_BEDROCK=1", custom_models: 3 })).toBeUndefined();
  });
});

describe("parseProviderEnvOverlayTable work", () => {
  /** The pre-linear reader: keep a row when the kept rows plus it still validate. */
  function prefixOracle(backend: string, table: { env: unknown[]; custom_models: unknown[] }) {
    const env: ProviderEnvEntry[] = [];
    for (const raw of table.env) {
      const parsed = parseProviderEnvOverlayTable(backend, { env: [raw] })?.env[0];
      if (!parsed || env.length >= 32) continue;
      if (validateProviderEnvEntries(backend, [...env, parsed]).length === 0) env.push(parsed);
    }
    const customModels: ProviderCustomModel[] = [];
    for (const raw of table.custom_models) {
      const parsed = parseProviderEnvOverlayTable(backend, { custom_models: [raw] })?.customModels[0];
      if (!parsed || customModels.length >= 64) continue;
      if (validateProviderCustomModels([...customModels, parsed]).length === 0) customModels.push(parsed);
    }
    return env.length || customModels.length ? { env, customModels } : undefined;
  }

  it("keeps the same rows as re-validating the kept rows for each new one", () => {
    const rawEnv = fc.record({
      name: fc.constantFrom("AWS_REGION", "aws_region", "PATH", "OPENAI_API_KEY", "NO_PROXY", "bad name"),
      value: fc.constantFrom("us-east-1", "", "sk-ant-api03-abcdefghij"),
    });
    const rawModel = fc.record({
      id: fc.constantFrom("model-a", "MODEL-A", "model-b", "bad id", ""),
      context_window: fc.constantFrom(200_000, 5, undefined),
    }).map(({ id, context_window }) => (context_window === undefined ? { id } : { id, context_window }));
    fc.assert(fc.property(
      fc.array(rawEnv, { maxLength: 40, size: "max" }),
      fc.array(rawModel, { maxLength: 70, size: "max" }),
      (env, custom_models) => {
        expect(parseProviderEnvOverlayTable("claude", { env, custom_models })).toEqual(prefixOracle("claude", { env, custom_models }));
      },
    ));
  });

  // Reading re-validated the kept rows for every new row: 1,056 set
  // insertions for 32 variables and 32 models, against 64 now.
  it("reads a table in work linear in its rows", () => {
    const env = Array.from({ length: 32 }, (_, i) => ({ name: `VAR_${i}`, value: "x" }));
    const models = Array.from({ length: 64 }, (_, i) => ({ id: `model-${i}` }));
    const add = Set.prototype.add;
    let insertions = 0;
    Set.prototype.add = function <T>(this: Set<T>, value: T) {
      insertions++;
      return add.call(this, value) as Set<T>;
    };
    try {
      parseProviderEnvOverlayTable("claude", { env, custom_models: models });
    } finally {
      Set.prototype.add = add;
    }
    expect(insertions).toBeLessThanOrEqual(2 * (env.length + models.length));
  });
});

describe("validateProviderEnvEntries", () => {
  const leakedValues = [
    "sk-ant-api03-abcdefghijkl",
    "sk-or-v1-0123456789abcdef",
    "AIzaSyD-abcdefghijklmnop",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
    "AKIAABCDEFGHIJKLMNOP",
    "Bearer abc.def",
    "http://ops:hunter22@proxy.example:3128",
    "Authorization: Basic Zm9vOmJhcg==",
  ];

  it("refuses a literal that looks like a key, whatever the variable is named", () => {
    fc.assert(fc.property(plainNameArb, fc.constantFrom(...leakedValues), (name, value) => {
      const problems = validateProviderEnvEntries("claude", [{ name, value: { kind: "literal", value } }]);
      expect(problems.map((problem) => problem.code)).toEqual(["secret-literal"]);
    }));
  });

  it("takes a credential-named variable only as a vault key or an empty value", () => {
    fc.assert(fc.property(
      fc.constantFrom("ANTHROPIC_AUTH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "OPENAI_API_KEY", "MY_GATEWAY_SECRET", "db_password"),
      plainValueArb.filter((value) => value.length > 0),
      (name, value) => {
        expect(validateProviderEnvEntries("claude", [{ name, value: { kind: "literal", value } }])[0]?.code)
          .toBe("credential-literal");
        expect(validateProviderEnvEntries("claude", [{ name, value: { kind: "literal", value: "" } }])).toEqual([]);
        expect(validateProviderEnvEntries("claude", [{ name, value: { kind: "secretRef", apiKeyId: "ak_0123456789" } }]))
          .toEqual([]);
      },
    ));
  });

  it.each(["CLAUDE_CODE_MAX_OUTPUT_TOKENS", "MAX_THINKING_TOKENS", "AWS_REGION", "ANTHROPIC_SMALL_FAST_MODEL"])(
    "takes the limit or setting %s as a plain value",
    (name) => {
      expect(validateProviderEnvEntries("claude", [{ name, value: { kind: "literal", value: "4096" } }])).toEqual([]);
    },
  );

  it.each([
    ["claude", "PATH"],
    ["claude", "node_options"],
    ["claude", "DYLD_INSERT_LIBRARIES"],
    ["claude", "PWRAGENT_THREAD_ID"],
    ["claude", "CLAUDE_CONFIG_DIR"],
    ["claude", "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB"],
    ["acp:opencode", "OPENCODE_CONFIG"],
  ])("keeps %s's %s for PwrAgent", (backend, name) => {
    expect(validateProviderEnvEntries(backend, [{ name, value: { kind: "literal", value: "1" } }])[0]?.code)
      .toBe("name-reserved");
  });

  // Captured with Claude Code 2.1.332: fake values under these names, a
  // PreToolUse hook writing its environment, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1.
  // Claude Code hands its environment to commands, hooks and stdio MCP
  // servers, so a vault value may only use a name the scrub removes.
  const SCRUB_REMOVED = [
    "A_SECRET", "B_PASSWD", "C_CREDENTIALS", "D_CREDENTIAL", "E_COOKIE", "F_PRIVATE_KEY", "G_PRIVATEKEY",
    "H_ACCESS_KEY", "I_ACCESSKEY", "J_APIKEY", "K_API_KEY", "L_AUTH_HEADER", "M_TOKEN", "N_PASSWORD",
    "AWS_SESSION_TOKEN", "AWS_SECRET_ACCESS_KEY", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_CUSTOM_HEADERS",
    "OPENROUTER_API_KEY", "MY_GATEWAY_TOKEN", "COMPANY_LLM_KEY",
  ];
  const SCRUB_KEPT = ["GH_TOKEN", "GITHUB_TOKEN", "ROUTER_BEARER", "MAX_THINKING_TOKENS", "PLAIN_SETTING"];
  const vaultRow = (name: string): ProviderEnvEntry => ({ name, value: { kind: "secretRef", apiKeyId: "ak_0123456789" } });

  it("gives a Claude vault key only a name Claude Code's scrub removes", () => {
    for (const name of SCRUB_KEPT) {
      expect({ name, code: validateProviderEnvEntries("claude", [vaultRow(name)])[0]?.code })
        .toEqual({ name, code: "secret-name-exposed" });
    }
    const accepted = SCRUB_REMOVED.filter((name) => validateProviderEnvEntries("claude", [vaultRow(name)]).length === 0);
    // The rule may be stricter than the scrub, never looser.
    for (const name of accepted) expect(SCRUB_KEPT).not.toContain(name);
    expect(accepted).toEqual(expect.arrayContaining(["M_TOKEN", "K_API_KEY", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_CUSTOM_HEADERS"]));
  });

  it("never lets a name without a credential word hold a Claude vault key", () => {
    fc.assert(fc.property(plainNameArb.filter((name) => name !== "ANTHROPIC_CUSTOM_HEADERS"), (name) => {
      expect(validateProviderEnvEntries("claude", [vaultRow(name)])[0]?.code).toBe("secret-name-exposed");
    }));
  });

  it("applies the vault name rule to Claude Code only", () => {
    expect(validateProviderEnvEntries("acp:qwen", [vaultRow("ROUTER_BEARER")])).toEqual([]);
  });

  it("keeps a hand-written exposed vault row on read, so the resolver refuses the whole overlay", () => {
    expect(parseProviderEnvOverlayTable("claude", { env: [{ name: "ROUTER_BEARER", api_key_id: "ak_0123456789" }] }))
      .toEqual({ env: [vaultRow("ROUTER_BEARER")], customModels: [] });
  });

  it("treats names that differ only in case as the same variable", () => {
    const problems = validateProviderEnvEntries("claude", [
      { name: "HTTPS_PROXY", value: { kind: "literal", value: "" } },
      { name: "https_proxy", value: { kind: "literal", value: "" } },
    ]);
    expect(problems).toEqual([expect.objectContaining({ index: 1, code: "name-duplicate" })]);
  });
});

describe("evaluateProviderEnvKeyEligibility", () => {
  const record = (overrides: Partial<ApiKeyRecord> = {}): ApiKeyRecord => ({
    id: "ak_0123456789",
    provider: "custom",
    name: "Company gateway",
    fingerprint: "gw_…41d0",
    valueSha256Prefix: "0123abcd",
    allowedFeatures: ["agent_environment"],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  });
  const base = (url: string): ProviderEnvEntry => ({ name: "ANTHROPIC_BASE_URL", value: { kind: "literal", value: url } });

  it("needs the feature enabled", () => {
    expect(evaluateProviderEnvKeyEligibility(record({ allowedFeatures: [] }), []).eligible).toBe(false);
    expect(evaluateProviderEnvKeyEligibility(record(), []).eligible).toBe(true);
  });

  it("sends a pinned key only to its own origin", () => {
    fc.assert(fc.property(
      fc.constantFrom(
        ["https://llm.corp.example", true],
        ["https://llm.corp.example/v1", true],
        ["https://other.example", false],
        ["http://llm.corp.example", false],
        ["https://llm.corp.example:8443", false],
      ),
      ([url, sameOrigin]) => {
        const pinned = record({ baseUrl: "https://llm.corp.example" });
        expect(evaluateProviderEnvKeyEligibility(pinned, [base(url)]).eligible).toBe(sameOrigin);
      },
    ));
    expect(evaluateProviderEnvKeyEligibility(record({ baseUrl: "https://llm.corp.example" }), []).eligible).toBe(false);
  });
});

describe("mergeProviderCustomModels", () => {
  const discoveredArb: fc.Arbitrary<BackendModelOption[]> = fc.uniqueArray(
    modelArb.map((model): BackendModelOption => ({ id: model.id, label: `${model.id} (discovered)`, supportsImage: true })),
    { maxLength: 6, selector: (model) => model.id.toLowerCase() },
  );

  it("keeps the discovered catalog first and adds each new custom ID once", () => {
    fc.assert(fc.property(discoveredArb, overlayArb, (discovered, { customModels }) => {
      const merged = mergeProviderCustomModels(discovered, customModels) ?? [];
      expect(merged.slice(0, discovered.length)).toEqual(discovered);
      const ids = merged.map((model) => model.id.toLowerCase());
      expect(new Set(ids).size).toBe(ids.length);
      for (const model of customModels) expect(ids).toContain(model.id.toLowerCase());
      expect(mergeProviderCustomModels(merged, customModels)).toEqual(merged);
    }));
  });
});

describe("mergeProviderEnv", () => {
  const envArb = fc.dictionary(fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,6}$/), fc.string({ maxLength: 6 }), { maxKeys: 8 });
  // Saved overlay names are unique without case (validateProviderEnvEntries).
  const overlayEnvArb = fc.uniqueArray(
    fc.tuple(fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,6}$/), fc.string({ maxLength: 6 })),
    { maxLength: 6, selector: ([name]) => name.toUpperCase() },
  ).map((entries) => Object.fromEntries(entries));

  it("lets the overlay win and keeps every other variable", () => {
    fc.assert(fc.property(envArb, overlayEnvArb, fc.constantFrom("darwin", "linux", "win32"), (base, overlay, platform) => {
      const merged = mergeProviderEnv(base, overlay, platform);
      for (const [name, value] of Object.entries(overlay)) expect(merged[name]).toBe(value);
      const overlaid = new Set(Object.keys(overlay).map((name) => platform === "win32" ? name.toUpperCase() : name));
      for (const [name, value] of Object.entries(base)) {
        if (overlaid.has(platform === "win32" ? name.toUpperCase() : name)) continue;
        expect(merged[name]).toBe(value);
      }
      if (platform === "win32") {
        for (const name of Object.keys(overlay)) {
          expect(Object.keys(merged).filter((key) => key.toUpperCase() === name.toUpperCase())).toEqual([name]);
        }
      }
    }));
  });
});
