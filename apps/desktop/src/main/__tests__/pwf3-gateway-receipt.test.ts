import { START_TURN_TIMEOUT_MS } from "../federation/start-turn-timeout";
import { ThreadNamingLifecycle } from "@pwragent/owner-core/thread-naming-lifecycle";
import type { RenameThreadRequest } from "@pwragent/shared/contracts/normalized-app-server";
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { canonicalDurableSteerRequest, canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
import { DURABLE_TURN_REQUEST_RETENTION_MS, durableFederationCallerScope } from "@pwragent/shared/contracts/durable-turn-requests";
import { measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { legacyClient, network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "t" } as const;
const requestId = "61d449db-b067-4e51-a408-a5a9763767df";
const lookup = { owner: "owner", requestId, tag: "thread.rename", target: thread } as const;
const rename = () => ({ ...lookup, createdAtMs: BigInt(Date.now()), typedInput: { title: "new" } });

function turn(file: boolean) {
  const clientRequest = { version: 1 as const, createdAt: Date.now(), id: requestId, payloadHash: "" };
  const request = { ...thread, input: [
    { type: "text" as const, text: "Inspect" },
    ...(file ? [{ type: "file" as const, name: "a.bin", mimeType: "application/octet-stream", data: "AAEC" }] : []),
  ] };
  clientRequest.payloadHash = createHash("sha256").update(canonicalDurableTurnRequest("owner", { clientRequest, request })).digest("hex");
  return { clientRequest, request };
}

it.each(["file", "text", "rename"])("recovers the original %s call by lookup on a replacement gateway", async kind => {
  const graph = await network(true);
  const { backend, first, last, methods, owner, submitTurn, renameThread, legacy } = graph;
  const replacement = await graph.alternate("backup");
  const accepted = vi.spyOn(owner.turnViewers, "accepted");
  const emit = vi.fn();
  const write = vi.fn(async ({ threadId }: RenameThreadRequest) => ({ threadId }));
  const naming = new ThreadNamingLifecycle({
    readName: async () => "old", readTitle: async () => undefined, renameProvider: write,
    getAgent: async () => undefined, setAgent: vi.fn(), invalidate: vi.fn(), emit, now: Date.now,
  });
  renameThread.mockImplementation((request: RenameThreadRequest) => naming.renameThread(request));
  const command = rename();
  const submission = turn(kind === "file");
  const key = { ...thread, id: requestId };
  const effect = kind === "rename" ? write : submitTurn;
  const send = () => kind === "rename" ? backend.dispatchDesktop(command) : backend.submitTurnRequest(submission);
  const read = () => kind === "rename" ? backend.desktopReceipt(lookup) : backend.getTurnRequest(key);
  const held = first.holdReply();
  const { result, writes } = await measureSqliteWrites(async () => {
    const pending = send();
    const deliver = await held;
    expect(effect).toHaveBeenCalledOnce();
    if (kind === "file") {
      expect(owner.desktop.durableTurns!.projection(durableFederationCallerScope("viewer"), requestId))
        .toMatchObject({ state: "dispatched", payloadHash: submission.clientRequest.payloadHash });
    }
    replacement.select();
    first.disconnect();
    last.disconnect();
    const receipt = await pending;
    expect(methods.filter(method => method === "command.dispatch")).toHaveLength(2);
    expect(methods.slice(-2)).toEqual(["command.receipt", "command.receipt"]);
    return { receipt, deliver };
  });
  expect(writes).toMatchObject({ commits: 3, walCommits: 3, walSampleErrors: 0 });
  expect(result.receipt).toMatchObject(kind === "rename" ? { state: "completed", outcome: "completed" }
    : { state: "dispatched", result: { turnId: "next" }, payloadHash: submission.clientRequest.payloadHash });
  const replay = await measureSqliteWrites(async () => {
    const retries = Promise.all([send(), send(), read()]);
    result.deliver();
    expect(await retries).toEqual([result.receipt, result.receipt, result.receipt]);
  });
  expect(replay.writes).toMatchObject({ commits: 0, walCommits: 0, walSampleErrors: 0 });
  expect(effect).toHaveBeenCalledOnce();
  if (kind !== "rename") expect(submitTurn.mock.calls[0]![0].input).toEqual(submission.request.input);
  expect(accepted).toHaveBeenCalledTimes(kind === "rename" ? 0 : 1);
  expect(emit).toHaveBeenCalledTimes(kind === "rename" ? 1 : 0);
  expect(legacy).not.toHaveBeenCalled();
});

it("reports uncertainty without a route, then restores the queued file subscription on reconnect", async () => {
  const graph = await network(true, true);
  const { backend, first, last, client, owner, methods, submitTurn, legacy } = graph;
  const submission = turn(true);
  const held = first.holdReply();
  const pending = backend.submitTurnRequest(submission).catch(error => error);
  const deliver = await held;
  const scope = { owner: "owner", tag: "turn.start", requestId, target: { ...thread, durableFiles: true } } as const;
  const changed = vi.fn();
  const failed = vi.fn();
  const watch = client.subscribeCommand(scope, changed, failed);
  first.disconnect();
  last.disconnect();
  const error = await pending;
  expect(methods.filter(m => m === "command.dispatch")).toHaveLength(2);
  const restored = await graph.alternate("gateway");
  restored.select();
  await watch.resume();
  const initial = watch.current!.state;
  expect(initial.state).toBe("accepted");
  restored.first.disconnect();
  restored.last.disconnect();
  expect(failed).toHaveBeenCalledOnce();
  (await graph.alternate("backup")).select();
  await watch.resume();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(failed).toHaveBeenCalledOnce();
  expect(watch.current!.state).toEqual(initial);
  deliver();
  const key = { ...thread, id: requestId };
  const queued = await backend.getTurnRequest(key);
  expect(queued).toMatchObject({ queueEntryId: initial.queueEntryId, result: { queueStatus: "queued" } });
  const replay = await measureSqliteWrites(() => Promise.all([backend.submitTurnRequest(submission), backend.submitTurnRequest(submission)]));
  expect(replay.result).toEqual([queued, queued]);
  expect(replay.writes).toMatchObject({ commits: 0, walCommits: 0, walSampleErrors: 0 });
  for (const status of ["started", "started", "terminal", "terminal"]) {
    owner.desktop.durableTurns!.observeQueueEvent({ ...thread, queueEntryId: queued!.queueEntryId,
      status, turnId: "active", terminalStatus: "turn/completed" });
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(changed.mock.calls.map(([r]) => [r.state, r.snapshot.seq])).toEqual([
    ["dispatched", initial.snapshot.seq + 1n], ["completed", initial.snapshot.seq + 2n],
  ]);
  watch.suspend();
  expect(await backend.getTurnRequest(key)).toMatchObject({ state: "completed", outcome: "completed" });
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
  expect(error).toMatchObject({ code: E.ERR_PEER_DISCONNECTED, requestId, retryable: false, uncertain: true });
});

it("refuses a replacement that loses its attachment grant before forwarding the recovered receipt", async () => {
  let revoke: (() => void) | undefined;
  const graph = await network(true, false, undefined, (to, from, frame) => {
    if (to === "backup" && from === "owner" && frame.lane === 2 && frame.frameType === 2) revoke?.();
  });
  const { first, last, backend, methods, legacy, submitTurn } = graph;
  const next = await graph.alternate("backup");
  const held = first.holdReply();
  const submission = turn(true);
  const pending = backend.submitTurnRequest(submission);
  const deliver = await held;
  next.select();
  const caps = next.relay.caps;
  revoke = () => { caps.splice(caps.indexOf("turn_input_blobs"), 1); };
  first.disconnect();
  last.disconnect();
  await expect(pending).rejects.toThrow();
  deliver();
  expect(caps).not.toContain("turn_input_blobs");
  revoke = undefined;
  await expect(backend.getTurnRequest({ ...thread, id: requestId })).rejects.toThrow();
  await expect(backend.submitTurnRequest(submission)).rejects.toThrow();
  caps.push("turn_input_blobs");
  expect(await backend.getTurnRequest({ ...thread, id: requestId })).toMatchObject({ state: "dispatched" });
  expect(methods.filter(m => m === "command.dispatch")).toHaveLength(2);
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});

it("distinguishes cancellation before dispatch from cancellation while a committed rename reply is in flight", async () => {
  const { backend, first, renameThread, methods, legacy } = await network(false);
  const command = rename();
  await expect(backend.dispatchDesktop(command, AbortSignal.abort())).rejects.toMatchObject({ code: E.ERR_CANCELLED });
  expect(methods).not.toContain("command.dispatch");
  const controller = new AbortController();
  const held = first.holdReply();
  const pending = backend.dispatchDesktop(command, controller.signal);
  const deliver = await held;
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: E.ERR_CANCELLED });
  deliver();
  const receipt = await backend.desktopReceipt(lookup);
  expect(receipt).toMatchObject({ state: "completed", outcome: "completed" });
  await expect(backend.dispatchDesktop({ ...command, typedInput: { title: "different" } }))
    .rejects.toMatchObject({ code: E.ERR_CONFLICT });
  expect(await backend.desktopReceipt(lookup)).toEqual(receipt);
  expect(renameThread).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});

it("never replaces expired evidence after losing the gateway", async () => {
  const now = vi.spyOn(Date, "now");
  const graph = await network(true);
  const { backend, first, last, renameThread, methods, legacy } = graph;
  const next = await graph.alternate("backup");
  const command = rename();
  const held = first.holdReply();
  const pending = backend.dispatchDesktop(command);
  const deliver = await held;
  next.select();
  now.mockReturnValue(Number(command.createdAtMs) + DURABLE_TURN_REQUEST_RETENTION_MS);
  try {
    first.disconnect();
    last.disconnect();
    await expect(pending).rejects.toMatchObject({ requestId, uncertain: true, retryable: false });
    deliver();
    expect(methods.filter(m => m === "command.receipt")).toHaveLength(2);
    await expect(backend.desktopReceipt(lookup)).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
    await expect(backend.dispatchDesktop(command)).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
    expect(renameThread).toHaveBeenCalledOnce();
    expect(legacy).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
  }
});

it("recovers delegated inline files through a new standalone relay", async () => {
  const graph = await network(true);
  const { owner, first, last, submitTurn } = graph;
  const original = legacyClient(graph, undefined, true);
  original.capabilities.push("durable_turn_requests_v1", "turn_input_blobs");
  const callerScope = "mobile:device";
  const submission = { ...turn(true), callerScope };
  const held = Promise.withResolvers<() => boolean>();
  vi.spyOn(original.relay!.getConnection("viewer")!, "sendEnvelope").mockImplementationOnce(envelope => {
    held.resolve(() => original.rpc.receiveEnvelope(envelope));
  });
  const pending = original.engine.submitTurnRequest(submission);
  const deliver = await held.promise;
  const row = owner.turnStore.read(durableFederationCallerScope("viewer", callerScope), requestId);
  expect(row).toMatchObject({ state: "dispatched", payloadHash: submission.clientRequest.payloadHash });
  original.rpc.rejectAll(new Error("relay lost"));
  first.disconnect();
  last.disconnect();
  await expect(pending).rejects.toThrow("relay lost");
  const next = await graph.alternate("backup");
  next.select();
  const retry = legacyClient({ ...graph, gateway: next.relay, first: next.first, last: next.last }, undefined, true);
  retry.capabilities.push("durable_turn_requests_v1", "turn_input_blobs");
  const key = { ...thread, id: requestId, callerScope };
  const replay = await measureSqliteWrites(async () => {
    expect(await retry.engine.getTurnRequest({ ...key, callerScope: "mobile:other" })).toBeNull();
    const recovered = await retry.engine.getTurnRequest(key);
    expect(recovered).toMatchObject({ queueEntryId: row!.queueEntryId, payloadHash: submission.clientRequest.payloadHash });
    expect(await retry.engine.submitTurnRequest(submission)).toEqual(recovered);
    expect(deliver()).toBe(false);
  });
  expect(replay.writes).toMatchObject({ commits: 0, walCommits: 0, walSampleErrors: 0 });
  expect(submitTurn).toHaveBeenCalledOnce();
});

it("restages only an unclaimed admission on the new gateway, keeping the original queue identity", async () => {
  const graph = await network(true);
  const { backend, client, owner, first, last, submitTurn, legacy } = graph;
  const submission = turn(true);
  const uploads = vi.spyOn(client.resources, "upload");
  vi.spyOn(owner.turnStore, "write").mockImplementationOnce(() => { throw new Error("claim rolled back"); });
  const prior = await backend.submitTurnRequest(submission);
  expect(prior.state).toBe("accepted");
  expect(prior.result).toBeUndefined();
  expect(submitTurn).not.toHaveBeenCalled();
  first.disconnect();
  last.disconnect();
  (await graph.alternate("backup")).select();
  const changed = structuredClone(submission);
  changed.request.input.reverse();
  changed.clientRequest.payloadHash = createHash("sha256").update(canonicalDurableTurnRequest("owner", changed)).digest("hex");
  await expect(backend.submitTurnRequest(changed)).rejects.toThrow();
  const { result, writes } = await measureSqliteWrites(() => Promise.all([
    backend.submitTurnRequest(submission), graph.openBackend().submitTurnRequest(submission),
  ]));
  expect(writes.commits).toBe(2);
  expect(result[0]).toEqual(result[1]);
  expect(result[0]).toMatchObject({ state: "dispatched", payloadHash: prior.payloadHash, queueEntryId: prior.queueEntryId });
  expect(uploads).toHaveBeenCalledTimes(2);
  expect(uploads.mock.calls[0]![0].transferId).not.toBe(uploads.mock.calls[1]![0].transferId);
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(submitTurn.mock.calls[0]![0].input).toEqual(submission.request.input);
  expect(legacy).not.toHaveBeenCalled();
});

it("checks rename authority at every hop on recovery, retries and delivery", async () => {
  let revoke: (() => void) | undefined;
  const graph = await network(true, false, undefined, (to, from, frame) => {
    if (to === "backup" && from === "owner" && frame.lane === 2 && frame.frameType === 2) revoke?.();
  });
  const { backend, first, last, owner, renameThread, legacy } = graph;
  const next = await graph.alternate("backup");
  const command = rename();
  const held = first.holdReply();
  const pending = backend.dispatchDesktop(command);
  const deliver = await held;
  next.select();
  // The owner still trusts the viewer. The new relay loses control only
  // after the owner sends its matching receipt back.
  const relay = next.relay.caps;
  revoke = () => { relay.splice(relay.indexOf("turn_control"), 1); };
  first.disconnect();
  last.disconnect();
  await expect(pending).rejects.toThrow();
  deliver();
  revoke = undefined;
  expect(relay).not.toContain("turn_control");
  relay.push("turn_control");
  const origin = [...owner.caps];
  owner.sourceCapabilities.set("viewer", origin);
  for (const caps of [relay, owner.caps, origin]) {
    for (const grant of ["turn_control", "thread_navigation"] as const) {
      caps.splice(caps.indexOf(grant), 1);
      await expect(backend.desktopReceipt(lookup)).rejects.toThrow();
      await expect(backend.dispatchDesktop(command)).rejects.toThrow();
      caps.push(grant);
    }
  }
  expect(await backend.desktopReceipt(lookup)).toMatchObject({ state: "completed" });
  expect(renameThread).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});

it("stops a routed file receipt subscription when the relay loses durable access", async () => {
  const { backend, client, gateway, owner } = await network(true, true);
  const queued = await backend.submitTurnRequest(turn(true));
  const failed = vi.fn();
  const changed = vi.fn();
  const watch = client.subscribeCommand({ tag: "turn.start", target: { ...thread, durableFiles: true },
    owner: "owner", requestId }, changed, failed);
  await watch.resume();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(watch.current!.state.state).toBe("accepted");
  const relay = gateway!;
  relay.caps.splice(relay.caps.indexOf("durable_turn_requests_v1"), 1);
  relay.engine.refreshNative();
  owner.desktop.durableTurns!.observeQueueEvent({ ...thread, queueEntryId: queued.queueEntryId,
    status: "started", turnId: "private" });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(changed).not.toHaveBeenCalled();
  expect(failed).toHaveBeenCalledOnce();
  watch.suspend();
});

it("requires both routed attachment grants without imposing them on text and ordinary commands", async () => {
  const { backend, owner, submitTurn } = await network(true);
  const submission = turn(true);
  const receipt = await backend.submitTurnRequest(submission);
  const key = { ...thread, id: requestId };
  const origin = [...owner.caps];
  owner.sourceCapabilities.set("viewer", origin);
  for (const caps of [origin, owner.caps]) {
    for (const grant of ["turn_input_blobs", "durable_turn_requests_v1", "turn_control"] as const) {
      caps.splice(caps.indexOf(grant), 1);
      await expect(backend.getTurnRequest(key)).rejects.toThrow();
      await expect(backend.submitTurnRequest(submission)).rejects.toThrow();
      caps.push(grant);
    }
  }
  expect(await backend.getTurnRequest(key)).toEqual(receipt);
  expect(submitTurn).toHaveBeenCalledOnce();
  origin.splice(origin.indexOf("turn_input_blobs"), 1);
  const text = await backend.startTurn({ ...thread, queueEntryId: "text", input: [{ type: "text", text: "ok" }] });
  expect(text.turnId).toBe("next");
  await expect(backend.setThreadTokenMiser({ ...thread, enabled: null })).resolves.toEqual(thread);
});

it("keeps a committed file outcome uncertain when its staging deadline wins the RPC race", async () => {
  const { backend, first, submitTurn, legacy } = await network(true);
  const held = first.holdReply();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const controller = new AbortController();
  let staged = false;
  const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    if (ms !== START_TURN_TIMEOUT_MS || staged) return timeout(ms);
    staged = true;
    return controller.signal;
  });
  try {
    const pending = backend.submitTurnRequest(turn(true));
    const deliver = await held;
    expect(staged).toBe(true);
    expect(submitTurn).toHaveBeenCalledOnce();
    controller.abort(new DOMException("Staging deadline", "TimeoutError"));
    deliver();
    await expect(pending).rejects.toMatchObject({ code: E.ERR_DEADLINE_EXCEEDED, requestId, uncertain: true, retryable: false });
    expect(await backend.getTurnRequest({ ...thread, id: requestId })).toMatchObject({ state: "dispatched" });
    expect(submitTurn).toHaveBeenCalledOnce();
    expect(legacy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

it("reports an uncertain long command if the deadline expires during receipt backoff", async () => {
  const replied = Promise.withResolvers<void>();
  let recovering = false;
  const graph = await network(true, false, undefined, (to, from, frame) => {
    if (recovering && to === "viewer" && from === "backup" && frame.lane === 2 && frame.frameType === 2) {
      setImmediate(replied.resolve);
    }
  });
  const { owner, backend, first, last, methods } = graph;
  const next = await graph.alternate("backup");
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const registry = owner.desktop.registry;
  const create = registry.startThread.bind(registry);
  const start = vi.spyOn(registry, "startThread").mockImplementationOnce(async request => {
    started.resolve();
    await finish.promise;
    return create(request);
  });
  const deadline = new AbortController();
  const pending = backend.dispatchDesktop({ tag: "thread.create", target: { owner: "owner" },
    requestId, createdAtMs: BigInt(Date.now()), typedInput: { backend: "codex" } }, deadline.signal);
  try {
    await started.promise;
    recovering = true;
    next.select();
    first.disconnect();
    last.disconnect();
    await Promise.race([replied.promise, pending]);
    expect(methods.slice(-2)).toEqual(["command.receipt", "command.receipt"]);
    deadline.abort(new DOMException("Expired during recovery", "TimeoutError"));
    await expect(pending).rejects.toMatchObject({ code: E.ERR_DEADLINE_EXCEEDED, requestId, uncertain: true, retryable: false });
    expect(start).toHaveBeenCalledOnce();
  } finally {
    finish.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
});

// Found by a model of remote access changes: a lost reply made the caller poll
// a finished receipt for the full ten minutes that long work is allowed.
it.each([
  { work: "that failed", lateMs: 0, fails: true, state: "uncertain" },
  { work: "that is still running past the stale limit", lateMs: 6 * 60_000, fails: false, state: "completed" },
])("follows long work $work after its reply is lost", async ({ lateMs, fails, state }) => {
  const read = Promise.withResolvers<void>();
  let recovering = false;
  const graph = await network(true, false, undefined, (to, from, frame) => {
    if (recovering && to === "viewer" && from === "backup" && frame.lane === 2 && frame.frameType === 2) {
      setImmediate(read.resolve);
    }
  });
  const { owner, backend, first, last } = graph;
  const next = await graph.alternate("backup");
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const registry = owner.desktop.registry;
  const start = vi.spyOn(registry, "startThread").mockImplementationOnce(async () => {
    started.resolve();
    await finish.promise;
    if (fails) throw new Error("Backend failed");
    return { backend: "codex", threadId: "created", executionMode: "default" };
  });
  const caller = new AbortController();
  const pending = backend.dispatchDesktop({ tag: "thread.create", target: { owner: "owner" },
    requestId, createdAtMs: BigInt(Date.now()), typedInput: { backend: "codex" } }, caller.signal);
  const now = Date.now;
  const clock = vi.spyOn(Date, "now");
  try {
    await started.promise;
    recovering = true;
    clock.mockImplementation(() => now() + lateMs);
    next.select();
    first.disconnect();
    last.disconnect();
    await read.promise;
    finish.resolve();
    const stuck = setTimeout(() => caller.abort(), 3_000);
    await expect(pending).resolves.toMatchObject({ state });
    clearTimeout(stuck);
    expect(start).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
    finish.resolve();
  }
});

it.each(["file", "rename"])("looks up the committed %s when the live route changes before disconnect", async kind => {
  const graph = await network(true);
  const { first, last, backend, viewer, methods, submitTurn, renameThread, legacy } = graph;
  const next = await graph.alternate("backup");
  const held = first.holdReply();
  const pending = kind === "file" ? backend.submitTurnRequest(turn(true)) : backend.dispatchDesktop(rename());
  const deliver = await held;
  next.select();
  viewer.engine.refreshNative();
  deliver();
  try {
    expect(await pending).toMatchObject({ state: kind === "file" ? "dispatched" : "completed" });
    expect(methods.slice(-2)).toEqual(["command.receipt", "command.receipt"]);
    expect(methods.filter(method => method === "command.dispatch")).toHaveLength(2);
    expect(kind === "file" ? submitTurn : renameThread).toHaveBeenCalledOnce();
    expect(legacy).not.toHaveBeenCalled();
  } finally {
    first.disconnect();
    last.disconnect();
  }
});

it("delivers completion during a gateway gap once and stays silent on unchanged reinstallation", async () => {
  const graph = await network(true, true);
  const { backend, first, last, client, owner } = graph;
  const queued = await backend.submitTurnRequest(turn(true));
  const changed = vi.fn();
  const failed = vi.fn();
  const watch = client.subscribeCommand({ tag: "turn.start", target: { ...thread, durableFiles: true },
    owner: "owner", requestId }, changed, failed);
  await watch.resume();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(watch.current!.state.state).toBe("accepted");
  expect(changed).not.toHaveBeenCalled();
  first.disconnect();
  last.disconnect();
  for (const status of ["started", "terminal"]) {
    owner.desktop.durableTurns!.observeQueueEvent({ ...thread, queueEntryId: queued.queueEntryId,
      status, turnId: "active", terminalStatus: "turn/completed" });
  }
  for (const name of ["backup", "another"]) {
    const route = await graph.alternate(name);
    route.select();
    await watch.resume();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(watch.current!.state.state).toBe("completed");
    expect(changed).toHaveBeenCalledExactlyOnceWith(watch.current!.state);
    route.first.disconnect();
    route.last.disconnect();
  }
  watch.suspend();
});

it("closes a live rename feed on relay navigation revocation even with thread detail", async () => {
  const { backend, client, gateway } = await network(true);
  const receipt = await backend.dispatchDesktop(rename());
  const failed = vi.fn();
  const changed = vi.fn();
  const watch = client.subscribeCommand(lookup, changed, failed);
  await watch.resume();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(watch.current?.state).toMatchObject({ requestId, tag: "thread.rename", state: "completed", snapshot: receipt.snapshot });
  expect(failed).not.toHaveBeenCalled();
  const relay = gateway!;
  expect(relay.caps).toContain("thread_detail");
  relay.caps.splice(relay.caps.indexOf("thread_navigation"), 1);
  relay.engine.refreshNative();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(failed).toHaveBeenCalledExactlyOnceWith(E.ERR_SCOPE_DENIED);
  expect(changed).not.toHaveBeenCalled();
  watch.suspend();
});

it.each([false, true])("recovers a created thread across a route switch with one owner start, routed %s", async routed => {
  const graph = await network(routed);
  const { backend, first, last, methods, owner, legacy } = graph;
  const replacement = await graph.alternate("backup");
  const held = first.holdReply();
  const pending = backend.startThread({ backend: "codex", executionMode: "auto", reasoningEffort: "high" });
  const deliver = await held;
  expect(owner.desktop.registry.startThread).toHaveBeenCalledOnce();
  replacement.select();
  first.disconnect();
  last.disconnect();
  const result = await pending;
  deliver();
  expect(result).toMatchObject({ backend: "codex", threadId: "created" });
  expect(methods.filter(method => method === "command.dispatch")).toHaveLength(routed ? 2 : 1);
  expect(methods.filter(method => method === "command.receipt")).toHaveLength(2);
  expect(owner.desktop.registry.startThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    backend: "codex", executionMode: "auto", reasoningEffort: "high", rejectExecutionModePromotion: true,
  }));
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("answers an exact steer after turn change and link loss by the original lookup alone, routed %s", async routed => {
  const graph = await network(routed);
  const { first, last, owner, backend, methods, submitTurn, legacy } = graph;
  const replacement = await graph.alternate("backup");
  const steer = vi.spyOn(owner.desktop.registry, "steerTurn");
  const clientRequest = { version: 1 as const, createdAt: Date.now(), id: requestId, payloadHash: "" };
  const request = { ...thread, input: [{ type: "text" as const, text: "original" }], expectedTurnId: "active" };
  const submission = { request, clientRequest };
  clientRequest.payloadHash = createHash("sha256").update(canonicalDurableSteerRequest("owner", submission)).digest("hex");
  const held = first.holdReply();
  const pending = backend.submitSteerRequest(submission);
  const deliver = await held;
  expect(steer).toHaveBeenCalledOnce();
  // The viewer owns a different thread with the same backend and ID.
  const localSteer = vi.spyOn(graph.viewer.desktop.registry, "steerTurn");
  expect(graph.viewer.desktop.registry.getActiveTurnForThread(thread)).toMatchObject({ turnId: "active" });
  request.expectedTurnId = "next";
  request.input[0]!.text = "different";
  Object.assign(owner.desktop.registry, { getActiveTurnForThread: () => ({ turnId: "next" }) });
  replacement.select();
  first.disconnect();
  last.disconnect();
  const receipt = await pending;
  deliver();
  expect(receipt).toMatchObject({ id: requestId, payloadHash: clientRequest.payloadHash,
    result: { disposition: "steered", turnId: "active" } });
  expect(steer).toHaveBeenCalledOnce();
  expect(submitTurn).not.toHaveBeenCalled();
  expect(localSteer).not.toHaveBeenCalled();
  expect(methods.filter(m => m === "command.dispatch")).toHaveLength(routed ? 2 : 1);
  expect(methods.filter(m => m === "command.receipt")).toHaveLength(2);
  await expect(graph.openBackend().getSteerRequest({ ...thread, id: requestId })).resolves.toMatchObject({
    nativePayloadHash: receipt.nativePayloadHash, payloadHash: clientRequest.payloadHash, result: { turnId: "active" },
  });
  expect(legacy).not.toHaveBeenCalled();
});
