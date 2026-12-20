import { rm } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { ThreadTodoStore } from "@pwragent/sqlite-storage/thread-todo-store";
import type { SetThreadTodoItemCheckedRequest } from "@pwragent/shared/contracts/thread-todos";
import type { MessagingInboundCallbackEvent, MessagingSurfaceIntent } from "@pwragent/messaging-interface";
import { MessagingActivityLog } from "../storage/messaging-activity-log";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { createTempStateDb } from "./sqlite-test-utils";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { messagingInboundHarness } from "./fixtures/messaging-inbound-harness";

it("budgets messaging blocker inspection and explicit completion including replay", async () => {
  const previous = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { tempDir } = createTempStateDb("messaging-prerequisite-budget-");
  const h = await messagingInboundHarness({ dbPath: path.join(tempDir, "state.db") });
  try {
    const activity = new MessagingActivityLog(h.db);
    h.controllerOptions.activityLog = () => activity;
    const store = new ThreadTodoStore(h.db);
    let clock = 10000;
    const service = new ThreadTodoService({ store, now: () => ++clock });
    const todo = store.insert({ id: "blocked", backend: "codex", threadId: "fixture-thread", kind: "handoff",
      title: "Fixture task", action: { type: "start_thread", prompt: "Work" },
      items: [{ id: "clone", text: "Clone repository", checked: false, prerequisite: true }], now: ++clock });
    Object.assign(h.backend, {
      listThreadTodos: async () => ({ todos: [service.get(todo.id)!] }),
      setThreadTodoItemChecked: async (req: SetThreadTodoItemCheckedRequest) => ({
        todo: service.setItemsChecked({ id: req.id, check: [req.itemId], uncheck: [], prerequisiteAcknowledgement: req.prerequisiteAcknowledgement }),
      }),
    });
    const click = (actionId: string, value: MessagingInboundCallbackEvent["value"]) => h.controller.handleInboundEvent({
      ...h.event(), kind: "callback", actionId, value, interaction: { channel: "telegram", id: `interaction-${++clock}` },
    });
    await click("todo:refresh", { todoId: todo.id });
    const inspect = await measureSqliteWrites(() => click("todo:blockers", { todoId: todo.id }));
    expectSqliteWriteBudget({ scenario: "messaging-todo-blocker-inspect", writes: inspect.writes,
      note: "One explicit blocker inspection; no timer or streamed-event writes." });
    const last = h.deliveries.at(-1) as MessagingSurfaceIntent;
    if (last.kind !== "status") throw new Error("Expected blocker inspection");
    const ack = last.actions?.find((action) => action.id === "todo:item:complete");
    expect(ack).toBeDefined();
    const complete = await measureSqliteWrites(() => click("todo:item:complete", ack!.value));
    expectSqliteWriteBudget({ scenario: "messaging-todo-blocker-complete", writes: complete.writes,
      note: "One human prerequisite acknowledgement, audit, blocker pending-intent cleanup and navigator refresh; no start." });
    expect(service.get(todo.id)?.items?.[0]?.checked).toBe(true);
    const replay = await measureSqliteWrites(() => click("todo:item:complete", ack!.value));
    expectSqliteWriteBudget({ scenario: "messaging-todo-blocker-replay", writes: replay.writes,
      note: "Stale acknowledgement rechecks and refreshes; no repeated prerequisite write." });
  } finally {
    await h.close();
    if (previous === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = previous;
    await rm(tempDir, { recursive: true, force: true });
  }
});
