import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { GitLabPrFetcher, type GitLabMrPayload } from "../pr-status/gitlab-pr-fetcher";

/*
 * GitLab's REST detail carries no line counts, so a merge request observed
 * through REST (a lone watched MR, an attach, a manual refresh, a poll node
 * GraphQL could not vouch for) gets them from a GraphQL read, and the poll
 * gets them inline. Whatever path observes a head, the PR card must show:
 *
 * - that head's stats once GitLab has revealed them, never another head's;
 * - all four counts or none, never part of the diff;
 * - the same stats on every later observation of that head (no flicker
 *   when the poll and REST paths alternate);
 * - a stats read only when no poll has answered for the head and no read
 *   has, so watching an MR costs at most one extra request per push rather
 *   than one per poll, and none when the poll carried the stats.
 */

const host = "gitlab.example.com";
const project = "team/project";
const prefix = `projects/${encodeURIComponent(project)}/merge_requests`;
const discover = async () => ({ selectedCommand: "/fixture/glab", candidates: [] });
const ref = (number: number) => ({ host, owner: "team", repo: "project", number });

type Stats = { additions: number; deletions: number; changedFiles: number; commitCount: number };
type Answer = "ready" | "preparing" | "moved" | "error";
type Op =
  | { kind: "push"; stats: Stats }
  // A refused node is one the poll cannot vouch for (here, an unchecked merge
  // status); its status comes from the REST detail.
  | { kind: "poll"; answer: "ready" | "preparing"; refused: boolean; read: Answer }
  | { kind: "rest"; read: Answer };

const stats = fc.record({
  additions: fc.nat(5_000),
  deletions: fc.nat(5_000),
  changedFiles: fc.nat(200),
  commitCount: fc.integer({ min: 1, max: 60 }),
});
const read = fc.constantFrom<Answer>("ready", "preparing", "moved", "error");
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("push" as const), stats }),
  fc.record({ kind: fc.constant("poll" as const), answer: fc.constantFrom("ready", "preparing"), refused: fc.boolean(), read }),
  fc.record({ kind: fc.constant("rest" as const), read }),
);

function restMr(iid: number, sha: string): GitLabMrPayload {
  return {
    iid, web_url: `https://${host}/${project}/-/merge_requests/${iid}`, state: "opened",
    title: `MR ${iid}`, draft: false, source_branch: `branch-${iid}`, target_branch: "main", sha,
    detailed_merge_status: "mergeable", has_conflicts: false, created_at: "2026-11-01T00:00:00Z",
    head_pipeline: { status: "success", sha },
  };
}

function summary(value: Stats | null) {
  return value && { additions: value.additions, deletions: value.deletions, fileCount: value.changedFiles };
}

function pollNode(iid: number, sha: string, value: Stats | null, refused: boolean) {
  return {
    iid: String(iid), webUrl: `https://${host}/${project}/-/merge_requests/${iid}`, state: "opened",
    title: `MR ${iid}`, draft: false, sourceBranch: `branch-${iid}`, targetBranch: "main", diffHeadSha: sha,
    // The REST serializer rechecks an unchecked MR, so the poll hands it over.
    detailedMergeStatus: refused ? "UNCHECKED" : "MERGEABLE", conflicts: false,
    createdAt: "2026-11-01T00:00:00Z", mergedAt: null, closedAt: null,
    commitCount: value?.commitCount ?? null, diffStatsSummary: summary(value),
    userPermissions: { canMerge: true },
    headPipeline: { status: "SUCCESS", sha, ref: `branch-${iid}`, path: null, project: { id: "gid://gitlab/Project/1" } },
  };
}

const counts = (pr: PrSummary | undefined) => pr && {
  additions: pr.additions, deletions: pr.deletions, changedFiles: pr.changedFiles, commitCount: pr.commitCount,
};
const none = { additions: undefined, deletions: undefined, changedFiles: undefined, commitCount: undefined };

async function replay(ops: Op[]) {
  // MR 2 rides along so the poll takes the GraphQL page (it needs two MRs).
  const companion = { additions: 1, deletions: 1, changedFiles: 1, commitCount: 1 };
  let head = { sha: "head-0", stats: { additions: 10, deletions: 2, changedFiles: 3, commitCount: 1 } as Stats };
  let heads = 0;
  let current: Op | undefined;
  const statsReads = new Map<string, number>();
  const run = vi.fn(async (_command: string, args: string[]) => {
    const endpoint = args.at(-1)!;
    const query = args.find((arg) => arg.startsWith("query=")) ?? "";
    if (endpoint === "graphql" && query.includes("PwrAgentMergeRequestDiffStats")) {
      statsReads.set(head.sha, (statsReads.get(head.sha) ?? 0) + 1);
      const answer = current && current.kind !== "push" ? current.read : "error";
      if (answer === "error") throw Object.assign(new Error("exit 1"), { stdout: "HTTP/2 403\r\n\r\n{}" });
      const sha = answer === "moved" ? `${head.sha}-pushed-meanwhile` : head.sha;
      const value = answer === "preparing" ? null : head.stats;
      return JSON.stringify({ data: { project: { mergeRequest: {
        diffHeadSha: sha, commitCount: value?.commitCount ?? null, diffStatsSummary: summary(value),
      } } } });
    }
    if (endpoint === "graphql") {
      const poll = current?.kind === "poll" ? current : undefined;
      return JSON.stringify({ data: { project: { mergeRequests: {
        nodes: [
          pollNode(1, head.sha, poll?.answer === "ready" ? head.stats : null, poll?.refused === true),
          pollNode(2, "head-companion", companion, false),
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      } } } });
    }
    if (endpoint === `${prefix}/1`) return JSON.stringify(restMr(1, head.sha));
    if (endpoint === `${prefix}/2`) return JSON.stringify(restMr(2, "head-companion"));
    if (endpoint === `projects/${encodeURIComponent(project)}`) return JSON.stringify({ merge_trains_enabled: false });
    throw new Error(`Unexpected fake transport request ${endpoint}`);
  });
  const gitlab = new GitLabPrFetcher({ discover, run, tryTakeRequestToken: () => true });

  // The oracle: what GitLab has revealed for each head, which heads it
  // refused, and how many stats reads each head should have cost.
  const revealed = new Map<string, Stats>();
  const refused = new Set<string>();
  const reads = new Map<string, number>();
  for (const step of ops) {
    current = step;
    if (step.kind === "push") {
      head = { sha: `head-${++heads}`, stats: step.stats };
      continue;
    }
    let observed: PrSummary | undefined;
    if (step.kind === "poll") {
      const results = await gitlab.pollProject([ref(1), ref(2)], { takeFirstRequestToken: () => true, defer: vi.fn() });
      observed = results.find((pr) => pr.number === 1);
      expect(counts(results.find((pr) => pr.number === 2))).toEqual(companion);
    } else {
      observed = await gitlab.fetchByRef(ref(1));
    }
    // A poll page's stats count even for a node handed to the REST detail.
    if (step.kind === "poll" && step.answer === "ready") revealed.set(head.sha, head.stats);
    const viaRest = step.kind === "rest" || step.refused;
    if (viaRest && !revealed.has(head.sha) && !refused.has(head.sha)) {
      reads.set(head.sha, (reads.get(head.sha) ?? 0) + 1);
      if (step.read === "ready") revealed.set(head.sha, head.stats);
      else refused.add(head.sha);
    }
    expect(observed?.headSha).toBe(head.sha);
    expect(counts(observed)).toEqual(revealed.get(head.sha) ?? none);
    expect(statsReads.get(head.sha) ?? 0).toBe(reads.get(head.sha) ?? 0);
  }
}

it("shows a GitLab head's diff stats on every path once revealed, all or nothing, read once per head", async () => {
  await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 24, size: "max" }), replay), {
    examples: [
      // A lone watched MR: REST status, then one stats read, then the cache.
      [[{ kind: "rest", read: "ready" }, { kind: "rest", read: "error" }]],
      // The poll reveals the stats; a REST refresh of that head must keep them.
      [[{ kind: "poll", answer: "ready", refused: false, read: "error" }, { kind: "rest", read: "error" }]],
      // A node the poll hands to REST (no CI pipeline, say) keeps the stats
      // the page carried, without a read of its own.
      [[{ kind: "poll", answer: "ready", refused: true, read: "error" }]],
      // A diff still being prepared must not hide stats the head already has.
      [[{ kind: "rest", read: "ready" }, { kind: "poll", answer: "preparing", refused: false, read: "error" }]],
      // Stats for a head pushed during the read belong to that head, not this one.
      [[{ kind: "rest", read: "moved" }, { kind: "push", stats: { additions: 1, deletions: 0, changedFiles: 1, commitCount: 2 } },
        { kind: "rest", read: "ready" }]],
    ],
  });
});
