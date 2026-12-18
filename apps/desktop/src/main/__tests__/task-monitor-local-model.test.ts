import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  acpModelRunsOnLocalProvider,
  type CodexModelProviderSettings,
} from "@pwragent/shared/codex-model-providers";
import type { DesktopTaskMonitorModelChoice } from "@pwragent/shared/helper-models";
import { SubAgentMonitorService } from "../app-server/subagent-monitor-service";

// Rule: a task monitor never runs on a model a local server serves. Such a
// server answers one request at a time from one prompt cache, so a monitor
// there would wait behind its parent's turn and evict the parent's cache.
// An OpenCode parent on Flint falls back to the Helper model on Codex.

const flint: CodexModelProviderSettings = {
  id: "flint",
  name: "Flint",
  baseUrl: "http://127.0.0.1:18081/v1",
  local: true,
};
const refuseless: CodexModelProviderSettings = {
  id: "refuseless",
  name: "Refuseless",
  baseUrl: "https://api.refuseless.com/v1",
};

type ResolveMonitorModel = (params: {
  backend: string;
  parentThreadId: string;
  preferredModel?: string;
}) => Promise<{ monitorBackend: string; preferredModel: string; runtimeModel?: string }>;

function resolverFor(
  parentModel: string | undefined,
  models: string[],
  readCodexModels: () => Promise<unknown[]> = async () => [
    { id: "gpt-6-luna", label: "GPT-6-Luna", supportsReasoning: true },
  ],
  choice?: DesktopTaskMonitorModelChoice,
): ResolveMonitorModel {
  const service = Object.create(SubAgentMonitorService.prototype) as Record<string, unknown>;
  Object.assign(service, {
    host: () => ({
      resolveTaskMonitorModelsFn: () => (choice ? { "acp:opencode": choice } : {}),
      resolveCodexModelProvidersFn: () => [flint, refuseless],
      resolveOpenCodeVaultProvidersFn: () => [],
      resolveHelperModelSettingsFn: () => ({ helpers: {} }),
      readCodexDefaultModelsOnce: readCodexModels,
    }),
    context: {
      providers: {
        acp: {
          getLaunchpadOptions: () => ({ models: models.map((id) => ({ id, label: id, supportsReasoning: false })) }),
          getSession: () => ({ acpRuntime: parentModel ? { currentModelId: parentModel } : undefined }),
          getInstalledAgent: () => undefined,
        },
      },
    },
  });
  const resolve = (service as { resolveTaskMonitorModelSettings: ResolveMonitorModel }).resolveTaskMonitorModelSettings;
  return (params) => resolve.call(service, params);
}

describe("task monitor model for an OpenCode parent", () => {
  it("runs on the Helper model when the parent's model is local", async () => {
    const resolve = resolverFor("flint/flint", ["flint/flint", "refuseless/glm-5"]);
    await expect(resolve({ backend: "acp:opencode", parentThreadId: "ses_flint" })).resolves.toMatchObject({
      monitorBackend: "codex",
      preferredModel: "gpt-6-luna",
    });
  });

  it("names the local model when Codex cannot run its monitor", async () => {
    const resolve = resolverFor("flint/flint", ["flint/flint"], async () => {
      throw new Error("Codex is not signed in");
    });
    await expect(resolve({ backend: "acp:opencode", parentThreadId: "ses_flint" })).rejects.toThrow(
      /flint\/flint runs on a local server.*Codex offers no models/u,
    );
  });

  it("stays on OpenCode when the parent's model is remote", async () => {
    const resolve = resolverFor("refuseless/glm-5", ["refuseless/glm-5"]);
    await expect(resolve({ backend: "acp:opencode", parentThreadId: "ses_remote" })).resolves.toMatchObject({
      monitorBackend: "acp:opencode",
      preferredModel: "refuseless/glm-5",
    });
  });

  // Counterexample: before OpenCode's model menu is read the catalog is
  // empty and the parent names no model, so the monitor started on
  // OpenCode's default model, which may be the local one.
  it("runs on the Helper model when its OpenCode model is unknown", async () => {
    const resolve = resolverFor(undefined, []);
    await expect(resolve({ backend: "acp:opencode", parentThreadId: "ses_new" })).resolves.toMatchObject({
      monitorBackend: "codex",
    });
  });

  it("never leaves a monitor on OpenCode with a local or unknown model", async () => {
    const ids = ["flint/flint", "flint/flint-mini", "refuseless/glm-5", "refuseless/glm-5-mini"];
    await fc.assert(fc.asyncProperty(
      fc.option(fc.constantFrom(...ids), { nil: undefined }),
      fc.subarray(ids),
      fc.option(fc.constantFrom(...ids), { nil: undefined }),
      fc.option(fc.constantFrom(...ids), { nil: undefined }),
      async (parentModel, models, requested, chosen) => {
        const resolve = resolverFor(
          parentModel,
          models,
          undefined,
          chosen ? { source: "provider", model: chosen } : undefined,
        );
        const result = await resolve({
          backend: "acp:opencode",
          parentThreadId: "ses_any",
          ...(requested ? { preferredModel: requested } : {}),
        });
        if (result.monitorBackend !== "acp:opencode") return;
        expect(result.runtimeModel).toBeDefined();
        expect(acpModelRunsOnLocalProvider({
          backend: "acp:opencode",
          model: result.runtimeModel,
          providers: [flint, refuseless],
          vaultProviders: [],
        })).toBe(false);
      },
    ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
  });
});
