import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { buildPullRequestStatusKey, type NavigationThreadSummary, type PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { FactoryLinkedThreadSummary } from "@pwragent/shared/factory-projection";
import { collectFactoryProject, FactoryForgeCache } from "../factory/factory-evidence-collector";
import {
  collectFactoryLocalPrStates,
  projectPersistedRemotePinForFactory,
  summarizeFactoryLocalPrState,
  type FactoryLiveReviewRef,
} from "../factory/factory-local-pr-state";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const OLD_HEAD = "c".repeat(40);
const REPO = { host: "github.com" as const, owner: "northwind-labs", name: "Aster" };

function reviewPr(number: number) {
  return {
    provider: "github.com",
    org: "northwind-labs",
    repo: "Aster",
    number,
    url: `https://github.com/northwind-labs/Aster/pull/${number}`,
  };
}

function makeReview(overrides: Partial<ThreadReview> & { id: string }): ThreadReview {
  return {
    backend: "codex",
    threadId: "t-1",
    sourceKey: `review:${overrides.id}`,
    title: "Managed review",
    status: "handled",
    items: [],
    createdAt: 1000,
    updatedAt: 2000,
    context: {
      workspacePath: "/example/aster",
      headCommit: HEAD,
      pullRequest: reviewPr(10),
    },
    ...overrides,
  };
}

describe("summarizeFactoryLocalPrState", () => {
  it("keeps agentRunning mutually exclusive with snoozed/settled and picks earliest snooze wake", () => {
    const threadArb: fc.Arbitrary<FactoryLinkedThreadSummary> = fc.record({
      id: fc.integer({ min: 1, max: 20 }),
      running: fc.boolean(),
      snoozed: fc.boolean(),
      settled: fc.boolean(),
      snoozedUntil: fc.integer({ min: 10_000, max: 90_000 }),
    }).map((spec) => {
      const settled = !spec.running && spec.settled;
      const snoozed = !spec.running && !settled && spec.snoozed;
      return {
        threadRef: `pwragent://thread/t-${spec.id}?backend=codex`,
        running: spec.running,
        snoozed,
        ...(snoozed ? { snoozedUntil: spec.snoozedUntil } : {}),
        settled,
      };
    });

    fc.assert(fc.property(
      fc.array(threadArb, { maxLength: 12 }),
      fc.boolean(),
      fc.constantFrom(undefined, "settled" as const, "open_findings" as const),
      (threads, liveReviewRunning, managedReview) => {
        const summary = summarizeFactoryLocalPrState({
          threads,
          liveReviewRunning,
          managedReview,
          ...(managedReview === "open_findings" ? { openReviewFindings: 3 } : {}),
        });
        if (threads.length === 0 && !liveReviewRunning && !managedReview) {
          expect(summary).toBeUndefined();
          return;
        }
        expect(summary).toBeDefined();
        expect(summary!.threads.length).toBeLessThanOrEqual(8);
        if (summary!.agentRunning) {
          expect(summary!.snoozed).toBe(false);
          expect(summary!.settled).toBe(false);
          expect(summary!.snoozedUntil).toBeUndefined();
        }
        if (summary!.settled) {
          expect(summary!.snoozed).toBe(false);
        }
        if (summary!.snoozed) {
          const expectedMin = Math.min(
            ...summary!.threads.filter((t) => t.snoozed && t.snoozedUntil !== undefined).map((t) => t.snoozedUntil!),
          );
          expect(summary!.snoozedUntil).toBe(expectedMin);
        }
        if (liveReviewRunning) {
          expect(summary!.managedReview).toBe("running");
          expect(summary!.agentRunning).toBe(true);
        }
      },
    ), { numRuns: 100 });
  });
});

describe("collectFactoryLocalPrStates", () => {
  it("batches overlay reads per backend, skips archived threads, and scopes live reviews to targeted PRs", async () => {
    const keyFor = (number: number) => buildPullRequestStatusKey({
      provider: "github.com",
      org: "northwind-labs",
      repo: "Aster",
      number,
    });
    const linked = new Map<string, Set<string>>([
      [keyFor(10), new Set(["codex:t-shared", "codex:t-archived"])],
      [keyFor(11), new Set(["codex:t-shared"])],
      [keyFor(12), new Set(["codex:t-snoozed"])],
      [keyFor(13), new Set(["claude:t-running"])],
      [keyFor(14), new Set(["codex:t-findings"])],
    ]);
    const readOverlays = vi.fn(async (backend: string, threadIds: string[]) => {
      if (backend === "codex") {
        return {
          "t-shared": {},
          "t-snoozed": { snoozedUntil: 50_000 },
          "t-findings": { settledAt: 1_000 },
        };
      }
      expect(threadIds).toEqual(["t-running"]);
      return { "t-running": { snoozedUntil: 50_000 } };
    });
    const liveReviews: FactoryLiveReviewRef[] = [{
      parentBackend: "codex",
      parentThreadId: "t-shared",
      pullRequests: [{ provider: "github.com", org: "northwind-labs", repo: "Aster", number: 10 }],
      headCommit: HEAD,
    }];
    const reviewsByThread: Record<string, ThreadReview[]> = {
      "codex:t-shared": [
        makeReview({ id: "rev-11-settled", status: "handled", context: { workspacePath: "/example/aster", headCommit: HEAD, pullRequest: reviewPr(11) } }),
      ],
      "codex:t-findings": [
        makeReview({
          id: "rev-14-open",
          status: "open",
          items: [{ id: "f1", title: "Null check", status: "open", createdAt: 1000, updatedAt: 1000 }],
          context: { workspacePath: "/example/aster", headCommit: HEAD, pullRequest: reviewPr(14) },
        }),
        makeReview({
          id: "rev-14-stale",
          status: "open",
          items: [{ id: "f2", title: "Old commit", status: "open", createdAt: 500, updatedAt: 500 }],
          context: { workspacePath: "/example/aster", headCommit: OLD_HEAD, pullRequest: reviewPr(14) },
        }),
      ],
    };

    const states = await collectFactoryLocalPrStates(
      REPO,
      [
        { number: 10, headOid: HEAD },
        { number: 11, headOid: HEAD },
        { number: 12, headOid: HEAD },
        { number: 13, headOid: HEAD },
        { number: 14, headOid: HEAD },
      ],
      10_000,
      {
        linkedThreadKeys: (prKey) => linked.get(prKey),
        readOverlays,
        isArchived: ({ threadId }) => threadId === "t-archived",
        hasActiveTurn: ({ threadId }) => threadId === "t-running",
        liveReviews: () => liveReviews,
        iterateThreadReviews: ({ backend, threadId }) => reviewsByThread[`${backend}:${threadId}`] ?? [],
      },
    );

    // Batched: 1 call for codex + 1 call for claude (never 1 per PR!).
    expect(readOverlays).toHaveBeenCalledTimes(2);

    // PR #10 has live managed review running; archived thread omitted.
    expect(states.get(10)).toMatchObject({
      agentRunning: true,
      managedReview: "running",
      snoozed: false,
      threads: [{ threadRef: "pwragent://thread/t-shared?backend=codex", running: false, snoozed: false, settled: false }],
    });

    // PR #11 shares t-shared, must NOT inherit PR #10's targeted live review, and shows its own settled review.
    expect(states.get(11)).toMatchObject({
      agentRunning: false,
      managedReview: "settled",
      snoozed: false,
    });

    // PR #12 is snoozed until 50_000.
    expect(states.get(12)).toMatchObject({
      agentRunning: false,
      snoozed: true,
      snoozedUntil: 50_000,
      settled: false,
    });

    // PR #13 has an active turn running, overriding snooze.
    expect(states.get(13)).toMatchObject({
      agentRunning: true,
      snoozed: false,
    });

    // PR #14 counts only open findings covering the current HEAD, ignoring OLD_HEAD.
    expect(states.get(14)).toMatchObject({
      managedReview: "open_findings",
      openReviewFindings: 1,
      settled: true,
    });
  });
});

describe("collectFactoryProject cached mergeability and local state enrichment", () => {
  it("projects cached mergeState, mergeQueueState, and localState without extra GraphQL calls", async () => {
    const github = vi.fn(async () => ({
      data: {
        repository: {
          id: "R_aster",
          nameWithOwner: "northwind-labs/Aster",
          createdAt: new Date(1).toISOString(),
          pullRequests: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                number: 1, title: "Ready PR", state: "OPEN", isDraft: false,
                headRepository: { id: "R_aster" }, headRefOid: HEAD, baseRefOid: BASE,
                baseRef: { target: { oid: BASE } }, createdAt: new Date(100).toISOString(),
                commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { state: "SUCCESS" } } }] },
              },
              {
                number: 2, title: "Conflicting PR", state: "OPEN", isDraft: false,
                headRepository: { id: "R_aster" }, headRefOid: HEAD, baseRefOid: BASE,
                baseRef: { target: { oid: BASE } }, createdAt: new Date(100).toISOString(),
                commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { state: "SUCCESS" } } }] },
              },
              {
                number: 3, title: "Stale cache PR", state: "OPEN", isDraft: false,
                headRepository: { id: "R_aster" }, headRefOid: HEAD, baseRefOid: BASE,
                baseRef: { target: { oid: BASE } }, createdAt: new Date(100).toISOString(),
                commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { state: "SUCCESS" } } }] },
              },
            ],
          },
        },
      },
    }));

    const statusKey = (number: number) => buildPullRequestStatusKey({
      provider: "github.com", org: "northwind-labs", repo: "Aster", number,
    });
    const makeCached = (pr: Partial<PrSummary>, fetchedAt = 500) => ({
      pr: {
        headSha: HEAD,
        baseSha: BASE,
        checkState: "passing" as const,
        lifecycleState: "open" as const,
        reviewState: "ready_for_review" as const,
        createdAt: 100,
        ...pr,
      },
      fetchedAt,
    });

    const projection = await collectFactoryProject(
      { projectKey: "directory:/example/aster", repository: "Aster" },
      {
        forgeCache: new FactoryForgeCache(),
        resolveProject: async () => ({
          path: "/example/aster",
          origin: { host: "github.com", owner: "northwind-labs", repo: "Aster" },
        }),
        github,
        cachedStatuses: () => new Map([
          [statusKey(1), makeCached({ mergeState: "mergeable", mergeQueue: { kind: "merge_queue", state: "queued" } }, 500)],
          [statusKey(2), makeCached({ mergeState: "conflicting" }, 500)],
          [statusKey(3), makeCached({ headSha: OLD_HEAD, mergeState: "conflicting" }, 500)],
        ]),
        readLocalPrStates: () => new Map([
          [1, {
            threads: [{ threadRef: "pwragent://thread/t1?backend=codex", running: false, snoozed: false, settled: false }],
            agentRunning: false,
            snoozed: false,
            settled: false,
            managedReview: "settled",
          }],
        ]),
        readReview: () => undefined, prImportPolicy: () => "all" as const,
        now: () => 2000,
      },
    );

    // Zero extra GraphQL calls: only the single inventory query.
    expect(github).toHaveBeenCalledTimes(1);

    const pr1 = projection.pullRequests.find((pr) => pr.number === 1)!;
    expect(pr1.localState?.mergeable).toBe("mergeable");
    expect(pr1.localState?.mergeQueueState).toBe("queued");
    expect(pr1.localState?.managedReview).toBe("settled");

    const pr2 = projection.pullRequests.find((pr) => pr.number === 2)!;
    expect(pr2.localState?.mergeable).toBe("conflicting");

    // Stale cache for OLD_HEAD must NOT pollute PR #3 at HEAD.
    const pr3 = projection.pullRequests.find((pr) => pr.number === 3)!;
    expect(pr3.localState?.mergeable).toBeUndefined();
  });

  it("folds connected and disconnected federated PR threads in O(F + PRs) without claiming offline peers are running", async () => {
    const federatedThreads = [
      {
        id: "t-remote-running",
        source: "codex" as const,
        title: "Remote fix",
        titleSource: "explicit" as const,
        linkedDirectories: [],
        directoryKey: "directory:/workspace/Aster",
        threadStatus: "active" as const,
        federation: {
          ref: { target: { scope: "remote" as const, instanceId: "peer-mac" }, backend: "codex" as const, threadId: "t-remote-running" },
          instanceLabel: "Mac Studio",
          peerStatus: "connected" as const,
        },
        prs: [{
          provider: "github.com",
          org: "northwind-labs",
          repo: "Aster",
          number: 20,
          url: "https://github.com/northwind-labs/Aster/pull/20",
          state: "passing" as const,
          lifecycleState: "open" as const,
        }],
      },
      {
        id: "t-remote-offline",
        source: "claude" as const,
        title: "Offline peer work",
        titleSource: "explicit" as const,
        linkedDirectories: [],
        directoryKey: "directory:/workspace/Aster",
        threadStatus: "active" as const,
        federation: {
          ref: { target: { scope: "remote" as const, instanceId: "peer-win" }, backend: "claude" as const, threadId: "t-remote-offline" },
          instanceLabel: "Windows Box",
          peerStatus: "disconnected" as const,
        },
        prs: [{
          provider: "github.com",
          org: "northwind-labs",
          repo: "Aster",
          number: 21,
          url: "https://github.com/northwind-labs/Aster/pull/21",
          state: "passing" as const,
          lifecycleState: "open" as const,
        }],
      },
      // Duplicate of t-remote-running (e.g. from pin fallback) should deduplicate cleanly.
      {
        id: "t-remote-running",
        source: "codex" as const,
        title: "Remote fix",
        titleSource: "explicit" as const,
        linkedDirectories: [],
        directoryKey: "directory:/workspace/Aster",
        threadStatus: "idle" as const,
        federation: {
          ref: { target: { scope: "remote" as const, instanceId: "peer-mac" }, backend: "codex" as const, threadId: "t-remote-running" },
          instanceLabel: "Mac Studio",
          peerStatus: "connected" as const,
        },
        prs: [{
          provider: "github.com",
          org: "northwind-labs",
          repo: "Aster",
          number: 20,
          url: "https://github.com/northwind-labs/Aster/pull/20",
          state: "passing" as const,
          lifecycleState: "open" as const,
        }],
      },
    ];

    const readOverlays = vi.fn(async () => ({}));
    const states = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 20, headOid: HEAD }, { number: 21, headOid: HEAD }],
      10_000,
      {
        linkedThreadKeys: () => undefined,
        readOverlays,
        isArchived: () => false,
        hasActiveTurn: () => false,
        liveReviews: () => [],
        iterateThreadReviews: () => [],
        federatedThreads: () => federatedThreads as unknown as NavigationThreadSummary[],
      },
    );

    // Zero overlay DB reads needed for purely federated PRs.
    expect(readOverlays).not.toHaveBeenCalled();

    const pr20 = states.get(20)!;
    expect(pr20.agentRunning).toBe(true);
    expect(pr20.threads).toHaveLength(1);
    expect(pr20.threads[0]).toMatchObject({
      threadRef: "pwragent://thread/t-remote-running?backend=codex&instanceId=peer-mac",
      running: true,
      instanceId: "peer-mac",
      instanceLabel: "Mac Studio",
      peerStatus: "connected",
    });

    const pr21 = states.get(21)!;
    expect(pr21.agentRunning).toBe(false);
    expect(pr21.threads).toHaveLength(1);
    expect(pr21.threads[0]).toMatchObject({
      threadRef: "pwragent://thread/t-remote-offline?backend=claude&instanceId=peer-win",
      running: false,
      instanceId: "peer-win",
      instanceLabel: "Windows Box",
      peerStatus: "disconnected",
    });
  });

  it("clears persisted running flags on remote pin fallbacks even when the peer is connected", async () => {
    const persisted = {
      id: "t-stale-pin",
      source: "codex" as const,
      title: "Saved active pin from previous session",
      titleSource: "explicit" as const,
      directoryKey: "directory:/workspace/Aster",
      linkedDirectories: [],
      threadStatus: "active" as const,
      hasActiveSubAgent: true,
      hasBackgroundTasks: true,
      prs: [{
        provider: "github.com",
        org: "northwind-labs",
        repo: "Aster",
        number: 25,
        url: "https://github.com/northwind-labs/Aster/pull/25",
        state: "passing" as const,
        lifecycleState: "open" as const,
      }],
    } as unknown as NavigationThreadSummary;

    const projected = projectPersistedRemotePinForFactory({
      pin: {
        ref: { target: { scope: "remote", instanceId: "peer-mac" }, backend: "codex", threadId: "t-stale-pin" },
        summary: persisted,
        instanceLabel: "Mac Studio",
      },
      connectedLabel: "Mac Studio",
    });

    const states = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 25, headOid: HEAD }],
      10_000,
      {
        linkedThreadKeys: () => undefined,
        readOverlays: async () => ({}),
        isArchived: () => false,
        hasActiveTurn: () => false,
        liveReviews: () => [],
        iterateThreadReviews: () => [],
        federatedThreads: () => [projected],
      },
    );

    const pr25 = states.get(25)!;
    expect(pr25.agentRunning).toBe(false);
    expect(pr25.threads).toHaveLength(1);
    expect(pr25.threads[0]).toMatchObject({
      threadRef: "pwragent://thread/t-stale-pin?backend=codex&instanceId=peer-mac",
      running: false,
      instanceId: "peer-mac",
      instanceLabel: "Mac Studio",
      peerStatus: "connected",
    });
  });

  it("populates harnessLabel and human title from cached navigation metadata and overlays without extra reads", async () => {
    const keyFor = (number: number) => buildPullRequestStatusKey({
      provider: "github.com",
      org: "northwind-labs",
      repo: "Aster",
      number,
    });
    const rawUuid = "123e4567-e89b-12d3-a456-426614174000";
    const linked = new Map<string, Set<string>>([
      [keyFor(30), new Set([`codex:${rawUuid}`])],
      [keyFor(31), new Set(["claude:t-overlay"])],
    ]);
    const readOverlays = vi.fn(async (backend: string) => {
      if (backend === "codex") {
        return { [rawUuid]: { title: rawUuid, titleSource: "fallback" as const } };
      }
      return {
        "t-overlay": {
          title: "Overlay cached title",
          titleSource: "explicit" as const,
          model: "sonnet-4.6",
        },
      };
    });

    const states = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 30, headOid: HEAD }, { number: 31, headOid: HEAD }, { number: 32, headOid: HEAD }],
      10_000,
      {
        linkedThreadKeys: (prKey) => linked.get(prKey),
        readOverlays,
        cachedThreadMeta: ({ threadId }) => (
          threadId === rawUuid
            ? { title: "Fix streaming queue backpressure", model: "gpt-5.5-codex" }
            : undefined
        ),
        isArchived: () => false,
        hasActiveTurn: () => false,
        liveReviews: () => [],
        iterateThreadReviews: () => [],
        federatedThreads: () => [{
          id: "t-fed-model",
          source: "claude" as const,
          model: "sonnet-4.6",
          title: "Remote review pass",
          titleSource: "explicit" as const,
          linkedDirectories: [],
          federation: {
            ref: { target: { scope: "remote" as const, instanceId: "peer-linux" }, backend: "claude" as const, threadId: "t-fed-model" },
            instanceLabel: "Linux Outpost",
            peerStatus: "connected" as const,
          },
          prs: [{
            provider: "github.com",
            org: "northwind-labs",
            repo: "Aster",
            number: 32,
            url: "https://github.com/northwind-labs/Aster/pull/32",
            state: "passing" as const,
            lifecycleState: "open" as const,
          }],
        } as unknown as NavigationThreadSummary],
      },
    );

    expect(readOverlays).toHaveBeenCalledTimes(2);
    expect(states.get(30)?.threads[0]).toMatchObject({
      title: "Fix streaming queue backpressure",
      harnessLabel: "Codex · gpt-5.5-codex",
    });
    expect(states.get(31)?.threads[0]).toMatchObject({
      title: "Overlay cached title",
      harnessLabel: "Claude · sonnet-4.6",
    });
    expect(states.get(32)?.threads[0]).toMatchObject({
      title: "Remote review pass",
      harnessLabel: "Claude · sonnet-4.6",
    });
  });

  it("prefers explicit overlay renames over stale cached titles and filters raw-UUID models and peer labels", async () => {
    const keyFor = (number: number) => buildPullRequestStatusKey({
      provider: "github.com",
      org: "northwind-labs",
      repo: "Aster",
      number,
    });
    const threadUuid = "123e4567-e89b-12d3-a456-426614174000";
    const rawPeerUuid = "550e8400-e29b-41d4-a716-446655440000";
    const linked = new Map<string, Set<string>>([
      [keyFor(35), new Set([`codex:${threadUuid}`])],
    ]);
    const states = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 35, headOid: HEAD }, { number: 36, headOid: HEAD }],
      10_000,
      {
        linkedThreadKeys: (prKey) => linked.get(prKey),
        readOverlays: async () => ({
          [threadUuid]: {
            title: "Operator explicit rename",
            titleSource: "explicit" as const,
            model: "gpt-5.5-codex",
          },
        }),
        cachedThreadMeta: () => ({
          title: "Stale derived cached title",
          model: rawPeerUuid,
        }),
        isArchived: () => false,
        hasActiveTurn: () => false,
        liveReviews: () => [],
        iterateThreadReviews: () => [],
        federatedThreads: () => [{
          id: "t-fed-raw-peer",
          source: "claude" as const,
          model: rawPeerUuid,
          title: "Remote peer thread",
          titleSource: "explicit" as const,
          linkedDirectories: [],
          federation: {
            ref: { target: { scope: "remote" as const, instanceId: rawPeerUuid }, backend: "claude" as const, threadId: "t-fed-raw-peer" },
            peerStatus: "disconnected" as const,
          },
          prs: [{
            provider: "github.com",
            org: "northwind-labs",
            repo: "Aster",
            number: 36,
            url: "https://github.com/northwind-labs/Aster/pull/36",
            state: "passing" as const,
            lifecycleState: "open" as const,
          }],
        } as unknown as NavigationThreadSummary],
      },
    );

    expect(states.get(35)?.threads[0]).toMatchObject({
      title: "Operator explicit rename",
      harnessLabel: "Codex · gpt-5.5-codex",
    });
    const fedSummary = states.get(36)?.threads[0];
    expect(fedSummary?.instanceId).toBe(rawPeerUuid);
    expect(fedSummary?.instanceLabel).toBeUndefined();
    expect(fedSummary?.harnessLabel).toBe("Claude");
  });
});
