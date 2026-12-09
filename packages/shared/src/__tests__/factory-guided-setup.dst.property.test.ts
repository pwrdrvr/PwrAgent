import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FactoryFederationRepositoryPolicySummary } from "../factory-refinery";
import {
  aggregateFactoryReadHealth,
  applyFactoryReceiptTransition,
  beginFactoryActionReceipt,
  createFactoryActionReceiptStoreState,
  deriveFactoryAuthoritySummary,
  deriveFactoryFleetHealthAndProblems,
  deriveFactoryLandingGates,
  dismissFactoryActionReceipt,
  FACTORY_ACTION_RECEIPTS_MAX,
  FACTORY_HEALTH_THRESHOLDS_MS,
  FACTORY_ITEM_ATTEMPTS_MAX_ITEMS,
  FACTORY_ITEM_ATTEMPTS_MAX_PER_ITEM,
  pruneFactoryReadHealthProjects,
  recordFactoryReadFailure,
  recordFactoryReadSuccess,
  resolveFactoryRefineryDescriptor,
  retryFactoryActionReceipt,
  selectFactoryBlockedCiItems,
  sweepFactoryActionReceiptTimeouts,
  syncFactoryInventoryReadHealth,
  type FactoryActionReceipt,
  type FactoryActionReceiptStoreState,
  type FactoryHostRef,
  type FactoryReadHealthMap,
} from "../factory-guided-setup";

const BASE_NOW = 1_790_000_000_000;
const MBT_RUNS_ENV = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.MBT_RUNS;
const DST_RUNS = Number(MBT_RUNS_ENV ?? 25);

async function drainScheduler(scheduler: fc.Scheduler, maxSteps = 200): Promise<void> {
  for (let step = 0; step < maxSteps && scheduler.count() > 0; step += 1) {
    await scheduler.waitOne();
  }
}

describe("Factory Guided Setup DST, Parity & Scaling Audit", () => {
  it("DST: action receipt state machine holds monotonicity, fencing, dismissal, retry, and memory bounds under fc.scheduler + clock jumps", async () => {
    type Op =
      | { kind: "begin"; actionIdx: number; outcome: "materialize" | "fail" | "hang"; ackFirst: boolean }
      | { kind: "retry"; pick: number }
      | { kind: "dismiss"; pick: number }
      | { kind: "clock"; deltaMs: number }
      | { kind: "sweep" }
      | { kind: "stepScheduler" };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("begin" as const),
        actionIdx: fc.integer({ min: 0, max: 3 }),
        outcome: fc.constantFrom("materialize" as const, "fail" as const, "hang" as const),
        ackFirst: fc.boolean(),
      }),
      fc.record({ kind: fc.constant("retry" as const), pick: fc.integer({ min: 0, max: 5 }) }),
      fc.record({ kind: fc.constant("dismiss" as const), pick: fc.integer({ min: 0, max: 5 }) }),
      // Include forward advances AND backward NTP/sleep clock jumps.
      fc.record({ kind: fc.constant("clock" as const), deltaMs: fc.integer({ min: -30_000, max: 75_000 }) }),
      fc.constant({ kind: "sweep" as const }),
      fc.constant({ kind: "stepScheduler" as const }),
    );

    const actions = [
      { actionKey: "open_pr:thr-0", itemId: "item-0", verb: "Open PR", title: "Item 0" },
      { actionKey: "open_pr:thr-1", itemId: "item-1", verb: "Open PR", title: "Item 1" },
      { actionKey: "continue:thr-2", itemId: "item-2", verb: "Continue", title: "Item 2" },
      { actionKey: "go_live:proj-a", itemId: undefined, verb: "Go live", title: "Repo A" },
    ];

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 8, maxLength: 36, size: "max" }),
        async (scheduler, ops) => {
          let clockNow = BASE_NOW;
          let state: FactoryActionReceiptStoreState = createFactoryActionReceiptStoreState();
          // Oracle tracking: terminal state per receiptId is immutable once reached;
          // highest attempt number started per actionKey is strictly increasing.
          const terminalStateById = new Map<string, "materialized" | "failed">();
          const maxAttemptByActionKey = new Map<string, number>();

          const assertInvariants = () => {
            // 1. Unique receipt IDs
            const ids = new Set(state.receipts.map((r) => r.id));
            expect(ids.size).toBe(state.receipts.length);

            // 2. Terminal states never regress or flip
            for (const receipt of state.receipts) {
              const prevTerminal = terminalStateById.get(receipt.id);
              if (prevTerminal) {
                expect(receipt.state).toBe(prevTerminal);
              }
              if (receipt.state === "materialized" || receipt.state === "failed") {
                terminalStateById.set(receipt.id, receipt.state);
              }
            }

            // 3. Attempt history has no duplicate (actionKey, attempt) pairs and respects caps
            const bucketKeys = Object.keys(state.attemptsByItem);
            expect(bucketKeys.length).toBeLessThanOrEqual(FACTORY_ITEM_ATTEMPTS_MAX_ITEMS);
            for (const key of bucketKeys) {
              const entries = state.attemptsByItem[key] ?? [];
              expect(entries.length).toBeLessThanOrEqual(FACTORY_ITEM_ATTEMPTS_MAX_PER_ITEM);
              const seen = new Set<string>();
              for (const entry of entries) {
                const pair = `${entry.actionKey}#${entry.attempt}`;
                expect(seen.has(pair)).toBe(false);
                seen.add(pair);
              }
            }

            // 4. Receipt list cap holds whenever active receipts <= cap
            const activeCount = state.receipts.filter((r) => r.state !== "materialized" && r.state !== "failed").length;
            if (activeCount <= FACTORY_ACTION_RECEIPTS_MAX) {
              expect(state.receipts.length).toBeLessThanOrEqual(FACTORY_ACTION_RECEIPTS_MAX);
            }
          };

          const scheduleOutcome = (receipt: FactoryActionReceipt, outcome: "materialize" | "fail" | "hang", ackFirst: boolean) => {
            if (outcome === "hang") return;
            if (ackFirst) {
              void scheduler.schedule(Promise.resolve(), `ack:${receipt.id}`).then(() => {
                const res = applyFactoryReceiptTransition(state, receipt.id, {
                  type: "ack",
                  ownerLabel: "This Mac",
                  at: clockNow,
                });
                state = res.state;
                assertInvariants();
              });
            }
            void scheduler.schedule(Promise.resolve(), `finish:${receipt.id}`).then(() => {
              const res = outcome === "materialize"
                ? applyFactoryReceiptTransition(state, receipt.id, {
                  type: "materialize",
                  result: { label: "PR #42 opened", ...(receipt.itemId ? { itemId: receipt.itemId } : {}) },
                  at: clockNow,
                })
                : applyFactoryReceiptTransition(state, receipt.id, {
                  type: "fail",
                  failedAt: 1,
                  code: "timeout",
                  reason: "Host timed out",
                  createdNothing: true,
                  at: clockNow,
                });
              state = res.state;
              assertInvariants();
            });
          };

          for (const op of ops) {
            switch (op.kind) {
              case "begin": {
                const spec = actions[op.actionIdx]!;
                const prevMax = maxAttemptByActionKey.get(spec.actionKey) ?? 0;
                const began = beginFactoryActionReceipt(state, {
                  actionKey: spec.actionKey,
                  verb: spec.verb,
                  itemTitle: spec.title,
                  itemId: spec.itemId,
                  at: clockNow,
                });
                state = began.state;
                expect(began.receipt.attempt).toBeGreaterThan(prevMax);
                maxAttemptByActionKey.set(spec.actionKey, began.receipt.attempt);
                scheduleOutcome(began.receipt, op.outcome, op.ackFirst);
                break;
              }
              case "retry": {
                if (state.receipts.length === 0) break;
                const target = state.receipts[op.pick % state.receipts.length]!;
                const retried = retryFactoryActionReceipt(state, target.id, { at: clockNow });
                if (target.state !== "failed") {
                  expect(retried.receipt).toBeUndefined();
                  expect(retried.state).toBe(state);
                } else {
                  expect(retried.receipt).toBeDefined();
                  const prevMax = maxAttemptByActionKey.get(target.actionKey) ?? 0;
                  expect(retried.receipt!.attempt).toBeGreaterThan(prevMax);
                  maxAttemptByActionKey.set(target.actionKey, retried.receipt!.attempt);
                  state = retried.state;
                  scheduleOutcome(retried.receipt!, "materialize", false);
                }
                break;
              }
              case "dismiss": {
                if (state.receipts.length === 0) break;
                const target = state.receipts[op.pick % state.receipts.length]!;
                const next = dismissFactoryActionReceipt(state, target.id);
                const stillPresent = next.receipts.some((r) => r.id === target.id);
                if (target.state === "materialized" || target.state === "failed") {
                  expect(stillPresent).toBe(false);
                } else {
                  expect(stillPresent).toBe(true);
                  expect(next).toBe(state);
                }
                state = next;
                break;
              }
              case "clock": {
                clockNow += op.deltaMs;
                break;
              }
              case "sweep": {
                const before = state;
                const swept = sweepFactoryActionReceiptTimeouts(state, clockNow);
                state = swept.state;
                // A backward clock jump must never falsely time out a fresh requested receipt.
                for (const prev of before.receipts) {
                  if (prev.state === "requested" && clockNow < prev.requestedAt) {
                    const after = state.receipts.find((r) => r.id === prev.id);
                    expect(after?.state).toBe("requested");
                  }
                }
                break;
              }
              case "stepScheduler": {
                if (scheduler.count() > 0) {
                  await scheduler.waitOne();
                }
                break;
              }
            }
            assertInvariants();
          }

          await drainScheduler(scheduler);
          assertInvariants();
        },
      ),
      { numRuns: DST_RUNS },
    );
  });

  it("DST: read health fences out-of-order async completions, preserves lastSuccessAt, and prunes untracked projects", async () => {
    type ReadOp =
      | { kind: "scheduleRead"; projectIdx: number; ok: boolean; error: string }
      | { kind: "clock"; deltaMs: number }
      | { kind: "prune"; keepMask: number }
      | { kind: "stepScheduler" };

    const projects = ["directory:/a", "directory:/b", "directory:/c"];
    const opArb: fc.Arbitrary<ReadOp> = fc.oneof(
      fc.record({
        kind: fc.constant("scheduleRead" as const),
        projectIdx: fc.integer({ min: 0, max: projects.length - 1 }),
        ok: fc.boolean(),
        error: fc.constantFrom("403 Forbidden", "ETIMEDOUT", "502 Bad Gateway"),
      }),
      fc.record({ kind: fc.constant("clock" as const), deltaMs: fc.integer({ min: -5_000, max: 120_000 }) }),
      fc.record({ kind: fc.constant("prune" as const), keepMask: fc.integer({ min: 0, max: 7 }) }),
      fc.constant({ kind: "stepScheduler" as const }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 8, maxLength: 32, size: "max" }),
        async (scheduler, ops) => {
          let clockNow = BASE_NOW;
          let map: FactoryReadHealthMap = {};
          const maxAttemptSeen = new Map<string, number>();
          const maxSuccessSeen = new Map<string, number>();

          const checkInvariants = () => {
            for (const [id, status] of Object.entries(map)) {
              const prevAttempt = maxAttemptSeen.get(id);
              if (prevAttempt !== undefined) {
                expect(status.lastAttemptAt).toBeGreaterThanOrEqual(prevAttempt);
              }
              maxAttemptSeen.set(id, status.lastAttemptAt);

              const prevSuccess = maxSuccessSeen.get(id);
              if (prevSuccess !== undefined) {
                expect(status.lastSuccessAt).toBeDefined();
                expect(status.lastSuccessAt!).toBeGreaterThanOrEqual(prevSuccess);
              }
              if (status.lastSuccessAt !== undefined) {
                maxSuccessSeen.set(id, status.lastSuccessAt);
              }
              if (!status.ok && status.failingSince !== undefined) {
                expect(status.failingSince).toBeLessThanOrEqual(status.lastAttemptAt);
              }
            }

            const agg = aggregateFactoryReadHealth({ sources: Object.values(map) }, false);
            const failedSources = Object.values(map).filter((s) => !s.ok);
            expect(agg.failedCount).toBe(failedSources.length);
            expect(agg.canShowUpdated).toBe(failedSources.length === 0);
            const anyFailedHasSuccess = failedSources.some((s) => s.lastSuccessAt !== undefined);
            if (!anyFailedHasSuccess) {
              expect(agg.oldestFailedSuccessAt).toBeUndefined();
            } else {
              expect(agg.oldestFailedSuccessAt).toBeDefined();
            }
          };

          for (const op of ops) {
            if (op.kind === "scheduleRead") {
              const key = projects[op.projectIdx]!;
              const id = `inventory:${key}`;
              const capturedTs = clockNow;
              void scheduler.schedule(Promise.resolve(), `${id}@${capturedTs}`).then(() => {
                map = op.ok
                  ? recordFactoryReadSuccess(map, { id, label: "Pull requests", scopeLabel: key, observedAt: capturedTs })
                  : recordFactoryReadFailure(map, { id, label: "Pull requests", scopeLabel: key, error: op.error, attemptedAt: capturedTs });
                checkInvariants();
              });
            } else if (op.kind === "clock") {
              clockNow += op.deltaMs;
            } else if (op.kind === "prune") {
              const active = new Set<string>();
              projects.forEach((key, idx) => {
                if ((op.keepMask & (1 << idx)) !== 0) active.add(key);
              });
              map = pruneFactoryReadHealthProjects(map, active);
              for (const key of projects) {
                if (!active.has(key)) {
                  expect(map[`inventory:${key}`]).toBeUndefined();
                  maxAttemptSeen.delete(`inventory:${key}`);
                  maxSuccessSeen.delete(`inventory:${key}`);
                }
              }
              checkInvariants();
            } else if (op.kind === "stepScheduler" && scheduler.count() > 0) {
              await scheduler.waitOne();
            }
          }

          await drainScheduler(scheduler);
          checkInvariants();
        },
      ),
      { numRuns: DST_RUNS },
    );
  });

  it("Parity: Authority Summary, Landing Gates, and Fleet Health agree 100% across all Refinery policy configurations", () => {
    const localHost: FactoryHostRef = { hostId: "local", label: "This Mac", local: true, online: true };

    fc.assert(
      fc.property(
        fc.constantFrom("disabled" as const, "pinned" as const, "auto" as const),
        fc.constantFrom("local" as const, "peer-mini" as const, "missing-peer" as const),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom("primary" as const, "standby" as const, "disabled" as const),
        fc.constantFrom(
          "refinery_disabled" as const,
          "standalone_local" as const,
          "pinned_local" as const,
          "pinned_remote" as const,
          "elected_auto" as const,
          "elected_remote" as const,
          "peer_offline_in_auto" as const,
          "local_ineligible" as const,
        ),
        (mode, targetHost, remoteOnline, remoteOnly, role, reason) => {
          const remoteOwner: FactoryHostRef | undefined = remoteOnly
            ? { hostId: "peer-mini", label: "Mac Mini", local: false, online: remoteOnline }
            : undefined;
          const actingOwner = remoteOwner ?? localHost;

          const federationPolicy: FactoryFederationRepositoryPolicySummary = {
            repositoryKey: "github.com/acme/app",
            hosts: [
              {
                instanceId: "local",
                instanceLabel: "This Mac",
                isLocal: true,
                status: "connected",
                supportsRemotePolicy: true,
                canTogglePolicy: !remoteOnly,
                refineryEligible: !remoteOnly,
                hasCheckout: !remoteOnly,
              },
              ...(targetHost === "missing-peer"
                ? []
                : [{
                  instanceId: "peer-mini",
                  instanceLabel: "Mac Mini",
                  isLocal: false,
                  status: remoteOnline ? ("connected" as const) : ("disconnected" as const),
                  supportsRemotePolicy: true,
                  canTogglePolicy: true,
                  refineryEligible: true,
                  hasCheckout: true,
                }]),
            ],
            assignment: mode === "disabled"
              ? undefined
              : {
                repositoryKey: "github.com/acme/app",
                mode,
                hostInstanceId: targetHost,
                hostLabel: targetHost === "local" ? "This Mac" : "Mac Mini",
                epoch: 3,
                updatedAt: BASE_NOW - 60_000,
              },
            authority: {
              repositoryKey: "github.com/acme/app",
              role: mode === "disabled" ? "disabled" : role,
              authorized: mode !== "disabled" && role === "primary",
              mode,
              ...(mode !== "disabled" ? { activeHostInstanceId: targetHost, activeHostLabel: targetHost === "local" ? "This Mac" : "Mac Mini" } : {}),
              epoch: mode === "disabled" ? 0 : 3,
              reason: mode === "disabled" ? "refinery_disabled" : reason,
              detail: "Generated policy",
            },
          };

          const descriptor = resolveFactoryRefineryDescriptor(federationPolicy, actingOwner);
          const authoritySummary = deriveFactoryAuthoritySummary({
            projectKey: "directory:/acme",
            localHost,
            remoteOwner,
            autopilotMode: "semi_auto",
            federationPolicy,
            now: BASE_NOW,
          });
          const gates = deriveFactoryLandingGates({
            managedReviewEnabled: true,
            requiredHumanApprovals: 1,
            policySource: "defaults",
            refinery: {
              enabled: descriptor.enabled,
              hostLabel: descriptor.hostLabel,
              online: descriptor.healthy,
            },
          });
          const { fleetHealth, problems } = deriveFactoryFleetHealthAndProblems({
            workers: [],
            refinery: descriptor.enabled
              ? { state: descriptor.state, host: descriptor.owner, repoLabel: "acme", epoch: descriptor.epoch }
              : { state: "none" },
            now: BASE_NOW,
          });

          const landRow = authoritySummary.rows.find((r) => r.id === "land")!;
          const refRow = authoritySummary.rows.find((r) => r.id === "refinery")!;
          const mergeGate = gates.find((g) => g.id === "merge")!;

          if (!descriptor.enabled) {
            expect(refRow.value).toBe("Off");
            expect(landRow.value).toBe("Always you");
            expect(mergeGate.autonomousMerge).toBe("none");
            expect(fleetHealth.refinery.state).toBe("none");
          } else if (descriptor.healthy) {
            expect(refRow.health).toBe("ok");
            expect(landRow.health).toBe("ok");
            expect(mergeGate.autonomousMerge).toBe("on");
            expect(fleetHealth.refinery.state).toBe("active");
            expect(problems.some((p) => p.kind === "offline")).toBe(false);
          } else {
            expect(refRow.health).toBe("paused");
            expect(landRow.health).toBe("paused");
            expect(mergeGate.autonomousMerge).toBe("paused");
            expect(fleetHealth.refinery.state === "offline" || fleetHealth.refinery.state === "paused").toBe(true);
            if (!descriptor.online) {
              expect(fleetHealth.refinery.state).toBe("offline");
              expect(problems.some((p) => p.kind === "offline" && p.owner.hostId === descriptor.owner.hostId)).toBe(true);
            }
          }
        },
      ),
      { numRuns: Math.min(100, DST_RUNS * 2) },
    );
  });

  it("Scaling (n / 2n / 4n): single-project inventory sync is O(1), blocked-CI selection is project-scoped O(Q + R), and receipt/attempt stores stay bounded", () => {
    // 1. Inventory sync scaling across P = 20, 40, 80 projects: updating 1 project preserves exact identity of all P - 1 others.
    for (const pCount of [20, 40, 80]) {
      let map: FactoryReadHealthMap = {};
      const allEntries = Array.from({ length: pCount }, (_, i) => ({
        projectKey: `directory:/repo-${i}`,
        label: `repo-${i}`,
        observedAt: BASE_NOW,
      }));
      map = syncFactoryInventoryReadHealth(map, allEntries, BASE_NOW);
      expect(Object.keys(map)).toHaveLength(pCount);

      // Re-syncing identical data is a strict reference-preserving no-op.
      const unchanged = syncFactoryInventoryReadHealth(map, allEntries, BASE_NOW);
      expect(unchanged).toBe(map);

      // Updating 1 project out of P touches exactly 1 entry and preserves exact object references for all P - 1 others.
      const before = map;
      const updated = syncFactoryInventoryReadHealth(
        before,
        [{ projectKey: "directory:/repo-0", label: "repo-0", observedAt: BASE_NOW + 5_000 }],
        BASE_NOW + 5_000,
      );
      let mutatedEntries = 0;
      for (const key of Object.keys(updated)) {
        if (updated[key] !== before[key]) mutatedEntries += 1;
      }
      expect(mutatedEntries).toBe(1);
    }

    // 2. Blocked-CI selector across (Q, R) = (50, 50), (100, 100), (200, 200) with cross-project PR # collisions.
    const localHost: FactoryHostRef = { hostId: "local", label: "This Mac", local: true, online: true };
    const remoteOwner: FactoryHostRef = { hostId: "outpost", label: "Lab Outpost", local: false, online: true };
    for (const size of [50, 100, 200]) {
      const runPrNumbers = Array.from({ length: size }, (_, i) => i + 1);
      const queueItems = [
        ...Array.from({ length: size }, (_, i) => ({
          id: `primary:pr:${i + 1}`,
          projectKey: "remote:outpost:github.com/acme/primary",
          section: "needs_you",
          hasOwningThread: false,
          prNumber: i + 1,
          title: `Primary PR #${i + 1}`,
          checksFailed: i % 2 === 0,
          agentRunning: false,
          updatedAt: BASE_NOW - 10 * 60_000,
        })),
        // Colliding PR numbers in a DIFFERENT repository with no owning thread MUST NOT match.
        ...Array.from({ length: size }, (_, i) => ({
          id: `other:pr:${i + 1}`,
          projectKey: "directory:/other-repo",
          section: "needs_you",
          hasOwningThread: false,
          prNumber: i + 1,
          title: `Other PR #${i + 1}`,
          checksFailed: true,
          agentRunning: false,
          updatedAt: BASE_NOW - 10 * 60_000,
        })),
      ];
      const blocked = selectFactoryBlockedCiItems({
        primaryProjectKey: "remote:outpost:github.com/acme/primary",
        primaryOwner: remoteOwner,
        localHost,
        autopilotRunPrNumbers: runPrNumbers,
        queueItems,
        now: BASE_NOW,
      });
      expect(blocked).toHaveLength(size / 2);
      expect(blocked.every((b) => b.id.startsWith("primary:pr:") && b.owner.hostId === "outpost")).toBe(true);
    }

    // 3. Receipt & attempt store memory bounds across 250 items and 30 retries on one item.
    let state = createFactoryActionReceiptStoreState();
    for (let i = 0; i < 250; i += 1) {
      const began = beginFactoryActionReceipt(state, {
        actionKey: `act:${i}`,
        verb: "Open PR",
        itemTitle: `Item ${i}`,
        itemId: `item-${i}`,
        at: BASE_NOW + i * 1_000,
      });
      state = applyFactoryReceiptTransition(began.state, began.receipt.id, {
        type: "fail",
        failedAt: 1,
        code: "timeout",
        reason: "Timed out",
        createdNothing: true,
        at: BASE_NOW + i * 1_000 + 500,
      }).state;
    }
    expect(state.receipts.length).toBeLessThanOrEqual(FACTORY_ACTION_RECEIPTS_MAX);
    expect(Object.keys(state.attemptsByItem).length).toBeLessThanOrEqual(FACTORY_ITEM_ATTEMPTS_MAX_ITEMS);

    // 30 consecutive failures on one item: capped at FACTORY_ITEM_ATTEMPTS_MAX_PER_ITEM, preserving earliest failed attempt #1!
    for (let r = 0; r < 30; r += 1) {
      const began = beginFactoryActionReceipt(state, {
        actionKey: "hot:action",
        verb: "Open PR",
        itemTitle: "Hot item",
        itemId: "hot-item",
        at: BASE_NOW + 500_000 + r * 1_000,
      });
      state = applyFactoryReceiptTransition(began.state, began.receipt.id, {
        type: "fail",
        failedAt: 1,
        code: "timeout",
        reason: `Fail ${r + 1}`,
        createdNothing: true,
        at: BASE_NOW + 500_000 + r * 1_000 + 500,
      }).state;
    }
    const hotAttempts = state.attemptsByItem["hot-item"] ?? [];
    expect(hotAttempts.length).toBe(FACTORY_ITEM_ATTEMPTS_MAX_PER_ITEM);
    expect(hotAttempts[0]!.attempt).toBe(1);
    expect(hotAttempts[hotAttempts.length - 1]!.attempt).toBe(30);
  });

  it("Sweeps requested receipts past 10s ack timeout to failed and ignores backward clock jumps", () => {
    const start = createFactoryActionReceiptStoreState();
    const began = beginFactoryActionReceipt(start, {
      actionKey: "open_pr:thr-9",
      verb: "Open PR",
      itemTitle: "Test",
      itemId: "item-9",
      at: BASE_NOW,
    });
    // Backward clock jump MUST NOT time out the receipt.
    const backward = sweepFactoryActionReceiptTimeouts(began.state, BASE_NOW - 60_000);
    expect(backward.changed).toBe(false);
    expect(backward.state.receipts[0]!.state).toBe("requested");

    // Crossing receiptAckTimeoutMs (10s) transitions to failed & records attempt 1.
    const timedOut = sweepFactoryActionReceiptTimeouts(
      began.state,
      BASE_NOW + FACTORY_HEALTH_THRESHOLDS_MS.receiptAckTimeoutMs,
    );
    expect(timedOut.changed).toBe(true);
    expect(timedOut.state.receipts[0]!.state).toBe("failed");
    expect(timedOut.state.attemptsByItem["item-9"]).toHaveLength(1);
  });
});
