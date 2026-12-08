import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  FEDERATION_BACKEND_CONTAINED_DECISIONS,
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
  FEDERATION_BACKEND_METHODS,
} from "@pwragent/federation/federation-backend-methods";
import { FEDERATION_CAPABILITIES } from "@pwragent/shared/contracts/federation";
import {
  mergeFactoryPullRequestStates,
} from "@pwragent/shared/factory-federation";
import type {
  FactoryLinkedThreadSummary,
  FactoryLocalPullRequestState,
} from "@pwragent/shared/factory-projection";
import type { FactoryReviewCoverageSummary } from "@pwragent/shared/factory-review-coverage";
import {
  FACTORY_FEDERATION_CAPABILITY,
  type FactoryLocalItem,
} from "@pwragent/shared/factory-workflow";
import {
  matchOwnerProjectsByRepositoryKeys,
  remapPeerLocalItemsForViewer,
  stampPeerPrStateForViewer,
  validateFactoryPeerLocalItemsRequest,
  validateFactoryPeerPrStatesRequest,
  validateFactoryRemoteAdvanceStepRequest,
  validateFactoryRemoteOpenPrRequest,
} from "../factory/factory-federation-peer";
import { openFactoryLocalPullRequest } from "../factory/factory-local-threads";

const HEAD_A = "a".repeat(40);

function makeLocalItem(overrides: Partial<FactoryLocalItem> = {}): FactoryLocalItem {
  return {
    key: "thread:codex:thr-1",
    projectKey: "directory:/Users/m2max/repos/PwrAgnt",
    projectLabel: "PwrAgnt",
    repositoryKey: "github.com/pwrdrvr/pwragent",
    ownerProjectKey: "directory:/Users/m2max/repos/PwrAgnt",
    backend: "codex",
    threadId: "thr-1",
    threadRef: "pwragent://thread/thr-1?backend=codex",
    title: "Eval: Differential parity",
    detached: false,
    branch: "feat/parity-audit",
    baseBranch: "main",
    headOid: HEAD_A,
    agentRunning: false,
    lastActivityAt: 1_790_000_000_000,
    git: {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 2,
      baseAheadCommitCount: 2,
    },
    review: { status: "clean", open: 0, rounds: 1, headOid: HEAD_A },
    workflowId: "pr-late",
    workflowName: "PR Late (Standard)",
    prMode: "late",
    plan: [],
    disposition: {
      lane: "needs_you",
      reasonRank: 2,
      pill: "Open PR",
      pillKind: "decision",
      reasonLine: "Open PR · Ready",
      auto: false,
    },
    badges: [],
    ...overrides,
  };
}

function makeCoverage(
  verdict: FactoryReviewCoverageSummary["verdict"],
  reasonCode: FactoryReviewCoverageSummary["reasonCode"] = verdict === "covered" ? "exact_head" : "strict_head_moved",
): FactoryReviewCoverageSummary {
  return {
    mode: "exact_head",
    verdict,
    reasonCode,
    reason: verdict === "covered" ? "Reviewed at exact head" : "Head moved since review",
    judgedBy: "deterministic",
    reviewedHead: HEAD_A,
    currentHead: HEAD_A,
  };
}

const threadArb: fc.Arbitrary<FactoryLinkedThreadSummary> = fc.record({
  threadRef: fc.constantFrom(
    "pwragent://thread/t1?backend=codex",
    "pwragent://thread/t2?backend=claude&instanceId=m2-max",
    "pwragent://thread/t3?backend=acp:antigravity&instanceId=m2-max",
    "pwragent://thread/t4?backend=codex&instanceId=outpost-1",
  ),
  running: fc.boolean(),
  snoozed: fc.boolean(),
  snoozedUntil: fc.option(fc.integer({ min: 1_000, max: 9_000_000 }), { nil: undefined }),
  settled: fc.boolean(),
  updatedAt: fc.option(fc.integer({ min: 1, max: 9_000_000 }), { nil: undefined }),
  instanceId: fc.option(fc.constantFrom("m2-max", "outpost-1"), { nil: undefined }),
  peerStatus: fc.option(fc.constantFrom("connected", "disconnected") as fc.Arbitrary<"connected" | "disconnected">, { nil: undefined }),
}).map((entry) => ({
  ...entry,
  // Enforce per-thread invariant: running/settled/snoozed don't simultaneously claim snoozed when settled.
  snoozed: !entry.settled && entry.snoozed,
  ...(entry.snoozed && !entry.settled && entry.snoozedUntil !== undefined ? { snoozedUntil: entry.snoozedUntil } : { snoozedUntil: undefined }),
}));

const prStateArb: fc.Arbitrary<FactoryLocalPullRequestState> = fc.record({
  threads: fc.array(threadArb, { maxLength: 4 }),
  managedReview: fc.option(
    fc.constantFrom("running", "settled", "open_findings") as fc.Arbitrary<"running" | "settled" | "open_findings">,
    { nil: undefined },
  ),
  openReviewFindings: fc.option(fc.integer({ min: 1, max: 10 }), { nil: undefined }),
  mergeable: fc.option(
    fc.constantFrom("mergeable", "conflicting", "unknown") as fc.Arbitrary<"mergeable" | "conflicting" | "unknown">,
    { nil: undefined },
  ),
  checksStillRunning: fc.option(fc.constant(true), { nil: undefined }),
}).map((raw) => {
  const managedReview = raw.managedReview;
  const openReviewFindings = managedReview === "open_findings" ? (raw.openReviewFindings ?? 1) : undefined;
  const reviewCoverage = managedReview === "settled"
    ? makeCoverage("covered")
    : managedReview === undefined
      ? makeCoverage("needs_review")
      : undefined;
  const agentRunning = raw.threads.some((t) => t.running) || managedReview === "running";
  const settled = raw.threads.length > 0 && !agentRunning && raw.threads.every((t) => t.settled);
  const snoozed = raw.threads.length > 0 && !agentRunning && !settled
    && raw.threads.some((t) => t.snoozed)
    && raw.threads.every((t) => t.snoozed || t.settled);
  return {
    threads: raw.threads,
    agentRunning,
    snoozed,
    settled,
    ...(managedReview ? { managedReview } : {}),
    ...(openReviewFindings !== undefined ? { openReviewFindings } : {}),
    ...(reviewCoverage ? { reviewCoverage } : {}),
    ...(raw.mergeable ? { mergeable: raw.mergeable } : {}),
    ...(raw.checksStillRunning ? { checksStillRunning: true } : {}),
  };
});

describe("factory-federation-peer", () => {
  describe("capability & containment contracts", () => {
    it("advertises factory_federation_v1 and enforces fail-closed capabilities & containment", () => {
      expect(FEDERATION_CAPABILITIES).toContain(FACTORY_FEDERATION_CAPABILITY);

      expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.readFactoryPeerLocalItems])
        .toBe("thread_navigation");
      expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.readFactoryPeerPrStates])
        .toBe("thread_navigation");
      expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.advanceFactoryLocalStep])
        .toBe("turn_control");
      expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.openFactoryLocalPullRequest])
        .toBe("turn_control");

      expect(FEDERATION_BACKEND_CONTAINED_DECISIONS[FEDERATION_BACKEND_METHODS.readFactoryPeerLocalItems]).toBe("deny");
      expect(FEDERATION_BACKEND_CONTAINED_DECISIONS[FEDERATION_BACKEND_METHODS.readFactoryPeerPrStates]).toBe("deny");
      expect(FEDERATION_BACKEND_CONTAINED_DECISIONS[FEDERATION_BACKEND_METHODS.advanceFactoryLocalStep]).toBe("deny");
      expect(FEDERATION_BACKEND_CONTAINED_DECISIONS[FEDERATION_BACKEND_METHODS.openFactoryLocalPullRequest]).toBe("deny");
    });
  });

  describe("mergeFactoryPullRequestStates (property & fail-closed oracle)", () => {
    it("satisfies fail-closed review precedence and mutual-exclusion invariants over arbitrary multi-host states", () => {
      fc.assert(
        fc.property(fc.array(prStateArb, { minLength: 1, maxLength: 5 }), (sources) => {
          const merged = mergeFactoryPullRequestStates(sources);
          if (!merged) return;

          // Mutual exclusion between agentRunning, snoozed, settled.
          expect(merged.agentRunning && merged.snoozed).toBe(false);
          expect(merged.agentRunning && merged.settled).toBe(false);
          expect(merged.snoozed && merged.settled).toBe(false);

          // Fail-closed review precedence: running > open_findings > settled.
          const anyRunning = sources.some((s) => s.managedReview === "running");
          const anyOpen = sources.some((s) => s.managedReview === "open_findings" || (s.openReviewFindings ?? 0) > 0);
          const anySettled = sources.some((s) => s.managedReview === "settled" || s.reviewCoverage?.verdict === "covered");

          if (anyRunning) {
            expect(merged.managedReview).toBe("running");
            expect(merged.agentRunning).toBe(true);
            expect(merged.reviewCoverage).toBeUndefined();
          } else if (anyOpen) {
            expect(merged.managedReview).toBe("open_findings");
            expect((merged.openReviewFindings ?? 0)).toBeGreaterThanOrEqual(1);
          } else if (anySettled) {
            expect(merged.managedReview).toBe("settled");
          }

          // Fail-closed mergeable: conflicting beats everything.
          if (sources.some((s) => s.mergeable === "conflicting")) {
            expect(merged.mergeable).toBe("conflicting");
          }

          // Deduplicated thread refs and bounded count.
          const refs = merged.threads.map((t) => t.threadRef);
          expect(new Set(refs).size).toBe(refs.length);
          expect(merged.threads.length).toBeLessThanOrEqual(8);
        }),
        { numRuns: 100 },
      );
    });

    it("unlocks Ready to land when M2 Max has a settled exact-head review and local host has none", () => {
      const localState: FactoryLocalPullRequestState = {
        threads: [],
        agentRunning: false,
        snoozed: false,
        settled: false,
        mergeable: "mergeable",
      };
      const m2MaxState = stampPeerPrStateForViewer(
        {
          threads: [
            {
              threadRef: "pwragent://thread/eval-geo?backend=acp:antigravity",
              running: false,
              snoozed: false,
              settled: false,
              title: "Eval: Geometric & int...",
            },
          ],
          agentRunning: false,
          snoozed: false,
          settled: false,
          managedReview: "settled",
          reviewCoverage: makeCoverage("covered", "exact_head"),
        },
        { instanceId: "m2-max", instanceLabel: "M2 Max", peerStatus: "connected" },
      );

      const merged = mergeFactoryPullRequestStates([localState, m2MaxState]);
      expect(merged?.managedReview).toBe("settled");
      expect(merged?.reviewCoverage?.verdict).toBe("covered");
      expect(merged?.mergeable).toBe("mergeable");
      expect(merged?.threads).toHaveLength(1);
      expect(merged?.threads[0]?.instanceId).toBe("m2-max");
      expect(merged?.threads[0]?.instanceLabel).toBe("M2 Max");
      expect(merged?.threads[0]?.threadRef).toContain("instanceId=m2-max");
    });

    it("never masks open findings on one peer with a settled review on another host", () => {
      const localClean: FactoryLocalPullRequestState = {
        threads: [],
        agentRunning: false,
        snoozed: false,
        settled: false,
        managedReview: "settled",
        reviewCoverage: makeCoverage("covered"),
      };
      const peerBlocked: FactoryLocalPullRequestState = {
        threads: [],
        agentRunning: false,
        snoozed: false,
        settled: false,
        managedReview: "open_findings",
        openReviewFindings: 3,
      };
      const merged = mergeFactoryPullRequestStates([localClean, peerBlocked]);
      expect(merged?.managedReview).toBe("open_findings");
      expect(merged?.openReviewFindings).toBe(3);
    });
  });

  describe("canonical repository matching & viewer remapping", () => {
    it("matches peers across different local paths via canonical repositoryKey and drops unmatched repos", () => {
      const matched = matchOwnerProjectsByRepositoryKeys(
        [
          {
            key: "directory:/Users/m2max/work/PwrAgnt",
            origin: { host: "github.com", owner: "PwrDrvr", repository: "PwrAgent" },
          },
          {
            key: "directory:/Users/m2max/work/OtherRepo",
            repositoryKey: "git@github.com:pwrdrvr/other.git",
          },
        ],
        ["https://github.com/pwrdrvr/pwragent.git"],
      );
      expect([...matched.entries()]).toEqual([
        ["directory:/Users/m2max/work/PwrAgnt", "github.com/pwrdrvr/pwragent"],
      ]);

      const remapped = remapPeerLocalItemsForViewer({
        items: [
          makeLocalItem({ repositoryKey: "github.com/pwrdrvr/pwragent" }),
          makeLocalItem({
            key: "thread:codex:thr-other",
            threadId: "thr-other",
            repositoryKey: "github.com/pwrdrvr/untracked",
          }),
        ],
        instanceId: "m2-max",
        instanceLabel: "M2 Max",
        viewerProjectsByRepoKey: new Map([
          ["github.com/pwrdrvr/pwragent", { projectKey: "directory:/Users/laptop/pwrdrvr/PwrAgnt", projectLabel: "PwrAgnt" }],
        ]),
      });

      expect(remapped).toHaveLength(1);
      expect(remapped[0]).toMatchObject({
        key: "thread:m2-max:codex:thr-1",
        projectKey: "directory:/Users/laptop/pwrdrvr/PwrAgnt",
        projectLabel: "PwrAgnt",
        ownerProjectKey: "directory:/Users/m2max/repos/PwrAgnt",
        repositoryKey: "github.com/pwrdrvr/pwragent",
        peer: { instanceId: "m2-max", instanceLabel: "M2 Max", status: "connected" },
      });
      expect(remapped[0]?.threadRef).toContain("instanceId=m2-max");
    });

    it("clears live running indicators when stamping an offline peer PR state", () => {
      const stamped = stampPeerPrStateForViewer(
        {
          threads: [
            {
              threadRef: "pwragent://thread/t1?backend=codex",
              running: true,
              snoozed: false,
              settled: false,
            },
          ],
          agentRunning: true,
          snoozed: false,
          settled: false,
          managedReview: "running",
        },
        { instanceId: "m2-max", instanceLabel: "M2 Max", peerStatus: "disconnected" },
      );
      expect(stamped.agentRunning).toBe(false);
      expect(stamped.managedReview).toBeUndefined();
      expect(stamped.threads[0]?.running).toBe(false);
    });
  });

  describe("wire payload validation & anti-recursion guards", () => {
    it("rejects recursive federationTarget and instanceId on every peer RPC", () => {
      expect(() =>
        validateFactoryPeerLocalItemsRequest({
          repositoryKeys: ["github.com/pwrdrvr/pwragent"],
          federationTarget: { scope: "remote", instanceId: "other" },
        }),
      ).toThrow(/recursive/i);

      expect(() =>
        validateFactoryPeerPrStatesRequest({
          repository: { host: "github.com", owner: "pwrdrvr", name: "pwragent" },
          pullRequests: [{ number: 5212 }],
          instanceId: "other",
        }),
      ).toThrow(/recursive/i);

      expect(() =>
        validateFactoryRemoteAdvanceStepRequest({
          projectKey: "directory:/repo",
          backend: "codex",
          threadId: "t-1",
          stepId: "review",
          instanceId: "m2-max",
        }),
      ).toThrow(/recursive/i);

      expect(() =>
        validateFactoryRemoteOpenPrRequest({
          projectKey: "directory:/repo",
          backend: "codex",
          threadId: "t-1",
          federationTarget: { scope: "remote", instanceId: "m2-max" },
        }),
      ).toThrow(/recursive/i);
    });

    it("rejects oversized PR pages, invalid hosts, and unknown overrides", () => {
      expect(() =>
        validateFactoryPeerPrStatesRequest({
          repository: { host: "gitlab.com", owner: "pwrdrvr", name: "pwragent" },
          pullRequests: [],
        }),
      ).toThrow(/github\.com/i);

      expect(() =>
        validateFactoryPeerPrStatesRequest({
          repository: { host: "github.com", owner: "pwrdrvr", name: "pwragent" },
          pullRequests: Array.from({ length: 26 }, (_, i) => ({ number: i + 1 })),
        }),
      ).toThrow(/page size/i);

      expect(() =>
        validateFactoryRemoteAdvanceStepRequest({
          projectKey: "directory:/repo",
          backend: "codex",
          threadId: "t-1",
          stepId: "commit",
          override: "rm_rf_everything",
        }),
      ).toThrow(/override/i);
    });
  });

  describe("multi-PR wave seam: clearWorkflowRun on PR open", () => {
    it("clears the completed pre-PR workflow run after attaching the newly opened PR", async () => {
      const clearWorkflowRun = vi.fn();
      const attachPullRequest = vi.fn(async () => undefined);
      const git = vi.fn(async (_cwd: string, args: string[]) => {
        if (args[0] === "status") return "";
        if (args[0] === "symbolic-ref") return "feat/wave-1\n";
        if (args[0] === "fetch") return "";
        if (args[0] === "rev-list") return "0\n";
        if (args[0] === "rev-parse") return `${HEAD_A}\n`;
        if (args[0] === "push") return "";
        return "";
      });

      const result = await openFactoryLocalPullRequest(
        {
          git,
          resolveWorktree: async () => ({
            cwd: "/Users/m2max/work/wt1",
            origin: { host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" },
            title: "Wave 1 audit PR",
            baseBranch: "main",
            badges: [],
            rebaseRequired: false,
          }),
          requestGithub: vi.fn(async () => ({
            number: 5220,
            html_url: "https://github.com/pwrdrvr/PwrAgent/pull/5220",
          })),
          attachPullRequest,
          clearWorkflowRun,
        },
        {
          projectKey: "directory:/Users/m2max/work/PwrAgnt",
          backend: "codex",
          threadId: "thr-wave",
        },
      );

      expect(result.prNumber).toBe(5220);
      expect(attachPullRequest).toHaveBeenCalledTimes(1);
      expect(clearWorkflowRun).toHaveBeenCalledWith("codex", "thr-wave");
    });
  });
});
