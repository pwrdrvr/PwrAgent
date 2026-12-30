import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { PERMISSIVE_CAPABILITY_PROFILE } from "@pwragent/messaging-interface/testing";
import { DeterministicInteractionMapper } from "../messaging/core/deterministic-interaction-mapper";
import { buildApprovalIntent } from "../messaging/core/messaging-approval-renderer";

describe("buildApprovalIntent", () => {
  it("preserves unrelated instructions while matching only the current approval code", () => {
    fc.assert(fc.property(fc.uuid(), fc.constantFrom(
      "actually leave those files alone",
      "also check the logs",
      "stop deleting and explain the plan",
    ), (id, text) => {
      const intent = buildApprovalIntent({ id, createdAt: 1000, request: {
        method: "mcpServer/elicitation/request", params: {
          threadId: "thread-1", requestId: id, serverName: "fixture",
          mode: "form", message: "Confirm?", requestedSchema: { type: "object", properties: {} }, _meta: null,
        },
      } });
      const mapper = new DeterministicInteractionMapper();
      expect(mapper.mapText({ intent, text })).toEqual({ kind: "pass_through", text });
      for (const reply of ["yes", "Allow", "approve", "approve deadbeef0000"]) {
        expect(mapper.mapText({ intent, text: reply }).kind).toBe("ambiguous");
      }
    }));
  });

  it("uses the provider encoding as the oracle for complete approval length", () => {
    fc.assert(fc.property(fc.constantFrom("utf8-bytes", "utf16-units", "characters"),
      fc.constantFrom("界", "é", "💾"), fc.integer({ min: 500, max: 3000 }), (encoding, character, count) => {
        const request = { method: "mcpServer/elicitation/request" as const, params: {
          threadId: "thread-1", requestId: "unicode", serverName: "fixture", mode: "form" as const,
          message: character.repeat(count), requestedSchema: { type: "object", properties: {} }, _meta: null,
        } };
        const unrestricted = buildApprovalIntent({ id: "unicode", createdAt: 1000, request });
        const proposal = `${unrestricted.title}\n\n${unrestricted.body}`;
        // Existing character-counted adapters clamp JavaScript string length.
        const length = encoding === "utf8-bytes" ? Buffer.byteLength(proposal, "utf8") : proposal.length;
        for (const limit of [length - 1, length, length + 1]) {
          const intent = buildApprovalIntent({ id: "unicode", createdAt: 1000, request,
            capabilityProfile: { ...PERMISSIVE_CAPABILITY_PROFILE, text: {
              ...PERMISSIVE_CAPABILITY_PROFILE.text, encoding, maxLength: limit + 100, maxApprovalLength: limit,
            } },
          });
          expect(intent.decisions.some((decision) => decision.decision === "accept")).toBe(length <= limit);
        }
      }));
  });

  it("never offers acceptance when the complete MCP proposal cannot fit", () => {
    fc.assert(fc.property(fc.integer({ min: 256, max: 512 }), (limit) => {
      const intent = buildApprovalIntent({ id: "large-proposal", createdAt: 1000,
        capabilityProfile: { ...PERMISSIVE_CAPABILITY_PROFILE,
          text: { ...PERMISSIVE_CAPABILITY_PROFILE.text, maxLength: limit } },
        request: { method: "mcpServer/elicitation/request", params: {
          threadId: "thread-1", requestId: "large-proposal", serverName: "pwrdisk",
          mode: "form", message: "é".repeat(limit), requestedSchema: { type: "object", properties: {} }, _meta: null,
        } },
      });
      expect(intent.decisions.some((decision) => decision.decision === "accept")).toBe(false);
      expect(intent.body).toContain("complete proposal");
      expect(intent.body).toContain("desktop");
      expect(intent.fallbackText).not.toContain("approve ");
    }), { numRuns: 32 });
  });

  it("binds a textual MCP confirmation to its own card reference", () => {
    const mapper = new DeterministicInteractionMapper();
    fc.assert(fc.property(fc.uuid(), fc.uuid(), (first, second) => {
      fc.pre(first !== second);
      const build = (id: string) => buildApprovalIntent({ id, createdAt: 1000, request: {
        method: "mcpServer/elicitation/request", params: {
          threadId: "thread-1", turnId: "turn-1", requestId: id, serverName: "pwrdisk",
          mode: "form", _meta: null, message: "Confirm fixture deletion?",
          requestedSchema: { type: "object", properties: {} },
        },
      } });
      const old = build(first);
      const current = build(second);
      for (const text of ["yes", "approve", "Allow", "approval:mcp:accept", old.decisions[0]!.fallbackText!]) {
        expect(mapper.mapText({ intent: current, text }).kind).not.toBe("matched");
      }
      const accept = current.decisions.find((decision) => decision.decision === "accept")!;
      expect(mapper.mapText({ intent: current, text: accept.fallbackText! })).toMatchObject({
        kind: "matched", action: { id: accept.id },
      });
    }), { numRuns: 32 });
  });

  it.each([
    { label: "with", elicitationId: "elicitation-1" },
    { label: "without", elicitationId: undefined },
  ])("sends URL-mode MCP requests to the desktop, $label an elicitation id", ({ elicitationId }) => {
    const intent = buildApprovalIntent({
      id: "mcp-login-1",
      createdAt: 1000,
      request: {
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          requestId: "request-mcp-1",
          serverName: "github",
          mode: "url",
          _meta: null,
          message: "Reconnect GitHub to restore access.",
          url: "https://example.test/oauth/start?state=opaque",
          ...(elicitationId ? { elicitationId } : {}),
        },
      },
    });

    // Consent needs the full address, which a chat message must not carry:
    // history keeps the query, and link previews fetch the page.
    expect(intent).toMatchObject({
      kind: "approval",
      title: "MCP Link",
      decisions: [
        {
          id: "approval:mcp:decline",
          decision: "decline",
          response: { action: "decline", content: null, _meta: null },
        },
        {
          id: "approval:mcp:cancel",
          label: "Cancel request",
          decision: "cancel",
          response: { action: "cancel", content: null, _meta: null },
        },
      ],
    });
    expect(intent.decisions).toHaveLength(2);
    expect(intent.body).toContain("Reconnect GitHub to restore access.");
    expect(intent.body).toContain("github asks to open a page on `example.test`.");
    expect(intent.body).toContain("Open it from PwrAgent desktop");
    expect(intent.body).not.toContain("https://");
    expect(intent.body).not.toContain("opaque");
  });

  it.each([
    { title: "Tool Approval", params: { _meta: { codex_approval_kind: "mcp_tool_call" } } },
    { title: "Tool Approval", params: { _meta: { pwragent_approval_kind: "mcp_tool_call" } } },
    { title: "MCP Confirmation", params: {} },
    {
      title: "MCP Input",
      params: { requestedSchema: { type: "object" as const, properties: { region: { type: "string" } } } },
    },
  ])("titles an MCP request $title", ({ title, params }) => {
    const intent = buildApprovalIntent({
      id: "mcp-title",
      createdAt: 1000,
      request: {
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          requestId: "request-mcp-title",
          serverName: "example",
          mode: "form",
          _meta: null,
          message: "Continue?",
          requestedSchema: { type: "object", properties: {} },
          ...params,
        },
      },
    });

    expect(intent.title).toBe(title);
  });

  it("keeps required MCP forms visible without offering an invalid empty approval", () => {
    const intent = buildApprovalIntent({
      id: "mcp-form-1",
      createdAt: 1000,
      request: {
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          requestId: "request-mcp-form-1",
          serverName: "example",
          mode: "form",
          _meta: null,
          message: "Provide the deployment region.",
          requestedSchema: {
            type: "object",
            properties: {
              region: { type: "string" },
            },
            required: ["region"],
          },
        },
      },
    });

    expect(intent.decisions.map((decision) => decision.decision)).toEqual([
      "decline",
      "cancel",
    ]);
    expect(intent.body).toContain(
      "must be completed in PwrAgent desktop",
    );
  });

  it.each([
    {
      label: "form mode without a requested schema",
      params: {
        serverName: "example",
        mode: "form" as const,
        _meta: null,
        message: "Provide deployment details.",
      },
    },
  ])("does not offer Allow for malformed MCP requests: $label", ({ params }) => {
    const intent = buildApprovalIntent({
      id: "mcp-malformed-1",
      createdAt: 1000,
      request: {
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          requestId: "request-mcp-malformed-1",
          ...params,
        },
      },
    });

    expect(intent.decisions.map((decision) => decision.decision)).toEqual([
      "decline",
      "cancel",
    ]);
    expect(intent.body).toContain(
      "must be completed in PwrAgent desktop",
    );
  });

  it("says how much of a long MCP parameter a chat approval leaves out", () => {
    const body = "Moves every macOS job onto the hosted runner. ".repeat(20).trim();
    const intent = buildApprovalIntent({
      id: "mcp-tool-long",
      createdAt: 1000,
      request: {
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          requestId: "forge-tool:fixture",
          serverName: "GitHub",
          mode: "form",
          message: "Allow the agent to open a pull request on GitHub?",
          requestedSchema: { type: "object", properties: {} },
          _meta: {
            pwragent_approval_kind: "mcp_tool_call",
            tool_params_display: [
              { name: "body", value: body, format: "markdown" },
              { name: "comment", location: "src/auth/password-reset.ts:42", value: "Check the expiry first.", format: "markdown" },
            ],
          },
        },
      },
    });

    expect(intent.body).toContain(`body: ${body.slice(0, 300)}… (${body.length.toLocaleString("en-US")} characters; the desktop card shows all of it)`);
    // A comment's location labels its line; a file name is not a credential.
    expect(intent.body).toContain("src/auth/password-reset.ts:42: Check the expiry first.");
  });

  it("lists MCP tool parameters with secrets withheld", () => {
    const intent = buildApprovalIntent({
      id: "mcp-tool-1",
      createdAt: 1000,
      request: {
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          requestId: "mcp-gateway:fixture",
          serverName: "DataDog",
          mode: "form",
          message: "Allow the DataDog MCP server to run tool \"query_metrics\"?",
          requestedSchema: { type: "object", properties: {} },
          _meta: {
            pwragent_approval_kind: "mcp_tool_call",
            persist: ["session"],
            tool_params_display: [
              { name: "query", value: "avg:system.cpu.user{service:checkout-api}" },
              { name: "rollup", value: "{\"fn\":\"avg\",\"seconds\":60}" },
              { name: "api_key", value: "fixture-key" },
              { name: "header", value: "Bearer fixture-token" },
              { name: "headers", value: "{\"Authorization\":\"Bearer nested-token\",\"Accept\":\"json\"}" },
              { name: "max_tokens", value: "500" },
              // The same names the desktop card refuses to collect.
              { name: "card_number", value: "4111111111111111" },
              { name: "pw", label: "Password (required)", value: "hunter2" },
            ],
          },
        },
      },
    });

    expect(intent.body).toContain([
      "MCP server: DataDog",
      "query: avg:system.cpu.user{service:checkout-api}",
      "rollup: {\"fn\":\"avg\",\"seconds\":60}",
      "api_key: [redacted]",
      "header: [redacted]",
      "headers: {\"Authorization\":\"[redacted]\",\"Accept\":\"json\"}",
      "max_tokens: 500",
      "card_number: [redacted]",
      "Password (required): [redacted]",
    ].join("\n"));
    expect(intent.body).not.toContain("nested-token");
    expect(intent.body).not.toContain("4111111111111111");
    expect(intent.body).not.toContain("hunter2");
    expect(intent.body).not.toContain("fixture-key");
    expect(intent.body).not.toContain("fixture-token");
  });

  it("renders command approvals with prompt, command code block, and conservative choices", () => {
    const intent = buildApprovalIntent({
      id: "approval-1",
      createdAt: 1000,
      request: {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          requestId: "request-1",
          prompt: "Run the focused tests?",
          command: "/bin/zsh -lc 'pnpm test -- messaging-controller'",
          availableDecisions: ["accept", "acceptForSession", "cancel"],
        },
      },
    });

    expect(intent).toMatchObject({
      kind: "approval",
      title: "Command Approval",
      decisions: expect.arrayContaining([
        expect.objectContaining({
          decision: "accept",
          fallbackText: "1",
        }),
        expect.objectContaining({
          decision: "accept_for_session",
          fallbackText: "2",
          response: { decision: "acceptForSession" },
        }),
      ]),
    });
    expect(intent.body).toContain("Run the focused tests?");
    expect(intent.body).toContain("```shell\npnpm test -- messaging-controller\n```");
  });

  it("renders normalized Kimi shell approvals with the actual command", () => {
    const intent = buildApprovalIntent({
      id: "approval-kimi",
      createdAt: 1000,
      request: {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          requestId: "request-1",
          prompt: "Kimi Code CLI wants to run Bash",
          command: "node --version && pnpm --version",
          displayCommand: "node --version && pnpm --version",
        },
      },
    });

    expect(intent.body).toContain("Kimi Code CLI wants to run Bash");
    expect(intent.body).toContain("```shell\nnode --version && pnpm --version\n```");
    expect(intent.body).not.toContain("```shell\nBash\n```");
  });

  it("derives Kimi approval commands from prompt text when command is a shell title", () => {
    const intent = buildApprovalIntent({
      id: "approval-kimi-running",
      createdAt: 1000,
      request: {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          requestId: "request-1",
          prompt: "Requesting approval to Running: npm view pnpm",
          command: "Bash",
        },
      },
    });

    expect(intent.body).toContain("Requesting approval to Running: npm view pnpm");
    expect(intent.body).toContain("```shell\nnpm view pnpm\n```");
    expect(intent.body).not.toContain("```shell\nBash\n```");
  });

  it("preserves backend-provided decision labels when they map to known decisions", () => {
    const intent = buildApprovalIntent({
      id: "approval-2",
      createdAt: 1000,
      request: {
        method: "turn/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "request-2",
          prompt: "Approve?",
          options: ["Approve Once", "Cancel"],
        },
      },
    });

    expect(intent.decisions).toEqual([
      expect.objectContaining({
        label: "Approve Once",
        decision: "accept",
        fallbackText: "1",
        response: { decision: "accept" },
      }),
      expect.objectContaining({
        label: "Cancel",
        decision: "cancel",
        fallbackText: "2",
        response: { decision: "cancel" },
      }),
    ]);
  });

  it("advertises only replies backed by rendered command approval actions", () => {
    const intent = buildApprovalIntent({
      id: "approval-fallback",
      createdAt: 1000,
      request: {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "request-fallback",
          prompt: "Run tests?",
        },
      },
    });

    expect(intent.decisions).toEqual([
      expect.objectContaining({ decision: "accept" }),
      expect.objectContaining({ decision: "accept_for_session" }),
      expect.objectContaining({ decision: "decline" }),
      expect.objectContaining({ decision: "cancel" }),
    ]);
    expect(intent.body).toContain('"yes for this session"');
    expect(intent.body).toContain('"no"');
  });

  it("renders structured backend decisions as generic approval actions", () => {
    const structuredDecision = {
      acceptWithExecpolicyAmendment: {
        execpolicy_amendment: ["pnpm", "test"],
      },
    };
    const intent = buildApprovalIntent({
      id: "approval-prefix",
      createdAt: 1000,
      request: {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "request-prefix",
          prompt: "Run tests?",
          availableDecisions: ["accept", structuredDecision, "cancel"],
        },
      },
    });

    expect(intent.decisions).toEqual([
      expect.objectContaining({
        decision: "accept",
        label: "Approve once",
      }),
      expect.objectContaining({
        id: "approval:accept_with_execpolicy_amendment:1",
        decision: "accept_with_execpolicy_amendment",
        label: "Always allow prefix",
        description: "pnpm test",
        style: "secondary",
        response: { decision: structuredDecision },
      }),
      expect.objectContaining({
        decision: "decline",
        fallbackText: "3",
        response: { decision: "decline" },
      }),
      expect.objectContaining({
        decision: "cancel",
        fallbackText: "4",
      }),
    ]);
    expect(intent.body).toContain(
      ["Persistent prefix:", "```shell", "pnpm test", "```"].join("\n"),
    );
  });

  it("numbers multiple persistent prefixes while preserving their exact scope", () => {
    const firstDecision = {
      acceptWithExecpolicyAmendment: {
        execpolicy_amendment: ["pnpm", "test"],
      },
    };
    const secondDecision = {
      acceptWithExecpolicyAmendment: {
        execpolicy_amendment: ["pnpm", "lint"],
      },
    };
    const intent = buildApprovalIntent({
      id: "approval-prefixes",
      createdAt: 1000,
      request: {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "request-prefixes",
          prompt: "Run checks?",
          availableDecisions: ["accept", firstDecision, secondDecision, "cancel"],
        },
      },
    });

    expect(intent.decisions).toEqual([
      expect.objectContaining({ decision: "accept" }),
      expect.objectContaining({
        label: "Always allow prefix 1",
        description: "pnpm test",
        response: { decision: firstDecision },
      }),
      expect.objectContaining({
        label: "Always allow prefix 2",
        description: "pnpm lint",
        response: { decision: secondDecision },
      }),
      expect.objectContaining({
        decision: "decline",
        fallbackText: "4",
        response: { decision: "decline" },
      }),
      expect.objectContaining({ decision: "cancel", fallbackText: "5" }),
    ]);
    expect(intent.body).toContain("Persistent prefixes:");
    expect(intent.body).toContain(
      ["Always allow prefix 1:", "```shell", "pnpm test", "```"].join("\n"),
    );
    expect(intent.body).toContain(
      ["Always allow prefix 2:", "```shell", "pnpm lint", "```"].join("\n"),
    );
  });

  it("preserves a free-form ACP persistent label when its scope cannot be extracted", () => {
    const intent = buildApprovalIntent({
      id: "approval-acp-prefix",
      createdAt: 1000,
      request: {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "request-acp-prefix",
          prompt: "Run npm metadata lookup?",
          acpPermissionOptions: [
            {
              optionId: "allow-always-command",
              name: "Always allow npm view",
              kind: "allow_always",
            },
          ],
        },
      },
    });

    expect(intent.decisions).toEqual([
      expect.objectContaining({
        decision: "accept_with_execpolicy_amendment",
        label: "Always allow npm view",
        response: { decision: "allow-always-command" },
      }),
      expect.objectContaining({ decision: "cancel" }),
    ]);
    expect(intent.decisions[0]).not.toHaveProperty("description");
    expect(intent.body).not.toContain("Persistent prefix:");
  });

  it("renders file-change approval context without a shell command", () => {
    const intent = buildApprovalIntent({
      id: "approval-3",
      createdAt: 1000,
      directoryPaths: ["/repo/pwragent"],
      request: {
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "request-3",
          prompt: "Write file?",
          action: "write",
          path: "/repo/pwragent/src/app.ts",
          grantRoot: "/repo/pwragent",
        },
      },
    });

    expect(intent.title).toBe("File Change Approval");
    expect(intent.context).toMatchObject({
      action: "write",
      path: "/repo/pwragent/src/app.ts",
      displayPath: "src/app.ts",
      grantRoot: "/repo/pwragent",
      displayGrantRoot: ".",
    });
    expect(intent.body).toContain(
      "Context:\nAction: write\nFile: src/app.ts\nWrite root: .",
    );
    expect(intent.body).not.toContain("```shell");
  });

  it("renders file-change context embedded on the approval request", () => {
    const intent = buildApprovalIntent({
      id: "approval-4",
      createdAt: 1000,
      directoryPaths: ["/repo/pwragent"],
      request: {
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "request-4",
          prompt: "Write file?",
          _pwragentApprovalContext: {
            files: [
              {
                action: "add",
                path: "/repo/pwragent/pwragent-pr-refresh-body.md",
                diff: "@@ -0,0 +1 @@\n+Draft PR body",
                additions: 1,
                removals: 0,
              },
            ],
          },
        },
      },
    });

    expect(intent.context).toMatchObject({
      action: "add",
      path: "/repo/pwragent/pwragent-pr-refresh-body.md",
      displayPath: "pwragent-pr-refresh-body.md",
      diff: "@@ -0,0 +1 @@\n+Draft PR body",
    });
    expect(intent.body).toContain("Context:\nAction: add\nFile: pwragent-pr-refresh-body.md");
    expect(intent.body).toContain("Diff: 1 file, +1 -0");
    expect(intent.body).not.toContain("```diff");
    expect(intent.body).not.toContain("Draft PR body");
  });

  it("includes Codex/Claude reasons, sandbox bypass warnings, blocked paths, and network targets in approval intents", () => {
    const intent = buildApprovalIntent({
      id: "approval-reason-bypass",
      createdAt: 1000,
      directoryPaths: ["/repo/pwragent"],
      request: {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "request-reason-bypass",
          reason: "Needs access outside the workspace sandbox.",
          command: ".local/bench/target/release/profile_tree /",
          bypassSandbox: true,
          blockedPath: "/",
          networkApprovalContext: { protocol: "https", host: "registry.npmjs.org" },
        },
      },
    });

    expect(intent.body).toContain("Needs access outside the workspace sandbox.");
    expect(intent.body).toContain("Requested to run outside the sandbox.");
    expect(intent.body).toContain("Path: /");
    expect(intent.body).toContain("Network: https://registry.npmjs.org");
    expect(intent.body).not.toContain("Approve this action?");
  });

  it("reads snake_case decision_reason when building approval intents", () => {
    const intent = buildApprovalIntent({
      id: "approval-decision-reason-snake",
      createdAt: 1000,
      request: {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "request-decision-reason-snake",
          decision_reason: "Touches paths outside the workspace.",
          command: "ls /etc",
        },
      },
    });

    expect(intent.body).toContain("Touches paths outside the workspace.");
    expect(intent.body).not.toContain("Approve this action?");
  });

  it("does not duplicate the lead-in prompt when reason repeats prompt with a security warning", () => {
    const intent = buildApprovalIntent({
      id: "approval-dedup-warning",
      createdAt: 1000,
      request: {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "request-dedup-warning",
          prompt: "Antigravity wants to run a command",
          reason: "Antigravity wants to run a command\n\nSecurity warning: Destructive delete.",
          command: "rm -rf dist",
        },
      },
    });

    expect(intent.body.split("Antigravity wants to run a command")).toHaveLength(2);
    expect(intent.body).toContain("Security warning: Destructive delete.");
  });
});

describe("buildApprovalIntent sub-agent attribution", () => {
  const approval = (subAgent: unknown) => buildApprovalIntent({ id: "approval-1", createdAt: 1000, request: {
    method: "item/commandExecution/requestApproval",
    params: { threadId: "parent", requestId: "r1", command: "cargo test", subAgent: subAgent as never },
  } });

  it.each([
    [{ kind: "codex-native", threadId: "w1", label: "Ramanujan", role: "explorer" }, "Asked by sub-agent Ramanujan (explorer)."],
    [{ kind: "claude", label: "Survey the API surface", role: "Explore" }, "Asked by sub-agent Survey the API surface (Explore)."],
    [{ kind: "claude" }, "Asked by a sub-agent."],
    [{ kind: "codex-native", role: "worker" }, "Asked by a sub-agent (worker)."],
  ] as const)("names the sub-agent that asked: %j", (subAgent, line) => {
    expect(approval(subAgent).body.split("\n\n")[0]).toBe(line);
  });

  it("says nothing for the thread's own request or an unknown origin", () => {
    for (const subAgent of [undefined, { kind: "handoff", label: "x" }, "codex-native", null]) {
      expect(approval(subAgent).body).not.toContain("sub-agent");
    }
  });

  it("keeps an agent-written name to one bounded plain line", () => {
    fc.assert(fc.property(fc.string({ maxLength: 300 }), fc.option(fc.string({ maxLength: 40 }), { nil: undefined }), (label, role) => {
      const first = approval({ kind: "claude", label, ...(role === undefined ? {} : { role }) }).body.split("\n\n")[0]!;
      expect(first.startsWith("Asked by")).toBe(true);
      expect(first).not.toMatch(/[\n\r`*_[\]<>]/u);
      // Name and role are each capped at 80 code points.
      expect(Array.from(first).length).toBeLessThanOrEqual(200);
    }));
  });
});

