import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DurableTurnRequestService } from "@pwragent/owner-core/durable-turn-request-service";
import { FactoryAdmission, type FactoryAdmissionPorts, type FactoryAdmissionRow } from "@pwragent/owner-core/factory-admission";
import { ProviderAutomationRestrictedError } from "@pwragent/owner-core/provider-automation-policy";
import {
  canonicalDurableSteerRequest,
  canonicalDurableTurnRequest,
} from "@pwragent/shared/durable-turn-request";
import type {
  SubmitDurableSteerRequest,
  SubmitDurableTurnRequest,
} from "@pwragent/shared/contracts/durable-turn-requests";
import type {
  PwrAgentThreadOrchestrationRequest,
  PwrAgentThreadOrchestrationResponse,
} from "@pwragent/shared/contracts/thread-orchestration-tools";
import {
  PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
  resolveDurableFederationCallerOrigin,
} from "@pwragent/shared/provider-automation-policy";
import { PwrAgentFederatedThreadMessageError } from "../agent-tools/pwragent-thread-orchestration-agent-tools";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { createRegistryAutoCompactionMonitor } from "../app-server/thread-auto-compaction-monitor";
import { FACTORY_ADMISSION_CALLER_SCOPE } from "../factory/factory-admission-runtime";
import { ScheduledThreadActionService } from "../scheduled-actions/scheduled-thread-action-service";
import { createAntigravityAutomationPolicyRule } from "../acp/antigravity-automation-policy";
import {
  clearProviderAutomationConditionalRulesForTests,
  registerProviderAutomationConditionalRule,
} from "../settings/provider-automation-policy-rules";
import {
  assertDesktopProviderAutomationAllowed,
  evaluateDesktopProviderAutomationPolicy,
  setProviderAutomationGlobalDefaultResolver,
  setProviderAutomationPoliciesResolver,
} from "../settings/provider-automation-policy-service";
import { SqliteDurableTurnRequestStore } from "../storage/durable-turn-request-store";
import { ScheduledThreadActionStore } from "../storage/scheduled-thread-action-store";
import { ReviewAutoFixDispatcher } from "../thread-reviews/review-auto-fix";
import {
  createOverlayStoreMock,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";
import { openInMemoryStateDb } from "./sqlite-test-utils";

afterEach(() => {
  clearProviderAutomationConditionalRulesForTests();
  setProviderAutomationGlobalDefaultResolver(undefined);
  setProviderAutomationPoliciesResolver(undefined);
});

const OWNER_ID = "inst-owner-1";
const REMOTE_ID = "inst-peer-2";
const NOW = 1_800_000_000_000;

function makeDurableScope(callerScope: string): string {
  return JSON.stringify(["federation", REMOTE_ID, callerScope]);
}

function signTurnSubmission(id: string): SubmitDurableTurnRequest {
  const base: SubmitDurableTurnRequest = {
    clientRequest: {
      version: 1,
      id,
      createdAt: NOW,
      payloadHash: "0".repeat(64),
    },
    request: {
      backend: "codex",
      threadId: "thread-1",
      input: [{ type: "text", text: "Run factory builder task" }],
    },
  };
  const hash = createHash("sha256")
    .update(canonicalDurableTurnRequest(OWNER_ID, base))
    .digest("hex");
  return {
    ...base,
    clientRequest: { ...base.clientRequest, payloadHash: hash },
  };
}

function signSteerSubmission(id: string): SubmitDurableSteerRequest {
  const base: SubmitDurableSteerRequest = {
    clientRequest: {
      version: 1,
      id,
      createdAt: NOW,
      payloadHash: "0".repeat(64),
    },
    request: {
      backend: "codex",
      threadId: "thread-1",
      expectedTurnId: "turn-active-1",
      input: [{ type: "text", text: "Steer factory builder task" }],
    },
  };
  const hash = createHash("sha256")
    .update(canonicalDurableSteerRequest(OWNER_ID, base))
    .digest("hex");
  return {
    ...base,
    clientRequest: { ...base.clientRequest, payloadHash: hash },
  };
}

describe("PWR-270 runtime integration & review-finding regressions", () => {
  it("rejects durable turn and steer requests under factory-admission-v1 BEFORE claim (no stuck uncertain receipt)", async () => {
    const unregister = registerProviderAutomationConditionalRule("codex", () => ({
      decision: "require_human_dispatch",
      ruleId: "test-codex-restricted",
      reason: "Codex requires direct operator dispatch.",
    }));
    const db = openInMemoryStateDb();
    try {
      const storage = new SqliteDurableTurnRequestStore(db);
      const dispatch = vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "thread-1",
        turnId: "turn-1",
      }));
      const steer = vi.fn(async () => ({
        ok: true as const,
        backend: "codex" as const,
        threadId: "thread-1",
        turnId: "turn-active-1",
        requestId: "req-1",
        disposition: "steered" as const,
      }));
      const service = new DurableTurnRequestService({
        storage,
        ownerInstanceId: OWNER_ID,
        now: () => NOW,
        authorize: async () => {},
        admitTurn: async (request, scope) => {
          const callerScope = (JSON.parse(scope) as string[])[2];
          assertDesktopProviderAutomationAllowed({
            provider: request.backend,
            callerOrigin: resolveDurableFederationCallerOrigin({
              callerScope,
              messageOrigin: request.messageOrigin,
            }),
          });
        },
        admitSteer: async (request, scope) => {
          const callerScope = (JSON.parse(scope) as string[])[2];
          assertDesktopProviderAutomationAllowed({
            provider: request.backend,
            callerOrigin: resolveDurableFederationCallerOrigin({ callerScope }),
          });
        },
        dispatch,
        steer,
      });

      const factoryScope = makeDurableScope(FACTORY_ADMISSION_CALLER_SCOPE);
      const turnSubmission = signTurnSubmission("11111111-1111-4111-8111-111111111111");
      await expect(
        service.submit(factoryScope, turnSubmission),
      ).rejects.toMatchObject({
        name: "ProviderAutomationRestrictedError",
        code: PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
      });
      expect(dispatch).not.toHaveBeenCalled();
      // Pre-claim rejection must NOT persist a stuck uncertain durable receipt.
      expect(
        await service.get(factoryScope, {
          id: turnSubmission.clientRequest.id,
          backend: "codex",
          threadId: "thread-1",
        }),
      ).toBeNull();

      const steerSubmission = signSteerSubmission("22222222-2222-4222-8222-222222222222");
      await expect(
        service.submitSteer(factoryScope, steerSubmission),
      ).rejects.toMatchObject({
        name: "ProviderAutomationRestrictedError",
        code: PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
      });
      expect(steer).not.toHaveBeenCalled();
      expect(
        await service.getSteer(factoryScope, {
          id: steerSubmission.clientRequest.id,
          backend: "codex",
          threadId: "thread-1",
        }),
      ).toBeNull();
    } finally {
      unregister();
      db.close();
    }
  });

  it("cleanly rejects FactoryAdmission and releases CPU checkout on provider_automation_restricted", async () => {
    const owner = {
      instanceId: OWNER_ID,
      machineId: "mach_00000000-0000-4000-8000-000000000001",
    };
    const subject = {
      projectKey: "directory:/fixture",
      issueId: "00000000-1234-4123-9876-000000000270",
    };
    let row: FactoryAdmissionRow | undefined;
    const release = vi.fn(async () => true);
    const ports: FactoryAdmissionPorts = {
      now: () => NOW,
      owner: () => owner,
      project: async () => true,
      resource: () => "cpu",
      probe: async () => ({
        machineId: owner.machineId,
        platform: "darwin",
        virtualMachine: false,
        sampledAt: NOW,
      }),
      store: {
        read: () => row,
        insert: (next) => {
          row = next;
          return true;
        },
        update: (_prev, next) => {
          row = next;
        },
      },
      acquire: async () => "granted",
      release,
      capacity: async () => null,
      receipt: async () => null,
      stop: async () => {},
      submit: async () => {
        throw new ProviderAutomationRestrictedError({
          provider: "codex",
          callerOrigin: "factory",
          decision: "require_human_dispatch",
          configuredMode: "require_human_dispatch",
          source: "operator_override",
          reason: "Codex requires direct operator dispatch.",
        });
      },
    };

    const admission = new FactoryAdmission(ports);
    await admission.command({
      action: "arm",
      ...subject,
      owner,
      repository: "pwrdrvr/PwrAgnt",
      platform: "darwin",
      requiresE2eVm: false,
      brief: "Build feature",
      target: { ...owner, threadId: "thread-1", worktreePath: "/fixture-wt" },
    });
    const dispatched = await admission.command({
      action: "dispatch",
      ...subject,
      brief: "Build feature",
    });

    expect(dispatched.blocker).toBeUndefined();
    expect(dispatched.row.phase).toBe("terminal");
    expect(dispatched.row.outcome).toBe("rejected");
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("redirects handoff_task through the 3-tier To-Do fallback and blocks handoffResearchWorker without redirect", async () => {
    const unregister = registerProviderAutomationConditionalRule("codex", () => ({
      decision: "require_human_dispatch",
      ruleId: "test-codex-restricted",
      reason: "Codex requires direct operator dispatch.",
    }));
    const codexClient = new MockBackendClient({
      threads: [
        {
          id: "source-thread",
          source: "codex",
          title: "Coordinator",
          titleSource: "explicit",
          linkedDirectories: [],
        },
      ],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
    });
    let addCalls = 0;
    const seenInputs: Array<{ project?: string; placement?: string }> = [];
    registry.setPwrAgentThreadTodoHandler({
      add: vi.fn(async (_source, input) => {
        addCalls += 1;
        seenInputs.push({
          project: input.project,
          placement:
            input.action?.type === "start_thread"
              ? input.action.placement
              : undefined,
        });
        if (addCalls === 1) throw new Error("sub_thread is refused for another project");
        if (addCalls === 2) throw new Error("unknown project path");
        return { todo: { id: "todo-handoff-3", title: input.title } };
      }),
    } as unknown as Parameters<typeof registry.setPwrAgentThreadTodoHandler>[0]);

    try {
      const started = await registry.submitTurn({
        backend: "codex",
        threadId: "source-thread",
        input: [{ type: "text", text: "Delegate schema audit" }],
        origin: "manual",
      });
      expect(started.status).toBe("started");
      const liveTurnId = started.status === "started" ? started.turnId : "turn-1";
      await codexClient.emit({
        method: "turn/started",
        params: {
          threadId: "source-thread",
          turn: { id: liveTurnId, status: "inProgress" },
        },
      });
      const handleOrchestration = (
        registry as unknown as {
          handleThreadOrchestrationRequest(
            request: PwrAgentThreadOrchestrationRequest<"handoff_task">,
          ): Promise<PwrAgentThreadOrchestrationResponse>;
        }
      ).handleThreadOrchestrationRequest.bind(registry);
      const redirected = await handleOrchestration({
        operation: "handoff_task",
        context: { backend: "codex", threadId: "source-thread", turnId: liveTurnId },
        args: {
          backend: "codex",
          task: "Audit cross-repo schema migration.",
          title: "Schema audit",
          cwd: "/tmp/unregistered-repo",
          groupingMode: "subthread",
        },
      });
      expect(redirected).toMatchObject({
        ok: true,
        data: {
          redirectedToTodo: true,
          disposition: "redirected_to_todo",
          backend: "codex",
          todo: { id: "todo-handoff-3", actionType: "start_thread" },
        },
      });
      expect(addCalls).toBe(3);
      expect(seenInputs).toEqual([
        { project: "/tmp/unregistered-repo", placement: "sub_thread" },
        { project: "/tmp/unregistered-repo", placement: "top_level" },
        { project: undefined, placement: "top_level" },
      ]);
      expect(codexClient.lastStartThreadParams).toBeUndefined();

      // Research worker handoffs must block with provider_automation_restricted
      // without creating a To-Do card.
      const beforeResearchCalls = addCalls;
      const researchBlocked = await registry.handoffResearchWorker(
        {
          operation: "handoff_task",
          context: { backend: "codex", threadId: "source-thread", turnId: "turn-1" },
          args: { backend: "codex", task: "Run research worker." },
        },
        vi.fn(),
      );
      expect(researchBlocked).toMatchObject({
        ok: false,
        error: { code: PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE },
      });
      expect(addCalls).toBe(beforeResearchCalls);
    } finally {
      unregister();
      await registry.close();
    }
  });

  it("leaves zero correspondence records on remote send_message_to_thread redirect and preserves discovered remote instanceId on steer_thread fallback", async () => {
    const codexClient = new MockBackendClient({
      threads: [
        {
          id: "source-thread",
          source: "codex",
          title: "Coordinator",
          titleSource: "explicit",
          linkedDirectories: [],
        },
      ],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
    });
    const addedTodos: Array<{ title: string; targetInstanceId?: string }> = [];
    registry.setPwrAgentThreadTodoHandler({
      add: vi.fn(async (_source, input) => {
        addedTodos.push({
          title: input.title,
          targetInstanceId:
            input.action?.type === "send_message"
              ? input.action.target.instanceId
              : undefined,
        });
        return { todo: { id: `todo-remote-${addedTodos.length}`, title: input.title } };
      }),
    } as unknown as Parameters<typeof registry.setPwrAgentThreadTodoHandler>[0]);

    registry.setFederatedThreadMessageHandler(async (req) => {
      if (req.resolutionMode === "remembered_only") return undefined;
      throw new PwrAgentFederatedThreadMessageError(
        PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
        "Antigravity requires direct operator dispatch.",
        {
          instanceId: REMOTE_ID,
          instanceLabel: "Remote Box",
          title: "Remote AGY Thread",
        },
      );
    });
    registry.setFederatedThreadControlHandler(async () => {
      throw new PwrAgentFederatedThreadMessageError(
        "no_active_turn",
        "Remote thread is idle.",
      );
    });

    try {
      const started = await registry.submitTurn({
        backend: "codex",
        threadId: "source-thread",
        input: [{ type: "text", text: "Coordinate remote peer" }],
        origin: "manual",
      });
      expect(started.status).toBe("started");
      const liveTurnId = started.status === "started" ? started.turnId : "turn-1";
      await codexClient.emit({
        method: "turn/started",
        params: {
          threadId: "source-thread",
          turn: { id: liveTurnId, status: "inProgress" },
        },
      });

      const handleOrchestration = (
        registry as unknown as {
          handleThreadOrchestrationRequest(
            request: PwrAgentThreadOrchestrationRequest<
              "send_message_to_thread" | "steer_thread"
            >,
          ): Promise<PwrAgentThreadOrchestrationResponse>;
        }
      ).handleThreadOrchestrationRequest.bind(registry);

      // 1. Remote send_message_to_thread redirect must NOT leave any
      // correspondence entry (neither sending nor cancelled) in replay.
      const remoteSend = await handleOrchestration({
        operation: "send_message_to_thread",
        context: { backend: "codex", threadId: "source-thread", turnId: liveTurnId },
        args: {
          backend: "acp:antigravity",
          threadId: "remote-agy-1",
          prompt: "Please inspect remote logs.",
        },
      });
      expect(remoteSend).toMatchObject({
        ok: true,
        data: {
          redirectedToTodo: true,
          disposition: "redirected_to_todo",
          backend: "acp:antigravity",
          threadId: "remote-agy-1",
          instanceId: REMOTE_ID,
          todo: { id: "todo-remote-1", actionType: "send_message" },
        },
      });
      const replay = await registry.readThread({
        backend: "codex",
        threadId: "source-thread",
        includeTurns: true,
        viewOnly: true,
        countsAsActivity: false,
      });
      const correspondenceEntries = replay.replay.entries.filter(
        (entry) =>
          entry.type === "message"
          && entry.origin?.kind === "pwragent"
          && entry.origin.systemReason === "thread-correspondence",
      );
      expect(correspondenceEntries).toEqual([]);

      // 2. Remote steer_thread falling back to send_message_to_thread without
      // an explicit request.args.instanceId must preserve discovered instanceId.
      const remoteSteerFallback = await handleOrchestration({
        operation: "steer_thread",
        context: { backend: "codex", threadId: "source-thread", turnId: liveTurnId },
        args: {
          backend: "acp:antigravity",
          threadId: "remote-agy-1",
          requestId: "steer-req-1",
          prompt: "Switch to staging checks.",
        },
      });
      expect(remoteSteerFallback).toMatchObject({
        ok: true,
        data: {
          redirectedToTodo: true,
          disposition: "redirected_to_todo",
          backend: "acp:antigravity",
          threadId: "remote-agy-1",
          instanceId: REMOTE_ID,
          requestId: "steer-req-1",
          todo: { id: "todo-remote-2", actionType: "send_message" },
        },
      });
      expect(addedTodos.map((t) => t.targetInstanceId)).toEqual([REMOTE_ID, REMOTE_ID]);
    } finally {
      await registry.close();
    }
  });

  it("blocks background auto-compaction, steerAutoCompaction, and continuation turns on restricted providers", async () => {
    const unregister = registerProviderAutomationConditionalRule("codex", () => ({
      decision: "require_human_dispatch",
      ruleId: "test-codex-restricted",
      reason: "Codex requires direct operator dispatch.",
    }));
    const codexClient = new MockBackendClient({
      threads: [
        {
          id: "thread-compact",
          source: "codex",
          title: "Compact Target",
          titleSource: "explicit",
          linkedDirectories: [],
        },
      ],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
    });
    const submitTurnIfIdleSpy = vi.fn(async () => ({ status: "started" }));
    const monitor = createRegistryAutoCompactionMonitor({
      registry: {
        onEvent: () => () => {},
        resolveAutoCompactionModel: async () => "gpt-5.4",
        getActiveTurnForThread: () => undefined,
        autoCompactionSupport: () => ({
          canStart: "yes",
          canSteer: true,
          reportsFillOnNextTurn: true,
        }),
        startAutoCompaction: (p) => registry.startAutoCompaction(p),
        steerAutoCompaction: (p) => registry.steerAutoCompaction(p),
        steerTurn: vi.fn(async () => ({ disposition: "steered" as const })),
        submitTurnIfIdle: submitTurnIfIdleSpy,
        continuationMessageOrigin: async (notice) => notice,
        publishLocalEvent: async () => {},
      },
      resolveSavedRules: () => [],
      log: { info: vi.fn(), warn: vi.fn() },
    });

    try {
      await expect(
        registry.startAutoCompaction({
          backend: "codex",
          threadId: "thread-compact",
          messageOrigin: { kind: "pwragent", systemReason: "auto-compaction" },
        }),
      ).rejects.toMatchObject({
        code: PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
      });

      await expect(
        registry.steerAutoCompaction({
          backend: "codex",
          threadId: "thread-compact",
          expectedTurnId: "turn-1",
          requestId: "compact-req-1",
          messageOrigin: { kind: "pwragent", systemReason: "auto-compaction" },
        }),
      ).rejects.toMatchObject({
        code: PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
      });

      const host = (
        monitor as unknown as {
          host: {
            startContinuation(identity: { backend: "codex"; threadId: string }): Promise<void>;
          };
        }
      ).host;
      await expect(
        host.startContinuation({ backend: "codex", threadId: "thread-compact" }),
      ).rejects.toMatchObject({
        code: PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
      });
      expect(submitTurnIfIdleSpy).not.toHaveBeenCalled();
    } finally {
      monitor.dispose();
      unregister();
      await registry.close();
    }
  });

  it("blocks agent-scheduled follow-ups on create and dispatch while keeping operator-scheduled turns allowed", async () => {
    const db = openInMemoryStateDb();
    const store = new ScheduledThreadActionStore(db);
    const codexClient = new MockBackendClient({
      threads: [
        {
          id: "thread-sched",
          source: "codex",
          title: "Scheduled Target",
          titleSource: "explicit",
          linkedDirectories: [],
        },
      ],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
    });
    let currentTime = NOW;
    const scheduler = new ScheduledThreadActionService({
      registry,
      store,
      now: () => currentTime,
      setTimer: vi.fn(() => ({}) as ReturnType<typeof setTimeout>),
      clearTimer: vi.fn(),
      setLeaseTimer: vi.fn(() => ({}) as ReturnType<typeof setInterval>),
      clearLeaseTimer: vi.fn(),
    });

    try {
      // Create an agent follow-up BEFORE the restriction is turned on.
      const preExisting = await scheduler.createAgentFollowUp({
        backend: "codex",
        threadId: "thread-sched",
        prompt: "Check deployment health in 5 minutes.",
        scheduledFor: NOW + 5 * 60_000,
      });

      // Now restrict Codex.
      const unregister = registerProviderAutomationConditionalRule("codex", () => ({
        decision: "require_human_dispatch",
        ruleId: "test-codex-restricted",
        reason: "Codex requires direct operator dispatch.",
      }));
      try {
        // 1. Creating a new agent follow-up is refused immediately.
        await expect(
          scheduler.createAgentFollowUp({
            backend: "codex",
            threadId: "thread-sched",
            prompt: "Another automated follow-up.",
            scheduledFor: NOW + 10 * 60_000,
          }),
        ).rejects.toMatchObject({
          code: "forbidden",
        });

        // 2. Dispatching the pre-existing agent follow-up fails cleanly without starting a turn.
        currentTime = NOW + 6 * 60_000;
        await expect(
          scheduler.sendNow({ id: preExisting.id }),
        ).rejects.toThrow("direct operator dispatch");
        const afterAgent = store.get(preExisting.id);
        expect(afterAgent?.status).toBe("failed");
        expect(afterAgent?.errorMessage).toContain("direct operator dispatch");
        expect(codexClient.startTurnCalls).toHaveLength(0);

        // 3. Operator-scheduled ("desktop") turns remain allowed.
        const operatorScheduled = await scheduler.create({
          backend: "codex",
          threadId: "thread-sched",
          kind: "turn",
          origin: "desktop",
          displayText: "Operator scheduled reminder",
          scheduledFor: currentTime + 60_000,
          turn: {
            input: [{ type: "text", text: "Operator scheduled reminder" }],
          },
        });
        await scheduler.sendNow({ id: operatorScheduled.action.id });
        expect(codexClient.startTurnCalls).toHaveLength(1);
      } finally {
        unregister();
      }
    } finally {
      scheduler.dispose();
      await registry.close();
      db.close();
    }
  });

  it("blocks automated managed reviews, sub-agent task monitors, and ReviewAutoFixDispatcher on restricted providers", async () => {
    const unregister = registerProviderAutomationConditionalRule("codex", () => ({
      decision: "require_human_dispatch",
      ruleId: "test-codex-restricted",
      reason: "Codex requires direct operator dispatch.",
    }));
    const codexClient = new MockBackendClient({
      models: [{ id: "gpt-5.4" }],
      threads: [
        {
          id: "review-parent",
          source: "codex",
          title: "Feature Thread",
          titleSource: "explicit",
          linkedDirectories: [],
        },
      ],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
    });
    const modules = registryModules(registry);
    try {
      // 1. ManagedReviewService blocks automated turn-attributed reviews.
      await expect(
        modules.managedReviewService.startReview(
          {
            backend: "codex",
            threadId: "review-parent",
            reviewBackend: "codex",
            target: { type: "uncommittedChanges" },
          },
          undefined,
          { parentTurnId: "turn-1" },
        ),
      ).rejects.toMatchObject({
        code: PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
      });

      // 2. SubAgentMonitorService refuses task monitor delegation on restricted provider.
      const createMonitorDelegation = (
        modules.subAgentMonitorService as unknown as {
          createTaskMonitorDelegation(
            context: { backend: "codex"; threadId: string; turnId: string },
            args: { task: string },
          ): Promise<{ ok: boolean; error?: { code: string; message: string } }>;
        }
      ).createTaskMonitorDelegation.bind(modules.subAgentMonitorService);
      const monitorRefused = await createMonitorDelegation(
        {
          backend: "codex",
          threadId: "review-parent",
          turnId: "turn-1",
        },
        {
          task: "Monitor build until exit",
        },
      );
      expect(monitorRefused).toMatchObject({
        ok: false,
        error: {
          code: "forbidden",
          message: expect.stringContaining("direct operator dispatch"),
        },
      });

      // 3. ReviewAutoFixDispatcher cancels automated fix turn when provider is restricted.
      const submitTurn = vi.fn(async () => {});
      const submitTurnIfIdle = vi.fn(async () => ({ status: "started" as const }));
      const recordRun = vi.fn();
      const dispatcher = new ReviewAutoFixDispatcher({
        getReview: () => ({
          id: "rev-1",
          backend: "codex",
          threadId: "review-parent",
          origin: "automatic",
          sourceKey: "review:rev-1",
          status: "open",
          title: "Code review",
          items: [
            {
              id: "item-1",
              title: "Fix bug",
              body: "Details",
              status: "open",
              createdAt: NOW,
              updatedAt: NOW,
            },
          ],
          createdAt: NOW,
          updatedAt: NOW,
        }),
        isThreadArchived: () => false,
        submitTurn,
        submitTurnIfIdle,
        recordRun,
      });
      await dispatcher.dispatch("rev-1", {
        thread: { backend: "codex", threadId: "review-parent" },
      });
      expect(submitTurn).not.toHaveBeenCalled();
      expect(submitTurnIfIdle).not.toHaveBeenCalled();
      expect(recordRun).toHaveBeenCalledWith(
        expect.objectContaining({ backend: "codex", threadId: "review-parent" }),
        "rev-1",
        expect.objectContaining({ status: "cancelled" }),
      );
      dispatcher.dispose();
    } finally {
      unregister();
      await registry.close();
    }
  });

  it("keeps ReviewAutoFixDispatcher and PR auto-fix firing on Antigravity under global handoff-to-To-do routing", async () => {
    const unregister = registerProviderAutomationConditionalRule(
      "acp:antigravity",
      createAntigravityAutomationPolicyRule(),
    );
    setProviderAutomationGlobalDefaultResolver(() => "require_human_for_agent_dispatch");
    setProviderAutomationPoliciesResolver(() => ({}));

    const submitTurn = vi.fn(async () => {});
    const submitTurnIfIdle = vi.fn(async () => ({ status: "started" as const }));
    const recordRun = vi.fn();
    const dispatcher = new ReviewAutoFixDispatcher({
      getReview: () => ({
        id: "rev-agy-1",
        backend: "acp:antigravity",
        threadId: "neon-thread-1",
        origin: "automatic",
        sourceKey: "review:rev-agy-1",
        status: "open",
        title: "PR review",
        items: [
          {
            id: "item-1",
            title: "Fix failing PR check",
            body: "Details",
            status: "open",
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
        createdAt: NOW,
        updatedAt: NOW,
      }),
      isThreadArchived: () => false,
      submitTurn,
      submitTurnIfIdle,
      recordRun,
    });
    try {
      // PR auto-dispatch policy check passes under global handoff-to-To-do routing.
      expect(
        evaluateDesktopProviderAutomationPolicy({
          provider: "acp:antigravity",
          callerOrigin: "pr_auto_dispatch",
        }).decision,
      ).toBe("allow");

      // ReviewAutoFixDispatcher dispatches the fix turn instead of cancelling it.
      await dispatcher.dispatch("rev-agy-1", {
        thread: { backend: "acp:antigravity", threadId: "neon-thread-1" },
      });
      expect(submitTurn).toHaveBeenCalledTimes(1);
      expect(recordRun).not.toHaveBeenCalledWith(
        expect.anything(),
        "rev-agy-1",
        expect.objectContaining({ status: "cancelled" }),
      );

      // Explicitly enabling Block background automation on Antigravity blocks PR auto-fix.
      setProviderAutomationPoliciesResolver(() => ({
        "acp:antigravity": {
          provider: "acp:antigravity",
          mode: "require_human_dispatch",
        },
      }));
      expect(
        evaluateDesktopProviderAutomationPolicy({
          provider: "acp:antigravity",
          callerOrigin: "pr_auto_dispatch",
        }).decision,
      ).toBe("require_human_dispatch");
    } finally {
      dispatcher.dispose();
      unregister();
    }
  });

  // Pinned regression: routing agent handoffs to To-do cards must not hard-forbid
  // schedule_follow_up on a thread's own turn (matches fire-time "automation" check).
  it("allows createAgentFollowUp and firing under require_human_for_agent_dispatch, while blocking under require_human_dispatch", async () => {
    const db = openInMemoryStateDb();
    const store = new ScheduledThreadActionStore(db);
    const codexClient = new MockBackendClient({
      threads: [
        {
          id: "thread-followup",
          source: "codex",
          title: "Follow-up Thread",
          titleSource: "explicit",
          linkedDirectories: [],
        },
      ],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
      threadTitleGenerationService: null,
    });
    const scheduler = new ScheduledThreadActionService({
      registry,
      store,
      now: () => NOW,
      setTimer: vi.fn(() => ({}) as ReturnType<typeof setTimeout>),
      clearTimer: vi.fn(),
      setLeaseTimer: vi.fn(() => ({}) as ReturnType<typeof setInterval>),
      clearLeaseTimer: vi.fn(),
    });

    try {
      setProviderAutomationGlobalDefaultResolver(() => "require_human_for_agent_dispatch");
      setProviderAutomationPoliciesResolver(() => ({}));

      const created = await scheduler.createAgentFollowUp({
        backend: "codex",
        threadId: "thread-followup",
        prompt: "Check CI status in 5 minutes.",
        scheduledFor: NOW + 5 * 60_000,
      });
      expect(created.status).toBe("scheduled");

      await scheduler.sendNow({ id: created.id });
      expect(codexClient.startTurnCalls).toHaveLength(1);

      // Strict background lockdown still forbids scheduling a new follow-up.
      setProviderAutomationPoliciesResolver(() => ({
        codex: { provider: "codex", mode: "require_human_dispatch" },
      }));
      await expect(
        scheduler.createAgentFollowUp({
          backend: "codex",
          threadId: "thread-followup",
          prompt: "Blocked under full lockdown.",
          scheduledFor: NOW + 10 * 60_000,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
    } finally {
      scheduler.dispose();
      await registry.close();
      db.close();
    }
  });
});
