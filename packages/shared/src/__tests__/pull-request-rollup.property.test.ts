import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { PrSummary } from "../contracts/navigation";
import {
  comparePullRequestStack,
  resolveLifecycleState,
  selectLeadPullRequest,
  selectSignalPullRequests,
} from "../pull-request-rollup";

type PrSpec = {
  lifecycle: "open" | "merged" | "closed";
  held: boolean;
  createdAt: number | undefined;
  finishedAt: number | undefined;
  checks: "passing" | "pending" | "failing";
};

const prSpecArb: fc.Arbitrary<PrSpec> = fc.record({
  lifecycle: fc.constantFrom("open", "merged", "closed"),
  held: fc.boolean(),
  createdAt: fc.option(fc.nat(10_000), { nil: undefined }),
  finishedAt: fc.option(fc.nat(10_000), { nil: undefined }),
  checks: fc.constantFrom("passing", "pending", "failing"),
});

function buildPrs(specs: readonly PrSpec[]) {
  const heldUrls = new Set<string>();
  const prs: PrSummary[] = specs.map((spec, index) => {
    const number = 100 + index;
    const url = `https://github.com/acme/orbit/pull/${number}`;
    if (spec.held) heldUrls.add(url);
    return {
      provider: "github.com",
      org: "acme",
      repo: "orbit",
      number,
      url,
      state: spec.lifecycle === "open" ? spec.checks : spec.lifecycle,
      checkState: spec.checks,
      lifecycleState: spec.lifecycle,
      ...(spec.createdAt !== undefined ? { createdAt: 1_700_000_000_000 + spec.createdAt * 1_000 + index } : {}),
      ...(spec.lifecycle === "merged" && spec.finishedAt !== undefined
        ? { mergedAt: 1_700_000_000_000 + spec.finishedAt * 1_000 + index }
        : {}),
      ...(spec.lifecycle === "closed" && spec.finishedAt !== undefined
        ? { closedAt: 1_700_000_000_000 + spec.finishedAt * 1_000 + index }
        : {}),
    };
  });
  return { prs, isHeld: (pr: PrSummary) => heldUrls.has(pr.url) };
}

describe("selectLeadPullRequest", () => {
  it("always selects an open PR over terminal PRs, preferring unheld open PRs", () => {
    fc.assert(fc.property(fc.array(prSpecArb, { minLength: 1, maxLength: 12 }), (specs) => {
      const { prs, isHeld } = buildPrs(specs);
      const lead = selectLeadPullRequest(prs, isHeld)!;
      const ordered = prs.toReversed().sort(comparePullRequestStack);
      const open = ordered.filter((pr) => resolveLifecycleState(pr) === "open");
      if (open.length > 0) {
        expect(resolveLifecycleState(lead)).toBe("open");
        const unheldOpen = open.filter((pr) => !isHeld(pr));
        expect(lead).toBe(unheldOpen[0] ?? open[0]);
      } else {
        expect(lead).toBe(ordered[0]);
      }
    }));
  });

  it("keeps the sole held open PR as lead alongside merged PRs", () => {
    const { prs, isHeld } = buildPrs([
      { lifecycle: "merged", held: false, createdAt: 1, finishedAt: 500, checks: "passing" },
      { lifecycle: "open", held: true, createdAt: 100, finishedAt: undefined, checks: "failing" },
      { lifecycle: "merged", held: false, createdAt: 2, finishedAt: 900, checks: "passing" },
    ]);
    expect(selectLeadPullRequest(prs, isHeld)?.number).toBe(101);
  });
});

describe("selectSignalPullRequests", () => {
  it("never exposes terminal PRs when any open PR is present, even if all open PRs are held", () => {
    fc.assert(fc.property(fc.array(prSpecArb, { minLength: 1, maxLength: 12 }), (specs) => {
      const { prs, isHeld } = buildPrs(specs);
      const signal = selectSignalPullRequests(prs, isHeld);
      const open = prs.filter((pr) => resolveLifecycleState(pr) === "open");
      if (open.length === 0) {
        expect(signal).toEqual(prs);
      } else {
        expect(signal.every((pr) => resolveLifecycleState(pr) === "open")).toBe(true);
        expect(signal).toEqual(open.filter((pr) => !isHeld(pr)));
      }
    }));
  });
});
