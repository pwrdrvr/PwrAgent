import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildFederatedThreadRef } from "../contracts/federation";
import type { NavigationThreadSummary, PrSummary } from "../contracts/navigation";
import {
  parseCanonicalPrNumberQuery,
  parseThreadJumpQuery,
  rankThreadJumpMatches,
  sortThreadJumpMatches,
  threadHasExactPrNumberMatch,
  threadJumpIdentityKey,
  threadMatchesQuery,
} from "../thread-jump-match";

function pr(number: number, overrides: Partial<PrSummary> = {}): PrSummary {
  const provider = overrides.provider ?? "github.com";
  const org = overrides.org ?? "pwrdrvr";
  const repo = overrides.repo ?? "PwrAgent";
  return {
    provider,
    org,
    repo,
    number,
    state: "pending",
    url: `https://${provider}/${org}/${repo}/pull/${number}`,
    ...overrides,
  };
}

function makeThread(
  id: string,
  overrides: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    source: "codex",
    id,
    title: `Thread ${id}`,
    linkedDirectories: [],
    ...overrides,
  } as NavigationThreadSummary;
}

const canonicalPrNumberArb = fc.integer({ min: 1, max: 9_999_999 });

const threadCandidateArb: fc.Arbitrary<NavigationThreadSummary> = fc.record({
  id: fc.constantFrom("t1", "t2", "t3", "t4", "t5", "t6"),
  source: fc.constantFrom("codex" as const, "claude" as const),
  title: fc.constantFrom("Fix #12345", "#12345", "12345", "PR #42 notes", "Unrelated"),
  updatedAt: fc.option(fc.constantFrom(100, 200), { nil: undefined }),
  createdAt: fc.option(fc.constantFrom(50, 100), { nil: undefined }),
  prNumbers: fc.array(fc.constantFrom(1, 10, 42, 123, 12345, 123450), { minLength: 0, maxLength: 2, size: "max" }),
  remoteInstance: fc.option(fc.constantFrom("peer-a", "peer-b"), { nil: undefined }),
}).map(({ prNumbers, remoteInstance, ...rest }) => ({
  ...rest,
  titleSource: "explicit" as const,
  linkedDirectories: [],
  inbox: { inInbox: false },
  prs: prNumbers.map((number) => pr(number)),
  ...(remoteInstance
    ? {
        federation: {
          instanceLabel: remoteInstance,
          ref: buildFederatedThreadRef({
            backend: rest.source,
            instanceId: remoteInstance,
            threadId: rest.id,
          }),
        },
      }
    : {}),
}) as NavigationThreadSummary);

function dedupeThreads(threads: readonly NavigationThreadSummary[]): NavigationThreadSummary[] {
  const seen = new Set<string>();
  return threads.filter((thread) => {
    const key = threadJumpIdentityKey(thread);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

describe("thread-jump-match properties", () => {
  it("matches and marks exact PR priority for every canonical positive PR number with or without #", () => {
    fc.assert(
      fc.property(canonicalPrNumberArb, fc.boolean(), (number, withHash) => {
        const query = withHash ? `#${number}` : String(number);
        const candidate = makeThread("exact", { prs: [pr(number)] });
        expect(threadHasExactPrNumberMatch(candidate, query)).toBe(true);
        expect(threadMatchesQuery(candidate, query)).toBe(true);
      }),
    );
  });

  it("ensures exact PR match always implies threadMatchesQuery across numeric and edge-case queries", () => {
    const edgeQueryArb = fc.constantFrom(
      "#", "#0", "0", "#042", "042", "#00123", "#42", "42", "#12345", "12345", "#12345678",
    );
    fc.assert(
      fc.property(threadCandidateArb, edgeQueryArb, (candidate, query) => {
        if (threadHasExactPrNumberMatch(candidate, query)) {
          expect(threadMatchesQuery(candidate, query)).toBe(true);
        }
      }),
    );
  });

  it("rejects #0 and leading-zero PR queries consistently (pinned shrunk counterexample)", () => {
    const withPr42 = makeThread("t1", { title: "Unrelated", prs: [pr(42), pr(10)] });
    expect(parseCanonicalPrNumberQuery("#0")).toBeNull();
    expect(parseCanonicalPrNumberQuery("042")).toBeNull();
    expect(parseCanonicalPrNumberQuery("#042")).toBeNull();
    expect(threadHasExactPrNumberMatch(withPr42, "042")).toBe(false);
    expect(threadMatchesQuery(withPr42, "042")).toBe(false);
    expect(threadMatchesQuery(withPr42, "#0")).toBe(false);
  });

  it("produces a deterministic permutation-invariant order for rankThreadJumpMatches and sortThreadJumpMatches", () => {
    fc.assert(
      fc.property(
        fc.array(threadCandidateArb, { minLength: 2, maxLength: 8, size: "max" }).map(dedupeThreads),
        fc.constantFrom("#12345", "12345", "#42", "42"),
        (threads, query) => {
          fc.pre(threads.length >= 2);
          const rankedForward = rankThreadJumpMatches(threads, query).map(threadJumpIdentityKey);
          const rankedReversed = rankThreadJumpMatches([...threads].reverse(), query).map(threadJumpIdentityKey);
          expect(rankedForward).toEqual(rankedReversed);

          const sortedForward = sortThreadJumpMatches(threads, query).map(threadJumpIdentityKey);
          const sortedReversed = sortThreadJumpMatches([...threads].reverse(), query).map(threadJumpIdentityKey);
          expect(sortedForward).toEqual(sortedReversed);
        },
      ),
    );
  });

  it("ranks every exact PR match ahead of substring-only or title-only matches regardless of age", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 99_999 }),
        fc.boolean(),
        fc.integer({ min: 1, max: 1_000 }),
        fc.integer({ min: 1_001, max: 10_000 }),
        (number, withHash, olderAt, newerAt) => {
          const query = withHash ? `#${number}` : String(number);
          const exactOlder = makeThread("exact-older", {
            title: "Unrelated title",
            updatedAt: olderAt,
            prs: [pr(number)],
          });
          const substringNewer = makeThread("sub-newer", {
            title: `Notes about #${number}`,
            updatedAt: newerAt,
            prs: [pr(Number(`${number}0`))],
          });
          const ranked = rankThreadJumpMatches([substringNewer, exactOlder], query);
          expect(ranked.map((row) => row.id)).toEqual(["exact-older", "sub-newer"]);
        },
      ),
    );
  });

  it("enforces @project scope before ranking so out-of-project exact PRs are never admitted", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 99_999 }),
        fc.boolean(),
        (number, withHash) => {
          const prToken = withHash ? `#${number}` : String(number);
          const inProject = makeThread("in-project", {
            title: `Discussion ${prToken}`,
            updatedAt: 100,
            linkedDirectories: [{ id: "d1", kind: "local", label: "alpha-app", path: "/repos/alpha-app" }],
          });
          const outOfProject = makeThread("out-of-project", {
            title: "Other repo PR",
            updatedAt: 9_999,
            prs: [pr(number, { repo: "beta-app" })],
            linkedDirectories: [{ id: "d2", kind: "local", label: "beta-app", path: "/repos/beta-app" }],
          });
          const ranked = rankThreadJumpMatches([outOfProject, inProject], `@alpha ${prToken}`);
          expect(ranked.map((row) => row.id)).toEqual(["in-project"]);
        },
      ),
    );
  });

  it("extracts project mentions identically whether written as @name or in:@name and preserves bare text", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("alpha", "beta-api", "PwrAgent"),
        canonicalPrNumberArb,
        fc.boolean(),
        (project, number, withInPrefix) => {
          const mention = withInPrefix ? `in:@${project}` : `@${project}`;
          const parsed = parseThreadJumpQuery(`${mention} #${number}`);
          expect(parsed.projects).toEqual([project.toLowerCase()]);
          expect(parsed.text).toBe(`#${number}`);
        },
      ),
    );
  });
});
