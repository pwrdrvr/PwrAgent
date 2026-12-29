import fc from "fast-check";
import { expect, it } from "vitest";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { ThreadTodoStorage } from "@pwragent/owner-core/thread-todo-storage";
import { rankDreaming, type DreamingObservation } from "@pwragent/owner-core/dreaming-proposals";
import { hydrateLocalTodosAsDeliveryLoopItems } from "../factory/factory-tracker-local";
import { ThreadTodoService, type ThreadTodoActionRunners } from "../thread-todos/thread-todo-service";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const projectKey = "directory:/project";
const proposal: ThreadTodo = {
  id: "repair", key: "dream-build-" + "a".repeat(64), kind: "handoff", status: "open", title: "Fix",
  backend: "codex", threadId: "owner", createdAt: 1, updatedAt: 1,
  targetProject: { key: projectKey, path: "/project", label: "Project" },
  action: { type: "start_thread", workMode: "worktree", executionMode: "default", prompt: "Fix" },
};

it("never lists operator-only repairs as Factory backlog, including after replay", () => {
  expect(hydrateLocalTodosAsDeliveryLoopItems({ projectKey, todos: [proposal], persistedIssues: [] })).toEqual([]);
});

it("starts at most once across duplicate clicks, owner restart, clock jumps and a lost acknowledgement", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.integer({ min: -60, max: 60 }),
    async (scheduler, lost, delta) => {
      const clock = createSimulatedClock();
      let todo = proposal;
      let claimed = false;
      let launches = 0;
      const store = {
        get: () => todo,
        getThreadModelSettings: () => undefined,
        claimDreamingBuilder: () => {
          if (claimed) return false;
          claimed = true;
          return true;
        },
        setStatus: () => todo = { ...todo, status: "done" },
        setError: () => todo,
      } as ThreadTodoStorage;
      function owner() {
        return new ThreadTodoService({ store, now: clock.now, runners: {
          async startThread() {
            launches++;
            await scheduler.schedule(Promise.resolve(), "start receipt");
            if (lost) throw new Error("acknowledgement lost");
            return { backend: "codex", threadId: "child" };
          },
        } as ThreadTodoActionRunners });
      }
      try {
        const first = owner();
        let done = false;
        const calls = [first, first, owner()].map(async service => {
          await scheduler.schedule(Promise.resolve(), "operator click");
          clock.jump(delta);
          return service.runAction(todo.id);
        });
        const settled = Promise.allSettled(calls).then(() => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
        await settled;
        const replay = owner().runAction(todo.id);
        let finished = false;
        const retry = Promise.allSettled([replay]).then(([result]) => { finished = true; return result; });
        await drainSchedulerUntil(scheduler, () => finished);
        expect((await retry).status).toBe("rejected");
        expect({ launches, status: todo.status }).toEqual({ launches: 1, status: lost ? "open" : "done" });
      } finally {
        clock.restore();
      }
    }), { numRuns: dstRunCount(8) });
});

function observation(i: number, threads: number): DreamingObservation {
  return { source: "tool", slug: "pnpm-test", backend: "codex", threadId: String(i % threads),
    at: i, tokens: 20, micros: 0, success: 0, retries: 1 };
}

it("visits each owner thread once and rejects cross-project recurrence regardless of order", () => {
  fc.assert(fc.property(fc.array(fc.integer({ min: 0, max: 15 }), { minLength: 2, maxLength: 50, size: "max" }), ids => {
    const rows = ids.map(i => observation(i, 16));
    const calls: string[] = [];
    const resolve = (_: string, thread: string) => {
      calls.push(thread);
      return Number(thread) % 2 ? "directory:/other" : projectKey;
    };
    const result = rankDreaming(rows, { projectKey }, resolve);
    const own = ids.filter(i => i % 2 === 0);
    expect(calls.length).toBe(new Set(ids).size);
    expect(result.proposals.map(p => p.runs)).toEqual(own.length < 2 ? [] : [own.length]);
    expect(rankDreaming(rows.reverse(), { projectKey }, resolve)).toEqual(result);
  }), { numRuns: dstRunCount(12) });
});

it("bounds distinct thread reads and flags partial coverage", () => {
  let reads = 0;
  const result = rankDreaming(Array.from({ length: 256 }, (_, i) => observation(i, 256)), {}, () => {
    reads++;
    return projectKey;
  });
  expect({ reads, sampled: result.sampled, runs: result.proposals[0]?.runs }).toEqual({
    reads: 128, sampled: true, runs: 128,
  });
});

it("separates the evidence origin from a selected repair destination, even when names coincide", () => {
  const linked = [observation(0, 2), observation(1, 2)];
  const unassigned = linked.map(({ backend: _backend, threadId: _threadId, ...rest }) => rest);
  const evidence = [...linked, ...unassigned];
  const resolve = () => projectKey;
  const own = rankDreaming(evidence, { projectKey }, resolve).proposals[0]!;
  const target = rankDreaming(evidence, { targetProjectKey: projectKey }, resolve).proposals[0]!;
  const global = rankDreaming(evidence, {}, resolve);
  expect(target.key).not.toBe(own.key);
  expect(target).toMatchObject({ targetProjectKey: projectKey, runs: 2, threads: 0 });
  expect(target.projectKey).toBeUndefined();
  expect(own).toMatchObject({ projectKey, runs: 2, threads: 2 });
  expect(global.proposals).toContainEqual(own);
  expect(global.proposals.map(p => p.key)).not.toContain(target.key);
  expect(target.detail).not.toContain("$0.00");
});

it("does not convert a partial or unknown thread identity into assignable profile evidence", () => {
  const rows = [observation(0, 2), observation(1, 2)];
  for (const invalid of [rows, rows.map(row => ({ ...row, threadId: null })), rows.map(row => ({ ...row, backend: null }))]) {
    expect(rankDreaming(invalid, { targetProjectKey: projectKey }, () => undefined))
      .toEqual({ proposals: [], sampled: true });
  }
});
