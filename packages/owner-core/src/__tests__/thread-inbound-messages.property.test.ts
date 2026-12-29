import fc from "fast-check";
import { expect, it } from "vitest";
import { ThreadTurnQueue, type ThreadTurnQueueEntry } from "../thread-turn-queue";

const target = { backend: "codex" as const, threadId: "receiver", turnId: "live" };

function report(id: string): ThreadTurnQueueEntry {
  return {
    ...target, id, createdAt: 1, input: [{ type: "text", text: id }], origin: "manual",
    delivery: "queued-steer", messageOrigin: { kind: "agent", sourceThread: { backend: "codex", threadId: "sender" } },
  };
}

function fixture(rows: ThreadTurnQueueEntry[], onLifecycle?: (id: string) => void) {
  const queue = new ThreadTurnQueue({
    startTurn: async () => { throw new Error("Unexpected start"); },
    isThreadActive: () => true,
    hasActiveTurn: () => true,
    canSteerThread: () => true,
    onLifecycle: event => { onLifecycle?.(event.entry.id); },
  });
  queue.restoreQueued(rows);
  return queue;
}

it("removes exactly a live subset of the first delivery in FIFO order, independent of selection order", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 40, size: "max" }),
    fc.boolean(), async (select, dismiss) => {
      const rows = select.map((_, i) => report(String(i)));
      const chosen = rows.filter((_, i) => select[i]).map(row => row.id);
      const eligible = chosen.length > 0 && chosen.every(id => Number(id) < 20);
      const events: string[] = [];
      const queue = fixture(rows, id => events.push(id));
      try {
        const ids = new Set([...chosen].reverse());
        const handle = () => queue.handleInboundAgentMessages(target, dismiss ? "dismiss" : "accept", ids, () => {});
        expect(await handle()).toBe(eligible);
        expect(await handle()).toBe(false);
        expect(events).toEqual(eligible ? chosen : []);
        expect(queue.getQueuedEntries(target).map(entry => entry.id))
          .toEqual(rows.filter(row => !eligible || !ids.has(row.id)).map(row => row.id));
      } finally {
        queue.close();
      }
    }));
});

it("never crosses a protected row even when it shares the visible sender", async () => {
  const origin = report("middle").messageOrigin!;
  const barriers: Partial<ThreadTurnQueueEntry>[] = [
    { messageOrigin: undefined }, { operatorEdited: true }, { paused: true }, { manualReleaseRequired: true },
    { reviewFix: true }, { delivery: undefined }, { approvalPolicy: "never" }, { executionMode: "default" },
    { messageOrigin: { ...origin, operatorApproved: true } }, { agentMessageOrigins: [origin] },
    { messageOrigin: { ...origin, reviewAutoFix: { reviewId: "review", findingCount: 1 } } },
    { messageOrigin: { ...origin, causalMessagingAmbiguous: true } },
  ];
  for (const action of ["accept", "dismiss"] as const) {
    for (const barrier of barriers) {
      const rows = [report("a"), { ...report("middle"), ...barrier }, report("b")];
      const queue = fixture(rows);
      const before = queue.getQueuedEntries(target);
      try {
        for (const id of ["middle", "b"]) {
          expect(await queue.handleInboundAgentMessages(target, action, new Set(["a", id]), () => {}), JSON.stringify(barrier)).toBe(false);
        }
        expect(queue.getQueuedEntries(target)).toEqual(before);
      } finally {
        queue.close();
      }
    }
  }
});

it("claims the whole selection before reentrant observers and never restores accepted reports on publication failure", async () => {
  const events: string[] = [];
  const queue = fixture([report("a"), report("b")], id => {
    events.push(id);
    if (queue.cancelEntry("b")) events.push("stolen");
    if (id === "a") throw new Error("observer failed");
  });
  try {
    expect(await queue.handleInboundAgentMessages(target, "accept", new Set(["a", "b"]), () => {})).toBe(true);
    expect(events).toEqual(["a", "b"]);
    expect(queue.getQueuedEntries(target)).toEqual([]);
  } finally {
    queue.close();
  }
});
