import { setTimeout as delay } from "node:timers/promises";
import type { Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { afterEach, expect, it, vi } from "vitest";
import { AcpAgentClient } from "../acp/acp-client";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { AcpAgentStore } from "../storage/acp-agent-store";
import { AcpSessionStore } from "../storage/acp-session-store";
import { OwnerConformanceCodexTransport } from "./fixtures/owner-conformance-codex-transport";
import { ScriptedCodexTransport } from "./fixtures/turn-event-stream-codex-transport";
import { createKimiAgentRecord } from "./helpers/backend-registry-fixture";
import { startDesktopOwnerFixture } from "./helpers/desktop-owner-fixture";

const owner = vi.hoisted(() => ({ registry: undefined as unknown }));
vi.mock("../app-server/backend-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-server/backend-registry")>()),
  getDesktopBackendRegistry: () => owner.registry,
}));
vi.mock("../acp/acp-instance-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp/acp-instance-discovery")>()),
  discoverLocalAcpAgentRecords: vi.fn(async () => []),
}));
vi.mock("../log", () => ({ getMainLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock("../codex-app-server/stdio-transport", async () => ({
  StdioJsonRpcTransport: (await import("./fixtures/turn-event-stream-codex-transport")).ScriptedCodexTransport,
}));

/**
 * Any turn start un-settles a thread, wherever the turn came from: the
 * operator, an automation, a scheduled start or the agent itself. The
 * owner's registry does it as the harness reports the turn, so a settled
 * thread that starts working is back in Unpinned without a viewer acting.
 */

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  owner.registry = undefined;
});

async function until(check: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await delay(10);
  }
}

it("un-settles a settled thread when a turn starts, and leaves an unsettled one alone", async () => {
  ScriptedCodexTransport.reset();
  const fixture = await startDesktopOwnerFixture({ tempPrefix: "pwragent-settle-turn", runtimeInstanceId: "settle-turn-desktop" });
  close = fixture.close;
  owner.registry = fixture.registry;
  const { registry, overlayStore, workspace } = fixture;
  const events: AgentEvent[] = [];
  registry.onEvent((event) => { events.push(event); });

  const settled = (await registry.startThread({ backend: "codex", cwd: workspace })).threadId;
  const unsettled = (await registry.startThread({ backend: "codex", cwd: workspace })).threadId;
  await overlayStore.setThreadPin({ backend: "codex", threadId: settled, pinned: true });
  overlayStore.setThreadsSettled({ threads: [{ backend: "codex", threadId: settled }], settled: true, at: 5 });
  expect(await overlayStore.getThreadOverlayState({ backend: "codex", threadId: settled }))
    .toMatchObject({ settledAt: 5 });

  for (const threadId of [settled, unsettled]) {
    ScriptedCodexTransport.notify(threadId, "turn/started", {
      threadId, turn: { id: `turn-${threadId}`, status: "inProgress", items: [], error: null },
    });
  }
  const settledEvents = () => events.filter((event) => event.notification.method === "thread/settled/updated");
  await until(() => settledEvents().length > 0);
  await until(async () => (await overlayStore.getThreadOverlayState({ backend: "codex", threadId: settled }))?.settledAt === undefined);
  // Back in Unpinned, not back in pins: Settle cleared the pin for good.
  expect((await overlayStore.getThreadOverlayState({ backend: "codex", threadId: settled }))?.pinnedRank).toBeUndefined();
  await delay(50);
  expect(settledEvents().map((event) => event.notification.params)).toEqual([{ threadId: settled }]);
});

it("un-settles every settled ancestor when a sub-thread's turn starts, in one commit", async () => {
  // A settled tray holds its sub-threads, so a sub-thread that starts work
  // must bring each settled thread above it back, or it works out of sight.
  ScriptedCodexTransport.reset();
  const fixture = await startDesktopOwnerFixture({ tempPrefix: "pwragent-settle-tray", runtimeInstanceId: "settle-tray-desktop" });
  close = fixture.close;
  owner.registry = fixture.registry;
  const { registry, overlayStore, workspace } = fixture;
  const events: AgentEvent[] = [];
  registry.onEvent((event) => { events.push(event); });

  // root (settled) → child → grandchild (settled) → leaf, plus a settled bystander.
  const ids: string[] = [];
  for (let count = 0; count < 5; count += 1) ids.push((await registry.startThread({ backend: "codex", cwd: workspace })).threadId);
  const [root, child, grandchild, leaf, bystander] = ids as [string, string, string, string, string];
  for (const [threadId, parentThreadId] of [[child, root], [grandchild, child], [leaf, grandchild]] as const) {
    await overlayStore.setThreadParent({ backend: "codex", threadId, parentThreadId, parentThreadBackend: "codex" });
  }
  overlayStore.setThreadsSettled({
    threads: [root, grandchild, bystander].map((threadId) => ({ backend: "codex" as const, threadId })), settled: true, at: 5,
  });

  const writes = vi.spyOn(overlayStore, "setThreadsSettled");
  ScriptedCodexTransport.notify(leaf, "turn/started", {
    threadId: leaf, turn: { id: "turn-leaf", status: "inProgress", items: [], error: null },
  });
  const settledEvents = () => events.filter((event) => event.notification.method === "thread/settled/updated");
  await until(async () => (await overlayStore.getThreadOverlayState({ backend: "codex", threadId: root }))?.settledAt === undefined
    && (await overlayStore.getThreadOverlayState({ backend: "codex", threadId: grandchild }))?.settledAt === undefined);
  const state = async (threadId: string) => (await overlayStore.getThreadOverlayState({ backend: "codex", threadId }))?.settledAt;
  expect(await state(root)).toBeUndefined();
  expect(await state(grandchild)).toBeUndefined();
  // A thread outside the leaf's line stays settled.
  expect(await state(bystander)).toBe(5);
  await delay(50);
  // One commit, announced once with every thread it changed.
  expect(settledEvents()).toHaveLength(1);
  expect(settledEvents().flatMap((event) => (event.notification.params as { threadIds?: string[] }).threadIds ?? []).sort())
    .toEqual([root, grandchild].sort());
  expect(writes).toHaveBeenCalledTimes(1);
});

it("refuses Settle while a sub-thread anywhere in the tray is working, and settles once it is idle", async () => {
  // Settle files a thread's whole tray, so a working grandchild must hold it.
  ScriptedCodexTransport.reset();
  const fixture = await startDesktopOwnerFixture({ tempPrefix: "pwragent-settle-busy", runtimeInstanceId: "settle-busy-desktop" });
  close = fixture.close;
  owner.registry = fixture.registry;
  const { registry, overlayStore, workspace } = fixture;
  const { setLocalThreadSettled } = await import("../app-server/thread-settle-service");
  const ids: string[] = [];
  for (let count = 0; count < 3; count += 1) ids.push((await registry.startThread({ backend: "codex", cwd: workspace })).threadId);
  const [root, child, grandchild] = ids as [string, string, string];
  await overlayStore.setThreadParent({ backend: "codex", threadId: child, parentThreadId: root, parentThreadBackend: "codex" });
  await overlayStore.setThreadParent({ backend: "codex", threadId: grandchild, parentThreadId: child, parentThreadBackend: "codex" });

  ScriptedCodexTransport.notify(grandchild, "turn/started", {
    threadId: grandchild, turn: { id: "turn-grandchild", status: "inProgress", items: [], error: null },
  });
  await until(() => registry.threadSettleBusy({ backend: "codex", threadId: grandchild }) === "running");
  for (const threadId of [root, child]) {
    expect(await setLocalThreadSettled({ backend: "codex", threadId, settled: true }))
      .toEqual({ backend: "codex", threadId, refusal: "subthread-working" });
    expect((await overlayStore.getThreadOverlayState({ backend: "codex", threadId }))?.settledAt).toBeUndefined();
  }

  ScriptedCodexTransport.notify(grandchild, "turn/completed", {
    threadId: grandchild, turn: { id: "turn-grandchild", status: "completed", items: [], error: null },
  });
  await until(() => registry.threadSettleBusy({ backend: "codex", threadId: grandchild }) === undefined);
  const settled = await setLocalThreadSettled({ backend: "codex", threadId: child, settled: true });
  expect(settled.refusal).toBeUndefined();
  expect(settled.settledAt).toEqual(expect.any(Number));
});

it("refuses a Settle whose thread starts a turn while the owner reads the tray", async () => {
  // The busy check and the write are separated by the index read. A turn
  // that starts in that gap has already run its un-settle, so the write
  // itself must see the turn and refuse.
  ScriptedCodexTransport.reset();
  const fixture = await startDesktopOwnerFixture({ tempPrefix: "pwragent-settle-race", runtimeInstanceId: "settle-race-desktop" });
  close = fixture.close;
  owner.registry = fixture.registry;
  const { registry, overlayStore, workspace } = fixture;
  const { setLocalThreadSettled } = await import("../app-server/thread-settle-service");
  const threadId = (await registry.startThread({ backend: "codex", cwd: workspace })).threadId;

  const pending = setLocalThreadSettled({ backend: "codex", threadId, settled: true });
  ScriptedCodexTransport.notify(threadId, "turn/started", {
    threadId, turn: { id: "turn-race", status: "inProgress", items: [], error: null },
  });
  await until(() => registry.threadSettleBusy({ backend: "codex", threadId }) === "running");
  expect(await pending).toEqual({ backend: "codex", threadId, refusal: "running" });
  await delay(50);
  expect((await overlayStore.getThreadOverlayState({ backend: "codex", threadId }))?.settledAt).toBeUndefined();
});

it("announces Settle Unpinned… once however many threads it settles", async () => {
  // Per-thread events reached every window and peer twice per thread: a
  // thousand-thread project sent two thousand invalidations for one commit.
  ScriptedCodexTransport.reset();
  const fixture = await startDesktopOwnerFixture({ tempPrefix: "pwragent-settle-bulk", runtimeInstanceId: "settle-bulk-desktop" });
  close = fixture.close;
  owner.registry = fixture.registry;
  const { registry, workspace } = fixture;
  const { settleLocalDirectoryUnpinned } = await import("../app-server/thread-settle-service");
  const { undoLocalThreadPlacement } = await import("../app-server/thread-placement-undo");
  const { loadLocalNavigationQueryIndex } = await import("../app-server/navigation-query-source");
  const counts: number[] = [];
  const undoCounts: number[] = [];
  for (const size of [2, 4, 8]) {
    let threadId = "";
    for (let count = 0; count < size; count += 1) ({ threadId } = await registry.startThread({ backend: "codex", cwd: workspace }));
    const index = await loadLocalNavigationQueryIndex({ callerReason: "test", registry });
    // By membership, not path: on Windows the index normalizes the workspace path.
    const directoryKey = index.directories.find((directory) => directory.threadKeys.includes(buildThreadIdentityKey("codex", threadId)))?.key;
    expect(directoryKey).toBeDefined();
    const preview = await settleLocalDirectoryUnpinned({ directoryKey: directoryKey! });
    expect(preview.candidates).toHaveLength(size);
    const events: string[] = [];
    const stop = registry.onEvent((event) => { events.push(event.notification.method); });
    const settled = await settleLocalDirectoryUnpinned({ directoryKey: directoryKey!, threads: preview.candidates });
    stop();
    expect(settled.settled).toBe(size);
    counts.push(events.filter((method) => method === "thread/settled/updated" || method === "navigation/thread/seen"
      || method === "navigation/directory/seen").length);
    events.length = 0;
    expect(settled.undoToken).toBeDefined();
    const stopUndo = registry.onEvent((event) => { events.push(event.notification.method); });
    const undone = await undoLocalThreadPlacement([settled.undoToken!]);
    expect(undone.restored).toHaveLength(size);
    expect(undone.skipped).toBe(0);
    // A lost response may make the same viewer retry. Replay the receipt
    // outcome without sending another navigation update.
    expect(await undoLocalThreadPlacement([settled.undoToken!])).toEqual(undone);
    stopUndo();
    undoCounts.push(events.filter((method) => method === "thread/settled/updated").length);
    await settleLocalDirectoryUnpinned({ directoryKey: directoryKey!, threads: preview.candidates });
  }
  // Constant in the number of threads settled.
  expect(counts).toEqual([2, 2, 2]);
  expect(undoCounts).toEqual([1, 1, 1]);
});

it("unsubscribes a settled Codex thread only while the owner has no pending approval", async () => {
  ScriptedCodexTransport.reset();
  const fixture = await startDesktopOwnerFixture({ tempPrefix: "pwragent-settle-codex", runtimeInstanceId: "settle-codex" });
  close = fixture.close;
  const { codexClient, registry, workspace } = fixture;
  const { backend, threadId } = await registry.startThread({ backend: "codex", cwd: workspace });
  const ref = { backend, threadId };
  const { turnId } = await registry.startTurn({ ...ref, input: [{ type: "text", text: "Finish work" }] });
  // The client calls listeners in order. Wait for the registry's terminal
  // listener to finish retiring the turn before asking for idle release.
  const delivered = Promise.withResolvers<void>();
  const unsubscribe = codexClient.onNotification((notification) => {
    if (notification.method === "turn/completed" && notification.params.threadId === threadId) {
      delivered.resolve();
    }
  });
  ScriptedCodexTransport.notify(threadId, "turn/completed", {
    threadId, turn: { id: turnId, status: "completed", items: [], error: null },
  });
  await delivered.promise;
  unsubscribe();
  const threadRequests = () => OwnerConformanceCodexTransport.requests
    .filter((request) => request.params.threadId === threadId)
    .map((request) => request.method);
  const beforeRelease = threadRequests().length;
  const approval = vi.spyOn(registry, "getPendingRequestForThread").mockImplementation(() =>
    threadRequests().slice(beforeRelease).includes("thread/read") ? {
      method: "item/tool/requestUserInput",
      params: { threadId, turnId: "turn", itemId: "item", requestId: "request", questions: [] },
    } : undefined);

  // An owner-side approval arrives during Codex's idle check, after Settle.
  await registry.releaseSettledThreadSession(ref);
  expect(threadRequests().slice(beforeRelease)).toContain("thread/read");
  expect(threadRequests()).not.toContain("thread/unsubscribe");

  approval.mockRestore();
  await registry.releaseSettledThreadSession(ref);
  expect(threadRequests().filter((method) => method === "thread/unsubscribe")).toHaveLength(1);
  expect(threadRequests()).not.toContain("thread/archive");
});

it("serializes bulk ACP closes on one worker and rechecks queued targets", async () => {
  const backend = "acp:grok";
  const transport = new FakeAcpAgentTransport({
    initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } },
  });
  let nextSession = 0;
  const firstCloseStarted = Promise.withResolvers<void>();
  const finishFirstClose = Promise.withResolvers<void>();
  const request = transport.request.bind(transport);
  // Preserve the initialize response and assign separate IDs on this worker.
  vi.spyOn(transport, "request").mockImplementation(async (method, params, timeoutMs) => {
    const response = await request(method, params, timeoutMs);
    if (method === "session/close" && params?.sessionId === "session-1") {
      firstCloseStarted.resolve();
      await finishFirstClose.promise;
    }
    return method === "session/new" ? { sessionId: `session-${++nextSession}` } : response;
  });
  let store: AcpSessionStore;
  const fixture = await startDesktopOwnerFixture({
    tempPrefix: "pwragent-settle-acp",
    runtimeInstanceId: "settle-acp",
    prepareAcp: async (db) => {
      store = new AcpSessionStore(db);
      new AcpAgentStore(db).upsertInstalledAgent(createKimiAgentRecord(backend));
    },
    createAcpClient: () => new AcpAgentClient({ backendId: backend, transport, store }),
  });
  close = fixture.close;
  const { registry, overlayStore, workspace } = fixture;
  const start = async () => await registry.startThread({ backend, cwd: workspace });
  const first = await start();
  const second = await start();
  const busy = await start();
  const unsettled = await start();
  await start(); // An untargeted idle session shares the same ACP worker.
  const targets = [first, second, busy, unsettled];
  overlayStore.setThreadsSettled({ threads: targets, settled: true, at: 1 });
  const closes = () => transport.requests
    .filter(({ method }) => method === "session/close").map(({ params }) => params?.sessionId);
  const releasing = Promise.all(targets.map((ref) => registry.releaseSettledThreadSession(ref)));
  let closesBeforeFirstFinished: ReturnType<typeof closes>;
  try {
    await firstCloseStarted.promise;
    closesBeforeFirstFinished = closes();
    overlayStore.setThreadsSettled({ threads: [unsettled], settled: false, at: 2 });
    transport.emitSessionUpdate(busy.threadId, {
      sessionUpdate: "background_tasks", tasks: [{ status: "running" }],
    });
  } finally {
    finishFirstClose.resolve();
    await releasing;
  }
  expect(closesBeforeFirstFinished).toEqual([first.threadId]);
  expect(closes()).toEqual([first.threadId, second.threadId]);
  expect(transport.requests.map(({ method }) => method)).not.toContain("session/archive");
});

it("preserves Claude's follow-up when Settle lands after a background task completes", async () => {
  const finishTask = Promise.withResolvers<void>();
  const startFollowUp = Promise.withResolvers<void>();
  const finishStream = Promise.withResolvers<void>();
  const closeQuery = vi.fn(() => finishStream.resolve());
  const fixture = await startDesktopOwnerFixture({
    tempPrefix: "pwragent-settle-claude",
    runtimeInstanceId: "settle-claude",
    claudeOptions: (workspace) => ({
      store: new ClaudeSessionStore(workspace),
      inspectInstallation: async () => ({ executable: "/fixture/claude", version: "2.1.330", authStatus: "signed-in" }),
      discoverModels: async () => [],
      getSessionInfo: async () => undefined,
      taskFollowUpGraceMs: 60_000,
      query: () => Object.assign((async function* (): AsyncGenerator<SDKMessage> {
        yield { type: "system", subtype: "task_started", task_id: "task", description: "Background", task_type: "local_bash", is_backgrounded: true } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "Done" } as SDKMessage;
        await finishTask.promise;
        yield { type: "system", subtype: "task_notification", task_id: "task", status: "completed", output_file: "", summary: "done" } as SDKMessage;
        await startFollowUp.promise;
        yield { type: "system", subtype: "session_state_changed", state: "running" } as SDKMessage;
        yield { type: "assistant", parent_tool_use_id: null, message: { id: "follow-up", content: [{ type: "text", text: "The task finished." }] } } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "The task finished." } as SDKMessage;
        yield { type: "system", subtype: "session_state_changed", state: "idle" } as SDKMessage;
        await finishStream.promise;
      })(), {
        close: closeQuery,
        initializationResult: async () => ({ mcp_servers_applied: true }),
      }) as unknown as Query,
    }),
  });
  close = fixture.close;
  const { registry, workspace } = fixture;
  owner.registry = registry;
  const ref = await registry.startThread({ backend: "claude", cwd: workspace });
  const completed = Promise.withResolvers<void>();
  const followUpCompleted = Promise.withResolvers<void>();
  const taskEnded = Promise.withResolvers<void>();
  let completions = 0;
  registry.onEvent(({ notification }) => {
    if (notification.method === "turn/completed") {
      if (++completions === 1) completed.resolve();
      else followUpCompleted.resolve();
    }
    if (notification.method === "thread/backgroundTasks/updated"
      && Array.isArray(notification.params.tasks) && notification.params.tasks.length === 0) taskEnded.resolve();
  });
  await registry.startTurn({ ...ref, input: [{ type: "text", text: "Start a background task" }] });
  try {
    await completed.promise;
    await registry.releaseSettledThreadSession(ref);
    expect(closeQuery).not.toHaveBeenCalled();

    finishTask.resolve();
    await taskEnded.promise;
    const release = vi.spyOn(registry, "releaseSettledThreadSession");
    const { setLocalThreadSettled } = await import("../app-server/thread-settle-service");
    await expect(setLocalThreadSettled({ ...ref, settled: true }))
      .resolves.toMatchObject({ settledAt: expect.any(Number) });
    expect(release).toHaveBeenCalledOnce();
    await release.mock.results[0]?.value;
    expect(closeQuery).not.toHaveBeenCalled();

    startFollowUp.resolve();
    await followUpCompleted.promise;
    expect(closeQuery).toHaveBeenCalledOnce();
    expect((await fixture.overlayStore.getThreadOverlayState(ref))?.settledAt).toBeUndefined();
  } finally {
    finishTask.resolve();
    startFollowUp.resolve();
    finishStream.resolve();
  }
});

it("restores a still-live snooze while its thread runs an automation turn", async () => {
  ScriptedCodexTransport.reset();
  const fixture = await startDesktopOwnerFixture({ tempPrefix: "pwragent-wake-undo", runtimeInstanceId: "wake-undo-desktop" });
  close = fixture.close;
  owner.registry = fixture.registry;
  const { registry, workspace, overlayStore } = fixture;
  const { setLocalThreadSnooze } = await import("../app-server/thread-snooze-service");
  const { undoLocalThreadPlacement } = await import("../app-server/thread-placement-undo");
  const { threadId } = await registry.startThread({ backend: "codex", cwd: workspace });
  const ref = { backend: "codex" as const, threadId };
  const snoozedUntil = Date.now() + 60_000;
  await setLocalThreadSnooze({ ...ref, snoozedUntil });
  const wake = await setLocalThreadSnooze({ ...ref, snoozedUntil: null });
  ScriptedCodexTransport.notify(threadId, "turn/started", {
    threadId, turn: { id: `automation-${threadId}`, status: "inProgress", items: [], error: null },
  });
  await until(() => registry.threadSettleBusy(ref) === "running");
  expect(wake.undoToken).toBeDefined();
  expect(await undoLocalThreadPlacement([wake.undoToken!])).toEqual({ restored: [ref], skipped: 0 });
  expect((await overlayStore.getThreadOverlayState(ref))?.snoozedUntil).toBe(snoozedUntil);
});
