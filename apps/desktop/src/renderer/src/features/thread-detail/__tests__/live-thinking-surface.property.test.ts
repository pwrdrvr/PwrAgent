import type {
  AppServerBackendKind,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadReasoningEntry,
  AppServerThreadTurnMetadata,
} from "@pwragent/shared/contracts/normalized-app-server";
import { hasReasoningEntryText } from "@pwragent/shared/codex-protocol-items";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  appendTranscriptHistoryPage,
  combineTranscriptEntries,
  createTranscriptHistoryIndex,
} from "../../../lib/segmented-transcript";
import { recordTranscriptAppend, recordTranscriptPrefix } from "../../../lib/transcript-append";
import { projectTranscriptAppend, type TranscriptProjection } from "../transcript-projection";
import {
  buildTranscriptRenderItems,
  selectLivePendingReasoningEntry,
  type TranscriptRenderItem,
} from "../transcript-render-items";

type EntrySpec = {
  kind:
    | "user"
    | "tool"
    | "liveTool"
    | "emptyReasoning"
    | "textReasoning"
    | "review"
    | "commentary"
    | "final";
  turn: number;
  turnStatus: AppServerThreadTurnMetadata["status"];
  reasoningStatus: "in_progress" | "completed";
  alwaysVisible: boolean;
};

const entrySpecArb: fc.Arbitrary<EntrySpec> = fc.record({
  kind: fc.constantFrom(
    "user",
    "tool",
    "liveTool",
    "emptyReasoning",
    "textReasoning",
    "review",
    "commentary",
    "final",
  ),
  turn: fc.integer({ min: 0, max: 3 }),
  turnStatus: fc.constantFrom("in_progress", "completed", "interrupted", undefined),
  reasoningStatus: fc.constantFrom("in_progress", "completed"),
  alwaysVisible: fc.boolean(),
});

function materializeSpecs(specs: readonly EntrySpec[]): {
  entries: AppServerThreadEntry[];
  alwaysVisibleEntryIds: Set<string>;
} {
  const alwaysVisibleEntryIds = new Set<string>();
  const entries = specs.map((spec, index): AppServerThreadEntry => {
    const id = `${spec.kind}-${index}`;
    if (spec.alwaysVisible) {
      alwaysVisibleEntryIds.add(id);
    }
    const turn: AppServerThreadTurnMetadata | undefined = spec.turn
      ? {
          id: `turn-${spec.turn}`,
          ...(spec.turnStatus ? { status: spec.turnStatus } : {}),
          startedAt: 1_000 + spec.turn * 100,
        }
      : undefined;
    switch (spec.kind) {
      case "user":
        return { type: "message", id, role: "user", text: `Prompt ${index}`, turn };
      case "commentary":
        return { type: "message", id, role: "assistant", phase: "commentary", text: `Note ${index}`, turn };
      case "final":
        return { type: "message", id, role: "assistant", phase: "final", text: `Reply ${index}`, turn };
      case "tool":
        return {
          type: "activity",
          id,
          summary: `Read file-${index}.ts`,
          details: [{ id: `d-${index}`, kind: "read", label: `Read file-${index}.ts` }],
          turn,
        };
      case "liveTool":
        return {
          type: "activity",
          id: `live-tools-${index}`,
          summary: `Ran cmd-${index}`,
          details: [{ id: `ld-${index}`, kind: "command", label: `Ran cmd-${index}` }],
          turn,
        };
      case "review":
        return { type: "review", id, review: `Review ${index}`, turn };
      case "emptyReasoning":
        return {
          type: "reasoning",
          id,
          status: spec.reasoningStatus,
          summary: ["  "],
          content: [],
          turn,
        };
      case "textReasoning":
        return {
          type: "reasoning",
          id,
          status: spec.reasoningStatus,
          summary: [`Thought ${index}`],
          content: [],
          turn,
        };
    }
  });
  return { entries, alwaysVisibleEntryIds };
}

function flattenReasoningEntries(items: readonly TranscriptRenderItem[]): AppServerThreadReasoningEntry[] {
  const result: AppServerThreadReasoningEntry[] = [];
  for (const item of items) {
    if (item.type === "entry" && item.entry.type === "reasoning") {
      result.push(item.entry);
    } else if (item.type === "workPhaseGroup") {
      for (const entry of item.entries) {
        if (entry.type === "reasoning") {
          result.push(entry);
        }
      }
    }
  }
  return result;
}

describe("live thinking surface MBT invariants", () => {
  it("never claims settled-turn reasoning into the pending bar when activeTurnId is temporarily absent", () => {
    const entries: AppServerThreadEntry[] = [
      {
        type: "message",
        id: "user-1",
        role: "user",
        text: "First turn",
        turn: { id: "turn-1", status: "completed", startedAt: 1_000, completedAt: 5_000 },
      },
      {
        type: "reasoning",
        id: "rs-stale-turn-1",
        status: "in_progress",
        summary: ["Stale thought from completed turn 1."],
        content: [],
        turn: { id: "turn-1", status: "completed", startedAt: 1_000, completedAt: 5_000 },
      },
    ];

    expect(
      selectLivePendingReasoningEntry({
        entries,
        activeTurnId: undefined,
        pendingStatusText: "Thinking",
      }),
    ).toBeUndefined();
  });

  it("never claims an unturned reasoning entry when a different activeTurnId is running", () => {
    const entries: AppServerThreadEntry[] = [
      {
        type: "reasoning",
        id: "rs-unturned",
        status: "in_progress",
        summary: ["Legacy unturned thought."],
        content: [],
      },
    ];

    expect(
      selectLivePendingReasoningEntry({
        entries,
        activeTurnId: "turn-2",
        pendingStatusText: "Thinking",
      }),
    ).toBeUndefined();
  });

  it("cleanly partitions non-empty reasoning between transcript rows and pending bar while hiding all empty reasoning", () => {
    const tailSpecArb: fc.Arbitrary<EntrySpec> = fc.record({
      kind: fc.constantFrom("emptyReasoning", "textReasoning", "tool", "final"),
      turn: fc.integer({ min: 0, max: 3 }),
      turnStatus: fc.constantFrom("in_progress", "completed", "interrupted", undefined),
      reasoningStatus: fc.constantFrom("in_progress", "completed"),
      alwaysVisible: fc.boolean(),
    });
    fc.assert(
      fc.property(
        fc
          .tuple(
            fc.array(entrySpecArb, { minLength: 0, maxLength: 14, size: "max" }),
            tailSpecArb,
          )
          .map(([prefix, tail]) => [...prefix, tail]),
        fc.constantFrom<string | undefined>("turn-1", "turn-2", "turn-3", undefined),
        fc.constantFrom<string | undefined>("Thinking", "Compacting context", "Reviewing", undefined),
        fc.constantFrom<AppServerBackendKind>("codex", "claude", "acp:antigravity"),
        (specs, activeTurnId, pendingStatusText, backend) => {
          const { entries, alwaysVisibleEntryIds } = materializeSpecs(specs);
          const reviewTurnIds = new Set(
            entries
              .filter((entry) => entry.type === "review" && entry.turn?.id)
              .map((entry) => entry.turn!.id),
          );

          const live = selectLivePendingReasoningEntry({
            entries,
            activeTurnId,
            pendingStatusText,
            alwaysVisibleEntryIds,
          });
          // Passing precomputed reviewTurnIds must agree identically with scanning entries.
          expect(
            selectLivePendingReasoningEntry({
              entries,
              activeTurnId,
              pendingStatusText,
              alwaysVisibleEntryIds,
              reviewTurnIds,
            }),
          ).toBe(live);

          if (live) {
            expect(pendingStatusText).toBe("Thinking");
            expect(live).toBe(entries.at(-1));
            expect(live.status).toBe("in_progress");
            expect(hasReasoningEntryText(live)).toBe(true);
            expect(alwaysVisibleEntryIds.has(live.id)).toBe(false);
            expect(live.turn?.status === undefined || live.turn.status === "in_progress").toBe(true);
            if (activeTurnId) {
              expect(live.turn?.id).toBe(activeTurnId);
            } else if (live.turn?.id) {
              expect(live.turn.status).toBe("in_progress");
            }
            if (live.turn?.id) {
              expect(reviewTurnIds.has(live.turn.id)).toBe(false);
            }
          }

          const items = buildTranscriptRenderItems({
            entries,
            backend,
            activeTurnId,
            alwaysVisibleEntryIds,
            hiddenReasoningEntryId: live?.id,
            now: 120_000,
          });

          const renderedReasoning = flattenReasoningEntries(items);
          for (const entry of renderedReasoning) {
            expect(hasReasoningEntryText(entry)).toBe(true);
            if (live) {
              expect(entry.id).not.toBe(live.id);
            }
          }

          const expectedNonEmptyIds = entries
            .filter(
              (entry): entry is AppServerThreadReasoningEntry =>
                entry.type === "reasoning" && hasReasoningEntryText(entry),
            )
            .map((entry) => entry.id);
          const actualIds = [
            ...renderedReasoning.map((entry) => entry.id),
            ...(live ? [live.id] : []),
          ];
          expect(actualIds).toEqual(expectedNonEmptyIds);
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 60) },
    );
  });

  it("matches cold projection across streaming reasoning tail revisions and empty-reasoning drop cycles", () => {
    type StreamOp =
      | { kind: "append"; entryKind: "user" | "tool" | "emptyReasoning" | "textReasoning" | "reply"; turn: number }
      | { kind: "streamDelta"; delta: string }
      | { kind: "completeTailReasoning"; keepText: boolean }
      | { kind: "dropEmptyTailReasoning" }
      | { kind: "setStatus"; status: string | undefined };

    const opArb: fc.Arbitrary<StreamOp> = fc.oneof(
      fc.record({
        kind: fc.constant("append" as const),
        entryKind: fc.constantFrom("user", "tool", "emptyReasoning", "textReasoning", "reply"),
        turn: fc.integer({ min: 1, max: 3 }),
      }),
      fc.record({ kind: fc.constant("streamDelta" as const), delta: fc.constantFrom(" step", "\n\nnext", "   ") }),
      fc.record({ kind: fc.constant("completeTailReasoning" as const), keepText: fc.boolean() }),
      fc.constant({ kind: "dropEmptyTailReasoning" as const }),
      fc.record({
        kind: fc.constant("setStatus" as const),
        status: fc.constantFrom("Thinking", "Compacting context", undefined),
      }),
    );

    fc.assert(
      fc.property(
        fc.array(opArb, { minLength: 4, maxLength: 30, size: "max" }),
        (ops) => {
          let entries: AppServerThreadEntry[] = [];
          let projection: TranscriptProjection | undefined;
          let activeTurnId: string | undefined = "turn-1";
          let pendingStatusText: string | undefined = "Thinking";
          let seq = 0;

          for (const op of ops) {
            if (op.kind === "setStatus") {
              pendingStatusText = op.status;
            } else if (op.kind === "append") {
              const turnId = `turn-${op.turn}`;
              activeTurnId = turnId;
              const turn: AppServerThreadTurnMetadata = {
                id: turnId,
                status: "in_progress",
                startedAt: 1_000,
              };
              const id = `e-${++seq}`;
              let added: AppServerThreadEntry;
              if (op.entryKind === "user") {
                added = { type: "message", id, role: "user", text: `U ${seq}`, turn };
              } else if (op.entryKind === "tool") {
                added = {
                  type: "activity",
                  id: `live-tools-${seq}`,
                  summary: `Read ${seq}`,
                  details: [{ id: `d-${seq}`, kind: "read", label: `Read ${seq}` }],
                  turn,
                } satisfies AppServerThreadActivityEntry;
              } else if (op.entryKind === "emptyReasoning") {
                added = { type: "reasoning", id, status: "in_progress", summary: [], content: [], turn };
              } else if (op.entryKind === "textReasoning") {
                added = { type: "reasoning", id, status: "in_progress", summary: [`Thought ${seq}`], content: [], turn };
              } else {
                added = { type: "message", id, role: "assistant", phase: "final", text: `A ${seq}`, turn };
              }
              entries = recordTranscriptAppend(entries, [...entries, added]);
            } else if (op.kind === "streamDelta") {
              const tail = entries.at(-1);
              if (tail?.type !== "reasoning" || tail.status !== "in_progress") continue;
              const nextTail: AppServerThreadReasoningEntry = {
                ...tail,
                summary: [(tail.summary[0] ?? "") + op.delta],
              };
              const nextEntries = entries.slice();
              nextEntries[nextEntries.length - 1] = nextTail;
              entries = recordTranscriptPrefix(entries, nextEntries, entries.length - 1);
            } else if (op.kind === "completeTailReasoning") {
              const tail = entries.at(-1);
              if (tail?.type !== "reasoning") continue;
              const nextTail: AppServerThreadReasoningEntry = {
                ...tail,
                status: "completed",
                durationMs: 2_000,
                summary: op.keepText ? (tail.summary.length ? tail.summary : ["Settled thought"]) : [],
                content: op.keepText ? tail.content : [],
              };
              const nextEntries = entries.slice();
              nextEntries[nextEntries.length - 1] = nextTail;
              entries = recordTranscriptPrefix(entries, nextEntries, entries.length - 1);
            } else if (op.kind === "dropEmptyTailReasoning") {
              const tail = entries.at(-1);
              if (tail?.type !== "reasoning" || hasReasoningEntryText(tail)) continue;
              const nextEntries = entries.slice(0, -1);
              entries = recordTranscriptPrefix(entries, nextEntries, nextEntries.length);
            }

            const live = selectLivePendingReasoningEntry({
              entries,
              activeTurnId,
              pendingStatusText,
            });
            const input = {
              entries,
              backend: "codex" as const,
              activeTurnId,
              hiddenReasoningEntryId: live?.id,
              now: 120_000,
            };
            projection = projectTranscriptAppend(input, projection, "thread-mbt");
            expect([...projection.items]).toEqual(buildTranscriptRenderItems(input));
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 40) },
    );
  });

  it("performs zero historical entry reads across streaming reasoning deltas and empty-reasoning cycles on large segmented histories", () => {
    const measureDeltas = (historyCount: number, deltaCount: number) => {
      let historicalVisits = 0;
      const historyIndex = createTranscriptHistoryIndex();
      const pageEntries: AppServerThreadEntry[] = Array.from({ length: historyCount }, (_, i) => {
        const turn = { id: `hist-${Math.floor(i / 2)}`, status: "completed" as const, startedAt: i * 10, completedAt: i * 10 + 5 };
        return {
          id: `hist-${i}`,
          get type() {
            historicalVisits += 1;
            return "message" as const;
          },
          role: i % 2 === 0 ? "user" : "assistant",
          text: `History ${i}`,
          turn,
        } as AppServerThreadEntry;
      });
      const history = appendTranscriptHistoryPage({
        history: undefined,
        index: historyIndex,
        page: {
          backend: "codex",
          threadId: "thread-scale",
          fetchedAt: 1_000,
          replay: {
            entries: pageEntries,
            messages: [],
            pagination: { supportsPagination: true, hasPreviousPage: false },
          },
        },
        tailEntries: [],
      });

      const activeTurn: AppServerThreadTurnMetadata = {
        id: "turn-live",
        status: "in_progress",
        startedAt: 50_000,
      };
      const baseTail: AppServerThreadEntry[] = [
        { type: "message", id: "live-u", role: "user", text: "Go", turn: activeTurn },
        {
          type: "reasoning",
          id: "rs-live",
          status: "in_progress",
          summary: [],
          content: [],
          turn: activeTurn,
        },
      ];
      let entries = combineTranscriptEntries(history, historyIndex, baseTail);
      let live = selectLivePendingReasoningEntry({
        entries,
        activeTurnId: activeTurn.id,
        pendingStatusText: "Thinking",
      });
      expect(live).toBeUndefined();
      let projection = projectTranscriptAppend(
        {
          entries,
          backend: "codex",
          activeTurnId: activeTurn.id,
          hiddenReasoningEntryId: live?.id,
          now: 60_000,
        },
        undefined,
        "thread-scale",
      );

      // Reset after initial cold mount; empty -> first non-empty -> subsequent
      // streaming deltas must not touch history or rebuild render items.
      historicalVisits = 0;
      const initialItemsRef = projection.items;
      for (let step = 1; step <= deltaCount; step += 1) {
        const patchedTail = baseTail.slice();
        patchedTail[1] = {
          type: "reasoning",
          id: "rs-live",
          status: "in_progress",
          summary: [`Initial thought${" delta".repeat(step)}`],
          content: [],
          turn: activeTurn,
        };
        const recordedTail = recordTranscriptPrefix(baseTail, patchedTail, 1);
        entries = combineTranscriptEntries(history, historyIndex, recordedTail);
        live = selectLivePendingReasoningEntry({
          entries,
          activeTurnId: activeTurn.id,
          pendingStatusText: "Thinking",
        });
        expect(live?.id).toBe("rs-live");
        projection = projectTranscriptAppend(
          {
            entries,
            backend: "codex",
            activeTurnId: activeTurn.id,
            hiddenReasoningEntryId: live?.id,
            now: 60_000,
          },
          projection,
          "thread-scale",
        );
        expect(projection.items).toBe(initialItemsRef);
      }
      return historicalVisits;
    };

    expect(measureDeltas(40, 10)).toBe(0);
    expect(measureDeltas(200, 40)).toBe(0);
  });
});
