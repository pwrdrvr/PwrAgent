import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  providerRunsOnHarness,
  resolveModelProviderHarnesses,
  type CodexModelProviderSettings,
  type ModelProviderHarness,
} from "@pwragent/shared/codex-model-providers";
import {
  buildProviderPickerEntries,
  type ProviderPickerBackend,
} from "@pwragent/shared/provider-picker";
import {
  desktopSettingsPatchToEdits,
  parseDesktopSettingsToml,
} from "../settings/desktop-config";
import { applyTomlEdits } from "../settings/toml-editor";
import { buildCodexClientArgs } from "../app-server/codex-thread-config";
import { CodexModelProviderCatalog } from "../app-server/codex-model-provider-catalog";
import { filterOpenCodeLaunchpadOptions } from "../app-server/acp-backend-adapter";
import {
  buildOpenCodeCatalogSummary,
  buildOpenCodeProviderConfig,
} from "../acp/opencode-provider-config";

const CONFIG_PATH = "/virtual/config.toml";

const providerSpecArb = fc.record({
  id: fc.stringMatching(/^prov[a-z0-9]{1,8}$/),
  name: fc.constantFrom("Alpha", "Beta", "Gamma", "Delta", "Epsilon"),
  baseUrl: fc.constantFrom(
    "https://alpha.example/v1",
    "https://beta.example/v1",
    "https://gamma.example/v1",
    "http://127.0.0.1:8080/v1",
  ),
  harnesses: fc.constantFrom<ModelProviderHarness[] | undefined>(
    undefined,
    ["codex"],
    ["opencode"],
    ["codex", "opencode"],
  ),
  model: fc.constantFrom("model-a", "model-b", "model-c"),
});

describe("per-provider harnesses config round-trip and exposure properties", () => {
  it("property: config TOML round-trips harnesses, preserves comments, and falls back when omitted", () => {
    const initialToml = [
      "# User profile comment",
      "[general]",
      'theme = "dark"',
      "",
    ].join("\n");

    fc.assert(
      fc.property(
        fc.uniqueArray(providerSpecArb, { selector: (entry) => entry.id, minLength: 1, maxLength: 6 }),
        (specs) => {
          const providers: CodexModelProviderSettings[] = specs.map((spec) => ({
            id: spec.id,
            name: spec.name,
            baseUrl: spec.baseUrl,
            models: [spec.model],
            discoverModels: false,
            ...(spec.harnesses ? { harnesses: spec.harnesses } : {}),
          }));
          const edits = desktopSettingsPatchToEdits(
            { models: { codex: { providers } } },
          );
          const written = applyTomlEdits(initialToml, edits);
          expect(written).toContain("# User profile comment");
          expect(written).toContain('theme = "dark"');

          const parsed = parseDesktopSettingsToml(written, CONFIG_PATH);
          const reloaded = parsed.models?.codex?.providers ?? [];
          expect(reloaded).toHaveLength(providers.length);
          for (let i = 0; i < providers.length; i += 1) {
            const expected = providers[i]!;
            const actual = reloaded[i]!;
            expect(actual.id).toBe(expected.id);
            expect(actual.harnesses).toEqual(expected.harnesses);
            expect(resolveModelProviderHarnesses(actual)).toEqual(
              expected.harnesses ?? ["codex", "opencode"],
            );
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("example: config reader falls back to both harnesses when omitted or malformed without dropping providers", () => {
    const legacyAndMalformedToml = [
      "# Keep unrelated comments intact",
      "[[models.codex.providers]]",
      'id = "legacy"',
      'name = "Legacy Provider"',
      'base_url = "https://legacy.example/v1"',
      "",
      "[[models.codex.providers]]",
      'id = "malformed_scalar"',
      'name = "Malformed Scalar"',
      'base_url = "https://scalar.example/v1"',
      'harnesses = "opencode"',
      "",
      "[[models.codex.providers]]",
      'id = "malformed_empty"',
      'name = "Malformed Empty"',
      'base_url = "https://empty.example/v1"',
      "harnesses = []",
      "",
      "[[models.codex.providers]]",
      'id = "forward_compat"',
      'name = "Forward Compatible"',
      'base_url = "https://forward.example/v1"',
      'harnesses = ["opencode", "future_harness"]',
      "",
    ].join("\n");

    const parsed = parseDesktopSettingsToml(legacyAndMalformedToml, CONFIG_PATH);
    const providers = parsed.models?.codex?.providers ?? [];
    expect(providers.map((provider) => [provider.id, provider.harnesses, resolveModelProviderHarnesses(provider)])).toEqual([
      ["legacy", undefined, ["codex", "opencode"]],
      ["malformed_scalar", undefined, ["codex", "opencode"]],
      ["malformed_empty", undefined, ["codex", "opencode"]],
      ["forward_compat", ["opencode"], ["opencode"]],
    ]);
  });

  it("property: Codex and OpenCode runtimes, catalogs, and pickers expose only providers enabled for each harness", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(providerSpecArb, { selector: (entry) => entry.id, minLength: 1, maxLength: 6 }),
        async (specs) => {
          const providers: CodexModelProviderSettings[] = specs.map((spec) => ({
            id: spec.id,
            name: spec.name,
            baseUrl: spec.baseUrl,
            models: [spec.model],
            discoverModels: false,
            ...(spec.harnesses ? { harnesses: spec.harnesses } : {}),
          }));
          const expectedCodexIds = providers
            .filter((provider) => providerRunsOnHarness(provider, "codex"))
            .map((provider) => provider.id);
          const expectedOpenCodeIds = providers
            .filter((provider) => providerRunsOnHarness(provider, "opencode"))
            .map((provider) => provider.id);

          // 1. Codex catalog + CLI args
          const catalog = new CodexModelProviderCatalog({
            resolveProviders: () => providers,
            resolveKeys: async () => ({}),
          });
          const codexModels = await catalog.listModelOptions();
          const codexKnown = catalog.knownCatalog();
          const codexStates = catalog.catalogStates();
          const codexArgs = buildCodexClientArgs(undefined, [], providers);

          expect(codexStates.map((state) => state.id)).toEqual(expectedCodexIds);
          expect(codexKnown.states.map((state) => state.id)).toEqual(expectedCodexIds);
          expect(codexModels.map((model) => model.providerId)).toEqual(expectedCodexIds);
          for (const provider of providers) {
            const inArgs = codexArgs.some((arg) => arg.startsWith(`model_providers.${provider.id}.`));
            expect(inArgs).toBe(expectedCodexIds.includes(provider.id));
          }

          // 2. OpenCode runtime config + catalog summary + stale launchpad filtering
          const providerKeys = Object.fromEntries(providers.map((provider) => [provider.id, `sk-${provider.id}`]));
          const openCodeRuntime = buildOpenCodeProviderConfig({ providers, providerKeys });
          const openCodeSummary = buildOpenCodeCatalogSummary({
            providers,
            codexCatalogStates: catalog.catalogStatesForProviders(providers),
            vaultRecords: [],
            readStandaloneState: () => ({ status: "pending" }),
          });

          expect(Object.keys(openCodeRuntime?.config.provider ?? {})).toEqual(expectedOpenCodeIds);
          expect(openCodeSummary.openCodeModelProviders.map((entry) => entry.id)).toEqual(expectedOpenCodeIds);
          for (const provider of providers) {
            const hasEnvKey = Object.values(openCodeRuntime?.env ?? {}).includes(`sk-${provider.id}`);
            expect(hasEnvKey).toBe(expectedOpenCodeIds.includes(provider.id));
          }

          // Simulate stale cached OpenCode launchpad models containing all providers before filtering.
          const staleOpenCodeLaunchpad = {
            models: [
              { id: "opencode/big-pickle", label: "Big Pickle" },
              ...providers.map((provider) => ({
                id: `${provider.id}/${provider.models![0]}`,
                label: provider.models![0],
                providerId: provider.id,
                providerLabel: `OC ${provider.name}`,
              })),
            ],
          };
          const filteredOpenCodeLaunchpad = filterOpenCodeLaunchpadOptions(
            staleOpenCodeLaunchpad,
            openCodeSummary.excludedProviderIds,
          );

          // 3. Picker entries for Codex and OpenCode
          const backends: ProviderPickerBackend[] = [
            {
              kind: "codex",
              launchpadOptions: { models: [{ id: "gpt-5.4" }, ...codexModels] },
              codexModelProviders: codexStates,
            },
            {
              kind: "acp:opencode",
              launchpadOptions: filteredOpenCodeLaunchpad,
              openCodeModelProviders: openCodeSummary.openCodeModelProviders,
            },
          ];
          const entries = buildProviderPickerEntries(backends);
          const codexPickerIds = entries
            .filter((entry) => entry.codexModelProviderId)
            .map((entry) => entry.codexModelProviderId);
          const openCodePickerIds = entries
            .filter((entry) => entry.openCodeProviderId)
            .map((entry) => entry.openCodeProviderId);

          expect(codexPickerIds).toEqual(expectedCodexIds);
          expect(openCodePickerIds).toEqual(expectedOpenCodeIds);
        },
      ),
      { numRuns: 50 },
    );
  });
});
