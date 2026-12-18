import type { AppServerNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { afterEach, expect, it, vi } from "vitest";
import { HeadlessAutomationTurns } from "../app-server/headless-automation-turns";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";

const threadId = "execution-thread";
const turnId = "execution-turn";

function fixture() {
  const client = new CodexAppServerClient();
  const startThread = vi.spyOn(client, "startThread").mockResolvedValue({ threadId });
  const startTurn = vi.spyOn(client, "startTurn").mockResolvedValue({ threadId, turnId });
  const order: string[] = [];
  const outcomes: unknown[] = [];
  const bindThread = vi.fn((id: string) => { order.push(`bind:${id}`); });
  const revoke = vi.fn(() => { order.push("revoke"); });
  const routing = { route: vi.fn(async (_request: unknown, settings: unknown) => settings), accepted: vi.fn() };
  const overlay = vi.fn(async ({ backend }: { backend: string }) => backend === "claude" ? {
    backend: "claude" as const, threadId: "agent", executionMode: "full-access" as const, model: "source-only", extraLinkedDirectories: [],
  } : undefined);
  const owner = new HeadlessAutomationTurns({
    stores: { threads: { getThreadOverlayState: overlay } },
    emit: async ({ notification }) => {
      if (notification.method === "thread/turnQueue/updated" && typeof notification.params.status === "string") {
        order.push(notification.params.status);
        if (notification.params.status === "terminal") outcomes.push(notification.params.terminalStatus);
      }
    },
  }, {
    prepareAutomationMcp: async () => ({
      connectionIds: [],
      grantedConnectionIds: [],
      serverAliases: {},
      allowedServerNames: [],
      registrations: [{ bindThread, revoke, server: { name: "fixture", command: "fixture", args: [], env: {} } }],
    }),
  }, undefined, () => ({
    assertNotBootstrap: () => {},
    assertThreadOwnership: () => {},
    admitNewThreadModelSettings: async (_backend, settings) => settings,
    getCachedThreadSummary: () => undefined,
    getClient: () => client,
    resolveThreadEnvironmentCwd: async () => undefined,
    withArchiveWorkspaceWrite: async (_paths, work) => await work(),
    threadStarts: { admit: async (_identity, start) => await start() },
  }), routing as unknown as import("../turn-routing").TurnRoutingService);
  return {
    routing, owner, overlay, startThread, startTurn, order, revoke, outcomes,
    start: () => owner.startAutomationHeadlessTurn({
      backend: "codex", agentThreadId: "agent", automationRunId: "run",
      input: [{ type: "text", text: "Fixture prompt" }],
    }),
  };
}

afterEach(() => vi.restoreAllMocks());

it.each(["before", "after"] as const)("revokes the grant once when the terminal arrives %s start returns", async (timing) => {
  const run = fixture();
  const terminal: AppServerNotification = {
    method: "turn/completed",
    params: { threadId, turnId, turn: { id: turnId, status: "completed", output: [] } },
  };
  run.startTurn.mockImplementation(async () => {
    expect(run.owner.findHeadlessAutomationForThread("codex", threadId)?.automationRunId).toBe("run");
    if (timing === "before") await run.owner.emitHeadlessAutomationLifecycle("codex", terminal);
    return { threadId, turnId };
  });
  await run.start();
  expect(run.routing.accepted).toHaveBeenCalledExactlyOnceWith(run.routing.route.mock.calls[0]![0], {
    backend: "codex", threadId, turnId,
  });
  expect(run.routing.accepted.mock.calls[0]![0]).toBe(run.routing.route.mock.calls[0]![0]);
  await run.owner.emitHeadlessAutomationLifecycle("codex", terminal);
  await run.owner.emitHeadlessAutomationLifecycle("codex", terminal);
  expect(run.order).toEqual([`bind:${threadId}`, "started", "revoke", "terminal"]);
  expect(run.owner.findHeadlessAutomationForThread("codex", threadId)).toBeUndefined();
  expect([...run.owner.runningTurns()]).toEqual([]);
});

it.each(["startThread", "startTurn"] as const)("revokes the grant when %s rejects", async (stage) => {
  const run = fixture();
  const failure = new Error("Contrived provider failure");
  run[stage].mockRejectedValueOnce(failure);
  await expect(run.start()).rejects.toBe(failure);
  expect(run.routing.accepted).not.toHaveBeenCalled();
  expect(run.revoke).toHaveBeenCalledTimes(1);
  expect([...run.owner.runningTurns()]).toEqual([]);
  expect(run.order).not.toContain("started");
});

it.each([
  ["interrupted", "turn/cancelled"],
  ["cancelled", "turn/cancelled"],
  ["completed", "turn/completed"],
] as const)("mirrors the provider's %s outcome even on turn/completed", async (status, expected) => {
  const run = fixture();
  await run.start();
  await run.owner.emitHeadlessAutomationLifecycle("codex", {
    method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status, output: [] } },
  });
  expect(run.outcomes).toEqual([expected]);
});

it("looks up the source Agent even when its worker runs on a different backend", async () => {
  const run = fixture();
  await run.owner.startAutomationHeadlessTurn({
    backend: "codex", agentBackend: "claude", agentThreadId: "agent", automationRunId: "run",
    cwd: "/work", input: [{ type: "text", text: "Fixture prompt" }],
  });
  expect(run.startTurn.mock.calls[0]?.[0]).toMatchObject({ sandbox: "danger-full-access", approvalPolicy: "never" });
  expect(run.startTurn.mock.calls[0]?.[0].model).toBeUndefined();
  expect(run.overlay).toHaveBeenCalledWith({ backend: "claude", threadId: "agent" });
});

it("keeps journaled inline turns available to the next owner without changing ordinary automation", async () => {
  const run = fixture();
  const request = { backend: "codex" as const, agentThreadId: "agent", automationRunId: "workflow",
    input: [{ type: "text" as const, text: "Review" }], persistWorkflowTurn: true as const };
  await run.owner.startAutomationHeadlessTurn(request);
  expect(run.startThread.mock.calls[0]![0]?.ephemeral).toBeFalsy();
});

it.each([{ model: "substitute" }, { model: "chosen", routedApiKeyId: "other" }])(
  "refuses a substituted conflict worker target before charging or starting %j", async routed => {
    const run = fixture();
    run.routing.route.mockResolvedValue(routed);
    const admitRecovery = vi.fn(async () => {});
    await expect(run.owner.startAutomationHeadlessTurn({
      backend: "codex", agentThreadId: "agent", automationRunId: "run", model: "chosen", cwd: "/repo",
      input: [{ type: "text", text: "Resolve conflict" }], factoryPin: { model: "chosen", worktreePath: "/repo", authorize: admitRecovery },
    })).rejects.toThrow(/recovery/i);
    expect(admitRecovery).not.toHaveBeenCalled();
    expect(run.startTurn).not.toHaveBeenCalled();
  },
);

it("admits one exact conflict target only after routing", async () => {
  const run = fixture();
  const admitRecovery = vi.fn(async () => {
    expect(run.routing.route).toHaveBeenCalledOnce();
    expect(run.startTurn).not.toHaveBeenCalled();
  });
  await run.owner.startAutomationHeadlessTurn({
    backend: "codex", agentThreadId: "agent", automationRunId: "run", model: "chosen", cwd: "/repo",
    input: [{ type: "text", text: "Resolve conflict" }], factoryPin: { model: "chosen", worktreePath: "/repo", authorize: admitRecovery },
  });
  expect(admitRecovery).toHaveBeenCalledOnce();
  expect(run.startTurn).toHaveBeenCalledWith(expect.objectContaining({ model: "chosen" }));
});

it.each(["medium", "high"])("binds a Terra resolver to the approved effort after routing (%s)", async effort => {
  const run = fixture();
  const model = "gpt-5.6-terra";
  run.routing.route.mockResolvedValue({ model, reasoningEffort: effort });
  const admitRecovery = vi.fn(async () => {});
  const pending = run.owner.startAutomationHeadlessTurn({
    backend: "codex", agentThreadId: "agent", automationRunId: "run", model, cwd: "/repo",
    input: [{ type: "text", text: "Resolve conflict" }], factoryPin: { model, worktreePath: "/repo", authorize: admitRecovery },
  });
  if (effort === "medium") {
    await pending;
    expect(run.startTurn).toHaveBeenCalledWith(expect.objectContaining({ model, reasoningEffort: "medium" }));
    expect(admitRecovery).toHaveBeenCalledOnce();
  } else {
    await expect(pending).rejects.toThrow(/effort/);
    expect(run.startTurn).not.toHaveBeenCalled();
    expect(admitRecovery).not.toHaveBeenCalled();
  }
});
