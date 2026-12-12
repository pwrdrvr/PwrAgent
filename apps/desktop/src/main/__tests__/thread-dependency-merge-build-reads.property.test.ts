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
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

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

  it("never TTL-caches branch-head lookups so a cancelled build always sees a newer push on the branch", async () => {
    const sha1 = "1".repeat(40);
    const sha2 = "2".repeat(40);
    const sha3 = "3".repeat(40);
    let now = 1_000_000;
    let mainHead = sha2;
    let branchReads = 0;
    const cache = new MergeBuildReadCache({ now: () => now, ttlMs: 55_000 });
    const cachedGet = cache.wrap(async (_repo, path) => {
      if (path === "repos/example/app/branches/main") {
        branchReads += 1;
        return { commit: { sha: mainHead } };
      }
      if (path.includes(`/commits/${sha1}/check-runs`)) {
        return { total_count: 1, check_runs: [{ name: "ci", status: "completed", conclusion: "cancelled" }] };
      }
      if (path.includes(`/commits/${sha2}/check-runs`)) {
        return {
          total_count: 1,
          check_runs: [mainHead === sha3
            ? { name: "ci", status: "completed", conclusion: "cancelled" }
            : { name: "ci", status: "in_progress", conclusion: null }],
        };
      }
      if (path.includes(`/commits/${sha3}/check-runs`)) {
        return { total_count: 1, check_runs: [{ name: "ci", status: "in_progress", conclusion: null }] };
      }
      if (path.includes("/status?")) return { statuses: [] };
      if (path.includes("/compare/")) return { status: "ahead" };
      throw new Error(`unexpected ${path}`);
    });

    // t = 0: Watch B reads sha2 while running (cached until t = 55s).
    const watchBInitial = await readMergeBuild(cachedGet, { repository: GITHUB, mergeCommitSha: sha2, baseBranch: "main", mergedAt: now - MERGE_BUILD_SETTLE_MS }, now);
    expect(watchBInitial.status).toBe("running");

    // t = 35s: Watch A follows sha1 -> sha2 via branches/main (would have been TTL-cached until t = 90s pre-fix).
    now += 35_000;
    const watchA = await readMergeBuild(cachedGet, { repository: GITHUB, mergeCommitSha: sha1, baseBranch: "main", mergedAt: now - MERGE_BUILD_SETTLE_MS }, now);
    expect(watchA.followedSha).toBe(sha2);

    // t = 60s: sha2's check-runs cache has expired, sha3 has landed on main and cancelled sha2,
    // while t = 35s + 55s = 90s would still be inside a branch-head TTL window.
    now += 25_000;
    mainHead = sha3;
    const watchB = await readMergeBuild(cachedGet, { repository: GITHUB, mergeCommitSha: sha2, baseBranch: "main", mergedAt: now - MERGE_BUILD_SETTLE_MS }, now);
    expect(watchB.followedSha).toBe(sha3);
    expect(watchB.status).toBe("running");
    expect(branchReads).toBe(2);

    // Concurrent in-flight branch reads still coalesce into one provider call.
    const gate = Promise.withResolvers<unknown>();
    let inflightCalls = 0;
    const inflightCache = new MergeBuildReadCache({ now: () => now });
    const inflightGet = inflightCache.wrap(async () => {
      inflightCalls += 1;
      return await gate.promise;
    });
    const concurrent = [
      inflightGet(GITHUB, "repos/example/app/branches/main"),
      inflightGet(GITHUB, "repos/example/app/branches/main"),
    ];
    gate.resolve({ commit: { sha: sha3 } });
    await Promise.all(concurrent);
    expect(inflightCalls).toBe(1);
  });

  it("prevents in-flight reads from repopulating MergeBuildReadCache or clobbering newer requests after clear()", async () => {
    const cache = new MergeBuildReadCache({ now: () => 1_000 });
    const path = `repos/example/app/commits/${MERGE_SHA}/check-runs?filter=latest&per_page=100&page=1`;
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    let calls = 0;
    const cachedGet = cache.wrap(async () => {
      calls += 1;
      return calls === 1 ? await first.promise : await second.promise;
    });

    const stale = cachedGet(GITHUB, path);
    cache.clear();
    const fresh = cachedGet(GITHUB, path);
    // A second caller after clear() joins `fresh`, not a duplicate third call.
    const joined = cachedGet(GITHUB, path);
    await setImmediate();
    expect(calls).toBe(2);

    first.resolve({ stale: true });
    await expect(stale).resolves.toEqual({ stale: true });

    // Settling the pre-clear read must not have cached stale data or evicted `fresh` from inFlight.
    const joinedAfterStale = cachedGet(GITHUB, path);
    await setImmediate();
    expect(calls).toBe(2);

    second.resolve({ fresh: true });
    await expect(Promise.all([fresh, joined, joinedAfterStale])).resolves.toEqual([
      { fresh: true },
      { fresh: true },
      { fresh: true },
    ]);
    await expect(cachedGet(GITHUB, path)).resolves.toEqual({ fresh: true });
    expect(calls).toBe(2);
  });

  it("refreshes cached merge-build entries immediately if the wall clock jumps backward", async () => {
    let now = 10_000_000;
    const cache = new MergeBuildReadCache({ now: () => now, ttlMs: 55_000 });
    const path = `repos/example/app/commits/${MERGE_SHA}/check-runs?filter=latest&per_page=100&page=1`;
    let fetches = 0;
    const cachedGet = cache.wrap(async () => ({ total_count: ++fetches, check_runs: [] }));

    await expect(cachedGet(GITHUB, path)).resolves.toEqual({ total_count: 1, check_runs: [] });
    // Backward NTP/sleep clock jump must not freeze the cache for hours.
    now -= 3_600_000;
    await expect(cachedGet(GITHUB, path)).resolves.toEqual({ total_count: 2, check_runs: [] });
    expect(fetches).toBe(2);
  });

  it("scales O(1) on branches/main and followed commit checks across 5, 10, and 20 back-to-back cancelled merges", async () => {
    for (const prCount of [5, 10, 20]) {
      const now = 2_000_000;
      const headSha = prCount.toString(16).padStart(40, "f");
      const cache = new MergeBuildReadCache({ now: () => now, ttlMs: 55_000 });
      const counts = { branch: 0, headCheckRuns: 0, headStatus: 0, compare: 0 };
      const cachedGet = cache.wrap(async (_repo, path) => {
        if (path === "repos/example/app/branches/main") {
          counts.branch += 1;
          return { commit: { sha: headSha } };
        }
        if (path.includes(`/commits/${headSha}/check-runs`)) {
          counts.headCheckRuns += 1;
          return { total_count: 1, check_runs: [{ name: "ci", status: "in_progress", conclusion: null }] };
        }
        if (path.includes("/check-runs?")) {
          return { total_count: 1, check_runs: [{ name: "ci", status: "completed", conclusion: "cancelled" }] };
        }
        if (path.includes(`/commits/${headSha}/status?`)) {
          counts.headStatus += 1;
          return { statuses: [] };
        }
        if (path.includes("/status?")) {
          return { statuses: [] };
        }
        if (path.includes("/compare/")) {
          counts.compare += 1;
          return { status: "ahead" };
        }
        throw new Error(`unexpected ${path}`);
      });

      // Sequential poll pass across N back-to-back PRs (matching ThreadDependencyCiRunPoller).
      for (let i = 0; i < prCount; i += 1) {
        const mergeCommitSha = (i + 1).toString(16).padStart(40, "0");
        const obs = await readMergeBuild(cachedGet, {
          repository: GITHUB, mergeCommitSha, baseBranch: "main", mergedAt: now - MERGE_BUILD_SETTLE_MS,
        }, now);
        expect(obs.followedSha).toBe(headSha);
        expect(obs.status).toBe("running");
      }

      // O(1) regardless of N = 5, 10, or 20:
      expect(counts.branch).toBe(1);
      expect(counts.headCheckRuns).toBe(1);
      expect(counts.headStatus).toBe(0);
    }
  });

  it("preserves cache safety across scheduled concurrent reads, clear(), failures, and clock jumps", async () => {
    type Op =
      | { kind: "read"; fail: boolean }
      | { kind: "clear" }
      | { kind: "jump"; deltaMs: number };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({ kind: fc.constant("read" as const), fail: fc.boolean() }),
      fc.constant({ kind: "clear" as const }),
      fc.record({ kind: fc.constant("jump" as const), deltaMs: fc.constantFrom(-120_000, 10_000, 60_000) }),
    );

    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.array(opArb, { minLength: 2, maxLength: 10 }), async (scheduler, ops) => {
        let now = 5_000_000;
        const cache = new MergeBuildReadCache({ now: () => now, ttlMs: 55_000 });
        const path = `repos/example/app/commits/${MERGE_SHA}/check-runs?filter=latest&per_page=100&page=1`;
        let gen = 0;
        let readEpoch = 0;
        let pendingCount = 0;
        const promises: Promise<unknown>[] = [];

        for (const op of ops) {
          if (op.kind === "clear") {
            gen += 1;
            cache.clear();
          } else if (op.kind === "jump") {
            now += op.deltaMs;
          } else {
            const startedGen = gen;
            const myEpoch = ++readEpoch;
            pendingCount += 1;
            const p = cache.read(GITHUB, path, async () => {
              const outcome = await scheduler.schedule(Promise.resolve({ fail: op.fail }), `read-${myEpoch}`);
              if (outcome.fail) throw new Error(`fail-${myEpoch}`);
              return { gen: startedGen, epoch: myEpoch };
            }).catch(() => undefined).finally(() => { pendingCount -= 1; });
            promises.push(p);
          }
        }

        await drainSchedulerUntil(scheduler, () => pendingCount === 0);
        await Promise.all(promises);

        // After all pre-clear reads drain, a fresh read at the current generation must NEVER see a pre-clear entry.
        const currentGen = gen;
        const finalValue = await cache.read(GITHUB, path, async () => ({ gen: currentGen, epoch: 9999 })) as { gen: number };
        expect(finalValue.gen).toBe(currentGen);
      }),
      { numRuns: dstRunCount(25) },
    );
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
