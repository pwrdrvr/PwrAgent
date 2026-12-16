import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  acpModelRunsOnLocalProvider,
  type CodexModelProviderSettings,
} from "@pwragent/shared/codex-model-providers";
import {
  resolveOpenCodeRuntimeConfigFromSettings,
  type OpenCodeRuntimeConfig,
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

const scenarioArb = fc.record({
  providers: fc.subarray(["flint", "bonsai", "refuseless", "lan"], { minLength: 1 })
    .chain((ids) => fc.tuple(...ids.map(providerArb))),
  probe: fc.dictionary(
    fc.constantFrom(...LOOPBACK, ...REMOTE),
    fc.constantFrom<ProbeAnswer>(32_768, 65_536, 8_192, "none", "refused"),
  ),
});

type Scenario = { providers: CodexModelProviderSettings[]; probe: Partial<Record<string, ProbeAnswer>> };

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
  const settings = await resolveOpenCodeRuntimeConfigFromSettings({
    resolveCodexModelProviders: () => scenario.providers,
    resolveCodexModelProviderKeys: async () => ({}),
  }, { probeLocalContextWindow });
  const threads = await resolveOpenCodeRuntimeConfigWithNotice({
    resolveCodexModelProviders: () => scenario.providers,
    resolveCodexModelProviderKeys: async () => ({}),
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
  let anyLocal = false;
  for (const [providerId, entry] of Object.entries(config?.provider ?? {})) {
    for (const modelId of Object.keys(entry.models)) {
      const local = acpModelRunsOnLocalProvider({
        backend: "acp:opencode",
        model: `${providerId}/${modelId}`,
        providers: scenario.providers,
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

  it("agrees across both resolvers and with the local-model predicate", async () => {
    await fc.assert(fc.asyncProperty(scenarioArb, replay), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });
});
