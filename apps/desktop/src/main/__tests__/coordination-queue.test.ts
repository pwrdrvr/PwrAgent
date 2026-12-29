import { expect, it, onTestFinished, vi } from "vitest";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import type { BackendClient } from "../app-server/backend-registry-types";
import type { ThreadGoalControl } from "../app-server/thread-goal-control";
import { threadFileManifest } from "../app-server/thread-file-delivery";
import { StateDb } from "../state/state-db";
import { readReviewAutoFixStatus, resetReviewAutoFixArmingForTests } from "../thread-reviews/review-auto-fix";
import { installThreadTodoRuntime, resetThreadTodoServiceForTests } from "../thread-todos/thread-todo-runtime";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { RestartContinuationStore } from "../state/restart-continuation-store";
import { ThreadCorrespondenceStore } from "../app-server/thread-correspondence-store";
import {
  createDeferred,
  createOverlayStoreMock,
  discoverCodexBackendForTest,
  emitCompletedTurn,
  emitStartedTurn,
  MockBackendClient,
  waitForCondition,
} from "./helpers/backend-registry-fixture";

let db: StateDb;
vi.mock("../state/app-state", async (importOriginal) => ({
  ...await importOriginal<typeof import("../state/app-state")>(),
  getAppStateDb: () => db,
}));

const target = { backend: "codex" as const, threadId: "worker" };
const text = (value: string) => [{ type: "text" as const, text: value }];

async function fixture(restartContinuationStore?: RestartContinuationStore, runtimeInstanceId?: string, startTurnDelay?: Promise<void>) {
  const correspondenceStore = new ThreadCorrespondenceStore();
  const codexClient = new MockBackendClient({
    initializeResult: { methods: ["thread/resume", "turn/start", "turn/steer", "review/start"] },
    threads: ["worker", "coordinator", "peer"].map(id => ({
      id, title: id, titleSource: "explicit" as const, source: "codex" as const, linkedDirectories: [],
    })),
    startTurnDelay,
    startTurnResults: ["fix", "operator", "guidance"].map(turnId => ({ threadId: "worker", turnId })),
  });
  const registry = createDesktopBackendRegistry({
    restartContinuationStore, runtimeInstanceId, resolveLiveProfileRuntimeInstanceIds: () => [],
    codexClient, correspondenceStore, overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
  });
  onTestFinished(() => registry.close());
  await discoverCodexBackendForTest(registry);
  let calls = 0;
  function actor(threadId: string, turnId: string) {
    return async (tool: string, args: Record<string, unknown> = {}, success = true) => {
      const callId = `tool-${++calls}`;
      const result = await codexClient.emitRequest({ method: "item/tool/call", params: {
        threadId, turnId, callId, requestId: callId, namespace: "pwragent", tool,
        arguments: tool.endsWith("_pending_thread_messages") ? args : { ...target, ...args },
      } } as AppServerPendingRequestNotification) as { success: boolean; contentItems: { text: string }[] };
      expect(result.success, result.contentItems[0]!.text).toBe(success);
      return JSON.parse(result.contentItems[0]!.text);
    };
  }
  for (const id of ["coordinator", "peer"]) await emitStartedTurn(registry, "codex", id, runtimeInstanceId ?? id);
  return { registry, codexClient, correspondenceStore, actor };
}

it("resumes a message-paused goal only after accepting the last report in context", async () => {
  db = StateDb.open(":memory:");
  onTestFinished(() => db.close());
  const { registry, actor, codexClient } = await fixture();
  const goal = {
    threadId: "worker", objective: "Keep working", status: "active" as const,
    tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, updatedAt: 1,
  };
  const setThreadGoal = vi.fn<NonNullable<BackendClient["setThreadGoal"]>>(async ({ status }) =>
    ({ ...goal, status: status ?? goal.status, updatedAt: 2 }));
  Object.assign(codexClient, { setThreadGoal });
  await emitStartedTurn(registry, "codex", "worker", "persistent");
  (registry as unknown as { threadGoals: ThreadGoalControl }).threadGoals.observe("worker", goal);
  const caller = actor("coordinator", "coordinator");
  const self = actor("worker", "persistent");
  registry.setThreadAutoCompactionReader(() => ({ threadId: "worker", turnId: "persistent", phase: "compacting", via: "steer" }));
  const first = await caller("send_message_to_thread", { prompt: "first" });
  const last = await caller("send_message_to_thread", { prompt: "last" });
  vi.spyOn(registry, "listBackends").mockResolvedValue({ backends: [], fetchedAt: 0 });
  registry.setThreadAutoCompactionReader(() => undefined);
  const accept = (id: string) => self("handle_pending_thread_messages", { action: "accept", queueEntryIds: [id] });
  await accept(first.queueEntryId);
  expect(setThreadGoal.mock.calls.map(([request]) => request.status)).toEqual(["paused"]);
  await accept(last.queueEntryId);
  expect(setThreadGoal.mock.calls.map(([request]) => request.status)).toEqual(["paused", "active"]);
  expect(codexClient.startTurnCalls).toEqual([]);
});

it.each(["send_message_to_thread", "steer_thread"])("projects only verified files from %s", async tool => {
  db = StateDb.open(":memory:");
  onTestFinished(() => db.close());
  const store = new RestartContinuationStore(db.raw, { processAlive: () => false });
  const { registry, actor } = await fixture(store, "original");
  await emitStartedTurn(registry, "codex", "worker", "persistent");
  registry.setThreadAutoCompactionReader(() => ({ threadId: "worker", turnId: "persistent", phase: "compacting", via: "steer" }));
  const files = [{ path: "/inbox/proof.txt", bytes: 73, sha256: "a".repeat(64) }];
  const manifest = threadFileManifest(files);
  vi.spyOn(registry, "stageAgentFiles").mockResolvedValue({ files, manifest, discard: async () => {} });
  const caller = actor("coordinator", "original");
  const report = await caller(tool, {
    prompt: "report", attachments: [{ sourcePath: "/repo/proof.txt" }],
    ...(tool === "steer_thread" ? { requestId: "files" } : {}),
  });
  const expected = [{
    text: expect.stringContaining(manifest), attachmentCount: 1,
    attachments: [{ type: "file", name: "proof.txt", sizeBytes: 73, sha256: files[0]!.sha256 }],
  }];
  expect((await actor("worker", "persistent")("list_pending_thread_messages")).messages).toMatchObject(expected);
  registry.saveRestartContinuations(registry.beginQuietRestart());
  await registry.close();
  const restored = await fixture(store, "restored");
  restored.registry.setThreadAutoCompactionReader(() => ({ threadId: "worker", turnId: "next", phase: "compacting", via: "steer" }));
  await emitStartedTurn(restored.registry, "codex", "worker", "next");
  const self = restored.actor("worker", "next");
  expect((await self("list_pending_thread_messages")).messages).toMatchObject(expected);
  await restored.actor("coordinator", "restored")("send_message_to_thread", {
    prompt: "report" + manifest, replaceQueueEntryId: report.queueEntryId,
  });
  expect((await self("list_pending_thread_messages")).messages).toMatchObject([{ attachmentCount: 0, attachments: [] }]);
});

it("reports Auto-fix isolation, preserves the operator head and replaces only the selected pending steer", async () => {
  db = StateDb.open(":memory:");
  onTestFinished(() => {
    resetThreadTodoServiceForTests();
    resetReviewAutoFixArmingForTests();
    db.close();
  });
  const { registry, codexClient, actor, correspondenceStore } = await fixture();
  const caller = actor("coordinator", "coordinator");
  installThreadTodoRuntime({
    registry, broadcast: () => {}, listProjects: async () => [], readDefaultMergeMethod: () => "squash",
    feed: { loadOwners: async () => [], managedThreadKeys: () => new Set(), onDelta: () => {} },
  });
  await registry.startReview({ ...target, target: { type: "uncommittedChanges" }, afterReview: "auto-fix" });
  await registry.submitTurn({ ...target, input: text("Operator task") }, "desktop");
  await codexClient.emit({
    method: "item/completed",
    params: { threadId: "worker", turnId: "turn-review-1", item: {
      id: "finding", type: "exitedReviewMode", review: "",
      reviewOutput: {
        overall_correctness: "patch is incorrect",
        overall_explanation: "An edit can be lost.",
        findings: [{
          title: "Retain the edit", body: "Closing the editor loses the edit.", priority: 2,
          code_location: { absolute_file_path: "/repo/editor.ts", line_range: { start: 1, end: 1 } },
        }],
      },
    } },
  });
  await emitCompletedTurn(registry, "codex", "worker", "turn-review-1");
  await waitForCondition(() => Object.values(readReviewAutoFixStatus(target).runs)[0]?.phase === "running");
  expect(codexClient.startTurnCalls[0]!.input[0]).toMatchObject({ text: expect.stringContaining("Retain the edit") });
  await emitStartedTurn(registry, "codex", "worker", "fix");
  await actor("worker", "fix")("list_pending_thread_messages", {}, false);
  const first = await caller("send_message_to_thread", { prompt: "Separate task" });
  const steer = await caller("steer_thread", { prompt: "Initial guidance", requestId: "s1", expectedTurnId: "fix" });
  const peer = await actor("peer", "peer")("send_message_to_thread", { prompt: "Peer evidence" });
  const last = await caller("send_message_to_thread", { prompt: "Separate follow-up" });
  const rows = () => registry.getQueuedTurnsForThread(target);
  expect(rows().map(row => row.displayText)).toEqual([
    "Operator task", "Separate task", "Initial guidance", "Peer evidence", "Separate follow-up",
  ]);
  expect(codexClient.lastSteerTurnParams).toBeUndefined();
  expect(steer).toMatchObject({
    disposition: "queued", queueStatus: "queued", queueEntryId: rows()[2]!.queueEntryId,
    position: 3, queueBlocker: "review_auto_fix", guidance: expect.stringContaining("replaceQueueEntryId"),
  });
  expect(steer).not.toHaveProperty("messageId");
  expect(steer.threadLink).toContain("worker");
  expect(await caller("steer_thread", { prompt: "Initial guidance", requestId: "s1", expectedTurnId: "fix" }))
    .toMatchObject({ idempotentReplay: true, queueEntryId: steer.queueEntryId, disposition: "queued" });
  expect(first).toMatchObject({ queueStatus: "queued", position: 2, queueBlocker: "review_auto_fix" });
  const pending = (await caller("get_thread_status")).thread.pendingMessages;
  expect(pending.map((row: { queueEntryId: string }) => row.queueEntryId))
    .toEqual([first.queueEntryId, steer.queueEntryId, last.queueEntryId]);
  expect(pending[1]).toMatchObject({ promptPreview: "Initial guidance", position: 3, queueBlocker: "review_auto_fix" });
  for (const replaceQueueEntryId of [peer.queueEntryId, rows()[0]!.queueEntryId]) {
    await caller("send_message_to_thread", { prompt: "Wrong sender", replaceQueueEntryId }, false);
  }
  const update = await caller("send_message_to_thread", {
    prompt: "Consolidated guidance", replaceQueueEntryId: pending[1].queueEntryId,
  });
  expect(update).toMatchObject({ position: 3, queueBlocker: "review_auto_fix", queueStatus: "queued" });
  expect(update.queueEntryId).not.toBe(steer.queueEntryId);
  await caller("send_message_to_thread", { prompt: "Stale", replaceQueueEntryId: steer.queueEntryId }, false);
  expect(rows().map(row => row.displayText)).toEqual([
    "Operator task", "Separate task", "Consolidated guidance", "Peer evidence", "Separate follow-up",
  ]);
  const receipt = () => correspondenceStore.appendToReplay({ backend: "codex", threadId: "coordinator" }, {
    entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false },
  }).messages.find(message => message.text.endsWith("Consolidated guidance"))?.text;
  expect(receipt()).toContain("Queued (last confirmed)");
  expect(codexClient.startTurnCallCount).toBe(1);
  expect(codexClient.lastSteerTurnParams).toBeUndefined();
  await emitCompletedTurn(registry, "codex", "worker", "fix");
  await waitForCondition(() => codexClient.startTurnCallCount === 2);
  expect(codexClient.startTurnCalls[1]!.input).toEqual(text("Operator task"));
  await emitStartedTurn(registry, "codex", "worker", "operator");
  await waitForCondition(() => !!codexClient.lastSteerTurnParams);
  const delivery = JSON.stringify(codexClient.lastSteerTurnParams!.input);
  expect(delivery.match(/Separate task|Consolidated guidance|Peer evidence|Separate follow-up/g))
    .toEqual(["Separate task", "Consolidated guidance", "Peer evidence", "Separate follow-up"]);
  expect(delivery).not.toContain("Initial guidance");
  await waitForCondition(() => receipt()?.includes("Receiving thread started work") === true);
  expect(rows()).toEqual([]);
  expect((await caller("get_thread_status")).thread.pendingMessages ?? []).toEqual([]);
  await caller("send_message_to_thread", { prompt: "Too late", replaceQueueEntryId: update.queueEntryId }, false);
  expect(rows()).toEqual([]);
});

it("recovers only the restarted coordinator's waiting references from the restored owner FIFO", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const temp = createTempStateDb("coordination-restart-");
  db = StateDb.open(temp.dbPath);
  onTestFinished(() => {
    db.close();
    removeTempStateDbDir(temp.tempDir);
    vi.unstubAllEnvs();
  });
  const store = new RestartContinuationStore(db.raw, { processAlive: () => false });
  const original = await fixture(store, "original");
  await emitStartedTurn(original.registry, "codex", "worker", "working");
  await original.registry.submitTurn({ ...target, input: text("Operator task") }, "desktop");
  const caller = original.actor("coordinator", "original");
  const first = await caller("send_message_to_thread", { prompt: "Distinct task" });
  const steer = await caller("steer_thread", { requestId: "steer", prompt: "Earlier guidance" });
  await original.actor("peer", "original")("send_message_to_thread", { prompt: "Peer note" });
  expect(steer).toMatchObject({ queueBlocker: "earlier_turn", position: 3 });
  const edited = await caller("send_message_to_thread", { prompt: "Initial text" });
  original.registry.updateQueuedTurnInput(edited.queueEntryId, text("Human edit"));
  original.registry.saveRestartContinuations(original.registry.beginQuietRestart());
  await original.registry.close();

  // New process, new sender turn, empty correspondence store and request cache.
  const restarted = await fixture(store, "restarted");
  const recovered = restarted.actor("coordinator", "restarted");
  const status = await recovered("get_thread_status");
  expect(status.thread.pendingMessages).toMatchObject([
    { queueEntryId: first.queueEntryId, promptPreview: "Distinct task" },
    { queueEntryId: steer.queueEntryId, promptPreview: "Earlier guidance" },
  ]);
  const replaceQueueEntryId = status.thread.pendingMessages[1].queueEntryId;
  const failure = vi.spyOn(store, "replaceQueued").mockImplementationOnce(() => { throw new Error("Checkpoint refused"); });
  await recovered("send_message_to_thread", { prompt: "Refused update", replaceQueueEntryId }, false);
  failure.mockRestore();
  expect((await recovered("get_thread_status")).thread.pendingMessages).toEqual(status.thread.pendingMessages);
  const { result: replacement, writes } = await measureSqliteWrites(
    () => recovered("send_message_to_thread", { prompt: "Consolidated update", replaceQueueEntryId }),
  );
  await recovered("send_message_to_thread", { prompt: "Stale update", replaceQueueEntryId }, false);
  await recovered("send_message_to_thread", { prompt: "Overwrite", replaceQueueEntryId: edited.queueEntryId }, false);
  expect(restarted.registry.getQueuedTurnsForThread(target).slice(-5).map(row => row.displayText))
    .toEqual(["Operator task", "Distinct task", "Consolidated update", "Peer note", "Human edit"]);
  expect((await recovered("get_thread_status")).thread.pendingMessages[1].queueEntryId).toBe(replacement.queueEntryId);
  await restarted.registry.close();

  // A second owner recovery before dispatch must not lose the replacement.
  const next = await fixture(store, "next");
  expect(next.registry.getQueuedTurnsForThread(target).slice(-5).map(row => row.displayText))
    .toEqual(["Operator task", "Distinct task", "Consolidated update", "Peer note", "Human edit"]);
  expectSqliteWriteBudget({
    budgetFile: "desktop-replacement-review-write-budgets.json", scenario: "restored-agent-replacement",
    note: "One replacement of a previously checkpointed queue entry before dispatch", writes,
  });
});


it("keeps request retries scoped to each author through a live compaction and an approval", async () => {
  db = StateDb.open(":memory:");
  onTestFinished(() => db.close());
  const { registry, actor, codexClient } = await fixture();
  const turnId = "persistent";
  const self = actor("worker", turnId);
  await emitStartedTurn(registry, "codex", "worker", turnId);
  const params = { threadId: "worker", turnId, item: { id: "compacting", type: "contextCompaction" } };
  await codexClient.emit({ method: "item/started", params });
  const send = (who: string) => actor(who, who)("steer_thread", { prompt: who, requestId: "progress-1" });
  const a = await send("coordinator");
  const b = await send("peer");
  expect(b.queueEntryId).not.toBe(a.queueEntryId);
  expect(await send("peer")).toMatchObject({ idempotentReplay: true, queueEntryId: b.queueEntryId });
  expect((await self("get_thread_status")).thread.pendingMessages).toEqual([]);
  expect((await self("list_pending_thread_messages")).messages).toMatchObject([
    { queueEntryId: a.queueEntryId, text: "coordinator", blockedBy: "compaction" },
    { queueEntryId: b.queueEntryId, text: "peer", blockedBy: "compaction" },
  ]);
  const approval = vi.spyOn(registry, "getPendingRequestForThread").mockReturnValue({
    method: "item/commandExecution/requestApproval", params: { threadId: "worker", requestId: "approval", turnId },
  } as AppServerPendingRequestNotification);
  await codexClient.emit({ method: "item/completed", params });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(codexClient.lastSteerTurnParams).toBeUndefined();
  await self("handle_pending_thread_messages", { action: "accept", queueEntryIds: [a.queueEntryId] }, false);
  approval.mockRestore();
  await codexClient.emit({ method: "serverRequest/resolved", params: { threadId: "worker", requestId: "approval", turnId } });
  await waitForCondition(() => !!codexClient.lastSteerTurnParams);
  expect(codexClient.lastSteerTurnParams?.input).toMatchObject([
    { text: expect.stringContaining("2 messages") }, { text: expect.any(String) }, { text: "coordinator" },
    { text: expect.any(String) }, { text: "peer" },
  ]);
  expect((await self("list_pending_thread_messages")).messages).toEqual([]);
});

it("delivers selected restored reports only in the receiving tool result and retires their checkpoints", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const temp = createTempStateDb("recipient-queue-");
  db = StateDb.open(temp.dbPath);
  onTestFinished(() => {
    db.close();
    removeTempStateDbDir(temp.tempDir);
    vi.unstubAllEnvs();
  });
  const store = new RestartContinuationStore(db.raw, { processAlive: () => false });
  const long = "  exact\n" + "x".repeat(2050) + "  ";
  store.saveAll("old", [long, "already handled", "other report", "operator", "behind operator"].map((body, i) => ({
    ...target, kind: "queued", id: `row-${i}`, createdAt: 100 + i,
    input: i === 0 ? [...text(body), { type: "image", name: "proof.png", url: "private-image-data" }] : text(body),
    ...(i === 3 ? {} : { messageOrigin: { kind: "agent", sourceThread: { backend: "codex", threadId: i ? "peer" : "coordinator" } } }),
    queued: { position: i, origin: "manual", ...(i === 3 ? {} : { delivery: "queued-steer" }) },
  })));
  const { registry, actor, codexClient } = await fixture(store, "restored");
  // Model a provider without live steering. The current tool call is the delivery channel.
  vi.spyOn(registry, "listBackends").mockResolvedValue({ backends: [], fetchedAt: 0 });
  await emitStartedTurn(registry, "codex", "worker", "persistent");
  const self = actor("worker", "persistent");
  const list = "list_pending_thread_messages";
  const handle = "handle_pending_thread_messages";
  const first = await self(list, { limit: 1 });
  expect(first).toMatchObject({ nextAfterQueueEntryId: "row-0", messages: [{
    queueEntryId: "row-0", position: 1, createdAt: 100, sender: { threadId: "coordinator" },
    nextTextOffset: 2000, attachments: [{ name: "proof.png" }],
  }] });
  expect(JSON.stringify(first)).not.toContain("private-image-data");
  const rest = await self(list, { queueEntryId: "row-0", textOffset: first.messages[0].nextTextOffset });
  expect(first.messages[0].text + rest.messages[0].text).toBe(long);
  const page = await self(list, { afterQueueEntryId: first.nextAfterQueueEntryId });
  expect(page.messages).toMatchObject([{ position: 2 }, { position: 3 }, { position: 5, blockedBy: expect.any(String) }]);
  expect((await actor("peer", "restored")(list)).messages).toEqual([]);
  await self(list, { threadId: "peer" }, false);
  await self(handle, { action: "dismiss", queueEntryIds: ["row-1", "row-4"] }, false);
  await self(handle, { action: "accept", queueEntryIds: ["row-0", "missing"] }, false);
  await self(handle, { action: "accept", queueEntryIds: ["row-0", "row-0"] }, false);
  const selection = { action: "accept", queueEntryIds: ["row-2", "row-0"] };
  const failed = vi.spyOn(store, "removeQueued").mockImplementationOnce(() => { throw new Error("checkpoint refused"); });
  await self(handle, selection, false);
  failed.mockRestore();
  expect(registry.getQueuedTurnsForThread(target)).toHaveLength(5);
  const { result, writes } = await measureSqliteWrites(() => self(handle, selection));
  expect(result).toMatchObject({ accepted: ["row-0", "row-2"], messages: [{ text: long }, { text: "other report" }] });
  await self(handle, selection, false);
  expect(await self(handle, { action: "dismiss", queueEntryIds: ["row-1"] }))
    .toMatchObject({ messages: [], dismissed: ["row-1"] });
  expect(codexClient.lastSteerTurnParams).toBeUndefined();
  await registry.close();
  const next = await fixture(store, "again");
  expect(next.registry.getQueuedTurnsForThread(target).map(row => row.displayText)).toEqual(["operator", "behind operator"]);
  expectSqliteWriteBudget({
    budgetFile: "desktop-replacement-review-write-budgets.json", scenario: "restored-recipient-acceptance",
    note: "Accept two restored reports in the current turn", writes,
  });
});

it("reports backend acceptance with a message link for immediate delivery", async () => {
  db = StateDb.open(":memory:");
  onTestFinished(() => db.close());
  const { actor } = await fixture();
  const delivered = await actor("coordinator", "coordinator")("send_message_to_thread", { prompt: "Start here" });
  expect(delivered).toMatchObject({ disposition: "started", messageId: expect.any(String), messageLink: expect.any(String) });
  expect(delivered).not.toHaveProperty("queueEntryId");
  expect(delivered).not.toHaveProperty("queueBlocker");
});

it("reports a failed steer follow-up even when the failure beats the start response", async () => {
  db = StateDb.open(":memory:");
  onTestFinished(() => db.close());
  const start = createDeferred<void>();
  const { registry, codexClient, actor } = await fixture(undefined, undefined, start.promise);
  const steer = actor("coordinator", "coordinator")("steer_thread", { requestId: "idle", prompt: "Check the build" });
  const message = "Cannot start the worker";
  try {
    await waitForCondition(() => codexClient.startTurnCallCount === 1);
    await codexClient.emit({
      method: "turn/failed", params: {
        threadId: target.threadId, turnId: "fix",
        turn: { id: "fix", status: "failed", error: { message } },
      },
    });
  } finally {
    start.resolve();
  }
  const turnError = registry.getTurnError(target.backend, target.threadId, "fix");
  expect(turnError).toMatchObject({ message, turnId: "fix" });
  expect(await steer).toMatchObject({ disposition: "started", fallbackReason: "no_active_turn", turnError });
});

it("excludes paused operator work from the send position without moving its FIFO slot", async () => {
  db = StateDb.open(":memory:");
  onTestFinished(() => db.close());
  const { registry, actor } = await fixture();
  await emitStartedTurn(registry, "codex", "worker", "working");
  const operator = await registry.submitTurn({ ...target, input: text("Operator task") }, "desktop");
  await registry.setQueuedTurnPaused({ ...target, queueEntryId: operator.entry.id, paused: true });
  const caller = actor("coordinator", "coordinator");
  const first = await caller("send_message_to_thread", { prompt: "First" });
  const steer = await caller("steer_thread", { prompt: "Second", requestId: "adjust" });
  const replaced = await caller("send_message_to_thread", { prompt: "Revised", replaceQueueEntryId: first.queueEntryId });
  expect([first, steer, replaced]).toMatchObject([
    { position: 2, sendPosition: 1 }, { position: 3, sendPosition: 2 }, { position: 2, sendPosition: 1 },
  ]);
  expect((await caller("get_thread_status")).thread.pendingMessages).toMatchObject([
    { queueEntryId: replaced.queueEntryId, position: 2, sendPosition: 1 },
    { queueEntryId: steer.queueEntryId, position: 3, sendPosition: 2 },
  ]);
  expect(registry.getQueuedTurnsForThread(target)[0]).toMatchObject({ queueEntryId: operator.entry.id, paused: true });
});

it("clears the receiving queue's capacity label at admission, even before the drain runs", async () => {
  db = StateDb.open(":memory:");
  onTestFinished(() => db.close());
  const { registry, actor } = await fixture();
  const scheduler = registry.getProviderConcurrencyScheduler();
  scheduler.setCap("codex", 1);
  scheduler.markInFlight("codex", "busy");
  const queued = await actor("coordinator", "coordinator")("send_message_to_thread", { prompt: "Waiting" });
  expect(queued.queueBlocker).toBe("provider_capacity");
  expect(registry.getQueuedTurnsForThread(target)[0]!.concurrencyWait).toBeDefined();
  scheduler.setCap("codex", null);
  expect(registry.getQueuedTurnsForThread(target)[0]!.concurrencyWait).toBeUndefined();
  const snapshotRow = Object.values(registry.getQueuedTurnsSnapshot()).flat()
    .find(row => row.queueEntryId === queued.queueEntryId);
  expect(snapshotRow).toBeDefined();
  expect(snapshotRow!.concurrencyWait).toBeUndefined();
});
