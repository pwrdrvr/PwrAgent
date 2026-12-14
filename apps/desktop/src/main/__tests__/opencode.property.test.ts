import fc from "fast-check";
import type { ApiKeyRecord } from "@pwragent/shared/api-keys";
import type { CodexModelProviderSettings } from "@pwragent/shared/codex-model-providers";
import { afterEach, describe, expect, it } from "vitest";
import { compareOpenCodeVersions } from "../../shared/opencode-setup";
import {
  buildOpenCodeProviderConfig,
  OPENCODE_OPENAI_COMPATIBLE_NPM,
  readEligibleOpenCodeVaultEntries,
} from "../acp/opencode-provider-config";
import {
  checkLatestOpenCodeRelease,
  isOpenCodeVersion,
  OPENCODE_NPM_REGISTRY,
  opencodePlatformPackage,
  parseOpenCodeVersionOutput,
  resetOpenCodeReleaseChecks,
} from "../acp/opencode-managed-runtime";
import { opencodeRuntimeView } from "../../renderer/src/features/settings/opencode-runtime-view";

const versionTupleArb = fc.tuple(
  fc.integer({ min: 0, max: 50 }),
  fc.integer({ min: 0, max: 50 }),
  fc.integer({ min: 0, max: 50 }),
);

const versionStringArb = versionTupleArb.map(([maj, min, pat]) => `${maj}.${min}.${pat}`);

const providerIdArb = fc.oneof(
  fc.stringMatching(/^[a-z][a-z0-9-]{1,16}$/).filter((id) => id !== "openai"),
  fc.constantFrom("my-gw", "my_gw", "MyGW", "mygw", "toString", "constructor", "__proto__"),
);

const hostArb = fc.stringMatching(/^[a-z][a-z0-9-]{1,12}\.(example\.com|test\.invalid)$/);

const modelIdArb = fc.oneof(
  fc.stringMatching(/^[a-z0-9][a-z0-9._/-]{1,24}$/),
  fc.constantFrom("toString", "__proto__", "constructor"),
);

// Use distinctive high-entropy-shaped secrets that cannot collide with URLs or model IDs.
const secretArb = fc.stringMatching(/^sk-secret-[A-Za-z0-9]{12,24}$/);

afterEach(() => {
  resetOpenCodeReleaseChecks();
});

describe("opencode property tests", () => {
  it("property: compareOpenCodeVersions is a strict weak ordering matching tuple comparison", () => {
    const compareTuples = (
      a: readonly [number, number, number],
      b: readonly [number, number, number],
    ): number => {
      if (a[0] !== b[0]) return Math.sign(a[0] - b[0]);
      if (a[1] !== b[1]) return Math.sign(a[1] - b[1]);
      return Math.sign(a[2] - b[2]);
    };

    fc.assert(
      fc.property(versionTupleArb, versionTupleArb, versionTupleArb, (a, b, c) => {
        const sa = `${a[0]}.${a[1]}.${a[2]}`;
        const sb = `${b[0]}.${b[1]}.${b[2]}`;
        const sc = `${c[0]}.${c[1]}.${c[2]}`;

        expect(isOpenCodeVersion(sa)).toBe(true);
        // Reflexivity
        expect(compareOpenCodeVersions(sa, sa)).toBe(0);
        // Matches numeric tuple oracle
        expect(Math.sign(compareOpenCodeVersions(sa, sb))).toBe(compareTuples(a, b));
        // Antisymmetry
        expect(Math.sign(compareOpenCodeVersions(sa, sb))).toBe(
          -Math.sign(compareOpenCodeVersions(sb, sa)),
        );
        // Transitivity
        if (compareOpenCodeVersions(sa, sb) <= 0 && compareOpenCodeVersions(sb, sc) <= 0) {
          expect(compareOpenCodeVersions(sa, sc)).toBeLessThanOrEqual(0);
        }
      }),
      { numRuns: Number(process.env.MBT_RUNS ?? 100) },
    );
  });

  // Pinned counterexamples from MBT audit: prerelease/4-part version strings and non-numeric comparator inputs.
  it("rejects prerelease or 4-part versions in parseOpenCodeVersionOutput and handles malformed comparator inputs safely", () => {
    expect(parseOpenCodeVersionOutput("1.2.3")).toBe("1.2.3");
    expect(parseOpenCodeVersionOutput("opencode v1.2.3\n")).toBe("1.2.3");
    expect(parseOpenCodeVersionOutput("1.2.3-beta.1")).toBeUndefined();
    expect(parseOpenCodeVersionOutput("1.2.3-rc.0")).toBeUndefined();
    expect(parseOpenCodeVersionOutput("1.2.3.4")).toBeUndefined();

    expect(() => compareOpenCodeVersions("1.2.3-beta.1", "1.2.3")).not.toThrow();
    expect(() => compareOpenCodeVersions("", "1.0.0")).not.toThrow();
    expect(() => compareOpenCodeVersions("v1.2.3", "1.2.3")).not.toThrow();
    expect(compareOpenCodeVersions("v1.2.3", "1.2.3")).toBe(0);
  });

  // Pinned counterexample from MBT-1: colliding normalized env var names ("MyGW", "mygw", "my-gw", "my_gw").
  it("pinned counterexample: colliding provider IDs keep distinct secret env vars without overwriting keys", () => {
    const ids = ["MyGW", "mygw", "my-gw", "my_gw"];
    const providers: CodexModelProviderSettings[] = ids.map((id, i) => ({
      id,
      name: `Provider ${i}`,
      baseUrl: `https://gw${i}.example.com/v1`,
      models: ["model-a"],
    }));
    const providerKeys = Object.fromEntries(ids.map((id, i) => [id, `sk-secret-${i}-${id}`]));
    const built = buildOpenCodeProviderConfig({ providers, providerKeys });
    expect(built).toBeDefined();

    const seenEnvVars = new Set<string>();
    for (const [i, id] of ids.entries()) {
      const cfg = built!.config.provider[id];
      expect(cfg).toBeDefined();
      const match = /^\{env:([A-Z0-9_]+)\}$/.exec(cfg!.options.apiKey ?? "");
      expect(match).not.toBeNull();
      const envVar = match![1]!;
      expect(seenEnvVars.has(envVar)).toBe(false);
      seenEnvVars.add(envVar);
      expect(built!.env[envVar]).toBe(`sk-secret-${i}-${id}`);
    }
  });

  // Pinned counterexample from MBT-2: prototype-property IDs must not throw or pollute Object.prototype.
  it("pinned counterexample: prototype-property provider and model IDs are handled safely", () => {
    const providers: CodexModelProviderSettings[] = [
      { id: "toString", name: "ToString", baseUrl: "https://p0.example.com/v1", models: ["toString", "__proto__"] },
      { id: "__proto__", name: "Proto", baseUrl: "https://p1.example.com/v1", models: ["constructor"] },
      { id: "constructor", name: "Ctor", baseUrl: "https://p2.example.com/v1", models: ["valueOf"] },
    ];
    const built = buildOpenCodeProviderConfig({ providers, providerKeys: {} });
    expect(built).toBeDefined();
    expect(built!.providerCount).toBe(3);
    expect(Object.getPrototypeOf(built!.config.provider)).toBe(Object.prototype);
    expect(Object.hasOwn(built!.config.provider, "__proto__")).toBe(true);
    const toStringEntry = Object.getOwnPropertyDescriptor(built!.config.provider, "toString")?.value as
      | { options?: { apiKey?: string } }
      | undefined;
    expect(toStringEntry?.options?.apiKey).toBeUndefined();
  });

  it("property: buildOpenCodeProviderConfig never leaks secrets, never collides env vars, and enforces Chat Completions + reasoning_content", () => {
    const providerEntryArb = fc.record({
      id: providerIdArb,
      name: fc.string({ minLength: 1, maxLength: 24 }),
      host: hostArb,
      models: fc.array(modelIdArb, { minLength: 1, maxLength: 4 }),
      secret: fc.option(secretArb, { nil: undefined }),
    });

    const vaultEntryArb = fc.record({
      id: fc.stringMatching(/^vk-[a-z0-9]{4,10}$/),
      name: fc.string({ minLength: 1, maxLength: 20 }),
      provider: fc.constantFrom<"mathos" | "openrouter" | "custom">("mathos", "openrouter", "custom"),
      host: hostArb,
      allowed: fc.boolean(),
      secret: secretArb,
    });

    fc.assert(
      fc.property(
        fc.array(providerEntryArb, { minLength: 0, maxLength: 5 }),
        fc.array(vaultEntryArb, { minLength: 0, maxLength: 3 }),
        (rawProviders, rawVault) => {
          const providers: CodexModelProviderSettings[] = rawProviders.map((entry) => ({
            id: entry.id,
            name: entry.name,
            baseUrl: `https://${entry.host}/v1`,
            models: entry.models,
          }));
          const providerKeys: Record<string, string | undefined> = {};
          const expectedSecretByProviderId = new Map<string, string>();
          const allSecrets: string[] = [];
          for (const entry of rawProviders) {
            if (entry.secret) {
              Object.defineProperty(providerKeys, entry.id, {
                value: entry.secret,
                enumerable: true,
                writable: true,
                configurable: true,
              });
              expectedSecretByProviderId.set(entry.id, entry.secret);
              allSecrets.push(entry.secret);
            }
          }
          const vaultEntries = rawVault.map((entry) => {
            allSecrets.push(entry.secret);
            const record: ApiKeyRecord = {
              id: entry.id,
              name: entry.name,
              provider: entry.provider,
              fingerprint: "sk-…0000",
              valueSha256Prefix: "01234567",
              ...(entry.provider === "custom" ? { baseUrl: `https://${entry.host}/v1` } : {}),
              allowedFeatures: entry.allowed ? ["codex_model_provider"] : ["decision_local"],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            };
            return { record, secret: entry.secret };
          });

          const built = buildOpenCodeProviderConfig({
            providers,
            providerKeys,
            vaultEntries,
          });

          if (!built) {
            expect(rawProviders.length).toBe(0);
            expect(rawVault.some((v) => v.allowed)).toBe(false);
            return;
          }

          const serializedConfig = JSON.stringify(built.config);
          for (const secret of allSecrets) {
            expect(serializedConfig).not.toContain(secret);
          }

          const usedEnvVars = new Set<string>();
          for (const [providerId, providerCfg] of Object.entries(built.config.provider)) {
            expect(providerCfg.npm).toBe(OPENCODE_OPENAI_COMPATIBLE_NPM);
            if (providerCfg.options.apiKey !== undefined) {
              const match = /^\{env:([A-Z0-9_]+)\}$/.exec(providerCfg.options.apiKey);
              expect(match).not.toBeNull();
              const envVar = match![1]!;
              expect(usedEnvVars.has(envVar)).toBe(false);
              usedEnvVars.add(envVar);
              expect(built.env[envVar]).toBeDefined();
              if (expectedSecretByProviderId.has(providerId)) {
                expect(built.env[envVar]).toBe(expectedSecretByProviderId.get(providerId));
              }
            }
            for (const modelCfg of Object.values(providerCfg.models)) {
              expect(modelCfg.tool_call).toBe(true);
              expect(modelCfg.reasoning).toBe(true);
              expect(modelCfg.interleaved).toEqual({ field: "reasoning_content" });
            }
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 60) },
    );
  });

  it("model: checkLatestOpenCodeRelease honors maxAgeMs=0 and invalidates cache on backward clock steps", async () => {
    type Step = {
      clockDelta: number;
      maxAgeMs: number;
      upstreamVersion: string;
    };
    const stepArb: fc.Arbitrary<Step> = fc.record({
      clockDelta: fc.integer({ min: -5_000, max: 10_000 }),
      maxAgeMs: fc.constantFrom(0, 1_000, 60_000),
      upstreamVersion: versionStringArb,
    });

    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 1, maxLength: 12, size: "max" }),
        async (steps) => {
          resetOpenCodeReleaseChecks();
          const platform: NodeJS.Platform = "darwin";
          const arch = "arm64";
          const pkg = opencodePlatformPackage(platform, arch)!;
          let currentTime = 50_000;
          let currentUpstream = "1.0.0";
          let fetchCount = 0;

          const fakeFetch = (async (input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (url.endsWith("/latest")) {
              fetchCount += 1;
              return new Response(JSON.stringify({ version: currentUpstream }), { status: 200 });
            }
            return new Response(
              JSON.stringify({
                version: currentUpstream,
                dist: {
                  tarball: `${OPENCODE_NPM_REGISTRY}/${pkg}/-/${pkg}-${currentUpstream}.tgz`,
                  integrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}`,
                },
              }),
              { status: 200 },
            );
          }) as typeof globalThis.fetch;

          let oracleCached: { version: string; checkedAt: number } | undefined;
          let oracleFetches = 0;

          for (const step of steps) {
            currentTime += step.clockDelta;
            currentUpstream = step.upstreamVersion;

            const shouldReuseCache = oracleCached !== undefined
              && step.maxAgeMs > 0
              && currentTime - oracleCached.checkedAt >= 0
              && currentTime - oracleCached.checkedAt < step.maxAgeMs;

            const result = await checkLatestOpenCodeRelease({
              rootDir: "/virtual/opencode-root",
              platform,
              arch,
              maxAgeMs: step.maxAgeMs,
              now: () => currentTime,
              fetch: fakeFetch,
            });

            if (shouldReuseCache) {
              expect(result.latestVersion).toBe(oracleCached!.version);
              expect(result.checkedAt).toBe(oracleCached!.checkedAt);
            } else {
              oracleFetches += 1;
              oracleCached = { version: currentUpstream, checkedAt: currentTime };
              expect(result.latestVersion).toBe(currentUpstream);
              expect(result.checkedAt).toBe(currentTime);
            }
            expect(fetchCount).toBe(oracleFetches);
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 25) },
    );
  });

  // Scaling regression from pwragent-scaling-audit: duplicate/covered vault endpoints must not fan out secret reads.
  it("scaling: readEligibleOpenCodeVaultEntries bounds secret reads to unique uncovered endpoints", async () => {
    const duplicateRecords: ApiKeyRecord[] = Array.from({ length: 100 }, (_, i) => ({
      id: `k-${i}`,
      name: `Gateway ${i}`,
      provider: "custom",
      baseUrl: i % 2 === 0 ? "https://api.refuseless.com/v1/" : "https://api.refuseless.com/v1",
      fingerprint: "sk-…0000",
      valueSha256Prefix: "01234567",
      allowedFeatures: ["codex_model_provider"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }));

    let secretReads = 0;
    const uncovered = await readEligibleOpenCodeVaultEntries({
      records: duplicateRecords,
      getSecret: async (slot) => {
        secretReads += 1;
        return `secret-for-${slot}`;
      },
    });
    expect(uncovered).toHaveLength(1);
    expect(secretReads).toBe(1);

    // When the endpoint is already covered by a configured provider, zero vault secrets are read.
    secretReads = 0;
    const alreadyCovered = await readEligibleOpenCodeVaultEntries({
      records: duplicateRecords,
      coveredBaseUrls: ["https://api.refuseless.com/v1"],
      getSecret: async (slot) => {
        secretReads += 1;
        return `secret-for-${slot}`;
      },
    });
    expect(alreadyCovered).toHaveLength(0);
    expect(secretReads).toBe(0);
  });

  // Scaling regression from pwragent-scaling-audit: colliding vault idSeeds allocate unique IDs & env vars in O(m).
  it("scaling: buildOpenCodeProviderConfig allocates 400 colliding vault idSeeds with unique IDs and env vars", () => {
    const vaultEntries = Array.from({ length: 400 }, (_, i) => ({
      record: {
        id: `v-${i}`,
        name: "Shared Gateway",
        provider: "custom" as const,
        baseUrl: `https://gw-${i}.example.com/v1`,
        fingerprint: "sk-…0000",
        valueSha256Prefix: "01234567",
        allowedFeatures: ["codex_model_provider" as const],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      secret: `sk-secret-value-${i}`,
    }));
    const built = buildOpenCodeProviderConfig({ providers: [], providerKeys: {}, vaultEntries });
    expect(built).toBeDefined();
    expect(built!.providerCount).toBe(400);
    expect(Object.keys(built!.env)).toHaveLength(400);
  });

  it("property: opencodeRuntimeView offers updateAvailable if and only if latestVersion > installed version", () => {
    fc.assert(
      fc.property(
        versionStringArb,
        fc.option(versionStringArb, { nil: undefined }),
        fc.boolean(),
        (installedVersion, latestVersion, enabled) => {
          const view = opencodeRuntimeView({
            runtime: {
              status: "installed",
              runtime: { command: "/managed/opencode", version: installedVersion },
            },
            ...(latestVersion ? { release: { latestVersion, checkedAt: 123 } } : {}),
            entry: { enabled, activeCommand: "/managed/opencode" },
          });
          expect(view.kind).toBe("installed");
          if (view.kind === "installed") {
            const expectedUpdate = latestVersion !== undefined
              && compareOpenCodeVersions(latestVersion, installedVersion) > 0;
            expect(view.updateAvailable).toBe(expectedUpdate);
            expect(view.inUse).toBe(enabled);
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 80) },
    );
  });
});
