import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import { isFactoryLocalThread } from "@pwragent/shared/factory-workflow";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import { createFactoryLinkedThreadReader } from "../factory/factory-linked-threads";
import { collectFactoryLocalPrStates } from "../factory/factory-local-pr-state";

const REPO = { host: "github.com" as const, owner: "pwrdrvr", name: "PwrAgent" };
const PR_URL = "https://github.com/pwrdrvr/PwrAgent/pull/4371";
const PR_URL_KEY = normalizeFactoryPrUrl(PR_URL)!;
const PR_KEY = buildPullRequestStatusKey({ provider: "github.com", org: "pwrdrvr", repo: "PwrAgent", number: 4371 });
const HEAD = "d70f44911b49ba83e1769feb5d2103ad11ad57a0";

function makePr(number = 4371): PrSummary {
  return {
    provider: "github.com",
    org: "pwrdrvr",
    repo: "PwrAgent",
    number,
    url: `https://github.com/pwrdrvr/PwrAgent/pull/${number}`,
    state: "passing",
    checkState: "passing",
    lifecycleState: "open",
    reviewState: "ready_for_review",
    mergeState: "mergeable",
  };
}

type ThreadCandidateSpec = {
  id: string;
  updatedAt: number;
  running: boolean;
  locked: boolean;
  settled: boolean;
  archived: boolean;
  snoozed: boolean;
};

describe("Factory linked-thread selection & lifecycle (repro + MBT)", () => {
  // Pinned counterexample from live repro (PR #4371):
  // Old thread 01a21005-... was locked (not settled), new thread 01a25270-... was created & attached.
  // Pre-fix: select() ignored locked/recency and picked the first non-settled row (old locked thread),
  // and collectFactoryLocalPrStates sorted UUIDv7 ascending (oldest first) and kept locked threads visible.
  it("replaces a locked older thread with a newly attached replacement thread in both reader and PR state", async () => {
    const oldId = "01a21005-870e-78f2-b328-445ca33826a3";
    const newId = "01a25270-b89b-74c1-8ea1-632af81d0433";
    const pr = makePr(4371);

    const reader = createFactoryLinkedThreadReader({
      readAttachments: () => [
        {
          backend: "codex",
          threadId: oldId,
          title: "Old locked thread",
          lockedAt: 1_796_670_000_000,
          prs: [pr],
        } as never,
        {
          backend: "codex",
          threadId: newId,
          title: "PR 4371: Replacement thread",
          prs: [pr],
        } as never,
      ],
      isThreadRunning: () => false,
      readThreadActivity: ({ threadId }) =>
        threadId === oldId
          ? { title: "Old locked thread", updatedAt: 1_796_660_000_000 }
          : { title: "PR 4371: Replacement thread", updatedAt: 1_796_675_000_000 },
    });

    const snapshot = reader.readSnapshot("pwrdrvr/PwrAgent", [PR_URL]);
    expect(snapshot[PR_URL_KEY]?.threadId).toBe(newId);

    const states = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 4371, headOid: HEAD }],
      1_796_676_000_000,
      {
        linkedThreadKeys: (key) => (key === PR_KEY ? new Set([`codex:${oldId}`, `codex:${newId}`]) : undefined),
        readOverlays: async () => ({
          [oldId]: { lock: { lockedAt: 1_796_670_000_000, source: "agent_tool" } } as never,
          [newId]: {},
        }),
        cachedThreadMeta: ({ threadId }) =>
          threadId === oldId
            ? { title: "Old locked thread", updatedAt: 1_796_660_000_000 }
            : { title: "PR 4371: Replacement thread", updatedAt: 1_796_675_000_000 },
        isArchived: () => false,
        hasActiveTurn: () => false,
        liveReviews: () => [],
        iterateThreadReviews: () => [],
      },
    );

    const prState = states.get(4371);
    expect(prState?.threads.map((t) => t.threadRef)).toEqual([
      `pwragent://thread/${newId}?backend=codex`,
    ]);
  });

  // Pinned counterexample: an idle locked thread alone must not mask or linger as active linked owner.
  it("hides an idle locked thread when no active replacement thread exists while preserving its review evidence", async () => {
    const oldId = "01a21005-870e-78f2-b328-445ca33826a3";
    const pr = makePr(4371);

    const reader = createFactoryLinkedThreadReader({
      readAttachments: () => [
        {
          backend: "codex",
          threadId: oldId,
          title: "Locked thread",
          lockedAt: 1_796_670_000_000,
          prs: [pr],
        } as never,
      ],
      isThreadRunning: () => false,
    });
    expect(reader.readSnapshot("pwrdrvr/PwrAgent", [PR_URL])[PR_URL_KEY]).toBeUndefined();

    const review: ThreadReview = {
      backend: "codex",
      threadId: oldId,
      id: "rev-1",
      sourceKey: "review:rev-1",
      title: "Managed review",
      status: "handled",
      items: [],
      createdAt: 1_796_660_000_000,
      updatedAt: 1_796_660_000_000,
      context: {
        workspacePath: "/example/pwragent",
        headCommit: HEAD,
        pullRequest: { provider: "github.com", org: "pwrdrvr", repo: "PwrAgent", number: 4371, url: PR_URL },
      },
    };
    const states = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 4371, headOid: HEAD }],
      1_796_676_000_000,
      {
        linkedThreadKeys: (key) => (key === PR_KEY ? new Set([`codex:${oldId}`]) : undefined),
        readOverlays: async () => ({
          [oldId]: { lock: { lockedAt: 1_796_670_000_000, source: "agent_tool" } } as never,
        }),
        isArchived: () => false,
        hasActiveTurn: () => false,
        liveReviews: () => [],
        iterateThreadReviews: ({ threadId }) => (threadId === oldId ? [review] : []),
      },
    );

    const prState = states.get(4371);
    expect(prState?.threads).toEqual([]);
    expect(prState?.managedReview).toBe("settled");
  });

  // Pinned counterexample: newer active thread must beat older active thread (UUIDv7 ordering bug).
  it("orders active PR threads most-recently-updated first instead of oldest UUIDv7 first", async () => {
    const olderId = "01a21005-870e-78f2-b328-445ca33826a3";
    const newerId = "01a25270-b89b-74c1-8ea1-632af81d0433";
    const pr = makePr(4371);

    const reader = createFactoryLinkedThreadReader({
      readAttachments: () => [
        { backend: "codex", threadId: olderId, title: "Older", prs: [pr] },
        { backend: "codex", threadId: newerId, title: "Newer", prs: [pr] },
      ],
      isThreadRunning: () => false,
      readThreadActivity: ({ threadId }) =>
        threadId === olderId
          ? { title: "Older", updatedAt: 1_000 }
          : { title: "Newer", updatedAt: 2_000 },
    });
    expect(reader.readSnapshot("pwrdrvr/PwrAgent", [PR_URL])[PR_URL_KEY]?.threadId).toBe(newerId);

    const states = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 4371, headOid: HEAD }],
      10_000,
      {
        linkedThreadKeys: (key) => (key === PR_KEY ? new Set([`codex:${olderId}`, `codex:${newerId}`]) : undefined),
        readOverlays: async () => ({ [olderId]: {}, [newerId]: {} }),
        cachedThreadMeta: ({ threadId }) =>
          threadId === olderId
            ? { title: "Older", updatedAt: 1_000 }
            : { title: "Newer", updatedAt: 2_000 },
        isArchived: () => false,
        hasActiveTurn: () => false,
        liveReviews: () => [],
        iterateThreadReviews: () => [],
      },
    );
    expect(states.get(4371)?.threads.map((t) => t.threadRef)).toEqual([
      `pwragent://thread/${newerId}?backend=codex`,
      `pwragent://thread/${olderId}?backend=codex`,
    ]);
  });

  // Pinned counterexample: settled thread must be removed from active Factory threads once superseded.
  it("hides settled threads when an active replacement thread is attached to the same PR", async () => {
    const settledId = "01a21005-870e-78f2-b328-445ca33826a3";
    const activeId = "01a25270-b89b-74c1-8ea1-632af81d0433";

    const states = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 4371, headOid: HEAD }],
      10_000,
      {
        linkedThreadKeys: (key) => (key === PR_KEY ? new Set([`codex:${settledId}`, `codex:${activeId}`]) : undefined),
        readOverlays: async () => ({
          [settledId]: { settledAt: 5_000 },
          [activeId]: {},
        }),
        cachedThreadMeta: ({ threadId }) =>
          threadId === settledId
            ? { title: "Settled", updatedAt: 5_000 }
            : { title: "Active", updatedAt: 6_000 },
        isArchived: () => false,
        hasActiveTurn: () => false,
        liveReviews: () => [],
        iterateThreadReviews: () => [],
      },
    );
    expect(states.get(4371)?.threads.map((t) => t.threadRef)).toEqual([
      `pwragent://thread/${activeId}?backend=codex`,
    ]);
  });

  // Pinned counterexample: local pre-PR Factory inclusion rules for locked vs running threads.
  it("excludes locked pre-PR threads and includes active newly-started running threads before first edit", () => {
    const tracked = new Set(["directory:/example/pwragent"]);
    expect(isFactoryLocalThread({
      projectKey: "directory:/example/pwragent",
      hasGitDirectory: true,
      hasOpenPr: false,
      locked: true,
      gitWorkingState: { dirtyFiles: 3, untrackedFiles: 0, baseAheadCommitCount: 1, unpushedCommits: 1 },
    } as never, tracked)).toBe(false);

    expect(isFactoryLocalThread({
      projectKey: "directory:/example/pwragent",
      hasGitDirectory: true,
      hasOpenPr: false,
      agentRunning: true,
      gitWorkingState: { dirtyFiles: 0, untrackedFiles: 0, baseAheadCommitCount: 0, unpushedCommits: 0 },
    } as never, tracked)).toBe(true);
  });

  // Property / MBT: permutation-invariant selection across archived, locked, settled, snoozed, running, and recency.
  it("selects the same highest-priority active linked thread regardless of candidate order", async () => {
    const now = 50_000;
    const candidateArb: fc.Arbitrary<ThreadCandidateSpec> = fc.record({
      id: fc.integer({ min: 1, max: 50 }).map((n) => `01a2${String(n).padStart(4, "0")}-0000-7000-8000-000000000001`),
      updatedAt: fc.integer({ min: 1_000, max: 49_000 }),
      running: fc.boolean(),
      locked: fc.boolean(),
      settled: fc.boolean(),
      archived: fc.boolean(),
      snoozed: fc.boolean(),
    }).map((c) => ({
      ...c,
      // Settled and running are mutually exclusive in PwrAgent lifecycle.
      settled: !c.running && c.settled,
      snoozed: !c.running && !c.settled && c.snoozed,
    }));

    const listArb = fc.uniqueArray(candidateArb, {
      selector: (c) => c.id,
      minLength: 1,
      maxLength: 8,
    });

    await fc.assert(
      fc.asyncProperty(listArb, async (specs) => {
        const pr = makePr(4371);
        const byId = new Map(specs.map((s) => [s.id, s]));

        const runReader = (ordered: ThreadCandidateSpec[]) =>
          createFactoryLinkedThreadReader({
            readAttachments: () =>
              ordered.map((s) => ({
                backend: "codex" as const,
                threadId: s.id,
                title: `Thread ${s.id}`,
                ...(s.settled ? { settledAt: s.updatedAt } : {}),
                ...(s.snoozed ? { snoozedUntil: now + 10_000 } : {}),
                ...(s.locked ? { lockedAt: s.updatedAt } : {}),
                prs: [pr],
              })),
            isThreadRunning: ({ threadId }) => byId.get(threadId)?.running === true,
            isThreadArchived: ({ threadId }) => byId.get(threadId)?.archived === true,
            readThreadActivity: ({ threadId }) => {
              const s = byId.get(threadId);
              return s ? { title: `Thread ${s.id}`, updatedAt: s.updatedAt } : undefined;
            },
            now: () => now,
          }).readSnapshot("pwrdrvr/PwrAgent", [PR_URL])[PR_URL_KEY];

        const forward = runReader(specs);
        const reversed = runReader([...specs].reverse());
        expect(forward?.threadId).toBe(reversed?.threadId);

        // Eligible candidates for reader: non-archived and not idle-locked.
        const eligible = specs.filter((s) => !s.archived && !(s.locked && !s.running));
        if (eligible.length === 0) {
          expect(forward).toBeUndefined();
        } else {
          expect(forward).toBeDefined();
          const chosen = byId.get(forward!.threadId)!;
          expect(chosen.archived).toBe(false);
          expect(chosen.locked && !chosen.running).toBe(false);
          // No eligible candidate may strictly outrank chosen.
          const tier = (s: ThreadCandidateSpec) =>
            s.settled ? 3 : s.running ? 0 : s.snoozed ? 2 : 1;
          for (const other of eligible) {
            expect(tier(chosen)).toBeLessThanOrEqual(tier(other));
            if (tier(chosen) === tier(other)) {
              expect(chosen.updatedAt).toBeGreaterThanOrEqual(other.updatedAt);
            }
          }
        }

        // Cross-layer agreement with collectFactoryLocalPrStates:
        const states = await collectFactoryLocalPrStates(
          REPO,
          [{ number: 4371, headOid: HEAD }],
          now,
          {
            linkedThreadKeys: (key) => (key === PR_KEY ? new Set(specs.map((s) => `codex:${s.id}`)) : undefined),
            readOverlays: async () =>
              Object.fromEntries(
                specs.map((s) => [
                  s.id,
                  {
                    ...(s.settled ? { settledAt: s.updatedAt } : {}),
                    ...(s.snoozed ? { snoozedUntil: now + 10_000 } : {}),
                    ...(s.locked ? { lock: { lockedAt: s.updatedAt, source: "agent_tool" as const } } : {}),
                  },
                ]),
              ),
            cachedThreadMeta: ({ threadId }) => {
              const s = byId.get(threadId);
              return s ? { title: `Thread ${s.id}`, updatedAt: s.updatedAt } : undefined;
            },
            isArchived: ({ threadId }) => byId.get(threadId)?.archived === true,
            hasActiveTurn: ({ threadId }) => byId.get(threadId)?.running === true,
            liveReviews: () => [],
            iterateThreadReviews: () => [],
          },
        );
        const prThreads = states.get(4371)?.threads ?? [];
        // Every displayed thread must be non-archived and non-idle-locked.
        for (const t of prThreads) {
          const id = t.threadRef.match(/thread\/([^?]+)/)?.[1];
          expect(id).toBeDefined();
          const spec = byId.get(id!)!;
          expect(spec.archived).toBe(false);
          expect(spec.locked && !spec.running).toBe(false);
        }
        // When any unsettled eligible thread exists, settled threads are excluded and head matches reader winner.
        const activeEligible = eligible.filter((s) => !s.settled);
        if (activeEligible.length > 0) {
          expect(prThreads.every((t) => !t.settled)).toBe(true);
          expect(prThreads[0]?.threadRef).toBe(`pwragent://thread/${forward!.threadId}?backend=codex`);
        }
      }),
      { numRuns: 40 },
    );
  });
});
