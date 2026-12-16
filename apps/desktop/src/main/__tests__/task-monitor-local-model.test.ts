import { describe, expect, it } from "vitest";
import type { CodexModelProviderSettings } from "@pwragent/shared/codex-model-providers";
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
  parentModel: string,
  models: string[],
  readCodexModels: () => Promise<unknown[]> = async () => [
    { id: "gpt-6-luna", label: "GPT-6-Luna", supportsReasoning: true },
  ],
): ResolveMonitorModel {
  const service = Object.create(SubAgentMonitorService.prototype) as Record<string, unknown>;
  Object.assign(service, {
    host: () => ({
      resolveTaskMonitorModelsFn: () => ({}),
      resolveCodexModelProvidersFn: () => [flint, refuseless],
      resolveHelperModelSettingsFn: () => ({ helpers: {} }),
      readCodexDefaultModelsOnce: readCodexModels,
    }),
    context: {
      providers: {
        acp: {
          getLaunchpadOptions: () => ({ models: models.map((id) => ({ id, label: id, supportsReasoning: false })) }),
          getSession: () => ({ acpRuntime: { currentModelId: parentModel } }),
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
});
