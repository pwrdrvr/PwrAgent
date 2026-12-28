import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ForgeCiClient, MERGE_PREFLIGHT_RETRY_DELAYS_MS, MERGE_PREFLIGHT_RETRY_WINDOW_MS } from "../pr-status/forge-ci-client";
import { describeForgeTransportFailure } from "../pr-status/forge-transport-failure";
import type { ForgeRepository } from "../pr-status/forge-tool-contract";
import { GithubPrFetcher, installGithubMergeStackTransport } from "../pr-status/github-pr-fetcher";

/*
 * What a forge request that fails in transit promises:
 *
 *   1. The operator reads what happened (timeout, DNS, dropped connection,
 *      HTTP status) and never a list of causes PwrAgent did not observe.
 *   2. An operator merge's stack reads survive a brief network failure.
 *      Each attempt pays one token, and the last one starts inside the window.
 *   3. A write is sent once, whatever fails.
 *   4. A merge whose stack read failed runs no merge and says so.
 */
const REPO: ForgeRepository = { provider: "github", host: "github.com", owner: "fixture", repo: "project" };
const PULL = "repos/fixture/project/pulls/5943";
const ATTEMPTS = MERGE_PREFLIGHT_RETRY_DELAYS_MS.length + 1;

type Failure = { code?: string; says: RegExp; retryable: boolean; make: () => Error };
const fetchFailed = (cause?: unknown) => new TypeError("fetch failed", { cause });
const coded = (code: string) => Object.assign(new Error(`secret-detail ${code}`), { code });
const viaFetch = (code: string, says: RegExp, retryable = true): Failure =>
  ({ code, says, retryable, make: () => fetchFailed(coded(code)) });
const FAILURES: Failure[] = [
  viaFetch("UND_ERR_CONNECT_TIMEOUT", /connection to github\.com timed out/),
  viaFetch("ENOTFOUND", /look up the address of github\.com/),
  viaFetch("EAI_AGAIN", /look up the address of github\.com/),
  viaFetch("ENETUNREACH", /no network route to github\.com/),
  viaFetch("ECONNRESET", /connection to github\.com dropped/),
  viaFetch("ECONNREFUSED", /github\.com refused the connection/),
  viaFetch("SELF_SIGNED_CERT_IN_CHAIN", /could not be verified/, false),
  { code: "ETIMEDOUT", says: /timed out/, retryable: true, make: () => fetchFailed(new AggregateError([coded("ETIMEDOUT")])) },
  { says: /connection to github\.com failed\.$/, retryable: true, make: () => fetchFailed() },
  { says: /within 30 seconds/, retryable: true, make: () => new DOMException("The operation was aborted due to timeout", "TimeoutError") },
];
const failure = fc.constantFrom(...FAILURES);

function harness(respond: (call: number) => Response | Error | Promise<Response>, takeToken = () => true) {
  const sentAt: number[] = [];
  const warn = vi.fn();
  const ci = new ForgeCiClient({
    githubToken: async () => "fixture-token", gitlab: { readApi: vi.fn() }, enabled: () => true, takeToken, logger: { warn },
    fetch: async () => {
      sentAt.push(Date.now());
      const answer = await respond(sentAt.length);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  return { ci, sentAt, warn };
}

const settle = async <T>(work: Promise<T>): Promise<{ value?: T; error?: Error & { code?: string } }> => {
  const settled = work.then((value) => ({ value }), (error: Error) => ({ error }));
  await vi.runAllTimersAsync();
  return await settled;
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("reports the observed failure and nothing speculative, with its code in the log", async () => {
  for (const item of FAILURES) {
    const { ci, sentAt, warn } = harness(() => item.make());
    const { error } = await settle(ci.requestGithub(REPO, { path: PULL }));
    expect(error).toMatchObject({ code: "provider_error", message: expect.stringMatching(item.says) });
    expect(error!.message).not.toMatch(/MiB|CLI login|permission|secret-detail|fetch failed/);
    if (item.code) {
      expect(error!.message).toContain(`(${item.code})`);
      expect(warn).toHaveBeenCalledWith("forge provider cooldown armed", expect.objectContaining({ error: expect.stringContaining(item.code) }));
    }
    // Background and agent reads keep their single attempt.
    expect(sentAt).toHaveLength(1);
  }
});

it.each([
  [500, "GET"], [502, "GET"], [401, "GET"], [403, "GET"], [404, "GET"], [410, "GET"], [418, "GET"], [502, "POST"], [403, "POST"],
] as const)("reports HTTP %i for a %s without causes that status rules out", async (status, method) => {
  const { ci } = harness(() => new Response(null, { status }));
  const { error } = await settle(ci.requestGithub(REPO, { path: PULL, method }));
  expect(error!.message).toContain(`HTTP ${status}`);
  expect(error!.message).not.toMatch(/MiB|Actions, Checks/);
  if (status >= 500) expect(error!.message).not.toMatch(/sign in|account/i);
});

it("does not call a bug a network failure", () => {
  for (const error of [new TypeError("x is not a function"), new Error("boom"), new SyntaxError("Unexpected token"), "fetch failed"]) {
    expect(describeForgeTransportFailure(error, "github.com", 30_000)).toBeUndefined();
  }
});

it("retries an operator merge read exactly while the failure can pass", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(failure, { minLength: 1, maxLength: ATTEMPTS + 1 }), fc.integer({ min: 0, max: 30_000 }),
    async (failures, latency) => {
      const started = Date.now();
      const { ci, sentAt } = harness(async (call) => {
        await new Promise((resolve) => setTimeout(resolve, latency));
        const next = failures[call - 1];
        if (next) throw next.make();
        return Response.json({ ok: true });
      });
      const { value, error } = await settle(ci.requestGithubForOperatorMergePreflight(REPO, { path: PULL }));

      // Oracle: walk the attempts from the published delays and window.
      let expected = 1;
      for (let at = 0; expected <= failures.length; expected++) {
        const delay = MERGE_PREFLIGHT_RETRY_DELAYS_MS[expected - 1];
        at += latency;
        if (delay === undefined || !failures[expected - 1]!.retryable || at + delay > MERGE_PREFLIGHT_RETRY_WINDOW_MS) break;
        at += delay;
      }
      expect(sentAt).toHaveLength(expected);
      expect(sentAt.at(-1)! - started).toBeLessThanOrEqual(MERGE_PREFLIGHT_RETRY_WINDOW_MS);
      if (expected > failures.length) expect(value).toEqual({ ok: true });
      else expect(error).toMatchObject({ code: "provider_error", message: expect.stringMatching(failures[expected - 1]!.says) });
    },
  ), { numRuns: 60 });
});

it.each([1, 2, 3])("pays one token per attempt and reports the network failure when %i run out", async (shared) => {
  let tokens = shared;
  let down = false;
  const { ci, sentAt } = harness(() => down ? fetchFailed(coded("ENOTFOUND")) : Response.json({}), () => tokens-- > 0);
  // Spend the operator reserve first, so that every attempt draws a counted shared token.
  for (let read = 0; read < 20; read++) await ci.requestGithubForOperatorMergePreflight(REPO, { path: PULL });
  expect(tokens).toBe(shared);
  down = true;
  sentAt.length = 0;
  const { error } = await settle(ci.requestGithubForOperatorMergePreflight(REPO, { path: PULL }));
  expect(sentAt).toHaveLength(Math.min(shared, ATTEMPTS));
  expect(error).toMatchObject({ code: "provider_error", message: expect.stringMatching(/look up the address/) });
});

it("sends a write once, whatever fails", async () => {
  for (const item of FAILURES) {
    for (const request of [
      { path: PULL, method: "PUT" as const },
      { path: PULL, beforeDispatch: () => {} },
      { path: "", graphql: true, body: { query: "mutation Merge { mergePullRequest { clientMutationId } }" } },
    ]) {
      const { ci, sentAt } = harness(() => item.make());
      expect((await settle(ci.requestGithubForOperatorMergePreflight(REPO, request))).error).toBeDefined();
      expect(sentAt).toHaveLength(1);
    }
  }
});

it("stops waiting to retry when the merge is cancelled", async () => {
  const { ci, sentAt } = harness(() => fetchFailed(coded("ECONNRESET")));
  const controller = new AbortController();
  const read = ci.requestGithubForOperatorMergePreflight(REPO, { path: PULL }, controller.signal);
  setTimeout(() => controller.abort(), 100);
  expect((await settle(read)).error).toMatchObject({ code: "cancelled" });
  expect(sentAt).toHaveLength(1);
});

it("merges after a dropped stack read, and says nothing was merged when the network stays down", async () => {
  const head = "a".repeat(40);
  const pullRequest = "https://github.com/fixture/project/pull/5943";
  for (const down of [1, Number.POSITIVE_INFINITY]) {
    const { ci } = harness((call) => call <= down ? fetchFailed(coded("UND_ERR_CONNECT_TIMEOUT")) : call === down + 1
      ? Response.json({ number: 5943, state: "open", created_at: "2026-12-28T00:00:00Z",
        head: { ref: "patch", sha: head }, base: { ref: "main", repo: { default_branch: "main" } } })
      : Response.json({ data: { repository: { pullRequest: {
        baseRefName: "main", headRefOid: head, timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: [] },
      } } } }));
    const runGhCommand = vi.fn(async () => ({ stdout: "" }));
    const github = new GithubPrFetcher({ discoverGhCommands: async () => ({ selectedCommand: "/fixture/gh" }) as never, runGhCommand });
    const uninstall = installGithubMergeStackTransport(ci);
    try {
      const { value, error } = await settle(github.mergePullRequest({ pullRequest, method: "squash", checkStackOrder: true }));
      if (down === 1) {
        expect(value).toMatchObject({ mergedUrl: pullRequest });
        expect(runGhCommand).toHaveBeenCalledTimes(1);
      } else {
        expect(error!.message).toBe("The connection to github.com timed out (UND_ERR_CONNECT_TIMEOUT). Nothing was merged.");
        expect(runGhCommand).not.toHaveBeenCalled();
      }
    } finally {
      uninstall();
    }
  }
});
