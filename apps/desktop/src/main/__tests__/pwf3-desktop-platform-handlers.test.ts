import { expect, it, vi } from "vitest";
import { commands, PeerRole, queries } from "@pwragent/shared/contracts/pwf3-registry";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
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
  const { reads, writes } = handlers({});
  const builtin = [
    "directory.roots", "thread.admission", "thread.backends", "model.recents", "turn.active", "mcp.threadConnections",
    "mcp.describe", "mcp.servers", "git.pullRequests", "git.status", "git.workingState", "tcp.services",
    "messaging.platforms", "admin.applications", "admin.load", "factory.projects",
  ];
  const bound = [
    "thread.create", "thread.fork", "thread.rename", "thread.seen", "thread.lock",
    "thread.settle", "thread.snooze", "directory.pin", "turn.start", "turn.queue", "turn.steer", "turn.interrupt",
    "mcp.configure", "thread.tokenMiser", "thread.jobMonitor", "thread.model", "model.record", "environment.run",
    "environment.set", "git.clone", "git.cancelClone", "pty.resize", "pty.close", "tcp.lease", "tcp.renew", "tcp.release",
  ];
  const outpost = ["outpost.modelSync", "outpost.update", "outpost.shutdown"];
  const method = (tag: string) => tag.replace(/\.([a-z])/, (_, initial: string) => initial.toUpperCase());
  expect(Object.keys(reads)).toHaveLength(53);
  expect(Object.keys(writes)).toHaveLength(127);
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
