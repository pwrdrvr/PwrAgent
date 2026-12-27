import fc from "fast-check";
import { expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { OperatorServerRequest } from "@pwragent/shared/contracts/operator-requests";
import { NativePendingRequests } from "../federation/native-pending-requests";

const turn = () => new Promise<void>(resolve => { setImmediate(resolve); });
const followed = ["T0", "T1"].map(threadId => ({ backend: "codex" as const, threadId }));

/** An owner with requests, a chat that follows two of its three threads, and a link that can fail. */
function world() {
  const pending = new Map<string, OperatorServerRequest>();
  const timers = new Set<() => void>();
  const reads: Array<() => void> = [];
  const chat = new Map<string, number>();
  let failures = 0;
  let busy = 0;
  const stats = { peak: 0, reads: 0 };
  const requests = new NativePendingRequests({
    followed: () => followed,
    connected: () => true,
    read: async (_owner, query) => {
      stats.reads++;
      stats.peak = Math.max(stats.peak, ++busy);
      // The owner answers from what it holds when the request arrives.
      const threads = [query, ...query.batchThreads ?? []].map(({ threadId }) => threadId);
      const value = [...pending.values()].filter(({ notification }) => threads.includes(notification.params.threadId));
      await new Promise<void>(resolve => { reads.push(resolve); });
      busy--;
      if (failures > 0) { failures--; throw new Error("lost"); }
      return { batch: "complete", value };
    },
    emit: (_owner, { notification }) => {
      const { threadId, requestId } = notification.params as { threadId: string; requestId: string };
      const key = `${threadId}:${requestId}`;
      const delta = (notification as AgentEvent["notification"]).method === "serverRequest/resolved" ? -1 : 1;
      chat.set(key, (chat.get(key) ?? 0) + delta);
      // A second message for the same approval, or an end nobody saw begin.
      expect([0, 1]).toContain(chat.get(key));
    },
    later: (_ms, task) => { timers.add(task); return () => { timers.delete(task); }; },
  });
  return {
    pending, requests, stats, reads,
    fail: () => { failures = Math.min(failures + 1, 3); },
    tick: () => { for (const task of [...timers].slice(0, 1)) { timers.delete(task); task(); } },
    shows: () => [...chat].filter(([, count]) => count).map(([key]) => key).sort(),
    timers,
  };
}

// Oracle: the owner's own list, limited to the threads this chat follows.
it("shows exactly the requests that wait, whatever is lost or overlaps", async () => {
  const op = fc.oneof(
    { weight: 4, arbitrary: fc.record({ kind: fc.constant("toggle" as const), thread: fc.nat(2), id: fc.nat(2) }) },
    { weight: 3, arbitrary: fc.record({ kind: fc.constant("answer" as const) }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant("fail" as const) }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant("tick" as const) }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant("relink" as const) }) },
  );
  await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 25, size: "max" }), async ops => {
    const { pending, requests, stats, reads, fail, tick, shows, timers } = world();
    let relinks = 0;
    for (const each of ops) {
      if (each.kind === "toggle") {
        const threadId = `T${each.thread}`;
        const key = `${threadId}:r${each.id}`;
        if (!pending.delete(key)) {
          pending.set(key, { backend: "codex", createdAt: 1, notification: {
            method: "item/commandExecution/requestApproval", params: { threadId, requestId: `r${each.id}` },
          } } as OperatorServerRequest);
        }
        requests.changed("owner", { backend: "codex", threadId });
      } else if (each.kind === "answer") reads.shift()?.();
      else if (each.kind === "fail") fail();
      else if (each.kind === "tick") tick();
      else {
        // The new link's marker opens with "anything can have changed".
        relinks++;
        requests.disconnected("owner");
        requests.changed("owner");
      }
      await turn();
    }
    for (let i = 0; i < 60 && (reads.length || timers.size); i++) {
      while (reads.length) { reads.shift()!(); await turn(); }
      tick();
      await turn();
    }
    expect(shows()).toEqual([...pending.keys()].filter(key => !key.startsWith("T2")).sort());
    // A read left out by a link that ended is the only one to overlap another.
    expect(stats.peak).toBeLessThanOrEqual(1 + relinks);
  }), { numRuns: 100 });
});

it.each([16, 32, 64])("reads each of %i owners a few times for a burst on all its threads", async n => {
  const threads = Array.from({ length: n }, (_, i) => ({ backend: "codex" as const, threadId: `T${i}` }));
  const reads = new Map<string, number>();
  const requests = new NativePendingRequests({
    followed: () => threads, connected: () => true, emit: () => {},
    read: async owner => { reads.set(owner, (reads.get(owner) ?? 0) + 1); await turn(); return { batch: "complete", value: [] }; },
    later: (_ms, task) => { setImmediate(task); return () => {}; },
  });
  for (let owner = 0; owner < n; owner++) for (const thread of threads) requests.changed(`owner-${owner}`, thread);
  for (let i = 0; i < 6; i++) await turn();
  expect(reads.size).toBe(n);
  expect(Math.max(...reads.values())).toBeLessThanOrEqual(2);
  // A thread no chat follows costs nothing.
  requests.changed("quiet", { backend: "codex", threadId: "elsewhere" });
  expect(reads.has("quiet")).toBe(false);
});
