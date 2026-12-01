import fc from "fast-check";
import { expect, it } from "vitest";
import { ThreadTurnQueue, ThreadTurnQueueDispatchDeferred } from "../thread-turn-queue";

async function replayCancelledPausedEntries(count: number, cancelCount: number) {
  const owner = { backend: "acp:antigravity" as const, threadId: "quota-race" };
  const input = [{ type: "text" as const, text: "Run this task" }];
  let notifyEntered!: () => void;
  let resumeDispatch!: () => void;
  const entered = new Promise<void>((resolve) => { notifyEntered = resolve; });
  const firstAttempt = new Promise<void>((resolve) => { resumeDispatch = resolve; });
  let held = false;
  let attempts = 0;
  const queue = new ThreadTurnQueue({
    isQuotaHeld: () => held,
    startTurn: async (entry) => {
      if (++attempts === 1) {
        notifyEntered();
        await firstAttempt;
        throw new ThreadTurnQueueDispatchDeferred(1000);
      }
      return { ...entry, turnId: "retried" };
    },
  });
  try {
    const paused = Array.from({ length: count }, (_, index) => ({
      ...owner, id: `paused-${index}`, createdAt: index, input, origin: "manual" as const, paused: true,
    }));
    queue.restoreQueued(paused);
    const admission = queue.submitSteer({ ...owner, id: "racing", input, origin: "automation" });
    await entered;
    for (const entry of paused.slice(0, cancelCount)) queue.cancelEntry(entry.id);
    held = true;
    resumeDispatch();
    expect(await admission).toMatchObject({ status: "queued", entry: { id: "racing", manualReleaseRequired: true } });
    expect(queue.getQueuedEntries(owner).map(({ id }) => id)).toEqual([
      "racing", ...paused.slice(cancelCount).map(({ id }) => id),
    ]);
    expect(await queue.releaseEntryWithDisposition("racing")).toMatchObject({ disposition: "busy" });
    held = false;
    expect(await queue.releaseEntryWithDisposition("racing")).toMatchObject({ disposition: "started", turnId: "retried" });
  } finally {
    queue.close();
  }
}

it("keeps a quota-deferred steer after the last paused message is cancelled", async () => {
  await replayCancelledPausedEntries(1, 1);
});

it("retains deferred admission across cancellations before provider dispatch", async () => {
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 20 }),
    fc.nat(20),
    (count, cancelled) => replayCancelledPausedEntries(count, Math.min(count, cancelled)),
  ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("latches only waiting entries that draw from the exhausted pool", async () => {
  const owner = { backend: "acp:antigravity" as const, threadId: "mixed-models" };
  const queue = new ThreadTurnQueue({
    isQuotaHeld: (_backend, entry) => entry.model === "gemini-4-neon",
    startTurn: async (entry) => ({ ...entry, turnId: "turn" }),
  });
  const waiting = (model: string, id: string) => ({
    ...owner, input: [{ type: "text" as const, text: "run" }], id, model, origin: "manual" as const, createdAt: 1,
  });
  try {
    queue.restoreQueued([waiting("gemini-4-neon", "1"), waiting("claude-opus-5-5", "2")]);
    await queue.holdBackendForQuota(owner.backend);
    await queue.submit(waiting("claude-sonnet-5-5", "3"));
    expect(queue.getQueuedEntries(owner).map(entry => Boolean(entry.manualReleaseRequired))).toEqual([true, false, false]);
  } finally {
    queue.close();
  }
});
