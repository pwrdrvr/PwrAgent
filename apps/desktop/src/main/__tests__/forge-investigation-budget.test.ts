import { expect, it, vi } from "vitest";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import { GithubPrToolClient } from "../pr-status/github-pr-tool-client";
import { PrStatusTokenBucket } from "../pr-status/pr-status-token-bucket";
import { ctx, pull, repo } from "./github-pr-tool-test-fixture";

function investigation() {
  const bucket = new PrStatusTokenBucket();
  const now = Date.now();
  let revision = 1;
  let signedIn = true;
  let bodies = 0;
  let charges = 0;
  const ci = new ForgeCiClient({
    githubToken: async () => signedIn ? "fixture" : null,
    gitlab: { readApi: vi.fn() },
    enabled: () => true,
    takeToken: () => {
      if (!bucket.tryTake(now)) return false;
      charges++;
      return true;
    },
    refundToken: () => {
      charges--;
      bucket.refund(now);
    },
    fetch: async (url, init) => {
      const etag = `"${revision}"`;
      if (new Headers(init?.headers).get("if-none-match") === etag) return new Response(null, { status: 304 });
      bodies++;
      const number = Number(String(url).split("/").at(-1));
      if (init?.method === "POST") {
        const reviewThreads = { nodes: [], pageInfo: { hasNextPage: false } };
        return Response.json({ data: { repository: { pullRequest: { reviewThreads } } } });
      }
      const body = number ? pull(number, { title: String(revision) }) : { check_runs: [], statuses: [] };
      return Response.json(body, { headers: { etag } });
    },
  });
  const pr = new GithubPrToolClient({ ci });
  return {
    read: (number: number) => pr.execute("get_pull_request", { number }, ctx()),
    checks: (number: number) => ci.execute("get_commit_checks", repo, { headSha: number.toString(16).padStart(40, "0") }),
    reviews: (number: number) => pr.execute("list_pull_request_review_threads", { number }, ctx()),
    change: () => revision++,
    signOut: () => { signedIn = false; },
    counts: () => ({ bodies, charges }),
  };
}

it("can inspect five PRs, their reviews and both checks feeds when all responses change", async () => {
  const h = investigation();
  for (let i = 1; i <= 5; i++) await h.read(i);
  h.change();
  for (let i = 1; i <= 5; i++) {
    await h.read(i);
    await h.reviews(i);
    await h.checks(i);
  }
  expect(h.counts()).toEqual({ bodies: 25, charges: 25 });
});

it("revalidates repeat PR and check reads and only charges changed responses", async () => {
  const h = investigation();
  await h.read(1);
  await h.checks(1);
  await h.read(1);
  await h.checks(1);
  expect(h.counts()).toEqual({ bodies: 3, charges: 3 });
  h.change();
  expect(await h.read(1)).toMatchObject({ pullRequest: { title: "2" } });
  expect(h.counts()).toEqual({ bodies: 4, charges: 4 });
});

it("spends nothing when authentication fails before dispatch", async () => {
  const h = investigation();
  h.signOut();
  await expect(h.read(1)).rejects.toMatchObject({ code: "unauthenticated" });
  expect(h.counts()).toEqual({ bodies: 0, charges: 0 });
});
