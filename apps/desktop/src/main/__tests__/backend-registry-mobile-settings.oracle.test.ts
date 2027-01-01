import { expect, it, vi } from "vitest";
import { createOverlayStoreMock, MockBackendClient, createTestDesktopBackendRegistry, emitCompletedTurn, emitStartedTurn } from "./helpers/backend-registry-fixture";
import { threadAccessRevision, threadModelRevision } from "../app-server/thread-settings-state";

const models = ["fixture-a", "fixture-b"].map((id, i) => ({
  id, current: !i, supportsReasoning: true, defaultReasoningEffort: "low", reasoningEfforts: ["low", "high"],
}));

it("keeps the access revision independent from model and effort runtime configuration", () => {
  const before = { applied: "default" as const, accessRuntimeMode: "default",
    runtime: { configValues: { model: "fixture-a", reasoning: "low", permission_mode: "default" } } };
  const modelChanged = { ...before, runtime: { configValues: { model: "fixture-b", reasoning: "high", permission_mode: "default" } } };
  expect(threadAccessRevision(modelChanged)).toBe(threadAccessRevision(before));
  expect(threadAccessRevision({ ...modelChanged, accessRuntimeMode: "full-access" })).not.toBe(threadAccessRevision(before));
});

it("queues Full Access during a turn and applies it through the owner at its safe boundary", async () => {
  const client = new MockBackendClient({ threads: [], models });
  const overlay = createOverlayStoreMock();
  const registry = createTestDesktopBackendRegistry({ codexClient: client, overlayStore: overlay });
  const thread = { backend: "codex" as const, threadId: "thread-1" };
  try {
    const turn = await registry.startTurn({ ...thread, input: [{ type: "text", text: "Synthetic work" }] });
    await emitStartedTurn(registry, "codex", thread.threadId, turn.turnId);
    const before = await registry.readThreadSettingsState(thread);
    const calls = client.setThreadPermissionsCallCount;
    await registry.setThreadExecutionMode({ ...thread, executionMode: "full-access" }, {
      expectedRevision: threadAccessRevision(before), authorize() {},
    });
    const pending = await registry.readThreadSettingsState(thread);
    expect(pending.applied).toBe("default");
    expect(pending.queued?.mode).toBe("full-access");
    expect(client.setThreadPermissionsCallCount).toBe(calls);
    expect(client.interruptTurnCallCount).toBe(0);
    await emitCompletedTurn(registry, "codex", thread.threadId, turn.turnId);
    await registry.startTurn({ ...thread, input: [{ type: "text", text: "Synthetic next safe turn" }] });
    expect((await registry.readThreadSettingsState(thread)).applied).toBe("full-access");
    expect(client.lastSetThreadPermissionsParams).toMatchObject({ threadId: thread.threadId, approvalPolicy: "never" });
  } finally { await registry.close(); }
});

it.each([
  { model: "removed-model", reasoningEffort: "low" },
  { model: "fixture-a", reasoningEffort: "removed-effort" },
])("refuses unavailable owner choices without changing preferences: %j", async choice => {
  const overlay = createOverlayStoreMock();
  const registry = createTestDesktopBackendRegistry({ codexClient: new MockBackendClient({ threads: [], models }), overlayStore: overlay });
  const thread = { backend: "codex" as const, threadId: "thread-1" };
  try {
    await registry.setThreadModelSettings({ ...thread, model: "fixture-a", reasoningEffort: "low" });
    await expect(registry.validateThreadSettingsChange(thread, { kind: "model", ...choice })).rejects.toThrow();
    expect(await overlay.getThreadOverlayState(thread)).toMatchObject({ model: "fixture-a", reasoningEffort: "low" });
  } finally { await registry.close(); }
});

// The owning provider's submitted turn is the oracle. A saved preference for
// its next turn cannot relabel the running turn or be erased by that turn.
it("keeps the next-turn model through late observations and actually dispatches it at the safe boundary", async () => {
  const client = new MockBackendClient({ threads: [], models });
  const overlay = createOverlayStoreMock();
  const registry = createTestDesktopBackendRegistry({ codexClient: client, overlayStore: overlay });
  const thread = { backend: "codex" as const, threadId: "thread-1" };
  try {
    await registry.startThread({ backend: "codex", model: "fixture-a" });
    await registry.setThreadModelSettings({ ...thread, model: "fixture-a", reasoningEffort: "high" });
    const first = await registry.startTurn({ ...thread, input: [{ type: "text", text: "Synthetic first turn" }] });
    await emitStartedTurn(registry, "codex", thread.threadId, first.turnId);
    const before = await registry.readThreadSettingsState(thread);
    expect(client.lastStartTurnParams).toMatchObject({ threadId: thread.threadId, model: "fixture-a", reasoningEffort: "high" });
    await registry.setThreadModelSettings({ ...thread, model: "fixture-b", reasoningEffort: "low" }, {
      expectedRevision: threadModelRevision(before), authorize() {},
    });
    await client.emit({ method: "thread/codexSettings/observed", params: {
      threadId: thread.threadId, model: "fixture-a", reasoningEffort: "high",
    } });
    expect(await overlay.getThreadOverlayState(thread)).toMatchObject({ model: "fixture-b", reasoningEffort: "low" });
    const running = await registry.readThreadSettingsState(thread);
    expect(running.effective).toEqual({ model: "fixture-a", reasoningEffort: "high" });
    expect(running.next).toMatchObject({ model: "fixture-b", reasoningEffort: "low" });
    await client.emit({ method: "turn/modelRerouted", params: {
      threadId: thread.threadId, turnId: first.turnId, fromModel: "fixture-a", toModel: "provider-reroute", reason: "synthetic",
    } });
    const rerouted = await registry.readThreadSettingsState(thread);
    expect(rerouted.effective).toEqual({ model: "provider-reroute", reasoningEffort: undefined });
    expect(rerouted.saved).toEqual({ model: "fixture-b", reasoningEffort: "low" });
    await emitCompletedTurn(registry, "codex", thread.threadId, first.turnId);
    await registry.startTurn({ ...thread, input: [{ type: "text", text: "Synthetic second turn" }] });
    expect(client.lastStartTurnParams).toMatchObject({ threadId: thread.threadId, model: "fixture-b", reasoningEffort: "low" });
  } finally { await registry.close(); }
});

it("refuses a stale model revision inside the owner lock without changing any preferences", async () => {
  const client = new MockBackendClient({ threads: [], models });
  const overlay = createOverlayStoreMock();
  const registry = createTestDesktopBackendRegistry({ codexClient: client, overlayStore: overlay });
  const thread = { backend: "codex" as const, threadId: "thread-1" };
  try {
    await registry.setThreadModelSettings({ ...thread, model: "fixture-a", reasoningEffort: "low" });
    const before = await registry.readThreadSettingsState(thread);
    await registry.setThreadModelSettings({ ...thread, model: "fixture-a", reasoningEffort: "high" });
    const write = vi.spyOn(overlay, "setThreadModelSettings");
    await expect(registry.setThreadModelSettings({ ...thread, model: "fixture-b", reasoningEffort: "low" }, {
      expectedRevision: threadModelRevision(before), authorize() {},
    })).rejects.toThrow(/changed on the computer/);
    expect(write).not.toHaveBeenCalled();
    expect(await overlay.getThreadOverlayState(thread)).toMatchObject({ model: "fixture-a", reasoningEffort: "high" });
  } finally { await registry.close(); }
});

it.each(["model", "access"] as const)("rechecks %s authority after an asynchronous owner read", async group => {
  const client = new MockBackendClient({ threads: [], models });
  const overlay = createOverlayStoreMock();
  const registry = createTestDesktopBackendRegistry({ codexClient: client, overlayStore: overlay });
  const thread = { backend: "codex" as const, threadId: "thread-1" };
  try {
    await registry.setThreadModelSettings({ ...thread, model: "fixture-a", reasoningEffort: "low" });
    const before = await registry.readThreadSettingsState(thread);
    let reads = 0;
    const guard = { expectedRevision: group === "model" ? threadModelRevision(before) : threadAccessRevision(before),
      authorize() { if (++reads > 1) throw new Error("Permission revoked"); } };
    const modelWrite = vi.spyOn(overlay, "setThreadModelSettings"), accessWrite = vi.spyOn(overlay, "setThreadExecutionMode");
    const operation = group === "model"
      ? registry.setThreadModelSettings({ ...thread, model: "fixture-b", reasoningEffort: "low" }, guard)
      : registry.setThreadExecutionMode({ ...thread, executionMode: "full-access" }, guard);
    await expect(operation).rejects.toThrow("Permission revoked");
    expect(modelWrite).not.toHaveBeenCalled();
    expect(accessWrite).not.toHaveBeenCalled();
  } finally { await registry.close(); }
});
