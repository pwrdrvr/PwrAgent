import { expect, it } from "vitest";
import fc from "fast-check";
import { dstRunCount } from "./helpers/dst-kit";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { createHistoryJournal } from "../federation/pwf3-history-journal";

const thread = { backend: "claude", threadId: "t" } as const;

// A viewer keeps its earlier turns while the revision stands still, so only an
// event that can change nothing but the running turn may leave it there.
it.each([
  ["a row of the running turn", "item/completed", { turnId: "running" }, true, false],
  ["a row of an earlier turn", "item/completed", { turnId: "settled" }, true, true],
  ["a row that names no turn", "item/completed", {}, true, true],
  ["a stored notice", "warning", {}, true, true],
  ["a rewind", "thread/rewound", {}, true, true],
  ["the turn's start", "turn/started", { turn: { id: "running" } }, true, true],
  ["the turn's end", "turn/completed", { turnId: "running" }, true, true],
  ["a status change", "thread/status/changed", {}, true, false],
  ["a sidebar row's change", "navigation/invalidated", {}, true, false],
  ["a goal's progress", "thread/goal/updated", {}, true, false],
  ["streamed text", "item/agentMessage/delta", { turnId: "running" }, false, false],
  ["a started row of the running turn", "item/started", { turnId: "running" }, false, false],
  ["a started row that names no turn", "item/started", {}, false, false],
  ["a started row of an earlier turn", "item/started", { turnId: "settled" }, true, true],
  ["a finished turn's stored usage", "thread/usageActivity/recorded", { turnId: "settled" }, true, true],
] as const)("records %s", (_, method, params, moves, earlier) => {
  const journal = createHistoryJournal(() => "running");
  const [cursor, revision] = [journal.cursor(thread), journal.earlierRevision(thread)];
  journal.record("claude", { method, params: { threadId: "t", ...params } } as AgentEvent["notification"]);
  expect(journal.cursor(thread)).toEqual({ epoch: cursor.epoch, seq: cursor.seq + (moves ? 1n : 0n) });
  expect(journal.earlierRevision(thread)).toEqual(earlier ? journal.cursor(thread) : revision);
});

it("gives an evicted thread a new epoch, so its old revision never matches", () => {
  const journal = createHistoryJournal(() => undefined);
  const before = journal.earlierRevision(thread);
  for (let i = 0; i < 512; i++) journal.cursor({ ...thread, threadId: String(i) });
  expect(journal.earlierRevision(thread).epoch).not.toBe(before.epoch);
});

it("permits a cut only across completed items from the same running writer", () => {
  fc.assert(fc.property(fc.array(fc.constantFrom("start", "complete", "other", "unknown", "delta", "status", "rewind", "observe"),
    { maxLength: 48 }), steps => {
    const journal = createHistoryJournal(() => "running");
    let cut = journal.cursor(thread);
    // The oracle keeps the full intervening path, independent of cursor math.
    const seen: string[] = [];
    for (const step of steps) {
      if (step === "observe") {
        cut = journal.cursor(thread);
        seen.length = 0;
      } else {
        const method = step === "start" ? "turn/started" : step === "rewind" ? "thread/rewound"
          : step === "delta" ? "item/agentMessage/delta" : step === "status" ? "thread/status/changed" : "item/completed";
        const turnId = step === "other" ? "previous" : step === "unknown" ? undefined : "running";
        journal.record("claude", { method, params: { threadId: "t", turnId, item: { id: "i" } } } as AgentEvent["notification"]);
        if (step !== "delta") seen.push(step);
      }
      expect(journal.completionsOnly(thread, cut, "running")).toBe(seen.length > 0 && seen.every(s => s === "complete"));
    }
  }), { numRuns: dstRunCount(40) });
});

it("keeps beforeCursorRevision stable across normal head turn lifecycle while advancing on rewinds and earlier-turn edits", () => {
  fc.assert(fc.property(
    fc.array(fc.constantFrom("start", "complete", "fail", "cancel", "activeItem", "earlierItem", "rewind", "status"), {
      minLength: 1,
      maxLength: 32,
      size: "max",
    }),
    (steps) => {
      let active: string | undefined;
      let turnIndex = 0;
      const journal = createHistoryJournal(() => active);
      let expectedMoved = 0;
      for (const step of steps) {
        const before = journal.beforeCursorRevision(thread);
        if (step === "start") {
          active = `turn-${++turnIndex}`;
          journal.record(thread.backend, { method: "turn/started", params: { threadId: "t", turn: { id: active } } } as AgentEvent["notification"]);
          expect(journal.beforeCursorRevision(thread)).toEqual(before);
        } else if (step === "complete" || step === "fail" || step === "cancel") {
          const turnId = active ?? `turn-${turnIndex}`;
          const method = step === "complete" ? "turn/completed" : step === "fail" ? "turn/failed" : "turn/cancelled";
          journal.record(thread.backend, { method, params: { threadId: "t", turnId } } as AgentEvent["notification"]);
          active = undefined;
          expect(journal.beforeCursorRevision(thread)).toEqual(before);
        } else if (step === "activeItem") {
          if (!active) continue;
          journal.record(thread.backend, { method: "item/completed", params: { threadId: "t", turnId: active, item: { id: "i" } } } as AgentEvent["notification"]);
          expect(journal.beforeCursorRevision(thread)).toEqual(before);
        } else if (step === "status") {
          journal.record(thread.backend, { method: "thread/status/changed", params: { threadId: "t" } } as AgentEvent["notification"]);
          expect(journal.beforeCursorRevision(thread)).toEqual(before);
        } else if (step === "earlierItem") {
          journal.record(thread.backend, { method: "item/completed", params: { threadId: "t", turnId: "earlier-turn", item: { id: "i" } } } as AgentEvent["notification"]);
          expectedMoved += 1;
          expect(journal.beforeCursorRevision(thread).seq).toBeGreaterThan(before.seq);
        } else {
          journal.record(thread.backend, { method: "thread/rewound", params: { threadId: "t" } } as AgentEvent["notification"]);
          active = undefined;
          expectedMoved += 1;
          expect(journal.beforeCursorRevision(thread).seq).toBeGreaterThan(before.seq);
        }
      }
      if (expectedMoved === 0) {
        expect(journal.beforeCursorRevision(thread).seq).toBe(0n);
      }
    },
  ), { numRuns: dstRunCount(40) });
});
