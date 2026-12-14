import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  TRANSCRIPT_LOADING_ELAPSED_MS,
  TRANSCRIPT_LOADING_GRACE_MS,
  TRANSCRIPT_LOADING_STALL_MS,
  transcriptLoadingNextChangeMs,
  transcriptLoadingPhase,
  type TranscriptLoadingPhase,
} from "../TranscriptLoadingState";

const RANK: Record<TranscriptLoadingPhase["kind"], number> = { grace: 0, waiting: 1, stalled: 2 };

describe("transcriptLoadingPhase", () => {
  it("never steps backwards, counts whole seconds, and draws nothing inside the grace window", () => {
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 120_000 }),
      fc.integer({ min: 0, max: 120_000 }),
      (a, b) => {
        const [early, late] = a <= b ? [a, b] : [b, a];
        const first = transcriptLoadingPhase(early);
        const second = transcriptLoadingPhase(late);
        expect(RANK[second.kind]).toBeGreaterThanOrEqual(RANK[first.kind]);
        expect(first.kind === "grace").toBe(early < TRANSCRIPT_LOADING_GRACE_MS);
        expect(second.kind === "stalled").toBe(late >= TRANSCRIPT_LOADING_STALL_MS);
        const seconds = second.kind === "grace" ? undefined : second.seconds;
        expect(seconds).toBe(late >= TRANSCRIPT_LOADING_ELAPSED_MS ? Math.floor(late / 1000) : undefined);
      },
    ));
  });

  it("wakes exactly when the drawn state changes, and never earlier", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 60_000 }), (elapsed) => {
      const wait = transcriptLoadingNextChangeMs(elapsed);
      expect(wait).toBeGreaterThan(0);
      const now = JSON.stringify(transcriptLoadingPhase(elapsed));
      expect(JSON.stringify(transcriptLoadingPhase(elapsed + wait - 1))).toBe(now);
      expect(JSON.stringify(transcriptLoadingPhase(elapsed + wait))).not.toBe(now);
    }));
  });
});
