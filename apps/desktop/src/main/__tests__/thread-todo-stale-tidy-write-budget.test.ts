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

it("preserves already-resolved cards when resolveBatch submits the opposite terminal status (0 writes)", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("pwragent-stale-todo-conflict-");
  const db = StateDb.open(dbPath);
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(tempDir, { recursive: true, force: true });
  });
  let clock = NOW;
  const store = new ThreadTodoStore(db);
  const service = new ThreadTodoService({
    store,
    now: () => ++clock,
  });
  const doneCard = store.insert({
    id: "conflict-done-1",
    backend: "codex",
    threadId: "thread-conflict-1",
    kind: "reminder",
    title: "Already finished card",
    now: ++clock,
  });
  const finished = service.resolve({ id: doneCard.id, status: "done", resolution: "handled_elsewhere" });
  const dismissedCard = store.insert({
    id: "conflict-dismissed-2",
    backend: "codex",
    threadId: "thread-conflict-2",
    kind: "reminder",
    title: "Already dismissed card",
    now: ++clock,
  });
  const dismissed = service.resolve({ id: dismissedCard.id, status: "dismissed" });

  const measurement = await measureSqliteWrites(() => {
    const result = service.resolveBatch([
      { id: doneCard.id, status: "dismissed", allowOpenItems: true },
      { id: dismissedCard.id, status: "done", allowOpenItems: true },
    ]);
    expect(result.todos).toEqual([]);
    expect(result.failed).toEqual([
      { id: doneCard.id, error: "To-do is already done." },
      { id: dismissedCard.id, error: "To-do is already dismissed." },
    ]);
  });

  expect(measurement.writes.commits).toBe(0);
  expect(store.get(doneCard.id)).toEqual(finished);
  expect(store.get(dismissedCard.id)).toEqual(dismissed);
});

it("batches remote cards per peer via resolveTodosBatch and falls back to resolveTodo only on method_not_found", async () => {
  const localCalls: Array<{ ids: string[] }> = [];
  const remoteBatchCalls: Array<{ instanceId: string; ids: string[] }> = [];
  const remoteFallbackCalls: Array<{ instanceId: string; id: string; status: string }> = [];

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
      if (operation === "resolveTodosBatch") {
        const batchReq = req as { items: Array<{ id: string; status: "done" | "dismissed" }> };
        if (target.instanceId === "peer-legacy") {
          throw Object.assign(new Error("Method not found"), { code: "method_not_found" });
        }
        remoteBatchCalls.push({ instanceId: target.instanceId, ids: batchReq.items.map((item) => item.id) });
        const okItems = batchReq.items.filter((item) => item.id !== "card-missing");
        const failedItems = batchReq.items.filter((item) => item.id === "card-missing");
        return {
          todos: okItems.map((item) => ({
            id: item.id,
            backend: "codex" as const,
            threadId: "remote-1",
            kind: "reminder" as const,
            status: item.status,
            title: "Remote stale",
            createdAt: NOW,
            updatedAt: NOW,
          })),
          failed: failedItems.map((item) => ({ id: item.id, error: "To-do not found." })),
        } as never;
      }
      expect(operation).toBe("resolveTodo");
      const r = req as { id: string; status: "done" | "dismissed" };
      remoteFallbackCalls.push({ instanceId: target.instanceId, id: r.id, status: r.status });
      return {
        todo: {
          id: r.id,
          backend: "codex" as const,
          threadId: "remote-legacy",
          kind: "reminder" as const,
          status: r.status,
          title: "Legacy remote stale",
          createdAt: NOW,
          updatedAt: NOW,
        },
      } as never;
    },
    mountedThreads: async () => [],
  });

  const remoteA1 = remoteThreadTodoId({ scope: "remote", instanceId: "peer-studio" }, "card-remote-9");
  const remoteA2 = remoteThreadTodoId({ scope: "remote", instanceId: "peer-studio" }, "card-remote-10");
  const remoteMissing = remoteThreadTodoId({ scope: "remote", instanceId: "peer-studio" }, "card-missing");
  const remoteLegacy = remoteThreadTodoId({ scope: "remote", instanceId: "peer-legacy" }, "card-old-1");
  const result = await federated.request("resolveTodosBatch", {
    items: [
      { id: "card-local-1", status: "done", allowOpenItems: true },
      { id: "card-local-2", status: "dismissed", allowOpenItems: true },
      { id: remoteA1, status: "done", allowOpenItems: true },
      { id: remoteA2, status: "dismissed", allowOpenItems: true },
      { id: remoteMissing, status: "done", allowOpenItems: true },
      { id: remoteLegacy, status: "done", allowOpenItems: true },
    ],
  });

  expect(localCalls).toEqual([{ ids: ["card-local-1", "card-local-2"] }]);
  // All 3 cards on peer-studio went in ONE batched RPC (not 3 resolveTodo calls).
  expect(remoteBatchCalls).toEqual([{ instanceId: "peer-studio", ids: ["card-remote-9", "card-remote-10", "card-missing"] }]);
  // Only the older peer returning method_not_found fell back to per-item resolveTodo.
  expect(remoteFallbackCalls).toEqual([{ instanceId: "peer-legacy", id: "card-old-1", status: "done" }]);
  expect(result.todos.map((t) => t.id)).toEqual(["card-local-1", "card-local-2", remoteA1, remoteA2, remoteLegacy]);
  expect(result.failed).toEqual([{ id: remoteMissing, error: "To-do not found." }]);
});
