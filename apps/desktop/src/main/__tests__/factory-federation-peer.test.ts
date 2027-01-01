import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FEDERATION_BACKEND_CONTAINED_DECISIONS,
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
  FEDERATION_BACKEND_METHODS,
} from "@pwragent/federation/federation-backend-methods";
import type { BackendSummary, ListBackendsRequest } from "@pwragent/shared/contracts/backend";
import { FEDERATION_CAPABILITIES } from "@pwragent/shared/contracts/federation";
import { OPENAI_DECISIONS_MODEL } from "@pwragent/shared/openai-decisions";
import * as factoryBranchEvidence from "../factory/factory-branch-evidence";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import {
  buildRemoteFactoryProjectKey,
  isFactoryProjectKey,
  isRemoteFactoryProjectKey,
  mergeFactoryPullRequestStates,
  mergeViewerAndPeerPrStates,
  parseRemoteFactoryProjectKey,
  stripAuthoritativePeerThreadsFromPrState,
} from "@pwragent/shared/factory-federation";
import type {
  FactoryLinkedThreadSummary,
  FactoryLocalPullRequestState,
  FactoryPeerProjectsResponse,
  FactoryProjectOption,
} from "@pwragent/shared/factory-projection";
import {
  FACTORY_FEDERATION_V2_CAPABILITY,
  type FactoryPeerPoliciesResponse,
  type FactoryRefineryAssignment,
  type FactorySetPeerAutopilotModeResponse,
  type FactorySyncRefineryAssignmentResponse,
} from "@pwragent/shared/factory-refinery";
import type { FactoryReviewCoverageSummary } from "@pwragent/shared/factory-review-coverage";
import {
  FACTORY_FEDERATION_CAPABILITY,
  type FactoryLocalItem,
  type FactoryPeerLocalItemsResponse,
  type FactoryProjectAutomation,
  type FactoryProjectSetupSnapshot,
} from "@pwragent/shared/factory-workflow";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { appServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import * as threadGitActions from "../app-server/thread-git-actions";
import { selectFactoryCoding } from "../factory-selection";
import * as leaseModule from "../runtime-lease-manager";
import { indexFactoryOwnershipThreads } from "../factory/factory-local-threads";
import * as registryModule from "../app-server/backend-registry";
import * as federationRuntimeModule from "../federation/federation-runtime";
import * as desktopSettingsModule from "../settings/desktop-settings-singleton";
import {
  matchOwnerProjectsByRepositoryKeys,
  mergeLocalAndPeerFactoryProjects,
  remapPeerLocalItemsForViewer,
  stampPeerPrStateForViewer,
  validateFactoryPeerLocalItemsRequest,
  validateFactoryPeerPoliciesRequest,
  validateFactoryPeerProjectsRequest,
  validateFactoryPeerPrStatesRequest,
  validateFactoryRemoteAdvanceStepRequest,
  verifyRetryUnavailable,
  validateFactoryRemoteOpenPrRequest,
  validateFactorySetPeerAutopilotModeRequest,
  validateFactorySyncRefineryAssignmentRequest,
} from "../factory/factory-federation-peer";
import {
  factoryProjectSettingsEdit,
  factoryRefineryAssignmentEdit,
  readFactoryProjectSettings,
  readFactoryRefineryAssignments,
} from "../settings/factory-project-policy";
import {
  normalizeFactoryLocalProjectKey,
  openFactoryLocalPullRequest,
} from "../factory/factory-local-threads";
import {
  FederationRemoteBackendClient,
  registerFederationBackendHandlers,
  type FederationBackendOperations,
} from "../federation/federation-backend-bridge";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";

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
    it("advertises factory_federation_v1 and factory_federation_v2 and enforces fail-closed capabilities & containment", () => {
      expect(FEDERATION_CAPABILITIES).toContain(FACTORY_FEDERATION_CAPABILITY);
      expect(FEDERATION_CAPABILITIES).toContain(FACTORY_FEDERATION_V2_CAPABILITY);

      expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.readFactoryPeerLocalItems])
        .toBe("thread_navigation");
      expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.readFactoryPeerPrStates])
        .toBe("thread_navigation");
      expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.advanceFactoryLocalStep])
        .toBe("turn_control");
      expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.openFactoryLocalPullRequest])
        .toBe("turn_control");
      expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.listFactoryPeerProjects])
        .toBe("thread_navigation");
      expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.readFactoryPeerPolicies])
        .toBe("thread_navigation");
      expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.setFactoryPeerAutopilotMode])
        .toBe("turn_control");
      expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.syncFactoryRefineryAssignment])
        .toBe("turn_control");

      expect(FEDERATION_BACKEND_CONTAINED_DECISIONS[FEDERATION_BACKEND_METHODS.readFactoryPeerLocalItems]).toBe("deny");
      expect(FEDERATION_BACKEND_CONTAINED_DECISIONS[FEDERATION_BACKEND_METHODS.readFactoryPeerPrStates]).toBe("deny");
      expect(FEDERATION_BACKEND_CONTAINED_DECISIONS[FEDERATION_BACKEND_METHODS.advanceFactoryLocalStep]).toBe("deny");
      expect(FEDERATION_BACKEND_CONTAINED_DECISIONS[FEDERATION_BACKEND_METHODS.openFactoryLocalPullRequest]).toBe("deny");
      expect(FEDERATION_BACKEND_CONTAINED_DECISIONS[FEDERATION_BACKEND_METHODS.listFactoryPeerProjects]).toBe("deny");
      expect(FEDERATION_BACKEND_CONTAINED_DECISIONS[FEDERATION_BACKEND_METHODS.readFactoryPeerPolicies]).toBe("deny");
      expect(FEDERATION_BACKEND_CONTAINED_DECISIONS[FEDERATION_BACKEND_METHODS.setFactoryPeerAutopilotMode]).toBe("deny");
      expect(FEDERATION_BACKEND_CONTAINED_DECISIONS[FEDERATION_BACKEND_METHODS.syncFactoryRefineryAssignment]).toBe("deny");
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

    it("authoritatively overrides peer-supplied identity/status and drops malformed threadRefs", () => {
      const stamped = stampPeerPrStateForViewer(
        {
          threads: [
            {
              threadRef: "pwragent://thread/t1?backend=codex&instanceId=spoofed-peer",
              running: true,
              snoozed: false,
              snoozedUntil: 9_999_999,
              settled: false,
              instanceId: "spoofed-peer",
              instanceLabel: "Spoofed Host",
              peerStatus: "connected",
            },
            {
              threadRef: "https://evil.example/not-a-thread",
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

      expect(stamped.threads).toHaveLength(1);
      expect(stamped.threads[0]).toMatchObject({
        threadRef: "pwragent://thread/t1?backend=codex&instanceId=m2-max",
        instanceId: "m2-max",
        instanceLabel: "M2 Max",
        peerStatus: "disconnected",
        running: false,
        snoozed: false,
      });
      expect(stamped.threads[0]?.snoozedUntil).toBeUndefined();
      expect(stamped.agentRunning).toBe(false);
      expect(stamped.managedReview).toBeUndefined();
    });

    it("strips stale cached threads for peers that answered readFactoryPeerPrStates while keeping offline/legacy peers", () => {
      const localMap = new Map<number, FactoryLocalPullRequestState>([
        [
          5212,
          {
            threads: [
              {
                threadRef: "pwragent://thread/eval-1?backend=codex&instanceId=m2-max",
                running: true,
                snoozed: true,
                snoozedUntil: 9_999_999,
                settled: false,
                instanceId: "m2-max",
                instanceLabel: "M2 Max",
                peerStatus: "connected",
              },
              {
                threadRef: "pwragent://thread/legacy-1?backend=codex&instanceId=legacy-peer",
                running: false,
                snoozed: false,
                settled: false,
                instanceId: "legacy-peer",
                instanceLabel: "Legacy Host",
                peerStatus: "connected",
              },
            ],
            agentRunning: true,
            snoozed: false,
            settled: false,
            mergeable: "mergeable",
          },
        ],
        [
          5213,
          {
            threads: [
              {
                threadRef: "pwragent://thread/archived-on-peer?backend=codex&instanceId=m2-max",
                running: false,
                snoozed: false,
                settled: false,
                instanceId: "m2-max",
                instanceLabel: "M2 Max",
                peerStatus: "connected",
              },
            ],
            agentRunning: false,
            snoozed: false,
            settled: false,
          },
        ],
      ]);

      // m2-max answered authoritatively: PR #5212 is now idle & unsnoozed with settled review;
      // PR #5213 has no active linked thread (it was archived/detached on m2-max).
      const m2MaxStates = new Map<number, FactoryLocalPullRequestState>([
        [
          5212,
          stampPeerPrStateForViewer(
            {
              threads: [
                {
                  threadRef: "pwragent://thread/eval-1?backend=codex",
                  running: false,
                  snoozed: false,
                  settled: false,
                },
              ],
              agentRunning: false,
              snoozed: false,
              settled: false,
              managedReview: "settled",
              reviewCoverage: makeCoverage("covered", "exact_head"),
            },
            { instanceId: "m2-max", instanceLabel: "M2 Max", peerStatus: "connected" },
          ),
        ],
      ]);

      const merged = mergeViewerAndPeerPrStates(localMap, [
        { instanceId: "m2-max", states: m2MaxStates },
      ]);

      const pr5212 = merged.get(5212);
      expect(pr5212?.agentRunning).toBe(false);
      expect(pr5212?.managedReview).toBe("settled");
      expect(pr5212?.mergeable).toBe("mergeable");
      const m2Thread = pr5212?.threads.find((t) => t.instanceId === "m2-max");
      expect(m2Thread?.running).toBe(false);
      expect(m2Thread?.snoozed).toBe(false);
      expect(m2Thread?.snoozedUntil).toBeUndefined();
      // Legacy peer (not in authoritative responses) retains its cached thread.
      expect(pr5212?.threads.some((t) => t.instanceId === "legacy-peer")).toBe(true);

      // PR #5213 had only a stale cached thread for m2-max, which m2-max omitted -> stripped completely.
      expect(merged.get(5213)).toBeUndefined();

      // Direct unit check on stripAuthoritativePeerThreadsFromPrState.
      expect(
        stripAuthoritativePeerThreadsFromPrState(localMap.get(5213), new Set(["m2-max"])),
      ).toBeUndefined();
    });

    it("normalizes worktree threads via checkoutProject.key when thread.projectKey is unset", () => {
      const worktreeThread = {
        id: "wt-thr-1",
        source: "codex",
        title: "Worktree task",
        updatedAt: 1_790_000_000_000,
        checkoutProject: { key: "directory:/Users/m2max/repos/PwrAgnt", label: "PwrAgnt" },
        linkedDirectories: [
          {
            path: "/Users/m2max/.pwragent/worktrees/wt1/PwrAgnt",
            worktreePath: "/Users/m2max/.pwragent/worktrees/wt1/PwrAgnt",
            label: "PwrAgnt",
            gitBranch: "feat/wt-task",
          },
        ],
      } as unknown as NavigationThreadSummary;

      expect(normalizeFactoryLocalProjectKey(worktreeThread)).toBe("directory:/Users/m2max/repos/PwrAgnt");
    });
  });

  describe("Federation backend bridge round-trip & capability enforcement", () => {
    it("routes all four Federated Factory RPCs through FederationRouter and enforces capabilities + anti-recursion", async () => {
      const router = new FederationRouter({
        localInstanceId: "m2-max",
        methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      });
      const rpc = new FederationRpcEndpoint({
        localInstanceId: "viewer-mac",
        remoteInstanceId: "m2-max",
        sendEnvelope: (envelope) => {
          void router.routeEnvelope({ envelope, sourcePeerId: "viewer-mac" });
        },
      });
      router.registerConnection({
        peerId: "viewer-mac",
        capabilities: ["thread_navigation", "turn_control", FACTORY_FEDERATION_CAPABILITY],
        sendEnvelope: (envelope) => {
          rpc.receiveEnvelope(envelope);
        },
      });

      const readFactoryPeerLocalItems = vi.fn(async () => ({ items: [makeLocalItem()] }));
      const readFactoryPeerPrStates = vi.fn(async () => ({
        states: {
          "5212": {
            threads: [],
            agentRunning: false,
            snoozed: false,
            settled: false,
            managedReview: "settled" as const,
            reviewCoverage: makeCoverage("covered", "exact_head"),
          },
        },
      }));
      const advanceFactoryLocalStep = vi.fn(async () => ({ ok: true as const, action: "started_review" }));
      const openFactoryLocalPullRequest = vi.fn(async () => ({
        ok: true as const,
        prNumber: 5221,
        prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5221",
        branch: "feat/parity-audit",
        headOid: HEAD_A,
      }));

      registerFederationBackendHandlers({
        router,
        backend: {
          readFactoryPeerLocalItems,
          readFactoryPeerPrStates,
          advanceFactoryLocalStep,
          openFactoryLocalPullRequest,
        } as unknown as FederationBackendOperations,
      });

      const client = new FederationRemoteBackendClient(rpc);
      const localItemsRes = await client.readFactoryPeerLocalItems({
        repositoryKeys: ["https://github.com/PwrDrvr/PwrAgent.git"],
      });
      expect(localItemsRes.items).toHaveLength(1);
      expect(readFactoryPeerLocalItems).toHaveBeenCalledWith({
        repositoryKeys: ["github.com/pwrdrvr/pwragent"],
      });

      const prStatesRes = await client.readFactoryPeerPrStates({
        repository: { host: "github.com", owner: "pwrdrvr", name: "PwrAgent" },
        pullRequests: [{ number: 5212, headOid: HEAD_A }],
      });
      expect(prStatesRes.states["5212"]?.managedReview).toBe("settled");

      const advanceRes = await client.advanceFactoryLocalStep({
        projectKey: "directory:/Users/m2max/repos/PwrAgnt",
        backend: "codex",
        threadId: "thr-1",
        stepId: "review",
      });
      expect(advanceRes).toEqual({ ok: true, action: "started_review" });

      const openPrRes = await client.openFactoryLocalPullRequest({
        projectKey: "directory:/Users/m2max/repos/PwrAgnt",
        backend: "codex",
        threadId: "thr-1",
      });
      expect(openPrRes.prNumber).toBe(5221);

      // Recursive instanceId sent over raw RPC is rejected by the bridge validator.
      await expect(
        rpc.request({
          method: FEDERATION_BACKEND_METHODS.advanceFactoryLocalStep,
          params: {
            projectKey: "directory:/Users/m2max/repos/PwrAgnt",
            backend: "codex",
            threadId: "thr-1",
            stepId: "review",
            instanceId: "another-peer",
          },
        }),
      ).rejects.toThrow(/recursive/i);

      // Read-only peer (no turn_control) is denied advanceFactoryLocalStep at the router layer.
      const readOnlyRpc = new FederationRpcEndpoint({
        localInstanceId: "readonly-viewer",
        remoteInstanceId: "m2-max",
        sendEnvelope: (envelope) => {
          void router.routeEnvelope({ envelope, sourcePeerId: "readonly-viewer" });
        },
      });
      router.registerConnection({
        peerId: "readonly-viewer",
        capabilities: ["thread_navigation", FACTORY_FEDERATION_CAPABILITY],
        sendEnvelope: (envelope) => {
          readOnlyRpc.receiveEnvelope(envelope);
        },
      });
      const readOnlyClient = new FederationRemoteBackendClient(readOnlyRpc);
      await expect(
        readOnlyClient.advanceFactoryLocalStep({
          projectKey: "directory:/Users/m2max/repos/PwrAgnt",
          backend: "codex",
          threadId: "thr-1",
          stepId: "review",
        }),
      ).rejects.toThrow(/capability|turn_control|denied|permission/i);
    });
  });

  describe("DesktopAppServerService owner untracked peer repo integration", () => {
    afterEach(() => {
      vi.restoreAllMocks();
      resetAppServerServiceForTests();
    });

    it.each(["named", "legacy"] as const)("binds decision plans only to a verified named account (%s)", async (source) => {
      resetAppServerServiceForTests();
      const key = "directory:/fixture";
      const local = appServerService as unknown as { factoryOwnershipInventory(): Promise<never[]> };
      vi.spyOn(local, "factoryOwnershipInventory").mockResolvedValue([]);
      vi.spyOn(registryModule, "getDesktopBackendRegistry").mockReturnValue({
        listBackends: async () => ({ backends: [] }),
      } as unknown as ReturnType<typeof registryModule.getDesktopBackendRegistry>);
      const named = source === "named";
      const decision = named ? OPENAI_DECISIONS_MODEL : "jev-1.14";
      vi.spyOn(desktopSettingsModule, "getDesktopConfigStore").mockReturnValue({
        read: (domain: string) => domain === "models"
          ? { openaiDecisions: { apiKeyId: "key" }, decisionModels: { jev: { apiKeyId: "key", model: decision } } }
          : domain === "apiKeys"
            ? { keys: [{ id: "key", provider: named ? "openai" : "typesafe", allowedFeatures: ["openai_decisions", "decision_jev"] }] }
            : { instanceLabel: "local" },
      } as unknown as ReturnType<typeof desktopSettingsModule.getDesktopConfigStore>);
      vi.spyOn(desktopSettingsModule, "getDesktopSettingsService").mockReturnValue({
        readFactoryDecisionBindings: async () => named ? { openai: { model: decision, accountRevision: "rev" } } : {},
      } as unknown as ReturnType<typeof desktopSettingsModule.getDesktopSettingsService>);
      const env = await appServerService.readFactorySetupEnvironment(key);
      expect(env.modelPlan({ decision }).holds.some((message) => message.includes("decision model"))).toBe(!named);
    });

    // Setup once read only available providers, so it named the wrong cause and called a refused model ready.
    it.each([
      { opus: "unavailable", shared: "unavailable" }, { opus: "unavailable", shared: "absent" },
      { opus: "available", shared: "unavailable" }, { opus: "available", shared: "available" }, { opus: "available", shared: "absent" },
    ] as const)("explains the same catalog dispatch reads when Claude is $opus and a second provider of the model is $shared", async (state) => {
      resetAppServerServiceForTests();
      const local = appServerService as unknown as { factoryOwnershipInventory(): Promise<never[]> };
      vi.spyOn(local, "factoryOwnershipInventory").mockResolvedValue([]);
      const provider = (kind: string, available: boolean, model: string) => ({
        kind, available, account: { accountId: "a".repeat(64), planType: "pro" }, capabilities: { startTurn: true, reviewRunner: true },
        launchpadOptions: { models: [{ id: model }] },
      }) as unknown as BackendSummary;
      const backends = [
        provider("codex", true, "gpt-main"), provider("claude", state.opus === "available", "opus"),
        ...state.shared === "absent" ? [] : [provider("acp:gemini", state.shared === "available", "gpt-main")],
      ];
      const registry = {
        listBackends: async (request?: ListBackendsRequest) => ({
          fetchedAt: 0, backends: request?.includeUnavailable ? backends : backends.filter((entry) => entry.available),
        }),
        stackThreadActive: () => false, stackThreadActivity: () => () => false, factoryUsageWindows: () => [],
        factoryClaudeAccount: () => "a".repeat(64), factoryReviewerSupported: () => true, codexThreadProvider: () => undefined,
      } as unknown as ReturnType<typeof registryModule.getDesktopBackendRegistry>;
      vi.spyOn(registryModule, "getDesktopBackendRegistry").mockReturnValue(registry);
      vi.spyOn(desktopSettingsModule, "getDesktopConfigStore").mockReturnValue({
        read: () => ({ instanceLabel: "local" }),
      } as unknown as ReturnType<typeof desktopSettingsModule.getDesktopConfigStore>);
      vi.spyOn(desktopSettingsModule, "getDesktopSettingsService").mockReturnValue({
        readFactoryDecisionBindings: async () => ({}),
      } as unknown as ReturnType<typeof desktopSettingsModule.getDesktopSettingsService>);
      const env = await appServerService.readFactorySetupEnvironment("directory:/fixture");
      // The approval catalog still lists available providers only.
      expect(env.modelChoices?.().coding.map((choice) => choice.backend)).not.toContain(state.opus === "unavailable" ? "claude" : "none");
      for (const [backend, model] of [["claude", "opus"], ["codex", "gpt-main"]] as const) {
        const automation = {
          models: { investigation: model }, modelOptions: {}, mode: "live", paused: false, excludedThreadRefs: [], spendUsd: 4, turnMaxUsd: 2,
        } as unknown as FactoryProjectAutomation;
        const dispatched = await selectFactoryCoding({
          projectKey: "directory:/fixture", role: "investigation", stepKind: "prompt", backend, threadId: "t", threadRef: "t",
          automation, planDigest: "plan",
        }, registry, () => []);
        const holds = env.dispatchHolds!({
          automation, plan: { digest: "plan", summaries: [], holds: [] }, assignment: { workflowId: "pr-late", attestedPlanDigest: "plan" },
          eligibleThreadRefs: [`pwragent://thread/t?backend=${backend}`],
        } as unknown as FactoryProjectSetupSnapshot);
        expect(holds.map((hold) => hold.reason)).toEqual(dispatched.effective ? [] : [dispatched.diagnostics.at(-1)]);
      }
    });

    function ownershipPeer(repositoryKey: string) {
      resetAppServerServiceForTests();
      const local = appServerService as unknown as {
        resolveCanonicalRepositoryKeyForProject(key: string): Promise<string>;
        readFactoryOwnershipObservation(): Promise<() => never[]>;
        readFactoryCachedPeerOwnershipObservation(): Promise<() => never[]>;
      };
      const inventory = vi.fn<() => Promise<FactoryPeerLocalItemsResponse>>();
      vi.spyOn(local, "resolveCanonicalRepositoryKeyForProject").mockResolvedValue(repositoryKey);
      vi.spyOn(local, "readFactoryOwnershipObservation").mockResolvedValue(() => []);
      vi.spyOn(local, "readFactoryCachedPeerOwnershipObservation").mockResolvedValue(() => []);
      vi.spyOn(registryModule, "getDesktopBackendRegistry").mockReturnValue({
        listBackends: async () => ({ backends: [] }),
      } as unknown as ReturnType<typeof registryModule.getDesktopBackendRegistry>);
      vi.spyOn(federationRuntimeModule, "getExistingDesktopFederationRuntime").mockReturnValue({
        factoryLocalIdentity: () => ({ instanceId: "local" }),
        connectedPeerTargets: () => [{
          capabilities: [FACTORY_FEDERATION_CAPABILITY, "thread_navigation"], target: { instanceId: "remote" }, label: "Harold-MBP-M5-Max / dev",
        }],
        remoteBackend: () => ({ readFactoryPeerLocalItems: inventory }),
      } as unknown as ReturnType<typeof federationRuntimeModule.getExistingDesktopFederationRuntime>);
      vi.spyOn(desktopSettingsModule, "getDesktopConfigStore").mockReturnValue({
        read: () => ({ instanceLabel: "local" }),
      } as unknown as ReturnType<typeof desktopSettingsModule.getDesktopConfigStore>);
      vi.spyOn(desktopSettingsModule, "getDesktopSettingsService").mockReturnValue({
        readFactoryDecisionBindings: async () => ({}),
      } as unknown as ReturnType<typeof desktopSettingsModule.getDesktopSettingsService>);
      vi.spyOn(leaseModule, "getExistingRuntimeLeaseManager").mockReturnValue({
        snapshot: () => ({ leaseHeld: true }),
      } as unknown as ReturnType<typeof leaseModule.getExistingRuntimeLeaseManager>);
      return inventory;
    }

    it("checks the current delivery remote even with an obsolete cached repository identity", async () => {
      const key = "directory:/fixture";
      const inventory = ownershipPeer("github.com/fixture/old");
      inventory.mockResolvedValue({ items: [], deliveryOwnership: { "github.com/fixture/current": [] } });
      const remote = { host: "github.com", owner: "fixture", repo: "current" };
      await appServerService.readFactorySetupEnvironment(key, remote);
      expect(inventory).toHaveBeenCalledWith({
        repositoryKeys: ["github.com/fixture/current"], deliveryOwnership: true,
      }, expect.anything());
      const invalid = await appServerService.readFactorySetupEnvironment(key, { ...remote, owner: "" });
      expect(invalid.ownership.complete).toBe(false);
      expect(invalid.ownership.warnings.join(" ")).toMatch(/repository/i);
      expect(inventory).toHaveBeenCalledTimes(1);
    });

    it("distinguishes missing keys and the peer bound from verified absence, then recovers", async () => {
      const key = "directory:/Users/huntharo/github/PwrAgnt";
      const origin = { host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" };
      const repo = "github.com/pwrdrvr/pwragent";
      const inventory = ownershipPeer(repo);
      const rows = Array.from({ length: 101 }, (_, id) => ({
        threadRef: `pwragent://thread/t-${id}?backend=codex`, title: "Fixture", hostLabel: "dev",
        status: "idle" as const, branches: [], issueReferences: [], pullRequests: [],
      }));
      const strict = () => appServerService.readFactoryDeliveryRepoThreads(key, "local");
      const inspect = () => appServerService.readFactorySetupEnvironment(key, origin);
      for (const [reply, reason] of [
        [{ items: [], deliveryOwnership: { other: [] } }, /missing.*github.com\/pwrdrvr\/pwragent/i],
        [{ items: [], deliveryOwnership: { [repo]: [] }, truncated: true }, /truncated.*100/i],
        [{ items: [], deliveryOwnership: { [repo]: rows } }, /101.*100/],
      ] satisfies [FactoryPeerLocalItemsResponse, RegExp][]) {
        inventory.mockResolvedValue(reply);
        await expect(strict()).rejects.toThrow(/Harold-MBP-M5-Max \/ dev is incomplete/);
        const { ownership } = await inspect();
        expect(ownership.complete).toBe(false);
        expect(ownership.warnings.join(" ")).toMatch(reason);
      }
      inventory.mockRejectedValueOnce(new Error("private transport details"));
      const unavailable = await inspect();
      expect(unavailable.ownership).toEqual({
        complete: false, warnings: ["Factory ownership inventory from Harold-MBP-M5-Max / dev is unavailable."],
      });
      for (const count of [100, 0]) {
        inventory.mockResolvedValue({ items: [], deliveryOwnership: { [repo]: rows.slice(0, count) } });
        expect(await strict()).toHaveLength(count);
        expect((await inspect()).ownership).toEqual({ complete: true, warnings: [] });
      }
    });

    it.each(["member", "non-member", "local-project"] as const)(
      "keeps owner-local work going while an offline %s holds only its branches",
      async (mode) => {
        const repo = "github.com/pwrdrvr/pwragent";
        const key = "directory:/fixture";
        ownershipPeer(repo).mockResolvedValue({ items: [], deliveryOwnership: { [repo]: [] } });
        const m5 = "pwr_00000000-0000-4000-8000-000000000005";
        const threadId = (n: number) => `019f0000-0000-7000-8000-00000000000${n}`;
        const thread = (n: number, gitBranch: string, instanceId?: string) => ({
          id: threadId(n), source: "codex", title: `Thread ${n}`, primaryGitRepository: repo, gitBranch,
          ...(instanceId ? {
            linkedDirectories: [{ path: "/their/checkout", repositoryKey: repo, gitBranch }],
            federation: { instanceLabel: "M5 Max", peerStatus: "disconnected", ref: { target: { scope: "remote", instanceId } } },
          } : {
            factoryTurnCwd: `/fixture-${n}`,
            linkedDirectories: [{ path: "/fixture", worktreePath: `/fixture-${n}`, repositoryKey: repo, gitBranch }],
          }),
        }) as unknown as NavigationThreadSummary;
        const local = appServerService as unknown as {
          readFactoryOwnershipObservation(): Promise<ReturnType<typeof indexFactoryOwnershipThreads>>;
          readFactoryCachedPeerOwnershipObservation(): Promise<ReturnType<typeof indexFactoryOwnershipThreads>>;
        };
        vi.spyOn(local, "readFactoryOwnershipObservation")
          .mockResolvedValue(indexFactoryOwnershipThreads([thread(1, "topic/shared"), thread(2, "topic/mine")]));
        vi.spyOn(local, "readFactoryCachedPeerOwnershipObservation")
          .mockResolvedValue(indexFactoryOwnershipThreads([thread(3, "topic/shared", m5)]));
        vi.spyOn(registryModule, "getDesktopBackendRegistry").mockReturnValue({
          listBackends: async () => ({ backends: [] }), getActiveTurnForThread: () => undefined,
        } as unknown as ReturnType<typeof registryModule.getDesktopBackendRegistry>);
        const members = mode === "member" ? ["local", m5] : ["local", "m2"];
        vi.spyOn(desktopSettingsModule, "getDesktopConfigStore").mockReturnValue({
          read: (domain: string) => domain === "factory"
            ? mode === "local-project"
              ? {}
              : { fleet: { [repo]: { workflow: {
                repositoryKey: repo, revision: 1, updatedAt: 1, updatedByInstanceId: "local", members, grants: [], dailyBudgetUsd: 1,
              } } } }
            : { instanceLabel: "local" },
        } as unknown as ReturnType<typeof desktopSettingsModule.getDesktopConfigStore>);

        const env = await appServerService.readFactorySetupEnvironment(key, { host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" });
        const expectedNotice = mode === "non-member"
          ? "M5 Max is offline (not in this shared project). Its branches stay with it: topic/shared."
          : "M5 Max is offline. Its branches stay with it: topic/shared.";
        expect(env.ownership).toEqual({
          complete: true,
          warnings: [expectedNotice],
          heldThreads: {
            [`pwragent://thread/${threadId(1)}?backend=codex`]: "Held while M5 Max is offline (topic/shared stays with M5 Max).",
          },
        });
        expect(env.localThreadRefs).toEqual([`pwragent://thread/${threadId(2)}?backend=codex`]);

        const deliveryRows = await appServerService.readFactoryDeliveryRepoThreads(key, "local");
        const heldDeliveryRow = deliveryRows.find((row) => row.threadRef.includes(threadId(1)));
        const freeDeliveryRow = deliveryRows.find((row) => row.threadRef.includes(threadId(2)));
        expect(heldDeliveryRow?.adoptionAllowed).toBe(true);
        expect(heldDeliveryRow?.offlineHoldReason).toBe("Held while M5 Max is offline (topic/shared stays with M5 Max).");
        expect(freeDeliveryRow?.adoptionAllowed).toBe(true);
        expect(freeDeliveryRow?.offlineHoldReason).toBeUndefined();
      },
    );

    it("preserves connected ERR_SCOPE_DENIED with blockingWarningCount, retains failed peer branch holds, and handles disconnect/reconnect races fail-closed", async () => {
      const repo = "github.com/pwrdrvr/pwragent";
      const key = "directory:/fixture";
      const origin = { host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" };
      const m2 = "pwr_00000000-0000-4000-8000-000000000002";
      const m5 = "pwr_00000000-0000-4000-8000-000000000005";
      const threadId = (n: number) => `019f0000-0000-7000-8000-00000000000${n}`;
      const localThread = (n: number, gitBranch: string) => ({
        id: threadId(n), source: "codex", title: `Local ${n}`, primaryGitRepository: repo, gitBranch,
        factoryTurnCwd: `/fixture-${n}`,
        linkedDirectories: [{ path: "/fixture", worktreePath: `/fixture-${n}`, repositoryKey: repo, gitBranch }],
      }) as unknown as NavigationThreadSummary;
      const remoteThread = (n: number, gitBranch: string, instanceId: string, instanceLabel: string, peerStatus: "connected" | "disconnected") => ({
        id: threadId(n), source: "codex", title: `Remote ${n}`, primaryGitRepository: repo, gitBranch,
        linkedDirectories: [{ path: "/their/checkout", repositoryKey: repo, gitBranch }],
        federation: { instanceLabel, peerStatus, ref: { target: { scope: "remote", instanceId } } },
      }) as unknown as NavigationThreadSummary;

      resetAppServerServiceForTests();
      const local = appServerService as unknown as {
        resolveCanonicalRepositoryKeyForProject(k: string): Promise<string>;
        readFactoryOwnershipObservation(): Promise<ReturnType<typeof indexFactoryOwnershipThreads>>;
        readFactoryCachedPeerOwnershipObservation(): Promise<ReturnType<typeof indexFactoryOwnershipThreads>>;
      };
      vi.spyOn(local, "resolveCanonicalRepositoryKeyForProject").mockResolvedValue(repo);
      vi.spyOn(local, "readFactoryOwnershipObservation").mockResolvedValue(indexFactoryOwnershipThreads([
        localThread(1, "topic/m2-branch"),
        localThread(2, "topic/m5-branch"),
        localThread(3, "topic/m4-work"),
      ]));
      vi.spyOn(registryModule, "getDesktopBackendRegistry").mockReturnValue({
        listBackends: async () => ({ backends: [] }), getActiveTurnForThread: () => undefined,
      } as unknown as ReturnType<typeof registryModule.getDesktopBackendRegistry>);
      vi.spyOn(desktopSettingsModule, "getDesktopConfigStore").mockReturnValue({
        read: () => ({ instanceLabel: "M4" }),
      } as unknown as ReturnType<typeof desktopSettingsModule.getDesktopConfigStore>);
      vi.spyOn(desktopSettingsModule, "getDesktopSettingsService").mockReturnValue({
        readFactoryDecisionBindings: async () => ({}),
      } as unknown as ReturnType<typeof desktopSettingsModule.getDesktopSettingsService>);
      vi.spyOn(leaseModule, "getExistingRuntimeLeaseManager").mockReturnValue({
        snapshot: () => ({ leaseHeld: true }),
      } as unknown as ReturnType<typeof leaseModule.getExistingRuntimeLeaseManager>);

      // Case 1: M2 connected returns ERR_SCOPE_DENIED while M5 is offline.
      vi.spyOn(local, "readFactoryCachedPeerOwnershipObservation").mockResolvedValue(indexFactoryOwnershipThreads([
        remoteThread(4, "topic/m2-branch", m2, "M2 Max", "connected"),
        remoteThread(5, "topic/m5-branch", m5, "M5 Max", "disconnected"),
      ]));
      vi.spyOn(federationRuntimeModule, "getExistingDesktopFederationRuntime").mockReturnValue({
        factoryLocalIdentity: () => ({ instanceId: "local" }),
        connectedPeerTargets: () => [{
          capabilities: [FACTORY_FEDERATION_CAPABILITY, "thread_navigation"], target: { instanceId: m2 }, label: "M2 Max",
        }],
        remoteBackend: () => ({
          readFactoryPeerLocalItems: async () => {
            throw Object.assign(new Error("scope denied"), { code: WireErrorCode.ERR_SCOPE_DENIED });
          },
        }),
      } as unknown as ReturnType<typeof federationRuntimeModule.getExistingDesktopFederationRuntime>);

      const deniedEnv = await appServerService.readFactorySetupEnvironment(key, origin);
      expect(deniedEnv.ownership.complete).toBe(false);
      expect(deniedEnv.ownership.blockingWarningCount).toBe(1);
      expect(deniedEnv.ownership.warnings[0]).toContain("M2 Max");
      expect(deniedEnv.ownership.warnings[0]).toContain("ERR_SCOPE_DENIED");
      expect(deniedEnv.ownership.warnings.some((w) => w.includes("M2 Max is offline"))).toBe(false);
      expect(deniedEnv.ownership.warnings[1]).toContain("M5 Max is offline");
      expect(deniedEnv.ownership.heldThreads).toEqual({
        [`pwragent://thread/${threadId(1)}?backend=codex`]: "Held while M2 Max ownership inventory is unavailable (topic/m2-branch).",
        [`pwragent://thread/${threadId(2)}?backend=codex`]: "Held while M5 Max is offline (topic/m5-branch stays with M5 Max).",
      });
      expect(deniedEnv.localThreadRefs).toEqual([`pwragent://thread/${threadId(3)}?backend=codex`]);

      // Case 2: Disconnect race — M5 was stamped "connected" in cached observation, then disconnected before connectedPeerTargets().
      vi.spyOn(local, "readFactoryCachedPeerOwnershipObservation").mockResolvedValue(indexFactoryOwnershipThreads([
        remoteThread(5, "topic/m5-branch", m5, "M5 Max", "connected"),
      ]));
      vi.spyOn(federationRuntimeModule, "getExistingDesktopFederationRuntime").mockReturnValue({
        factoryLocalIdentity: () => ({ instanceId: "local" }),
        connectedPeerTargets: () => [],
        remoteBackend: () => ({}),
      } as unknown as ReturnType<typeof federationRuntimeModule.getExistingDesktopFederationRuntime>);

      const disconnectRaceEnv = await appServerService.readFactorySetupEnvironment(key, origin);
      expect(disconnectRaceEnv.ownership).toEqual({
        complete: true,
        warnings: ["M5 Max is offline. Its branches stay with it: topic/m5-branch."],
        heldThreads: {
          [`pwragent://thread/${threadId(2)}?backend=codex`]: "Held while M5 Max is offline (topic/m5-branch stays with M5 Max).",
        },
      });
      expect(disconnectRaceEnv.localThreadRefs).toEqual([
        `pwragent://thread/${threadId(1)}?backend=codex`,
        `pwragent://thread/${threadId(3)}?backend=codex`,
      ]);

      // Case 3: Reconnect race — M5 offline before peer RPCs, reconnects before connectedAfter;
      // cached branch stays held on that read, then live authoritative empty inventory clears stale hold on next read.
      let connectedCalls = 0;
      const liveM5 = vi.fn(async () => ({ items: [], deliveryOwnership: { [repo]: [] } }));
      vi.spyOn(federationRuntimeModule, "getExistingDesktopFederationRuntime").mockReturnValue({
        factoryLocalIdentity: () => ({ instanceId: "local" }),
        connectedPeerTargets: () => {
          connectedCalls += 1;
          return connectedCalls === 1
            ? []
            : [{ capabilities: [FACTORY_FEDERATION_CAPABILITY, "thread_navigation"], target: { instanceId: m5 }, label: "M5 Max" }];
        },
        remoteBackend: () => ({ readFactoryPeerLocalItems: liveM5 }),
      } as unknown as ReturnType<typeof federationRuntimeModule.getExistingDesktopFederationRuntime>);

      const reconnectRaceEnv = await appServerService.readFactorySetupEnvironment(key, origin);
      expect(reconnectRaceEnv.ownership.complete).toBe(true);
      expect(reconnectRaceEnv.localThreadRefs).not.toContain(`pwragent://thread/${threadId(2)}?backend=codex`);
      expect(liveM5).not.toHaveBeenCalled();

      const afterReconnectEnv = await appServerService.readFactorySetupEnvironment(key, origin);
      expect(liveM5).toHaveBeenCalledTimes(1);
      expect(afterReconnectEnv.ownership).toEqual({ complete: true, warnings: [] });
      expect(afterReconnectEnv.localThreadRefs).toContain(`pwragent://thread/${threadId(2)}?backend=codex`);

      // Case 4: Federation runtime absent — stale cached remote pin stamped "connected" is treated as offline/held.
      vi.spyOn(federationRuntimeModule, "getExistingDesktopFederationRuntime").mockReturnValue(undefined);
      const noFederationEnv = await appServerService.readFactorySetupEnvironment(key, origin);
      expect(noFederationEnv.ownership.complete).toBe(false); // no local factory owner identity without federation runtime
      expect(noFederationEnv.ownership.blockingWarningCount).toBe(1);
      expect(noFederationEnv.ownership.warnings[1]).toBe("M5 Max is offline. Its branches stay with it: topic/m5-branch.");
      expect(noFederationEnv.localThreadRefs).not.toContain(`pwragent://thread/${threadId(2)}?backend=codex`);
    });

    async function peerInventory(count: number, checkouts: number, directoryOnly = false) {
      resetAppServerServiceForTests();
      const repo = "github.com/pwrdrvr/pwragent";
      const local = appServerService as unknown as {
        listLocalFactoryProjects(): Promise<FactoryProjectOption[]>;
        readFactoryOwnershipObservation(): Promise<ReturnType<typeof indexFactoryOwnershipThreads>>;
      };
      const projects = Array.from({ length: checkouts }, (_, n) => ({
        key: `directory:/checkout/${n}`, label: "Repo", path: `/checkout/${n}`, tracked: true, repositoryKey: repo,
      }));
      const rows = Array.from({ length: count }, (_, id) => {
        const project = projects[id % checkouts];
        const repositoryKey = directoryOnly ? undefined : repo;
        return {
          id: `owner-${id}`, source: "codex", title: `Thread ${id}`, primaryGitRepository: repositoryKey,
          factoryTurnCwd: project?.path,
          linkedDirectories: project ? [{ path: project.path, repositoryKey }] : [],
        } as unknown as NavigationThreadSummary;
      });
      vi.spyOn(local, "listLocalFactoryProjects").mockResolvedValue(projects);
      vi.spyOn(local, "readFactoryOwnershipObservation").mockResolvedValue(indexFactoryOwnershipThreads(rows));
      const active = vi.fn(() => undefined);
      vi.spyOn(registryModule, "getDesktopBackendRegistry").mockReturnValue({
        getActiveTurnForThread: active,
      } as unknown as ReturnType<typeof registryModule.getDesktopBackendRegistry>);
      const response = await appServerService.readFactoryPeerLocalItemsForFederation({
        repositoryKeys: [repo], deliveryOwnership: true,
      });
      return { truncated: Boolean(response.truncated), threads: response.deliveryOwnership?.[repo], probes: active.mock.calls.length };
    }

    it.each([0, 100, 101, 200])("bounds replies for %i distinct peer owners, even without a registered project", async (count) => {
      const { truncated, threads, probes } = await peerInventory(count, 0);
      expect(truncated).toBe(count > 100);
      if (count <= 100) expect(threads).toHaveLength(count);
      expect(probes).toBe(Math.min(count, 101));
    });

    it.each([true, false])("projects each peer owner once and retains its adoption path (directory only=%s)", async (directoryOnly) => {
      const { threads, probes } = await peerInventory(6, 3, directoryOnly);
      expect(threads).toHaveLength(6);
      for (let id = 0; id < 6; id++) {
        expect(threads?.find((thread) => thread.title === `Thread ${id}`)).toMatchObject({
          adoptionAllowed: true, worktreePath: path.join(path.sep, "checkout", String(id % 3)),
        });
      }
      expect(probes).toBe(6);
    });

    it("strips owner-only uxAction and stoppedTurn payloads from readFactoryPeerLocalItemsForFederation while keeping disposition text", async () => {
      resetAppServerServiceForTests();
      const repo = "github.com/pwrdrvr/pwragent";
      const local = appServerService as unknown as {
        listLocalFactoryProjects(): Promise<FactoryProjectOption[]>;
        readLocalOnlyFactoryItems(): Promise<FactoryLocalItem[]>;
      };
      vi.spyOn(local, "listLocalFactoryProjects").mockResolvedValue([
        { key: "directory:/checkout/ux", label: "Repo", path: "/checkout/ux", tracked: true, repositoryKey: repo },
      ]);
      vi.spyOn(local, "readLocalOnlyFactoryItems").mockResolvedValue([
        {
          key: "thread:codex:ux-1",
          projectKey: "directory:/checkout/ux",
          projectLabel: "Repo",
          ownerProjectKey: "directory:/checkout/ux",
          backend: "codex",
          threadId: "ux-1",
          threadRef: "pwragent://thread/ux-1?backend=codex",
          title: "UX branch",
          worktreePath: "/checkout/ux",
          branch: "feat/ux",
          detached: false,
          baseBranch: "main",
          headOid: "a".repeat(40),
          agentRunning: false,
          lastActivityAt: 100,
          git: { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 1 },
          review: { status: "none", open: 0, rounds: 0 },
          workflowId: "pr-late",
          workflowName: "PR Late",
          policyKey: "policy-secret",
          prMode: "late",
          plan: [],
          badges: [],
          disposition: {
            lane: "needs_you",
            reasonRank: 1,
            auto: false,
            pill: "UX design",
            pillKind: "decision",
            reasonLine: "This branch needs a UX design.",
            stoppedTurn: { turnId: "t-1", status: "interrupted" },
          },
          uxAction: {
            kind: "review_implementation",
            policy: "auto",
            headOid: "a".repeat(40),
            baseOid: "b".repeat(40),
            policyKey: "policy-secret",
            childThreadId: "owner-child-id",
            childThreadRef: "pwragent://thread/owner-child-id?backend=claude",
            designTurnId: "turn-1",
            designHeadOid: "b".repeat(40),
            preservedRef: "refs/pwragent/ux-preserved/local-ref",
            refusal: "Owner-local refusal",
            explanation: "Needs review.",
          },
        } as unknown as FactoryLocalItem,
      ]);

      const response = await appServerService.readFactoryPeerLocalItemsForFederation({ repositoryKeys: [repo] });
      expect(response.items).toHaveLength(1);
      expect(response.items[0]?.uxAction).toBeUndefined();
      expect(response.items[0]?.disposition.stoppedTurn).toBeUndefined();
      expect(response.items[0]?.disposition.pill).toBe("UX design");
      expect(response.items[0]?.disposition.reasonLine).toBe("This branch needs a UX design.");
    });

    it("resolves untracked sidebar peer repo origin and .pwragent/factory.toml workflows without local Factory tracking", async () => {
      resetAppServerServiceForTests();
      const untrackedKey = "directory:/Users/m2max/sidebar/PwrAgnt";
      const service = appServerService as unknown as {
        resolveFactoryProject: (key: string) => Promise<unknown>;
        resolveOwnedLocalItemForAction: () => Promise<{ projectKey: string; worktreePath: string; plan: [] }>;
        listLocalFactoryProjects: (includePinned?: boolean) => Promise<Array<{
          key: string;
          label: string;
          path: string;
          tracked?: boolean;
          requiresRegistration?: true;
          origin?: { owner: string; repository: string };
          repositoryKey?: string;
        }>>;
        factoryPolicyReader: {
          readDefaultBranchPolicy: (dir: string) => Promise<{
            policy: { workflow?: { name?: string; steps: Array<{ id: string; kind: string; label: string; gate: string; enabled: boolean }> } };
          }>;
        };
        readEffectiveFactoryProjectPolicies: (
          projectKeys: readonly string[],
          options?: { allowUntrackedProjects?: boolean },
        ) => Promise<Map<string, { workflow?: { name?: string; steps: unknown[] } }>>;
        resolveOwnedFactoryProjectContext: (
          directoryKey: string,
          fallbackWorktreePath?: string,
        ) => Promise<{ path: string; origin?: { host: "github.com"; owner: string; repo: string } } | undefined>;
      };

      // Simulate an untracked sidebar project: resolveFactoryProject returns undefined
      // because trackedFactoryPath rejects untracked projects.
      vi.spyOn(service, "resolveFactoryProject").mockResolvedValue(undefined);
      vi.spyOn(service, "listLocalFactoryProjects").mockResolvedValue([
        {
          key: untrackedKey,
          label: "PwrAgnt",
          path: "/Users/m2max/sidebar/PwrAgnt",
          tracked: false,
          requiresRegistration: true,
          origin: { owner: "pwrdrvr", repository: "PwrAgent" },
          repositoryKey: "github.com/pwrdrvr/pwragent",
        },
      ]);
      vi.spyOn(factoryBranchEvidence, "readFactoryDeliveryRemote").mockResolvedValue({
        host: "github.com",
        owner: "pwrdrvr",
        repo: "PwrAgent",
      });
      const readPolicySpy = vi.spyOn(service.factoryPolicyReader, "readDefaultBranchPolicy").mockResolvedValue({
        policy: {
          workflow: {
            name: "Repo Custom",
            steps: [
              { id: "commit", kind: "commit", label: "Commit", gate: "auto", enabled: true },
              { id: "review", kind: "review", label: "/review", gate: "auto", enabled: true },
              { id: "open_pr", kind: "open_pr", label: "Open PR", gate: "ask", enabled: true },
            ],
          },
        },
      });

      const policies = await service.readEffectiveFactoryProjectPolicies([untrackedKey], {
        allowUntrackedProjects: true,
      });
      expect(readPolicySpy).toHaveBeenCalledWith("/Users/m2max/sidebar/PwrAgnt");
      expect(policies.get(untrackedKey)?.workflow?.name).toBe("Repo Custom");
      expect(policies.get(untrackedKey)?.workflow?.steps).toHaveLength(3);

      const ctx = await service.resolveOwnedFactoryProjectContext(
        untrackedKey,
        "/Users/m2max/.pwragent/worktrees/wt1/PwrAgnt",
      );
      expect(ctx).toEqual({
        path: "/Users/m2max/sidebar/PwrAgnt",
        origin: { host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" },
      });
      const worktreePath = "/Users/m2max/.pwragent/worktrees/wt1/PwrAgnt";
      vi.spyOn(service, "resolveOwnedLocalItemForAction").mockResolvedValue({ projectKey: untrackedKey, worktreePath, plan: [] });
      const git = vi.spyOn(threadGitActions, "defaultThreadGitRunner").mockRejectedValue(new Error("Reached the owner worktree"));
      const request = { projectKey: untrackedKey, backend: "codex", threadId: "thr-1" } as const;
      await expect(appServerService.openFactoryLocalPullRequestForOwner(request)).rejects.toThrow("Reached the owner worktree");
      expect(git).toHaveBeenCalledWith(worktreePath, ["status", "--porcelain"]);
      git.mockClear();
      await expect(appServerService.openFactoryLocalPullRequestForOwner(request, async () => {})).rejects.toThrow("no confirmed GitHub origin");
      expect(git).not.toHaveBeenCalled();
    });
  });

  describe("wire payload validation & anti-recursion guards", () => {
    it("forwards ownership mode with canonical repository scope", () => {
      expect(validateFactoryPeerLocalItemsRequest({
        repositoryKeys: ["github.com/Fixture/Aster", "github.com/fixture/aster"],
        deliveryOwnership: true,
      })).toEqual({ repositoryKeys: ["github.com/fixture/aster"], deliveryOwnership: true });
      expect(() => validateFactoryPeerLocalItemsRequest({ repositoryKeys: [], deliveryOwnership: "true" }))
        .toThrow("deliveryOwnership");
    });

    it("offers a retry only on the native operator route and admits only the displayed attempt", () => {
      const caps = ["turn_control", "pending_request_control", "factory_verify_retry"];
      expect(verifyRetryUnavailable(caps, "Studio", "legacy")).toMatch(/PWF3/);
      expect(verifyRetryUnavailable(caps, "Studio", "contained")).toMatch(/View only/);
      expect(verifyRetryUnavailable(caps.slice(0, 2), "Studio", "pwf3")).toMatch(/Update/);
      expect(verifyRetryUnavailable(caps, "Studio", "pwf3")).toBeUndefined();
      const verifyRetry = { headOid: "a".repeat(40), baseOid: "b".repeat(40), policyKey: "f".repeat(64), failedAt: 2 };
      const request = { backend: "codex", threadId: "test", projectKey: "directory:/repo", stepId: "verify", verifyRetry };
      expect(validateFactoryRemoteAdvanceStepRequest(request, true)).toEqual(request);
      expect(() => validateFactoryRemoteAdvanceStepRequest(request)).toThrow();
      for (const change of [
        { approval: verifyRetry }, { override: "continue_gate" }, { draft: true }, { landing: {} },
        { stepId: "open_pr" }, { ownerProjectKey: "directory:/other" }, { verifyRetry: { ...verifyRetry, failedAt: -1 } },
        { verifyRetry: { ...verifyRetry, headOid: "a".repeat(10) } }, { verifyRetry: { ...verifyRetry, baseOid: "" } },
      ]) expect(() => validateFactoryRemoteAdvanceStepRequest({ ...request, ...change }, true)).toThrow();
    });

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

  describe("factory_federation_v2: remote-only projects, peer Semi-auto policies, and Singleton Refinery", () => {
    it("parses and validates remote-only repo: project keys strictly", () => {
      const key = buildRemoteFactoryProjectKey({ owner: "PwrDrvr", repository: "PwrAgent" });
      expect(key).toBe("repo:github.com/pwrdrvr/pwragent");
      expect(isRemoteFactoryProjectKey(key)).toBe(true);
      expect(isFactoryProjectKey(key)).toBe(true);
      expect(isFactoryProjectKey("directory:/Users/test/repo")).toBe(true);
      expect(isRemoteFactoryProjectKey("directory:/Users/test/repo")).toBe(false);
      expect(parseRemoteFactoryProjectKey("repo:gitlab.com/pwrdrvr/pwragent")).toBeUndefined();
      expect(parseRemoteFactoryProjectKey("repo:github.com/pwrdrvr/bad repo")).toBeUndefined();
      expect(parseRemoteFactoryProjectKey("repo:github.com/only-owner")).toBeUndefined();
    });

    it("merges local and remote-only peer projects without duplicates and preserves offline tracked remote repos", () => {
      const localProjects: FactoryProjectOption[] = [
        {
          key: "directory:/Users/viewer/src/PwrAgnt",
          label: "PwrAgnt",
          path: "/Users/viewer/src/PwrAgnt",
          tracked: true,
          origin: { owner: "pwrdrvr", repository: "PwrAgent" },
          repositoryKey: "github.com/pwrdrvr/pwragent",
        },
      ];

      const merged = mergeLocalAndPeerFactoryProjects({
        localProjects,
        peerBuckets: [
          {
            instanceId: "m2-max",
            instanceLabel: "M2 Max",
            status: "connected",
            projects: [
              {
                repositoryKey: "github.com/pwrdrvr/pwragent",
                ownerProjectKey: "directory:/Users/m2max/src/PwrAgnt",
                label: "PwrAgnt",
                origin: { owner: "pwrdrvr", repository: "PwrAgent" },
                tracked: true,
                recentThreadCount: 3,
                lastActivityAt: 1_790_000_000_200,
              },
              {
                repositoryKey: "github.com/pwrdrvr/outpost-only",
                ownerProjectKey: "directory:/Users/m2max/src/outpost-only",
                label: "outpost-only",
                origin: { owner: "pwrdrvr", repository: "outpost-only" },
                tracked: true,
                recentThreadCount: 2,
                lastActivityAt: 1_790_000_000_500,
              },
            ],
          },
          {
            instanceId: "linux-outpost",
            instanceLabel: "Linux Outpost",
            status: "connected",
            projects: [
              {
                repositoryKey: "github.com/pwrdrvr/outpost-only",
                ownerProjectKey: "directory:/srv/repos/outpost-only",
                label: "outpost-only",
                origin: { owner: "pwrdrvr", repository: "outpost-only" },
                tracked: false,
                recentThreadCount: 5,
                lastActivityAt: 1_790_000_000_900,
              },
            ],
          },
        ],
        tracking: {
          "repo:github.com/pwrdrvr/offline-repo": true,
          "repo:github.com/pwrdrvr/outpost-only": false,
          // Stale tracked repo: key for a repo that now has a local checkout must NOT duplicate it.
          "repo:github.com/pwrdrvr/pwragent": true,
        },
      });

      // Local checkout is enriched with peer metadata and NOT duplicated as a repo: row.
      const localRow = merged.find((p) => p.key === "directory:/Users/viewer/src/PwrAgnt");
      expect(localRow?.peers).toHaveLength(1);
      expect(localRow?.peers?.[0]?.instanceId).toBe("m2-max");
      expect(merged.some((p) => p.key === "repo:github.com/pwrdrvr/pwragent")).toBe(false);

      // Remote-only repo deduplicated across 2 peers, aggregating activity.
      const remoteRow = merged.find((p) => p.key === "repo:github.com/pwrdrvr/outpost-only");
      expect(remoteRow).toBeDefined();
      expect(remoteRow?.remoteOnly).toBe(true);
      expect(remoteRow?.path).toBe("");
      expect(remoteRow?.tracked).toBe(false);
      expect(remoteRow?.peers?.map((p) => p.instanceId)).toEqual(["linux-outpost", "m2-max"]);
      expect(remoteRow?.recentThreadCount).toBe(7);
      expect(remoteRow?.lastActivityAt).toBe(1_790_000_000_900);

      // Offline tracked remote-only repo stays visible so the user can view GitHub PRs or untrack it.
      const offlineRow = merged.find((p) => p.key === "repo:github.com/pwrdrvr/offline-repo");
      expect(offlineRow).toMatchObject({
        key: "repo:github.com/pwrdrvr/offline-repo",
        label: "offline-repo",
        path: "",
        tracked: true,
        remoteOnly: true,
        origin: { owner: "pwrdrvr", repository: "offline-repo" },
        repositoryKey: "github.com/pwrdrvr/offline-repo",
      });
    });

    it("property: mergeLocalAndPeerFactoryProjects never emits duplicate project keys or path-bearing remoteOnly rows", () => {
      const repoArb = fc.constantFrom(
        { owner: "pwrdrvr", repository: "alpha" },
        { owner: "pwrdrvr", repository: "beta" },
        { owner: "acme", repository: "gamma" },
      );
      fc.assert(
        fc.property(
          fc.array(
            fc.record({
              repo: repoArb,
              tracked: fc.boolean(),
            }),
            { maxLength: 3 },
          ),
          fc.array(
            fc.record({
              instanceId: fc.constantFrom("peer-1", "peer-2", "peer-3"),
              repo: repoArb,
              recentThreadCount: fc.integer({ min: 0, max: 5 }),
            }),
            { maxLength: 6 },
          ),
          (localSpecs, peerSpecs) => {
            const localProjects: FactoryProjectOption[] = localSpecs.map((spec, idx) => ({
              key: `directory:/src/${spec.repo.repository}-${idx}`,
              label: spec.repo.repository,
              path: `/src/${spec.repo.repository}-${idx}`,
              tracked: spec.tracked,
              origin: spec.repo,
              repositoryKey: `github.com/${spec.repo.owner}/${spec.repo.repository}`.toLowerCase(),
            }));
            const grouped = new Map<string, typeof peerSpecs>();
            for (const spec of peerSpecs) {
              const bucket = grouped.get(spec.instanceId) ?? [];
              bucket.push(spec);
              grouped.set(spec.instanceId, bucket);
            }
            const merged = mergeLocalAndPeerFactoryProjects({
              localProjects,
              peerBuckets: [...grouped.entries()].map(([instanceId, list]) => ({
                instanceId,
                instanceLabel: instanceId,
                status: "connected",
                projects: list.map((s) => ({
                  repositoryKey: `github.com/${s.repo.owner}/${s.repo.repository}`.toLowerCase(),
                  ownerProjectKey: `directory:/remote/${s.repo.repository}`,
                  label: s.repo.repository,
                  origin: s.repo,
                  tracked: true,
                  recentThreadCount: s.recentThreadCount,
                })),
              })),
              tracking: {},
            });
            const keys = merged.map((p) => p.key);
            expect(new Set(keys).size).toBe(keys.length);
            const localRepoKeys = new Set(localProjects.map((p) => p.repositoryKey));
            for (const row of merged) {
              if (row.remoteOnly) {
                expect(row.path).toBe("");
                expect(isRemoteFactoryProjectKey(row.key)).toBe(true);
                expect(localRepoKeys.has(row.repositoryKey)).toBe(false);
              }
            }
          },
        ),
        { numRuns: 80 },
      );
    });

    it("validates v2 wire payloads strictly and rejects recursive targets, enforce mode, and invalid assignments", () => {
      expect(() =>
        validateFactoryPeerProjectsRequest({ instanceId: "other" }),
      ).toThrow(/recursive/i);
      expect(() =>
        validateFactoryPeerProjectsRequest({ includeUntracked: "yes" }),
      ).toThrow(/boolean/i);
      expect(validateFactoryPeerProjectsRequest(undefined)).toEqual({ includeUntracked: true });
      expect(validateFactoryPeerProjectsRequest(null)).toEqual({ includeUntracked: true });
      expect(validateFactoryPeerProjectsRequest({ includeUntracked: false })).toEqual({ includeUntracked: false });

      expect(() =>
        validateFactoryPeerPoliciesRequest({
          repositoryKeys: ["github.com/pwrdrvr/pwragent"],
          federationTarget: { scope: "remote", instanceId: "other" },
        }),
      ).toThrow(/recursive/i);
      expect(() => validateFactoryPeerPoliciesRequest({})).toThrow(/array/i);
      expect(() =>
        validateFactoryPeerPoliciesRequest({ repositoryKeys: [123] }),
      ).toThrow(/string/i);
      expect(() =>
        validateFactoryPeerPoliciesRequest({
          repositoryKeys: Array.from({ length: 101 }, (_, i) => `github.com/pwrdrvr/r-${i}`),
        }),
      ).toThrow(/maximum length/i);
      expect(
        validateFactoryPeerPoliciesRequest({
          repositoryKeys: Array.from({ length: 100 }, (_, i) => `github.com/pwrdrvr/r-${i}`),
        }).repositoryKeys,
      ).toHaveLength(100);

      expect(() =>
        validateFactorySetPeerAutopilotModeRequest({
          repositoryKey: "not-a-repo",
          mode: "observe",
        }),
      ).toThrow(/canonical/i);
      expect(() =>
        validateFactorySetPeerAutopilotModeRequest({
          repositoryKey: "github.com/pwrdrvr/pwragent",
          mode: "enforce",
        }),
      ).toThrow(/off.*observe.*semi_auto/i);
      expect(() =>
        validateFactorySetPeerAutopilotModeRequest({
          repositoryKey: "github.com/pwrdrvr/pwragent",
          mode: "semi_auto",
          instanceId: "other",
        }),
      ).toThrow(/recursive/i);

      expect(() => validateFactorySyncRefineryAssignmentRequest({ assignment: null })).toThrow(/object/i);
      expect(() => validateFactorySyncRefineryAssignmentRequest({ assignment: [] })).toThrow(/object/i);
      expect(() =>
        validateFactorySyncRefineryAssignmentRequest({
          assignment: { repositoryKey: "bad", mode: "auto", epoch: 1, updatedAt: 1 },
        }),
      ).toThrow(/canonical/i);
      expect(() =>
        validateFactorySyncRefineryAssignmentRequest({
          assignment: { repositoryKey: "github.com/pwrdrvr/pwragent", mode: "bogus", epoch: 1, updatedAt: 1 },
        }),
      ).toThrow(/auto, pinned, or disabled/i);
      expect(() =>
        validateFactorySyncRefineryAssignmentRequest({
          assignment: {
            repositoryKey: "github.com/pwrdrvr/pwragent",
            mode: "pinned",
            epoch: 2,
            updatedAt: Date.now(),
          },
        }),
      ).toThrow(/hostInstanceId/i);
      expect(() =>
        validateFactorySyncRefineryAssignmentRequest({
          assignment: {
            repositoryKey: "github.com/pwrdrvr/pwragent",
            mode: "auto",
            epoch: -1,
            updatedAt: Date.now(),
          },
        }),
      ).toThrow(/epoch/i);
      expect(() =>
        validateFactorySyncRefineryAssignmentRequest({
          assignment: {
            repositoryKey: "github.com/pwrdrvr/pwragent",
            mode: "auto",
            epoch: 1,
            updatedAt: -5,
          },
        }),
      ).toThrow(/updatedAt/i);
      // Strips spoofed hostInstanceId/hostLabel on non-pinned assignments.
      const sanitizedAuto = validateFactorySyncRefineryAssignmentRequest({
        assignment: {
          repositoryKey: "https://github.com/PwrDrvr/PwrAgent.git",
          mode: "auto",
          hostInstanceId: "spoofed-host",
          hostLabel: "Spoofed",
          epoch: 2,
          updatedAt: 1000,
        },
      });
      expect(sanitizedAuto.assignment).toEqual({
        repositoryKey: "github.com/pwrdrvr/pwragent",
        mode: "auto",
        epoch: 2,
        updatedAt: 1000,
      });
      expect(
        validateFactorySetPeerAutopilotModeRequest({
          repositoryKey: "https://github.com/PwrDrvr/PwrAgent.git",
          mode: "semi_auto",
        }),
      ).toEqual({
        repositoryKey: "github.com/pwrdrvr/pwragent",
        mode: "semi_auto",
      });
    });

    it("prevents duplicate repo rows from one peer from inflating activity counts and rejects non-directory ownerProjectKeys", () => {
      const merged = mergeLocalAndPeerFactoryProjects({
        localProjects: [],
        peerBuckets: [
          {
            instanceId: "peer-dup",
            instanceLabel: "Dup Peer",
            status: "connected",
            projects: [
              {
                repositoryKey: "github.com/pwrdrvr/dup-repo",
                ownerProjectKey: "repo:spoofed",
                label: "dup-repo",
                origin: { owner: "pwrdrvr", repository: "dup-repo" },
                tracked: true,
                recentThreadCount: 3,
                activeThreadCount: 1,
              },
              {
                repositoryKey: "github.com/pwrdrvr/dup-repo",
                ownerProjectKey: "directory:/srv/dup-repo",
                label: "dup-repo",
                origin: { owner: "pwrdrvr", repository: "dup-repo" },
                tracked: true,
                recentThreadCount: 99,
                activeThreadCount: 99,
              },
            ],
          },
        ],
      });
      expect(merged).toHaveLength(1);
      expect(merged[0]?.recentThreadCount).toBe(3);
      expect(merged[0]?.activeThreadCount).toBe(1);
      expect(merged[0]?.peers?.[0]?.ownerProjectKey).toBeUndefined();
    });

    it("routes all four factory_federation_v2 RPCs through FederationRouter and blocks read-only mutations", async () => {
      const router = new FederationRouter({
        localInstanceId: "m2-max",
        methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      });
      const rpc = new FederationRpcEndpoint({
        localInstanceId: "viewer-mac",
        remoteInstanceId: "m2-max",
        sendEnvelope: (envelope) => {
          void router.routeEnvelope({ envelope, sourcePeerId: "viewer-mac" });
        },
      });
      router.registerConnection({
        peerId: "viewer-mac",
        capabilities: [
          "thread_navigation",
          "turn_control",
          FACTORY_FEDERATION_CAPABILITY,
          FACTORY_FEDERATION_V2_CAPABILITY,
        ],
        sendEnvelope: (envelope) => {
          rpc.receiveEnvelope(envelope);
        },
      });

      const assignment: FactoryRefineryAssignment = {
        repositoryKey: "github.com/pwrdrvr/pwragent",
        mode: "pinned",
        hostInstanceId: "m2-max",
        hostLabel: "M2 Max",
        epoch: 4,
        updatedAt: 1_790_000_000_000,
      };

      const listFactoryPeerProjects = vi.fn(async (): Promise<FactoryPeerProjectsResponse> => ({
        projects: [
          {
            repositoryKey: "github.com/pwrdrvr/pwragent",
            ownerProjectKey: "directory:/Users/m2max/repos/PwrAgnt",
            label: "PwrAgnt",
            origin: { owner: "pwrdrvr", repository: "PwrAgent" },
            tracked: true,
          },
        ],
      }));
      const readFactoryPeerPolicies = vi.fn(async (): Promise<FactoryPeerPoliciesResponse> => ({
        instanceId: "m2-max",
        instanceLabel: "M2 Max",
        refineryEligible: true,
        isAlwaysOn: false,
        policies: [
          {
            repositoryKey: "github.com/pwrdrvr/pwragent",
            ownerProjectKey: "directory:/Users/m2max/repos/PwrAgnt",
            projectLabel: "PwrAgnt",
            tracked: true,
            effectiveMode: "semi_auto",
            localMode: "semi_auto",
            policySource: "local",
            repoPolicyFound: false,
            refinery: {
              mode: "pinned",
              role: "primary",
              authorized: true,
              reason: "pinned_local",
              epoch: 4,
              activeHostInstanceId: "m2-max",
              activeHostLabel: "M2 Max",
              assignment,
            },
          },
        ],
      }));
      const setFactoryPeerAutopilotMode = vi.fn(async (): Promise<FactorySetPeerAutopilotModeResponse> => ({
        ok: true,
        policy: {
          repositoryKey: "github.com/pwrdrvr/pwragent",
          ownerProjectKey: "directory:/Users/m2max/repos/PwrAgnt",
          projectLabel: "PwrAgnt",
          tracked: true,
          effectiveMode: "observe",
          localMode: "observe",
          policySource: "local",
          repoPolicyFound: false,
          refinery: {
            mode: "pinned",
            role: "primary",
            authorized: true,
            reason: "pinned_local",
            epoch: 4,
            activeHostInstanceId: "m2-max",
            activeHostLabel: "M2 Max",
            assignment,
          },
        },
      }));
      const syncFactoryRefineryAssignment = vi.fn(async (): Promise<FactorySyncRefineryAssignmentResponse> => ({
        ok: true,
        accepted: true,
        effectiveAssignment: assignment,
        authority: {
          repositoryKey: "github.com/pwrdrvr/pwragent",
          authorized: true,
          role: "primary",
          reason: "pinned_local",
          mode: "pinned",
          epoch: 4,
          activeHostInstanceId: "m2-max",
          activeHostLabel: "M2 Max",
          detail: "M2 Max is the pinned Refinery host.",
        },
      }));

      registerFederationBackendHandlers({
        router,
        backend: {
          listFactoryPeerProjects,
          readFactoryPeerPolicies,
          setFactoryPeerAutopilotMode,
          syncFactoryRefineryAssignment,
        } as unknown as FederationBackendOperations,
      });

      const client = new FederationRemoteBackendClient(rpc);
      const listed = await client.listFactoryPeerProjects({ includeUntracked: true });
      expect(listed.projects).toHaveLength(1);

      const policies = await client.readFactoryPeerPolicies({
        repositoryKeys: ["https://github.com/PwrDrvr/PwrAgent.git"],
      });
      expect(readFactoryPeerPolicies).toHaveBeenCalledWith({
        repositoryKeys: ["github.com/pwrdrvr/pwragent"],
      });
      expect(policies.policies[0]?.effectiveMode).toBe("semi_auto");

      const updated = await client.setFactoryPeerAutopilotMode({
        repositoryKey: "github.com/pwrdrvr/pwragent",
        mode: "observe",
      });
      expect(updated.policy.effectiveMode).toBe("observe");

      const synced = await client.syncFactoryRefineryAssignment({ assignment });
      expect(synced.accepted).toBe(true);
      expect(synced.authority.authorized).toBe(true);

      // Read-only peer (no turn_control) can read projects & policies, but is DENIED mutations.
      const readOnlyRpc = new FederationRpcEndpoint({
        localInstanceId: "readonly-viewer",
        remoteInstanceId: "m2-max",
        sendEnvelope: (envelope) => {
          void router.routeEnvelope({ envelope, sourcePeerId: "readonly-viewer" });
        },
      });
      router.registerConnection({
        peerId: "readonly-viewer",
        capabilities: [
          "thread_navigation",
          FACTORY_FEDERATION_CAPABILITY,
          FACTORY_FEDERATION_V2_CAPABILITY,
        ],
        sendEnvelope: (envelope) => {
          readOnlyRpc.receiveEnvelope(envelope);
        },
      });
      const readOnlyClient = new FederationRemoteBackendClient(readOnlyRpc);
      expect((await readOnlyClient.listFactoryPeerProjects({})).projects).toHaveLength(1);
      expect((await readOnlyClient.readFactoryPeerPolicies({ repositoryKeys: ["github.com/pwrdrvr/pwragent"] })).policies).toHaveLength(1);
      await expect(
        readOnlyClient.setFactoryPeerAutopilotMode({
          repositoryKey: "github.com/pwrdrvr/pwragent",
          mode: "off",
        }),
      ).rejects.toThrow(/capability|turn_control|denied|permission/i);
      await expect(
        readOnlyClient.syncFactoryRefineryAssignment({ assignment }),
      ).rejects.toThrow(/capability|turn_control|denied|permission/i);
    });

    it("round-trips remote repo: tracking and [[factory.refinery]] assignments in config.toml data", () => {
      const remoteKey = "repo:github.com/pwrdrvr/outpost-only";
      const projectsEdit = factoryProjectSettingsEdit(
        undefined,
        remoteKey,
        { autopilotMode: "observe" },
        true,
      );
      const readProjects = readFactoryProjectSettings(projectsEdit.value);
      expect(readProjects.tracking?.[remoteKey]).toBe(true);
      expect(readProjects.projectPolicies?.[remoteKey]?.autopilotMode).toBe("observe");

      const refineryEdit = factoryRefineryAssignmentEdit(undefined, {
        repositoryKey: "github.com/PwrDrvr/PwrAgent",
        mode: "pinned",
        hostInstanceId: "outpost-1",
        hostLabel: "Linux Outpost",
        epoch: 3,
        updatedAt: 1_790_000_000_000,
        updatedByInstanceId: "viewer-1",
      });
      const readRefinery = readFactoryRefineryAssignments(refineryEdit.value);
      expect(readRefinery?.["github.com/pwrdrvr/pwragent"]).toEqual({
        repositoryKey: "github.com/pwrdrvr/pwragent",
        mode: "pinned",
        hostInstanceId: "outpost-1",
        hostLabel: "Linux Outpost",
        epoch: 3,
        updatedAt: 1_790_000_000_000,
        updatedByInstanceId: "viewer-1",
      });
    });
  });

  describe("DesktopAppServerService post-merge continuation integration", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      resetAppServerServiceForTests();
    });

    it("loads prStatusRegistry before canonicalizing PRs in hydrateFactoryLocalThreadSummaries", async () => {
      resetAppServerServiceForTests();
      const callOrder: string[] = [];
      const service = appServerService as unknown as {
        loadPrStatusRegistry: () => Promise<void>;
        getOverlayStore: () => {
          getThreadOverlayStates: (params: { backend: string; threadIds: string[] }) => Promise<Record<string, { prs?: unknown[] }>>;
        };
        canonicalizePrs: (prs: unknown[]) => unknown[];
        hydrateFactoryLocalThreadSummaries: (
          threads: Array<{ id: string; source: "codex"; title: string; linkedDirectories: Array<{ path: string }> }>,
          registry: undefined,
        ) => Promise<Array<{ prs?: Array<{ lifecycleState?: string }> }>>;
      };

      vi.spyOn(service, "loadPrStatusRegistry").mockImplementation(async () => {
        callOrder.push("loadPrStatusRegistry");
      });
      vi.spyOn(service, "getOverlayStore").mockReturnValue({
        getThreadOverlayStates: async () => ({
          "thr-1": {
            prs: [{
              provider: "github",
              org: "pwrdrvr",
              repo: "PwrAgent",
              number: 42,
              url: "https://github.com/pwrdrvr/PwrAgent/pull/42",
              state: "open",
              lifecycleState: "open",
            }],
          },
        }),
      });
      vi.spyOn(service, "canonicalizePrs").mockImplementation((prs) => {
        callOrder.push("canonicalizePrs");
        return prs.map((pr) => ({ ...(pr as Record<string, unknown>), lifecycleState: "merged", state: "merged" }));
      });

      const hydrated = await service.hydrateFactoryLocalThreadSummaries(
        [{ id: "thr-1", source: "codex", title: "Wave 1", linkedDirectories: [{ path: "/repo" }] }],
        undefined,
      );

      expect(callOrder).toEqual(["loadPrStatusRegistry", "canonicalizePrs"]);
      expect(hydrated[0]?.prs?.[0]?.lifecycleState).toBe("merged");
    });

    it("resolves .pwragent/FACTORY.md semi_auto and enforce modes merged with profile-local autoContinueAfterMerge", async () => {
      resetAppServerServiceForTests();
      const projectKey = "directory:/Users/test/PwrAgnt";
      const service = appServerService as unknown as {
        resolveFactoryProject: (key: string) => Promise<{ path: string } | undefined>;
        factoryPolicyReader: {
          readDefaultBranchPolicy: (dir: string) => Promise<ReturnType<typeof parseFactoryPolicy>>;
        };
        readEffectiveFactoryContinuationPolicy: (key: string) => Promise<{
          autopilotMode: string;
          autoContinueAfterMerge: boolean;
        }>;
      };

      vi.spyOn(service, "resolveFactoryProject").mockResolvedValue({ path: "/Users/test/PwrAgnt" });
      const parsedEnforce = parseFactoryPolicy(
        "---\nautopilot:\n  mode: enforce\n---\nInstructions\n",
        { ref: "refs/remotes/origin/main", commitOid: "1".repeat(40), found: true },
      );
      vi.spyOn(service.factoryPolicyReader, "readDefaultBranchPolicy").mockResolvedValue(parsedEnforce);

      // Repo sets enforce, profile sets only autoContinueAfterMerge: true (autopilotMode unset).
      vi.spyOn(desktopSettingsModule, "getExistingDesktopConfigStore").mockReturnValue({
        read: () => ({
          projectPolicies: {
            [projectKey]: { autoContinueAfterMerge: true },
          },
        }),
      } as never);

      const enforceResult = await service.readEffectiveFactoryContinuationPolicy(projectKey);
      expect(enforceResult).toEqual({
        autopilotMode: "enforce",
        autoContinueAfterMerge: true,
      });

      // Profile explicitly clamping autopilotMode to "off" still caps repo "enforce".
      vi.spyOn(desktopSettingsModule, "getExistingDesktopConfigStore").mockReturnValue({
        read: () => ({
          projectPolicies: {
            [projectKey]: { autopilotMode: "off", autoContinueAfterMerge: true },
          },
        }),
      } as never);

      const clampedResult = await service.readEffectiveFactoryContinuationPolicy(projectKey);
      expect(clampedResult).toEqual({
        autopilotMode: "off",
        autoContinueAfterMerge: true,
      });
    });

    it("does not abort federated post-merge continuation when one remote peer is offline or lacks capabilities", async () => {
      resetAppServerServiceForTests();
      const projectKey = "directory:/Users/laptop/PwrAgnt";
      const refreshConnected = vi.fn(async () => undefined);
      const scheduleSpy = vi.fn();

      const service = appServerService as unknown as {
        recordFactoryMergedPullRequestStatus: (input: unknown) => Promise<void>;
        observeMergedPrForFactoryContinuation: (input: unknown) => Promise<void>;
        readFactoryFederatedThreads: () => Promise<Array<{
          id: string;
          source: "codex";
          federation: { ref: { target: { scope: "remote"; instanceId: string } } };
          prs: Array<{ url: string; number: number; lifecycleState: "open" | "merged" }>;
        }>>;
        readEffectiveFactoryContinuationPolicy: (key: string) => Promise<{
          autopilotMode: "semi_auto";
          autoContinueAfterMerge: boolean;
        }>;
        readFactoryLocalItems: (req: { projectKeys: string[] }) => Promise<FactoryLocalItem[]>;
        scheduleAutoEligibleContinuationDispatches: (items: readonly FactoryLocalItem[]) => void;
        handleFactoryMergedPullRequest: (input: {
          projectKey: string;
          prNumber: number;
          prUrl: string;
          source: "factory_merge";
        }) => Promise<void>;
      };

      vi.spyOn(service, "recordFactoryMergedPullRequestStatus").mockResolvedValue(undefined);
      vi.spyOn(service, "observeMergedPrForFactoryContinuation").mockResolvedValue(undefined);
      vi.spyOn(service, "readEffectiveFactoryContinuationPolicy").mockResolvedValue({
        autopilotMode: "semi_auto",
        autoContinueAfterMerge: true,
      });
      vi.spyOn(service, "scheduleAutoEligibleContinuationDispatches").mockImplementation(scheduleSpy);
      vi.spyOn(service, "readFactoryFederatedThreads").mockResolvedValue([
        {
          id: "offline-thr",
          source: "codex",
          federation: { ref: { target: { scope: "remote", instanceId: "offline-peer" } } },
          prs: [{ url: "https://github.com/pwrdrvr/PwrAgent/pull/88", number: 88, lifecycleState: "open" }],
        },
        {
          id: "connected-thr",
          source: "codex",
          federation: { ref: { target: { scope: "remote", instanceId: "m2-max" } } },
          prs: [{ url: "https://github.com/pwrdrvr/PwrAgent/pull/88", number: 88, lifecycleState: "open" }],
        },
      ]);
      vi.spyOn(service, "readFactoryLocalItems").mockResolvedValue([
        {
          ...makeLocalItem({
            threadId: "connected-thr",
            peer: { instanceId: "m2-max", instanceLabel: "M2 Max", status: "connected" },
            continuation: {
              status: "ready",
              trigger: "plan_steps",
              mergedPr: { prKey: "github.com/pwrdrvr/pwragent#88", prNumber: 88 },
              loopEnabled: false,
              waveCount: 0,
              autoEligible: true,
            },
          }),
        },
      ]);

      vi.spyOn(federationRuntimeModule, "getExistingDesktopFederationRuntime").mockReturnValue({
        connectedPeerTargets: () => [
          {
            target: { scope: "remote", instanceId: "m2-max" },
            label: "M2 Max",
            capabilities: ["thread_navigation"],
          },
        ],
        remoteBackend: () => ({
          refreshThreadPullRequests: refreshConnected,
        }),
      } as never);

      await expect(
        service.handleFactoryMergedPullRequest({
          projectKey,
          prNumber: 88,
          prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/88",
          source: "factory_merge",
        }),
      ).resolves.toBeUndefined();

      expect(refreshConnected).toHaveBeenCalledWith({ backend: "codex", threadId: "connected-thr" });
      expect(scheduleSpy).toHaveBeenCalledTimes(1);
    });

    it("retries viewer auto-continuation after transient thread_busy or RPC error and settles on dispatched", async () => {
      vi.useFakeTimers();
      resetAppServerServiceForTests();
      const service = appServerService as unknown as {
        controlFactoryThreadContinuation: (req: unknown) => Promise<{ ok: true; action: "dispatch"; status: string; waveCount: number }>;
        scheduleAutoEligibleContinuationDispatches: (items: readonly FactoryLocalItem[]) => void;
      };

      const item = makeLocalItem({
        threadId: "thr-retry",
        peer: { instanceId: "m2-max", instanceLabel: "M2 Max", status: "connected" },
        continuation: {
          status: "ready",
          trigger: "plan_steps",
          mergedPr: { prKey: "github.com/pwrdrvr/pwragent#91", prNumber: 91 },
          loopEnabled: false,
          waveCount: 0,
          autoEligible: true,
        },
      });

      const controlSpy = vi.spyOn(service, "controlFactoryThreadContinuation")
        .mockResolvedValueOnce({ ok: true, action: "dispatch", status: "thread_busy", waveCount: 0 })
        .mockRejectedValueOnce(new Error("RPC timeout"))
        .mockResolvedValueOnce({ ok: true, action: "dispatch", status: "dispatched", waveCount: 1 });

      // 1st attempt returns thread_busy -> enters retry_after backoff.
      service.scheduleAutoEligibleContinuationDispatches([item]);
      await vi.advanceTimersByTimeAsync(1);
      expect(controlSpy).toHaveBeenCalledTimes(1);

      // Immediate re-call during backoff is skipped.
      service.scheduleAutoEligibleContinuationDispatches([item]);
      await vi.advanceTimersByTimeAsync(1);
      expect(controlSpy).toHaveBeenCalledTimes(1);

      // After backoff elapses -> retries, hits RPC timeout -> enters retry_after backoff again.
      await vi.advanceTimersByTimeAsync(11_000);
      service.scheduleAutoEligibleContinuationDispatches([item]);
      await vi.advanceTimersByTimeAsync(1);
      expect(controlSpy).toHaveBeenCalledTimes(2);

      // After backoff elapses -> retries and succeeds ("dispatched") -> settled permanently.
      await vi.advanceTimersByTimeAsync(11_000);
      service.scheduleAutoEligibleContinuationDispatches([item]);
      await vi.advanceTimersByTimeAsync(1);
      expect(controlSpy).toHaveBeenCalledTimes(3);

      // Even after backoff elapses, settled PR never dispatches again.
      await vi.advanceTimersByTimeAsync(20_000);
      service.scheduleAutoEligibleContinuationDispatches([item]);
      await vi.advanceTimersByTimeAsync(1);
      expect(controlSpy).toHaveBeenCalledTimes(3);
    });
  });
});
