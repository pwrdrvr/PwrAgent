import { expect, it, vi } from "vitest";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { resetPwf3Telemetry, snapshotPwf3Telemetry } from "../federation/pwf3-telemetry";
import { network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "t" } as const;
const active = "active";
const row = (id: string, text: string, turnId = active) => ({ id, type: "message", text, role: "assistant", turn: { id: turnId } });
type Graph = Awaited<ReturnType<typeof network>>;

interface Workload {
  size?: number;
  perRead?: number;
  message?: boolean;
  singleTurn?: boolean;
  after?: (call: number) => void;
}

function flood({ owner }: Graph, options: Workload = {}) {
  const emit = (notification: AgentEvent["notification"]) => {
    for (const notify of owner.listeners) void notify({ backend: "codex", notification });
  };
  const add = (name: string) => {
    const text = "Finished " + name;
    const id = "response-" + name;
    owner.entries.push(options.message ? row(id, text) : {
      type: "activity", id, turn: { id: active }, status: "completed", summary: text,
      details: [{ id: name, kind: "command", label: name, status: "completed" }],
    });
    const item = options.message ? { type: "agentMessage", id, text }
      : { type: "commandExecution", id, command: name, status: "completed" };
    emit({ method: "item/completed", params: { threadId: "t", turnId: active, item } } as AgentEvent["notification"]);
  };
  // The snapshot is taken before these completions. No elapsed-time or
  // machine-speed assumptions. Every provider call loses the same race.
  const history = Array.from({ length: (options.size ?? 1024) - 1 }, (_, i) =>
    row("id-" + i, String(i).padEnd(16384, "x"), options.singleTurn ? active : "turn-" + i));
  owner.entries.splice(0, owner.entries.length, ...history, row("live", "already visible"));
  const provider = owner.desktop.registry;
  let calls = 0;
  function race() {
    calls++;
    for (let i = 0; i < (options.perRead ?? 4); i++) add(calls + "-" + i);
    options.after?.(calls);
  }
  const read = provider.readThread.bind(provider);
  const spy = vi.spyOn(provider, "readThread").mockImplementation(async request => {
    const page = await read(request);
    const entries = page.replay.entries.slice();
    race();
    return { ...page, replay: { ...page.replay, entries } };
  });
  return { stop: () => spy.mockRestore(), calls: () => calls, race, emit };
}

it.each([[false, 1], [true, 1], [false, 20], [true, 20]] as const)(
  "finishes a large live thread while completions outpace every provider read (routed %s, limit %i)", async (routed, limit) => {
    const graph = await network(routed);
    resetPwf3Telemetry();
    const run = flood(graph);
    const result = await graph.backend.readThread({ ...thread, limit }).finally(run.stop);
    expect(run.calls()).toBe(2);
    expect(snapshotPwf3Telemetry().historyTiming).toMatchObject({
      "capture.started": 2, "capture.finished": 2, "snapshot.started": 2, "snapshot.finished": 2,
    });
    expect(result.replay.entries.map(entry => entry.id)).toEqual([
      ...Array.from({ length: limit - 1 }, (_, i) => "id-" + (1024 - limit + i)),
      "live", "response-1-0", "response-1-1", "response-1-2", "response-1-3",
    ]);
    const hops = routed ? 2 : 1;
    expect(graph.methods.filter(method => method === "thread.history")).toHaveLength(hops * (limit === 1 ? 1 : 2));
    const refreshed = await graph.backend.readThread({ ...thread, limit });
    expect(refreshed.replay.entries.map(entry => entry.id)).toContain("response-2-3");
  },
);

it.each([[1, 20], [20, 1]] as const)("shares one live cut for simultaneous %i- and %i-turn windows", async (a, b) => {
  const graph = await network(true);
  const run = flood(graph, { size: 256 });
  const pages = await Promise.allSettled([a, b].map(limit => graph.openBackend().readThread({ ...thread, limit })))
    .finally(run.stop);
  expect(pages.map(page => page.status)).toEqual(["fulfilled", "fulfilled"]);
  const ids = pages.map(page => page.status === "fulfilled" ? page.value.replay.entries.map(row => row.id) : []);
  expect(ids.map(entries => entries.length)).toEqual([a + 4, b + 4]);
  expect(ids[0]!.slice(-5)).toEqual(ids[1]!.slice(-5));
  expect(run.calls()).toBe(2);
});

it("fills a large active turn from the same snapshot without more provider reads", async () => {
  const graph = await network(true);
  const run = flood(graph, { size: 37, singleTurn: true });
  const page = await graph.backend.readThread({ ...thread, limit: 1 }).finally(run.stop);
  expect(run.calls()).toBe(2);
  expect(page.replay.entries.map(entry => entry.id)).toEqual([
    ...Array.from({ length: 36 }, (_, i) => "id-" + i), "live", "response-1-0", "response-1-1", "response-1-2", "response-1-3",
  ]);
});

it.each(["older", "end", "rewind", "deny"] as const)("cannot cross %s during the final owner read", async change => {
  const graph = await network(true);
  const run = flood(graph, { size: 2, after(call) {
    if (call !== 2) return;
    if (change === "older") run.emit({ method: "item/completed", params: { threadId: "t", turnId: "turn-0",
      item: { type: "agentMessage", id: "id-0", text: "changed" } as never } });
    if (change === "end") run.emit({ method: "turn/completed", params: { threadId: "t", turnId: active,
      turn: { id: active, status: "completed", output: [] } } });
    if (change === "rewind") run.emit({ method: "thread/rewound", params: { threadId: "t" } } as AgentEvent["notification"]);
    if (change === "deny") graph.owner.caps.splice(graph.owner.caps.indexOf("thread_detail"), 1);
    // A later eligible item cannot hide the earlier barrier.
    run.emit({ method: "item/completed", params: { threadId: "t", turnId: active,
      item: { type: "commandExecution", id: "last", command: "cmd", status: "completed" } } });
  } });
  const page = await graph.client.history.read({ thread, limit: 2 }, 5000, new AbortController().signal).finally(run.stop);
  expect(page.ok).toBe(false);
  if (!page.ok) {
    expect(change === "deny" ? [E.ERR_RESOURCE_NOT_FOUND, E.ERR_SCOPE_DENIED] : [E.ERR_CONFLICT, E.ERR_CURSOR_EXPIRED]).toContain(page.error.code);
  }
  expect(run.calls()).toBe(2);
});

it("also finishes when the provider sees a running turn before the start notification", async () => {
  const graph = await network(false);
  const owner = graph.owner.desktop.registry;
  const activeTurn = vi.spyOn(owner, "getActiveTurnForThread").mockReturnValue(undefined);
  await graph.backend.readThread({ ...thread, limit: 1 });
  activeTurn.mockRestore();
  const run = flood(graph, { size: 1 });
  const result = await graph.backend.readThread({ ...thread, limit: 1 }).finally(run.stop);
  expect(result.replay.entries.map(entry => entry.id)).toContain("response-1-3");
  expect(run.calls()).toBe(2);
});

function floodWindow(graph: Graph, options: Workload = {}) {
  const run = flood(graph, options);
  const reader = vi.mocked(graph.owner.desktop.registry.readHistoryTail);
  const tail = reader.getMockImplementation()!;
  reader.mockImplementation(async request => {
    const page = await tail(request);
    run.race();
    return page;
  });
  return { ...run, stop() { run.stop(); reader.mockImplementation(tail); } };
}

const view = { ...thread, readReason: "thread-view", display: {
  resource: "transcript", deferActivityDetails: true, deferReasoningBodies: true,
} } as const;

it.each([false, true])("cuts a busy window without claiming later completions (routed %s)", async routed => {
  const graph = await network(routed);
  resetPwf3Telemetry();
  const run = floodWindow(graph);
  const page = await graph.backend.readThread(view).finally(run.stop);
  expect(run.calls()).toBe(2);
  expect(snapshotPwf3Telemetry().historyTiming).toMatchObject({
    "tail.started": 2, "tail.finished": 2, "window.started": 2, "window.finished": 2,
  });
  expect(page.replay.entries.map(entry => entry.id)).toContain("response-1-3");
  expect(graph.methods.filter(method => method === "thread.history")).toHaveLength(0);
  const current = await graph.backend.readThread(view);
  expect(current.replay.entries.map(entry => entry.id)).toContain("response-2-3");
  expect(await graph.backend.readThread(view).then(next => next.replay.entries)).toEqual(current.replay.entries);
});

it.each([false, true])("serves the bounded tail of a single 1,024-row active turn (routed %s)", async routed => {
  const graph = await network(routed);
  const run = floodWindow(graph, { singleTurn: true, message: true });
  const result = await graph.backend.readThread(view).finally(run.stop);
  expect(run.calls()).toBe(2);
  expect(result.replay.entries.map(entry => entry.id)).toEqual(["id-1018", "id-1019", "id-1020", "id-1021",
    "id-1022", "live", "response-1-0", "response-1-1", "response-1-2", "response-1-3"]);
  expect(result.replay.pagination.hasPreviousPage).toBe(true);
  expect(graph.methods).not.toContain("thread.history");
});

it.each([false, true])("does not let a draft overtaken by completion hide a later correction (window %s)", async window => {
  const graph = await network(false);
  const after = (call: number) => {
    if (call !== 2) return;
    const text = "final λ";
    graph.owner.entries[0] = row("live", text);
    run.emit({ method: "item/completed", params: { threadId: "t", turnId: active,
      item: { type: "agentMessage", id: "live", text } as never } });
  };
  const run = (window ? floodWindow : flood)(graph, { size: 1, after });
  const request = window ? view : { ...thread, limit: 1 };
  await graph.backend.readThread(request).finally(run.stop);
  expect(run.calls()).toBe(2);
  const next = await graph.backend.readThread(request);
  expect(next.replay.messages.find(entry => entry.id === "live")?.text).toBe("final λ");
});
