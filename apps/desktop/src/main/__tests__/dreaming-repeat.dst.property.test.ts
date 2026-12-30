import fc from "fast-check";
import { expect, it } from "vitest";
import { dreamingBatch } from "../workflows/dreaming-corrections";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

it("counts only successful reads on their side of adoption despite reordered completions, failures and duplicate events", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.constantFrom("before", "after", "both", "failed"),
    { minLength: 1, maxLength: 12 }), fc.boolean(), async (scheduler, steps, dismissed) => {
    const clock = createSimulatedClock();
    try {
      const now = clock.now();
      const at = now - 100;
      const events = [...steps, "after"];
      const threads = events.map((_, i) => ({ backend: "codex", threadId: String(i) }));
      let calls = 0;
      let batches = 0;
      const ledger = {
        correctionSources: () => ({ threads: [...threads, ...threads], reviews: [] }),
        correctionOutcomes: (keys: string[]) => {
          batches++;
          return keys.map(key => ({ key, at, todoId: "first", status: dismissed ? "dismissed" : "adopted" }));
        },
      } as unknown as Parameters<typeof dreamingBatch>[1];
      const host = {
        getCachedThreadSummary: () => ({ linkedDirectories: [], projectKey: "p" }),
        readDreamingEntries: async ({ threadId }: { threadId: string }) => {
          calls++;
          const event = await scheduler.schedule(Promise.resolve(events[Number(threadId)]), "read " + threadId);
          if (event === "failed") throw new Error("Missing");
          const entries = [];
          if (event !== "after") entries.push({ type: "message", role: "assistant", id: "before", createdAt: at - 1 });
          if (event !== "before") entries.push(
            { type: "message", role: "assistant", id: "reply", createdAt: now - 1 },
            { type: "message", role: "user", id: "redirect", createdAt: now, text: "Prefer pnpm." },
          );
          return [...entries, ...entries];
        },
      } as unknown as Parameters<typeof dreamingBatch>[0];
      let done = false;
      const pending = dreamingBatch(host, ledger, now, new AbortController().signal, []).finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done);
      const result = await pending;
      expect({ calls, batches }).toEqual({ calls: threads.length, batches: 1 });
      expect(result.inputs).toEqual([]);
      expect(result.repeats).toHaveLength(dismissed ? 0 : 1);
      if (dismissed) return;
      const pre = events.filter(x => x === "before" || x === "both").length;
      const post = events.filter(x => x === "after" || x === "both").length;
      const [card] = result.repeats;
      expect(card!.detail).toContain(pre ? "Before 0 corrections / " + pre + " thread" : "baseline unavailable");
      expect(card!.detail).toContain("After " + post + (post === 1 ? " correction" : " corrections") + " / " + post + " thread");
      expect(card!.detail.includes("Partial sample")).toBe(events.includes("failed"));
      expect(card!.citations).toHaveLength(Math.min(post, 4));
      expect(card!.action).toBeNull();
    } finally {
      clock.restore();
    }
  }), { numRuns: dstRunCount(8) });
});
