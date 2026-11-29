import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  buildTranscriptRenderItems,
  isConcreteWorkEntry,
} from "../transcript-render-items";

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
  it("preserves entry order, folds earlier runs of 2+ concrete work entries, and keeps active groups collapsible", () => {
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
            item.type === "workPhaseGroup" ? item.entries : [item.entry],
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

          // Every active-turn work group is collapsible; earlier interim groups
          // start collapsed, while the trailing active group starts expanded.
          for (const item of items) {
            if (item.type !== "workPhaseGroup") {
              continue;
            }
            expect(item.collapsible).toBe(true);
            if (item.id === "work:turn-active:active") {
              expect(item.defaultExpanded).toBe(true);
            } else {
              expect(item.defaultExpanded).toBeUndefined();
              expect(item.entries.length).toBeGreaterThanOrEqual(2);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("preserves unchanged interim group entries array identity across streaming deltas", () => {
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
        phase: "final",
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
    expect(initialRefs).toHaveLength(4);

    for (let delta = 1; delta <= 20; delta += 1) {
      const next = buildTranscriptRenderItems({
        entries: [...baseEntries, { ...tailMessage, text: `Streaming ${delta}` }],
        activeTurnId: turn.id,
        now: 90_000 + delta * 100,
      });
      const nextRefs = next
        .filter((item) => item.type === "workPhaseGroup")
        .map((item) => item.entries);
      expect(nextRefs).toHaveLength(4);
      for (let index = 0; index < initialRefs.length; index += 1) {
        expect(nextRefs[index]).toBe(initialRefs[index]);
      }
    }
  });
});
