import { describe, expect, it, vi } from "vitest";
import {
  PWRAGENT_FEDERATION_UNAVAILABLE_MESSAGE,
  buildPwrAgentFederationToolRouter,
} from "../pwragent-federation-agent-tools";

describe("pwragent federation agent tools", () => {
  it("dispatches remote-source handoff and rejects an unknown operation", async () => {
    const handler = vi.fn(async () => ({ ok: false as const, error: { code: "peer_unavailable" as const, message: "Fixture peer offline" } }));
    const router = buildPwrAgentFederationToolRouter(handler);
    const args = { sourceThreadId: " source-thread ", sourceInstanceId: " pwr_windows ", targetInstanceId: " pwr_mac ", targetRepositoryPath: " /projects/repo ", operation: "move" };
    const call = { threadId: "caller", turnId: "turn", callId: "call", namespace: "pwragent", tool: "handoff_instance_thread", arguments: args };
    await router.handleDynamicToolCall({ backend: "codex", call });
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ operation: "handoff_instance_thread", args: {
      sourceThreadId: "source-thread", sourceInstanceId: "pwr_windows", targetInstanceId: "pwr_mac", targetRepositoryPath: "/projects/repo", operation: "move",
    } }));
    handler.mockClear();
    const response = await router.handleDynamicToolCall({ backend: "codex", call: { ...call, arguments: { ...args, operation: "delete" } } });
    expect(response).toMatchObject({ success: false });
    expect(handler).not.toHaveBeenCalled();
  });

  it("passes a continuation through, and refuses one that sets access", async () => {
    const handler = vi.fn(async () => ({ ok: false as const, error: { code: "peer_unavailable" as const, message: "offline" } }));
    const router = buildPwrAgentFederationToolRouter(handler);
    const args = {
      sourceThreadId: "t", targetInstanceId: "pwr_mac", operation: "move", sourceBackend: "acp:antigravity",
      continuation: { backend: "claude", model: " opus ", summaryMode: "digest", runningPolicy: "wait", instructions: "Run tests" },
    };
    const call = { threadId: "caller", turnId: "turn", callId: "call", namespace: "pwragent", tool: "handoff_instance_thread", arguments: args };
    await router.handleDynamicToolCall({ backend: "codex", call });
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ args: {
      sourceThreadId: "t", targetInstanceId: "pwr_mac", operation: "move", sourceBackend: "acp:antigravity",
      continuation: { backend: "claude", model: "opus", summaryMode: "digest", runningPolicy: "wait", instructions: "Run tests" },
    } }));
    handler.mockClear();
    for (const continuation of [{ executionMode: "full-access" }, { backend: "nope" }, { summaryMode: "fast" }]) {
      const response = await router.handleDynamicToolCall({ backend: "codex", call: { ...call, arguments: { ...args, continuation } } });
      expect(response).toMatchObject({ success: false });
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it("projects the federation tools under the unified pwragent namespace", () => {
    const router = buildPwrAgentFederationToolRouter(undefined);

    expect(router.buildDynamicToolSpecs()).toEqual([
      {
        type: "namespace",
        name: "pwragent",
        description: expect.stringContaining("PwrAgent"),
        tools: expect.arrayContaining([
          expect.objectContaining({
            type: "function",
            name: "list_federation_instances",
            deferLoading: false,
            description: expect.stringContaining("known PwrAgent peers"),
            inputSchema: expect.objectContaining({
              type: "object",
              additionalProperties: false,
              properties: expect.objectContaining({
                query: expect.objectContaining({ type: "string" }),
                limit: expect.objectContaining({ minimum: 1, maximum: 100 }),
                cursor: expect.objectContaining({ type: "string" }),
                includeLoad: expect.objectContaining({ type: "boolean" }),
              }),
            }),
          }),
          expect.objectContaining({
            type: "function",
            name: "list_instance_projects",
            deferLoading: false,
            description: expect.stringContaining("list_federation_instances"),
            inputSchema: expect.objectContaining({
              required: ["instanceId"],
            }),
          }),
          expect.objectContaining({
            type: "function",
            name: "create_instance_thread",
            deferLoading: false,
            description: expect.stringContaining("~/.pwragent/AGENTS.md"),
            inputSchema: expect.objectContaining({
              required: ["instanceId", "projectKey"],
              properties: expect.objectContaining({
                backend: expect.objectContaining({ type: "string" }),
                workMode: expect.objectContaining({
                  enum: ["local", "worktree"],
                }),
              }),
            }),
          }),
          expect.objectContaining({
            type: "function",
            name: "search_federation_threads",
            deferLoading: false,
            description: expect.stringContaining("local and connected PwrAgent instances"),
            inputSchema: expect.objectContaining({
              required: ["query"],
              properties: expect.objectContaining({
                backend: expect.objectContaining({ type: "string" }),
                includeArchived: expect.objectContaining({ type: "boolean" }),
                projectKeys: expect.objectContaining({ type: "array" }),
                updatedAfter: expect.objectContaining({ type: "integer" }),
                updatedBefore: expect.objectContaining({ type: "integer" }),
                scope: expect.objectContaining({
                  enum: ["all", "local", "remote"],
                }),
              }),
            }),
          }),
        ]),
      },
    ]);
  });

  it("reports the unavailable message when no handler is wired", async () => {
    const router = buildPwrAgentFederationToolRouter(undefined);

    await expect(
      router.handleDynamicToolCall({
        backend: "codex",
        call: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-1",
          namespace: "pwragent",
          tool: "list_federation_instances",
          arguments: {},
        },
      }),
    ).resolves.toEqual({
      success: false,
      contentItems: [
        {
          type: "inputText",
          text: JSON.stringify(
            {
              code: "internal_error",
              message: PWRAGENT_FEDERATION_UNAVAILABLE_MESSAGE,
            },
            null,
            2,
          ),
        },
      ],
    });
  });

  it.each([
    {
      name: "rejects a blank instanceId before dispatching list_instance_projects",
      tool: "list_instance_projects",
      arguments: { instanceId: "   " },
    },
    {
      name: "rejects an unknown workMode before dispatching create_instance_thread",
      tool: "create_instance_thread",
      arguments: {
        instanceId: "pwr_studio",
        projectKey: "dir:/repo",
        workMode: "container",
      },
    },
    {
      name: "rejects an unknown backend before dispatching create_instance_thread",
      tool: "create_instance_thread",
      arguments: {
        instanceId: "pwr_studio",
        projectKey: "dir:/repo",
        backend: "grok",
      },
    },
    {
      name: "rejects an unknown requiredWorkMode before dispatching create_instance_thread",
      tool: "create_instance_thread",
      arguments: {
        instanceId: "pwr_studio",
        projectKey: "dir:/repo",
        requiredWorkMode: "container",
      },
    },
    {
      name: "rejects a requiredWorkMode that contradicts workMode before dispatching create_instance_thread",
      tool: "create_instance_thread",
      arguments: {
        instanceId: "pwr_studio",
        projectKey: "dir:/repo",
        workMode: "local",
        requiredWorkMode: "worktree",
      },
    },
    {
      name: "rejects an unknown worktreeBase before dispatching create_instance_thread",
      tool: "create_instance_thread",
      arguments: {
        instanceId: "pwr_studio",
        projectKey: "dir:/repo",
        worktreeBase: "main",
      },
    },
    {
      name: "rejects a blank environment before dispatching create_instance_thread",
      tool: "create_instance_thread",
      arguments: {
        instanceId: "pwr_studio",
        projectKey: "dir:/repo",
        environment: "  ",
      },
    },
    {
      name: "rejects an unknown scope before dispatching search_federation_threads",
      tool: "search_federation_threads",
      arguments: { query: "recorder crash", scope: "nearby" },
    },
    {
      name: "rejects an out-of-range list limit before dispatching list_federation_instances",
      tool: "list_federation_instances",
      arguments: { limit: 500 },
    },
    {
      name: "rejects a non-boolean includeLoad before dispatching list_federation_instances",
      tool: "list_federation_instances",
      arguments: { includeLoad: "yes" },
    },
    {
      name: "rejects an out-of-range limit before dispatching search_federation_threads",
      tool: "search_federation_threads",
      arguments: { query: "recorder crash", limit: 500 },
    },
  ] as const)("$name", async ({ tool, arguments: callArguments }) => {
    const handler = vi.fn();
    const router = buildPwrAgentFederationToolRouter(handler);

    const response = await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-1",
        namespace: "pwragent",
        tool,
        arguments: callArguments,
      },
    });

    expect(response).toMatchObject({ success: false });
    expect(handler).not.toHaveBeenCalled();
  });

  it("normalizes list_federation_instances filter args before dispatch", async () => {
    const handler = vi.fn(async () => ({
      ok: true as const,
      data: {
        federationEnabled: true,
        instances: [],
        totalCount: 0,
      },
    }));
    const router = buildPwrAgentFederationToolRouter(handler);

    await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-1",
        namespace: "pwragent",
        tool: "list_federation_instances",
        arguments: { query: " linux ", limit: 10, includeLoad: true },
      },
    });

    expect(handler).toHaveBeenCalledWith({
      operation: "list_federation_instances",
      context: {
        backend: "codex",
        threadId: "thread-1",
        callId: "call-1",
        turnId: "turn-1",
      },
      args: { query: "linux", limit: 10, includeLoad: true },
    });
  });

  it("normalizes create_instance_thread args before dispatch", async () => {
    const handler = vi.fn(async () => ({
      ok: true as const,
      data: {
        instanceId: "pwr_studio",
        instanceLabel: "Studio Mac",
        isLocal: false,
        backend: "codex" as const,
        threadId: "thread-2",
        executionMode: "default" as const,
        workMode: "worktree" as const,
        groupingMode: "none" as const,
        message: "Created thread in PwrSnap on Studio Mac.",
      },
    }));
    const router = buildPwrAgentFederationToolRouter(handler);

    const response = await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-1",
        namespace: "pwragent",
        tool: "create_instance_thread",
        arguments: {
          instanceId: " pwr_studio ",
          projectKey: " dir:/Users/op/pwrsnap ",
          input: " Fix the recorder crash ",
          backend: " codex ",
          workMode: "worktree",
          branchName: " origin/main ",
          worktreeBase: "default_branch",
          requiredWorkMode: "worktree",
          groupingMode: "subthread",
          model: "sample",
          modelOptions: { fastMode: true },
          fastMode: true,
          tokenMiserEnabled: false,
        },
      },
    });

    expect(response).toMatchObject({ success: true });
    expect(handler).toHaveBeenCalledWith({
      operation: "create_instance_thread",
      context: {
        backend: "codex",
        threadId: "thread-1",
        callId: "call-1",
        turnId: "turn-1",
      },
      args: {
        instanceId: "pwr_studio",
        projectKey: "dir:/Users/op/pwrsnap",
        input: "Fix the recorder crash",
        backend: "codex",
        workMode: "worktree",
        branchName: "origin/main",
        worktreeBase: "default_branch",
        requiredWorkMode: "worktree",
        groupingMode: "subthread",
        model: "sample",
        modelOptions: { fastMode: true },
        fastMode: true,
        tokenMiserEnabled: false,
      },
    });
  });

  it("normalizes search_federation_threads args before dispatch", async () => {
    const handler = vi.fn(async () => ({
      ok: true as const,
      data: {
        query: "recorder crash",
        totalCount: 0,
        truncated: false,
        results: [],
        searchedInstances: [],
        failures: [],
      },
    }));
    const router = buildPwrAgentFederationToolRouter(handler);

    await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-1",
        namespace: "pwragent",
        tool: "search_federation_threads",
        arguments: {
          query: " recorder crash ",
          backend: "codex",
          includeArchived: true,
          projectKeys: [" PwrAgent "],
          updatedAfter: 1_000,
          updatedBefore: 2_000,
          instanceId: " pwr_studio ",
          limit: 5,
        },
      },
    });

    expect(handler).toHaveBeenCalledWith({
      operation: "search_federation_threads",
      context: {
        backend: "codex",
        threadId: "thread-1",
        callId: "call-1",
        turnId: "turn-1",
      },
      args: {
        query: "recorder crash",
        backend: "codex",
        includeArchived: true,
        projectKeys: ["PwrAgent"],
        updatedAfter: 1_000,
        updatedBefore: 2_000,
        instanceId: "pwr_studio",
        limit: 5,
      },
    });
  });
});


it("dispatches file push through the unified catalog", async () => {
  const handler = vi.fn(async () => ({ ok: true as const, data: { instanceId: "pwr_remote", path: "/Downloads/file.txt", sizeBytes: 3, sha256: "abc" } }));
  const router = buildPwrAgentFederationToolRouter(handler);
  const response = await router.handleDynamicToolCall({
    backend: "codex",
    call: { threadId: "thread-1", turnId: "turn-1", callId: "call-1", namespace: "pwragent", tool: "push_instance_file", arguments: { instanceId: "pwr_remote", sourcePath: "/local/file.txt" } },
  });
  expect(response.success).toBe(true);
  expect(handler).toHaveBeenCalledWith(expect.objectContaining({ operation: "push_instance_file", args: { instanceId: "pwr_remote", sourcePath: "/local/file.txt" } }));
});


describe("thread service tools", () => {
  it("advertises ordinary tools and binds declarations to trusted call context", async () => {
    const handler = vi.fn(async () => ({ ok: true as const, data: { services: [] } }));
    const router = buildPwrAgentFederationToolRouter(handler);
    const specs = router.buildDynamicToolSpecs();
    expect(JSON.stringify(specs)).toContain('"name":"advertise_service"');
    expect(JSON.stringify(specs)).toContain('"name":"list_services"');
    expect(JSON.stringify(specs)).toContain('"name":"remove_service"');
    expect(JSON.stringify(specs)).not.toContain('"name":"connect_service"');
    const call = { threadId: "trusted-thread", turnId: "turn", callId: "call", namespace: "pwragent", tool: "advertise_service",
      arguments: { port: 3000, name: "Fixture", protocol: "http" } };
    expect(await router.handleDynamicToolCall({ backend: "codex", call })).toMatchObject({ success: true });
    expect(handler).toHaveBeenLastCalledWith(expect.objectContaining({ operation: "advertise_service", context: expect.objectContaining({ threadId: "trusted-thread" }) }));
    handler.mockClear();
    for (const extra of [{ threadId: "victim" }, { instanceId: "victim" }, { address: "localhost" }, { port: 22 }]) {
      expect(await router.handleDynamicToolCall({ backend: "codex", call: { ...call, arguments: { ...call.arguments, ...extra } } })).toMatchObject({ success: false });
    }
    expect(handler).not.toHaveBeenCalled();
  });
});
