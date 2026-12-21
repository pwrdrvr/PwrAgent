import { expect, it, vi } from "vitest";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { DesktopAssignedAgents } from "../assigned-agents/desktop-assigned-agents";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { MockBackendClient } from "./helpers/backend-registry-fixture";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const PROJECT_A = "directory:/work/project-alpha";
const ORIGIN_THREAD_ID = "origin-alpha";
const WORKER_SECRET_OUTPUT = "SENSITIVE_WORKER_TRANSCRIPT_SHOULD_NEVER_ENTER_SQLITE";

const CUTS = ["terminal", "queued", "dispatch", "lost-ack", "failed-before-dispatch", "accepted"] as const;
const OUTCOMES = ["completed", "failed"] as const;

for (const outcome of OUTCOMES) {
  for (const cut of CUTS) {
    it(`preserves ${outcome} worker outcome and handles origin delivery cut=${cut} deterministically`, async () => {
      const { dbPath, tempDir } = createTempStateDb(`cos-delivery-${outcome}-${cut}-`);
      let db = StateDb.open(dbPath);
      const requestId = `req-${outcome}-${cut}`;
      const queueEntryId = `role-dispatch:${requestId}`;
      const workerThreadStarts: string[] = [];
      const workerTurnStarts: string[] = [];
      const originTurnStarts: string[] = [];
      let originStartCounter = 0;

      const buildRuntime = (options?: {
        initialStage?: typeof cut;
        restarted?: boolean;
      }) => {
        const store = new AssignedAgentStore(db, () => true);
        const overlay = new SqliteOverlayStore(db);
        const client = new MockBackendClient({
          threads: [
            {
              id: ORIGIN_THREAD_ID,
              title: "Release planning",
              titleSource: "explicit",
              summary: "Origin conversation",
              source: "codex",
              projectKey: PROJECT_A,
              executionMode: "default",
              linkedDirectories: [
                { id: PROJECT_A, label: "Project Alpha", path: "/work/project-alpha", kind: "local" },
              ],
              updatedAt: 1760000000000,
            },
          ],
          startThreadResult: { threadId: "worker-1" },
          startTurnResults: [
            { threadId: "worker-1", turnId: "worker-turn-1" },
            { threadId: ORIGIN_THREAD_ID, turnId: `origin-turn-${++originStartCounter}` },
            { threadId: ORIGIN_THREAD_ID, turnId: `origin-turn-${++originStartCounter}` },
          ],
        });

        const rawStartThread = client.startThread.bind(client);
        vi.spyOn(client, "startThread").mockImplementation(async (params) => {
          workerThreadStarts.push(params?.cwd ?? "unknown");
          return rawStartThread(params);
        });

        const rawStartTurn = client.startTurn.bind(client);
        vi.spyOn(client, "startTurn").mockImplementation(async (params) => {
          if (params.threadId === ORIGIN_THREAD_ID) {
            originTurnStarts.push(queueEntryId);
            if (options?.initialStage === "dispatch") {
              throw new Error("lost provider response after submission");
            }
            return { threadId: ORIGIN_THREAD_ID, turnId: `origin-turn-${++originStartCounter}` };
          }
          workerTurnStarts.push(params.threadId);
          const started = await rawStartTurn(params);
          setTimeout(() => {
            if (outcome === "completed") {
              void registry.publishLocalEvent({
                backend: "codex",
                notification: {
                  method: "item/completed",
                  params: {
                    threadId: started.threadId,
                    turnId: started.turnId,
                    item: { type: "agentMessage", id: "worker-msg-1", text: WORKER_SECRET_OUTPUT },
                  },
                },
              });
              void registry.publishLocalEvent({
                backend: "codex",
                notification: {
                  method: "turn/completed",
                  params: {
                    threadId: started.threadId,
                    turnId: started.turnId,
                    turn: { id: started.turnId, status: "completed", output: [] },
                  },
                },
              });
            } else {
              void registry.publishLocalEvent({
                backend: "codex",
                notification: {
                  method: "turn/failed",
                  params: {
                    threadId: started.threadId,
                    turnId: started.turnId,
                    turn: {
                      id: started.turnId,
                      status: "failed",
                      error: { message: "Simulated worker failure" },
                    },
                  },
                },
              });
            }
          }, 5);
          return started;
        });

        const registry = createDesktopBackendRegistry({
          codexClient: client,
          overlayStore: overlay,
          threadTitleGenerationService: null,
        });
        const assigned = new DesktopAssignedAgents(registry, store, tempDir);
        registry.assignedAgents = assigned;
        return { store, overlay, client, registry, assigned };
      };

      try {
        // Phase 1: Initial run where the worker finishes (completed or failed) and hits the exact delivery cut.
        {
          const rt = buildRuntime({ initialStage: cut });
          try {
            await rt.registry.listThreads();
            const chief = rt.store.upsert({
              name: "Chief of Staff",
              slug: "chief-of-staff",
              description: "Standing triage",
              mode: "singleton",
              scope: "project",
              projectKey: PROJECT_A,
              defaultBackend: "codex",
              defaultModel: "gpt-5.4",
              defaultReasoningEffort: "medium",
              toolAllowlist: [],
            });

            if (cut === "queued") {
              await rt.registry.publishLocalEvent({
                backend: "codex",
                notification: {
                  method: "turn/started",
                  params: {
                    threadId: ORIGIN_THREAD_ID,
                    turnId: "busy-origin-turn",
                    turn: { id: "busy-origin-turn" },
                  },
                },
              });
            }
            if (cut === "terminal") {
              // Simulate crash right after worker commits status + delivery_state='pending', before deliverOwnerWakeup runs.
              vi.spyOn(rt.registry, "deliverOwnerWakeup").mockImplementationOnce(async () => {
                // Process dies before enqueueing/submitting wakeup.
              });
            }
            if (cut === "failed-before-dispatch") {
              // Simulate refusal before provider dispatch (e.g., paused project wakeupPolicy === "discard" or missing thread).
              vi.spyOn(rt.registry, "deliverOwnerWakeup").mockRejectedValueOnce(
                new Error("This project discards wake-ups while paused."),
              );
            }
            if (cut === "lost-ack") {
              vi.spyOn(rt.store, "settleDispatchDelivery").mockImplementationOnce(() => {
                throw new Error("Simulated crash before durable delivery acknowledgement");
              });
            }

            await rt.assigned.dispatchOperator(
              {
                requestId,
                roleId: chief.id,
                updatedAt: chief.updatedAt,
                task: "Triage release work",
                title: "Triage release work",
                projectKey: PROJECT_A,
                origin: { backend: "codex", threadId: ORIGIN_THREAD_ID },
              },
              { registeredProjects: [PROJECT_A], pwragentRoot: tempDir },
            );
            await rt.assigned.waitForDispatch(requestId);

            // Immediately after Phase 1, worker task status MUST NEVER be rewritten by a delivery failure!
            const afterPhase1 = rt.store.getDispatch(requestId)!;
            expect(afterPhase1.status).toBe(outcome);
            if (cut === "queued") {
              expect(rt.registry.hasQueuedTurn({ backend: "codex", threadId: ORIGIN_THREAD_ID, queueEntryId })).toBe(true);
              expect(afterPhase1.deliveryState).toBe("pending");
              expect(afterPhase1.resultDelivered).toBe(false);
            } else if (cut === "terminal") {
              expect(afterPhase1.deliveryState).toBe("pending");
              expect(afterPhase1.resultDelivered).toBe(false);
            } else if (cut === "failed-before-dispatch") {
              expect(afterPhase1.deliveryState).toBe("failed");
              expect(afterPhase1.resultDelivered).toBe(false);
              expect(afterPhase1.deliveryError).toContain("discards wake-ups");
            } else if (cut === "dispatch") {
              expect(afterPhase1.deliveryState).toBe("uncertain");
              expect(afterPhase1.resultDelivered).toBe(false);
            } else if (cut === "lost-ack") {
              expect(afterPhase1.deliveryState).toBe("submitting");
              expect(afterPhase1.deliveryClaim).toBeTruthy();
              expect(afterPhase1.resultDelivered).toBe(false);
            } else if (cut === "accepted") {
              expect(afterPhase1.deliveryState).toBe("delivered");
              expect(afterPhase1.resultDelivered).toBe(true);
            }
          } finally {
            await rt.registry.close();
          }
        }

        // Phase 2 & Phase 3: True DB reopen + fresh DesktopBackendRegistry + recoverPendingDeliveries() twice!
        for (let restartPass = 0; restartPass < 2; restartPass++) {
          db.close();
          db = StateDb.open(dbPath);
          const rt = buildRuntime({ restarted: true });
          try {
            await rt.registry.listThreads();
            // Concurrent recovery calls must deduplicate by requestId without duplicate submissions.
            await Promise.all([
              rt.assigned.recoverPendingDeliveries(),
              rt.assigned.recoverPendingDeliveries(),
            ]);
          } finally {
            await rt.registry.close();
          }
        }

        const finalStore = new AssignedAgentStore(db, () => true);
        const finalRecord = finalStore.getDispatch(requestId)!;

        // 1. Original worker task outcome is strictly preserved across all cuts and restarts!
        expect(finalRecord.status).toBe(outcome);
        // 2. Worker was NEVER re-invoked during recovery!
        expect(workerThreadStarts).toHaveLength(1);
        expect(workerTurnStarts).toHaveLength(1);
        // 3. Exact at-most-once provider submission & honest final delivery state!
        if (cut === "failed-before-dispatch") {
          expect(originTurnStarts).toHaveLength(0);
          expect(finalRecord.deliveryState).toBe("failed");
          expect(finalRecord.resultDelivered).toBe(false);
        } else if (cut === "dispatch" || cut === "lost-ack") {
          // Claimed before provider submission: NEVER blindly retried on restart!
          expect(originTurnStarts).toHaveLength(1);
          expect(finalRecord.deliveryState).toBe("uncertain");
          expect(finalRecord.resultDelivered).toBe(false);
        } else {
          // terminal, queued, accepted -> delivered cleanly once!
          expect(originTurnStarts).toHaveLength(1);
          expect(finalRecord.deliveryState).toBe("delivered");
          expect(finalRecord.resultDelivered).toBe(true);
        }

        // 4. Zero assistant transcript output persisted anywhere in assigned_dispatches!
        const persistedDump = JSON.stringify(db.raw.prepare("SELECT * FROM assigned_dispatches").all());
        expect(persistedDump).not.toContain(WORKER_SECRET_OUTPUT);
      } finally {
        db.close();
        removeTempStateDbDir(tempDir);
      }
    });
  }
}

it("fences replayed role-dispatch queue entries and never marks delivered when a queued wakeup is cancelled before dispatch", async () => {
  const { dbPath, tempDir } = createTempStateDb("cos-delivery-cancel-");
  const db = StateDb.open(dbPath);
  try {
    const store = new AssignedAgentStore(db, () => true);
    const overlay = new SqliteOverlayStore(db);
    const client = new MockBackendClient({
      threads: [{
        id: ORIGIN_THREAD_ID,
        title: "Release planning",
        titleSource: "explicit",
        source: "codex",
        linkedDirectories: [{ id: PROJECT_A, label: "Project Alpha", path: "/work/project-alpha", kind: "local" }],
        updatedAt: 1760000000000,
      }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient: client,
      overlayStore: overlay,
      threadTitleGenerationService: null,
    });
    const assigned = new DesktopAssignedAgents(registry, store, tempDir);
    registry.assignedAgents = assigned;
    try {
      const chief = store.upsert({
        name: "Chief of Staff",
        slug: "chief-of-staff",
        description: "Standing triage",
        mode: "singleton",
        scope: "project",
        projectKey: PROJECT_A,
        defaultBackend: "codex",
        defaultModel: "test-model",
        defaultReasoningEffort: "medium",
        toolAllowlist: [],
      });
      store.beginDispatch({
        requestId: "req-cancel-1",
        roleId: chief.id,
        roleSlug: chief.slug,
        roleName: chief.name,
        projectKey: PROJECT_A,
        origin: { backend: "codex", threadId: ORIGIN_THREAD_ID },
        worker: { backend: "codex", threadId: "worker-1", turnId: "turn-1" },
        title: "Completed task whose queued wakeup is cancelled",
        status: "completed",
        deliveryState: "pending",
      });

      // Wrong origin thread cannot claim the delivery fence.
      expect(assigned.deliveryFence.claim({
        backend: "codex",
        threadId: "other-thread",
        id: "role-dispatch:req-cancel-1",
      })).toBeUndefined();

      // Cancelling an unclaimed queued entry marks delivery failed while keeping worker task completed!
      assigned.deliveryFence.cancel(
        { backend: "codex", threadId: ORIGIN_THREAD_ID, id: "role-dispatch:req-cancel-1" },
        "Cancelled by operator before sending.",
      );
      const afterCancel = store.getDispatch("req-cancel-1")!;
      expect(afterCancel.status).toBe("completed");
      expect(afterCancel.deliveryState).toBe("failed");
      expect(afterCancel.resultDelivered).toBe(false);
      expect(afterCancel.deliveryError).toBe("Cancelled by operator before sending.");

      // Subsequent claim on an already-failed delivery is refused.
      expect(assigned.deliveryFence.claim({
        backend: "codex",
        threadId: ORIGIN_THREAD_ID,
        id: "role-dispatch:req-cancel-1",
      })).toBeUndefined();
    } finally {
      await registry.close();
    }
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});
