import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  AppServerReadThreadResponse,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  evaluateBoundedWindowContinuity,
  recordObservedLiveTurn,
} from "../bounded-window-continuity";
import {
  appendTranscriptHistoryPage,
  combineTranscriptEntries,
  combineTranscriptResponse,
  createTranscriptHistoryIndex,
  prependTranscriptHistoryPage,
  type LoadedTranscriptHistory,
} from "../segmented-transcript";

type TurnRecord = {
  turnId: string;
  entries: AppServerThreadEntry[];
};

function makeMessage(
  id: string,
  role: "user" | "assistant",
  text: string,
  turnId: string,
  status: "in_progress" | "completed" = "completed",
): AppServerThreadMessageEntry {
  return {
    type: "message",
    id,
    role,
    text,
    turn: { id: turnId, status },
  };
}

function makeWindowResponse(params: {
  entries: AppServerThreadEntry[];
  membership: string;
  hasPreviousPage: boolean;
  previousCursor?: string;
  deferred?: boolean;
  fragments?: NonNullable<AppServerReadThreadResponse["replay"]["pagination"]["window"]>["fragments"];
}): AppServerReadThreadResponse {
  const { entries, membership, hasPreviousPage, previousCursor, deferred = true, fragments = [] } = params;
  return {
    backend: "codex",
    threadId: "thread-prop",
    fetchedAt: 1_000,
    replay: {
      entries,
      messages: entries
        .filter((entry): entry is AppServerThreadMessageEntry => entry.type === "message")
        .map(({ type: _type, ...message }) => message),
      pagination: {
        supportsPagination: true,
        hasPreviousPage,
        ...(previousCursor ? { previousCursor } : {}),
        window: {
          membership,
          deferred,
          fragments,
        },
      },
    },
  };
}

type Op =
  | { kind: "sendNextTurn"; viaOptimisticOnly: boolean; replyCount: number }
  | { kind: "appendInCurrentTurn"; rollOffCount: number }
  | { kind: "loadEarlier" }
  | { kind: "midTurnJump" }
  | { kind: "disconnectAndMissTurns"; missedTurns: number }
  | { kind: "restart" };

describe("bounded-window-continuity properties", () => {
  it("property: monotonic visibility holds across sends, narrow 1-turn windows, overlapping roll-offs, and Load earlier, while refusing unproven jumps and post-disconnect gaps", () => {
    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("sendNextTurn" as const),
        viaOptimisticOnly: fc.boolean(),
        replyCount: fc.integer({ min: 0, max: 3 }),
      }),
      fc.record({
        kind: fc.constant("appendInCurrentTurn" as const),
        rollOffCount: fc.integer({ min: 0, max: 2 }),
      }),
      fc.constant({ kind: "loadEarlier" as const }),
      fc.constant({ kind: "midTurnJump" as const }),
      fc.record({
        kind: fc.constant("disconnectAndMissTurns" as const),
        missedTurns: fc.integer({ min: 2, max: 3 }),
      }),
      fc.constant({ kind: "restart" as const }),
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        fc.array(opArb, { minLength: 1, maxLength: 18, size: "max" }),
        (initialTurnCount, ops) => {
          // Owner ground truth: contiguous ordered turns.
          const ownerTurns: TurnRecord[] = [];
          let nextTurnSeq = 0;
          let nextItemSeq = 0;
          let membershipSeq = 0;
          const makeTurn = (replyCount: number): TurnRecord => {
            const turnId = `turn-${++nextTurnSeq}`;
            const entries: AppServerThreadEntry[] = [
              makeMessage(`u-${++nextItemSeq}`, "user", `Prompt ${turnId}`, turnId),
            ];
            for (let i = 0; i < replyCount; i += 1) {
              entries.push(
                makeMessage(`a-${++nextItemSeq}`, "assistant", `Reply ${turnId}-${i}`, turnId),
              );
            }
            return { turnId, entries };
          };
          for (let i = 0; i < initialTurnCount; i += 1) {
            ownerTurns.push(makeTurn(1));
          }

          // Initial viewer state: Codex-style 1-turn head window of the newest turn.
          const initialTurn = ownerTurns[ownerTurns.length - 1]!;
          let currentResponse = makeWindowResponse({
            entries: [...initialTurn.entries],
            membership: `m-${++membershipSeq}`,
            hasPreviousPage: ownerTurns.length > 1,
            previousCursor: ownerTurns.length > 1 ? `pwf3:window:before-${initialTurn.turnId}` : undefined,
          });
          let loadedHistory: LoadedTranscriptHistory | undefined;
          let historyIndex = createTranscriptHistoryIndex();
          let previousPageTurnIds: ReadonlySet<string> = new Set([initialTurn.turnId]);
          const observedLiveTurns = new Map<string, Set<string>>();
          let continuousStream = true;

          // Oracle: the exact flat contiguous slice of owner entries currently displayed.
          const allOwnerEntries = () => ownerTurns.flatMap((turn) => turn.entries);
          let oracleVisibleIds = initialTurn.entries.map((entry) => entry.id);

          const applyFreshWindow = (params: {
            fresh: AppServerReadThreadResponse;
            restart?: boolean;
            optimisticEntries?: AppServerThreadEntry[];
          }) => {
            const continuity = evaluateBoundedWindowContinuity({
              currentResponse,
              freshResponse: params.fresh,
              restart: Boolean(params.restart),
              hydratedFromOwner: true,
              continuousStream,
              previousPageTurnIds,
              observedLiveTurnIds: observedLiveTurns.get("t"),
              optimisticEntries: params.optimisticEntries ?? [],
              matchesOptimisticUserMessage: (freshEntry, opt) =>
                freshEntry.role === opt.role && freshEntry.text === opt.text,
            });
            if (continuity.unprovenWindow || params.restart) {
              loadedHistory = undefined;
              historyIndex = createTranscriptHistoryIndex();
            } else if (
              continuity.archivedPrefixEntries.length > 0
              && params.fresh.replay.pagination.hasPreviousPage
            ) {
              loadedHistory = appendTranscriptHistoryPage({
                history: loadedHistory,
                index: historyIndex,
                page: {
                  ...currentResponse,
                  replay: {
                    ...currentResponse.replay,
                    entries: continuity.archivedPrefixEntries,
                  },
                },
                tailEntries: params.fresh.replay.entries,
              });
            }
            if (!params.fresh.replay.pagination.hasPreviousPage) {
              loadedHistory = undefined;
              historyIndex = createTranscriptHistoryIndex();
            }
            currentResponse = params.fresh;
            previousPageTurnIds = new Set(
              params.fresh.replay.entries
                .map((entry) => entry.turn?.id)
                .filter((id): id is string => id !== undefined),
            );
            continuousStream = true;
            return continuity;
          };

          const visibleIds = () =>
            combineTranscriptEntries(loadedHistory, historyIndex, currentResponse.replay.entries)
              .map((entry) => entry.id);

          for (const op of ops) {
            if (op.kind === "sendNextTurn") {
              const turn = makeTurn(op.replyCount);
              ownerTurns.push(turn);
              const optimisticEntries: AppServerThreadEntry[] = [];
              if (op.viaOptimisticOnly) {
                const userMsg = turn.entries[0] as AppServerThreadMessageEntry;
                optimisticEntries.push({
                  type: "message",
                  id: `optimistic-${nextItemSeq}`,
                  role: "user",
                  text: userMsg.text,
                });
              } else {
                recordObservedLiveTurn(observedLiveTurns, "t", turn.turnId);
              }
              const fresh = makeWindowResponse({
                entries: [...turn.entries],
                membership: `m-${++membershipSeq}`,
                hasPreviousPage: true,
                previousCursor: `pwf3:window:before-${turn.turnId}`,
              });
              const beforeCombined = combineTranscriptResponse({
                history: loadedHistory,
                index: historyIndex,
                response: currentResponse,
              });
              const expectedCursor = beforeCombined?.replay.pagination.previousCursor;
              const expectedHasPrev = beforeCombined?.replay.pagination.hasPreviousPage;

              const result = applyFreshWindow({ fresh, optimisticEntries });
              expect(result.unprovenWindow).toBe(false);
              expect(result.provenWindowAdvance).toBe(true);

              oracleVisibleIds = [...oracleVisibleIds, ...turn.entries.map((entry) => entry.id)];
              expect(visibleIds()).toEqual(oracleVisibleIds);
              const afterCombined = combineTranscriptResponse({
                history: loadedHistory,
                index: historyIndex,
                response: currentResponse,
              });
              expect(afterCombined?.replay.pagination.hasPreviousPage).toBe(expectedHasPrev);
              expect(afterCombined?.replay.pagination.previousCursor).toBe(expectedCursor);
            } else if (op.kind === "appendInCurrentTurn") {
              const latestTurn = ownerTurns[ownerTurns.length - 1]!;
              const appended = makeMessage(
                `a-${++nextItemSeq}`,
                "assistant",
                `Delta ${nextItemSeq}`,
                latestTurn.turnId,
              );
              latestTurn.entries.push(appended);

              const currentTail = currentResponse.replay.entries;
              const rollOff = Math.min(op.rollOffCount, Math.max(0, currentTail.length - 1));
              const nextWindowEntries = [...currentTail.slice(rollOff), appended];
              const totalOwner = allOwnerEntries();
              const freshHasPrev = nextWindowEntries.length < totalOwner.length;
              const fresh = makeWindowResponse({
                entries: nextWindowEntries,
                membership: `m-${++membershipSeq}`,
                hasPreviousPage: freshHasPrev,
                previousCursor: freshHasPrev ? `pwf3:window:before-${nextWindowEntries[0]!.id}` : undefined,
              });

              const result = applyFreshWindow({ fresh });
              expect(result.unprovenWindow).toBe(false);
              expect(result.provenWindowAdvance).toBe(true);

              oracleVisibleIds = [...oracleVisibleIds, appended.id];
              expect(visibleIds()).toEqual(oracleVisibleIds);
            } else if (op.kind === "loadEarlier") {
              const oldestVisibleId = visibleIds()[0];
              const ownerAll = allOwnerEntries();
              const oldestIdx = ownerAll.findIndex((entry) => entry.id === oldestVisibleId);
              if (oldestIdx <= 0) continue;
              const olderStart = Math.max(0, oldestIdx - 2);
              const olderSlice = ownerAll.slice(olderStart, oldestIdx);
              const olderPage = makeWindowResponse({
                entries: olderSlice,
                membership: `m-${++membershipSeq}`,
                hasPreviousPage: olderStart > 0,
                previousCursor: olderStart > 0 ? `pwf3:window:before-${olderSlice[0]!.id}` : undefined,
              });
              loadedHistory = prependTranscriptHistoryPage({
                history: loadedHistory,
                index: historyIndex,
                page: olderPage,
                tailEntries: currentResponse.replay.entries,
              });
              oracleVisibleIds = [...olderSlice.map((entry) => entry.id), ...oracleVisibleIds];
              expect(visibleIds()).toEqual(oracleVisibleIds);
            } else if (op.kind === "midTurnJump") {
              // Add 2 unseen entries to the current turn and jump straight to the 2nd.
              const latestTurn = ownerTurns[ownerTurns.length - 1]!;
              const skipped = makeMessage(`a-${++nextItemSeq}`, "assistant", "Skipped", latestTurn.turnId);
              const jumped = makeMessage(`a-${++nextItemSeq}`, "assistant", "Jumped", latestTurn.turnId);
              latestTurn.entries.push(skipped, jumped);

              const fresh = makeWindowResponse({
                entries: [jumped],
                membership: `m-${++membershipSeq}`,
                hasPreviousPage: true,
                previousCursor: `pwf3:window:before-${jumped.id}`,
              });
              const result = applyFreshWindow({ fresh });
              // Must refuse to bridge an unproven mid-turn jump!
              expect(result.unprovenWindow).toBe(true);
              expect(result.provenWindowAdvance).toBe(false);
              oracleVisibleIds = [jumped.id];
              expect(visibleIds()).toEqual(oracleVisibleIds);
            } else if (op.kind === "disconnectAndMissTurns") {
              continuousStream = false;
              observedLiveTurns.delete("t");
              let latestTurn!: TurnRecord;
              for (let i = 0; i < op.missedTurns; i += 1) {
                latestTurn = makeTurn(1);
                ownerTurns.push(latestTurn);
              }
              const fresh = makeWindowResponse({
                entries: [...latestTurn.entries],
                membership: `m-${++membershipSeq}`,
                hasPreviousPage: true,
                previousCursor: `pwf3:window:before-${latestTurn.turnId}`,
              });
              const result = applyFreshWindow({ fresh });
              // Must refuse to bridge across a disconnect with unseen turns!
              expect(result.unprovenWindow).toBe(true);
              expect(result.provenWindowAdvance).toBe(false);
              oracleVisibleIds = latestTurn.entries.map((entry) => entry.id);
              expect(visibleIds()).toEqual(oracleVisibleIds);
            } else {
              const latestTurn = ownerTurns[ownerTurns.length - 1]!;
              const fresh = makeWindowResponse({
                entries: [...latestTurn.entries],
                membership: `m-${++membershipSeq}`,
                hasPreviousPage: ownerTurns.length > 1,
                previousCursor: ownerTurns.length > 1 ? `pwf3:window:before-${latestTurn.turnId}` : undefined,
              });
              applyFreshWindow({ fresh, restart: true });
              oracleVisibleIds = latestTurn.entries.map((entry) => entry.id);
              expect(visibleIds()).toEqual(oracleVisibleIds);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("refuses to bridge when a split >16 KiB partial fragment jumps past an unseen earlier piece", () => {
    const currentResponse = makeWindowResponse({
      entries: [makeMessage("long-msg", "assistant", "prefix-chunk", "turn-1", "in_progress")],
      membership: "m-1",
      hasPreviousPage: true,
      previousCursor: "pwf3:window:c1",
      fragments: [{ id: "long-msg", turnId: "turn-1", bytes: 12, trailingBytes: 0, partial: false }],
    });
    const freshResponse = makeWindowResponse({
      entries: [makeMessage("long-msg", "assistant", "jumped-suffix", "turn-1", "in_progress")],
      membership: "m-2",
      hasPreviousPage: true,
      previousCursor: "pwf3:window:c2",
      fragments: [{ id: "long-msg", turnId: "turn-1", bytes: 13, trailingBytes: 0, partial: true }],
    });

    const result = evaluateBoundedWindowContinuity({
      currentResponse,
      freshResponse,
      restart: false,
      hydratedFromOwner: true,
      continuousStream: true,
      previousPageTurnIds: new Set(["turn-1"]),
      observedLiveTurnIds: new Set(["turn-1"]),
      optimisticEntries: [],
    });

    expect(result.unprovenWindow).toBe(true);
    expect(result.provenWindowAdvance).toBe(false);
    expect(result.archivedPrefixEntries).toEqual([]);
  });

  it("scaling: archiving n/2n/4n narrow 1-turn windows does O(1) work per turn without scanning loadedHistory", () => {
    for (const turnCount of [16, 32, 64]) {
      let currentResponse = makeWindowResponse({
        entries: [
          makeMessage("u-0", "user", "Prompt 0", "turn-0"),
          makeMessage("a-0", "assistant", "Reply 0", "turn-0"),
        ],
        membership: "m-0",
        hasPreviousPage: true,
        previousCursor: "pwf3:window:before-0",
      });
      let loadedHistory: LoadedTranscriptHistory | undefined;
      const historyIndex = createTranscriptHistoryIndex();
      let previousPageTurnIds: ReadonlySet<string> = new Set(["turn-0"]);
      const observedLiveTurns = new Map<string, Set<string>>();
      let oldestPageReads = 0;

      for (let i = 1; i <= turnCount; i += 1) {
        const turnId = `turn-${i}`;
        recordObservedLiveTurn(observedLiveTurns, "t", turnId);
        const fresh = makeWindowResponse({
          entries: [
            makeMessage(`u-${i}`, "user", `Prompt ${i}`, turnId),
            makeMessage(`a-${i}`, "assistant", `Reply ${i}`, turnId),
          ],
          membership: `m-${i}`,
          hasPreviousPage: true,
          previousCursor: `pwf3:window:before-${i}`,
        });
        const continuity = evaluateBoundedWindowContinuity({
          currentResponse,
          freshResponse: fresh,
          restart: false,
          hydratedFromOwner: true,
          continuousStream: true,
          previousPageTurnIds,
          observedLiveTurnIds: observedLiveTurns.get("t"),
          optimisticEntries: [],
        });
        expect(continuity.unprovenWindow).toBe(false);
        expect(continuity.archivedPrefixEntries).toHaveLength(2);
        loadedHistory = appendTranscriptHistoryPage({
          history: loadedHistory,
          index: historyIndex,
          page: {
            ...currentResponse,
            replay: {
              ...currentResponse.replay,
              entries: continuity.archivedPrefixEntries,
            },
          },
          tailEntries: fresh.replay.entries,
        });
        if (i === 1 && loadedHistory.oldestPage) {
          loadedHistory.oldestPage.entries = new Proxy(loadedHistory.oldestPage.entries, {
            get(target, prop, receiver) {
              if (prop === "0") oldestPageReads += 1;
              return Reflect.get(target, prop, receiver);
            },
          });
        }
        currentResponse = fresh;
        previousPageTurnIds = new Set([turnId]);
      }

      // Appending newer pages never traverses or rescans older archived pages.
      expect(oldestPageReads).toBe(0);
      expect(loadedHistory?.entryCount).toBe(turnCount * 2);
      expect(loadedHistory?.pagination.previousCursor).toBe("pwf3:window:before-0");
    }
  });
});
