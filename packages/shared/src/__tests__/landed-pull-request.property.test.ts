import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { PrSummary } from "../contracts/navigation";
import {
  effectiveBaseAheadCommitCount,
  effectiveUnpushedCommitCount,
  resolveLandedPullRequest,
} from "../landed-pull-request";
import {
  addNavigationThreadGitCounts,
  navigationThreadGitKinds,
  passesNavigationThreadFilter,
} from "../navigation-thread-filter";

const shaArb = fc.stringMatching(/^[0-9a-f]{40}$/);
const branchArb = fc.stringMatching(/^[a-z0-9][a-z0-9/_-]{1,24}$/).filter((value) => value !== "HEAD");

function makePr(overrides: Partial<PrSummary> & { number: number }): PrSummary {
  const org = overrides.org ?? "pwrdrvr";
  const repo = overrides.repo ?? "dormer";
  return {
    provider: "github.com",
    org,
    repo,
    state: "passing",
    checkState: "passing",
    lifecycleState: "merged",
    url: `https://github.com/${org}/${repo}/pull/${overrides.number}`,
    ...overrides,
  };
}

describe("resolveLandedPullRequest", () => {
  it("matches the squash-merged dormer #114 worktree and hides stale ahead/behind drift", () => {
    const headSha = "66edff9d60c12e26d95e67ac71b9136fa5ce6865";
    const pr112 = makePr({
      number: 112,
      headRefName: "feat/connect-own-device-auto-access",
      headSha: "73e716e0209efe9ffdec9c87847112b37a227c59",
      mergedAt: 1798092983000,
    });
    const pr114 = makePr({
      number: 114,
      headRefName: "feat/connect-direct-priority-vpn-ux",
      headSha,
      commitShas: [headSha],
      mergedAt: 1798092984000,
    });
    const gitWorkingState = {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 0,
      headCommit: headSha,
      baseBranch: "main",
      baseRepository: "github.com/pwrdrvr/dormer",
      baseAheadCommitCount: 4,
      baseBehindCommitCount: 6,
    };

    expect(resolveLandedPullRequest({
      prs: [pr112, pr114],
      gitWorkingState,
      branch: "feat/connect-direct-priority-vpn-ux",
    })).toBe(pr114);
    expect(effectiveBaseAheadCommitCount({
      prs: [pr112, pr114],
      gitWorkingState,
      branch: "feat/connect-direct-priority-vpn-ux",
    })).toBe(0);
    expect(effectiveUnpushedCommitCount({
      prs: [pr112, pr114],
      gitWorkingState: { ...gitWorkingState, unpushedCommits: 4 },
      branch: "feat/connect-direct-priority-vpn-ux",
    })).toBe(0);
  });

  it("treats any merged PR matching HEAD by headSha or commitShas as landed regardless of raw drift", () => {
    fc.assert(fc.property(
      shaArb,
      branchArb,
      fc.integer({ min: 0, max: 50 }),
      fc.integer({ min: 0, max: 50 }),
      fc.boolean(),
      fc.boolean(),
      (headSha, branch, ahead, unpushed, uppercaseHead, viaCommitShas) => {
        const merged = makePr({
          number: 42,
          headRefName: branch,
          ...(viaCommitShas
            ? { commitShas: [uppercaseHead ? headSha.toUpperCase() : headSha] }
            : { headSha: uppercaseHead ? headSha.toUpperCase() : headSha }),
        });
        const input = {
          prs: [merged],
          gitWorkingState: {
            headCommit: headSha,
            baseAheadCommitCount: ahead,
            unpushedCommits: unpushed,
            baseRepository: "github.com/pwrdrvr/dormer",
          },
          branch,
        };
        expect(resolveLandedPullRequest(input)).toBe(merged);
        expect(effectiveUnpushedCommitCount(input)).toBe(0);
        expect(effectiveBaseAheadCommitCount(input)).toBe(0);
      },
    ), { numRuns: 100 });
  });

  it("never hides new commits once HEAD moves off the merged PR's commit", () => {
    fc.assert(fc.property(
      shaArb,
      shaArb,
      branchArb,
      fc.integer({ min: 1, max: 20 }),
      fc.integer({ min: 0, max: 20 }),
      (mergedSha, newHeadSha, branch, ahead, unpushed) => {
        fc.pre(mergedSha !== newHeadSha);
        const merged = makePr({
          number: 42,
          headRefName: branch,
          headSha: mergedSha,
          commitShas: [mergedSha],
        });
        const input = {
          prs: [merged],
          gitWorkingState: {
            headCommit: newHeadSha,
            baseAheadCommitCount: ahead,
            unpushedCommits: unpushed,
            baseRepository: "github.com/pwrdrvr/dormer",
          },
          branch,
        };
        expect(resolveLandedPullRequest(input)).toBeUndefined();
        expect(effectiveBaseAheadCommitCount(input)).toBe(ahead);
        expect(effectiveUnpushedCommitCount(input)).toBe(unpushed);
      },
    ), { numRuns: 100 });
  });

  it("never reports landed when an open PR is active on the same checkout", () => {
    fc.assert(fc.property(
      shaArb,
      shaArb,
      branchArb,
      fc.boolean(),
      (headSha, otherSha, branch, matchByHead) => {
        const merged = makePr({ number: 10, headRefName: branch, headSha });
        const openOnSame = makePr({
          number: 11,
          lifecycleState: "open",
          state: "pending",
          headRefName: matchByHead ? "feat/other" : branch,
          headSha: matchByHead ? headSha : otherSha,
        });
        const openOnOtherRepo = makePr({
          number: 12,
          org: "pwrdrvr",
          repo: "other-repo",
          lifecycleState: "open",
          state: "pending",
          headRefName: branch,
          headSha: otherSha === headSha ? "f".repeat(40) : otherSha,
        });
        fc.pre(openOnOtherRepo.headSha !== headSha);

        expect(resolveLandedPullRequest({
          prs: [merged, openOnSame],
          gitWorkingState: {
            headCommit: headSha,
            baseAheadCommitCount: 3,
            unpushedCommits: 0,
            baseRepository: "github.com/pwrdrvr/dormer",
          },
          branch,
        })).toBeUndefined();

        expect(resolveLandedPullRequest({
          prs: [merged, openOnOtherRepo],
          gitWorkingState: {
            headCommit: headSha,
            baseAheadCommitCount: 3,
            unpushedCommits: 0,
            baseRepository: "github.com/pwrdrvr/dormer",
          },
          branch,
        })).toBe(merged);
      },
    ), { numRuns: 80 });
  });

  it("never treats closed-without-merge PRs as landed", () => {
    fc.assert(fc.property(shaArb, branchArb, (headSha, branch) => {
      const closed = makePr({
        number: 99,
        lifecycleState: "closed",
        state: "closed",
        headRefName: branch,
        headSha,
      });
      expect(resolveLandedPullRequest({
        prs: [closed],
        gitWorkingState: {
          headCommit: headSha,
          baseAheadCommitCount: 2,
          unpushedCommits: 2,
          baseRepository: "github.com/pwrdrvr/dormer",
        },
        branch,
      })).toBeUndefined();
    }), { numRuns: 50 });
  });

  it("picks the same winning merged PR regardless of input PR order", () => {
    fc.assert(fc.property(
      shaArb,
      fc.uniqueArray(fc.record({
        number: fc.integer({ min: 1, max: 10_000 }),
        mergedAt: fc.integer({ min: 1, max: 2_000_000_000 }),
        exactHead: fc.boolean(),
      }), { selector: (entry) => entry.number, minLength: 1, maxLength: 6 }),
      (headSha, specs) => {
        const prs = specs.map((spec) => makePr({
          number: spec.number,
          mergedAt: spec.mergedAt,
          ...(spec.exactHead ? { headSha } : { commitShas: [headSha] }),
        }));
        const reversed = [...prs].reverse();
        const gitWorkingState = { headCommit: headSha, baseAheadCommitCount: 2, unpushedCommits: 0 };
        expect(resolveLandedPullRequest({ prs, gitWorkingState })?.number)
          .toBe(resolveLandedPullRequest({ prs: reversed, gitWorkingState })?.number);
      },
    ), { numRuns: 80 });
  });

  it("falls back to branch + 0-ahead when headCommit is unavailable on regular merges", () => {
    const merged = makePr({ number: 50, headRefName: "feat/regular-merge" });
    expect(resolveLandedPullRequest({
      prs: [merged],
      gitWorkingState: { baseAheadCommitCount: 0, unpushedCommits: 0, baseRepository: "github.com/pwrdrvr/dormer" },
      branch: "feat/regular-merge",
    })).toBe(merged);
    // Without headCommit, a branch with ahead > 0 stays unlanded to avoid hiding new commits.
    expect(resolveLandedPullRequest({
      prs: [merged],
      gitWorkingState: { baseAheadCommitCount: 2, unpushedCommits: 0, baseRepository: "github.com/pwrdrvr/dormer" },
      branch: "feat/regular-merge",
    })).toBeUndefined();
  });

  it("does not fall back to branch matching when both headCommit and pr.headSha are known and differ", () => {
    const mergedSha = "a".repeat(40);
    const resetToOlderMainSha = "b".repeat(40);
    const merged = makePr({
      number: 51,
      headRefName: "feat/reset-to-main",
      baseRefName: "main",
      headSha: mergedSha,
      commitShas: [mergedSha],
    });
    expect(resolveLandedPullRequest({
      prs: [merged],
      gitWorkingState: {
        headCommit: resetToOlderMainSha,
        baseAheadCommitCount: 0,
        unpushedCommits: 0,
        baseRepository: "github.com/pwrdrvr/dormer",
      },
      branch: "feat/reset-to-main",
    })).toBeUndefined();
  });

  it("does not treat the base branch itself as a merged feature PR after a fast-forward merge", () => {
    const ffHeadSha = "c".repeat(40);
    const merged = makePr({
      number: 52,
      headRefName: "feat/ff-merged",
      baseRefName: "main",
      headSha: ffHeadSha,
      commitShas: [ffHeadSha],
    });
    // Checked out on `main` at the exact fast-forward commit: must NOT read as merged PR #52.
    expect(resolveLandedPullRequest({
      prs: [merged],
      gitWorkingState: {
        headCommit: ffHeadSha,
        baseAheadCommitCount: 0,
        unpushedCommits: 0,
        baseRepository: "github.com/pwrdrvr/dormer",
      },
      branch: "main",
    })).toBeUndefined();
    // Checked out on the feature branch itself: DOES read as merged PR #52.
    expect(resolveLandedPullRequest({
      prs: [merged],
      gitWorkingState: {
        headCommit: ffHeadSha,
        baseAheadCommitCount: 0,
        unpushedCommits: 0,
        baseRepository: "github.com/pwrdrvr/dormer",
      },
      branch: "feat/ff-merged",
    })).toBe(merged);
  });

  it("does not treat a different named branch as landed by another branch's merged PR, while detached HEAD still matches by SHA", () => {
    fc.assert(fc.property(
      shaArb,
      branchArb,
      branchArb,
      (headSha, prBranch, checkoutBranch) => {
        fc.pre(prBranch !== checkoutBranch);
        const merged = makePr({
          number: 53,
          headRefName: prBranch,
          headSha,
          commitShas: [headSha],
        });
        const gitWorkingState = {
          headCommit: headSha,
          baseAheadCommitCount: 3,
          unpushedCommits: 3,
          baseRepository: "github.com/pwrdrvr/dormer",
        };
        // Different named branch at the same commit must not be suppressed.
        expect(resolveLandedPullRequest({
          prs: [merged],
          gitWorkingState,
          branch: checkoutBranch,
        })).toBeUndefined();
        // Detached HEAD still resolves by exact commit SHA.
        expect(resolveLandedPullRequest({
          prs: [merged],
          gitWorkingState,
          branch: "HEAD",
        })).toBe(merged);
      },
    ), { numRuns: 40 });
  });

  it("keeps navigation git filter kinds and counts in sync for landed merged PRs", () => {
    const headSha = "a".repeat(40);
    const pr = makePr({ number: 7, headRefName: "feat/squashed", headSha });
    const gitWorkingState = {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 3,
      headCommit: headSha,
      baseAheadCommitCount: 3,
    };
    expect(navigationThreadGitKinds(gitWorkingState, { prs: [pr], branch: "feat/squashed" })).toEqual([]);
    const counts = { uncommitted: 0, unpushed: 0, unknown: 0 };
    addNavigationThreadGitCounts(counts, gitWorkingState, { prs: [pr], branch: "feat/squashed" });
    expect(counts).toEqual({ uncommitted: 0, unpushed: 0, unknown: 0 });
    expect(passesNavigationThreadFilter({
      inbox: { inInbox: false },
      prs: [pr],
      gitBranch: "feat/squashed",
      gitWorkingState,
    }, { git: { include: ["unpushed"] } })).toBe(false);
  });
});
