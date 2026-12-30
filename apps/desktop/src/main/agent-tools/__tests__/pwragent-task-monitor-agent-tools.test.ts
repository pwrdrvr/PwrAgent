import { describe, expect, it, vi } from "vitest";
import { resolveAgentToolCatalogs } from "../agent-tool-catalog-registry";
import { PWRAGENT_AGENT_TOOL_NAMESPACE_DESCRIPTION } from "../agent-tool-router";
import { buildPwrAgentTaskMonitorToolRouter } from "../pwragent-task-monitor-agent-tools";

describe("PwrAgent task monitor agent tools", () => {
  it("includes monitor creation and cancellation in both parent transports", () => {
    const context = { appManagementAllowed: true };
    const catalogs = resolveAgentToolCatalogs(context);
    const mcpCatalogs = resolveAgentToolCatalogs(
      context,
      { taskMonitorRole: "all" },
    );
    const dynamicTools = catalogs
      .flatMap((catalog) => catalog.dynamicTools)
      .flatMap((tool) =>
        tool.type === "namespace"
          ? tool.tools.map((nestedTool) => ({
              name: nestedTool.name,
              description: nestedTool.description,
              inputSchema: nestedTool.inputSchema,
            }))
          : [{
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            }],
      )
      .sort((left, right) => left.name.localeCompare(right.name));
    const mcpTools = mcpCatalogs
      .flatMap((catalog) => catalog.router.buildMcpTools())
      .sort((left, right) => left.name.localeCompare(right.name));

    const dynamicOnlyToolNames = new Set([
      "inspect_messaging_pdfs",
      "render_messaging_pdf_pages",
      "search_messaging_pdf_text",
    ]);
    // 36 since manage_mcp_connections joined the namespace, 37 with
    // read_star_map_view, 38 with fly_star_map_to, 40 with
    // highlight_star_map_threads and set_star_map_view, 41 with push_instance_file,
    // 43 with search_mcp_tools and call_mcp_tool, 44 with handoff_instance_thread,
    // 45 with read_operator_focus, 46 with list_attention_threads,
    // 47 with mark_project_read, 50 with the three thread to-do tools,
    // 52 with rename_current_thread, 59 with the seven forge read tools,
    // 63 with the four review-tracking tools, 64 with manage_thread_dependencies,
    // 65 with read_tool_guide, 66 with graphical open_thread,
    // 69 with the three Federation service tools, 87 with the 18 GitHub
    // pull request, issue and artifact tools, 90 with the two retained messaging tools,
    // 91 with rerun_failed_ci_jobs, 94 with the three thread maintenance tools
    // (explicit merge holds, briefly 92, folded into manage_thread_dependencies),
    // 95 with explicit register_thread_worktree, 100 with the five
    // OpenAI Decisions tools, 102 with original attachment listing and export,
    // 104 with decisions_batch_results and decisions_batch_cancel,
    // 105 with schedule_follow_up, 106 with agent_memory, 107 with list_stacks, 110 with local stack operations.
    // 111 with publish_stack_layer, 112 with notify_operator, 113 with create_pull_request_stack,
    // 115 with list_thread_terminals and read_terminal_output,
    // 124 with the nine Factory tools,
    // 125 with bulk mutate_threads,
    // 126 with review_factory_pr,
    // 127 with manage_thread_reactions,
    // 128 with detach_thread_pull_request,
    // 132 with the four GitHub pull request artifact tools,
    // 133 with get_federation_telemetry,
    // 134 with configure_federation_observability,
    // 135 with export_thread_message,
    // 137 with recipient inbox inspection and handling,
    // 139 with explicit cross-project portfolio reads and changes.
    expect(dynamicTools).toHaveLength(139);
    for (const name of [
      "agent_memory",
      "export_thread_message",
      "list_pending_thread_messages",
      "handle_pending_thread_messages",
      "get_federation_telemetry",
      "configure_federation_observability",
      "detach_thread_pull_request",
      "manage_thread_reactions",
      "mutate_threads",
      "list_thread_terminals",
      "read_terminal_output",
      "read_factory_project_setup",
      "configure_factory_project_workflow",
      "read_factory_portfolio",
      "manage_factory_portfolio",
      "read_factory_state",
      "read_factory_pr_evidence",
      "focus_factory_item",
      "assess_factory_pr",
      "prepare_factory_pr",
      "review_factory_pr",
      "merge_factory_pr",
      "schedule_factory_merge_after_ready",
      "scan_thread_maintenance",
      "apply_thread_maintenance",
      "open_thread_maintenance",
      "list_messaging_attachments",
      "export_messaging_attachment",
      "list_stacks",
      "plan_stack_operation",
      "apply_stack_operation",
      "manage_stack_operation",
      "publish_stack_layer",
      "create_pull_request_stack",
    ]) {
      expect(dynamicTools.map((tool) => tool.name)).toContain(name);
      expect(mcpTools.map((tool) => tool.name)).toContain(name);
    }
    expect(dynamicTools.map((tool) => tool.name)).toContain("rerun_failed_ci_jobs");
    expect(mcpTools.map((tool) => tool.name)).toContain("rerun_failed_ci_jobs");
    expect(dynamicTools.map((tool) => tool.name)).toContain("download_ci_artifact");
    expect(mcpTools.map((tool) => tool.name)).toContain("download_ci_artifact");
    // Retired into manage_thread_dependencies; callable for old threads, never advertised.
    expect(dynamicTools.map((tool) => tool.name)).not.toContain("manage_thread_merge_holds");
    expect(dynamicTools.map((tool) => tool.name)).toContain("open_thread");
    expect(mcpTools.map((tool) => tool.name)).toContain("open_thread");
    expect(dynamicTools.map((tool) => tool.name))
      .toContain("manage_thread_dependencies");
    expect(mcpTools).toEqual(expect.arrayContaining(
      dynamicTools.filter((tool) => !dynamicOnlyToolNames.has(tool.name))
        .map((tool) => expect.objectContaining(tool)),
    ));
    expect(mcpTools.map((tool) => tool.name))
      .toContain("create_monitor_delegation");
    expect(mcpTools.map((tool) => tool.name))
      .toContain("cancel_monitor_delegation");
    expect(mcpTools.map((tool) => tool.name))
      .toContain("inject_progress");
    expect(mcpTools.map((tool) => tool.name))
      .toContain("complete_monitoring");
    expect(mcpTools.map((tool) => tool.name))
      .toContain("start_review");
    expect(mcpTools.map((tool) => tool.name))
      .toContain("stop_thread");
    expect(mcpTools.map((tool) => tool.name))
      .toContain("steer_thread");
    expect(mcpTools.map((tool) => tool.name))
      .toContain("send_messaging_file");
    expect(mcpTools.map((tool) => tool.name))
      .toContain("push_instance_file");
    expect(mcpTools.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      "advertise_service",
      "list_services",
      "remove_service",
    ]));
    expect(mcpTools.map((tool) => tool.name))
      .toContain("handoff_instance_thread");
    expect(mcpTools.map((tool) => tool.name))
      .toContain("read_star_map_view");
    expect(mcpTools.map((tool) => tool.name))
      .toContain("fly_star_map_to");
    expect(mcpTools.map((tool) => tool.name))
      .toContain("highlight_star_map_threads");
    expect(mcpTools.map((tool) => tool.name))
      .toContain("set_star_map_view");
    expect(mcpTools.map((tool) => tool.name))
      .toContain("read_operator_focus");
    expect(mcpTools.map((tool) => tool.name))
      .not.toEqual(expect.arrayContaining([...dynamicOnlyToolNames]));
    const createMonitorTool = mcpTools.find(
      (tool) => tool.name === "create_monitor_delegation",
    );
    expect(createMonitorTool?.description).toContain(
      "Omit preferredModel and preferredReasoningEffort",
    );
    expect(createMonitorTool?.description).toContain(
      "Never pass the parent's own model or effort",
    );
    expect(createMonitorTool?.description).toContain(
      "A request to watch or wait for CI uses the applicable CI wait below",
    );
    expect(createMonitorTool?.description).toContain(
      "when the operator explicitly requests one",
    );
    expect(createMonitorTool?.description).toContain(
      "manage_thread_dependencies (Continue After)",
    );
    expect(createMonitorTool?.description).toContain(
      "A successful response means the monitor thread and turn have started",
    );
    expect(createMonitorTool?.description).toContain(
      "Do not inspect the monitor thread, poll, or sleep in the parent",
    );
    expect(createMonitorTool?.inputSchema).toMatchObject({
      properties: {
        task: {
          description: expect.stringContaining("Self-contained polling procedure"),
        },
        pollIntervalSeconds: {
          description: expect.stringContaining("Polling and heartbeat cadence"),
        },
        preferredModel: {
          description: expect.stringContaining(
            "Only a lightweight model, such as a Luna or mini model, is accepted",
          ),
        },
        preferredReasoningEffort: {
          description: expect.stringContaining(
            "Only medium or lower is accepted",
          ),
        },
      },
    });
    const cancelMonitorTool = mcpTools.find(
      (tool) => tool.name === "cancel_monitor_delegation",
    );
    expect(cancelMonitorTool?.description).toContain(
      "Use this instead of send_message_to_thread",
    );
    expect(cancelMonitorTool?.inputSchema).toMatchObject({
      required: ["monitorId"],
    });
  });

  it("keeps reflected descriptions at 20 words or fewer", () => {
    const descriptions = new Set<string>([
      PWRAGENT_AGENT_TOOL_NAMESPACE_DESCRIPTION,
    ]);
    const visit = (value: unknown): void => {
      if (!value || typeof value !== "object") {
        return;
      }
      for (const [key, child] of Object.entries(value)) {
        if (key === "description" && typeof child === "string") {
          descriptions.add(child);
        } else {
          visit(child);
        }
      }
    };
    for (const catalog of resolveAgentToolCatalogs({ appManagementAllowed: true })) {
      visit(catalog.dynamicTools);
    }

    for (const description of descriptions) {
      expect(description).not.toContain(";");
      for (const sentence of description.split(/[.!?]+(?:\s|$)/u)) {
        const wordCount = sentence.trim().split(/\s+/u).filter(Boolean).length;
        expect(wordCount, sentence).toBeLessThanOrEqual(20);
      }
    }
  });

  it("dispatches dynamic and MCP monitor creation with matching ACP context", async () => {
    const handler = vi.fn(async () => ({
      ok: true as const,
      operation: "create_monitor_delegation" as const,
      data: {
        monitorId: "monitor-1",
        parentThreadId: "thread-1",
        preferredModel: "gpt-5.6-luna",
        preferredReasoningEffort: "medium",
        pollIntervalSeconds: 30,
        heartbeatIntervalSeconds: 30,
        startupTimeoutSeconds: 45,
        startedByPwrAgent: true,
        startupConfirmed: true as const,
        parentShouldPoll: false as const,
        completionWakesParentByDefault: true as const,
        parentAgentGuidance: "Wait for completion.",
        prompt: "Monitor the task.",
      },
    }));
    const router = buildPwrAgentTaskMonitorToolRouter(handler);

    const dynamicResponse = await router.handleDynamicToolCall({
      backend: "acp:grok",
      call: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "dynamic-call-1",
        namespace: "pwragent",
        tool: "create_monitor_delegation",
        arguments: {
          task: "Watch PR checks.",
          pollIntervalSeconds: 30,
        },
      },
    });
    const mcpResponse = await router.handleMcpToolCall({
      backend: "acp:grok",
      threadId: "thread-1",
      turnId: "turn-1",
      callId: "call-1",
      tool: "create_monitor_delegation",
      args: {
        task: "Watch PR checks.",
        pollIntervalSeconds: 30,
      },
    });

    expect(mcpResponse).toMatchObject({
      structuredContent: {
        monitorId: "monitor-1",
        parentThreadId: "thread-1",
      },
    });
    expect(dynamicResponse).toMatchObject({ success: true });
    const dynamicText = dynamicResponse.contentItems.find(
      (item) => item.type === "inputText",
    )?.text;
    expect(JSON.parse(dynamicText ?? "{}"))
      .toEqual(mcpResponse.structuredContent);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenNthCalledWith(1, {
      operation: "create_monitor_delegation",
      context: {
        backend: "acp:grok",
        threadId: "thread-1",
        turnId: "turn-1",
      },
      args: {
        task: "Watch PR checks.",
        monitorContext: undefined,
        cwd: undefined,
        pollIntervalSeconds: 30,
        preferredModel: undefined,
        preferredReasoningEffort: undefined,
        finalHandoffPrompt: undefined,
      },
    });
    expect(handler).toHaveBeenNthCalledWith(2, {
      operation: "create_monitor_delegation",
      context: {
        backend: "acp:grok",
        threadId: "thread-1",
        turnId: "turn-1",
      },
      args: {
        task: "Watch PR checks.",
        monitorContext: undefined,
        cwd: undefined,
        pollIntervalSeconds: 30,
        preferredModel: undefined,
        preferredReasoningEffort: undefined,
        finalHandoffPrompt: undefined,
      },
    });
  });

  it("dispatches dynamic and MCP monitor cancellation with matching context", async () => {
    const handler = vi.fn(async () => ({
      ok: true as const,
      operation: "cancel_monitor_delegation" as const,
      data: {
        monitorId: "monitor-1",
        parentThreadId: "thread-1",
        injected: true as const,
        outcome: "cancelled" as const,
        completionSource: { type: "parent_cancel" as const },
      },
    }));
    const router = buildPwrAgentTaskMonitorToolRouter(handler);

    const dynamicResponse = await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "dynamic-call-1",
        namespace: "pwragent",
        tool: "cancel_monitor_delegation",
        arguments: {
          monitorId: "monitor-1",
          reason: "Wrong runner was selected.",
        },
      },
    });
    const mcpResponse = await router.handleMcpToolCall({
      backend: "codex",
      threadId: "thread-1",
      turnId: "turn-1",
      callId: "call-1",
      tool: "cancel_monitor_delegation",
      args: {
        monitorId: "monitor-1",
        reason: "Wrong runner was selected.",
      },
    });

    expect(dynamicResponse).toMatchObject({ success: true });
    expect(mcpResponse).toMatchObject({
      structuredContent: {
        monitorId: "monitor-1",
        outcome: "cancelled",
      },
    });
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenNthCalledWith(1, {
      operation: "cancel_monitor_delegation",
      context: {
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
      },
      args: {
        monitorId: "monitor-1",
        reason: "Wrong runner was selected.",
      },
    });
    expect(handler).toHaveBeenNthCalledWith(2, {
      operation: "cancel_monitor_delegation",
      context: {
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
      },
      args: {
        monitorId: "monitor-1",
        reason: "Wrong runner was selected.",
      },
    });
  });
});
