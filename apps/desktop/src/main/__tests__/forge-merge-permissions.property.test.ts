import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import {
  pullRequestMergeMethods,
  pullRequestUrlForge,
  resolvePullRequestMergeOffer,
} from "@pwragent/shared/pull-request-merge-offer";
import { parsePullRequestReferenceUrl } from "../pr-status/forge-reference";
import { buildBatchedPrQuery } from "../pr-status/github-graphql-client";
import { GitLabPrFetcher } from "../pr-status/gitlab-pr-fetcher";
import { PrReviewOfferCoordinator } from "../pr-status/pr-review-offer-coordinator";
import { computePrStatusTransition } from "../pr-status/pr-transitions";
import { mergeThreadPullRequest, type ThreadPullRequestMergeDeps } from "../pr-status/thread-pull-request-merge";

const discovery = {
  selectedCommand: "/fixture/glab",
  candidates: [{ command: "/fixture/glab", source: "config" as const, executable: true, selected: true, version: "1.75.0" }],
};

describe("Forge merge permission and GitLab MBT + scaling probes", () => {
  it("differential URL parity: pullRequestUrlForge agrees with parsePullRequestReferenceUrl and mergeThreadPullRequest", async () => {
    const seg = fc.constantFrom("team", "sub", "group", "app", "orbit");
    const urlArb = fc.oneof(
      fc.tuple(
        fc.constantFrom("github.com", "ghe.example.com"),
        seg,
        seg,
        fc.integer({ min: 1, max: 999 }),
        fc.constantFrom("", "/files", "/commits", "?w=1#diff-1"),
      ).map(([host, org, repo, num, suffix]) => ({
        expectedForge: "github" as const,
        url: `https://${host}/${org}/${repo}/pull/${num}${suffix}`,
      })),
      fc.tuple(
        fc.constantFrom("gitlab.com", "code.example.com"),
        fc.array(seg, { minLength: 1, maxLength: 3 }),
        seg,
        fc.boolean(),
        fc.integer({ min: 1, max: 999 }),
        fc.constantFrom("", "/diffs", "/commits", "?tab=notes#note_1"),
      ).map(([host, groups, repo, hasDash, num, suffix]) => ({
        expectedForge: "gitlab" as const,
        url: `https://${host}/${groups.join("/")}/${repo}${hasDash ? "/-" : ""}/merge_requests/${num}${suffix}`,
      })),
    );

    await fc.assert(fc.asyncProperty(urlArb, async ({ expectedForge, url }) => {
      const forge = pullRequestUrlForge(url);
      const parsed = parsePullRequestReferenceUrl(url);
      expect(forge).toBe(expectedForge);
      expect(parsed?.kind).toBe(expectedForge);

      const pr: PrSummary = {
        provider: parsed!.provider,
        org: parsed!.org,
        repo: parsed!.repo,
        number: parsed!.number,
        state: "passing",
        lifecycleState: "open",
        reviewState: "ready_for_review",
        mergeState: "mergeable",
        viewerCanMerge: true,
        url,
      };
      const offer = resolvePullRequestMergeOffer({ pr });
      expect(offer.kind).toBe("merge");
      if (offer.kind === "merge") {
        if (expectedForge === "gitlab") {
          expect(offer.methods).not.toContain("rebase");
        }
        const merge = vi.fn(async () => ({ summary: "Merged", mergedUrl: url }));
        const deps: ThreadPullRequestMergeDeps = {
          readThreadPullRequestUrls: () => [url],
          readPreference: async () => ({}),
          defaultMethod: () => "squash",
          resolveCwd: async () => undefined,
          assertNotHeld: () => {},
          merge,
          refresh: async () => undefined,
        };
        await expect(mergeThreadPullRequest(deps, {
          backend: "codex",
          threadId: "t1",
          url,
          method: offer.method,
        })).resolves.toMatchObject({ summary: expect.any(String) });
        expect(merge).toHaveBeenCalledTimes(1);
      }

      if (expectedForge === "gitlab") {
        expect(pullRequestMergeMethods({ url })).not.toContain("rebase");
        const project = `${parsed!.org}/${parsed!.repo}`;
        const prefix = `projects/${encodeURIComponent(project)}`;
        const canonical = `https://${parsed!.provider}/${project}/-/merge_requests/${parsed!.number}`;
        const fetcher = new GitLabPrFetcher({
          discover: async () => discovery,
          run: async (_command, args) => {
            const endpoint = args.at(-1)!;
            const method = args[args.indexOf("--method") + 1]!;
            if (endpoint === `${prefix}/merge_requests/${parsed!.number}`) {
              return JSON.stringify({
                iid: parsed!.number, web_url: canonical, state: "opened", sha: "a".repeat(40),
                target_branch: "main", user: { can_merge: true },
              });
            }
            if (endpoint === prefix) return JSON.stringify({ merge_trains_enabled: false });
            if (method === "PUT" && endpoint === `${prefix}/merge_requests/${parsed!.number}/merge`) {
              return `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ state: "merged", web_url: canonical })}`;
            }
            throw new Error(`Unexpected: ${method} ${endpoint}`);
          },
        });
        await expect(fetcher.mergeMergeRequest({ pullRequest: url, method: "squash" }))
          .resolves.toEqual({ mergedUrl: canonical, summary: `Squash-merged !${parsed!.number}` });
      }
    }), { numRuns: Number(process.env.MBT_RUNS ?? 10) });
  });

  // Shrunk counterexample from differential URL parity MBT: legacy GitLab URL without `/-/`.
  it("recognizes legacy GitLab MR URLs without /-/ and never offers rebase", () => {
    const legacy = "https://gitlab.com/team/team/merge_requests/1";
    expect(pullRequestUrlForge(legacy)).toBe("gitlab");
    expect(pullRequestMergeMethods({ url: legacy })).toEqual(["squash", "merge"]);
    expect(resolvePullRequestMergeOffer({
      pr: {
        provider: "gitlab.com", org: "team", repo: "team", number: 1,
        state: "passing", lifecycleState: "open", reviewState: "ready_for_review",
        mergeState: "mergeable", viewerCanMerge: true, url: legacy,
      },
    })).toEqual({ kind: "merge", method: "squash", methods: ["squash", "merge"] });
  });

  it("GitLab project settings cache is case-insensitive across host and project path", async () => {
    let projectCalls = 0;
    const fetcher = new GitLabPrFetcher({
      discover: async () => discovery,
      run: async (_command, args) => {
        const endpoint = args.at(-1)!;
        if (endpoint.startsWith("projects/")) {
          projectCalls += 1;
          return JSON.stringify({ merge_trains_enabled: false, squash_option: "always" });
        }
        throw new Error(`Unexpected ${endpoint}`);
      },
    });
    await fetcher.mergeTrainsEnabled("gitlab.com", "Team/Sub/App");
    await fetcher.mergeTrainsEnabled("GitLab.com", "team/sub/app");
    expect(projectCalls).toBe(1);
  });

  it("GitLab mergeMergeRequest deadline abort never leaks an unhandledRejection when shared project read later defers", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const slow = Promise.withResolvers<string>();
      const abortFetcher = new GitLabPrFetcher({
        discover: async () => discovery,
        run: async (_command, args) => {
          const endpoint = args.at(-1)!;
          if (endpoint === "projects/team%2Fapp/merge_requests/1") {
            return JSON.stringify({
              iid: 1, web_url: "https://gitlab.com/team/app/-/merge_requests/1",
              state: "opened", sha: "b".repeat(40), target_branch: "main", user: { can_merge: true },
            });
          }
          if (endpoint === "projects/team%2Fapp") return await slow.promise;
          throw new Error(`Unexpected ${endpoint}`);
        },
      });
      await expect(abortFetcher.mergeMergeRequest({
        pullRequest: "https://gitlab.com/team/app/-/merge_requests/1",
        method: "squash",
        deadlineAt: Date.now() + 20,
      })).rejects.toMatchObject({ code: "timed_out" });

      // Underlying shared request rejects with HTTP 429 Retry-After (deferred) after caller aborted.
      slow.resolve("HTTP/1.1 429 Too Many Requests\r\nRetry-After: 60\r\n\r\n{}");
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("viewerCanMerge transition on a lower stack PR does not fan out re-evaluations to stacked children", async () => {
    const lowerKey = "github.com/org/repo#1";
    const childKeys = Array.from({ length: 8 }, (_, index) => `github.com/org/repo#${index + 2}`);
    const makePr = (number: number, viewerCanMerge?: boolean): PrSummary => ({
      provider: "github.com",
      org: "org",
      repo: "repo",
      number,
      url: `https://github.com/org/repo/pull/${number}`,
      headRefName: `layer-${number}`,
      baseRefName: number === 1 ? "main" : "layer-1",
      headSha: `${"a".repeat(39)}${number}`,
      state: "passing",
      checkState: "passing",
      lifecycleState: "open",
      reviewState: "ready_for_review",
      mergeState: "mergeable",
      ...(viewerCanMerge !== undefined ? { viewerCanMerge } : {}),
    });
    const prs = new Map<string, PrSummary>([
      [lowerKey, makePr(1, true)],
      ...childKeys.map((key, index) => [key, makePr(index + 2, true)] as const),
    ]);
    const ownerCalls: string[] = [];
    const coordinator = new PrReviewOfferCoordinator({
      ownerThread: async (prKey) => {
        ownerCalls.push(prKey);
        return { backend: "codex", threadId: `thread-${prKey}` };
      },
      threadPrKeys: () => [],
      getPr: (prKey) => prs.get(prKey),
      directories: () => [],
      listReviews: () => [],
      recordFixedThrough: () => {},
      stackHold: async (pr) => pr.number > 1 ? { reason: "Waiting on #1", lowerKey } : undefined,
      cards: {
        findByDependency: () => undefined,
        findOpenByKey: () => undefined,
        reconcileOffer: () => ({}),
      },
      identity: {
        gitProcessCount: 0,
        resolveTargetTip: async () => undefined,
        changeIdentity: async () => undefined,
        readReviewedBranchHead: async () => undefined,
      },
    });
    try {
      // Seed stack lower->child tracking for all 8 children.
      for (const childKey of childKeys) {
        await coordinator.evaluate({ backend: "codex", threadId: `thread-${childKey}` }, childKey);
      }
      ownerCalls.length = 0;

      // Flip only viewerCanMerge on the lower PR: only lowerKey should reconcile, 0 children!
      const previous = prs.get(lowerKey)!;
      const next = makePr(1, false);
      prs.set(lowerKey, next);
      const transition = computePrStatusTransition(previous, next);
      expect(transition?.changed).toEqual({ viewerCanMerge: { from: true, to: false } });
      coordinator.handleTransition(transition!);
      await coordinator.idle();
      expect(ownerCalls).toEqual([lowerKey]);
    } finally {
      coordinator.close();
    }
  });

  it("scaling probe: GitLab polling scales project reads O(m) across n MRs and p rounds; GitHub batches in 1 query", async () => {
    for (const [mProjects, nMrsPerProject] of [[1, 8], [2, 16], [4, 32]] as const) {
      let projectReads = 0;
      let graphqlCalls = 0;
      const fetcher = new GitLabPrFetcher({
        discover: async () => discovery,
        run: async (_command, args) => {
          const endpoint = args.at(-1)!;
          if (endpoint === "graphql") {
            graphqlCalls += 1;
            const query = args.find((arg) => arg.startsWith("query="))!;
            const project = query.match(/fullPath:\s*"([^"]+)"/)![1]!;
            const iids = query.match(/iids:\s*\[([^\]]+)\]/)?.[1]?.match(/\d+/g)?.map(Number) ?? [];
            return JSON.stringify({
              data: {
                project: {
                  mergeRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: iids.map((iid) => ({
                      iid: String(iid),
                      webUrl: `https://gitlab.com/${project}/-/merge_requests/${iid}`,
                      state: "opened",
                      title: `MR ${iid}`,
                      draft: false,
                      sourceBranch: `feat-${iid}`,
                      targetBranch: "main",
                      diffHeadSha: `${"a".repeat(36)}${String(iid).padStart(4, "0")}`,
                      detailedMergeStatus: "mergeable",
                      conflicts: false,
                      createdAt: "2026-11-27T12:00:00Z",
                      mergedAt: null,
                      closedAt: null,
                      userPermissions: { canMerge: iid % 2 === 0 },
                      headPipeline: {
                        status: "success",
                        sha: `${"a".repeat(36)}${String(iid).padStart(4, "0")}`,
                        ref: `feat-${iid}`,
                        path: null,
                        project: { id: "gid://gitlab/Project/1" },
                      },
                    })),
                  },
                },
              },
            });
          }
          if (/^projects\/[^/]+$/.test(endpoint)) {
            projectReads += 1;
            return JSON.stringify({ merge_trains_enabled: false, squash_option: "default_on" });
          }
          throw new Error(`Unexpected ${endpoint}`);
        },
      });

      const rounds = 3;
      for (let round = 0; round < rounds; round++) {
        for (let p = 0; p < mProjects; p++) {
          const refs = Array.from({ length: nMrsPerProject }, (_, i) => ({
            host: "gitlab.com",
            owner: `org${p}`,
            repo: `repo${p}`,
            number: i + 1,
          }));
          for (let offset = 0; offset < refs.length; offset += 8) {
            const batch = refs.slice(offset, offset + 8);
            const polled = await fetcher.pollProject(batch, { takeFirstRequestToken: () => true, defer: vi.fn() });
            expect(polled).toHaveLength(batch.length);
            for (const pr of polled) {
              expect(pr.viewerCanMerge).toBe(pr.number % 2 === 0);
              expect(pr.allowedMergeMethods).toEqual(["squash", "merge"]);
            }
          }
        }
      }
      // Project metadata is fetched strictly once per project across all MRs and all 3 poll rounds.
      expect(projectReads).toBe(mProjects);
      expect(graphqlCalls).toBe(rounds * mProjects * Math.ceil(nMrsPerProject / 8));
    }

    // GitHub batching: 10, 20, 40 PRs all build 1 query with 0 extra connection fields for viewerPermission.
    for (const n of [10, 20, 40]) {
      const refs = Array.from({ length: n }, (_, i) => ({ owner: "org", repo: `r${i}`, number: i + 1 }));
      const { query } = buildBatchedPrQuery(refs);
      expect(query.match(/viewerPermission/g)).toHaveLength(1);
    }
  });
});
