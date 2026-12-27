import { getEventListeners } from "node:events";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { OwnerEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount, SimulatedEnvelopeQueue } from "./helpers/dst-kit";
import { target, viewerRuntime } from "./helpers/pwf3-viewer-runtime";

type Op = "replace" | "closeOld" | "detach" | "attach" | "deny" | "offline" | "advance" | "jump" | "drop" | "deliver" | "duplicate";
const operations = fc.constantFrom<Op>("replace", "closeOld", "detach", "attach", "deny", "offline", "advance", "jump", "drop", "deliver", "duplicate");

// A read installs a base. Only its own ACK can make the current generation live.
// A gateway can stay connected while the owner behind it disappears.
async function replay(routed: boolean, ops: Op[], scheduler: fc.Scheduler) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const clock = createSimulatedClock();
  const sessions = [new AbortController()];
  const packets = new SimulatedEnvelopeQueue<() => void>();
  let attached = true;
  let live = false;
  let backoff = 500;
  let generation = 0;
  let starts = 0;
  let deadline: number | undefined;
  let refuse: ((code: number) => void) | undefined;
  const hop = routed ? "gateway" : "owner";
  const { runtime } = viewerRuntime(() => ({
    threadsVersion: 17, sessionSignal: sessions.at(-1)!.signal,
    watchOwner(interest: string, receive: (event: OwnerEvent) => void, failed: (code: number) => void, ack: () => void) {
      expect(interest).toBe("todo_feed");
      return {
        suspend() {},
        async resume() {
          starts++;
          const ticket = generation;
          refuse = failed;
          receive({ interest: "todo_feed" });
          packets.enqueue(() => {
            if (generation === ticket) {
              live = true;
              backoff = 500;
            }
            ack();
          });
        },
      };
    },
  }));
  Object.assign(runtime, {
    router: { getConnection: (id: string) => id === hop ? { wireVersion: 3, capabilities: ["thread_todo_feed"] } : undefined },
    nextHopPeerId: () => hop,
    todoQueueUnavailableInstance: () => undefined,
    awaitingAdvertisedRoute: () => false,
  });
  const restore = () => (runtime as unknown as { restoreSubscriptions(ids: string[]): void }).restoreSubscriptions(["owner"]);
  let expectedStarts = 1;
  const check = (op: string) => {
    expect({ op, live: runtime.remotePeerSupportsTodoFeed(target()), starts, timers: vi.getTimerCount() })
      .toEqual({ op, live, starts: expectedStarts, timers: Number(deadline !== undefined) });
  };
  const retire = () => {
    generation++;
    live = false;
    refuse = undefined;
    deadline = undefined;
  };
  try {
    runtime.setTodoFeedWatches(["owner"]);
    check("open");
    for (const op of ops) {
      if (op === "replace") {
        retire();
        backoff = 500;
        sessions.push(new AbortController());
        if (attached) expectedStarts++;
        restore();
      } else if (op === "closeOld" && sessions.length > 1) {
        sessions.shift()!.abort();
      } else if (op === "detach" && attached) {
        retire();
        attached = false;
        runtime.setTodoFeedWatches([]);
      } else if (op === "attach" && !attached) {
        attached = true;
        backoff = 500;
        expectedStarts++;
        runtime.setTodoFeedWatches(["owner"]);
      } else if ((op === "deny" || op === "offline") && refuse) {
        refuse(op === "deny" ? E.ERR_SCOPE_DENIED : E.ERR_PEER_OFFLINE);
        retire();
        if (op === "offline") {
          deadline = clock.monotonic() + backoff;
          backoff = Math.min(15_000, backoff * 2);
        }
        restore(); // Replaying the same demand must not bypass a refusal.
      } else if (op === "advance") {
        clock.advance(500);
        if (deadline !== undefined && clock.monotonic() >= deadline) {
          deadline = undefined;
          expectedStarts++;
        }
        vi.advanceTimersByTime(500);
      } else if (op === "jump") {
        clock.jump(-86_400_000);
      } else if (op === "drop") {
        packets.drop(0);
      } else if (op === "deliver" || op === "duplicate") {
        const pending: Promise<void>[] = [];
        while (packets.size) {
          const deliver = packets.take(0)!;
          pending.push(scheduler.schedule(Promise.resolve(), "ACK").then(deliver));
          if (op === "duplicate") pending.push(scheduler.schedule(Promise.resolve(), "duplicate").then(deliver));
        }
        await drainSchedulerUntil(scheduler, () => !scheduler.count());
        await Promise.all(pending);
      }
      check(op);
    }
  } finally {
    runtime.setTodoFeedWatches([]);
    for (const session of sessions) session.abort();
    clock.restore();
    const timers = vi.getTimerCount();
    vi.useRealTimers();
    expect(timers).toBe(0);
  }
}

it("does not trust a direct advertisement before the owner's ACK", () =>
  replay(false, ["deliver", "replace", "closeOld", "deliver"], fc.schedulerFor([1, 2])));
it("withdraws a routed ACK on replacement even when the next hop stays the same", () =>
  replay(true, ["deliver", "replace", "closeOld", "deliver", "deny"], fc.schedulerFor([1, 2])));
it("waits for backoff when the owner goes offline behind a healthy gateway", () =>
  replay(true, ["offline", "jump", "advance", "deliver"], fc.schedulerFor([2, 1])));
it("does not reset backoff on a snapshot followed by another refusal", () =>
  replay(true, ["offline", "advance", "offline", "advance", "advance", "deliver"], fc.schedulerFor([3, 1, 2])));
it("only trusts the current owner's live subscription", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.array(operations, { minLength: 5, maxLength: 24, size: "max" }),
    fc.scheduler(), replay), { numRuns: dstRunCount(5) });
});

async function measure(owners: number, consumers: number, burst: number) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const peers = Array.from({ length: owners }, (_, i) => "owner_" + i);
  let session = new AbortController();
  let starts = 0;
  let reads = 0;
  let rows = 0;
  const changed = new Map<string, () => void>();
  const view = viewerRuntime(peer => ({
    threadsVersion: 17, sessionSignal: session.signal,
    watchOwner(topic: string, receive: (event: OwnerEvent) => void, fail: (code: number) => void, ack: () => void) {
      return {
        suspend() {},
        async resume() {
          starts++;
          if (topic === "thread_dependencies") {
            if (starts <= 3 * owners) return fail(E.ERR_OVERLOADED_BUSY);
            receive({ interest: "thread_dependencies" });
          }
          if (topic === "thread_list") receive({ interest: topic });
          ack();
        },
      };
    },
    subscribeChanges(_scope: unknown, install: () => void, notify: (event: { kind: string }) => void) {
      changed.set(peer, () => notify({ kind: "requests" }));
      return { suspend() {}, async resume() { install(); } };
    },
  }), peers, ["thread_navigation", "event_subscriptions", "thread_detail", "turn_control", "thread_dependencies_v1",
    "operator_requests", "pending_request_control"]);
  const { runtime, events, claims, follow } = view;
  const all = runtime.connectedPeerTargets();
  vi.mocked(runtime.connectedPeerTargets).mockImplementation(() => {
    rows += all.length;
    return all;
  });
  Object.assign(runtime, { requestOperatorQuestionOperation: async () => { reads++; return []; } });
  const chats = Array.from({ length: consumers }, (_, i) => "chat:" + i);
  try {
    follow();
    const cold = starts;
    const retries = vi.getTimerCount();
    for (const id of chats) runtime.setEventSubscriptions(id, [{
      sourceInstanceId: peers[0]!, eventClasses: ["pending_requests"],
      threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "T" }] },
    }]);
    vi.advanceTimersByTime(500);
    const retried = starts - cold;
    await vi.advanceTimersByTimeAsync(200);
    const old = session;
    session = new AbortController();
    (runtime as unknown as { restoreSubscriptions(ids: string[]): void }).restoreSubscriptions(peers);
    old.abort();
    const reconnect = starts - cold - retried;
    await vi.advanceTimersByTimeAsync(200);
    events.length = 0;
    const before = reads;
    for (let i = 0; i < burst; i++) changed.get(peers[0]!)!();
    await vi.advanceTimersByTimeAsync(400);
    for (const peer of peers) expect(claims(peer)).toBe(true);
    const unrelated = events.filter(event => event.federationTarget?.scope !== "remote" || event.federationTarget.instanceId !== peers[0]).length;
    for (const id of chats) runtime.setEventSubscriptions(id, []);
    runtime.setEventSubscriptions("remote-thread-summary-cache", []);
    return { cold, retries, retried, reconnect, rows, rereads: reads - before, unrelated,
      listeners: getEventListeners(session.signal, "abort").length, timers: vi.getTimerCount() };
  } finally {
    session.abort();
    vi.useRealTimers();
  }
}

it("retries a busy dependency watch once per owner and coalesces a burst for the one affected chat", async () => {
  expect(await measure(3, 2, 8)).toEqual({
    cold: 9, retries: 3, retried: 3, reconnect: 9, rows: 0, rereads: 2, unrelated: 0, listeners: 0, timers: 0,
  });
});


it.each([false, true])("refreshes approvals independently of an old session's read (navigation %s)", async navigation => {
  const scheduler = fc.schedulerFor([2, 1]);
  let session = new AbortController();
  let requestId = "old";
  const { runtime, events } = viewerRuntime(() => ({
    threadsVersion: 9, sessionSignal: session.signal,
    subscribeChanges(_scope: unknown, install: () => void) {
      return { suspend() {}, async resume() { install(); } };
    },
  }), ["owner"], ["event_subscriptions", "thread_detail", "operator_requests", "pending_request_control"]);
  Object.assign(runtime, {
    requestOperatorQuestionOperation: () => scheduler.schedule(Promise.resolve([{
      backend: "codex", notification: { method: "item/commandExecution/requestApproval", params: { threadId: "T", requestId } },
    }]), requestId),
  });
  runtime.setEventSubscriptions("chat", [{
    sourceInstanceId: "owner", eventClasses: navigation ? ["navigation", "pending_requests"] : ["pending_requests"],
    threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "T" }] },
  }]);
  expect(scheduler.count(), "pending requests need their own initial read").toBe(1);
  const old = session;
  session = new AbortController();
  requestId = "new";
  (runtime as unknown as { restoreSubscriptions(ids: string[]): void }).restoreSubscriptions(["owner"]);
  old.abort();
  expect(scheduler.count(), "the new session reads without waiting for the old reply").toBe(2);
  await drainSchedulerUntil(scheduler, () => !scheduler.count());
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(events.flatMap(({ notification }) => notification.method === "item/commandExecution/requestApproval"
    ? [notification.params.requestId] : [])).toEqual(["new"]);
  runtime.setEventSubscriptions("chat", []);
  session.abort();
});
