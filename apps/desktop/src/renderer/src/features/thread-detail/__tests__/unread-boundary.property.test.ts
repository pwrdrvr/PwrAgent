import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ThreadInboxState } from "@pwragent/shared/contracts/navigation";
import { deriveInboxState, threadSeenWatermark } from "@pwragent/shared/inbox";
import type { TranscriptRenderItem } from "../transcript-render-items";
import {
  advanceUnreadVisit,
  findUnreadBoundaryIndex,
  NO_UNREAD_VISIT,
  scanUnreadBoundary,
  transcriptItemTime,
  type UnreadVisit,
} from "../unread-boundary";

function row(id: string, time: number | undefined): TranscriptRenderItem {
  return { type: "entry", entry: { type: "message", role: "assistant", id, text: id, ...(time === undefined ? {} : { createdAt: time }) } };
}

const timesArb = fc.array(fc.option(fc.integer({ min: 0, max: 100 }), { nil: undefined, freq: 4 }), { maxLength: 40 })
  // Transcript rows arrive in time order; untimed rows sit anywhere.
  .map(times => {
    const known = times.filter((time): time is number => time !== undefined).sort((a, b) => a - b);
    let next = 0;
    return times.map(time => (time === undefined ? undefined : known[next++]));
  });

function boundaryOracle(times: readonly (number | undefined)[], watermark: number): number | undefined {
  const seen = times.findIndex(time => time !== undefined && time <= watermark);
  if (seen < 0) return undefined;
  const index = times.findIndex((time, at) => at > seen && time !== undefined && time > watermark);
  return index < 0 ? undefined : index;
}

describe("findUnreadBoundaryIndex", () => {
  it("is the first row after the watermark that has a seen row above it (oracle: two scans)", () => {
    fc.assert(fc.property(timesArb, fc.integer({ min: -1, max: 101 }), (times, watermark) => {
      const items = times.map((time, index) => row(`r${index}`, time));
      expect(findUnreadBoundaryIndex(items, watermark)).toBe(boundaryOracle(times, watermark));
    }));
  });

  it("cold replay: draws nothing until the page holding the boundary loads, then marks the same row", () => {
    fc.assert(fc.property(timesArb, fc.integer({ min: 0, max: 100 }), fc.nat(40), (times, watermark, cut) => {
      const items = times.map((time, index) => row(`r${index}`, time));
      const full = findUnreadBoundaryIndex(items, watermark);
      // An older page prepends: the newest `tail` rows load first.
      const start = Math.min(cut, items.length);
      const tail = items.slice(start);
      const partial = findUnreadBoundaryIndex(tail, watermark);
      if (partial !== undefined) {
        // A boundary seen in a partial window is the boundary of the whole.
        expect(full).toBe(start + partial);
      } else if (full !== undefined) {
        // Missing only because the seen row above it has not loaded yet.
        expect(times.slice(start, full + 1).some(time => time !== undefined && time <= watermark)).toBe(false);
      }
    }));
  });

  it("an append resumes the prefix's search and agrees with a full search (differential)", () => {
    fc.assert(fc.property(timesArb, fc.integer({ min: 0, max: 100 }), fc.nat(40), (times, watermark, cut) => {
      const items = times.map((time, index) => row(`r${index}`, time));
      const at = Math.min(cut, items.length);
      const resumed = scanUnreadBoundary(items, watermark, scanUnreadBoundary(items.slice(0, at), watermark));
      expect(resumed.index).toBe(findUnreadBoundaryIndex(items, watermark));
      // A different watermark never resumes another watermark's search.
      const other = scanUnreadBoundary(items, watermark + 1, scanUnreadBoundary(items.slice(0, at), watermark));
      expect(other.index).toBe(findUnreadBoundaryIndex(items, watermark + 1));
    }));
  });

  it("live arrival: rows appended after the watermark never move the line", () => {
    fc.assert(fc.property(timesArb, fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 10 }), (times, watermark, extra) => {
      const items = times.map((time, index) => row(`r${index}`, time));
      const before = findUnreadBoundaryIndex(items, watermark);
      const last = Math.max(watermark, ...times.filter((time): time is number => time !== undefined));
      const appended = [...items, ...Array.from({ length: extra }, (_, index) => row(`n${index}`, last + 1 + index))];
      const after = findUnreadBoundaryIndex(appended, watermark);
      if (before !== undefined) expect(after).toBe(before);
      else if (after !== undefined) expect(after).toBeGreaterThanOrEqual(items.length);
    }));
  });

  it("reads a group's time from its first timed entry and a turn's artifacts from the turn's end", () => {
    expect(transcriptItemTime({
      type: "workPhaseGroup", id: "g", collapsible: true, label: "",
      entries: [
        { type: "message", role: "assistant", id: "a", text: "" },
        { type: "message", role: "assistant", id: "b", text: "", createdAt: 7 },
      ],
    })).toBe(7);
    expect(transcriptItemTime({ type: "turnArtifacts", id: "t", turnId: "t", turn: { id: "t", startedAt: 1, completedAt: 9 }, artifacts: [] })).toBe(9);
    expect(transcriptItemTime({ type: "entry", entry: { type: "message", role: "user", id: "u", text: "", turn: { id: "t", startedAt: 1, completedAt: 9 } } })).toBe(1);
  });
});

/**
 * Model of one window's visits. The owner side is the real inbox derivation
 * (`deriveInboxState` with `threadSeenWatermark`): a reply and a read from
 * another window or peer mark the thread read, new work makes it unread
 * again, and Mark Unread moves the watermark one tick back. The model says what the line's
 * watermark must be: the one the thread had when the visit opened it unread,
 * until the operator leaves or explicitly marks it read.
 */
type Thread = { updatedAt: number; seenUpdatedAt?: number };
type Command =
  | { kind: "open"; thread: number }
  | { kind: "work"; thread: number }
  | { kind: "readElsewhere" }
  | { kind: "reply" }
  | { kind: "markRead" }
  | { kind: "markUnread"; thread: number }
  | { kind: "summaryLate" };

const THREADS = 3;

function inboxOf(thread: Thread): ThreadInboxState {
  return deriveInboxState({
    firstSnapshot: false,
    isNewThread: false,
    thread: { id: "t", source: "codex", updatedAt: thread.updatedAt } as never,
    overlay: thread.seenUpdatedAt === undefined ? undefined : { lastSeenUpdatedAt: thread.seenUpdatedAt } as never,
  });
}

describe("advanceUnreadVisit", () => {
  it("holds the opening watermark through replies, reads elsewhere and live work; drops it on leave or Mark Read", () => {
    const commandArb = fc.oneof(
      fc.record({ kind: fc.constant("open" as const), thread: fc.nat(THREADS - 1) }),
      fc.record({ kind: fc.constant("work" as const), thread: fc.nat(THREADS - 1) }),
      fc.constant({ kind: "readElsewhere" as const }),
      fc.constant({ kind: "reply" as const }),
      fc.constant({ kind: "markRead" as const }),
      fc.record({ kind: fc.constant("markUnread" as const), thread: fc.nat(THREADS - 1) }),
      fc.constant({ kind: "summaryLate" as const }),
    );
    fc.assert(fc.property(fc.array(commandArb, { maxLength: 30 }), (commands: Command[]) => {
      let clock = 10;
      const threads: Thread[] = Array.from({ length: THREADS }, () => ({ updatedAt: clock++, seenUpdatedAt: 5 }));
      let visit: UnreadVisit = NO_UNREAD_VISIT;
      let open: number | undefined;
      let summaryHidden = false;
      let expected: number | undefined;
      const key = (index: number) => `codex:t${index}`;
      const step = (markedRead?: ReadonlySet<string>) => {
        visit = advanceUnreadVisit(visit, {
          threadKey: open === undefined ? undefined : key(open),
          inbox: open === undefined || summaryHidden ? undefined : inboxOf(threads[open]!),
          ...(markedRead ? { markedRead } : {}),
        });
      };
      const markSeen = (index: number) => {
        threads[index]!.seenUpdatedAt = threadSeenWatermark(threads[index]!.updatedAt, false).seenUpdatedAt;
      };
      for (const command of commands) {
        switch (command.kind) {
          case "open":
            if (open === command.thread) break;
            open = command.thread;
            summaryHidden = false;
            {
              const inbox = inboxOf(threads[open]!);
              expected = inbox.inInbox ? inbox.lastSeenUpdatedAt : undefined;
            }
            step();
            break;
          case "summaryLate":
            // A thread opened from a link before its summary loaded.
            if (open === undefined) break;
            {
              const index = open;
              open = undefined;
              step();
              open = index;
              summaryHidden = true;
              step();
              summaryHidden = false;
              const inbox = inboxOf(threads[index]!);
              expected = inbox.inInbox ? inbox.lastSeenUpdatedAt : undefined;
              step();
            }
            break;
          case "work":
            threads[command.thread]!.updatedAt = clock++;
            step();
            break;
          case "readElsewhere":
          case "reply":
            if (open !== undefined) markSeen(open);
            step();
            break;
          case "markRead":
            if (open === undefined) break;
            markSeen(open);
            expected = undefined;
            step(new Set([key(open)]));
            break;
          case "markUnread":
            threads[command.thread]!.seenUpdatedAt = threadSeenWatermark(threads[command.thread]!.updatedAt, true).seenUpdatedAt;
            step();
            break;
        }
        const shown = visit.threadKey === (open === undefined ? undefined : key(open)) ? visit.watermark : undefined;
        expect(shown).toBe(open === undefined ? undefined : expected);
      }
    }));
  });

  it("revisit: leaving and reopening reads the thread's state at the new visit", () => {
    let visit = advanceUnreadVisit(NO_UNREAD_VISIT, {
      threadKey: "a", inbox: { inInbox: true, reason: "updated-since-seen", lastSeenUpdatedAt: 4 },
    });
    expect(visit.watermark).toBe(4);
    visit = advanceUnreadVisit(visit, { threadKey: "a", inbox: { inInbox: false, lastSeenUpdatedAt: 9 } });
    expect(visit.watermark).toBe(4);
    visit = advanceUnreadVisit(visit, { threadKey: "b", inbox: { inInbox: false } });
    expect(visit.watermark).toBeUndefined();
    visit = advanceUnreadVisit(visit, { threadKey: "a", inbox: { inInbox: false, lastSeenUpdatedAt: 9 } });
    expect(visit.watermark).toBeUndefined();
    visit = advanceUnreadVisit(visit, { threadKey: "b", inbox: { inInbox: true, reason: "new-thread" } });
    expect(visit.watermark).toBeUndefined();
  });
});
