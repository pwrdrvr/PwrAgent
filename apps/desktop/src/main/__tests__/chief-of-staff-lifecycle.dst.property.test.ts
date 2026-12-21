import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssignedAgentStore, type AssignedDispatchRecord } from "@pwragent/sqlite-storage/assigned-agent-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { AssignedMemory } from "../assigned-agents/assigned-memory";
import { DesktopAssignedAgents } from "../assigned-agents/desktop-assigned-agents";
import { preparePersonaMutationWithPrompts } from "../assigned-agents/persona-directory";
import { PromptTemplateService } from "../saved-prompts/prompt-template-service";
import { createSimulatedClock, drainSchedulerUntil } from "./helpers/dst-kit";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const PROJECT_A = "directory:/work/project-alpha";
const ORIGIN = { backend: "codex" as const, threadId: "origin-alpha" };

type DeliveryFault =
  | "accept"
  | "throw-listener-on-complete"
  | "throw-before-claim"
  | "throw-after-claim"
  | "queue-without-immediate-delivery";

type DstScenario = {
  workerOutcome: "completed" | "failed";
  deliveryFault: DeliveryFault;
  clockJumpMs: number;
  concurrentRecoveries: number;
  replaySameRequestId: boolean;
};

const dstScenarioArb: fc.Arbitrary<DstScenario> = fc.record({
  workerOutcome: fc.constantFrom("completed" as const, "failed" as const),
  deliveryFault: fc.constantFrom(
    "accept" as const,
    "throw-listener-on-complete" as const,
    "throw-before-claim" as const,
    "throw-after-claim" as const,
    "queue-without-immediate-delivery" as const,
  ),
  clockJumpMs: fc.integer({ min: -120_000, max: 60_000 }),
  concurrentRecoveries: fc.integer({ min: 0, max: 3 }),
  replaySameRequestId: fc.boolean(),
});

async function runLifecycleDst(scenario: DstScenario, scheduler: fc.Scheduler) {
  const { dbPath, tempDir } = createTempStateDb("cos-dst-");
  const clock = createSimulatedClock(1_760_000_000_000);
  const db = StateDb.open(dbPath);
  try {
    const store = new AssignedAgentStore(db, () => true);
    const chief = store.upsert({
      name: "Chief of Staff",
      slug: "chief-of-staff",
      description: "Standing triage",
      mode: "singleton",
      scope: "project",
      projectKey: PROJECT_A,
      defaultBackend: "codex",
      defaultModel: "gpt-5.5",
      defaultReasoningEffort: "medium",
      toolAllowlist: [],
    });

    type EventListener = (event: { backend: "codex"; notification: Record<string, unknown> }) => void;
    const listeners = new Set<EventListener>();
    const queuedOriginIds = new Set<string>();
    const wakeDeliveries: string[] = [];
    let workerTurnCount = 0;
    let activeWorkerTurn = false;
    let changeNotifications = 0;

    let assigned!: DesktopAssignedAgents;
    const host = {
      usesDurableRoleDeliveryFence: true,
      getCachedNavigationThread: (ref: { backend: string; threadId: string }) =>
        ref.threadId === ORIGIN.threadId
          ? {
              id: ORIGIN.threadId,
              title: "Release planning",
              projectKey: PROJECT_A,
              linkedDirectories: [{ id: PROJECT_A, label: "Project Alpha", path: "/work/project-alpha", kind: "local" }],
            }
          : undefined,
      getCachedThreadSummary: (ref: { backend: string; threadId: string }) =>
        ref.threadId === ORIGIN.threadId
          ? {
              id: ORIGIN.threadId,
              title: "Release planning",
              projectKey: PROJECT_A,
              linkedDirectories: [{ id: PROJECT_A, label: "Project Alpha", path: "/work/project-alpha", kind: "local" }],
            }
          : {
              id: ref.threadId,
              title: "Chief worker",
              projectKey: PROJECT_A,
              linkedDirectories: [{ id: PROJECT_A, label: "Project Alpha", path: "/work/project-alpha", kind: "local" }],
            },
      resolveThreadWorkspaceCwd: async () => "/work/project-alpha",
      getThreadInfo: () => undefined,
      isThreadActiveForService: () => true,
      getActiveTurnForThread: () => (activeWorkerTurn ? { turnId: "worker-turn-1" } : undefined),
      buildAgentMessageOrigin: async () => ({ kind: "pwragent" as const }),
      resolveAgentCallerExecutionMode: async () => "default" as const,
      hasQueuedTurn: ({ queueEntryId }: { queueEntryId?: string }) =>
        Boolean(queueEntryId && queuedOriginIds.has(queueEntryId)),
      onEvent: (listener: EventListener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      startThread: async (params: { restrictWorker?: (child: { backend: "codex"; threadId: string }) => void }) => {
        const ref = { backend: "codex" as const, threadId: "worker-chief-1" };
        params.restrictWorker?.(ref);
        return ref;
      },
      startAssignedTurn: async (params: { backend: "codex"; threadId: string }) => {
        workerTurnCount += 1;
        activeWorkerTurn = true;
        const turnId = `worker-turn-${workerTurnCount}`;
        void scheduler.schedule(Promise.resolve(), "worker-terminal").then(() => {
          clock.jump(scenario.clockJumpMs);
          activeWorkerTurn = false;
          if (scenario.workerOutcome === "completed") {
            for (const listener of [...listeners]) {
              listener({
                backend: "codex",
                notification: {
                  method: "item/completed",
                  params: {
                    threadId: params.threadId,
                    turnId,
                    item: { type: "agentMessage", id: "msg-1", text: "Worker summary text" },
                  },
                },
              });
              listener({
                backend: "codex",
                notification: {
                  method: "turn/completed",
                  params: {
                    threadId: params.threadId,
                    turnId,
                    turn: { id: turnId, status: "completed", output: [] },
                  },
                },
              });
            }
          } else {
            for (const listener of [...listeners]) {
              listener({
                backend: "codex",
                notification: {
                  method: "turn/failed",
                  params: {
                    threadId: params.threadId,
                    turnId,
                    turn: { id: turnId, status: "failed", error: { message: "Simulated worker failure" } },
                  },
                },
              });
            }
          }
        });
        return { turnId };
      },
      deliverOwnerWakeup: async (
        params: { backend: "codex"; threadId: string; text: string },
        queueEntryId: string,
      ) => {
        await scheduler.schedule(Promise.resolve(), `wake-admit:${queueEntryId}`);
        clock.jump(scenario.clockJumpMs);
        if (scenario.deliveryFault === "throw-before-claim") {
          throw new Error("This project discards wake-ups while paused.");
        }
        if (scenario.deliveryFault === "queue-without-immediate-delivery") {
          queuedOriginIds.add(queueEntryId);
          return;
        }
        const settle = assigned.deliveryFence.claim({
          backend: params.backend,
          threadId: params.threadId,
          id: queueEntryId,
        });
        if (!settle) {
          throw new Error("Role task result has no matching pending delivery.");
        }
        wakeDeliveries.push(queueEntryId);
        await scheduler.schedule(Promise.resolve(), `wake-provider:${queueEntryId}`);
        if (scenario.deliveryFault === "throw-after-claim") {
          settle("uncertain");
          throw new Error("Provider response lost after submission");
        }
        settle("accepted");
      },
    } as unknown as DesktopBackendRegistry;

    class ScheduledMemory extends AssignedMemory {
      override bind(...args: Parameters<AssignedMemory["bind"]>) {
        return scheduler.schedule(super.bind(...args), "bind-role-memory");
      }
    }
    assigned = new DesktopAssignedAgents(host, store, tempDir, new ScheduledMemory(tempDir));
    let listenerThrew = false;
    assigned.subscribe(() => {
      changeNotifications += 1;
      if (scenario.deliveryFault === "throw-listener-on-complete" && !listenerThrew) {
        const current = store.getDispatch("req-dst-1");
        if (current?.status === "completed") {
          listenerThrew = true;
          throw new Error("Closed window listener crashed");
        }
      }
    });

    let settled = false;
    const dispatchTask = assigned.dispatchOperator(
      {
        requestId: "req-dst-1",
        roleId: chief.id,
        updatedAt: chief.updatedAt,
        projectKey: PROJECT_A,
        origin: ORIGIN,
        task: "Triage release blockers",
      },
      {
        registeredProjects: [PROJECT_A],
        pwragentRoot: tempDir,
      },
    ).then(async () => {
      if (scenario.replaySameRequestId) {
        const dup = await assigned.dispatchOperator(
          {
            requestId: "req-dst-1",
            roleId: chief.id,
            updatedAt: chief.updatedAt,
            projectKey: PROJECT_A,
            origin: ORIGIN,
            task: "Triage release blockers",
          },
          { registeredProjects: [PROJECT_A], pwragentRoot: tempDir },
        );
        expect(dup.duplicate).toBe(true);
      }
      const recoveryRuns: Promise<void>[] = [];
      for (let i = 0; i < scenario.concurrentRecoveries; i++) {
        recoveryRuns.push(assigned.recoverPendingDeliveries());
      }
      await Promise.all([assigned.waitForDispatch("req-dst-1"), ...recoveryRuns]);
      settled = true;
    });

    await drainSchedulerUntil(scheduler, () => settled, 200);
    await dispatchTask;

    const record = store.getDispatch("req-dst-1") as AssignedDispatchRecord;
    expect(record).toBeDefined();
    // Invariant 1: Worker outcome is NEVER rewritten by delivery or listener failures.
    expect(record.status).toBe(scenario.workerOutcome);
    if (scenario.workerOutcome === "completed") {
      expect(record.error).toBeUndefined();
    }
    // Invariant 2: Timestamps stay monotonic even across backward clock jumps.
    expect(record.updatedAt).toBeGreaterThanOrEqual(record.createdAt);
    // Invariant 3: Worker is invoked exactly once (never duplicated by replays or recoveries).
    expect(workerTurnCount).toBe(1);
    // Invariant 4: Provider-boundary delivery submission is at-most-once and matches deliveryState.
    expect(wakeDeliveries.length).toBeLessThanOrEqual(1);
    if (scenario.deliveryFault === "accept" || scenario.deliveryFault === "throw-listener-on-complete") {
      expect(record.deliveryState).toBe("delivered");
      expect(record.resultDelivered).toBe(true);
      expect(wakeDeliveries).toHaveLength(1);
    } else if (scenario.deliveryFault === "throw-before-claim") {
      expect(record.deliveryState).toBe("failed");
      expect(record.resultDelivered).toBe(false);
      expect(wakeDeliveries).toHaveLength(0);
    } else if (scenario.deliveryFault === "throw-after-claim") {
      expect(record.deliveryState).toBe("uncertain");
      expect(record.resultDelivered).toBe(false);
      expect(wakeDeliveries).toHaveLength(1);
    } else if (scenario.deliveryFault === "queue-without-immediate-delivery") {
      expect(record.deliveryState).toBe("pending");
      expect(record.resultDelivered).toBe(false);
      expect(wakeDeliveries).toHaveLength(0);
    }

    // Invariant 5: Idle/queued follow-up recovery does not cause spurious change notifications.
    const notificationsBeforeIdleRecover = changeNotifications;
    await assigned.recoverPendingDeliveries();
    expect(changeNotifications).toBe(notificationsBeforeIdleRecover);
  } finally {
    clock.restore();
    db.close();
    removeTempStateDbDir(tempDir);
  }
}

describe("Chief of Staff lifecycle DST audit", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("pinned counterexample: a throwing change listener after worker completion never rewrites a completed task as failed", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), (scheduler) =>
        runLifecycleDst(
          {
            workerOutcome: "completed",
            deliveryFault: "throw-listener-on-complete",
            clockJumpMs: 0,
            concurrentRecoveries: 0,
            replaySameRequestId: false,
          },
          scheduler,
        ),
      ),
      { numRuns: 1 },
    );
  });

  it("pinned counterexample: backward clock jump never produces updatedAt < createdAt", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), (scheduler) =>
        runLifecycleDst(
          {
            workerOutcome: "completed",
            deliveryFault: "accept",
            clockJumpMs: -60_000,
            concurrentRecoveries: 1,
            replaySameRequestId: true,
          },
          scheduler,
        ),
      ),
      { numRuns: 1 },
    );
  });

  it("pinned counterexample: queued pending delivery does not trigger a spurious notification loop during recovery", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), (scheduler) =>
        runLifecycleDst(
          {
            workerOutcome: "completed",
            deliveryFault: "queue-without-immediate-delivery",
            clockJumpMs: 0,
            concurrentRecoveries: 3,
            replaySameRequestId: false,
          },
          scheduler,
        ),
      ),
      { numRuns: 1 },
    );
  });

  it("preserves terminal outcome, monotonic timestamps, and at-most-once delivery across scheduled interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(dstScenarioArb, fc.scheduler(), (scenario, scheduler) =>
        runLifecycleDst(scenario, scheduler),
      ),
      { numRuns: 5 },
    );
  });

  it("pinned counterexample: rejected role mutations leave zero orphan templates and inline edits never corrupt a shared template", async () => {
    const { tempDir } = createTempStateDb("cos-mutation-isolation-");
    try {
      const promptService = new PromptTemplateService(tempDir);
      await promptService.upsert({
        name: "shared-instructions",
        body: "Original shared instructions.",
        description: "Shared between Role A and Role B",
      });
      const roleA = {
        id: "role-a",
        name: "Role A",
        slug: "role-a",
        description: "First role",
        mode: "singleton" as const,
        scope: "project" as const,
        projectKey: PROJECT_A,
        defaultBackend: "codex" as const,
        defaultModel: "gpt-5.5",
        defaultReasoningEffort: "medium",
        instructionsTemplateId: "shared-instructions",
        toolAllowlist: [],
        createdAt: 1,
        updatedAt: 10,
      };
      const roleB = {
        ...roleA,
        id: "role-b",
        name: "Role B",
        slug: "role-b",
        description: "Second role sharing the same template",
      };
      const allowedGrantTools = new Set<string>(["read_thread"]);

      // 1. Rejected create (duplicate slug) must NOT write an orphaned prompt template to disk.
      await expect(
        preparePersonaMutationWithPrompts({
          input: {
            action: "create",
            definition: {
              name: "Duplicate Role A",
              slug: "role-a",
              description: "Collides with existing slug",
              mode: "isolated",
              scope: "project",
              projectKey: PROJECT_A,
              defaultBackend: "codex",
              defaultModel: "gpt-5.5",
              defaultReasoningEffort: "medium",
              toolAllowlist: [],
            },
            instructions: "Orphaned text that must never be written.",
          },
          roles: [roleA, roleB],
          projects: [PROJECT_A],
          allowedGrantTools,
          promptService,
        }),
      ).rejects.toThrow("Invalid role or scope");
      const afterRejectedCreate = await promptService.catalog();
      expect(
        afterRejectedCreate.prompts.filter((p) => p.source === "personal").map((p) => p.name),
      ).toEqual(["shared-instructions"]);

      // 2. Rejected edit (role busy with live worker) must NOT mutate prompt templates on disk.
      await expect(
        preparePersonaMutationWithPrompts({
          input: {
            action: "edit",
            id: roleA.id,
            updatedAt: roleA.updatedAt,
            name: "Role A",
            description: "First role",
            instructions: "Should not overwrite while busy.",
          },
          roles: [roleA, roleB],
          projects: [PROJECT_A],
          allowedGrantTools,
          promptService,
          isRoleWritable: () => false,
        }),
      ).rejects.toThrow("Assigned agent has pending work");
      expect((await promptService.get("shared-instructions")).body).toBe("Original shared instructions.");

      // 3. Inline edit of Role A forks a dedicated prompt instead of mutating Role B's shared template.
      const edited = await preparePersonaMutationWithPrompts({
        input: {
          action: "edit",
          id: roleA.id,
          updatedAt: roleA.updatedAt,
          name: "Role A",
          description: "First role",
          instructions: "Role A specialized instructions.",
        },
        roles: [roleA, roleB],
        projects: [PROJECT_A],
        allowedGrantTools,
        promptService,
        isRoleWritable: () => true,
      });
      expect(edited.definition.instructionsTemplateId).toBeDefined();
      expect(edited.definition.instructionsTemplateId).not.toBe("shared-instructions");
      expect((await promptService.get("shared-instructions")).body).toBe("Original shared instructions.");
      expect((await promptService.get(edited.definition.instructionsTemplateId!)).body).toBe(
        "Role A specialized instructions.",
      );
    } finally {
      removeTempStateDbDir(tempDir);
    }
  });

  it("migrates legacy assigned_dispatches tables lacking delivery_state and preserves live peer PID delivery claims", async () => {
    const { dbPath, tempDir } = createTempStateDb("cos-legacy-migrate-");
    try {
      // Seed a legacy pre-delivery_state assigned_dispatches table directly using better-sqlite3 via StateDb's raw handle.
      const seedDb = StateDb.open(dbPath);
      seedDb.raw.exec(`
        DROP TABLE assigned_dispatches;
        CREATE TABLE assigned_dispatches (
          request_id TEXT PRIMARY KEY,
          role_id TEXT NOT NULL,
          role_slug TEXT NOT NULL,
          role_name TEXT NOT NULL,
          project_key TEXT,
          origin_backend TEXT,
          origin_thread_id TEXT,
          worker_backend TEXT,
          worker_thread_id TEXT,
          worker_turn_id TEXT,
          title TEXT NOT NULL,
          status TEXT NOT NULL,
          error TEXT,
          owner_pid INTEGER NOT NULL,
          result_delivered INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO assigned_dispatches VALUES (
          'req-legacy-1', 'role-1', 'chief', 'Chief', 'directory:/work/alpha',
          'codex', 'origin-1', 'codex', 'worker-1', 'turn-1',
          'Legacy delivered task', 'completed', NULL, 12345, 1, 1000, 2000
        );
      `);
      seedDb.close();

      // Reopen StateDb: migration must succeed without "no such column: delivery_state".
      const migrated = StateDb.open(dbPath);
      try {
        const peerPid = process.pid + 1000;
        const store = new AssignedAgentStore(migrated, (pid) => pid === process.pid || pid === peerPid);
        const legacy = store.getDispatch("req-legacy-1");
        expect(legacy?.deliveryState).toBe("delivered");
        expect(legacy?.resultDelivered).toBe(true);

        // Insert a live peer PID's in-flight submitting delivery claim AND a stale same-PID claim.
        store.beginDispatch({
          requestId: "req-peer-live",
          roleId: "role-1",
          roleSlug: "chief",
          roleName: "Chief",
          projectKey: PROJECT_A,
          origin: ORIGIN,
          worker: { backend: "codex", threadId: "worker-1", turnId: "turn-peer" },
          title: "Peer in-flight delivery",
          status: "completed",
          deliveryState: "pending",
        });
        expect(store.claimDispatchDelivery("req-peer-live", ORIGIN, "peer-prefix:req-peer-live")).toBeDefined();
        migrated.raw.prepare("UPDATE assigned_dispatches SET owner_pid = ? WHERE request_id = ?")
          .run(peerPid, "req-peer-live");

        store.beginDispatch({
          requestId: "req-same-pid-stale",
          roleId: "role-1",
          roleSlug: "chief",
          roleName: "Chief",
          projectKey: PROJECT_A,
          origin: ORIGIN,
          worker: { backend: "codex", threadId: "worker-1", turnId: "turn-stale" },
          title: "Stale same-PID delivery",
          status: "completed",
          deliveryState: "pending",
        });
        expect(store.claimDispatchDelivery("req-same-pid-stale", ORIGIN, "old-same-pid-prefix:req-same-pid-stale")).toBeDefined();

        // Another live instance's reconcileDispatches must NOT clobber peerPid's claim,
        // while reconciling the stale same-PID claim to uncertain.
        const changes = store.reconcileDispatches("new-same-pid-prefix");
        expect(changes).toBe(1);
        expect(store.getDispatch("req-peer-live")?.deliveryState).toBe("submitting");
        expect(store.getDispatch("req-same-pid-stale")?.deliveryState).toBe("uncertain");
      } finally {
        migrated.close();
      }
    } finally {
      removeTempStateDbDir(tempDir);
    }
  });
});
