import { expect, it, vi } from "vitest";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import { DesktopRemoteBackend } from "../federation/pwf3-desktop-engine";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import {
  historyWindowOriginBudget,
  validWindowReply,
  type WindowReply,
  type WindowRequest,
} from "@pwragent/shared/contracts/pwf3-history-window";
import type { AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { network } from "./helpers/pwf3-desktop-network";
import { NativeEventSubscriptionManager } from "../federation/pwf3-desktop-remote-services";
import { ownerCapabilities } from "../app-server/owner-capabilities";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { setImmediate } from "node:timers/promises";
import { resetPwf3Telemetry, snapshotPwf3Telemetry } from "../federation/pwf3-telemetry";

const view = { threadId: "t", backend: "codex", readReason: "thread-view", display: {
  resource: "transcript", deferActivityDetails: true, deferReasoningBodies: true,
} } as const;
const size = 16384;
const message = (id: number, text = String(id).padStart(size, "x")) => ({
  type: "message" as const, role: "assistant" as const, id: String(id), text,
  turn: { id: "active", rootTurnId: "root", status: "in_progress" as const },
});

it.each([false, true])("bounds real encrypted refreshes, reopens and user-driven holes (relay=%s)", async routed => {
  const calls: unknown[] = [];
  const graph = await network(routed, false, undefined, (receiver, _, frame) => {
    if (receiver === "owner" && frame.lane === 2 && frame.frameType === 1) calls.push(body(frame.payload).get(1));
  });
  const { owner, openBackend, legacy } = graph;
  const full = vi.spyOn(owner.desktop.registry, "readThread");
  const source = Array.from({ length: 12 }, (_, i) => message(i));
  owner.entries.splice(0, owner.entries.length);
  for (const [i, item] of source.entries()) {
    owner.entries.push(item);
    const { replay } = await openBackend().readThread(view);
    expect(replay.entries.map(e => e.id)).toEqual(source.slice(Math.max(0, i - 5), i + 1).map(e => e.id));
    expect(replay.pagination.hasPreviousPage).toBe(i >= 6);
  }
  expect(snapshotPwf3Telemetry().history["head.textBytes"]).toBe(source.length * size);
  expect(calls).toEqual(source.map(() => "thread.window"));
  resetPwf3Telemetry();
  const latest = await openBackend().readThread(view);
  expect(latest.replay.entries).toEqual(source.slice(-6));
  expect(snapshotPwf3Telemetry().history["head.textBytes"] ?? 0).toBe(0);
  expect(snapshotPwf3Telemetry().history["window.unchanged"]).toBe(1);
  const older = await openBackend().readThread({ ...view, before: latest.replay.pagination.previousCursor });
  expect(older.replay.entries).toEqual(source.slice(0, 6));
  expect(older.replay.pagination.hasPreviousPage).toBe(false);
  expect(snapshotPwf3Telemetry().history["earlier.textBytes"] ?? 0).toBe(0);
  expect(full).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("chooses full history before dispatch on an older owner leg (relay=%s)", async routed => {
  const calls: unknown[] = [];
  const graph = await network(routed, false, undefined, (receiver, _, frame) => {
    if (receiver === "owner" && frame.lane === 2 && frame.frameType === 1) calls.push(body(frame.payload).get(1));
  }, undefined, false, false, undefined, undefined, undefined, undefined, 0xfffn);
  expect((await graph.backend.readThread(view)).replay.entries.map(e => e.id)).toEqual(["msg"]);
  expect(calls).toEqual(["thread.history"]);
  expect(graph.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("survives a busy owner once per screen without changing operation (relay=%s)", async routed => {
  const graph = await network(routed);
  const tail = vi.mocked(graph.owner.desktop.registry.readHistoryTail);
  const source = Array.from({ length: 12 }, (_, i) => message(i));
  graph.owner.entries.splice(0, graph.owner.entries.length, ...source);
  const busy = { kind: "unavailable", reason: "busy" } as const;
  tail.mockResolvedValueOnce(busy);
  const [first, joined] = await Promise.all([graph.backend.readThread(view), graph.openBackend().readThread(view)]);
  expect(first.replay.entries).toEqual(source.slice(6));
  expect(joined.replay.entries).toEqual(first.replay.entries);
  expect(tail).toHaveBeenCalledTimes(2);
  const before = first.replay.pagination.previousCursor;
  expect(before).toBeTruthy();
  tail.mockResolvedValueOnce(busy);
  const older = await graph.backend.readThread({ ...view, before });
  expect(older.replay.entries).toEqual(source.slice(0, 6));
  expect(tail).toHaveBeenCalledTimes(4);
  // The fixture counts each received RPC, once on every traversed link.
  expect(graph.methods.filter(method => method === "thread.window")).toHaveLength(routed ? 8 : 4);
  expect(graph.methods).not.toContain("thread.history");
  expect(graph.legacy).not.toHaveBeenCalled();
});

it("does not reissue a busy viewport from a retired subscription on the same link", async () => {
  const graph = await network(true);
  const { client, viewer } = graph;
  const reader = new DesktopRemoteBackend(() => client, () => [], new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: client.peer, sendEnvelope: graph.legacy,
  }));
  const read = vi.spyOn(client.history, "window").mockImplementationOnce(async () => {
    viewer.engine.retireReads("owner");
    return { ok: false, error: { code: E.ERR_OVERLOADED_BUSY, retryable: true } };
  });
  await expect(reader.readThread(view)).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  expect(read).toHaveBeenCalledOnce();
  await expect(reader.readThread(view)).resolves.toHaveProperty("replay");
  expect(read).toHaveBeenCalledTimes(2);
  expect(graph.legacy).not.toHaveBeenCalled();
});

it("does not treat an invalid handle as permission to restart a read on another protocol", async () => {
  const graph = await network(true);
  await expect(graph.backend.readThread({ ...view, before: "pwf3:window:stale" })).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  expect(graph.legacy).not.toHaveBeenCalled();
});

type Graph = Awaited<ReturnType<typeof network>>;
function emit(graph: Graph, method: string, params: object) {
  const event = { backend: "codex", notification: { method, params: { threadId: "t", ...params } } } as AgentEvent;
  for (const listener of graph.owner.listeners) void listener(event);
  ownerCapabilities(graph.owner.desktop.registry).transcripts.stream.flush();
}

it.each([false, true])("installs a body-free cut, reconciles a late start and fills a spill (relay=%s)", async routed => {
  const graph = await network(routed);
  const { owner, client, backend } = graph;
  const rows = Array.from({ length: 6 }, (_, i) => message(i));
  owner.entries.splice(0, owner.entries.length, ...rows);
  const full = vi.spyOn(owner.desktop.registry, "readThread");
  const ready = Promise.withResolvers<void>();
  const events: AgentEvent[] = [];
  const watch = new NativeEventSubscriptionManager({
    onEvent: event => events.push(event), onStreamReady: () => ready.resolve(),
    onStreamCleared: () => ready.reject(new Error("unexpected reset")),
  });
  watch.sync("owner", client, { eventClasses: new Set(["transcript"]),
    threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "t" }] } });
  try {
    await ready.promise;
    expect(full).not.toHaveBeenCalled();
    expect(snapshotPwf3Telemetry().history["window.cut"]).toBe(1);
    expect(snapshotPwf3Telemetry().history["head.textBytes"]).toBeUndefined();
    expect((await backend.readThread(view)).replay.entries).toEqual(rows);
    const delta = (text: string) => emit(graph, "item/agentMessage/delta", { turnId: "active", itemId: "new", delta: text });
    delta("λ");
    emit(graph, "turn/started", { turn: { id: "active" } });
    delta("🪟");
    await setImmediate();
    const result = await backend.readThread(view);
    const last = result.replay.messages.at(-1);
    expect(last).toMatchObject({ id: "new", text: "λ🪟" });
    expect(events.filter(e => e.notification.method === "item/agentMessage/delta")).toHaveLength(2);
    expect(result.replay.entries.map(item => item.id)).toEqual(["1", "2", "3", "4", "5", "new"]);
    const earlier = await backend.readThread({ ...view, before: result.replay.pagination.previousCursor });
    expect(earlier.replay.entries).toEqual(rows.slice(0, 1));
    expect(earlier.threadStatus).toBeUndefined();
    expect(earlier.replay.pagination.previousCursor).toBeUndefined();
    delta("!");
    await setImmediate();
    expect((await backend.readThread(view)).replay.messages.at(-1)?.text).toBe("λ🪟!");
    expect(full).not.toHaveBeenCalled();
  } finally {
    watch.clearAll();
  }
});

it.each(["relink", "promotion", "refresh", "renew"])("fences a decrypted screen across %s and revalidates the next read", async kind => {
  const graph = await network(true);
  const { client, owner, viewer } = graph;
  const installed = await graph.backend.readThread(view);
  const pending = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const send = client.history.window.bind(client.history);
  const stale = message(2, "never authorized on the replacement route");
  owner.entries.push(stale);
  const delay = vi.spyOn(client.history, "window").mockImplementation(async (...args) => {
    const reply = await send(...args);
    pending.resolve();
    await resume.promise;
    return reply;
  });
  const reader = new DesktopRemoteBackend(() => client, () => [], new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: client.peer, sendEnvelope: graph.legacy,
  }));
  const late = reader.readThread(view);
  await pending.promise;
  owner.entries.pop();
  if (kind === "relink") {
    graph.last.disconnect();
    await graph.relinkOwner();
    expect(graph.first.client.signal.aborted).toBe(false);
  } else if (kind === "promotion") {
    const path = await graph.alternate("backup");
    path.select();
  } else if (kind === "refresh") {
    viewer.engine.retireReads("owner");
  } else {
    const index = viewer.caps.indexOf("thread_detail");
    expect(index).toBeGreaterThanOrEqual(0);
    viewer.caps.splice(index, 1);
    viewer.engine.refreshNative();
    viewer.caps.push("thread_detail");
    viewer.engine.refreshNative();
  }
  resume.resolve();
  await expect(late).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  expect(delay).toHaveBeenCalledTimes(1);
  resetPwf3Telemetry();
  const replacement = await graph.openBackend().readThread(view);
  expect(replacement.replay.entries).toEqual(installed.replay.entries);
  expect(snapshotPwf3Telemetry().history["head.textBytes"] ?? 0).toBe(kind === "renew"
    ? Buffer.byteLength(installed.replay.messages[0]!.text) : 0);
  expect(graph.legacy).not.toHaveBeenCalled();
});

it("delivers a long message through individually addressable pieces without losing the original ID", async () => {
  const graph = await network(true);
  const value = "💬".repeat(12000) + "tail";
  graph.owner.entries.splice(0, graph.owner.entries.length, message(33, value));
  const first = await graph.backend.readThread(view);
  // The tail alone is under one piece, so the first screen adds the piece
  // before it. Every piece of the message still names the provider item.
  const pieces = [...first.replay.entries];
  expect(pieces.length).toBe(2);
  expect(first.replay.pagination.window?.fragments.map(part => part.id)).toEqual(["33", "33"]);
  let cursor = first.replay.pagination.previousCursor;
  while (cursor) {
    const part = await graph.backend.readThread({ ...view, before: cursor });
    expect(part.replay.pagination.window?.fragments[0]).toMatchObject({ id: "33", turnId: "active" });
    pieces.unshift(...part.replay.entries);
    cursor = part.replay.pagination.previousCursor;
    expect(pieces.length).toBeLessThanOrEqual(4);
  }
  expect(pieces.at(-1)!.id).toBe("33");
  expect(new Set(pieces.map(x => x.id)).size).toBe(pieces.length);
  expect(pieces.map(x => x.type === "message" && x.text).join("")).toBe(value);
  expect(graph.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("paints a whole piece when the newest message ends one byte past a boundary (relay=%s)", async routed => {
  const calls: unknown[] = [];
  const graph = await network(routed, false, undefined, (receiver, _, frame) => {
    if (receiver === "owner" && frame.lane === 2 && frame.frameType === 1) calls.push(body(frame.payload).get(1));
  });
  const { owner, openBackend, legacy } = graph;
  const text = "a".repeat(size) + "Z";
  owner.entries.splice(0, owner.entries.length, message(1, "question"), message(2, text));
  const painted = async () => {
    resetPwf3Telemetry();
    const { replay } = await openBackend().readThread(view);
    const { history } = snapshotPwf3Telemetry();
    return { replay, sent: (history["head.textBytes"] ?? 0) + (history["earlier.textBytes"] ?? 0), history };
  };
  const cold = await painted();
  // The tail keeps the provider's item for live text. Nothing is left above.
  expect(cold.replay.messages.map(row => row.text.length)).toEqual([8, size, 1]);
  expect(cold.replay.messages.slice(1).map(row => row.text).join("")).toBe(text);
  expect(cold.replay.entries.map(row => row.id.replace(/^pwf3:piece:.*/, "piece"))).toEqual(["1", "piece", "2"]);
  expect(cold.replay.pagination.hasPreviousPage).toBe(false);
  expect(cold.sent).toBe(8 + size + 1);
  expect(cold.history).toMatchObject({ "viewer.latest": 1, "viewer.screen": 1, "window.latest": 1, "window.earlier": 1 });
  expect(calls).toEqual(["thread.window", "thread.window"]);
  const warm = await painted();
  expect(warm.replay.entries).toEqual(cold.replay.entries);
  expect(warm.sent).toBe(0);
  // One more byte extends the same tail. The piece before it is not resent.
  owner.entries[1] = message(2, text + "!");
  const grown = await painted();
  expect(grown.replay.messages.map(row => row.text.length)).toEqual([8, size, 2]);
  expect(grown.replay.entries.slice(0, 2)).toEqual(cold.replay.entries.slice(0, 2));
  expect(grown.sent).toBe(1);
  expect(legacy).not.toHaveBeenCalled();
});

it("rereads a first screen on the new link when the old one drops between its two requests", async () => {
  const graph = await network(false);
  const text = "a".repeat(size) + "Z";
  graph.owner.entries.splice(0, graph.owner.entries.length, message(2, text));
  const old = graph.client;
  const send = old.history.window.bind(old.history);
  let dropped = false;
  // The head arrives. The link drops before the piece above it is asked for.
  const sent = vi.spyOn(old.history, "window").mockImplementation(async (...args) => {
    if (sent.mock.calls.length === 2) {
      graph.first.disconnect();
      await graph.reconnect();
      dropped = true;
    }
    return send(...args);
  });
  const reader = new DesktopRemoteBackend(() => dropped ? graph.viewer.engine.client("owner") : old, () => [],
    new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: old.peer, sendEnvelope: graph.legacy }));
  resetPwf3Telemetry();
  const { replay } = await reader.readThread(view);
  expect(replay.messages.map(row => row.text).join("")).toBe(text);
  expect(replay.messages.map(row => row.text.length)).toEqual([size, 1]);
  expect(sent).toHaveBeenCalledTimes(2);
  expect(snapshotPwf3Telemetry().history).toMatchObject({ "viewer.reconnect": 1, "viewer.disconnect": 1 });
  expect(graph.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("renews a single saved item and refuses a stale position (relay=%s)", async routed => {
  const { owner, openBackend, legacy } = await network(routed, false);
  owner.entries.splice(0, owner.entries.length, message(27, "unchanged"));
  const first = (await openBackend().readThread(view)).replay;
  const before = first.pagination.window?.points?.[0]?.cursor;
  expect(before).toBeTruthy();
  for (let i = 28; i <= 103; i++) owner.entries.push(message(i, "message " + i));
  await openBackend().readThread(view);
  resetPwf3Telemetry();
  const point = () => openBackend().readThread({ ...view, before });
  const checked = (await point()).replay;
  expect(checked.messages).toMatchObject([{ id: "27", text: "unchanged" }]);
  expect(snapshotPwf3Telemetry().history["earlier.textBytes"] ?? 0).toBe(0);
  owner.entries[0] = message(27, "edited");
  expect((await point()).replay.messages).toMatchObject([{ id: "27", text: "edited" }]);
  expect(snapshotPwf3Telemetry().history["earlier.textBytes"]).toBe(6);
  owner.entries.shift();
  await expect(point()).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps before cursors valid while the active turn emits tool completions (relay=%s)", async routed => {
  const graph = await network(routed);
  const { owner, backend } = graph;
  const source = Array.from({ length: 12 }, (_, i) => message(i));
  owner.entries.splice(0, owner.entries.length, ...source);

  const head = await backend.readThread(view);
  const before = head.replay.pagination.previousCursor;
  expect(before).toBeTruthy();

  // Active-turn item completions advance the thread journal sequence without
  // invalidating older pages behind the active turn.
  emit(graph, "item/completed", { turnId: "active", item: { id: "tool-1", type: "commandExecution" } });
  emit(graph, "item/completed", { turnId: "active", item: { id: "tool-2", type: "reasoning" } });
  await setImmediate();

  const older = await backend.readThread({ ...view, before });
  expect(older.replay.entries).toEqual(source.slice(0, 6));
  expect(older.replay.pagination.hasPreviousPage).toBe(false);

  // An edit to an earlier (non-active) turn still invalidates the continuation.
  emit(graph, "item/completed", { turnId: "prior-turn", item: { id: "old-1", type: "agentMessage" } });
  await setImmediate();
  await expect(backend.readThread({ ...view, before })).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
});

it("keeps before cursors valid across a new turn start and completion while rejecting rewinds", async () => {
  const graph = await network(false);
  const { owner, backend } = graph;
  const source = Array.from({ length: 12 }, (_, i) => message(i));
  owner.entries.splice(0, owner.entries.length, ...source);

  const head = await backend.readThread(view);
  const before = head.replay.pagination.previousCursor;
  expect(before).toBeTruthy();

  // Normal head turn progression (sending a new message and finishing that turn)
  // appends newer rows without mutating history behind `before`.
  emit(graph, "turn/started", { turn: { id: "next-turn", status: "in_progress" } });
  owner.entries.push({ ...message(12, "new reply"), turn: { id: "next-turn", status: "completed" } });
  emit(graph, "turn/completed", { turnId: "next-turn", turn: { id: "next-turn", status: "completed" } });
  await setImmediate();

  const older = await backend.readThread({ ...view, before });
  expect(older.replay.entries).toEqual(source.slice(0, 6));
  expect(older.replay.pagination.hasPreviousPage).toBe(false);

  // A thread rewind still invalidates the older continuation immediately.
  emit(graph, "thread/rewound", {});
  await setImmediate();
  await expect(backend.readThread({ ...view, before })).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
});

it("surfaces real bounded activity summaries on v20 peers and omits empty Activity/Reasoning stubs", async () => {
  const graph = await network(false);
  const { owner, backend } = graph;
  owner.entries.splice(
    0,
    owner.entries.length,
    { type: "message", role: "user", id: "u-1", text: "Check latency", turn: { id: "active", status: "in_progress" } },
    { type: "activity", id: "act-1", summary: "Ran cargo test -p riser", details: [], turn: { id: "active", status: "in_progress" } },
    { type: "reasoning", id: "rs-empty", summary: [], content: ["hidden body"], turn: { id: "active", status: "in_progress" } },
    { type: "reasoning", id: "rs-headed", summary: ["Checking QUIC pacing loop"], content: ["hidden body"], turn: { id: "active", status: "in_progress" } },
  );

  const result = await backend.readThread(view);
  expect(result.replay.pagination.window?.deferred).toBe(true);
  expect(result.replay.entries.map((entry) => ({
    id: entry.id,
    type: entry.type,
    summary: entry.type === "activity" ? entry.summary : undefined,
  }))).toEqual([
    { id: "u-1", type: "message", summary: undefined },
    { id: "act-1", type: "activity", summary: "Ran cargo test -p riser" },
    { id: "rs-headed", type: "activity", summary: "Checking QUIC pacing loop" },
  ]);
  // Empty reasoning never produces a bare "Reasoning" or "Activity" stub row.
  expect(result.replay.entries.some((entry) => entry.id === "rs-empty")).toBe(false);
});

// Each turn is a prompt, its tool calls and a reply.
const toolTurns = (turns: number, tools: number) => Array.from({ length: turns }, (_, t) => {
  const turn = { id: `turn-${t}`, status: "completed" as const };
  return [
    { type: "message" as const, role: "user" as const, id: `ask-${t}`, text: `Question ${t}`, turn },
    ...Array.from({ length: tools }, (_, i) => (
      { type: "activity" as const, id: `tool-${t}-${i}`, summary: `Ran step ${i}`, details: [], turn })),
    { type: "message" as const, role: "assistant" as const, id: `answer-${t}`, text: `Answer ${t}`, turn },
  ];
}).flat();

it.each([false, true])("reaches several earlier prompts with one request through tool-heavy turns (relay=%s)", async routed => {
  const graph = await network(routed);
  const { owner, backend } = graph;
  const source = toolTurns(12, 12);
  owner.entries.splice(0, owner.entries.length, ...source);
  const head = await backend.readThread(view);
  const seen = head.replay.entries.map(entry => entry.id);
  let before = head.replay.pagination.previousCursor;
  let reads = 0;
  while (before) {
    resetPwf3Telemetry();
    const { replay } = await backend.readThread({ ...view, before, limit: 128 });
    reads++;
    const prompts = replay.messages.filter(row => row.role === "user").length;
    expect(replay.entries.length).toBeLessThanOrEqual(128);
    expect(snapshotPwf3Telemetry().history["viewer.extend"] ?? 0).toBeLessThan(12);
    if (replay.pagination.hasPreviousPage) expect(prompts).toBeGreaterThanOrEqual(5);
    seen.unshift(...replay.entries.map(entry => entry.id));
    before = replay.pagination.previousCursor;
  }
  // Joined windows neither skip nor repeat an item.
  expect(seen).toEqual(source.map(entry => entry.id));
  expect(reads).toBeLessThanOrEqual(3);
  expect(graph.legacy).not.toHaveBeenCalled();
});

it("keeps the earlier windows that arrived when the owner cannot give the next one", async () => {
  const graph = await network(false);
  const { owner, backend } = graph;
  const source = toolTurns(4, 40);
  owner.entries.splice(0, owner.entries.length, ...source);
  const head = await backend.readThread(view);
  const tail = vi.mocked(owner.desktop.registry.readHistoryTail);
  const real = tail.getMockImplementation()!;
  const calls = tail.mock.calls.length;
  tail.mockImplementation(async (...args) => tail.mock.calls.length - calls === 2
    ? { kind: "unavailable", reason: "changed" } : real(...args));
  const first = await backend.readThread({ ...view, before: head.replay.pagination.previousCursor, limit: 128 });
  expect(first.replay.entries).toHaveLength(16);
  const next = await backend.readThread({ ...view, before: first.replay.pagination.previousCursor, limit: 128 });
  const ids = [...next.replay.entries, ...first.replay.entries, ...head.replay.entries].map(entry => entry.id);
  expect(ids).toEqual(source.slice(-ids.length).map(entry => entry.id));
  expect(next.replay.entries.length).toBeGreaterThan(16);
});

it("loads several exchanges at once from an owner that ends each window at a turn", async () => {
  const graph = await network(false);
  const { owner, backend } = graph;
  const source = toolTurns(20, 0);
  owner.entries.splice(0, owner.entries.length, ...source);
  // Codex lists one turn at a time. Two items are one prompt and its reply.
  const tail = vi.mocked(owner.desktop.registry.readHistoryTail);
  const real = tail.getMockImplementation()!;
  tail.mockImplementation(request => real({ ...request, items: 2 }));
  const head = await backend.readThread(view);
  expect(head.replay.entries.map(entry => entry.id)).toEqual(["ask-19", "answer-19"]);
  tail.mockClear();
  const older = await backend.readThread({ ...view, before: head.replay.pagination.previousCursor, limit: 128 });
  expect(older.replay.entries.map(entry => entry.id)).toEqual(source.slice(28, 38).map(entry => entry.id));
  expect(tail).toHaveBeenCalledTimes(5);
});

it.each([false, true])("falls back to PWF3 thread.history on ERR_PROFILE_UNSUPPORTED for head reads and subscriptions without legacy traffic (relay=%s)", async routed => {
  const graph = await network(routed);
  const { owner, client, backend, legacy } = graph;
  owner.entries.splice(
    0,
    owner.entries.length,
    { type: "message", role: "user", id: "u-1", text: "Where is my reply?", turn: { id: "t-1", status: "completed" } },
    { type: "message", role: "assistant", id: "a-1", text: "Recovered via PWF3 thread.history.", turn: { id: "t-1", status: "completed" } },
  );
  vi.mocked(owner.desktop.registry.readHistoryTail).mockResolvedValue({ kind: "unavailable", reason: "unsupported" });
  resetPwf3Telemetry();

  const full = await backend.readThread(view);
  expect(full.replay.entries.map((entry) => entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type))
    .toEqual(["user:Where is my reply?", "assistant:Recovered via PWF3 thread.history."]);
  expect(graph.methods).toContain("thread.window");
  expect(graph.methods).toContain("thread.history");
  expect(legacy).not.toHaveBeenCalled();
  const telemetry = snapshotPwf3Telemetry().history;
  expect(telemetry["viewer.latest"]).toBe(1);
  expect((telemetry["viewer.cold"] ?? 0) + (telemetry["viewer.warm"] ?? 0)).toBe(1);

  // Anchored window cursors never fall back to thread.history.
  await expect(backend.readThread({ ...view, before: "pwf3:window:stale" }))
    .rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });

  // Native thread subscriptions also fall back to thread.history instead of dying permanently.
  const ready = Promise.withResolvers<void>();
  const events: AgentEvent[] = [];
  const watch = new NativeEventSubscriptionManager({
    onEvent: (event) => events.push(event),
    onStreamReady: () => ready.resolve(),
    onStreamCleared: () => ready.reject(new Error("unexpected stream clear")),
  });
  watch.sync("owner", client, {
    eventClasses: new Set(["transcript"]),
    threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "t" }] },
  });
  try {
    await ready.promise;
    emit(graph, "item/agentMessage/delta", { turnId: "active", itemId: "a-live", delta: "Live after fallback." });
    await vi.waitFor(() => {
      expect(events.some((event) =>
        event.notification.method === "item/agentMessage/delta"
        && event.notification.params.delta === "Live after fallback.")).toBe(true);
    });
    expect(legacy).not.toHaveBeenCalled();
  } finally {
    watch.clearAll();
  }
});

it.each([false, true])("preserves rich AppServerThreadMessageOrigin metadata over bounded thread.window without thread.history (relay=%s)", async routed => {
  const calls: unknown[] = [];
  const graph = await network(routed, false, undefined, (receiver, _, frame) => {
    if (receiver === "owner" && frame.lane === 2 && frame.frameType === 1) calls.push(body(frame.payload).get(1));
  });
  const { owner, openBackend, legacy } = graph;
  const full = vi.spyOn(owner.desktop.registry, "readThread");

  const richOrigins: Array<{ id: string; text: string; origin: AppServerThreadMessageOrigin; expectedOrigin?: AppServerThreadMessageOrigin }> = [
    {
      id: "u-pr-watch",
      text: "PR watch completed for #42.",
      origin: {
        kind: "pwragent",
        fullAccessCleared: true,
        prAutomation: {
          kind: "watch",
          prKey: "pwrdrvr/PwrAgent#42",
          prNumber: 42,
          prTitle: "Preserve bounded window message origins",
          headSha: "abc1234",
          outcome: "success",
        },
      },
      expectedOrigin: {
        kind: "pwragent",
        prAutomation: {
          kind: "watch",
          prKey: "pwrdrvr/PwrAgent#42",
          prNumber: 42,
          prTitle: "Preserve bounded window message origins",
          headSha: "abc1234",
          outcome: "success",
        },
      },
    },
    {
      id: "u-compaction",
      text: "Context compacted automatically.",
      origin: {
        kind: "pwragent",
        systemReason: "auto-compaction",
      },
    },
    {
      id: "u-dependency",
      text: "Dependency finished; resuming work.",
      origin: {
        kind: "pwragent",
        dependencyId: "dep-99",
        systemReason: "dependency-notice",
      },
    },
    {
      id: "u-review-autofix",
      text: "Fix findings from review rev-7.",
      origin: {
        kind: "pwragent",
        reviewAutoFix: { reviewId: "rev-7", title: "Security review", findingCount: 2 },
      },
    },
    {
      id: "u-stack-notice",
      text: "Restacked branch feature-b onto feature-a.",
      origin: {
        kind: "pwragent",
        systemReason: "stack-notice",
        stackNotice: {
          opId: "op-1",
          kind: "restack",
          stack: "main-stack",
          by: { threadId: "t", actor: "agent" },
          branch: "feature-b",
          from: "aaa111",
          to: "bbb222",
          changedFiles: ["src/index.ts"],
          undo: "git reset --hard aaa111",
        },
      },
    },
    {
      id: "u-subagent",
      text: "Monitor finished.",
      origin: {
        kind: "sub-agent",
        subAgent: {
          kind: "monitor",
          monitorId: "mon-1",
          task: "Wait for CI",
          outcome: "success",
          summary: "All checks passed",
        },
      },
    },
    {
      id: "u-messaging",
      text: "Please check the deploy logs.",
      origin: {
        kind: "messaging",
        messaging: {
          platform: "slack",
          sourceUrl: "https://slack.example.invalid/archives/C1/p1",
          surface: { id: "C1", kind: "channel", title: "#ops" },
          actor: { platformUserId: "U1", displayName: "Harold" },
        },
      },
    },
    {
      id: "u-source-delivered",
      text: "Combined follow-up from coordinator.",
      origin: {
        kind: "agent",
        sourceThread: {
          backend: "acp:antigravity",
          threadId: "coord-1",
          title: "Coordinator",
          instanceId: "inst-1",
          instanceLabel: "Studio Mac",
          celestialIcon: "sun",
        },
        deliveredMessages: [
          { origin: { kind: "agent", sourceThread: { backend: "codex", threadId: "w-1", title: "Worker 1" } }, receivedAt: 1000, inputItemCount: 1 },
          { origin: { kind: "pwragent", systemReason: "dependency-notice", dependencyId: "dep-1" }, receivedAt: 2000, inputItemCount: 1 },
        ],
      },
    },
  ];

  owner.entries.splice(
    0,
    owner.entries.length,
    ...richOrigins.map((item, idx) => ({
      type: "message" as const,
      role: "user" as const,
      id: item.id,
      text: item.text,
      origin: item.origin,
      turn: { id: `turn-${idx}`, status: "completed" as const },
    })),
  );

  const cold = await openBackend().readThread(view);
  expect(calls).toEqual(["thread.window"]);
  expect(full).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
  expect(cold.replay.entries.map((entry) => entry.type === "message" ? entry.origin : undefined)).toEqual(
    richOrigins.map((item) => item.expectedOrigin ?? item.origin),
  );
  expect(cold.replay.messages.map((msg) => msg.origin)).toEqual(
    richOrigins.map((item) => item.expectedOrigin ?? item.origin),
  );

  // Warm reopen returns unchanged with 0 resent text bytes while preserving all rich origins.
  resetPwf3Telemetry();
  const warm = await openBackend().readThread(view);
  expect(snapshotPwf3Telemetry().history["window.unchanged"]).toBe(1);
  expect(snapshotPwf3Telemetry().history["head.textBytes"] ?? 0).toBe(0);
  expect(warm.replay.entries.map((entry) => entry.type === "message" ? entry.origin : undefined)).toEqual(
    richOrigins.map((item) => item.expectedOrigin ?? item.origin),
  );
});

it.each([false, true])("negotiates cleanly with older v20 owners without requesting messageOrigins (relay=%s)", async routed => {
  const calls: Array<{ method: unknown; hasMessageOrigins: boolean }> = [];
  const graph = await network(
    routed,
    false,
    undefined,
    (receiver, _, frame) => {
      if (receiver === "owner" && frame.lane === 2 && frame.frameType === 1) {
        const envelope = body(frame.payload);
        const params = envelope.get(3);
        calls.push({
          method: envelope.get(1),
          hasMessageOrigins: params instanceof Map && params.has(9),
        });
      }
    },
    20,
  );
  const { owner, openBackend, legacy } = graph;
  const full = vi.spyOn(owner.desktop.registry, "readThread");

  owner.entries.splice(
    0,
    owner.entries.length,
    {
      type: "message",
      role: "user",
      id: "u-watch",
      text: "PR watch completed.",
      origin: {
        kind: "pwragent",
        prAutomation: { kind: "watch", prKey: "org/repo#9", prNumber: 9, headSha: "deadbeef", outcome: "success" },
      },
      turn: { id: "turn-1", status: "completed" },
    },
    {
      type: "activity",
      id: "act-1",
      summary: "Ran pnpm test",
      details: [],
      turn: { id: "turn-1", status: "completed" },
    },
  );

  const result = await openBackend().readThread(view);
  expect(calls).toEqual([{ method: "thread.window", hasMessageOrigins: false }]);
  expect(full).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
  expect(result.replay.messages[0]?.origin).toEqual({ kind: "pwragent" });
  expect(result.replay.entries[1]).toMatchObject({ type: "activity", summary: "Ran pnpm test" });
});

it("enforces bounded window origin byte budgets without failing thread.window on oversized origins", async () => {
  const graph = await network(true);
  const { owner, openBackend, legacy } = graph;
  const hugeStackOrigin: AppServerThreadMessageOrigin = {
    kind: "pwragent",
    systemReason: "stack-notice",
    stackNotice: {
      opId: "op-huge",
      kind: "restack",
      stack: "giant",
      by: { threadId: "t", actor: "agent" },
      branch: "b",
      from: "a",
      to: "b",
      changedFiles: Array.from({ length: 1200 }, (_, i) => `src/deep/nested/file-${i}.ts`),
      undo: "git reset",
    },
  };
  const recentWatchOrigin: AppServerThreadMessageOrigin = {
    kind: "pwragent",
    prAutomation: { kind: "watch", prKey: "org/repo#77", prNumber: 77, headSha: "1234567", outcome: "merged" },
  };
  owner.entries.splice(
    0,
    owner.entries.length,
    { type: "message", role: "user", id: "u-huge", text: "Huge stack notice", origin: hugeStackOrigin, turn: { id: "t1", status: "completed" } },
    { type: "message", role: "user", id: "u-recent", text: "Merged PR #77", origin: recentWatchOrigin, turn: { id: "t2", status: "completed" } },
  );

  const result = await openBackend().readThread(view);
  expect(legacy).not.toHaveBeenCalled();
  // Oversized older origin degrades to kind-only while the newest message keeps its rich origin.
  expect(result.replay.messages[0]?.origin).toEqual({ kind: "pwragent" });
  expect(result.replay.messages[1]?.origin).toEqual(recentWatchOrigin);

  // Hostile reply exceeding historyWindowOriginBudget is rejected by validWindowReply.
  const digest = "A".repeat(43);
  const req: WindowRequest = { thread: { threadId: "t", backend: "codex" }, screen: "wide", messageOrigins: true };
  const oversizedReply: WindowReply = {
    kind: "replace",
    membership: digest,
    snapshot: { epoch: 1n, seq: 1n },
    entries: [{
      type: "message",
      id: "u-huge",
      turnId: "t1",
      role: "user",
      key: digest,
      digest,
      bytes: 4,
      trailingBytes: 0,
      body: "text",
      origin: "pwragent",
      messageOrigin: hugeStackOrigin,
    }],
  };
  expect(JSON.stringify(hugeStackOrigin).length).toBeGreaterThan(historyWindowOriginBudget);
  expect(validWindowReply(req, oversizedReply)).toBe(false);
});
