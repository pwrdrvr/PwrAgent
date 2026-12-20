import { describe, expect, it, vi } from "vitest";

import { buildPwrAgentThreadToolRouter } from "../agent-tools/pwragent-thread-agent-tools";

describe("PwrAgent thread agent tools", () => {
  it("advertises a title-only self-rename contract in the unified namespace and MCP", async () => {
    const handler = vi.fn(async () => ({ ok: true as const, data: { mutation: {
      backend: "codex" as const, threadId: "ordinary-thread", dryRun: false, changes: [],
    } } }));
    const router = buildPwrAgentThreadToolRouter(handler);
    const namespace = router.buildDynamicToolSpecs()[0];
    if (!namespace || namespace.type !== "namespace") throw new Error("Expected a namespace");
    const dynamic = namespace.tools.find((tool) => tool.name === "rename_current_thread");
    const mcp = router.buildMcpTools().find((tool) => tool.name === "rename_current_thread");
    expect(mcp?.inputSchema).toEqual(dynamic?.inputSchema);
    expect(mcp?.inputSchema).toEqual({
      type: "object", additionalProperties: false, required: ["title"],
      properties: { title: { type: "string", minLength: 1, maxLength: 200, description: expect.any(String) } },
    });
    await router.handleMcpToolCall({ backend: "codex", threadId: "ordinary-thread",
      tool: "rename_current_thread", args: { title: "Investigate rename feedback" } });
    expect(handler).toHaveBeenCalledExactlyOnceWith({ operation: "rename_current_thread",
      context: { backend: "codex", threadId: "ordinary-thread" }, args: { title: "Investigate rename feedback" } });
    expect(buildPwrAgentThreadToolRouter(handler, { namespace: "pwragent_threads" })
      .buildMcpTools().some((tool) => tool.name === "rename_current_thread")).toBe(false);
  });

  it("offers schedule_follow_up in the unified namespace only, with no thread, actor or role input", async () => {
    const handler = vi.fn(async () => ({ ok: true as const, data: { followUps: {
      activeAgentFollowUps: 0, firedInLastDay: 0, limits: { maxActive: 8, minDelayMinutes: 1, maxFiredPerDay: 12 },
    } } }));
    const router = buildPwrAgentThreadToolRouter(handler);
    const tool = router.buildMcpTools().find((candidate) => candidate.name === "schedule_follow_up");
    if (!tool) throw new Error("Expected schedule_follow_up");
    const schema = tool.inputSchema as { additionalProperties: boolean; properties: Record<string, unknown> };
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties).sort()).toEqual(["action", "at", "delayMinutes", "followUpId", "prompt"]);
    // The description is where an agent learns the prompt must stand alone.
    expect(tool.description).toContain("The prompt must stand alone");
    expect(tool.description).toContain("compacted");
    const args = { action: "create", delayMinutes: 120, prompt: "Check the canary and report." };
    await router.handleMcpToolCall({ backend: "codex", threadId: "waiting", turnId: "turn-1", tool: "schedule_follow_up", args });
    expect(handler).toHaveBeenCalledExactlyOnceWith({
      operation: "schedule_follow_up", context: { backend: "codex", threadId: "waiting", turnId: "turn-1" }, args,
    });
    expect(buildPwrAgentThreadToolRouter(handler, { namespace: "pwragent_threads" }).buildMcpTools()
      .some((candidate) => candidate.name === "schedule_follow_up")).toBe(false);
  });

  it.each(["ci_passed", "compaction_completed"])("exposes %s registrations through the unified dynamic and MCP contracts only", async (when) => {
    const handler = vi.fn(async () => ({ ok: true as const, data: { threadDependencies: { dependencies: [] } } }));
    const router = buildPwrAgentThreadToolRouter(handler);
    const namespace = router.buildDynamicToolSpecs()[0];
    if (namespace.type !== "namespace") throw new Error("Expected namespace");
    const dynamic = namespace.tools.find((tool) => tool.name === "manage_thread_dependencies");
    const mcp = router.buildMcpTools().find((tool) => tool.name === "manage_thread_dependencies");
    expect(mcp?.inputSchema).toEqual(dynamic?.inputSchema);
    const args = { action: "create", conditions: [{ backend: "codex", threadId: when === "compaction_completed" ? "waiting" : "foundation", when }],
      ...(when === "compaction_completed" ? { repeat: true, continuation: "Read /workspace/AGENTS.md; preserve the current assignment." } : {}),
    };
    await router.handleMcpToolCall({ backend: "codex", threadId: "waiting", tool: "manage_thread_dependencies", args });
    expect(handler).toHaveBeenCalledExactlyOnceWith({ operation: "manage_thread_dependencies", context: { backend: "codex", threadId: "waiting" }, args });
    expect(buildPwrAgentThreadToolRouter(handler, { namespace: "pwragent_threads" }).buildMcpTools().some((tool) => tool.name === "manage_thread_dependencies")).toBe(false);
  });

  it("advertises and forwards a pinned peer turn without changing its owner", async () => {
    const handler = vi.fn(async () => ({ ok: true as const, data: { threadDependencies: { dependencies: [] } } }));
    const router = buildPwrAgentThreadToolRouter(handler);
    const tool = router.buildMcpTools().find((candidate) => candidate.name === "manage_thread_dependencies");
    expect(tool?.description).toContain('target: { scope: "remote", instanceId } with turn_completed');
    expect(tool?.inputSchema).toMatchObject({ properties: { conditions: { items: { properties: {
      target: { description: expect.stringContaining("turn_completed") },
    } } } } });
    const args = { action: "create", continuation: "Read the result.", conditions: [{
      backend: "codex", threadId: "worker", when: "turn_completed", turnId: "turn-1",
      target: { scope: "remote", instanceId: "lab" },
    }] };
    await router.handleMcpToolCall({ backend: "codex", threadId: "waiting", tool: "manage_thread_dependencies", args });
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ args }));
  });

  it("keeps the retired Wait Until Done tool callable for old threads, pointing at Continue After", async () => {
    const handler = vi.fn();
    const router = buildPwrAgentThreadToolRouter(handler);
    expect(router.buildMcpTools().map((tool) => tool.name)).not.toContain("manage_thread_merge_holds");
    const result = await router.handleMcpToolCall({ backend: "codex", threadId: "old-thread",
      tool: "manage_thread_merge_holds", args: { action: "create", reason: "Windows validation" } });
    expect(JSON.stringify(result)).toContain("Wait Until Done moved into Continue After");
    expect(handler).not.toHaveBeenCalled();
  });

  it("lets an agent route a dependency to the operator as a reminder card", async () => {
    const handler = vi.fn(async () => ({ ok: true as const, data: { threadDependencies: { dependencies: [] } } }));
    const router = buildPwrAgentThreadToolRouter(handler);
    const tool = router.buildMcpTools().find((candidate) => candidate.name === "manage_thread_dependencies");
    if (!tool) throw new Error("Expected manage_thread_dependencies");
    expect(tool.description).toContain("Set deliver to operator when only the human can do the follow-up.");
    const properties = (tool.inputSchema as { properties: Record<string, { type: string; enum?: string[]; description?: string }> }).properties;
    expect(properties.deliver).toMatchObject({ type: "string", enum: ["agent", "operator"] });
    expect(properties.deliver!.description).toContain("starts no turn");
    expect(properties.deliver!.description).toContain("only the human can act");
    expect(properties.deliver!.description).toContain("failed prerequisite raises the card");
    expect(properties.handoff).toMatchObject({ type: "boolean" });
    expect(properties.handoff!.description).toContain("Only with deliver operator");
    const args = {
      action: "create", deliver: "operator", handoff: false,
      continuation: "Approve the production deploy for #2999",
      conditions: [{ backend: "codex", threadId: "foundation", when: "pr_merged" }],
    };
    await router.handleMcpToolCall({ backend: "codex", threadId: "waiting", tool: "manage_thread_dependencies", args });
    expect(handler).toHaveBeenCalledExactlyOnceWith({ operation: "manage_thread_dependencies", context: { backend: "codex", threadId: "waiting" }, args });
  });
  it("advertises the same project mark-read contract through dynamic tools and MCP", async () => {
    const projectRead = { projectKey: "directory:/repo", instanceId: "local", isLocal: true, changedCount: 140 };
    const handler = vi.fn(async () => ({ ok: true as const, data: { projectRead } }));
    const router = buildPwrAgentThreadToolRouter(handler);
    const namespace = router.buildDynamicToolSpecs()[0];
    if (!namespace || namespace.type !== "namespace") throw new Error("Expected a namespace");
    const dynamic = namespace.tools.find((tool) => tool.name === "mark_project_read");
    const mcp = router.buildMcpTools().find((tool) => tool.name === "mark_project_read");
    expect(mcp?.inputSchema).toEqual(dynamic?.inputSchema);
    expect(mcp?.inputSchema).toMatchObject({ required: ["projectKey"], additionalProperties: false });
    const result = await router.handleMcpToolCall({ backend: "codex", threadId: "manager", tool: "mark_project_read",
      args: { projectKey: "directory:/repo" } });
    expect(result.structuredContent).toEqual({ projectRead });
    expect(handler).toHaveBeenCalledExactlyOnceWith({ operation: "mark_project_read",
      context: { backend: "codex", threadId: "manager" }, args: { projectKey: "directory:/repo" } });
  });

  it("advertises message export and thread maintenance through dynamic tools and MCP only in the unified namespace", async () => {
    const handler = vi.fn(async () => ({ ok: true as const, data: { maintenanceDialog: { opened: true } } }));
    const router = buildPwrAgentThreadToolRouter(handler);
    const namespace = router.buildDynamicToolSpecs()[0];
    if (!namespace || namespace.type !== "namespace") throw new Error("Expected a namespace");
    for (const name of ["export_thread_message", "scan_thread_maintenance", "apply_thread_maintenance", "open_thread_maintenance"]) {
      const dynamic = namespace.tools.find((tool) => tool.name === name);
      const mcp = router.buildMcpTools().find((tool) => tool.name === name);
      expect(dynamic, name).toBeDefined();
      expect(mcp?.inputSchema).toEqual(dynamic?.inputSchema);
      expect(mcp?.inputSchema).toMatchObject({ additionalProperties: false });
      expect(buildPwrAgentThreadToolRouter(handler, { namespace: "pwragent_threads" })
        .buildMcpTools().some((tool) => tool.name === name)).toBe(false);
    }
    const mcpTools = router.buildMcpTools();
    expect(mcpTools.find((tool) => tool.name === "export_thread_message")).toMatchObject({
      annotations: { readOnlyHint: false },
      inputSchema: {
        required: ["backend", "threadId", "messageId", "path"],
        properties: { messageSha256: { type: "string" } },
      },
    });
    expect(mcpTools.find((tool) => tool.name === "apply_thread_maintenance")?.inputSchema)
      .toMatchObject({ required: ["scanId"] });
    expect(mcpTools.find((tool) => tool.name === "scan_thread_maintenance")?.annotations)
      .toMatchObject({ readOnlyHint: true });
    expect(mcpTools.find((tool) => tool.name === "apply_thread_maintenance")?.annotations)
      .toMatchObject({ readOnlyHint: false });
  });

  it("forwards the trusted turn and call to apply_thread_maintenance for its confirmation card", async () => {
    const handler = vi.fn(async () => ({ ok: true as const, data: { maintenanceDialog: { opened: false } } }));
    const router = buildPwrAgentThreadToolRouter(handler);
    await router.handleMcpToolCall({ backend: "claude", threadId: "cleaner", tool: "apply_thread_maintenance",
      args: { scanId: "scan-1", dryRun: true }, turnId: "turn-1", callId: "call-1" });
    expect(handler).toHaveBeenCalledExactlyOnceWith({ operation: "apply_thread_maintenance",
      context: { backend: "claude", threadId: "cleaner", turnId: "turn-1", callId: "call-1" },
      args: { scanId: "scan-1", dryRun: true } });
    handler.mockClear();
    await router.handleMcpToolCall({ backend: "claude", threadId: "cleaner", tool: "scan_thread_maintenance",
      args: {}, turnId: "turn-1", callId: "call-2" });
    expect(handler).toHaveBeenCalledExactlyOnceWith({ operation: "scan_thread_maintenance",
      context: { backend: "claude", threadId: "cleaner" }, args: {} });
  });

  it("projects thread tools and dispatches with Agent thread context", async () => {
    const handler = vi.fn(async () => ({
      ok: true as const,
      data: {
        threads: [],
        totalCount: 0,
        limit: 10,
        truncated: false,
      },
    }));
    const router = buildPwrAgentThreadToolRouter(handler);

    expect(router.buildDynamicToolSpecs()).toEqual([
      expect.objectContaining({
        type: "namespace",
        name: "pwragent",
        tools: expect.arrayContaining([
        expect.objectContaining({
          type: "function",
          name: "search_threads",
        }),
        expect.objectContaining({
          type: "function",
          name: "read_thread",
        }),
        expect.objectContaining({
          type: "function",
          name: "get_thread_status",
        }),
        expect.objectContaining({
          type: "function",
          name: "mutate_thread",
        }),
        expect.objectContaining({
          type: "function",
          name: "mark_project_read",
          inputSchema: expect.objectContaining({ required: ["projectKey"] }),
        }),
        ]),
      }),
    ]);
    const namespace = router.buildDynamicToolSpecs()[0];
    expect(namespace?.type).toBe("namespace");
    if (!namespace || namespace.type !== "namespace") {
      throw new Error("Expected PwrAgent namespace tool spec.");
    }
    const tools = namespace.tools;
    const getThreadStatus = tools.find(
      (tool) => tool.name === "get_thread_status",
    );
    expect(getThreadStatus?.description).toContain(
      "Reading this status does not start or convert an Auto-fix repair turn",
    );
    expect(getThreadStatus?.description).toContain(
      "autoFixActive only reports whether the inspected thread owns automatic monitoring",
    );
    expect(getThreadStatus?.description).toContain(
      "The current turn is a repair turn only when PwrAgent started it with an Auto-fix PR event",
    );
    expect(getThreadStatus?.description).toContain(
      "When it is false, do not assume PwrAgent will dispatch a repair turn",
    );
    const checkPullRequestStatus = tools.find(
      (tool) => tool.name === "check_thread_pull_request_status",
    );
    expect(checkPullRequestStatus?.description).toContain(
      "Calling this tool does not start or convert an Auto-fix repair turn",
    );
    expect(checkPullRequestStatus?.description).toContain(
      "Monitoring ownership does not mean another agent is repairing the PR",
    );
    expect(checkPullRequestStatus?.description).toContain(
      "During such a turn, continue only the reported repair and ignore unrelated prior context",
    );
    expect(checkPullRequestStatus?.description).toContain(
      "When it is false, do not assume PwrAgent will dispatch a repair turn",
    );
    expect(checkPullRequestStatus?.description).not.toContain(
      "In any other turn",
    );
    expect(tools.find((tool) => tool.name === "watch_thread_pull_request"))
      .toMatchObject({
        name: "watch_thread_pull_request",
        description: expect.stringContaining("After creation, end the turn"),
        // List and cancel are optional actions, so an older call still arms.
        inputSchema: expect.objectContaining({
          properties: expect.objectContaining({
            action: expect.objectContaining({ enum: ["watch", "list", "cancel"] }),
            watchId: expect.objectContaining({ type: "string" }),
          }),
        }),
      });
    expect(tools.find((tool) => tool.name === "watch_thread_pull_request")?.inputSchema)
      .not.toHaveProperty("required");
    expect(tools.find((tool) => tool.name === "read_thread")).toMatchObject({
      description: expect.stringContaining("bounded aggregate pricing"),
      inputSchema: expect.objectContaining({
        properties: expect.objectContaining({
          instanceId: expect.objectContaining({ type: "string" }),
          includeRemote: expect.objectContaining({ type: "boolean" }),
          includeEvaluation: expect.objectContaining({
            type: "boolean",
            description: expect.stringContaining("bounded aggregate pricing"),
          }),
        }),
      }),
    });
    const readThread = tools.find((tool) => tool.name === "read_thread");
    expect(readThread?.description).toContain("nextTextOffset");
    expect(readThread?.inputSchema).toMatchObject({
      properties: {
        verbatim: { type: "boolean" }, itemId: { type: "string" },
        textCursor: { type: "string" }, textOffset: { type: "integer", minimum: 0 },
      },
    });
    expect(readThread?.description).toContain("read.status");
    expect(readThread?.description).toContain("read.lastAssistantMessage");
    expect(readThread?.description).toContain("JSON text");
    expect(tools.find((tool) => tool.name === "get_thread_status"))
      .toMatchObject({
        inputSchema: expect.objectContaining({
          properties: expect.objectContaining({
            instanceId: expect.objectContaining({ type: "string" }),
            includeRemote: expect.objectContaining({ type: "boolean" }),
          }),
        }),
      });
    for (const name of ["search_threads", "mutate_thread"]) {
      expect(tools.find((tool) => tool.name === name)).toMatchObject({
        inputSchema: expect.objectContaining({
          properties: expect.objectContaining({
            instanceId: expect.objectContaining({ type: "string" }),
            includeRemote: expect.objectContaining({ type: "boolean" }),
          }),
        }),
      });
    }

    await expect(
      router.handleDynamicToolCall({
        backend: "codex",
        call: {
          threadId: "agent-thread",
          turnId: "turn-1",
          callId: "call-1",
          namespace: "pwragent",
          tool: "search_threads",
          arguments: {
            query: "PwrAgent",
            limit: 5,
          },
        },
      }),
    ).resolves.toEqual({
      success: true,
      contentItems: [
        {
          type: "inputText",
          text: JSON.stringify(
            {
              threads: [],
              totalCount: 0,
              limit: 10,
              truncated: false,
            },
            null,
            2,
          ),
        },
      ],
    });
    expect(handler).toHaveBeenCalledWith({
      operation: "search_threads",
      context: {
        backend: "codex",
        threadId: "agent-thread",
        callId: "call-1",
      },
      args: {
        query: "PwrAgent",
        limit: 5,
      },
    });
  });

  it("advertises mutate_threads in the unified namespace only and forwards turnId", async () => {
    const bulkMutation = {
      dryRun: false,
      summary: { total: 2, applied: 2, skipped: 0, failed: 0, cleanupPending: 2 },
      results: [],
    };
    const handler = vi.fn(async () => ({ ok: true as const, data: { bulkMutation } }));
    const router = buildPwrAgentThreadToolRouter(handler);
    const namespace = router.buildDynamicToolSpecs()[0];
    if (!namespace || namespace.type !== "namespace") throw new Error("Expected a namespace");
    const dynamic = namespace.tools.find((tool) => tool.name === "mutate_threads");
    const mcp = router.buildMcpTools().find((tool) => tool.name === "mutate_threads");
    expect(dynamic).toBeDefined();
    expect(mcp?.inputSchema).toEqual(dynamic?.inputSchema);
    expect(mcp?.inputSchema).toMatchObject({
      additionalProperties: false,
      required: ["targets"],
      properties: expect.objectContaining({
        targets: expect.objectContaining({ type: "array", minItems: 1, maxItems: 100 }),
        archive: expect.objectContaining({ type: "boolean" }),
        waitForCleanup: expect.objectContaining({ type: "boolean" }),
        settled: expect.objectContaining({ type: "boolean" }),
        unread: expect.objectContaining({ type: "boolean" }),
        pinned: expect.objectContaining({ type: "boolean" }),
        locked: expect.objectContaining({ type: "boolean" }),
        lockNote: expect.objectContaining({ type: "string" }),
        dryRun: expect.objectContaining({ type: "boolean" }),
      }),
    });
    expect(buildPwrAgentThreadToolRouter(handler, { namespace: "pwragent_threads" })
      .buildMcpTools().some((tool) => tool.name === "mutate_threads")).toBe(false);

    const args = {
      targets: [
        { backend: "codex", threadId: "child-1" },
        { backend: "codex", threadId: "child-2" },
      ],
      archive: true,
    };
    const result = await router.handleMcpToolCall({
      backend: "codex",
      threadId: "coordinator",
      turnId: "turn-9",
      tool: "mutate_threads",
      args,
    });
    expect(result.structuredContent).toEqual({ bulkMutation });
    expect(handler).toHaveBeenCalledExactlyOnceWith({
      operation: "mutate_threads",
      context: { backend: "codex", threadId: "coordinator", turnId: "turn-9" },
      args,
    });
  });
});
