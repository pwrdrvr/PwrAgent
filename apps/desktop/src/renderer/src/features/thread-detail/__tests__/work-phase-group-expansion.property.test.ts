import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { buildTranscriptRenderItems } from "../transcript-render-items";
import {
  buildWorkPhaseGroupToggleDescriptors,
  isWorkPhaseGroupExpanded,
  toggleWorkPhaseGroupKey,
  workPhaseGroupLegacyToggleKey,
  type WorkPhaseGroupToggleDescriptor,
} from "../work-phase-group-expansion";

describe("work-phase-group-expansion", () => {
  it("preserves expansion state across live-to-replay entry ID replacement", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("work", "commentary"),
        fc.string({ minLength: 1 }),
        fc.string({ minLength: 1 }),
        fc.string({ minLength: 1 }),
        fc.nat({ max: 5 }),
        fc.boolean(),
        (kind, turnId, liveEntryId, replayedEntryId, ordinal, defaultExpanded) => {
          const turnSlotKey = `${kind}:${turnId}:slot:${ordinal}`;
          const liveGroup: WorkPhaseGroupToggleDescriptor = {
            id: `${kind}:${turnId}:live-${liveEntryId}:complete`,
            defaultExpanded,
            turnSlotKey,
          };
          const replayedGroup: WorkPhaseGroupToggleDescriptor = {
            id: `${kind}:${turnId}:${replayedEntryId}:complete`,
            defaultExpanded,
            turnSlotKey,
          };

          const initial = new Set<string>();
          const beforeToggle = isWorkPhaseGroupExpanded(liveGroup, initial);
          expect(beforeToggle).toBe(defaultExpanded);

          const afterClick = toggleWorkPhaseGroupKey(initial, liveGroup);
          expect(isWorkPhaseGroupExpanded(liveGroup, afterClick)).toBe(!defaultExpanded);
          // Replacing the optimistic live entry ID with the durable replayed ID
          // must not collapse an expanded group or re-open a folded group.
          expect(isWorkPhaseGroupExpanded(replayedGroup, afterClick)).toBe(!defaultExpanded);

          // Clicking again after replay cleanly flips back.
          const afterSecondClick = toggleWorkPhaseGroupKey(afterClick, replayedGroup);
          expect(isWorkPhaseGroupExpanded(replayedGroup, afterSecondClick)).toBe(defaultExpanded);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("honors legacy item-ID keys and collapses them cleanly on toggle", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.string({ minLength: 1 }),
        fc.nat({ max: 5 }),
        fc.boolean(),
        (turnId, entryId, ordinal, defaultExpanded) => {
          const group: WorkPhaseGroupToggleDescriptor = {
            id: `work:${turnId}:${entryId}:complete`,
            defaultExpanded,
            turnSlotKey: `work:${turnId}:slot:${ordinal}`,
          };
          const seeded = new Set([workPhaseGroupLegacyToggleKey(group)]);
          expect(isWorkPhaseGroupExpanded(group, seeded)).toBe(!defaultExpanded);

          const toggled = toggleWorkPhaseGroupKey(seeded, group);
          expect(isWorkPhaseGroupExpanded(group, toggled)).toBe(defaultExpanded);

          const retoggled = toggleWorkPhaseGroupKey(toggled, group);
          expect(isWorkPhaseGroupExpanded(group, retoggled)).toBe(!defaultExpanded);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("isolates multiple completed groups within the same turn", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.integer({ min: 2, max: 5 }),
        fc.nat({ max: 4 }),
        (turnId, groupCount, rawTarget) => {
          const targetIndex = rawTarget % groupCount;
          const groups: WorkPhaseGroupToggleDescriptor[] = Array.from(
            { length: groupCount },
            (_, ordinal) => ({
              id: `work:${turnId}:entry-${ordinal}:complete`,
              turnSlotKey: `work:${turnId}:slot:${ordinal}`,
            }),
          );
          const next = toggleWorkPhaseGroupKey(new Set(), groups[targetIndex]!);
          for (const [index, group] of groups.entries()) {
            expect(isWorkPhaseGroupExpanded(group, next)).toBe(index === targetIndex);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("produces matching toggle descriptors from buildTranscriptRenderItems before and after replay", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.string({ minLength: 1 }),
        fc.string({ minLength: 1 }),
        (turnId, liveToolId, replayedToolId) => {
          const turn = {
            id: turnId,
            status: "completed" as const,
            startedAt: 1_000,
            completedAt: 2_000,
          };
          const makeEntries = (toolId: string): AppServerThreadEntry[] => [
            { type: "message", id: `user:${turnId}`, role: "user", text: "Go", turn },
            { type: "activity", id: toolId, summary: "Read README.md", status: "completed", details: [], turn },
            { type: "message", id: `assistant:${turnId}`, role: "assistant", phase: "final", text: "Done", turn },
          ];
          const liveItems = buildTranscriptRenderItems({ entries: makeEntries(`live-tools-${liveToolId}`) });
          const replayedItems = buildTranscriptRenderItems({ entries: makeEntries(replayedToolId) });
          const liveGroup = liveItems.find((item) => item.type === "workPhaseGroup")!;
          const replayedGroup = replayedItems.find((item) => item.type === "workPhaseGroup")!;
          const liveDescriptor = buildWorkPhaseGroupToggleDescriptors(liveItems).get(liveGroup.id)!;
          const replayedDescriptor = buildWorkPhaseGroupToggleDescriptors(replayedItems).get(replayedGroup.id)!;

          const expanded = toggleWorkPhaseGroupKey(new Set(), liveDescriptor);
          expect(isWorkPhaseGroupExpanded(replayedDescriptor, expanded)).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });
});
