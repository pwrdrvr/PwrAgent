import { expect, it, vi } from "vitest";
import { network } from "./helpers/pwf3-desktop-network";

it.each([false, true])("binds approval evidence and steering to the owner request (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("pending_request_control", "sub_agent_failure_dismissal");
  const thread = { backend: "codex", threadId: "t" } as const;
  const pending = { ...thread, requestId: "ask", turnId: "active" };
  const answer = vi.fn(async () => pending);
  const override = vi.fn(async () => ({ approved: false }));
  const control = vi.fn(async () => ({
    ...thread, ok: true, requestId: "steer", turnId: "active", disposition: "queued", queueEntryId: "q", position: 2,
  }));
  Object.assign(owner.desktop.backend, { submitServerRequest: answer, approveGuardianDeniedAction: override, controlActiveTurn: control });
  const request = { ...pending, response: { decision: "decline" } };
  expect(await backend.submitServerRequest(request)).toEqual(pending);
  expect(answer).toHaveBeenCalledWith(request);
  await expect(backend.submitServerRequest({ ...request, turnId: "retired" })).rejects.toThrow();
  expect(answer).toHaveBeenCalledTimes(1);
  const event = { id: "guardian", turn_id: "active", status: "denied", started_at_ms: 7, action: { kind: "test" } };
  expect(await backend.approveGuardianDeniedAction({ ...thread, event })).toEqual({ approved: false });
  expect(override).toHaveBeenCalledWith({ ...thread, event });
  const steer = { ...thread, operation: "steer", expectedTurnId: "active", requestId: "steer",
    input: [{ type: "text", text: "one" }, { type: "text", text: "two" }] } as const;
  expect(await backend.controlActiveTurn({ ...steer, input: [...steer.input] })).toMatchObject({
    ok: true, queueEntryId: "q", position: 2, disposition: "queued",
  });
  expect(control).toHaveBeenCalledWith(steer);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps monitor attempts and execution-mode responses (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("pending_request_control", "sub_agent_failure_dismissal");
  const thread = { backend: "codex", threadId: "t" } as const;
  const mode = { ...thread, executionMode: "auto" } as const;
  const queue = { ...thread, queuedExecutionMode: "auto", queuedAt: 22 };
  const dismiss = vi.fn(async () => ({ dismissedCount: 1 }));
  const set = vi.fn(async () => mode);
  const stop = { ...thread, monitorId: "monitor" };
  const model = { ...thread, model: "model", fastMode: true, serviceTier: "priority", reasoningEffort: "high" };
  Object.assign(owner.desktop.registry, {
    stopSubAgent: vi.fn(async () => ({ ...stop, stoppedAt: 11 })), setThreadModelSettings: vi.fn(async () => model),
  });
  Object.assign(owner.desktop.backend, {
    dismissFailedSubAgents: dismiss, setThreadExecutionMode: set, queueThreadExecutionMode: async () => queue,
    cancelThreadExecutionModeQueue: async () => mode,
    setAcpSessionRuntimeOption: async () => ({ ...thread, runtimeState: { currentModeId: "m" } }),
  });
  const request = { ...thread, attempts: [{ monitorId: "monitor", attemptId: "failed" }] };
  expect(await backend.dismissFailedSubAgents(request)).toEqual({ dismissedCount: 1 });
  expect(dismiss).toHaveBeenCalledWith(request);
  expect(await backend.stopSubAgent(stop)).toEqual({ ...stop, stoppedAt: 11 });
  const change = { ...mode, acpMode: { source: "mode", optionId: "mode", value: "m" } } as const;
  expect(await backend.setThreadExecutionMode(change)).toEqual(mode);
  expect(set).toHaveBeenCalledWith(change);
  expect(await backend.queueThreadExecutionMode(mode)).toEqual(queue);
  expect(await backend.cancelThreadExecutionModeQueue(thread)).toEqual(mode);
  expect(await backend.setThreadModelSettings(model)).toEqual(model);
  expect(owner.desktop.registry.setThreadModelSettings).toHaveBeenCalledWith(model);
  expect(await backend.setAcpSessionRuntimeOption({ ...thread, ...change.acpMode })).toEqual({ ...thread, runtimeState: { currentModeId: "m" } });
  expect(legacy).not.toHaveBeenCalled();
});
