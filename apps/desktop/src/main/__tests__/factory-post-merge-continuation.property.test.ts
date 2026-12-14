import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  FEDERATION_BACKEND_CONTAINED_DECISIONS,
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
  FEDERATION_BACKEND_METHODS,
} from "@pwragent/federation/federation-backend-methods";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import {
  applyViewerContinuationPolicy,
  buildFactoryPostMergeContinuationPrompt,
  canDispatchContinuationForPr,
  canonicalContinuationPrKey,
  createEmptyThreadContinuationRecord,
  evaluateFactoryPostMergeContinuation,
  FACTORY_CONTINUATION_MAX_AUTO_DISPATCH_PER_SWEEP,
  FACTORY_CONTINUATION_MAX_HANDLED_PRS,
  FACTORY_CONTINUATION_STRANDED_MAX_AGE_MS,
  FACTORY_CONTINUATION_STRANDED_SCAN_LIMIT,
  recordContinuationHandledPr,
  selectLatestMergedContinuationPr,
  setContinuationLoopEnabled,
  setContinuationPausedUntil,
  summarizeThreadContinuationPlan,
  type FactoryThreadContinuationRecord,
} from "@pwragent/shared/factory-continuation";
import {
  remapPeerLocalItemsForViewer,
  validateFactoryRemoteControlContinuationRequest,
} from "../factory/factory-federation-peer";
import { collectFactoryLocalItems } from "../factory/factory-local-threads";
import { createFactoryPostMergeContinuationCoordinator } from "../factory/factory-post-merge-continuation";
import {
  FederationRemoteBackendClient,
  registerFederationBackendHandlers,
  type FederationBackendOperations,
} from "../federation/federation-backend-bridge";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";

const NOW = 1_795_000_000_000;
const HEAD_MERGED = "a".repeat(40);
const HEAD_NEW = "b".repeat(40);
const OWNER_PROJECT_KEY = "directory:/Users/m2max/repos/PwrAgnt";
const VIEWER_PROJECT_KEY = "directory:/Users/laptop/code/PwrAgnt";
const REPO_KEY = "github.com/pwrdrvr/pwragent";

function makeMergedPr(number: number, overrides: Partial<PrSummary> = {}): PrSummary {
  return {
    provider: "github",
    org: "pwrdrvr",
    repo: "PwrAgent",
    number,
    url: `https://github.com/pwrdrvr/PwrAgent/pull/${number}`,
    title: `Wave ${number} audit fixes`,
    state: "merged",
    lifecycleState: "merged",
    headSha: HEAD_MERGED,
    baseRefName: "main",
    mergedAt: NOW - 60_000,
    ...overrides,
  };
}

function makePlanTodo(
  threadId: string,
  items: Array<{ id: string; text: string; checked: boolean; prerequisite?: true }>,
  overrides: Partial<ThreadTodo> = {},
): ThreadTodo {
  return {
    id: `todo-${threadId}`,
    backend: "codex",
    threadId,
    key: "plan",
    kind: "reminder",
    status: "open",
    title: "Multi-wave audit plan",
    items,
    createdAt: NOW - 3_600_000,
    updatedAt: NOW - 60_000,
    ...overrides,
  };
}

function makeThread(
  threadId: string,
  overrides: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    id: threadId,
    source: "codex",
    title: `Long-running audit ${threadId}`,
    projectKey: OWNER_PROJECT_KEY,
    linkedDirectories: [
      {
        path: "/Users/m2max/repos/PwrAgnt",
        gitBranch: "feat/wave-1",
      },
    ],
    threadStatus: "idle",
    updatedAt: NOW - 60_000,
    createdAt: NOW - 3_600_000,
    gitWorkingState: {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 0,
      baseAheadCommitCount: 0,
      baseBranch: "main",
    },
    prs: [makeMergedPr(42)],
    ...overrides,
  } as NavigationThreadSummary;
}

describe("factory post-merge continuation state machine & properties", () => {
  it("enforces ledger idempotency, bounded size, and monotonic waveCount over random command sequences", () => {
    type Op =
      | { kind: "dispatch"; prNumber: number; automatic: boolean }
      | { kind: "dismiss"; prNumber: number }
      | { kind: "fail"; prNumber: number }
      | { kind: "set_loop"; enabled: boolean }
      | { kind: "pause"; offset: number }
      | { kind: "resume" };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("dispatch" as const),
        prNumber: fc.integer({ min: 1, max: 45 }),
        automatic: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("dismiss" as const),
        prNumber: fc.integer({ min: 1, max: 45 }),
      }),
      fc.record({
        kind: fc.constant("fail" as const),
        prNumber: fc.integer({ min: 1, max: 45 }),
      }),
      fc.record({
        kind: fc.constant("set_loop" as const),
        enabled: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("pause" as const),
        offset: fc.integer({ min: 1_000, max: 86_400_000 }),
      }),
      fc.constant({ kind: "resume" as const }),
    );

    // Use `size: "max"` so sequences cross FACTORY_CONTINUATION_MAX_HANDLED_PRS (32).
    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 60, size: "max" }), (ops) => {
        let record: FactoryThreadContinuationRecord = createEmptyThreadContinuationRecord("codex", "thr-prop", NOW);
        const dispatchedKeys = new Set<string>();
        let tick = NOW;

        for (const op of ops) {
          tick += 1000;
          const prevWaveCount = record.waveCount;

          if (op.kind === "set_loop") {
            record = setContinuationLoopEnabled(record, op.enabled, tick);
            expect(record.loopEnabled).toBe(op.enabled);
          } else if (op.kind === "pause") {
            record = setContinuationPausedUntil(record, tick + op.offset, tick);
            expect(record.pausedUntil).toBe(tick + op.offset);
          } else if (op.kind === "resume") {
            record = setContinuationPausedUntil(record, undefined, tick);
            expect(record.pausedUntil).toBeUndefined();
          } else {
            const prKey = `${REPO_KEY}#${op.prNumber}`;
            if (op.kind === "dispatch") {
              const gate = canDispatchContinuationForPr(record, prKey, { allowRetryFailed: !op.automatic });
              if (gate.allowed) {
                record = recordContinuationHandledPr(
                  record,
                  { prKey, prNumber: op.prNumber, status: "dispatched", at: tick },
                  tick,
                );
                dispatchedKeys.add(prKey);
                // Once dispatched, neither automatic nor manual may dispatch this PR again.
                expect(canDispatchContinuationForPr(record, prKey, { allowRetryFailed: false }).allowed).toBe(false);
                expect(canDispatchContinuationForPr(record, prKey, { allowRetryFailed: true }).allowed).toBe(false);
              }
            } else if (op.kind === "dismiss") {
              const prior = record.handledPrs.find((entry) => entry.prKey === prKey);
              if (!prior || prior.status === "failed") {
                record = recordContinuationHandledPr(
                  record,
                  { prKey, prNumber: op.prNumber, status: "dismissed", at: tick },
                  tick,
                );
                expect(canDispatchContinuationForPr(record, prKey, { allowRetryFailed: true }).allowed).toBe(false);
              }
            } else if (op.kind === "fail") {
              const prior = record.handledPrs.find((entry) => entry.prKey === prKey);
              if (!prior) {
                record = recordContinuationHandledPr(
                  record,
                  { prKey, prNumber: op.prNumber, status: "failed", at: tick, error: "transient error" },
                  tick,
                );
                // Failed blocks automatic retry while permitting manual retry.
                expect(canDispatchContinuationForPr(record, prKey, { allowRetryFailed: false })).toEqual({
                  allowed: false,
                  reason: "previously_failed",
                });
                expect(canDispatchContinuationForPr(record, prKey, { allowRetryFailed: true })).toEqual({
                  allowed: true,
                });
              }
            }
          }

          // Invariants after every transition.
          expect(record.handledPrs.length).toBeLessThanOrEqual(FACTORY_CONTINUATION_MAX_HANDLED_PRS);
          expect(record.waveCount).toBeGreaterThanOrEqual(prevWaveCount);
          expect(record.waveCount).toBeLessThanOrEqual(dispatchedKeys.size);
          const uniqueKeys = new Set(record.handledPrs.map((entry) => entry.prKey));
          expect(uniqueKeys.size).toBe(record.handledPrs.length);
        }
      }),
      { numRuns: 60 },
    );
  });

  it("canonicalizes PR keys identically across URL/org-repo/prKey shapes and picks latest merged PR order-independently", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 99999 }),
        fc.array(
          fc.record({
            number: fc.integer({ min: 1, max: 500 }),
            mergedAt: fc.integer({ min: NOW - 10_000_000, max: NOW }),
            lifecycleState: fc.constantFrom("open", "merged", "closed") as fc.Arbitrary<"open" | "merged" | "closed">,
          }),
          { minLength: 1, maxLength: 12 },
        ),
        (prNumber, prSpecs) => {
          const fromUrl = canonicalContinuationPrKey({ url: `https://github.com/PwrDrvr/PwrAgnt/pull/${prNumber}` });
          const fromParts = canonicalContinuationPrKey({ provider: "github", org: "PwrDrvr", repo: "PwrAgnt", number: prNumber });
          const fromKey = canonicalContinuationPrKey({ prKey: `GitHub.com/pwrdrvr/pwragnt#${prNumber}` });
          expect(fromUrl).toBe(`github.com/pwrdrvr/pwragnt#${prNumber}`);
          expect(fromParts).toBe(fromUrl);
          expect(fromKey).toBe(fromUrl);

          const prs: PrSummary[] = prSpecs.map((spec) => makeMergedPr(spec.number, {
            lifecycleState: spec.lifecycleState,
            state: spec.lifecycleState === "merged" ? "merged" : spec.lifecycleState === "closed" ? "closed" : "unknown",
            mergedAt: spec.lifecycleState === "merged" ? spec.mergedAt : undefined,
          }));
          const forward = selectLatestMergedContinuationPr(prs);
          const reversed = selectLatestMergedContinuationPr([...prs].reverse());
          expect(forward).toEqual(reversed);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("fails closed on open PRs, busy threads, dirty worktrees, stale merges, handoff-only todos, and paused/failed guards", () => {
    const mergedPr = selectLatestMergedContinuationPr([makeMergedPr(42)])!;
    const plan = summarizeThreadContinuationPlan([
      makePlanTodo("t1", [
        { id: "s1", text: "Wave 1", checked: true },
        { id: "s2", text: "Wave 2", checked: false },
      ]),
    ])!;

    fc.assert(
      fc.property(
        fc.record({
          hasOpenPr: fc.boolean(),
          agentRunning: fc.boolean(),
          reviewRunning: fc.boolean(),
          dirtyFiles: fc.integer({ min: 0, max: 3 }),
          ageMs: fc.integer({ min: 0, max: FACTORY_CONTINUATION_STRANDED_MAX_AGE_MS * 2 }),
          hasPlan: fc.boolean(),
          loopEnabled: fc.boolean(),
          paused: fc.boolean(),
          failed: fc.boolean(),
          autopilotMode: fc.constantFrom("off", "observe", "semi_auto", "enforce") as fc.Arbitrary<"off" | "observe" | "semi_auto" | "enforce">,
          autoContinueAfterMerge: fc.boolean(),
        }),
        (scenario) => {
          let record = createEmptyThreadContinuationRecord("codex", "t1", NOW);
          record = setContinuationLoopEnabled(record, scenario.loopEnabled, NOW);
          if (scenario.paused) {
            record = setContinuationPausedUntil(record, NOW + 60_000, NOW);
          }
          if (scenario.failed) {
            record = recordContinuationHandledPr(
              record,
              { prKey: mergedPr.prKey, prNumber: 42, status: "failed", at: NOW - 10_000, error: "offline" },
              NOW,
            );
          }

          const projection = evaluateFactoryPostMergeContinuation({
            mergedPr: { ...mergedPr, mergedAt: NOW - scenario.ageMs },
            hasOpenPr: scenario.hasOpenPr,
            agentRunning: scenario.agentRunning,
            reviewRunning: scenario.reviewRunning,
            headOid: HEAD_MERGED,
            git: { dirtyFiles: scenario.dirtyFiles, untrackedFiles: 0, unpushedCommits: 0 },
            plan: scenario.hasPlan ? plan : undefined,
            record,
            autopilotMode: scenario.autopilotMode,
            autoContinueAfterMerge: scenario.autoContinueAfterMerge,
            now: NOW,
          });

          const mustBeAbsent = scenario.hasOpenPr
            || scenario.agentRunning
            || scenario.reviewRunning
            || scenario.dirtyFiles > 0
            || scenario.ageMs > FACTORY_CONTINUATION_STRANDED_MAX_AGE_MS
            || (!scenario.hasPlan && !scenario.loopEnabled);

          if (mustBeAbsent) {
            expect(projection).toBeUndefined();
          } else {
            expect(projection).toBeDefined();
            const expectedAuto = !scenario.paused
              && !scenario.failed
              && (scenario.autopilotMode === "semi_auto" || scenario.autopilotMode === "enforce")
              && scenario.autoContinueAfterMerge;
            expect(projection!.autoEligible).toBe(expectedAuto);
            // Viewer policy may never override owner paused/failed guards.
            const withViewerAuto = applyViewerContinuationPolicy(projection!, {
              autopilotMode: "semi_auto",
              autoContinueAfterMerge: true,
            });
            if (scenario.paused || scenario.failed) {
              expect(withViewerAuto.autoEligible).toBe(false);
            } else {
              expect(withViewerAuto.autoEligible).toBe(true);
            }
          }
        },
      ),
      { numRuns: 100 },
    );

    // Handoff (`start_thread`) cards with unchecked steps belong to the new thread, not this one.
    const handoffOnly = summarizeThreadContinuationPlan([
      makePlanTodo(
        "t1",
        [{ id: "h1", text: "Other thread task", checked: false }],
        { key: "follow-up", kind: "handoff" },
      ),
    ]);
    expect(handoffOnly).toBeUndefined();
  });

  it("never double-dispatches when concurrent Factory merge, GitHub transition, and stranded sweep race for the same PR", async () => {
    const records = new Map<string, FactoryThreadContinuationRecord>();
    let releaseReply!: () => void;
    const replyStarted = new Promise<void>((resolve) => {
      releaseReply = resolve;
    });
    let resolveSubmit!: (value: { turnId: string }) => void;
    const submitTurn = vi.fn(async () => {
      releaseReply();
      return await new Promise<{ turnId: string }>((resolve) => {
        resolveSubmit = resolve;
      });
    });

    const thread = makeThread("thr-race", { prs: [makeMergedPr(77)] });
    const todo = makePlanTodo("thr-race", [
      { id: "s1", text: "Wave 1", checked: true },
      { id: "s2", text: "Wave 2: harden federation", checked: false },
    ]);

    const coordinator = createFactoryPostMergeContinuationCoordinator({
      listLocalThreads: () => [thread],
      listOpenThreadTodos: () => [todo],
      readContinuation: (backend, threadId) => records.get(`${backend}:${threadId}`),
      saveContinuation: (record) => {
        records.set(`${record.backend}:${record.threadId}`, record);
        return { changed: true, record };
      },
      hasActiveTurn: () => false,
      isLiveReviewRunning: () => false,
      readProjectPolicy: () => ({ autopilotMode: "semi_auto", autoContinueAfterMerge: true }),
      readWorktreeHead: () => ({ headOid: HEAD_MERGED, dirty: false }),
      submitThreadReply: submitTurn,
      now: () => NOW,
    });

    const mergedPrUrl = "https://github.com/pwrdrvr/PwrAgent/pull/77";
    const call1 = coordinator.observeMergedPullRequest({
      prNumber: 77,
      prUrl: mergedPrUrl,
      headSha: HEAD_MERGED,
      mergedAt: NOW - 1_000,
      source: "factory_merge",
    });
    await replyStarted;

    // Fire concurrent GitHub transition + manual dispatch + stranded sweep while call1 is in flight.
    const [res2, res3, res4] = await Promise.all([
      coordinator.observeMergedPullRequest({
        prNumber: 77,
        prUrl: mergedPrUrl,
        headSha: HEAD_MERGED,
        mergedAt: NOW - 1_000,
        source: "github_transition",
      }),
      coordinator.controlThreadContinuation({
        projectKey: OWNER_PROJECT_KEY,
        backend: "codex",
        threadId: "thr-race",
        action: "dispatch",
        prNumber: 77,
        prUrl: mergedPrUrl,
      }),
      coordinator.runStrandedContinuationSweep({ autoDispatch: true }),
    ]);

    expect(res2.dispatched).toBe(0);
    expect(res3.status).toBe("already_handled");
    expect(res4.dispatched).toBe(0);

    resolveSubmit({ turnId: "turn-wave-2" });
    const res1 = await call1;
    expect(res1.dispatched).toBe(1);
    expect(submitTurn).toHaveBeenCalledTimes(1);

    // Subsequent re-observations and stranded sweeps after completion still dispatch 0 turns.
    const afterSweep = await coordinator.runStrandedContinuationSweep({ autoDispatch: true });
    expect(afterSweep.eligible).toBe(0);
    expect(afterSweep.dispatched).toBe(0);
    expect(submitTurn).toHaveBeenCalledTimes(1);
    expect(records.get("codex:thr-race")?.waveCount).toBe(1);
  });

  it("bounds stranded-continuation sweeps and catches merges that happened while Factory was closed", async () => {
    const totalThreads = FACTORY_CONTINUATION_STRANDED_SCAN_LIMIT + 5;
    const threads = Array.from({ length: totalThreads }, (_, i) =>
      makeThread(`thr-${i + 1}`, {
        updatedAt: NOW - (i + 1) * 10_000,
        prs: [makeMergedPr(100 + i, { mergedAt: NOW - 3_600_000 })],
      }));
    const todosByThread = new Map(
      threads.map((thread) => [
        thread.id,
        [makePlanTodo(thread.id, [{ id: "next", text: "Next wave", checked: false }])],
      ]),
    );
    const records = new Map<string, FactoryThreadContinuationRecord>();
    const submitTurn = vi.fn(async () => ({ turnId: "turn-stranded" }));

    const coordinator = createFactoryPostMergeContinuationCoordinator({
      listLocalThreads: () => threads,
      listOpenThreadTodos: ({ threadId }) => todosByThread.get(threadId) ?? [],
      readContinuation: (backend, threadId) => records.get(`${backend}:${threadId}`),
      saveContinuation: (record) => {
        records.set(`${record.backend}:${record.threadId}`, record);
        return { changed: true, record };
      },
      hasActiveTurn: () => false,
      isLiveReviewRunning: () => false,
      readProjectPolicy: () => ({ autopilotMode: "semi_auto", autoContinueAfterMerge: true }),
      readWorktreeHead: () => ({ headOid: HEAD_MERGED, dirty: false }),
      submitThreadReply: submitTurn,
      now: () => NOW,
    });

    const firstSweep = await coordinator.runStrandedContinuationSweep({ autoDispatch: true });
    expect(firstSweep.scanned).toBe(FACTORY_CONTINUATION_STRANDED_SCAN_LIMIT);
    expect(firstSweep.dispatched).toBe(FACTORY_CONTINUATION_MAX_AUTO_DISPATCH_PER_SWEEP);
    expect(submitTurn).toHaveBeenCalledTimes(FACTORY_CONTINUATION_MAX_AUTO_DISPATCH_PER_SWEEP);

    // Second sweep picks up the next 3 without touching the already-dispatched 3.
    const secondSweep = await coordinator.runStrandedContinuationSweep({ autoDispatch: true });
    expect(secondSweep.dispatched).toBe(FACTORY_CONTINUATION_MAX_AUTO_DISPATCH_PER_SWEEP);
    expect(submitTurn).toHaveBeenCalledTimes(FACTORY_CONTINUATION_MAX_AUTO_DISPATCH_PER_SWEEP * 2);
  });

  it("maintains federated remote-owner parity, strict RPC validation, capability/containment policy, and exact-once remote dispatch", async () => {
    expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.controlFactoryThreadContinuation]).toBe("turn_control");
    expect(FEDERATION_BACKEND_CONTAINED_DECISIONS[FEDERATION_BACKEND_METHODS.controlFactoryThreadContinuation]).toBe("deny");

    // Validation rejects recursive routing and malformed inputs fail-closed.
    expect(() => validateFactoryRemoteControlContinuationRequest({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-1",
      action: "dispatch",
      instanceId: "nested-peer",
    })).toThrow(/recursive instanceId/i);
    expect(() => validateFactoryRemoteControlContinuationRequest({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-1",
      action: "set_loop",
    })).toThrow(/loopEnabled is required/i);
    expect(() => validateFactoryRemoteControlContinuationRequest({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-1",
      action: "dispatch",
      mergeCommitSha: "not-a-sha!",
    })).toThrow(/Invalid mergeCommitSha/i);

    // End-to-end Federation RPC parity test: owner (M2 Max) <-> viewer (Laptop).
    const ownerRecords = new Map<string, FactoryThreadContinuationRecord>();
    const ownerSubmit = vi.fn(async () => ({ turnId: "m2-turn-2" }));
    const ownerThread = makeThread("m2-thr-1", {
      prs: [makeMergedPr(88, { title: "Wave 1: shared contracts" })],
    });
    const ownerTodo = makePlanTodo("m2-thr-1", [
      { id: "w1", text: "Wave 1: shared contracts", checked: true },
      { id: "w2", text: "Wave 2: owner coordinator", checked: false },
      { id: "w3", text: "Wave 3: renderer drawer", checked: false },
    ]);

    const ownerCoordinator = createFactoryPostMergeContinuationCoordinator({
      listLocalThreads: () => [ownerThread],
      listOpenThreadTodos: () => [ownerTodo],
      readContinuation: (backend, threadId) => ownerRecords.get(`${backend}:${threadId}`),
      saveContinuation: (record) => {
        ownerRecords.set(`${record.backend}:${record.threadId}`, record);
        return { changed: true, record };
      },
      hasActiveTurn: () => false,
      isLiveReviewRunning: () => false,
      readProjectPolicy: () => ({ autopilotMode: "off", autoContinueAfterMerge: false }),
      readWorktreeHead: () => ({ headOid: HEAD_MERGED, dirty: false }),
      submitThreadReply: ownerSubmit,
      now: () => NOW,
    });

    const ownerLocalItems = await collectFactoryLocalItems(
      {
        listThreads: () => [ownerThread],
        hasActiveTurn: () => false,
        isLiveReviewRunning: () => false,
        iterateThreadReviews: () => [],
        readWorkflowRun: () => undefined,
        readContinuationRecord: (backend, threadId) => ownerRecords.get(`${backend}:${threadId}`),
        listOpenThreadTodos: () => [ownerTodo],
        readWorkflowLibrary: () => ({ workflows: [], snippets: [], assignments: {} }),
        readProjectAutopilotMode: () => "off",
        readProjectAutoContinueAfterMerge: () => false,
        projectLabel: () => "PwrAgnt",
        repositoryKey: () => REPO_KEY,
        readHeadOid: () => HEAD_MERGED,
        now: () => NOW,
      },
      [OWNER_PROJECT_KEY],
    );

    expect(ownerLocalItems).toHaveLength(1);
    expect(ownerLocalItems[0]!.continuation?.mergedPr.prNumber).toBe(88);
    expect(ownerLocalItems[0]!.continuation?.plan?.remainingSteps).toBe(2);
    expect(ownerLocalItems[0]!.disposition.lane).toBe("needs_you");
    expect(ownerLocalItems[0]!.disposition.reasonLine).toContain("PR #88 merged · Start next chunk");

    // Viewer remaps owner items and applies viewer Semi-auto continuation policy.
    const remapped = remapPeerLocalItemsForViewer({
      items: ownerLocalItems,
      instanceId: "m2-max",
      instanceLabel: "M2 Max",
      viewerProjectsByRepoKey: new Map([
        [REPO_KEY, { projectKey: VIEWER_PROJECT_KEY, projectLabel: "PwrAgnt" }],
      ]),
      viewerContinuationPolicyByRepoKey: new Map([
        [REPO_KEY, { autopilotMode: "semi_auto", autoContinueAfterMerge: true }],
      ]),
      now: NOW,
    });
    expect(remapped).toHaveLength(1);
    expect(remapped[0]!.projectKey).toBe(VIEWER_PROJECT_KEY);
    expect(remapped[0]!.ownerProjectKey).toBe(OWNER_PROJECT_KEY);
    expect(remapped[0]!.peer?.instanceId).toBe("m2-max");
    expect(remapped[0]!.continuation?.autoEligible).toBe(true);
    expect(remapped[0]!.disposition.auto).toBe(true);

    // Wire real FederationRouter + RPC client -> owner handler.
    const router = new FederationRouter({
      localInstanceId: "m2-max",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    const backendOps = {
      controlFactoryThreadContinuation: async (request) =>
        await ownerCoordinator.controlThreadContinuation(request),
    } as Partial<FederationBackendOperations> as FederationBackendOperations;
    registerFederationBackendHandlers({ router, backend: backendOps });

    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer-laptop",
      remoteInstanceId: "m2-max",
      sendEnvelope: (envelope) => {
        void router.routeEnvelope({ envelope, sourcePeerId: "viewer-laptop" });
      },
    });
    router.registerConnection({
      peerId: "viewer-laptop",
      capabilities: ["thread_navigation", "turn_control", "factory_federation_v1"],
      sendEnvelope: (envelope) => {
        rpc.receiveEnvelope(envelope);
      },
    });
    const remoteClient = new FederationRemoteBackendClient(rpc);

    const firstRemote = await remoteClient.controlFactoryThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "m2-thr-1",
      action: "dispatch",
      prKey: `${REPO_KEY}#88`,
      prNumber: 88,
      prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/88",
      automatic: true,
    });
    expect(firstRemote.status).toBe("dispatched");
    expect(firstRemote.turnId).toBe("m2-turn-2");
    expect(ownerSubmit).toHaveBeenCalledTimes(1);

    // Second call (e.g. duplicate viewer retry or peer reconnect) is strictly idempotent.
    const secondRemote = await remoteClient.controlFactoryThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "m2-thr-1",
      action: "dispatch",
      prKey: `${REPO_KEY}#88`,
      prNumber: 88,
      prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/88",
      automatic: true,
    });
    expect(secondRemote.status).toBe("already_handled");
    expect(ownerSubmit).toHaveBeenCalledTimes(1);

    // Verify continuation prompt includes branch sync guidance and unchecked steps.
    const prompt = buildFactoryPostMergeContinuationPrompt({
      mergedPr: ownerLocalItems[0]!.continuation!.mergedPr,
      plan: ownerLocalItems[0]!.continuation!.plan,
      baseBranch: "main",
      waveNumber: 2,
    });
    expect(prompt).toContain("PR #88");
    expect(prompt).toContain("origin/main");
    expect(prompt).toContain("Wave 2: owner coordinator");

    // Once HEAD moves with new unpushed commits for Wave 2, continuation disappears cleanly.
    const movedEval = evaluateFactoryPostMergeContinuation({
      mergedPr: selectLatestMergedContinuationPr([makeMergedPr(99)])!,
      hasOpenPr: false,
      agentRunning: false,
      reviewRunning: false,
      headOid: HEAD_NEW,
      git: { dirtyFiles: 0, untrackedFiles: 0, unpushedCommits: 1 },
      plan: ownerLocalItems[0]!.continuation!.plan,
      autopilotMode: "off",
      now: NOW,
    });
    expect(movedEval).toBeUndefined();
  });

  it("enforces attached merged-PR ownership, dirty-worktree/new-work, and age guards in controlThreadContinuation dispatch", async () => {
    const records = new Map<string, FactoryThreadContinuationRecord>();
    const submitThreadReply = vi.fn(async () => ({ turnId: "turn-guard" }));
    let thread = makeThread("thr-guard", {
      prs: [makeMergedPr(42, { headSha: HEAD_MERGED, mergedAt: NOW - 60_000 })],
    });
    let currentHeadOid = HEAD_MERGED;
    const planTodo = makePlanTodo("thr-guard", [
      { id: "s1", text: "Wave 2", checked: false },
    ]);

    const coordinator = createFactoryPostMergeContinuationCoordinator({
      listLocalThreads: () => [thread],
      listOpenThreadTodos: () => [planTodo],
      readContinuation: (b, id) => records.get(`${b}:${id}`),
      saveContinuation: (rec) => {
        records.set(`${rec.backend}:${rec.threadId}`, rec);
        return { changed: true, record: rec };
      },
      hasActiveTurn: () => false,
      isLiveReviewRunning: () => false,
      readProjectPolicy: () => ({ autopilotMode: "semi_auto", autoContinueAfterMerge: true }),
      readWorktreeHead: () => ({ headOid: currentHeadOid, dirty: false }),
      submitThreadReply,
      now: () => NOW,
    });

    // 1. Unrelated PR key not attached to the thread is rejected.
    const unrelated = await coordinator.controlThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-guard",
      action: "dispatch",
      prKey: `${REPO_KEY}#999`,
      prNumber: 999,
      automatic: true,
    });
    expect(unrelated.status).toBe("ineligible");
    expect(submitThreadReply).not.toHaveBeenCalled();

    // 2. Open (unmerged) PR key is rejected.
    thread = makeThread("thr-guard", {
      prs: [
        makeMergedPr(42),
        makeMergedPr(43, { state: "unknown", lifecycleState: "open", mergedAt: undefined }),
      ],
    });
    const unmerged = await coordinator.controlThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-guard",
      action: "dispatch",
      prKey: `${REPO_KEY}#43`,
      prNumber: 43,
      automatic: true,
    });
    expect(unmerged.status).toBe("ineligible");
    expect(submitThreadReply).not.toHaveBeenCalled();

    // 3. Dirty worktree blocks dispatch even when invoked directly via RPC.
    thread = makeThread("thr-guard", {
      prs: [makeMergedPr(42, { headSha: HEAD_MERGED })],
      gitWorkingState: {
        dirtyFiles: 1,
        dirtyAdditions: 5,
        dirtyDeletions: 0,
        untrackedFiles: 0,
        unpushedCommits: 0,
        baseAheadCommitCount: 0,
        baseBranch: "main",
      },
    });
    const dirtyResult = await coordinator.controlThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-guard",
      action: "dispatch",
      prKey: `${REPO_KEY}#42`,
      prNumber: 42,
      automatic: true,
    });
    expect(dirtyResult.status).toBe("ineligible");
    expect(submitThreadReply).not.toHaveBeenCalled();

    // 4. Moved HEAD + unpushed commits blocks dispatch.
    currentHeadOid = HEAD_NEW;
    thread = makeThread("thr-guard", {
      prs: [makeMergedPr(42, { headSha: HEAD_MERGED })],
      gitWorkingState: {
        dirtyFiles: 0,
        dirtyAdditions: 0,
        dirtyDeletions: 0,
        untrackedFiles: 0,
        unpushedCommits: 1,
        baseAheadCommitCount: 1,
        baseBranch: "main",
      },
    });
    const newWorkResult = await coordinator.controlThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-guard",
      action: "dispatch",
      prKey: `${REPO_KEY}#42`,
      prNumber: 42,
      automatic: true,
    });
    expect(newWorkResult.status).toBe("ineligible");
    expect(submitThreadReply).not.toHaveBeenCalled();

    // 5. Expired mergedAt (> maxAgeMs) blocks automatic dispatch.
    currentHeadOid = HEAD_MERGED;
    thread = makeThread("thr-guard", {
      prs: [makeMergedPr(42, { mergedAt: NOW - FACTORY_CONTINUATION_STRANDED_MAX_AGE_MS - 1_000 })],
    });
    const staleResult = await coordinator.controlThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-guard",
      action: "dispatch",
      prKey: `${REPO_KEY}#42`,
      prNumber: 42,
      automatic: true,
    });
    expect(staleResult.status).toBe("ineligible");
    expect(submitThreadReply).not.toHaveBeenCalled();
  });

  it("preserves concurrent record updates across await submitThreadReply and serializes per-thread dispatches across distinct PR keys", async () => {
    const records = new Map<string, FactoryThreadContinuationRecord>();
    let releaseSubmit!: () => void;
    const submitStarted = new Promise<void>((resolve) => {
      releaseSubmit = resolve;
    });
    let resolveSubmit!: (value: { turnId?: string }) => void;
    const submitThreadReply = vi.fn(
      () => new Promise<{ turnId?: string }>((resolve) => {
        releaseSubmit();
        resolveSubmit = resolve;
      }),
    );

    const thread = makeThread("thr-conc", {
      prs: [
        makeMergedPr(41, { mergedAt: NOW - 120_000 }),
        makeMergedPr(42, { mergedAt: NOW - 60_000 }),
      ],
    });
    const planTodo = makePlanTodo("thr-conc", [
      { id: "s1", text: "Next wave", checked: false },
    ]);

    const coordinator = createFactoryPostMergeContinuationCoordinator({
      listLocalThreads: () => [thread],
      listOpenThreadTodos: () => [planTodo],
      readContinuation: (b, id) => records.get(`${b}:${id}`),
      saveContinuation: (rec) => {
        records.set(`${rec.backend}:${rec.threadId}`, rec);
        return { changed: true, record: rec };
      },
      hasActiveTurn: () => false,
      isLiveReviewRunning: () => false,
      readProjectPolicy: () => ({ autopilotMode: "semi_auto", autoContinueAfterMerge: true }),
      submitThreadReply,
      now: () => NOW,
    });

    // Start dispatch for PR #42 and wait until submitThreadReply is in-flight.
    const firstDispatch = coordinator.controlThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-conc",
      action: "dispatch",
      prKey: `${REPO_KEY}#42`,
      prNumber: 42,
      automatic: true,
    });
    await submitStarted;

    // While PR #42 dispatch is in-flight:
    // (a) A concurrent dispatch for a DIFFERENT PR (#41) on the SAME thread must be rejected as thread_busy.
    const overlappingOtherPr = await coordinator.controlThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-conc",
      action: "dispatch",
      prKey: `${REPO_KEY}#41`,
      prNumber: 41,
      automatic: true,
    });
    expect(overlappingOtherPr.status).toBe("thread_busy");
    expect(submitThreadReply).toHaveBeenCalledTimes(1);

    // (b) A concurrent set_loop + pause saved while submitThreadReply is in-flight must NOT be lost.
    await coordinator.controlThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-conc",
      action: "set_loop",
      loopEnabled: true,
    });
    await coordinator.controlThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-conc",
      action: "pause",
      pauseDurationMs: 60_000,
    });

    resolveSubmit({ turnId: "turn-conc-1" });
    const settled = await firstDispatch;
    expect(settled.status).toBe("dispatched");
    expect(submitThreadReply).toHaveBeenCalledTimes(1);

    const saved = records.get("codex:thr-conc");
    expect(saved?.loopEnabled).toBe(true);
    expect(saved?.pausedUntil).toBe(NOW + 60_000);
    expect(saved?.waveCount).toBe(1);
    expect(saved?.handledPrs.some((entry) => entry.prKey === `${REPO_KEY}#42` && entry.status === "dispatched")).toBe(true);
  });
});
