import { describe, expect, it, vi } from "vitest";

import {
  buildPwrAgentThreadOrchestrationToolDefinitions,
  buildPwrAgentThreadOrchestrationToolRouter,
  PWRAGENT_THREAD_ORCHESTRATION_UNAVAILABLE_MESSAGE,
} from "../pwragent-thread-orchestration-agent-tools";

describe("pwragent thread orchestration agent tools", () => {
  it("exposes explicit worktree registration and preserves the trusted caller context", async () => {
    const handler = vi.fn(async () => ({ ok: true as const, data: {
      backend: "codex" as const, threadId: "target", worktreePath: "/outside/repo", registered: true, message: "registered",
    } }));
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);
    await router.handleDynamicToolCall({ backend: "codex", call: {
      threadId: "caller", turnId: "live-turn", callId: "registration", namespace: "pwragent",
      tool: "register_thread_worktree", arguments: {
        backend: " codex ", threadId: " target ", worktreePath: " /outside/repo ", action: "inspect",
      },
    } });
    expect(handler).toHaveBeenCalledExactlyOnceWith({ operation: "register_thread_worktree",
      context: { backend: "codex", threadId: "caller", turnId: "live-turn", callId: "registration" },
      args: { backend: "codex", threadId: "target", worktreePath: "/outside/repo", action: "inspect" },
    });
  });

  it.each([
    { approved: true }, { profile: "another-profile" }, { action: "force" }, { threadId: "" }, { worktreePath: null },
  ])("rejects registration overrides %j before dispatch", async (override) => {
    const handler = vi.fn();
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);
    const result = await router.handleDynamicToolCall({ backend: "codex", call: {
      threadId: "caller", turnId: "live-turn", callId: "registration", namespace: "pwragent",
      tool: "register_thread_worktree", arguments: {
        backend: "codex", threadId: "target", worktreePath: "/outside/repo", ...override,
      },
    } });
    expect(result).toMatchObject({ success: false });
    expect(handler).not.toHaveBeenCalled();
  });

  it("projects handoff_task under the unified pwragent namespace", () => {
    const router = buildPwrAgentThreadOrchestrationToolRouter(undefined);

    expect(router.buildDynamicToolSpecs()).toEqual([
      expect.objectContaining({
        type: "namespace",
        name: "pwragent",
        tools: expect.arrayContaining([
          expect.objectContaining({
            type: "function",
            name: "attach_thread_directory",
            description: expect.stringContaining("cross-project work"),
            deferLoading: false,
            inputSchema: expect.objectContaining({
              required: ["path"],
              properties: expect.objectContaining({
                workspaceMode: expect.objectContaining({
                  enum: ["local", "new_worktree"],
                }),
                worktreeBranchMode: expect.objectContaining({
                  enum: ["attached", "detached"],
                }),
              }),
            }),
          }),
          expect.objectContaining({
            type: "function",
            name: "detach_thread_directory",
            description: expect.stringContaining("primary provider/runtime cwd"),
            deferLoading: false,
            inputSchema: expect.objectContaining({
              additionalProperties: false,
              properties: expect.objectContaining({
                directoryId: expect.objectContaining({
                  description: expect.stringContaining("linked-directory id"),
                }),
                worktreePath: expect.objectContaining({
                  description: expect.stringContaining("worktree path"),
                }),
              }),
            }),
          }),
          expect.objectContaining({
            type: "function",
            name: "handoff_task",
            description: expect.stringMatching(
              /Prefer this to backend spawning.*pass its path as cwd.*set workspaceMode=new_worktree.*workspaceMode=none creates an unscoped scratch workspace/,
            ),
            deferLoading: false,
            inputSchema: expect.objectContaining({
              required: ["task"],
              properties: expect.objectContaining({
                seedMode: expect.objectContaining({
                  enum: ["clean", "fork"],
                }),
                groupingMode: expect.objectContaining({
                  enum: ["none", "subthread"],
                  description: expect.stringContaining("same-project default"),
                }),
                workspaceMode: expect.objectContaining({
                  enum: ["same", "same_workspace", "project_local", "new_worktree", "none"],
                  description: expect.stringMatching(
                    /Combine it with cwd.*unscoped scratch workspace.*Do not use `none` as a fallback/,
                  ),
                }),
                cwd: expect.objectContaining({
                  description: expect.stringMatching(
                    /required when the user names another local project.*required when the user links or references a local directory.*A path in task or context does not select cwd/,
                  ),
                }),
                backend: expect.objectContaining({
                  description: expect.stringContaining("`acp:grok`"),
                }),
                model: expect.objectContaining({
                  description: expect.stringContaining("list_instance_projects backends[].modelOptions"),
                }),
                branchName: expect.objectContaining({
                  description: expect.stringContaining("existing local branch for attached mode"),
                }),
                worktreeBranchMode: expect.objectContaining({
                  enum: ["attached", "detached"],
                  description: expect.stringMatching(/omit.*legacy.*detached.*exact ref/i),
                }),
              }),
            }),
          }),
          expect.objectContaining({
            type: "function",
            name: "move_thread_workspace",
            description: expect.stringContaining("starts a continuation"),
            deferLoading: false,
            inputSchema: expect.objectContaining({
              additionalProperties: false,
              properties: expect.objectContaining({
                direction: expect.objectContaining({
                  enum: ["local-to-worktree", "worktree-to-local", "worktree-to-worktree", "to-project"],
                }),
                targetPath: expect.objectContaining({ type: "string" }),
                strategy: expect.objectContaining({
                  enum: ["move-branch", "detached-changes", "new-branch"],
                }),
                sourcePath: expect.objectContaining({
                  description: expect.stringContaining("multiple linked directories"),
                }),
                baseRef: expect.objectContaining({ type: "string" }),
              }),
            }),
          }),
          expect.objectContaining({
            type: "function",
            name: "send_message_to_thread",
            description: expect.stringMatching(/Prefer steer_thread.*joins a running turn when compatible.*delivery=new_turn.*replaceQueueEntryId/),
            deferLoading: false,
            inputSchema: expect.objectContaining({
              required: ["backend", "threadId", "prompt"],
              properties: expect.objectContaining({
                instanceId: expect.objectContaining({ type: "string" }),
                includeRemote: expect.objectContaining({ type: "boolean" }),
              }),
            }),
          }),
          expect.objectContaining({
            type: "function",
            name: "steer_thread",
            description: expect.stringMatching(
              /next eligible boundary.*start if idle.*batch in order.*queueBlocker.*Don't resend.*list_pending_thread_messages/,
            ),
            deferLoading: false,
            inputSchema: expect.objectContaining({
              required: ["backend", "threadId", "requestId", "prompt"],
              properties: expect.objectContaining({
                instanceId: expect.objectContaining({ type: "string" }),
                includeRemote: expect.objectContaining({ type: "boolean" }),
                expectedTurnId: expect.objectContaining({ type: "string" }),
              }),
            }),
          }),
          expect.objectContaining({
            type: "function",
            name: "stop_thread",
            description: expect.stringMatching(/urgent interruption.*does not queue text/),
            deferLoading: false,
            inputSchema: expect.objectContaining({
              required: ["backend", "threadId", "requestId"],
              properties: expect.objectContaining({
                instanceId: expect.objectContaining({ type: "string" }),
                includeRemote: expect.objectContaining({ type: "boolean" }),
                expectedTurnId: expect.objectContaining({ type: "string" }),
              }),
            }),
          }),
          expect.objectContaining({
            type: "function",
            name: "start_review",
            description: expect.stringContaining("current turn ends successfully"),
            deferLoading: false,
            inputSchema: expect.objectContaining({
              required: ["target"],
              properties: expect.objectContaining({
                runMode: expect.objectContaining({
                  enum: ["codex-sub-agent", "pwragent-sub-agent", "claude-code-review"],
                }),
                afterReview: expect.objectContaining({
                  enum: ["auto-fix", "wait"],
                }),
                reviewBackend: expect.objectContaining({ type: "string" }),
                model: expect.objectContaining({ type: "string" }),
                reasoningEffort: expect.objectContaining({ type: "string" }),
                serviceTier: expect.objectContaining({ type: "string" }),
                fastMode: expect.objectContaining({ type: "boolean" }),
                target: expect.objectContaining({
                  required: ["type"],
                  properties: expect.objectContaining({
                    type: expect.objectContaining({
                      enum: [
                        "uncommittedChanges",
                        "baseBranch",
                        "pullRequest",
                        "pullRequests",
                        "commit",
                        "custom",
                        "branch",
                        "path",
                      ],
                    }),
                    pullRequests: expect.objectContaining({
                      type: "array",
                      minItems: 2,
                      maxItems: 8,
                      items: expect.objectContaining({
                        type: "object",
                        required: ["url"],
                        properties: { url: { type: "string" } },
                      }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        ]),
      }),
    ]);
  });

  it("lets a standing instruction request a review, and nothing else but the operator", () => {
    const router = buildPwrAgentThreadOrchestrationToolRouter(undefined);
    const descriptions = [
      ...router.buildDynamicToolSpecs().flatMap((spec) => spec.type === "namespace" ? spec.tools : []),
      ...router.buildMcpTools(),
    ].filter((tool) => tool.name === "start_review").map((tool) => tool.description);

    expect(descriptions).toHaveLength(2);
    for (const description of descriptions) {
      // "Only after an explicit operator request" made agents stop and ask
      // for a review that AGENTS.md already requires.
      expect(description).not.toMatch(/only (after|when|on)[^.]*operator/i);
      expect(description).toContain("Project instructions, a skill or this thread's task can also request one");
      expect(description).toContain("without asking again");
      expect(description).toContain("Otherwise do not start a review.");
    }
  });

  it("keeps handoff_task metadata identical across dynamic and MCP exposure", () => {
    const router = buildPwrAgentThreadOrchestrationToolRouter(undefined);
    const dynamicTool = router.buildDynamicToolSpecs()
      .flatMap((spec) => spec.type === "namespace" ? spec.tools : [])
      .find((tool) => tool.name === "handoff_task");
    const mcpTool = router.buildMcpTools()
      .find((tool) => tool.name === "handoff_task");

    expect(dynamicTool).toBeDefined();
    expect(mcpTool).toEqual({
      annotations: { readOnlyHint: false },
      name: dynamicTool?.name,
      description: dynamicTool?.description,
      inputSchema: dynamicTool?.inputSchema,
    });
  });

  it("returns unavailable when no handler is registered", async () => {
    const router = buildPwrAgentThreadOrchestrationToolRouter(undefined);

    await expect(
      router.handleDynamicToolCall({
        backend: "codex",
        call: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-1",
          namespace: "pwragent",
          tool: "handoff_task",
          arguments: { task: "Ship it" },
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
              message: PWRAGENT_THREAD_ORCHESTRATION_UNAVAILABLE_MESSAGE,
            },
            null,
            2,
          ),
        },
      ],
    });
  });

  it("validates task before dispatch", async () => {
    const handler = vi.fn();
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);

    await expect(
      router.handleDynamicToolCall({
        backend: "codex",
        call: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-1",
          namespace: "pwragent",
          tool: "handoff_task",
          arguments: { task: "  " },
        },
      }),
    ).resolves.toMatchObject({ success: false });
    expect(handler).not.toHaveBeenCalled();
  });

  it("validates send_message_to_thread before dispatch", async () => {
    const handler = vi.fn();
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);

    await expect(
      router.handleDynamicToolCall({
        backend: "codex",
        call: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-1",
          namespace: "pwragent",
          tool: "send_message_to_thread",
          arguments: {
            backend: "codex",
            threadId: "target-thread",
            prompt: "  ",
          },
        },
      }),
    ).resolves.toMatchObject({ success: false });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    { replaceQueueEntryId: " " },
    { replaceQueueEntryId: 42 },
    { replaceQueueEntryId: "queue-1", model: "different-model" },
    { replaceQueueEntryId: "queue-1", fastMode: false },
  ])("rejects invalid queued replacement arguments %j", async (args) => {
    const handler = vi.fn();
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);
    await expect(router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "sender", turnId: "turn-1", callId: "call-1", namespace: "pwragent", tool: "send_message_to_thread",
        arguments: { backend: "codex", threadId: "recipient", prompt: "Consolidated findings", ...args },
      },
    })).resolves.toMatchObject({ success: false });
    expect(handler).not.toHaveBeenCalled();
  });

  it("validates move_thread_workspace before dispatch", async () => {
    const handler = vi.fn();
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);

    await expect(
      router.handleDynamicToolCall({
        backend: "codex",
        call: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-1",
          namespace: "pwragent",
          tool: "move_thread_workspace",
          arguments: {
            direction: "sideways",
            sourcePath: "/repo/app",
          },
        },
      }),
    ).resolves.toMatchObject({ success: false });
    expect(handler).not.toHaveBeenCalled();

    await expect(
      router.handleDynamicToolCall({
        backend: "codex",
        call: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-2",
          namespace: "pwragent",
          tool: "move_thread_workspace",
          arguments: {
            sourcePath: "  ",
          },
        },
      }),
    ).resolves.toMatchObject({ success: false });
    expect(handler).not.toHaveBeenCalled();
  });

  it("accepts attached PR identity while dropping forged MCP snapshot and trust flags", async () => {
    const handler = vi.fn(async () => ({ ok: false as const, error: { code: "internal_error" as const, message: "fixture" } }));
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);
    await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1", turnId: "turn-1", callId: "pr-call", namespace: "pwragent", tool: "start_review",
        arguments: {
          trustedSnapshot: true,
          target: { type: "pullRequest", url: "https://github.com/fixture/project/pull/1", snapshot: { headCommit: "forged" } },
        },
      },
    });
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({
      args: { target: { type: "pullRequest", url: "https://github.com/fixture/project/pull/1" } },
    }));
  });

  it("validates and dispatches structured start_review args", async () => {
    const handler = vi.fn(async () => ({
      ok: true as const,
      data: {
        backend: "codex" as const,
        threadId: "thread-1",
        pendingReviewId: "pending-review:1",
        status: "scheduled" as const,
        target: {
          type: "baseBranch" as const,
          branch: "main",
        },
        cwd: "/repo/app",
        invokingTurnId: "turn-1",
        createdAt: 1_773_000_000_000,
        message: "Review scheduled.",
      },
    }));
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);

    await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-1",
        namespace: "pwragent",
        tool: "start_review",
        arguments: {
          target: {
            type: "baseBranch",
            branch: " main ",
          },
          cwd: " /repo/app ",
          runMode: "pwragent-sub-agent",
        },
      },
    });

    expect(handler).toHaveBeenCalledWith({
      operation: "start_review",
      context: {
        backend: "codex",
        threadId: "thread-1",
        callId: "call-1",
        turnId: "turn-1",
      },
      args: {
        target: {
          type: "baseBranch",
          branch: "main",
        },
        cwd: "/repo/app",
        runMode: "pwragent-sub-agent",
      },
    });

    handler.mockClear();
    await expect(
      router.handleDynamicToolCall({
        backend: "codex",
        call: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-2",
          namespace: "pwragent",
          tool: "start_review",
          arguments: {
            target: {
              type: "commit",
              sha: " ",
            },
          },
        },
      }),
    ).resolves.toMatchObject({ success: false });
    expect(handler).not.toHaveBeenCalled();
  });

  it("validates attach_thread_directory before dispatch", async () => {
    const handler = vi.fn();
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);

    await expect(
      router.handleDynamicToolCall({
        backend: "codex",
        call: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-1",
          namespace: "pwragent",
          tool: "attach_thread_directory",
          arguments: {
            path: "  ",
          },
        },
      }),
    ).resolves.toMatchObject({ success: false });
    await expect(
      router.handleDynamicToolCall({
        backend: "codex",
        call: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-2",
          namespace: "pwragent",
          tool: "attach_thread_directory",
          arguments: {
            path: "/repo/app",
            workspaceMode: "same_workspace",
          },
        },
      }),
    ).resolves.toMatchObject({ success: false });
    expect(handler).not.toHaveBeenCalled();
  });

  it("validates detach_thread_directory before dispatch", async () => {
    const handler = vi.fn();
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);

    await expect(
      router.handleDynamicToolCall({
        backend: "codex",
        call: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-1",
          namespace: "pwragent",
          tool: "detach_thread_directory",
          arguments: {},
        },
      }),
    ).resolves.toMatchObject({ success: false });
    await expect(
      router.handleDynamicToolCall({
        backend: "codex",
        call: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-2",
          namespace: "pwragent",
          tool: "detach_thread_directory",
          arguments: {
            path: "  ",
          },
        },
      }),
    ).resolves.toMatchObject({ success: false });
    expect(handler).not.toHaveBeenCalled();
  });

  it("normalizes args and dispatches with caller context", async () => {
    const handler = vi.fn(async () => ({
      ok: true as const,
      data: {
        backend: "codex" as const,
        threadId: "thread-child",
        turnId: "turn-child",
        threadUrl: "pwragent://thread/thread-child?backend=codex",
        threadLink: "[thread-child](pwragent://thread/thread-child?backend=codex)",
        seedMode: "fork" as const,
        groupingMode: "subthread" as const,
        inheritedSettings: { backend: "codex" as const },
        origin: {
          sourceBackend: "codex" as const,
          sourceThreadId: "thread-1",
          sourceTurnId: "turn-1",
          seedMode: "fork" as const,
          groupingMode: "subthread" as const,
          createdAt: 1_773_000_000_000,
          workspace: {
            mode: "same" as const,
            git: {
              kind: "none" as const,
              worktreeCreationAvailable: false as const,
              unavailableReason: "No workspace.",
            },
          },
        },
        workspace: {
          mode: "same" as const,
          git: {
            kind: "none" as const,
            worktreeCreationAvailable: false as const,
            unavailableReason: "No workspace.",
          },
        },
        messagingAttachment: {
          requested: false as const,
          outcome: "not_requested" as const,
        },
      },
    }));
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);

    await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-1",
        namespace: "pwragent",
        tool: "handoff_task",
        arguments: {
          task: "  Ship it  ",
          seedMode: "fork",
          groupingMode: "subthread",
          workspaceMode: "same_workspace",
          cwd: " /Users/test/OtherRepo ",
          messagingAttachment: "auto",
          model: "sample",
          modelOptions: { fastMode: true },
          environment: " PwrAgent ",
        },
      },
    });

    expect(handler).toHaveBeenCalledWith({
      operation: "handoff_task",
      context: {
        backend: "codex",
        threadId: "thread-1",
        callId: "call-1",
        turnId: "turn-1",
      },
      args: {
        task: "Ship it",
        seedMode: "fork",
        groupingMode: "subthread",
        workspaceMode: "same_workspace",
        cwd: "/Users/test/OtherRepo",
        messagingAttachment: "auto",
        model: "sample",
        modelOptions: { fastMode: true },
        environment: "PwrAgent",
      },
    });
  });

  it("advertises the handoff_task environment parameter", () => {
    const tool = buildPwrAgentThreadOrchestrationToolDefinitions(undefined)
      .find((definition) => definition.name === "handoff_task")!;

    expect(tool.description).toContain("environment=none");
    expect(tool.inputSchema).toMatchObject({
      properties: {
        environment: {
          type: "string",
          description: expect.stringContaining("inherits the parent thread's environment"),
        },
      },
    });
    expect((tool.inputSchema as { required: string[] }).required).toEqual(["task"]);
  });

  it("advertises and normalizes handoff_task continueAfter and surfaces specific validation errors", async () => {
    const handler = vi.fn(async () => ({
      ok: true as const,
      data: {
        backend: "codex" as const,
        threadId: "child-1",
        threadUrl: "pwragent://thread/child-1?backend=codex",
        threadLink: "[child-1](pwragent://thread/child-1?backend=codex)",
        seedMode: "clean" as const,
        groupingMode: "subthread" as const,
        inheritedSettings: { backend: "codex" as const },
        origin: {
          sourceBackend: "codex" as const,
          sourceThreadId: "thread-1",
          seedMode: "clean" as const,
          groupingMode: "subthread" as const,
          createdAt: 1,
          workspace: { mode: "none" as const, git: { kind: "none" as const, worktreeCreationAvailable: false as const, unavailableReason: "none" } },
        },
        workspace: { mode: "none" as const, git: { kind: "none" as const, worktreeCreationAvailable: false as const, unavailableReason: "none" } },
        messagingAttachment: { requested: false as const, outcome: "not_requested" as const },
      },
    }));
    const tool = buildPwrAgentThreadOrchestrationToolDefinitions(handler)
      .find((definition) => definition.name === "handoff_task")!;
    expect(tool.description).toContain("continueAfter");
    expect(tool.inputSchema).toMatchObject({
      properties: {
        continueAfter: {
          type: "object",
          required: ["conditions", "continuation"],
        },
      },
    });

    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);
    const okResult = await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-ca-1",
        namespace: "pwragent",
        tool: "handoff_task",
        arguments: {
          task: "Fix pointer-travel on top of #688",
          continueAfter: {
            conditions: [{ when: "pr_merged", prUrl: " https://github.com/pwrdrvr/PwrGit/pull/688 " }],
            continuation: "  Rebase onto main and open PR.  ",
          },
        },
      },
    });
    expect(okResult.success).toBe(true);
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({
      operation: "handoff_task",
      args: expect.objectContaining({
        continueAfter: {
          conditions: [{ when: "pr_merged", prUrl: "https://github.com/pwrdrvr/PwrGit/pull/688" }],
          continuation: "Rebase onto main and open PR.",
        },
      }),
    }));

    const badResult = await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-ca-2",
        namespace: "pwragent",
        tool: "handoff_task",
        arguments: {
          task: "Fix pointer-travel",
          continueAfter: {
            conditions: [{ when: "compaction_completed" }],
            continuation: "Invalid.",
          },
        },
      },
    });
    expect(badResult.success).toBe(false);
    const badText = badResult.contentItems[0]?.type === "inputText" ? badResult.contentItems[0].text : "";
    expect(badText).toContain("continueAfter.conditions[0].when");
  });

  it("normalizes send_message_to_thread identifiers while preserving prompt content and caller context", async () => {
    const handler = vi.fn(async () => ({
      ok: true as const,
      data: {
        backend: "codex" as const,
        threadId: "target-thread",
        turnId: "target-turn",
        promptPreview: "Check CI",
        threadUrl: "pwragent://thread/target-thread?backend=codex",
        threadLink: "[target-thread](pwragent://thread/target-thread?backend=codex)",
        settings: {
          model: "gpt-5.5",
          fastMode: true,
        },
      },
    }));
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);

    await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-1",
        namespace: "pwragent",
        tool: "send_message_to_thread",
        arguments: {
          backend: "codex",
          threadId: " target-thread ",
          instanceId: " pwr_studio ",
          includeRemote: true,
          prompt: " Check CI ",
          model: " gpt-5.5 ",
          fastMode: true,
        },
      },
    });

    expect(handler).toHaveBeenCalledWith({
      operation: "send_message_to_thread",
      context: {
        backend: "codex",
        threadId: "thread-1",
        callId: "call-1",
        turnId: "turn-1",
      },
      args: {
        backend: "codex",
        threadId: "target-thread",
        instanceId: "pwr_studio",
        includeRemote: true,
        prompt: " Check CI ",
        model: "gpt-5.5",
        fastMode: true,
      },
    });
  });

  it("normalizes move_thread_workspace args and dispatches with caller context", async () => {
    const handler = vi.fn(async () => ({
      ok: true as const,
      data: {
        backend: "codex" as const,
        threadId: "thread-1",
        workspaceMoveId: "workspace-move:codex:thread-1:turn-1:call-1",
        status: "queued" as const,
        phase: "waiting_for_turn_boundary" as const,
        direction: "local-to-worktree" as const,
        repositoryPath: "/repo/app",
        sourcePath: "/repo/app",
        createdAt: 1_773_000_000_000,
        updatedAt: 1_773_000_000_000,
        message:
          "Workspace move queued. Stop this turn and wait for the continuation.",
      },
    }));
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);

    await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-1",
        namespace: "pwragent",
        tool: "move_thread_workspace",
        arguments: {
          repositoryPath: " /repo/app ",
          sourcePath: " /repo/app ",
          leaveLocalBranch: " main ",
        },
      },
    });

    expect(handler).toHaveBeenCalledWith({
      operation: "move_thread_workspace",
      context: {
        backend: "codex",
        threadId: "thread-1",
        callId: "call-1",
        turnId: "turn-1",
      },
      // The owner picks local-to-worktree or worktree-to-worktree from where
      // the thread works, so an omitted direction stays omitted.
      args: {
        repositoryPath: "/repo/app",
        sourcePath: "/repo/app",
        leaveLocalBranch: "main",
      },
    });
  });

  it("passes worktree-to-worktree through with its strategy", async () => {
    const handler = vi.fn(async () => ({ ok: false as const, error: { code: "forbidden" as const, message: "stub" } }));
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);
    await router.handleDynamicToolCall({
      backend: "claude",
      call: {
        threadId: "thread-1", turnId: "turn-1", callId: "call-1", namespace: "pwragent",
        tool: "move_thread_workspace",
        arguments: { direction: "worktree-to-worktree", strategy: "new-branch", newBranchName: " fix/next " },
      },
    });
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({
      args: { direction: "worktree-to-worktree", strategy: "new-branch", newBranchName: "fix/next" },
    }));
  });

  it("passes a fresh-worktree baseRef through", async () => {
    const handler = vi.fn(async () => ({ ok: false as const, error: { code: "forbidden" as const, message: "stub" } }));
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);
    await router.handleDynamicToolCall({
      backend: "claude",
      call: {
        threadId: "thread-1", turnId: "turn-1", callId: "call-1", namespace: "pwragent",
        tool: "move_thread_workspace",
        arguments: { baseRef: " origin/main ", newBranchName: "fix/fresh" },
      },
    });
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({
      args: { baseRef: "origin/main", newBranchName: "fix/fresh" },
    }));
  });

  it.each([
    { baseRef: "origin/main", strategy: "move-branch" },
    { baseRef: "origin/main", leaveLocalBranch: "main" },
    { baseRef: "origin/main", direction: "worktree-to-local" },
    { baseRef: "origin/main", direction: "to-project", targetPath: "/existing" },
    { baseRef: " " },
  ])("rejects a baseRef that cannot start a fresh worktree: %j", async (args) => {
    const handler = vi.fn();
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);
    const result = await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1", turnId: "turn-1", callId: "call-1", namespace: "pwragent",
        tool: "move_thread_workspace", arguments: args,
      },
    });
    expect(result).toMatchObject({ success: false });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    { direction: "to-project" },
    { direction: "to-project", targetPath: " " },
    { targetPath: "/existing" },
    { targetPath: 123 },
    ...["strategy", "sourcePath", "repositoryPath", "sourceBranch", "leaveLocalBranch", "newBranchName"]
      .map((field) => ({ direction: "to-project", targetPath: "/existing", [field]: field === "strategy" ? "move-branch" : "/source" })),
  ])("rejects incomplete or conflicting existing-workspace args: %j", async (args) => {
    const handler = vi.fn();
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);
    const result = await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1", turnId: "turn-1", callId: "call-1", namespace: "pwragent",
        tool: "move_thread_workspace", arguments: args,
      },
    });
    expect(result).toMatchObject({ success: false });
    expect(handler).not.toHaveBeenCalled();
  });

  it("preserves an existing workspace target through move tool normalization", async () => {
    const handler = vi.fn(async () => ({ ok: false as const, error: { code: "internal_error" as const, message: "fixture" } }));
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);
    await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1", turnId: "turn-1", callId: "call-1", namespace: "pwragent",
        tool: "move_thread_workspace", arguments: { direction: "to-project", targetPath: " /claude-worktrees/demo/odd-name " },
      },
    });
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({
      args: { direction: "to-project", targetPath: "/claude-worktrees/demo/odd-name" },
    }));
  });

  it("normalizes attach_thread_directory args and dispatches with caller context", async () => {
    const handler = vi.fn(async () => ({
      ok: true as const,
      data: {
        backend: "codex" as const,
        threadId: "thread-1",
        workspaceMode: "new_worktree" as const,
        directory: {
          id: "/repo/app",
          kind: "worktree" as const,
          label: "app",
          path: "/repo/app",
          worktreePath: "/worktrees/app",
        },
        message: "Attached a managed worktree directory to this thread.",
      },
    }));
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);

    await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-1",
        namespace: "pwragent",
        tool: "attach_thread_directory",
        arguments: {
          backend: " codex ",
          path: " /repo/app ",
          workspaceMode: "new_worktree",
          branchName: " origin/main ",
          worktreeBranchMode: "attached",
        },
      },
    });

    expect(handler).toHaveBeenCalledWith({
      operation: "attach_thread_directory",
      context: {
        backend: "codex",
        threadId: "thread-1",
        callId: "call-1",
        turnId: "turn-1",
      },
      args: {
        backend: "codex",
        path: "/repo/app",
        workspaceMode: "new_worktree",
        branchName: "origin/main",
        worktreeBranchMode: "attached",
      },
    });
  });

  it("normalizes detach_thread_directory args and dispatches with caller context", async () => {
    const handler = vi.fn(async () => ({
      ok: true as const,
      data: {
        backend: "codex" as const,
        threadId: "thread-1",
        detachedDirectory: {
          id: "/repo/app",
          kind: "local" as const,
          label: "app",
          path: "/repo/app",
        },
        directories: [],
        message: "Detached a secondary directory from this thread.",
      },
    }));
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);

    await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-1",
        namespace: "pwragent",
        tool: "detach_thread_directory",
        arguments: {
          backend: " codex ",
          directoryId: " directory:/repo/app ",
          path: " /repo/app ",
          worktreePath: " /worktrees/app ",
        },
      },
    });

    expect(handler).toHaveBeenCalledWith({
      operation: "detach_thread_directory",
      context: {
        backend: "codex",
        threadId: "thread-1",
        callId: "call-1",
        turnId: "turn-1",
      },
      args: {
        backend: "codex",
        directoryId: "directory:/repo/app",
        path: "/repo/app",
        worktreePath: "/worktrees/app",
      },
    });
  });
});
