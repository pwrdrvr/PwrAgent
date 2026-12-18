import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { collectFactoryProject, FactoryForgeCache } from "../factory/factory-evidence-collector";
import { TranscriptPrSubscriptions } from "../pr-status/transcript-pr-subscriptions";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_OID = "c".repeat(40);
const REPO_CREATED_AT = 100;
const PR_CREATED_AT = 1_000;
const SCOPE = { projectKey: "directory:/example/aster", repository: "Aster" };
const PR_KEY = buildPullRequestStatusKey({
  provider: "github.com",
  org: "example",
  repo: "Aster",
  number: 4480,
});

type CacheTiming = "none" | "older_same_head" | "newer_same_head" | "older_stale_head";
type InvMergeable = "absent" | "clean" | "conflicting" | "unknown";
type CacheMergeable = "mergeable" | "conflicting" | "unknown";

type Scenario = {
  invRollup: "SUCCESS" | "FAILURE" | "PENDING" | null;
  invMergeable: InvMergeable;
  isDraft: boolean;
  firstParty: boolean;
  commitCount: number;
  cacheTiming: CacheTiming;
  cacheCheck: NonNullable<PrSummary["checkState"]>;
  cacheMergeable: CacheMergeable;
  cacheChecksStillRunning: boolean;
  cacheInQueue: boolean;
  openDetail: boolean;
};

const scenario: fc.Arbitrary<Scenario> = fc.record({
  invRollup: fc.constantFrom<"SUCCESS" | "FAILURE" | "PENDING" | null>("SUCCESS", "FAILURE", "PENDING", null),
  invMergeable: fc.constantFrom<InvMergeable>("absent", "clean", "conflicting", "unknown"),
  isDraft: fc.boolean(),
  firstParty: fc.boolean(),
  commitCount: fc.integer({ min: 1, max: 25 }),
  cacheTiming: fc.constantFrom<CacheTiming>("none", "older_same_head", "newer_same_head", "older_stale_head"),
  cacheCheck: fc.constantFrom<NonNullable<PrSummary["checkState"]>>("passing", "failing", "pending", "unknown"),
  cacheMergeable: fc.constantFrom<CacheMergeable>("mergeable", "conflicting", "unknown"),
  cacheChecksStillRunning: fc.boolean(),
  cacheInQueue: fc.boolean(),
  openDetail: fc.boolean(),
});

function mergeableGraphqlFields(invMergeable: InvMergeable): Record<string, unknown> {
  switch (invMergeable) {
    case "clean": return { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" };
    case "conflicting": return { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" };
    case "unknown": return { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" };
    case "absent": return {};
  }
}

async function replayCollector(spec: Scenario) {
  let now = 50_000;
  const cachedEntry = spec.cacheTiming === "none" ? undefined : {
    fetchedAt: spec.cacheTiming === "newer_same_head" ? 60_000 : 10_000,
    pr: {
      provider: "github.com",
      org: "example",
      repo: "Aster",
      number: 4480,
      url: "https://github.com/example/Aster/pull/4480",
      title: "feat(desktop): retain operator alert history",
      state: spec.cacheCheck,
      checkState: spec.cacheCheck,
      lifecycleState: "open" as const,
      reviewState: spec.isDraft ? "draft" as const : "ready_for_review" as const,
      mergeState: spec.cacheMergeable,
      headSha: spec.cacheTiming === "older_stale_head" ? HEAD_B : HEAD_A,
      baseSha: BASE_OID,
      headRefName: "feat/operator-alert-history",
      baseRefName: "main",
      createdAt: PR_CREATED_AT,
      commitCount: spec.commitCount,
      ...(spec.cacheChecksStillRunning ? { checksStillRunning: true } : {}),
      ...(spec.cacheInQueue ? { mergeQueue: { kind: "merge_queue" as const, state: "queued" as const, position: 2, enqueuedAt: 9_000 } } : {}),
      labels: ["hands-off"],
    },
  };

  const github = vi.fn(async (_repo: unknown, request: { body?: unknown }) => {
    const body = request.body as { variables: { number?: number } };
    const node = {
      number: 4480,
      createdAt: new Date(PR_CREATED_AT).toISOString(),
      title: "feat(desktop): retain operator alert history",
      state: "OPEN",
      isDraft: spec.isDraft,
      headRefName: "feat/operator-alert-history",
      baseRefName: "main",
      headRepository: { id: spec.firstParty ? "R_aster" : "R_fork" },
      headRefOid: HEAD_A,
      baseRefOid: BASE_OID,
      baseRef: { target: { oid: BASE_OID } },
      ...mergeableGraphqlFields(spec.invMergeable),
      additions: 990,
      deletions: 40,
      changedFiles: 28,
      commits: {
        totalCount: spec.commitCount,
        nodes: [{
          commit: {
            oid: HEAD_A,
            statusCheckRollup: spec.invRollup === null ? null : {
              state: spec.invRollup,
              contexts: {
                pageInfo: { hasNextPage: false },
                nodes: spec.invRollup === "FAILURE"
                  ? [{ name: "Test", status: "COMPLETED", conclusion: "FAILURE" }]
                  : spec.invRollup === "PENDING"
                    ? [{ name: "Test", status: "IN_PROGRESS", conclusion: null }]
                    : [{ name: "Test", status: "COMPLETED", conclusion: "SUCCESS" }],
              },
            },
            checkSuites: { nodes: [], pageInfo: { hasNextPage: false } },
          },
        }],
      },
    };
    return {
      data: {
        repository: {
          id: "R_aster",
          nameWithOwner: "example/Aster",
          createdAt: new Date(REPO_CREATED_AT).toISOString(),
          pullRequests: {
            nodes: [node],
            pageInfo: { hasNextPage: false },
          },
          ...(body.variables.number ? {
            selected: {
              ...node,
              files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "src/a.ts", additions: 1, deletions: 0 }] },
              reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
            },
          } : {}),
        },
      },
    };
  });

  const ports = {
    forgeCache: new FactoryForgeCache(),
    resolveProject: async () => ({ path: "/example/aster", origin: { host: "github.com", owner: "example", repo: "Aster" } }),
    github,
    cachedStatuses: (keys: readonly string[]) => new Map(keys.includes(PR_KEY) ? [[PR_KEY, cachedEntry]] : []),
    readReview: () => undefined, prImportPolicy: () => "all" as const,
    now: () => now,
  };

  const list = await collectFactoryProject(SCOPE, ports);
  expect(github).toHaveBeenCalledTimes(1);
  const pr = list.pullRequests[0]!;

  // Canonical metadata from inventory is always preserved on the projected PR.
  expect(pr.headRefName).toBe("feat/operator-alert-history");
  expect(pr.baseRefName).toBe("main");
  expect(pr.createdAt).toBe(PR_CREATED_AT);
  expect(pr.commitCount).toBe(spec.commitCount);

  // Mergeability precedence oracle:
  // - Newer cache at same head overrides inventory.
  // - Older cache at same head fills ONLY absent / unknown inventory, never overrides clean/conflicting.
  // - Stale-head cache never leaks onto the current head.
  if (spec.cacheTiming === "newer_same_head") {
    expect(pr.localState?.mergeable).toBe(spec.cacheMergeable);
    if (spec.cacheMergeable === "conflicting" || spec.cacheMergeable === "mergeable") {
      expect(pr.activity?.mergeable).toBe(spec.cacheMergeable);
    }
  } else if (spec.cacheTiming === "older_same_head") {
    if (spec.invMergeable === "clean" || spec.invMergeable === "conflicting") {
      expect(pr.localState?.mergeable).toBeUndefined();
      expect(pr.activity?.mergeable).toBe(spec.invMergeable);
    } else {
      expect(pr.localState?.mergeable).toBe(spec.cacheMergeable);
    }
  } else {
    expect(pr.localState?.mergeable).toBeUndefined();
  }

  // Full mergeQueue & labels from same-head cache survive without extra GraphQL calls.
  if (spec.cacheTiming === "newer_same_head" || spec.cacheTiming === "older_same_head") {
    expect(pr.localState?.labels).toEqual(["hands-off"]);
    if (spec.cacheInQueue) {
      expect(pr.localState?.mergeQueue).toMatchObject({ kind: "merge_queue", state: "queued", position: 2 });
    }
  } else {
    expect(pr.localState?.labels).toBeUndefined();
    expect(pr.localState?.mergeQueue).toBeUndefined();
  }

  if (spec.openDetail) {
    now += 1_000;
    const detail = await collectFactoryProject(
      { ...SCOPE, selection: { repositoryId: "R_aster", number: 4480, requiredChecks: [] } },
      ports,
    );
    expect(github).toHaveBeenCalledTimes(2);
    expect(detail.selected?.kind).toBe("observed");
    if (detail.selected?.kind === "observed") {
      expect(detail.selected.evidence.pullRequest.headRefName).toBe("feat/operator-alert-history");
      expect(detail.selected.evidence.pullRequest.createdAt).toBe(PR_CREATED_AT);
      expect(detail.selected.evidence.pullRequest.commitCount).toBe(spec.commitCount);
    }
  }
}

describe("Factory PR status cache integration", () => {
  it("does not let an older cached conflict override a fresher clean inventory mergeability", () =>
    replayCollector({
      invRollup: "SUCCESS",
      invMergeable: "clean",
      isDraft: true,
      firstParty: true,
      commitCount: 5,
      cacheTiming: "older_same_head",
      cacheCheck: "passing",
      cacheMergeable: "conflicting",
      cacheChecksStillRunning: false,
      cacheInQueue: false,
      openDetail: true,
    }));

  it("lets a fresher cached status override an older inventory mergeability and preserves rich metadata", () =>
    replayCollector({
      invRollup: "SUCCESS",
      invMergeable: "clean",
      isDraft: true,
      firstParty: true,
      commitCount: 5,
      cacheTiming: "newer_same_head",
      cacheCheck: "passing",
      cacheMergeable: "conflicting",
      cacheChecksStillRunning: false,
      cacheInQueue: true,
      openDetail: true,
    }));

  it("preserves metadata and mergeability precedence across inventory, cache, and detail reads", async () => {
    await fc.assert(fc.asyncProperty(scenario, replayCollector), { numRuns: 20 });
  });

  it("exposes mention-cached PR statuses via TranscriptPrSubscriptions.getCachedStatus without extra polling", () => {
    const subs = new TranscriptPrSubscriptions();
    const pr: PrSummary = {
      provider: "github.com",
      org: "pwrdrvr",
      repo: "PwrAgent",
      number: 4480,
      url: "https://github.com/pwrdrvr/PwrAgent/pull/4480",
      title: "feat(desktop): retain operator alert history",
      state: "passing",
      checkState: "passing",
      lifecycleState: "open",
      reviewState: "draft",
      mergeState: "conflicting",
      headRefName: "feat/operator-alert-history",
      commitCount: 5,
      createdAt: 1_000,
    };
    const key = buildPullRequestStatusKey(pr);
    expect(subs.getCachedStatus(key)).toBeUndefined();
    subs.set(1, { updates: [{ url: pr.url, visible: true }], removedUrls: [] }, () => {});
    // Unfetched subscription is not returned as a cached observation.
    expect(subs.getCachedStatus(key)).toBeUndefined();
    subs.observe([pr], 50_000);
    expect(subs.getCachedStatus(key)).toEqual({ pr, fetchedAt: 50_000 });
    subs.clear();
  });
});
