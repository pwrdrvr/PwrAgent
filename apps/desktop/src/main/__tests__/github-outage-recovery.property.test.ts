import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { GithubGraphqlPrClient } from "../pr-status/github-graphql-client";
import { PrPollingScheduler } from "../pr-status/pr-polling-scheduler";
import type { PrPollTarget } from "../pr-status/pr-polling-scheduler";
import { dstRunCount } from "./helpers/dst-kit";

const TICK_MS = 15_000;
/** The longest wait after an unanswered request, plus the tick that notices it. */
const RECOVERY_BOUND_MS = 60_000 + TICK_MS;

function target(number: number): PrPollTarget {
  const pr: PrSummary = {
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
  };
  return { prKey: `github.com/pwrdrvr/pwragent#${number}`, pr, threadKeys: [`codex:t${number}`] };
}

/** Octokit's shape for a request that never got an answer: a 500 with no response. */
function connectTimeout(): Error {
  return Object.assign(new Error("Connect Timeout Error"), { status: 500 });
}

/** Real poller and real client over one clock and one network switch. */
function pollingWorld(prCount: number, focused: ReadonlySet<string>, visible: boolean) {
  let now = 1_000_000;
  let online = true;
  const readAt = new Map<number, number>();
  const client = new GithubGraphqlPrClient({
    now: () => now,
    sleep: async () => {},
    getToken: async () => "token",
    request: async (_query, variables) => {
      if (!online) throw connectTimeout();
      for (const [name, value] of Object.entries(variables)) {
        if (/^p\d+$/.test(name)) readAt.set(Number(value), now);
      }
      return {};
    },
  });
  const targets = Array.from({ length: prCount }, (_, index) => target(index + 1));
  const scheduler = new PrPollingScheduler({
    now: () => now,
    listTargets: () => targets,
    getFocusedThreadKeys: () => focused,
    isWindowVisible: () => visible,
    tryTakeToken: () => true,
    fetchPullRequests: async (refs) => await client.fetchPullRequests(refs),
    getCooldown: (entry) => client.getCooldown(entry.pr.provider),
    applyResults: async () => [],
  });
  return {
    client,
    readAt,
    setOnline: (value: boolean) => { online = value; },
    now: () => now,
    lookups: async (count: number) => {
      await Promise.all(Array.from({ length: count }, (_, index) =>
        client.fetchPullRequestsForBranches([
          { owner: "pwrdrvr", repo: "PwrAgent", branch: `branch-${index}` },
        ])));
    },
    step: async () => {
      now += TICK_MS;
      await scheduler.tick();
    },
  };
}

describe("GitHub outage recovery", () => {
  it("reads every PR that came due in an outage within about a minute of the network returning", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 4 }),
      fc.boolean(),
      fc.boolean(),
      // Foreground lookups racing each tick of the outage.
      fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 1, maxLength: 30, size: "max" }),
      async (prCount, focusFirst, visible, outage) => {
        const world = pollingWorld(prCount, new Set(focusFirst ? ["codex:t1"] : []), visible);
        // Never read before, so every PR is due for the whole outage.
        world.setOnline(false);
        for (const lookups of outage) {
          await Promise.all([world.step(), world.lookups(lookups)]);
        }
        world.setOnline(true);
        const restoredAt = world.now();
        while (world.now() - restoredAt < RECOVERY_BOUND_MS) await world.step();
        expect([...world.readAt.keys()].sort()).toEqual(
          Array.from({ length: prCount }, (_, index) => index + 1),
        );
      },
    ), { numRuns: dstRunCount(30) });
  });

  it("counts requests that fail together as one outage", async () => {
    // 2026-12-31 19:02:40: five lookups timed out in the same second and
    // stopped every GitHub read for 15 minutes.
    const world = pollingWorld(1, new Set(), true);
    world.setOnline(false);
    await world.lookups(5);
    expect(world.client.getCooldown()).toEqual({ until: world.now() + 15_000, unanswered: true });
  });

  it("does not keep GitHub paused for a PR whose checks GitHub always refuses", async () => {
    let now = 1_000_000;
    let polls = 0;
    const client = new GithubGraphqlPrClient({
      now: () => now,
      sleep: async () => {},
      getToken: async () => "token",
      request: async (query) => {
        if (!query.includes("PollPullRequests")) {
          throw Object.assign(new Error("Bad gateway"), { status: 502, response: { headers: {} } });
        }
        polls += 1;
        const contexts = { nodes: [], pageInfo: { hasNextPage: true, endCursor: "next" } };
        return { r0: { pullRequest: {
          number: 1,
          url: "https://github.com/pwrdrvr/PwrAgent/pull/1",
          commits: { nodes: [{ commit: { id: "commit", statusCheckRollup: { state: "SUCCESS", contexts } } }] },
        } } };
      },
    });
    const scheduler = new PrPollingScheduler({
      now: () => now,
      listTargets: () => [target(1)],
      getFocusedThreadKeys: () => new Set<string>(),
      isWindowVisible: () => true,
      tryTakeToken: () => true,
      fetchPullRequests: async (refs) => await client.fetchPullRequests(refs),
      getCooldown: (entry) => client.getCooldown(entry.pr.provider),
      applyResults: async () => [],
    });
    for (let elapsed = 0; elapsed < 60 * 60_000; elapsed += TICK_MS) {
      now += TICK_MS;
      await scheduler.tick();
    }
    // Once per 150-second warm cadence, as without any cooldown handling.
    expect(polls).toBe(24);
  });
});
