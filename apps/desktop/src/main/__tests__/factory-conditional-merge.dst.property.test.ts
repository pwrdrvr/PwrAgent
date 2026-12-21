import { mergeEvidence } from "./helpers/factory-merge-evidence";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { FactoryAutopilotEngine, type FactoryAutopilotStore } from "@pwragent/owner-core/factory-autopilot-engine";
import type { ConditionalMergeObservation } from "@pwragent/owner-core/factory-conditional-merge";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type {
  FactoryObserveEntry,
  FactoryRun,
} from "@pwragent/shared/factory-autopilot";
import {
  createFactoryConditionalMergeCoordinator,
  type ConditionalMergeTurnEvent,
} from "../factory/factory-conditional-merge-coordinator";
import {
  createSimulatedClock,
  drainSchedulerUntil,
  dstRunCount,
} from "./helpers/dst-kit";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_SHA = "1".repeat(40);
const REPO = "northwind-labs/Aster";
const PROJECT_KEY = "directory:/example/aster";

function createMemoryAutopilotStore(): FactoryAutopilotStore {
  const runs = new Map<string, FactoryRun>();
  const observe: FactoryObserveEntry[] = [];
  const key = (projectKey: string, runId: string) => `${projectKey}\0${runId}`;
  return {
    readRun: (projectKey, runId) => {
      const found = runs.get(key(projectKey, runId));
      return found ? structuredClone(found) : undefined;
    },
    readRunBySource: (projectKey, sourceKey) => {
      const found = [...runs.values()].find((r) => r.projectKey === projectKey && r.sourceKey === sourceKey);
      return found ? structuredClone(found) : undefined;
    },
    listRuns: (projectKey, limit = 100) =>
      [...runs.values()].filter((r) => r.projectKey === projectKey).slice(0, limit).map((r) => structuredClone(r)),
    listRunsByPrNumber: (prNumber, limit = 100) =>
      [...runs.values()].filter((r) => r.prNumber === prNumber).slice(0, limit).map((r) => structuredClone(r)),
    listActiveConditionalMergeRuns: (limit = 100) =>
      [...runs.values()]
        .filter((r) =>
          r.conditionalMergeGate?.status === "waiting_turn"
          || r.conditionalMergeGate?.status === "waiting_review_and_ci",
        )
        .slice(0, limit)
        .map((r) => structuredClone(r)),
    saveRunAndObserveEntries: (_previousRevision, nextRun, newObserveEntries) => {
      runs.set(key(nextRun.projectKey, nextRun.id), structuredClone(nextRun));
      for (const entry of newObserveEntries) observe.push(structuredClone(entry));
    },
    listObserveEntries: (projectKey, sinceMs, limit = 200) =>
      observe.filter((e) => e.projectKey === projectKey && e.createdAt >= sinceMs).slice(0, limit),
    resolveObserveEntry: (projectKey, entryId, outcome) => {
      const entry = observe.find((e) => e.projectKey === projectKey && e.id === entryId);
      if (!entry) return undefined;
      Object.assign(entry, outcome);
      return structuredClone(entry);
    },
  };
}

interface WorldPrState {
  lifecycle: "open" | "closed" | "merged";
  draft: boolean;
  headOid: string;
  checksHeadOid?: string;
  checksState: "passed" | "failed" | "pending" | "absent" | "conflict";
  mergeableState: "clean" | "mergeable" | "unknown" | "conflicting" | "dirty";
  independentReviewCoversHead: boolean;
  openReviewBlockers: number;
  liveReviewRunning: boolean;
  handsOff: boolean;
  mergeHeld: boolean;
}

type DstOp =
  | { kind: "armPrimary"; useQueueEntry: boolean; preloadedPolicy: boolean }
  | { kind: "armSiblingOnSameThread" }
  | { kind: "rearmPrimaryWithNewGate"; onNewThread: boolean }
  | { kind: "turnStarted"; forPrimary: boolean }
  | { kind: "turnTerminal"; status: "completed" | "failed" | "archived"; forPrimary: boolean }
  | { kind: "prChecksPassed" }
  | { kind: "prHeadAdvanced" }
  | { kind: "prEvent" }
  | { kind: "reviewSettled"; coversHead: boolean; blockers: number }
  | { kind: "threadReviewSettled" }
  | { kind: "toggleGuard"; guard: "handsOff" | "mergeHeld"; value: boolean }
  | { kind: "clockJump"; deltaMs: number };

const dstOpArbitrary: fc.Arbitrary<DstOp> = fc.oneof(
  fc.record({
    kind: fc.constant("armSiblingOnSameThread" as const),
  }),
  fc.record({
    kind: fc.constant("rearmPrimaryWithNewGate" as const),
    onNewThread: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("turnStarted" as const),
    forPrimary: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("turnTerminal" as const),
    status: fc.constantFrom<"completed" | "failed" | "archived">("completed", "failed", "archived"),
    forPrimary: fc.boolean(),
  }),
  fc.constant({ kind: "prChecksPassed" as const }),
  fc.constant({ kind: "prHeadAdvanced" as const }),
  fc.constant({ kind: "prEvent" as const }),
  fc.record({
    kind: fc.constant("reviewSettled" as const),
    coversHead: fc.boolean(),
    blockers: fc.constantFrom(0, 1),
  }),
  fc.constant({ kind: "threadReviewSettled" as const }),
  fc.record({
    kind: fc.constant("toggleGuard" as const),
    guard: fc.constantFrom<"handsOff" | "mergeHeld">("handsOff", "mergeHeld"),
    value: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("clockJump" as const),
    deltaMs: fc.integer({ min: -30_000, max: 30_000 }),
  }),
);

describe("FactoryConditionalMergeCoordinator DST audit", () => {
  it("preserves gate ownership, merge soundness, and no-lost-wakeup invariants under arbitrary fc.scheduler interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.boolean(),
        fc.boolean(),
        fc.array(dstOpArbitrary, { minLength: 5, maxLength: 18 }),
        async (scheduler, useQueueEntry, preloadedPolicy, ops) => {
          const clock = createSimulatedClock();
          const store = createMemoryAutopilotStore();
          const engine = new FactoryAutopilotEngine(store, { now: clock.now });
          const policy = defaultFactoryPolicy({
            ref: "refs/remotes/origin/main",
            commitOid: BASE_SHA,
            found: true,
          });

          const prStates = new Map<number, WorldPrState>([
            [101, {
              lifecycle: "open",
              draft: false,
              headOid: HEAD_A,
              checksHeadOid: HEAD_A,
              checksState: "pending",
              mergeableState: "clean",
              independentReviewCoversHead: false,
              openReviewBlockers: 0,
              liveReviewRunning: false,
              handsOff: false,
              mergeHeld: false,
            }],
            [102, {
              lifecycle: "open",
              draft: false,
              headOid: HEAD_A,
              checksHeadOid: HEAD_A,
              checksState: "pending",
              mergeableState: "clean",
              independentReviewCoversHead: false,
              openReviewBlockers: 0,
              liveReviewRunning: false,
              handsOff: false,
              mergeHeld: false,
            }],
          ]);

          const mergeCallsByGate = new Map<string, number>();
          const mergeCallsByPr = new Map<number, Array<{ gateId: string; headOid: string }>>();
          const todoCallsByGate = new Map<string, number>();
          const initialClockMs = clock.now();
          let primaryRunId: string | undefined;
          let latestPrimaryGateId: string | undefined;
          const armedPrimaryGateIds: string[] = [];
          let latestPrimaryThreadId = "thread-1";
          let latestPrimaryTurnId = "turn-primary-1";
          let latestPrimaryQueueId: string | undefined = useQueueEntry ? "queue-primary-1" : undefined;
          let primaryQueueBound = !useQueueEntry;
          let primaryGateRevision = 1;
          let primaryTurnTerminal: ConditionalMergeTurnEvent["status"] | undefined;
          let todoCounter = 0;

          const coordinator = createFactoryConditionalMergeCoordinator(engine, {
            now: clock.now,
            readPolicy: async () =>
              scheduler.schedule(Promise.resolve(policy), "port:readPolicy"),
            readGuards: async (run) => {
              const st = prStates.get(run.prNumber ?? 101)!;
              return scheduler.schedule(
                Promise.resolve({
                  handsOff: st.handsOff,
                  mergeHeld: st.mergeHeld,
                  forgeAutomationPaused: false,
                }),
                `port:readGuards:${run.prNumber}`,
              );
            },
            readLiveObservation: async (gate, _run, turnOutcomeOverride): Promise<ConditionalMergeObservation> => {
              const st = prStates.get(gate.prNumber)!;
              const obs: ConditionalMergeObservation = {
                turnOutcome: turnOutcomeOverride ?? (gate.status === "waiting_review_and_ci" ? "completed" : "running"),
                lifecycle: st.lifecycle,
                draft: st.draft,
                headOid: st.headOid,
                checksHeadOid: st.checksHeadOid,
                checksState: st.checksState,
                mergeableState: st.mergeableState,
                independentReviewCoversHead: st.independentReviewCoversHead,
                openReviewBlockers: st.openReviewBlockers,
                ...mergeEvidence(st.headOid, BASE_SHA),
                liveReviewRunning: st.liveReviewRunning,
                assessmentImpact: "limited",
                riskBand: "low",
              };
              return scheduler.schedule(Promise.resolve(obs), `port:readLiveObs:${gate.prNumber}`);
            },
            triggerIndependentReview: async (gate, headOid) =>
              scheduler.schedule(Promise.resolve(true), `port:triggerReview:${gate.prNumber}:${headOid.slice(0, 6)}`),
            mergePullRequest: async (params) => {
              const run = engine.listRunsByPrNumber(params.prNumber, 5)[0];
              const activeGate = run?.conditionalMergeGate;
              // Catch illegal merges executed by a superseded gate after onTransition.
              expect(activeGate?.status).toBe("merging");
              const gateId = activeGate?.id ?? "unknown";
              mergeCallsByGate.set(gateId, (mergeCallsByGate.get(gateId) ?? 0) + 1);
              const list = mergeCallsByPr.get(params.prNumber) ?? [];
              list.push({ gateId, headOid: params.headOid });
              mergeCallsByPr.set(params.prNumber, list);

              const st = prStates.get(params.prNumber)!;
              return scheduler.schedule(
                Promise.resolve().then(() => {
                  st.lifecycle = "merged";
                  return { merged: true, summary: `Merged #${params.prNumber}` };
                }),
                `port:mergePr:${params.prNumber}`,
              );
            },
            raiseDecisionTodo: async (params) => {
              todoCallsByGate.set(params.gate.id, (todoCallsByGate.get(params.gate.id) ?? 0) + 1);
              return scheduler.schedule(
                Promise.resolve({ todoId: `todo-${++todoCounter}` }),
                `port:raiseTodo:${params.gate.prNumber}`,
              );
            },
            onTransition: async (transition) => {
              if (
                transition.run.prNumber === 101
                && transition.run.conditionalMergeGate?.status === "waiting_turn"
                && !armedPrimaryGateIds.includes(transition.run.conditionalMergeGate.id)
              ) {
                armedPrimaryGateIds.push(transition.run.conditionalMergeGate.id);
                latestPrimaryGateId = transition.run.conditionalMergeGate.id;
                primaryRunId = transition.run.id;
              }
              await scheduler.schedule(
                Promise.resolve(),
                `port:onTransition:${transition.run.prNumber}:${transition.run.conditionalMergeGate?.status ?? "none"}`,
              );
            },
          });

          const inflight: Promise<unknown>[] = [];
          const track = <T>(p: Promise<T>): Promise<T> => {
            inflight.push(p);
            return p;
          };

          try {
            // Arm primary gate on PR #101 (thread-1).
            const armPrimaryPromise = track(
              coordinator.armGate({
                projectKey: PROJECT_KEY,
                repository: REPO,
                prNumber: 101,
                prUrl: `https://github.com/${REPO}/pull/101`,
                method: "squash",
                requestedSkills: [],
                instructions: "Finish fix and merge when ready",
                initialHeadOid: HEAD_A,
                baseOid: BASE_SHA,
                threadRef: "local:codex:thread-1",
                threadBackend: "codex",
                threadId: latestPrimaryThreadId,
                ...(useQueueEntry
                  ? { queueEntryId: latestPrimaryQueueId }
                  : { turnId: latestPrimaryTurnId }),
                ...(preloadedPolicy ? { policy } : {}),
              }).then((res) => {
                primaryRunId = res.run.id;
                if (primaryGateRevision === 1) {
                  latestPrimaryGateId = res.gate.id;
                }
                return res;
              }),
            );

            // Schedule generated operations concurrently with armGate and with each other.
            let siblingArmed = false;
            const opTasks = ops.map((op, index) =>
              scheduler.schedule(Promise.resolve(), `op:${index}:${op.kind}`).then(async () => {
                switch (op.kind) {
                  case "armSiblingOnSameThread": {
                    if (siblingArmed) return;
                    siblingArmed = true;
                    await track(coordinator.armGate({
                      projectKey: PROJECT_KEY,
                      repository: REPO,
                      prNumber: 102,
                      prUrl: `https://github.com/${REPO}/pull/102`,
                      method: "squash",
                      requestedSkills: [],
                      instructions: "Sibling PR on same thread",
                      initialHeadOid: HEAD_A,
                      baseOid: BASE_SHA,
                      threadRef: "local:codex:thread-1",
                      threadBackend: "codex",
                      threadId: "thread-1",
                      turnId: "turn-sibling-1",
                      policy,
                    }));
                    break;
                  }
                  case "rearmPrimaryWithNewGate": {
                    if (prStates.get(101)!.lifecycle !== "open") return;
                    primaryGateRevision += 1;
                    latestPrimaryThreadId = op.onNewThread ? `thread-${primaryGateRevision}` : "thread-1";
                    latestPrimaryTurnId = `turn-primary-${primaryGateRevision}`;
                    latestPrimaryQueueId = undefined;
                    primaryQueueBound = true;
                    primaryTurnTerminal = undefined;
                    const res = await track(coordinator.armGate({
                      projectKey: PROJECT_KEY,
                      repository: REPO,
                      prNumber: 101,
                      prUrl: `https://github.com/${REPO}/pull/101`,
                      method: "squash",
                      requestedSkills: [],
                      instructions: `Re-armed gate rev ${primaryGateRevision}`,
                      initialHeadOid: prStates.get(101)!.headOid,
                      baseOid: BASE_SHA,
                      threadRef: `local:codex:${latestPrimaryThreadId}`,
                      threadBackend: "codex",
                      threadId: latestPrimaryThreadId,
                      turnId: latestPrimaryTurnId,
                    }));
                    primaryRunId = res.run.id;
                    latestPrimaryGateId = res.gate.id;
                    break;
                  }
                  case "turnStarted": {
                    if (op.forPrimary && latestPrimaryQueueId) {
                      primaryQueueBound = true;
                      await track(coordinator.observeTurnEvent({
                        backend: "codex",
                        threadId: latestPrimaryThreadId,
                        queueEntryId: latestPrimaryQueueId,
                        turnId: latestPrimaryTurnId,
                        status: "started",
                      }));
                    } else if (!op.forPrimary) {
                      await track(coordinator.observeTurnEvent({
                        backend: "codex",
                        threadId: "thread-1",
                        turnId: "turn-sibling-1",
                        status: "started",
                      }));
                    }
                    break;
                  }
                  case "turnTerminal": {
                    if (op.forPrimary) {
                      if (primaryTurnTerminal === undefined) {
                        primaryTurnTerminal = op.status;
                      }
                      // Match production forwardBackendNotificationToConditionalMerge:
                      // turn/* notifications carry turnId only (never queueEntryId).
                      await track(coordinator.observeTurnEvent({
                        backend: "codex",
                        threadId: latestPrimaryThreadId,
                        turnId: latestPrimaryTurnId,
                        status: op.status,
                      }));
                    } else {
                      await track(coordinator.observeTurnEvent({
                        backend: "codex",
                        threadId: "thread-1",
                        turnId: "turn-sibling-1",
                        status: op.status,
                      }));
                    }
                    break;
                  }
                  case "prChecksPassed": {
                    const st = prStates.get(101)!;
                    st.checksHeadOid = st.headOid;
                    st.checksState = "passed";
                    await track(coordinator.observePrEvent({ prNumber: 101, repository: REPO }));
                    break;
                  }
                  case "prHeadAdvanced": {
                    const st = prStates.get(101)!;
                    st.headOid = st.headOid === HEAD_A ? HEAD_B : HEAD_A;
                    st.checksState = "pending";
                    st.independentReviewCoversHead = false;
                    await track(coordinator.observePrEvent({ prNumber: 101, repository: REPO }));
                    break;
                  }
                  case "prEvent": {
                    await track(coordinator.observePrEvent({ prNumber: 101, repository: REPO }));
                    break;
                  }
                  case "reviewSettled": {
                    const st = prStates.get(101)!;
                    st.independentReviewCoversHead = op.coversHead;
                    st.openReviewBlockers = op.blockers;
                    st.liveReviewRunning = false;
                    await track(coordinator.observeReviewSettled({ projectKey: PROJECT_KEY, prNumber: 101 }));
                    break;
                  }
                  case "threadReviewSettled": {
                    await track(coordinator.observeThreadReviewSettled!({
                      backend: "codex",
                      threadId: latestPrimaryThreadId,
                    }));
                    break;
                  }
                  case "toggleGuard": {
                    const st = prStates.get(101)!;
                    st[op.guard] = op.value;
                    await track(coordinator.observePrEvent({ prNumber: 101, repository: REPO }));
                    break;
                  }
                  case "clockJump": {
                    // Keep cumulative forward drift within the 60s buffered-turn TTL
                    // while still exercising backward jumps and forward jitter.
                    const maxForwardMs = initialClockMs + 45_000;
                    const minBackwardMs = initialClockMs - 60_000;
                    const nextMs = Math.max(minBackwardMs, Math.min(maxForwardMs, clock.now() + op.deltaMs));
                    clock.set(nextMs);
                    break;
                  }
                }
              }),
            );

            let settled = false;
            const batch = [armPrimaryPromise, ...opTasks];
            void Promise.allSettled(batch).then(() => { settled = true; });
            await drainSchedulerUntil(scheduler, () => settled, 1200);
            await Promise.all(batch);
            await Promise.all(inflight);

            // Invariant 1: Every gate merges at most once and raises at most one decision card.
            for (const count of mergeCallsByGate.values()) {
              expect(count).toBeLessThanOrEqual(1);
            }
            for (const count of todoCallsByGate.values()) {
              expect(count).toBeLessThanOrEqual(1);
            }

            // Invariant 2: A superseded primary gate must never overwrite the latest gate's ID.
            if (primaryRunId && latestPrimaryGateId) {
              const finalRun = engine.readRun(PROJECT_KEY, primaryRunId);
              expect(finalRun?.conditionalMergeGate?.id).toBe(latestPrimaryGateId);

              // Invariant 3 (No lost turn-terminal wakeup):
              // If the latest primary gate's turn already reached a terminal event
              // (and for queue-entry gates, either started bound its turnId or the
              // thread was archived), after all work drains the gate MUST NOT still
              // be stranded in `waiting_turn`!
              const primaryTerminalLinkable =
                primaryTurnTerminal !== undefined
                && (primaryTurnTerminal === "archived" || primaryQueueBound);
              if (primaryTerminalLinkable) {
                expect(finalRun?.conditionalMergeGate?.status).not.toBe("waiting_turn");
              }

              // Invariant 4 (No lost PR/review wakeup across waiting_turn -> waiting_review_and_ci):
              // If the latest primary gate's turn completed cleanly AND PR #101 is still open
              // with green CI at head, settled independent review with 0 blockers, clean
              // mergeability, and no guards, the gate MUST have merged instead of stranding
              // in `waiting_review_and_ci`!
              const pr101 = prStates.get(101)!;
              const fullyReady =
                primaryTurnTerminal === "completed"
                && primaryQueueBound
                && pr101.lifecycle === "open"
                && !pr101.draft
                && pr101.checksHeadOid === pr101.headOid
                && pr101.checksState === "passed"
                && pr101.independentReviewCoversHead
                && pr101.openReviewBlockers === 0
                && !pr101.liveReviewRunning
                && pr101.mergeableState === "clean"
                && !pr101.handsOff
                && !pr101.mergeHeld;
              if (fullyReady) {
                expect(finalRun?.conditionalMergeGate?.status).not.toBe("waiting_review_and_ci");
              }
            }

            // Invariant 5: Every merge call on PR #101 must belong to the latest active gate.
            // (If PR #101 merged under gate G, no subsequent re-arm happens while merged.)
            if (latestPrimaryGateId) {
              for (const call of mergeCallsByPr.get(101) ?? []) {
                expect(call.gateId).toBe(latestPrimaryGateId);
              }
            }
          } finally {
            clock.restore();
          }
        },
      ),
      { numRuns: dstRunCount(40) },
    );
  });

  it("replays a turn-completed event buffered while armGate awaits readPolicy even when another gate is tracked on the same thread", async () => {
    // Shrunk counterexample caught by DST on unmodified main (seed -655163667):
    // PR #102 is already tracked on thread-1, so observeTurnEvent previously skipped
    // bufferRecentTurnEvent while PR #101's armGate was awaiting readPolicy.
    const clock = createSimulatedClock();
    try {
      const store = createMemoryAutopilotStore();
      const engine = new FactoryAutopilotEngine(store, { now: clock.now });
      const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });

      let releasePrimaryPolicy!: () => void;
      const primaryPolicyGate = new Promise<void>((resolve) => { releasePrimaryPolicy = resolve; });

      const coordinator = createFactoryConditionalMergeCoordinator(engine, {
        now: clock.now,
        readPolicy: async () => {
          await primaryPolicyGate;
          return policy;
        },
        readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
        readLiveObservation: async (_gate, _run, turnOutcomeOverride) => ({
          turnOutcome: turnOutcomeOverride ?? "running",
          lifecycle: "open",
          draft: false,
          headOid: HEAD_A,
          checksHeadOid: HEAD_A,
          checksState: "pending",
          mergeableState: "clean",
          independentReviewCoversHead: false,
          openReviewBlockers: 0,
          ...mergeEvidence(HEAD_A, BASE_SHA),
          assessmentImpact: "limited",
          riskBand: "low",
        }),
        mergePullRequest: async () => ({ merged: true, summary: "merged" }),
        raiseDecisionTodo: async () => ({ todoId: "todo-1" }),
      });

      // Track sibling PR #102 on thread-1 first (preloaded policy avoids gate).
      await coordinator.armGate({
        projectKey: PROJECT_KEY,
        repository: REPO,
        prNumber: 102,
        prUrl: `https://github.com/${REPO}/pull/102`,
        method: "squash",
        requestedSkills: [],
        instructions: "Sibling PR",
        initialHeadOid: HEAD_A,
        baseOid: BASE_SHA,
        threadRef: "local:codex:thread-1",
        threadBackend: "codex",
        threadId: "thread-1",
        turnId: "turn-sibling",
        policy,
      });

      // Start arming PR #101 on the same thread; it suspends on readPolicy.
      const armPrimary = coordinator.armGate({
        projectKey: PROJECT_KEY,
        repository: REPO,
        prNumber: 101,
        prUrl: `https://github.com/${REPO}/pull/101`,
        method: "squash",
        requestedSkills: [],
        instructions: "Primary PR",
        initialHeadOid: HEAD_A,
        baseOid: BASE_SHA,
        threadRef: "local:codex:thread-1",
        threadBackend: "codex",
        threadId: "thread-1",
        turnId: "turn-primary",
      });

      // Turn finishes while PR #101 is still awaiting readPolicy.
      await coordinator.observeTurnEvent({
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-primary",
        status: "completed",
      });

      releasePrimaryPolicy();
      const { gate } = await armPrimary;
      expect(gate.status).toBe("waiting_review_and_ci");
    } finally {
      clock.restore();
    }
  });

  it("does not lose a PR-green wakeup arriving while evaluateGate is transitioning from waiting_turn to waiting_review_and_ci", async () => {
    const clock = createSimulatedClock();
    try {
      const store = createMemoryAutopilotStore();
      const engine = new FactoryAutopilotEngine(store, { now: clock.now });
      const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });

      let checksState: "pending" | "passed" = "pending";
      let obsCalls = 0;
      let releaseFirstObs!: () => void;
      const firstObsGate = new Promise<void>((resolve) => { releaseFirstObs = resolve; });
      let firstObsEntered!: () => void;
      const firstObsReady = new Promise<void>((resolve) => { firstObsEntered = resolve; });
      let mergeCalls = 0;

      const coordinator = createFactoryConditionalMergeCoordinator(engine, {
        now: clock.now,
        readPolicy: async () => policy,
        readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
        readLiveObservation: async (gate, _run, turnOutcomeOverride) => {
          obsCalls += 1;
          if (obsCalls === 1) {
            firstObsEntered();
            await firstObsGate;
            return {
              turnOutcome: turnOutcomeOverride ?? "completed",
              lifecycle: "open",
              draft: false,
              headOid: HEAD_A,
              checksHeadOid: HEAD_A,
              checksState: "pending",
              mergeableState: "clean",
              independentReviewCoversHead: true,
              openReviewBlockers: 0,
              ...mergeEvidence(HEAD_A, BASE_SHA),
              assessmentImpact: "limited",
              riskBand: "low",
            };
          }
          return {
            turnOutcome: turnOutcomeOverride ?? (gate.status === "waiting_review_and_ci" ? "completed" : "running"),
            lifecycle: "open",
            draft: false,
            headOid: HEAD_A,
            checksHeadOid: HEAD_A,
            checksState,
            mergeableState: "clean",
            independentReviewCoversHead: true,
            openReviewBlockers: 0,
            ...mergeEvidence(HEAD_A, BASE_SHA),
            assessmentImpact: "limited",
            riskBand: "low",
          };
        },
        mergePullRequest: async () => {
          mergeCalls += 1;
          return { merged: true, summary: "merged" };
        },
        raiseDecisionTodo: async () => ({ todoId: "todo-1" }),
      });

      const { run } = await coordinator.armGate({
        projectKey: PROJECT_KEY,
        repository: REPO,
        prNumber: 101,
        prUrl: `https://github.com/${REPO}/pull/101`,
        method: "squash",
        requestedSkills: [],
        instructions: "Merge once green",
        initialHeadOid: HEAD_A,
        baseOid: BASE_SHA,
        threadRef: "local:codex:thread-1",
        threadBackend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        policy,
      });

      const turnCompleted = coordinator.observeTurnEvent({
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        status: "completed",
      });
      await firstObsReady;

      // CI turns green while Pass 0 is still awaiting its stale "pending" observation
      // and gate.status in engine is still "waiting_turn".
      checksState = "passed";
      await coordinator.observePrEvent({ prNumber: 101, repository: REPO });

      releaseFirstObs();
      await turnCompleted;

      expect(mergeCalls).toBe(1);
      expect(engine.readRun(PROJECT_KEY, run.id)?.conditionalMergeGate?.status).toBe("merged");
    } finally {
      clock.restore();
    }
  });

  it("fences a stale evaluateGate from overwriting or merging under a re-armed gate", async () => {
    const clock = createSimulatedClock();
    try {
      const store = createMemoryAutopilotStore();
      const engine = new FactoryAutopilotEngine(store, { now: clock.now });
      const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });

      let releaseStaleObs!: () => void;
      const staleObsGate = new Promise<void>((resolve) => { releaseStaleObs = resolve; });
      let staleObsEntered!: () => void;
      const staleObsReady = new Promise<void>((resolve) => { staleObsEntered = resolve; });
      let mergeCalls = 0;

      const coordinator = createFactoryConditionalMergeCoordinator(engine, {
        now: clock.now,
        readPolicy: async () => policy,
        readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
        readLiveObservation: async (gate, _run, turnOutcomeOverride) => {
          if (gate.turnId === "turn-1") {
            staleObsEntered();
            await staleObsGate;
          }
          return {
            turnOutcome: turnOutcomeOverride ?? "completed",
            lifecycle: "open",
            draft: false,
            headOid: HEAD_A,
            checksHeadOid: HEAD_A,
            checksState: "passed",
            mergeableState: "clean",
            independentReviewCoversHead: true,
            openReviewBlockers: 0,
            ...mergeEvidence(HEAD_A, BASE_SHA),
            assessmentImpact: "limited",
            riskBand: "low",
          };
        },
        mergePullRequest: async () => {
          mergeCalls += 1;
          return { merged: true, summary: "merged" };
        },
        raiseDecisionTodo: async () => ({ todoId: "todo-1" }),
      });

      const first = await coordinator.armGate({
        projectKey: PROJECT_KEY,
        repository: REPO,
        prNumber: 101,
        prUrl: `https://github.com/${REPO}/pull/101`,
        method: "squash",
        requestedSkills: [],
        instructions: "Old gate",
        initialHeadOid: HEAD_A,
        baseOid: BASE_SHA,
        threadRef: "local:codex:thread-1",
        threadBackend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        policy,
      });

      const staleEval = coordinator.observeTurnEvent({
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        status: "completed",
      });
      await staleObsReady;

      // Re-arm PR #101 with a brand-new gate on thread-2 while the stale evaluation is awaiting.
      const second = await coordinator.armGate({
        projectKey: PROJECT_KEY,
        repository: REPO,
        prNumber: 101,
        prUrl: `https://github.com/${REPO}/pull/101`,
        method: "squash",
        requestedSkills: [],
        instructions: "New gate",
        initialHeadOid: HEAD_B,
        baseOid: BASE_SHA,
        threadRef: "local:codex:thread-2",
        threadBackend: "codex",
        threadId: "thread-2",
        turnId: "turn-2",
        policy,
      });
      expect(second.gate.id).not.toBe(first.gate.id);

      releaseStaleObs();
      await staleEval;

      expect(mergeCalls).toBe(0);
      const current = engine.readRun(PROJECT_KEY, second.run.id)?.conditionalMergeGate;
      expect(current?.id).toBe(second.gate.id);
      expect(current?.status).toBe("waiting_turn");
    } finally {
      clock.restore();
    }
  });

  it("prevents a slower armGate readPolicy from overwriting a newer armGate for the same PR", async () => {
    const clock = createSimulatedClock();
    try {
      const store = createMemoryAutopilotStore();
      const engine = new FactoryAutopilotEngine(store, { now: clock.now });
      const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });

      let policyCalls = 0;
      let releaseFirstPolicy!: () => void;
      const firstPolicyGate = new Promise<void>((resolve) => { releaseFirstPolicy = resolve; });

      const coordinator = createFactoryConditionalMergeCoordinator(engine, {
        now: clock.now,
        readPolicy: async () => {
          policyCalls += 1;
          if (policyCalls === 1) {
            await firstPolicyGate;
          }
          return policy;
        },
        readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
        readLiveObservation: async () => ({ lifecycle: "open" }),
        mergePullRequest: async () => ({ merged: true, summary: "merged" }),
        raiseDecisionTodo: async () => ({ todoId: "todo-1" }),
      });

      const slowFirst = coordinator.armGate({
        projectKey: PROJECT_KEY,
        repository: REPO,
        prNumber: 101,
        prUrl: `https://github.com/${REPO}/pull/101`,
        method: "squash",
        requestedSkills: [],
        instructions: "First slow arm",
        initialHeadOid: HEAD_A,
        baseOid: BASE_SHA,
        threadRef: "local:codex:thread-1",
        threadBackend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
      });

      const fastSecond = await coordinator.armGate({
        projectKey: PROJECT_KEY,
        repository: REPO,
        prNumber: 101,
        prUrl: `https://github.com/${REPO}/pull/101`,
        method: "squash",
        requestedSkills: [],
        instructions: "Second newer arm",
        initialHeadOid: HEAD_B,
        baseOid: BASE_SHA,
        threadRef: "local:codex:thread-2",
        threadBackend: "codex",
        threadId: "thread-2",
        turnId: "turn-2",
      });

      releaseFirstPolicy();
      await slowFirst;

      const current = engine.readRun(PROJECT_KEY, fastSecond.run.id)?.conditionalMergeGate;
      expect(current?.id).toBe(fastSecond.gate.id);
      expect(current?.turnId).toBe("turn-2");
    } finally {
      clock.restore();
    }
  });

  it("drains pendingReeval across MAX_REEVAL_PASSES (17+ overlapping PR/review events)", async () => {
    const clock = createSimulatedClock();
    try {
      const store = createMemoryAutopilotStore();
      const engine = new FactoryAutopilotEngine(store, { now: clock.now });
      const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });

      const TOTAL_PENDING_PASSES = 17; // Crosses MAX_REEVAL_PASSES (16) to exercise post-loop follow-up drain.
      let obsPass = 0;
      let mergeCalls = 0;
      const passGates: Array<() => void> = [];

      const coordinator = createFactoryConditionalMergeCoordinator(engine, {
        now: clock.now,
        readPolicy: async () => policy,
        readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
        readLiveObservation: async () => {
          obsPass += 1;
          const passNum = obsPass;
          if (passNum <= TOTAL_PENDING_PASSES) {
            await new Promise<void>((resolve) => {
              passGates.push(resolve);
            });
          }
          // First pass 18 (after post-loop follow-up continuation) sees checksState === "passed".
          return {
            turnOutcome: "completed",
            lifecycle: "open",
            draft: false,
            headOid: HEAD_A,
            checksHeadOid: HEAD_A,
            checksState: passNum > TOTAL_PENDING_PASSES ? "passed" : "pending",
            mergeableState: "clean",
            independentReviewCoversHead: true,
            openReviewBlockers: 0,
            ...mergeEvidence(HEAD_A, BASE_SHA),
            assessmentImpact: "limited",
            riskBand: "low",
          };
        },
        mergePullRequest: async () => {
          mergeCalls += 1;
          return { merged: true, summary: "merged" };
        },
        raiseDecisionTodo: async () => ({ todoId: "todo-1" }),
      });

      const { run } = await coordinator.armGate({
        projectKey: PROJECT_KEY,
        repository: REPO,
        prNumber: 101,
        prUrl: `https://github.com/${REPO}/pull/101`,
        method: "squash",
        requestedSkills: [],
        instructions: "Burst CI events across MAX_REEVAL_PASSES",
        initialHeadOid: HEAD_A,
        baseOid: BASE_SHA,
        threadRef: "local:codex:thread-1",
        threadBackend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        policy,
      });

      const initialEval = coordinator.observeTurnEvent({
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        status: "completed",
      });

      // Release 17 consecutive pending passes while queueing a fresh PR event during each pass.
      for (let i = 0; i < TOTAL_PENDING_PASSES; i += 1) {
        for (let spin = 0; spin < 50 && passGates.length <= i; spin += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (passGates.length <= i) break;
        await coordinator.observePrEvent({ prNumber: 101, repository: REPO });
        passGates[i]!();
      }

      await initialEval;
      expect(obsPass).toBe(TOTAL_PENDING_PASSES + 2); // Green observation plus final revalidation.
      expect(mergeCalls).toBe(1);
      expect(engine.readRun(PROJECT_KEY, run.id)?.conditionalMergeGate?.status).toBe("merged");
    } finally {
      clock.restore();
    }
  });

  it("fences mergePullRequest when a gate is superseded while awaiting saveGate onTransition", async () => {
    const clock = createSimulatedClock();
    try {
      const store = createMemoryAutopilotStore();
      const engine = new FactoryAutopilotEngine(store, { now: clock.now });
      const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });

      let releaseMergingTransition!: () => void;
      const mergingTransitionGate = new Promise<void>((resolve) => { releaseMergingTransition = resolve; });
      let mergingTransitionEntered!: () => void;
      const mergingTransitionReady = new Promise<void>((resolve) => { mergingTransitionEntered = resolve; });
      let mergeCalls = 0;

      const coordinator = createFactoryConditionalMergeCoordinator(engine, {
        now: clock.now,
        readPolicy: async () => policy,
        readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
        readLiveObservation: async (_gate, _run, turnOutcomeOverride) => ({
          turnOutcome: turnOutcomeOverride ?? "completed",
          lifecycle: "open",
          draft: false,
          headOid: HEAD_A,
          checksHeadOid: HEAD_A,
          checksState: "passed",
          mergeableState: "clean",
          independentReviewCoversHead: true,
          openReviewBlockers: 0,
          ...mergeEvidence(HEAD_A, BASE_SHA),
          assessmentImpact: "limited",
          riskBand: "low",
        }),
        mergePullRequest: async () => {
          mergeCalls += 1;
          return { merged: true, summary: "merged" };
        },
        raiseDecisionTodo: async () => ({ todoId: "todo-1" }),
        onTransition: async (transition) => {
          if (transition.run.conditionalMergeGate?.status === "merging") {
            mergingTransitionEntered();
            await mergingTransitionGate;
          }
        },
      });

      await coordinator.armGate({
        projectKey: PROJECT_KEY,
        repository: REPO,
        prNumber: 101,
        prUrl: `https://github.com/${REPO}/pull/101`,
        method: "squash",
        requestedSkills: [],
        instructions: "Gate 1",
        initialHeadOid: HEAD_A,
        baseOid: BASE_SHA,
        threadRef: "local:codex:thread-1",
        threadBackend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        policy,
      });

      const eval1 = coordinator.observeTurnEvent({
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        status: "completed",
      });
      await mergingTransitionReady;

      // Supersede Gate 1 with Gate 2 while Gate 1 is awaiting saveGate's onTransition("merging").
      const second = await coordinator.armGate({
        projectKey: PROJECT_KEY,
        repository: REPO,
        prNumber: 101,
        prUrl: `https://github.com/${REPO}/pull/101`,
        method: "squash",
        requestedSkills: [],
        instructions: "Gate 2",
        initialHeadOid: HEAD_B,
        baseOid: BASE_SHA,
        threadRef: "local:codex:thread-2",
        threadBackend: "codex",
        threadId: "thread-2",
        turnId: "turn-2",
        policy,
      });

      releaseMergingTransition();
      await eval1;

      expect(mergeCalls).toBe(0);
      const current = engine.readRun(PROJECT_KEY, second.run.id)?.conditionalMergeGate;
      expect(current?.id).toBe(second.gate.id);
      expect(current?.status).toBe("waiting_turn");
    } finally {
      clock.restore();
    }
  });

  it("does not fall through when a superseded armGate resolves readPolicy before the newer armGate finishes readPolicy", async () => {
    const clock = createSimulatedClock();
    try {
      const store = createMemoryAutopilotStore();
      const engine = new FactoryAutopilotEngine(store, { now: clock.now });
      const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });

      let policyCalls = 0;
      let releaseFirstPolicy!: () => void;
      const firstPolicyGate = new Promise<void>((resolve) => { releaseFirstPolicy = resolve; });
      let releaseSecondPolicy!: () => void;
      const secondPolicyGate = new Promise<void>((resolve) => { releaseSecondPolicy = resolve; });
      let mergeCalls = 0;

      const coordinator = createFactoryConditionalMergeCoordinator(engine, {
        now: clock.now,
        readPolicy: async () => {
          policyCalls += 1;
          if (policyCalls === 1) await firstPolicyGate;
          else await secondPolicyGate;
          return policy;
        },
        readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
        readLiveObservation: async (_gate, _run, turnOutcomeOverride) => ({
          turnOutcome: turnOutcomeOverride ?? "completed",
          lifecycle: "open",
          draft: false,
          headOid: HEAD_A,
          checksHeadOid: HEAD_A,
          checksState: "passed",
          mergeableState: "clean",
          independentReviewCoversHead: true,
          openReviewBlockers: 0,
          ...mergeEvidence(HEAD_A, BASE_SHA),
          assessmentImpact: "limited",
          riskBand: "low",
        }),
        mergePullRequest: async () => {
          mergeCalls += 1;
          return { merged: true, summary: "merged" };
        },
        raiseDecisionTodo: async () => ({ todoId: "todo-1" }),
      });

      // Buffer turn-1 completion so if generation 1 falls through, it would immediately merge!
      await coordinator.observeTurnEvent({
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        status: "completed",
      });

      const firstArm = coordinator.armGate({
        projectKey: PROJECT_KEY,
        repository: REPO,
        prNumber: 101,
        prUrl: `https://github.com/${REPO}/pull/101`,
        method: "squash",
        requestedSkills: [],
        instructions: "Generation 1",
        initialHeadOid: HEAD_A,
        baseOid: BASE_SHA,
        threadRef: "local:codex:thread-1",
        threadBackend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
      });

      const secondArm = coordinator.armGate({
        projectKey: PROJECT_KEY,
        repository: REPO,
        prNumber: 101,
        prUrl: `https://github.com/${REPO}/pull/101`,
        method: "squash",
        requestedSkills: [],
        instructions: "Generation 2",
        initialHeadOid: HEAD_B,
        baseOid: BASE_SHA,
        threadRef: "local:codex:thread-2",
        threadBackend: "codex",
        threadId: "thread-2",
        turnId: "turn-2",
      });

      // Generation 1 finishes readPolicy FIRST while generation 2 is still awaiting readPolicy.
      releaseFirstPolicy();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(mergeCalls).toBe(0);
      expect(engine.listRunsByPrNumber(101, 5)).toHaveLength(0);

      releaseSecondPolicy();
      const [res1, res2] = await Promise.all([firstArm, secondArm]);
      expect(mergeCalls).toBe(0);
      expect(res1.gate.id).toBe(res2.gate.id);
      expect(res2.gate.turnId).toBe("turn-2");
    } finally {
      clock.restore();
    }
  });

  it("fences raiseDecisionTodo when mergePullRequest rejects after the gate was superseded", async () => {
    const clock = createSimulatedClock();
    try {
      const store = createMemoryAutopilotStore();
      const engine = new FactoryAutopilotEngine(store, { now: clock.now });
      const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });

      let rejectMerge!: (err: Error) => void;
      const mergePromise = new Promise<{ merged: boolean; summary: string }>((_, reject) => {
        rejectMerge = reject;
      });
      let mergeEntered!: () => void;
      const mergeReady = new Promise<void>((resolve) => { mergeEntered = resolve; });
      let todoCalls = 0;

      const coordinator = createFactoryConditionalMergeCoordinator(engine, {
        now: clock.now,
        readPolicy: async () => policy,
        readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
        readLiveObservation: async (_gate, _run, turnOutcomeOverride) => ({
          turnOutcome: turnOutcomeOverride ?? "completed",
          lifecycle: "open",
          draft: false,
          headOid: HEAD_A,
          checksHeadOid: HEAD_A,
          checksState: "passed",
          mergeableState: "clean",
          independentReviewCoversHead: true,
          openReviewBlockers: 0,
          ...mergeEvidence(HEAD_A, BASE_SHA),
          assessmentImpact: "limited",
          riskBand: "low",
        }),
        mergePullRequest: async () => {
          mergeEntered();
          return mergePromise;
        },
        raiseDecisionTodo: async () => {
          todoCalls += 1;
          return { todoId: `todo-${todoCalls}` };
        },
      });

      await coordinator.armGate({
        projectKey: PROJECT_KEY,
        repository: REPO,
        prNumber: 101,
        prUrl: `https://github.com/${REPO}/pull/101`,
        method: "squash",
        requestedSkills: [],
        instructions: "Gate 1",
        initialHeadOid: HEAD_A,
        baseOid: BASE_SHA,
        threadRef: "local:codex:thread-1",
        threadBackend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        policy,
      });

      const eval1 = coordinator.observeTurnEvent({
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        status: "completed",
      });
      await mergeReady;

      // Supersede Gate 1 before its exact-SHA merge rejects with a head mismatch.
      const second = await coordinator.armGate({
        projectKey: PROJECT_KEY,
        repository: REPO,
        prNumber: 101,
        prUrl: `https://github.com/${REPO}/pull/101`,
        method: "squash",
        requestedSkills: [],
        instructions: "Gate 2",
        initialHeadOid: HEAD_B,
        baseOid: BASE_SHA,
        threadRef: "local:codex:thread-2",
        threadBackend: "codex",
        threadId: "thread-2",
        turnId: "turn-2",
        policy,
      });

      rejectMerge(new Error("Head branch was modified"));
      await eval1;

      expect(todoCalls).toBe(0);
      const current = engine.readRun(PROJECT_KEY, second.run.id)?.conditionalMergeGate;
      expect(current?.id).toBe(second.gate.id);
      expect(current?.status).toBe("waiting_turn");
    } finally {
      clock.restore();
    }
  });

  it("replays an out-of-order turn/completed (turnId only) once queue-start binds queueEntryId to turnId", async () => {
    const clock = createSimulatedClock();
    try {
      const store = createMemoryAutopilotStore();
      const engine = new FactoryAutopilotEngine(store, { now: clock.now });
      const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });

      const coordinator = createFactoryConditionalMergeCoordinator(engine, {
        now: clock.now,
        readPolicy: async () => policy,
        readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
        readLiveObservation: async (_gate, _run, turnOutcomeOverride) => ({
          turnOutcome: turnOutcomeOverride ?? "running",
          lifecycle: "open",
          draft: false,
          headOid: HEAD_A,
          checksHeadOid: HEAD_A,
          checksState: "pending",
          mergeableState: "clean",
          independentReviewCoversHead: false,
          openReviewBlockers: 0,
          ...mergeEvidence(HEAD_A, BASE_SHA),
          assessmentImpact: "limited",
          riskBand: "low",
        }),
        mergePullRequest: async () => ({ merged: true, summary: "merged" }),
        raiseDecisionTodo: async () => ({ todoId: "todo-1" }),
      });

      // Arm gate with queueEntryId only (no turnId yet).
      const { run } = await coordinator.armGate({
        projectKey: PROJECT_KEY,
        repository: REPO,
        prNumber: 101,
        prUrl: `https://github.com/${REPO}/pull/101`,
        method: "squash",
        requestedSkills: [],
        instructions: "Queued follow-up",
        initialHeadOid: HEAD_A,
        baseOid: BASE_SHA,
        threadRef: "local:codex:thread-1",
        threadBackend: "codex",
        threadId: "thread-1",
        queueEntryId: "queue-1",
        policy,
      });

      // turn/completed arrives first with turnId only (matching production notifications).
      await coordinator.observeTurnEvent({
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-queued-1",
        status: "completed",
      });
      expect(engine.readRun(PROJECT_KEY, run.id)?.conditionalMergeGate?.status).toBe("waiting_turn");

      // Queue-start arrives second and binds queueEntryId -> turnId, replaying the buffered terminal.
      await coordinator.observeTurnEvent({
        backend: "codex",
        threadId: "thread-1",
        queueEntryId: "queue-1",
        turnId: "turn-queued-1",
        status: "started",
      });
      const current = engine.readRun(PROJECT_KEY, run.id)?.conditionalMergeGate;
      expect(current?.turnId).toBe("turn-queued-1");
      expect(current?.status).toBe("waiting_review_and_ci");
    } finally {
      clock.restore();
    }
  });
});

it("rechecks a revoked hold after the durable merge claim and coalesces duplicate wakes", async () => {
  const engine = new FactoryAutopilotEngine(createMemoryAutopilotStore());
  const policy = defaultFactoryPolicy({ ref: "main", commitOid: BASE_SHA, found: true });
  let held = false;
  let merges = 0;
  let reads = 0;
  const coordinator = createFactoryConditionalMergeCoordinator(engine, {
    readPolicy: async () => policy,
    readGuards: async () => ({ handsOff: false, mergeHeld: held, forgeAutomationPaused: false }),
    readLiveObservation: async () => {
      reads++;
      return {
        ...mergeEvidence(HEAD_A, BASE_SHA), lifecycle: "open", draft: false, headOid: HEAD_A,
        checksHeadOid: HEAD_A, checksState: "passed", mergeableState: "clean",
        independentReviewCoversHead: true, openReviewBlockers: 0, riskBand: "low", assessmentImpact: "limited",
      };
    },
    onTransition: ({ run }) => { if (run.conditionalMergeGate?.status === "merging") held = true; },
    mergePullRequest: async () => { merges++; return { merged: true, summary: "merged" }; },
    raiseDecisionTodo: async () => ({}),
  });
  const { run } = await coordinator.armGate({
    projectKey: PROJECT_KEY, repository: REPO, prNumber: 42, prUrl: `https://github.com/${REPO}/pull/42`,
    method: "squash", threadBackend: "codex", threadId: "t", threadRef: "fixture",
    instructions: "", requestedSkills: [], policy,
  });
  await Promise.all(Array.from({ length: 32 }, () => coordinator.evaluateGate(PROJECT_KEY, run.id, "completed")));
  expect(held).toBe(true);
  expect(merges).toBe(0);
  expect(reads).toBeLessThanOrEqual(3);
});

describe("publication approval belongs to a single run and revision", () => {
  function fixture(checks: Partial<Pick<ConditionalMergeObservation, "requiredChecks" | "successfulChecks">> = {}) {
    const store = createMemoryAutopilotStore();
    const engine = new FactoryAutopilotEngine(store);
    const publication = {
      projectKey: PROJECT_KEY, repository: REPO, prNumber: 42, prUrl: `https://github.com/${REPO}/pull/42`,
      threadBackend: "codex", threadId: "author", threadRef: "author", headOid: HEAD_A, baseOid: BASE_SHA, reviewedHeadOid: HEAD_A,
    };
    const policy = defaultFactoryPolicy({ ref: "main", commitOid: BASE_SHA, found: true });
    policy.autopilot.mode = "semi_auto";
    const state = {
      live: HEAD_A, base: BASE_SHA, grant: false,
      onClaim: (_run: FactoryRun) => {},
      beforeDispatch: () => {},
      merges: [] as string[],
    };
    const coordinator = createFactoryConditionalMergeCoordinator(engine, {
      readPolicy: async () => policy,
      readPublicationAuthority: async () => state.grant ? "auto_low" : "observe",
      readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readLiveObservation: async () => ({
        ...mergeEvidence(state.live, state.base), ...checks, lifecycle: "open", draft: false, headOid: state.live,
        checksHeadOid: state.live, checksState: "passed", mergeableState: "clean",
        independentReviewCoversHead: true, openReviewBlockers: 0, riskBand: "low", assessmentImpact: "limited",
      }),
      onTransition: ({ run }) => { if (run.conditionalMergeGate?.status === "merging") state.onClaim(run); },
      mergePullRequest: async (params) => {
        state.beforeDispatch();
        params.assertCurrent();
        state.merges.push(params.headOid);
        return { merged: true, summary: "merged" };
      },
      raiseDecisionTodo: async () => ({}),
    });
    const current = () => engine.listRunsByPrNumber(42)[0]!;
    return { engine, store, current, policy, publication, coordinator, state };
  }

  it.each([
    { requiredChecks: [], reason: "No required checks are configured" },
    { requiredChecks: undefined, reason: "Unable to verify required checks" },
  ])("holds four green jobs without verified requirements ($reason)", async ({ requiredChecks, reason }) => {
    const { publication, coordinator, state } = fixture({
      requiredChecks, successfulChecks: ["Lint", "Build", "Test", "Desktop E2E"],
    });
    state.grant = true;
    const gate = await coordinator.observePublication(publication);
    expect(state.merges).toEqual([]);
    expect(gate?.reason).toContain(reason);
  });

  it("does not transfer authority to a later live revision until its own verified publication", async () => {
    const { publication, coordinator, state } = fixture();
    await coordinator.observePublication(publication);
    state.live = HEAD_B;
    state.grant = true;
    await coordinator.observePrEvent({ prNumber: 42 });
    expect(state.merges).toEqual([]);
    const latest = await coordinator.observePublication({ ...publication, headOid: HEAD_B, reviewedHeadOid: HEAD_B });
    expect(latest).toMatchObject({ initialHeadOid: HEAD_B, reviewedHeadOid: HEAD_B, status: "merged" });
    expect(state.merges).toEqual([HEAD_B]);
  });

  it("does not use stale policy or replace the published base with a newer observed base", async () => {
    const { publication, coordinator, policy, state } = fixture();
    policy.source.commitOid = HEAD_B;
    state.grant = true;
    await coordinator.observePublication(publication);
    expect(state.merges).toEqual([]);
    state.base = HEAD_B;
    await coordinator.observePrEvent({ prNumber: 42 });
    await coordinator.observePrEvent({ prNumber: 42 });
    expect(state.merges).toEqual([]);
  });

  it.each(["pause", "take_over", "review_comments_observed"] as const)("honors %s during claim", async (kind) => {
    const { engine, current, coordinator, publication, state } = fixture();
    state.grant = true;
    state.onClaim = (run) => {
      engine.applyEvent(PROJECT_KEY, run.id, {
        kind, headOid: HEAD_A, at: 2, comments: [{ id: "r1", author: "Lee", authorKind: "human", body: "Please fix", createdAt: 2 }],
      });
    };
    await coordinator.observePublication(publication);
    expect(state.merges).toEqual([]);
    if (kind !== "review_comments_observed") expect(current().status).toBe(kind === "pause" ? "paused" : "taken_over");
  });

  it("rechecks takeover synchronously after the last asynchronous guard", async () => {
    const { engine, current, coordinator, publication, state } = fixture();
    state.grant = true;
    state.beforeDispatch = () => { engine.applyEvent(PROJECT_KEY, current().id, { kind: "take_over", at: 3 }); };
    await coordinator.observePublication(publication);
    expect(state.merges).toEqual([]);
    expect(current().status).toBe("taken_over");
  });

  it("cannot borrow the prior publication's review or thread when a new publication has no proof", async () => {
    const { coordinator, publication, state } = fixture();
    await coordinator.observePublication(publication);
    state.grant = true;
    const result = await coordinator.observePublication({
      ...publication, reviewedHeadOid: undefined, threadId: "new", threadRef: "new",
    });
    expect(state.merges).toEqual([]);
    expect(result).toMatchObject({ threadId: "new", recommendation: "hold" });
  });

  it("refuses a revoked opt-in after the durable claim", async () => {
    const { coordinator, state, publication } = fixture();
    state.grant = true;
    state.onClaim = () => { state.grant = false; };
    const gate = await coordinator.observePublication(publication);
    expect(state.merges).toEqual([]);
    expect(gate).toMatchObject({ status: "aborted", recommendation: "hold" });
  });

  it.each(["head", "base"] as const)("discards a claimed assessment if the %s moves before dispatch", async (side) => {
    const { coordinator, state, publication, policy, current } = fixture();
    state.grant = true;
    state.onClaim = () => {
      if (side === "head") state.live = HEAD_B;
      else state.base = policy.source.commitOid = HEAD_B;
    };
    await coordinator.observePublication(publication);
    expect(state.merges).toEqual([]);
    const saved = current().conditionalMergeGate!;
    expect(saved.recommendation).toBe("hold");
    expect(saved.assessment).toBeUndefined();
    expect(saved.riskBand).toBeUndefined();
    expect(saved.requiredHumanSeats).toBeUndefined();
  });

  it.each(["head", "base"] as const)("rejects a %s advance at the final synchronous guard", async (side) => {
    const { coordinator, state, publication, engine, current } = fixture();
    state.grant = true;
    state.beforeDispatch = () => {
      engine.applyEvent(PROJECT_KEY, current().id, {
        kind: "pr_observed", prNumber: 42, prUrl: publication.prUrl, at: 2,
        headOid: side === "head" ? HEAD_B : HEAD_A,
        baseOid: side === "base" ? HEAD_B : BASE_SHA,
      });
    };
    await coordinator.observePublication(publication);
    expect(state.merges).toEqual([]);
    expect(current().conditionalMergeGate?.assessment).toBeUndefined();
  });

  it("drops a saved recommendation when the base changes before the next wake", async () => {
    const { coordinator, publication, engine, current } = fixture();
    expect((await coordinator.observePublication(publication))?.recommendation).toBe("merge");
    engine.applyEvent(PROJECT_KEY, current().id, {
      kind: "pr_observed", prNumber: 42, prUrl: publication.prUrl, at: 2,
      headOid: HEAD_A, baseOid: HEAD_B,
    });
    const saved = current().conditionalMergeGate!;
    expect(saved.recommendation).toBe("hold");
    expect(saved.assessment).toBeUndefined();
    expect(saved.riskBand).toBeUndefined();
  });

  it("revalidates policy and base identity after the durable claim", async () => {
    const { coordinator, state, publication, policy } = fixture();
    state.grant = true;
    state.onClaim = () => { policy.source.commitOid = HEAD_B; };
    const gate = await coordinator.observePublication(publication);
    expect(state.merges).toEqual([]);
    expect(gate?.reason).toContain("policy");
  });

  it("preserves a manual follow-up gate installed between discovery and publication", async () => {
    const { store, coordinator, publication, engine, policy, current } = fixture();
    const run = engine.attachOrUpdateManualPr({
      ...publication, title: "Fixture", url: publication.prUrl, repositoryId: REPO, policy,
    }).run;
    const list = store.listRunsByPrNumber!;
    store.listRunsByPrNumber = (...args) => {
      const old = list(...args);
      store.listRunsByPrNumber = list;
      engine.applyEvent(PROJECT_KEY, run.id, {
        kind: "conditional_merge_updated", at: 1, gate: {
          ...publication, id: "manual", status: "waiting_turn", method: "squash",
          instructions: "Follow up", requestedSkills: [], armedAt: 1, updatedAt: 1,
        },
      });
      return old;
    };
    await coordinator.observePublication(publication);
    expect(current().conditionalMergeGate).toMatchObject({ id: "manual", status: "waiting_turn" });
  });
});

it.each(["observation", "decision"] as const)("retains one archive decision when queue binding races %s", async (phase) => {
  const engine = new FactoryAutopilotEngine(createMemoryAutopilotStore());
  const policy = defaultFactoryPolicy({ ref: "main", commitOid: BASE_SHA, found: true });
  const blocked = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let at = 100;
  let decisions = 0;
  async function suspend() {
    started.resolve();
    await blocked.promise;
  }
  const coordinator = createFactoryConditionalMergeCoordinator(engine, {
    now: () => ++at,
    readPolicy: async () => policy,
    readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
    readLiveObservation: async () => {
      if (phase === "observation") await suspend();
      return { lifecycle: "open", headOid: HEAD_A };
    },
    mergePullRequest: async () => { throw new Error("Unexpected merge"); },
    raiseDecisionTodo: async () => {
      const todoId = `todo-${++decisions}`;
      if (phase === "decision") await suspend();
      return { todoId };
    },
  });
  const { run } = await coordinator.armGate({
    projectKey: PROJECT_KEY, repository: REPO, prNumber: 42, prUrl: `https://github.com/${REPO}/pull/42`,
    threadBackend: "codex", threadId: "owner", threadRef: "owner", queueEntryId: "q",
    policy, method: "squash", instructions: "", requestedSkills: [],
  });
  const thread = { backend: "codex", threadId: "owner" };
  const archive = coordinator.observeTurnEvent({ ...thread, status: "archived" });
  await started.promise;
  await coordinator.observeTurnEvent({ ...thread, status: "started", turnId: "turn", queueEntryId: "q" });
  blocked.resolve();
  await archive;
  expect(decisions).toBe(1);
  expect(engine.readRun(PROJECT_KEY, run.id)?.conditionalMergeGate).toMatchObject({
    status: "aborted", decisionTodoId: "todo-1", turnId: "turn",
  });
});

it.each(["unchanged", "model", "diff", "unavailable"] as const)(
  "pins the scheduled low-risk decision across a delayed claim (%s)", async (delivery) => {
    const engine = new FactoryAutopilotEngine(createMemoryAutopilotStore());
    const policy = defaultFactoryPolicy({ ref: "main", commitOid: BASE_SHA, found: true });
    const claim = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const evidence = mergeEvidence(HEAD_A, BASE_SHA);
    let merges = 0;
    const coordinator = createFactoryConditionalMergeCoordinator(engine, {
      readPolicy: async () => policy,
      readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readLiveObservation: async () => ({
        ...structuredClone(evidence), lifecycle: "open", draft: false, headOid: HEAD_A,
        checksHeadOid: HEAD_A, checksState: "passed", mergeableState: "clean",
        independentReviewCoversHead: true, openReviewBlockers: 0, riskBand: "low", assessmentImpact: "limited",
      }),
      onTransition: async ({ run }) => {
        if (run.conditionalMergeGate?.status !== "merging") return;
        claim.resolve();
        await resume.promise;
      },
      mergePullRequest: async () => { merges++; return { merged: true, summary: "fixture" }; },
      raiseDecisionTodo: async () => ({}),
    });
    const { run } = await coordinator.armGate({
      projectKey: PROJECT_KEY, repository: REPO, prNumber: 42, prUrl: `https://github.com/${REPO}/pull/42`,
      method: "squash", threadBackend: "codex", threadId: "t", threadRef: "fixture",
      instructions: "", requestedSkills: [], policy, lowRiskOnly: true,
    });
    const result = coordinator.evaluateGate(PROJECT_KEY, run.id, "completed");
    await claim.promise;
    if (delivery === "diff") evidence.assessment.diffSha256 = "2".repeat(64);
    if (delivery === "model") evidence.assessment.model = "replacement";
    if (delivery === "unavailable") evidence.assessment.provider = "";
    resume.resolve();
    const saved = await result;
    expect(merges).toBe(delivery === "unchanged" ? 1 : 0);
    expect(saved?.lowRiskOnly).toBe(true);
  },
);

it("arms equal PR numbers independently when one project tracks two repositories", async () => {
  const engine = new FactoryAutopilotEngine(createMemoryAutopilotStore());
  const policy = defaultFactoryPolicy({ ref: "main", commitOid: BASE_SHA, found: true });
  const reads: string[] = [];
  const coordinator = createFactoryConditionalMergeCoordinator(engine, {
    readPolicy: async () => policy,
    readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
    readLiveObservation: async (gate) => {
      reads.push(gate.repository);
      return { headOid: HEAD_A, checksState: "pending", independentReviewCoversHead: true };
    },
    mergePullRequest: async () => { throw new Error("Unexpected merge"); },
    raiseDecisionTodo: async () => ({}),
  });
  const repositories = [REPO, "northwind-labs/other"];
  const armed = await Promise.all(repositories.map((repository) => coordinator.armGate({
    projectKey: PROJECT_KEY, repository, prNumber: 42, prUrl: `https://github.com/${repository}/pull/42`,
    method: "squash", threadBackend: "codex", threadId: repository, threadRef: repository,
    instructions: "", requestedSkills: [],
  })));
  expect(armed.map(({ gate }) => gate.repository)).toEqual(repositories);
  for (const { run } of armed) await coordinator.evaluateGate(PROJECT_KEY, run.id, "completed");
  reads.length = 0;
  await coordinator.observeReviewSettled({ projectKey: PROJECT_KEY, prNumber: 42, repository: REPO });
  expect(reads).toEqual([REPO]);
});

async function replaySiblingTurns(siblings: number, deliveries: number) {
  const store = createMemoryAutopilotStore();
  const engine = new FactoryAutopilotEngine(store);
  const policy = defaultFactoryPolicy({ ref: "main", commitOid: BASE_SHA, found: true });
  const coordinator = createFactoryConditionalMergeCoordinator(engine, {
    readPolicy: async () => policy,
    readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
    readLiveObservation: async () => ({ headOid: HEAD_A, checksState: "pending", independentReviewCoversHead: true }),
    mergePullRequest: async () => { throw new Error("Unexpected merge"); },
    raiseDecisionTodo: async () => ({}),
  });
  const thread = { backend: "codex", threadId: "builder" };
  for (let i = 1; i <= siblings; i++) {
    await coordinator.armGate({
      projectKey: PROJECT_KEY, repository: REPO, prNumber: i, prUrl: `https://github.com/${REPO}/pull/${i}`,
      method: "squash", threadBackend: thread.backend, threadId: thread.threadId, threadRef: "fixture",
      turnId: `turn-${i}`, instructions: "", requestedSkills: [], policy,
    });
  }
  let reads = 0;
  const read = store.readRun;
  store.readRun = (...args) => { reads++; return read(...args); };
  for (let i = 0; i < deliveries; i++) {
    await coordinator.observeTurnEvent({ ...thread, turnId: "turn-1", status: "completed" });
  }
  const runs = store.listRuns(PROJECT_KEY);
  expect(runs.filter(run => run.conditionalMergeGate?.status === "waiting_review_and_ci")
    .map(run => run.prNumber)).toEqual([1]);
  return reads;
}

it("reads only the bound turn once across sibling gates and duplicate completions", async () => {
  expect(await replaySiblingTurns(8, 8)).toEqual(await replaySiblingTurns(1, 1));
});

it("recovers the 101st active gate on the first turn notification after restart", async () => {
  const store = createMemoryAutopilotStore();
  const engine = new FactoryAutopilotEngine(store);
  const policy = defaultFactoryPolicy({ ref: "main", commitOid: BASE_SHA, found: true });
  const ports = {
    readPolicy: async () => policy,
    readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
    readLiveObservation: async () => ({ headOid: HEAD_A, checksState: "pending" as const, independentReviewCoversHead: true }),
    mergePullRequest: async () => { throw new Error("Unexpected merge"); },
    raiseDecisionTodo: async () => ({}),
  };
  const before = createFactoryConditionalMergeCoordinator(engine, ports);
  const { run } = await before.armGate({
    projectKey: PROJECT_KEY, repository: REPO, prNumber: 1, prUrl: `https://github.com/${REPO}/pull/1`,
    method: "squash", threadBackend: "codex", threadId: "1", threadRef: "first",
    turnId: "turn", instructions: "", requestedSkills: [], policy,
  });
  for (let index = 2; index <= 101; index++) {
    const id = String(index);
    store.saveRunAndObserveEntries(undefined, {
      ...run, id, prNumber: index,
      conditionalMergeGate: { ...run.conditionalMergeGate!, id, prNumber: index, threadId: id },
    }, []);
  }
  const after = createFactoryConditionalMergeCoordinator(engine, ports);
  await after.observeTurnEvent({ backend: "codex", threadId: "101", turnId: "turn", status: "completed" });
  expect(engine.readRun(PROJECT_KEY, "101")?.conditionalMergeGate?.status).toBe("waiting_review_and_ci");
});

it("does not deliver a buffered archive to a gate rearmed on another thread", async () => {
  const engine = new FactoryAutopilotEngine(createMemoryAutopilotStore());
  const policy = defaultFactoryPolicy({ ref: "main", commitOid: BASE_SHA, found: true });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const coordinator = createFactoryConditionalMergeCoordinator(engine, {
    readPolicy: async () => policy,
    readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
    readLiveObservation: async (gate) => {
      if (gate.prNumber === 1) {
        started.resolve();
        await release.promise;
      }
      return { headOid: HEAD_A };
    },
    mergePullRequest: async () => { throw new Error("Unexpected merge"); },
    raiseDecisionTodo: async () => ({}),
  });
  const arm = (prNumber: number, threadId: string) => coordinator.armGate({
    projectKey: PROJECT_KEY, repository: REPO, prNumber, prUrl: `https://github.com/${REPO}/pull/${prNumber}`,
    method: "squash", threadBackend: "codex", threadId, threadRef: threadId, turnId: threadId,
    instructions: "", requestedSkills: [], policy,
  });
  await arm(1, "old");
  await arm(2, "old");
  const archive = coordinator.observeTurnEvent({ backend: "codex", threadId: "old", status: "archived" });
  await started.promise;
  const { run } = await arm(2, "new");
  release.resolve();
  await archive;
  expect(engine.readRun(PROJECT_KEY, run.id)?.conditionalMergeGate?.status).toBe("waiting_turn");
});

it.each(["archived", "cancelled", "interrupted", "failed"] as const)(
  "retains the %s outcome while discarding a stale PR inspection", async (status) => {
    const engine = new FactoryAutopilotEngine(createMemoryAutopilotStore());
    const policy = defaultFactoryPolicy({ ref: "main", commitOid: BASE_SHA, found: true });
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const decisions: string[] = [];
    const coordinator = createFactoryConditionalMergeCoordinator(engine, {
      readPolicy: async () => policy,
      readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readLiveObservation: async () => {
        started.resolve();
        await resume.promise;
        return { ...mergeEvidence(HEAD_A, BASE_SHA), headOid: HEAD_A };
      },
      raiseDecisionTodo: async ({ violationKind }) => { decisions.push(violationKind); return { todoId: "decision" }; },
      mergePullRequest: async () => { throw new Error("Unexpected merge"); },
    });
    const prUrl = `https://github.com/${REPO}/pull/42`;
    const { run } = await coordinator.armGate({
      projectKey: PROJECT_KEY, repository: REPO, prNumber: 42, prUrl, initialHeadOid: HEAD_A, baseOid: BASE_SHA,
      threadBackend: "codex", threadId: "owner", threadRef: "owner", turnId: "turn",
      policy, method: "squash", instructions: "", requestedSkills: [],
    });
    const terminal = coordinator.observeTurnEvent({ backend: "codex", threadId: "owner", turnId: "turn", status });
    await started.promise;
    engine.applyEvent(PROJECT_KEY, run.id, {
      kind: "pr_observed", prNumber: 42, prUrl, at: 5,
      headOid: status === "failed" ? HEAD_B : HEAD_A, baseOid: status === "failed" ? BASE_SHA : HEAD_B,
    });
    resume.resolve();
    await terminal;
    expect(decisions).toEqual(["turn_failed"]);
    const gate = engine.readRun(PROJECT_KEY, run.id)?.conditionalMergeGate;
    expect(gate).toMatchObject({ status: "aborted", decisionTodoId: "decision" });
    expect(gate?.assessment).toBeUndefined();
  },
);
