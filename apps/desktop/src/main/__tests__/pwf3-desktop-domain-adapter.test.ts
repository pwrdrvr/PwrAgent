import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { commandHash } from "@pwragent/owner-core/pwf3-command-receipts";
import { ThreadTurnQueue } from "@pwragent/owner-core/thread-turn-queue";
import { FEDERATION_CAPABILITIES } from "@pwragent/shared/contracts/federation";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { commands, queries, PeerRole, type Dispatch, type DomainRead } from "@pwragent/shared/contracts/pwf3-registry";
import { SqliteCommandReceiptStore } from "@pwragent/sqlite-storage/pwf3-command-receipt-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { attachSqliteWriteMetrics, measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { createDesktopPlatformHandlers, type DesktopPlatformServices } from "../federation/pwf3-desktop-platform-handlers";
import { createDesktopDomainAdapter, createDesktopDomainDispatcher, type DesktopDomainOptions } from "../federation/pwf3-desktop-domain-adapter";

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
    if (db.raw.open) db.close();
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

it("commits one admission, dispatch and outcome, and reopens without re-executing", async () => {
  const open = profile();
  const renameThread = vi.fn();
  const registry = { renameThread } as unknown as NonNullable<DesktopDomainOptions["registry"]>;
  const command = await rename();
  const owner = open({ registry });
  const first = await measureSqliteWrites(() => owner.dispatch(command, context));
  expect(first.result).toMatchObject({ state: "completed", outcome: "completed" });
  expect(first.writes.commits).toBe(3);
  expect(renameThread).toHaveBeenCalledWith({ ...target, name: "New" });
  const restarted = open({ registry });
  const retry = await measureSqliteWrites(() => restarted.dispatch(command, context));
  expect(retry.result).toEqual(first.result);
  expect(retry.writes.commits).toBe(0);
  expect(restarted.receipt(lookup, context)).toEqual(first.result);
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
  expect(Object.keys(queries)).toHaveLength(69);
  expect(Object.keys(commands)).toHaveLength(156);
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
  const startThread = vi.fn().mockResolvedValue(target);
  const owner = profile()({ inventory, registry: { startThread } as unknown as Registry });
  for (const projectKey of ["p", "missing"]) {
    const request: Dispatch = {
      ...lookup, tag: "thread.create", requestId: projectKey, target: { owner: lookup.owner },
      typedInput: { backend: "codex", projectKey }, payloadHash: new Uint8Array(32), createdAtMs: BigInt(Date.now()),
    };
    request.payloadHash = await commandHash(request, encodeCbor);
    expect(await owner.dispatch(request, context)).toMatchObject({ outcome: projectKey === "p" ? "completed" : "failed" });
  }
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
  const name = vi.fn(async () => true);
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
  expect(name).toHaveBeenCalledWith("studio", expect.objectContaining({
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
      threads: () => [target],
      services: {
        list: async () => [{ serviceId: "s", port: 8080 }], lease: async () => ({ leaseId: "lease" }),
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
