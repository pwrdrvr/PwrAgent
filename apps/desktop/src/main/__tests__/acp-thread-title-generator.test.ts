import { homedir } from "node:os";
import { parse } from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { acpModelMayRunOnLocalProvider } from "@pwragent/shared/codex-model-providers";
import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";
import { AcpThreadTitleGenerator } from "../app-server/acp-thread-title-generator";

describe("AcpThreadTitleGenerator", () => {
  it.each([undefined, "", "relative/path", homedir(), parse(homedir()).root])(
    "does not launch a helper with an unscoped workspace: %s",
    async (cwd) => {
      const getClient = vi.fn();
      const generator = new AcpThreadTitleGenerator({
        backend: "acp:qwen",
        getClient,
        getSession: () => ({
          backendId: "acp:qwen",
          sessionId: "parent",
          title: "Untitled thread",
          cwd,
          createdAt: 1,
          updatedAt: 1,
          executionMode: "default",
          status: "idle",
        }),
      });
      await expect(generator.generateTitle({
        threadId: "parent",
        prompt: "Name this thread",
        promptVersion: "thread-title-v3",
        schema: {},
        schemaName: "thread_title",
        timeoutMs: 20_000,
      })).resolves.toEqual({
        status: "unavailable",
        reason: "acp:qwen_title_generator_workspace_missing",
      });
      expect(getClient).not.toHaveBeenCalled();
    },
  );
  it.each([
    {
      name: "repairs raw newlines inside title JSON",
      text: '{"title": "\nFavorite cereal question\n"}',
      object: { title: " Favorite cereal question " },
    },
    {
      name: "rejects an answer to the embedded task",
      text: "There's no PwrGit MCP server configured in this session. Want me to help with that?",
      object: {},
    },
    {
      name: "accepts a title describing the requested work",
      text: '{"title":"PwrGit MCP recent repositories"}',
      object: { title: "PwrGit MCP recent repositories" },
    },
  ])("$name", async ({ text, object }) => {
    const backend = "acp:qwen" as AcpBackendId;
    const sendControlPrompt = vi.fn(async () => ({
      text,
      model: "qwen3.6-plus",
      tokenUsage: {
        inputTokens: 120,
        cachedInputTokens: 20,
        outputTokens: 8,
        totalTokens: 128,
      },
    }));
    const startSession = vi.fn(async () => ({
      backendId: backend,
      sessionId: "qwen-title-helper",
      title: "Name this thread",
      createdAt: 1001,
      updatedAt: 1001,
      executionMode: "default" as const,
      hidden: true,
      status: "idle" as const,
    }));
    const configureHelperSession = vi.fn(async () => undefined);
    const generator = new AcpThreadTitleGenerator({
      backend,
      resolveUsageAccountKey: async () => "qwen-helper-account",
      configureHelperSession,
      helperSession: {
        reasoningEffort: "low",
        sessionMeta: {
          systemPromptOverride: "Return only the requested result.",
        },
      },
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
        startSession,
      }),
      getSession: () => ({
        backendId: backend,
        sessionId: "qwen-session-1",
        cwd: "/repo/project",
        title: "Untitled thread",
        createdAt: 1000,
        updatedAt: 1000,
        executionMode: "full-access",
        acpRuntime: {
          currentModelId: "qwen3.6-plus",
          currentModeId: "yolo",
          configValues: { approval_mode: "yolo", model: "qwen3.6-plus" },
        },
        status: "idle",
      }),
    });

    await expect(
      generator.generateTitle({
        backend,
        prompt: "Name this thread",
        promptVersion: "thread-title-v1",
        schema: { type: "object" },
        schemaName: "thread_title",
        threadId: "qwen-session-1",
        timeoutMs: 20_000,
      }),
    ).resolves.toMatchObject({
      status: "ok",
      accountKey: "qwen-helper-account",
      object,
      helperThreadId: "qwen-title-helper",
      model: "qwen3.6-plus",
      reasoningEffort: "low",
      tokenUsage: {
        inputTokens: 120,
        cachedInputTokens: 20,
        outputTokens: 8,
        totalTokens: 128,
      },
    });
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({
        executionMode: "default",
        approvalPolicy: "deny-all",
        cwd: "/repo/project",
        acpRuntime: { currentModelId: "qwen3.6-plus" },
        hidden: true,
        mcpServers: "none",
        sessionMeta: {
          systemPromptOverride: "Return only the requested result.",
        },
        title: "Name this thread",
      }),
    );
    expect(configureHelperSession).toHaveBeenCalledWith(
      expect.objectContaining({
        reasoningEffort: "low",
      }),
    );
    expect(sendControlPrompt).toHaveBeenCalledWith({
      sessionId: "qwen-title-helper",
      prompt: "Name this thread",
    });
  });

  // Counterexample from a live session: the title helper opened a second
  // OpenCode session on the thread's Flint model. Flint answers one request at
  // a time, so the helper waited behind the turn and then evicted its prompt
  // cache, and the next turn reprocessed 22K tokens.
  describe("on a thread whose model runs locally", () => {
    const backend = "acp:opencode" as AcpBackendId;
    const params = {
      backend,
      prompt: "Name this thread",
      promptVersion: "thread-title-v3",
      schema: { type: "object" },
      schemaName: "thread_title",
      threadId: "ses_flint",
      timeoutMs: 20_000,
    };
    const parentSession = () => ({
      backendId: backend,
      sessionId: "ses_flint",
      cwd: "/repo/project",
      title: "Untitled thread",
      createdAt: 1000,
      updatedAt: 1000,
      executionMode: "default" as const,
      acpRuntime: { currentModelId: "flint/flint" },
      status: "idle" as const,
    });

    it("names it with the fallback and never opens a session on that model", async () => {
      const getClient = vi.fn();
      const fallback = { generateTitle: vi.fn(async () => ({ status: "ok" as const, object: { title: "Flint check" }, model: "gpt-6-luna" })) };
      const generator = new AcpThreadTitleGenerator({
        backend,
        getClient,
        getSession: parentSession,
        modelRunsLocally: (model) => model === "flint/flint",
        localModelFallback: fallback,
      });
      await expect(generator.generateTitle(params)).resolves.toEqual({
        status: "ok",
        object: { title: "Flint check" },
        model: "gpt-6-luna",
      });
      expect(fallback.generateTitle).toHaveBeenCalledWith(params);
      expect(getClient).not.toHaveBeenCalled();
    });

    it("sends nothing to a helper session that started on a local default model", async () => {
      const sendControlPrompt = vi.fn();
      const startSession = vi.fn(async () => ({
        ...parentSession(),
        sessionId: "ses_title_helper",
        hidden: true,
      }));
      const fallback = { generateTitle: vi.fn(async () => ({ status: "ok" as const, object: { title: "Flint check" } })) };
      const generator = new AcpThreadTitleGenerator({
        backend,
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
          startSession,
        }),
        // The parent's runtime state names no model yet.
        getSession: () => ({ ...parentSession(), acpRuntime: undefined }),
        modelRunsLocally: (model) => model === "flint/flint",
        localModelFallback: fallback,
      });
      await expect(generator.generateTitle(params)).resolves.toMatchObject({ status: "ok" });
      expect(startSession).toHaveBeenCalledTimes(1);
      expect(sendControlPrompt).not.toHaveBeenCalled();
      expect(fallback.generateTitle).toHaveBeenCalledWith(params);
    });

    // Shrunk counterexample: neither the parent nor the started helper
    // session names a model, and a local provider runs on OpenCode.
    it("sends nothing when no model is named and a local provider is configured", async () => {
      const sendControlPrompt = vi.fn();
      const generator = new AcpThreadTitleGenerator({
        backend,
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
          startSession: async () => ({ ...parentSession(), sessionId: "ses_title_helper", acpRuntime: undefined }),
        }),
        getSession: () => ({ ...parentSession(), acpRuntime: undefined }),
        modelRunsLocally: (model) => acpModelMayRunOnLocalProvider({
          backend: "acp:opencode",
          model,
          providers: [{ id: "flint", baseUrl: "http://127.0.0.1:18081/v1", local: true }],
          vaultProviders: [],
        }),
      });
      await expect(generator.generateTitle(params)).resolves.toEqual({
        status: "unavailable",
        reason: "acp:opencode_title_generator_local_model",
      });
      expect(sendControlPrompt).not.toHaveBeenCalled();
    });

    // Rule: the title prompt reaches an OpenCode session only when the model
    // it runs on is known and remote, or OpenCode runs no local provider.
    it("never sends the title prompt to a model that may be local", async () => {
      const flintProvider = { id: "flint", baseUrl: "http://127.0.0.1:18081/v1", local: true };
      const remoteProvider = { id: "refuseless", baseUrl: "https://api.refuseless.com/v1" };
      const modelArb = fc.option(fc.constantFrom("flint/flint", "refuseless/glm-5"), { nil: undefined });
      await fc.assert(fc.asyncProperty(modelArb, modelArb, fc.boolean(), async (parent, started, localConfigured) => {
        const providers = localConfigured ? [flintProvider, remoteProvider] : [remoteProvider];
        const mayBeLocal = (model: string | undefined) =>
          acpModelMayRunOnLocalProvider({ backend: "acp:opencode", model, providers, vaultProviders: [] });
        const sendControlPrompt = vi.fn(async () => ({ text: '{"title":"Named"}' }));
        const generator = new AcpThreadTitleGenerator({
          backend,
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
            startSession: async () => ({
              ...parentSession(),
              sessionId: "ses_title_helper",
              acpRuntime: started ? { currentModelId: started } : undefined,
            }),
          }),
          getSession: () => ({ ...parentSession(), acpRuntime: parent ? { currentModelId: parent } : undefined }),
          modelRunsLocally: mayBeLocal,
          localModelFallback: { generateTitle: async () => ({ status: "ok" as const, object: { title: "Fallback" } }) },
        });
        await generator.generateTitle(params);
        const effective = parent ?? started;
        expect({ parent, started, localConfigured, sent: sendControlPrompt.mock.calls.length > 0 })
          .toEqual({ parent, started, localConfigured, sent: !mayBeLocal(effective) });
      }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
    });

    it("keeps the prompt-derived title when no remote helper is available", async () => {
      const getClient = vi.fn();
      const generator = new AcpThreadTitleGenerator({
        backend,
        getClient,
        getSession: parentSession,
        modelRunsLocally: () => true,
      });
      await expect(generator.generateTitle(params)).resolves.toEqual({
        status: "unavailable",
        reason: "acp:opencode_title_generator_local_model",
      });
      expect(getClient).not.toHaveBeenCalled();
    });
  });
});
