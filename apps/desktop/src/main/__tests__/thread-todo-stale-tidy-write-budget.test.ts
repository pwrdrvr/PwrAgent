import { rm } from "node:fs/promises";
import { afterEach, expect, it } from "vitest";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import {
  partitionThreadTodosByStaleness,
  type ThreadTodoStalenessThreadContext,
} from "@pwragent/shared/thread-todo-staleness";
import { ThreadTodoStore } from "@pwragent/sqlite-storage/thread-todo-store";
import {
  FederatedThreadTodoService,
  remoteThreadTodoId,
} from "../federation/federation-thread-todos";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb } from "./sqlite-test-utils";

const NOW = 1_800_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

it("adds zero SQLite commits when scanning 8,000 threads and 200 cards for staleness, and 1 commit on batch tidy of 25 local cards", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("pwragent-stale-todo-budget-");
  const db = StateDb.open(dbPath);
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  const store = new ThreadTodoStore(db);
  let clock = NOW - 10 * DAY_MS;
  const service = new ThreadTodoService({
    store,
    now: () => ++clock,
  });

  // Setup outside measurement: seed 25 stale local cards (and 5 active cards).
  const staleIds: string[] = [];
  for (let i = 0; i < 25; i += 1) {
    const card = store.insert({
      id: `stale-card-${i}`,
      backend: "codex",
      threadId: `stale-thread-${i}`,
      kind: "reminder",
      title: `Plan: stale card ${i}`,
      items: [
        { id: "step-1", text: "Step 1", checked: true },
        { id: "step-2", text: "Step 2", checked: true },
      ],
      now: ++clock,
    });
    staleIds.push(card.id);
  }
  for (let i = 0; i < 5; i += 1) {
    store.insert({
      id: `active-card-${i}`,
      backend: "codex",
      threadId: `active-thread-${i}`,
      kind: "reminder",
      title: `Active task ${i}`,
      items: [{ id: "step-1", text: "Remaining step", checked: false }],
      now: ++clock,
    });
  }

  const openTodos = store.list({ status: "open" });
  const threads = new Map<string, ThreadTodoStalenessThreadContext>();
  for (let i = 0; i < 8_000; i += 1) {
    const key = buildThreadIdentityKey("codex", `dormant-${i}`);
    threads.set(key, {
      threadKey: key,
      running: false,
      locked: i % 2 === 0,
      updatedAt: NOW - 10 * DAY_MS,
    });
  }

  const scanMeasurement = await measureSqliteWrites(() => {
    const partition = partitionThreadTodosByStaleness(openTodos, threads, { now: NOW });
    expect(partition.stale).toHaveLength(25);
    expect(partition.active).toHaveLength(5);
  });

  expectSqliteWriteBudget({
    scenario: "thread-todo-stale-scan-8000-threads",
    writes: scanMeasurement.writes,
    note: "Pure stale-todo scan over 8,000 dormant threads + open cards performs 0 SQLite commits (0 MB/day)",
  });
  expect(scanMeasurement.writes.commits).toBe(0);

  // Batch-tidy all 25 local stale cards in ONE SQLite transaction (1 commit total).
  const batchMeasurement = await measureSqliteWrites(() => {
    const result = service.resolveBatch(
      staleIds.map((id) => ({ id, status: "done" as const, allowOpenItems: true })),
    );
    expect(result.todos).toHaveLength(25);
    expect(result.failed).toHaveLength(0);
    // Repeat batch on already-resolved cards -> 0 extra commits!
    const repeat = service.resolveBatch(
      staleIds.map((id) => ({ id, status: "done" as const, allowOpenItems: true })),
    );
    expect(repeat.todos).toHaveLength(0);
  });

  expectSqliteWriteBudget({
    scenario: "thread-todo-stale-tidy-batch-25",
    writes: batchMeasurement.writes,
    note: "Batch tidying 25 local stale cards + idempotent repeat commits once in one IMMEDIATE transaction",
  });
  expect(batchMeasurement.writes.commits).toBe(1);
});

it("routes mixed local + federated stale tidy cleanly to each card's owning host", async () => {
  const localCalls: Array<{ ids: string[] }> = [];
  const remoteCalls: Array<{ instanceId: string; id: string; status: string }> = [];

  const localOps = {
    resolveTodosBatch: (req: { items: Array<{ id: string; status: "done" | "dismissed" }> }) => {
      localCalls.push({ ids: req.items.map((item) => item.id) });
      return {
        todos: req.items.map((item) => ({
          id: item.id,
          backend: "codex" as const,
          threadId: "local-1",
          kind: "reminder" as const,
          status: item.status,
          title: "Local stale",
          createdAt: NOW,
          updatedAt: NOW,
        })),
      };
    },
  } as never;

  const federated = new FederatedThreadTodoService({
    local: localOps,
    remote: async (target, operation, req) => {
      expect(operation).toBe("resolveTodo");
      const r = req as { id: string; status: "done" | "dismissed" };
      remoteCalls.push({ instanceId: target.instanceId, id: r.id, status: r.status });
      return {
        todo: {
          id: r.id,
          backend: "codex" as const,
          threadId: "remote-1",
          kind: "reminder" as const,
          status: r.status,
          title: "Remote stale",
          createdAt: NOW,
          updatedAt: NOW,
        },
      } as never;
    },
    mountedThreads: async () => [],
  });

  const remoteId = remoteThreadTodoId({ scope: "remote", instanceId: "peer-studio" }, "card-remote-9");
  const result = await federated.request("resolveTodosBatch", {
    items: [
      { id: "card-local-1", status: "done", allowOpenItems: true },
      { id: "card-local-2", status: "dismissed", allowOpenItems: true },
      { id: remoteId, status: "done", allowOpenItems: true },
    ],
  });

  expect(localCalls).toEqual([{ ids: ["card-local-1", "card-local-2"] }]);
  expect(remoteCalls).toEqual([{ instanceId: "peer-studio", id: "card-remote-9", status: "done" }]);
  expect(result.todos.map((t) => t.id)).toEqual(["card-local-1", "card-local-2", remoteId]);
});
