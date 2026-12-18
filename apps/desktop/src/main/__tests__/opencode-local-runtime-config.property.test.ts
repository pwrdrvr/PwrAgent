import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ApiKeyRecord } from "@pwragent/shared/api-keys";
import {
  acpModelRunsOnLocalProvider,
  type CodexModelProviderSettings,
} from "@pwragent/shared/codex-model-providers";
import {
  classifyOpenCodeVaultProviderEndpoints,
  classifyOpenCodeVaultRecords,
  resolveOpenCodeRuntimeConfigFromSettings,
  type OpenCodeRuntimeConfig,
  type OpenCodeVaultProviderInput,
} from "../acp/opencode-provider-config";
import { resolveOpenCodeRuntimeConfigWithNotice } from "../app-server/backend-registry-wiring";

// Rules for a local provider running on OpenCode:
//  1. Both resolvers that build OpenCode's config (Settings' and the one that
//     launches OpenCode for threads) size local models the same way, from
//     the window the server reports. Counterexample: the thread resolver
//     ignored the /props probe, so threads always got the 65,536 default.
//  2. The staged config and acpModelRunsOnLocalProvider agree: a model the
//     predicate calls local has a context limit and its process has
//     OpenCode's title agent off; with no local model, the agent stays on.
//     Standalone `custom` vault entries count: a loopback one is local.

type ProbeAnswer = number | "none" | "refused";

const LOOPBACK = ["http://127.0.0.1:18081/v1", "http://localhost:11434/v1"] as const;
const REMOTE = ["https://api.refuseless.com/v1", "http://192.168.1.20:8000/v1"] as const;

const providerArb = (id: string): fc.Arbitrary<CodexModelProviderSettings> => fc.record({
  id: fc.constant(id),
  name: fc.constant(id.toUpperCase()),
  baseUrl: fc.constantFrom(...LOOPBACK, ...REMOTE),
  local: fc.option(fc.boolean(), { nil: undefined }),
  harnesses: fc.option(fc.constantFrom<("opencode" | "codex")[]>(["opencode"], ["codex"], ["codex", "opencode"]), { nil: undefined }),
  contextWindowCap: fc.option(fc.constantFrom(16_384, 131_072), { nil: undefined }),
  models: fc.subarray(["alpha", "beta"], { minLength: 1 }),
  modelMetadata: fc.option(
    fc.constant([{ id: "alpha", contextWindow: 200_000 }]),
    { nil: undefined },
  ),
}, { requiredKeys: ["id", "name", "baseUrl", "models"] });

const VAULT_LOOPBACK = "http://127.0.0.1:1234/v1";
const VAULT_REMOTE = "https://gateway.example.com/v1";

function vaultRecord(id: string, baseUrl: string): ApiKeyRecord {
  return {
    id,
    provider: "custom",
    name: id,
    baseUrl,
    fingerprint: "sk-…1234",
    valueSha256Prefix: "abcdef12",
    allowedFeatures: ["codex_model_provider"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

const vaultRecordsArb = fc.subarray(["lm-studio", "gateway"]).chain((ids) => fc.tuple(
  // A vault URL may repeat a configured provider's, which then covers it.
  ...ids.map((id) => fc.constantFrom(VAULT_LOOPBACK, VAULT_REMOTE, LOOPBACK[0]).map((url) => vaultRecord(id, url))),
));

const scenarioArb = fc.record({
  providers: fc.subarray(["flint", "bonsai", "refuseless", "lan"], { minLength: 1 })
    .chain((ids) => fc.tuple(...ids.map(providerArb))),
  vaultRecords: vaultRecordsArb,
  probe: fc.dictionary(
    fc.constantFrom(...LOOPBACK, ...REMOTE, VAULT_LOOPBACK, VAULT_REMOTE),
    fc.constantFrom<ProbeAnswer>(32_768, 65_536, 8_192, "none", "refused"),
  ),
});

type Scenario = {
  providers: CodexModelProviderSettings[];
  vaultRecords?: ApiKeyRecord[];
  probe: Partial<Record<string, ProbeAnswer>>;
};

/** What the settings service hands the resolvers: classified, with secrets and discovered models. */
function vaultEntriesFor(scenario: Scenario): OpenCodeVaultProviderInput[] {
  return classifyOpenCodeVaultRecords({
    records: scenario.vaultRecords ?? [],
    coveredProviders: scenario.providers,
  }).kept.map((entry) => ({
    record: entry.record,
    secret: `sk-${entry.providerId}`,
    providerId: entry.providerId,
    discoveredModels: [{ id: "qwen3-coder" }],
  }));
}

function probeFor(scenario: Scenario) {
  return async (baseUrl: string): Promise<number | undefined> => {
    const answer = scenario.probe[baseUrl];
    if (answer === "refused") throw new Error("ECONNREFUSED");
    return typeof answer === "number" ? answer : undefined;
  };
}

// A catalog with nothing discovered: the resolver passes providers through.
const passThroughCatalog = {
  catalogStatesForProviders: () => [],
  resolveRuntimeProvider: async (provider: CodexModelProviderSettings) => provider,
  standaloneCatalogState: () => ({ status: "ready" as const, discoveredCount: 0 }),
  discoverStandaloneEndpointModels: async () => [],
};

async function resolveBoth(scenario: Scenario): Promise<{
  settings: OpenCodeRuntimeConfig | undefined;
  threads: OpenCodeRuntimeConfig | undefined;
}> {
  const probeLocalContextWindow = probeFor(scenario);
  const resolveEligibleOpenCodeVaultEntries = async () => vaultEntriesFor(scenario);
  const settings = await resolveOpenCodeRuntimeConfigFromSettings({
    resolveCodexModelProviders: () => scenario.providers,
    resolveCodexModelProviderKeys: async () => ({}),
    resolveEligibleOpenCodeVaultEntries,
  }, { probeLocalContextWindow });
  const threads = await resolveOpenCodeRuntimeConfigWithNotice({
    resolveCodexModelProviders: () => scenario.providers,
    resolveCodexModelProviderKeys: async () => ({}),
    resolveEligibleOpenCodeVaultEntries,
    catalog: passThroughCatalog as unknown as Parameters<typeof resolveOpenCodeRuntimeConfigWithNotice>[0]["catalog"],
    emitProviderStatusUpdated: async () => undefined,
    probeLocalContextWindow,
  });
  return { settings, threads };
}

async function replay(scenario: Scenario): Promise<void> {
  const { settings, threads } = await resolveBoth(scenario);
  expect(threads?.config).toEqual(settings?.config);

  const config = threads?.config;
  // What the title helper and task monitors read for the same settings.
  const vaultProviders = classifyOpenCodeVaultProviderEndpoints({
    records: scenario.vaultRecords ?? [],
    coveredProviders: scenario.providers,
  });
  let anyLocal = false;
  for (const [providerId, entry] of Object.entries(config?.provider ?? {})) {
    for (const modelId of Object.keys(entry.models)) {
      const local = acpModelRunsOnLocalProvider({
        backend: "acp:opencode",
        model: `${providerId}/${modelId}`,
        providers: scenario.providers,
        vaultProviders,
      });
      if (!local) continue;
      anyLocal = true;
      expect({ model: `${providerId}/${modelId}`, limit: entry.models[modelId]?.limit !== undefined })
        .toEqual({ model: `${providerId}/${modelId}`, limit: true });
    }
  }
  expect({ anyLocal, titleOff: config?.agent?.title?.disable === true })
    .toEqual({ anyLocal, titleOff: anyLocal });
}

const flint: CodexModelProviderSettings = {
  id: "flint",
  name: "Flint",
  baseUrl: "http://127.0.0.1:18081/v1",
  local: true,
  models: ["flint"],
};

describe("OpenCode config for local providers", () => {
  // Counterexample: Flint serves 32,768 tokens per slot. Settings sized it
  // from /props; the config OpenCode launched for threads said 65,536.
  it("sizes a local model from /props on the thread path too", async () => {
    const { threads } = await resolveBoth({
      providers: [flint],
      probe: { "http://127.0.0.1:18081/v1": 32_768 },
    });
    expect(threads?.config.provider.flint?.models.flint?.limit?.context).toBe(32_768);
  });

  // Counterexample: an LM Studio server saved only as a loopback `custom` API
  // key got no context limit, OpenCode's title agent stayed on, and the
  // predicate called its model remote.
  it("treats a loopback vault entry as local on both paths", async () => {
    const scenario: Scenario = {
      providers: [{ id: "refuseless", name: "Refuseless", baseUrl: "https://api.refuseless.com/v1", models: ["glm-5"] }],
      vaultRecords: [vaultRecord("lm-studio", VAULT_LOOPBACK)],
      probe: { [VAULT_LOOPBACK]: 32_768 },
    };
    const { threads } = await resolveBoth(scenario);
    expect(threads?.config.provider["lm-studio"]?.models["qwen3-coder"]?.limit?.context).toBe(32_768);
    await replay(scenario);
  });

  // Work bound: one /props request per unsized local provider per resolve,
  // however many models it serves; remote and capped providers get none.
  it("asks each unsized local server once per resolve", async () => {
    const calls: string[] = [];
    const providers: CodexModelProviderSettings[] = [
      { ...flint, models: ["flint", "flint-mini", "flint-max"] },
      { ...flint, id: "capped", baseUrl: "http://127.0.0.1:18082/v1", contextWindowCap: 16_384 },
      { id: "refuseless", name: "Refuseless", baseUrl: "https://api.refuseless.com/v1", models: ["glm-5"] },
    ];
    await resolveOpenCodeRuntimeConfigWithNotice({
      resolveCodexModelProviders: () => providers,
      resolveCodexModelProviderKeys: async () => ({}),
      catalog: passThroughCatalog as unknown as Parameters<typeof resolveOpenCodeRuntimeConfigWithNotice>[0]["catalog"],
      emitProviderStatusUpdated: async () => undefined,
      probeLocalContextWindow: async (baseUrl) => {
        calls.push(baseUrl);
        return 32_768;
      },
    });
    expect(calls).toEqual(["http://127.0.0.1:18081/v1"]);
  });

  // Work bound for standalone keys: one /props request per loopback vault
  // server per resolve, however many models it lists; remote keys and keys
  // covered by a configured provider get none.
  it("asks each loopback vault server once per resolve", async () => {
    const calls: string[] = [];
    const providers: CodexModelProviderSettings[] = [{ ...flint, contextWindowCap: 16_384 }];
    const scenario: Scenario = {
      providers,
      vaultRecords: [
        vaultRecord("lm-studio", VAULT_LOOPBACK),
        vaultRecord("gateway", VAULT_REMOTE),
        vaultRecord("flint-key", flint.baseUrl),
      ],
      probe: {},
    };
    const entries = vaultEntriesFor(scenario).map((entry) => ({
      ...entry,
      discoveredModels: [{ id: "qwen3-coder" }, { id: "qwen3-mini" }, { id: "glm-5" }],
    }));
    await resolveOpenCodeRuntimeConfigWithNotice({
      resolveCodexModelProviders: () => providers,
      resolveCodexModelProviderKeys: async () => ({}),
      resolveEligibleOpenCodeVaultEntries: async () => entries,
      catalog: passThroughCatalog as unknown as Parameters<typeof resolveOpenCodeRuntimeConfigWithNotice>[0]["catalog"],
      emitProviderStatusUpdated: async () => undefined,
      probeLocalContextWindow: async (baseUrl) => {
        calls.push(baseUrl);
        return 32_768;
      },
    });
    expect(calls).toEqual([VAULT_LOOPBACK]);
  });

  it("agrees across both resolvers and with the local-model predicate", async () => {
    await fc.assert(fc.asyncProperty(scenarioArb, replay), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });
});
