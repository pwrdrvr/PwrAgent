import fc from "fast-check";
import { expect, it } from "vitest";
import { inferPullRequestStacks } from "@pwragent/shared/stacks/stack-status";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import { GithubPrToolClient } from "../pr-status/github-pr-tool-client";
import { GithubPrFetcher } from "../pr-status/github-pr-fetcher";

const trunk = "main";
const parent = "lower";
const child = "upper";
const url = "https://github.com/fixture/detach-test/pull/2";
const timestamp = (step: number) => new Date(Date.UTC(2026, 0, 1, 0, step)).toISOString();

type Change = "keep" | "rebase" | "rebase-with-parent";
type Scenario = {
  change: Change;
  parentMove: "keep" | "advance" | "rewrite";
  trunkMoves: number;
  rewriteBeforeRetarget: boolean;
  extraChildCommits: number;
  rewriteAgain?: boolean;
  earlierRewrites?: number;
  revisitFormerBase?: boolean;
  reintroduceParent?: boolean;
  adoptCurrentParent?: boolean;
  omitHistory?: boolean;
  omitRange?: boolean;
  pushAtMerge?: boolean;
  retargetDuringComparison?: boolean;
  amendAfterDetach?: boolean;
  adoptSupersededParent?: boolean;
  omitParentHistory?: boolean;
  route?: "card" | "agent";
};

async function replay(scenario: Scenario) {
  // The GitHub mock implements commit reachability. The expected merge decision
  // comes from the modeled operations, independently of the REST response.
  const graph = new Map<string, readonly string[]>();
  function commit(...parents: string[]) {
    const sha = (graph.size + 1).toString(16).padStart(40, "0");
    graph.set(sha, parents);
    return sha;
  }
  function reachable(head: string) {
    const seen = new Set<string>([head]);
    for (const sha of seen) for (const ancestor of graph.get(sha)!) seen.add(ancestor);
    return seen;
  }
  const fork = commit();
  const originalParent = commit(fork);
  const originalChild = commit(originalParent);
  let target = fork;
  for (let index = 0; index < scenario.trunkMoves; index++) target = commit(target);
  const supersededParent = scenario.adoptSupersededParent ? commit(target) : undefined;
  const parentHead = scenario.parentMove === "rewrite" ? commit(target)
    : scenario.parentMove === "advance" ? commit(originalParent) : originalParent;
  let base = parent;
  let head = originalChild;
  const history: Array<{ previousRefName: string; currentRefName: string; createdAt: string }> = [];
  const rewrites: Array<{ beforeCommit: { oid: string }; createdAt: string }> = [];
  const routes: string[] = [];
  const mergedHeads: string[] = [];

  const repoPath = "/repos/fixture/detach-test";
  function readHistory(number: number) {
    routes.push(`graphql:${number}`);
    const pullRequest = number === 1 ? {
      headRefName: parent, headRefOid: parentHead, state: "OPEN",
      headRewrites: {
        pageInfo: { hasPreviousPage: scenario.omitParentHistory ?? false },
        nodes: scenario.parentMove === "rewrite" ? [
          { beforeCommit: { oid: originalParent }, createdAt: timestamp(10) },
          ...(supersededParent ? [{ beforeCommit: { oid: supersededParent }, createdAt: timestamp(28) }] : []),
        ] : [],
      },
    } : {
      baseRefName: base, headRefOid: head,
      timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: history },
      headRewrites: { pageInfo: { hasPreviousPage: scenario.omitHistory ?? false }, nodes: rewrites },
    };
    return { data: { repository: { pullRequest } } };
  }
  function merge(expectedHead: string | undefined) {
    if (scenario.pushAtMerge) head = commit(head, originalParent);
    if (expectedHead && expectedHead !== head) throw new Error("GitHub refused to merge a changed head.");
    mergedHeads.push(head);
  }
  function readRoute(route: string) {
    routes.push(route);
    if (route === "/pulls/2") return {
      number: 2, created_at: timestamp(2), head: { ref: child, sha: head },
      base: { ref: base, sha: base === trunk ? target : parentHead, repo: { default_branch: trunk } },
    };
    if (route.startsWith("/pulls?") && new URLSearchParams(route.split("?")[1]).get("head") === `fixture:${parent}`) {
      return [{ number: 1, state: "open", created_at: timestamp(1), base: { ref: trunk },
        head: { ref: parent, sha: parentHead, repo: { full_name: "fixture/detach-test" } } }];
    }
    if (route.startsWith("/compare/")) {
      if (scenario.retargetDuringComparison) base = parent;
      const [range, query] = route.slice(9).split("?");
      const [from, to] = range!.split("...") as [string, string];
      const before = reachable(from);
      const after = [...reachable(to)];
      const ahead = after.filter((sha) => !before.has(sha)).reverse();
      const pageSize = Number(new URLSearchParams(query).get("per_page"));
      return { merge_base_commit: { sha: after.find((sha) => before.has(sha)) },
        ahead_by: ahead.length, commits: ahead.slice(0, pageSize).map((sha) => ({ sha })) };
    }
    throw new Error(`Unexpected route ${route}`);
  }
  const fetcher = new GithubPrFetcher({
    graphqlClient: { fetchPullRequests: async () => [], fetchPullRequestsForBranches: async () => new Map() } as never,
    discoverGhCommands: async () => ({ selectedCommand: "/fixture/gh" }) as never,
    runGhCommand: async (_command, args) => {
      if (args[0] === "pr" && args[1] === "merge") {
        const match = args.indexOf("--match-head-commit");
        merge(match === -1 ? undefined : args[match + 1]);
        return { stdout: "" };
      }
      if (args[0] !== "api") throw new Error(`Unexpected command ${args.join(" ")}`);
      const body = args[1] === "graphql"
        ? readHistory(Number(args.find((argument) => argument.startsWith("number="))?.slice(7)))
        : readRoute(args[3]!.replace(repoPath.slice(1), ""));
      return { stdout: JSON.stringify(body) };
    },
  });
  const agent = new GithubPrToolClient({ ci: new ForgeCiClient({
    githubToken: async () => "fixture-token", gitlab: { readApi: async () => ({}) as never },
    enabled: () => true, takeToken: () => true,
    fetch: async (input, init) => {
      const { pathname, search } = new URL(String(input));
      if (pathname === "/graphql") return Response.json(readHistory(JSON.parse(String(init?.body)).variables.number));
      if (init?.method === "PUT" && pathname === `${repoPath}/pulls/2/merge`) {
        merge(JSON.parse(String(init.body)).sha);
        return Response.json({ merged: true });
      }
      return Response.json(readRoute(pathname.slice(repoPath.length) + search));
    },
  }) });
  const visible = () => inferPullRequestStacks([
    { number: 1, lifecycleState: "open", headRefName: parent, baseRefName: trunk },
    { number: 2, lifecycleState: "open", headRefName: child, baseRefName: base },
  ], new Set()).length > 0;

  expect(visible()).toBe(true);
  function rewrite(step: number) {
    if (scenario.change === "keep") return;
    rewrites.push({ beforeCommit: { oid: head }, createdAt: timestamp(step) });
    if (scenario.change === "rebase-with-parent") {
      // Retain the original parent but omit its newer tip (or a rewritten tip).
      head = commit(target, originalParent);
    } else {
      head = commit(supersededParent ?? target);
    }
  }
  for (let index = 0; index < (scenario.earlierRewrites ?? 0); index++) rewrite(3 + index);
  if (scenario.rewriteBeforeRetarget) rewrite(20);
  history.push({ previousRefName: base, currentRefName: trunk, createdAt: timestamp(21) });
  base = trunk;
  if (!scenario.rewriteBeforeRetarget) rewrite(22);
  if (scenario.rewriteAgain) rewrite(23);
  if (scenario.revisitFormerBase) {
    history.push(
      { previousRefName: trunk, currentRefName: parent, createdAt: timestamp(24) },
      { previousRefName: parent, currentRefName: trunk, createdAt: timestamp(26) },
    );
    rewrite(25);
  }
  for (let index = 0; index < scenario.extraChildCommits; index++) head = commit(head);
  if (scenario.amendAfterDetach) {
    rewrites.push({ beforeCommit: { oid: head }, createdAt: timestamp(30) });
    head = commit(graph.get(head)![0]!);
  }
  if (scenario.reintroduceParent) head = commit(head, originalParent);
  if (scenario.adoptCurrentParent) head = commit(head, parentHead);
  expect(visible()).toBe(false);
  const checkedHead = head;

  const request = scenario.route === "agent"
    ? agent.execute("merge_pull_request", { number: 2, expectedHeadSha: checkedHead }, {
      repository: { provider: "github", host: "github.com", owner: "fixture", repo: "detach-test" },
      branch: child, directories: [], attached: [], privateRoots: [], defaultMergeMethod: () => "squash",
    }).then(() => url)
    : fetcher.mergePullRequest({ pullRequest: url, method: "squash", checkStackOrder: true }).then((merged) => merged.mergedUrl);
  const result = await request.then((merged) => ({ merged }), (error: unknown) => ({ error }));

  // A detached head needs positive evidence, including the comparison page.
  const detached = scenario.change === "rebase" && !scenario.omitHistory && !scenario.reintroduceParent
    && !scenario.omitRange && !scenario.adoptSupersededParent && !scenario.omitParentHistory && !scenario.retargetDuringComparison;
  if (scenario.adoptCurrentParent) {
    expect({
      result, comparisons: routes.filter((route) => route.startsWith("/compare/")).length,
    }).toMatchObject({
      result: { error: { code: "stack_parent_open", message: expect.stringContaining("depends on #1") } },
      comparisons: 1,
    });
    expect(mergedHeads).toEqual([]);
  } else if (detached && !scenario.pushAtMerge) {
    expect(result).toEqual({ merged: url });
    expect(mergedHeads).toEqual([checkedHead]);
  } else {
    expect(result).toMatchObject({ error: scenario.pushAtMerge
      ? { message: expect.stringContaining("changed head") }
      : { code: "stack_parent_open", ...(scenario.retargetDuringComparison
        ? { message: expect.stringContaining("base changed") } : {}) } });
    expect(mergedHeads).toEqual([]);
  }
  return routes;
}

const detached: Scenario = {
  change: "rebase", parentMove: "advance", trunkMoves: 1, rewriteBeforeRetarget: false, extraChildCommits: 1,
};

it.each([0, 1, 3, 7])("merges a detached layer with %i earlier rewrites within the same request budget", async (earlierRewrites) => {
  const routes = await replay({ ...detached, earlierRewrites });
  expect(routes).toHaveLength(7);
  expect(new Set(routes).size).toBe(6);
  expect(routes.at(-1)).toBe("/pulls/2");
});

it("merges a former layer rebuilt at the original trunk tip", async () => {
  await replay({ ...detached, parentMove: "keep", trunkMoves: 0, extraChildCommits: 0 });
});

it("keeps holding a former layer whose rewrite retains an older parent commit", async () => {
  await replay({ ...detached, change: "rebase-with-parent", parentMove: "rewrite" });
});

it("keeps holding when a later head brings back a parent dropped two rewrites ago", async () => {
  await replay({ ...detached, parentMove: "rewrite", rewriteAgain: true, reintroduceParent: true });
});

it("keeps holding when the bounded page cannot prove that the old parent commits are gone", async () => {
  await replay({ ...detached, extraChildCommits: 64, omitRange: true });
});

it.each([0, 1, 3, 7])("identifies a live dependency without rereading %i earlier rewrites", async (earlierRewrites) => {
  // The former parent was independently rewritten, then its current tip
  // entered the child after detachment. The earlier heads cannot name it.
  await replay({ ...detached, parentMove: "rewrite", earlierRewrites, adoptCurrentParent: true });
});

it("does not merge a different head from the one proved detached", async () => {
  await replay({ ...detached, pushAtMerge: true });
});

it.each(["card", "agent"] as const)("holds a superseded former parent tip via the %s", async (route) => {
  await replay({ ...detached, parentMove: "rewrite", adoptSupersededParent: true, route });
});

it("keeps the hold when the former parent's force-push history is incomplete", async () => {
  await replay({ ...detached, parentMove: "rewrite", omitParentHistory: true });
});

it.each(["card", "agent"] as const)("rechecks a detached base before a direct %s merge", async (route) => {
  await replay({ ...detached, retargetDuringComparison: true, route });
});

it("allows a detached child to amend its last commit and retain its first", async () => {
  await replay({ ...detached, rewriteBeforeRetarget: true, amendAfterDetach: true });
});

it("checks detached layers against a commit graph as their base and head change", async () => {
  const scenario = fc.record({
    change: fc.constantFrom("keep" as const, "rebase" as const, "rebase-with-parent" as const),
    parentMove: fc.constantFrom("keep" as const, "advance" as const, "rewrite" as const), trunkMoves: fc.nat({ max: 16 }),
    rewriteBeforeRetarget: fc.boolean(), extraChildCommits: fc.nat({ max: 4 }),
    rewriteAgain: fc.boolean(), revisitFormerBase: fc.boolean(), omitHistory: fc.boolean(), reintroduceParent: fc.boolean(),
  });
  await fc.assert(fc.asyncProperty(scenario, async (input) => {
    await replay(input);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 60) });
});

it("checks superseded tips, truncated parent history, amendments, and retarget races on both merge routes", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("superseded", "truncated", "amend", "retarget"), fc.constantFrom("card", "agent" as const),
    fc.nat({ max: 12 }), fc.integer({ min: 1, max: 4 }),
    async (event, route, trunkMoves, extraChildCommits) => {
      await replay({
        ...detached, route, trunkMoves, extraChildCommits, parentMove: "rewrite",
        adoptSupersededParent: event === "superseded", omitParentHistory: event === "truncated",
        rewriteBeforeRetarget: event === "amend", amendAfterDetach: event === "amend",
        retargetDuringComparison: event === "retarget",
      });
    },
  ), { numRuns: Number(process.env.MBT_RUNS ?? 20) });
});
