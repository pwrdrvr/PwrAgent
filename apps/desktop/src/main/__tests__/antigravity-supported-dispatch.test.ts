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
import { evaluateDesktopProviderAutomationPolicy } from "../settings/provider-automation-policy-service";
import {
  createAcpAgentStoreMock,
  createAcpSessionStoreMock,
  createKimiAgentRecord,
  createOverlayStoreMock,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";

afterEach(clearProviderAutomationConditionalRulesForTests);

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
