import { homedir } from "node:os";
import { isAbsolute, parse, resolve } from "node:path";
import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";
import type { BackendAcpSessionRuntimeState } from "@pwragent/shared/contracts/backend";
import type { AcpRuntimeClient, AcpSessionMetadata } from "./acp-backend-adapter";
import { parseAcpJsonAnswer } from "./acp-json-answer";
import type {
  ThreadTitleAdapterParams,
  ThreadTitleAdapterResult,
  ThreadTitleGenerator,
} from "@pwragent/owner-core/thread-title-generation-service";

export type AcpThreadTitleGeneratorOptions = {
  backend: AcpBackendId;
  resolveUsageAccountKey?: () => Promise<string | undefined>;
  configureHelperSession?: (params: {
    client: AcpRuntimeClient;
    parentSession?: AcpSessionMetadata;
    reasoningEffort?: string;
    session: AcpSessionMetadata;
  }) => Promise<void>;
  helperSession?: {
    mcpServers?: "default" | "none";
    reasoningEffort?: string;
    sessionMeta?: Record<string, unknown>;
  };
  getClient: (backend: AcpBackendId) => Promise<AcpRuntimeClient>;
  getSession: (
    backend: AcpBackendId,
    threadId: string,
  ) => AcpSessionMetadata | undefined;
  /**
   * Whether the thread's model may be served by a local provider; undefined
   * when no model is known yet. A title helper there opens a second session
   * on a server that answers one request at a time: it waits behind the
   * turn, then evicts the thread's prompt cache.
   */
  modelRunsLocally?: (model: string | undefined) => boolean;
  /** Names a thread whose model runs locally; without it, the prompt-derived title stays. */
  localModelFallback?: ThreadTitleGenerator;
};

/**
 * Where a title request goes before any helper session starts:
 * - `local-fallback`: the thread's model runs locally, so another generator names it.
 * - `acp`: a helper session on the agent names it.
 * - `after-session-start`: the thread's model is not known yet and the agent
 *   may start on a local model; the helper session's model decides.
 * The registry's title sub-agent record follows the same route, so it never
 * names a runtime the generator did not use.
 */
export type AcpTitleHelperRoute = "local-fallback" | "acp" | "after-session-start";

export function routeAcpTitleHelper(
  parentModel: string | undefined,
  modelRunsLocally: ((model: string | undefined) => boolean) | undefined,
): AcpTitleHelperRoute {
  if (!modelRunsLocally) return "acp";
  if (parentModel) return modelRunsLocally(parentModel) ? "local-fallback" : "acp";
  return modelRunsLocally(undefined) ? "after-session-start" : "acp";
}

export class AcpThreadTitleGenerator implements ThreadTitleGenerator {
  private readonly backend: AcpBackendId;
  private readonly resolveUsageAccountKey?: () => Promise<string | undefined>;
  private readonly configureHelperSession?: (params: {
    client: AcpRuntimeClient;
    parentSession?: AcpSessionMetadata;
    reasoningEffort?: string;
    session: AcpSessionMetadata;
  }) => Promise<void>;
  private readonly helperSession?: AcpThreadTitleGeneratorOptions["helperSession"];
  private readonly getClient: (backend: AcpBackendId) => Promise<AcpRuntimeClient>;
  private readonly getSession: (
    backend: AcpBackendId,
    threadId: string,
  ) => AcpSessionMetadata | undefined;
  private readonly modelRunsLocally?: (model: string | undefined) => boolean;
  private readonly localModelFallback?: ThreadTitleGenerator;

  constructor(options: AcpThreadTitleGeneratorOptions) {
    this.backend = options.backend;
    this.resolveUsageAccountKey = options.resolveUsageAccountKey;
    this.configureHelperSession = options.configureHelperSession;
    this.helperSession = options.helperSession;
    this.getClient = options.getClient;
    this.getSession = options.getSession;
    this.modelRunsLocally = options.modelRunsLocally;
    this.localModelFallback = options.localModelFallback;
  }

  async generateTitle(
    params: ThreadTitleAdapterParams,
  ): Promise<ThreadTitleAdapterResult> {
    const threadId = params.threadId?.trim();
    if (!threadId) {
      return {
        status: "unavailable",
        reason: `${this.backend}_title_generator_thread_missing`,
      };
    }

    const parentSession = this.getSession(this.backend, threadId);
    const parentModel = resolveAcpTitleModel(parentSession?.acpRuntime);
    const route = routeAcpTitleHelper(parentModel, this.modelRunsLocally);
    if (route === "local-fallback") {
      return await this.generateWithoutLocalModel(params);
    }

    try {
      const accountKey = await this.resolveUsageAccountKey?.();
      const cwd = parentSession?.cwd;
      if (
        !cwd
        || !isAbsolute(cwd)
        || resolve(cwd) === resolve(homedir())
        || resolve(cwd) === parse(cwd).root
      ) {
        return {
          status: "unavailable",
          reason: `${this.backend}_title_generator_workspace_missing`,
        };
      }
      const client = await this.getClient(this.backend);
      if (!client.sendControlPrompt) {
        return {
          status: "unavailable",
          reason: `${this.backend}_title_generator_unavailable`,
        };
      }
      // Carry model selection, never the parent's permission mode or other
      // runtime options (which can include auto-approval settings).
      const helperSession = await client.startSession({
        cwd,
        executionMode: "default",
        approvalPolicy: "deny-all",
        title: "Name this thread",
        ...(parentModel ? { acpRuntime: { currentModelId: parentModel } } : {}),
        hidden: true,
        mcpServers: this.helperSession?.mcpServers ?? "none",
        ...(this.helperSession?.sessionMeta
          ? { sessionMeta: this.helperSession.sessionMeta }
          : {}),
      });
      // Without a parent model the session starts on the agent's default,
      // which may be the local one, named or not. Nothing has been sent yet.
      const startedModel = resolveAcpTitleModel(helperSession.acpRuntime);
      if (!parentModel && this.modelRunsLocally?.(startedModel)) {
        return await this.generateWithoutLocalModel(params);
      }
      await this.configureHelperSession?.({
        client,
        parentSession,
        reasoningEffort: this.helperSession?.reasoningEffort,
        session: helperSession,
      });
      const response = await client.sendControlPrompt({
        sessionId: helperSession.sessionId,
        prompt: params.prompt,
      });
      const helperModel = resolveAcpTitleModel(
        helperSession.acpRuntime ?? parentSession?.acpRuntime,
      );
      const usageModel = response.model ?? helperModel;
      return {
        status: "ok",
        ...(accountKey ? { accountKey } : {}),
        object: parseAcpTitleObject(response.text),
        helperThreadId: helperSession.sessionId,
        ...(usageModel ? { model: usageModel } : {}),
        ...(this.helperSession?.reasoningEffort
          ? { reasoningEffort: this.helperSession.reasoningEffort }
          : {}),
        ...(response.tokenUsage ? { tokenUsage: response.tokenUsage } : {}),
      };
    } catch {
      return {
        status: "failed",
        reason: `${this.backend}_title_generator_failed`,
      };
    }
  }

  private async generateWithoutLocalModel(
    params: ThreadTitleAdapterParams,
  ): Promise<ThreadTitleAdapterResult> {
    return this.localModelFallback
      ? await this.localModelFallback.generateTitle(params)
      : {
          status: "unavailable",
          reason: `${this.backend}_title_generator_local_model`,
        };
  }
}

function parseAcpTitleObject(text: string): unknown {
  // A prose answer means the helper performed the source task instead of
  // naming it. Let validation reject it and use the prompt-derived fallback.
  return parseAcpJsonAnswer(text) ?? {};
}

export function resolveAcpTitleModel(
  runtime: BackendAcpSessionRuntimeState | undefined,
): string | undefined {
  return runtime?.currentModelId ?? runtime?.configValues?.model;
}
