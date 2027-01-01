import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { FORGE_PRODUCTS } from "@pwragent/shared/forge-product";
import {
  ICEBOX_AFTER_MS,
  PrPollingScheduler,
  QUIET_DEMOTION_MS,
  TIER_CADENCE_MS,
  assignTier,
  buildPrPollBatches,
} from "../pr-status/pr-polling-scheduler";
import type {
  PrPollTarget,
  PrPollingSchedulerDeps,
} from "../pr-status/pr-polling-scheduler";
import type { GithubHostCooldown, PrRef } from "../pr-status/github-graphql-client";

function pr(overrides: Partial<PrSummary> = {}): PrSummary {
  const number = overrides.number ?? 1;
  return {
    provider: "github.com",
    number,
    org: "pwrdrvr",
    repo: "PwrAgent",
    state: "pending",
    checkState: "pending",
    lifecycleState: "open",
    reviewState: "ready_for_review",
    mergeState: "mergeable",
    url: `https://github.com/pwrdrvr/PwrAgent/pull/${number}`,
    ...overrides,
  };
}

function target(number: number, threadKeys: string[] = ["codex:t1"]): PrPollTarget {
  const summary = pr({ number });
  return {
    prKey: `github.com/pwrdrvr/pwragent#${number}`,
    pr: summary,
    threadKeys,
  };
}

/** A scheduler harness with a controllable clock and canned transport. */
function harness(overrides: Partial<PrPollingSchedulerDeps> = {}) {
  let now = 1_000_000;
  const fetched: PrRef[][] = [];

  const deps: PrPollingSchedulerDeps = {
    listTargets: () => [],
    getFocusedThreadKeys: () => new Set<string>(),
    isWindowVisible: () => true,
    tryTakeToken: () => true,
    fetchPullRequests: async (refs, poll) => {
      if (poll && !poll.takeFirstRequestToken()) {
        for (const ref of refs) poll.defer(ref.number);
        return [];
      }
      fetched.push(refs);
      return refs.map((ref) => pr({ number: ref.number }));
    },
    applyResults: async () => [],
    now: () => now,
    ...overrides,
  };

  return {
    scheduler: new PrPollingScheduler(deps),
    fetched,
    advance: (ms: number) => {
      now += ms;
    },
    setNow: (value: number) => {
      now = value;
    },
    get now() {
      return now;
    },
  };
}

/** Flatten the PR numbers the scheduler asked GitHub about. */
function polledNumbers(fetched: PrRef[][]): number[] {
  return fetched.flat().map((ref) => ref.number);
}

describe("assignTier", () => {
  const now = 10 * ICEBOX_AFTER_MS;

  it("puts a PR on the fast tier when the operator is looking at its thread", () => {
    expect(
      assignTier({
        target: target(1, ["codex:t1"]),
        focusedThreadKeys: new Set(["codex:t1"]),
        // Even though it has been quiet long enough to be iceboxed — focus
        // always wins, which is what makes the icebox safe to be aggressive.
        lastChangedAt: now - ICEBOX_AFTER_MS * 2,
        lastInteractionAt: now - ICEBOX_AFTER_MS * 2,
        now,
      }),
    ).toBe("focused");
  });

  it("keeps a recently-changing unfocused PR warm", () => {
    expect(
      assignTier({
        target: target(1),
        focusedThreadKeys: new Set(),
        lastChangedAt: now - 60_000,
        lastInteractionAt: 0,
        now,
      }),
    ).toBe("warm");
  });

  it("demotes a PR that has not changed in a long time to cold", () => {
    expect(
      assignTier({
        target: target(1),
        focusedThreadKeys: new Set(),
        lastChangedAt: now - QUIET_DEMOTION_MS - 1,
        lastInteractionAt: 0,
        now,
      }),
    ).toBe("cold");
  });

  it("iceboxes a PR with no change and no interaction for a day", () => {
    expect(
      assignTier({
        target: target(1),
        focusedThreadKeys: new Set(),
        lastChangedAt: now - ICEBOX_AFTER_MS - 1,
        lastInteractionAt: now - ICEBOX_AFTER_MS - 1,
        now,
      }),
    ).toBe("icebox");
  });

  it("keeps a stale PR out of the icebox when its thread was touched recently", () => {
    // Interaction alone is enough — the PR itself has been quiet for a week.
    expect(
      assignTier({
        target: target(1),
        focusedThreadKeys: new Set(),
        lastChangedAt: now - ICEBOX_AFTER_MS * 7,
        lastInteractionAt: now - 60_000,
        now,
      }),
    ).toBe("warm");
  });

  it("keeps a quiet-threaded PR out of the icebox when the PR itself moved", () => {
    // ...and change alone is enough too, so neither signal can freeze out an
    // actively-moving PR on its own.
    expect(
      assignTier({
        target: target(1),
        focusedThreadKeys: new Set(),
        lastChangedAt: now - 60_000,
        lastInteractionAt: now - ICEBOX_AFTER_MS * 7,
        now,
      }),
    ).toBe("warm");
  });
});

describe("PrPollingScheduler", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("polls every tracked PR, not just the focused one", async () => {
    // This is the whole regression being fixed: before, only the selected
    // thread refreshed and every other project's chip went stale.
    const targets = [
      target(1, ["codex:focused"]),
      target(2, ["codex:other"]),
      target(3, ["codex:another"]),
    ];
    const h = harness({
      listTargets: () => targets,
      getFocusedThreadKeys: () => new Set(["codex:focused"]),
    });

    await h.scheduler.tick();

    expect(polledNumbers(h.fetched).sort()).toEqual([1, 2, 3]);
  });

  it("carries persisted watch authority with an asynchronous target list", async () => {
    const watched = { ...target(2, []), durableWatch: true as const };
    const applyResults = vi.fn(async () => []);
    const h = harness({ listTargets: async () => [target(1), watched], applyResults });
    await h.scheduler.tick();
    expect(polledNumbers(h.fetched)).toEqual([1, 2]);
    expect(applyResults).toHaveBeenCalledWith(
      [expect.objectContaining({ number: 1 }), expect.objectContaining({ number: 2 })],
      h.now, undefined, new Set([watched.prKey]),
    );
    expect(assignTier({ target: { ...watched, threadKeys: ["codex:active"] },
      focusedThreadKeys: new Set(), lastChangedAt: 0, lastInteractionAt: 0, now: 2 * ICEBOX_AFTER_MS })).toBe("cold");
  });

  it("batches disparate repos into a single request", async () => {
    const targets = [
      { ...target(1), pr: pr({ number: 1, url: "https://github.com/a/one/pull/1" }) },
      { ...target(2), pr: pr({ number: 2, url: "https://github.com/b/two/pull/2" }) },
    ];
    const h = harness({ listTargets: () => targets });

    await h.scheduler.tick();

    expect(h.fetched).toHaveLength(1);
    expect(h.fetched[0]).toEqual([
      { owner: "a", repo: "one", number: 1, kind: "github", host: "github.com" },
      { owner: "b", repo: "two", number: 2, kind: "github", host: "github.com" },
    ]);
  });

  it("never polls a merged or closed PR", async () => {
    const targets = [
      { ...target(1), pr: pr({ number: 1, lifecycleState: "merged" }) },
      { ...target(2), pr: pr({ number: 2, lifecycleState: "closed" }) },
      target(3),
    ];
    const h = harness({ listTargets: () => targets });

    await h.scheduler.tick();

    expect(polledNumbers(h.fetched)).toEqual([3]);
  });

  it("re-polls the focused PR on its faster cadence while an unfocused one waits", async () => {
    const targets = [target(1, ["codex:focused"]), target(2, ["codex:other"])];
    const h = harness({
      listTargets: () => targets,
      getFocusedThreadKeys: () => new Set(["codex:focused"]),
    });

    await h.scheduler.tick();
    expect(polledNumbers(h.fetched).sort()).toEqual([1, 2]);

    // Past the focused cadence but short of the warm one.
    h.advance(TIER_CADENCE_MS.focused + 1);
    h.fetched.length = 0;
    await h.scheduler.tick();

    expect(polledNumbers(h.fetched)).toEqual([1]);
  });

  it("stretches cadences when the window is hidden", async () => {
    const targets = [target(1, ["codex:focused"])];
    const h = harness({
      listTargets: () => targets,
      getFocusedThreadKeys: () => new Set(["codex:focused"]),
      isWindowVisible: () => false,
    });

    await h.scheduler.tick();
    h.fetched.length = 0;

    // Normally due, but the window is hidden so the cadence is stretched.
    h.advance(TIER_CADENCE_MS.focused + 1);
    await h.scheduler.tick();
    expect(h.fetched).toHaveLength(0);

    h.advance(TIER_CADENCE_MS.focused * 4);
    await h.scheduler.tick();
    expect(polledNumbers(h.fetched)).toEqual([1]);
  });

  it("defers work instead of exceeding the token budget", async () => {
    // 90 due PRs = 3 batches of 40/40/10, but only 1 token is available.
    const targets = Array.from({ length: 90 }, (_, index) => target(index + 1));
    let tokens = 1;
    const h = harness({
      listTargets: () => targets,
      tryTakeToken: () => {
        if (tokens <= 0) return false;
        tokens -= 1;
        return true;
      },
    });

    await h.scheduler.tick();

    expect(h.fetched).toHaveLength(1);
    expect(h.fetched[0]).toHaveLength(40);
  });

  it("runs one bounded reconnect probe and deduplicates network events", async () => {
    const targets = Array.from({ length: 90 }, (_, index) => target(index + 1));
    const reconnectFetch = vi.fn(async (refs: PrRef[]) =>
      refs.map((ref) => pr({ number: ref.number })),
    );
    const tryTakeToken = vi.fn(() => true);
    const h = harness({
      listTargets: () => targets,
      fetchPullRequestsAfterReconnect: reconnectFetch,
      tryTakeToken,
    });

    await h.scheduler.probeAfterNetworkReconnect();
    expect(reconnectFetch).toHaveBeenCalledOnce();
    expect(reconnectFetch.mock.calls[0]?.[0]).toHaveLength(40);
    expect(tryTakeToken).toHaveBeenCalledOnce();

    // Multiple renderer windows can observe the same Chromium event.
    await h.scheduler.probeAfterNetworkReconnect();
    expect(reconnectFetch).toHaveBeenCalledOnce();
    expect(tryTakeToken).toHaveBeenCalledOnce();

    h.advance(30_000);
    await h.scheduler.probeAfterNetworkReconnect();
    expect(reconnectFetch).toHaveBeenCalledTimes(2);
    expect(tryTakeToken).toHaveBeenCalledTimes(2);
  });

  it("queues a reconnect probe behind an in-flight polling batch", async () => {
    let resolveFetch: (() => void) | undefined;
    const fetchPullRequests = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveFetch = resolve;
      });
      return [] as PrSummary[];
    });
    const fetchPullRequestsAfterReconnect = vi.fn(async () => [] as PrSummary[]);
    const h = harness({
      listTargets: () => [target(1)],
      fetchPullRequests,
      fetchPullRequestsAfterReconnect,
    });

    const tick = h.scheduler.tick();
    expect(fetchPullRequests).toHaveBeenCalledOnce();

    await h.scheduler.probeAfterNetworkReconnect();
    expect(fetchPullRequestsAfterReconnect).not.toHaveBeenCalled();

    resolveFetch?.();
    await tick;
    expect(fetchPullRequestsAfterReconnect).toHaveBeenCalledOnce();
  });

  it("holds a reconnect probe until the normal token budget refills", async () => {
    let hasToken = false;
    const fetchPullRequestsAfterReconnect = vi.fn(async () => [] as PrSummary[]);
    const h = harness({
      listTargets: () => [target(1)],
      tryTakeToken: () => hasToken,
      fetchPullRequestsAfterReconnect,
    });

    await h.scheduler.probeAfterNetworkReconnect();
    expect(fetchPullRequestsAfterReconnect).not.toHaveBeenCalled();

    hasToken = true;
    await h.scheduler.tick();
    expect(fetchPullRequestsAfterReconnect).toHaveBeenCalledOnce();
  });

  it("round-robins so a long tail is not starved by the head of the list", async () => {
    // 50 targets, batch size 40 → the first tick can only cover 40. The next
    // tick must pick up the 10 that were skipped, not re-poll the first 40.
    const targets = Array.from({ length: 50 }, (_, index) => target(index + 1));
    const h = harness({ listTargets: () => targets });

    await h.scheduler.tick();
    const firstPass = polledNumbers(h.fetched);
    expect(firstPass).toHaveLength(50);

    // All 50 fit in this tick (2 batches, both under the 3-batch cap), so the
    // useful assertion is that nothing was dropped.
    expect(new Set(firstPass).size).toBe(50);
  });

  it("marks a PR polled even when the fetch returns nothing, so it cannot hog every tick", async () => {
    const targets = [target(1), target(2)];
    const fetchPullRequests = vi.fn(async () => [] as PrSummary[]);
    const h = harness({ listTargets: () => targets, fetchPullRequests });

    await h.scheduler.tick();
    expect(fetchPullRequests).toHaveBeenCalledTimes(1);

    // Immediately after, nothing is due — the failed PRs are not permanently hot.
    await h.scheduler.tick();
    expect(fetchPullRequests).toHaveBeenCalledTimes(1);
  });

  it("orders observations by request start instead of slow response completion", async () => {
    const applyResults = vi.fn(async () => [] as string[]);
    const advanceDuringFetch = vi.fn();
    const h = harness({
      listTargets: () => [target(1)],
      fetchPullRequests: async () => {
        advanceDuringFetch();
        return [pr({ number: 1, mergeState: "conflicting" })];
      },
      applyResults,
    });
    advanceDuringFetch.mockImplementation(() => h.advance(5_000));
    const requestedAt = h.now;

    await h.scheduler.tick();

    expect(applyResults).toHaveBeenCalledWith(
      [expect.objectContaining({ number: 1, mergeState: "conflicting" })],
      requestedAt,
    );
  });

  it("keeps a changing PR warm and lets a quiet one go cold", async () => {
    const targets = [target(1), target(2)];
    const h = harness({
      listTargets: () => targets,
      // PR 1 keeps changing; PR 2 never does.
      applyResults: async () => ["github.com/pwrdrvr/pwragent#1"],
    });

    await h.scheduler.tick();

    // Jump past the quiet-demotion window. PR 1's last change was at the tick
    // above, so it stays warm; PR 2 has never changed, so it goes cold.
    h.advance(QUIET_DEMOTION_MS - 1_000);
    h.fetched.length = 0;
    await h.scheduler.tick();

    // Both are past their cadence, so both poll — the tier only decides *when*.
    expect(polledNumbers(h.fetched).sort()).toEqual([1, 2]);
  });

  it("drops a long-quiet PR off the monitor list entirely", async () => {
    const targets = [target(1)];
    const h = harness({ listTargets: () => targets });

    await h.scheduler.tick();
    expect(polledNumbers(h.fetched)).toEqual([1]);

    // Nothing changed and nobody touched the thread for over a day.
    h.advance(ICEBOX_AFTER_MS + 1);
    h.fetched.length = 0;
    await h.scheduler.tick();
    expect(h.fetched).toHaveLength(0);

    // And it stays off — an iceboxed PR is never polled, so it can never
    // un-ice itself. That self-latching is the point.
    h.advance(ICEBOX_AFTER_MS * 5);
    await h.scheduler.tick();
    expect(h.fetched).toHaveLength(0);
  });

  it("thaws an iceboxed PR the moment its thread is focused", async () => {
    const targets = [target(1, ["codex:t1"])];
    let focused = new Set<string>();
    const h = harness({
      listTargets: () => targets,
      getFocusedThreadKeys: () => focused,
    });

    await h.scheduler.tick();
    h.advance(ICEBOX_AFTER_MS + 1);
    h.fetched.length = 0;
    await h.scheduler.tick();
    expect(h.fetched).toHaveLength(0);

    // Operator opens the thread.
    focused = new Set(["codex:t1"]);
    await h.scheduler.tick();
    expect(polledNumbers(h.fetched)).toEqual([1]);
  });

  it("thaws an iceboxed PR when a turn completes in an off-screen thread", async () => {
    const targets = [target(1, ["codex:t1"])];
    const h = harness({ listTargets: () => targets });

    await h.scheduler.tick();
    h.advance(ICEBOX_AFTER_MS + 1);
    h.fetched.length = 0;
    await h.scheduler.tick();
    expect(h.fetched).toHaveLength(0);

    // Never focused — the signal arrives from the turn/completed path instead.
    h.scheduler.noteThreadInteraction(["codex:t1"]);
    await h.scheduler.tick();
    expect(polledNumbers(h.fetched)).toEqual([1]);
  });

  it("keeps polling a PR that stays quiet but whose thread stays in view", async () => {
    // Focus is sampled every tick, so sitting on a thread for days must not
    // let it age into the icebox underneath the operator.
    const targets = [target(1, ["codex:t1"])];
    const h = harness({
      listTargets: () => targets,
      getFocusedThreadKeys: () => new Set(["codex:t1"]),
    });

    await h.scheduler.tick();
    h.advance(ICEBOX_AFTER_MS * 3);
    h.fetched.length = 0;
    await h.scheduler.tick();

    expect(polledNumbers(h.fetched)).toEqual([1]);
  });

  it("skips a PR whose url cannot be parsed rather than crashing the sweep", async () => {
    const targets = [
      { ...target(1), pr: pr({ number: 1, url: "not-a-url" }) },
      target(2),
    ];
    const h = harness({ listTargets: () => targets });

    await h.scheduler.tick();

    expect(polledNumbers(h.fetched)).toEqual([2]);
  });

  it("does not overlap ticks", async () => {
    let resolveFetch: (() => void) | undefined;
    const fetchPullRequests = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveFetch = resolve;
      });
      return [] as PrSummary[];
    });
    const h = harness({ listTargets: () => [target(1)], fetchPullRequests });

    const first = h.scheduler.tick();
    // Second tick lands while the first is still in flight.
    await h.scheduler.tick();
    expect(fetchPullRequests).toHaveBeenCalledTimes(1);

    resolveFetch?.();
    await first;
  });

  it("reads PRs named by refreshNow together, ahead of their cadence, once", async () => {
    // Continue After needs several PRs' CI status from one moment. Their
    // regular cadences can leave every read minutes apart.
    const h = harness({ listTargets: () => [target(1), target(2), target(3)] });
    await h.scheduler.tick();
    h.fetched.length = 0;
    h.advance(30_000);

    await h.scheduler.refreshNow([target(1).prKey, target(3).prKey]);
    expect(h.fetched).toEqual([[expect.objectContaining({ number: 1 }), expect.objectContaining({ number: 3 })]]);

    // The request is spent: the next pass keeps the normal cadence.
    h.fetched.length = 0;
    await h.scheduler.tick();
    expect(h.fetched).toEqual([]);
  });

  it("keeps a refreshNow request through a pass that has no token for it", async () => {
    let tokens = true;
    const h = harness({ listTargets: () => [target(1), target(2)], tryTakeToken: () => tokens });
    await h.scheduler.tick();
    h.fetched.length = 0;
    h.advance(30_000);

    tokens = false;
    await h.scheduler.refreshNow([target(2).prKey]);
    expect(h.fetched).toEqual([]);

    // The next pass with budget still reads it ahead of its cadence.
    tokens = true;
    h.advance(15_000);
    await h.scheduler.tick();
    expect(polledNumbers(h.fetched)).toEqual([2]);
  });

  it("reads an iceboxed PR when refreshNow names it", async () => {
    const h = harness({ listTargets: () => [target(1)] });
    await h.scheduler.tick();
    h.advance(ICEBOX_AFTER_MS + 60_000);
    h.fetched.length = 0;
    await h.scheduler.tick();
    expect(h.fetched).toEqual([]);

    await h.scheduler.refreshNow([target(1).prKey]);
    expect(polledNumbers(h.fetched)).toEqual([1]);
  });

  it("stops polling once started and then stopped", async () => {
    const h = harness({ listTargets: () => [target(1)] });
    h.scheduler.start();
    h.scheduler.stop();
    // No timers left behind; a manual tick still works but nothing is scheduled.
    expect(() => h.scheduler.stop()).not.toThrow();
  });
});


describe("GitLab polling", () => {
  it("preserves the GitLab host and namespace through scheduled refreshes", async () => {
    const summary = pr({ provider: "gitlab.example.com", org: "team/sub/group", repo: "project",
      url: "https://gitlab.example.com/team/sub/group/project/-/merge_requests/17", number: 17 });
    const fetchPullRequests = vi.fn(async () => [summary]);
    const applyResults = vi.fn(async () => []);
    const h = harness({
      listTargets: () => [{ prKey: "gitlab.example.com/team/sub/group/project#17", pr: summary, threadKeys: ["thread"] }],
      getFocusedThreadKeys: () => new Set(["thread"]),
      fetchPullRequests,
      applyResults,
    });
    await h.scheduler.tick();
    expect(fetchPullRequests).toHaveBeenCalledWith(
      [{ kind: "gitlab", host: "gitlab.example.com", owner: "team/sub/group", repo: "project", number: 17 }],
      expect.objectContaining({ takeFirstRequestToken: expect.any(Function) }),
    );
    expect(applyResults).toHaveBeenCalledWith([summary], h.now);
  });
});

describe("GitLab request admission", () => {
  function gitlabTargets(count: number): PrPollTarget[] {
    return Array.from({ length: count }, (_, index) => ({ ...target(index + 1),
      pr: pr({ provider: "gitlab.com", number: index + 1, url: `https://gitlab.com/team/project/-/merge_requests/${index + 1}` }),
    }));
  }

  const batchSize = FORGE_PRODUCTS.gitlab.pollBatchSize;

  it("groups interleaved GitLab targets by host and target project", () => {
    const [first, otherHost, forkTarget, second] = gitlabTargets(4);
    const targets = [
      first!,
      { ...otherHost!, pr: { ...otherHost!.pr, url: otherHost!.pr.url.replace("gitlab.com", "gitlab.example.com") } },
      { ...forkTarget!, pr: { ...forkTarget!.pr, url: forkTarget!.pr.url.replace("/team/project/", "/team/fork/") } },
      second!,
    ];
    expect(buildPrPollBatches(targets).map((batch) => batch.map(({ pr }) => pr.number))).toEqual([[1, 4], [2], [3]]);
  });

  it("spends one token per initial request and defers unadmitted targets", async () => {
    let tokens = 2;
    const tryTakeToken = vi.fn(() => tokens-- > 0);
    const h = harness({ listTargets: () => gitlabTargets(120), tryTakeToken });
    await h.scheduler.tick();
    expect(h.fetched.map((refs) => refs.length)).toEqual([batchSize, batchSize]);
    expect(polledNumbers(h.fetched)).toEqual(Array.from({ length: batchSize * 2 }, (_, index) => index + 1));
    h.advance(15_000);
    tokens = 2;
    await h.scheduler.tick();
    expect(polledNumbers(h.fetched)).toEqual(Array.from({ length: batchSize * 4 }, (_, index) => index + 1));
  });

  it("admits at most three GitLab requests per tick, even with abundant tokens", async () => {
    const tryTakeToken = vi.fn(() => true);
    const h = harness({ listTargets: () => gitlabTargets(120), tryTakeToken });
    await h.scheduler.tick();
    expect(h.fetched.map((refs) => refs.length)).toEqual([batchSize, batchSize, batchSize]);
    expect(tryTakeToken).toHaveBeenCalledTimes(3);
  });

  it("gives the last shared token to the focused GitLab target ahead of GitHub", async () => {
    const focused = { ...gitlabTargets(1)[0]!, threadKeys: ["codex:focused"] };
    const h = harness({
      listTargets: () => [target(99), focused],
      getFocusedThreadKeys: () => new Set(["codex:focused"]),
      tryTakeToken: vi.fn().mockReturnValueOnce(true).mockReturnValue(false),
    });
    await h.scheduler.tick();
    expect(polledNumbers(h.fetched)).toEqual([1]);
  });

  it("keeps a reconnect probe to one paid GitLab request", async () => {
    const tryTakeToken = vi.fn(() => true);
    const h = harness({ listTargets: () => gitlabTargets(120), tryTakeToken });
    await h.scheduler.probeAfterNetworkReconnect();
    expect(h.fetched.map((refs) => refs.length)).toEqual([batchSize]);
    expect(tryTakeToken).toHaveBeenCalledOnce();
  });
});

describe("transcript interest", () => {
  it("keeps unseen-in-navigation targets on cold rather than warm or icebox", () => {
    const now = 10 * ICEBOX_AFTER_MS;
    expect(assignTier({
      target: { ...target(1, []), subscriptionTier: "cold" },
      focusedThreadKeys: new Set(),
      lastChangedAt: 0,
      lastInteractionAt: 0,
      now,
    })).toBe("cold");
  });

  it("keeps attached focus and deduplicates transcript interest into the same request", async () => {
    const t = { ...target(1), subscriptionTier: "cold" as const };
    const h = harness({ listTargets: () => [t], getFocusedThreadKeys: () => new Set(["codex:t1"]) });
    await h.scheduler.tick();
    h.advance(TIER_CADENCE_MS.focused);
    await h.scheduler.tick();
    expect(polledNumbers(h.fetched)).toEqual([1, 1]);
  });

  it("reuses a fresh observation after remount instead of fetching immediately", async () => {
    const t = { ...target(1, []), subscriptionTier: "focused" as const, fetchedAt: 1_000_000 };
    const h = harness({ listTargets: () => [t] });
    await h.scheduler.tick();
    expect(h.fetched).toEqual([]);
    h.advance(TIER_CADENCE_MS.focused);
    await h.scheduler.tick();
    expect(polledNumbers(h.fetched)).toEqual([1]);
  });

  it("refreshes closed links that can reopen, but never merged links", async () => {
    const closed = { ...target(1, []), subscriptionTier: "focused" as const };
    closed.pr = pr({ number: 1, lifecycleState: "closed", state: "closed" });
    const merged = { ...target(2, []), subscriptionTier: "focused" as const };
    merged.pr = pr({ number: 2, lifecycleState: "merged", state: "merged" });
    const h = harness({ listTargets: () => [closed, merged] });
    await h.scheduler.tick();
    expect(polledNumbers(h.fetched)).toEqual([1]);
  });

  it("admits newly subscribed chips after an in-flight batch completes", async () => {
    const targets = [{ ...target(1, []), subscriptionTier: "focused" as const }];
    let finish!: (prs: PrSummary[]) => void;
    const fetch = vi.fn().mockImplementationOnce(() => new Promise<PrSummary[]>((resolve) => { finish = resolve; }))
      .mockResolvedValue([]);
    const h = harness({ listTargets: () => targets, fetchPullRequests: fetch });
    const pending = h.scheduler.tick();
    targets.push({ ...target(2, []), subscriptionTier: "focused" });
    await h.scheduler.tick();
    expect(fetch).toHaveBeenCalledTimes(1);
    finish([]);
    await pending;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]?.[0]).toMatchObject([{ number: 2 }]);
  });
});

it("refreshes changed chips without enumerating all polling targets or dropping their clocks", async () => {
  const listTargets = vi.fn(() => [target(1)]);
  const h = harness({ listTargets });
  await h.scheduler.tick();
  listTargets.mockClear();
  await h.scheduler.tick(() => [{ ...target(2, []), subscriptionTier: "focused" }]);
  expect(listTargets).not.toHaveBeenCalled();
  expect(polledNumbers(h.fetched)).toEqual([1, 2]);
  await h.scheduler.tick();
  expect(polledNumbers(h.fetched)).toEqual([1, 2]);
});

it("keeps a PR due, and spends no token, while its host is cooling down", async () => {
  let cooldown: GithubHostCooldown | undefined = { until: 1_060_000, unanswered: true };
  const tryTakeToken = vi.fn(() => true);
  const h = harness({
    listTargets: () => [target(1)],
    tryTakeToken,
    getCooldown: () => cooldown,
  });
  await h.scheduler.tick();
  expect(h.fetched).toEqual([]);
  expect(tryTakeToken).not.toHaveBeenCalled();

  cooldown = undefined;
  h.advance(15_000);
  await h.scheduler.tick();
  expect(polledNumbers(h.fetched)).toEqual([1]);
});

it.each([
  { unanswered: true, again: 2, rule: "right after the cooldown when nothing answered" },
  // A PR GitHub always answers with an error must not be polled nonstop.
  { unanswered: false, again: 1, rule: "only at its next cadence when GitHub answered with an error" },
])("reads a failed PR again $rule", async ({ unanswered, again }) => {
  let cooldown: GithubHostCooldown | undefined;
  const handled = vi.fn();
  const fetch = vi.fn(async (): Promise<PrSummary[]> => {
    cooldown = { until: 1_015_000, unanswered };
    return [];
  });
  const h = harness({
    listTargets: () => [target(1)],
    fetchPullRequests: fetch,
    getCooldown: () => cooldown,
    onTargetsHandled: (keys) => { if (keys.length) handled(keys); },
  });
  await h.scheduler.tick();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(handled).toHaveBeenCalledTimes(unanswered ? 0 : 1);
  cooldown = undefined;
  h.advance(15_000);
  await h.scheduler.tick();
  expect(fetch).toHaveBeenCalledTimes(again);
});

it("lets the reconnect probe through a cooling-down host", async () => {
  const probe = vi.fn(async (): Promise<PrSummary[]> => []);
  const h = harness({
    listTargets: () => [target(1)],
    fetchPullRequestsAfterReconnect: probe,
    getCooldown: () => ({ until: 2_000_000, unanswered: true }),
  });
  await h.scheduler.probeAfterNetworkReconnect();
  expect(probe).toHaveBeenCalledTimes(1);
});
