import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { ThreadTurnQueue, type ThreadTurnQueueEntry, type ThreadTurnQueueLifecycleEvent } from "../thread-turn-queue";

const thread = { backend: "acp:antigravity", threadId: "parent" } as const;
const wake = (text: string) => ({
  ...thread, origin: "automation" as const, messageOrigin: { kind: "pwragent" as const, dependencyId: text },
  input: [{ type: "text" as const, text }],
});

async function flush() {
  for (let step = 0; step < 3; step++) await new Promise<void>((resolve) => setImmediate(resolve));
}

type Member = "live" | "stale" | "cancel" | "plain";
async function replay(members: Member[], restart: boolean) {
  const events: ThreadTurnQueueLifecycleEvent[] = [];
  const sent: ThreadTurnQueueEntry[] = [];
  let active = true;
  const create = () => new ThreadTurnQueue({
    isThreadActive: () => active, canSteerThread: () => false,
    startTurn: async (entry) => {
      sent.push(entry);
      return { ...thread, turnId: "next" };
    },
    onLifecycle: (event) => { events.push(event); },
  });
  let queue = create();
  try {
    const expected: string[] = [];
    const withdrawn: string[] = [];
    let fresh = true;
    const lastRead = members.findLastIndex((member) => member === "live" || member === "stale");
    for (const [index, member] of members.entries()) {
      const result = await queue.submitSteer(wake(String(index)), member === "plain" ? {} : {
        guard: {
          prepare: async () => {
            // A later member's stack read invalidates an earlier green.
            if (index === lastRead) {
              await new Promise<void>((resolve) => setImmediate(resolve));
              fresh = false;
            }
            return true;
          },
          current: () => member !== "stale" || fresh,
        },
      });
      const id = result.entry.id;
      if (member === "cancel") queue.cancelEntry(id);
      else if (member === "plain" || (member === "live" && !restart)) expected.push(id);
      else withdrawn.push(id);
    }
    await flush();
    expect(sent).toHaveLength(0);
    if (restart) {
      const saved = structuredClone(queue.getAllQueuedEntries());
      queue.close();
      queue = create();
      queue.restoreQueued(saved);
    }
    active = false;
    await queue.releaseThread(thread);
    await flush();
    expect(sent.flatMap((entry) => entry.deliveredEntryIds ?? [entry.id])).toEqual(expected);
    expect(sent.length).toBe(expected.length ? 1 : 0);
    expect(events.flatMap((event) => event.type === "started" ? [event.entry.id] : [])).toEqual(expected);
    expect(events.flatMap((event) => event.type === "cancelled" && event.recheck ? [event.entry.id] : [])).toEqual(withdrawn);
    expect(queue.getAllQueuedEntries()).toHaveLength(0);
  } finally {
    queue.close();
  }
}

it("drops an earlier green invalidated by the last stack read", () => replay(["stale", "live"], false));
it("keeps the remaining wakes together when a non-steerable parent goes idle", () =>
  replay(["stale", "live", "cancel", "plain", "live"], false));
it("withdraws saved claims whose guards were lost on restart", () => replay(["live", "plain", "live"], true));
it("delivers exactly the current members and reports each withdrawal once", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.constantFrom<Member>("live", "stale", "cancel", "plain"), { minLength: 1, maxLength: 15 }),
    fc.boolean(), replay,
  ), { numRuns: 10 });
});

it("copies at most one delivery window per dispatch", async () => {
  const count = 80;
  let starts = 0;
  let active = true;
  const queue = new ThreadTurnQueue({
    isThreadActive: () => active,
    startTurn: async () => ({ ...thread, turnId: String(++starts) }),
  });
  try {
    for (let i = 0; i < count; i++) await queue.submitSteer(wake(String(i)));
    const fifo = [...queue["queuedEntries"].values()][0]!;
    const slices = vi.spyOn(fifo.entries, "slice");
    active = false;
    for (let i = 0; i < count / 20; i++) {
      await queue.releaseThread({ ...thread, ...(i ? { turnId: String(i), status: "completed" as const } : {}) });
      await flush();
    }
    expect(starts).toBe(count / 20);
    const copied = slices.mock.results.reduce((sum, result) => sum + result.value.length, 0);
    expect(copied).toBeLessThanOrEqual(count);
  } finally {
    queue.close();
  }
});
