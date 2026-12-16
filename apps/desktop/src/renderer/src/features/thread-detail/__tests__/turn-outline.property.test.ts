import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { TranscriptRenderItem } from "../transcript-render-items";
import {
  bucketTurnTicks,
  buildTurnOutline,
  filterTurns,
  scanTurnOutline,
  stepTurnIndex,
  turnReplyText,
  rowAtReadingLine,
  selectCurrentTurn,
  stabilizeTurnOutline,
  tickAtFraction,
  turnOutlinePlacement,
  turnPreviewText,
  type TurnOutlineStatus,
} from "../turn-outline";

type Kind = "prompt" | "reply" | "activity" | "group" | "artifacts";

function item(kind: Kind, index: number, turn: number, failed = false): TranscriptRenderItem {
  const meta = { id: `turn-${turn}`, ...(failed ? { status: "failed" as const } : {}) };
  if (kind === "prompt") {
    return { type: "entry", entry: { type: "message", role: "user", id: `e${index}`, text: `Prompt ${index}`, turn: meta } };
  }
  if (kind === "reply") {
    return { type: "entry", entry: { type: "message", role: "assistant", id: `e${index}`, text: "Reply", turn: meta } };
  }
  if (kind === "group") {
    return {
      type: "workPhaseGroup", id: `g${index}`, collapsible: true, label: "Worked",
      entries: [{ type: "message", role: "assistant", id: `e${index}`, text: "Note", phase: "commentary", turn: meta }],
    };
  }
  if (kind === "artifacts") {
    return { type: "turnArtifacts", id: `a${index}`, turnId: meta.id, turn: meta, artifacts: [] };
  }
  const activity: AppServerThreadEntry = { type: "activity", id: `e${index}`, summary: "ls", details: [], turn: meta };
  return { type: "entry", entry: activity };
}

const transcriptArb = fc.array(
  fc.record({
    kind: fc.constantFrom<Kind>("prompt", "reply", "activity", "group", "artifacts"),
    failed: fc.boolean(),
  }),
  { maxLength: 60, size: "+1" },
).map(specs => {
  let turn = -1;
  const items = specs.map((spec, index) => {
    if (spec.kind === "prompt") turn++;
    return item(spec.kind, index, Math.max(0, turn), spec.failed && spec.kind !== "prompt");
  });
  const rows = items.map((_, index) => ({ id: `row-${index}` }));
  return { items, rows };
});

describe("buildTurnOutline", () => {
  it("lists every operator prompt once, in row order, pointing at its own row", () => {
    fc.assert(fc.property(transcriptArb, ({ items, rows }) => {
      const outline = buildTurnOutline(items, rows);
      const prompts = items.flatMap((candidate, index) =>
        candidate.type === "entry" && candidate.entry.type === "message" && candidate.entry.role === "user" ? [index] : []);
      expect(outline.map(turn => turn.rowIndex)).toEqual(prompts);
      for (const turn of outline) expect(turn.rowId).toBe(rows[turn.rowIndex]!.id);
    }));
  });

  it("marks a turn failed exactly when a row in its span failed (oracle: scan each span)", () => {
    fc.assert(fc.property(transcriptArb, ({ items, rows }) => {
      const outline = buildTurnOutline(items, rows);
      outline.forEach((turn, n) => {
        const end = outline[n + 1]?.rowIndex ?? items.length;
        const span = items.slice(turn.rowIndex, end);
        const failed = span.some(candidate =>
          candidate.type === "entry" ? candidate.entry.turn?.status === "failed"
            : candidate.type === "workPhaseGroup" ? candidate.entries.some(entry => entry.turn?.status === "failed")
              : candidate.turn?.status === "failed");
        expect(turn.status === "failed").toBe(failed);
      });
    }));
  });

  it("gives the live state to the active turn, else to the newest turn, and to no other", () => {
    fc.assert(fc.property(transcriptArb, fc.nat(8), fc.boolean(), ({ items, rows }, active, waiting) => {
      const activeTurnId = `turn-${active}`;
      const outline = buildTurnOutline(items, rows, { activeTurnId, waitingOnOperator: waiting });
      const live = outline.map((turn, index) => (turn.status === "running" || turn.status === "approval" ? index : -1))
        .filter(index => index >= 0);
      if (outline.length === 0) return;
      const expected = outline.findLastIndex(turn => turn.turnId === activeTurnId);
      expect(live).toEqual([expected >= 0 ? expected : outline.length - 1]);
      expect(outline[live[0]!]!.status).toBe(waiting ? "approval" : "running");
    }));
  });

  it("an append resumes the prefix's scan and agrees with a full scan (differential)", () => {
    fc.assert(fc.property(transcriptArb, fc.nat(60), ({ items, rows }, cut) => {
      const at = Math.min(cut, items.length);
      const resumed = scanTurnOutline(items, rows, scanTurnOutline(items.slice(0, at), rows.slice(0, at)));
      expect(resumed).toEqual(scanTurnOutline(items, rows));
    }));
  });

  // Scaling: most appends (tool calls, commentary, streamed rows) change no
  // turn. They must keep the scan's arrays, so the outline downstream skips
  // its pass over every turn; copying them on each append cost T per row.
  it("keeps the scan's arrays exactly when an append changes no turn", () => {
    fc.assert(fc.property(transcriptArb, fc.nat(60), ({ items, rows }, cut) => {
      const at = Math.min(cut, items.length);
      const prior = scanTurnOutline(items.slice(0, at), rows.slice(0, at));
      const resumed = scanTurnOutline(items, rows, prior);
      const unchanged = JSON.stringify([resumed.turns, resumed.failed]) === JSON.stringify([prior.turns, prior.failed]);
      expect(resumed.turns === prior.turns && resumed.failed === prior.failed).toBe(unchanged);
    }));
  });

  it("keeps the scan's arrays when the same final answer streams in again", () => {
    const final = (index: number): TranscriptRenderItem => ({
      type: "entry",
      entry: { type: "message", role: "assistant", phase: "final", id: `e${index}`, text: "Done", turn: { id: "turn-0" } },
    });
    const items = [item("prompt", 0, 0), final(1), item("activity", 2, 0), final(3)];
    const rows = items.map((_, index) => ({ id: `row-${index}` }));
    const prior = scanTurnOutline(items.slice(0, 2), rows.slice(0, 2));
    const resumed = scanTurnOutline(items, rows, prior);
    expect(resumed.turns).toBe(prior.turns);
    expect(resumed.turns[0]!.reply).toBe("Done");
  });

  it("takes failures from the thread's failure log", () => {
    const items = [item("prompt", 0, 0), item("reply", 1, 0), item("prompt", 2, 1)];
    const rows = items.map((_, index) => ({ id: `row-${index}` }));
    const outline = buildTurnOutline(items, rows, { failedTurnIds: new Set(["turn-1"]) });
    expect(outline.map(turn => turn.status)).toEqual([undefined, "failed"]);
  });

  it("keeps the previous outline when a rebuild changes nothing a reader sees", () => {
    fc.assert(fc.property(transcriptArb, ({ items, rows }) => {
      const first = buildTurnOutline(items, rows);
      const second = buildTurnOutline(items, rows);
      expect(stabilizeTurnOutline(first, second)).toBe(first);
      if (second.length) {
        second[0] = { ...second[0]!, preview: `${second[0]!.preview}!` };
        expect(stabilizeTurnOutline(first, second)).toBe(second);
      }
    }));
  });
});

describe("turnPreviewText", () => {
  it("uses the first non-empty line, collapsed and capped", () => {
    expect(turnPreviewText({ type: "message", role: "user", id: "a", text: "\n\n  Fix   the\tlease  \nsecond" })).toBe("Fix the lease");
    const long = turnPreviewText({ type: "message", role: "user", id: "b", text: "x".repeat(400) });
    expect(long.length).toBeLessThanOrEqual(140);
    expect(long.endsWith("…")).toBe(true);
    expect(turnPreviewText({ type: "message", role: "user", id: "c", text: "", parts: [{ type: "image", url: "data:," } as never] })).toBe("Image");
  });
});

describe("scroll-spy", () => {
  const sortedIndices = fc.uniqueArray(fc.nat(500), { maxLength: 40 }).map(values => values.sort((a, b) => a - b));

  it("selects the last turn whose prompt is at or above the reading row (oracle: linear scan)", () => {
    fc.assert(fc.property(sortedIndices, fc.option(fc.nat(520), { nil: undefined }), fc.boolean(), (turns, reading, atBottom) => {
      let expected: number | undefined;
      if (turns.length === 0) expected = undefined;
      else if (atBottom) expected = turns.length - 1;
      else if (reading !== undefined) {
        expected = 0;
        turns.forEach((row, index) => { if (row <= reading) expected = index; });
      }
      expect(selectCurrentTurn(turns, reading, atBottom)).toBe(expected);
    }));
  });

  it("counts a prompt under the reading line as the turn in view", () => {
    // A jump lands the prompt just under the top fade, on the reading line.
    expect(selectCurrentTurn([0, 4, 9], 4, false)).toBe(1);
    expect(selectCurrentTurn([0, 4, 9], 3, false)).toBe(0);
    expect(selectCurrentTurn([3, 4, 9], 1, false)).toBe(0);
  });

  it("reads the row under the line, the next row in a gap, the last row above when past them all", () => {
    const rowsArb = fc.array(fc.record({ height: fc.integer({ min: 0, max: 200 }), gap: fc.integer({ min: 0, max: 16 }) }), { maxLength: 30 })
      .map(specs => {
        let top = 0;
        return specs.map((spec, index) => {
          const row = { index: index * 2, top: top + spec.gap, bottom: top + spec.gap + spec.height };
          top = row.bottom;
          return row;
        });
      });
    fc.assert(fc.property(rowsArb, fc.integer({ min: -50, max: 6000 }), (rows, line) => {
      const boxed = rows.filter(row => row.bottom > row.top);
      const containing = boxed.find(row => line >= row.top && line < row.bottom);
      const below = boxed.find(row => row.top > line);
      const above = boxed.filter(row => row.bottom <= line).at(-1);
      const expected = containing?.index ?? (below ? below.index : above?.index);
      expect(rowAtReadingLine(rows, line)).toBe(expected);
    }));
  });
});

describe("bucketTurnTicks", () => {
  const statusArb = fc.option(fc.constantFrom<TurnOutlineStatus>("running", "approval", "failed"), { nil: undefined });
  const weight = (status?: TurnOutlineStatus) => status === "failed" ? 3 : status === "approval" ? 2 : status === "running" ? 1 : 0;

  it("partitions the turns into at most maxTicks marks that keep the loudest state and the current turn", () => {
    fc.assert(fc.property(
      fc.array(statusArb, { maxLength: 300 }),
      fc.integer({ min: 1, max: 100 }),
      fc.nat(320),
      (statuses, maxTicks, at) => {
        const turns = statuses.map(status => ({ status }));
        const current = turns.length ? at % turns.length : undefined;
        const ticks = bucketTurnTicks(turns, current, maxTicks);
        expect(ticks.length).toBe(Math.min(turns.length, maxTicks));
        let next = 0;
        for (const tick of ticks) {
          expect(tick.first).toBe(next);
          expect(tick.last).toBeGreaterThanOrEqual(tick.first);
          next = tick.last + 1;
          const loudest = Math.max(...turns.slice(tick.first, tick.last + 1).map(turn => weight(turn.status)));
          expect(weight(tick.status)).toBe(loudest);
          expect(tick.turn).toBeGreaterThanOrEqual(tick.first);
          expect(tick.turn).toBeLessThanOrEqual(tick.last);
          expect(tick.current).toBe(current !== undefined && current >= tick.first && current <= tick.last);
          if (tick.current) expect(tick.turn).toBe(current);
        }
        expect(next).toBe(turns.length);
      },
    ));
  });

  it("maps any pointer fraction onto a real mark", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 100 }), fc.double({ min: -1, max: 2, noNaN: false }), (count, fraction) => {
      const tick = tickAtFraction(count, fraction);
      expect(tick).toBeGreaterThanOrEqual(0);
      expect(tick).toBeLessThan(count);
    }));
  });
});

describe("turnOutlinePlacement", () => {
  it.each([
    [0, "hidden"], [511, "hidden"], [512, "inset"], [650, "inset"], [1039, "inset"], [1040, "gutter"], [1600, "gutter"],
    [Number.NaN, "hidden"],
  ] as const)("places the rail for a %ipx pane: %s", (width, placement) => {
    expect(turnOutlinePlacement(width)).toBe(placement);
  });
});

describe("answer previews", () => {
  it("keep each turn's latest final answer, and leave the live turn's out", () => {
    const items: TranscriptRenderItem[] = [
      item("prompt", 0, 0),
      { type: "entry", entry: { type: "message", role: "assistant", id: "c0", text: "Thinking aloud", phase: "commentary", turn: { id: "turn-0" } } },
      { type: "entry", entry: { type: "message", role: "assistant", id: "f0", text: "First **answer**", phase: "final", turn: { id: "turn-0" } } },
      { type: "entry", entry: { type: "message", role: "assistant", id: "f0b", text: "Final  answer\n\nwith   detail", phase: "final", turn: { id: "turn-0" } } },
      item("prompt", 4, 1),
      { type: "entry", entry: { type: "message", role: "assistant", id: "f1", text: "Streaming…", phase: "final", turn: { id: "turn-1" } } },
    ];
    const rows = items.map((_, index) => ({ id: `row-${index}` }));
    const outline = buildTurnOutline(items, rows, { activeTurnId: "turn-1" });
    expect(outline.map(turn => turn.reply)).toEqual(["Final answer with detail", undefined]);
    expect(turnReplyText(`${"word ".repeat(100)}`).length).toBeLessThanOrEqual(280);
  });
});

describe("stepTurnIndex", () => {
  it("moves one turn, returning to the start of the turn in view first (oracle: rule table)", () => {
    fc.assert(fc.property(
      fc.nat(30),
      fc.option(fc.nat(30), { nil: undefined }),
      fc.constantFrom<"previous" | "next">("previous", "next"),
      fc.boolean(),
      (count, at, direction, promptAbove) => {
        const current = at === undefined || count === 0 ? undefined : at % count;
        const target = stepTurnIndex({ current, count, direction, promptAbove });
        let expected: number | undefined;
        if (count === 0) expected = undefined;
        else if (current === undefined) expected = direction === "next" ? 0 : undefined;
        else if (direction === "next") expected = current < count - 1 ? current + 1 : undefined;
        else expected = promptAbove ? current : current === 0 ? undefined : current - 1;
        expect(target).toBe(expected);
        if (target !== undefined) {
          expect(target).toBeGreaterThanOrEqual(0);
          expect(target).toBeLessThan(count);
        }
      },
    ));
  });
});

describe("filterTurns", () => {
  it("keeps a turn exactly when every word appears in its prompt or answer (oracle: per-word scan)", () => {
    const wordArb = fc.constantFrom("lease", "retry", "sidebar", "ci", "Lint", "flaky");
    const turnArb = fc.record({
      preview: fc.array(wordArb, { maxLength: 4 }).map(words => words.join(" ")),
      reply: fc.option(fc.array(wordArb, { maxLength: 4 }).map(words => words.join(" ")), { nil: undefined }),
    });
    fc.assert(fc.property(fc.array(turnArb, { maxLength: 12 }), fc.array(wordArb, { maxLength: 3 }), (turns, query) => {
      const kept = filterTurns(turns, query.join("  "));
      turns.forEach((turn, index) => {
        const text = `${turn.preview} ${turn.reply ?? ""}`.toLowerCase();
        const matches = query.every(word => text.includes(word.toLowerCase()));
        expect(kept.includes(index)).toBe(matches);
      });
    }));
  });
});
