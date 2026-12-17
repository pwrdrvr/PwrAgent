import fc from "fast-check";
import { expect, it } from "vitest";
import { ProviderConcurrencyScheduler, getWaitStateForEntry } from "../provider-concurrency-scheduler";
import { ThreadTurnQueue, type ThreadTurnQueueEntry } from "../thread-turn-queue";

const target = { backend: "codex" as const, threadId: "recipient" };
const sender = { ...target, threadId: "coordinator" };
const input = (text: string) => [{ type: "text" as const, text }];
const message = (id: string, sourceThread = sender) => ({
  ...target, id, origin: "manual" as const, input: input(id),
  messageOrigin: { kind: "agent" as const, sourceThread },
});

it("keeps the replacement ahead of later operator work if an earlier row leaves during cancellation", async () => {
  const queue = new ThreadTurnQueue({
    isThreadActive: () => true, startTurn: async () => ({ ...target, turnId: "unexpected" }),
    onLifecycle: event => {
      if (event.type === "cancelled" && event.entry.id === "guide") queue.cancelEntry("earlier");
    },
  });
  try {
    await queue.submit({ ...target, id: "earlier", origin: "manual", input: input("earlier") });
    await queue.submitSteer(message("guide"));
    await queue.submit({ ...target, id: "later", origin: "manual", input: input("later") });
    await queue.replaceQueuedAgentInput("guide", input("updated"), sender);
    expect(queue.getQueuedEntries(target).map(row => row.input)).toEqual([input("updated"), input("later")]);
  } finally { queue.close(); }
});

it("an operator edit revokes sender access even with a previously issued ID", async () => {
  const queue = new ThreadTurnQueue({ isThreadActive: () => true, startTurn: async () => ({ ...target, turnId: "unexpected" }) });
  try {
    await queue.submitSteer(message("guide"));
    queue.updateQueuedEntryInput("guide", input("operator edit"));
    expect(await queue.replaceQueuedAgentInput("guide", input("updated"), sender)).toBeUndefined();
    expect(queue.getQueuedEntries(target)[0]!.input).toEqual(input("operator edit"));
  } finally { queue.close(); }
});

it("dispatch claims either the original group or its single replacement, never both", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), async scheduler => {
    const delivered: ThreadTurnQueueEntry[] = [];
    const queue = new ThreadTurnQueue({
      now: () => 10,
      isThreadActive: () => true,
      canSteerThread: () => true,
      prepareSteer: async () => {
        await scheduler.schedule(Promise.resolve(), "capability");
        return async entry => {
          delivered.push(entry);
          await scheduler.schedule(Promise.resolve(), "acknowledgement");
          return { ...target, turnId: "active" };
        };
      },
      startTurn: async () => { throw new Error("Expected a steer"); },
    });
    try {
      const resume = queue.suspendDispatch(target);
      await queue.submitSteer(message("first"));
      await queue.submitSteer(message("peer", { ...sender, threadId: "peer" }));
      await queue.submitSteer(message("guide"));
      await queue.submitSteer(message("last"));
      const edit = scheduler.schedule(Promise.resolve(), "replace")
        .then(() => queue.replaceQueuedAgentInput("guide", input("updated"), sender));
      resume();
      for (let step = 0; step < 16; step++) {
        await new Promise<void>(resolve => setImmediate(resolve));
        if (!scheduler.count()) break;
        await scheduler.waitOne();
      }
      const updated = await edit;
      expect(delivered).toHaveLength(1);
      expect(delivered[0]!.deliveredEntryIds).toEqual(["first", "peer", updated?.id ?? "guide", "last"]);
      expect(delivered[0]!.agentMessages!.map(part => [part.origin!.sourceThread!.threadId, part.input])).toEqual([
        ["coordinator", input("first")], ["peer", input("peer")],
        ["coordinator", input(updated ? "updated" : "guide")], ["coordinator", input("last")],
      ]);
      expect(queue.getQueuedEntries(target)).toEqual([]);
      expect(await queue.replaceQueuedAgentInput("guide", input("stale"), sender)).toBeUndefined();
    } finally { queue.close(); }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 10) });
});

it("reports the operator between two agents even when the first agent can steer", async () => {
  const queue = new ThreadTurnQueue({
    isThreadActive: () => true, hasActiveTurn: () => true, canSteerThread: () => true,
    startTurn: async () => { throw new Error("Still busy"); },
  });
  try {
    await queue.submitSteer(message("first"));
    await queue.submit({ ...target, id: "operator", origin: "manual", input: input("operator") });
    const last = await queue.submitSteer(message("last"));
    expect(queue.queueReceipt(last.entry)).toEqual({ queueEntryId: "last", position: 3, queueBlocker: "earlier_turn" });
    expect(queue.pendingAgentMessages(target, sender).map(row => row.queueBlocker)).toEqual([undefined, "earlier_turn"]);
  } finally { queue.close(); }
});

it("counts a hidden activation only in the FIFO even when it is also paused", async () => {
  const queue = new ThreadTurnQueue({
    isThreadActive: () => true,
    startTurn: async () => { throw new Error("Still busy"); },
  });
  try {
    const id = "codex-goal:activate";
    await queue.submit({ ...target, id, origin: "manual", input: [] });
    const first = await queue.submitSteer(message("first"));
    const check = () => {
      expect(queue.queueReceipt(first.entry)).toMatchObject({ position: 2, sendPosition: 1 });
      expect(queue.pendingAgentMessages(target, sender)[0]).toMatchObject({ position: 2, sendPosition: 1 });
    };
    check();
    await queue.submitSteer(message("second"));
    await queue.setEntryPaused(id, true);
    check();
    await queue.setEntryPaused(id, false);
    check();
    queue.cancelEntry(id);
    expect(queue.queueReceipt(first.entry)).toEqual({ queueEntryId: "first", position: 1 });
  } finally { queue.close(); }
});

it.each([false, true])("a fresh monitor slot separates guidance from the first delivery (monitor first=%s)", async (monitorFirst) => {
  let busy = true;
  const sent: string[] = [];
  const queue = new ThreadTurnQueue({
    isThreadActive: () => busy, hasActiveTurn: () => busy,
    needsFreshDispatchSlot: entry => entry.id === "monitor",
    startTurn: async entry => {
      sent.push(...(entry.deliveredEntryIds ?? [entry.id]));
      return { ...target, turnId: "next" };
    },
  });
  try {
    if (!monitorFirst) await queue.submitSteer(message("first"));
    await queue.submitSteer({ ...message("monitor"), messageOrigin: { kind: "pwragent" } });
    const last = await queue.submitSteer(message("last"));
    const receipt = queue.queueReceipt(last.entry);
    const pending = queue.pendingAgentMessages(target, sender);
    busy = false;
    await queue.releaseThread({ ...target, status: "turn/completed" });
    expect(sent).toEqual([monitorFirst ? "monitor" : "first"]);
    expect(receipt.queueBlocker).toBe("earlier_turn");
    expect(pending.at(-1)?.queueBlocker).toBe("earlier_turn");
  } finally { queue.close(); }
});

it("evaluates the active turn once per pending-message read, including a shared delivery", async () => {
  let checks = 0;
  const queue = new ThreadTurnQueue({
    isThreadActive: () => true, hasActiveTurn: () => true, canSteerThread: () => { checks++; return false; },
    startTurn: async () => { throw new Error("Still busy"); },
  });
  try {
    for (const id of ["one", "two", "three"]) await queue.submitSteer(message(id));
    checks = 0;
    expect(queue.pendingAgentMessages(target, sender).map(row => row.queueBlocker))
      .toEqual(["active_turn", "active_turn", "active_turn"]);
    expect(checks).toBe(1);
  } finally { queue.close(); }
});

it("preserves the provider slot order on replacement and clears the blocker as soon as capacity opens", async () => {
  const slots = new ProviderConcurrencyScheduler();
  slots.setCap("codex", 1);
  slots.markInFlight("codex", "busy");
  const queue = new ThreadTurnQueue({
    providerConcurrency: slots,
    startTurn: async entry => ({ ...target, turnId: entry.id }),
  });
  try {
    await queue.submitSteer(message("first"));
    await queue.submitSteer({ ...message("second"), threadId: "other" });
    const replacement = await queue.replaceQueuedAgentInput("first", input("revised"), sender);
    expect(slots.listWaitingForProvider("codex").map(entry => entry.id)).toEqual([replacement!.id, "second"]);
    expect(queue.pendingAgentMessages(target, sender)[0]!.queueBlocker).toBe("provider_capacity");
    expect(slots.releaseSlot("codex", "busy", "completed").map(entry => entry.id)).toEqual([replacement!.id]);
    expect(queue.queueReceipt(replacement!).queueBlocker).toBeUndefined();
    expect(queue.pendingAgentMessages(target, sender)[0]!.queueBlocker).toBeUndefined();
  } finally { queue.close(); }
});

it("reads each provider wait once across queue lookups for the same scheduler snapshot", () => {
  let visits = 0;
  const waiting = ["a", "b", "c"].map((id, enqueuedSeq) => ({
    get id() { visits++; return id; },
    provider: "codex" as const, tier: "background" as const, enqueuedSeq, threadKey: id,
  }));
  const state = {
    ...new ProviderConcurrencyScheduler().getState(),
    waitQueueByProvider: new Map([["codex" as const, waiting]]),
  };
  const positions = ["other", "c", "another", "b"].map(id => getWaitStateForEntry(state, id)?.position);
  expect(positions).toEqual([undefined, 3, undefined, 2]);
  expect(visits).toBeLessThanOrEqual(waiting.length);
});

it("does not let a sender inherit operator approval when it omits the new origin", async () => {
  const queue = new ThreadTurnQueue({
    isThreadActive: () => true, startTurn: async () => { throw new Error("Still busy"); },
  });
  try {
    const approved = message("approved");
    await queue.submitSteer({ ...approved, messageOrigin: { ...approved.messageOrigin, operatorApproved: true } });
    expect(queue.pendingAgentMessages(target, sender)).toEqual([]);
    expect(await queue.replaceQueuedAgentInput("approved", input("different"), sender)).toBeUndefined();
    expect(queue.getQueuedEntries(target)[0]!.input).toEqual(input("approved"));
  } finally { queue.close(); }
});

it("drops a stale capacity blocker between scheduler admission and dispatch", async () => {
  const slots = new ProviderConcurrencyScheduler();
  slots.setCap("codex", 1);
  slots.markInFlight("codex", "busy");
  const queue = new ThreadTurnQueue({
    providerConcurrency: slots,
    startTurn: async entry => ({ ...target, turnId: entry.id }),
  });
  try {
    const result = await queue.submitSteer(message("waiting"));
    expect(queue.queueReceipt(result.entry).queueBlocker).toBe("provider_capacity");
    slots.releaseSlot("codex", "busy", "completed");
    expect(queue.pendingAgentMessages(target, sender)[0]!.queueBlocker).toBeUndefined();
  } finally { queue.close(); }
});

it("closing during retirement leaves no provider waiter for an unadmitted replacement", async () => {
  const slots = new ProviderConcurrencyScheduler();
  slots.setCap("codex", 1);
  slots.markInFlight("codex", "busy");
  const queue = new ThreadTurnQueue({
    providerConcurrency: slots,
    onLifecycle: event => { if (event.type === "cancelled") queue.close(); },
    startTurn: async entry => ({ ...target, turnId: entry.id }),
  });
  try {
    await queue.submitSteer(message("waiting"));
    expect(await queue.replaceQueuedAgentInput("waiting", input("updated"), sender)).toBeUndefined();
    expect(slots.listWaitingForProvider("codex")).toEqual([]);
  } finally { queue.close(); }
});
