import fc from "fast-check";
import { expect, it } from "vitest";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { ThreadTodoStorage } from "@pwragent/owner-core/thread-todo-storage";
import { rankDreaming, type DreamingObservation } from "@pwragent/owner-core/dreaming-proposals";
import { evaluateStudies } from "@pwragent/owner-core/dreaming-study";
import { builderCards } from "../workflows/dreaming-builders";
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
      const store: Partial<ThreadTodoStorage> = {
        get: () => todo,
        getThreadModelSettings: () => undefined,
        claimDreamingBuilder: () => {
          if (claimed) return false;
          claimed = true;
          return true;
        },
        setStatus: () => todo = { ...todo, status: "done" },
        setError: () => todo,
      };
      function owner() {
        return new ThreadTodoService({ store: store as ThreadTodoStorage, now: clock.now, runners: {
          async startThread({ claimBuilder }) {
            claimBuilder!({ key: projectKey, path: "/project", label: "Project", kind: "directory" });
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

it("requires recurring evidence in the chosen metric, not multiple incidents in a single run", () => {
  const scope = { targetProjectKey: projectKey };
  const unknown = { source: "automation", slug: "poll", at: 1, success: 0, micros: null, tokens: 0 };
  const control = { ...unknown, at: 2, success: 1, micros: 0 };
  const ranked = (rows: DreamingObservation[]) => rankDreaming(rows, scope, () => undefined).proposals;
  expect(ranked([{ ...control, micros: 1_000_000 }, unknown])).toEqual([]);
  expect(ranked([{ ...unknown, retries: 3, errors: 7 }, control])).toEqual([]);
  const repeated = ranked([unknown, { ...control, retries: 1 }, { ...control, at: 3 }]);
  expect(builderCards(repeated, scope)[0]?.evidence.baseline).toMatchObject({
    metric: "failurePct", before: 200 / 3, beforeRuns: 3, beforeSuccessPct: 200 / 3,
  });
});

it("keeps unknown outcomes out of both success rates", () => {
  const scope = { targetProjectKey: projectKey };
  const run = { source: "workflow", slug: "poll", at: 1, success: 0, micros: 500_000, tokens: 0 };
  const unknown = { ...run, at: 2, success: null };
  const { proposals } = rankDreaming([run, unknown], scope, () => undefined);
  const { baseline } = builderCards(proposals, scope)[0]!.evidence;
  expect(baseline).toMatchObject({ metric: "usd", before: 0.5, beforeRuns: 2, beforeSuccessPct: 0 });
  const study = { ...baseline, metric: "failurePct" as const, source: run.source, slug: run.slug,
    before: 100, beforeSuccessPct: 0, startedAt: 3, id: "study" };
  const sample = [{ ...run, at: 4 }, { ...unknown, at: 5 }];
  expect(evaluateStudies([study], sample, 6)).toMatchObject([{ status: "collecting", afterRuns: 1, after: 100 }]);
});

it("uses priced completions for both cost means and every outcome for success rates", () => {
  const scope = { targetProjectKey: projectKey };
  const priced = { source: "automation", slug: "poll", at: 1, success: 1, micros: 1_000_000, tokens: 0 };
  const failed = { ...priced, success: 0, micros: null };
  const { proposals } = rankDreaming([priced, failed, priced], scope, () => undefined);
  const { baseline } = builderCards(proposals, scope)[0]!.evidence;
  expect(baseline).toMatchObject({ metric: "usd", before: 1, beforeRuns: 2, beforeSuccessPct: 200 / 3 });
  const study = { ...baseline, metric: "usd" as const, source: priced.source, slug: priced.slug, startedAt: 2, id: "study" };
  const after = { ...priced, at: 3 };
  expect(evaluateStudies([study], [after, after], 4)).toMatchObject([{ status: "unchanged", after: 1 }]);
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

it("leaves ordinary human-readable keys eligible for normal dispatch", () => {
  const card = { ...proposal, key: "dream-build-docs" };
  expect(hydrateLocalTodosAsDeliveryLoopItems({ projectKey, todos: [card], persistedIssues: [] })).toHaveLength(1);
});

it("advertises the same full-access requirement as the preview handler", async () => {
  const { scriptOperationAllowed } = await import("../scripts/script-access");
  expect(scriptOperationAllowed("dreaming_preview", "default")).toBe(false);
  expect(scriptOperationAllowed("dreaming_preview", "full-access")).toBe(true);
});

it("reports incomplete attribution and never merges two repositories into one procedure", () => {
  const rows = [observation(0, 2), observation(1, 2)];
  expect(rankDreaming(rows, {}, () => undefined)).toEqual({ proposals: [], sampled: true });
  expect(rankDreaming(rows, {}, (_, id) => "directory:/" + id).proposals).toEqual([]);
});

it("keeps targeted profile feedback separate from a project repair with the same slug", () => {
  const local = [observation(0, 2), observation(1, 2)];
  const profile = local.map(row => ({ ...row, backend: null, threadId: null }));
  const { key } = rankDreaming(local, { projectKey }, () => projectKey).proposals[0]!;
  const { proposals } = rankDreaming([...profile, ...local], { targetProjectKey: projectKey },
    () => projectKey, () => new Map([[key, { status: "done" }]]));
  expect(proposals).toHaveLength(1);
  expect(proposals[0]).toMatchObject({ status: "new", runs: 2, targetProjectKey: projectKey });
  expect(proposals[0]?.key).not.toBe(key);
});

it("keeps the ninth proposal visible behind eight dismissed repairs", () => {
  const rows = Array.from({ length: 18 }, (_, i) => ({ ...observation(i, 2), slug: "test-" + Math.floor(i / 2) }));
  const { proposals, sampled } = rankDreaming(rows, {}, () => projectKey,
    keys => new Map(keys.slice(0, 8).map(key => [key, { status: "dismissed" }])));
  expect(sampled).toBe(true);
  expect(proposals[0]).toMatchObject({ slug: "test-8", status: "new" });
});
