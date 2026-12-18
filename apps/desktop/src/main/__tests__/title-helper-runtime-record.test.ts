import { describe, expect, it, vi } from "vitest";
import {
  acpModelMayRunOnLocalProvider,
  type CodexModelProviderSettings,
  type OpenCodeVaultProviderEndpoint,
} from "@pwragent/shared/codex-model-providers";
import {
  ThreadTitleGenerationService,
  type ThreadTitleAdapterResult,
} from "@pwragent/owner-core/thread-title-generation-service";
import { AcpThreadTitleGenerator } from "../app-server/acp-thread-title-generator";
import { DesktopBackendRegistry } from "../app-server/backend-registry";

// Rule: the "Name this thread" sub-agent record never names a runtime the
// title did not run on. The registry writes the record before generation
// (`resolveTitleHelperRuntime`), then merges the generator's result into it
// (`result.model ?? recorded`, likewise for effort; only generated and
// invalid results carry metadata). The generator may hand an OpenCode
// thread's title to the Codex helper when its model may run on a local
// server, deciding only after its helper session starts when the thread's
// model is not known yet.
// Counterexample: no thread model, a local provider configured, the helper
// session starting on it: the record said the ACP session's effort while
// the Codex helper ran.

type Runtime = { model?: string; reasoningEffort?: string };
type CodexState = "ok" | "failed" | "unavailable";

const CODEX: Required<Runtime> = { model: "gpt-helper", reasoningEffort: "low" };
const ACP_EFFORT = "high";
const LOCAL_MODEL = "flint/flint";
const REMOTE_MODEL = "refuseless/glm-5";
const remoteProvider: CodexModelProviderSettings = {
  id: "refuseless",
  name: "Refuseless",
  baseUrl: "https://api.refuseless.com/v1",
};
const localProvider: CodexModelProviderSettings = {
  id: "flint",
  name: "Flint",
  baseUrl: "http://127.0.0.1:18081/v1",
  local: true,
};
const localVault: OpenCodeVaultProviderEndpoint = { id: "flint", baseUrl: "http://127.0.0.1:18081/v1" };

type Scenario = {
  parent: string | undefined;
  started: string | undefined;
  local: "none" | "provider" | "vault";
  codex: CodexState;
};

function scenarios(): Scenario[] {
  const all: Scenario[] = [];
  for (const parent of [undefined, LOCAL_MODEL, REMOTE_MODEL]) {
    // A helper session started with the thread's model runs on it.
    for (const started of parent ? [parent] : [undefined, LOCAL_MODEL, REMOTE_MODEL]) {
      for (const local of ["none", "provider", "vault"] as const) {
        for (const codex of ["ok", "failed", "unavailable"] as const) {
          all.push({ parent, started, local, codex });
        }
      }
    }
  }
  return all;
}

const session = (model: string | undefined) => ({
  backendId: "acp:opencode" as const,
  sessionId: "ses_thread",
  cwd: "/repo/project",
  title: "Untitled thread",
  createdAt: 1000,
  updatedAt: 1000,
  executionMode: "default" as const,
  status: "idle" as const,
  acpRuntime: { ...(model ? { currentModelId: model } : {}), reasoningEffort: ACP_EFFORT },
});

async function replay(scenario: Scenario): Promise<{
  ran: Runtime | undefined;
  running: Runtime;
  final: Runtime;
  generated: boolean;
}> {
  const providers = scenario.local === "provider" ? [localProvider, remoteProvider] : [remoteProvider];
  const vaultProviders = scenario.local === "vault" ? [localVault] : [];
  const codexAvailable = scenario.codex !== "unavailable";

  const registry = Object.create(DesktopBackendRegistry.prototype) as Record<string, unknown>;
  Object.assign(registry, {
    codexClient: {
      resolveHelperModelSelection: async () => (codexAvailable ? { ...CODEX } : undefined),
    },
    acpBackend: { getSession: () => session(scenario.parent) },
    resolveCodexModelProvidersFn: () => providers,
    resolveOpenCodeVaultProvidersFn: () => vaultProviders,
  });
  const resolveRuntime = (registry as unknown as {
    resolveTitleHelperRuntime: (params: { backend: "acp:opencode"; threadId: string }) => Promise<Runtime>;
  }).resolveTitleHelperRuntime;
  const running = await resolveRuntime.call(registry, { backend: "acp:opencode", threadId: "ses_thread" });

  let ran: Runtime | undefined;
  const sendControlPrompt = vi.fn(async () => {
    ran = { ...(scenario.started ? { model: scenario.started } : {}), reasoningEffort: ACP_EFFORT };
    return { text: '{"title":"Named"}' };
  });
  const codexFallback = {
    generateTitle: async (): Promise<ThreadTitleAdapterResult> => {
      if (scenario.codex === "unavailable") return { status: "unavailable", reason: "codex_helper_no_available_model" };
      ran = { ...CODEX };
      return scenario.codex === "ok"
        ? { status: "ok", object: { title: "Named" }, ...CODEX }
        : { status: "failed", reason: "codex_title_failed" };
    },
  };
  // Wired as backend-registry-wiring wires it.
  const generator = new AcpThreadTitleGenerator({
    backend: "acp:opencode",
    getClient: async () => ({
      cancelSession: vi.fn(),
      dispose: vi.fn(),
      ensureSession: vi.fn(),
      initialize: vi.fn(),
      loadSession: vi.fn(),
      readReplay: vi.fn(),
      refreshSession: vi.fn(),
      sendControlPrompt,
      startPrompt: vi.fn(),
      startSession: async () => ({ ...session(scenario.started), sessionId: "ses_title_helper" }),
    }),
    getSession: () => session(scenario.parent),
    modelRunsLocally: (model) => acpModelMayRunOnLocalProvider({
      backend: "acp:opencode",
      model,
      providers,
      vaultProviders,
    }),
    localModelFallback: codexFallback,
  });
  const service = new ThreadTitleGenerationService({ generatorResolver: () => generator });
  const result = await service.generateTitle({
    backend: "acp:opencode",
    threadId: "ses_thread",
    userPrompt: "Check the build",
  });

  // persistTitleHelperSubAgent's merge.
  const metadata = result.status === "generated" || result.status === "invalid" ? result : undefined;
  const model = metadata?.model ?? running.model;
  const reasoningEffort = metadata?.reasoningEffort ?? running.reasoningEffort;
  return {
    ran,
    running,
    final: { ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) },
    generated: result.status === "generated",
  };
}

/** A recorded value is absent, or it is the value of the runtime that ran. */
function namesOnlyWhatRan(record: Runtime, ran: Runtime | undefined): boolean {
  if (record.model !== undefined && record.model !== ran?.model) return false;
  if (record.reasoningEffort !== undefined && record.reasoningEffort !== ran?.reasoningEffort) return false;
  return true;
}

describe("title helper sub-agent record", () => {
  it("names only the runtime the title ran on, in every routing case", async () => {
    const violations: unknown[] = [];
    for (const scenario of scenarios()) {
      const { ran, running, final, generated } = await replay(scenario);
      const ok = namesOnlyWhatRan(running, ran)
        && namesOnlyWhatRan(final, ran)
        && (!generated || ran?.model === undefined || final.model === ran.model);
      if (!ok) violations.push({ scenario, ran, running, final });
    }
    expect(violations).toEqual([]);
  });

  // Counterexample from the routing above, pinned.
  it("records nothing before an unknown model's route is settled", async () => {
    const { ran, running, final } = await replay({
      parent: undefined,
      started: LOCAL_MODEL,
      local: "vault",
      codex: "failed",
    });
    expect(ran).toEqual(CODEX);
    expect(running).toEqual({});
    expect(final).toEqual({});
  });
});
