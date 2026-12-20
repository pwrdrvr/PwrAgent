import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { ApiKeyRecord } from "@pwragent/shared/api-keys";
import {
  codexModelProviderApiKeyEnv,
  filterProvidersForHarness,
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
import { resolveOpenCodeRuntimeConfigWithNotice } from "../app-server/backend-registry-wiring";
import { buildPortableProviderProbeArgs } from "../codex-app-server/portable-provider-probe";
import {
  AcpBackendAdapter,
  filterOpenCodeLaunchpadOptions,
} from "../app-server/acp-backend-adapter";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import {
  buildOpenCodeCatalogSummary,
  buildOpenCodeProviderConfig,
  classifyOpenCodeVaultRecords,
  resolveOpenCodeRuntimeConfigFromSettings,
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
      "[[models.codex.providers]]",
      'id = "all_unknown"',
      'name = "All Unknown Harnesses"',
      'base_url = "https://unknown.example/v1"',
      'harnesses = ["future_harness_only"]',
      "",
    ].join("\n");

    const parsed = parseDesktopSettingsToml(legacyAndMalformedToml, CONFIG_PATH);
    const providers = parsed.models?.codex?.providers ?? [];
    expect(providers.map((provider) => [provider.id, provider.harnesses, resolveModelProviderHarnesses(provider)])).toEqual([
      ["legacy", undefined, ["codex", "opencode"]],
      ["malformed_scalar", undefined, ["codex", "opencode"]],
      ["malformed_empty", undefined, ["codex", "opencode"]],
      ["forward_compat", ["opencode"], ["opencode"]],
      ["all_unknown", undefined, ["codex", "opencode"]],
    ]);

    // Clearing harnesses back to default Both removes the harnesses field on write.
    const narrowedToml = applyTomlEdits("", desktopSettingsPatchToEdits({
      models: { codex: { providers: [{ id: "demo", name: "Demo", baseUrl: "https://demo.example/v1", harnesses: ["codex"] }] } },
    }));
    expect(narrowedToml).toContain('harnesses = ["codex"]');
    const clearedToml = applyTomlEdits(narrowedToml, desktopSettingsPatchToEdits({
      models: { codex: { providers: [{ id: "demo", name: "Demo", baseUrl: "https://demo.example/v1" }] } },
    }));
    expect(clearedToml).not.toContain("harnesses");
    expect(parseDesktopSettingsToml(clearedToml, CONFIG_PATH).models?.codex?.providers?.[0]?.harnesses).toBeUndefined();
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

  it("exhaustive policy matrix: harness isolation across vault classification, OpenCode config builder, and settings resolution", async () => {
    const boundKey: ApiKeyRecord = {
      id: "ak_bound00001",
      provider: "mathos",
      name: "MathOS Bound",
      fingerprint: "sk-…1111",
      valueSha256Prefix: "aaaaaaaa",
      allowedFeatures: ["codex_model_provider"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const unboundSameUrlKey: ApiKeyRecord = {
      id: "ak_free000002",
      provider: "mathos",
      name: "MathOS Unbound",
      fingerprint: "sk-…2222",
      valueSha256Prefix: "bbbbbbbb",
      allowedFeatures: ["codex_model_provider"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const harnessConfigs: Array<ModelProviderHarness[] | undefined> = [
      undefined,
      ["codex"],
      ["opencode"],
      ["codex", "opencode"],
    ];

    for (const harnesses of harnessConfigs) {
      const provider: CodexModelProviderSettings = {
        id: "mathos",
        name: "MathOS",
        baseUrl: "https://os.openmathmodel.org/v1",
        apiKeyId: boundKey.id,
        models: ["mathos-1"],
        discoverModels: false,
        ...(harnesses ? { harnesses } : {}),
      };
      const runsOnOpenCode = providerRunsOnHarness(provider, "opencode");

      // 1. classifyOpenCodeVaultRecords: bound key never leaks; unbound key at same URL is covered iff OpenCode-enabled.
      const classification = classifyOpenCodeVaultRecords({
        records: [boundKey, unboundSameUrlKey],
        coveredProviders: [provider],
      });
      expect(classification.kept.some((entry) => entry.record.id === boundKey.id)).toBe(false);
      if (runsOnOpenCode) {
        expect(classification.kept).toHaveLength(0);
        expect(classification.skipped).toEqual([
          { apiKeyName: "MathOS Unbound", reason: "covered", coveredBy: "OC MathOS" },
        ]);
      } else {
        expect(classification.kept).toHaveLength(1);
        expect(classification.kept[0]!.record.id).toBe(unboundSameUrlKey.id);
        // Must reserve the Codex-only provider's id ("mathos") so vault entry gets "mathos-2".
        expect(classification.kept[0]!.providerId).toBe("mathos-2");
        expect(classification.skipped).toEqual([]);
      }

      // 2. buildOpenCodeProviderConfig directly enforces boundKeyIds, takenIds, and deduplicates providers.
      const runtime = buildOpenCodeProviderConfig({
        providers: [provider, { ...provider }],
        providerKeys: { mathos: "sk-bound" },
        vaultEntries: [
          { record: boundKey, secret: "sk-bound" },
          { record: unboundSameUrlKey, secret: "sk-unbound" },
        ],
      });
      if (runsOnOpenCode) {
        expect(Object.keys(runtime?.config.provider ?? {})).toEqual(["mathos"]);
        expect(Object.values(runtime?.env ?? {})).toEqual(["sk-bound"]);
      } else {
        expect(Object.keys(runtime?.config.provider ?? {})).toEqual(["mathos-2"]);
        expect(Object.values(runtime?.env ?? {})).toEqual(["sk-unbound"]);
      }

      // 3. resolveOpenCodeRuntimeConfigFromSettings passes only OpenCode-enabled coveredBaseUrls.
      const receivedCoveredBaseUrls: string[][] = [];
      await resolveOpenCodeRuntimeConfigFromSettings({
        resolveCodexModelProviders: () => [provider],
        resolveCodexModelProviderKeys: async () => ({ mathos: "sk-bound" }),
        resolveEligibleOpenCodeVaultEntries: async (coveredBaseUrls) => {
          receivedCoveredBaseUrls.push([...(coveredBaseUrls ?? [])]);
          return [];
        },
      });
      expect(receivedCoveredBaseUrls).toEqual([runsOnOpenCode ? [provider.baseUrl] : []]);

      // 4. buildOpenCodeCatalogSummary reports excludedProviderIds iff !runsOnOpenCode.
      const summary = buildOpenCodeCatalogSummary({
        providers: [provider],
        codexCatalogStates: [],
        vaultRecords: [],
        readStandaloneState: () => ({ status: "pending" }),
      });
      expect(summary.excludedProviderIds).toEqual(runsOnOpenCode ? [] : ["mathos"]);
      expect(summary.openCodeModelProviders.map((entry) => entry.id)).toEqual(runsOnOpenCode ? ["mathos"] : []);
    }

    // Direct filterProvidersForHarness check across mixed providers.
    const mixed: CodexModelProviderSettings[] = [
      { id: "both", name: "Both", baseUrl: "https://both.example/v1" },
      { id: "codex-only", name: "Codex", baseUrl: "https://codex.example/v1", harnesses: ["codex"] },
      { id: "oc-only", name: "OC", baseUrl: "https://oc.example/v1", harnesses: ["opencode"] },
    ];
    expect(filterProvidersForHarness(mixed, "codex").map((p) => p.id)).toEqual(["both", "codex-only"]);
    expect(filterProvidersForHarness(mixed, "opencode").map((p) => p.id)).toEqual(["both", "oc-only"]);
  });

  it("does not resurrect a removed or replaced Outpost grant from cached ACP capabilities", () => {
    const cached = { models: [
      { id: "former/old", label: "Removed" },
      { id: "proxy/old", label: "Replaced" },
      { id: "manual/keep", label: "Configured manually" },
    ] };
    const current = filterOpenCodeLaunchpadOptions(cached, [], [
      { id: "proxy/new", label: "New", providerId: "proxy" },
    ], ["manual"]);
    expect(current?.models?.map((model) => model.id)).toEqual(["manual/keep", "proxy/new"]);
  });

  it("filterOpenCodeLaunchpadOptions and AcpBackendAdapter strip Codex-only models even when none remain", async () => {
    expect(filterOpenCodeLaunchpadOptions(undefined, ["mathos"])).toBeUndefined();
    const mixedOptions = {
      models: [
        { id: "opencode/big-pickle", label: "Big Pickle" },
        { id: "mathos/m1", label: "M1", providerId: "mathos" },
        { id: "other/m2", label: "M2" },
      ],
    };
    expect(filterOpenCodeLaunchpadOptions(mixedOptions, [])).toBe(mixedOptions);
    expect(filterOpenCodeLaunchpadOptions(mixedOptions, ["unrelated"])).toBe(mixedOptions);
    expect(filterOpenCodeLaunchpadOptions(mixedOptions, ["mathos", "other"])?.models?.map((m) => m.id)).toEqual([
      "opencode/big-pickle",
    ]);
    expect(
      filterOpenCodeLaunchpadOptions(
        { models: [{ id: "mathos/m1", label: "M1", providerId: "mathos" }] },
        ["mathos"],
      ),
    ).toBeUndefined();

    // Regression for Bug #1: describeInstalledBackends must NOT leak unfiltered
    // withStatus.launchpadOptions when all cached OpenCode models belong to excluded providers.
    const openCodeAgent: AcpInstalledAgentRecord = {
      backendId: "acp:opencode",
      registryId: "opencode",
      name: "OpenCode",
      version: "1.0.0",
      distributionKind: "binary",
      distributionSource: "local",
      installStatus: "installed",
      authStatus: "not-required",
      verificationStatus: "verified",
      allowlistRuleId: "opencode",
      installedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        models: {
          availableModels: [{ id: "mathos/m1", label: "MathOS/m1" }],
        },
      },
    };
    const adapter = new AcpBackendAdapter({
      captureStores: [],
      discoverLocalAcpAgents: async () => [openCodeAgent],
      acpAgentStore: {
        getInstalledAgent: (id) => (id === "acp:opencode" ? openCodeAgent : undefined),
        listInstalledAgents: () => [openCodeAgent],
        upsertInstalledAgent: () => undefined,
      },
      acpSessionStore: {
        getSession: () => undefined,
        listSessions: () => [],
        listBackendIds: () => [],
      },
      emit: async () => undefined,
      handleServerRequest: async () => ({}),
      resolveOpenCodeCatalogSummary: () => ({
        openCodeModelProviders: [],
        openCodeSkippedKeys: [],
        excludedProviderIds: ["mathos"],
      }),
    });
    try {
      const summaries = await adapter.describeInstalledBackends();
      const opencode = summaries.find((summary) => summary.kind === "acp:opencode");
      expect(opencode).toEqual(
        expect.objectContaining({
          kind: "acp:opencode",
          launchpadOptions: undefined,
        }),
      );
      expect(adapter.getLaunchpadOptions("acp:opencode")).toBeUndefined();
    } finally {
      await adapter.close();
    }
  });

  it("scaling: batch OpenCode provider discovery reads provider keys once instead of O(N) parallel reads", async () => {
    const providers: CodexModelProviderSettings[] = Array.from({ length: 8 }, (_, index) => ({
      id: `oc${index}`,
      name: `OpenCode ${index}`,
      baseUrl: `https://oc${index}.example/v1`,
      harnesses: ["opencode"],
      discoverModels: true,
    }));
    const resolveKeys = vi.fn(async () =>
      Object.fromEntries(providers.map((provider) => [provider.id, `sk-${provider.id}`])),
    );
    const fetchMock = vi.fn(async (url: string) => {
      const id = new URL(url).hostname.split(".")[0]!;
      return new Response(JSON.stringify({ data: [{ id: `${id}-model` }] }));
    });
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => providers,
      resolveKeys,
      fetch: fetchMock,
    });

    await catalog.discoverProviders(providers);
    expect(resolveKeys).toHaveBeenCalledTimes(1);
    expect(catalog.catalogStatesForProviders(providers).every((state) => state.status === "ready")).toBe(true);

    // Passing prefetched keys into resolveRuntimeProvider performs zero additional resolveKeys reads.
    const prefetched = await resolveKeys();
    resolveKeys.mockClear();
    catalog.invalidate();
    await Promise.all(providers.map((provider) => catalog.resolveRuntimeProvider(provider, prefetched)));
    expect(resolveKeys).toHaveBeenCalledTimes(0);
    expect(catalog.catalogStatesForProviders(providers).every((state) => state.status === "ready")).toBe(true);
  });

  it("portable-discovery probes keep base Codex provider config for every harness and skip OpenCode-only tests", async () => {
    const harnessChoices: ReadonlyArray<ModelProviderHarness[] | undefined> = [
      undefined,
      ["codex"],
      ["opencode"],
      ["codex", "opencode"],
    ];
    const discoveryModes: ReadonlyArray<"portable" | undefined> = [undefined, "portable"];

    for (const harnesses of harnessChoices) {
      for (const toolDiscovery of discoveryModes) {
        const provider: CodexModelProviderSettings = {
          id: "mathos",
          name: "MathOS",
          baseUrl: "https://api.mathos.example/v1",
          models: ["math-1"],
          ...(toolDiscovery ? { toolDiscovery } : {}),
          ...(harnesses ? { harnesses } : {}),
        };

        // Defense in depth: buildPortableProviderProbeArgs always retains the provider's base Codex table.
        const probeArgs = buildPortableProviderProbeArgs(provider, "sk-test", ["model_providers.mathos.base_url=\"http://127.0.0.1:9999/v1\""]);
        expect(probeArgs).toContain('model_providers.mathos.name="MathOS"');
        expect(probeArgs).toContain('model_providers.mathos.wire_api="responses"');
        expect(probeArgs).toContain("model_providers.mathos.requires_openai_auth=false");
        expect(probeArgs).toContain(`model_providers.mathos.env_key=${JSON.stringify(codexModelProviderApiKeyEnv("mathos"))}`);

        // CodexModelProviderCatalog.test() invokes verifyPortable iff the provider runs on Codex.
        const verifyPortable = vi.fn(async () => ({ requests: 3 }));
        const catalog = new CodexModelProviderCatalog({
          resolveProviders: () => [provider],
          resolveKeys: async () => ({ mathos: "sk-test" }),
          verifyPortable,
          fetch: async (url) => {
            if (url.endsWith("/models")) {
              return new Response(JSON.stringify({ data: [{ id: "math-1" }] }));
            }
            if (url.endsWith("/responses")) {
              // Plain /responses succeeds with a completed text message, while
              // native tool_search verification fails so autoVerifyPortable fires.
              return new Response(JSON.stringify({
                id: "resp_1",
                status: "completed",
                output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }],
              }));
            }
            if (url.endsWith("/chat/completions")) {
              return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
            }
            return new Response("not found", { status: 404 });
          },
        });
        const result = await catalog.test(provider, "sk-test");
        const runsOnCodex = providerRunsOnHarness(provider, "codex");
        if (runsOnCodex) {
          expect(verifyPortable).toHaveBeenCalledTimes(1);
          expect(result.portableDiscovery?.ok).toBe(true);
        } else {
          expect(verifyPortable).not.toHaveBeenCalled();
          expect(result.portableDiscovery).toBeUndefined();
        }
      }
    }
  });

  it("resolveOpenCodeRuntimeConfigWithNotice emits providerStatus/updated when OpenCode-only discovery settles", async () => {
    const ocOnly: CodexModelProviderSettings = {
      id: "oconly",
      name: "OpenCode Only",
      baseUrl: "https://oconly.example/v1",
      harnesses: ["opencode"],
      discoverModels: true,
    };
    const codexOnly: CodexModelProviderSettings = {
      id: "cxonly",
      name: "Codex Only",
      baseUrl: "https://cxonly.example/v1",
      harnesses: ["codex"],
      discoverModels: true,
    };
    let endpointUp = true;
    const fetchMock = vi.fn(async () =>
      endpointUp
        ? new Response(JSON.stringify({ data: [{ id: "oc-model-1" }] }))
        : new Response("down", { status: 503 }),
    );
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [ocOnly, codexOnly],
      resolveKeys: async () => ({ oconly: "sk-oc", cxonly: "sk-cx" }),
      fetch: fetchMock,
    });
    const emitProviderStatusUpdated = vi.fn(async () => undefined);

    // Cold start: state transitions pending -> ready, emitting once.
    expect(catalog.catalogStatesForProviders([ocOnly])[0]?.status).toBe("pending");
    await resolveOpenCodeRuntimeConfigWithNotice({
      resolveCodexModelProviders: () => [ocOnly, codexOnly],
      resolveCodexModelProviderKeys: async () => ({ oconly: "sk-oc", cxonly: "sk-cx" }),
      catalog,
      emitProviderStatusUpdated,
    });
    expect(catalog.catalogStatesForProviders([ocOnly])[0]?.status).toBe("ready");
    expect(emitProviderStatusUpdated).toHaveBeenCalledTimes(1);

    // Second cached read: state unchanged, emits nothing.
    await resolveOpenCodeRuntimeConfigWithNotice({
      resolveCodexModelProviders: () => [ocOnly, codexOnly],
      resolveCodexModelProviderKeys: async () => ({ oconly: "sk-oc", cxonly: "sk-cx" }),
      catalog,
      emitProviderStatusUpdated,
    });
    expect(emitProviderStatusUpdated).toHaveBeenCalledTimes(1);

    // Invalidate and fail discovery: pending -> unavailable also emits once.
    catalog.invalidate();
    endpointUp = false;
    await resolveOpenCodeRuntimeConfigWithNotice({
      resolveCodexModelProviders: () => [ocOnly, codexOnly],
      resolveCodexModelProviderKeys: async () => ({ oconly: "sk-oc", cxonly: "sk-cx" }),
      catalog,
      emitProviderStatusUpdated,
    });
    expect(catalog.catalogStatesForProviders([ocOnly])[0]?.status).toBe("unavailable");
    expect(emitProviderStatusUpdated).toHaveBeenCalledTimes(2);

    // Codex-only providers alone trigger neither discovery nor notification.
    catalog.invalidate();
    fetchMock.mockClear();
    await resolveOpenCodeRuntimeConfigWithNotice({
      resolveCodexModelProviders: () => [codexOnly],
      resolveCodexModelProviderKeys: async () => ({ cxonly: "sk-cx" }),
      catalog,
      emitProviderStatusUpdated,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(emitProviderStatusUpdated).toHaveBeenCalledTimes(2);
  });
});
