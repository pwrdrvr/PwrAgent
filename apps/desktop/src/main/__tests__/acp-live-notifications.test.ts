import { describe, expect, it } from "vitest";
import { buildLiveToolDetails } from "../../renderer/src/features/thread-detail/live-transcript-activity";
import {
  acpContextWindowFill,
  acpContextWindowNotification,
  AcpLiveToolUpdateResolver,
  acpLiveUpdateNotifications,
  AcpModelRetryTracker,
  acpToolUpdateNotifications,
  acpTurnCompletedUsageNotification,
  readAcpContextTokens,
} from "../acp/acp-live-notifications";
import { AcpSessionReplayNormalizer, acpSessionReplayNormalizerOptions } from "../acp/acp-session-normalizer";

describe("acpToolUpdateNotifications", () => {
  it("marks Grok's exit_plan_mode call as proposing a plan, and no other call", () => {
    const item = (update: Record<string, unknown>) => (acpToolUpdateNotifications({
      threadId: "session-1",
      turnId: "turn-1",
      update,
    })[0]?.params as { item?: Record<string, unknown> } | undefined)?.item;

    // Grok 1.0.92 capture shape: the plan file edit, then the exit call.
    expect(item({
      sessionUpdate: "tool_call", toolCallId: "call-2", title: "exit_plan_mode", rawInput: {},
      _meta: { "x.ai/tool": { name: "exit_plan_mode", kind: "exit_plan" } },
    })?.proposesPlan).toBe(true);
    expect(item({
      sessionUpdate: "tool_call", toolCallId: "call-1", status: "completed",
      rawInput: { variant: "SearchReplace", file_path: "/home/operator/.grok/sessions/%2Fwork/01a27f20/plan.md", old_string: "", new_string: "# Plan" },
      _meta: { "x.ai/tool": { name: "search_replace" } },
    })).not.toHaveProperty("proposesPlan");
  });

  it("exposes the invoked Grok MCP tool and arguments rather than its UseTool wrapper", () => {
    const notifications = acpToolUpdateNotifications({
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "mcp-1",
        title: "use_tool",
        kind: "other",
        status: "in_progress",
        rawInput: {
          variant: "UseTool",
          tool_name: "pwragent__list_federation_instances",
          tool_input: { query: "Fixture", includeLoad: false },
        },
        _meta: {
          "x.ai/tool": { name: "use_tool", kind: "use_tool", namespace: "grok_build" },
        },
      },
    });

    expect(notifications[0]).toMatchObject({
      params: {
        item: {
          command: 'pwragent__list_federation_instances\n{\n  "query": "Fixture",\n  "includeLoad": false\n}',
          commandSource: "tool",
          commandToolName: "pwragent__list_federation_instances",
          toolName: "pwragent__list_federation_instances",
          commandActions: [{ type: "unknown", name: "pwragent__list_federation_instances" }],
        },
      },
    });
  });

  it("uses an explicit diagnostic when an ACP terminal update lacks tool metadata", () => {
    const notifications = acpToolUpdateNotifications({
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "sparse-tool-1",
        status: "completed",
      },
    });

    expect(notifications[0]).toMatchObject({
      method: "item/completed",
      params: {
        item: {
          command: "Tool details unavailable",
          status: "completed",
        },
      },
    });
  });

  it("retains a Grok-shaped call's metadata for its sparse terminal update", () => {
    const resolver = new AcpLiveToolUpdateResolver();
    const context = {
      backendId: "acp:grok",
      threadId: "session-1",
      turnId: "turn-1",
    };
    const started = resolver.resolve({
      ...context,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call-grok-read-1",
        kind: "read",
        title: "read_file",
        rawInput: { path: "/repo/docs/working-updates.md" },
        status: "in_progress",
      },
    });
    const completed = resolver.resolve({
      ...context,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-grok-read-1",
        status: "Completed",
      },
    });

    expect(started).toBeDefined();
    expect(completed).toEqual(expect.objectContaining({
      kind: "read",
      status: "Completed",
      title: "read_file",
    }));
    expect(acpToolUpdateNotifications({
      threadId: context.threadId,
      turnId: context.turnId,
      update: completed!,
    })).toEqual([
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          item: expect.objectContaining({
            commandActions: [
              {
                type: "read",
                path: "/repo/docs/working-updates.md",
                name: "read_file",
              },
            ],
            status: "completed",
          }),
        }),
      }),
    ]);
  });

  it("enriches an ACP terminal tool when its start arrives late without resurrecting it", () => {
    const resolver = new AcpLiveToolUpdateResolver();
    const context = {
      backendId: "acp:grok",
      threadId: "session-1",
      turnId: "turn-1",
    };

    expect(resolver.resolve({
      ...context,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "out-of-order-1",
        status: "completed",
      },
    })).toBeUndefined();
    const enrichedTerminal = resolver.resolve({
      ...context,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "out-of-order-1",
        kind: "read",
        title: "Read config.toml",
        rawInput: { path: "/repo/config.toml" },
        status: "in_progress",
      },
    });
    expect(enrichedTerminal).toMatchObject({
      kind: "read",
      status: "completed",
      title: "Read config.toml",
    });
    expect(acpToolUpdateNotifications({
      threadId: context.threadId,
      turnId: context.turnId,
      update: enrichedTerminal!,
    })).toEqual([
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          item: expect.objectContaining({
            id: "out-of-order-1",
            status: "completed",
          }),
        }),
      }),
    ]);
  });

  it("keeps ACP terminal metadata and output for follow-up terminal updates", () => {
    const resolver = new AcpLiveToolUpdateResolver();
    const context = {
      backendId: "acp:grok",
      threadId: "session-1",
      turnId: "turn-1",
    };

    expect(resolver.resolve({
      ...context,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "grok-read-1",
        kind: "read",
        title: "Read config.toml",
        rawInput: { path: "/repo/config.toml" },
        status: "in_progress",
      },
    })).toBeDefined();
    expect(resolver.resolve({
      ...context,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "grok-read-1",
        kind: "tool",
        title: "tool",
        status: "completed",
      },
    })).toMatchObject({
      kind: "read",
      title: "Read config.toml",
      status: "completed",
    });

    const enrichedCompletion = resolver.resolve({
      ...context,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "grok-read-1",
        status: "completed",
        content: { type: "text", text: "Read 42 lines" },
      },
    });
    expect(enrichedCompletion).toMatchObject({
      kind: "read",
      title: "Read config.toml",
      status: "completed",
      content: { type: "text", text: "Read 42 lines" },
    });
    expect(acpToolUpdateNotifications({
      threadId: context.threadId,
      turnId: context.turnId,
      update: enrichedCompletion!,
    })).toEqual([
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          item: expect.objectContaining({
            command: "Read config.toml",
            data: { output: "Read 42 lines" },
            status: "completed",
          }),
        }),
      }),
    ]);
  });

  it("holds an uncorrelated sparse ACP terminal only until its turn completes", () => {
    const resolver = new AcpLiveToolUpdateResolver();
    const context = {
      backendId: "acp:grok",
      threadId: "session-1",
      turnId: "turn-1",
    };

    expect(resolver.resolve({
      ...context,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "sparse-terminal-1",
        status: "Completed",
      },
    })).toBeUndefined();
    expect(resolver.drainDeferredTerminalUpdates(context)).toEqual([
      expect.objectContaining({
        toolCallId: "sparse-terminal-1",
        status: "Completed",
      }),
    ]);
    expect(resolver.drainDeferredTerminalUpdates(context)).toEqual([]);
  });

  it("emits a rich Grok web-search terminal without waiting for turn completion", () => {
    const resolver = new AcpLiveToolUpdateResolver();
    const context = {
      backendId: "acp:grok",
      threadId: "session-1",
      turnId: "turn-1",
    };
    const resolved = resolver.resolve({
      ...context,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "ws_grok-search-1",
        status: "completed",
        title: "Web search:",
        rawOutput: {
          action: {
            type: "search",
            query: "Grok ACP tool completion",
            sources: [
              { type: "url", url: "https://docs.x.ai/developers" },
            ],
          },
        },
      },
    });

    expect(resolved).toBeDefined();
    expect(resolver.drainDeferredTerminalUpdates(context)).toEqual([]);
    expect(acpToolUpdateNotifications({
      threadId: context.threadId,
      turnId: context.turnId,
      update: resolved!,
    })).toEqual([
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          item: expect.objectContaining({
            id: "ws_grok-search-1",
            type: "webSearch",
            status: "completed",
            arguments: { query: "Grok ACP tool completion" },
          }),
        }),
      }),
    ]);
  });

  it("keeps malformed ACP calls distinct when the provider omits an item id", () => {
    const resolver = new AcpLiveToolUpdateResolver();
    const context = {
      backendId: "acp:grok",
      threadId: "session-1",
      turnId: "turn-1",
    };
    const first = resolver.resolve({
      ...context,
      update: { sessionUpdate: "tool_call_update", status: "completed" },
    });
    const second = resolver.resolve({
      ...context,
      update: { sessionUpdate: "tool_call_update", status: "completed" },
    });

    expect(first?.itemId).toBe("pwragent:anonymous-acp-tool:1");
    expect(second?.itemId).toBe("pwragent:anonymous-acp-tool:2");
  });

  it("maps ACP tool calls to live item notifications", () => {
    const notifications = acpToolUpdateNotifications({
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "read-file-1",
        kind: "read",
        title: "README.md",
        status: "in_progress",
        locations: [{ path: "/repo/README.md" }],
      },
    });

    expect(notifications).toEqual([
      {
        method: "item/started",
        params: {
          threadId: "session-1",
          turnId: "turn-1",
          item: expect.objectContaining({
            id: "read-file-1",
            type: "commandExecution",
            status: "in_progress",
            toolName: "read",
            command: "README.md",
            commandActions: [
              {
                type: "read",
                path: "/repo/README.md",
                name: "README.md",
              },
            ],
          }),
        },
      },
    ]);
  });

  it("maps nested ACP tool update content into live output", () => {
    const notifications = acpToolUpdateNotifications({
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "grep-1",
        kind: "search",
        title: "'MODE_UPDATE'",
        status: "completed",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Found 3 matching lines",
            },
          },
        ],
      },
    });

    expect(notifications).toEqual([
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          item: expect.objectContaining({
            id: "grep-1",
            status: "completed",
            command: "'MODE_UPDATE'",
            data: {
              output: "Found 3 matching lines",
            },
            commandActions: [
              {
                type: "search",
                name: "'MODE_UPDATE'",
              },
            ],
          }),
        }),
      }),
    ]);
  });

  it("strips terminal control sequences from live ACP tool output", () => {
    const notifications = acpToolUpdateNotifications({
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "gh-pr-list-1",
        kind: "execute",
        title: "Shell",
        status: "completed",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "\u001b[1;37m{\u001b[0m\u001b[1;34m\"number\"\u001b[0m: 1014}",
            },
          },
        ],
      },
    });

    expect(notifications).toEqual([
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          item: expect.objectContaining({
            id: "gh-pr-list-1",
            data: {
              output: "{\"number\": 1014}",
            },
          }),
        }),
      }),
    ]);
  });

  it("keeps non-shell ACP content with command fields as live output", () => {
    const output = "{\"command\":\"npm view pnpm\",\"result\":\"found text\"}";
    const notifications = acpToolUpdateNotifications({
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "search-1",
        kind: "search",
        title: "Search package metadata",
        status: "completed",
        content: {
          type: "text",
          text: output,
        },
      },
    });

    expect(notifications).toEqual([
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          item: expect.objectContaining({
            id: "search-1",
            command: "Search package metadata",
            data: {
              output,
            },
            commandActions: [
              {
                type: "search",
                name: "Search package metadata",
              },
            ],
          }),
        }),
      }),
    ]);
  });

  it("maps Kimi snake_case ACP tool updates to stable live item ids", () => {
    const notifications = acpToolUpdateNotifications({
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        session_update: "tool_call_update",
        tool_call_id: "turn-1:tool-7",
        title: "pnpm build",
        status: "in_progress",
      },
    });

    expect(notifications).toEqual([
      expect.objectContaining({
        method: "item/started",
        params: expect.objectContaining({
          item: expect.objectContaining({
            id: "turn-1:tool-7",
            command: "pnpm build",
            toolName: "tool",
            status: "in_progress",
          }),
        }),
      }),
    ]);
  });

  it("extracts Kimi shell commands from raw input and command JSON content", () => {
    const notifications = acpToolUpdateNotifications({
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "2:tool_FepVvUHmSL1YkNrQrdMD9alt",
        kind: "execute",
        title: "Bash",
        status: "in_progress",
        rawInput: { command: "npm view pnpm" },
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "{\"command\":\"npm view pnpm\"}",
            },
          },
        ],
      },
    });

    const params = notifications[0]?.params as
      | { item?: Record<string, unknown> }
      | undefined;
    const item = params?.item;
    expect(item).toMatchObject({
      id: "2:tool_FepVvUHmSL1YkNrQrdMD9alt",
      command: "npm view pnpm",
    });
    expect(item?.data).toBeUndefined();
  });

  it("uses Grok command descriptions as live command labels", () => {
    const command = "python3 - <<'PY'\nprint('Grok 4.5')\nPY";
    const description = "Inspect Grok 4.5 model cache entry";
    const notifications = acpToolUpdateNotifications({
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "run-terminal-1",
        kind: "execute",
        title: `Execute \`${command}\``,
        status: "completed",
        rawInput: {
          variant: "Bash",
          command,
          description,
        },
        content: {
          type: "text",
          text: "Grok 4.5",
        },
      },
    });

    expect(notifications).toEqual([
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          item: expect.objectContaining({
            id: "run-terminal-1",
            command,
            commandActions: [
              {
                type: "unknown",
                name: description,
              },
            ],
            data: {
              output: "Grok 4.5",
            },
          }),
        }),
      }),
    ]);
  });

  it("surfaces Grok search arguments as a structured tool invocation", () => {
    const notifications = acpToolUpdateNotifications({
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "grep-1",
        title: "grep",
        rawInput: {
          pattern: "grok",
          glob: "*.{ts,tsx,md,json}",
          head_limit: 20,
        },
        _meta: {
          "x.ai/tool": {
            name: "grep",
            kind: "search",
          },
        },
      },
    });

    expect(notifications).toEqual([
      expect.objectContaining({
        method: "item/started",
        params: expect.objectContaining({
          item: expect.objectContaining({
            id: "grep-1",
            command:
              'grep(pattern="grok", glob="*.{ts,tsx,md,json}", head_limit=20)',
            commandSource: "tool",
          }),
        }),
      }),
    ]);
  });

  it("maps Grok web search output to a web search item with its query and sources", () => {
    const notifications = acpToolUpdateNotifications({
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "ws_grok-search-1",
        status: "completed",
        title: "Web search:",
        rawOutput: {
          action: {
            type: "search",
            query: "Grok 4.5 image support",
            sources: [
              { type: "url", url: "https://x.ai/news/grok-4-5" },
              {
                type: "url",
                title: "Models",
                url: "https://docs.x.ai/developers/models",
              },
            ],
          },
        },
      },
    });

    expect(notifications).toEqual([
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          item: {
            id: "ws_grok-search-1",
            type: "webSearch",
            toolName: "search_web",
            status: "completed",
            arguments: {
              query: "Grok 4.5 image support",
            },
            sources: [
              { url: "https://x.ai/news/grok-4-5" },
              {
                title: "Models",
                url: "https://docs.x.ai/developers/models",
              },
            ],
          },
        }),
      }),
    ]);
  });

  it("maps Grok open-page output to a concrete web fetch", () => {
    const notifications = acpToolUpdateNotifications({
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "ws_grok-open-1",
        status: "completed",
        title: "Web search:",
        rawOutput: {
          id: "ws_grok-open-1",
          action: {
            type: "open_page",
            url: "https://api.slack.com/methods/chat.update",
          },
        },
      },
    });

    expect(notifications).toEqual([
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          item: expect.objectContaining({
            id: "ws_grok-open-1",
            type: "commandExecution",
            toolName: "web_fetch",
            command:
              'web_fetch(url="https://api.slack.com/methods/chat.update")',
            commandActions: [
              {
                type: "read",
                name: "Fetched https://api.slack.com/methods/chat.update",
              },
            ],
          }),
        }),
      }),
    ]);
  });

  it("maps Grok find-in-page output to its pattern and page", () => {
    const notifications = acpToolUpdateNotifications({
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "ws_grok-find-1",
        status: "completed",
        title: "Web search:",
        rawOutput: {
          id: "ws_grok-find-1",
          action: {
            type: "find_in_page",
            url: "https://api.slack.com/methods/chat.update",
            pattern: "blocks",
          },
        },
      },
    });

    expect(notifications).toEqual([
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          item: {
            id: "ws_grok-find-1",
            type: "webSearch",
            toolName: "search_web",
            status: "completed",
            arguments: { query: "blocks" },
            sources: [{ url: "https://api.slack.com/methods/chat.update" }],
          },
        }),
      }),
    ]);
  });

  it("does not classify a generic ACP search action as Grok web search", () => {
    const notifications = acpToolUpdateNotifications({
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "search-1",
        status: "completed",
        title: "Search repository",
        rawOutput: {
          action: {
            type: "search",
            query: "rendering",
            sources: [
              { type: "url", url: "https://example.com/search-result" },
            ],
          },
        },
      },
    });

    expect(notifications).toEqual([
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          item: expect.objectContaining({
            id: "search-1",
            type: "commandExecution",
            command: "Search repository",
          }),
        }),
      }),
    ]);
  });

  it("maps Grok web fetches to read activity with a tool invocation", () => {
    const notifications = acpToolUpdateNotifications({
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "web-fetch-1",
        title: "web_fetch",
        rawInput: {
          url: "https://docs.x.ai/developers/models",
        },
        _meta: {
          "x.ai/tool": {
            name: "web_fetch",
            kind: "web_fetch",
          },
        },
      },
    });

    expect(notifications).toEqual([
      expect.objectContaining({
        method: "item/started",
        params: expect.objectContaining({
          item: expect.objectContaining({
            id: "web-fetch-1",
            type: "commandExecution",
            toolName: "web_fetch",
            command:
              'web_fetch(url="https://docs.x.ai/developers/models")',
            commandSource: "tool",
            commandActions: [
              {
                type: "read",
                name: "Fetched https://docs.x.ai/developers/models",
              },
            ],
          }),
        }),
      }),
    ]);
  });

  it("does not render ACP topic updates as live tool activity", () => {
    expect(
      acpToolUpdateNotifications({
        threadId: "session-1",
        turnId: "turn-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "update_topic_1",
          kind: "think",
          title: 'Update topic to: "Investigating UI Issues"',
          status: "completed",
        },
      }),
    ).toEqual([]);
  });

  it("maps Grok turn completion usage to the standard token usage notification", () => {
    expect(
      acpTurnCompletedUsageNotification({
        threadId: "session-1",
        turnId: "turn-1",
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "prompt-1",
          stop_reason: "end_turn",
          usage: {
            inputTokens: 348_051,
            outputTokens: 3_124,
            totalTokens: 351_175,
            cachedReadTokens: 335_488,
            reasoningTokens: 1_808,
            modelCalls: 5,
            apiDurationMs: 48_226,
            costUsdTicks: 1_445_164_000,
            modelUsage: {
              "grok-4.5-build": {
                inputTokens: 348_051,
                outputTokens: 3_124,
              },
            },
          },
        },
      }),
    ).toEqual({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "session-1",
        turnId: "turn-1",
        model: "grok-4.5-build",
        tokenUsage: {
          last_token_usage: {
            input_tokens: 348_051,
            cached_input_tokens: 335_488,
            output_tokens: 3_124,
            reasoning_output_tokens: 1_808,
            total_tokens: 351_175,
          },
        },
      },
    });
  });

  it("ignores replayed turn completion usage without a live turn", () => {
    expect(
      acpTurnCompletedUsageNotification({
        threadId: "session-1",
        update: {
          sessionUpdate: "turn_completed",
          usage: {
            inputTokens: 348_051,
            outputTokens: 3_124,
            totalTokens: 351_175,
          },
        },
      }),
    ).toBeUndefined();
  });

  it("ignores turn completion notifications without usable token counts", () => {
    expect(
      acpTurnCompletedUsageNotification({
        threadId: "session-1",
        turnId: "turn-1",
        update: {
          sessionUpdate: "turn_completed",
          stop_reason: "end_turn",
        },
      }),
    ).toBeUndefined();
  });
});

describe("ACP context window fill", () => {
  it("reads a standard usage_update with its own window size", () => {
    expect(
      readAcpContextTokens({
        sessionUpdate: "usage_update",
        used: 20209,
        size: 262144,
      }),
    ).toEqual({ usedTokens: 20209, modelContextWindow: 262144 });
    // Every other update-kind reader accepts the snake_case discriminator.
    expect(
      readAcpContextTokens({
        session_update: "usage_update",
        used: 20209,
        size: 262144,
      }),
    ).toEqual({ usedTokens: 20209, modelContextWindow: 262144 });
  });

  it("reads Grok's envelope token count, leaving the window to the caller", () => {
    // Captured from Grok Build 1.0.24: the client folds the session/update
    // envelope `_meta` into the update, and the window lives on the model.
    expect(
      readAcpContextTokens({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "ok" },
        _meta: { totalTokens: 17962, eventId: "event-36" },
      }),
    ).toEqual({ usedTokens: 17962 });
    expect(
      readAcpContextTokens({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "ok" },
      }),
    ).toBeUndefined();
  });

  it("builds a fill-only notification, keeping the turn when one is known", () => {
    expect(
      acpContextWindowNotification({
        threadId: "session-1",
        fill: { usedTokens: 20209, modelContextWindow: 262144 },
      }),
    ).toEqual({
      method: "thread/contextWindow/updated",
      params: {
        threadId: "session-1",
        usedTokens: 20209,
        modelContextWindow: 262144,
      },
    });
    expect(
      acpContextWindowNotification({
        threadId: "session-1",
        turnId: "turn-1",
        fill: { usedTokens: 0, modelContextWindow: 1000 },
      }).params,
    ).toMatchObject({ turnId: "turn-1", usedTokens: 0 });
  });

  it("drops a fill the indicator cannot draw", () => {
    expect(acpContextWindowFill(10, 1000)).toEqual({
      usedTokens: 10,
      modelContextWindow: 1000,
    });
    for (const [used, size] of [
      [10, undefined],
      [10, 0],
      [-1, 1000],
      ["10", 1000],
      [Number.NaN, 1000],
      [10, Number.POSITIVE_INFINITY],
    ]) {
      expect(acpContextWindowFill(used, size)).toBeUndefined();
    }
  });
});

describe("AcpModelRetryTracker", () => {
  const retry = (attempt: number) => ({
    sessionUpdate: "retry_state",
    type: "retrying",
    attempt,
    max_retries: 15,
    reason: "API error (status 500 Internal Server Error): The model is currently at capacity.",
    error_type: "api",
  });
  const observe = (
    tracker: AcpModelRetryTracker,
    update: Record<string, unknown>,
    turnId = "turn-1",
  ) => tracker.observe({ backendId: "acp:grok", threadId: "session-1", turnId, update });

  it("reports each retry in the shape Codex uses for its retries", () => {
    const tracker = new AcpModelRetryTracker();
    expect(observe(tracker, retry(4))).toEqual({
      method: "error",
      params: {
        threadId: "session-1",
        turnId: "turn-1",
        willRetry: true,
        error: {
          message: "API error (status 500 Internal Server Error): The model is currently at capacity.",
          additionalDetails: "Attempt 4 of 15.",
        },
      },
    });
    expect(observe(tracker, retry(5))).toMatchObject({
      method: "error",
      params: { error: { additionalDetails: "Attempt 5 of 15." } },
    });
  });

  it("reports recovery once, on the first model output after a retry", () => {
    const tracker = new AcpModelRetryTracker();
    observe(tracker, retry(1));
    // Grok hides thoughts from the transcript, so main must catch this one.
    expect(observe(tracker, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Reading the spec" },
    })).toEqual({
      method: "turn/recovered",
      params: { threadId: "session-1", turnId: "turn-1" },
    });
    expect(observe(tracker, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Found it." },
    })).toBeUndefined();
  });

  it("ignores bookkeeping updates and output when nothing was retrying", () => {
    const tracker = new AcpModelRetryTracker();
    expect(observe(tracker, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Hello" },
    })).toBeUndefined();
    observe(tracker, retry(1));
    for (const update of [
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "  " } },
      { sessionUpdate: "usage_update", used: 10, size: 100 },
      { sessionUpdate: "session_info_update", title: "Research" },
    ]) {
      expect(observe(tracker, update)).toBeUndefined();
    }
  });

  it.each([
    { sessionUpdate: "tool_call_update", toolCallId: "bg-1", status: "in_progress" },
    { sessionUpdate: "turn_finished", stopReason: "cancelled" },
    { sessionUpdate: "turn_completed", stopReason: "cancelled" },
  ])("does not call $sessionUpdate a recovery", (update) => {
    // Local tool progress can arrive while the model is still down, and a
    // stopped turn did not recover; the renderer settles turn ends itself.
    const tracker = new AcpModelRetryTracker();
    observe(tracker, retry(1));
    expect(observe(tracker, update)).toBeUndefined();
  });

  it("forgets a turn once it settles", () => {
    const tracker = new AcpModelRetryTracker();
    observe(tracker, retry(1));
    tracker.clearTurn({ backendId: "acp:grok", threadId: "session-1", turnId: "turn-1" });
    expect(observe(tracker, { sessionUpdate: "tool_call", toolCallId: "t-1" })).toBeUndefined();
  });
});

describe("acpLiveUpdateNotifications", () => {
  it("translates ACP notice updates into warning notifications with activity-only for info", () => {
    expect(
      acpLiveUpdateNotifications({
        threadId: "session-1",
        turnId: "turn-1",
        update: {
          sessionUpdate: "notice",
          severity: "info",
          title: "Indexing workspace",
          description: "Scanning 12 files",
        },
      }),
    ).toEqual([
      {
        method: "warning",
        params: {
          threadId: "session-1",
          message: "Indexing workspace: Scanning 12 files",
          presentation: "activity-only",
        },
      },
    ]);

    expect(
      acpLiveUpdateNotifications({
        threadId: "session-1",
        turnId: "turn-1",
        update: {
          sessionUpdate: "notice",
          severity: "warning",
          title: "Rate limit approaching",
        },
      }),
    ).toEqual([
      {
        method: "warning",
        params: {
          threadId: "session-1",
          message: "Rate limit approaching",
        },
      },
    ]);
  });

  it("translates ACP compaction_update lifecycle into contextCompaction items and thread/compacted", () => {
    expect(
      acpLiveUpdateNotifications({
        threadId: "session-1",
        turnId: "turn-1",
        update: {
          sessionUpdate: "compaction_update",
          compactionId: "cmp-1",
          status: "in_progress",
        },
      }),
    ).toEqual([
      {
        method: "item/started",
        params: {
          threadId: "session-1",
          turnId: "turn-1",
          item: {
            id: "acp-compaction:session-1:cmp-1",
            type: "contextCompaction",
            status: "in_progress",
            title: "Compacting context",
          },
        },
      },
    ]);

    expect(
      acpLiveUpdateNotifications({
        threadId: "session-1",
        turnId: "turn-1",
        update: {
          sessionUpdate: "compaction_update",
          compactionId: "cmp-1",
          status: "completed",
          summary: [{ type: "text", text: "Summarized prior turns" }],
        },
      }),
    ).toEqual([
      {
        method: "item/completed",
        params: {
          threadId: "session-1",
          turnId: "turn-1",
          item: {
            id: "acp-compaction:session-1:cmp-1",
            type: "contextCompaction",
            status: "completed",
            title: "Compacted context",
            summary: "Summarized prior turns",
          },
        },
      },
      {
        method: "thread/compacted",
        params: {
          threadId: "session-1",
          itemId: "acp-compaction:session-1:cmp-1",
        },
      },
    ]);

    expect(
      acpLiveUpdateNotifications({
        threadId: "session-1",
        turnId: "turn-1",
        update: {
          sessionUpdate: "compaction_update",
          compactionId: "cmp-2",
          status: "failed",
          error: "context too short",
        },
      }),
    ).toEqual([
      {
        method: "item/completed",
        params: {
          threadId: "session-1",
          turnId: "turn-1",
          item: {
            id: "acp-compaction:session-1:cmp-2",
            type: "contextCompaction",
            status: "failed",
            title: "Context compaction failed",
            error: "context too short",
          },
        },
      },
    ]);
  });

  it("translates ACP plan_update items, markdown, and file variants into turn/plan/updated", () => {
    expect(
      acpLiveUpdateNotifications({
        threadId: "session-1",
        turnId: "turn-1",
        update: {
          sessionUpdate: "plan_update",
          plan: {
            planId: "plan-1",
            type: "items",
            entries: [
              { content: "Inspect tests", status: "completed" },
              { content: "Wire adapter", status: "in_progress" },
              { content: "Verify lint", status: "queued" },
            ],
          },
        },
      }),
    ).toEqual([
      {
        method: "turn/plan/updated",
        params: {
          threadId: "session-1",
          turnId: "turn-1",
          plan: {
            steps: [
              { step: "Inspect tests", status: "completed" },
              { step: "Wire adapter", status: "in_progress" },
              { step: "Verify lint", status: "pending" },
            ],
          },
        },
      },
    ]);

    expect(
      acpLiveUpdateNotifications({
        threadId: "session-1",
        turnId: "turn-1",
        update: {
          sessionUpdate: "plan_update",
          plan: {
            planId: "plan-2",
            type: "markdown",
            content: "1. Build\n2. Ship",
          },
        },
      }),
    ).toEqual([
      {
        method: "turn/plan/updated",
        params: {
          threadId: "session-1",
          turnId: "turn-1",
          plan: {
            explanation: "1. Build\n2. Ship",
            steps: [],
          },
        },
      },
    ]);

    expect(
      acpLiveUpdateNotifications({
        threadId: "session-1",
        update: {
          sessionUpdate: "plan_update",
          plan: {
            planId: "plan-3",
            type: "file",
            uri: "file:///repo/PLAN.md",
          },
        },
      }),
    ).toEqual([]);
  });

  it("translates ACP terminal_update start and sparse completion using resolver metadata", () => {
    const resolver = new AcpLiveToolUpdateResolver();
    const startUpdate = resolver.resolveTerminalUpdate({
      backendId: "acp:kimi",
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "terminal_update",
        terminalId: "term-1",
        command: "pnpm test",
        cwd: "/repo",
      },
    });
    expect(
      acpLiveUpdateNotifications({
        threadId: "session-1",
        turnId: "turn-1",
        update: startUpdate,
      }),
    ).toEqual([
      {
        method: "item/started",
        params: {
          threadId: "session-1",
          turnId: "turn-1",
          item: {
            id: "acp-terminal:session-1:term-1",
            type: "commandExecution",
            toolName: "terminal",
            status: "in_progress",
            command: "pnpm test",
            commandSource: "shell",
            cwd: "/repo",
          },
        },
      },
    ]);

    const doneUpdate = resolver.resolveTerminalUpdate({
      backendId: "acp:kimi",
      threadId: "session-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "terminal_update",
        terminalId: "term-1",
        output: { data: Buffer.from("all green\n", "utf8").toString("base64") },
        exitStatus: { exitCode: 0 },
      },
    });
    expect(
      acpLiveUpdateNotifications({
        threadId: "session-1",
        turnId: "turn-1",
        update: doneUpdate,
      }),
    ).toEqual([
      {
        method: "item/completed",
        params: {
          threadId: "session-1",
          turnId: "turn-1",
          item: {
            id: "acp-terminal:session-1:term-1",
            type: "commandExecution",
            toolName: "terminal",
            status: "completed",
            command: "pnpm test",
            commandSource: "shell",
            cwd: "/repo",
            data: { output: "all green\n" },
            exitCode: 0,
          },
        },
      },
    ]);
  });

  it("projects Antigravity terminal updates under the same live and replay detail ID", () => {
    const threadId = "session-1";
    const terminalId = "term-1";
    const activityId = `acp-terminal:${threadId}:${terminalId}`;
    const normalizer = new AcpSessionReplayNormalizer(acpSessionReplayNormalizerOptions("acp:antigravity"));
    const start = { sessionUpdate: "terminal_update", terminalId, command: "pnpm test", cwd: "/repo" };
    const complete = {
      ...start,
      output: { data: Buffer.from("all green", "utf8").toString("base64") },
      exitStatus: { exitCode: 0 },
    };

    for (const [index, update] of [start, complete].entries()) {
      normalizer.apply({ sessionId: threadId, update, receivedAt: index + 1 });
      const [replay] = normalizer.replay().entries;
      const [live] = acpLiveUpdateNotifications({ threadId, turnId: "turn-1", update });
      if (replay?.type !== "activity" || (live?.method !== "item/started" && live?.method !== "item/completed")) {
        throw new Error("Expected both ACP terminal projections");
      }
      const projected = buildLiveToolDetails(live.params.item as Record<string, unknown>, undefined, live.method);
      expect(replay.id).toBe(activityId);
      expect(projected.map((detail) => detail.id)).toEqual([activityId]);
      expect(replay.details.map(({ id, status, command }) => ({ id, status, command })))
        .toEqual(projected.map(({ id, status, command }) => ({ id, status, command })));
    }
  });

  it("propagates usage_update.cost through readAcpContextTokens and acpContextWindowNotification", () => {
    const reported = readAcpContextTokens({
      sessionUpdate: "usage_update",
      used: 40_000,
      size: 200_000,
      cost: { amount: 0.045, currency: "USD" },
    });
    expect(reported).toEqual({
      usedTokens: 40_000,
      modelContextWindow: 200_000,
      cost: { amount: 0.045, currency: "USD" },
    });
    const fill = acpContextWindowFill(reported?.usedTokens, reported?.modelContextWindow);
    expect(fill).toEqual({ usedTokens: 40_000, modelContextWindow: 200_000 });
    expect(
      acpContextWindowNotification({
        threadId: "session-1",
        turnId: "turn-1",
        fill: fill!,
        cost: reported?.cost,
      }),
    ).toEqual({
      method: "thread/contextWindow/updated",
      params: {
        threadId: "session-1",
        turnId: "turn-1",
        usedTokens: 40_000,
        modelContextWindow: 200_000,
        cost: { amount: 0.045, currency: "USD" },
      },
    });
  });
});
