import { setImmediate } from "node:timers/promises";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { ThreadDependencyMergeBuildObservation } from "@pwragent/shared/contracts/thread-dependencies";
import { ThreadDependencyCiRunPoller } from "../app-server/thread-dependency-ci-runs";
import {
  MERGE_BUILD_POLL_FAST_MS,
  MERGE_BUILD_POLL_SLOW_MS,
  MERGE_BUILD_SETTLE_MS,
  MergeBuildReadCache,
  mergeBuildPollDelay,
  readMergeBuild,
  type MergeBuildTarget,
} from "../app-server/thread-dependency-merge-builds";
import type { ForgeRepository } from "../pr-status/forge-tool-contract";

const PR_URL = "https://github.com/example/app/pull/41";
const MERGE_SHA = "9c1e3a7f0b2d4c6e8a0b1c2d3e4f5a6b7c8d9e0f";
const MERGED_AT = 1_000_000;
const GITHUB: ForgeRepository = { provider: "github", host: "github.com", owner: "example", repo: "app" };
const TARGET: MergeBuildTarget = { repository: GITHUB, mergeCommitSha: MERGE_SHA, baseBranch: "main", mergedAt: MERGED_AT };

type RawCheck =
  | { kind: "run"; status: "queued" | "in_progress" | "completed"; conclusion: string }
  | { kind: "status"; state: "pending" | "success" | "failure" | "error" };

const rawCheckArb: fc.Arbitrary<RawCheck> = fc.oneof(
  fc.record({
    kind: fc.constant("run" as const),
    status: fc.constantFrom("queued" as const, "in_progress" as const, "completed" as const, "completed" as const),
    conclusion: fc.constantFrom("success", "success", "neutral", "skipped", "cancelled", "failure", "timed_out"),
  }),
  fc.record({ kind: fc.constant("status" as const), state: fc.constantFrom("pending" as const, "success" as const, "failure" as const) }),
);

function githubServing(checks: readonly RawCheck[]) {
  const runs = checks.flatMap((check, index) => check.kind === "run"
    ? [{ id: index + 1, name: `job ${index}`, status: check.status, conclusion: check.status === "completed" ? check.conclusion : null,
      html_url: `https://github.com/example/app/runs/${index + 1}` }] : []);
  const statuses = checks.flatMap((check, index) => check.kind === "status"
    ? [{ context: `ci/${index}`, state: check.state, target_url: `https://ci.example.com/${index}` }] : []);
  return vi.fn(async (_repository: ForgeRepository, path: string) => {
    if (path.includes("/check-runs?")) {
      const page = Number(new URLSearchParams(path.split("?")[1]).get("page") ?? 1);
      return { total_count: runs.length, check_runs: runs.slice((page - 1) * 100, page * 100) };
    }
    if (path.includes("/status?")) return { state: "pending", statuses };
    if (path.endsWith("/branches/main")) return { commit: { sha: MERGE_SHA } };
    throw new Error(`unexpected ${path}`);
  });
}

describe("merge build read optimizations", () => {
  it("skips commit status reads while GitHub check runs are still queued or in progress, and reads them once check runs finish", async () => {
    await fc.assert(fc.asyncProperty(fc.array(rawCheckArb, { maxLength: 8 }), async (checks) => {
      const get = githubServing(checks);
      await readMergeBuild(get, TARGET, MERGED_AT + MERGE_BUILD_SETTLE_MS);
      const hasUnfinishedCheckRun = checks.some((check) => check.kind === "run" && check.status !== "completed");
      const statusCalls = get.mock.calls.filter(([, path]) => path.includes("/status?"));
      expect(statusCalls).toHaveLength(hasUnfinishedCheckRun ? 0 : 1);
    }));
  });

  it("coalesces duplicate merge-build reads within the TTL window, caches immutable ancestry comparisons, and never caches failures", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 2, max: 8 }),
      fc.integer({ min: 1, max: 54_000 }),
      async (watchers, withinTtlMs) => {
        let now = 1_000_000;
        const cache = new MergeBuildReadCache({ now: () => now, ttlMs: 55_000 });
        const commitPath = `repos/example/app/commits/${MERGE_SHA}/check-runs?filter=latest&per_page=100&page=1`;
        const headSha = "b".repeat(40);
        const comparePath = `repos/example/app/compare/${MERGE_SHA}...${headSha}?per_page=1`;
        let fetchCount = 0;
        let compareCount = 0;
        const get = async (_repo: ForgeRepository, path: string): Promise<unknown> => {
          if (path === comparePath) {
            compareCount += 1;
            return { status: "ahead" };
          }
          fetchCount += 1;
          return { total_count: fetchCount, check_runs: [] };
        };
        const cachedGet = cache.wrap(get);

        // Concurrent reads from N watches sharing the same SHA hit the forge once.
        const concurrent = await Promise.all(Array.from({ length: watchers }, () => cachedGet(GITHUB, commitPath)));
        expect(fetchCount).toBe(1);
        expect(concurrent.every((entry) => (entry as { total_count: number }).total_count === 1)).toBe(true);

        // Sequential reads still within the TTL window reuse the cached payload.
        now += withinTtlMs;
        await cachedGet(GITHUB, commitPath);
        expect(fetchCount).toBe(1);

        // Once the TTL expires (before the next 60s poll), the next read refreshes.
        now += 55_000;
        await cachedGet(GITHUB, commitPath);
        expect(fetchCount).toBe(2);

        // Immutable SHA-to-SHA ancestry comparisons stay cached even past the mutable TTL.
        await cachedGet(GITHUB, comparePath);
        now += 10 * 60_000;
        await cachedGet(GITHUB, comparePath);
        expect(compareCount).toBe(1);
      },
    ));

    // Failures are never cached: the next read retries immediately.
    let attempts = 0;
    const cache = new MergeBuildReadCache({ now: () => 500 });
    const flaky = cache.wrap(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient 502");
      return { ok: true };
    });
    await expect(flaky(GITHUB, `repos/example/app/commits/${MERGE_SHA}/check-runs?filter=latest&per_page=100&page=1`)).rejects.toThrow("transient 502");
    await expect(flaky(GITHUB, `repos/example/app/commits/${MERGE_SHA}/check-runs?filter=latest&per_page=100&page=1`)).resolves.toEqual({ ok: true });
    expect(attempts).toBe(2);
  });

  it("uses the 60s/2m merge-build cadence when configured on the poller", async () => {
    let now = 0;
    const timers: { fn: () => void; at: number }[] = [];
    const reads: number[] = [];
    const poller = new ThreadDependencyCiRunPoller<ThreadDependencyMergeBuildObservation>({
      urls: () => [PR_URL],
      read: async () => {
        reads.push(now);
        return { status: "running", checkedAt: now };
      },
      observe: async () => undefined,
      pollDelay: mergeBuildPollDelay,
      now: () => now,
      setTimer: (fn, ms) => { const timer = { fn, at: now + ms }; timers.push(timer); return timer; },
      clearTimer: (handle) => { timers.splice(timers.indexOf(handle as never), 1); },
    });
    poller.sync();
    for (let index = 0; index < 14; index++) {
      const next = timers.shift()!;
      now = next.at;
      next.fn();
      await setImmediate();
    }
    const gaps = reads.slice(1).map((at, index) => at - reads[index]!);
    expect(reads[0]).toBe(0);
    expect(gaps.slice(0, 10)).toEqual(Array<number>(10).fill(MERGE_BUILD_POLL_FAST_MS));
    expect(gaps.slice(10)).toEqual(Array<number>(3).fill(MERGE_BUILD_POLL_SLOW_MS));
    poller.dispose();
  });
});
