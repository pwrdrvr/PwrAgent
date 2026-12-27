import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { record } from "@pwragent/federation/pwf3-navigation/wire";
import { ConnectActionReceipts } from "@pwragent/owner-core/connect-action-receipts";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { attachSqliteWriteMetrics, measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { expect, it, onTestFinished } from "vitest";
import { createThreadDispatch, createThreadLookup, todoActionDispatch } from "../../../../../packages/federation/relay/viewer";
import { ThreadTodoError } from "../thread-todos/thread-todo-service";
import { actionRefusal, ConnectActions, type ConnectActionsPort } from "../federation/connect-actions";
import { createPwf3ReceiptStore } from "../storage/desktop-pwf3-receipts";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createSimulatedClock } from "./helpers/dst-kit";

it("reopens completed starts and interrupted actions without replaying either effect", async () => {
  const directory = mkdtempSync(join(tmpdir(), "connect-actions-"));
  const clock = createSimulatedClock();
  let db: StateDb;
  onTestFinished(() => {
    clock.restore();
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  });

  let starts = 0, actions = 0;
  const owner = "studio";
  const caller = { owner, receipts: "phone:a@gateway", allows: () => true };
  const id = "00000000-0000-4000-8000-000000000001";
  const target = { id: "thread", backend: "codex" };
  const start = record(await createThreadDispatch(owner, id, Date.now(), "codex", "scratch", "model", "private title",
    { access: "auto", effort: "high", environment: "" }));
  const action = record(await todoActionDispatch(owner, target, id, Date.now(), "card", 10, "start_review"));
  const denied = record(await todoActionDispatch(owner, target, "00000000-0000-4000-8000-000000000002",
    Date.now(), "gone", 10, "start_review"));
  const successful = record(await todoActionDispatch(owner, target, "00000000-0000-4000-8000-000000000003",
    Date.now(), "launch", 10, "start_thread"));
  const diagnostic = "private " + "界".repeat(400);
  let refusals = 0, launches = 0;
  function open() {
    db?.close();
    db = StateDb.open(join(directory, "state.db"));
    attachSqliteWriteMetrics({ db: db.raw, dbPath: db.raw.name });
    return new ConnectActions({
      actionReceipts: () => new ConnectActionReceipts(createPwf3ReceiptStore(db), encodeCbor),
      index: async () => ({ threads: [{ id: "thread", source: "codex" }] }),
      backends: () => [{ id: "codex", label: "Codex" }],
      prepareThread: async () => async () => ({
        threadId: "created-" + ++starts, backend: "codex", executionMode: "auto",
        setupFailure: { phase: "setup", message: "private output", worktreeCleanupAvailable: false },
      }),
      todos: {
        runAction: async ({ id }: { id: string }) => {
          if (id === "gone") {
            refusals++;
            throw new ThreadTodoError("not_found", "private refusal detail");
          }
          if (id === "launch") {
            launches++;
            return { updatedAt: 42, result: "private result",
              startedThread: { backend: "codex", threadId: "launched", setupFailure: diagnostic } };
          }
          actions++;
          throw new Error("Lost result after effect");
        },
      },
    } as unknown as ConnectActionsPort, () => {});
  }

  const first = open();
  const create = await measureSqliteWrites(() => first.command("thread.create", true, start, caller));
  expectSqliteWriteBudget({ scenario: "connect-action-create", writes: create.writes,
    note: "First phone action in an hour, including sweep, admission and completion" });
  expect(record(create.result.get(9)).get(1)).toBe("created-1");
  const interrupted = await measureSqliteWrites(() =>
    expect(first.command("todo.action", true, action, caller)).rejects.toMatchObject({ wireCode: E.ERR_INTERNAL }));
  expectSqliteWriteBudget({ scenario: "connect-action-interrupted", writes: interrupted.writes,
    note: "Phone to-do admitted but no result returned" });

  const refusal = await measureSqliteWrites(() => first.command("todo.action", true, denied, caller).catch(actionRefusal));
  expect(refusal.result).toEqual({ code: E.ERR_RESOURCE_NOT_FOUND, message: "private refusal detail" });
  expectSqliteWriteBudget({ scenario: "connect-action-refusal", writes: refusal.writes,
    note: "Phone to-do claim and terminal refusal code, without error text" });
  const completed = await measureSqliteWrites(() => first.command("todo.action", true, successful, caller));
  const live = record(completed.result.get(9));
  const started = record(live.get(2));
  expect(started.get(2)).toBe("launched");
  expect(started.get(5)).toBe("private " + "界".repeat(338));
  expect(live.get(3)).toBe("private result");
  expectSqliteWriteBudget({ scenario: "connect-action-success", writes: completed.writes,
    note: "Phone to-do start and completion with redacted output" });
  const reopened = open();
  const retry = await measureSqliteWrites(async () => {
    expect(await reopened.command("todo.action", true, denied, caller).catch(actionRefusal))
      .toEqual({ code: E.ERR_RESOURCE_NOT_FOUND });
    expect(refusals).toBe(1);
    const replay = record((await reopened.command("todo.action", true, successful, caller)).get(9));
    expect(Buffer.from(replay.get(1) as Uint8Array)).toEqual(live.get(1));
    expect(Buffer.from(replay.get(1) as Uint8Array).readBigUInt64BE()).toBe(42n);
    expect(record(replay.get(2)).get(2)).toBe("launched");
    expect(record(replay.get(2)).get(5)).toBe("Setup failed.");
    expect(replay.has(3)).toBe(false);
    expect(launches).toBe(1);
    const result = await reopened.command("thread.create", true, start, caller);
    expect(record(result.get(9)).get(1)).toBe("created-1");
    expect(await reopened.command("thread.create", false, record(createThreadLookup(owner, id)), caller)).toEqual(result);
    await expect(reopened.command("todo.action", true, action, caller)).rejects.toMatchObject({ wireCode: E.ERR_INTERNAL });
  });
  expect(retry.writes.commits).toBe(0);
  const rows = db!.raw.prepare("SELECT receipt_json FROM pwf3_command_events").pluck().all();
  expect(rows).toHaveLength(7);
  expect(rows.join("")).not.toMatch(/private|typedInput|high|start_review/);

  // A different handler sweeps the shared log, then wall time rolls back.
  const store = createPwf3ReceiptStore(db!);
  const now = clock.advance(3_600_001);
  const sweep = await measureSqliteWrites(() => store.transaction(() => store.pruneExpired(BigInt(now))));
  expectSqliteWriteBudget({ scenario: "connect-action-sweep", writes: sweep.writes,
    note: "Native sweep removes expired phone actions and fences clock rollback" });
  clock.jump(-3_600_001);
  await expect(open().command("thread.create", true, start, caller)).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
  expect({ starts, actions }).toEqual({ starts: 1, actions: 1 });
});
