import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildPullRequestStatusKey,
  type NavigationThreadSummary,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import { rankThreadJumpMatches } from "@pwragent/shared/thread-jump-match";
import {
  buildHashReferenceOptions,
  filterHashReferenceCandidates,
  findHashReferenceTrigger,
  hashReferenceOptionKey,
  hashReferenceThreadIdentity,
  isHashReferencePeerSearchOption,
} from "../hash-references";
import {
  getHashReferencePreferencesSnapshot,
  observeHashReferencePullRequests,
  resetHashReferencePreferencesForTests,
  setHashReferenceNumericOrder,
  type HashReferenceNumericOrder,
} from "../hash-reference-preferences";

function makePr(
  number: number,
  overrides: Partial<PrSummary> = {},
): PrSummary {
  const provider = overrides.provider ?? "github.com";
  const org = overrides.org ?? "pwrdrvr";
  const repo = overrides.repo ?? "PwrAgent";
  const marker = provider === "gitlab.com" ? "-/merge_requests" : "pull";
  return {
    provider,
    org,
    repo,
    number,
    state: "pending",
    url: `https://${provider}/${org}/${repo}/${marker}/${number}`,
    ...overrides,
  };
}

const prArb: fc.Arbitrary<PrSummary> = fc.record({
  provider: fc.constantFrom("github.com", "gitlab.com", "ghe.example.com"),
  org: fc.constantFrom("pwrdrvr", "acme"),
  repo: fc.constantFrom("PwrAgent", "PwrSnap", "api"),
  number: fc.constantFrom(1, 12, 42, 123, 12345, 123450),
}).map(({ number, ...rest }) => makePr(number, rest));

const threadArb: fc.Arbitrary<NavigationThreadSummary> = fc.record({
  id: fc.constantFrom("t1", "t2", "t3", "t4", "t5", "t6"),
  source: fc.constantFrom("codex" as const, "claude" as const),
  title: fc.constantFrom("Fix #12345", "#12345", "12345", "PR #42", "Release notes"),
  updatedAt: fc.option(fc.constantFrom(100, 200, 300), { nil: undefined }),
  prs: fc.array(prArb, { minLength: 0, maxLength: 3, size: "max" }),
  remoteInstance: fc.option(fc.constantFrom("peer-a", "peer-b"), { nil: undefined }),
}).map(({ remoteInstance, ...rest }) => ({
  ...rest,
  titleSource: "explicit" as const,
  linkedDirectories: [],
  inbox: { inInbox: false },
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

function dedupeByIdentity(threads: readonly NavigationThreadSummary[]): NavigationThreadSummary[] {
  const seen = new Set<string>();
  return threads.filter((thread) => {
    const key = hashReferenceThreadIdentity(thread);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

afterEach(() => {
  resetHashReferencePreferencesForTests();
});

describe("hash-references identity, determinism, and numeric-order properties", () => {
  it("never emits duplicate option keys and always excludes only the exact current thread identity", () => {
    fc.assert(
      fc.property(
        fc.array(threadArb, { minLength: 1, maxLength: 10, size: "max" }).map(dedupeByIdentity),
        fc.array(threadArb, { minLength: 0, maxLength: 6, size: "max" }).map(dedupeByIdentity),
        fc.constantFrom("12345", "123", "42", "fix", ""),
        fc.constantFrom<HashReferenceNumericOrder>("prs-first", "threads-first"),
        (localThreads, remoteThreads, query, numericOrder) => {
          const currentThread = localThreads[0];
          const options = buildHashReferenceOptions({
            currentThread,
            localThreads,
            numericOrder,
            remoteThreads,
            query,
          });
          const keys = options.map(hashReferenceOptionKey);
          expect(new Set(keys).size).toBe(keys.length);
          if (currentThread) {
            expect(keys).not.toContain(`thread:${hashReferenceThreadIdentity(currentThread)}`);
          }
          // Peer-search rows form one contiguous trailing section so "Other instances"
          // renders at most once, even when the active thread itself is remote.
          let dividerTransitions = 0;
          let inPeerSection = false;
          for (const option of options) {
            const peer = isHashReferencePeerSearchOption(option);
            if (peer && !inPeerSection) dividerTransitions += 1;
            if (!peer) expect(inPeerSection).toBe(false);
            inPeerSection = peer;
          }
          expect(dividerTransitions).toBeLessThanOrEqual(1);
        },
      ),
    );
  });

  it("is strictly permutation-invariant for both threads and multi-repo same-number PRs", () => {
    fc.assert(
      fc.property(
        fc.array(threadArb, { minLength: 2, maxLength: 8, size: "max" }).map(dedupeByIdentity),
        fc.constantFrom("12345", "123", "42", ""),
        fc.constantFrom<HashReferenceNumericOrder>("prs-first", "threads-first"),
        (threads, query, numericOrder) => {
          fc.pre(threads.length >= 2);
          const forward = filterHashReferenceCandidates(threads, query);
          const reversed = filterHashReferenceCandidates([...threads].reverse(), query);
          expect(forward.threads.map(hashReferenceThreadIdentity)).toEqual(
            reversed.threads.map(hashReferenceThreadIdentity),
          );
          expect(forward.pullRequests.map(buildPullRequestStatusKey)).toEqual(
            reversed.pullRequests.map(buildPullRequestStatusKey),
          );

          const currentThread = threads[0]!;
          const rest = threads.slice(1);
          const optionsForward = buildHashReferenceOptions({
            currentThread,
            localThreads: rest,
            numericOrder,
            query,
          }).map(hashReferenceOptionKey);
          const optionsReversed = buildHashReferenceOptions({
            currentThread,
            localThreads: [...rest].reverse(),
            numericOrder,
            query,
          }).map(hashReferenceOptionKey);
          expect(optionsForward).toEqual(optionsReversed);
        },
      ),
    );
  });

  it("lists each section's threads in ⌘K order: exact PR match, then most recently updated", () => {
    fc.assert(
      fc.property(
        fc.array(threadArb, { minLength: 2, maxLength: 10, size: "max" }).map(dedupeByIdentity),
        fc.array(threadArb, { minLength: 0, maxLength: 10, size: "max" }).map(dedupeByIdentity),
        fc.constantFrom("12345", "123", "42", "fix", "release", "#", ""),
        fc.constantFrom<HashReferenceNumericOrder>("prs-first", "threads-first"),
        (localThreads, remoteThreads, query, numericOrder) => {
          const options = buildHashReferenceOptions({ localThreads, numericOrder, query, remoteThreads });
          const section = (remote: boolean) => options.flatMap((option) =>
            option.kind === "thread" && option.remote === remote ? [option.thread] : []);
          for (const threads of [section(false), section(true)]) {
            const facts = threads.map((thread) => ({
              exactPr: (thread.prs ?? []).some((pr) => String(pr.number) === query),
              updatedAt: thread.updatedAt ?? 0,
            }));
            facts.slice(1).forEach((next, index) => {
              const previous = facts[index]!;
              expect(Number(previous.exactPr)).toBeGreaterThanOrEqual(Number(next.exactPr));
              if (previous.exactPr === next.exactPr) {
                expect(previous.updatedAt).toBeGreaterThanOrEqual(next.updatedAt);
              }
            });
          }
          // The two surfaces agree row for row, tiebreaks included.
          if (query) {
            expect(section(false).map(hashReferenceThreadIdentity)).toEqual(
              rankThreadJumpMatches(localThreads, query).slice(0, 8).map(hashReferenceThreadIdentity),
            );
          }
        },
      ),
    );
  });

  it("does not lead with an old title-prefix match over a recent one (pinned counterexample)", () => {
    const named = (id: string, title: string, updatedAt: number) => ({
      id, source: "codex" as const, title, titleSource: "explicit" as const, linkedDirectories: [], updatedAt,
    });
    const options = buildHashReferenceOptions({
      localThreads: [
        named("old-exact", "Audit", 100),
        named("old-prefix", "Audit access blocking", 200),
        named("recent", "Rust settings audit", 300),
      ],
      query: "audit",
    });
    expect(options.map((option) => option.kind === "thread" && option.thread.id))
      .toEqual(["recent", "old-prefix", "old-exact"]);
  });

  it("never lets an incidental substring PR on currentThread outrank an exact PR match in either order", () => {
    fc.assert(
      fc.property(
        fc.array(threadArb, { minLength: 2, maxLength: 8, size: "max" }).map(dedupeByIdentity),
        fc.constantFrom("12345", "123", "42"),
        fc.constantFrom<HashReferenceNumericOrder>("prs-first", "threads-first"),
        (localThreads, query, numericOrder) => {
          fc.pre(localThreads.length >= 2);
          const currentThread = localThreads[0]!;
          const options = buildHashReferenceOptions({
            currentThread,
            localThreads,
            numericOrder,
            query,
          });
          const prOptions = options.filter((option) => option.kind === "pull-request");
          const firstExactPr = prOptions.findIndex((option) => String(option.pullRequest.number) === query);
          const firstSubstringPr = prOptions.findIndex((option) => String(option.pullRequest.number) !== query);
          if (firstExactPr >= 0 && firstSubstringPr >= 0) {
            expect(firstExactPr).toBeLessThan(firstSubstringPr);
          }
        },
      ),
    );
  });

  it("deduplicates overlapping PRs before applying the 6-PR cap (pinned regression)", () => {
    const sharedPrs = Array.from({ length: 6 }, (_, index) =>
      makePr(123, { repo: `repo-${index}` }),
    );
    const uniqueLocalPr = makePr(1234, { repo: "zzz-unique" });
    const current = {
      id: "cur",
      source: "codex" as const,
      title: "Current",
      titleSource: "explicit" as const,
      linkedDirectories: [],
      prs: sharedPrs,
    };
    const other = {
      id: "other",
      source: "codex" as const,
      title: "Other",
      titleSource: "explicit" as const,
      linkedDirectories: [],
      prs: [...sharedPrs, uniqueLocalPr],
    };

    const options = buildHashReferenceOptions({
      currentThread: current,
      localThreads: [current, other],
      query: "123",
    });
    const prKeys = options
      .filter((option) => option.kind === "pull-request")
      .map((option) => buildPullRequestStatusKey(option.pullRequest));
    expect(prKeys).toContain(buildPullRequestStatusKey(uniqueLocalPr));
  });

  it("does not synthesize PR candidates for #0 or leading-zero queries (pinned regression)", () => {
    const withPr = {
      id: "t1",
      source: "codex" as const,
      title: "Normal thread",
      titleSource: "explicit" as const,
      linkedDirectories: [],
      prs: [makePr(10), makePr(42)],
    };
    expect(filterHashReferenceCandidates([withPr], "0").pullRequests).toEqual([]);
    expect(filterHashReferenceCandidates([withPr], "042").pullRequests).toEqual([]);
  });

  it("respects numericOrder: prs-first leads with exact PRs (preferring current repo), threads-first leads with local threads", () => {
    const currentRepoPr = makePr(12345, { org: "pwrdrvr", repo: "PwrAgent" });
    const otherRepoPr = makePr(12345, { org: "acme", repo: "alpha" });
    const current = {
      id: "current",
      source: "codex" as const,
      title: "Current PwrAgent task",
      titleSource: "explicit" as const,
      linkedDirectories: [{ id: "d1", kind: "local" as const, label: "PwrAgent", path: "/repos/PwrAgent" }],
      prs: [],
    };
    const tOther = {
      id: "t-other",
      source: "codex" as const,
      title: "Other repo PR",
      titleSource: "explicit" as const,
      linkedDirectories: [],
      updatedAt: 500,
      prs: [otherRepoPr],
    };
    const tSame = {
      id: "t-same",
      source: "codex" as const,
      title: "Same repo PR",
      titleSource: "explicit" as const,
      linkedDirectories: [],
      updatedAt: 100,
      prs: [currentRepoPr],
    };

    const prsFirst = buildHashReferenceOptions({
      currentThread: current,
      localThreads: [tOther, tSame],
      numericOrder: "prs-first",
      query: "12345",
    });
    expect(prsFirst[0]).toMatchObject({ kind: "pull-request", pullRequest: currentRepoPr });
    expect(prsFirst[1]).toMatchObject({ kind: "pull-request", pullRequest: otherRepoPr });
    expect(prsFirst[2]).toMatchObject({ kind: "thread", thread: { id: "t-other" } });

    const threadsFirst = buildHashReferenceOptions({
      currentThread: { ...current, prs: [currentRepoPr] },
      localThreads: [tOther, tSame],
      numericOrder: "threads-first",
      query: "12345",
    });
    expect(threadsFirst[0]).toMatchObject({ kind: "thread", thread: { id: "t-other" } });
    expect(threadsFirst[1]).toMatchObject({ kind: "thread", thread: { id: "t-same" } });
    expect(threadsFirst[2]).toMatchObject({ kind: "pull-request", pullRequest: currentRepoPr });
  });

  it("keeps distinct repositories and forges separate when they share the same PR number", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 99_999 }), (number) => {
        const ghRepoA = makePr(number, { provider: "github.com", org: "pwrdrvr", repo: "PwrAgent" });
        const ghRepoB = makePr(number, { provider: "github.com", org: "pwrdrvr", repo: "PwrSnap" });
        const glRepoA = makePr(number, { provider: "gitlab.com", org: "pwrdrvr", repo: "PwrAgent" });
        const threads = [
          { id: "a", source: "codex" as const, title: "A", titleSource: "explicit" as const, linkedDirectories: [], prs: [ghRepoA] },
          { id: "b", source: "codex" as const, title: "B", titleSource: "explicit" as const, linkedDirectories: [], prs: [ghRepoB] },
          { id: "c", source: "codex" as const, title: "C", titleSource: "explicit" as const, linkedDirectories: [], prs: [glRepoA] },
        ];
        const candidates = filterHashReferenceCandidates(threads, String(number));
        expect(new Set(candidates.pullRequests.map(buildPullRequestStatusKey))).toEqual(
          new Set([
            buildPullRequestStatusKey(ghRepoA),
            buildPullRequestStatusKey(ghRepoB),
            buildPullRequestStatusKey(glRepoA),
          ]),
        );
      }),
    );
  });

  it("never triggers on embedded org/repo#N references or closed bracketed references", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("pwrdrvr/PwrAgent", "repo", "foo"),
        fc.integer({ min: 1, max: 99_999 }),
        (prefix, number) => {
          const qualified = `${prefix}#${number}`;
          expect(findHashReferenceTrigger(qualified, qualified.length)).toBeUndefined();
          const closedParen = `See (#${number}) now`;
          expect(findHashReferenceTrigger(closedParen, closedParen.length)).toBeUndefined();
          const closedBracket = `See [#${number}] now`;
          expect(findHashReferenceTrigger(closedBracket, closedBracket.length)).toBeUndefined();
        },
      ),
    );
  });

  it("triggers cleanly after start-of-line, whitespace, or opening punctuation for canonical #N", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("", "Check ", "(", "[", "{", "“", "‘"),
        fc.integer({ min: 1, max: 9_999_999 }),
        (prefix, number) => {
          const draft = `${prefix}#${number}`;
          expect(findHashReferenceTrigger(draft, draft.length)).toEqual({
            start: prefix.length,
            end: draft.length,
            query: String(number),
          });
        },
      ),
    );
  });

  it("defaults numericOrder to prs-first, persists stickily, and latches hasSeenPullRequests monotonically", () => {
    expect(getHashReferencePreferencesSnapshot()).toEqual({
      numericOrder: "prs-first",
      hasSeenPullRequests: false,
    });
    expect(observeHashReferencePullRequests([{ prs: [] }, undefined])).toBe(false);
    expect(observeHashReferencePullRequests([{ prs: [makePr(123)] }])).toBe(true);
    // Once tripped, empty inputs stay latched without rescanning.
    expect(observeHashReferencePullRequests([])).toBe(true);

    setHashReferenceNumericOrder("threads-first");
    expect(getHashReferencePreferencesSnapshot()).toEqual({
      numericOrder: "threads-first",
      hasSeenPullRequests: true,
    });
  });
});
