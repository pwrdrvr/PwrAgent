import { getEventListeners } from "node:events";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import fc from "fast-check";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { expect, it, vi } from "vitest";
import { DesktopRemoteBackend, type DesktopNativeClient } from "../federation/pwf3-desktop-engine";
import { network } from "./helpers/pwf3-desktop-network";
import { ownerCapabilities } from "../app-server/owner-capabilities";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount, SimulatedEnvelopeQueue } from "./helpers/dst-kit";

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

async function holdPage(graph: Graph, limit?: number) {
  const client = graph.viewer.engine.client("owner")!;
  const received = Promise.withResolvers<void>();
  const delivery = Promise.withResolvers<void>();
  const send = client.history.read.bind(client.history);
  client.history.read = async (...args) => {
    const reply = await send(...args);
    received.resolve();
    await delivery.promise;
    return reply;
  };
  const late = reader(graph, client).readThread({ ...thread, limit });
  await received.promise;
  return { late, deliver: delivery.resolve };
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
    for (let i = 1; i <= updates; i++) {
      clock.advance(800);
      entries[settled] = progress(i);
      emit(owner, "item/completed", { turnId: "active", item: { type: "commandExecution", id: "cmd" } });
      await read();
    }
    const warm = cost();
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
  await replay(graph, fc.schedulerFor([...order, ...Array.from({ length: 8 }, (_, i) => order.length + i + 1)]), Array<Operation>(deltas).fill("delta"), 1);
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
    await expect(late).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
    expect((await fresh).replay.entries).toEqual(owner.entries);
  } finally {
    sub.suspend();
  }
});

it.each([undefined, 15])("preserves a second approval decision inside a coalesced reset (version %s)", async version => {
  const graph = await network(false, false, undefined, undefined, version);
  const { owner } = graph;
  const clock = createSimulatedClock(Date.now());
  try {
    owner.entries.splice(0, owner.entries.length, approval("denied"), row("active", true));
    await graph.openBackend().readThread(thread);
    const decide = (decision: "approved" | "denied") => {
      owner.entries[0] = approval(decision);
      emit(owner, "item/completed", { turnId: "prior", item: { type: "commandExecution", id: "check" } });
    };
    decide("approved");
    graph.viewer.engine.retireReads("owner");
    const { late, deliver } = await holdPage(graph, 3);
    decide("denied");
    const fresh = await graph.openBackend().readThread({ ...thread, limit: 2 });
    expect(fresh.replay.entries).toEqual([approval("denied"), row("active", true)]);
    // A status-only read cannot erase evidence about the prefix.
    expect((await graph.openBackend().readThread({ ...thread, limit: 1 })).replay.entries).toEqual([row("active", true)]);
    deliver();
    await expect(late).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  } finally {
    clock.restore();
  }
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
