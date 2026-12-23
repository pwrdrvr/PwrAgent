import fc from "fast-check";
import { expect, it } from "vitest";
import { ClaudeBackend } from "../claude/claude-backend";
import type { ClaudeSession, ClaudeSessionStore } from "../claude/claude-session-store";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

type Step = {
  action: "select" | "recover" | "failSave" | "restore" | "delete";
  thread: number;
  viewers: number;
};

// Each thread starts with a missing upstream session. Only a committed
// recovery removes its resume target. Other windows may reopen it mid-save.
async function replay(steps: Step[], scheduler?: fc.Scheduler) {
  const clock = createSimulatedClock();
  const seam = async (label: string) => {
    if (scheduler) await scheduler.schedule(Promise.resolve(), label);
  };
  const counts = { metadata: 0, environments: 0, lookups: 0 };
  const recovered = new Set<string>();
  const restored = new Set<string>();
  let failSave = false;
  const store = {
    saveAllUnsaved: async () => [],
    async read(id: string) {
      counts.metadata++;
      await seam("metadata " + id);
      return { thread: { id }, sdkSessionId: recovered.has(id) ? undefined : id };
    },
    async withMetadataMutation<T>(_id: string, work: () => Promise<T>) {
      await seam("enter mutation");
      return await work();
    },
    async save(session: ClaudeSession) {
      await seam("commit");
      if (failSave) throw new Error("save failed");
      expect(session.sdkSessionId).toBeUndefined();
      recovered.add(session.thread.id);
    },
  } as unknown as ClaudeSessionStore;
  const backend = new ClaudeBackend({
    store,
    resolveEnv: async () => {
      counts.environments++;
      await seam("environment");
      return { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
    },
    getSessionInfo: async (id) => {
      counts.lookups++;
      await seam("SDK " + id);
      return restored.has(id) ? { sessionId: id } as never : undefined;
    },
    getSessionMessages: async () => [],
    getSubagentMessages: async () => [],
    emit: async () => {},
    request: async () => ({}),
    cancelRequest: async () => {},
  });
  const replaced = new Set<string>();
  try {
    for (const { action, thread, viewers } of steps) {
      const id = String(thread);
      if (action === "restore") restored.add(id);
      if (action === "delete") restored.delete(id);
      const missing = !replaced.has(id) && !restored.has(id);
      const recovering = missing && (action === "recover" || action === "failSave");
      failSave = action === "failSave";
      const before = counts.lookups;
      // Race an earlier selection against the recovering window. It can
      // still see the old target, but cannot unlock before a durable save.
      const earlier = recovering && scheduler ? backend.isResumeSessionMissing(id).then((gone) => {
        expect(gone || recovered.has(id)).toBe(true);
      }) : undefined;
      if (recovering && !failSave) replaced.add(id);
      const reopen = async () => {
        if (earlier) await seam("begin recovery");
        const recovery = recovering
          ? backend.continueInNewSession(id).then(() => "saved", (error: Error) => error.message)
          : undefined;
        const checks = Array.from({ length: viewers }, () => backend.isResumeSessionMissing(id));
        return await Promise.all([recovery, Promise.all(checks), earlier] as const);
      };
      const work = reopen();
      if (scheduler) {
        let done = false;
        void work.then(() => { done = true; }, () => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
      }
      const [result, answers] = await work;
      expect(result).toBe(recovering ? failSave ? "save failed" : "saved" : undefined);
      expect(answers).toEqual(Array(viewers).fill(missing && !replaced.has(id)));
      // At most one shared selection lookup, plus the recovery's own check
      // and the optional earlier visit.
      expect(counts.lookups - before).toBeLessThanOrEqual(1 + Number(recovering) + Number(Boolean(earlier)));
    }
    return counts;
  } finally {
    clock.restore();
    await backend.close();
  }
}

it("keeps the editor blocked when a concurrent recovery fails to save", async () => {
  await replay([{ action: "failSave", thread: 0, viewers: 1 }]);
});

it("shares overlapping reads but rechecks the same thread on a later visit", async () => {
  expect(await replay([
    { action: "select", thread: 0, viewers: 2 },
    { action: "restore", thread: 0, viewers: 1 },
  ])).toEqual({ metadata: 3, environments: 2, lookups: 2 });
});

it("agrees with committed recovery across concurrent selections and upstream changes", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.record({
    action: fc.constantFrom<Step["action"]>("select", "recover", "failSave", "restore", "delete"),
    thread: fc.integer({ min: 0, max: 2 }),
    viewers: fc.integer({ min: 1, max: 6 }),
  }), { minLength: 1, maxLength: 8, size: "max" }), async (scheduler, steps) => {
    await replay(steps, scheduler);
  }), { numRuns: dstRunCount(10) });
});
