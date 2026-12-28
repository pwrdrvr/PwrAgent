import { setImmediate } from "node:timers/promises";
import fc from "fast-check";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import { failure } from "@pwragent/federation/pwf3/cbor";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerReadThreadResponse, AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { expect, it, vi } from "vitest";
import { ownerCapabilities } from "../app-server/owner-capabilities";
import { DesktopRemoteBackend } from "../federation/pwf3-desktop-engine";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { network } from "./helpers/pwf3-desktop-network";

// Remote reads of a thread whose turn is running, while the viewer follows its
// stream. The owner's own writes are the oracle.
const thread = { backend: "codex", threadId: "t" } as const;
type Graph = Awaited<ReturnType<typeof network>>;

function row(id: string, text = id, running = false): AppServerThreadEntry {
  return { type: "message", role: "assistant", id, text, turn: { id: running ? "active" : id, status: running ? "in_progress" : "completed" } };
}

// The owner joins streamed text onto a page as its own row, so compare what is shown.
const texts = (entries: AppServerThreadEntry[]) => entries.map(entry => entry.type === "message" ? entry.text : entry.id).join("|");

function emit(graph: Graph, method: string, params: object) {
  const event = { backend: "codex", notification: { method, params: { threadId: "t", ...params } } } as AgentEvent;
  for (const listener of graph.owner.listeners) void listener(event);
  ownerCapabilities(graph.owner.desktop.registry).transcripts.stream.flush();
}

const operations = ["delta", "edit", "read", "reinstall", "refuse", "allow"] as const;
type Operation = typeof operations[number];

async function replay(graph: Graph, scheduler: fc.Scheduler, steps: Operation[]) {
  const { owner, viewer } = graph;
  const clock = createSimulatedClock(Date.now());
  const monotonic = vi.spyOn(performance, "now").mockImplementation(clock.monotonic);
  const leaf = (label: string) => scheduler.schedule(Promise.resolve(), label);
  let answer = "";
  let edits = 0;
  const state = () => [row("prior", "edit " + edits), ...(answer ? [row("answer", answer, true)] : [])];
  const writes: string[] = [];
  Object.assign(owner.desktop.registry, { getActiveTurnForThread: () => ({ turnId: "active" }) });
  const provider = vi.spyOn(owner.desktop.registry, "readThread").mockImplementation(async () => {
    await leaf("provider captures");
    const entries = state();
    await leaf("provider completes");
    return { ...thread, fetchedAt: clock.now(), replay: {
      entries, messages: [], pagination: { supportsPagination: true, hasPreviousPage: false },
    } };
  });
  let refusing = false;
  let installed = 0;
  const failures: unknown[] = [];
  // What the stream has told this viewer. A pending read may still be shared
  // while the owner's newest write is on its way.
  let seen = 0;
  let streamed = 0;
  const saw = (last: string) => { seen = Math.max(seen, writes.findIndex(written => written.split("|").at(-1) === last)); };
  const sub = graph.client.subscribeThread(thread, change => {
    for (const item of change.items) if (typeof item.content === "string") streamed = Math.max(streamed, item.offset / 2 + item.content.length);
    if (streamed) saw("λ".repeat(streamed));
  }, error => failures.push(error), page => {
    const last = page.turns.at(-1)?.items.map(item => typeof item.content === "string" ? item.content : "").join("");
    if (last) saw(last);
  });
  const requests: Promise<void>[] = [];
  async function read(limit: number) {
    const asked = seen;
    const client = viewer.engine.client("owner")!;
    const send = client.history.read.bind(client.history);
    client.history.read = async (...args) => {
      await leaf("request");
      if (refusing) return failure(E.ERR_DEADLINE_EXCEEDED);
      const reply = await send(...args);
      await leaf("reply");
      return reply;
    };
    const backend = new DesktopRemoteBackend(() => client, () => [], new FederationRpcEndpoint({
      localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope: graph.legacy,
    }));
    try {
      const { entries } = (await backend.readThread({ ...thread, limit })).replay;
      const floor = Math.max(installed, asked);
      const index = writes.findIndex((written, i) => i >= floor && written === texts(entries));
      expect(index, JSON.stringify({ got: texts(entries), writes, floor, asked, installed }) + " page older than " + (floor === asked ? "the moment it was asked for" : "one already shown")).toBeGreaterThanOrEqual(floor);
      installed = index;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && (error.code === E.ERR_CURSOR_EXPIRED
        || error.code === E.ERR_CONFLICT || error.code === E.ERR_DEADLINE_EXCEEDED))) throw error;
    }
  }
  async function drain(work: Promise<unknown>) {
    let done = false;
    void work.then(() => { done = true; }, () => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    await work;
  }
  const write = (method: string, params: object) => {
    writes.push(texts(state()));
    emit(graph, method, params);
  };
  try {
    viewer.engine.retireReads("owner");
    write("thread/rewound", {});
    await drain(sub.resume());
    const run = async () => {
      for (const step of steps) {
        await leaf("step " + step);
        clock.advance(100);
        if (step === "delta") {
          answer += "λ";
          write("item/agentMessage/delta", { turnId: "active", itemId: "answer", delta: "λ" });
        } else if (step === "edit") {
          edits++;
          write("item/completed", { turnId: "prior", item: { type: "commandExecution", id: "check" } });
        } else if (step === "read") requests.push(read(20));
        else if (step === "reinstall") {
          sub.suspend();
          void sub.resume();
        } else refusing = step === "refuse";
      }
      refusing = false;
    };
    requests.push(read(20), read(12));
    await drain(run());
    await drain(Promise.all(requests));
    // A quiet thread always loads.
    viewer.engine.retireReads("owner");
    const last = read(20);
    await drain(last);
    expect(installed).toBe(writes.length - 1);
    // The owner may refuse the stream's own page while a turn is moving.
    expect(failures.filter(error => !(error instanceof Error && "retryable" in error && error.retryable) && error !== E.ERR_CONFLICT)).toEqual([]);
  } finally {
    sub.suspend();
    provider.mockRestore();
    monotonic.mockRestore();
    clock.restore();
  }
}

it("model: live reads are never older than their request or a page already shown", async () => {
  const graph = await network(false);
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.constantFrom(...operations), { minLength: 2, maxLength: 12, size: "max" }),
    (scheduler, steps) => replay(graph, scheduler, steps)), { numRuns: dstRunCount(3) });
});

type Seam = { transformReadThreadResponse(value: AppServerReadThreadResponse): Promise<AppServerReadThreadResponse> };
type HistoryRead = Graph["client"]["history"]["read"];

// A reader on its own client, so its requests can be counted or refused
// without touching the stream's.
function pinned(graph: Graph, read: (request: Parameters<HistoryRead>[0], send: () => ReturnType<HistoryRead>) => ReturnType<HistoryRead>) {
  const client = graph.viewer.engine.client("owner")!;
  const send = client.history.read.bind(client.history);
  client.history.read = (...args) => read(args[0], () => send(...args));
  const backend = new DesktopRemoteBackend(() => client, () => [], new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope: graph.legacy,
  }));
  // Keep the late updates "live" installed on the fixture's own backend.
  const late = (graph.backend as unknown as Seam).transformReadThreadResponse;
  vi.spyOn(backend as unknown as Seam, "transformReadThreadResponse").mockImplementation(value => late(value));
  return backend;
}

async function live(routed: boolean, late: (attempt: number, graph: Graph) => Promise<void> | void) {
  const graph = await network(routed);
  Object.assign(graph.owner.desktop.registry, { getActiveTurnForThread: () => ({ turnId: "active" }) });
  const received = vi.fn();
  const sub = graph.client.subscribeThread(thread, received, vi.fn());
  await sub.resume();
  let attempt = 0;
  vi.spyOn(graph.backend as unknown as Seam, "transformReadThreadResponse").mockImplementation(async value => {
    await late(++attempt, graph);
    return value;
  });
  const delta = async () => {
    const before = received.mock.calls.length;
    emit(graph, "item/agentMessage/delta", { turnId: "active", itemId: "answer", delta: "λ" });
    await vi.waitFor(() => expect(received.mock.calls.length).toBeGreaterThan(before));
  };
  return { graph, sub, delta };
}

it.each(["before the page is taken", "during the reread"])("follows a relinked owner after streamed text (%s)", async when => {
  let relinked = false;
  const { graph, sub, delta } = await live(true, async attempt => { if (attempt === 1 && when !== "before the page is taken") await delta(); });
  const read = graph.owner.desktop.registry.readThread.bind(graph.owner.desktop.registry);
  let captures = 0;
  vi.spyOn(graph.owner.desktop.registry, "readThread").mockImplementation(async request => {
    const page = await read(request);
    if (++captures === (when === "before the page is taken" ? 1 : 2) && !relinked) {
      relinked = true;
      if (when === "before the page is taken") await delta();
      await graph.relinkOwner();
    }
    return page;
  });
  const result = await graph.backend.readThread({ ...thread, limit: 20 });
  expect(relinked).toBe(true);
  expect(result.replay.entries[0]!.id).toBe("msg");
  sub.suspend();
});

// Shrunk from the model: a window that joined a refused reread was handed the
// page from before it asked.
it("counterexample: a reader that joins a refused reread asks again instead of taking the older page", async () => {
  let joined: Promise<AppServerReadThreadResponse> | undefined;
  const { graph, sub, delta } = await live(false, async attempt => { if (attempt === 1) await delta(); });
  let calls = 0;
  const reader = pinned(graph, async (_request, send) => {
    if (++calls !== 2) return send();
    joined = graph.openBackend().readThread({ ...thread, limit: 20 });
    await setImmediate();
    return failure(E.ERR_DEADLINE_EXCEEDED);
  });
  const first = await reader.readThread({ ...thread, limit: 20 });
  expect(texts(first.replay.entries)).toBe("needle");
  expect(texts((await joined!).replay.entries)).toBe("needle|λ");
  sub.suspend();
});

// Work budget: rereads and retries share one allowance, so a struggling owner
// is asked at most 1 + 3 rereads + 3 retries times for a page, not 4 x 4.
it("bounds requests to an owner that conflicts before every page while the stream reinstalls", async () => {
  const { graph, sub } = await live(false, async (_attempt, graph) => {
    emit(graph, "item/completed", { turnId: "prior", item: { type: "commandExecution", id: "check" } });
    sub.suspend();
    await sub.resume();
    for (let i = 0; i < 20; i++) await setImmediate();
  });
  let calls = 0;
  const reader = pinned(graph, (request, send) => request.limit === 20 && calls++ % 4 < 3
    ? Promise.resolve(failure(E.ERR_CONFLICT)) : send());
  await expect(reader.readThread({ ...thread, limit: 20 })).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  // Three conflicts, a page the stream overtakes, and one refused reread.
  expect(calls).toBe(5);
  sub.suspend();
});

it.each([6, 12, 24])("rereads only the running turn when streamed text overtakes a page of %i settled turns", async settled => {
  const { graph, sub, delta } = await live(false, async attempt => { if (attempt === 1) await delta(); });
  graph.owner.entries.splice(0, graph.owner.entries.length,
    ...Array.from({ length: settled }, (_, i) => row("turn-" + i)), row("running", "running", true));
  const limits: number[] = [];
  const reader = pinned(graph, (request, send) => { limits.push(request.limit); return send(); });
  const result = await reader.readThread({ ...thread, limit: settled + 1 });
  expect(texts(result.replay.entries)).toBe([...Array.from({ length: settled }, (_, i) => "turn-" + i), "running", "λ"].join("|"));
  expect(limits).toEqual([settled + 1, 1]);
  sub.suspend();
});
