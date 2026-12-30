import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_FORGE_AGENT_TOOL_POLICY,
  FORGE_AGENT_TOOL_ACCESS_LEVELS,
  type ForgeAgentToolPolicy,
} from "@pwragent/shared/contracts/forge-agent-tools";
import { THREAD_TODO_DETAIL_MAX_LENGTH } from "@pwragent/shared/contracts/thread-todos";
import { type AgentEvent } from "@pwragent/shared/contracts/agent";
import { type AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { type NavigationSnapshot, type PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ForgeReadHandler } from "../agent-tools/pwragent-forge-agent-tools";
import type { ForgePrToolHandler } from "../agent-tools/pwragent-forge-pr-agent-tools";
import {
  FORGE_APPROVAL_WITHDRAWN_TODO_KEY,
  FORGE_TOOL_REQUEST_ID_PREFIX,
} from "../app-server/backend-registry-runtime-helpers";
import type { PendingServerRequest } from "../app-server/backend-registry-types";
import { buildPendingTurnId } from "@pwragent/shared/turn-placeholder";
import {
  AbortedForgeApprovalTracker,
  ForgeToolBridge,
  isTurnEndedWithoutOperator,
  mergeUniqueForgeApprovals,
  type ForgeToolBridgeHandlers,
  type ForgeToolBridgeHost,
} from "../app-server/forge-tool-bridge";
import { registryContextStandIn } from "./helpers/registry-context-stand-in";
import { ForgeReadError, type ForgeRepository } from "../pr-status/forge-tool-contract";

const repository: ForgeRepository = { provider: "github", host: "github.com", owner: "fixture", repo: "project" };
const callContext = { backend: "codex", threadId: "thread-1", turnId: "turn-1", transport: "mcp" } as const;

function createBridge(options: {
  handlers?: ForgeToolBridgeHandlers;
  host?: Partial<ForgeToolBridgeHost>;
  emit?: (event: AgentEvent) => Promise<void>;
} = {}) {
  const events: AgentEvent[] = [];
  const published: AgentEvent[] = [];
  const pendingServerRequests = new Map<string, PendingServerRequest>();
  const addThreadPullRequestReference = vi.fn(async (params: { pr: PrSummary }) => ({ prs: [params.pr] }));
  const context = registryContextStandIn({
    overlayStore: {
      getThreadOverlayState: async () => undefined,
      getThreadOverlayStates: async () => [],
      getThreadMetadata: async () => undefined,
      addThreadPullRequestReference,
    },
    providers: {
      codex: { reportedModelProviderForThread: () => "openai" },
      claude: { livePermissionMode: () => undefined },
      acp: { getSession: () => undefined, getInstalledAgent: () => undefined },
    },
    lifecycle: { closed: false },
    emit: options.emit ?? (async (event: AgentEvent) => { events.push(event); }),
  });
  const host: ForgeToolBridgeHost = {
    pendingServerRequests,
    threadTodoHandler: undefined,
    resolveCodexModelProvidersFn: () => [],
    findHeadlessAutomationTurnForRequest: () => undefined,
    getActiveTurnForThread: () => undefined,
    isTaskMonitorThread: () => false,
    taskMonitorForThread: () => undefined,
    isMcpGatewayFullAccess: async () => false,
    resolveCodexToolCallExecutionMode: async () => "default",
    resolveClaudeToolCallExecutionMode: async () => "default",
    readThreadInspectionSummaryForMutation: async () => undefined,
    publishLocalEvent: async (event) => { published.push(event); },
    ...options.host,
  };
  const bridge = new ForgeToolBridge(context, options.handlers ?? {}, () => host);
  return { bridge, context, host, events, published, pendingServerRequests, addThreadPullRequestReference };
}

function answerOnlyCard(pendingServerRequests: Map<string, PendingServerRequest>, persist?: "session"): void {
  expect(pendingServerRequests.size).toBe(1);
  const [pending] = pendingServerRequests.values();
  pending!.resolve({ action: "accept", content: {}, _meta: persist ? { persist } : null } as never);
}

describe("ForgeToolBridge", () => {
  it("reads its host only when a call needs it, so it can be built before the registry connects", async () => {
    const policy = structuredClone(DEFAULT_FORGE_AGENT_TOOL_POLICY);
    policy.access.comments = "allow";
    const github = vi.fn<ForgePrToolHandler>(async () => ({ ok: true }));
    const fixture = createBridge();
    let connected: ForgeToolBridgeHost | undefined;
    const host = vi.fn(() => {
      if (!connected) throw new Error("fixture host read before the registry connected");
      return connected;
    });
    const bridge = new ForgeToolBridge(
      fixture.context,
      { forgePrToolHandler: github, forgeToolPolicyResolver: () => policy },
      host,
    );
    expect(host).not.toHaveBeenCalled();

    connected = fixture.host;
    await expect(bridge.gatedForgePrToolHandler("add_issue_comment", { number: 9, body: "x" }, callContext))
      .resolves.toEqual({ ok: true });
    expect(host).toHaveBeenCalled();
    expect(github).toHaveBeenCalledOnce();
  });

  describe("policy gate", () => {
    it("keeps spoken merge confirmation subject to the owner's approve and merge policy", async () => {
      const policy = structuredClone(DEFAULT_FORGE_AGENT_TOOL_POLICY);
      const { bridge } = createBridge({ handlers: { forgeToolPolicyResolver: () => policy } });
      const check = await bridge.prepareOperatorPullRequestPolicy(callContext.threadId, repository, "codex", "approve_merge");
      for (const level of ["ask", "auto", "allow"] as const) {
        policy.access.approve_merge = level;
        expect(check).not.toThrow();
      }
      policy.rules = [{ repository: "github.com/fixture/project", agent: { backend: "codex" }, access: { approve_merge: "off" } }];
      expect(check).toThrow("does not permit merging");
      policy.rules = [];
      policy.enabled = false;
      expect(check).toThrow("does not permit merging");
    });

    it("keeps PR Late bound to the implementing backend for both standing and one-off authority", async () => {
      const policy = structuredClone(DEFAULT_FORGE_AGENT_TOOL_POLICY);
      policy.access.pull_requests = "allow";
      const { bridge } = createBridge({ handlers: { forgeToolPolicyResolver: () => policy } });
      const manual = await bridge.prepareOperatorPullRequestPolicy(callContext.threadId, repository, "claude");
      const standing = await bridge.prepareFactoryStandingForgePolicy(callContext.threadId, repository, "pull_requests", "claude");
      policy.rules = [{ repository: "github.com/fixture/project", agent: { backend: "claude" }, access: { pull_requests: "ask" } }];
      expect(manual).not.toThrow();
      expect(standing).toThrow("requires an operator");
      policy.rules[0]!.access.pull_requests = "off";
      expect(manual).toThrow("does not permit opening");
      expect(standing).toThrow("requires an operator");
    });

    it("uses the live pull request settings and applicable project rule after operator confirmation", async () => {
      const policy = structuredClone(DEFAULT_FORGE_AGENT_TOOL_POLICY);
      const { bridge, pendingServerRequests } = createBridge({ handlers: { forgeToolPolicyResolver: () => policy } });
      const check = await bridge.prepareOperatorPullRequestPolicy(callContext.threadId, repository);
      for (const level of ["ask", "auto", "allow"] as const) {
        policy.access.pull_requests = level;
        expect(check).not.toThrow();
      }
      policy.rules = [{ repository: "github.com/fixture/project", agent: { backend: "codex" }, access: { pull_requests: "off" } }];
      expect(check).toThrow("does not permit opening");
      policy.rules = [{ repository: "github.com/fixture/project", agent: { backend: "claude" }, access: { pull_requests: "off" } }];
      expect(check).not.toThrow();
      policy.access.pull_requests = "off";
      expect(check).toThrow("does not permit opening");
      policy.access.pull_requests = "allow";
      policy.enabled = false;
      expect(check).toThrow("does not permit opening");
      expect(pendingServerRequests.size).toBe(0);
    });

    it("forwards a read exactly when the family is on and Read is not Off", async () => {
      await fc.assert(fc.asyncProperty(
        fc.boolean(),
        fc.constantFrom(...FORGE_AGENT_TOOL_ACCESS_LEVELS),
        async (enabled, read) => {
          const policy: ForgeAgentToolPolicy = {
            ...structuredClone(DEFAULT_FORGE_AGENT_TOOL_POLICY),
            enabled,
          };
          policy.access.read = read;
          const forgeRead = vi.fn<ForgeReadHandler>(async () => ({ ok: true }));
          const { bridge } = createBridge({
            handlers: { forgeReadHandler: forgeRead, forgeToolPolicyResolver: () => policy },
          });
          const call = bridge.gatedForgeReadHandler("get_forge_status", {}, callContext);
          if (enabled && read !== "off") {
            await expect(call).resolves.toEqual({ ok: true });
            expect(forgeRead).toHaveBeenCalledOnce();
          } else {
            await expect(call).rejects.toMatchObject({ code: "tools_disabled" });
            expect(forgeRead).not.toHaveBeenCalled();
          }
        },
      ));
    });

    it("treats an unreadable policy as off", async () => {
      const forgeRead = vi.fn<ForgeReadHandler>(async () => ({ ok: true }));
      const { bridge } = createBridge({
        handlers: {
          forgeReadHandler: forgeRead,
          forgeToolPolicyResolver: () => { throw new Error("fixture policy unreadable"); },
        },
      });
      expect(bridge.resolveForgeToolPolicy().enabled).toBe(false);
      await expect(bridge.gatedForgeReadHandler("get_forge_status", {}, callContext))
        .rejects.toMatchObject({ code: "tools_disabled" });
      expect(forgeRead).not.toHaveBeenCalled();
    });

    it("reports a missing read handler as unavailable", async () => {
      const { bridge } = createBridge();
      await expect(bridge.gatedForgeReadHandler("get_forge_status", {}, callContext))
        .rejects.toMatchObject({ code: "unavailable" });
    });
  });

  describe("write approval", () => {
    function commentsBridge() {
      const policy = structuredClone(DEFAULT_FORGE_AGENT_TOOL_POLICY);
      policy.access.comments = "ask";
      const github = vi.fn<ForgePrToolHandler>(async () => ({ ok: true }));
      let target = repository;
      const fixture = createBridge({
        handlers: {
          forgePrToolHandler: github,
          forgePrToolPreflight: async (_operation, args) => ({ repository: target, args }),
          forgeToolPolicyResolver: () => policy,
        },
      });
      return { ...fixture, github, setRepository: (next: ForgeRepository) => { target = next; } };
    }

    it("asks on a card, then reuses a conversation grant for the same tool and repository", async () => {
      const { bridge, events, pendingServerRequests, github, setRepository } = commentsBridge();
      const args = { number: 9, body: "Looks good." };

      const first = bridge.gatedForgePrToolHandler("add_issue_comment", args, callContext);
      await vi.waitFor(() => expect(pendingServerRequests.size).toBe(1));
      const card = events.find((event) => event.notification.method === "mcpServer/elicitation/request");
      const params = card?.notification.params as { requestId: string; serverName: string; _meta: Record<string, unknown> };
      expect(params.requestId.startsWith(FORGE_TOOL_REQUEST_ID_PREFIX)).toBe(true);
      expect(params.serverName).toBe("GitHub");
      expect(params._meta.connector_name).toBe("fixture/project");
      answerOnlyCard(pendingServerRequests, "session");
      await expect(first).resolves.toEqual({ ok: true });
      expect(pendingServerRequests.size).toBe(0);
      expect(github).toHaveBeenLastCalledWith("add_issue_comment", { ...args, repository }, callContext);

      const cardsBefore = events.length;
      await expect(bridge.gatedForgePrToolHandler("add_issue_comment", args, callContext)).resolves.toEqual({ ok: true });
      expect(events.length).toBe(cardsBefore);

      // A grant covers one repository, never every repository the thread links.
      setRepository({ ...repository, repo: "other" });
      const other = bridge.gatedForgePrToolHandler("add_issue_comment", args, callContext);
      await vi.waitFor(() => expect(pendingServerRequests.size).toBe(1));
      answerOnlyCard(pendingServerRequests);
      await expect(other).resolves.toEqual({ ok: true });
      expect(github).toHaveBeenCalledTimes(3);
    });

    it("refuses a declined call without running it", async () => {
      const { bridge, pendingServerRequests, github } = commentsBridge();
      const call = bridge.gatedForgePrToolHandler("add_issue_comment", { number: 9, body: "No." }, callContext);
      await vi.waitFor(() => expect(pendingServerRequests.size).toBe(1));
      const [pending] = pendingServerRequests.values();
      pending!.resolve({ action: "decline", content: null, _meta: null } as never);
      await expect(call).rejects.toMatchObject({ code: "declined" });
      expect(github).not.toHaveBeenCalled();
    });

    it("reports a background stack approval before it receives an answer", async () => {
      const { bridge, pendingServerRequests, github } = commentsBridge();
      const controller = new AbortController();
      const onApprovalDelivered = vi.fn();
      const call = bridge.gatedForgePrToolHandler("publish_stack_layer", { number: 9 }, {
        ...callContext, turnId: undefined, signal: controller.signal,
      }, onApprovalDelivered);
      const outcome = call.catch((error: unknown) => error);

      await vi.waitFor(() => expect(onApprovalDelivered).toHaveBeenCalledTimes(1));
      expect(pendingServerRequests.size).toBe(1);
      const timeout = new DOMException("Approval timed out", "TimeoutError");
      controller.abort(timeout);
      await expect(outcome).resolves.toBe(timeout);
      expect(github).not.toHaveBeenCalled();
      expect(pendingServerRequests.size).toBe(0);
    });

    it("keeps an undelivered background approval eligible for retry", async () => {
      const failure = new Error("Approval delivery failed");
      const emit = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined);
      const publish = vi.fn<ForgePrToolHandler>(async () => ({ ok: true }));
      const { bridge, pendingServerRequests } = createBridge({ emit, handlers: { forgePrToolHandler: publish } });
      const onApprovalDelivered = vi.fn();
      const args = { number: 9, repository };
      const context = { ...callContext, turnId: undefined };

      await expect(bridge.gatedForgePrToolHandler("publish_stack_layer", args, context, onApprovalDelivered)).rejects.toBe(failure);
      expect(onApprovalDelivered).not.toHaveBeenCalled();
      expect(pendingServerRequests.size).toBe(0);
      expect(publish).not.toHaveBeenCalled();

      const retry = bridge.gatedForgePrToolHandler("publish_stack_layer", args, context, onApprovalDelivered);
      await vi.waitFor(() => expect(onApprovalDelivered).toHaveBeenCalledTimes(1));
      answerOnlyCard(pendingServerRequests);
      await expect(retry).resolves.toEqual({ ok: true });
      expect(onApprovalDelivered).toHaveBeenCalledTimes(1);
    });

    it("counts an operator response while approval dispatch is still in flight", async () => {
      const dispatch = Promise.withResolvers<void>();
      const emit = vi.fn(() => dispatch.promise);
      const publish = vi.fn<ForgePrToolHandler>(async () => ({ ok: true }));
      const { bridge, pendingServerRequests } = createBridge({ emit, handlers: { forgePrToolHandler: publish } });
      const onApprovalDelivered = vi.fn();
      const call = bridge.gatedForgePrToolHandler("publish_stack_layer", { number: 9, repository }, {
        ...callContext, turnId: undefined,
      }, onApprovalDelivered);

      await vi.waitFor(() => expect(emit).toHaveBeenCalledOnce());
      expect(onApprovalDelivered).not.toHaveBeenCalled();
      answerOnlyCard(pendingServerRequests);
      await expect(call).resolves.toEqual({ ok: true });
      expect(onApprovalDelivered).toHaveBeenCalledOnce();

      dispatch.resolve();
      await dispatch.promise;
      expect(onApprovalDelivered).toHaveBeenCalledOnce();
    });

    it("refuses plan-mode stack publishing before an ancestry preflight can fail", async () => {
      const preflight = vi.fn(async () => { throw new ForgeReadError("stale_plan", "Remote head contains work outside the local replay"); });
      const { bridge, context, events } = createBridge({ handlers: { forgePrToolPreflight: preflight } });
      context.turnState.setCollaboration("codex:thread-1:turn-1", "plan");

      await expect(bridge.gatedForgePrToolHandler("publish_stack_layer", { number: 9, expectedHeadSha: "a".repeat(40) }, callContext))
        .rejects.toMatchObject({ code: "plan_mode" });
      expect(preflight).not.toHaveBeenCalled();
      expect(events).toHaveLength(0);
    });

    it("refuses every write in a Codex plan turn before asking", async () => {
      const policy = structuredClone(DEFAULT_FORGE_AGENT_TOOL_POLICY);
      policy.access.comments = "allow";
      const github = vi.fn<ForgePrToolHandler>(async () => ({ ok: true }));
      const { bridge, context, events } = createBridge({
        handlers: { forgePrToolHandler: github, forgeToolPolicyResolver: () => policy },
      });
      context.turnState.setCollaboration("codex:thread-1:turn-1", "plan");
      await expect(bridge.gatedForgePrToolHandler("add_issue_comment", { number: 9, body: "x" }, callContext))
        .rejects.toMatchObject({ code: "plan_mode" });
      expect(github).not.toHaveBeenCalled();
      expect(events).toHaveLength(0);
    });

    it("runs an Auto write without a card only in Full Access, or in an Auto turn short of approve and merge", async () => {
      const calls = {
        pull_requests: ["update_pull_request", { number: 9, title: "fix: tests" }],
        comments: ["add_issue_comment", { number: 9, body: "Looks good." }],
        issues: ["create_issue", { title: "Flaky test" }],
        ci: ["rerun_failed_ci_jobs", { runId: 42 }],
        approve_merge: ["submit_pull_request_review", { number: 9, event: "APPROVE" }],
      } as const;
      await fc.assert(fc.asyncProperty(
        fc.constantFrom(...Object.keys(calls) as Array<keyof typeof calls>),
        fc.constantFrom<"default" | "auto" | "full-access" | undefined>("default", "auto", "full-access", undefined),
        fc.boolean(),
        async (group, executionMode, automation) => {
          const policy = structuredClone(DEFAULT_FORGE_AGENT_TOOL_POLICY);
          policy.access[group] = "auto";
          const github = vi.fn<ForgePrToolHandler>(async () => ({ ok: true }));
          const { bridge, pendingServerRequests } = createBridge({
            handlers: {
              forgePrToolHandler: github,
              forgePrToolPreflight: async (_operation, args) => ({ repository, args }),
              forgeToolPolicyResolver: () => policy,
            },
            host: {
              resolveCodexToolCallExecutionMode: async () => executionMode,
              findHeadlessAutomationTurnForRequest: () => automation ? { executionMode: executionMode ?? "default" } : undefined,
            },
          });
          const [operation, args] = calls[group];
          let settled = false;
          const outcome = bridge.gatedForgePrToolHandler(operation, { ...args }, callContext).then(
            () => "ran",
            (error: { code?: string }) => error.code,
          ).finally(() => { settled = true; });
          await vi.waitFor(() => expect(settled || pendingServerRequests.size === 1).toBe(true));
          const carded = !settled;
          if (carded) {
            const [pending] = pendingServerRequests.values();
            pending!.resolve({ action: "decline", content: null, _meta: null } as never);
          }
          const runsWithoutCard = executionMode === "full-access"
            || (executionMode === "auto" && group !== "approve_merge" && !automation);
          if (runsWithoutCard) {
            expect(await outcome).toBe("ran");
            expect(github).toHaveBeenCalledOnce();
          } else {
            // An automation cannot answer a card, so it is refused instead of asked.
            expect(carded).toBe(!automation);
            expect(await outcome).toBe(automation ? "approval_required" : "declined");
            expect(github).not.toHaveBeenCalled();
          }
        },
      ), { numRuns: 32 });
    });

    it("routes Auto merge_pull_request straight through only in Full Access, and to a durable Merge card otherwise", async () => {
      for (const executionMode of ["default", "auto", "full-access", undefined] as const) {
        for (const automation of [false, true]) {
          const policy = structuredClone(DEFAULT_FORGE_AGENT_TOOL_POLICY);
          policy.access.approve_merge = "auto";
          const github = vi.fn<ForgePrToolHandler>(async () => ({ merged: true, number: 9 }));
          const addTodo = vi.fn(async () => ({ todo: { id: "todo-merge-9" } as never, created: true }));
          const { bridge, pendingServerRequests } = createBridge({
            handlers: {
              forgePrToolHandler: github,
              forgePrToolPreflight: async (_operation, args) => ({ repository, args }),
              forgeToolPolicyResolver: () => policy,
            },
            host: {
              threadTodoHandler: { add: addTodo } as never,
              resolveCodexToolCallExecutionMode: async () => executionMode,
              findHeadlessAutomationTurnForRequest: () => automation ? { executionMode: executionMode ?? "default" } : undefined,
            },
          });
          if (executionMode === "full-access") {
            const res = await bridge.gatedForgePrToolHandler("merge_pull_request", { number: 9, expectedHeadSha: "a".repeat(40) }, callContext);
            expect(res).toMatchObject({ merged: true, number: 9 });
            expect(github).toHaveBeenCalledOnce();
            expect(addTodo).not.toHaveBeenCalled();
          } else if (automation) {
            await expect(bridge.gatedForgePrToolHandler("merge_pull_request", { number: 9, expectedHeadSha: "a".repeat(40) }, callContext))
              .rejects.toMatchObject({ code: "approval_required" });
            expect(github).not.toHaveBeenCalled();
            expect(addTodo).not.toHaveBeenCalled();
          } else {
            const res = await bridge.gatedForgePrToolHandler("merge_pull_request", { number: 9, expectedHeadSha: "a".repeat(40) }, callContext);
            expect(res).toMatchObject({ status: "approval_requested", merged: false, queued: false, todoId: "todo-merge-9" });
            expect(github).not.toHaveBeenCalled();
            expect(addTodo).toHaveBeenCalledOnce();
          }
          expect(pendingServerRequests.size).toBe(0);
        }
      }
    });
  });

  describe("Job Monitor threads", () => {
    const monitor = { parentBackend: "claude", parentThreadId: "parent-1", parentTurnId: "parent-turn" };

    it("reads the parent thread's forge state while monitoring is active", async () => {
      const forgeRead = vi.fn<ForgeReadHandler>(async () => ({ ok: true }));
      const { bridge } = createBridge({
        handlers: { forgeReadHandler: forgeRead },
        host: { isTaskMonitorThread: () => true, taskMonitorForThread: () => monitor as never },
      });
      await bridge.gatedForgeReadHandler("get_forge_status", {}, callContext);
      expect(forgeRead).toHaveBeenCalledWith("get_forge_status", {}, {
        ...callContext, backend: "claude", threadId: "parent-1", turnId: "parent-turn",
      });
    });

    it("refuses writes and reads after monitoring ends", async () => {
      const github = vi.fn<ForgePrToolHandler>(async () => ({ ok: true }));
      const forgeRead = vi.fn<ForgeReadHandler>(async () => ({ ok: true }));
      const active = createBridge({
        handlers: { forgePrToolHandler: github, forgeReadHandler: forgeRead },
        host: { isTaskMonitorThread: () => true, taskMonitorForThread: () => monitor as never },
      });
      await expect(active.bridge.gatedForgePrToolHandler("add_issue_comment", { number: 9, body: "x" }, callContext))
        .rejects.toMatchObject({ code: "forbidden" });
      const ended = createBridge({
        handlers: { forgeReadHandler: forgeRead },
        host: { isTaskMonitorThread: () => true, taskMonitorForThread: () => ({ ...monitor, finalizationStarted: true }) as never },
      });
      await expect(ended.bridge.gatedForgeReadHandler("get_forge_status", {}, callContext))
        .rejects.toMatchObject({ code: "forbidden" });
      expect(github).not.toHaveBeenCalled();
      expect(forgeRead).not.toHaveBeenCalled();
    });

    it("offers a monitor only the read-only forge tools", () => {
      const { bridge } = createBridge();
      const tools = bridge.buildTaskMonitorForgeToolDefinitions(DEFAULT_FORGE_AGENT_TOOL_POLICY);
      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
        expect(tool.annotations?.destructiveHint).not.toBe(true);
      }
    });
  });

  describe("peer reads", () => {
    it("reads a local thread with the local handler", async () => {
      const local = vi.fn<ForgeReadHandler>(async () => ({ ok: true }));
      const routed = vi.fn<ForgeReadHandler>(async () => ({ routed: true }));
      const { bridge } = createBridge({ handlers: { localForgeReadHandler: local, forgeReadHandler: routed } });
      await expect(bridge.readForgeForPeer({ operation: "get_forge_status", args: {}, backend: "codex", threadId: "thread-1" }))
        .resolves.toEqual({ ok: true });
      expect(local).toHaveBeenCalledWith(
        "get_forge_status",
        { backend: "codex", threadId: "thread-1" },
        { backend: "codex", threadId: "thread-1", transport: "mcp", signal: undefined },
      );
      expect(routed).not.toHaveBeenCalled();
    });

    it("refuses a peer read that names another instance", async () => {
      const local = vi.fn<ForgeReadHandler>(async () => ({ ok: true }));
      const { bridge } = createBridge({ handlers: { localForgeReadHandler: local } });
      await expect(bridge.readForgeForPeer({
        operation: "get_forge_status", args: { instanceId: "peer" }, backend: "codex", threadId: "thread-1",
      })).rejects.toMatchObject({ code: "invalid_arguments" });
      expect(local).not.toHaveBeenCalled();
    });
  });

  describe("withdrawn approvals", () => {
    const withdrawn: AppServerPendingRequestNotification = {
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        requestId: `${FORGE_TOOL_REQUEST_ID_PREFIX}fixture`,
        serverName: "GitHub",
        mode: "form",
        message: "Comment on pull request #9",
        requestedSchema: { type: "object", properties: {} },
        _meta: { connector_name: "fixture/project" },
      },
    } as AppServerPendingRequestNotification;

    it("leaves the thread a reminder of what was asked", async () => {
      const add = vi.fn(async () => ({ todo: {} as never, created: true }));
      const { bridge } = createBridge({ host: { threadTodoHandler: { add } as never } });
      await bridge.raiseWithdrawnForgeApprovalTodo("codex", "thread-1", [withdrawn]);
      expect(add).toHaveBeenCalledWith({ backend: "codex", threadId: "thread-1" }, {
        key: FORGE_APPROVAL_WITHDRAWN_TODO_KEY,
        title: "Reply to retry the withdrawn GitHub request",
        detail: "The agent asked “Comment on pull request #9” for fixture/project. Its turn ended before you answered, so the request was withdrawn and nothing ran.",
      });
    });

    it("never fails the terminal path when the card cannot be raised", async () => {
      const add = vi.fn(async () => { throw new Error("fixture to-do store closed"); });
      const { bridge } = createBridge({ host: { threadTodoHandler: { add } as never } });
      await expect(bridge.raiseWithdrawnForgeApprovalTodo("codex", "thread-1", [withdrawn])).resolves.toBeUndefined();
      const silent = createBridge();
      await expect(silent.bridge.raiseWithdrawnForgeApprovalTodo("codex", "thread-1", [withdrawn])).resolves.toBeUndefined();
    });

    it("promotes pending-turn aborted approvals, treats turn/completed failed as non-operator, and deduplicates requestIds", async () => {
      const add = vi.fn(async (_context: unknown, _input: Record<string, unknown>) => ({ todo: { id: "todo-1" } as never, created: true }));
      const { bridge } = createBridge({
        handlers: {
          forgeToolPolicyResolver: () => ({ ...DEFAULT_FORGE_AGENT_TOOL_POLICY, access: { ...DEFAULT_FORGE_AGENT_TOOL_POLICY.access, pull_requests: "ask" } }),
        },
        host: { threadTodoHandler: { add } as never },
      });
      const controller = new AbortController();
      const pendingTurnId = buildPendingTurnId("thread-1");
      const pending = bridge.gatedForgePrToolHandler(
        "create_pull_request",
        { title: "fix: stack", head: "fix/stack", repository },
        { backend: "codex", threadId: "thread-1", turnId: pendingTurnId, transport: "mcp", signal: controller.signal },
      );
      await vi.waitFor(() => expect(bridge.turnEventObserver().name).toBe("forge-terminal"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      controller.abort(new DOMException("MCP tool timed out", "TimeoutError"));
      await expect(pending).rejects.toBeDefined();

      // Real turn id arrives on turn/completed with status "failed" (non-operator failure).
      bridge.turnEventObserver().onTurnTerminal?.({
        event: {
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: { threadId: "thread-1", turnId: "real-turn-1", turn: { id: "real-turn-1", status: "failed", output: [] } },
          },
        } as unknown as AgentEvent,
        withdrawnForgeApprovals: [],
      } as never);
      await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(1));
      expect(add.mock.calls[0]?.[1]).toMatchObject({
        key: FORGE_APPROVAL_WITHDRAWN_TODO_KEY,
        detail: expect.stringContaining("open a pull request"),
      });
    });

    it("matches the state-machine oracle across pending promotion, duplicates, eviction, and terminal events", () => {
      const makeReq = (threadId: string, turnId: string, requestId: string): AppServerPendingRequestNotification => ({
        method: "mcpServer/elicitation/request",
        params: {
          threadId,
          turnId,
          requestId,
          serverName: "GitHub",
          mode: "form",
          message: `Request ${requestId}`,
          requestedSchema: { type: "object", properties: {} },
        },
      } as AppServerPendingRequestNotification);

      const stepArb = fc.oneof(
        fc.record({
          kind: fc.constant("record" as const),
          threadId: fc.constantFrom("t1", "t2"),
          pending: fc.boolean(),
          turnSlot: fc.constantFrom("turn-a", "turn-b"),
          reqId: fc.constantFrom("r1", "r2", "r3"),
        }),
        fc.record({
          kind: fc.constant("terminal" as const),
          threadId: fc.constantFrom("t1", "t2"),
          turnSlot: fc.constantFrom("turn-a", "turn-b", undefined),
          terminal: fc.constantFrom("completed" as const, "completed_failed" as const, "interrupted" as const, "failed" as const, "cancelled" as const),
          overlapReqId: fc.constantFrom(undefined, "r1", "r2"),
        }),
      );

      fc.assert(fc.property(
        fc.array(stepArb, { minLength: 1, maxLength: 30 }),
        (steps) => {
          const tracker = new AbortedForgeApprovalTracker();
          // Oracle: Map<`${threadId}\0${turnId}`, string[]> of unique requestIds.
          const oracle = new Map<string, string[]>();
          const keyOf = (threadId: string, turnId: string) => `${threadId}\u0000${turnId}`;

          for (const step of steps) {
            if (step.kind === "record") {
              const turnId = step.pending ? buildPendingTurnId(step.threadId) : step.turnSlot;
              tracker.record("codex", step.threadId, turnId, makeReq(step.threadId, turnId, step.reqId));
              const k = keyOf(step.threadId, turnId);
              const list = oracle.get(k) ?? [];
              if (!list.includes(step.reqId)) list.push(step.reqId);
              oracle.set(k, list);
              continue;
            }
            const notification = step.terminal === "failed"
              ? { method: "turn/failed", params: { threadId: step.threadId, turnId: step.turnSlot } }
              : step.terminal === "cancelled"
                ? { method: "turn/cancelled", params: { threadId: step.threadId, turnId: step.turnSlot } }
                : {
                  method: "turn/completed",
                  params: {
                    threadId: step.threadId,
                    turnId: step.turnSlot,
                    turn: { id: step.turnSlot ?? "x", status: step.terminal === "completed_failed" ? "failed" : step.terminal },
                  },
                };
            const endedWithoutOperator = isTurnEndedWithoutOperator(notification);
            const expectedNonOperator = step.terminal === "completed" || step.terminal === "completed_failed" || step.terminal === "failed";
            expect(endedWithoutOperator).toBe(expectedNonOperator);

            const consumed = tracker.consume("codex", step.threadId, step.turnSlot);
            let expectedConsumed: string[] = [];
            if (step.turnSlot) {
              const pendingKey = keyOf(step.threadId, buildPendingTurnId(step.threadId));
              const exactKey = keyOf(step.threadId, step.turnSlot);
              const promoted = oracle.get(pendingKey) ?? [];
              const exact = oracle.get(exactKey) ?? [];
              oracle.delete(pendingKey);
              oracle.delete(exactKey);
              expectedConsumed = [...new Set([...promoted, ...exact])];
            } else {
              const prefix = `${step.threadId}\u0000`;
              for (const [k, list] of [...oracle.entries()]) {
                if (k.startsWith(prefix)) {
                  expectedConsumed = [...new Set([...expectedConsumed, ...list])];
                  oracle.delete(k);
                }
              }
            }
            expect(consumed.map((item) => String(item.params.requestId))).toEqual(expectedConsumed);

            const primary = step.overlapReqId ? [makeReq(step.threadId, step.turnSlot ?? "turn-a", step.overlapReqId)] : [];
            const merged = mergeUniqueForgeApprovals(primary, endedWithoutOperator ? consumed : []);
            const expectedMerged = [...new Set([
              ...(step.overlapReqId ? [step.overlapReqId] : []),
              ...(expectedNonOperator ? expectedConsumed : []),
            ])];
            expect(merged.map((item) => String(item.params.requestId))).toEqual(expectedMerged);
          }
          expect(tracker.trackedTurnCount).toBe(oracle.size);
        },
      ), { numRuns: Number(process.env.MBT_RUNS ?? 40) });

      // Retention stays bounded even if turns never emit terminal notifications.
      const bounded = new AbortedForgeApprovalTracker();
      for (let i = 0; i < 300; i++) {
        bounded.record("codex", `thread-${i}`, `turn-${i}`, makeReq(`thread-${i}`, `turn-${i}`, `req-${i}`));
      }
      expect(bounded.trackedTurnCount).toBe(256);
    });

    it("arms the optional merge watch when an immediate stack async merge returns pending: true", async () => {
      const watchTool = vi.fn(async () => ({
        ok: true,
        data: { pullRequestWatch: { armed: true, watchId: "watch-pending-1" } },
      }));
      const handler = vi.fn<ForgePrToolHandler>(async () => ({
        merged: false,
        pending: true,
        number: 42,
        url: "https://github.com/fixture/project/pull/42",
      }));
      const { bridge } = createBridge({
        handlers: {
          forgePrToolHandler: handler,
          forgeToolPolicyResolver: () => ({
            ...DEFAULT_FORGE_AGENT_TOOL_POLICY,
            access: { ...DEFAULT_FORGE_AGENT_TOOL_POLICY.access, approve_merge: "allow" },
          }),
          threadPullRequestWatchToolHandler: watchTool as never,
        },
      });
      const result = await bridge.gatedForgePrToolHandler(
        "merge_pull_request",
        { number: 42, repository, notifyOnMerge: true },
        callContext,
      );
      expect(watchTool).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        action: "watch",
        url: "https://github.com/fixture/project/pull/42",
        notifyOn: ["merged", "closed"],
      });
      expect(result).toMatchObject({
        merged: false,
        pending: true,
        notifyOnMerge: true,
        watchArmed: true,
        watchId: "watch-pending-1",
      });
    });

    it("does not raise a turn-ended withdrawn-approval to-do when a turnless publish_stack_layer request aborts", async () => {
      const add = vi.fn(async () => ({ todo: { id: "todo-1" } as never, created: true }));
      const { bridge } = createBridge({
        handlers: {
          forgeToolPolicyResolver: () => ({
            ...DEFAULT_FORGE_AGENT_TOOL_POLICY,
            access: { ...DEFAULT_FORGE_AGENT_TOOL_POLICY.access, stack_publish: "ask" },
          }),
        },
        host: { threadTodoHandler: { add } as never },
      });
      const controller = new AbortController();
      const pending = bridge.gatedForgePrToolHandler(
        "publish_stack_layer",
        { branch: "feat/layer-2", repository },
        { backend: "codex", threadId: "thread-1", transport: "mcp", signal: controller.signal },
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      controller.abort(new DOMException("Background stack publish timed out.", "TimeoutError"));
      await expect(pending).rejects.toBeDefined();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(add).not.toHaveBeenCalled();
    });

    it("displays agent-authored commitTitle and commitMessage on durable Merge cards within the detail limit", async () => {
      const add = vi.fn(async (_ctx: unknown, _input: Record<string, unknown>) => ({
        todo: { id: "todo-merge-9" } as never,
        created: true,
      }));
      const policy = structuredClone(DEFAULT_FORGE_AGENT_TOOL_POLICY);
      policy.access.approve_merge = "ask";
      const { bridge } = createBridge({
        handlers: {
          forgePrToolPreflight: async (_operation, args) => ({ repository, args }),
          forgeToolPolicyResolver: () => policy,
        },
        host: { threadTodoHandler: { add } as never },
      });

      await bridge.gatedForgePrToolHandler(
        "merge_pull_request",
        {
          number: 9,
          method: "squash",
          expectedHeadSha: "a".repeat(40),
          commitTitle: "fix(desktop): async merge card",
          commitMessage: "Writes the operator-approved squash commit.",
        },
        callContext,
      );
      const firstDetail = String(add.mock.calls[0]?.[1]?.detail ?? "");
      expect(firstDetail).toContain("Commit title: fix(desktop): async merge card");
      expect(firstDetail).toContain("Commit message: Writes the operator-approved squash commit.");
      expect(firstDetail.length).toBeLessThanOrEqual(THREAD_TODO_DETAIL_MAX_LENGTH);

      // Empty commitMessage explicitly signals clearing the default commit body.
      await bridge.gatedForgePrToolHandler(
        "merge_pull_request",
        { number: 9, expectedHeadSha: "a".repeat(40), commitMessage: "" },
        callContext,
      );
      expect(String(add.mock.calls[1]?.[1]?.detail ?? "")).toContain("Commit message: (empty)");

      // Oversized commitMessage is clipped cleanly to THREAD_TODO_DETAIL_MAX_LENGTH.
      await bridge.gatedForgePrToolHandler(
        "merge_pull_request",
        { number: 9, expectedHeadSha: "a".repeat(40), commitTitle: "Long commit", commitMessage: "x".repeat(2_000) },
        callContext,
      );
      const clippedDetail = String(add.mock.calls[2]?.[1]?.detail ?? "");
      expect(clippedDetail.length).toBeLessThanOrEqual(THREAD_TODO_DETAIL_MAX_LENGTH);
      expect(clippedDetail).toContain("Commit title: Long commit");
      expect(clippedDetail).toMatch(/… \(\d+ chars\)$/);
    });
  });

  describe("PR bindings", () => {
    it("reports an unset mediator instead of answering for it", async () => {
      const { bridge } = createBridge();
      expect(bridge.isPullRequestLocallyMonitored("github:fixture/project#9")).toBe(false);
      expect(() => bridge.ownedProjectForgeAutomation()).toThrow("Forge Automation service is not available yet.");
      await expect(bridge.refreshOwnedThreadPullRequests({} as never)).rejects.toThrow("Pull-request refresh service is not available yet.");
      await expect(bridge.detachThreadPullRequest({} as never)).rejects.toThrow("Pull-request detach service is not available yet.");
      await expect(bridge.manageThreadPrWatchesForPeer({} as never)).resolves.toMatchObject({ ok: false, error: { code: "not_found" } });
    });

    it("delegates to a binding set after construction", async () => {
      const { bridge } = createBridge();
      const refresh = vi.fn(async () => ({ ok: true }) as never);
      const detach = vi.fn(async () => ({ ok: true }) as never);
      bridge.setLocalPullRequestAuthorityResolver((prKey) => prKey === "mine");
      bridge.setThreadPullRequestRefreshHandler(refresh);
      bridge.setThreadPullRequestDetachHandler(detach);
      expect(bridge.isPullRequestLocallyMonitored("mine")).toBe(true);
      expect(bridge.isPullRequestLocallyMonitored("peer")).toBe(false);
      await bridge.refreshOwnedThreadPullRequests({ backend: "codex", threadId: "thread-1" } as never);
      await bridge.detachThreadPullRequest({ backend: "codex", threadId: "thread-1" } as never);
      expect(refresh).toHaveBeenCalledOnce();
      expect(detach).toHaveBeenCalledOnce();
    });
  });

  describe("PR attachment", () => {
    it("refuses an unknown backend or thread before touching the store", async () => {
      const { bridge, addThreadPullRequestReference } = createBridge();
      await expect(bridge.handleAttachThreadPullRequestInspectionRequest({ backend: "nope" as never, threadId: "thread-1" }))
        .resolves.toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
      await expect(bridge.handleAttachThreadPullRequestInspectionRequest({ backend: "codex", threadId: "missing", number: 9 }))
        .resolves.toMatchObject({ ok: false, error: { code: "not_found" } });
      expect(addThreadPullRequestReference).not.toHaveBeenCalled();
    });

    it("stores a named PR and publishes the canonical list", async () => {
      const summary = { linkedDirectories: [], pullRequests: [] };
      const { bridge, published, addThreadPullRequestReference } = createBridge({
        handlers: { threadPullRequestCanonicalizer: async (prs) => prs.map((pr) => ({ ...pr, state: "merged" as const })) },
        host: { readThreadInspectionSummaryForMutation: async () => summary as never },
      });
      const result = await bridge.handleAttachThreadPullRequestInspectionRequest({
        backend: "codex", threadId: "thread-1", url: "https://github.com/fixture/project/pull/9",
      });
      expect(result).toMatchObject({ ok: true });
      expect(addThreadPullRequestReference).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        pr: expect.objectContaining({ provider: "github.com", org: "fixture", repo: "project", number: 9, state: "pending" }),
      });
      expect(published).toEqual([{
        backend: "codex",
        notification: {
          method: "thread/pullRequests/updated",
          params: { threadId: "thread-1", prs: [expect.objectContaining({ number: 9, state: "merged" })] },
        },
      }]);
    });

    it("detaches an attached PR by url or unique attached number", async () => {
      const attachedPr = {
        provider: "github.com",
        org: "fixture",
        repo: "project",
        number: 777,
        state: "pending" as const,
        checkState: "pending" as const,
        lifecycleState: "open" as const,
        reviewState: "ready_for_review" as const,
        mergeState: "mergeable" as const,
        url: "https://github.com/fixture/project/pull/777",
      };
      const detach = vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "thread-1",
        detachedPrKeys: ["github.com/fixture/project#777"],
        prs: [],
      }));
      const { bridge } = createBridge({
        handlers: { threadPullRequestDetachHandler: detach },
        host: {
          readThreadInspectionSummaryForMutation: async () => ({
            linkedDirectories: [],
            pullRequests: [attachedPr],
          }) as never,
        },
      });

      const byNumber = await bridge.handleDetachThreadPullRequestInspectionRequest({
        backend: "codex",
        threadId: "thread-1",
        number: 777,
      });
      expect(byNumber).toMatchObject({
        ok: true,
        data: {
          pullRequestDetach: {
            backend: "codex",
            threadId: "thread-1",
            pr: attachedPr,
            prs: [],
            detachedPrKeys: ["github.com/fixture/project#777"],
          },
        },
      });
      expect(detach).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        pr: attachedPr,
      });

      detach.mockClear();
      const byUrl = await bridge.handleDetachThreadPullRequestInspectionRequest({
        backend: "codex",
        threadId: "thread-1",
        url: "https://github.com/fixture/project/pull/777",
      });
      expect(byUrl).toMatchObject({ ok: true });
      expect(detach).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        pr: attachedPr,
      });
    });

    it("refuses ambiguous bare-number detach when multiple attached PRs share the number", async () => {
      const prA: PrSummary = {
        provider: "github",
        org: "fixture",
        repo: "repo-a",
        number: 42,
        state: "pending",
        url: "https://github.com/fixture/repo-a/pull/42",
      };
      const prB: PrSummary = {
        provider: "github",
        org: "fixture",
        repo: "repo-b",
        number: 42,
        state: "pending",
        url: "https://github.com/fixture/repo-b/pull/42",
      };
      const detach = vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "thread-1",
        prs: [],
        detachedPrKeys: [],
      }));
      const resolver = vi.fn(async () => undefined);
      const { bridge } = createBridge({
        handlers: {
          threadPullRequestDetachHandler: detach,
          pullRequestReferenceResolver: resolver,
        },
        host: {
          readThreadInspectionSummaryForMutation: async () => ({
            gitOriginUrl: "git@github.com:fixture/repo-a.git",
            linkedDirectories: [{
              id: "/repo-a",
              kind: "repo",
              label: "repo-a",
              path: "/repo-a",
            }],
            pullRequests: [prA, prB],
          }) as never,
        },
      });

      const response = await bridge.handleDetachThreadPullRequestInspectionRequest({
        backend: "codex",
        threadId: "thread-1",
        number: 42,
      });
      expect(response).toMatchObject({
        ok: false,
        error: { code: "invalid_arguments" },
      });
      expect(detach).not.toHaveBeenCalled();
      expect(resolver).not.toHaveBeenCalled();

      // Disambiguating with org/repo (without provider) detaches the matching PR with zero forge calls.
      const disambiguated = await bridge.handleDetachThreadPullRequestInspectionRequest({
        backend: "codex",
        threadId: "thread-1",
        org: "fixture",
        repo: "repo-b",
        number: 42,
      });
      expect(disambiguated).toMatchObject({
        ok: true,
        data: { pullRequestDetach: { pr: prB } },
      });
      expect(detach).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        pr: prB,
      });
      expect(resolver).not.toHaveBeenCalled();

      // Supplying an unmatched org/repo without provider refuses rather than detaching the inferred repo.
      detach.mockClear();
      const unmatched = await bridge.handleDetachThreadPullRequestInspectionRequest({
        backend: "codex",
        threadId: "thread-1",
        org: "fixture",
        repo: "nonexistent",
        number: 42,
      });
      expect(unmatched).toMatchObject({
        ok: false,
        error: { code: "invalid_arguments" },
      });
      expect(detach).not.toHaveBeenCalled();
      expect(resolver).not.toHaveBeenCalled();
    });

    it("canonicalizes remaining PRs returned by detach_thread_pull_request", async () => {
      const prA: PrSummary = {
        provider: "github.com",
        org: "fixture",
        repo: "project",
        number: 101,
        state: "pending",
        url: "https://github.com/fixture/project/pull/101",
      };
      const staleRemaining: PrSummary = {
        provider: "github.com",
        org: "fixture",
        repo: "project",
        number: 102,
        state: "pending",
        lifecycleState: "open",
        url: "https://github.com/fixture/project/pull/102",
      };
      const canonicalRemaining: PrSummary = {
        ...staleRemaining,
        state: "passing",
        lifecycleState: "merged",
      };
      const detach = vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "thread-1",
        prs: [staleRemaining],
        detachedPrKeys: ["github.com/fixture/project#101"],
      }));
      const canonicalizer = vi.fn(async (prs: PrSummary[]) =>
        prs.map((row) => row.number === 102 ? canonicalRemaining : row)
      );
      const { bridge } = createBridge({
        handlers: {
          threadPullRequestDetachHandler: detach,
          threadPullRequestCanonicalizer: canonicalizer,
        },
        host: {
          readThreadInspectionSummaryForMutation: async () => ({
            linkedDirectories: [],
            pullRequests: [prA, staleRemaining],
          }) as never,
        },
      });

      const response = await bridge.handleDetachThreadPullRequestInspectionRequest({
        backend: "codex",
        threadId: "thread-1",
        number: 101,
      });
      expect(canonicalizer).toHaveBeenCalledWith([staleRemaining]);
      expect(response).toMatchObject({
        ok: true,
        data: {
          pullRequestDetach: {
            pr: prA,
            prs: [canonicalRemaining],
          },
        },
      });
    });

    it("detaches already-attached PRs by url with zero forge reference lookups (scaling)", async () => {
      const resolver = vi.fn(async () => undefined);
      for (const count of [1, 2, 4, 8]) {
        const attached: PrSummary[] = Array.from({ length: count }, (_, idx) => ({
          provider: "github",
          org: "fixture",
          repo: "project",
          number: 100 + idx,
          state: "pending",
          url: `https://github.com/fixture/project/pull/${100 + idx}`,
        }));
        const detach = vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "thread-1",
        prs: [],
        detachedPrKeys: [],
      }));
        const { bridge } = createBridge({
          handlers: {
            threadPullRequestDetachHandler: detach,
            pullRequestReferenceResolver: resolver,
          },
          host: {
            readThreadInspectionSummaryForMutation: async () => ({
              linkedDirectories: [],
              pullRequests: attached,
            }) as never,
          },
        });
        resolver.mockClear();
        for (const pr of attached) {
          const response = await bridge.handleDetachThreadPullRequestInspectionRequest({
            backend: "codex",
            threadId: "thread-1",
            url: pr.url,
          });
          expect(response).toMatchObject({ ok: true });
        }
        expect(resolver).not.toHaveBeenCalled();
      }
    });
  });

  describe("navigation PR canonicalization", () => {
    const thread = (id: string, prs?: PrSummary[]) => ({ id, source: "codex", prs }) as unknown as NavigationSnapshot["threads"][number];
    const pr = { provider: "github", org: "fixture", repo: "project", number: 9, state: "pending" } as PrSummary;

    it("adds the primary repository and canonical PR rows", async () => {
      const { bridge } = createBridge({
        handlers: {
          threadPrimaryGitRepositoryReader: (_backend, threadId) => `github.com/fixture/${threadId}`,
          threadPullRequestCanonicalizer: async (prs) => prs.map((row) => ({ ...row, state: "merged" as const })),
        },
      });
      const threads = await bridge.canonicalizeNavigationThreadPullRequests([thread("a", [pr]), thread("b")]);
      expect(threads.map((row) => row.primaryGitRepository)).toEqual(["github.com/fixture/a", "github.com/fixture/b"]);
      expect(threads[0]!.prs?.[0]?.state).toBe("merged");
      expect(threads[1]!.prs).toBeUndefined();
    });

    it("serves the stored rows when the status cache cannot be read", async () => {
      const { bridge } = createBridge({
        handlers: { threadPullRequestCanonicalizer: async () => { throw new Error("fixture cache read failed"); } },
      });
      const input = [thread("a", [pr])];
      await expect(bridge.canonicalizeNavigationThreadPullRequests(input)).resolves.toBe(input);
    });
  });

  describe("project labels", () => {
    it("falls back to the repository name when the label lookup is slow", async () => {
      vi.useFakeTimers();
      try {
        const { bridge } = createBridge({ handlers: { forgeProjectLabelResolver: () => new Promise(() => {}) } });
        const label = bridge.ruleRepositoryProjectLabel("github.com/fixture/project", "fixture/project");
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(label).resolves.toBe("fixture/project");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("pull request artifact policy gating", () => {
    it("allows publish_pull_request_artifact in Auto mode without prompting but always asks before delete_pull_request_artifact", async () => {
      const execute = vi.fn(async (op: string) => ({ ok: true, op }));
      const { bridge, pendingServerRequests } = createBridge({
        handlers: {
          forgePrToolHandler: execute,
          forgePrToolPreflight: async (_op, args) => ({ repository, args }),
          forgeToolPolicyResolver: () => ({
            ...DEFAULT_FORGE_AGENT_TOOL_POLICY,
            access: { ...DEFAULT_FORGE_AGENT_TOOL_POLICY.access, pull_requests: "auto" },
          }),
        },
        host: {
          resolveCodexToolCallExecutionMode: async () => "auto",
        },
      });
      const context = { backend: "codex" as const, threadId: "thread-1", turnId: "turn-1", transport: "mcp" as const };

      // Publish runs without an approval card in Auto mode.
      await expect(bridge.gatedForgePrToolHandler(
        "publish_pull_request_artifact",
        { number: 9, artifactName: "Walkthrough", body: "# Report", repository },
        context,
      )).resolves.toEqual({ ok: true, op: "publish_pull_request_artifact" });
      expect(pendingServerRequests.size).toBe(0);

      // Delete still raises a high-risk approval card in Auto mode.
      const pendingDelete = bridge.gatedForgePrToolHandler(
        "delete_pull_request_artifact",
        { number: 9, artifactNumber: 3, repository },
        context,
      );
      await vi.waitFor(() => expect(pendingServerRequests.size).toBe(1));
      const [pending] = [...pendingServerRequests.values()];
      expect(pending!.notification.method).toBe("mcpServer/elicitation/request");
      const params = pending!.notification.params as unknown as { message: string; _meta?: { riskLevel?: string; subtitle?: string } };
      expect(params.message).toContain("permanently delete artifact #3 on pull request #9 on GitHub");
      expect(params._meta?.riskLevel).toBe("high");
      expect(params._meta?.subtitle).toContain("permanently removes all its versions");
      pending!.resolve({ action: "accept", content: {} });
      await expect(pendingDelete).resolves.toEqual({ ok: true, op: "delete_pull_request_artifact" });
    });

    it("runs delete_pull_request_artifact without asking when pull_requests is explicitly allow", async () => {
      const execute = vi.fn(async () => ({ deleted: true }));
      const { bridge, pendingServerRequests } = createBridge({
        handlers: {
          forgePrToolHandler: execute,
          forgePrToolPreflight: async (_op, args) => ({ repository, args }),
          forgeToolPolicyResolver: () => ({
            ...DEFAULT_FORGE_AGENT_TOOL_POLICY,
            access: { ...DEFAULT_FORGE_AGENT_TOOL_POLICY.access, pull_requests: "allow" },
          }),
        },
      });
      await expect(bridge.gatedForgePrToolHandler(
        "delete_pull_request_artifact",
        { number: 9, artifactName: "Old Report", repository },
        { backend: "codex", threadId: "thread-1", turnId: "turn-1", transport: "mcp" },
      )).resolves.toEqual({ deleted: true });
      expect(pendingServerRequests.size).toBe(0);
    });
  });
});
