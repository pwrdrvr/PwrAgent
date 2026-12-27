import { decideThreadAuthority } from "@pwragent/owner-core/thread-origin";
import { expect, it, onTestFinished, vi } from "vitest";
import { commands, PeerRole, queries } from "@pwragent/shared/contracts/pwf3-registry";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { createOverlayStoreMock, discoverCodexBackendForTest, MockBackendClient } from "./helpers/backend-registry-fixture";
import { createDesktopPlatformHandlers, type DesktopPlatformServices } from "../federation/pwf3-desktop-platform-handlers";

const thread = { backend: "codex", threadId: "one" } as const;
const caller = { authenticatedOrigin: "alice", grants: 8191n, role: PeerRole.client, signal: new AbortController().signal };
const work = { key: "key", workId: "reserved" };
const version = new Uint8Array(16);
const refused = { state: "completed", outcome: "failed" };

// Only the service under test is installed. A call to any other port fails.
function handlers(services: Record<string, unknown>) {
  return createDesktopPlatformHandlers(services as unknown as DesktopPlatformServices);
}

it("partitions every registry tag exactly once across built-ins, platform services and Outpost only", () => {
  const { reads, writes } = handlers({
    filePush: vi.fn(), messaging: { exportOriginal: vi.fn() }, pty: { rename: vi.fn() },
  });
  const builtin = [
    "directory.roots", "thread.admission", "thread.backends", "model.recents", "turn.active", "mcp.threadConnections",
    "mcp.describe", "mcp.servers", "git.pullRequests", "git.status", "git.workingState", "tcp.services", "tcp.servers",
    "messaging.platforms", "admin.applications", "admin.load", "factory.projects",
  ];
  const bound = [
    "thread.create", "thread.fork", "thread.rename", "thread.seen", "thread.lock",
    "thread.settle", "thread.snooze", "directory.pin", "turn.start", "turn.queue", "turn.steer", "turn.interrupt",
    "mcp.configure", "thread.tokenMiser", "thread.jobMonitor", "thread.model", "model.record", "environment.run",
    "environment.set", "git.clone", "git.cancelClone", "pty.resize", "pty.close", "tcp.lease", "tcp.renew", "tcp.release",
    "tcp.remove", "tcp.declareLink", "tcp.stopServer", "thread.undoRewind",
  ];
  const outpost = ["outpost.modelSync", "outpost.update", "outpost.shutdown"];
  const method = (tag: string) => tag.replace(/\.([a-z])/, (_, initial: string) => initial.toUpperCase());
  expect(Object.keys(reads)).toHaveLength(70);
  expect(Object.keys(writes)).toHaveLength(134);
  expect([...Object.keys(reads), ...builtin.map(method)].sort()).toEqual(Object.keys(queries).map(method).sort());
  expect([...Object.keys(writes), ...bound.map(method), ...outpost.map(method)].sort()).toEqual(Object.keys(commands).map(method).sort());
  for (const fn of [...Object.values(reads), ...Object.values(writes)]) expect(typeof fn).toBe("function");
});

it("pages 64-bit file sizes, rejects stale cursors and calls the scoped browser", async () => {
  const files = [{ path: "/a", size: 42n }, { path: "/b", size: 2n ** 60n }];
  const browse = vi.fn(async () => files);
  const { reads } = handlers({ files: { browse } });
  const query = { thread, path: "/", limit: 1 };
  const first = await reads.filesBrowse(query, caller);
  expect(browse).toHaveBeenCalledWith(thread, "/", caller);
  const next = { ...query, cursor: first.nextCursor };
  expect(await reads.filesBrowse(next, caller)).toEqual({ items: [{ path: "/b", name: "b", length: 2n ** 60n }] });
  files[1].size++;
  await expect(reads.filesBrowse(next, caller)).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
});

it("checks queue membership and revision again after resolving resources", async () => {
  const updateQueuedTurnInput = vi.fn();
  const queueRevision = vi.fn().mockReturnValueOnce(version).mockReturnValue(new Uint8Array(16).fill(1));
  const input = vi.fn(async () => []);
  const { writes } = handlers({
    input, turns: { queueRevision },
    registry: { updateQueuedTurnInput, getQueuedTurnsForThread: () => [{ queueEntryId: "id" }] },
  });
  const result = await writes.queueEdit(thread, {
    queueEntryId: "id", expectedRevision: version, input: "request", resources: [{
      owner: "owner", purpose: "turnInput", name: "file", mediaType: "text/plain", transferId: "transfer",
      lifetime: 1n, length: 2n, digest: new Uint8Array(32),
    }],
  }, caller, work);
  expect(input).toHaveBeenCalledOnce();
  expect(result).toEqual(refused);
  expect(updateQueuedTurnInput).not.toHaveBeenCalled();
});

it("passes the native memory version to compare-and-swap and rejects a stale write", async () => {
  const access = vi.fn(async () => ({ content: "index", revision: "owner-version", exists: true }));
  const { reads, writes } = handlers({ registry: { accessAgentMemorySettings: access } });
  const { revision } = await reads.agentMemory(thread, caller);
  expect(await writes.agentWriteMemory(thread, { revision: version, text: "old" }, caller, work)).toEqual(refused);
  await writes.agentWriteMemory(thread, { revision, text: "new" }, caller, work);
  expect(access.mock.calls).toHaveLength(4);
  expect(access).toHaveBeenLastCalledWith({ ...thread, operation: { action: "write_index", content: "new", revision: "owner-version" } });
});

it("refuses mismatched nested targets before service execution", async () => {
  const mutate = vi.fn();
  const { writes } = handlers({ research: { work: mutate }, factory: { step: mutate }, todos: { review: mutate } });
  expect(await writes.researchWork({ runId: "run" }, { runId: "other", itemId: "i", revision: version }, caller, work)).toEqual(refused);
  expect(await writes.factoryStep({ kind: "project", projectKey: "p" }, {
    projectKey: "other", step: "s", runId: "r", generation: 9n,
  }, caller, work)).toEqual(refused);
  expect(await writes.todoReview({ kind: "thread", thread }, {
    reviewId: "r", thread: { ...thread, backend: "claude" }, status: "open", revision: version,
  }, caller, work)).toEqual(refused);
  expect(mutate).not.toHaveBeenCalled();
});

it("filters remote and unrelated notices and preserves owner timestamps", async () => {
  const notice = { ...thread, id: "i", scheduledFor: 5, deliveredAt: 7, title: "title", body: "body" };
  const { reads } = handlers({ notifications: { snapshot: () => ({
    unread: [notice, { ...notice, id: "x", backend: "claude" }],
    scheduled: [{ ...notice, id: "y", federationTarget: { instanceId: "other" } }], earlier: [notice],
  }) } });
  expect(await reads.notificationsSnapshot({ thread }, caller)).toEqual({
    items: [{ thread, requestId: "i", text: "title\nbody", createdAtMs: 7n }],
  });
});

it("rechecks the terminal lease after taking the screen snapshot", async () => {
  const owns = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  const snapshot = vi.fn(async () => ({ sessionId: "s", snapshot: { seq: 5, data: "private", cols: 80, rows: 24 } }));
  const { reads } = handlers({ pty: { owns, service: { snapshot } } });
  await expect(reads.ptySnapshot({ sessionId: "s", lease: "l", lastOutputSeq: 3n }, caller))
    .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(snapshot).toHaveBeenCalledWith("alice", { sessionId: "s" });
});

it("serializes competing edits against the same advertised queue revision", async () => {
  let current = version;
  const applied: string[] = [];
  async function apply(name: string) {
    await Promise.resolve();
    applied.push(name);
    current = new Uint8Array(16).fill(1);
    return { disposition: name === "move" ? "moved" : "updated" };
  }
  const deps = {
    turns: { queueRevision: () => current },
    registry: {
      getQueuedTurnsForThread: () => [{ queueEntryId: "a" }, { queueEntryId: "b" }],
      moveQueuedTurn: () => apply("move"), setQueuedTurnPaused: () => apply("pause"),
    },
  };
  const input = { queueEntryId: "a", expectedRevision: version };
  const results = await Promise.all([
    handlers(deps).writes.queueReorder(thread, { ...input, position: 1 }, caller, work),
    handlers(deps).writes.queuePause(thread, { ...input, paused: true }, caller, work),
  ]);
  expect(applied).toEqual(["move"]);
  expect(results[1]).toEqual(refused);
});

it("stops a unique running action by run ID and refuses ambiguous runs", async () => {
  const stopCodexEnvironmentAction = vi.fn();
  const actionRuns = [
    { actionId: "build", runId: "done", status: "exited" },
    { actionId: "build", runId: "run", status: "started" },
  ];
  const { writes } = handlers({
    registry: { stopCodexEnvironmentAction },
    overlay: { getThreadOverlayState: () => ({ codexEnvironmentRuntime: { actionRuns } }) },
  });
  const stop = () => writes.environmentStop(thread, { actionId: "build" }, caller, work);
  await stop();
  expect(stopCodexEnvironmentAction).toHaveBeenCalledWith({ ...thread, runId: "run", mode: "stop" });
  actionRuns.push({ actionId: "build", runId: "another", status: "started" });
  expect(await stop()).toEqual(refused);
  expect(stopCodexEnvironmentAction).toHaveBeenCalledOnce();
});

it("renders blocking operator questions and choices within the wire body budget", async () => {
  const serverRequests = [{ backend: thread.backend, createdAt: 1, notification: {
    method: "item/tool/requestUserInput", params: {
      threadId: thread.threadId, requestId: "r", questions: [
        { question: "Which build?", options: [{ label: "Stable", description: "Recommended" }] },
        { question: "界".repeat(16000) },
      ],
    },
  } }];
  const { reads } = handlers({ operator: { requests: () => ({ serverRequests, questions: [] }) } });
  const { items } = await reads.operatorRequests({ thread, filter: "pending" }, caller);
  expect(items[0]?.text).toContain("Which build?");
  expect(items[0]?.text).toContain("Stable");
  expect(items[0]?.text).toContain("Recommended");
  expect(Buffer.byteLength(items[0]!.text)).toBeLessThanOrEqual(32768);
});

it("pages inspected output at UTF-8 boundaries without losing a surrogate pair", async () => {
  const original = "界".repeat(10922) + "🚀end";
  const { reads } = handlers({ registry: {
    inspectTokenMiserOutput: ({ offset }: { offset: number }) => ({ available: true, text: original.slice(offset) }),
  } });
  const read = (offset: number) => reads.outputInspect({ thread, outputId: "o", offset }, caller);
  const first = await read(0);
  expect([Buffer.byteLength(first.text), first.end]).toEqual([32766, false]);
  const next = await read(first.text.length);
  expect(next.end).toBe(true);
  expect(first.text + next.text).toBe(original);
});

it("pages stored accounting once without reanalyzing, writing or sharing a cursor", async () => {
  const summaries = ["one", "two", "three"].map(toolName => ({ toolName, invocationCount: 1, estimatedOutputTokens: 4 }));
  const readThreadToolAccounting = vi.fn(async () => ({ summaries }));
  const analyzeThreadToolHistory = vi.fn(async () => ({ accounting: { summaries } }));
  const { reads } = handlers({ registry: { analyzeThreadToolHistory }, overlay: { readThreadToolAccounting } });
  const first = await reads.toolsHistory({ thread, limit: 1 }, caller);
  const query = { thread, limit: 1, cursor: first.nextCursor };
  const second = await reads.toolsHistory(query, caller);
  const third = await reads.toolsHistory({ ...query, cursor: second.nextCursor }, caller);
  expect([first, second, third].map(page => page.items[0]?.tool)).toEqual(["one", "two", "three"]);
  expect(analyzeThreadToolHistory).not.toHaveBeenCalled();
  expect(readThreadToolAccounting).toHaveBeenCalledOnce();
  await expect(reads.toolsHistory(query, { ...caller, authenticatedOrigin: "bob" }))
    .rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
});

it.each(["pause", "reorder", "anchor"] as const)("rejects a stale %s after a local FIFO edit", async operation => {
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({}), overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
  });
  onTestFinished(() => registry.close());
  const queue = registry.constructionPorts().threadTurnQueue;
  await registry.publishLocalEvent({ backend: thread.backend, notification: {
    method: "turn/started", params: { threadId: thread.threadId, turn: { id: "active" } },
  } });
  for (const id of ["a", "b", "c"]) {
    await registry.submitTurn({ ...thread, queueEntryId: id, input: [{ type: "text", text: id }] });
  }
  const checked = Promise.withResolvers<void>();
  function queueRevision() {
    checked.resolve();
    const row = registry.getQueuedTurnsForThread(thread).find(entry => entry.queueEntryId === "a");
    return row?.paused ? new Uint8Array(16).fill(1) : version;
  }
  const { writes } = handlers({ registry, turns: { queueRevision } });
  // The local edit owns the next slot. Let the remote command read the
  // original revision and position before the owner FIFO starts either edit.
  const gate = Promise.withResolvers<void>();
  const blocked = queue.withDispatchSuspended(thread, () => gate.promise);
  const local = operation === "anchor"
    ? registry.moveQueuedTurn({ queueEntryId: "c", beforeQueueEntryId: "b" })
    : registry.setQueuedTurnPaused({ queueEntryId: "a", paused: true });
  function submit(expectedRevision: Uint8Array) {
    const input = { queueEntryId: "a", expectedRevision };
    return operation === "pause"
      ? writes.queuePause(thread, { ...input, paused: false }, caller, work)
      : writes.queueReorder(thread, { ...input, position: 1 }, caller, work);
  }
  const remote = submit(version);
  await checked.promise;
  gate.resolve();
  await blocked;
  expect((await local).disposition).toBe(operation === "anchor" ? "moved" : "updated");
  expect(await remote).toEqual(refused);
  const rows = registry.getQueuedTurnsForThread(thread);
  expect(rows.map(row => row.queueEntryId)).toEqual(operation === "anchor" ? ["a", "c", "b"] : ["a", "b", "c"]);
  expect(Boolean(rows[0]?.paused)).toBe(operation !== "anchor");
  // A fresh request uses the latest revision and resolves the new anchor.
  expect(await submit(queueRevision())).toMatchObject({ outcome: "completed" });
  const updated = registry.getQueuedTurnsForThread(thread);
  expect(updated[operation === "pause" ? 0 : 1]?.queueEntryId).toBe("a");
  if (operation === "pause") expect(updated[0]?.paused).toBeFalsy();
});

it("keeps the reviewed hold when input changes before the FIFO release callback", async () => {
  const codexClient = new MockBackendClient({});
  const registry = createDesktopBackendRegistry({
    codexClient, overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
  });
  onTestFinished(() => registry.close());
  await discoverCodexBackendForTest(registry);
  const threadId = thread.threadId;
  await registry.publishLocalEvent({ backend: thread.backend, notification: {
    method: "turn/started", params: { threadId, turnId: "active", turn: { id: "active" } },
  } });
  const queueEntryId = "held";
  await registry.submitTurn({ ...thread, queueEntryId, input: [{ type: "text", text: "reviewed" }] });
  await registry.publishLocalEvent({ backend: thread.backend, notification: {
    method: "turn/failed", params: { threadId, turnId: "active",
      turn: { id: "active", status: "failed", error: { message: "Review before retry" } } },
  } });
  expect(registry.getQueuedTurnsForThread(thread)).toMatchObject([{ manualReleaseRequired: true, displayText: "reviewed" }]);
  const checked = Promise.withResolvers<void>();
  const edited = new Uint8Array(16).fill(1);
  const { writes } = handlers({ registry, turns: { queueRevision() {
    checked.resolve();
    return registry.getQueuedTurnsForThread(thread)[0]?.displayText === "reviewed" ? version : edited;
  } } });
  const release = (expectedRevision: Uint8Array) => writes.queueRelease(thread, { queueEntryId, expectedRevision }, caller, work);
  const stale = release(version);
  await checked.promise;
  registry.updateQueuedTurnInput(queueEntryId, [{ type: "text", text: "different" }]);
  expect(await stale).toEqual(refused);
  expect(codexClient.startTurnCallCount).toBe(0);
  expect(registry.getQueuedTurnsForThread(thread)).toMatchObject([{ manualReleaseRequired: true, displayText: "different" }]);
  expect(await release(edited)).toMatchObject({ outcome: "completed" });
  expect(codexClient.startTurnCallCount).toBe(1);
});

it("projects the workflow elicitation message within the operator body budget", async () => {
  const message = "Approve deployment? " + "界".repeat(16000);
  const serverRequests = [{ backend: thread.backend, createdAt: 1, notification: {
    method: "mcpServer/elicitation/request", params: {
      threadId: thread.threadId, requestId: "workflow-1", mode: "form", serverName: "PwrAgent Workflow", message,
    },
  } }];
  const { reads } = handlers({ operator: { requests: () => ({ serverRequests, questions: [] }) } });
  const { items } = await reads.operatorRequests({ thread, filter: "pending" }, caller);
  expect(items[0]?.text).toMatch(/^Approve deployment\? 界+$/);
  expect(Buffer.byteLength(items[0]!.text)).toBeLessThanOrEqual(32768);
});

it("defers launchpad bytes and origin recording to the registered owner operation", async () => {
  const threadAuthority = decideThreadAuthority({ actor: "alice", directAdmin: false, fullThreadAccess: false, canOperate: true });
  const recordCreation = vi.fn();
  const launchpadInput = vi.fn().mockResolvedValue([{ type: "text", text: "go" }]);
  const materialize = vi.fn(async request => {
    expect(launchpadInput).not.toHaveBeenCalled();
    expect(request).not.toHaveProperty("resources");
    expect(request.messageOrigin.sourceThread.instanceId).toBe("alice");
    await request.resolveInput();
    return thread;
  });
  const { writes } = handlers({ recordCreation, launchpadInput, workspace: { materialize } });
  const resources = [{ owner: "owner", transferId: "id", purpose: "turnInput" as const, digest: new Uint8Array(32),
    length: 1n, lifetime: 10n, name: "file", mediaType: "text/plain" }];
  await expect(writes.launchpadMaterialize({ dirId: "p" }, {
    resources, input: "go", messageOrigin: { kind: "agent", sourceThread: thread },
  }, { ...caller, threadAuthority }, work)).resolves.toMatchObject({ result: thread });
  expect(launchpadInput).toHaveBeenCalledExactlyOnceWith({ ...caller, threadAuthority, ...work }, "p", "go", resources);
  expect(materialize).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ threadAuthority }));
  expect(recordCreation).not.toHaveBeenCalled();
});

it("gates PTY acknowledgements and rename by viewer, session, lease and bound stream", async () => {
  const ack = vi.fn();
  const rename = vi.fn(async () => true);
  const owns = (viewer: string, session: string, lease: string, stream?: number) =>
    viewer === "alice" && session === "s" && lease === "lease" && (stream === undefined || stream === 5);
  const { writes, acknowledgePty } = handlers({ pty: { owns, service: { ack }, rename } });
  const target = { sessionId: "s" };
  const input = { lease: "lease", bytes: 128, streamId: 5 };
  const consume = { ...target, ...input };
  const denied = expect.objectContaining({ code: E.ERR_SCOPE_DENIED });
  expect(() => acknowledgePty({ ...consume, streamId: 6 }, caller)).toThrow(denied);
  expect(() => acknowledgePty(consume, { ...caller, grants: 0n })).toThrow(denied);
  expect(() => acknowledgePty(consume, { ...caller, authenticatedOrigin: "bob" })).toThrow(denied);
  expect(() => acknowledgePty({ ...consume, bytes: 0 }, caller)).toThrow();
  expect(() => handlers({}).acknowledgePty(consume, caller)).toThrow(expect.objectContaining({ code: E.ERR_PROFILE_UNSUPPORTED }));
  expect(await writes.ptyRename!(target, { lease: "bad", name: "new" }, caller, work)).toEqual(refused);
  expect(ack).not.toHaveBeenCalled();
  expect(rename).not.toHaveBeenCalled();
  acknowledgePty(consume, caller);
  expect(ack).toHaveBeenCalledExactlyOnceWith("alice", { sessionId: "s", bytes: 128 });
});

it("rejects foreign selectors in file, search and original-attachment results", async () => {
  const { reads, writes } = handlers({
    files: { resolve: async () => ({ files: [{ reference: "other" }] }) },
    searchMetadata: async () => ({ threads: [{ backend: "claude" }], totalCount: 1, truncated: false }),
    messaging: { exportOriginal: async () => ({ attachmentId: "other" }) },
  });
  const denied = { code: E.ERR_SCOPE_DENIED };
  await expect(reads.filesResolve({ thread, references: ["requested"] }, caller)).rejects.toMatchObject(denied);
  await expect(reads.searchMetadata({ backend: "codex", query: "x", limit: 1 }, caller)).rejects.toMatchObject(denied);
  await expect(writes.messagingExportOriginal!({ thread }, { attachmentId: "a", receiptId: "r" }, caller, work))
    .rejects.toMatchObject(denied);
});

it("charges model inventory rows against the workspace page limit", async () => {
  const model = { backend: "codex", model: "m", threadCount: 2, fastThreadCount: 1 };
  const page = { revision: "r", ownerEpoch: "e", threads: [], directories: [], modelGroups: [model, model] };
  const { reads } = handlers({ workspacePage: async () => page });
  const selector = { consumer: "test", query: { kind: "model-inventory" as const } };
  await expect(reads.navigationWorkspace({ ...selector, pageSize: 1 }, caller)).rejects.toMatchObject({ code: E.ERR_ITEM_TOO_LARGE });
  await expect(reads.navigationWorkspace({ ...selector, pageSize: 2 }, caller)).resolves.toEqual(page);
});

it("accepts only empty acknowledgements for the exact retained workspace generation and interval", async () => {
  const range = { start: 9, count: 20 };
  const generation = { revision: "r", ownerEpoch: "e" };
  const page = { ...generation, threads: [], directories: [], rangeUnchanged: range, nextCursor: "next" };
  const base = { consumer: "test", query: { kind: "directory-index" as const } };
  const selector = { ...base, retainedRange: { ...generation, ...range } };
  const read = (reply: unknown, request: typeof base = selector) =>
    handlers({ workspacePage: async () => reply }).reads.navigationWorkspace(request, caller);
  await expect(read(page)).resolves.toEqual(page);
  await expect(read(page, base)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  for (const patch of [{ revision: "old" }, { ownerEpoch: "old" }, { rangeUnchanged: { ...range, start: 8 } },
    { rangeUnchanged: { ...range, count: 19 } }, { unchanged: true }, { directories: [{}] }, { modelGroups: [{}] }]) {
    await expect(read({ ...page, ...patch })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  }
});
