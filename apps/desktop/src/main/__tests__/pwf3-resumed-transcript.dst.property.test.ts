import { getEventListeners } from "node:events";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import fc from "fast-check";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { expect, it, vi } from "vitest";
import { DesktopRemoteBackend, type DesktopNativeClient } from "../federation/pwf3-desktop-engine";
import { resetPwf3Telemetry, snapshotPwf3Telemetry } from "../federation/pwf3-telemetry";
import { network } from "./helpers/pwf3-desktop-network";
import { ownerCapabilities } from "../app-server/owner-capabilities";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount, SimulatedEnvelopeQueue } from "./helpers/dst-kit";

vi.mock("node:timers/promises", async importOriginal => {
  const timers = await importOriginal<typeof import("node:timers/promises")>();
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) };
});

const thread = { backend: "codex", threadId: "t" } as const;
type Graph = Awaited<ReturnType<typeof network>>;

function emit(owner: Graph["owner"], method: string, params: object) {
  const event = { backend: thread.backend, notification: { method, params: { threadId: thread.threadId, ...params } } } as AgentEvent;
  for (const listener of owner.listeners) void listener(event);
}

function row(id: string, running = false): AppServerThreadEntry {
  return { type: "message", role: "user", text: id, id, turn: { id, status: running ? "in_progress" : "completed" } };
}

function reader(graph: Graph, client: DesktopNativeClient) {
  return new DesktopRemoteBackend(() => client, () => [], new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: client.peer, sendEnvelope: graph.legacy,
  }));
}

async function holdPage(graph: Graph, limit?: number, before?: string) {
  const client = graph.viewer.engine.client("owner")!;
  const received = Promise.withResolvers<void>();
  const delivery = Promise.withResolvers<void>();
  const send = client.history.read.bind(client.history);
  const limits: (number | undefined)[] = [];
  client.history.read = async (...args) => {
    limits.push(args[0].limit);
    const reply = await send(...args);
    received.resolve();
    await delivery.promise;
    return reply;
  };
  const late = reader(graph, client).readThread({ ...thread, limit, before });
  await received.promise;
  return { late, deliver: delivery.resolve, limits };
}

// A reply already through the transport can still be waiting on decoding,
// media or the viewer transform when a recovery read finishes.
it.each(["resume", "replacement", "route", "overlap"])("never resurrects a rewound turn after %s", async kind => {
  const graph = await network(kind === "route");
  const { viewer, owner } = graph;
  owner.entries.splice(0, owner.entries.length, row("first"), row("active", true));
  const { late, deliver } = await holdPage(graph, 4);
  owner.entries.pop();
  Object.assign(owner.desktop.registry, { getActiveTurnForThread: () => undefined });
  emit(owner, "thread/rewound", {});
  if (kind === "resume") viewer.engine.retireReads("owner");
  if (kind === "replacement") {
    graph.first.disconnect();
    await graph.reconnect();
  }
  if (kind === "route") {
    viewer.routes.delete("owner");
    viewer.engine.refreshNative();
    viewer.routes.set("owner", "gateway");
    viewer.engine.refreshNative();
  }
  const recovered = await graph.openBackend().readThread({ ...thread, limit: kind === "overlap" ? 3 : 4 });
  expect(recovered.replay.entries.map(entry => entry.id)).toEqual(["first"]);
  deliver();
  const installed = await late.then(r => r.replay.entries.map(entry => entry.id), error => {
    if (error.code !== E.ERR_CURSOR_EXPIRED && error.code !== E.ERR_PEER_DISCONNECTED) throw error;
    return recovered.replay.entries.map(entry => entry.id);
  });
  expect(installed).toEqual(["first"]);
});

const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV0AAAAASUVORK5CYII=";

it("bounds owner work by the running turn across fresh backends", async () => {
  let bytes = 0;
  const graph = await network(false, false, undefined, (receiver, _, frame) => {
    if (receiver === "viewer" && frame.lane === 2 && frame.frameType === 2) bytes += frame.payload.byteLength;
  });
  const { owner, methods } = graph;
  const clock = createSimulatedClock(Date.now());
  const baseline = owner.listeners.size;
  let reads = 0;
  let rows = 0;
  const capacity = 4;
  const entries: AppServerThreadEntry[] = [];
  const provider = vi.spyOn(owner.desktop.registry, "readThread").mockImplementation(async ({ before, limit }) => {
    const end = before ? Number(before) : entries.length;
    const start = Math.max(0, end - Math.min(capacity, limit ?? capacity));
    reads++;
    rows += end - start;
    return { ...thread, fetchedAt: clock.now(), replay: {
      entries: entries.slice(start, end), messages: [],
      pagination: { supportsPagination: true, hasPreviousPage: start > 0, previousCursor: start ? String(start) : undefined },
    } };
  });
  try {
    const read = async () => {
      const result = await graph.openBackend().readThread({ ...thread, limit: entries.length });
      expect(result.replay.entries.map(entry => entry.id)).toEqual(entries.map(entry => entry.id));
      expect(result.replay.entries.at(-1)).toEqual(entries.at(-1));
      expect(result.replay.entries[0]).toMatchObject({ parts: [{ url: png }] });
    };
    const cost = () => {
      const result = {
        reads, rows, bytes, snapshots: methods.filter(m => m === "thread.history").length,
        media: methods.filter(m => m === "resource.prepare").length,
        listeners: getEventListeners(graph.viewer.engine.client("owner")!.sessionSignal!, "abort").length,
      };
      methods.length = reads = rows = bytes = 0;
      return result;
    };
    const settled = 16;
    const updates = 4;
    for (let i = 0; i < settled; i++) entries.push(row("prior-" + i));
    Object.assign(entries[0]!, { parts: [{ type: "image", url: png }] });
    const progress = (step: number): AppServerThreadEntry => ({
      id: "cmd", type: "activity", summary: "step " + step, details: [], turn: { id: "active", status: "in_progress" },
    });
    entries.push(progress(0));
    cost();
    await read();
    const cold = cost();
    resetPwf3Telemetry();
    for (let i = 1; i <= updates; i++) {
      clock.advance(800);
      entries[settled] = progress(i);
      emit(owner, "item/completed", { turnId: "active", item: { type: "commandExecution", id: "cmd" } });
      await read();
    }
    const warm = cost();
    // The settled prefix contains messages and media. Only a tool changes,
    // so replaying even one message body on refresh violates the cut.
    const work = snapshotPwf3Telemetry().history;
    expect(work["viewer.warm"]).toBe(updates);
    expect(work["head.textBytes"] ?? 0).toBe(0);
    expect(work["head.entryBytes"]).toBeGreaterThan(0);
    expect(work["gap.pages"] ?? 0).toBe(0);
    graph.first.disconnect();
    await graph.reconnect();
    await read();
    const reconnect = cost();
    expect(owner.listeners.size).toBe(baseline);
    for (const load of [cold, reconnect]) {
      expect(load).toMatchObject({ reads: 5, rows: 17, snapshots: 1, media: 1, listeners: cold.listeners });
    }
    expect(warm).toMatchObject({ reads: updates, rows: 2 * updates, snapshots: updates, media: 0, listeners: cold.listeners });
    expect(warm.bytes).toBeGreaterThan(0);
    expect(warm.bytes).toBeLessThan(cold.bytes);
  } finally {
    provider.mockRestore();
    clock.restore();
  }
});

function approval(decision: "approved" | "denied"): AppServerThreadEntry {
  return {
    type: "activity", turn: { id: "prior", status: "completed" }, id: "review", summary: "permission",
    status: "completed", details: [{ id: "check", kind: "command", label: "read", guardianReview: {
      reviewId: "check", threadId: "t", turnId: "prior", actionSummary: "read", status: decision,
    } }],
  };
}

const operations = ["delta", "terminal", "start", "edit", "rewind", "resume", "duplicate"] as const;
const operation = fc.constantFrom(...operations);
type Operation = typeof operations[number];

async function replay(graph: Graph, scheduler: fc.Scheduler, operations: Operation[], run: number) {
  const { owner, viewer } = graph;
  const clock = createSimulatedClock(Date.now());
  const monotonic = vi.spyOn(performance, "now").mockImplementation(clock.monotonic);
  const stream = ownerCapabilities(owner.desktop.registry).transcripts.stream;
  let active: string | undefined;
  Object.assign(owner.desktop.registry, { getActiveTurnForThread: () => active && { turnId: active } });
  const leaf = (label: string) => scheduler.schedule(Promise.resolve(), label);
  const provider = vi.spyOn(owner.desktop.registry, "readThread").mockImplementation(async () => {
    await leaf("provider captures");
    const entries = structuredClone(owner.entries) as AppServerThreadEntry[];
    await leaf("provider completes");
    return { ...thread, fetchedAt: clock.now(), replay: {
      entries, messages: [], pagination: { supportsPagination: true, hasPreviousPage: false },
    } };
  });
  const writes: AppServerThreadEntry[][] = [];
  let installed = 0;
  const turns = ["first", "prior"];
  const rows: AppServerThreadEntry[] = [row("first"), approval("denied")];
  let sequence = 0;
  let approved = false;
  function write(method: string, params: object) {
    writes.push(structuredClone(rows));
    owner.entries.splice(0, owner.entries.length, ...structuredClone(rows));
    emit(owner, method, params);
    stream.flush();
  }
  function change(op: Operation) {
    clock.advance(800);
    if (op === "resume") {
      clock.jump(-100);
      viewer.engine.retireReads("owner");
    } else if (op === "start" && !active) {
      active = "turn-" + run + "-" + ++sequence;
      turns.push(active);
      rows.push(row(active, true));
      write("turn/started", { turn: { id: active } });
    } else if (op === "duplicate" && active) {
      write("turn/started", { turn: { id: active } });
    } else if (op === "delta" && active) {
      const itemId = "answer-" + active;
      const message = rows.at(-1)!;
      if (message.type === "message" && message.id === itemId) message.text += "λ";
      else rows.push({ type: "message", role: "assistant", id: itemId, turn: { id: active }, text: "λ" });
      write("item/agentMessage/delta", { turnId: active, itemId, delta: "λ" });
    } else if (op === "terminal" && active) {
      const turnId = active;
      for (const entry of rows) if (entry.turn?.id === active) entry.turn.status = "completed";
      active = undefined;
      write("turn/completed", { turnId, turn: { id: turnId, status: "completed" } });
    } else if (op === "rewind" && turns.length > 2) {
      const removed = turns.pop();
      active = undefined;
      while (rows.at(-1)?.turn?.id === removed) rows.pop();
      write("thread/rewound", {});
    } else if (op === "edit") {
      approved = !approved;
      rows[1] = approval(approved ? "approved" : "denied");
      write("item/completed", { turnId: "prior", item: { type: "commandExecution", id: "check" } });
    }
  }
  const replies = new SimulatedEnvelopeQueue<() => void>();
  async function read(limit: number) {
    const client = viewer.engine.client("owner")!;
    const send = client.history.read.bind(client.history);
    client.history.read = async (...args) => {
      await leaf("request");
      const reply = await send(...args);
      const delivery = Promise.withResolvers<void>();
      replies.enqueue(delivery.resolve);
      await leaf("reply");
      replies.take(limit % 3)!();
      await delivery.promise;
      return reply;
    };
    return (await reader(graph, client).readThread({ ...thread, limit })).replay.entries;
  }
  async function drain<T>(work: Promise<T>) {
    let done = false;
    void work.then(() => { done = true; }, () => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    return work;
  }
  try {
    viewer.engine.retireReads("owner");
    write("thread/rewound", {});
    change("start");
    expect(await drain(read(20))).toEqual(rows);
    installed = writes.length - 1;
    const update = async () => {
      for (const op of operations) {
        await leaf("owner write");
        change(op);
      }
    };
    const requests = [read(20), read(12), read(12)].map(async promise => {
      try {
        const answer = await promise;
        // A read can linearize anywhere in its lifetime, never before a
        // snapshot the viewer has already installed.
        const index = writes.findIndex((state, i) => i >= installed && isDeepStrictEqual(state, answer));
        expect(index, "viewer installed a page older than its last accepted owner write").toBeGreaterThanOrEqual(installed);
        installed = index;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && (error.code === E.ERR_CURSOR_EXPIRED
          || error.code === E.ERR_CONFLICT || error.code === E.ERR_PEER_DISCONNECTED))) throw error;
      }
    });
    await drain(Promise.all([...requests, update()]));
    expect(await drain(read(20))).toEqual(rows);
    viewer.engine.retireReads("owner");
    expect(await drain(read(20))).toEqual(rows);
  } finally {
    provider.mockRestore();
    monotonic.mockRestore();
    clock.restore();
  }
}

// Shrunk stale completions. Two differently sized reads straddle the
// first delta, then the reply without it arrives last.
it.each([
  { version: undefined, deltas: 4, order: [1, 2, 3, 4, 6, 8, 9, 7, 5, 12, 11, 13, 14, 16, 15, 10] },
  { version: 15, deltas: 3, order: [1, 2, 3, 4, 6, 8, 5, 9, 7, 10, 13, 12, 14, 11, 15] },
])("keeps the newer of two overlapping reads across $deltas deltas", async ({ version, deltas, order }) => {
  const graph = await network(false, false, undefined, undefined, version);
  await replay(graph, fc.schedulerFor([...order, ...Array.from({ length: 64 }, (_, i) => order.length + i + 1)]), Array<Operation>(deltas).fill("delta"), 1);
});

// The first capture joins an already running turn. A duplicate start between
// two deltas must not restart the item at byte zero.
it.each([undefined, 15])("keeps the captured turn's prefix through a late start (version %s)", async version => {
  const graph = await network(false, false, undefined, undefined, version);
  await replay(graph, fc.schedulerFor(Array.from({ length: 40 }, (_, i) => i + 1)), ["delta", "duplicate", "delta"], 1);
});

it.each([undefined, 15])("converges across scheduled owner writes and late history replies (version %s)", async version => {
  const graph = await network(false, false, undefined, undefined, version);
  let run = 0;
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(operation, { minLength: 2, maxLength: 10, size: "max" }),
    (scheduler, operations) => replay(graph, scheduler, operations, ++run)), { numRuns: dstRunCount(3) });
});

it.each(["rewind", "delta"])("fences the full page when resume replays a %s", async kind => {
  const graph = await network(false);
  const { client, owner } = graph;
  owner.entries.splice(0, owner.entries.length, row("first"), row("prior"), row("active", true));
  const installs: string[][] = [];
  const text: string[] = [];
  const errors: unknown[] = [];
  const sub = client.subscribeThread(thread, change => {
    for (const item of change.items) if (typeof item.content === "string") text.push(item.content);
  }, error => errors.push(error), page => installs.push(page.turns.map(turn => turn.turnId)));
  try {
    await sub.resume();
    await setImmediate();
    sub.suspend();
    const { late, deliver } = await holdPage(graph);
    if (kind === "rewind") {
      owner.entries.pop();
      Object.assign(owner.desktop.registry, { getActiveTurnForThread: () => undefined });
      emit(owner, "thread/rewound", {});
    } else {
      owner.entries.push({ type: "message", role: "assistant", id: "answer", turn: { id: "active" }, text: "λ" });
      emit(owner, "item/agentMessage/delta", { turnId: "active", itemId: "answer", delta: "λ" });
      ownerCapabilities(owner.desktop.registry).transcripts.stream.flush();
    }
    await sub.resume();
    await setImmediate();
    expect(errors).toEqual([]);
    expect(installs).toEqual(kind === "rewind" ? [["active"], ["prior"]] : [["active"]]);
    expect(text).toEqual(kind === "rewind" ? [] : ["λ"]);
    // The one-turn snapshot is an invalidation. Request the full range
    // while the obsolete page is still in flight.
    const fresh = graph.openBackend().readThread(thread);
    deliver();
    expect((await late).replay.entries).toEqual(owner.entries);
    expect((await fresh).replay.entries).toEqual(owner.entries);
  } finally {
    sub.suspend();
  }
});

async function decisions(version?: number, older = false) {
  const graph = await network(false, false, undefined, undefined, version);
  const { owner } = graph;
  owner.entries.splice(0, owner.entries.length, ...(older ? [row("first")] : []), approval("denied"), row("active", true));
  const read = (limit: number, before?: string) => graph.openBackend().readThread({ ...thread, limit, before });
  await read(2);
  const decide = (decision: "approved" | "denied") => {
    owner.entries[older ? 1 : 0] = approval(decision);
    emit(owner, "item/completed", { turnId: "prior", item: { type: "commandExecution", id: "check" } });
  };
  decide("approved");
  graph.viewer.engine.retireReads("owner");
  const cursor = (await read(1)).replay.pagination.previousCursor;
  expect(cursor).toBeDefined();
  return { graph, decide, read, cursor };
}

// Both replies can have the same feed cursor. Only a latest-page read
// from a current peer carries the separate revision for earlier rows.
it.each([undefined, 15].flatMap(version => [
  { version, from: "before", to: "latest" },
  { version, from: "latest", to: "before" },
  { version, from: "before", to: "before" },
  { version, from: "latest", to: "latest" },
]))("rereads a late $from page after a $to page shows the new approval (version $version)", async ({ version, from, to }) => {
  const clock = createSimulatedClock(Date.now());
  try {
    const { graph, decide, read, cursor } = await decisions(version);
    const { late, deliver } = from === "before" ? await holdPage(graph, 1, cursor) : await holdPage(graph, 3);
    decide("denied");
    const fresh = await read(2, to === "before" ? cursor : undefined);
    expect(fresh.replay.entries).toEqual(to === "before" ? [approval("denied")] : [approval("denied"), row("active", true)]);
    expect((await read(1)).replay.entries).toEqual([row("active", true)]);
    deliver();
    // The held page still says "approved".
    expect((await late).replay.entries).toEqual(from === "before" ? [approval("denied")] : [approval("denied"), row("active", true)]);
  } finally {
    clock.restore();
  }
});

// Replies arrive newest, oldest, middle. The first and last owner
// decisions match, so accepting the oldest page is safe only if it
// cannot lower the revision used to judge the middle one.
it.each([undefined, 15])("does not roll back an approval after an identical older page lands (version %s)", async version => {
  const clock = createSimulatedClock(Date.now());
  try {
    const { graph, decide, read, cursor } = await decisions(version);
    const advance = (delta: string) => {
      emit(graph.owner, "item/agentMessage/delta", { turnId: "active", itemId: "m", delta });
      ownerCapabilities(graph.owner.desktop.registry).transcripts.stream.flush();
    };
    const first = await holdPage(graph, 1, cursor);
    decide("denied");
    advance("a");
    const middle = await holdPage(graph, 2, cursor);
    decide("approved");
    advance("b");
    expect((await read(3, cursor)).replay.entries).toEqual([approval("approved")]);
    first.deliver();
    expect((await first.late).replay.entries).toEqual([approval("approved")]);
    middle.deliver();
    // The stale denial must trigger the viewer's bounded reread.
    expect((await middle.late).replay.entries).toEqual([approval("approved")]);
  } finally {
    clock.restore();
  }
});

it("retains an updated shared suffix when a shorter latest page arrives on v15", async () => {
  const clock = createSimulatedClock(Date.now());
  try {
    const { graph, read, decide } = await decisions(15, true);
    const { late, deliver } = await holdPage(graph, 4);
    expect((await read(3)).replay.entries).toEqual([row("first"), approval("approved"), row("active", true)]);
    decide("denied");
    expect((await read(2)).replay.entries).toEqual([approval("denied"), row("active", true)]);
    deliver();
    expect((await late).replay.entries).toEqual([row("first"), approval("denied"), row("active", true)]);
  } finally {
    clock.restore();
  }
});

it.each([undefined, 15])("keeps a disjoint older page while the active answer streams (version %s)", async version => {
  const { graph, cursor, read } = await decisions(version);
  const { late, deliver } = await holdPage(graph, 1, cursor);
  for (const delta of ["a", "b"]) {
    emit(graph.owner, "item/agentMessage/delta", { turnId: "active", itemId: "m", delta });
    ownerCapabilities(graph.owner.desktop.registry).transcripts.stream.flush();
    expect((await read(1)).replay.lastAssistantMessage).toBe(delta === "a" ? "a" : "ab");
  }
  deliver();
  expect((await late).replay.entries).toEqual([approval("approved")]);
});

it("does not join a pre-edit read after a subscription installs the same cursor", async () => {
  const clock = createSimulatedClock(Date.now());
  try {
    const { graph, read, decide } = await decisions(15);
    const slow = await holdPage(graph, 4);
    await read(3);
    const held = await holdPage(graph, 2);
    decide("denied");
    const installed = vi.fn();
    const sub = graph.client.subscribeThread(thread, vi.fn(), vi.fn(), installed);
    try {
      await sub.resume();
      expect(installed).toHaveBeenCalledOnce();
      const fresh = read(2);
      held.deliver();
      slow.deliver();
      const results = await Promise.allSettled([fresh, held.late, slow.late]);
      expect(results[0]).toMatchObject({ status: "fulfilled", value: { replay: { entries: [approval("denied"), row("active", true)] } } });
      for (const result of results.slice(1)) {
        expect(result).toMatchObject({ status: "fulfilled", value: { replay: { entries: [approval("denied"), row("active", true)] } } });
      }
    } finally {
      sub.suspend();
    }
  } finally {
    clock.restore();
  }
});

it("bounds route lookups while retired history replies are still in flight", async () => {
  const graph = await network(true);
  const route = vi.spyOn(graph.viewer.routes, "get");
  const pending = [];
  let lookups = 0;
  for (let epoch = 0; epoch < 4; epoch++) {
    pending.push(await holdPage(graph, 1));
    const before = route.mock.calls.length;
    graph.viewer.engine.retireReads("owner");
    lookups += route.mock.calls.length - before;
  }
  const fresh = await graph.openBackend().readThread(thread);
  for (const { late, deliver } of pending.reverse()) {
    deliver();
    await expect(late).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  }
  expect(fresh.replay.entries).toEqual(graph.owner.entries);
  // One active group and one cache lookup per epoch. Older readers
  // already lost the right to retry, even if their replies haven't drained.
  expect(lookups).toBeLessThanOrEqual(2 * pending.length);
});

it("does not restart a retired warm probe after an earlier approval changes", async () => {
  const { graph, read, decide } = await decisions();
  await read(4);
  decide("denied");
  const { late, deliver, limits } = await holdPage(graph, 4);
  expect(limits).toEqual([1]);
  graph.viewer.engine.retireReads("owner");
  deliver();
  await expect(late).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  expect(limits).toEqual([1]);
  expect((await read(4)).replay.entries).toEqual([approval("denied"), row("active", true)]);
});

it.each([E.ERR_CONFLICT, E.ERR_CURSOR_EXPIRED])("does not retry a retired history read after owner error %i", async code => {
  const graph = await network(false);
  const release = Promise.withResolvers<void>();
  const send = vi.spyOn(graph.client.history, "read").mockImplementationOnce(async () => {
    await release.promise;
    return { ok: false, error: { code, retryable: true } };
  });
  resetPwf3Telemetry();
  const pending = reader(graph, graph.client).readThread(thread);
  expect(send).toHaveBeenCalledOnce();
  graph.viewer.engine.retireReads("owner");
  release.resolve();
  await expect(pending).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  expect(send).toHaveBeenCalledOnce();
  expect(snapshotPwf3Telemetry().history["viewer.retry"] ?? 0).toBe(0);
});

it("stops filling a split turn when retired during a nonfinal gap read", async () => {
  const graph = await network(false);
  const entries = Array.from({ length: 40 }, (_, i) => ({
    ...row("split"), id: String(i), text: String(i).padEnd(16384, "x"),
  }));
  graph.owner.entries.splice(0, graph.owner.entries.length, ...entries);
  const history = graph.client.history;
  const read = history.read.bind(history);
  let retired = false;
  const send = vi.spyOn(history, "read").mockImplementation(async (...args) => {
    const page = await read(...args);
    if (args[0].gapCursor && !retired) {
      expect(page).toMatchObject({ ok: true, value: { gapCursor: expect.any(Uint8Array) } });
      graph.viewer.engine.retireReads("owner");
      retired = true;
    }
    return page;
  });
  await expect(reader(graph, graph.client).readThread(thread)).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  expect(send.mock.calls.map(([request]) => !!request.gapCursor)).toEqual([false, true]);
});

it.each([false, true])("counts only dispatched history retries after busy backoff (retired %s)", async retired => {
  const graph = await network(false);
  const clock = createSimulatedClock(Date.now());
  const monotonic = vi.spyOn(performance, "now").mockImplementation(clock.monotonic);
  try {
    const send = vi.spyOn(graph.client.history, "read").mockResolvedValueOnce({
      ok: false, error: { code: E.ERR_OVERLOADED_BUSY, retryable: true },
    });
    vi.mocked(delay).mockImplementationOnce(async ms => {
      if (retired) graph.viewer.engine.retireReads("owner");
      clock.advance(ms ?? 0);
    });
    resetPwf3Telemetry();
    const pending = reader(graph, graph.client).readThread(thread);
    if (retired) await expect(pending).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
    else await expect(pending).resolves.toHaveProperty("replay");
    expect(clock.monotonic()).toBeGreaterThanOrEqual(250);
    expect(send).toHaveBeenCalledTimes(retired ? 1 : 2);
    expect(snapshotPwf3Telemetry().history["viewer.retry"] ?? 0).toBe(send.mock.calls.length - 1);
  } finally {
    monotonic.mockRestore();
    clock.restore();
  }
});

it("does not repopulate the active page cache from a retired read", async () => {
  const graph = await network(false);
  graph.owner.entries.splice(0, graph.owner.entries.length, row("first"), row("active", true));
  const { late, deliver } = await holdPage(graph, 4);
  graph.viewer.engine.retireReads("owner");
  deliver();
  await expect(late).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  const send = vi.spyOn(graph.client.history, "read");
  await reader(graph, graph.client).readThread({ ...thread, limit: 4 });
  expect(send.mock.calls.map(([request]) => request.limit)).toEqual([4]);
});

// The owner capture is still pending when the viewer changes gateways.
// Only an explicit stream retirement cancels recovery on the new route.
it.each(["none", "before", "after"].flatMap(retire =>
  [false, true].flatMap(disconnect => [false, true].map(edit => ({ retire, disconnect, edit }))),
))("handles route refresh with retirement $retire (disconnect $disconnect, edit $edit)", async ({ retire, disconnect, edit }) => {
  const graph = await network(true);
  const replacement = await graph.alternate("other");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const capture = vi.fn(() => {
    started.resolve();
    return release.promise;
  });
  Object.assign(graph.owner.reads, { has: () => true, get: capture });
  resetPwf3Telemetry();
  const readers = Promise.allSettled([graph.backend.readThread(thread), graph.openBackend().readThread(thread)]);
  await started.promise;
  expect(snapshotPwf3Telemetry().history).toMatchObject({ "viewer.latest": 2, "viewer.joined": 1 });
  if (retire === "before") graph.viewer.engine.retireReads("owner");
  replacement.select();
  graph.viewer.engine.refreshNative();
  if (retire === "after") graph.viewer.engine.retireReads("owner");
  if (disconnect) graph.first.disconnect();
  if (edit) graph.owner.entries.splice(0, graph.owner.entries.length, row("fresh"));
  release.resolve();
  for (const result of await readers) {
    if (retire === "none") {
      if (result.status === "rejected") throw result.reason;
      expect(result.value.replay.entries).toEqual(graph.owner.entries);
    } else {
      expect(result).toMatchObject({ status: "rejected", reason: { code: E.ERR_CURSOR_EXPIRED } });
    }
  }
  const expected = retire === "none" ? 2 : 1;
  expect(capture).toHaveBeenCalledTimes(expected);
  // A later call must still get one independent read on the live route.
  expect((await graph.openBackend().readThread(thread)).replay.entries).toEqual(graph.owner.entries);
  expect(capture).toHaveBeenCalledTimes(expected + 1);
  expect(graph.legacy).not.toHaveBeenCalled();
  // Only the current page cache needs a route lookup after drain. A
  // retained read group would also be visited on every later retirement.
  const lookup = vi.spyOn(graph.viewer.routes, "get");
  graph.viewer.engine.retireReads("owner");
  expect(lookup.mock.calls).toEqual([["owner"]]);
});

it("bounds repeated downstream disconnects by the original read budget", async () => {
  const graph = await network(true);
  const clock = createSimulatedClock(Date.now());
  const monotonic = vi.spyOn(performance, "now").mockImplementation(clock.monotonic);
  try {
    const read = vi.spyOn(graph.client.history, "read").mockImplementation(async () => {
      clock.advance(8000);
      throw Object.assign(new Error("disconnected"), { code: E.ERR_PEER_DISCONNECTED });
    });
    resetPwf3Telemetry();
    await expect(reader(graph, graph.client).readThread(thread)).rejects.toMatchObject({ code: E.ERR_PEER_DISCONNECTED });
    expect(read.mock.calls.map(([, budget]) => budget)).toEqual([30000, 22000, 14000]);
    expect(snapshotPwf3Telemetry().history).toMatchObject({
      "viewer.latest": 1, "viewer.disconnect": 3, "viewer.reconnect": 2,
    });
  } finally {
    monotonic.mockRestore();
    clock.restore();
  }
});

it.each(["owner", "viewer"])("does not restart retired readers when the %s link disconnects", async link => {
  const graph = await network(true);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const capture = vi.fn(() => {
    started.resolve();
    return release.promise;
  });
  Object.assign(graph.owner.reads, { has: () => true, get: capture });
  const readers = Promise.allSettled([graph.backend.readThread(thread), graph.openBackend().readThread(thread)]);
  await started.promise;
  graph.viewer.engine.retireReads("owner");
  if (link === "owner") await graph.relinkOwner();
  else await graph.reconnect();
  release.resolve();
  for (const result of await readers) {
    expect(result).toMatchObject({ status: "rejected", reason: { code: E.ERR_CURSOR_EXPIRED } });
  }
  expect(capture).toHaveBeenCalledOnce();
  expect(graph.legacy).not.toHaveBeenCalled();
});

it("keeps identical thread and turn IDs separate across two owners on a gateway session", async () => {
  const graph = await network(true);
  const { owner, gateway, viewer } = graph;
  const read = (id: string) => reader(graph, viewer.engine.client(id)!).readThread(thread);
  for (const node of [owner, gateway!]) {
    node.entries.splice(0, node.entries.length, { ...row("first"), text: node.identity.id }, row("active", true));
  }
  const { late, deliver } = await holdPage(graph);
  expect((await read("gateway")).replay.lastUserMessage).toBe("active");
  viewer.engine.retireReads("gateway");
  deliver();
  expect((await late).replay.entries).toEqual(owner.entries);
  for (const node of [gateway!, owner]) expect((await read(node.identity.id)).replay.entries).toEqual(node.entries);
});

it("fills a split running turn while keeping the preceding page reachable", async () => {
  const graph = await network(false);
  const { owner, methods, openBackend } = graph;
  const answer = { ...row("active", true), role: "assistant", text: "λ".repeat(135_000) };
  owner.entries.splice(0, owner.entries.length, row("oldest"), approval("denied"), answer);
  for (const decision of ["denied", "approved"] as const) {
    if (decision === "approved") {
      owner.entries[1] = approval(decision);
      emit(owner, "item/completed", { turnId: "prior", item: { type: "commandExecution", id: "check" } });
    }
    methods.length = 0;
    const latest = await openBackend().readThread({ ...thread, limit: 2 });
    expect(methods.filter(m => m === "thread.history").length).toBeGreaterThan(2);
    expect(latest.replay.entries).toEqual([approval(decision), answer]);
    const before = latest.replay.pagination.previousCursor;
    expect(before).toBeDefined();
    expect((await openBackend().readThread({ ...thread, before, limit: 1 })).replay.entries).toEqual([row("oldest")]);
  }
});
