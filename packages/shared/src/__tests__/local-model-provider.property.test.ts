import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  acpModelMayRunOnLocalProvider,
  acpModelRunsOnLocalProvider,
  isLocalCodexModelProvider,
  type CodexModelProviderSettings,
  type OpenCodeVaultProviderEndpoint,
} from "../codex-model-providers";
import { HELPER_MODEL_DEFINITIONS } from "../helper-models";

// Rule: helper work (thread titles, task monitors) must never run on a model
// a local server serves. Such a server answers one request at a time from one
// prompt cache: a helper there waits behind the thread's turn, then evicts the
// cache so the next turn reprocesses its whole prompt. Only OpenCode runs the
// operator's configured providers and standalone API-key vault entries,
// addressed as `<providerId>/<modelId>`. A vault entry cannot be declared
// local, so a loopback URL is what makes it local.

type Provider = Pick<CodexModelProviderSettings, "id" | "local" | "compatibility" | "baseUrl">;

const flint: Provider = { id: "flint", baseUrl: "http://127.0.0.1:18081/v1", local: true };
const remote: Provider = { id: "refuseless", baseUrl: "https://api.refuseless.com/v1" };
// An LM Studio server saved only as a `custom` API key with a loopback URL.
const lmStudioVault: OpenCodeVaultProviderEndpoint = { id: "lm-studio", baseUrl: "http://127.0.0.1:1234/v1" };
const remoteVault: OpenCodeVaultProviderEndpoint = { id: "openrouter", baseUrl: "https://openrouter.ai/api/v1" };

const BASE_URLS = [
  "http://127.0.0.1:18081/v1",
  "http://localhost:8080/v1",
  "http://[::1]:9000/v1",
  "https://api.refuseless.com/v1",
  "http://192.168.1.20:8000/v1",
] as const;

function oracleLoopback(baseUrl: string): boolean {
  const host = /^https?:\/\/(?:\[([^\]]+)\]|([^:/]+))/u.exec(baseUrl)?.slice(1).find(Boolean) ?? "";
  return host === "localhost" || host === "::1" || host.startsWith("127.");
}

/** Independent oracle: split on the first slash, look the id up, classify by URL host. */
function oracle(
  backend: string,
  model: string | undefined,
  providers: readonly Provider[],
  vaultProviders: readonly OpenCodeVaultProviderEndpoint[],
): boolean {
  if (backend !== "acp:opencode" || !model) return false;
  const match = /^\s*([^/]+?)\s*\/(.+)$/u.exec(model);
  if (!match || !match[2]?.trim()) return false;
  const providerId = match[1]!;
  if (providerId.toLowerCase() === "opencode") return false;
  const provider = providers.find((entry) => entry.id.trim() === providerId);
  if (provider) {
    if (provider.local === true || provider.compatibility === "bonsai") return true;
    return oracleLoopback(provider.baseUrl);
  }
  const vault = vaultProviders.find((entry) => entry.id === providerId);
  return vault !== undefined && oracleLoopback(vault.baseUrl);
}

const providerArb: fc.Arbitrary<Provider> = fc.record({
  id: fc.constantFrom("flint", "bonsai", "refuseless", "openrouter", "lan"),
  baseUrl: fc.constantFrom(...BASE_URLS),
  local: fc.option(fc.boolean(), { nil: undefined }),
  compatibility: fc.option(fc.constant("bonsai" as const), { nil: undefined }),
}, { requiredKeys: ["id", "baseUrl"] });

// Classification never gives a vault entry a configured provider's id.
const vaultProviderArb: fc.Arbitrary<OpenCodeVaultProviderEndpoint> = fc.record({
  id: fc.constantFrom("lm-studio", "ollama", "mathos"),
  baseUrl: fc.constantFrom(...BASE_URLS),
});

describe("acpModelRunsOnLocalProvider", () => {
  it("matches the oracle for any backend, model id, and provider list", () => {
    fc.assert(fc.property(
      fc.constantFrom("acp:opencode", "acp:grok", "acp:kimi", "codex", "claude"),
      fc.oneof(
        fc.constant(undefined),
        fc.tuple(
          fc.constantFrom(
            "flint", "bonsai", "refuseless", "openrouter", "lan", "lm-studio", "ollama", "mathos", "opencode", "missing",
          ),
          fc.constantFrom("flint", "glm-5", "big-pickle"),
        ).map(([provider, model]) => `${provider}/${model}`),
        fc.constantFrom("flint", "gpt-6-luna", "/flint", "flint/"),
      ),
      fc.array(providerArb, { maxLength: 6 }),
      // Default "small" sizing leaves the vault list mostly empty.
      fc.array(vaultProviderArb, { maxLength: 3, size: "max" }),
      (backend, model, providers, vaultProviders) => {
        expect(acpModelRunsOnLocalProvider({ backend, model, providers, vaultProviders })).toBe(
          oracle(backend, model, providers, vaultProviders),
        );
      },
    ));
  });

  // The property above reaches a vault-served model in under 1% of runs.
  it("classifies a vault-served model by its server's URL", () => {
    fc.assert(fc.property(
      fc.array(providerArb, { maxLength: 4 }),
      fc.array(vaultProviderArb, { minLength: 1, maxLength: 3 }),
      fc.nat(),
      fc.constantFrom("qwen3-coder", "glm-5"),
      (providers, vaultProviders, pick, modelId) => {
        const model = `${vaultProviders[pick % vaultProviders.length]!.id}/${modelId}`;
        expect(acpModelRunsOnLocalProvider({ backend: "acp:opencode", model, providers, vaultProviders })).toBe(
          oracle("acp:opencode", model, providers, vaultProviders),
        );
      },
    ));
  });

  // Counterexample: an LM Studio server saved only as a `custom` API key on
  // 127.0.0.1 got PwrAgent's title helper and task monitors.
  it("flags a model a loopback vault entry serves", () => {
    const providers = [remote];
    const vaultProviders = [lmStudioVault, remoteVault];
    expect(acpModelRunsOnLocalProvider({
      backend: "acp:opencode",
      model: "lm-studio/qwen3-coder",
      providers,
      vaultProviders,
    })).toBe(true);
    expect(acpModelRunsOnLocalProvider({
      backend: "acp:opencode",
      model: "openrouter/glm-5",
      providers,
      vaultProviders,
    })).toBe(false);
  });

  // Counterexample from a live session: PwrAgent's title helper opened a
  // second OpenCode session on Flint and evicted the thread's prompt cache.
  it("flags the Flint thread model and leaves remote models alone", () => {
    const providers = [flint, remote];
    const vaultProviders: OpenCodeVaultProviderEndpoint[] = [];
    const check = (backend: string, model: string) =>
      acpModelRunsOnLocalProvider({ backend, model, providers, vaultProviders });
    expect(check("acp:opencode", "flint/flint")).toBe(true);
    expect(check("acp:opencode", "refuseless/glm-5")).toBe(false);
    expect(check("acp:opencode", "opencode/big-pickle")).toBe(false);
    expect(check("acp:grok", "flint/flint")).toBe(false);
  });

  it("treats an unknown OpenCode model as local whenever any OpenCode provider is", () => {
    fc.assert(fc.property(
      fc.constantFrom("acp:opencode", "acp:grok"),
      fc.array(providerArb, { maxLength: 4 }),
      fc.array(vaultProviderArb, { maxLength: 3, size: "max" }),
      (backend, providers, vaultProviders) => {
        const expected = backend === "acp:opencode" && (
          providers.some((provider) => provider.local === true
            || provider.compatibility === "bonsai"
            || oracleLoopback(provider.baseUrl))
          || vaultProviders.some((entry) => oracleLoopback(entry.baseUrl))
        );
        expect(acpModelMayRunOnLocalProvider({ backend, model: undefined, providers, vaultProviders })).toBe(expected);
      },
    ));
  });

  it("treats an unknown model as local when only a loopback vault entry is local", () => {
    expect(acpModelMayRunOnLocalProvider({
      backend: "acp:opencode",
      model: undefined,
      providers: [remote],
      vaultProviders: [lmStudioVault],
    })).toBe(true);
    expect(acpModelMayRunOnLocalProvider({
      backend: "acp:opencode",
      model: undefined,
      providers: [remote],
      vaultProviders: [remoteVault],
    })).toBe(false);
  });

  it("treats a loopback server as local even when it is not declared local", () => {
    expect(isLocalCodexModelProvider({ baseUrl: "http://localhost:11434/v1" })).toBe(true);
    expect(isLocalCodexModelProvider({ baseUrl: "http://192.168.1.20:8000/v1" })).toBe(false);
    expect(isLocalCodexModelProvider({ baseUrl: "http://192.168.1.20:8000/v1", local: true })).toBe(true);
    // A gateway-managed Outpost proxy reached via a loopback TCP relay is remote unless explicitly marked local.
    expect(isLocalCodexModelProvider({
      baseUrl: "http://127.0.0.1:47830/ph_proxy_token/v1",
      managedByGateway: "pwr_m5_gateway",
    })).toBe(false);
    expect(isLocalCodexModelProvider({
      baseUrl: "http://127.0.0.1:47830/ph_proxy_token/v1",
      managedByGateway: "pwr_m5_gateway",
      local: true,
    })).toBe(true);
  });

  // OpenCode is the one backend that runs the operator's configured
  // providers, local ones included. No helper (Token Miser captures and
  // evaluation, titles, monitors on the Helper model) may choose it.
  it("offers no helper a backend that can run a local provider", () => {
    for (const helper of HELPER_MODEL_DEFINITIONS) {
      expect(helper.backends, helper.id).not.toContain("acp:opencode");
    }
  });
});
