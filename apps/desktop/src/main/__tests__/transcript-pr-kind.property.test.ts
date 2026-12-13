import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptPullRequestStatuses } from "@pwragent/shared/contracts/navigation";
import { getForgeNumberKinds, resetForgeNumberKinds } from "../pr-status/forge-number-kinds";
import { GithubGraphqlPrClient } from "../pr-status/github-graphql-client";
import { PrPollingScheduler, TIER_CADENCE_MS } from "../pr-status/pr-polling-scheduler";
import { TranscriptPrSubscriptions } from "../pr-status/transcript-pr-subscriptions";

/*
 * The rule: GitHub numbers issues, PRs and stacks from one sequence, so a
 * transcript `/pull/N` link can name an issue or a stack. Once GitHub answers
 * NOT_FOUND for `pullRequest(N)` in a repository that resolved, that link is
 * never polled as a PR again, and the poll reports no provider outage for it.
 *
 * Before the fix the link stayed a transcript target with no status: every
 * focused poll asked for it again and logged "No fresh status returned;
 * provider may be unavailable" for it.
 */

function prNode(number: number) {
  return {
    number,
    title: `PR ${number}`,
    url: `https://github.com/example/project/pull/${number}`,
    state: "OPEN",
    isDraft: false,
    commits: { totalCount: 1, nodes: [{ commit: { id: `c${number}`, oid: `o${number}`, statusCheckRollup: null } }] },
  };
}

/** The forge: each number is a PR or not. Aliases follow `buildBatchedPrQuery`. */
function forge(pullRequests: ReadonlySet<number>, requested: number[]) {
  return async (_query: string, variables: Record<string, string | number>) => {
    const data: Record<string, unknown> = {};
    const errors: unknown[] = [];
    for (let index = 0; `p${index}` in variables; index += 1) {
      const number = Number(variables[`p${index}`]);
      requested.push(number);
      if (pullRequests.has(number)) {
        data[`r${index}`] = { pullRequest: prNode(number) };
      } else {
        data[`r${index}`] = { pullRequest: null };
        errors.push({ type: "NOT_FOUND", path: [`r${index}`, "pullRequest"], message: `Could not resolve to a PullRequest with the number of ${number}.` });
      }
    }
    if (errors.length) throw Object.assign(new Error("partial"), { data, errors });
    return data;
  };
}

function harness(pullRequests: ReadonlySet<number>, numbers: readonly number[]) {
  const requested: number[] = [];
  const warnings: string[] = [];
  const published: TranscriptPullRequestStatuses[] = [];
  const subscriptions = new TranscriptPrSubscriptions();
  const client = new GithubGraphqlPrClient({ request: forge(pullRequests, requested), getToken: async () => "token", sleep: async () => {} });
  const scheduler = new PrPollingScheduler({
    listTargets: () => subscriptions.targets(),
    getFocusedThreadKeys: () => new Set(),
    isWindowVisible: () => true,
    tryTakeToken: () => true,
    fetchPullRequests: async (refs) => await client.fetchPullRequests(refs),
    applyResults: async (prs, fetchedAt) => {
      subscriptions.observe(prs, fetchedAt);
      return [];
    },
    // The owner's wiring (DesktopAppServerService.ensurePrPollingSchedulerStarted).
    onPollUnavailable: (targets, failed) => {
      const notPullRequests = failed ? new Set<string>() : subscriptions.applyKnownKinds(targets.map((target) => target.prKey));
      for (const target of targets) if (!notPullRequests.has(target.prKey)) warnings.push(target.prKey);
    },
    onTargetsHandled: (keys) => subscriptions.markHandled(keys),
  });
  subscriptions.set(1, {
    removedUrls: [],
    updates: numbers.map((number) => ({ url: `https://github.com/example/project/pull/${number}`, visible: true })),
  }, (statuses) => published.push(statuses));
  return { requested, warnings, published, subscriptions, scheduler };
}

async function pollRounds(scheduler: PrPollingScheduler, rounds: number): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await scheduler.tick();
    await vi.advanceTimersByTimeAsync(TIER_CADENCE_MS.focused + 1);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  resetForgeNumberKinds();
});
afterEach(() => {
  vi.useRealTimers();
  resetForgeNumberKinds();
});

describe("transcript PR links that name an issue or a stack", () => {
  it("polls an issue number once, then never again, and reports no outage", async () => {
    const { requested, warnings, published, subscriptions, scheduler } = harness(new Set([888]), [888, 889]);
    await pollRounds(scheduler, 4);
    expect(requested.filter((number) => number === 889)).toEqual([889]);
    expect(requested.filter((number) => number === 888).length).toBeGreaterThanOrEqual(4);
    expect(warnings).toEqual([]);
    expect(subscriptions.isNotPullRequest("github.com/example/project#889")).toBe(true);
    expect(published).toContainEqual({ statuses: [], notPullRequests: ["github.com/example/project#889"] });
  });

  it("answers a later window from the learned kind without asking GitHub", async () => {
    const first = harness(new Set(), [5390]);
    await pollRounds(first.scheduler, 1);
    const second = new TranscriptPrSubscriptions();
    const snapshot = second.set(2, { removedUrls: [], updates: [{ url: "https://github.com/Example/Project/pull/5390/files", visible: true }] }, vi.fn());
    expect(snapshot.notPullRequests).toEqual(["github.com/example/project#5390"]);
    expect(second.targets()).toEqual([]);
  });

  it("never treats a missing repository as a number that is not a PR", async () => {
    const subscriptions = new TranscriptPrSubscriptions();
    const client = new GithubGraphqlPrClient({
      request: async () => {
        throw Object.assign(new Error("partial"), {
          data: { r0: null },
          errors: [{ type: "NOT_FOUND", path: ["r0"], message: "Could not resolve to a Repository" }],
        });
      },
      getToken: async () => "token",
      sleep: async () => {},
    });
    await client.fetchPullRequests([{ owner: "example", repo: "gone", number: 3 }]);
    expect(getForgeNumberKinds().size).toBe(0);
    subscriptions.set(1, { removedUrls: [], updates: [{ url: "https://github.com/example/gone/pull/3", visible: true }] }, vi.fn());
    expect(subscriptions.targets()).toHaveLength(1);
  });

  it("holds for any mix of PR and non-PR numbers", async () => {
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(fc.record({ number: fc.integer({ min: 1, max: 400 }), pullRequest: fc.boolean() }), {
        minLength: 1, maxLength: 12, selector: (entry) => entry.number,
      }),
      fc.integer({ min: 2, max: 4 }),
      async (entries, rounds) => {
        resetForgeNumberKinds();
        const pullRequests = new Set(entries.filter((entry) => entry.pullRequest).map((entry) => entry.number));
        const { requested, warnings, scheduler } = harness(pullRequests, entries.map((entry) => entry.number));
        await pollRounds(scheduler, rounds);
        for (const { number, pullRequest } of entries) {
          const asked = requested.filter((value) => value === number).length;
          if (pullRequest) expect(asked).toBeGreaterThanOrEqual(rounds);
          else expect(asked).toBe(1);
        }
        expect(warnings).toEqual([]);
      },
    ), { numRuns: 25 });
  });
});
