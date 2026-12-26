import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MERGE_BUILD_READ_CACHE_TTL_MS,
  MergeBuildReadCache,
  readMergeBuild,
  readMergeBuildWorkflowDetails,
  type MergeBuildGet,
  type MergeBuildTarget,
} from "../app-server/thread-dependency-merge-builds";
import { queuedBuild } from "./fixtures/merge-build-queued";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const sha = "a".repeat(40);
const target: MergeBuildTarget = {
  repository: { provider: "github", host: "github.com", owner: "example", repo: "app" },
  mergeCommitSha: sha, mergedAt: 0,
};
const { ci, assets, checks } = queuedBuild(sha);
const runsPath = `repos/example/app/actions/runs?head_sha=${sha}&per_page=100`;
const passing = { ...ci, conclusion: "success" };
const active = { ...assets, run_attempt: 2, status: "in_progress", conclusion: null };

function read(runs: unknown[]) {
  return readMergeBuild(async (_repo, path) => {
    if (path.includes("/check-runs?")) return { check_runs: checks };
    if (path === runsPath) return { workflow_runs: runs };
    if (path.includes("/status?")) return { statuses: [] };
    throw new Error(path);
  }, target, 120_000);
}

describe("merge build reruns", () => {
  it("keeps a sibling rerun open while checks still show its previous success", async () => {
    expect((await read([passing, active, assets])).status).toBe("running");
    expect((await read([passing, { ...active, status: "completed", conclusion: "failure" }])).conclusion).toBe("failure");
    expect((await read([passing, { ...active, id: 200, check_suite_id: 999 }])).conclusion).toBe("success");
  });

  it("rejects an unorderable attempt alongside an old completed attempt in either order", async () => {
    const ambiguous = { ...ci, run_attempt: null, status: "queued", conclusion: null };
    for (const runs of [[ci, ambiguous], [ambiguous, ci]]) {
      await expect(read(runs)).rejects.toThrow(/GitHub Actions/);
    }
    expect((await read([passing, { ...ambiguous, id: 200, check_suite_id: 999 }])).conclusion).toBe("success");
  });

  it("refreshes staggered enrichment data once when new check pages arrive", async () => {
    await replay("cached", 4, 10_000);
  });

  it("never joins an older in-flight listing to resolve a rerun", async () => {
    await replay("in-flight", 4, 0);
  });

  it("orders workflow evidence after the checks it resolves despite overlapping reads and clock jumps", async () => {
    await fc.assert(fc.asyncProperty(
      fc.scheduler(), fc.constantFrom("cached" as const, "in-flight" as const),
      fc.integer({ min: 1, max: 8 }), fc.constantFrom(-1, 0, 1, 10_000, 54_999),
      async (scheduler, mode, watchers, delay) => {
        let done = false;
        const result = replay(mode, watchers, delay, scheduler).finally(() => { done = true; });
        await Promise.all([result, drainSchedulerUntil(scheduler, () => done)]);
      },
    ), { numRuns: dstRunCount(10) });
  });
});

// A watch reports a real job failure. Its metadata request may still be
// running when another watch sees the rerun. Only the later Actions read
// knows that attempt 2 is active. Both requests may finish in either order.
async function replay(mode: "cached" | "in-flight", watchers: number, delay: number, scheduler?: fc.Scheduler) {
  const clock = createSimulatedClock();
  const old = Promise.withResolvers<void>();
  try {
    let pages = 0;
    let listings = 0;
    const fetch: MergeBuildGet = async (_repo, path) => {
      if (path.includes("/check-runs?")) {
        pages++;
        return { check_runs: pages === 1 ? [{ ...checks[0]!, conclusion: "failure" }] : checks };
      }
      if (path.includes("/status?")) return { statuses: [] };
      if (path !== runsPath) throw new Error(path);
      if (++listings === 1) {
        if (mode === "in-flight" && !scheduler) await old.promise;
        return { workflow_runs: [ci] };
      }
      return { workflow_runs: [{ ...ci, status: "queued", run_attempt: 2, conclusion: null }] };
    };
    const get = new MergeBuildReadCache({ now: clock.now }).wrap((repo, path) => {
      const response = fetch(repo, path);
      return scheduler ? scheduler.schedule(response, path) : response;
    });
    const poll = () => readMergeBuild(get, target, clock.now());
    const first = await poll();
    clock.jump(delay);
    const report = readMergeBuildWorkflowDetails(get, target.repository, first);
    if (mode === "cached") await report;
    clock.advance(MERGE_BUILD_READ_CACHE_TTL_MS - delay);
    const reads = Promise.all(Array.from({ length: watchers }, poll));
    if (!scheduler) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      old.resolve();
    }
    const seen = await reads;
    await report;
    const warm = await poll();
    expect({ pages, listings, states: [...seen, warm].map((item) => item.status) }).toEqual({
      pages: 2, listings: 2, states: Array(watchers + 1).fill("running"),
    });
  } finally {
    old.resolve();
    clock.restore();
  }
}

it("indexes the listing once per response across concurrent and warm watches", async () => {
  let visits = 0;
  let requests = 0;
  const runs = [ci, assets, ...Array.from({ length: 8 }, (_, i) => ({ ...ci, id: 200 + i, check_suite_id: 800 + i }))]
    .map((run) => ({ ...run, get run_attempt() { visits++; return run.run_attempt; } }));
  const get = new MergeBuildReadCache().wrap(async (_repo, path) => {
    requests++;
    if (path.includes("/check-runs?")) return { check_runs: checks };
    if (path === runsPath) return { workflow_runs: runs };
    if (path.includes("/status?")) return { statuses: [] };
    throw new Error(path);
  });
  const poll = () => readMergeBuild(get, target, 120_000);
  await Promise.all([poll(), poll(), poll()]);
  expect((await poll()).conclusion).toBe("failure");
  expect({ requests, visits }).toEqual({ requests: 3, visits: runs.length });
});
