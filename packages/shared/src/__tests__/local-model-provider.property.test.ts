import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  acpModelRunsOnLocalProvider,
  isLocalCodexModelProvider,
  type CodexModelProviderSettings,
} from "../codex-model-providers";
import { HELPER_MODEL_DEFINITIONS } from "../helper-models";

// Rule: helper work (thread titles, task monitors) must never run on a model
// a local server serves. Such a server answers one request at a time from one
// prompt cache: a helper there waits behind the thread's turn, then evicts the
// cache so the next turn reprocesses its whole prompt. Only OpenCode runs the
// operator's configured providers, addressed as `<providerId>/<modelId>`.

type Provider = Pick<CodexModelProviderSettings, "id" | "local" | "compatibility" | "baseUrl">;

const flint: Provider = { id: "flint", baseUrl: "http://127.0.0.1:18081/v1", local: true };
const remote: Provider = { id: "refuseless", baseUrl: "https://api.refuseless.com/v1" };

/** Independent oracle: split on the first slash, look the id up, classify by URL host. */
function oracle(backend: string, model: string | undefined, providers: readonly Provider[]): boolean {
  if (backend !== "acp:opencode" || !model) return false;
  const match = /^\s*([^/]+?)\s*\/(.+)$/u.exec(model);
  if (!match || !match[2]?.trim()) return false;
  const providerId = match[1]!;
  if (providerId.toLowerCase() === "opencode") return false;
  const provider = providers.find((entry) => entry.id.trim() === providerId);
  if (!provider) return false;
  if (provider.local === true || provider.compatibility === "bonsai") return true;
  const host = /^https?:\/\/(?:\[([^\]]+)\]|([^:/]+))/u.exec(provider.baseUrl)?.slice(1).find(Boolean) ?? "";
  return host === "localhost" || host === "::1" || host.startsWith("127.");
}

const providerArb: fc.Arbitrary<Provider> = fc.record({
  id: fc.constantFrom("flint", "bonsai", "refuseless", "openrouter", "lan"),
  baseUrl: fc.constantFrom(
    "http://127.0.0.1:18081/v1",
    "http://localhost:8080/v1",
    "http://[::1]:9000/v1",
    "https://api.refuseless.com/v1",
    "http://192.168.1.20:8000/v1",
  ),
  local: fc.option(fc.boolean(), { nil: undefined }),
  compatibility: fc.option(fc.constant("bonsai" as const), { nil: undefined }),
}, { requiredKeys: ["id", "baseUrl"] });

describe("acpModelRunsOnLocalProvider", () => {
  it("matches the oracle for any backend, model id, and provider list", () => {
    fc.assert(fc.property(
      fc.constantFrom("acp:opencode", "acp:grok", "acp:kimi", "codex", "claude"),
      fc.oneof(
        fc.constant(undefined),
        fc.tuple(
          fc.constantFrom("flint", "bonsai", "refuseless", "openrouter", "lan", "opencode", "missing"),
          fc.constantFrom("flint", "glm-5", "big-pickle"),
        ).map(([provider, model]) => `${provider}/${model}`),
        fc.constantFrom("flint", "gpt-6-luna", "/flint", "flint/"),
      ),
      fc.array(providerArb, { maxLength: 6 }),
      (backend, model, providers) => {
        expect(acpModelRunsOnLocalProvider({ backend, model, providers })).toBe(
          oracle(backend, model, providers),
        );
      },
    ));
  });

  // Counterexample from a live session: PwrAgent's title helper opened a
  // second OpenCode session on Flint and evicted the thread's prompt cache.
  it("flags the Flint thread model and leaves remote models alone", () => {
    const providers = [flint, remote];
    expect(acpModelRunsOnLocalProvider({ backend: "acp:opencode", model: "flint/flint", providers })).toBe(true);
    expect(acpModelRunsOnLocalProvider({ backend: "acp:opencode", model: "refuseless/glm-5", providers })).toBe(false);
    expect(acpModelRunsOnLocalProvider({ backend: "acp:opencode", model: "opencode/big-pickle", providers })).toBe(false);
    expect(acpModelRunsOnLocalProvider({ backend: "acp:grok", model: "flint/flint", providers })).toBe(false);
  });

  it("treats a loopback server as local even when it is not declared local", () => {
    expect(isLocalCodexModelProvider({ baseUrl: "http://localhost:11434/v1" })).toBe(true);
    expect(isLocalCodexModelProvider({ baseUrl: "http://192.168.1.20:8000/v1" })).toBe(false);
    expect(isLocalCodexModelProvider({ baseUrl: "http://192.168.1.20:8000/v1", local: true })).toBe(true);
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
