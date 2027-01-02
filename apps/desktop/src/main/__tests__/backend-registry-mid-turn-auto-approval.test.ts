import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { registryModules } from "../app-server/backend-registry-wiring";
import {
  createDeferred,
  createOverlayStoreMock,
  createTestDesktopBackendRegistry as createDesktopBackendRegistry,
  MockBackendClient,
  waitForCondition,
} from "./helpers/backend-registry-fixture";

type CommandApprovalParams = AppServerPendingRequestNotification["params"];

function commandApprovalParams(
  event: AgentEvent,
): CommandApprovalParams | undefined {
  return event.notification.method === "item/commandExecution/requestApproval"
    ? (event.notification as AppServerPendingRequestNotification).params
    : undefined;
}

describe("DesktopBackendRegistry mid-turn Full Access auto-approval", () => {
  it("sweeps already-pending routine Codex prompts, holds dangerous ones with midTurnHoldReason, clears hold reason on cancel, strips approvalSignals, and records audit count", async () => {
    const codexClient = new MockBackendClient({ threads: [] });
    const overlayStore = createOverlayStoreMock();
    const events: AgentEvent[] = [];
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
    });
    const unsubscribe = registry.onEvent((event) => {
      events.push(event);
    });

    try {
      const started = await registry.startThread({
        backend: "codex",
        executionMode: "default",
      });
      const threadId = started.threadId;

      const turn = await registry.startTurn({
        backend: "codex",
        threadId,
        input: [{ type: "text", text: "Run checks and clean up" }],
      });
      const turnId = turn.turnId ?? "turn-1";

      await codexClient.emit({
        method: "turn/started",
        params: { threadId, turn: { id: turnId, status: "inProgress" } },
      });

      const safePending = codexClient.emitRequest({
        method: "item/commandExecution/requestApproval",
        params: {
          threadId,
          turnId,
          itemId: "cmd-safe-1",
          requestId: "req-safe-1",
          command: "pnpm test",
        },
      });
      let dangerousSettled = false;
      const dangerousPending = codexClient
        .emitRequest({
          method: "item/commandExecution/requestApproval",
          params: {
            threadId,
            turnId,
            itemId: "cmd-danger-1",
            requestId: "req-danger-1",
            command: "rm -rf /tmp/build-cache",
          },
        })
        .then((result) => {
          dangerousSettled = true;
          return result;
        });
      let sandboxBypassSettled = false;
      const sandboxBypassPending = codexClient
        .emitRequest({
          method: "item/commandExecution/requestApproval",
          params: {
            threadId,
            turnId,
            itemId: "cmd-bypass-1",
            requestId: "req-bypass-1",
            command: "ls -la",
            bypassSandbox: true,
          },
        })
        .then((result) => {
          sandboxBypassSettled = true;
          return result;
        });

      await waitForCondition(
        () => events.filter((event) => commandApprovalParams(event) !== undefined).length === 3,
      );

      for (const event of events) {
        const params = commandApprovalParams(event);
        if (params) {
          expect(params.approvalSignals).toBeUndefined();
        }
      }

      const modeResult = await registry.setThreadExecutionMode({
        backend: "codex",
        threadId,
        executionMode: "full-access",
      });
      expect(modeResult.executionMode).toBe("full-access");
      expect(
        events.some((e) => e.notification.method === "thread/executionMode/queued"),
      ).toBe(true);

      await expect(safePending).resolves.toEqual({ decision: "accept" });
      expect(dangerousSettled).toBe(false);
      expect(sandboxBypassSettled).toBe(false);

      const heldRequestIds = events
        .map(commandApprovalParams)
        .filter((params): params is CommandApprovalParams =>
          params !== undefined && typeof params.midTurnHoldReason === "string",
        )
        .map((params) => params.requestId);
      expect(heldRequestIds).toEqual(
        expect.arrayContaining(["req-danger-1", "req-bypass-1"]),
      );

      const countBeforeSafeArrive = events.filter(
        (event) => commandApprovalParams(event) !== undefined,
      ).length;
      const arrivingSafe = await codexClient.emitRequest({
        method: "item/commandExecution/requestApproval",
        params: {
          threadId,
          turnId,
          itemId: "cmd-safe-2",
          requestId: "req-safe-2",
          command: "git status",
        },
      });
      expect(arrivingSafe).toEqual({ decision: "accept" });
      expect(
        events.filter((event) => commandApprovalParams(event) !== undefined).length,
      ).toBe(countBeforeSafeArrive);

      let arrivingDangerSettled = false;
      const arrivingDanger = codexClient
        .emitRequest({
          method: "item/commandExecution/requestApproval",
          params: {
            threadId,
            turnId,
            itemId: "cmd-danger-2",
            requestId: "req-danger-2",
            command: "git push --force origin main",
          },
        })
        .then((result) => {
          arrivingDangerSettled = true;
          return result;
        });
      await waitForCondition(() =>
        events.some((event) => commandApprovalParams(event)?.requestId === "req-danger-2"),
      );
      expect(arrivingDangerSettled).toBe(false);
      const arrivingDangerParams = events
        .map(commandApprovalParams)
        .find((params) => params?.requestId === "req-danger-2");
      expect(arrivingDangerParams?.midTurnHoldReason).toBeTruthy();

      // Cancel the queued Full Access switch -> stops auto-approval AND clears
      // stale `midTurnHoldReason` on held cards (Should-fix 5).
      const eventsBeforeCancel = events.length;
      await registry.setThreadExecutionMode({
        backend: "codex",
        threadId,
        executionMode: "default",
      });
      const republishedAfterCancel = events
        .slice(eventsBeforeCancel)
        .map(commandApprovalParams)
        .find((params) => params?.requestId === "req-danger-2");
      expect(republishedAfterCancel).toBeDefined();
      expect(republishedAfterCancel?.midTurnHoldReason).toBeUndefined();

      let afterCancelSettled = false;
      const afterCancel = codexClient
        .emitRequest({
          method: "item/commandExecution/requestApproval",
          params: {
            threadId,
            turnId,
            itemId: "cmd-after-cancel",
            requestId: "req-after-cancel",
            command: "git status",
          },
        })
        .then((result) => {
          afterCancelSettled = true;
          return result;
        });
      await waitForCondition(() =>
        events.some((event) => commandApprovalParams(event)?.requestId === "req-after-cancel"),
      );
      expect(afterCancelSettled).toBe(false);

      const transitions =
        (await overlayStore.getThreadOverlayState({ backend: "codex", threadId }))
          ?.permissionTransitionLog ?? [];
      const cancelled = transitions.find((entry) => entry.status === "cancelled");
      expect(cancelled?.note).toContain("Auto-approved 2 routine prompts");

      for (const requestId of ["req-danger-1", "req-bypass-1", "req-danger-2", "req-after-cancel"]) {
        await registry.submitServerRequest({
          backend: "codex",
          threadId,
          requestId,
          response: { decision: "decline" },
        });
      }
      await Promise.all([dangerousPending, sandboxBypassPending, arrivingDanger, afterCancel]);
    } finally {
      unsubscribe();
      await registry.close();
    }
  });

  it("never auto-approves a card left over from an earlier turn (Blocker 2) or raised during an in-flight uncleared steer (Blocker 3)", async () => {
    const codexClient = new MockBackendClient({
      threads: [],
      startTurnResults: [
        { threadId: "thread-1", turnId: "turn-1" },
        { threadId: "thread-1", turnId: "turn-2" },
      ],
    });
    const overlayStore = createOverlayStoreMock();
    const events: AgentEvent[] = [];
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
    });
    const unsubscribe = registry.onEvent((event) => {
      events.push(event);
    });

    try {
      const started = await registry.startThread({
        backend: "codex",
        executionMode: "default",
      });
      const threadId = started.threadId;

      // Turn 1: starts in plan mode and raises a routine card that outlives turn 1.
      const turn1 = await registry.startTurn({
        backend: "codex",
        threadId,
        input: [{ type: "text", text: "Plan work" }],
        collaborationMode: { mode: "plan", settings: { model: "gpt-5.4" } },
      });
      const turn1Id = turn1.turnId ?? "turn-1";
      await codexClient.emit({
        method: "turn/started",
        params: { threadId, turn: { id: turn1Id, status: "inProgress" } },
      });

      let staleSettled = false;
      const staleCard = codexClient
        .emitRequest({
          method: "item/commandExecution/requestApproval",
          params: {
            threadId,
            turnId: turn1Id,
            itemId: "cmd-stale",
            requestId: "req-stale-from-turn-1",
            command: "git status",
          },
        })
        .then((result) => {
          staleSettled = true;
          return result;
        });
      await waitForCondition(() =>
        events.some((e) => commandApprovalParams(e)?.requestId === "req-stale-from-turn-1"),
      );

      // End turn 1 normally (status: completed), leaving `req-stale-from-turn-1` open.
      await codexClient.emit({
        method: "turn/completed",
        params: { threadId, turnId: turn1Id, turn: { id: turn1Id, status: "completed", output: [] } },
      });

      // Turn 2: normal default turn. Flipping to Full Access must NOT approve the card from turn 1!
      const turn2 = await registry.startTurn({
        backend: "codex",
        threadId,
        input: [{ type: "text", text: "Execute now" }],
      });
      const turn2Id = turn2.turnId ?? "turn-2";
      await codexClient.emit({
        method: "turn/started",
        params: { threadId, turn: { id: turn2Id, status: "inProgress" } },
      });

      await registry.setThreadExecutionMode({
        backend: "codex",
        threadId,
        executionMode: "full-access",
      });
      expect(staleSettled).toBe(false);

      // Now test Blocker 3: deferred uncleared steer while Full Access is queued.
      // A prompt arriving BEFORE `steerTurn` resolves must already see the turn tainted!
      const steerGate = createDeferred<{ threadId: string; turnId: string }>();
      const originalSteer = codexClient.steerTurn.bind(codexClient);
      vi.spyOn(codexClient, "steerTurn").mockImplementationOnce(async () => {
        return await steerGate.promise;
      });
      const steerPromise = registry.steerTurn(
        {
          backend: "codex",
          threadId,
          expectedTurnId: turn2Id,
          requestId: "steer-req-1",
          input: [{ type: "text", text: "Uncleared contact steer" }],
        },
        { kind: "messaging" },
      );

      // While `steerTurn` is still awaiting `steerGate`, emit a routine approval card!
      let midSteerSettled = false;
      const midSteerCard = codexClient
        .emitRequest({
          method: "item/commandExecution/requestApproval",
          params: {
            threadId,
            turnId: turn2Id,
            itemId: "cmd-mid-steer",
            requestId: "req-mid-steer",
            command: "git status",
          },
        })
        .then((result) => {
          midSteerSettled = true;
          return result;
        });
      await waitForCondition(() =>
        events.some((e) => commandApprovalParams(e)?.requestId === "req-mid-steer"),
      );
      expect(midSteerSettled).toBe(false);

      // Even if the steer fails, the turn remains tainted!
      steerGate.reject(new Error("steer failed"));
      await expect(steerPromise).rejects.toThrow("steer failed");
      vi.spyOn(codexClient, "steerTurn").mockImplementation(originalSteer);

      let postFailedSteerSettled = false;
      const postFailedSteerCard = codexClient
        .emitRequest({
          method: "item/commandExecution/requestApproval",
          params: {
            threadId,
            turnId: turn2Id,
            itemId: "cmd-post-steer-fail",
            requestId: "req-post-steer-fail",
            command: "pnpm test",
          },
        })
        .then((result) => {
          postFailedSteerSettled = true;
          return result;
        });
      await waitForCondition(() =>
        events.some((e) => commandApprovalParams(e)?.requestId === "req-post-steer-fail"),
      );
      expect(postFailedSteerSettled).toBe(false);

      for (const requestId of ["req-stale-from-turn-1", "req-mid-steer", "req-post-steer-fail"]) {
        await registry.submitServerRequest({
          backend: "codex",
          threadId,
          requestId,
          response: { decision: "decline" },
        });
      }
      await Promise.all([staleCard, midSteerCard, postFailedSteerCard]);
    } finally {
      unsubscribe();
      await registry.close();
    }
  });

  it("Claude one-shot live Full Access switch sweeps routine prompts on normal turns and refuses on plan turns", async () => {
    const overlayStore = createOverlayStoreMock();
    const events: AgentEvent[] = [];
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore,
      claudeBackendOptions: {
        inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in" }),
      },
    });
    const unsubscribe = registry.onEvent((event) => {
      events.push(event);
    });
    const claude = registry["claudeBackend"];
    let appliedMode: "default" | "auto" | "full-access" = "default";
    let liveMode: "default" | "plan" | "bypassPermissions" = "default";
    vi.spyOn(claude, "executionMode").mockImplementation(async () => appliedMode);
    vi.spyOn(claude, "livePermissionMode").mockImplementation(() => liveMode);
    vi.spyOn(claude, "setExecutionMode").mockImplementation(async (_id, mode) => {
      appliedMode = mode;
      if (mode === "full-access") liveMode = "bypassPermissions";
    });
    const handleServerRequest = (
      registry as unknown as {
        handleServerRequest: (
          backend: "claude",
          request: AppServerPendingRequestNotification,
        ) => Promise<unknown>;
      }
    ).handleServerRequest.bind(registry);

    try {
      const threadId = "claude-thread-1";
      // Mark turn active on Claude via turn/started
      await (registry as unknown as { emit: (event: AgentEvent) => Promise<void> }).emit({
        backend: "claude",
        notification: {
          method: "turn/started",
          params: { threadId, turn: { id: "claude-turn-1", status: "inProgress" } },
        },
      });
      registry["context"].turnState.registerTurn({
        backend: "claude",
        threadId,
        turnId: "claude-turn-1",
      });

      // Normal turn: routine pending prompt is swept on live switch to Full Access!
      const routine = handleServerRequest("claude", {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId,
          turnId: "claude-turn-1",
          itemId: "c1",
          requestId: "claude-safe-1",
          command: "pnpm test",
        },
      });
      let riskySettled = false;
      const risky = handleServerRequest("claude", {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId,
          turnId: "claude-turn-1",
          itemId: "c2",
          requestId: "claude-danger-1",
          command: "rm -rf /tmp/foo",
        },
      }).then((result) => {
        riskySettled = true;
        return result;
      });
      await waitForCondition(
        () => events.filter((e) => commandApprovalParams(e)?.requestId?.startsWith("claude-")).length === 2,
      );

      await registry.setThreadExecutionMode({
        backend: "claude",
        threadId,
        executionMode: "full-access",
      });
      await expect(routine).resolves.toEqual({ decision: "accept" });
      expect(riskySettled).toBe(false);

      await registry.submitServerRequest({
        backend: "claude",
        threadId,
        requestId: "claude-danger-1",
        response: { decision: "decline" },
      });
      await risky;

      // Plan turn: even though setExecutionMode overwrites liveMode to bypassPermissions,
      // capturing `wasPlanTurn` beforehand prevents sweeping the plan turn's pending prompt!
      appliedMode = "default";
      liveMode = "plan";
      let planSettled = false;
      const planPrompt = handleServerRequest("claude", {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId,
          turnId: "claude-turn-1",
          itemId: "c3",
          requestId: "claude-plan-1",
          command: "git status",
        },
      }).then((result) => {
        planSettled = true;
        return result;
      });
      await waitForCondition(() =>
        events.some((e) => commandApprovalParams(e)?.requestId === "claude-plan-1"),
      );

      await registry.setThreadExecutionMode({
        backend: "claude",
        threadId,
        executionMode: "full-access",
      });
      expect(planSettled).toBe(false);

      await registry.submitServerRequest({
        backend: "claude",
        threadId,
        requestId: "claude-plan-1",
        response: { decision: "decline" },
      });
      await planPrompt;
      registry["context"].turnState.unregisterTurn({
        backend: "claude",
        threadId,
        turnId: "claude-turn-1",
      });
    } finally {
      unsubscribe();
      await registry.close();
    }
  });

  it("holds cards missing a turnId (idle prompts) and gates Codex sub-agent cards by their origin turn", async () => {
    const codexClient = new MockBackendClient({
      threads: [],
      startTurnResults: [
        { threadId: "thread-1", turnId: "turn-1" },
        { threadId: "thread-1", turnId: "turn-2" },
      ],
    });
    const overlayStore = createOverlayStoreMock();
    const events: AgentEvent[] = [];
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
    });
    const unsubscribe = registry.onEvent((event) => {
      events.push(event);
    });

    try {
      const started = await registry.startThread({
        backend: "codex",
        executionMode: "default",
      });
      const ownerThreadId = started.threadId;

      // 1. An idle card with no `turnId` sits open before Turn 1 starts.
      let idleMissingTurnSettled = false;
      const idleMissingTurnCard = codexClient
        .emitRequest({
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: ownerThreadId,
            itemId: "cmd-missing-turn",
            requestId: "req-missing-turn-id",
            command: "git status",
          },
        })
        .then((res) => {
          idleMissingTurnSettled = true;
          return res;
        });
      await waitForCondition(() =>
        events.some((e) => commandApprovalParams(e)?.requestId === "req-missing-turn-id"),
      );

      // 2. Turn 1 is tainted by an uncleared messaging contact and spawns worker-stale.
      const turn1 = await registry.startTurn(
        {
          backend: "codex",
          threadId: ownerThreadId,
          input: [{ type: "text", text: "Turn 1 from uncleared contact" }],
          messageOrigin: { kind: "messaging" },
        },
        "messaging",
      );
      const turn1Id = turn1.turnId ?? "turn-1";
      await codexClient.emit({
        method: "turn/started",
        params: { threadId: ownerThreadId, turn: { id: turn1Id, status: "inProgress" } },
      });

      const staleWorkerId = "worker-from-tainted-turn-1";
      registryModules(registry).subAgentMonitorService.setCodexNativeSubAgentParent(
        staleWorkerId,
        ownerThreadId,
      );
      await codexClient.emit({
        method: "turn/started",
        params: { threadId: staleWorkerId, turn: { id: "worker-turn-1", status: "inProgress" } },
      });

      // Unknown-origin worker linked while owner is idle (after Turn 1 ends, before Turn 2 starts).
      await codexClient.emit({
        method: "turn/completed",
        params: { threadId: ownerThreadId, turnId: turn1Id, turn: { id: turn1Id, status: "completed", output: [] } },
      });
      const unknownOriginWorkerId = "worker-unknown-origin";
      registryModules(registry).subAgentMonitorService.setCodexNativeSubAgentParent(
        unknownOriginWorkerId,
        ownerThreadId,
      );
      await codexClient.emit({
        method: "turn/started",
        params: { threadId: unknownOriginWorkerId, turn: { id: "worker-turn-unknown", status: "inProgress" } },
      });

      // 3. Turn 2 is clean and spawns worker-clean.
      const turn2 = await registry.startTurn({
        backend: "codex",
        threadId: ownerThreadId,
        input: [{ type: "text", text: "Clean turn 2" }],
      });
      const turn2Id = turn2.turnId ?? "turn-2";
      await codexClient.emit({
        method: "turn/started",
        params: { threadId: ownerThreadId, turn: { id: turn2Id, status: "inProgress" } },
      });

      const cleanWorkerId = "worker-from-clean-turn-2";
      registryModules(registry).subAgentMonitorService.setCodexNativeSubAgentParent(
        cleanWorkerId,
        ownerThreadId,
      );
      await codexClient.emit({
        method: "turn/started",
        params: { threadId: cleanWorkerId, turn: { id: "worker-turn-2", status: "inProgress" } },
      });

      // Pending routine card from cleanWorkerId (routed with turnId: null) BEFORE queuing Full Access.
      let cleanPendingSettled = false;
      const cleanPendingCard = codexClient
        .emitRequest({
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: cleanWorkerId,
            turnId: "worker-turn-2",
            itemId: "cmd-worker-clean-pending",
            requestId: "req-worker-clean-pending",
            command: "git status",
          },
        })
        .then((res) => {
          cleanPendingSettled = true;
          return res;
        });
      await waitForCondition(() =>
        events.some((e) => commandApprovalParams(e)?.requestId === "req-worker-clean-pending"),
      );

      // Queue Full Access mid-turn on Turn 2!
      await registry.setThreadExecutionMode({
        backend: "codex",
        threadId: ownerThreadId,
        executionMode: "full-access",
      });

      // Clean worker's pending card MUST be swept and approved even though routed turnId is null.
      await expect(cleanPendingCard).resolves.toEqual({ decision: "accept" });
      expect(cleanPendingSettled).toBe(true);

      // Idle card with missing turnId MUST NOT be auto-approved!
      expect(idleMissingTurnSettled).toBe(false);

      // Arriving routine card from cleanWorkerId MUST also auto-approve!
      const cleanArriving = await codexClient.emitRequest({
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: cleanWorkerId,
          turnId: "worker-turn-2",
          itemId: "cmd-worker-clean-arriving",
          requestId: "req-worker-clean-arriving",
          command: "pnpm test",
        },
      });
      expect(cleanArriving).toEqual({ decision: "accept" });

      // Arriving routine card from staleWorkerId (spawned in tainted Turn 1) MUST hold!
      let staleWorkerSettled = false;
      const staleWorkerCard = codexClient
        .emitRequest({
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: staleWorkerId,
            turnId: "worker-turn-1",
            itemId: "cmd-worker-stale",
            requestId: "req-worker-stale",
            command: "git status",
          },
        })
        .then((res) => {
          staleWorkerSettled = true;
          return res;
        });
      await waitForCondition(() =>
        events.some((e) => commandApprovalParams(e)?.requestId === "req-worker-stale"),
      );
      expect(staleWorkerSettled).toBe(false);

      // Arriving routine card from unknownOriginWorkerId (linked while idle) MUST hold!
      let unknownWorkerSettled = false;
      const unknownWorkerCard = codexClient
        .emitRequest({
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: unknownOriginWorkerId,
            turnId: "worker-turn-unknown",
            itemId: "cmd-worker-unknown",
            requestId: "req-worker-unknown",
            command: "git status",
          },
        })
        .then((res) => {
          unknownWorkerSettled = true;
          return res;
        });
      await waitForCondition(() =>
        events.some((e) => commandApprovalParams(e)?.requestId === "req-worker-unknown"),
      );
      expect(unknownWorkerSettled).toBe(false);

      // Clean up held cards.
      for (const reqId of ["req-missing-turn-id", "req-worker-stale", "req-worker-unknown"]) {
        await registry.submitServerRequest({
          backend: "codex",
          threadId: ownerThreadId,
          requestId: reqId,
          response: { decision: "decline" },
        });
      }
      await expect(idleMissingTurnCard).resolves.toEqual({ decision: "decline" });
      await expect(staleWorkerCard).resolves.toEqual({ decision: "decline" });
      await expect(unknownWorkerCard).resolves.toEqual({ decision: "decline" });
    } finally {
      unsubscribe();
      await registry.close();
    }
  });

  it("clears midTurnHoldReason when replacing queued Full Access with Auto and records autoApprovedCount on idle cancel (Review #1 & #6)", async () => {
    const codexClient = new MockBackendClient({ threads: [] });
    const overlayStore = createOverlayStoreMock();
    const events: AgentEvent[] = [];
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
    });
    const unsubscribe = registry.onEvent((event) => {
      events.push(event);
    });

    try {
      const started = await registry.startThread({
        backend: "codex",
        executionMode: "default",
      });
      const threadId = started.threadId;
      const turn = await registry.startTurn({
        backend: "codex",
        threadId,
        input: [{ type: "text", text: "Queue Full Access then switch to Auto" }],
      });
      const turnId = turn.turnId ?? "turn-1";
      await codexClient.emit({
        method: "turn/started",
        params: { threadId, turn: { id: turnId, status: "inProgress" } },
      });

      const riskyCard = codexClient.emitRequest({
        method: "item/commandExecution/requestApproval",
        params: {
          threadId,
          turnId,
          itemId: "cmd-risky-replace",
          requestId: "req-risky-replace",
          command: "rm -rf dist",
        },
      });
      await waitForCondition(() =>
        events.some((e) => commandApprovalParams(e)?.requestId === "req-risky-replace"),
      );

      // Queue Full Access -> risky card gets midTurnHoldReason; routine prompt auto-approves.
      await registry.setThreadExecutionMode({
        backend: "codex",
        threadId,
        executionMode: "full-access",
      });
      await waitForCondition(() =>
        events.some(
          (e) =>
            commandApprovalParams(e)?.requestId === "req-risky-replace"
            && typeof commandApprovalParams(e)?.midTurnHoldReason === "string",
        ),
      );
      const routineRes = await codexClient.emitRequest({
        method: "item/commandExecution/requestApproval",
        params: {
          threadId,
          turnId,
          itemId: "cmd-routine-replace",
          requestId: "req-routine-replace",
          command: "git status",
        },
      });
      expect(routineRes).toEqual({ decision: "accept" });

      // Replace queued Full Access with queued Auto (without cancelling back to Default).
      events.length = 0;
      await registry.setThreadExecutionMode({
        backend: "codex",
        threadId,
        executionMode: "auto",
      });
      // Stale midTurnHoldReason MUST be cleared and republished!
      await waitForCondition(() =>
        events.some(
          (e) =>
            commandApprovalParams(e)?.requestId === "req-risky-replace"
            && commandApprovalParams(e)?.midTurnHoldReason === undefined,
        ),
      );

      // Complete turn and apply an idle mode change while queue flush fails once or is cancelled via idle apply.
      await registry.submitServerRequest({
        backend: "codex",
        threadId,
        requestId: "req-risky-replace",
        response: { decision: "decline" },
      });
      await expect(riskyCard).resolves.toEqual({ decision: "decline" });
      await codexClient.emit({
        method: "turn/completed",
        params: { threadId, turnId, turn: { id: turnId, status: "completed", output: [] } },
      });
      await waitForCondition(() =>
        events.some((e) => e.notification.method === "thread/executionMode/queueCleared"),
      );
      const transitions =
        (await overlayStore.getThreadOverlayState({ backend: "codex", threadId }))
          ?.permissionTransitionLog ?? [];
      expect(
        transitions.some(
          (t) => t.status === "cancelled" && t.note?.includes("Auto-approved 1 routine prompt"),
        ),
      ).toBe(true);
    } finally {
      unsubscribe();
      await registry.close();
    }
  });

  it("real-registry DST: arbitrary interleavings of queue, cancel, arrivals, in-flight steers, plan turns, sub-agents, missing turnIds, and turns preserve every invariant", async () => {
    type Step =
      | { type: "queue" }
      | { type: "cancel" }
      | { type: "arrive"; risky: boolean }
      | { type: "arrive_missing_turn_id" }
      | { type: "arrive_sub_agent"; risky: boolean; staleOrigin: boolean }
      | { type: "operator_decline_oldest" }
      | { type: "in_flight_taint_steer"; steerSucceeds: boolean }
      | { type: "next_turn"; isPlanTurn: boolean };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.constant({ type: "queue" as const }),
      fc.constant({ type: "cancel" as const }),
      fc.record({ type: fc.constant("arrive" as const), risky: fc.boolean() }),
      fc.constant({ type: "arrive_missing_turn_id" as const }),
      fc.record({
        type: fc.constant("arrive_sub_agent" as const),
        risky: fc.boolean(),
        staleOrigin: fc.boolean(),
      }),
      fc.constant({ type: "operator_decline_oldest" as const }),
      fc.record({
        type: fc.constant("in_flight_taint_steer" as const),
        steerSucceeds: fc.boolean(),
      }),
      fc.record({
        type: fc.constant("next_turn" as const),
        isPlanTurn: fc.boolean(),
      }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 6, maxLength: 18 }), async (steps) => {
        const codexClient = new MockBackendClient({
          threads: [],
          startTurnResults: Array.from({ length: 25 }, (_, i) => ({
            threadId: "thread-1",
            turnId: `turn-${i + 1}`,
          })),
        });
        const overlayStore = createOverlayStoreMock();
        const events: AgentEvent[] = [];
        const registry = createDesktopBackendRegistry({ codexClient, overlayStore });
        const unsub = registry.onEvent((e) => {
          events.push(e);
        });
        const originalSteer = codexClient.steerTurn.bind(codexClient);
        try {
          const started = await registry.startThread({ backend: "codex", executionMode: "default" });
          const threadId = started.threadId;

          // Pre-create one stale-origin worker linked while the owner is idle (unknown origin).
          const staleWorkerId = "dst-stale-worker";
          registryModules(registry).subAgentMonitorService.setCodexNativeSubAgentParent(
            staleWorkerId,
            threadId,
          );
          await codexClient.emit({
            method: "turn/started",
            params: { threadId: staleWorkerId, turn: { id: "dst-stale-worker-turn", status: "inProgress" } },
          });

          let turnCounter = 1;
          let currentTurnId = (await registry.startTurn({
            backend: "codex",
            threadId,
            input: [{ type: "text", text: "Turn 1" }],
          })).turnId ?? "turn-1";
          await codexClient.emit({
            method: "turn/started",
            params: { threadId, turn: { id: currentTurnId, status: "inProgress" } },
          });

          let reqCounter = 0;
          let workerCounter = 0;
          let queued = false;
          let tainted = false;
          let isPlanTurn = false;
          type TrackedCard = {
            requestId: string;
            risky: boolean;
            turnId: string | undefined;
            subAgentOriginTurnId?: string;
            subAgentKnownOrigin?: boolean;
            outcome?: unknown;
            promise: Promise<unknown>;
          };
          const openCards: TrackedCard[] = [];

          const isCardEligibleNow = (card: TrackedCard): boolean => {
            if (!queued || tainted || isPlanTurn || card.risky) return false;
            if (card.subAgentKnownOrigin !== undefined) {
              return card.subAgentKnownOrigin && card.subAgentOriginTurnId === currentTurnId;
            }
            return card.turnId !== undefined && card.turnId === currentTurnId;
          };

          for (const step of steps) {
            if (step.type === "queue") {
              await registry.setThreadExecutionMode({ backend: "codex", threadId, executionMode: "full-access" });
              queued = true;
              // Allow swept cards to settle
              await Promise.resolve();
              await Promise.resolve();
              for (const card of [...openCards]) {
                if (isCardEligibleNow(card)) {
                  // Must actually be swept and approved — a no-op sweep fails here!
                  await expect(card.promise).resolves.toEqual({ decision: "accept" });
                  expect(card.outcome).toEqual({ decision: "accept" });
                  openCards.splice(openCards.indexOf(card), 1);
                } else {
                  expect(card.outcome).toBeUndefined();
                }
              }
            } else if (step.type === "cancel") {
              if (queued) {
                await registry.setThreadExecutionMode({ backend: "codex", threadId, executionMode: "default" });
                queued = false;
              }
            } else if (step.type === "in_flight_taint_steer") {
              reqCounter += 1;
              const steerGate = createDeferred<{ threadId: string; turnId: string }>();
              vi.spyOn(codexClient, "steerTurn").mockImplementationOnce(async () => await steerGate.promise);
              const steerPromise = registry.steerTurn(
                {
                  backend: "codex",
                  threadId,
                  expectedTurnId: currentTurnId,
                  requestId: `dst-steer-${reqCounter}`,
                  input: [{ type: "text", text: "uncleared steer" }],
                },
                { kind: "messaging" },
              );
              tainted = true;

              // Emit a routine card WHILE the uncleared steer is still in flight — must hold!
              reqCounter += 1;
              const inFlightReqId = `dst-mid-steer-req-${reqCounter}`;
              const card: TrackedCard = {
                requestId: inFlightReqId,
                risky: false,
                turnId: currentTurnId,
                promise: Promise.resolve(),
              };
              const p = codexClient
                .emitRequest({
                  method: "item/commandExecution/requestApproval",
                  params: {
                    threadId,
                    turnId: currentTurnId,
                    itemId: `item-${reqCounter}`,
                    requestId: inFlightReqId,
                    command: "git status",
                  },
                })
                .then((res) => {
                  card.outcome = res;
                  return res;
                });
              card.promise = p;
              await Promise.resolve();
              await Promise.resolve();
              expect(card.outcome).toBeUndefined();
              openCards.push(card);

              if (step.steerSucceeds) {
                steerGate.resolve({ threadId, turnId: currentTurnId });
                await steerPromise;
              } else {
                steerGate.reject(new Error("dst steer rejected"));
                await expect(steerPromise).rejects.toThrow("dst steer rejected");
              }
              vi.spyOn(codexClient, "steerTurn").mockImplementation(originalSteer);
            } else if (step.type === "arrive") {
              reqCounter += 1;
              const requestId = `dst-req-${reqCounter}`;
              const card: TrackedCard = {
                requestId,
                risky: step.risky,
                turnId: currentTurnId,
                promise: Promise.resolve(),
              };
              const p = codexClient
                .emitRequest({
                  method: "item/commandExecution/requestApproval",
                  params: {
                    threadId,
                    turnId: currentTurnId,
                    itemId: `item-${reqCounter}`,
                    requestId,
                    command: step.risky ? "rm -rf /tmp/dst-danger" : "git status",
                  },
                })
                .then((res) => {
                  card.outcome = res;
                  return res;
                });
              card.promise = p;
              await Promise.resolve();
              await Promise.resolve();
              if (isCardEligibleNow(card)) {
                await expect(p).resolves.toEqual({ decision: "accept" });
              } else {
                expect(card.outcome).toBeUndefined();
                openCards.push(card);
              }
            } else if (step.type === "arrive_missing_turn_id") {
              reqCounter += 1;
              const requestId = `dst-missing-turn-${reqCounter}`;
              const card: TrackedCard = {
                requestId,
                risky: false,
                turnId: undefined,
                promise: Promise.resolve(),
              };
              const p = codexClient
                .emitRequest({
                  method: "item/commandExecution/requestApproval",
                  params: {
                    threadId,
                    itemId: `item-${reqCounter}`,
                    requestId,
                    command: "git status",
                  },
                })
                .then((res) => {
                  card.outcome = res;
                  return res;
                });
              card.promise = p;
              await Promise.resolve();
              await Promise.resolve();
              // A card with missing turnId must NEVER auto-approve!
              expect(card.outcome).toBeUndefined();
              openCards.push(card);
            } else if (step.type === "arrive_sub_agent") {
              reqCounter += 1;
              const requestId = `dst-worker-req-${reqCounter}`;
              let targetWorkerId = staleWorkerId;
              let workerTurnId = "dst-stale-worker-turn";
              let knownOrigin = false;
              let originTurnId: string | undefined;
              if (!step.staleOrigin) {
                workerCounter += 1;
                targetWorkerId = `dst-clean-worker-${workerCounter}`;
                workerTurnId = `dst-clean-worker-turn-${workerCounter}`;
                registryModules(registry).subAgentMonitorService.setCodexNativeSubAgentParent(
                  targetWorkerId,
                  threadId,
                );
                await codexClient.emit({
                  method: "turn/started",
                  params: { threadId: targetWorkerId, turn: { id: workerTurnId, status: "inProgress" } },
                });
                knownOrigin = true;
                originTurnId = currentTurnId;
              }
              const card: TrackedCard = {
                requestId,
                risky: step.risky,
                turnId: undefined,
                subAgentKnownOrigin: knownOrigin,
                subAgentOriginTurnId: originTurnId,
                promise: Promise.resolve(),
              };
              const p = codexClient
                .emitRequest({
                  method: "item/commandExecution/requestApproval",
                  params: {
                    threadId: targetWorkerId,
                    turnId: workerTurnId,
                    itemId: `item-${reqCounter}`,
                    requestId,
                    command: step.risky ? "rm -rf /tmp/dst-worker-danger" : "git status",
                  },
                })
                .then((res) => {
                  card.outcome = res;
                  return res;
                });
              card.promise = p;
              await Promise.resolve();
              await Promise.resolve();
              if (isCardEligibleNow(card)) {
                await expect(p).resolves.toEqual({ decision: "accept" });
              } else {
                expect(card.outcome).toBeUndefined();
                openCards.push(card);
              }
            } else if (step.type === "operator_decline_oldest") {
              const card = openCards.shift();
              if (card) {
                await registry.submitServerRequest({
                  backend: "codex",
                  threadId,
                  requestId: card.requestId,
                  response: { decision: "decline" },
                });
                await expect(card.promise).resolves.toEqual({ decision: "decline" });
              }
            } else if (step.type === "next_turn") {
              await codexClient.emit({
                method: "turn/completed",
                params: { threadId, turnId: currentTurnId, turn: { id: currentTurnId, status: "completed", output: [] } },
              });
              // Flushing at turn end applies queued full-access; reset thread back to default
              // so the next turn exercises queuing again while leaving any open cards from earlier turns!
              if (queued) {
                queued = false;
                await registry.setThreadExecutionMode({ backend: "codex", threadId, executionMode: "default" });
              }
              turnCounter += 1;
              tainted = false;
              isPlanTurn = step.isPlanTurn;
              currentTurnId = (await registry.startTurn({
                backend: "codex",
                threadId,
                collaborationMode: step.isPlanTurn ? { mode: "plan" } : { mode: "default" },
                input: [{ type: "text", text: `Turn ${turnCounter}` }],
              })).turnId ?? `turn-${turnCounter}`;
              await codexClient.emit({
                method: "turn/started",
                params: { threadId, turn: { id: currentTurnId, status: "inProgress" } },
              });
            }
          }

          for (const card of openCards) {
            await registry.submitServerRequest({
              backend: "codex",
              threadId,
              requestId: card.requestId,
              response: { decision: "decline" },
            });
            await card.promise;
          }
        } finally {
          unsub();
          await registry.close();
        }
      }),
      { numRuns: 25 },
    );
  });
});
