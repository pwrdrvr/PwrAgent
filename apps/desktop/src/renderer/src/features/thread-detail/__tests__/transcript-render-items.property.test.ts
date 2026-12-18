import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  AppServerBackendKind,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
  AppServerThreadPlanEntry,
  AppServerThreadReasoningEntry,
  AppServerThreadTurnMetadata,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  ACTIVE_WORK_GROUP_THRESHOLD_MS,
  buildTranscriptRenderItems,
  isConcreteWorkEntry,
  type TranscriptRenderItem,
} from "../transcript-render-items";
import { applyProtocolActivityNotice } from "../protocol-activity-entries";

type ActiveStep = "read" | "command" | "reply" | "steer";

const activeStepArb = fc.constantFrom<ActiveStep>("read", "command", "reply", "steer");

function buildActiveEntries(steps: ActiveStep[]): AppServerThreadEntry[] {
  const turn = {
    id: "turn-active",
    status: "in_progress" as const,
    startedAt: 1_000,
  };
  return steps.map((step, index): AppServerThreadEntry => {
    switch (step) {
      case "read":
        return {
          type: "activity",
          id: `read-${index}`,
          summary: `Read file-${index}.ts`,
          details: [
            {
              id: `d-${index}`,
              kind: "read",
              label: `Read file-${index}.ts`,
              path: `/repo/src/dir-${index}/file-${index}.ts`,
            },
          ],
          turn,
        } satisfies AppServerThreadActivityEntry;
      case "command":
        return {
          type: "activity",
          id: `cmd-${index}`,
          summary: `pnpm test ${index}`,
          details: [
            {
              id: `d-${index}`,
              kind: "command",
              label: `pnpm test ${index}`,
              command: {
                displayCommand: `pnpm test ${index}`,
                source: "shell",
              },
            },
          ],
          turn,
        } satisfies AppServerThreadActivityEntry;
      case "reply":
        return {
          type: "message",
          id: `reply-${index}`,
          role: "assistant",
          phase: "final",
          text: `Interim reply ${index}.`,
          turn,
        } satisfies AppServerThreadMessageEntry;
      case "steer":
        return {
          type: "message",
          id: `steer-${index}`,
          role: "user",
          text: `Steer ${index}.`,
          turn,
        } satisfies AppServerThreadMessageEntry;
    }
  });
}

describe("buildTranscriptRenderItems active-turn grouping properties", () => {
  it("preserves entry order, anchors one expanded group per steer-delimited segment, and keeps active groups collapsible", () => {
    fc.assert(
      fc.property(
        fc.array(activeStepArb, { minLength: 1, maxLength: 18 }),
        fc.integer({ min: 1_000, max: 180_000 }),
        (steps, now) => {
          const entries = buildActiveEntries(steps);
          const items = buildTranscriptRenderItems({
            entries,
            backend: "acp:antigravity",
            activeTurnId: "turn-active",
            now,
          });

          // Every entry appears exactly once in its original order.
          const flattened = items.flatMap((item) =>
            item.type === "workPhaseGroup"
              ? item.entries
              : item.type === "entry"
                ? [item.entry]
                : [],
          );
          expect(flattened).toEqual(entries);

          // No two adjacent top-level concrete work entries ever remain ungrouped.
          for (let index = 0; index < items.length - 1; index += 1) {
            const current = items[index]!;
            const next = items[index + 1]!;
            const bothTopLevelWork =
              current.type === "entry"
              && next.type === "entry"
              && isConcreteWorkEntry(current.entry)
              && isConcreteWorkEntry(next.entry);
            expect(bothTopLevelWork).toBe(false);
          }

          // Every active-turn work group is collapsible and starts expanded; at
          // most one (the first) carries the live "Working for" elapsed clock.
          let activeClockCount = 0;
          for (const item of items) {
            if (item.type !== "workPhaseGroup") {
              continue;
            }
            expect(item.collapsible).toBe(true);
            expect(item.defaultExpanded).toBe(true);
            if (item.activeStartedAt !== undefined) {
              activeClockCount += 1;
              expect(item.id).toBe("work:turn-active:active");
            }
          }
          expect(activeClockCount).toBeLessThanOrEqual(1);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("preserves unchanged active work group entries array identity across streaming deltas", () => {
    const turn = {
      id: "turn-stream",
      status: "in_progress" as const,
      startedAt: 1_000,
    };
    const baseEntries: AppServerThreadEntry[] = [];
    for (let group = 0; group < 4; group += 1) {
      for (let step = 0; step < 3; step += 1) {
        baseEntries.push({
          type: "activity",
          id: `read-${group}-${step}`,
          summary: `Read file-${step}.ts`,
          details: [
            {
              id: `d-${group}-${step}`,
              kind: "read",
              label: `Read file-${step}.ts`,
              path: `/repo/src/file-${step}.ts`,
            },
          ],
          turn,
        });
      }
      baseEntries.push({
        type: "message",
        id: `interim-${group}`,
        role: "assistant",
        phase: "commentary",
        text: `Interim ${group}`,
        turn,
      });
    }
    const tailMessage: AppServerThreadMessageEntry = {
      type: "message",
      id: "streaming-tail",
      role: "assistant",
      phase: "final",
      text: "Streaming",
      turn,
    };

    const initial = buildTranscriptRenderItems({
      entries: [...baseEntries, tailMessage],
      activeTurnId: turn.id,
      now: 90_000,
    });
    const initialRefs = initial
      .filter((item) => item.type === "workPhaseGroup")
      .map((item) => item.entries);
    expect(initialRefs).toHaveLength(1);

    for (let delta = 1; delta <= 20; delta += 1) {
      const next = buildTranscriptRenderItems({
        entries: [...baseEntries, { ...tailMessage, text: `Streaming ${delta}` }],
        activeTurnId: turn.id,
        now: 90_000 + delta * 100,
      });
      const nextRefs = next
        .filter((item) => item.type === "workPhaseGroup")
        .map((item) => item.entries);
      expect(nextRefs).toHaveLength(1);
      expect(nextRefs[0]).toBe(initialRefs[0]);
    }
  });
});

type WholeTurnStep =
  | "read"
  | "command"
  | "fileEdit"
  | "reasoning"
  | "commentary"
  | "interimReply"
  | "plan";

const wholeTurnStepArb = fc.constantFrom<WholeTurnStep>(
  "read",
  "command",
  "fileEdit",
  "reasoning",
  "commentary",
  "interimReply",
  "plan",
);

const backendArb = fc.constantFrom<AppServerBackendKind>(
  "codex",
  "claude",
  "acp:antigravity",
);

type OverlayKind = "autoReview" | "hook" | "deniedGuardian" | "launchedTodo";
const overlayKindArb = fc.constantFrom<OverlayKind>(
  "autoReview",
  "hook",
  "deniedGuardian",
  "launchedTodo",
);

function buildWholeTurnEntries(params: {
  steps: readonly WholeTurnStep[];
  turn: AppServerThreadTurnMetadata;
  mode: "live" | "replay";
  backend: AppServerBackendKind;
  overlay?: { kind: OverlayKind; position: number };
}): { entries: AppServerThreadEntry[]; overlayId?: string } {
  const { steps, turn, mode, backend, overlay } = params;
  const entries: AppServerThreadEntry[] = [
    {
      type: "message",
      id: `user-${turn.id}`,
      role: "user",
      text: "Implement PWR-275.",
      turn,
    },
  ];
  const toolId = (prefix: string, index: number) =>
    mode === "live" ? `live-tools-${turn.id}-${index}` : `${prefix}-${index}`;

  for (const [index, step] of steps.entries()) {
    switch (step) {
      case "read":
        entries.push({
          type: "activity",
          id: toolId("read", index),
          summary: `Read file-${index}.ts`,
          status: "completed",
          details: [
            {
              id: `d-${index}`,
              kind: "read",
              label: `Read file-${index}.ts`,
              path: `/repo/src/file-${index}.ts`,
            },
          ],
          turn,
        } satisfies AppServerThreadActivityEntry);
        break;
      case "command":
        entries.push({
          type: "activity",
          id: toolId("cmd", index),
          summary: `Ran pnpm test ${index}`,
          status: "completed",
          details: [
            {
              id: `d-${index}`,
              kind: "command",
              label: `pnpm test ${index}`,
              command: {
                displayCommand: `pnpm test ${index}`,
                source: "shell",
              },
            },
          ],
          turn,
        } satisfies AppServerThreadActivityEntry);
        break;
      case "fileEdit":
        entries.push({
          type: "activity",
          id: toolId("edit", index),
          summary: `Edited file-${index}.ts`,
          status: "completed",
          details: [
            {
              id: `d-${index}`,
              kind: "write",
              label: `Update file-${index}.ts`,
              path: `/repo/src/file-${index}.ts`,
              fileDiff: {
                kind: "update",
                additions: 2,
                removals: 1,
                diff: `@@ -1 +1 @@\n-old${index}\n+new${index}\n`,
              },
            },
          ],
          turn,
        } satisfies AppServerThreadActivityEntry);
        break;
      case "reasoning":
        entries.push({
          type: "reasoning",
          id: `reason-${index}`,
          status: "completed",
          durationMs: 1_200,
          summary: [`Reasoning step ${index}`],
          content: [],
          turn,
        } satisfies AppServerThreadReasoningEntry);
        break;
      case "commentary":
        entries.push({
          type: "message",
          id: `commentary-${index}`,
          role: "assistant",
          phase: "commentary",
          text: `Progress update ${index}.`,
          turn,
        } satisfies AppServerThreadMessageEntry);
        break;
      case "interimReply":
        entries.push({
          type: "message",
          id: `interim-reply-${index}`,
          role: "assistant",
          ...(backend === "acp:antigravity" ? { phase: "final" as const } : {}),
          text: `Interim assistant note ${index}.`,
          turn,
        } satisfies AppServerThreadMessageEntry);
        break;
      case "plan":
        entries.push({
          type: "plan",
          id: `plan-${index}`,
          explanation: `Plan ${index}`,
          steps: [{ step: `Step ${index}`, status: "completed" }],
          turn,
        } satisfies AppServerThreadPlanEntry);
        break;
    }
  }

  let overlayId: string | undefined;
  if (overlay) {
    const overlayEntry = buildOverlayEntry(overlay.kind, turn);
    overlayId = overlayEntry.id;
    const insertAt = 1 + (overlay.position % entries.length);
    entries.splice(insertAt, 0, overlayEntry);
  }
  return { entries, overlayId };
}

function buildOverlayEntry(
  kind: OverlayKind,
  turn: AppServerThreadTurnMetadata,
): AppServerThreadActivityEntry {
  switch (kind) {
    case "autoReview":
      return applyProtocolActivityNotice(
        [],
        {
          method: "warning",
          params: { message: "Automatic approval review approved (risk: low): Runs the tests." },
        },
        { threadId: "thread-1", now: 1_500 },
      )[0]!;
    case "hook":
      return {
        type: "activity",
        id: "live-hook-1",
        summary: "Hook blocked tool call",
        tone: "warning",
        status: "failed",
        details: [
          {
            id: "hook-1",
            kind: "command",
            label: "PreToolUse hook failed",
            status: "failed",
          },
        ],
        turn,
      };
    case "deniedGuardian":
      return {
        type: "activity",
        id: "guardian-denied-1",
        summary: "Auto review: Denied",
        tone: "warning",
        status: "failed",
        details: [
          {
            id: "rev-denied-1",
            kind: "command",
            label: "Auto review: Denied",
            status: "failed",
            guardianReview: {
              reviewId: "rev-denied-1",
              threadId: "thread-1",
              status: "denied",
              actionSummary: "rm -rf /tmp/demo",
            },
          },
        ],
        turn,
      };
    case "launchedTodo":
      return {
        type: "activity",
        id: "launched-todo:todo-1",
        summary: "Launched to-do thread",
        status: "completed",
        details: [],
      };
  }
}

function hasAnyConcreteStep(steps: readonly WholeTurnStep[]): boolean {
  return steps.some((step) =>
    step === "read" || step === "command" || step === "fileEdit" || step === "plan",
  );
}

function normalizeRenderItemShape(
  items: readonly TranscriptRenderItem[],
  idMap: ReadonlyMap<string, string>,
) {
  const norm = (id: string) => idMap.get(id) ?? id;
  return items.map((item) =>
    item.type === "workPhaseGroup"
      ? {
          type: "workPhaseGroup" as const,
          id: item.id,
          collapsible: item.collapsible,
          defaultExpanded: item.defaultExpanded,
          activeStartedAt: item.activeStartedAt,
          label: item.label,
          entryIds: item.entries.map((entry) => norm(entry.id)),
        }
      : item.type === "turnArtifacts"
        ? {
            type: "turnArtifacts" as const,
            turnId: item.turnId,
          }
        : {
            type: "entry" as const,
            entryId: norm(item.entry.id),
          },
  );
}

describe("PWR-275 whole-turn active work group properties", () => {
  it("produces identical single top-anchored Working-for groups for live vs replayed active turns", () => {
    fc.assert(
      fc.property(
        fc.array(wholeTurnStepArb, { minLength: 2, maxLength: 14 }),
        backendArb,
        fc.integer({ min: ACTIVE_WORK_GROUP_THRESHOLD_MS + 2_000, max: 30 * 60_000 }),
        fc.option(fc.record({ kind: overlayKindArb, position: fc.nat() })),
        (rawSteps, backend, elapsedMs, overlay) => {
          // Ensure concrete work exists and ends with concrete work or commentary
          // (not a trailing unphased reply that represents a streaming answer).
          const steps: WholeTurnStep[] = hasAnyConcreteStep(rawSteps)
            ? [...rawSteps, "read"]
            : ["read", ...rawSteps, "command"];
          const startedAt = 1_000;
          const turn: AppServerThreadTurnMetadata = {
            id: "turn-active",
            status: "in_progress",
            startedAt,
          };
          const live = buildWholeTurnEntries({
            steps,
            turn,
            mode: "live",
            backend,
            overlay: overlay ?? undefined,
          });
          const replay = buildWholeTurnEntries({
            steps,
            turn,
            mode: "replay",
            backend,
            overlay: overlay ?? undefined,
          });

          const liveItems = buildTranscriptRenderItems({
            entries: live.entries,
            backend,
            activeTurnId: turn.id,
            activeTurnStartedAt: startedAt,
            now: startedAt + elapsedMs,
          });
          const replayItems = buildTranscriptRenderItems({
            entries: replay.entries,
            backend,
            activeTurnId: turn.id,
            activeTurnStartedAt: startedAt,
            now: startedAt + elapsedMs,
          });

          // Map live entry IDs to their corresponding replay entry IDs by position
          // (accounting for antigravity's consecutive edit folding which folds
          // identically on both live and replay).
          const liveToReplayId = new Map<string, string>();
          live.entries.forEach((entry, index) => {
            liveToReplayId.set(entry.id, replay.entries[index]!.id);
          });

          // 1. Zero live-vs-replay drift.
          expect(normalizeRenderItemShape(liveItems, liveToReplayId)).toEqual(
            normalizeRenderItemShape(replayItems, new Map()),
          );

          // 2. Exactly one top-anchored Working-for group immediately beneath the user prompt
          // (or immediately after an overlay that arrived before the first work item).
          const overlayBeforeFirstWork = Boolean(
            live.overlayId && live.entries[1]?.id === live.overlayId,
          );
          for (const items of [liveItems, replayItems]) {
            const groups = items.filter((item) => item.type === "workPhaseGroup");
            expect(groups).toHaveLength(1);
            expect(items[0]).toMatchObject({ type: "entry", entry: { id: `user-${turn.id}` } });
            const groupIndex = overlayBeforeFirstWork ? 2 : 1;
            expect(items[groupIndex]).toBe(groups[0]);
            const group = groups[0]!;
            expect(group.id).toBe(`work:${turn.id}:active`);
            expect(group.collapsible).toBe(true);
            expect(group.defaultExpanded).toBe(true);
            expect(group.activeStartedAt).toBe(startedAt);
            expect(group.label.startsWith("Working for ")).toBe(true);

            // Standalone overlays stay visible at top level without splitting the group.
            if (live.overlayId) {
              expect(items).toHaveLength(3);
              const overlayIndex = overlayBeforeFirstWork ? 1 : 2;
              expect(items[overlayIndex]).toMatchObject({
                type: "entry",
                entry: { id: live.overlayId },
              });
            } else {
              expect(items).toHaveLength(2);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("preserves group anchor and membership seamlessly when an active turn settles", () => {
    fc.assert(
      fc.property(
        fc.array(wholeTurnStepArb, { minLength: 1, maxLength: 12 }),
        backendArb,
        fc.integer({ min: ACTIVE_WORK_GROUP_THRESHOLD_MS + 2_000, max: 30 * 60_000 }),
        (rawSteps, backend, elapsedMs) => {
          const steps: WholeTurnStep[] = hasAnyConcreteStep(rawSteps)
            ? [...rawSteps, "command"]
            : ["fileEdit", ...rawSteps, "command"];
          const startedAt = 1_000;
          const completedAt = startedAt + elapsedMs;
          const activeTurn: AppServerThreadTurnMetadata = {
            id: "turn-settle",
            status: "in_progress",
            startedAt,
          };
          const settledTurn: AppServerThreadTurnMetadata = {
            id: "turn-settle",
            status: "completed",
            startedAt,
            completedAt,
            durationMs: elapsedMs,
          };

          const activeBuilt = buildWholeTurnEntries({
            steps,
            turn: activeTurn,
            mode: "replay",
            backend,
          });
          const settledBuilt = buildWholeTurnEntries({
            steps,
            turn: settledTurn,
            mode: "replay",
            backend,
          });
          const finalAnswer: AppServerThreadMessageEntry = {
            type: "message",
            id: "final-answer",
            role: "assistant",
            phase: "final",
            text: "All done.",
            turn: settledTurn,
          };

          const activeItems = buildTranscriptRenderItems({
            entries: activeBuilt.entries,
            backend,
            activeTurnId: activeTurn.id,
            activeTurnStartedAt: startedAt,
            now: completedAt,
          });
          const settledItems = buildTranscriptRenderItems({
            entries: [...settledBuilt.entries, finalAnswer],
            backend,
            now: completedAt,
          });

          // Active: [user, Working-for group (expanded)]
          expect(activeItems).toHaveLength(2);
          const activeGroup = activeItems[1];
          expect(activeGroup?.type).toBe("workPhaseGroup");
          if (activeGroup?.type !== "workPhaseGroup") {
            return;
          }

          // Settled: [user, Worked-for group (folded), final answer]
          expect(settledItems).toHaveLength(3);
          const settledGroup = settledItems[1];
          expect(settledGroup?.type).toBe("workPhaseGroup");
          if (settledGroup?.type !== "workPhaseGroup") {
            return;
          }

          // Same anchor position (index 1), same first entry, exact same membership.
          expect(settledGroup.entries.map((entry) => entry.id)).toEqual(
            activeGroup.entries.map((entry) => entry.id),
          );
          expect(activeGroup.defaultExpanded).toBe(true);
          expect(settledGroup.defaultExpanded).toBeUndefined();
          expect(activeGroup.label.replace(/^Working for /, "Worked for ")).toBe(
            settledGroup.label,
          );
          expect(settledItems[2]).toEqual({ type: "entry", entry: finalAnswer });
        },
      ),
      { numRuns: 100 },
    );
  });

  it("folds split-turn inline reviews as Reviewing while active and Reviewed when completed", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 10_000, max: 300_000 }),
        (activityCount, activeOnInner, includeCommentary, durationMs) => {
          const startedAt = 10_000;
          const completedAt = startedAt + durationMs;
          const outerRunning: AppServerThreadTurnMetadata = {
            id: "turn-review-outer",
            status: "in_progress",
            startedAt,
          };
          const innerRunning: AppServerThreadTurnMetadata = {
            id: "turn-review-inner",
            rootTurnId: outerRunning.id,
            status: "in_progress",
          };
          const outerDone: AppServerThreadTurnMetadata = {
            id: outerRunning.id,
            status: "completed",
            startedAt,
            completedAt,
            durationMs,
          };
          const innerDone: AppServerThreadTurnMetadata = {
            id: innerRunning.id,
            rootTurnId: outerRunning.id,
            status: "completed",
            startedAt,
            completedAt,
            durationMs,
          };

          const buildInnerWork = (
            turn: AppServerThreadTurnMetadata,
          ): AppServerThreadEntry[] => {
            const work: AppServerThreadEntry[] = Array.from(
              { length: activityCount },
              (_, index): AppServerThreadActivityEntry => ({
                type: "activity",
                id: `act-${index}`,
                summary: `Ran command ${index}`,
                status: "completed",
                details: [],
                turn,
              }),
            );
            if (includeCommentary) {
              work.push({
                type: "message",
                id: "commentary-1",
                role: "assistant",
                phase: "commentary",
                text: "Checking edge cases.",
                turn,
              });
            }
            return work;
          };

          const startCard: AppServerThreadEntry = {
            type: "review",
            id: "review-start",
            review: "Review PR #5081",
            displayText: "Review PR #5081",
            turn: outerRunning,
          };
          const activeItems = buildTranscriptRenderItems({
            entries: [startCard, ...buildInnerWork(innerRunning)],
            activeTurnId: activeOnInner ? innerRunning.id : outerRunning.id,
            now: completedAt,
          });
          expect(activeItems).toHaveLength(2);
          expect(activeItems[1]).toMatchObject({
            type: "workPhaseGroup",
            active: true,
            activeStartedAt: startedAt,
            activeVerb: "Reviewing",
            label: "Reviewing",
          });

          const settledItems = buildTranscriptRenderItems({
            entries: [
              { ...startCard, turn: outerDone },
              ...buildInnerWork(innerDone),
              {
                type: "review",
                id: "review-result",
                review: "Findings",
                turn: outerDone,
              },
            ],
            now: completedAt,
          });
          expect(settledItems).toHaveLength(3);
          const settledGroup = settledItems[1];
          expect(settledGroup?.type).toBe("workPhaseGroup");
          if (settledGroup?.type === "workPhaseGroup") {
            expect(settledGroup.label).toMatch(
              durationMs > 60_000 ? /^Reviewed for / : /^Previous work/,
            );
          }
        },
      ),
    );
  });

  it("never emits empty reasoning entries and never lets them split adjacent live tool tails", () => {
    const stepArb = fc.constantFrom<"user" | "tool" | "liveTool" | "emptyReasoning" | "textReasoning" | "reply">(
      "user",
      "tool",
      "liveTool",
      "emptyReasoning",
      "textReasoning",
      "reply",
    );
    fc.assert(
      fc.property(
        fc.array(stepArb, { minLength: 1, maxLength: 16 }),
        fc.boolean(),
        fc.constantFrom<AppServerBackendKind>("codex", "claude", "acp:antigravity"),
        (steps, active, backend) => {
          const turn: AppServerThreadTurnMetadata = {
            id: "turn-empty-reasoning",
            status: active ? "in_progress" : "completed",
            startedAt: 1_000,
            ...(active ? {} : { completedAt: 5_000, durationMs: 4_000 }),
          };
          const entries = steps.map((step, index): AppServerThreadEntry => {
            switch (step) {
              case "user":
                return {
                  type: "message",
                  id: `u-${index}`,
                  role: "user",
                  text: `Prompt ${index}`,
                  turn,
                };
              case "tool":
                return {
                  type: "activity",
                  id: `tool-${index}`,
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
              case "emptyReasoning":
                return {
                  type: "reasoning",
                  id: `empty-r-${index}`,
                  status: active ? "in_progress" : "completed",
                  summary: ["   "],
                  content: ["\n\t"],
                  turn,
                } satisfies AppServerThreadReasoningEntry;
              case "textReasoning":
                return {
                  type: "reasoning",
                  id: `text-r-${index}`,
                  status: active ? "in_progress" : "completed",
                  summary: [`Thinking step ${index}`],
                  content: [],
                  turn,
                } satisfies AppServerThreadReasoningEntry;
              case "reply":
                return {
                  type: "message",
                  id: `a-${index}`,
                  role: "assistant",
                  phase: "final",
                  text: `Answer ${index}`,
                  turn,
                };
            }
          });

          const items = buildTranscriptRenderItems({
            entries,
            backend,
            ...(active ? { activeTurnId: turn.id } : {}),
            now: 10_000,
          });
          const flattened = items.flatMap((item) =>
            item.type === "workPhaseGroup"
              ? item.entries
              : item.type === "entry"
                ? [item.entry]
                : [],
          );
          for (const entry of flattened) {
            expect(entry.id.startsWith("empty-r-")).toBe(false);
          }

          // Removing empty reasoning entries before calling buildTranscriptRenderItems
          // must yield the exact same render items (no split tool runs or empty rows).
          const withoutEmpty = entries.filter((entry) => !entry.id.startsWith("empty-r-"));
          expect(items).toEqual(
            buildTranscriptRenderItems({
              entries: withoutEmpty,
              backend,
              ...(active ? { activeTurnId: turn.id } : {}),
              now: 10_000,
            }),
          );
        },
      ),
      { numRuns: 50 },
    );
  });
});
