import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  AppServerBackendKind,
  AppServerReviewTarget,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  START_REVIEW_AFTER_ACTIONS,
  START_REVIEW_REQUEST_AGENT_TOOL_POLICY,
  START_REVIEW_RUN_MODES,
  START_REVIEW_TARGET_TYPES,
  START_REVIEW_TOOL_ARG_KEYS,
  type StartReviewToolArgs,
} from "@pwragent/shared/contracts/thread-orchestration-tools";
import {
  buildPwrAgentThreadOrchestrationToolDefinitions,
  buildPwrAgentThreadOrchestrationToolRouter,
} from "../agent-tools/pwragent-thread-orchestration-agent-tools";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import { setProviderAutomationPoliciesResolver } from "../settings/provider-automation-policy-service";
import { getReviewAutoFixArming } from "../thread-reviews/review-auto-fix";
import {
  MockBackendClient,
  callRegistryMcpTool,
  createKimiAcpRegistry,
  createOverlayStoreMock,
  git,
} from "./helpers/backend-registry-fixture";
import { schemaCompleteRecord, type SchemaArbitrary } from "./helpers/schema-arbitrary";

const reviewTargetArb: fc.Arbitrary<AppServerReviewTarget> = fc.oneof(
  fc.constant<AppServerReviewTarget>({ type: "uncommittedChanges" }),
  fc.constant<AppServerReviewTarget>({ type: "baseBranch", branch: "main" }),
  fc.constant<AppServerReviewTarget>({ type: "pullRequest", url: "https://github.com/org/repo/pull/42" }),
  fc.constant<AppServerReviewTarget>({
    type: "pullRequests",
    pullRequests: [
      { url: "https://github.com/org/repo/pull/41" },
      { url: "https://github.com/org/repo/pull/42" },
    ],
  }),
  fc.constant<AppServerReviewTarget>({ type: "commit", sha: "abc1234", title: "Fix edge case" }),
  fc.constant<AppServerReviewTarget>({ type: "custom", instructions: "Focus on error handling" }),
  fc.constant<AppServerReviewTarget>({ type: "branch", branch: "feat/review-parity" }),
  fc.constant<AppServerReviewTarget>({ type: "path", path: "apps/desktop/src/main" }),
);

const startReviewToolArgsSpec: SchemaArbitrary<StartReviewToolArgs> = {
  target: reviewTargetArb,
  runMode: fc.constantFrom(...START_REVIEW_RUN_MODES),
  continuation: fc.constant("Make a PR"),
  afterReview: fc.constantFrom(...START_REVIEW_AFTER_ACTIONS),
  cwd: fc.constantFrom("/repo/app", "/repo/worktrees/feature"),
  reviewBackend: fc.constantFrom<AppServerBackendKind>("codex", "acp:grok", "acp:antigravity"),
  model: fc.constantFrom("gpt-6.2-astra", "Astra 6.2", "grok-4.5"),
  reasoningEffort: fc.constantFrom("low", "medium", "high", "xhigh", "max"),
  serviceTier: fc.constantFrom("fast", "priority", "flex"),
  fastMode: fc.boolean(),
};

// Negative compile-time proof: omitting any field from SchemaArbitrary<StartReviewToolArgs> fails typecheck.
// @ts-expect-error missing afterReview in SchemaArbitrary<StartReviewToolArgs>
const _incompleteStartReviewSpec: SchemaArbitrary<StartReviewToolArgs> = {
  target: reviewTargetArb,
  runMode: fc.constantFrom(...START_REVIEW_RUN_MODES),
  cwd: fc.constant("/repo/app"),
  reviewBackend: fc.constant("codex" as AppServerBackendKind),
  model: fc.constant("gpt-6.2-astra"),
  reasoningEffort: fc.constant("high"),
  serviceTier: fc.constant("fast"),
  fastMode: fc.boolean(),
};
void _incompleteStartReviewSpec;

const cancelTestTurn = (
  registry: ReturnType<typeof createDesktopBackendRegistry>,
  backend: AppServerBackendKind,
  threadId: string,
  turnId: string,
) =>
  registry.publishLocalEvent({
    backend,
    notification: {
      method: "turn/cancelled",
      params: { threadId, turnId, turn: { id: turnId, status: "cancelled", output: [] } },
    },
  });

describe("start_review tool boundary parity and option forwarding", () => {
  it("exposes every policy-allowed StartReviewRequest field and target type in the advertised schema and excludes context-owned fields", () => {
    const tool = buildPwrAgentThreadOrchestrationToolDefinitions(undefined).find(
      (entry) => entry.name === "start_review",
    )!;
    const properties = (tool.inputSchema as { properties: Record<string, unknown> }).properties;
    const advertisedKeys = Object.keys(properties);

    for (const [field, policy] of Object.entries(START_REVIEW_REQUEST_AGENT_TOOL_POLICY)) {
      if (policy === "tool_arg") {
        expect(advertisedKeys).toContain(field);
      } else {
        expect(advertisedKeys).not.toContain(field);
      }
    }
    expect(advertisedKeys.sort()).toEqual([...START_REVIEW_TOOL_ARG_KEYS].sort());

    const targetSchema = properties.target as {
      properties: { type: { enum: readonly string[] } };
    };
    expect(targetSchema.properties.type.enum).toEqual(START_REVIEW_TARGET_TYPES);
  });

  it("preserves every schema-complete tool_arg field while stripping context-owned and forged fields", async () => {
    const handler = vi.fn(async (_request: {
      context: { backend: string; threadId: string };
      args: Record<string, unknown>;
    }) => ({
      ok: false as const,
      error: { code: "internal_error" as const, message: "fixture" },
    }));
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);

    await fc.assert(
      fc.asyncProperty(schemaCompleteRecord(startReviewToolArgsSpec), async (args) => {
        handler.mockClear();
        const hostileTarget =
          args.target.type === "pullRequest"
            ? { ...args.target, url: ` ${args.target.url}/ `, snapshot: { headCommit: "forged" } }
            : args.target;
        await router.handleDynamicToolCall({
          backend: "codex",
          call: {
            threadId: "trusted-thread",
            turnId: "turn-1",
            callId: "call-1",
            namespace: "pwragent",
            tool: "start_review",
            arguments: {
              ...args,
              target: hostileTarget,
              // Hostile context-owned and server-fixed fields must never pass through.
              backend: "claude",
              threadId: "forged-thread",
              federationTarget: { scope: "remote", instanceId: "evil-peer" },
              messagingSource: { ownerId: "forged", requestId: "forged" },
              delivery: "detached",
              trustedSnapshot: true,
            },
          },
        });

        expect(handler).toHaveBeenCalledTimes(1);
        const dispatched = handler.mock.calls[0]?.[0];
        expect(dispatched).toBeDefined();
        expect(dispatched?.context.backend).toBe("codex");
        expect(dispatched?.context.threadId).toBe("trusted-thread");
        expect(dispatched?.args).toEqual(args);
        for (const forbidden of [
          "backend",
          "threadId",
          "federationTarget",
          "messagingSource",
          "delivery",
          "trustedSnapshot",
        ]) {
          expect(Object.hasOwn(dispatched?.args ?? {}, forbidden)).toBe(false);
        }
      }),
      { numRuns: 48 },
    );
  });

  it("exhaustively rejects malformed option values across every start_review option with actionable errors", async () => {
    const handler = vi.fn();
    const router = buildPwrAgentThreadOrchestrationToolRouter(handler);
    const baseTarget = { type: "uncommittedChanges" as const };
    const invalidPayloads: Array<{ label: string; args: Record<string, unknown>; expectedError: string }> = [
      { label: "missing target", args: {}, expectedError: "structured target" },
      { label: "primitive target", args: { target: "main" }, expectedError: "structured target" },
      { label: "array target", args: { target: [] }, expectedError: "structured target" },
      { label: "unknown runMode", args: { target: baseTarget, runMode: "invalid-mode" }, expectedError: "runMode" },
      { label: "blank continuation", args: { target: baseTarget, continuation: " " }, expectedError: "continuation" },
      { label: "unknown afterReview", args: { target: baseTarget, afterReview: "fix-now" }, expectedError: "afterReview" },
      { label: "blank reviewBackend", args: { target: baseTarget, reviewBackend: "   " }, expectedError: "reviewBackend" },
      { label: "blank model", args: { target: baseTarget, model: "  " }, expectedError: "model" },
      { label: "blank reasoningEffort", args: { target: baseTarget, reasoningEffort: "" }, expectedError: "reasoningEffort" },
      { label: "blank serviceTier", args: { target: baseTarget, serviceTier: "\t" }, expectedError: "serviceTier" },
      { label: "non-boolean fastMode", args: { target: baseTarget, fastMode: "true" }, expectedError: "fastMode" },
      { label: "blank cwd", args: { target: baseTarget, cwd: " " }, expectedError: "cwd" },
      { label: "blank pullRequest url", args: { target: { type: "pullRequest", url: "  " } }, expectedError: "pullRequest" },
      { label: "non-array pullRequests", args: { target: { type: "pullRequests", pullRequests: "https://github.com/o/r/pull/1" } }, expectedError: "pullRequests" },
      { label: "too few pullRequests", args: { target: { type: "pullRequests", pullRequests: [{ url: "https://github.com/o/r/pull/1" }] } }, expectedError: "pullRequests" },
      { label: "non-object pullRequests member", args: { target: { type: "pullRequests", pullRequests: [null, { url: "https://github.com/o/r/pull/2" }] } }, expectedError: "non-empty url" },
      { label: "missing url in pullRequests member", args: { target: { type: "pullRequests", pullRequests: [{}, { url: "https://github.com/o/r/pull/2" }] } }, expectedError: "non-empty url" },
      { label: "blank baseBranch target", args: { target: { type: "baseBranch", branch: "  " } }, expectedError: "baseBranch" },
      { label: "blank branch target", args: { target: { type: "branch", branch: "  " } }, expectedError: "branch" },
      { label: "blank path target", args: { target: { type: "path", path: "  " } }, expectedError: "path" },
      { label: "blank custom instructions", args: { target: { type: "custom", instructions: "  " } }, expectedError: "custom" },
      { label: "unknown target type", args: { target: { type: "workspace" } }, expectedError: "target.type" },
    ];

    for (const testCase of invalidPayloads) {
      handler.mockClear();
      const result = await router.handleDynamicToolCall({
        backend: "codex",
        call: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-1",
          namespace: "pwragent",
          tool: "start_review",
          arguments: testCase.args as Parameters<typeof router.handleDynamicToolCall>[0]["call"]["arguments"],
        },
      });
      expect(result.success, testCase.label).toBe(false);
      expect(JSON.stringify(result), testCase.label).toContain(testCase.expectedError);
      expect(handler, testCase.label).not.toHaveBeenCalled();
    }

    // Explicit undefined optional fields are ignored rather than rejected as invalid strings/booleans.
    handler.mockResolvedValueOnce({
      ok: false as const,
      error: { code: "internal_error" as const, message: "reached handler" },
    });
    await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-undef",
        namespace: "pwragent",
        tool: "start_review",
        arguments: {
          target: baseTarget,
          runMode: undefined,
          afterReview: undefined,
          reviewBackend: undefined,
          model: undefined,
          reasoningEffort: undefined,
          serviceTier: undefined,
          fastMode: undefined,
          cwd: undefined,
        },
      },
    });
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({
      args: { target: baseTarget },
    }));
  });

  it("schedules PwrAgent Sub Agent with display-name model (Astra 6.2), high reasoning, and auto-fix on without mutating parent thread settings", async () => {
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start", "turn/interrupt", "review/start"] },
      models: [
        {
          id: "gpt-6.1-terra",
          label: "GPT-6.1-Terra",
          current: true,
          supportsReasoning: true,
          supportsFast: true,
          reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        },
        {
          id: "gpt-6.2-astra",
          label: "GPT-6.2-Astra",
          supportsReasoning: true,
          supportsFast: true,
          reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        },
        {
          id: "gpt-6-astra",
          label: "GPT-6-Astra",
          supportsReasoning: true,
          supportsFast: true,
          reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        },
      ],
      startThreadResult: { threadId: "codex-review-child" },
    });
    const overlayStore = createOverlayStoreMock({
      overlays: {
        "codex:thread-1": {
          backend: "codex",
          threadId: "thread-1",
          model: "gpt-6.1-terra",
          reasoningEffort: "medium",
          extraLinkedDirectories: [],
        },
      },
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      pdfToolMcpServer: null,
      threadTitleGenerationService: null,
    });
    const setModelSpy = vi.spyOn(overlayStore, "setThreadModelSettings");
    const autoFixStartingSpy = vi.spyOn(getReviewAutoFixArming(), "starting");
    try {
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1" } },
        },
      });

      const response = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        tool: "start_review",
        args: {
          runMode: "pwragent-sub-agent",
          model: "Astra 6.2",
          reasoningEffort: "HIGH",
          afterReview: "auto-fix",
          continuation: "Make a PR",
          target: { type: "baseBranch", branch: "main" },
        },
      });

      expect(response.isError).not.toBe(true);
      expect(response).toMatchObject({
        structuredContent: {
          backend: "codex",
          threadId: "thread-1",
          status: "scheduled",
          runMode: "pwragent-sub-agent",
          afterReview: "auto-fix",
          continuation: "Make a PR",
          reviewBackend: "codex",
          model: "gpt-6.2-astra",
          reasoningEffort: "high",
          target: { type: "baseBranch", branch: "main" },
        },
      });

      // Exact retry replays the scheduled review.
      const replay = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        tool: "start_review",
        args: {
          runMode: "pwragent-sub-agent",
          model: "Astra 6.2",
          reasoningEffort: "HIGH",
          afterReview: "auto-fix",
          continuation: "Make a PR",
          target: { type: "baseBranch", branch: "main" },
        },
      });
      expect(replay.isError).not.toBe(true);
      expect(replay).toMatchObject({
        structuredContent: {
          pendingReviewId: (response.structuredContent as { pendingReviewId: string }).pendingReviewId,
        },
      });

      // Changing any single option in the same turn is refused as duplicate_turn, never falsely replayed.
      const mutatedRetry = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        tool: "start_review",
        args: {
          runMode: "pwragent-sub-agent",
          model: "Astra 6.2",
          reasoningEffort: "HIGH",
          afterReview: "auto-fix",
          continuation: "Do something else",
          target: { type: "baseBranch", branch: "main" },
        },
      });
      expect(mutatedRetry).toMatchObject({ isError: true });

      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: { id: "turn-1", status: "completed", output: [] },
          },
        },
      });

      await vi.waitFor(() => {
        expect(codexClient.lastStartTurnParams).toMatchObject({
          threadId: "codex-review-child",
          model: "gpt-6.2-astra",
          reasoningEffort: "high",
        });
      });
      expect(autoFixStartingSpy).toHaveBeenCalledWith(
        { backend: "codex", threadId: "thread-1" },
        "auto-fix",
        "Make a PR",
        undefined,
      );
      // One-off review settings must not overwrite the parent thread's own model/effort.
      expect(setModelSpy).not.toHaveBeenCalled();
    } finally {
      await cancelTestTurn(registry, "codex", "codex-review-child", "turn-1");
      autoFixStartingSpy.mockRestore();
      await registry.close();
    }
  });

  it("rejects invalid or ambiguous models and efforts synchronously without burning the agent review budget", async () => {
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start", "turn/interrupt", "review/start"] },
      models: [
        {
          id: "gpt-6.2-astra",
          label: "GPT-6.2-Astra",
          current: true,
          supportsReasoning: true,
          supportsFast: false,
          reasoningEfforts: ["low", "medium", "high"],
        },
        {
          id: "gpt-6-astra",
          label: "GPT-6-Astra",
          supportsReasoning: true,
          supportsFast: false,
          reasoningEfforts: ["low", "medium", "high"],
        },
      ],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
      pdfToolMcpServer: null,
      threadTitleGenerationService: null,
    });
    try {
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1" } },
        },
      });

      // Ambiguous display name fails with candidates listed.
      const ambiguous = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        tool: "start_review",
        args: { model: "Astra", target: { type: "uncommittedChanges" } },
      });
      expect(ambiguous).toMatchObject({ isError: true });
      expect(JSON.stringify(ambiguous)).toContain("gpt-6.2-astra");
      expect(JSON.stringify(ambiguous)).toContain("gpt-6-astra");

      // Unknown model fails with available models listed.
      const unknown = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        tool: "start_review",
        args: { model: "grok-99", target: { type: "uncommittedChanges" } },
      });
      expect(unknown).toMatchObject({ isError: true });
      expect(JSON.stringify(unknown)).toContain("reviewBackend");

      // Invalid effort fails with available efforts listed.
      const badEffort = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        tool: "start_review",
        args: { model: "Astra 6.2", reasoningEffort: "ultra", target: { type: "uncommittedChanges" } },
      });
      expect(badEffort).toMatchObject({ isError: true });
      expect(JSON.stringify(badEffort)).toContain("low, medium, high");

      // Unsupported fastMode fails synchronously.
      const badFast = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        tool: "start_review",
        args: { model: "Astra 6.2", fastMode: true, target: { type: "uncommittedChanges" } },
      });
      expect(badFast).toMatchObject({ isError: true });
      expect(JSON.stringify(badFast)).toContain("fastMode");

      // Combined pullRequests + auto-fix fails synchronously.
      const combinedAutoFix = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        tool: "start_review",
        args: {
          afterReview: "auto-fix",
          target: {
            type: "pullRequests",
            pullRequests: [
              { url: "https://github.com/org/repo/pull/1" },
              { url: "https://github.com/org/repo/pull/2" },
            ],
          },
        },
      });
      expect(combinedAutoFix).toMatchObject({ isError: true });
      expect(JSON.stringify(combinedAutoFix)).toContain("Auto-fix");

      // None of the validation failures burned the turn's review slot: a valid retry succeeds!
      const succeeded = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        tool: "start_review",
        args: {
          runMode: "pwragent-sub-agent",
          model: "Astra 6.2",
          reasoningEffort: "high",
          afterReview: "auto-fix",
          target: { type: "uncommittedChanges" },
        },
      });
      expect(succeeded.isError).not.toBe(true);
      expect(succeeded).toMatchObject({
        structuredContent: {
          status: "scheduled",
          model: "gpt-6.2-astra",
          reasoningEffort: "high",
          afterReview: "auto-fix",
        },
      });
    } finally {
      await cancelTestTurn(registry, "codex", "thread-1", "turn-1");
      await registry.close();
    }
  });

  it("supports explicit cross-provider reviewBackend overrides and auto-selects pwragent-sub-agent", async () => {
    const startPrompt = vi.fn((params: { sessionId: string }) => ({
      sessionId: params.sessionId,
      turnId: "kimi-review-turn-1",
    }));
    const { registry } = createKimiAcpRegistry({
      sessionId: "kimi-session-1",
      startPrompt,
    });
    try {
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "codex-parent", turnId: "turn-1", turn: { id: "turn-1" } },
        },
      });

      const rejectedNative = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "codex-parent",
        turnId: "turn-1",
        tool: "start_review",
        args: {
          runMode: "codex-sub-agent",
          reviewBackend: "acp:kimi",
          target: { type: "uncommittedChanges" },
        },
      });
      expect(rejectedNative).toMatchObject({ isError: true });
      expect(JSON.stringify(rejectedNative)).toContain("pwragent-sub-agent");

      // A permitted reviewer cannot wake a restricted parent. Refusal must
      // leave this turn free to request the review without a continuation.
      setProviderAutomationPoliciesResolver(() => ({
        codex: { provider: "codex", mode: "require_human_dispatch" },
      }));
      try {
        const blocked = await callRegistryMcpTool({
          registry,
          backend: "codex",
          threadId: "codex-parent",
          turnId: "turn-1",
          tool: "start_review",
          args: {
            reviewBackend: "acp:kimi",
            continuation: "Make a PR",
            target: { type: "uncommittedChanges" },
          },
        });
        expect(blocked).toMatchObject({ isError: true, structuredContent: { code: "forbidden" } });
        expect(JSON.stringify(blocked)).toContain("without continuation");
      } finally {
        setProviderAutomationPoliciesResolver(undefined);
      }

      const scheduled = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "codex-parent",
        turnId: "turn-1",
        tool: "start_review",
        args: {
          reviewBackend: "acp:kimi",
          afterReview: "auto-fix",
          target: { type: "uncommittedChanges" },
        },
      });
      expect(scheduled.isError).not.toBe(true);
      expect(scheduled).toMatchObject({
        structuredContent: {
          status: "scheduled",
          runMode: "pwragent-sub-agent",
          reviewBackend: "acp:kimi",
          afterReview: "auto-fix",
        },
      });
    } finally {
      await cancelTestTurn(registry, "codex", "thread-1", "turn-1");
      await registry.close();
    }
  });

  it("supports Claude Code branch/path targets, effort level, and --fix via start_review", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-claude-start-review-opts-"));
    const repo = path.join(root, "repo");
    const claudeId = "6c1f2e3d-6a70-4b8c-9dae-2f3a4b5c6d7e";
    await git(root, ["init", "-q", repo]);
    const store = new ClaudeSessionStore(path.join(root, "sessions"));
    await store.save({
      cwd: repo,
      thread: {
        id: claudeId,
        title: "Claude branch review",
        titleSource: "explicit",
        source: "claude",
        updatedAt: 1,
        linkedDirectories: [{ id: repo, kind: "local", label: "repo", path: repo }],
      },
    });
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ initializeResult: { methods: ["thread/resume"] } }),
      overlayStore: createOverlayStoreMock(),
      pdfToolMcpServer: null,
      threadTitleGenerationService: null,
      claudeBackendOptions: {
        store,
        inspectInstallation: async () => ({
          executable: "/fixture/claude",
          authStatus: "signed-in",
          cliVersion: "2.1.310",
        }),
        discoverModels: async () => [],
        query: () => {
          async function* messages() {
            yield { type: "system", subtype: "init", session_id: claudeId };
            yield {
              type: "assistant",
              parent_tool_use_id: null,
              message: { id: "a1", content: [{ type: "text", text: "Done." }] },
            };
            yield { type: "result", subtype: "success", is_error: false, result: "Done." };
          }
          return Object.assign(messages(), {
            initializationResult: async () => ({ mcp_servers_applied: true }),
            close: vi.fn(),
            setPermissionMode: vi.fn(),
          }) as never;
        },
      },
    });
    try {
      await registry.listBackends(
        { refreshModels: "claude", includeUnavailable: true },
        issueProviderDiscoveryPermit("settings-user-action"),
      );
      await registry.publishLocalEvent({
        backend: "claude",
        notification: {
          method: "turn/started",
          params: { threadId: claudeId, turnId: "turn-1", turn: { id: "turn-1" } },
        },
      });

      // Invalid model override and invalid Claude Code effort are rejected synchronously.
      const rejectedModel = await callRegistryMcpTool({
        registry,
        backend: "claude",
        threadId: claudeId,
        turnId: "turn-1",
        tool: "start_review",
        args: {
          runMode: "claude-code-review",
          model: "gpt-6.2-astra",
          target: { type: "branch", branch: "feat/demo" },
        },
      });
      expect(rejectedModel).toMatchObject({ isError: true });

      const rejectedEffort = await callRegistryMcpTool({
        registry,
        backend: "claude",
        threadId: claudeId,
        turnId: "turn-1",
        tool: "start_review",
        args: {
          runMode: "claude-code-review",
          reasoningEffort: "ultra",
          target: { type: "branch", branch: "feat/demo" },
        },
      });
      expect(rejectedEffort).toMatchObject({ isError: true });

      const rejectedBranch = await callRegistryMcpTool({
        registry,
        backend: "claude",
        threadId: claudeId,
        turnId: "turn-1",
        tool: "start_review",
        args: {
          target: { type: "branch", branch: "12" },
        },
      });
      expect(rejectedBranch).toMatchObject({ isError: true });

      // Unsupported targets for claude-code-review fail synchronously with invalid_arguments (not internal_error).
      for (const unsupportedTarget of [
        { type: "baseBranch", branch: "main" },
        { type: "commit", sha: "abc1234" },
        { type: "custom", instructions: "check types" },
      ] as const) {
        const rejectedTarget = await callRegistryMcpTool({
          registry,
          backend: "claude",
          threadId: claudeId,
          turnId: "turn-1",
          tool: "start_review",
          args: {
            runMode: "claude-code-review",
            target: unsupportedTarget,
          },
        });
        expect(rejectedTarget).toMatchObject({
          isError: true,
          structuredContent: { code: "invalid_arguments" },
        });
      }

      // Valid branch review auto-selects claude-code-review and sends `/code-review high --fix feat/demo`.
      const scheduled = await callRegistryMcpTool({
        registry,
        backend: "claude",
        threadId: claudeId,
        turnId: "turn-1",
        tool: "start_review",
        args: {
          reasoningEffort: "high",
          afterReview: "auto-fix",
          target: { type: "branch", branch: "feat/demo" },
        },
      });
      expect(scheduled.isError).not.toBe(true);
      expect(scheduled).toMatchObject({
        structuredContent: {
          status: "scheduled",
          runMode: "claude-code-review",
          reasoningEffort: "high",
          afterReview: "auto-fix",
          target: { type: "branch", branch: "feat/demo" },
        },
      });

      await registry.publishLocalEvent({
        backend: "claude",
        notification: {
          method: "turn/completed",
          params: {
            threadId: claudeId,
            turnId: "turn-1",
            turn: { id: "turn-1", status: "completed", output: [] },
          },
        },
      });

      await vi.waitFor(async () => {
        const reviewMessages = (await registry.readThread({ backend: "claude", threadId: claudeId })).replay.entries
          .flatMap((entry) =>
            entry.type === "message" && entry.text.startsWith("/code-review") ? [entry.text] : [],
          );
        expect(reviewMessages).toContain("/code-review high --fix feat/demo");
      });

      // Passing reviewBackend="claude" with omitted runMode on a compatible Claude thread
      // resolves to claude-code-review instead of failing with unsupported_backend.
      await registry.publishLocalEvent({
        backend: "claude",
        notification: {
          method: "turn/started",
          params: { threadId: claudeId, turnId: "turn-2", turn: { id: "turn-2" } },
        },
      });
      const explicitClaudeBackend = await callRegistryMcpTool({
        registry,
        backend: "claude",
        threadId: claudeId,
        turnId: "turn-2",
        tool: "start_review",
        args: {
          reviewBackend: "claude",
          reasoningEffort: "medium",
          target: { type: "uncommittedChanges" },
        },
      });
      expect(explicitClaudeBackend.isError).not.toBe(true);
      expect(explicitClaudeBackend).toMatchObject({
        structuredContent: {
          status: "scheduled",
          runMode: "claude-code-review",
          reasoningEffort: "medium",
          target: { type: "uncommittedChanges" },
        },
      });
    } finally {
      await cancelTestTurn(registry, "claude", claudeId, "turn-2");
      await registry.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves parent overlay model for explicit codex-sub-agent partial overrides and isolates omitted-runMode overrides via pwragent-sub-agent", async () => {
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start", "turn/interrupt", "review/start"] },
      models: [
        {
          id: "gpt-6.2-astra",
          label: "GPT-6.2-Astra",
          current: true,
          supportsReasoning: true,
          supportsFast: true,
          reasoningEfforts: ["low", "medium", "high"],
        },
        {
          id: "gpt-6.1-terra",
          label: "GPT-6.1-Terra",
          supportsReasoning: true,
          supportsFast: false,
          reasoningEfforts: ["low", "medium", "high"],
        },
      ],
      startThreadResult: { threadId: "codex-isolated-child" },
    });
    const overlayStore = createOverlayStoreMock({
      overlays: {
        "codex:thread-native": {
          backend: "codex",
          threadId: "thread-native",
          model: "gpt-6.1-terra",
          reasoningEffort: "low",
          extraLinkedDirectories: [],
        },
        "codex:thread-omitted": {
          backend: "codex",
          threadId: "thread-omitted",
          model: "gpt-6.1-terra",
          reasoningEffort: "low",
          extraLinkedDirectories: [],
        },
      },
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      pdfToolMcpServer: null,
      threadTitleGenerationService: null,
    });
    const startReviewSpy = vi.spyOn(codexClient, "startReview");
    try {
      // Case A: explicit codex-sub-agent with reasoningEffort only must inherit overlay.model (gpt-6.1-terra),
      // not substitute Codex's default model (gpt-6.2-astra).
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "thread-native", turnId: "turn-1", turn: { id: "turn-1" } },
        },
      });
      const nativeRes = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "thread-native",
        turnId: "turn-1",
        tool: "start_review",
        args: {
          runMode: "codex-sub-agent",
          reasoningEffort: "high",
          target: { type: "uncommittedChanges" },
        },
      });
      expect(nativeRes.isError).not.toBe(true);
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: { threadId: "thread-native", turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
        },
      });
      await vi.waitFor(() => {
        expect(startReviewSpy).toHaveBeenCalledTimes(1);
      });
      expect(codexClient.lastStartReviewParams).toMatchObject({
        threadId: "thread-native",
        model: "gpt-6.1-terra",
        reasoningEffort: "high",
      });

      // Case B: omitted runMode with explicit model/effort override routes to pwragent-sub-agent
      // so the live parent Codex thread is never touched by client.startReview.
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "thread-omitted", turnId: "turn-2", turn: { id: "turn-2" } },
        },
      });
      const isolatedRes = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "thread-omitted",
        turnId: "turn-2",
        tool: "start_review",
        args: {
          reasoningEffort: "high",
          target: { type: "uncommittedChanges" },
        },
      });
      expect(isolatedRes.isError).not.toBe(true);
      expect(isolatedRes).toMatchObject({
        structuredContent: {
          status: "scheduled",
          runMode: "pwragent-sub-agent",
          reasoningEffort: "high",
        },
      });
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: { threadId: "thread-omitted", turnId: "turn-2", turn: { id: "turn-2", status: "completed", output: [] } },
        },
      });
      await vi.waitFor(() => {
        expect(codexClient.lastStartThreadParams).toBeDefined();
      });
      expect(startReviewSpy).toHaveBeenCalledTimes(1);
      expect(codexClient.lastStartThreadParams).toMatchObject({
        model: "gpt-6.1-terra",
        reasoningEffort: "high",
      });
    } finally {
      await cancelTestTurn(registry, "codex", "thread-native", "turn-review-1");
      await cancelTestTurn(registry, "codex", "codex-isolated-child", "turn-1");
      await registry.close();
    }
  });

  it("rejects codex-sub-agent synchronously on ACP threads without consuming the review budget", async () => {
    const { registry } = createKimiAcpRegistry({
      sessionId: "kimi-acp-1",
      startPrompt: vi.fn((params: { sessionId: string }) => ({
        sessionId: params.sessionId,
        turnId: "kimi-turn-1",
      })),
    });
    try {
      await registry.publishLocalEvent({
        backend: "acp:kimi",
        notification: {
          method: "turn/started",
          params: { threadId: "kimi-acp-1", turnId: "turn-acp-1", turn: { id: "turn-acp-1" } },
        },
      });

      const rejectedDefaultBackend = await callRegistryMcpTool({
        registry,
        backend: "acp:kimi",
        threadId: "kimi-acp-1",
        turnId: "turn-acp-1",
        tool: "start_review",
        args: {
          runMode: "codex-sub-agent",
          target: { type: "uncommittedChanges" },
        },
      });
      expect(rejectedDefaultBackend).toMatchObject({
        isError: true,
        structuredContent: { code: "invalid_arguments" },
      });

      const rejectedSameBackend = await callRegistryMcpTool({
        registry,
        backend: "acp:kimi",
        threadId: "kimi-acp-1",
        turnId: "turn-acp-1",
        tool: "start_review",
        args: {
          runMode: "codex-sub-agent",
          reviewBackend: "acp:kimi",
          target: { type: "uncommittedChanges" },
        },
      });
      expect(rejectedSameBackend).toMatchObject({
        isError: true,
        structuredContent: { code: "invalid_arguments" },
      });

      // Budget was not burned: a valid pwragent-sub-agent call succeeds in the same turn.
      const accepted = await callRegistryMcpTool({
        registry,
        backend: "acp:kimi",
        threadId: "kimi-acp-1",
        turnId: "turn-acp-1",
        tool: "start_review",
        args: {
          runMode: "pwragent-sub-agent",
          target: { type: "uncommittedChanges" },
        },
      });
      expect(accepted.isError).not.toBe(true);
      expect(accepted).toMatchObject({
        structuredContent: {
          backend: "acp:kimi",
          status: "scheduled",
          runMode: "pwragent-sub-agent",
        },
      });
    } finally {
      await registry.close();
    }
  });

  it("validates Codex serviceTier case-insensitively and rejects fast/priority on non-fast models or unknown tiers", async () => {
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start", "turn/interrupt", "review/start"] },
      models: [
        {
          id: "gpt-6.1-slow",
          label: "GPT-6.1-Slow",
          current: true,
          supportsReasoning: true,
          supportsFast: false,
          reasoningEfforts: ["medium", "high"],
        },
        {
          id: "gpt-6.1-noreason",
          label: "GPT-6.1-NoReason",
          supportsReasoning: false,
          supportsFast: true,
          reasoningEfforts: [],
        },
      ],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock({
        overlays: {
          "codex:thread-noreason": {
            backend: "codex",
            threadId: "thread-noreason",
            model: "gpt-6.1-noreason",
            extraLinkedDirectories: [],
          },
        },
      }),
      pdfToolMcpServer: null,
      threadTitleGenerationService: null,
    });
    try {
      // Omitting model validates reasoningEffort against overlay.model (supportsReasoning=false),
      // not Codex's default model (gpt-6.1-slow, supportsReasoning=true).
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "thread-noreason", turnId: "turn-nr", turn: { id: "turn-nr" } },
        },
      });
      const rejectedNoReason = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "thread-noreason",
        turnId: "turn-nr",
        tool: "start_review",
        args: {
          reasoningEffort: "high",
          target: { type: "uncommittedChanges" },
        },
      });
      expect(rejectedNoReason).toMatchObject({
        isError: true,
        structuredContent: { code: "invalid_arguments" },
      });
      // Compatible serviceTier + fastMode pair on a fast-capable model succeeds cleanly.
      const validFastPair = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "thread-noreason",
        turnId: "turn-nr",
        tool: "start_review",
        args: {
          serviceTier: "FAST",
          fastMode: true,
          target: { type: "uncommittedChanges" },
        },
      });
      expect(validFastPair.isError).not.toBe(true);
      expect(validFastPair).toMatchObject({
        structuredContent: {
          status: "scheduled",
          serviceTier: "fast",
          fastMode: true,
        },
      });
      await cancelTestTurn(registry, "codex", "thread-noreason", "turn-nr");

      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "thread-tier", turnId: "turn-1", turn: { id: "turn-1" } },
        },
      });

      for (const badTier of ["fast", "FAST", "priority", "PRIORITY", "ULTRAFAST", "turbo"]) {
        const res = await callRegistryMcpTool({
          registry,
          backend: "codex",
          threadId: "thread-tier",
          turnId: "turn-1",
          tool: "start_review",
          args: {
            runMode: "pwragent-sub-agent",
            model: "gpt-6.1-slow",
            serviceTier: badTier,
            target: { type: "uncommittedChanges" },
          },
        });
        expect(res, `serviceTier=${badTier}`).toMatchObject({
          isError: true,
          structuredContent: { code: "invalid_arguments" },
        });
      }

      const validFlex = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "thread-tier",
        turnId: "turn-1",
        tool: "start_review",
        args: {
          runMode: "pwragent-sub-agent",
          model: "gpt-6.1-slow",
          serviceTier: "FLEX",
          target: { type: "uncommittedChanges" },
        },
      });
      expect(validFlex.isError).not.toBe(true);
      expect(validFlex).toMatchObject({
        structuredContent: {
          status: "scheduled",
          serviceTier: "flex",
        },
      });
    } finally {
      await cancelTestTurn(registry, "codex", "thread-tier", "turn-1");
      await registry.close();
    }
  });

  it("validates model arguments before provider automation policy redirects to a To-Do card and canonicalizes valid display names", async () => {
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start", "turn/interrupt", "review/start"] },
      models: [
        {
          id: "gpt-6.2-astra",
          label: "GPT-6.2-Astra",
          current: true,
          supportsReasoning: true,
          supportsFast: true,
          reasoningEfforts: ["medium", "high"],
        },
      ],
    });
    const addedTodos: Array<{ detail?: string; title?: string }> = [];
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
      pdfToolMcpServer: null,
      threadTitleGenerationService: null,
    });
    registry.setPwrAgentThreadTodoHandler({
      add: vi.fn(async (_target, input) => {
        addedTodos.push(input as { detail?: string; title?: string });
        return {
          todo: {
            id: `todo-${addedTodos.length}`,
            title: (input as { title?: string }).title ?? "Run review",
          },
        };
      }) as never,
      list: vi.fn(async () => ({ todos: [] })) as never,
      update: vi.fn() as never,
      resolve: vi.fn() as never,
    });
    setProviderAutomationPoliciesResolver(() => ({
      codex: { provider: "codex", mode: "require_human_dispatch" },
    }));
    try {
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "thread-policy", turnId: "turn-1", turn: { id: "turn-1" } },
        },
      });

      // Invalid model must fail with invalid_arguments and NOT create a To-Do card.
      const invalidRes = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "thread-policy",
        turnId: "turn-1",
        tool: "start_review",
        args: {
          runMode: "pwragent-sub-agent",
          model: "nonexistent-model-999",
          target: { type: "uncommittedChanges" },
        },
      });
      expect(invalidRes).toMatchObject({
        isError: true,
        structuredContent: { code: "invalid_arguments" },
      });
      expect(addedTodos).toHaveLength(0);

      // Valid display-name model redirects to a To-Do card containing the canonical model id and effort.
      const redirectedRes = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "thread-policy",
        turnId: "turn-1",
        tool: "start_review",
        args: {
          runMode: "pwragent-sub-agent",
          model: "Astra 6.2",
          reasoningEffort: "HIGH",
          afterReview: "auto-fix",
          target: { type: "uncommittedChanges" },
        },
      });
      expect(redirectedRes.isError).not.toBe(true);
      expect(redirectedRes).toMatchObject({
        structuredContent: {
          redirectedToTodo: true,
          disposition: "redirected_to_todo",
        },
      });
      expect(addedTodos).toHaveLength(1);
      expect(addedTodos[0]?.detail).toContain("model=gpt-6.2-astra");
      expect(addedTodos[0]?.detail).toContain("effort=high");
    } finally {
      await cancelTestTurn(registry, "codex", "thread-policy", "turn-1");
      setProviderAutomationPoliciesResolver(undefined);
      await registry.close();
    }
  });
});
