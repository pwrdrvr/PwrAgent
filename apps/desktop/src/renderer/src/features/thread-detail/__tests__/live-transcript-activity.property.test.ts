import {
  buildCodexSleepDetail,
  CODEX_SLEEP_CANCELLED_LABEL,
} from "@pwragent/shared/codex-protocol-items";
import type {
  AppServerThreadActivityDetail,
  AppServerThreadEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildLiveToolDetails,
  cancelUnfinishedActivityDetail,
  mergeActivityDetails,
  preserveLiveSleepOutcomes,
  summarizeLiveActivity,
  truncateActivityText,
} from "../live-transcript-activity";
import {
  displayText,
  expectEndCut,
  hasLoneSurrogate,
} from "../../../../../../../../packages/shared/src/__tests__/display-text-arbitraries";

describe("live tool command display", () => {
  it("keeps the provider's script lines and indentation in the expanded detail", () => {
    fc.assert(fc.property(
      fc.array(fc.constantFrom("  echo ready", "\techo done", "", "  echo 'two  spaces'")),
      fc.constantFrom("\n", "\r\n"),
      (body, newline) => {
        const script = ["if true; then", ...body, "  echo ok", "fi"].join(newline);
        const [detail] = buildLiveToolDetails({
          id: "script",
          type: "commandExecution",
          status: "completed",
          command: script,
          commandSource: "tool",
        });

        expect(detail?.command?.displayCommand).toBe(script);
        expect(detail?.label).not.toMatch(/[\r\n]/);
      },
    ));
  });
});

/**
 * A live activity's prompt or message is collapsed to one line and kept to
 * `maxLength` characters, `...` included.
 */
describe("truncateActivityText properties", () => {
  it("keeps a whole-character prefix of the collapsed text within budget", () => {
    fc.assert(fc.property(displayText(), fc.integer({ min: 4, max: 100 }), (text, maxLength) => {
      const source = text.replace(/\s+/g, " ").trim();
      expectEndCut(source, truncateActivityText(text, maxLength), { ellipsis: "...", maxLength });
    }));
  });

  it("does not tear an emoji at the cut", () => {
    const shown = truncateActivityText(`${"x".repeat(16)}😀 and the rest`, 20);
    expect(hasLoneSurrogate(shown)).toBe(false);
    expect(shown).toBe(`${"x".repeat(16)}...`);
  });

  it("drops a family emoji whole when it does not fit (shrunk counterexample)", () => {
    expect(truncateActivityText("👨\u200d👩\u200d👧\u200d👦", 4)).toBe("...");
  });
});

// A Codex `clock.sleep` item has no status: item/started is the only evidence
// it is running. Its item/completed, or the end of its turn (which settles an
// unfinished detail through cancelUnfinishedActivityDetail), ends it. After
// either, no duplicate, reordered, or late event may make it read "Sleeping".
// A sleep its turn cut short reads "Sleep cancelled": the duration the agent
// asked for is not time slept.
describe("Codex sleep display", () => {
  type SleepEvent = "item/started" | "item/completed" | "turnEnd";

  function fold(
    item: Record<string, unknown>,
    events: readonly SleepEvent[],
  ): AppServerThreadActivityDetail[] {
    let details: AppServerThreadActivityDetail[] = [];
    for (const event of events) {
      details = event === "turnEnd"
        ? details.map((detail) =>
          detail.status === "in_progress" ? cancelUnfinishedActivityDetail(detail) : detail)
        : mergeActivityDetails(details, buildLiveToolDetails(item, undefined, event));
    }
    return details;
  }

  it("never reads as sleeping once the sleep or its turn ended", () => {
    fc.assert(fc.property(
      fc.option(fc.integer({ min: 0, max: 3_600_000 }), { nil: undefined }),
      fc.array(fc.constantFrom<SleepEvent>("item/started", "item/completed", "turnEnd"), {
        minLength: 1,
        maxLength: 8,
      }),
      (durationMs, events) => {
        const item = { type: "sleep", id: "sleep-1", ...(durationMs === undefined ? {} : { durationMs }) };
        const details = fold(item, events);
        // A turn end settles only a detail that already exists; a start first
        // seen after its turn ended is the session hook's concern.
        const firstItem = events.findIndex((event) => event !== "turnEnd");
        const completed = events.includes("item/completed");
        const ended = completed || (firstItem >= 0 && events.indexOf("turnEnd", firstItem) >= 0);
        if (firstItem < 0) {
          expect(details).toEqual([]);
          return;
        }
        expect(details).toHaveLength(1);
        const [detail] = details;
        expect(detail?.sleep).toEqual(durationMs === undefined ? {} : { requestedDurationMs: durationMs });
        if (!ended) {
          expect(detail?.status).toBe("in_progress");
          return;
        }
        expect(detail).toMatchObject(completed
          ? { status: "completed", label: buildCodexSleepDetail(item, { notificationMethod: "item/completed" }).label }
          : { status: "cancelled", label: CODEX_SLEEP_CANCELLED_LABEL });
        expect(summarizeLiveActivity(details)).not.toMatch(/sleeping/i);
      },
    ), {
      numRuns: 5,
      examples: [
        [2_500, ["item/started", "turnEnd"]],
        [2_500, ["item/started", "turnEnd", "item/started"]],
        [2_500, ["item/started", "turnEnd", "item/completed"]],
        [undefined, ["item/completed", "item/started"]],
      ],
    });
  });

  it("keeps how a sleep ended, seen live, over a replayed sleep", () => {
    // A replayed sleep says only what was requested ("Sleep requested for").
    // Whichever way the two meet, merged in either order or carried onto a
    // history read, the live end or cancellation stays.
    fc.assert(fc.property(
      fc.option(fc.integer({ min: 0, max: 3_600_000 }), { nil: undefined }),
      fc.array(fc.constantFrom<SleepEvent>("item/started", "item/completed", "turnEnd"), {
        minLength: 1,
        maxLength: 6,
      }),
      (durationMs, events) => {
        const item = { type: "sleep", id: "sleep-1", ...(durationMs === undefined ? {} : { durationMs }) };
        const live = fold(item, events);
        const replayed = buildCodexSleepDetail(item);
        const liveDetail = live[0];
        const liveEnded = liveDetail !== undefined && liveDetail.status !== "in_progress";
        const expected = liveEnded ? liveDetail : replayed;
        const merged = [
          mergeActivityDetails([replayed], live)[0],
          mergeActivityDetails(live.length ? live : [replayed], [replayed])[0],
        ];
        for (const detail of merged) {
          expect(detail).toMatchObject({ label: expected.label, status: expected.status, sleep: expected.sleep });
        }
        const turn = { id: "turn-1" };
        const replayRow = (turnId: string): AppServerThreadEntry => ({
          type: "activity",
          id: `activity-sleep-${turnId}`,
          turn: { id: turnId },
          summary: replayed.label,
          status: "completed",
          details: [replayed],
        });
        const liveRows: AppServerThreadEntry[] = live.length
          ? [{ type: "activity", id: "live-tools-1", turn, summary: "", status: "completed", details: live }]
          : [];
        // The same item id in a later turn keeps its own, replayed, outcome.
        const [row, laterTurnRow] = preserveLiveSleepOutcomes([replayRow("turn-1"), replayRow("turn-2")], liveRows);
        expect(row).toMatchObject({
          summary: expected.label,
          status: expected.status,
          details: [{ label: expected.label, status: expected.status, sleep: expected.sleep }],
        });
        expect(laterTurnRow).toEqual(replayRow("turn-2"));
      },
    ), {
      numRuns: 5,
      examples: [
        [2_500, ["item/started", "turnEnd"]],
        [2_500, ["item/started", "item/completed"]],
        [2_500, ["item/started"]],
      ],
    });
  });

  it("names a sleep its turn cut short as cancelled, not as time slept (shrunk counterexample)", () => {
    const item = { type: "sleep", id: "sleep-1", durationMs: 43_200_000 };
    const cancelled = {
      id: "sleep-1",
      kind: "command",
      label: "Sleep cancelled",
      status: "cancelled",
      sleep: { requestedDurationMs: 43_200_000 },
    };
    expect(fold(item, ["item/started", "turnEnd"])).toEqual([cancelled]);
    expect(fold(item, ["item/started", "turnEnd", "item/started"])).toEqual([cancelled]);
  });

  it("leaves an unfinished command without the sleep marker labelled as it was", () => {
    const detail: AppServerThreadActivityDetail = {
      id: "cmd-1",
      kind: "command",
      label: "Sleeping for 2.5s",
      status: "in_progress",
    };
    expect(cancelUnfinishedActivityDetail(detail)).toEqual({ ...detail, status: "cancelled" });
  });
});
