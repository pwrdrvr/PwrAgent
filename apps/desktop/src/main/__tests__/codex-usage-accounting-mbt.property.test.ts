import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  AppServerNotification,
  AppServerThreadSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import {
  createDeferred,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";
import { openInMemoryStateDb } from "./sqlite-test-utils";

type Breakdown = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
};

const ZERO: Breakdown = {
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningOutputTokens: 0,
  totalTokens: 0,
};

function makeBreakdown(input: number, cachedRatio: number, output: number): Breakdown {
  const cached = Math.floor((input * cachedRatio) / 100);
  return {
    inputTokens: input,
    cachedInputTokens: cached,
    outputTokens: output,
    reasoningOutputTokens: 0,
    totalTokens: input + output,
  };
}

function addBreakdowns(a: Breakdown, b: Breakdown): Breakdown {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningOutputTokens: a.reasoningOutputTokens + b.reasoningOutputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

type MbtCommand =
  | {
      kind: "parentRequest";
      input: number;
      cachedRatio: number;
      output: number;
      resetCounter: boolean;
      omitTurnId: "explicit" | "empty" | "omitted";
    }
  | { kind: "emptyLastRecompute"; contextEstimate: number }
  | { kind: "compact" }
  | { kind: "completeParentTurn" }
  | { kind: "staleRedelivery" }
  | { kind: "restartOwner" }
  | {
      kind: "inlineNativeReview";
      input: number;
      cachedRatio: number;
      output: number;
      lateUsageAfterTerminal: boolean;
    }
  | {
      kind: "detachedReviewEarly";
      input: number;
      cachedRatio: number;
      output: number;
      earlyTerminal: boolean;
    }
  | {
      kind: "guardianReview";
      mode: "live" | "backfill";
      calls: number;
      inputPerCall: number;
      outputPerCall: number;
    }
  | {
      kind: "codexReviewSubAgent";
      input: number;
      cachedRatio: number;
      output: number;
    }
  | { kind: "checkOracle" };

const arbCommand: fc.Arbitrary<MbtCommand> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("parentRequest" as const),
      input: fc.integer({ min: 1_000, max: 200_000 }),
      cachedRatio: fc.integer({ min: 0, max: 90 }),
      output: fc.integer({ min: 100, max: 10_000 }),
      resetCounter: fc.boolean(),
      omitTurnId: fc.constantFrom("explicit" as const, "empty" as const, "omitted" as const),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("emptyLastRecompute" as const),
      contextEstimate: fc.integer({ min: 0, max: 180_000 }),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "compact" as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: "completeParentTurn" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "staleRedelivery" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "restartOwner" as const }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("inlineNativeReview" as const),
      input: fc.integer({ min: 5_000, max: 150_000 }),
      cachedRatio: fc.integer({ min: 20, max: 85 }),
      output: fc.integer({ min: 500, max: 8_000 }),
      lateUsageAfterTerminal: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("detachedReviewEarly" as const),
      input: fc.integer({ min: 5_000, max: 150_000 }),
      cachedRatio: fc.integer({ min: 20, max: 85 }),
      output: fc.integer({ min: 500, max: 8_000 }),
      earlyTerminal: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("guardianReview" as const),
      mode: fc.constantFrom("live" as const, "backfill" as const),
      calls: fc.integer({ min: 1, max: 3 }),
      inputPerCall: fc.integer({ min: 10_000, max: 80_000 }),
      outputPerCall: fc.integer({ min: 200, max: 2_000 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("codexReviewSubAgent" as const),
      input: fc.integer({ min: 5_000, max: 150_000 }),
      cachedRatio: fc.integer({ min: 20, max: 85 }),
      output: fc.integer({ min: 500, max: 8_000 }),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "checkOracle" as const }) },
);

const arbScenario = fc.array(arbCommand, { minLength: 1, maxLength: 18, size: "max" });

async function replayScenario(commands: readonly MbtCommand[]): Promise<void> {
  const db = openInMemoryStateDb();
  const overlayStore = new SqliteOverlayStore(db);
  const parentThreadId = "mbt-parent";

  const discoveredInternalThreads: AppServerThreadSummary[] = [];
  const pricingSnapshotsByChild = new Map<string, { model: string; tokens: Breakdown }>();

  let startReviewResult: { threadId: string; reviewThreadId: string; turnId: string } | undefined;
  let startReviewDelay: Promise<unknown> | undefined;
  let onStartReviewEntered: (() => void) | undefined;

  function createSession() {
    const client = new MockBackendClient({
      threads: [
        {
          id: parentThreadId,
          source: "codex",
          title: "MBT parent thread",
          titleSource: "explicit",
          linkedDirectories: [],
        },
      ],
      nativeSubAgentThreads: discoveredInternalThreads,
    });
    // Allow dynamic review start results & delays per command.
    const origStartReview = client.startReview.bind(client);
    client.startReview = async (params) => {
      onStartReviewEntered?.();
      if (startReviewDelay) {
        await startReviewDelay;
      }
      if (startReviewResult) {
        return startReviewResult;
      }
      return await origStartReview(params);
    };
    (client as unknown as {
      readThreadPricingSnapshot?: (threadId: string) => Promise<unknown>;
    }).readThreadPricingSnapshot = vi.fn(async (threadId: string) => {
      const snap = pricingSnapshotsByChild.get(threadId);
      if (!snap) return {};
      return {
        model: snap.model,
        tokens: {
          inputTokens: snap.tokens.inputTokens,
          cachedInputTokens: snap.tokens.cachedInputTokens,
          uncachedInputTokens: snap.tokens.inputTokens - snap.tokens.cachedInputTokens,
          outputTokens: snap.tokens.outputTokens,
          totalTokens: snap.tokens.totalTokens,
        },
      };
    });
    const registry = createDesktopBackendRegistry({
      codexClient: client as never,
      overlayStore,
    });
    return { client, registry };
  }

  let session = createSession();

  // Oracle state
  let parentTurnCounter = 0;
  let reviewCounter = 0;
  let guardianCounter = 0;
  let codexReviewCounter = 0;

  let activeParentTurnId: string | undefined;
  let activeParentTurnHadExplicitUsage = false;
  let activeParentTurnBaselineNonZero = false;
  let activeParentTurnCompactedSinceLastRequest = false;
  let parentThreadCumulative: Breakdown = { ...ZERO };
  const parentTurnExpectedTotals = new Map<string, number>();
  const parentTurnSnapshots: Array<{ turnId: string; total: Breakdown; last: Breakdown }> = [];
  const observedTurnHighWater = new Map<string, number>();

  const reviewExpectedByMonitorId = new Map<string, number>();
  const guardianExpectedByMonitorId = new Map<string, number>();
  const codexReviewExpectedByMonitorId = new Map<string, number>();

  async function assertOracle(label: string, durableOnly: boolean): Promise<void> {
    if (!durableOnly) {
      await registryModules(session.registry).threadUsageLedger.flushLiveThreadUsageLines();
    }
    const read = durableOnly
      ? await overlayStore.readThreadPricing({ backend: "codex", threadId: parentThreadId })
      : await registryModules(session.registry).threadUsageLedger.readThreadPricingWithLiveTokenMiser({
          backend: "codex",
          threadId: parentThreadId,
        });

    const lines = read.lines;
    // No leaked :no-turn: turn rows when all work occurred inside turns.
    expect(
      lines.filter((line) => line.scope === "turn" && line.usageLineId.includes(":no-turn:")),
      `${label}: unexpected no-turn row`,
    ).toHaveLength(0);

    // Per-turn conservation & monotonicity
    let actualParentSum = 0;
    for (const [turnId, expectedTokens] of parentTurnExpectedTotals) {
      const row = lines.find((line) => line.scope === "turn" && line.turnId === turnId);
      expect(row?.totalTokens, `${label}: turn ${turnId}`).toBe(expectedTokens);
      const prevHigh = observedTurnHighWater.get(turnId) ?? 0;
      expect(row?.totalTokens ?? 0, `${label}: monotonic ${turnId}`).toBeGreaterThanOrEqual(prevHigh);
      observedTurnHighWater.set(turnId, row?.totalTokens ?? 0);
      actualParentSum += row?.totalTokens ?? 0;
    }

    const expectedParentSum = [...parentTurnExpectedTotals.values()].reduce((a, b) => a + b, 0);
    expect(actualParentSum, `${label}: parent sum`).toBe(expectedParentSum);

    // Reviews
    for (const [monitorId, expectedTokens] of reviewExpectedByMonitorId) {
      const row = lines.find((line) => line.sourceItemId === monitorId);
      expect(row?.totalTokens, `${label}: review ${monitorId}`).toBe(expectedTokens);
    }

    // Guardians
    for (const [monitorId, expectedTokens] of guardianExpectedByMonitorId) {
      const row = lines.find((line) => line.sourceItemId === monitorId);
      expect(row?.totalTokens, `${label}: guardian ${monitorId}`).toBe(expectedTokens);
      expect(row?.model, `${label}: guardian model ${monitorId}`).toBe("codex-auto-review");
      expect(row?.priceStatus, `${label}: guardian priced ${monitorId}`).toBe("priced");
      expect(row?.totalCostMicros, `${label}: guardian $0 ${monitorId}`).toBe(0);
    }

    // Codex-spawned subAgentReview
    for (const [monitorId, expectedTokens] of codexReviewExpectedByMonitorId) {
      const row = lines.find((line) => line.sourceItemId === monitorId);
      expect(row?.totalTokens, `${label}: codex review ${monitorId}`).toBe(expectedTokens);
    }

    if (durableOnly) {
      const dbRowIds = (
        db.raw.prepare("SELECT usage_line_id FROM thread_usage_lines ORDER BY usage_line_id").all() as Array<{ usage_line_id: string }>
      ).map((r) => r.usage_line_id);
      const expectedRowIds = lines.map((line) => line.usageLineId).sort();
      expect(dbRowIds, `${label}: no orphan child rows in SQLite`).toEqual(expectedRowIds);
      const summaryTotal = read.summaries.reduce((acc, summary) => acc + summary.totalTokens, 0);
      const lineTotal = lines.reduce((acc, line) => acc + line.totalTokens, 0);
      expect(summaryTotal, `${label}: summary matches lines`).toBe(lineTotal);
    }
  }

  try {
    for (let step = 0; step < commands.length; step += 1) {
      const cmd = commands[step]!;

      if (cmd.kind === "parentRequest") {
        if (!activeParentTurnId) {
          parentTurnCounter += 1;
          activeParentTurnId = `parent-turn-${parentTurnCounter}`;
          activeParentTurnHadExplicitUsage = false;
          activeParentTurnBaselineNonZero = parentThreadCumulative.totalTokens > 0;
          activeParentTurnCompactedSinceLastRequest = false;
          await session.client.emit({
            method: "turn/started",
            params: {
              threadId: parentThreadId,
              turnId: activeParentTurnId,
              turn: { id: activeParentTurnId },
            },
          });
        }
        const req = makeBreakdown(cmd.input, cmd.cachedRatio, cmd.output);
        // A mid-turn cumulative counter reset is observable whenever the turn
        // started on a non-zero baseline (Turn 2+) OR after a compaction
        // boundary on Turn 1. On Turn 1 without compaction, a reset back to
        // total === last is protocol-indistinguishable from a stale redelivery
        // of Request 1.
        const canResetCounter =
          cmd.resetCounter
          && activeParentTurnHadExplicitUsage
          && (activeParentTurnBaselineNonZero || activeParentTurnCompactedSinceLastRequest);
        if (canResetCounter) {
          // Simulate Codex resetting its cumulative counter to 0 before this request.
          parentThreadCumulative = { ...req };
          activeParentTurnBaselineNonZero = false;
        } else {
          parentThreadCumulative = addBreakdowns(parentThreadCumulative, req);
        }
        activeParentTurnCompactedSinceLastRequest = false;

        // Only allow empty/omitted turnId after this turn is active in the current session.
        const useOmitMode = activeParentTurnHadExplicitUsage ? cmd.omitTurnId : "explicit";
        const turnIdParam =
          useOmitMode === "explicit"
            ? { turnId: activeParentTurnId }
            : useOmitMode === "empty"
              ? { turnId: "" }
              : {};
        activeParentTurnHadExplicitUsage = true;

        await session.client.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: parentThreadId,
            ...turnIdParam,
            model: "gpt-5.4",
            tokenUsage: { total: parentThreadCumulative, last: req },
          },
        });
        parentTurnExpectedTotals.set(
          activeParentTurnId,
          (parentTurnExpectedTotals.get(activeParentTurnId) ?? 0) + req.totalTokens,
        );
        parentTurnSnapshots.push({
          turnId: activeParentTurnId,
          total: { ...parentThreadCumulative },
          last: { ...req },
        });
      } else if (cmd.kind === "emptyLastRecompute") {
        if (!activeParentTurnId || !activeParentTurnHadExplicitUsage) continue;
        await session.client.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: parentThreadId,
            turnId: activeParentTurnId,
            model: "gpt-5.4",
            tokenUsage: {
              total: parentThreadCumulative,
              last: {
                inputTokens: 0,
                cachedInputTokens: 0,
                outputTokens: 0,
                reasoningOutputTokens: 0,
                totalTokens: cmd.contextEstimate,
              },
            },
          },
        });
      } else if (cmd.kind === "compact") {
        if (activeParentTurnId) {
          activeParentTurnCompactedSinceLastRequest = true;
        }
        await session.client.emit({
          method: "thread/compacted",
          params: {
            threadId: parentThreadId,
            ...(activeParentTurnId ? { turnId: activeParentTurnId } : {}),
          },
        });
      } else if (cmd.kind === "completeParentTurn") {
        if (!activeParentTurnId) continue;
        const completedId = activeParentTurnId;
        activeParentTurnId = undefined;
        activeParentTurnHadExplicitUsage = false;
        await session.client.emit({
          method: "turn/completed",
          params: {
            threadId: parentThreadId,
            turnId: completedId,
            turn: { id: completedId, status: "completed", output: [] },
          },
        });
      } else if (cmd.kind === "staleRedelivery") {
        if (parentTurnSnapshots.length === 0) continue;
        const snap = parentTurnSnapshots[0]!;
        // Only replay if the turn is already completed or older than current cumulative.
        if (snap.turnId === activeParentTurnId && snap.total.totalTokens === parentThreadCumulative.totalTokens) {
          continue;
        }
        // Immediately after a compaction on the active turn, a pre-compaction
        // snapshot with total === last is byte-for-byte indistinguishable on
        // the wire from a fresh post-compaction counter-reset request.
        if (
          snap.turnId === activeParentTurnId
          && activeParentTurnCompactedSinceLastRequest
          && snap.total.totalTokens === snap.last.totalTokens
        ) {
          continue;
        }
        await session.client.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: parentThreadId,
            turnId: snap.turnId,
            model: "gpt-5.4",
            tokenUsage: { total: snap.total, last: snap.last },
          },
        });
      } else if (cmd.kind === "restartOwner") {
        await session.registry.close();
        session = createSession();
        // After a restart, if a parent turn was still open in the model, re-announce
        // its turn/started only if the next command wants empty/omitted turnId;
        // otherwise keep explicit turnId to simulate mid-turn restart recovery!
        activeParentTurnHadExplicitUsage = false;
      } else if (cmd.kind === "inlineNativeReview") {
        if (activeParentTurnId) continue;
        reviewCounter += 1;
        const outerTurnId = `outer-inline-review-${reviewCounter}`;
        const innerTurnId = `inner-inline-review-${reviewCounter}`;
        startReviewDelay = undefined;
        startReviewResult = {
          threadId: parentThreadId,
          reviewThreadId: parentThreadId,
          turnId: outerTurnId,
        };
        await session.registry.startReview({
          backend: "codex",
          threadId: parentThreadId,
          target: { type: "uncommittedChanges" },
          delivery: "inline",
        });
        await session.client.emit({
          method: "turn/started",
          params: { threadId: parentThreadId, turnId: innerTurnId, turn: { id: innerTurnId } },
        });
        const req = makeBreakdown(cmd.input, cmd.cachedRatio, cmd.output);
        parentThreadCumulative = addBreakdowns(parentThreadCumulative, req);
        if (!cmd.lateUsageAfterTerminal) {
          await session.client.emit({
            method: "thread/tokenUsage/updated",
            params: {
              threadId: parentThreadId,
              turnId: innerTurnId,
              model: "gpt-5.4",
              tokenUsage: { total: parentThreadCumulative, last: req },
            },
          });
        }
        await session.client.emit({
          method: "turn/completed",
          params: {
            threadId: parentThreadId,
            turnId: innerTurnId,
            turn: { id: innerTurnId, status: "completed", output: [] },
          },
        });
        if (cmd.lateUsageAfterTerminal) {
          await session.client.emit({
            method: "thread/tokenUsage/updated",
            params: {
              threadId: parentThreadId,
              turnId: innerTurnId,
              model: "gpt-5.4",
              tokenUsage: { total: parentThreadCumulative, last: req },
            },
          });
        }
        reviewExpectedByMonitorId.set(`review:${outerTurnId}`, req.totalTokens);
        startReviewResult = undefined;
      } else if (cmd.kind === "detachedReviewEarly") {
        if (activeParentTurnId) continue;
        reviewCounter += 1;
        const reviewThreadId = `detached-review-thread-${reviewCounter}`;
        const reviewTurnId = `detached-review-turn-${reviewCounter}`;
        const entered = createDeferred<void>();
        const gate = createDeferred<void>();
        onStartReviewEntered = () => entered.resolve();
        startReviewDelay = gate.promise;
        startReviewResult = {
          threadId: parentThreadId,
          reviewThreadId,
          turnId: reviewTurnId,
        };
        const startPromise = session.registry.startReview({
          backend: "codex",
          threadId: parentThreadId,
          target: { type: "uncommittedChanges" },
          delivery: "detached",
        });
        await entered.promise;
        onStartReviewEntered = undefined;

        const req = makeBreakdown(cmd.input, cmd.cachedRatio, cmd.output);
        await session.client.emit({
          method: "turn/started",
          params: { threadId: reviewThreadId, turnId: reviewTurnId, turn: { id: reviewTurnId } },
        });
        await session.client.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: reviewThreadId,
            turnId: reviewTurnId,
            model: "gpt-5.4",
            tokenUsage: { total: req, last: req },
          },
        });
        if (cmd.earlyTerminal) {
          await session.client.emit({
            method: "turn/completed",
            params: {
              threadId: reviewThreadId,
              turnId: reviewTurnId,
              turn: { id: reviewTurnId, status: "completed", output: [] },
            },
          });
        }
        gate.resolve();
        await startPromise;
        if (!cmd.earlyTerminal) {
          await session.client.emit({
            method: "turn/completed",
            params: {
              threadId: reviewThreadId,
              turnId: reviewTurnId,
              turn: { id: reviewTurnId, status: "completed", output: [] },
            },
          });
        }
        reviewExpectedByMonitorId.set(`review:${reviewTurnId}`, req.totalTokens);
        startReviewDelay = undefined;
        startReviewResult = undefined;
      } else if (cmd.kind === "guardianReview") {
        guardianCounter += 1;
        const childId = `guardian-child-${guardianCounter}`;
        let childCum: Breakdown = { ...ZERO };
        if (cmd.mode === "live") {
          await session.client.emit({
            method: "thread/started",
            params: {
              threadId: childId,
              thread: {
                id: childId,
                parentThreadId,
                model: "codex-auto-review",
                reasoningEffort: "low",
                source: { subAgent: { other: "guardian" } },
              },
            },
          });
          for (let call = 1; call <= cmd.calls; call += 1) {
            const req = makeBreakdown(cmd.inputPerCall, 69, cmd.outputPerCall);
            childCum = addBreakdowns(childCum, req);
            await session.client.emit({
              method: "thread/tokenUsage/updated",
              params: {
                threadId: childId,
                turnId: `${childId}-turn-${call}`,
                model: "codex-auto-review",
                tokenUsage: { total: childCum, last: req },
              },
            });
          }
          await session.client.emit({
            method: "turn/completed",
            params: {
              threadId: childId,
              turnId: `${childId}-turn-${cmd.calls}`,
              turn: { id: `${childId}-turn-${cmd.calls}`, status: "completed", output: [] },
            },
          });
        } else {
          for (let call = 1; call <= cmd.calls; call += 1) {
            childCum = addBreakdowns(childCum, makeBreakdown(cmd.inputPerCall, 69, cmd.outputPerCall));
          }
          discoveredInternalThreads.push({
            id: childId,
            source: "codex",
            title: "Guardian review",
            titleSource: "fallback",
            linkedDirectories: [],
            model: "codex-auto-review",
            reasoningEffort: "low",
            updatedAt: 1_760_000_000_000 + guardianCounter * 1_000,
            codexInternalSubAgent: {
              kind: "guardian_review",
              parentThreadId,
            },
          });
          pricingSnapshotsByChild.set(childId, {
            model: "codex-auto-review",
            tokens: childCum,
          });
          const completedNotice: AppServerNotification = {
            method: "item/completed",
            params: {
              threadId: parentThreadId,
              turnId: activeParentTurnId ?? "parent-turn-guardian",
              item: {
                id: `auto-review-${guardianCounter}`,
                type: "autoApprovalReview",
                text: "Auto review: Approved",
                data: {
                  status: "completed",
                  guardianReview: {
                    reviewId: `rev-${guardianCounter}`,
                    threadId: parentThreadId,
                    status: "approved",
                    actionSummary: "Shell command",
                  },
                },
              },
            },
          };
          await session.client.emit(completedNotice);
        }
        guardianExpectedByMonitorId.set(`system:codex-guardian:${childId}`, childCum.totalTokens);
      } else if (cmd.kind === "codexReviewSubAgent") {
        codexReviewCounter += 1;
        const childId = `codex-subagent-review-${codexReviewCounter}`;
        const req = makeBreakdown(cmd.input, cmd.cachedRatio, cmd.output);
        await session.client.emit({
          method: "thread/started",
          params: {
            threadId: childId,
            thread: {
              id: childId,
              parentThreadId,
              model: "gpt-5.4",
              source: { subAgent: "review" },
            },
          },
        });
        await session.client.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: childId,
            turnId: `${childId}-turn-1`,
            model: "gpt-5.4",
            tokenUsage: { total: req, last: req },
          },
        });
        await session.client.emit({
          method: "turn/completed",
          params: {
            threadId: childId,
            turnId: `${childId}-turn-1`,
            turn: { id: `${childId}-turn-1`, status: "completed", output: [] },
          },
        });
        codexReviewExpectedByMonitorId.set(`review:codex:${childId}`, req.totalTokens);
      } else if (cmd.kind === "checkOracle") {
        await assertOracle(`step ${step}`, false);
      }
    }

    await assertOracle("pre-close live", false);
    await session.registry.close();
    await assertOracle("post-close durable", true);
  } finally {
    await session.registry.close();
    db.close();
  }
}

describe("Codex usage accounting cross-layer model-based bug hunt", () => {
  it("pinned: detached review with early usage + early terminal leaves no orphan child usage row", async () => {
    await replayScenario([
      {
        kind: "detachedReviewEarly",
        input: 5_000,
        cachedRatio: 20,
        output: 500,
        earlyTerminal: true,
      },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: Turn-1 stale redelivery of Request 1 does not double-count", async () => {
    await replayScenario([
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "staleRedelivery" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: Turn-1 post-compaction counter reset conserves pre- and post-compaction usage", async () => {
    await replayScenario([
      { kind: "parentRequest", input: 20_000, cachedRatio: 50, output: 1_000, resetCounter: false, omitTurnId: "explicit" },
      { kind: "compact" },
      { kind: "parentRequest", input: 12_000, cachedRatio: 30, output: 600, resetCounter: true, omitTurnId: "explicit" },
      { kind: "completeParentTurn" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: post-restart stale redelivery does not poison cumulative baseline for subsequent inline review", async () => {
    await replayScenario([
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "restartOwner" },
      { kind: "staleRedelivery" },
      { kind: "completeParentTurn" },
      { kind: "inlineNativeReview", input: 5_000, cachedRatio: 20, output: 500, lateUsageAfterTerminal: false },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: stale redelivery flushed mid-turn does not regress cumulativeTotalTokens and over-bill later requests", async () => {
    await replayScenario([
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "staleRedelivery" },
      { kind: "guardianReview", mode: "live", calls: 1, inputPerCall: 10_000, outputPerCall: 200 },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "completeParentTurn" },
      { kind: "staleRedelivery" },
    ]);
  });

  it("pinned: post-restart empty turnId falls back to resumed Codex turn instead of leaking no-turn row", async () => {
    await replayScenario([
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "restartOwner" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "empty" },
      { kind: "completeParentTurn" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: post-restart mid-turn counter reset preserves pre-restart turn usage", async () => {
    await replayScenario([
      { kind: "inlineNativeReview", input: 5_000, cachedRatio: 20, output: 500, lateUsageAfterTerminal: false },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "restartOwner" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: true, omitTurnId: "explicit" },
      { kind: "completeParentTurn" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: post-restart stale redelivery of older superseded turn does not over-bill later turns", async () => {
    await replayScenario([
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "completeParentTurn" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "restartOwner" },
      { kind: "completeParentTurn" },
      { kind: "staleRedelivery" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: compaction followed by monotonic request clears reset flag so stale redelivery does not double-count", async () => {
    await replayScenario([
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "compact" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "staleRedelivery" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: stale pre-reset snapshot arriving after mid-turn counter reset does not over-bill", async () => {
    await replayScenario([
      { kind: "inlineNativeReview", input: 5_000, cachedRatio: 20, output: 500, lateUsageAfterTerminal: false },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: true, omitTurnId: "explicit" },
      { kind: "staleRedelivery" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: inline native review followed by owner restart preserves cumulative baseline for next parent turn", async () => {
    await replayScenario([
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "completeParentTurn" },
      { kind: "inlineNativeReview", input: 5_000, cachedRatio: 20, output: 500, lateUsageAfterTerminal: false },
      { kind: "restartOwner" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "completeParentTurn" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: counter reset followed by owner restart and continuation conserves pre-reset and post-restart work", async () => {
    await replayScenario([
      { kind: "inlineNativeReview", input: 5_000, cachedRatio: 20, output: 500, lateUsageAfterTerminal: false },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: true, omitTurnId: "explicit" },
      { kind: "restartOwner" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: compaction right before turn/completed clears reset flag so post-terminal redelivery does not double-count", async () => {
    await replayScenario([
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "compact" },
      { kind: "completeParentTurn" },
      { kind: "staleRedelivery" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: post-restart stale pre-reset snapshot after counter reset does not over-bill", async () => {
    await replayScenario([
      { kind: "inlineNativeReview", input: 5_000, cachedRatio: 20, output: 500, lateUsageAfterTerminal: false },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: true, omitTurnId: "explicit" },
      { kind: "restartOwner" },
      { kind: "staleRedelivery" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: stale pre-reset snapshot colliding on scalar total after reset is rejected by vector monotonicity", async () => {
    await replayScenario([
      { kind: "inlineNativeReview", input: 5_000, cachedRatio: 20, output: 500, lateUsageAfterTerminal: false },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "parentRequest", input: 3_837, cachedRatio: 0, output: 1_663, resetCounter: true, omitTurnId: "explicit" },
      { kind: "staleRedelivery" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: post-cleanup stale redelivery at same cumulative total does not regress durable post-reset turn usage", async () => {
    await replayScenario([
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "compact" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: true, omitTurnId: "explicit" },
      { kind: "completeParentTurn" },
      { kind: "inlineNativeReview", input: 5_000, cachedRatio: 20, output: 500, lateUsageAfterTerminal: false },
      { kind: "staleRedelivery" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: post-restart stale pre-reset snapshot colliding at equal post-reset scalar total is rejected", async () => {
    await replayScenario([
      { kind: "inlineNativeReview", input: 5_000, cachedRatio: 20, output: 500, lateUsageAfterTerminal: false },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: true, omitTurnId: "explicit" },
      { kind: "parentRequest", input: 2_137, cachedRatio: 0, output: 2_263, resetCounter: false, omitTurnId: "explicit" },
      { kind: "restartOwner" },
      { kind: "staleRedelivery" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: Turn-1 stale pre-reset snapshot with larger output than post-reset request does not over-bill", async () => {
    await replayScenario([
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 101, resetCounter: false, omitTurnId: "explicit" },
      { kind: "compact" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: true, omitTurnId: "explicit" },
      { kind: "staleRedelivery" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: post-restart stale pre-reset snapshot of completed turn after later inline review is rejected", async () => {
    await replayScenario([
      { kind: "inlineNativeReview", input: 5_000, cachedRatio: 20, output: 500, lateUsageAfterTerminal: false },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: true, omitTurnId: "explicit" },
      { kind: "completeParentTurn" },
      { kind: "restartOwner" },
      { kind: "inlineNativeReview", input: 5_000, cachedRatio: 20, output: 500, lateUsageAfterTerminal: false },
      { kind: "staleRedelivery" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: post-restart Turn-1 compaction recovers resumed turn id for post-compaction counter reset", async () => {
    await replayScenario([
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "restartOwner" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "compact" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: true, omitTurnId: "explicit" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: post-restart Turn-1 stale pre-reset snapshot with larger output than post-reset request is rejected", async () => {
    await replayScenario([
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 101, resetCounter: false, omitTurnId: "explicit" },
      { kind: "compact" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: true, omitTurnId: "explicit" },
      { kind: "restartOwner" },
      { kind: "staleRedelivery" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: post-restart duplicate of completed Turn-1 does not block Turn-2 post-reset continuation", async () => {
    await replayScenario([
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 101, resetCounter: false, omitTurnId: "explicit" },
      { kind: "completeParentTurn" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: true, omitTurnId: "explicit" },
      { kind: "restartOwner" },
      { kind: "staleRedelivery" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: stale pre-reset snapshot rejected when vector total - last differs from post-reset priorCum", async () => {
    await replayScenario([
      { kind: "inlineNativeReview", input: 19_376, cachedRatio: 20, output: 3_149, lateUsageAfterTerminal: false },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 662, resetCounter: false, omitTurnId: "explicit" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: true, omitTurnId: "explicit" },
      { kind: "parentRequest", input: 17_714, cachedRatio: 0, output: 3_711, resetCounter: false, omitTurnId: "explicit" },
      { kind: "staleRedelivery" },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "checkOracle" },
    ]);
  });

  it("pinned: post-restart stale pre-reset snapshot with component regression over post-reset total is rejected", async () => {
    await replayScenario([
      { kind: "inlineNativeReview", input: 5_000, cachedRatio: 20, output: 500, lateUsageAfterTerminal: false },
      { kind: "parentRequest", input: 1_000, cachedRatio: 0, output: 100, resetCounter: false, omitTurnId: "explicit" },
      { kind: "parentRequest", input: 3_559, cachedRatio: 0, output: 1_942, resetCounter: true, omitTurnId: "explicit" },
      { kind: "restartOwner" },
      { kind: "staleRedelivery" },
      { kind: "checkOracle" },
    ]);
  });

  it("conserves parent, review, guardian, and subAgentReview usage across arbitrary interleaved lifecycles", async () => {
    await fc.assert(
      fc.asyncProperty(arbScenario, replayScenario),
      { numRuns: 5 },
    );
  }, 60_000);
});
