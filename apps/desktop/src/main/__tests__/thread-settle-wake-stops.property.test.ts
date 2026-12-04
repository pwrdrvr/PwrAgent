import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ScheduledThreadAction } from "@pwragent/shared/contracts/scheduled-thread-actions";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import { stopSettledThreadWakes, type ThreadPendingWakeReaders } from "../app-server/thread-pending-wakes";

const THREAD = { backend: "claude" as const, threadId: "waiting" };

function readers(overrides: Partial<ThreadPendingWakeReaders>): ThreadPendingWakeReaders {
  return {
    prWatches: async () => [], prWatchHistory: async () => [], autoFix: async () => [], dependencies: async () => [],
    scheduledActions: () => ({ actions: [] }), monitors: () => [], monitorWakesTripped: () => false,
    recentSubAgents: async () => [], backendTasks: async () => [], backendWakes: () => [],
    hold: async () => undefined, heldEntries: () => [],
    ...overrides,
  };
}

const prWatch = ({ watchId }: { watchId: string }) => ({
  watchId, backend: "claude" as const, threadId: "waiting", prKey: "github/acme/widgets#3174",
  prUrl: "https://github.com/acme/widgets/pull/3174", prNumber: 3174, headSha: "abc1234",
  notifyOn: ["success" as const, "failure" as const], createdAt: 3_000, failureHandledByAutoFix: false,
});

const dependency = (overrides: Partial<ThreadDependency>): ThreadDependency => ({
  id: "dep-1", backend: "claude", threadId: "waiting",
  conditions: [{ backend: "codex", threadId: "lease", when: "turn_completed" }],
  mode: "all", onFailure: "notify", status: "waiting", evidence: [], createdAt: 2_000, updatedAt: 2_000,
  ...overrides,
});

const scheduled = (overrides: Partial<ScheduledThreadAction>): ScheduledThreadAction => ({
  id: "scheduled-action:1", backend: "claude", threadId: "waiting", kind: "turn", origin: "desktop",
  status: "scheduled", scheduledFor: 9_000, displayText: "Rebase on main.", createdAt: 1_000, updatedAt: 1_000,
  ...overrides,
});

const task = ({ processId }: { processId: string }) => ({
  itemId: "tool-1", processId, command: "pnpm test", cwd: "/repo", background: true, startedAt: 4_000,
});

const claudeWake = () => ({
  id: "a1b2c3d4", origin: "loop_wakeup" as const, schedule: "5 14 3 11 *", recurring: false,
  prompt: "/loop check the deploy", nextFireAt: 5_000, createdAt: 4_500,
});

const heldEntry = ({ entryId }: { entryId: string }) => ({
  entryId, origin: "manual" as const, createdAt: 2_000, holdReason: "This thread is locked.", text: "Rebase on main.",
});

describe("Settle's wake stops", () => {
  /**
   * The rule: after Settle, nothing that could start a turn on the thread
   * from idle is left, and Settle touches nothing else. PR watches, waiting
   * dependencies, scheduled or held actions and monitors stop, each once. A
   * compaction-recovery hook, an ended dependency or action, a background
   * task, a backend's own schedule and a held send are left alone. So are a
   * wait that holds the thread's merge (a guard the operator set, not only a
   * wake) and a resource checkout continuation (cancelling it would orphan
   * the queued request, whose grant then holds the resource unused).
   */
  const ids = (prefix: string) => fc.uniqueArray(fc.integer({ min: 1, max: 9 }), { maxLength: 4 }).map((values) => values.map((value) => `${prefix}-${value}`));
  it("stops exactly the wakes that would un-settle the thread", async () => {
    await fc.assert(fc.asyncProperty(
      ids("watch"),
      fc.array(fc.record({
        status: fc.constantFrom<ThreadDependency["status"]>("waiting", "ready", "delivered", "cancelled"),
        kind: fc.constantFrom("plain", "compaction", "holdMerge", "checkout"),
      }), { maxLength: 4 }),
      fc.array(fc.constantFrom<ScheduledThreadAction["status"]>("scheduled", "held", "started", "cancelled"), { maxLength: 4 }),
      ids("monitor"), ids("task"), ids("held"),
      async (watchIds, dependencies, actions, monitorIds, taskIds, heldIds) => {
        const calls: string[] = [];
        const record = (entry: string) => { calls.push(entry); };
        await stopSettledThreadWakes(readers({
          prWatches: async () => watchIds.map((watchId) => prWatch({ watchId })),
          dependencies: async () => dependencies.map(({ status, kind }, index) => dependency({
            id: `dep-${index}`, status,
            ...(kind === "compaction" ? { conditions: [{ backend: "claude", threadId: "waiting", when: "compaction_completed" }] } : {}),
            ...(kind === "holdMerge" ? { holdMerge: true } : {}),
            ...(kind === "checkout" ? { conditions: [{ backend: "claude", threadId: "", when: "resource_checkout",
              resourceCheckout: { resourceId: "machine:cpu", requestKey: `request-${index}` } }] } : {}),
          })),
          scheduledActions: () => ({ actions: actions.map((status, index) => scheduled({ id: `action-${index}`, status })) }),
          monitors: () => monitorIds.map((monitorId) => ({ monitorId, task: "Watch", backend: "claude", createdAt: 1, lastActivityAt: 1, pollIntervalSeconds: 60 })),
          backendTasks: async () => taskIds.map((processId) => task({ processId })),
          backendWakes: () => [claudeWake()],
          heldEntries: () => heldIds.map((entryId) => heldEntry({ entryId })),
        }), {
          cancelPrWatch: async (_thread, id) => { record(`pr_watch:${id}`); return { ok: true }; },
          cancelDependency: async (_thread, id) => record(`dependency:${id}`),
          stopMonitor: async (_thread, id) => record(`monitor:${id}`),
          cancelScheduledAction: async (_thread, id) => record(`scheduled_action:${id}`),
          stopBackendTask: async (_thread, id) => record(`backend_task:${id}`),
          discardHeldMessage: async (_thread, id) => record(`held_message:${id}`),
        }, THREAD);
        const expected = [
          ...watchIds.map((id) => `pr_watch:${id}`),
          ...dependencies.flatMap(({ status, kind }, index) =>
            (status === "waiting" || status === "ready") && kind === "plain" ? [`dependency:dep-${index}`] : []),
          ...actions.flatMap((status, index) => status === "scheduled" || status === "held" ? [`scheduled_action:action-${index}`] : []),
          ...monitorIds.map((id) => `monitor:${id}`),
        ];
        expect([...calls].sort()).toEqual(expected.sort());
      },
    ));
  });

});
