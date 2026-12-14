import fc from "fast-check";
import type { ApiKeyRecord } from "@pwragent/shared/api-keys";
import type { CodexModelProviderSettings } from "@pwragent/shared/codex-model-providers";
import { describe, expect, it } from "vitest";
import { compareOpenCodeVersions } from "../../shared/opencode-setup";
import {
  buildOpenCodeProviderConfig,
  OPENCODE_OPENAI_COMPATIBLE_NPM,
} from "../acp/opencode-provider-config";
import { isOpenCodeVersion } from "../acp/opencode-managed-runtime";
import { opencodeRuntimeView } from "../../renderer/src/features/settings/opencode-runtime-view";

const versionTupleArb = fc.tuple(
  fc.integer({ min: 0, max: 50 }),
  fc.integer({ min: 0, max: 50 }),
  fc.integer({ min: 0, max: 50 }),
);

const versionStringArb = versionTupleArb.map(([maj, min, pat]) => `${maj}.${min}.${pat}`);

const providerIdArb = fc
  .stringMatching(/^[a-z][a-z0-9-]{1,16}$/)
  .filter((id) => id !== "openai");

const hostArb = fc.stringMatching(/^[a-z][a-z0-9-]{1,12}\.(example\.com|test\.invalid)$/);

const modelIdArb = fc.stringMatching(/^[a-z0-9][a-z0-9._/-]{1,24}$/);

// Use distinctive high-entropy-shaped secrets that cannot collide with URLs or model IDs.
const secretArb = fc.stringMatching(/^sk-secret-[A-Za-z0-9]{12,24}$/);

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
      { numRuns: 100 },
    );
  });

  it("property: buildOpenCodeProviderConfig never leaks any secret into config JSON and enforces Chat Completions + reasoning_content", () => {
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
        fc.array(providerEntryArb, { minLength: 0, maxLength: 4 }),
        fc.array(vaultEntryArb, { minLength: 0, maxLength: 3 }),
        (rawProviders, rawVault) => {
          const providers: CodexModelProviderSettings[] = rawProviders.map((entry) => ({
            id: entry.id,
            name: entry.name,
            baseUrl: `https://${entry.host}/v1`,
            models: entry.models,
          }));
          const providerKeys: Record<string, string | undefined> = {};
          const allSecrets: string[] = [];
          for (const entry of rawProviders) {
            if (entry.secret) {
              providerKeys[entry.id] = entry.secret;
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

          for (const providerCfg of Object.values(built.config.provider)) {
            expect(providerCfg.npm).toBe(OPENCODE_OPENAI_COMPATIBLE_NPM);
            if (providerCfg.options.apiKey !== undefined) {
              const match = /^\{env:([A-Z0-9_]+)\}$/.exec(providerCfg.options.apiKey);
              expect(match).not.toBeNull();
              expect(built.env[match![1]!]).toBeDefined();
            }
            for (const modelCfg of Object.values(providerCfg.models)) {
              expect(modelCfg.tool_call).toBe(true);
              expect(modelCfg.reasoning).toBe(true);
              expect(modelCfg.interleaved).toEqual({ field: "reasoning_content" });
            }
          }
        },
      ),
      { numRuns: 60 },
    );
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
      { numRuns: 80 },
    );
  });
});
