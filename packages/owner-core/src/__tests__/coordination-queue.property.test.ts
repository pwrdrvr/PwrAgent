import fc from "fast-check";
import { expect, it } from "vitest";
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
