import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FEDERATION_BACKEND_METHOD_CAPABILITIES } from "@pwragent/federation/federation-backend-methods";
import type { FederationConnectionState, FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { FactoryAutopilotMode } from "@pwragent/shared/factory-autopilot";
import {
  applyViewerContinuationPolicy,
  FACTORY_CONTINUATION_MAX_AUTO_DISPATCH_PER_SWEEP,
  FACTORY_CONTINUATION_MAX_HANDLED_PRS,
  FACTORY_CONTINUATION_STRANDED_SCAN_LIMIT,
  type FactoryControlThreadContinuationRequest,
  type FactoryPostMergeContinuationProjection,
  type FactoryThreadContinuationRecord,
} from "@pwragent/shared/factory-continuation";
import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import { appServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import {
  FACTORY_CONTROL_CONTINUATION_WIRE_FIELDS,
  remapPeerLocalItemsForViewer,
  validateFactoryRemoteControlContinuationRequest,
} from "../factory/factory-federation-peer";
import { createFactoryPostMergeContinuationCoordinator } from "../factory/factory-post-merge-continuation";
import {
  FederationRemoteBackendClient,
  registerFederationBackendHandlers,
  type FederationBackendOperations,
} from "../federation/federation-backend-bridge";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import {
  createSimulatedClock,
  drainSchedulerUntil,
  dstRunCount,
  SimulatedEnvelopeQueue,
} from "./helpers/dst-kit";

const BASE_NOW = 1_795_000_000_000;
const HEAD_MERGED = "a".repeat(40);
const HEAD_NEW = "b".repeat(40);
const OWNER_PROJECT_KEY = "directory:/Users/m2max/repos/PwrAgnt";
const VIEWER_PROJECT_KEY = "directory:/Users/laptop/code/PwrAgnt";
const REPO_KEY = "github.com/pwrdrvr/pwragent";

function makeMergedPr(number: number, mergedAt: number, overrides: Partial<PrSummary> = {}): PrSummary {
  return {
    provider: "github",
    org: "pwrdrvr",
    repo: "PwrAgent",
    number,
    url: `https://github.com/pwrdrvr/PwrAgent/pull/${number}`,
    title: `Wave ${number} fixes`,
    state: "merged",
    lifecycleState: "merged",
    headSha: HEAD_MERGED,
    baseRefName: "main",
    mergedAt,
    ...overrides,
  };
}

function makePlanTodo(threadId: string, remaining = 2): ThreadTodo {
  return {
    id: `todo-${threadId}`,
    backend: "codex",
    threadId,
    key: "plan",
    kind: "reminder",
    status: "open",
    title: "Multi-wave plan",
    items: Array.from({ length: remaining }, (_, idx) => ({
      id: `step-${idx}`,
      text: `Wave ${idx + 2} task`,
      checked: false,
    })),
    createdAt: BASE_NOW - 3_600_000,
    updatedAt: BASE_NOW - 60_000,
  };
}

function makeThread(
  threadId: string,
  overrides: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    id: threadId,
    source: "codex",
    title: `Audit ${threadId}`,
    projectKey: OWNER_PROJECT_KEY,
    linkedDirectories: [{ path: "/Users/m2max/repos/PwrAgnt", gitBranch: "feat/wave" }],
    threadStatus: "idle",
    updatedAt: BASE_NOW - 60_000,
    createdAt: BASE_NOW - 3_600_000,
    gitWorkingState: {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 0,
      baseAheadCommitCount: 0,
      baseBranch: "main",
    },
    prs: [makeMergedPr(42, BASE_NOW - 30_000)],
    ...overrides,
  } as NavigationThreadSummary;
}

describe("factory post-merge continuation DST, scaling, and boundary audits", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetAppServerServiceForTests();
  });

  it("maintains exact-once dispatch, per-thread mutual exclusion, and zero lost concurrent updates under adversarial fc.scheduler interleavings, clock jumps, and fault-injected Federation RPCs", async () => {
    type DstOp =
      | { kind: "observe"; prNumber: number; source: "factory_merge" | "github_transition" }
      | { kind: "sweep" }
      | { kind: "remote_dispatch"; prNumber: number; automatic: boolean }
      | { kind: "local_dismiss"; prNumber: number }
      | { kind: "set_loop"; enabled: boolean }
      | { kind: "pause"; durationMs: number }
      | { kind: "resume" }
      | { kind: "mutate_worktree"; dirty: number; unpushed: number; headMoved: boolean }
      | { kind: "clock_step"; deltaMs: number }
      | { kind: "deliver_wire"; pick: number; duplicate: boolean }
      | { kind: "drop_wire"; pick: number };

    const opArb: fc.Arbitrary<DstOp> = fc.oneof(
      fc.record({
        kind: fc.constant("observe" as const),
        prNumber: fc.constantFrom(41, 42),
        source: fc.constantFrom("factory_merge" as const, "github_transition" as const),
      }),
      fc.constant({ kind: "sweep" as const }),
      fc.record({
        kind: fc.constant("remote_dispatch" as const),
        prNumber: fc.constantFrom(41, 42, 999),
        automatic: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("local_dismiss" as const),
        prNumber: fc.constantFrom(41, 42),
      }),
      fc.record({
        kind: fc.constant("set_loop" as const),
        enabled: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("pause" as const),
        durationMs: fc.constantFrom(5_000, 60_000),
      }),
      fc.constant({ kind: "resume" as const }),
      fc.record({
        kind: fc.constant("mutate_worktree" as const),
        dirty: fc.constantFrom(0, 1),
        unpushed: fc.constantFrom(0, 1),
        headMoved: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("clock_step" as const),
        deltaMs: fc.constantFrom(-300_000, -10_000, 10_000, 120_000),
      }),
      fc.record({
        kind: fc.constant("deliver_wire" as const),
        pick: fc.integer({ min: 0, max: 7 }),
        duplicate: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("drop_wire" as const),
        pick: fc.integer({ min: 0, max: 7 }),
      }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 8, maxLength: 24, size: "max" }),
        async (scheduler, ops) => {
          const clock = createSimulatedClock(BASE_NOW);
          try {
            const records = new Map<string, FactoryThreadContinuationRecord>();
            let dirtyFiles = 0;
            let unpushedCommits = 0;
            let headOid = HEAD_MERGED;
            let activeSubmits = 0;
            let maxConcurrentSubmits = 0;
            let nextTurnSeq = 0;
            const dispatchedPrNumbers: number[] = [];
            const dismissedPrKeys = new Set<string>();
            const invariantViolations: string[] = [];
            const scheduledPending: Array<Promise<unknown>> = [];

            const makeCurrentThread = (): NavigationThreadSummary =>
              makeThread("thr-dst", {
                gitWorkingState: {
                  dirtyFiles,
                  dirtyAdditions: dirtyFiles * 4,
                  dirtyDeletions: 0,
                  untrackedFiles: 0,
                  unpushedCommits,
                  baseAheadCommitCount: unpushedCommits,
                  baseBranch: "main",
                },
                prs: [
                  makeMergedPr(41, BASE_NOW - 120_000),
                  makeMergedPr(42, BASE_NOW - 60_000),
                ],
              });

            const coordinator = createFactoryPostMergeContinuationCoordinator({
              listLocalThreads: () =>
                scheduler.schedule(Promise.resolve(), "listLocalThreads").then(() => [makeCurrentThread()]),
              listOpenThreadTodos: () => [makePlanTodo("thr-dst", 2)],
              readContinuation: (b, id) => records.get(`${b}:${id}`),
              saveContinuation: (rec) => {
                records.set(`${rec.backend}:${rec.threadId}`, rec);
                return { changed: true, record: rec };
              },
              hasActiveTurn: () => activeSubmits > 0,
              isLiveReviewRunning: () => false,
              readProjectPolicy: () =>
                scheduler.schedule(Promise.resolve(), "readProjectPolicy").then(() => ({
                  autopilotMode: "semi_auto" as const,
                  autoContinueAfterMerge: true,
                })),
              // One `git status` reports HEAD and the dirty state as of the same moment.
              readWorktreeHead: () =>
                scheduler.schedule(Promise.resolve(), "readWorktreeHead").then(() => ({
                  headOid,
                  dirty: dirtyFiles > 0,
                })),
              submitThreadReply: async ({ prompt }) => {
                activeSubmits++;
                maxConcurrentSubmits = Math.max(maxConcurrentSubmits, activeSubmits);
                try {
                  if (activeSubmits !== 1) {
                    invariantViolations.push(`concurrent submitThreadReply: activeSubmits=${activeSubmits}`);
                  }
                  if (dirtyFiles > 0) {
                    invariantViolations.push(`dispatched with dirtyFiles=${dirtyFiles}`);
                  }
                  if (headOid !== HEAD_MERGED && unpushedCommits > 0) {
                    invariantViolations.push(`dispatched with moved HEAD and unpushedCommits=${unpushedCommits}`);
                  }
                  const match = /PR #(\d+)/.exec(prompt);
                  if (match) {
                    dispatchedPrNumbers.push(Number.parseInt(match[1]!, 10));
                  }
                  return await scheduler.schedule(
                    Promise.resolve({ turnId: `turn-${++nextTurnSeq}` }),
                    "submitThreadReply",
                  );
                } finally {
                  activeSubmits--;
                }
              },
              now: () => clock.now(),
            });

            // Fault-injecting in-memory Federation wire between viewer and owner.
            const wireQueue = new SimulatedEnvelopeQueue<{ to: "owner" | "viewer"; envelope: FederationProtocolEnvelope }>();
            const ownerRouter = new FederationRouter({
              localInstanceId: "m2-max",
              methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
            });
            const ownerOps = {
              controlFactoryThreadContinuation: (req: unknown) =>
                coordinator.controlThreadContinuation(validateFactoryRemoteControlContinuationRequest(req)),
            } as Partial<FederationBackendOperations> as FederationBackendOperations;
            registerFederationBackendHandlers({ router: ownerRouter, backend: ownerOps });

            const viewerRpc = new FederationRpcEndpoint({
              localInstanceId: "laptop",
              remoteInstanceId: "m2-max",
              sendEnvelope: (envelope) => {
                wireQueue.enqueue({ to: "owner", envelope });
              },
            });
            ownerRouter.registerConnection({
              peerId: "laptop",
              capabilities: ["thread_navigation", "turn_control", "factory_federation_v1"],
              sendEnvelope: (envelope) => {
                wireQueue.enqueue({ to: "viewer", envelope });
              },
            });
            const remoteClient = new FederationRemoteBackendClient(viewerRpc);

            let expectedLoop: boolean | undefined;

            const flushWireOne = (pick: number, duplicate: boolean) => {
              const packet = duplicate ? wireQueue.peek(pick) : wireQueue.take(pick);
              if (!packet) return;
              if (packet.to === "owner") {
                void ownerRouter.routeEnvelope({ envelope: packet.envelope, sourcePeerId: "laptop" });
              } else {
                viewerRpc.receiveEnvelope(packet.envelope);
              }
            };

            for (const op of ops) {
              if (op.kind === "observe") {
                scheduledPending.push(
                  coordinator.observeMergedPullRequest({
                    prKey: `${REPO_KEY}#${op.prNumber}`,
                    prNumber: op.prNumber,
                    prUrl: `https://github.com/pwrdrvr/PwrAgent/pull/${op.prNumber}`,
                    headSha: HEAD_MERGED,
                    mergedAt: BASE_NOW - 30_000,
                    source: op.source,
                  }).catch(() => undefined),
                );
              } else if (op.kind === "sweep") {
                scheduledPending.push(
                  coordinator.runStrandedContinuationSweep({ autoDispatch: true }).catch(() => undefined),
                );
              } else if (op.kind === "remote_dispatch") {
                scheduledPending.push(
                  remoteClient.controlFactoryThreadContinuation!({
                    projectKey: OWNER_PROJECT_KEY,
                    backend: "codex",
                    threadId: "thr-dst",
                    action: "dispatch",
                    prKey: `${REPO_KEY}#${op.prNumber}`,
                    prNumber: op.prNumber,
                    automatic: op.automatic,
                  }).catch(() => undefined),
                );
              } else if (op.kind === "local_dismiss") {
                const prKey = `${REPO_KEY}#${op.prNumber}`;
                scheduledPending.push(
                  coordinator.controlThreadContinuation({
                    projectKey: OWNER_PROJECT_KEY,
                    backend: "codex",
                    threadId: "thr-dst",
                    action: "dismiss",
                    prKey,
                    prNumber: op.prNumber,
                  }).then((res) => {
                    if (res.status === "dismissed") dismissedPrKeys.add(prKey);
                  }).catch(() => undefined),
                );
              } else if (op.kind === "set_loop") {
                expectedLoop = op.enabled;
                await coordinator.controlThreadContinuation({
                  projectKey: OWNER_PROJECT_KEY,
                  backend: "codex",
                  threadId: "thr-dst",
                  action: "set_loop",
                  loopEnabled: op.enabled,
                });
              } else if (op.kind === "pause") {
                await coordinator.controlThreadContinuation({
                  projectKey: OWNER_PROJECT_KEY,
                  backend: "codex",
                  threadId: "thr-dst",
                  action: "pause",
                  pauseDurationMs: op.durationMs,
                });
              } else if (op.kind === "resume") {
                await coordinator.controlThreadContinuation({
                  projectKey: OWNER_PROJECT_KEY,
                  backend: "codex",
                  threadId: "thr-dst",
                  action: "resume",
                });
              } else if (op.kind === "mutate_worktree") {
                // Only mutate worktree when no submit is actively running, mirroring
                // real thread lifecycle transitions between turns.
                if (activeSubmits === 0) {
                  dirtyFiles = op.dirty;
                  unpushedCommits = op.unpushed;
                  headOid = op.headMoved ? HEAD_NEW : HEAD_MERGED;
                }
              } else if (op.kind === "clock_step") {
                clock.jump(op.deltaMs);
              } else if (op.kind === "deliver_wire") {
                flushWireOne(op.pick, op.duplicate);
              } else if (op.kind === "drop_wire") {
                wireQueue.drop(op.pick);
              }
              if (scheduler.count() > 0) {
                await scheduler.waitOne();
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
            }

            // Drain all remaining in-flight envelopes and scheduled leaf tasks.
            let wireDrainGuard = 0;
            while (wireQueue.size > 0 && wireDrainGuard++ < 200) {
              flushWireOne(0, false);
              if (scheduler.count() > 0) await scheduler.waitOne();
            }
            // Reject any RPC calls whose wire packet was intentionally dropped so Promise.allSettled finishes cleanly.
            viewerRpc.rejectAll(new Error("simulated wire disconnect"));
            let settled = false;
            void Promise.allSettled(scheduledPending).then(() => {
              settled = true;
            });
            await drainSchedulerUntil(
              scheduler,
              () => {
                while (wireQueue.size > 0) flushWireOne(0, false);
                return settled && scheduler.count() === 0 && activeSubmits === 0 && wireQueue.size === 0;
              },
              400,
            );

            // Universal invariants after complete drain:
            expect(invariantViolations).toEqual([]);
            expect(maxConcurrentSubmits).toBeLessThanOrEqual(1);
            // Exact-once dispatch per merged PR: no PR number may ever dispatch twice, and unattached #999 never dispatches.
            expect(dispatchedPrNumbers).not.toContain(999);
            expect(new Set(dispatchedPrNumbers).size).toBe(dispatchedPrNumbers.length);

            const finalRecord = records.get("codex:thr-dst");
            if (finalRecord) {
              expect(finalRecord.handledPrs.length).toBeLessThanOrEqual(FACTORY_CONTINUATION_MAX_HANDLED_PRS);
              expect(new Set(finalRecord.handledPrs.map((e) => e.prKey)).size).toBe(finalRecord.handledPrs.length);
              expect(finalRecord.waveCount).toBe(dispatchedPrNumbers.length);
              if (expectedLoop !== undefined) {
                // Concurrent set_loop must never be overwritten by an in-flight submitThreadReply.
                expect(finalRecord.loopEnabled).toBe(expectedLoop);
              }
              for (const prKey of dismissedPrKeys) {
                const entry = finalRecord.handledPrs.find((e) => e.prKey === prKey);
                expect(entry?.status).toBe("dismissed");
              }
            }
          } finally {
            clock.restore();
          }
        },
      ),
      { numRuns: dstRunCount(25) },
    );
  });

  // Shrunk counterexample from seed -510852294 (main CI run 49152553439): the
  // dispatch read a clean thread with one unpushed commit, so it probed HEAD.
  // The worktree became dirty while the probe ran, and the dispatch still went
  // out because it judged the thread snapshot it read before the probe.
  it("does not dispatch when the worktree becomes dirty while the HEAD probe runs", async () => {
    let dirtyFiles = 0;
    let unpushedCommits = 1;
    const records = new Map<string, FactoryThreadContinuationRecord>();
    let probeStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      probeStarted = resolve;
    });
    let finishProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      finishProbe = resolve;
    });
    const submitThreadReply = vi.fn(async () => ({ turnId: "turn-1" }));
    const coordinator = createFactoryPostMergeContinuationCoordinator({
      listLocalThreads: () => [
        makeThread("thr-dst", {
          gitWorkingState: {
            dirtyFiles,
            dirtyAdditions: dirtyFiles * 4,
            dirtyDeletions: 0,
            untrackedFiles: 0,
            unpushedCommits,
            baseAheadCommitCount: unpushedCommits,
            baseBranch: "main",
          },
          prs: [
            makeMergedPr(41, BASE_NOW - 120_000),
            makeMergedPr(42, BASE_NOW - 60_000),
          ],
        }),
      ],
      listOpenThreadTodos: () => [makePlanTodo("thr-dst", 2)],
      readContinuation: (b, id) => records.get(`${b}:${id}`),
      saveContinuation: (rec) => {
        records.set(`${rec.backend}:${rec.threadId}`, rec);
        return { changed: true, record: rec };
      },
      hasActiveTurn: () => false,
      isLiveReviewRunning: () => false,
      readProjectPolicy: () => ({ autopilotMode: "semi_auto", autoContinueAfterMerge: true }),
      readWorktreeHead: async () => {
        probeStarted();
        await probeGate;
        return { headOid: HEAD_MERGED, dirty: dirtyFiles > 0 };
      },
      submitThreadReply,
      now: () => BASE_NOW,
    });

    const dispatch = coordinator.controlThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-dst",
      action: "dispatch",
      prKey: `${REPO_KEY}#41`,
      prNumber: 41,
      automatic: true,
    });
    // Fail with a message, not a timeout, if the dispatch settles without probing.
    const firstSettled = await Promise.race([
      started.then(() => "probe" as const),
      dispatch.then(() => "dispatch" as const),
    ]);
    expect(firstSettled).toBe("probe");
    dirtyFiles = 1;
    unpushedCommits = 0;
    finishProbe();

    await expect(dispatch).resolves.toMatchObject({ status: "ineligible" });
    expect(submitThreadReply).not.toHaveBeenCalled();
    expect(records.get("codex:thr-dst")?.handledPrs ?? []).toEqual([]);
  });

  it.each([
    ["fails", () => Promise.reject(new Error("git status timed out"))],
    ["returns nothing", () => undefined],
    ["reports no HEAD", () => ({ dirty: false })],
  ])("does not dispatch when the HEAD probe %s", async (_label, readWorktreeHead) => {
    const submitThreadReply = vi.fn(async () => ({ turnId: "turn-1" }));
    const coordinator = createFactoryPostMergeContinuationCoordinator({
      listLocalThreads: () => [
        makeThread("thr-dst", {
          gitWorkingState: {
            dirtyFiles: 0,
            dirtyAdditions: 0,
            dirtyDeletions: 0,
            untrackedFiles: 0,
            unpushedCommits: 1,
            baseAheadCommitCount: 1,
            baseBranch: "main",
          },
          prs: [makeMergedPr(41, BASE_NOW - 120_000)],
        }),
      ],
      listOpenThreadTodos: () => [makePlanTodo("thr-dst", 2)],
      readContinuation: () => undefined,
      saveContinuation: (rec) => ({ changed: true, record: rec }),
      hasActiveTurn: () => false,
      isLiveReviewRunning: () => false,
      readProjectPolicy: () => ({ autopilotMode: "semi_auto", autoContinueAfterMerge: true }),
      readWorktreeHead,
      submitThreadReply,
      now: () => BASE_NOW,
    });

    await expect(coordinator.controlThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-dst",
      action: "dispatch",
      prKey: `${REPO_KEY}#41`,
      prNumber: 41,
    })).resolves.toMatchObject({ status: "ineligible" });
    expect(submitThreadReply).not.toHaveBeenCalled();
  });

  it("scaling audit: prevents single-PR starvation, deduplicates policy reads to O(projects), skips the Git HEAD probe on clean worktrees, and lists threads once per sweep", async () => {
    for (const noiseCount of [20, 40, 80]) {
      const records = new Map<string, FactoryThreadContinuationRecord>();
      const todos = new Map<string, ThreadTodo[]>();
      const threads: NavigationThreadSummary[] = [];

      // Create `noiseCount` recent ordinary merged single-PR threads (no plan, no loop)
      // across 2 projects — previously these filled the 20-thread cap and starved real plans.
      for (let i = 0; i < noiseCount; i++) {
        const id = `noise-${i}`;
        const projectDir = i % 2 === 0 ? "/Users/m2max/repos/PwrAgnt" : "/Users/m2max/repos/PwrGit";
        threads.push(
          makeThread(id, {
            projectKey: `directory:${projectDir}`,
            linkedDirectories: [
              { id: `dir-${i}`, label: "repo", kind: "local", path: projectDir, gitBranch: `feat/noise-${i}` },
            ],
            updatedAt: BASE_NOW - i * 1_000,
            prs: [makeMergedPr(1000 + i, BASE_NOW - i * 1_000)],
          }),
        );
      }

      // Add 4 older multi-PR audit threads with unchecked plans across 2 projects.
      for (let j = 0; j < 4; j++) {
        const id = `plan-${j}`;
        const projectDir = j % 2 === 0 ? "/Users/m2max/repos/PwrAgnt" : "/Users/m2max/repos/PwrGit";
        threads.push(
          makeThread(id, {
            projectKey: `directory:${projectDir}`,
            linkedDirectories: [
              { id: `dir-plan-${j}`, label: "repo", kind: "local", path: projectDir, gitBranch: `feat/plan-${j}` },
            ],
            updatedAt: BASE_NOW - 10_000_000 - j * 1_000,
            prs: [makeMergedPr(500 + j, BASE_NOW - 60_000)],
          }),
        );
        todos.set(`codex:${id}`, [makePlanTodo(id, 2)]);
      }

      const listLocalThreads = vi.fn(async () => threads);
      const readProjectPolicy = vi.fn(async () => ({
        autopilotMode: "semi_auto" as const,
        autoContinueAfterMerge: true,
      }));
      const readWorktreeHead = vi.fn(async () => ({ headOid: HEAD_MERGED, dirty: false }));
      const submitThreadReply = vi.fn(async () => ({ turnId: "turn-scaled" }));

      const coordinator = createFactoryPostMergeContinuationCoordinator({
        listLocalThreads,
        listOpenThreadTodos: (id) => todos.get(`${id.backend}:${id.threadId}`) ?? [],
        readContinuation: (b, id) => records.get(`${b}:${id}`),
        saveContinuation: (rec) => {
          records.set(`${rec.backend}:${rec.threadId}`, rec);
          return { changed: true, record: rec };
        },
        hasActiveTurn: () => false,
        isLiveReviewRunning: () => false,
        readProjectPolicy,
        readWorktreeHead,
        submitThreadReply,
        now: () => BASE_NOW,
      });

      const result = await coordinator.runStrandedContinuationSweep({ autoDispatch: true });

      // All 4 multi-PR plan threads are found despite up to 80 newer single-PR threads!
      expect(result.scanned).toBe(4);
      expect(result.eligible).toBe(4);
      expect(result.dispatched).toBe(FACTORY_CONTINUATION_MAX_AUTO_DISPATCH_PER_SWEEP);
      expect(result.skipped).toBe(1);
      // Scaling invariants (constant / O(uniqueProjects) regardless of noiseCount):
      expect(listLocalThreads).toHaveBeenCalledTimes(1 + FACTORY_CONTINUATION_MAX_AUTO_DISPATCH_PER_SWEEP);
      expect(readProjectPolicy).toHaveBeenCalledTimes(2);
      expect(readWorktreeHead).toHaveBeenCalledTimes(0);
      expect(result.scanned).toBeLessThanOrEqual(FACTORY_CONTINUATION_STRANDED_SCAN_LIMIT);
    }
  });

  it("boundary & policy matrix: exhaustively enforces viewer policy, offline-peer safety, and strict wire field validation", () => {
    const modes: readonly (FactoryAutopilotMode | undefined)[] = [undefined, "off", "observe", "semi_auto", "enforce"];
    const flags: readonly (boolean | undefined)[] = [undefined, false, true];
    const statuses: readonly FactoryPostMergeContinuationProjection["status"][] = ["ready", "paused", "failed"];
    const peerStates: readonly FederationConnectionState[] = [
      "disabled",
      "listening",
      "connecting",
      "handshaking",
      "connected",
      "degraded",
      "rejected",
      "revoked",
      "disconnected",
    ];

    for (const peerStatus of peerStates) {
      for (const mode of modes) {
        for (const autoContinue of flags) {
          for (const status of statuses) {
            const baseProjection: FactoryPostMergeContinuationProjection = {
              status,
              trigger: "plan_steps",
              mergedPr: { prKey: `${REPO_KEY}#42`, prNumber: 42 },
              loopEnabled: true,
              waveCount: 1,
              autoEligible: status === "ready",
            };
            const remapped = remapPeerLocalItemsForViewer({
              items: [
                {
                  key: "thread:local:codex:thr-1",
                  projectKey: OWNER_PROJECT_KEY,
                  projectLabel: "PwrAgnt",
                  repositoryKey: REPO_KEY,
                  backend: "codex",
                  threadId: "thr-1",
                  threadRef: "pwragent://thread/thr-1?backend=codex",
                  title: "Audit",
                  worktreePath: "/wt",
                  branch: "main",
                  detached: false,
                  baseBranch: "main",
                  headOid: HEAD_MERGED,
                  agentRunning: false,
                  lastActivityAt: BASE_NOW,
                  git: {
                    dirtyFiles: 0,
                    dirtyAdditions: 0,
                    dirtyDeletions: 0,
                    untrackedFiles: 0,
                    unpushedCommits: 0,
                    baseAheadCommitCount: 0,
                  },
                  review: { status: "none", open: 0, rounds: 0 },
                  workflowId: "pr-late",
                  workflowName: "PR Late",
                  prMode: "late",
                  plan: [],
                  disposition: {
                    lane: "needs_you",
                    reasonRank: 1,
                    pill: "Start next chunk",
                    pillKind: "decision",
                    reasonLine: "PR #42 merged",
                    auto: false,
                  },
                  badges: [],
                  continuation: baseProjection,
                } as FactoryLocalItem,
              ],
              instanceId: "m2-max",
              instanceLabel: "M2 Max",
              peerStatus,
              viewerProjectsByRepoKey: new Map([
                [REPO_KEY, { projectKey: VIEWER_PROJECT_KEY, projectLabel: "PwrAgnt" }],
              ]),
              viewerContinuationPolicyByRepoKey: mode
                ? new Map([[REPO_KEY, { autopilotMode: mode, autoContinueAfterMerge: autoContinue === true }]])
                : undefined,
            });

            const expectedAuto = peerStatus === "connected"
              && status === "ready"
              && (
                baseProjection.autoEligible
                || ((mode === "semi_auto" || mode === "enforce") && autoContinue === true)
              );
            expect(remapped[0]?.continuation?.autoEligible).toBe(expectedAuto);

            // Also verify direct applyViewerContinuationPolicy never overrides paused/failed.
            const direct = applyViewerContinuationPolicy(
              { ...baseProjection, autoEligible: false },
              mode ? { autopilotMode: mode, autoContinueAfterMerge: autoContinue === true } : undefined,
            );
            expect(direct.autoEligible).toBe(
              status === "ready" && (mode === "semi_auto" || mode === "enforce") && autoContinue === true,
            );
          }
        }
      }
    }

    // Wire validator preserves every declared field in FACTORY_CONTROL_CONTINUATION_WIRE_FIELDS.
    const fullRequest: Omit<FactoryControlThreadContinuationRequest, "instanceId"> = {
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-1",
      action: "set_loop",
      prKey: `${REPO_KEY}#42`,
      prNumber: 42,
      prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/42",
      mergeCommitSha: "c".repeat(40),
      loopEnabled: true,
      pauseDurationMs: 60_000,
      automatic: false,
      ownerProjectKey: OWNER_PROJECT_KEY,
    };
    const validated = validateFactoryRemoteControlContinuationRequest(fullRequest);
    for (const key of Object.keys(FACTORY_CONTROL_CONTINUATION_WIRE_FIELDS) as Array<keyof typeof fullRequest>) {
      expect(validated[key]).toEqual(fullRequest[key]);
    }

    // Reject hostile URL schemes and invalid inputs fail-closed.
    expect(() =>
      validateFactoryRemoteControlContinuationRequest({
        ...fullRequest,
        prUrl: "javascript:alert(1)",
      }),
    ).toThrow(/http\(s\)/i);
    expect(() =>
      validateFactoryRemoteControlContinuationRequest({
        ...fullRequest,
        prUrl: "file:///etc/passwd",
      }),
    ).toThrow(/http\(s\)/i);
    expect(() =>
      validateFactoryRemoteControlContinuationRequest({
        ...fullRequest,
        mergeCommitSha: "not-a-sha!",
      }),
    ).toThrow(/mergeCommitSha/i);
    expect(() =>
      validateFactoryRemoteControlContinuationRequest({
        ...fullRequest,
        instanceId: "spoofed-peer",
      }),
    ).toThrow(/recursive/i);
  });

  it("recovers viewer auto-continuation backoff immediately after a backward wall-clock jump (NTP/sleep)", async () => {
    const clock = createSimulatedClock(BASE_NOW);
    try {
      resetAppServerServiceForTests();
      const service = appServerService as unknown as {
        controlFactoryThreadContinuation: (req: unknown) => Promise<{ ok: true; action: "dispatch"; status: string; waveCount: number }>;
        scheduleAutoEligibleContinuationDispatches: (items: readonly FactoryLocalItem[]) => void;
      };

      const item = {
        key: "thread:m2-max:codex:thr-clock",
        projectKey: VIEWER_PROJECT_KEY,
        projectLabel: "PwrAgnt",
        repositoryKey: REPO_KEY,
        ownerProjectKey: OWNER_PROJECT_KEY,
        backend: "codex",
        threadId: "thr-clock",
        threadRef: "pwragent://thread/thr-clock?backend=codex&instanceId=m2-max",
        title: "Clock jump test",
        peer: { instanceId: "m2-max", instanceLabel: "M2 Max", status: "connected" },
        worktreePath: "/wt",
        branch: "main",
        detached: false,
        baseBranch: "main",
        headOid: HEAD_MERGED,
        agentRunning: false,
        lastActivityAt: BASE_NOW,
        git: {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 0,
          unpushedCommits: 0,
          baseAheadCommitCount: 0,
        },
        review: { status: "none", open: 0, rounds: 0 },
        workflowId: "pr-late",
        workflowName: "PR Late",
        prMode: "late",
        plan: [],
        disposition: {
          lane: "needs_you",
          reasonRank: 1,
          pill: "Starting next chunk",
          pillKind: "decision",
          reasonLine: "PR #42 merged",
          auto: true,
        },
        badges: [],
        continuation: {
          status: "ready",
          trigger: "plan_steps",
          mergedPr: { prKey: `${REPO_KEY}#42`, prNumber: 42 },
          loopEnabled: false,
          waveCount: 0,
          autoEligible: true,
        },
      } as FactoryLocalItem;

      const controlSpy = vi.spyOn(service, "controlFactoryThreadContinuation")
        .mockResolvedValueOnce({ ok: true, action: "dispatch", status: "thread_busy", waveCount: 0 })
        .mockResolvedValueOnce({ ok: true, action: "dispatch", status: "dispatched", waveCount: 1 });

      service.scheduleAutoEligibleContinuationDispatches([item]);
      await Promise.resolve();
      await Promise.resolve();
      expect(controlSpy).toHaveBeenCalledTimes(1);

      // Simulate a 1-hour backward NTP clock jump: must NOT stall retry for 1 hour.
      clock.jump(-3_600_000);
      service.scheduleAutoEligibleContinuationDispatches([item]);
      await Promise.resolve();
      await Promise.resolve();
      expect(controlSpy).toHaveBeenCalledTimes(2);
    } finally {
      clock.restore();
    }
  });

  it("pinned DST counterexample: dismiss racing an in-flight submitThreadReply returns already_handled and never clobbers concurrent set_loop", async () => {
    const records = new Map<string, FactoryThreadContinuationRecord>();
    let signalSubmitStarted!: () => void;
    const submitStarted = new Promise<void>((resolve) => {
      signalSubmitStarted = resolve;
    });
    let finishSubmit!: (val: { turnId?: string }) => void;
    const submitThreadReply = vi.fn(
      () => new Promise<{ turnId?: string }>((resolve) => {
        signalSubmitStarted();
        finishSubmit = resolve;
      }),
    );

    const coordinator = createFactoryPostMergeContinuationCoordinator({
      listLocalThreads: () => [makeThread("thr-pin", { prs: [makeMergedPr(41, BASE_NOW - 30_000)] })],
      listOpenThreadTodos: () => [makePlanTodo("thr-pin", 2)],
      readContinuation: (b, id) => records.get(`${b}:${id}`),
      saveContinuation: (rec) => {
        records.set(`${rec.backend}:${rec.threadId}`, rec);
        return { changed: true, record: rec };
      },
      hasActiveTurn: () => false,
      isLiveReviewRunning: () => false,
      readProjectPolicy: () => ({ autopilotMode: "semi_auto", autoContinueAfterMerge: true }),
      submitThreadReply,
      now: () => BASE_NOW,
    });

    const inFlight = coordinator.controlThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-pin",
      action: "dispatch",
      prKey: `${REPO_KEY}#41`,
      prNumber: 41,
      automatic: true,
    });
    await submitStarted;

    // Concurrent set_loop + dismiss for the same in-flight PR #41:
    await coordinator.controlThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-pin",
      action: "set_loop",
      loopEnabled: true,
    });
    const dismissRes = await coordinator.controlThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-pin",
      action: "dismiss",
      prKey: `${REPO_KEY}#41`,
      prNumber: 41,
    });
    expect(dismissRes.status).toBe("already_handled");

    finishSubmit({ turnId: "turn-pin-1" });
    const dispatchRes = await inFlight;
    expect(dispatchRes.status).toBe("dispatched");
    const finalRecord = records.get("codex:thr-pin");
    expect(finalRecord?.loopEnabled).toBe(true);
    expect(finalRecord?.handledPrs.find((e) => e.prKey === `${REPO_KEY}#41`)?.status).toBe("dispatched");
  });

  it("coordinator guard matrix: blocks open-PR, remote, archived, settled, locked, directoryless, busy threads and isolates automatic vs manual submit failures", async () => {
    const cases: Array<{
      label: string;
      thread: NavigationThreadSummary;
      hasActiveTurn?: boolean;
      isLiveReviewRunning?: boolean;
      expectedStatus: "ineligible" | "thread_busy";
    }> = [
      {
        label: "open PR alongside merged PR (lifecycleState=open)",
        thread: makeThread("thr-m", {
          prs: [
            makeMergedPr(42, BASE_NOW - 60_000),
            makeMergedPr(43, BASE_NOW - 10_000, { state: "unknown", lifecycleState: "open", mergedAt: undefined }),
          ],
        }),
        expectedStatus: "ineligible",
      },
      {
        label: "legacy open PR alongside merged PR (lifecycleState=undefined, state=unknown)",
        thread: makeThread("thr-m", {
          prs: [
            makeMergedPr(42, BASE_NOW - 60_000),
            makeMergedPr(44, BASE_NOW - 10_000, { state: "unknown", lifecycleState: undefined, mergedAt: undefined }),
          ],
        }),
        expectedStatus: "ineligible",
      },
      {
        label: "remote-owned federated thread",
        thread: makeThread("thr-m", {
          federation: {
            ref: { target: { scope: "remote", instanceId: "m2-max" }, threadId: "thr-m" },
          } as NavigationThreadSummary["federation"],
        }),
        expectedStatus: "ineligible",
      },
      {
        label: "archived thread",
        thread: makeThread("thr-m", { archivedAt: BASE_NOW - 1_000 }),
        expectedStatus: "ineligible",
      },
      {
        label: "settled thread",
        thread: makeThread("thr-m", { settledAt: BASE_NOW - 1_000 }),
        expectedStatus: "ineligible",
      },
      {
        label: "locked thread",
        thread: makeThread("thr-m", {
          lock: { mode: "locked", at: BASE_NOW - 1_000 } as unknown as NavigationThreadSummary["lock"],
        }),
        expectedStatus: "ineligible",
      },
      {
        label: "directoryless thread",
        thread: makeThread("thr-m", { linkedDirectories: [] }),
        expectedStatus: "ineligible",
      },
      {
        label: "active turn via port",
        thread: makeThread("thr-m"),
        hasActiveTurn: true,
        expectedStatus: "thread_busy",
      },
      {
        label: "threadStatus=active",
        thread: makeThread("thr-m", { threadStatus: "active" }),
        expectedStatus: "thread_busy",
      },
      {
        label: "hasActiveSubAgent=true",
        thread: makeThread("thr-m", { hasActiveSubAgent: true }),
        expectedStatus: "thread_busy",
      },
      {
        label: "hasBackgroundTasks=true",
        thread: makeThread("thr-m", { hasBackgroundTasks: true }),
        expectedStatus: "thread_busy",
      },
      {
        label: "live managed review running",
        thread: makeThread("thr-m"),
        isLiveReviewRunning: true,
        expectedStatus: "thread_busy",
      },
    ];

    for (const c of cases) {
      const submit = vi.fn(async () => ({ turnId: "should-not-run" }));
      const coordinator = createFactoryPostMergeContinuationCoordinator({
        listLocalThreads: () => [c.thread],
        listOpenThreadTodos: () => [makePlanTodo("thr-m", 2)],
        readContinuation: () => undefined,
        saveContinuation: (rec) => ({ changed: true, record: rec }),
        hasActiveTurn: () => c.hasActiveTurn === true,
        isLiveReviewRunning: () => c.isLiveReviewRunning === true,
        readProjectPolicy: () => ({ autopilotMode: "semi_auto", autoContinueAfterMerge: true }),
        submitThreadReply: submit,
        now: () => BASE_NOW,
      });

      const res = await coordinator.controlThreadContinuation({
        projectKey: OWNER_PROJECT_KEY,
        backend: "codex",
        threadId: "thr-m",
        action: "dispatch",
        prKey: `${REPO_KEY}#42`,
        prNumber: 42,
        automatic: true,
      });
      expect(res.status, c.label).toBe(c.expectedStatus);
      expect(submit, c.label).not.toHaveBeenCalled();
    }

    // Automatic submit failure records status="failed" and returns status="ineligible" without throwing,
    // blocking subsequent automatic retries while allowing explicit manual retry (which rethrows on error).
    const records = new Map<string, FactoryThreadContinuationRecord>();
    const failSubmit = vi.fn(async () => {
      throw new Error("provider unavailable");
    });
    const coordinator = createFactoryPostMergeContinuationCoordinator({
      listLocalThreads: () => [makeThread("thr-fail")],
      listOpenThreadTodos: () => [makePlanTodo("thr-fail", 2)],
      readContinuation: (b, id) => records.get(`${b}:${id}`),
      saveContinuation: (rec) => {
        records.set(`${rec.backend}:${rec.threadId}`, rec);
        return { changed: true, record: rec };
      },
      hasActiveTurn: () => false,
      isLiveReviewRunning: () => false,
      readProjectPolicy: () => ({ autopilotMode: "semi_auto", autoContinueAfterMerge: true }),
      submitThreadReply: failSubmit,
      now: () => BASE_NOW,
    });

    const autoFail = await coordinator.controlThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-fail",
      action: "dispatch",
      prKey: `${REPO_KEY}#42`,
      prNumber: 42,
      automatic: true,
    });
    expect(autoFail.status).toBe("ineligible");
    expect(records.get("codex:thr-fail")?.handledPrs[0]?.status).toBe("failed");

    const autoRetry = await coordinator.controlThreadContinuation({
      projectKey: OWNER_PROJECT_KEY,
      backend: "codex",
      threadId: "thr-fail",
      action: "dispatch",
      prKey: `${REPO_KEY}#42`,
      prNumber: 42,
      automatic: true,
    });
    expect(autoRetry.status).toBe("already_handled");
    expect(failSubmit).toHaveBeenCalledTimes(1);

    await expect(
      coordinator.controlThreadContinuation({
        projectKey: OWNER_PROJECT_KEY,
        backend: "codex",
        threadId: "thr-fail",
        action: "dispatch",
        prKey: `${REPO_KEY}#42`,
        prNumber: 42,
        automatic: false,
      }),
    ).rejects.toThrow("provider unavailable");
    expect(failSubmit).toHaveBeenCalledTimes(2);
  });
});
