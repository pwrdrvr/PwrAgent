import fs from "node:fs";
import { FederatedOperatorRequestService } from "../federation/federation-operator-requests";
import { disposeOperatorRequestService, installOperatorRequestService, localOperatorQuestionOperations, readLocalOperatorQueue } from "../operator-requests/operator-request-runtime";
import { projectOperatorItemKey } from "@pwragent/shared/contracts/operator-requests";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerBackendKind,
  AppServerPendingRequestNotification,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { OperatorRequestsChangedEvent } from "@pwragent/shared/contracts/operator-requests";
import {
  codexAsyncQuestionItemId,
  formatCodexAsyncQuestionReply,
} from "@pwragent/shared/codex-async-questions";
import {
  operatorQuestionItemKey,
  operatorServerRequestItemKey,
} from "@pwragent/shared/contracts/operator-requests";
import {
  OperatorRequestService,
  type OperatorRequestRegistry,
} from "../operator-requests/operator-request-service";
import {
  OPERATOR_REQUEST_RETENTION_MS,
  OperatorRequestStore,
} from "../storage/operator-request-store";
import { StateDb } from "../state/state-db";
import {
  SQLITE_WRITE_METRICS_ENV,
  measureSqliteWrites,
  resetSqliteWriteMetrics,
} from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

type FakeRegistry = OperatorRequestRegistry & {
  pending: Array<{ backend: AppServerBackendKind; notification: AppServerPendingRequestNotification }>;
  emit: (event: AgentEvent) => void;
  listenerCount: () => number;
  titles: Map<string, string>;
  getThreadInfo: (identity: { backend: AppServerBackendKind; threadId: string }) => { title: string } | undefined;
};

function createRegistry(): FakeRegistry {
  const listeners = new Set<(event: AgentEvent) => void | Promise<void>>();
  const registry: FakeRegistry = {
    pending: [],
    titles: new Map(),
    getThreadInfo: ({ backend, threadId }) => {
      const title = registry.titles.get(`${backend}:${threadId}`);
      return title ? { title } : undefined;
    },
    listPendingServerRequests: () => registry.pending,
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (event) => {
      for (const listener of listeners) void listener(event);
    },
    listenerCount: () => listeners.size,
  };
  return registry;
}

function approval(threadId: string, requestId: string): AppServerPendingRequestNotification {
  return {
    method: "item/commandExecution/requestApproval",
    params: { threadId, turnId: "turn-1", requestId, command: "pnpm test" },
  } as unknown as AppServerPendingRequestNotification;
}

function event(notification: { method: string; params: unknown }, remote = false): AgentEvent {
  return {
    backend: "codex",
    notification,
    ...(remote ? { federationTarget: { scope: "remote", instanceId: "peer-1" } } : {}),
  } as unknown as AgentEvent;
}

function askedEvent(threadId: string, messageId: string): AgentEvent {
  return event({
    method: "item/completed",
    params: {
      threadId,
      turnId: "turn-1",
      item: {
        type: "agentMessage",
        id: messageId,
        text: "Which environment?",
        delivery: "async",
        questions: [{ title: "Which environment?", options: ["Staging", "Production"] }],
      },
    },
  });
}

function replyEvent(threadId: string, messageId: string): AgentEvent {
  return event({
    method: "item/completed",
    params: {
      threadId,
      turnId: "turn-2",
      item: {
        type: "userMessage",
        id: "user-1",
        content: [{
          type: "text",
          text: formatCodexAsyncQuestionReply([{
            questionItemId: codexAsyncQuestionItemId(messageId, 0),
            question: "Which environment?",
            answer: "Staging",
          }]),
        }],
      },
    },
  });
}

/** A database passed in is the caller's to close. */
function createService(existing?: StateDb) {
  const db = existing ?? openInMemoryStateDb();
  if (!existing) cleanups.push(() => db.close());
  const registry = createRegistry();
  const store = new OperatorRequestStore(db);
  const broadcasts: OperatorRequestsChangedEvent[] = [];
  let now = 1_000;
  const service = new OperatorRequestService({
    registry,
    store,
    broadcast: (change) => broadcasts.push(change),
    now: () => now,
  });
  cleanups.push(() => service.stop());
  return {
    broadcasts,
    db,
    registry,
    service,
    store,
    setNow: (value: number) => {
      now = value;
    },
  };
}

describe("OperatorRequestService", () => {
  it("says that a question may be answered again when a queued message of its thread is dropped", () => {
    const { broadcasts, registry, service, store } = createService();
    service.start();
    registry.emit(askedEvent("first", "msg"));
    broadcasts.length = 0;
    const reads = vi.spyOn(store, "listOpenQuestions");
    const queue = (threadId: string, status: string) => registry.emit({ backend: "codex", notification: {
      method: "thread/turnQueue/updated", params: { threadId, queueEntryId: "entry", status } } } as never);
    for (const status of ["queued", "started", "cancelled", "failed"]) queue("first", status);
    // Nothing waits on the operator there.
    queue("second", "cancelled");
    expect(broadcasts).toEqual(["cancelled", "failed"].map(() => ({ reason: "questions", backend: "codex", threadId: "first" })));
    expect(reads).not.toHaveBeenCalled();
  });

  it("reads the whole queue for a phone's dashboard with one scan of each part and no seen marks", () => {
    const { registry, service, store } = createService();
    installOperatorRequestService(service);
    cleanups.push(disposeOperatorRequestService);
    service.start();
    registry.emit(askedEvent("first", "msg"));
    registry.pending.push({ backend: "codex", notification: approval("second", "ask") });
    const { serverRequests, questions } = service.list();
    const reads = [vi.spyOn(registry, "listPendingServerRequests"), vi.spyOn(store, "listOpenQuestions"), vi.spyOn(store, "listSeenKeys")];
    expect(readLocalOperatorQueue()).toEqual({ serverRequests, questions });
    expect(reads.map(({ mock }) => mock.calls.length)).toEqual([1, 1, 0]);
  });

  it("projects only the requested backend/thread pairs, with one pending scan and no repeated question reads for approvals", () => {
    const { registry, service, store } = createService();
    installOperatorRequestService(service);
    cleanups.push(disposeOperatorRequestService);
    service.start();
    for (const threadId of ["first", "second", "other"]) {
      registry.emit(askedEvent(threadId, "msg"));
      registry.pending.push({ backend: "codex", notification: approval(threadId, "ask") });
      service.markSeen([operatorQuestionItemKey("codex", threadId, "msg"), operatorServerRequestItemKey("codex", threadId, "ask")]);
    }
    registry.pending.push({ backend: "claude", notification: approval("first", "collision") });
    const first = { backend: "codex" as const, threadId: "first" };
    const second = { ...first, threadId: "second" };
    const expected = [service.list(first), service.list(second)];
    const pending = vi.spyOn(registry, "listPendingServerRequests");
    const questions = vi.spyOn(store, "listOpenQuestions");
    const filter = { ...first, additionalThreads: [second] };
    const listed = localOperatorQuestionOperations.list(filter);
    expect(listed.questions).toEqual(expected.flatMap(row => row.questions));
    expect(listed.serverRequests).toEqual([]);
    expect(listed.seenKeys.sort()).toEqual(expected.flatMap(row => row.seenKeys).sort());
    expect(pending).toHaveBeenCalledOnce();
    questions.mockClear();
    pending.mockClear();
    expect(localOperatorQuestionOperations.listPending(filter)).toEqual(expected.flatMap(row => row.serverRequests));
    expect(pending).toHaveBeenCalledOnce();
    expect(questions).not.toHaveBeenCalled();
    expect(() => localOperatorQuestionOperations.list({ ...first, additionalThreads: Array(128).fill(second) })).toThrow();
    expect(() => localOperatorQuestionOperations.listPending({ ...first, additionalThreads: [{ ...second, threadId: "" }] })).toThrow();
  });

  it("names requests from owner metadata without a loaded navigation row", () => {
    const { registry, service } = createService();
    registry.titles.set("codex:thread-a", "Warm CI dependencies");
    registry.pending.push({ backend: "codex", notification: approval("thread-a", "req-1") });
    service.start();
    registry.emit(askedEvent("thread-a", "question-1"));

    expect(service.list().serverRequests[0]).toHaveProperty("threadTitle", "Warm CI dependencies");
    expect(service.list().questions[0]).toHaveProperty("threadTitle", "Warm CI dependencies");
  });

  it.each(["approval", "question"])("refreshes a pending %s when its title arrives or changes", (kind) => {
    const { broadcasts, registry, service } = createService();
    if (kind === "approval") registry.pending.push({ backend: "codex", notification: approval("thread-a", "req-1") });
    service.start();
    if (kind === "question") registry.emit(askedEvent("thread-a", "question-1"));
    broadcasts.length = 0;
    for (const title of ["Warm CI dependencies", "Fix CI install hangs"]) {
      registry.titles.set("codex:thread-a", title);
      registry.emit(event({ method: "thread/name/updated", params: { threadId: "thread-a", threadName: title } }));
      expect(broadcasts.pop()).toEqual({ reason: "requests", backend: "codex", threadId: "thread-a" });
      const response = service.list();
      expect(kind === "approval" ? response.serverRequests[0] : response.questions[0]).toHaveProperty("threadTitle", title);
    }
    registry.emit(event({ method: "thread/name/updated", params: { threadId: "unrelated", threadName: "Other" } }));
    expect(broadcasts).toEqual([]);
  });

  it("lists pending server requests with the time each was first seen", () => {
    const { broadcasts, registry, service, setNow } = createService();
    service.start();
    // Nothing pending at start is nothing to announce.
    expect(broadcasts).toEqual([]);

    registry.pending.push({ backend: "codex", notification: approval("thread-a", "req-1") });
    registry.emit(event({ method: "serverRequest/created", params: { threadId: "thread-a" } }));
    setNow(5_000);
    registry.pending.push({ backend: "codex", notification: approval("thread-b", "req-2") });
    registry.emit(event({ method: "serverRequest/created", params: { threadId: "thread-b" } }));

    expect(broadcasts).toEqual([{ reason: "requests" }, { reason: "requests" }]);
    const listed = service.list().serverRequests;
    expect(listed.map((entry) => [entry.notification.params.requestId, entry.createdAt]))
      .toEqual([["req-2", 5_000], ["req-1", 1_000]]);
  });

  it("broadcasts once per change to the pending set, not per event", () => {
    const { broadcasts, registry, service } = createService();
    registry.pending.push({ backend: "codex", notification: approval("thread-a", "req-1") });
    service.start();
    broadcasts.length = 0;

    for (let index = 0; index < 50; index += 1) {
      registry.emit(event({ method: "item/agentMessage/delta", params: { threadId: "thread-a" } }));
    }
    expect(broadcasts).toEqual([]);

    registry.pending = [];
    registry.emit(event({ method: "serverRequest/resolved", params: { threadId: "thread-a" } }));
    expect(broadcasts).toEqual([{ reason: "requests" }]);
    expect(service.list().serverRequests).toEqual([]);
  });

  it("records an async question and closes it when a reply names it", () => {
    const { broadcasts, registry, service } = createService();
    service.start();
    broadcasts.length = 0;

    registry.emit(askedEvent("thread-a", "msg-1"));
    expect(broadcasts).toEqual([{ reason: "questions", backend: "codex", threadId: "thread-a" }]);
    expect(service.list().questions).toEqual([{
      backend: "codex",
      threadId: "thread-a",
      messageId: "msg-1",
      questions: [{ title: "Which environment?", options: ["Staging", "Production"] }],
      createdAt: 1_000,
    }]);

    // The same item replayed keeps its row and says nothing.
    registry.emit(askedEvent("thread-a", "msg-1"));
    expect(broadcasts).toHaveLength(1);

    registry.emit(replyEvent("thread-a", "msg-1"));
    expect(broadcasts).toHaveLength(2);
    expect(service.list().questions).toEqual([]);
  });

  it("keeps no question text once the question closes", () => {
    const { db, registry, service } = createService();
    service.start();
    registry.emit(askedEvent("thread-a", "msg-1"));
    service.dismissQuestion({ backend: "codex", threadId: "thread-a", messageId: "msg-1" });

    const row = db.raw
      .prepare("SELECT status, questions_json FROM operator_async_questions")
      .get() as { status: string; questions_json: string };
    expect(row).toEqual({ status: "dismissed", questions_json: "[]" });
  });

  it("does not enumerate unrelated question or seen identities in a mounted-thread read", () => {
    const { registry, service } = createService();
    service.start();
    registry.emit(askedEvent("thread-a", "msg-1"));
    registry.emit(askedEvent("thread-b", "msg-2"));
    service.markSeen([operatorQuestionItemKey("codex", "thread-a", "msg-1"), operatorQuestionItemKey("codex", "thread-b", "msg-2")]);
    expect(service.list({ backend: "codex", threadId: "thread-a" })).toMatchObject({
      questions: [{ threadId: "thread-a" }], seenKeys: [operatorQuestionItemKey("codex", "thread-a", "msg-1")],
    });
  });

  it("restores owner dismissals after service restart, scoped by backend and thread", () => {
    const { db, broadcasts, registry, service } = createService();
    service.start();
    registry.emit(askedEvent("thread-a", "msg-1"));
    registry.emit(askedEvent("thread-b", "msg-1"));
    service.dismissQuestion({ backend: "codex", threadId: "thread-a", messageId: "msg-1" });
    expect(broadcasts.at(-1)).toEqual({ reason: "questions", backend: "codex", threadId: "thread-a" });
    service.stop();
    const restartedFixture = createService(db);
    const restarted = restartedFixture.service;
    restarted.start();
    expect(restarted.listDismissedQuestions({ backend: "codex", threadId: "thread-a" })).toEqual(["msg-1"]);
    expect(restarted.listDismissedQuestions({ backend: "codex", threadId: "thread-b" })).toEqual([]);
    expect(restarted.listDismissedQuestions({ backend: "claude", threadId: "thread-a" })).toEqual([]);
    // Provider replay during a later turn cannot reopen the dismissed record.
    restartedFixture.registry.emit(askedEvent("thread-a", "msg-1"));
    expect(restarted.list().questions.map((question) => question.threadId)).toEqual(["thread-b"]);
  });

  it("closes a thread's questions when the thread is archived", () => {
    const { registry, service } = createService();
    service.start();
    registry.emit(askedEvent("thread-a", "msg-1"));
    registry.emit(askedEvent("thread-b", "msg-2"));

    registry.emit(event({ method: "thread/archived", params: { threadId: "thread-a" } }));
    expect(service.list().questions.map((question) => question.messageId)).toEqual(["msg-2"]);
  });

  it("ignores a peer's events", () => {
    const { broadcasts, registry, service } = createService();
    service.start();
    broadcasts.length = 0;
    registry.emit({ ...askedEvent("thread-a", "msg-1"), federationTarget: { scope: "remote", instanceId: "peer-1" } } as AgentEvent);
    expect(broadcasts).toEqual([]);
    expect(service.list().questions).toEqual([]);
  });

  it("broadcasts a seen mark only when it adds something", () => {
    const { broadcasts, service } = createService();
    service.start();
    broadcasts.length = 0;
    const keys = [
      operatorServerRequestItemKey("codex", "thread-a", "req-1"),
      operatorQuestionItemKey("codex", "thread-a", "msg-1"),
    ];

    service.markSeen(keys);
    service.markSeen(keys);
    service.markSeen(["", "x".repeat(2_000)]);
    expect(broadcasts).toEqual([{ reason: "seen" }]);
    expect(service.list().seenKeys.sort()).toEqual([...keys].sort());
  });

  it("prunes old closed questions and seen marks at start", () => {
    const { registry, service, setNow, store } = createService();
    service.start();
    registry.emit(askedEvent("thread-a", "msg-1"));
    registry.emit(askedEvent("thread-a", "msg-2"));
    service.dismissQuestion({ backend: "codex", threadId: "thread-a", messageId: "msg-1" });
    service.markSeen(["todo:old", operatorQuestionItemKey("codex", "thread-a", "msg-2")]);
    service.stop();

    setNow(1_000 + OPERATOR_REQUEST_RETENTION_MS + 1);
    service.start();
    // A mark for an item still open is kept however old, or it would read
    // as new again.
    expect(store.listSeenKeys()).toEqual([operatorQuestionItemKey("codex", "thread-a", "msg-2")]);
    // An open question is never pruned, however old.
    expect(service.list().questions.map((question) => question.messageId)).toEqual(["msg-2"]);
  });

  it("unsubscribes on stop", () => {
    const { registry, service } = createService();
    service.start();
    expect(registry.listenerCount()).toBe(1);
    service.stop();
    expect(registry.listenerCount()).toBe(0);
  });

  it("defers reading open question thread keys until requested and caches them", () => {
    const { registry, service, store } = createService();
    const listSpy = vi.spyOn(store, "listOpenQuestions");
    service.start();
    expect(listSpy).not.toHaveBeenCalled();

    expect([...service.getOpenQuestionThreadKeys()]).toEqual([]);
    expect([...service.getOpenQuestionThreadKeys()]).toEqual([]);
    expect(listSpy).toHaveBeenCalledTimes(1);

    registry.emit(askedEvent("thread-a", "msg-1"));
    expect([...service.getOpenQuestionThreadKeys()]).toEqual(["codex:thread-a"]);
    expect(listSpy).toHaveBeenCalledTimes(2);

    service.dismissQuestion({ backend: "codex", threadId: "thread-a", messageId: "msg-1" });
    expect([...service.getOpenQuestionThreadKeys()]).toEqual([]);
    expect(listSpy).toHaveBeenCalledTimes(3);
  });
});

describe("OperatorRequestService write cost", () => {
  it("writes once per dismissal and nothing for dismissal snapshots", async () => {
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-dismissal-budget-"));
    const db = StateDb.open(path.join(root, "state.db"));
    const { registry, service } = createService(db);
    try {
      service.start();
      registry.emit(askedEvent("thread-a", "msg-1"));
      resetSqliteWriteMetrics();
      const { writes } = await measureSqliteWrites(async () => {
        service.dismissQuestion({ backend: "codex", threadId: "thread-a", messageId: "msg-1" });
        for (let index = 0; index < 50; index += 1) {
          expect(service.listDismissedQuestions({ backend: "codex", threadId: "thread-a" })).toEqual(["msg-1"]);
        }
        // A retried RPC has already resolved the row and must cost no commit.
        service.dismissQuestion({ backend: "codex", threadId: "thread-a", messageId: "msg-1" });
      });
      expectSqliteWriteBudget({ scenario: "operator-question-dismissal", writes,
        note: "one dismissal, one retry and 50 snapshot reads: one commit per operator action, no streaming or timer writes; 0.0082 MB/action, 0.41 MB/day at 50 dismissals/day, 0 MB/day idle",
      });
    } finally {
      service.stop();
      db.close();
      delete process.env[SQLITE_WRITE_METRICS_ENV];
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("federates seen marks with one owner commit and no writes for reads or repeated marks", async () => {
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-federated-seen-budget-"));
    const db = StateDb.open(path.join(root, "state.db"));
    const { service } = createService(db);
    const target = { scope: "remote" as const, instanceId: "owner" };
    const queue = new FederatedOperatorRequestService({
      localList: () => { throw new Error("Remote reads must not touch the viewer store"); },
      localMarkSeen: () => { throw new Error("Remote marks must not touch the viewer store"); },
      mountedThreads: async () => [],
      remote: (async (_target, operation, request) => {
        if (operation === "markSeen") { service.markSeen((request as { keys: string[] }).keys); return; }
        if (operation === "listPending") return [];
        return service.list();
      }) as ConstructorParameters<typeof FederatedOperatorRequestService>[0]["remote"],
    });
    try {
      const keys = ["todo:review:1", "question:codex:thread:message"].map((key) => projectOperatorItemKey(key, target));
      const { writes } = await measureSqliteWrites(async () => {
        await queue.markSeen({ keys });
        await queue.markSeen({ keys });
        for (let i = 0; i < 50; i += 1) await queue.list({}, target);
      });
      expectSqliteWriteBudget({ scenario: "federated-operator-seen", writes,
        note: "one owner commit for two seen items; a repeated batch and 50 remote reads write nothing; ~0.41 MB/day at 50 batches" });
    } finally {
      db.close();
      delete process.env[SQLITE_WRITE_METRICS_ENV];
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("commits once per question, per close, and per seen batch; never per event", async () => {
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-operator-budget-"));
    // A write budget records WAL growth, which only a real file has.
    const db = StateDb.open(path.join(root, "state.db"));
    const { registry, service } = createService(db);
    try {
      resetSqliteWriteMetrics();
      service.start();
      const { writes } = await measureSqliteWrites(async () => {
        registry.pending.push({ backend: "codex", notification: approval("thread-a", "req-1") });
        registry.emit(event({ method: "serverRequest/created", params: { threadId: "thread-a" } }));
        registry.emit(askedEvent("thread-a", "msg-1"));
        for (let index = 0; index < 200; index += 1) {
          registry.emit(event({ method: "item/agentMessage/delta", params: { threadId: "thread-a" } }));
        }
        service.markSeen([
          operatorServerRequestItemKey("codex", "thread-a", "req-1"),
          operatorQuestionItemKey("codex", "thread-a", "msg-1"),
          "todo:card-1",
        ]);
        registry.emit(replyEvent("thread-a", "msg-1"));
        registry.pending = [];
        registry.emit(event({ method: "serverRequest/resolved", params: { threadId: "thread-a" } }));
      });
      expectSqliteWriteBudget({
        note:
          "one approval and one async question across 200 streamed events: "
          + "the question's insert, one seen batch, and the reply's close; "
          + "server requests and streamed events write nothing. ~0.03 MB WAL "
          + "per question; ~1.5 MB/day at 50 questions",
        scenario: "operator-requests",
        writes,
      });
    } finally {
      service.stop();
      // Windows cannot remove a directory holding an open database.
      db.close();
      delete process.env[SQLITE_WRITE_METRICS_ENV];
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
