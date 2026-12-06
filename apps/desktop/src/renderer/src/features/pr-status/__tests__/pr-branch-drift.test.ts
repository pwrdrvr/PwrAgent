import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import {
  findBranchDriftPr,
  prBranchBehindLabel,
  readPrBranchDrift,
} from "../pr-branch-drift";

function pr(number: number, overrides: Partial<PrSummary> = {}): PrSummary {
  return {
    provider: "github.com",
    number,
    org: "acme",
    repo: "orbit",
    url: `https://github.com/acme/orbit/pull/${number}`,
    headRefName: `feat/change-${number}`,
    state: "pending",
    checkState: "pending",
    lifecycleState: "open",
    ...overrides,
  };
}

const anyRepository = () => true;

describe("findBranchDriftPr", () => {
  it("finds the open PR whose head is the thread's branch", () => {
    const other = pr(1);
    const onBranch = pr(2, { headRefName: "feat/drift" });
    expect(findBranchDriftPr({
      prs: [other, onBranch],
      branch: " feat/drift ",
      baseBranch: "origin/main",
      isThreadRepository: anyRepository,
    })).toBe(onBranch);
  });

  it("skips finished PRs, other repositories, and a detached HEAD", () => {
    const merged = pr(3, { headRefName: "feat/drift", lifecycleState: "merged" });
    const upstream = pr(4, { headRefName: "feat/drift", org: "upstream" });
    expect(findBranchDriftPr({
      prs: [merged, upstream],
      branch: "feat/drift",
      baseBranch: "main",
      isThreadRepository: (candidate) => candidate.org === "acme",
    })).toBeUndefined();
    expect(findBranchDriftPr({
      prs: [pr(5, { headRefName: "HEAD" })],
      branch: "HEAD",
      baseBranch: "main",
      isThreadRepository: anyRepository,
    })).toBeUndefined();
    expect(findBranchDriftPr({
      prs: [pr(6, { headRefName: undefined })],
      branch: undefined,
      baseBranch: undefined,
      isThreadRepository: anyRepository,
    })).toBeUndefined();
  });

  it("skips a PR into a different base than the one Git measured", () => {
    const intoRelease = pr(7, { headRefName: "feat/drift", baseRefName: "release/1.0" });
    const intoMain = pr(8, { headRefName: "feat/drift", baseRefName: "main" });
    const intoVersion = pr(10, { headRefName: "feat/drift", baseRefName: "1.0" });
    const find = (baseBranch: string | undefined, prs: PrSummary[]) => findBranchDriftPr({
      prs,
      branch: "feat/drift",
      baseBranch,
      isThreadRepository: anyRepository,
    });
    expect(find("origin/main", [intoRelease])).toBeUndefined();
    expect(find("origin/main", [intoRelease, intoMain])).toBe(intoMain);
    expect(find("upstream/main", [intoRelease, intoMain])).toBe(intoMain);
    expect(find("upstream/release/1.0", [intoRelease])).toBe(intoRelease);
    expect(find("release/1.0", [intoVersion])).toBeUndefined();
    expect(find("upstream/release/1.0", [intoVersion])).toBeUndefined();
    // An unknown side cannot disagree.
    expect(find(undefined, [intoRelease])).toBe(intoRelease);
    expect(find("main", [pr(9, { headRefName: "feat/drift" })])?.number).toBe(9);
  });
});

describe("readPrBranchDrift", () => {
  const prKey = "github.com/acme/orbit#2";

  it("keeps whole, non-negative counts and drops the rest", () => {
    expect(readPrBranchDrift({ prKey, baseBranch: "main", behind: 4.7, ahead: -2 }))
      .toEqual({ baseBranch: "main", behind: 4, ahead: undefined });
    expect(readPrBranchDrift({ prKey, baseBranch: "main" })).toBeUndefined();
    expect(readPrBranchDrift({ prKey, baseBranch: "", behind: 1 })).toBeUndefined();
  });

  it("names only a branch that is behind in the rollup's short form", () => {
    expect(prBranchBehindLabel({ prKey, baseBranch: "main", behind: 1200, ahead: 1 }))
      .toBe("1,200 behind main");
    expect(prBranchBehindLabel({ prKey, baseBranch: "main", behind: 0, ahead: 3 }))
      .toBeUndefined();
  });
});

/**
 * A fork's base only moves when the operator syncs it, so `0 behind main`
 * hides a stale branch. The rule: the rollup names the base when it is
 * behind, else the upstream when that is behind, else nothing; and the card
 * gets the upstream count whenever it is known.
 */
describe("prBranchBehindLabel with an upstream (property)", () => {
  const prKey = "github.com/acme/orbit#2";
  const count = fc.option(fc.integer({ min: -2, max: 3000 }), { nil: undefined });

  it("prefers the base's count and falls back to the upstream's", () => {
    fc.assert(fc.property(count, count, count, fc.boolean(), (behind, ahead, upstreamBehind, hasUpstream) => {
      const drift = {
        prKey,
        baseBranch: "main",
        behind,
        ahead,
        ...(hasUpstream ? { upstreamBranch: "upstream/main", upstreamBehind } : {}),
      };
      const valid = (value: number | undefined) => value !== undefined && value >= 0 ? value : undefined;
      const base = valid(behind);
      const upstream = hasUpstream ? valid(upstreamBehind) : undefined;
      const expected = base ? `${base.toLocaleString()} behind main`
        : upstream ? `${upstream.toLocaleString()} behind upstream/main`
        : undefined;
      expect(prBranchBehindLabel(drift)).toBe(expected);
      expect(readPrBranchDrift(drift)?.upstream).toEqual(
        upstream === undefined ? undefined : { branch: "upstream/main", behind: upstream },
      );
    }));
  });
});
