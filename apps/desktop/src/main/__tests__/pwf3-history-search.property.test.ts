import fc from "fast-check";
import { expect, it } from "vitest";
import { HistoryProjection, historySegments, type HistoryWindow } from "../app-server/pwf3-history-projection";
import { dstRunCount } from "./helpers/dst-kit";

const signal = new AbortController().signal;
const thread = { threadId: "t", backend: "codex" };

it("reconstructs owner order exactly once across anchors, duplicate events and interior fills", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.array(fc.boolean(), { maxLength: 24, size: "max" }), { maxLength: 9, size: "max" }),
    fc.integer({ min: 1, max: 5 }), fc.integer({ min: 2, max: 8 }),
    async (events, limit, cap) => {
      // Oracle is the original delivery sequence before retransmissions.
      const expected = events.map((row, i) => ({
        turnId: String(100 - i),
        items: row.map((_, j) => ({
          itemId: String(Math.floor(j / 2)), role: "assistant" as const,
          origin: "owner", content: String(j), offset: j % 2,
        })),
      }));
      const turns = expected.map((turn, i) => ({
        turnId: turn.turnId,
        items: historySegments(turn.items.flatMap((item, j) => events[i]![j] ? [item, item] : [item])),
      }));
      const projection = new HistoryProjection(async () => ({
        snapshotId: "s", snapshot: { epoch: 1n, seq: 7n }, length: turns.length,
        at: i => turns[i]!, indexOf: id => turns.findIndex(t => t.turnId === id),
      }), () => 0, cap);
      const actual: HistoryWindow["turns"] = [];
      let beforeTurnId: string | undefined;
      let reads = 0;
      do {
        if (++reads > turns.length + 1) throw new Error("Anchor did not advance");
        const page = await projection.read(beforeTurnId ? { thread, limit, beforeTurnId } : { thread, limit }, signal);
        if (!page.ok || page.value.turns.length > limit) throw new Error("Invalid page");
        beforeTurnId = page.value.earlierTurnId;
        let cursor = page.value.gapCursor;
        const batch = page.value.turns.map(({ turnId, items }) => ({ turnId, items: [...items] }));
        let insert = page.value.turns[0]?.gapAfterOffset ?? 0;
        let fills = 0;
        while (cursor) {
          if (++fills > 24) throw new Error("Gap did not advance");
          const fill = await projection.read({ thread, limit, gapCursor: cursor }, signal);
          if (!fill.ok || fill.value.turns.length !== 1) throw new Error("Missing interval");
          const turn = fill.value.turns[0]!;
          if (turn.turnId !== batch[0]!.turnId || turn.items.length > cap) throw new Error("Invalid fill");
          batch[0]!.items.splice(insert, 0, ...turn.items);
          insert += turn.items.length;
          cursor = fill.value.gapCursor;
        }
        actual.unshift(...batch);
      } while (beforeTurnId);
      expect(actual).toEqual(expected);
    },
  ), { numRuns: dstRunCount(25) });
});

it("never rescans preceding turns for a continuation of the same snapshot", async () => {
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 50 }), fc.integer({ min: 1, max: 12 }), fc.integer({ min: 2, max: 8 }),
    async (length, fills, cap) => {
      const items = historySegments(Array.from({ length: (fills + 1) * cap }, (_, index) => ({
        itemId: "reply", role: "assistant" as const, content: "a", offset: index, origin: "owner",
      })));
      let lookups = 0;
      const projection = new HistoryProjection(async () => ({
        snapshotId: "s", snapshot: { epoch: 1n, seq: 2n }, length,
        indexOf: id => { lookups++; return Number(id); },
        at: i => ({ turnId: String(i), items }),
      }), () => 0, cap);
      const first = await projection.read({ thread, limit: 1 }, signal);
      if (!first.ok) throw new Error("Missing first page");
      let gapCursor = first.value.gapCursor;
      for (let i = 0; i < fills; i++) {
        if (!gapCursor) throw new Error("Gap closed too soon");
        const fill = await projection.read({ thread, limit: 1, gapCursor }, signal);
        if (!fill.ok) throw new Error("Missing interior");
        gapCursor = fill.value.gapCursor;
      }
      expect(gapCursor).toBeUndefined();
      expect(lookups).toBe(0);
    },
  ), { numRuns: dstRunCount(10) });
});
