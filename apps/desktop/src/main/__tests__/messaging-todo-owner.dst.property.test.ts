import fc from "fast-check";
import { expect, it } from "vitest";
import type { MessagingBindingRecord, MessagingSurfaceIntent } from "@pwragent/messaging-interface";
import { PERMISSIVE_CAPABILITY_PROFILE } from "@pwragent/messaging-interface/testing";
import type { ListThreadTodosResponse, ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { MessagingTodoWorkflow, type MessagingTodoWorkflowHost } from "../messaging/core/messaging-todo-workflow";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

type ReadOutcome = "open" | "unavailable" | "busy" | "error";

async function replayOwnerReads(scheduler: fc.Scheduler, outcomes: ReadOutcome[]) {
  const clock = createSimulatedClock();
  const federationTarget = { scope: "remote", instanceId: "peer" } as const;
  const surface = { channel: "telegram", id: "review-card" } as const;
  let binding: MessagingBindingRecord = {
    id: "binding", backend: "codex", threadId: "thread", createdAt: clock.now(), updatedAt: clock.now(),
    channel: { channel: "telegram", conversation: { id: "topic", kind: "topic", parentId: "group" } },
    federatedThread: { backend: "codex", threadId: "thread", target: federationTarget },
    authorizedActorIds: ["operator"], todoSurface: surface, pinnedTodoSurface: surface,
  };
  const todo: ThreadTodo = {
    id: "todo", kind: "review", title: "Review the change", status: "open", action: { type: "start_review" },
    backend: binding.backend, threadId: binding.threadId, createdAt: clock.now(), updatedAt: clock.now(),
  };
  const delivered: MessagingSurfaceIntent[] = [];
  let reads = 0;
  let open = true;
  const step = async <T>(label: string, run: () => T): Promise<T> => {
    await scheduler.schedule(Promise.resolve(), label);
    return run();
  };
  const host = {
    filterBindingsForChannel: (bindings: MessagingBindingRecord[]) => bindings,
    newIntentId: (prefix: string) => prefix,
    deliver: async (intent: MessagingSurfaceIntent) => step("provider delivery", () => {
      delivered.push(intent);
      return { channel: "telegram", deliveredAt: clock.now(), surface,
        outcome: intent.kind === "dismiss" ? "dismissed" : "updated" } as const;
    }),
  } satisfies Partial<MessagingTodoWorkflowHost>;
  const workflow = new MessagingTodoWorkflow({
    now: clock.now,
    capabilityProfile: PERMISSIVE_CAPABILITY_PROFILE,
    logger: {},
    host: () => host as MessagingTodoWorkflowHost,
    store: {
      findActiveBindings: () => step("all bindings", () => [binding]),
      findActiveBindingsForThread: () => step("thread bindings", () => [binding]),
      findActiveBindingForChannel: () => step("channel binding", () => binding),
      findActivePendingIntentForChannel: () => step("active intent", () => undefined),
      getBinding: () => step("binding", () => binding),
      getPendingIntent: () => step("pending intent", () => undefined),
      deletePendingIntent: () => step("delete intent", () => undefined),
      upsertPendingIntent: (intent) => step("save intent", () => intent),
      upsertBinding: (updated) => step("save binding", () => binding = updated),
    },
    backend: {
      listThreadTodos: () => step("owner to-do snapshot", (): ListThreadTodosResponse => {
        if (!open) return { todos: [] };
        switch (outcomes[reads++ % outcomes.length]) {
          case "unavailable": return { todos: [], unavailableInstances: [{ instanceId: "peer", label: "Peer", reason: "disconnected" }] };
          case "busy": return { todos: [], busyThreads: [{ federationTarget, backend: binding.backend, threadId: binding.threadId }] };
          case "error": return { todos: [], errors: ["Owner did not complete the read"] };
          default: return { todos: [todo] };
        }
      }),
      listScheduledThreadActions: () => step("owner review queue", () => ({ actions: [] })),
    },
  });
  const refresh = () => workflow.handleThreadTodosChanged({ backend: "codex", threadId: "thread", federationTarget, at: clock.now() });
  const settle = async (work: Promise<unknown>) => {
    let done = false;
    const result = work.finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    await result;
  };
  try {
    // Read each reply once, then overlap duplicate hints through the coalescer.
    for (let index = 0; index < outcomes.length; index++) {
      clock.advance(1);
      await settle(refresh());
    }
    await settle(Promise.all([refresh(), refresh(), refresh()]));
    expect(binding.todoSurface).toEqual(surface);
    expect(delivered.filter((intent) => intent.id === "todo-retire" || intent.kind === "dismiss")).toEqual([]);

    open = false;
    await settle(refresh());
    expect(binding.todoSurface).toBeUndefined();
    expect(delivered.filter((intent) => intent.id === "todo-retire")).toHaveLength(1);
  } finally {
    clock.restore();
  }
}

it.each(["unavailable", "busy"] as const)("keeps the pinned review card through a %s owner response", async (outcome) => {
  await replayOwnerReads(fc.schedulerFor(Array.from({ length: 100 }, (_, i) => i + 1)), [outcome]);
});

it("retires a review card only after the owner gives an authoritative empty snapshot", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(), fc.array(fc.constantFrom<ReadOutcome>("open", "unavailable", "busy", "error"), { minLength: 1, maxLength: 6 }),
    replayOwnerReads,
  ), { numRuns: dstRunCount(5) });
});
