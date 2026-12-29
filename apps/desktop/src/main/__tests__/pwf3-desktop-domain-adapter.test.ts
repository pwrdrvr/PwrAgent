import { ownerCapabilities } from "../app-server/owner-capabilities";
import { decideThreadAuthority } from "@pwragent/owner-core/thread-origin";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { encodeCbor, failure } from "@pwragent/federation/pwf3/cbor";
import { CommandError, commandHash } from "@pwragent/owner-core/pwf3-command-receipts";
import { ThreadTurnQueue } from "@pwragent/owner-core/thread-turn-queue";
import { FEDERATION_CAPABILITIES } from "@pwragent/shared/contracts/federation";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { commands, queries, PeerRole, type Dispatch, type DomainRead } from "@pwragent/shared/contracts/pwf3-registry";
import { SqliteCommandReceiptStore } from "@pwragent/sqlite-storage/pwf3-command-receipt-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { attachSqliteWriteMetrics, measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import type { RunThreadTodoActionRequest, ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { DomainCommandRpc } from "../federation/pwf3-domain-command-rpc";
import { dispatchReviewedTodoStart } from "../federation/pwf3-todo-start";
import { FederationServices } from "../federation/federation-services";
import { createDesktopPlatformHandlers, type DesktopPlatformServices } from "../federation/pwf3-desktop-platform-handlers";
import { createDesktopDomainAdapter, createDesktopDomainDispatcher, type DesktopDomainOptions } from "../federation/pwf3-desktop-domain-adapter";
import { SqliteOverlayStore } from "../storage/overlay-store-sqlite";
import { createTempStateDb } from "./sqlite-test-utils";

const context = { authenticatedOrigin: "viewer", role: PeerRole.client, grants: 8191n };
const target = { backend: "codex", threadId: "allowed" };
const lookup = { tag: "thread.rename", owner: "owner", requestId: "request", target } as const;

async function rename() {
  const request: Dispatch = { ...lookup, createdAtMs: BigInt(Date.now()), typedInput: { title: "New" }, payloadHash: new Uint8Array(32) };
  request.payloadHash = await commandHash(request, encodeCbor);
  return request;
}

function profile() {
  const directory = mkdtempSync(join(tmpdir(), "pwf3-desktop-"));
  const file = join(directory, "state.db");
  let db: StateDb;
  onTestFinished(() => {
    if (db?.raw.open) db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return (options: Partial<DesktopDomainOptions> = {}, platform?: DesktopPlatformServices) => {
    db?.close();
    db = StateDb.open(file);
    attachSqliteWriteMetrics({ db: db.raw, dbPath: db.raw.name });
    const base = {
      owner: "owner", store: new SqliteCommandReceiptStore(db),
      capabilities: () => FEDERATION_CAPABILITIES, authorize: () => true, ...options,
    };
    return platform
      ? createDesktopDomainDispatcher({ ...base, ...platform, ...createDesktopPlatformHandlers(platform) })
      : createDesktopDomainAdapter(base);
  };
}

it.each(["cancel", "expire"])("refuses a rename if the caller cancels or times out during hashing (%s)", async event => {
  const start = performance.now();
  const clock = vi.spyOn(performance, "now").mockReturnValue(start);
  onTestFinished(() => { clock.mockRestore(); });
  const renameThread = vi.fn();
  const owner = profile()({ threadService: ownerCapabilities({ renameThread }).threads, origin: () => "viewer" });
  const command = await rename();
  const controller = new AbortController();
  const caller = {
    ...context, signal: controller.signal, monotonicDeadline: start + 1000,
    threadAuthority: decideThreadAuthority({ actor: "viewer", directAdmin: false, canOperate: true, fullThreadAccess: true }),
  };
  const { writes } = await measureSqliteWrites(async () => {
    // Dispatch runs synchronously through the first check and yields to the digest.
    const pending = owner.dispatch(command, caller);
    if (event === "cancel") controller.abort();
    else clock.mockReturnValue(caller.monotonicDeadline);
    await expect(pending).rejects.toMatchObject({ code: event === "cancel" ? E.ERR_CANCELLED : E.ERR_DEADLINE_EXCEEDED });
  });
  expect(writes.commits).toBe(0);
  expect(() => owner.receipt(lookup, { ...context, threadAuthority: caller.threadAuthority }))
    .toThrow(expect.objectContaining({ code: E.ERR_RESOURCE_NOT_FOUND }));
  expect(renameThread).not.toHaveBeenCalled();
});

it("commits one admission, dispatch and outcome, then rechecks rename authority on retry and lookup after reopening", async () => {
  const open = profile();
  const renameThread = vi.fn();
  const registry = { renameThread } as unknown as NonNullable<DesktopDomainOptions["registry"]>;
  const command = await rename();
  const context = {
    authenticatedOrigin: "viewer", role: PeerRole.client, grants: 8191n,
    threadAuthority: decideThreadAuthority({ actor: "viewer", directAdmin: false, canOperate: true, fullThreadAccess: true }),
  };
  const options = { threadService: ownerCapabilities(registry).threads, origin: () => "another-viewer" };
  const owner = open(options);
  await expect(owner.dispatch(command, { ...context, signal: AbortSignal.abort() }))
    .rejects.toMatchObject({ code: E.ERR_CANCELLED });
  await expect(owner.dispatch(command, { ...context, monotonicDeadline: performance.now() - 1 }))
    .rejects.toMatchObject({ code: E.ERR_DEADLINE_EXCEEDED });
  expect(() => owner.receipt(lookup, context)).toThrow(expect.objectContaining({ code: E.ERR_RESOURCE_NOT_FOUND }));
  expect(renameThread).not.toHaveBeenCalled();
  const first = await measureSqliteWrites(() => owner.dispatch(command, context));
  expect(first.result).toMatchObject({ state: "completed", outcome: "completed" });
  expect(first.writes.commits).toBe(3);
  expect(renameThread).toHaveBeenCalledWith({ ...target, name: "New" });
  const restarted = open(options);
  const retry = await measureSqliteWrites(() => restarted.dispatch(command, context));
  expect(retry.result).toEqual(first.result);
  expect(retry.writes.commits).toBe(0);
  expect(restarted.receipt(lookup, context)).toEqual(first.result);
  const restricted = {
    ...context,
    threadAuthority: decideThreadAuthority({ actor: "viewer", directAdmin: false, canOperate: true, fullThreadAccess: false }),
  };
  await expect(restarted.dispatch(command, restricted)).rejects.toMatchObject({ code: E.ERR_LINK_ORIGIN_FENCED });
  expect(() => restarted.receipt(lookup, restricted)).toThrow(expect.objectContaining({ code: E.ERR_LINK_ORIGIN_FENCED }));
  expect(renameThread).toHaveBeenCalledOnce();
});

it("requires target policy on reads, new work and retries including receipt lookup", async () => {
  const open = profile();
  const threadRename = vi.fn().mockResolvedValue({ state: "completed", outcome: "completed" });
  const owner = open({ writes: { threadRename } });
  const command = await rename();
  await owner.dispatch(command, context);
  const revoked = open({ writes: { threadRename }, authorize: (_, request) =>
    !("target" in request) && request.tag === "turn.active" && request.selector.threadId === "other" });
  await expect(revoked.dispatch(command, context)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(() => revoked.receipt(lookup, context)).toThrow(expect.objectContaining({ code: E.ERR_SCOPE_DENIED }));
  await expect(revoked.read({ tag: "turn.active", selector: target }, context, new AbortController().signal))
    .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(threadRename).toHaveBeenCalledOnce();
});

it("rejects unavailable operations before admission and rechecks revocation after admission", async () => {
  const open = profile();
  const owner = open();
  const command = await rename();
  await expect(owner.dispatch(command, context)).rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
  expect(() => owner.receipt(lookup, context)).toThrow(expect.objectContaining({ code: E.ERR_RESOURCE_NOT_FOUND }));
  const threadRename = vi.fn();
  const narrowing = open({ writes: { threadRename }, authorize: vi.fn().mockReturnValueOnce(true).mockReturnValue(false) });
  await expect(narrowing.dispatch(command, context)).resolves.toMatchObject({ state: "completed", outcome: "failed" });
  expect(threadRename).not.toHaveBeenCalled();
});

it("denies every registered operation without its feature or grants", async () => {
  const open = profile();
  const denied = { code: E.ERR_SCOPE_DENIED };
  expect(Object.keys(queries)).toHaveLength(88);
  expect(Object.keys(commands)).toHaveLength(168);
  for (const grants of [8191n, 0n]) {
    const owner = open({ capabilities: () => grants ? [] : FEDERATION_CAPABILITIES });
    const caller = { ...context, grants };
    for (const tag of Object.keys(queries)) {
      await expect(owner.read({ tag, selector: target } as DomainRead, caller, new AbortController().signal), tag)
        .rejects.toMatchObject(denied);
    }
    for (const tag of Object.keys(commands)) {
      await expect(owner.dispatch({ tag, target } as Dispatch, caller), tag).rejects.toMatchObject(denied);
    }
  }
});

it("projects only the viewer's local workspace and its observed cursor", async () => {
  const snapshot = { epoch: 3n, seq: 4n };
  const owner = profile()({
    inventory: async viewer => ({
      snapshot, index: {
        threads: [], directories: viewer !== "viewer" ? [] : [{
          key: "project", label: "Project", kind: "directory", path: "/project", needsAttentionCount: 0,
          threadKeys: [], gitStatus: { currentBranch: "main", ahead: 2, behind: 1 },
        }],
      },
    }),
  });
  const request = { tag: "git.status", selector: { dirId: "project" } } as const;
  const signal = new AbortController().signal;
  await expect(owner.read(request, context, signal)).resolves.toMatchObject({
    snapshot, typedState: { dirId: "project", path: "/project", headBranch: "main", ahead: 2, behind: 1 },
  });
  await expect(owner.read(request, { ...context, authenticatedOrigin: "other" }, signal))
    .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
});

it("forwards only a verified prompt with the reserved queue identity", async () => {
  const prompt = { type: "text" as const, text: "Verified" };
  const input = vi.fn(async () => [prompt]);
  const submitTurn = vi.fn(async ({ queueEntryId }) => ({ status: "queued", entry: { id: queueEntryId } }));
  let listener!: Parameters<Registry["onEvent"]>[0];
  const owner = profile()({ input, registry: {
    submitTurn, onEvent(fn: typeof listener) { listener = fn; return vi.fn(); },
  } as unknown as Registry });
  const request: Dispatch = {
    ...lookup, tag: "turn.queue", createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32),
    typedInput: { input: "Review", resources: [{
      purpose: "threadFile", transferId: "file", lifetime: BigInt(Date.now() + 10000), owner: "owner",
      digest: new Uint8Array(32), length: 10n, name: "file", mediaType: "text/plain",
    }] },
  };
  request.payloadHash = await commandHash(request, encodeCbor);
  await expect(owner.dispatch(request, { ...context, grants: 7n })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(input).not.toHaveBeenCalled();
  const receipt = await owner.dispatch(request, context);
  expect(receipt.state).toBe("accepted");
  expect(receipt.result).toEqual({ queueEntryId: receipt.queueEntryId });
  expect(submitTurn).toHaveBeenCalledWith(expect.objectContaining({
    input: [prompt], queueEntryId: receipt.queueEntryId, ...target,
  }), "federation");
  expect(input).toHaveBeenCalledOnce();
  await listener({ backend: "codex", notification: { method: "thread/turnQueue/updated", params: {
    threadId: target.threadId, origin: "manual", queueEntryId: receipt.queueEntryId!, status: "started", turnId: "t",
  } } });
  expect(await owner.dispatch(request, context)).toMatchObject({ state: "dispatched", result: receipt.result });
  expect(submitTurn).toHaveBeenCalledOnce();
});

type Registry = NonNullable<DesktopDomainOptions["registry"]>;
const inventory: DesktopDomainOptions["inventory"] = async () => ({
  snapshot: { epoch: 1n, seq: 1n },
  index: {
    directories: [{ key: "p", path: "/repo", label: "Repo", kind: "directory", threadKeys: [], needsAttentionCount: 0,
      gitStatus: { currentBranch: "main", ahead: 40, behind: 30 } }],
    threads: [{
      source: "codex", id: target.threadId, observedGitBranch: "feature",
      gitWorkingState: { baseAheadCommitCount: 2, baseBehindCommitCount: 3 },
      linkedDirectories: [{ path: "/repo", worktreePath: "/work", kind: "worktree" }],
    } as unknown as import("@pwragent/shared/contracts/navigation").NavigationThreadSummary],
  },
});

it("creates only in the requested viewer-visible checkout and never falls back to scratch", async () => {
  const startThread = vi.fn().mockResolvedValue({ ...target, executionMode: "default" });
  const recordCreation = vi.fn();
  const threadAuthority = decideThreadAuthority({ actor: "viewer", directAdmin: false, fullThreadAccess: false, canOperate: true });
  const owner = profile()({ inventory, recordCreation, registry: { startThread } as unknown as Registry });
  for (const projectKey of ["p", "missing"]) {
    const request: Dispatch = {
      ...lookup, tag: "thread.create", requestId: projectKey, target: { owner: lookup.owner },
      typedInput: { backend: "codex", projectKey }, payloadHash: new Uint8Array(32), createdAtMs: BigInt(Date.now()),
    };
    request.payloadHash = await commandHash(request, encodeCbor);
    expect(await owner.dispatch(request, { ...context, threadAuthority })).toMatchObject({ outcome: projectKey === "p" ? "completed" : "failed" });
  }
  expect(recordCreation).toHaveBeenCalledExactlyOnceWith(threadAuthority, target);
  expect(startThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ directoryKey: "p", cwd: "/repo" }));
});

it("uses the thread's observed worktree instead of the parent checkout", async () => {
  const owner = profile()({ inventory });
  const result = await owner.read({ tag: "git.workingState", selector: { thread: target } }, context, new AbortController().signal);
  expect(result).toMatchObject({ items: [{ path: "/work", headBranch: "feature", ahead: 2, behind: 3 }] });
});

async function start(queuePolicy: "reject" | "queue"): Promise<Dispatch> {
  const request: Dispatch = {
    ...lookup, tag: "turn.start", typedInput: { input: "hello", queuePolicy },
    payloadHash: new Uint8Array(32), createdAtMs: BigInt(Date.now()),
  };
  request.payloadHash = await commandHash(request, encodeCbor);
  return request;
}

it.each(["busy", "started"])("attributes immediate operator input and wakes only on acceptance (%s)", async status => {
  const submitTurnIfIdle = vi.fn().mockResolvedValue({ status, turnId: "t" });
  const wake = vi.fn();
  const owner = profile()({ registry: {
    submitTurnIfIdle, unsnoozeThreadAndAncestorsOnOperatorReply: wake, onEvent: () => vi.fn(),
  } as unknown as Registry });
  const request = await start("reject");
  const receipt = await owner.dispatch(request, context);
  expect(receipt.state).toBe(status === "busy" ? "completed" : "dispatched");
  expect(submitTurnIfIdle).toHaveBeenCalledWith(expect.objectContaining({ turnInputSource: "federation", id: receipt.queueEntryId }));
  if (status === "busy") expect(wake).not.toHaveBeenCalled();
  else expect(wake).toHaveBeenCalledExactlyOnceWith("codex", target.threadId);
});

it.each(["terminal", "failed", "cancelled"] as const)("persists queue progress through %s and reopen", async status => {
  const open = profile();
  let listener!: Parameters<Registry["onEvent"]>[0];
  const stop = vi.fn();
  const submitTurn = vi.fn(async ({ queueEntryId }) => ({ status: "queued", entry: { id: queueEntryId } }));
  const registry = { submitTurn, onEvent(fn: typeof listener) { listener = fn; return stop; } } as unknown as Registry;
  const owner = open({ registry });
  const request = await start("queue");
  const admission = await owner.dispatch(request, context);
  expect(admission.state).toBe("accepted");
  const emit = (event: typeof status | "started", threadId = target.threadId) => listener({
    backend: "codex", notification: { method: "thread/turnQueue/updated", params: {
      threadId, origin: "manual", queueEntryId: admission.queueEntryId!, status: event === "failed" ? "terminal" : event,
      turnId: "turn", terminalStatus: event === "failed" ? "turn/failed" : "turn/completed",
    } },
  });
  const measured = await measureSqliteWrites(async () => {
    await emit("started", "foreign");
    expect((await owner.dispatch(request, context)).state).toBe("accepted");
    if (status === "terminal") {
      await emit("started");
      await emit("started");
      expect(await owner.dispatch(request, context)).toMatchObject({ state: "dispatched", result: { turnId: "turn" } });
    }
    await emit(status);
    await emit(status);
  });
  expect(measured.writes.commits).toBe(status === "terminal" ? 2 : 1);
  expect(stop).toHaveBeenCalledOnce();
  expect(await open({ registry }).dispatch(request, context)).toMatchObject({
    state: "completed", outcome: status === "terminal" ? "completed" : status,
  });
  expect(submitTurn).toHaveBeenCalledOnce();
});

it("keeps factory starts out of operator reply handling", async () => {
  const submitTurnIfIdle = vi.fn().mockResolvedValue({ status: "started", turnId: "t" });
  const wake = vi.fn();
  const owner = profile()({ registry: {
    submitTurnIfIdle, unsnoozeThreadAndAncestorsOnOperatorReply: wake, onEvent: () => vi.fn(),
  } as unknown as Registry });
  const request = await start("reject");
  request.callerScope = "factory";
  request.payloadHash = await commandHash(request, encodeCbor);
  expect(await owner.dispatch(request, { ...context, callerNamespace: "factory" })).toMatchObject({ state: "dispatched" });
  expect(submitTurnIfIdle).toHaveBeenCalledWith(expect.objectContaining({ turnInputSource: "automation", origin: "automation" }));
  expect(wake).not.toHaveBeenCalled();
});

it("keeps terminal delivery ahead of a late admission acknowledgement", async () => {
  let listener!: Parameters<Registry["onEvent"]>[0];
  const registry = {
    onEvent(fn: typeof listener) { listener = fn; return vi.fn(); },
    async submitTurn({ queueEntryId }: { queueEntryId: string }) {
      await listener({ backend: "codex", notification: { method: "thread/turnQueue/updated", params: {
        threadId: target.threadId, origin: "manual", queueEntryId, status: "terminal", terminalStatus: "turn/cancelled",
      } } });
      return { status: "queued", entry: { id: queueEntryId } };
    },
  } as unknown as Registry;
  const owner = profile()({ registry });
  expect(await owner.dispatch(await start("queue"), context)).toMatchObject({ state: "completed", outcome: "cancelled" });
});

it("does not report a terminal failure when submission loses the provider ACK", async () => {
  let listener!: Parameters<Registry["onEvent"]>[0];
  const startTurn = vi.fn(async () => { throw new Error("Connection closed before ACK"); });
  const queue = new ThreadTurnQueue({
    startTurn,
    async onLifecycle(event) {
      if (event.type !== "failed") return;
      const { backend, threadId, origin, id } = event.entry;
      await listener({ backend, notification: { method: "thread/turnQueue/updated", params: {
        threadId, origin, queueEntryId: id, status: "failed", errorMessage: event.error.message,
      } } });
    },
  });
  const registry = {
    onEvent(fn: typeof listener) { listener = fn; return vi.fn(); },
    submitTurnIfIdle: (entry: Parameters<ThreadTurnQueue["submitIfIdle"]>[0]) => queue.submitIfIdle(entry),
  } as unknown as Registry;
  const owner = profile()({ registry });
  const request = await start("reject");
  const receipt = await owner.dispatch(request, context);
  expect(receipt.state).toBe("uncertain");
  expect(receipt.outcome).toBeUndefined();
  expect(await owner.dispatch(request, context)).toEqual(receipt);
  expect(startTurn).toHaveBeenCalledOnce();
});

it.each([false, true])("keeps a listener after a submit exception only for observed work (queued=%s)", async queued => {
  const stop = vi.fn();
  let listener!: Parameters<Registry["onEvent"]>[0];
  const emit = (queueEntryId: string, status: "queued" | "cancelled") => listener({
    backend: "codex", notification: { method: "thread/turnQueue/updated", params: {
      threadId: target.threadId, queueEntryId, status, origin: "manual",
    } },
  });
  const registry = {
    onEvent(fn: typeof listener) { listener = fn; return stop; },
    async submitTurn({ queueEntryId }: { queueEntryId: string }) {
      if (queued) await emit(queueEntryId, "queued");
      throw new Error(queued ? "Overlay update failed after enqueue" : "Thread locked");
    },
  } as unknown as Registry;
  const owner = profile()({ registry });
  const request = await start("queue");
  const admission = await owner.dispatch(request, context);
  if (queued) {
    expect(stop).not.toHaveBeenCalled();
    await emit(admission.queueEntryId!, "cancelled");
    expect(await owner.dispatch(request, context)).toMatchObject({ state: "completed", outcome: "cancelled" });
  }
  expect(stop).toHaveBeenCalledOnce();
});

it("binds the desktop platform behind authorization and deduplicates service calls after reopen", async () => {
  const open = profile();
  const name = vi.fn(async () => [{ instanceId: "owner", shortLabel: "studio", basis: "host", source: "override", updatedAt: 1 }]);
  const probe = vi.fn(async () => ({ reachable: true, latencyMs: 2 }));
  const deps = { host: { name, probe } } as unknown as DesktopPlatformServices;
  const owner = open({}, deps);
  const query = { tag: "admin.probe", selector: { owner: "owner" } } as const;
  const signal = new AbortController().signal;
  await expect(owner.read(query, { ...context, grants: 0n }, signal)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(probe).not.toHaveBeenCalled();
  await expect(owner.read(query, context, signal)).resolves.toEqual({ reachable: true, latencyMs: 2 });
  const request: Dispatch = {
    tag: "admin.name", owner: "owner", target: query.selector, typedInput: { shortName: "studio" },
    createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32), requestId: "name",
  };
  request.payloadHash = await commandHash(request, encodeCbor);
  const first = await owner.dispatch(request, context);
  expect(first).toMatchObject({ state: "completed", outcome: "completed" });
  expect(name).toHaveBeenCalledWith({ shortName: "studio" }, expect.objectContaining({
    authenticatedOrigin: "viewer", workId: expect.any(String),
  }));
  const restarted = open({}, deps);
  expect(await restarted.dispatch(request, context)).toEqual(first);
  await expect(restarted.dispatch(request, { ...context, grants: 0n })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(name).toHaveBeenCalledOnce();
  for (const tag of ["outpost.shutdown", "outpost.modelSync", "outpost.update"]) {
    await expect(restarted.dispatch({ ...request, tag } as Dispatch, context)).rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
  }
});

it("rejects use of a different caller's TCP lease before invoking the stream service", async () => {
  const tcpOpen = vi.fn(async (_target, input) => ({ state: "completed", outcome: "completed", result: input } as const));
  const owner = profile()({
    tcp: {
      threads: () => [target], hasThread: () => true,
      services: {
        list: async () => [{ serviceId: "s", port: 8080 }], lease: async () => ({ leaseId: "lease" }), ownsLease: () => true,
      } as unknown as NonNullable<DesktopDomainOptions["tcp"]>["services"],
    },
    writes: { tcpOpen },
  });
  const common = { owner: "owner", target: { serviceId: "s" }, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32) };
  const lease: Dispatch = { ...common, tag: "tcp.lease", requestId: "lease", typedInput: { port: 8080, requestedExpiry: common.createdAtMs + 5000n } };
  lease.payloadHash = await commandHash(lease, encodeCbor);
  const receipt = await owner.dispatch(lease, context);
  if (receipt.tag !== "tcp.lease" || !receipt.result) throw new Error("Missing lease");
  const open: Dispatch = {
    ...common, tag: "tcp.open", requestId: "open",
    typedInput: { lease: "lease", port: 8080, streamId: 2, expiresAtMs: receipt.result.expiresAtMs },
  };
  open.payloadHash = await commandHash(open, encodeCbor);
  await expect(owner.dispatch(open, { ...context, authenticatedOrigin: "someone" })).resolves.toMatchObject({ outcome: "failed" });
  expect(tcpOpen).not.toHaveBeenCalled();
  await expect(owner.dispatch(open, context)).resolves.toMatchObject({ outcome: "completed" });
  expect(tcpOpen).toHaveBeenCalledOnce();
});

it("reads stored tool summaries across pages with zero SQLite commits", async () => {
  const { dbPath, tempDir } = createTempStateDb("pwf3-tools-");
  const db = StateDb.open(dbPath);
  onTestFinished(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });
  attachSqliteWriteMetrics({ db: db.raw, dbPath });
  const overlay = new SqliteOverlayStore(db);
  const thread = { backend: "codex", threadId: "t" } as const;
  for (const toolName of ["one", "two"]) {
    await overlay.upsertThreadToolInvocation({ invocation: {
      ...thread, category: "polling", debugLines: 0, errorLines: 0, infoLines: 0, warningLines: 0,
      invocationId: toolName, itemId: toolName, toolName, turnId: "turn", observedAt: 1, updatedAt: 1,
      status: "completed", noisy: false, outputTruncated: false, outputChars: 4, outputLines: 1, estimatedOutputTokens: 1,
    } });
  }
  const { reads } = createDesktopPlatformHandlers({ overlay } as unknown as DesktopPlatformServices);
  const reader = { ...context, signal: new AbortController().signal };
  const { writes, result } = await measureSqliteWrites(async () => {
    const first = await reads.toolsHistory({ thread, limit: 1 }, reader);
    const second = await reads.toolsHistory({ thread, cursor: first.nextCursor }, reader);
    return [...first.items, ...second.items].map(row => row.tool);
  });
  expect(result.sort()).toEqual(["one", "two"]);
  expect(writes.commits).toBe(0);
});

it("undoes the original caller's persisted rewind UUID after reopening the owner", async () => {
  const open = profile();
  const rewindId = "31c6f41c-4d99-4627-bb48-829a039622db";
  const undoThreadRewind = vi.fn();
  const deps = {
    registry: { rewindThread: async () => ({ rewindId }), undoThreadRewind },
    turns: { messageId: async () => "m", latestTurnId: () => "now" },
  } as unknown as DesktopPlatformServices;
  const common = {
    owner: "owner", target: { ...target, backend: "claude" }, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32),
  };
  const rewind: Dispatch = {
    ...common, tag: "thread.rewind", requestId: "original", typedInput: { expectedTurnId: "now", toTurnId: "then" },
  };
  rewind.payloadHash = await commandHash(rewind, encodeCbor);
  const owner = open({}, deps);
  const admission = await measureSqliteWrites(() => owner.dispatch(rewind, context));
  expect(admission.result.outcome).toBe("completed");
  expect(admission.writes.commits).toBe(3);
  const undo: Dispatch = {
    ...common, tag: "thread.undoRewind", requestId: "undo", typedInput: { requestId: rewind.requestId },
  };
  undo.payloadHash = await commandHash(undo, encodeCbor);
  const restarted = open({}, deps);
  await restarted.dispatch(undo, { ...context, authenticatedOrigin: "other" });
  expect(undoThreadRewind).not.toHaveBeenCalled();
  expect((await restarted.dispatch(undo, context)).outcome).toBe("completed");
  expect(undoThreadRewind).toHaveBeenCalledExactlyOnceWith({ ...common.target, rewindId });
});

it("rejects a TCP removal if the viewer released its lease during discovery", async () => {
  const remove = vi.fn();
  const onList = vi.fn<() => Promise<void>>();
  const deps = { tcp: {
    threads: () => [target], hasThread: () => true,
    services: {
      list: async () => {
        await onList();
        return [{ serviceId: "s", port: 8080 }];
      },
      lease: async () => ({ leaseId: "l" }), ownsLease: () => true, release: vi.fn(), remove,
    },
  } } as unknown as DesktopPlatformServices;
  const owner = profile()({}, deps);
  const common = { owner: "owner", target: { serviceId: "s" }, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32) };
  const lease: Dispatch = { ...common, tag: "tcp.lease", requestId: "lease", typedInput: { port: 8080, requestedExpiry: common.createdAtMs + 5000n } };
  lease.payloadHash = await commandHash(lease, encodeCbor);
  const receipt = await owner.dispatch(lease, context);
  if (receipt.tag !== "tcp.lease" || !receipt.result) throw new Error("Missing lease");
  const release: Dispatch = { ...common, tag: "tcp.release", requestId: "release", typedInput: receipt.result };
  release.payloadHash = await commandHash(release, encodeCbor);
  onList.mockImplementation(async () => { expect((await owner.dispatch(release, context)).outcome).toBe("completed"); });
  const command: Dispatch = { ...common, tag: "tcp.remove", requestId: "remove", typedInput: receipt.result };
  command.payloadHash = await commandHash(command, encodeCbor);
  expect((await owner.dispatch(command, context)).outcome).toBe("failed");
  expect(remove).not.toHaveBeenCalled();
});

function tcpOwner(threadCount = 1) {
  const thread = { ...target, backend: "codex" } as const;
  const visible = new Set([thread.threadId]);
  const threadExists = vi.fn(async () => true);
  const services = new FederationServices({ instanceId: "owner", allowForwarding: () => true, threadExists });
  onTestFinished(() => services.dispose());
  const list = vi.spyOn(services, "list");
  const threads = vi.fn(function* () {
    for (let i = 1; i < threadCount; i++) yield { ...thread, threadId: String(i) };
    if (visible.has(thread.threadId)) yield thread;
  });
  const tcpOpen = vi.fn(async (_target, input) => ({ state: "completed", outcome: "completed", result: input } as const));
  const owner = profile()({
    tcp: { services, threads, hasThread: (_viewer, key) => key.backend === thread.backend && visible.has(key.threadId) },
    writes: { tcpOpen },
  });
  let next = 0;
  type Lease = Extract<Dispatch, { tag: "tcp.renew" }>["typedInput"];
  const common = (serviceId: string) => ({
    owner: "owner", target: { serviceId }, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32), requestId: String(++next),
  });
  async function dispatch(command: Dispatch, viewer: string) {
    command.payloadHash = await commandHash(command, encodeCbor);
    return owner.dispatch(command, { ...context, authenticatedOrigin: viewer });
  }
  function requestLease({ serviceId, port }: { serviceId: string; port: number }, viewer = "viewer") {
    return dispatch({
      ...common(serviceId), tag: "tcp.lease", typedInput: { port, requestedExpiry: BigInt(Date.now() + 5000) },
    }, viewer);
  }
  return {
    list, threads, threadExists, visible, services, tcpOpen,
    advertise: (port: number) => services.advertise(thread, { name: "dev", protocol: "tcp", port }),
    requestLease,
    async lease(service: { serviceId: string; port: number }, viewer = "viewer") {
      const receipt = await requestLease(service, viewer);
      if (receipt.tag !== "tcp.lease" || !receipt.result) throw new Error("Missing lease");
      return receipt.result;
    },
    async renew(input: Lease, viewer = "viewer") {
      const receipt = await dispatch({ ...common(input.serviceId), tag: "tcp.renew", typedInput: input }, viewer);
      if (receipt.tag !== "tcp.renew" || !receipt.result) throw new Error("Missing renewal");
      return receipt.result;
    },
    remove: (input: Lease, viewer = "viewer") =>
      dispatch({ ...common(input.serviceId), tag: "tcp.remove", typedInput: input }, viewer),
    open: ({ serviceId, lease, port, expiresAtMs }: Lease, viewer = "viewer") =>
      dispatch({ ...common(serviceId), tag: "tcp.open", typedInput: { lease, port, expiresAtMs, streamId: 2 } }, viewer),
  };
}

it("retires TCP leases for every viewer of a removed service and keeps other services live", async () => {
  const owner = tcpOwner();
  const service = await owner.advertise(8080);
  const first = await owner.lease(service);
  const other = await owner.lease(service, "other");
  const independent = await owner.lease(await owner.advertise(8081));
  expect((await owner.remove(first)).outcome).toBe("completed");
  expect(owner.services.leaseHolders(service.serviceId)).toEqual([]);
  expect([
    (await owner.open(first)).outcome,
    (await owner.open(other, "other")).outcome,
    (await owner.open(independent)).outcome,
  ]).toEqual(["failed", "failed", "completed"]);
  expect(owner.tcpOpen).toHaveBeenCalledOnce();
});

it("copies only the requested declaration when leasing one of many ports on a thread", async () => {
  const owner = tcpOwner();
  for (let port = 8000; port < 8031; port++) await owner.advertise(port);
  const service = await owner.advertise(8031);
  await owner.lease(service);
  const rows = await Promise.all(owner.list.mock.results.map(result => result.value));
  expect(rows.flat().length).toBeLessThanOrEqual(2);
});

it("removes a renewed TCP lease's service without rediscovering unrelated threads", async () => {
  const owner = tcpOwner(16);
  const input = await owner.renew(await owner.lease(await owner.advertise(8080)));
  owner.list.mockClear();
  owner.threads.mockClear();
  expect((await owner.remove(input)).outcome).toBe("completed");
  expect(owner.list.mock.calls.length).toBeLessThanOrEqual(1);
  expect(owner.threads).not.toHaveBeenCalled();
});

it("rejects TCP removal if the viewer loses thread visibility during the owner lookup", async () => {
  const owner = tcpOwner();
  const service = await owner.advertise(8080);
  const input = await owner.lease(service);
  owner.threadExists.mockImplementationOnce(async () => {
    owner.visible.clear();
    return true;
  });
  expect((await owner.remove(input)).outcome).toBe("failed");
  expect(owner.services.leaseHolders(service.serviceId)).toEqual(["viewer"]);
});

it("releases a TCP lease if visibility changes while the service issues it", async () => {
  const owner = tcpOwner();
  const service = await owner.advertise(8080);
  owner.threadExists.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
    owner.visible.clear();
    return true;
  });
  expect((await owner.requestLease(service)).outcome).toBe("failed");
  expect(owner.services.leaseHolders(service.serviceId)).toEqual([]);
});

it("rejects new TCP streams after the viewer loses thread visibility", async () => {
  const owner = tcpOwner();
  const input = await owner.lease(await owner.advertise(8080));
  owner.visible.clear();
  expect((await owner.open(input)).outcome).toBe("failed");
  expect(owner.tcpOpen).not.toHaveBeenCalled();
});

it("rejects removal after disconnect even when the same viewer acquires a replacement lease", async () => {
  const owner = tcpOwner();
  const service = await owner.advertise(8080);
  const stale = await owner.lease(service);
  const staleStream = await owner.lease(service);
  owner.services.disconnect("viewer");
  const fresh = await owner.lease(service);
  expect((await owner.remove(stale)).outcome).toBe("failed");
  expect((await owner.open(staleStream)).outcome).toBe("failed");
  expect(owner.tcpOpen).not.toHaveBeenCalled();
  expect(owner.services.leaseHolders(service.serviceId)).toEqual(["viewer"]);
  expect((await owner.remove(fresh)).outcome).toBe("completed");
});

it("rechecks the owner lease after a disconnect during TCP service lookup", async () => {
  const owner = tcpOwner();
  const service = await owner.advertise(8080);
  const lease = await owner.lease(service);
  owner.threadExists.mockImplementationOnce(async () => {
    owner.services.disconnect("viewer");
    return true;
  });
  expect((await owner.remove(lease)).outcome).toBe("failed");
  expect(await owner.services.list({ backend: "codex", threadId: target.threadId })).toEqual([service]);
});

it("preserves reviewed to-do start results and prelaunch refusals across receipt replay", async () => {
  const card: ThreadTodo = { id: "card", backend: "codex", threadId: "parent", title: "Run", kind: "handoff",
    status: "open", action: { type: "start_thread", prompt: "Start" }, createdAt: 1, updatedAt: 2 };
  const startedThread = { backend: "codex", threadId: "child" } as const;
  const run = vi.fn(async (_request: RunThreadTodoActionRequest) => ({ todo: {
    ...card, updatedAt: 3, status: "done" as const, startedThread, result: "Started",
  } }));
  const action = vi.fn(async () => true);
  const services = { todos: { action, reviewedStart: { get: () => card, run } } } as unknown as DesktopPlatformServices;
  const open = profile();
  let owner = open({}, services);
  const client: Pick<DomainCommandRpc, "dispatch" | "receipt"> = {
    async dispatch(command) {
      try {
        return { ok: true, value: await owner.dispatch(command, context) };
      } catch (error) {
        if (error instanceof CommandError) return failure(error.code);
        throw error;
      }
    },
    async receipt(request) { return { ok: true, value: owner.receipt(request, context) }; },
  };
  const request: RunThreadTodoActionRequest = {
    id: card.id, reviewedCard: card,
    seenPrompt: "Start", seenExecutionMode: "inherit", cyberAccessProgram: "daybreakBlue",
    modelSettings: { backend: "codex", model: "sol" },
  };
  await expect(dispatchReviewedTodoStart("owner", client, { ...request, seenPrompt: "stale" }))
    .rejects.toThrow("proposal changed");
  expect(run).not.toHaveBeenCalled();
  owner = open({}, services);
  const result = await dispatchReviewedTodoStart("owner", client, request);
  expect(result).toMatchObject({ startedThread, result: "Started", updatedAt: 3 });
  owner = open({}, services);
  expect(await dispatchReviewedTodoStart("owner", client, request)).toEqual(result);
  expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: card.id, seenPrompt: "Start" }), card.updatedAt);
  expect(action).not.toHaveBeenCalled();
});

it("binds file.push to blob-write admission and replays the completed delivery without a second claim", async () => {
  const result = { path: "/downloads/item", sizeBytes: 2, sha256: "00".repeat(32) };
  const filePush = vi.fn(async () => result);
  const owner = profile()({}, { filePush } as unknown as DesktopPlatformServices);
  const request: Dispatch = {
    tag: "file.push", owner: "owner", target: { owner: "owner" }, requestId: "file", createdAtMs: BigInt(Date.now()),
    payloadHash: new Uint8Array(32), typedInput: { ref: {
      transferId: "id", owner: "owner", name: "item", mediaType: "text/plain", purpose: "filePush",
      digest: new Uint8Array(32), lifetime: BigInt(Date.now() + 5000), length: 2n,
    } },
  };
  request.payloadHash = await commandHash(request, encodeCbor);
  await expect(owner.dispatch(request, { ...context, grants: 8191n ^ 512n })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(filePush).not.toHaveBeenCalled();
  const first = await owner.dispatch(request, { ...context, grants: 512n });
  expect(first).toMatchObject({ outcome: "completed", result });
  expect(await owner.dispatch(request, context)).toEqual(first);
  expect(filePush).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ authenticatedOrigin: "viewer", grants: 512n }), request.typedInput.ref);
});

it.each(["queue", "reject"] as const)("checks the agent target before reserving a %s turn", async policy => {
  const check = vi.fn().mockRejectedValue(new Error("Above target access"));
  const submit = vi.fn().mockResolvedValue({ status: "started", turnId: "turn" });
  const owner = profile()({ allowExecutionOverrides: () => true, registry: {
    submitTurn: submit, submitTurnIfIdle: submit, assertAgentMessageWithinThreadAccess: check, onEvent: () => vi.fn(),
  } as unknown as Registry });
  const request = await start(policy);
  if (request.tag !== "turn.start") throw new Error();
  Object.assign(request.typedInput, {
    executionMode: "full-access", messageOrigin: { kind: "agent", sourceThread: { backend: "codex", threadId: "source" } },
  });
  request.payloadHash = await commandHash(request, encodeCbor);
  await expect(owner.dispatch(request, context)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(submit).not.toHaveBeenCalled();
  check.mockResolvedValue(undefined);
  await expect(owner.dispatch(request, context)).resolves.toMatchObject({ state: "dispatched" });
  expect(submit).toHaveBeenCalledOnce();
});

it("rechecks execution overrides and stamps attributed submissions with the authenticated peer", async () => {
  const submitTurn = vi.fn().mockResolvedValue({ status: "started", turnId: "turn" });
  const allowExecutionOverrides = vi.fn(() => false);
  const owner = profile()({ allowExecutionOverrides, registry: {
    submitTurn, assertAgentMessageWithinThreadAccess: vi.fn(), onEvent: () => vi.fn(),
  } as unknown as Registry });
  const request = await start("queue");
  if (request.tag !== "turn.start") throw new Error();
  const sourceThread = { backend: "claude" as const, threadId: "source", turnId: "invoker" };
  const overrides = { model: "model", executionMode: "default" as const, fastMode: false, reasoningEffort: "high" };
  Object.assign(request.typedInput, overrides, { messageOrigin: { kind: "agent", sourceThread } });
  request.payloadHash = await commandHash(request, encodeCbor);
  await expect(owner.dispatch(request, context)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(submitTurn).not.toHaveBeenCalled();
  allowExecutionOverrides.mockReturnValue(true);
  await expect(owner.dispatch(request, context)).resolves.toMatchObject({ state: "dispatched" });
  expect(submitTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    ...overrides, origin: "automation", messageOrigin: { kind: "agent", sourceThread: { ...sourceThread, instanceId: "viewer" } },
  }), "agent");
});

it("stamps the fork before renaming and never accepts both fork boundaries", async () => {
  const created = { backend: "codex", threadId: "child" };
  const recordCreation = vi.fn();
  const threadAuthority = decideThreadAuthority({ actor: "viewer", directAdmin: false, fullThreadAccess: false, canOperate: true });
  const forkThread = vi.fn().mockResolvedValue({ ...created, executionMode: "default", workMode: "local", sourceThreadId: target.threadId });
  const renameThread = vi.fn();
  const owner = profile()({ recordCreation, inventory, registry: { forkThread, renameThread } as unknown as Registry });
  const request: Dispatch = {
    ...lookup, tag: "thread.fork", createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32),
    typedInput: { projectKey: "p", beforeTurnId: "turn", deferGoalContinuation: false, title: "child" },
  };
  request.payloadHash = await commandHash(request, encodeCbor);
  await owner.dispatch(request, { ...context, threadAuthority });
  expect(forkThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    sourceThreadId: target.threadId, beforeTurnId: "turn", directoryPath: "/repo", deferGoalContinuation: false,
  }));
  expect(recordCreation).toHaveBeenCalledExactlyOnceWith(threadAuthority, created);
  expect(recordCreation).toHaveBeenCalledBefore(renameThread);
  request.typedInput.turnId = "turn";
  await expect(commandHash(request, encodeCbor)).rejects.toThrow();
});

it("rejects missing platform ports before admitting durable work", async () => {
  const owner = profile()({}, { pty: {}, messaging: {} } as DesktopPlatformServices);
  const base = { owner: "owner", createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32) };
  const requests: Dispatch[] = [
    { ...base, requestId: "rename", tag: "pty.rename", target: { sessionId: "s" }, typedInput: { lease: "l", name: "name" } },
    { ...base, requestId: "export", tag: "messaging.exportOriginal", target: { thread: target },
      typedInput: { attachmentId: "a", receiptId: "r" } },
    { ...base, requestId: "push", tag: "file.push", target: { owner: "owner" }, typedInput: { ref: {
      transferId: "f", owner: "owner", name: "f", mediaType: "text/plain", purpose: "filePush",
      digest: new Uint8Array(32), lifetime: 1n, length: 2n,
    } } },
  ];
  const measured = await measureSqliteWrites(async () => {
    for (const request of requests) {
      request.payloadHash = await commandHash(request, encodeCbor);
      await expect(owner.dispatch(request, context), request.tag).rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
    }
  });
  expect(measured.writes.commits).toBe(0);
});

it("keeps terminal consumption off the durable command path", async () => {
  expect(Object.keys(commands)).not.toContain("pty.ack");
  const ack = vi.fn();
  const platform = { pty: { owns: () => true, service: { ack } } } as unknown as DesktopPlatformServices;
  profile()({}, platform);
  const { acknowledgePty } = createDesktopPlatformHandlers(platform);
  const { writes } = await measureSqliteWrites(async () => {
    for (let i = 0; i < 4; i++) acknowledgePty({ sessionId: "s", lease: "l", streamId: 5, bytes: 256 * 1024 }, context);
  });
  expect(ack).toHaveBeenCalledTimes(4);
  expect(writes.commits).toBe(0);
});
