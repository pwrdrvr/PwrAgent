import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  AppServerThreadActivityEntry,
  AppServerThreadReplay,
  AppServerThreadTurnStatus,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  computeNextCodexArtifactCursor,
  mergePendingTranscriptRepairReplay,
  summarizeScannedTurnsFromReplay,
  type CodexCompletionRecoveryScannedTurn,
} from "../completion-recovery";

function workerActivityEntry(
  id: string,
  workerThreadId: string,
  turnId: string,
): AppServerThreadActivityEntry {
  return {
    type: "activity",
    id,
    summary: `Worker ${workerThreadId}`,
    turn: { id: turnId, status: "completed" },
    details: [{
      id: `${id}-call`,
      kind: "command",
      label: `Worker ${workerThreadId}`,
      command: {
        displayCommand: `Worker ${workerThreadId}`,
        subAgent: {
          backend: "codex",
          origin: "codex-native",
          operation: "complete",
          agents: [{ threadId: workerThreadId, status: "completed" }],
        },
      },
    }],
  };
}

describe("Codex completion recovery pure invariants", () => {
  it("property: cursor advances strictly to the longest settled prefix without crossing open reviews or failures", () => {
    const turnArb = fc.record({
      status: fc.constantFrom<AppServerThreadTurnStatus>(
        "completed",
        "failed",
        "interrupted",
        "cancelled",
        "in_progress",
      ),
      hasEnteredReview: fc.boolean(),
      hasExitedReview: fc.boolean(),
      reviewImportFailed: fc.boolean(),
      linksPreviousAsRoot: fc.boolean(),
    });

    fc.assert(
      fc.property(
        fc.array(turnArb, { minLength: 0, maxLength: 10 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (rawTurns, complete, matchedCursor, usagePersisted, workersRepaired, failedWithoutTurnId) => {
          const previousCoveredTurnId = "turn-prev";
          const failedReviewTurnIds = new Set<string>();
          const scannedTurns: CodexCompletionRecoveryScannedTurn[] = rawTurns.map((spec, index) => {
            const id = `turn-${index}`;
            if (spec.reviewImportFailed) failedReviewTurnIds.add(id);
            return {
              id,
              status: spec.status,
              ...(spec.linksPreviousAsRoot && index > 0 ? { rootTurnId: `turn-${index - 1}` } : {}),
              hasEnteredReview: spec.hasEnteredReview,
              hasExitedReview: spec.hasExitedReview,
            };
          });

          const next = computeNextCodexArtifactCursor({
            previousCoveredTurnId,
            coverage: {
              complete,
              matchedCursor,
              scannedTurns,
              alreadyCoveredTurnIds: [],
            },
            failedReviewTurnIds,
            failedReviewWithoutTurnId: failedWithoutTurnId,
            usagePersisted,
            workersRepaired,
          });

          const baseline = matchedCursor ? previousCoveredTurnId : undefined;
          if (!complete || !usagePersisted || !workersRepaired || failedWithoutTurnId) {
            expect(next).toBe(baseline);
            return;
          }

          const open = new Set<string>();
          for (const turn of scannedTurns) {
            const settled =
              turn.status === "completed"
              || turn.status === "failed"
              || turn.status === "interrupted"
              || turn.status === "cancelled";
            const terminalAborted =
              turn.status === "failed"
              || turn.status === "interrupted"
              || turn.status === "cancelled";
            if (!settled || (!terminalAborted && turn.hasEnteredReview && !turn.hasExitedReview)) {
              open.add(turn.id);
            }
          }
          for (let pass = 0; pass < scannedTurns.length; pass += 1) {
            for (const turn of scannedTurns) {
              if (turn.rootTurnId && open.has(turn.rootTurnId)) open.add(turn.id);
            }
          }
          let expected = baseline;
          for (const turn of scannedTurns) {
            if (open.has(turn.id) || failedReviewTurnIds.has(turn.id)) break;
            expected = turn.id;
          }
          expect(next).toBe(expected);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("property: queued transcript repair coalescing monotonically retains codex-native workers across partial replays", () => {
    const stepArb = fc.record({
      hasPreviousPage: fc.boolean(),
      workerIds: fc.uniqueArray(fc.constantFrom("w-1", "w-2", "w-3", "w-4"), { maxLength: 3 }),
    });

    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 8 }), (steps) => {
        let merged: AppServerThreadReplay | undefined;
        let expectedWorkers = new Set<string>();

        for (let stepIndex = 0; stepIndex < steps.length; stepIndex += 1) {
          const step = steps[stepIndex]!;
          const incoming: AppServerThreadReplay = {
            entries: step.workerIds.map((wid) => workerActivityEntry(`act-${wid}`, wid, `turn-${stepIndex}`)),
            messages: [],
            pagination: {
              supportsPagination: true,
              hasPreviousPage: step.hasPreviousPage,
            },
          };
          merged = mergePendingTranscriptRepairReplay(merged, incoming);
          if (!step.hasPreviousPage) {
            expectedWorkers = new Set(step.workerIds);
          } else {
            for (const wid of step.workerIds) expectedWorkers.add(wid);
          }

          const actualWorkers = new Set(
            merged.entries.flatMap((entry) =>
              entry.type === "activity"
                ? entry.details.flatMap((detail) =>
                    detail.command?.subAgent?.origin === "codex-native"
                      ? detail.command.subAgent.agents.map((agent) => agent.threadId)
                      : [],
                  )
                : [],
            ),
          );
          expect(actualWorkers).toEqual(expectedWorkers);
        }
      }),
      { numRuns: 50 },
    );
  });

  it("upgrades an in_progress split-review child header once replay reconciliation settles its entry metadata", () => {
    const replay: AppServerThreadReplay = {
      entries: [
        {
          type: "review",
          id: "rev-start",
          review: "current changes",
          displayText: "Started review",
          turn: { id: "turn-outer", status: "completed" },
        },
        {
          type: "message",
          id: "child-msg",
          role: "assistant",
          text: "Inner review findings",
          turn: { id: "turn-child", rootTurnId: "turn-outer", status: "completed" },
        },
        {
          type: "review",
          id: "rev-exit",
          review: "All good.",
          turn: { id: "turn-outer", status: "completed" },
        },
      ],
      messages: [],
      pagination: { supportsPagination: true, hasPreviousPage: false },
    };

    const scannedTurns = summarizeScannedTurnsFromReplay(replay, [
      { id: "turn-child", rootTurnId: "turn-outer", status: "in_progress" },
      { id: "turn-outer", status: "completed" },
    ]);
    expect(scannedTurns).toEqual([
      {
        id: "turn-child",
        rootTurnId: "turn-outer",
        status: "completed",
        hasEnteredReview: false,
        hasExitedReview: false,
      },
      {
        id: "turn-outer",
        status: "completed",
        hasEnteredReview: true,
        hasExitedReview: true,
      },
    ]);

    const next = computeNextCodexArtifactCursor({
      previousCoveredTurnId: "turn-0",
      coverage: {
        complete: true,
        matchedCursor: true,
        scannedTurns,
        alreadyCoveredTurnIds: [],
      },
      failedReviewTurnIds: new Set(),
      failedReviewWithoutTurnId: false,
      usagePersisted: true,
      workersRepaired: true,
    });
    expect(next).toBe("turn-outer");
  });

  it("propagates open rootTurnId chains in O(N) without quadratic blowup", () => {
    const count = 2000;
    const scannedTurns: CodexCompletionRecoveryScannedTurn[] = [
      {
        id: "turn-0",
        status: "completed",
        hasEnteredReview: false,
        hasExitedReview: false,
      },
      {
        id: "turn-1",
        status: "in_progress",
        hasEnteredReview: false,
        hasExitedReview: false,
      },
    ];
    // Reverse order forces O(N^2) passes if propagation scans linearly without a graph queue.
    for (let index = count; index >= 2; index -= 1) {
      scannedTurns.push({
        id: `turn-${index}`,
        status: "completed",
        rootTurnId: `turn-${index - 1}`,
        hasEnteredReview: false,
        hasExitedReview: false,
      });
    }

    const next = computeNextCodexArtifactCursor({
      previousCoveredTurnId: undefined,
      coverage: {
        complete: true,
        matchedCursor: false,
        scannedTurns,
        alreadyCoveredTurnIds: [],
      },
      failedReviewTurnIds: new Set(),
      failedReviewWithoutTurnId: false,
      usagePersisted: true,
      workersRepaired: true,
    });
    expect(next).toBe("turn-0");
  });

  it("does not permanently pin cursor on failed, interrupted, or cancelled native reviews without exitedReviewMode", () => {
    for (const status of ["failed", "interrupted", "cancelled"] as const) {
      const next = computeNextCodexArtifactCursor({
        previousCoveredTurnId: "turn-0",
        coverage: {
          complete: true,
          matchedCursor: true,
          scannedTurns: [
            {
              id: "turn-aborted-review",
              status,
              hasEnteredReview: true,
              hasExitedReview: false,
            },
            {
              id: "turn-after",
              status: "completed",
              hasEnteredReview: false,
              hasExitedReview: false,
            },
          ],
          alreadyCoveredTurnIds: [],
        },
        failedReviewTurnIds: new Set(),
        failedReviewWithoutTurnId: false,
        usagePersisted: true,
        workersRepaired: true,
      });
      expect(next).toBe("turn-after");
    }

    // A non-aborted completed turn with enteredReviewMode and no exitedReviewMode
    // still holds the cursor open (e.g., split native review awaiting exit).
    const openNext = computeNextCodexArtifactCursor({
      previousCoveredTurnId: "turn-0",
      coverage: {
        complete: true,
        matchedCursor: true,
        scannedTurns: [
          {
            id: "turn-open-review",
            status: "completed",
            hasEnteredReview: true,
            hasExitedReview: false,
          },
          {
            id: "turn-after",
            status: "completed",
            hasEnteredReview: false,
            hasExitedReview: false,
          },
        ],
        alreadyCoveredTurnIds: [],
      },
      failedReviewTurnIds: new Set(),
      failedReviewWithoutTurnId: false,
      usagePersisted: true,
      workersRepaired: true,
    });
    expect(openNext).toBe("turn-0");
  });
});
