import { afterEach, expect, it, vi } from "vitest";
import type {
  PwrAgentThreadOrchestrationRequest,
  PwrAgentThreadOrchestrationResponse,
} from "@pwragent/shared/contracts/thread-orchestration-tools";
import {
  PROVIDER_INVOCATION_CALLER_ORIGINS,
  isOperatorCallerOrigin,
} from "@pwragent/shared/provider-automation-policy";
import { createAntigravityAutomationPolicyRule } from "../acp/antigravity-automation-policy";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import {
  clearProviderAutomationConditionalRulesForTests,
  registerProviderAutomationConditionalRule,
} from "../settings/provider-automation-policy-rules";
import {
  evaluateDesktopProviderAutomationPolicy,
  setProviderAutomationGlobalDefaultResolver,
  setProviderAutomationPoliciesResolver,
} from "../settings/provider-automation-policy-service";
import {
  createAcpAgentStoreMock,
  createAcpSessionStoreMock,
  createKimiAgentRecord,
  createOverlayStoreMock,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";

afterEach(() => {
  clearProviderAutomationConditionalRulesForTests();
  setProviderAutomationGlobalDefaultResolver(undefined);
  setProviderAutomationPoliciesResolver(undefined);
});

// A future restricted provider must keep the generic operator admission rule.
it.each(PROVIDER_INVOCATION_CALLER_ORIGINS)("keeps a synthetic restricted provider gated for %s callers", (callerOrigin) => {
  registerProviderAutomationConditionalRule("acp:future-restricted", () => ({
    decision: "require_human_dispatch",
    ruleId: "fixture-restriction",
    reason: "Fixture provider requires operator admission.",
    enforcesAttestation: true,
  }));
  expect(evaluateDesktopProviderAutomationPolicy({
    provider: "acp:future-restricted",
    callerOrigin,
    policies: { "acp:future-restricted": { provider: "acp:future-restricted", mode: "allow" } },
  }).decision).toBe(isOperatorCallerOrigin(callerOrigin) ? "allow" : "require_human_dispatch");
});

it("dispatches one supported Antigravity ACP child on retried handoff, without a to-do or admission bypass", async () => {
  registerProviderAutomationConditionalRule("acp:antigravity", createAntigravityAutomationPolicyRule());
  const transport = new FakeAcpAgentTransport();
  const createAcpTransport = vi.fn(() => transport);
  const codexClient = new MockBackendClient({ threads: [
    { id: "source", source: "codex", title: "Coordinator", titleSource: "explicit", executionMode: "default", linkedDirectories: [] },
  ] });
  const baseAgent = createKimiAgentRecord("acp:antigravity");
  const assertOwnership = vi.fn();
  const registry = createDesktopBackendRegistry({
    codexClient,
    overlayStore: createOverlayStoreMock(),
    acpAgentStore: createAcpAgentStoreMock([{
      ...baseAgent,
      registryId: "antigravity",
      name: "Antigravity",
      launchDescriptor: { ...baseAgent.launchDescriptor!, registryId: "antigravity", command: "/fixture/agy", args: ["acp"] },
    }]),
    acpSessionStore: createAcpSessionStoreMock([]),
    threadTitleGenerationService: null,
    createAcpTransport,
    ownerAdmission: { assertOwnership, close: vi.fn() },
  });
  const add = vi.fn();
  registry.setPwrAgentThreadTodoHandler({ add } as unknown as Parameters<typeof registry.setPwrAgentThreadTodoHandler>[0]);
  const handoff = (registry as unknown as {
    handleThreadOrchestrationRequest(request: PwrAgentThreadOrchestrationRequest<"handoff_task">): Promise<PwrAgentThreadOrchestrationResponse>;
  }).handleThreadOrchestrationRequest.bind(registry);
  try {
    const started = await registry.submitTurn({ backend: "codex", threadId: "source", origin: "manual", input: [{ type: "text", text: "Delegate" }] });
    if (started.status !== "started") throw new Error("Fixture source did not start");
    await codexClient.emit({ method: "turn/started", params: { threadId: "source", turn: { id: started.turnId, status: "inProgress" } } });
    const request: PwrAgentThreadOrchestrationRequest<"handoff_task"> = {
      operation: "handoff_task",
      context: { backend: "codex", threadId: "source", turnId: started.turnId, callId: "supported-handoff" },
      args: { backend: "acp:antigravity", task: "Review the contrived schema", workspaceMode: "none" },
    };
    const [first, retry] = await Promise.all([handoff(request), handoff(request)]);
    expect(first).toMatchObject({ ok: true, data: { backend: "acp:antigravity" } });
    expect(retry).toEqual(first);
    expect(add).not.toHaveBeenCalled();
    expect(createAcpTransport).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      backendId: "acp:antigravity",
      launchDescriptor: expect.objectContaining({ command: "/fixture/agy", args: ["acp"] }),
    }));
    expect(transport.requests.filter(({ method }) => method === "session/new")).toHaveLength(1);
    expect(transport.requests.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
    expect(transport.requests.find(({ method }) => method === "initialize")?.params).toMatchObject({ clientInfo: { name: "pwragent", title: "PwrAgent" } });

    expect(await handoff({ ...request, context: { ...request.context, callId: "escalation" }, args: { ...request.args, executionMode: "full-access" } })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(await handoff({ ...request, context: { ...request.context, turnId: "ended-turn", callId: "stale-turn" } })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    assertOwnership.mockImplementation(() => { throw new Error("Fixture owner lease lost"); });
    await expect(registry.startThread({ backend: "acp:antigravity" })).rejects.toThrow("Fixture owner lease lost");
    expect(transport.requests.filter(({ method }) => method === "session/new")).toHaveLength(1);
  } finally {
    await registry.close();
  }
});

it("redirects agent handoffs and retried messages to deduplicated To-do cards under global require_human_for_agent_dispatch while keeping background runs and overrides working", async () => {
  registerProviderAutomationConditionalRule("acp:antigravity", createAntigravityAutomationPolicyRule());
  setProviderAutomationGlobalDefaultResolver(() => "require_human_for_agent_dispatch");
  setProviderAutomationPoliciesResolver(() => ({}));

  // Global To-do preference allows background automation callers while gating agent callers.
  expect(evaluateDesktopProviderAutomationPolicy({
    provider: "acp:antigravity",
    callerOrigin: "subagent",
  }).decision).toBe("allow");
  expect(evaluateDesktopProviderAutomationPolicy({
    provider: "acp:antigravity",
    callerOrigin: "automation",
  }).decision).toBe("allow");
  expect(evaluateDesktopProviderAutomationPolicy({
    provider: "acp:antigravity",
    callerOrigin: "operator",
  }).decision).toBe("allow");
  expect(evaluateDesktopProviderAutomationPolicy({
    provider: "acp:antigravity",
    callerOrigin: "agent",
  })).toMatchObject({ decision: "require_human_dispatch", source: "global_default" });

  const transport = new FakeAcpAgentTransport();
  const createAcpTransport = vi.fn(() => transport);
  const codexClient = new MockBackendClient({
    threads: [
      { id: "source", source: "codex", title: "Coordinator", titleSource: "explicit", executionMode: "default", linkedDirectories: [] },
      { id: "peer", source: "codex", title: "Peer Worker", titleSource: "explicit", executionMode: "default", linkedDirectories: [] },
    ],
  });
  const baseAgent = createKimiAgentRecord("acp:antigravity");
  const registry = createDesktopBackendRegistry({
    codexClient,
    overlayStore: createOverlayStoreMock(),
    acpAgentStore: createAcpAgentStoreMock([{
      ...baseAgent,
      registryId: "antigravity",
      name: "Antigravity",
      launchDescriptor: { ...baseAgent.launchDescriptor!, registryId: "antigravity", command: "/fixture/agy", args: ["acp"] },
    }]),
    acpSessionStore: createAcpSessionStoreMock([]),
    threadTitleGenerationService: null,
    createAcpTransport,
  });

  // Track open keyed cards just like ThreadTodoService.add does on key matches.
  const openByKey = new Map<string, { id: string; title: string; key?: string }>();
  let nextTodoId = 1;
  const add = vi.fn(async (_ctx: unknown, input: { title: string; key?: string }) => {
    if (input.key && openByKey.has(input.key)) {
      const existing = openByKey.get(input.key)!;
      return { todo: { ...existing, title: input.title }, created: false };
    }
    const todo = { id: `todo-${nextTodoId++}`, title: input.title, ...(input.key ? { key: input.key } : {}) };
    if (input.key) openByKey.set(input.key, todo);
    return { todo, created: true };
  });
  registry.setPwrAgentThreadTodoHandler({ add } as unknown as Parameters<typeof registry.setPwrAgentThreadTodoHandler>[0]);

  const handleRequest = (registry as unknown as {
    handleThreadOrchestrationRequest(request: PwrAgentThreadOrchestrationRequest): Promise<PwrAgentThreadOrchestrationResponse>;
  }).handleThreadOrchestrationRequest.bind(registry);

  try {
    const started = await registry.submitTurn({ backend: "codex", threadId: "source", origin: "manual", input: [{ type: "text", text: "Delegate" }] });
    if (started.status !== "started") throw new Error("Fixture source did not start");
    await codexClient.emit({ method: "turn/started", params: { threadId: "source", turn: { id: started.turnId, status: "inProgress" } } });

    const handoffReq: PwrAgentThreadOrchestrationRequest<"handoff_task"> = {
      operation: "handoff_task",
      context: { backend: "codex", threadId: "source", turnId: started.turnId, callId: "handoff-dup" },
      args: { backend: "acp:antigravity", task: "Check global To-do routing", workspaceMode: "none" },
    };
    const [h1, h2] = await Promise.all([handleRequest(handoffReq), handleRequest(handoffReq)]);
    expect(h1).toMatchObject({ ok: true, data: { redirectedToTodo: true, todo: { id: "todo-1", actionType: "start_thread" } } });
    expect(h2).toEqual(h1);
    expect(createAcpTransport).not.toHaveBeenCalled();

    // Access escalation and stale turns remain refused before creating any To-do card.
    expect(await handleRequest({ ...handoffReq, context: { ...handoffReq.context, callId: "escalate" }, args: { ...handoffReq.args, executionMode: "full-access" } })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(await handleRequest({ ...handoffReq, context: { ...handoffReq.context, turnId: "stale-turn", callId: "stale" } })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(nextTodoId).toBe(2);

    // Retried send_message_to_thread with the same callId deduplicates onto one To-do card.
    const msgReq: PwrAgentThreadOrchestrationRequest<"send_message_to_thread"> = {
      operation: "send_message_to_thread",
      context: { backend: "codex", threadId: "source", turnId: started.turnId, callId: "msg-dup" },
      args: { backend: "codex", threadId: "peer", prompt: "Please check build output" },
    };
    const m1 = await handleRequest(msgReq);
    const m2 = await handleRequest(msgReq);
    expect(m1).toMatchObject({ ok: true, data: { redirectedToTodo: true, todo: { id: "todo-2", actionType: "send_message" } } });
    expect(m2).toMatchObject({ ok: true, data: { redirectedToTodo: true, todo: { id: "todo-2", actionType: "send_message" } } });
    expect(nextTodoId).toBe(3);

    // Retried steer_thread with the same requestId deduplicates onto one To-do card.
    const steerReq: PwrAgentThreadOrchestrationRequest<"steer_thread"> = {
      operation: "steer_thread",
      context: { backend: "codex", threadId: "source", turnId: started.turnId, callId: "steer-1" },
      args: { backend: "codex", threadId: "peer", prompt: "Focus on lint first", requestId: "req-steer-1" },
    };
    const s1 = await handleRequest(steerReq);
    const s2 = await handleRequest({ ...steerReq, context: { ...steerReq.context, callId: "steer-2" } });
    expect(s1).toMatchObject({ ok: true, data: { redirectedToTodo: true, todo: { id: "todo-3", actionType: "send_message" } } });
    expect(s2).toMatchObject({ ok: true, data: { redirectedToTodo: true, todo: { id: "todo-3", actionType: "send_message" } } });
    expect(nextTodoId).toBe(4);

    // Explicit per-provider allow override bypasses the global To-do default for that provider only.
    setProviderAutomationPoliciesResolver(() => ({
      "acp:antigravity": { provider: "acp:antigravity", mode: "allow" },
    }));
    const direct = await handleRequest({
      ...handoffReq,
      context: { ...handoffReq.context, callId: "handoff-override" },
    });
    expect(direct).toMatchObject({ ok: true, data: { backend: "acp:antigravity" } });
    expect((direct as { ok: true; data: { redirectedToTodo?: boolean } }).data.redirectedToTodo).toBeUndefined();
    expect(createAcpTransport).toHaveBeenCalledTimes(1);
  } finally {
    await registry.close();
  }
});
