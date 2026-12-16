import type {
  AppServerReadThreadResponse,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  appendTranscriptHistoryPage,
  combineTranscriptEntries,
  createTranscriptHistoryIndex,
  type LoadedTranscriptHistory,
} from "../../../lib/segmented-transcript";
import {
  FORK_REPLY_WITHOUT_TURN_REASON,
  FORK_WAIT_FOR_TURN_REASON,
  latestAnswerId,
  resolveTurnForkAvailability,
  turnForkControlFor,
  type TurnForkAvailability,
} from "../thread-fork-from-turn";

/** One entry a provider streams into a transcript, in turn order. */
type Step =
  | { kind: "prompt" }
  | { kind: "answer"; injected: boolean }
  | { kind: "activity" };

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.constant<Step>({ kind: "prompt" }),
  fc.boolean().map<Step>((injected) => ({ kind: "answer", injected })),
  fc.constant<Step>({ kind: "activity" }),
);

function buildEntries(steps: readonly Step[]): AppServerThreadEntry[] {
  let turn = 0;
  return steps.map((item, index): AppServerThreadEntry => {
    if (item.kind === "prompt") {
      turn += 1;
      return { type: "message", id: `prompt-${index}`, role: "user", text: "ask", turn: { id: `turn-${turn}` } };
    }
    if (item.kind === "answer") {
      return {
        type: "message",
        id: `answer-${index}`,
        role: "assistant",
        text: "reply",
        turn: { id: `turn-${turn}` },
        ...(item.injected ? { origin: { kind: "pwragent" } } : {}),
      } as AppServerThreadMessageEntry;
    }
    return { type: "activity", id: `activity-${index}`, title: "Ran", details: [] } as unknown as AppServerThreadEntry;
  });
}

/** The obvious answer: the last plain answer with no prompt after it. */
function oracleLatestAnswer(entries: readonly AppServerThreadEntry[]): string | undefined {
  const lastPrompt = entries.findLastIndex((entry) => entry.type === "message" && entry.role === "user");
  const answer = entries.findLast((entry, index) => index > lastPrompt
    && entry.type === "message" && entry.role === "assistant" && !entry.origin);
  return answer?.id;
}

function page(entries: AppServerThreadEntry[]): AppServerReadThreadResponse {
  return {
    backend: "codex",
    fetchedAt: 1,
    threadId: "thread-1",
    replay: {
      entries,
      messages: [],
      pagination: { supportsPagination: true, hasPreviousPage: false },
    },
  };
}

/** The same transcript as owner pages plus a live tail, cut at `cuts`. */
function segmented(entries: AppServerThreadEntry[], cuts: readonly number[]): AppServerThreadEntry[] {
  const bounds = [...new Set(cuts.map((cut) => cut % (entries.length + 1)))].sort((a, b) => a - b);
  const index = createTranscriptHistoryIndex();
  let history: LoadedTranscriptHistory | undefined;
  let start = 0;
  for (const bound of bounds.slice(0, -1)) {
    history = appendTranscriptHistoryPage({ history, index, page: page(entries.slice(start, bound)), tailEntries: [] });
    start = bound;
  }
  return combineTranscriptEntries(history, index, entries.slice(start));
}

const anyTurn: TurnForkAvailability = { scope: "any-turn", earlierReplyReason: "unused" };
const latestTurn: TurnForkAvailability = { scope: "latest-turn", earlierReplyReason: "Gemini can fork only from its latest reply" };

describe("latestAnswerId", () => {
  it("names the last plain answer after the latest prompt, paged or not", () => {
    fc.assert(fc.property(
      fc.array(step, { maxLength: 24 }),
      fc.array(fc.nat(), { minLength: 1, maxLength: 4 }),
      (steps, cuts) => {
        const entries = buildEntries(steps);
        const expected = oracleLatestAnswer(entries);
        expect(latestAnswerId(entries)).toBe(expected);
        expect(latestAnswerId(segmented(entries, cuts))).toBe(expected);
      },
    ));
  });
});

describe("latestAnswerId work", () => {
  /** Turns of a prompt, eight activities and a reply, with every id read counted. */
  function countedHistory(size: number, counter: { reads: number }): AppServerThreadEntry[] {
    const entries = buildEntries(Array.from({ length: size }, (_, index) => {
      const position = index % 10;
      return position === 0 ? { kind: "prompt" } : position === 9 ? { kind: "answer", injected: false } : { kind: "activity" };
    }));
    return entries.map((entry) => {
      const { id, ...rest } = entry;
      return Object.defineProperty(rest, "id", {
        enumerable: true,
        get: () => {
          counter.reads += 1;
          return id;
        },
      }) as AppServerThreadEntry;
    });
  }

  it.each([1_000, 4_000])("reads at most one history page, whatever the history length (%i entries)", (size) => {
    const counter = { reads: 0 };
    const entries = countedHistory(size, counter);
    // Owner pages of 200 entries and no live tail.
    const paged = segmented(entries, Array.from({ length: size / 200 + 1 }, (_, page) => page * 200));
    counter.reads = 0;
    expect(latestAnswerId(paged)).toBe(`answer-${size - 1}`);
    expect(counter.reads).toBeLessThanOrEqual(201);
  });
});

describe("turnForkControlFor", () => {
  it("forks an earlier reply at exactly its own turn, and the latest reply at the tip", () => {
    fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 24 }), (steps) => {
      const entries = buildEntries(steps);
      const latest = latestAnswerId(entries);
      for (const entry of entries) {
        if (entry.type !== "message") continue;
        const control = turnForkControlFor(entry, anyTurn, { latestAnswerId: latest });
        if (entry.role !== "assistant" || entry.origin) {
          expect(control).toBeUndefined();
        } else if (entry.id === latest) {
          expect(control).toEqual({});
        } else {
          expect(control).toEqual({ target: { lastTurnId: entry.turn!.id } });
        }
      }
    }));
  });

  it("only the latest reply forks where the owner forks at its tip", () => {
    fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 24 }), (steps) => {
      const entries = buildEntries(steps);
      const latest = latestAnswerId(entries);
      for (const entry of entries) {
        if (entry.type !== "message" || entry.role !== "assistant" || entry.origin) continue;
        const control = turnForkControlFor(entry, latestTurn, { latestAnswerId: latest });
        // Never a turn boundary: the owner would refuse it.
        expect(control?.target).toBeUndefined();
        expect(control).toEqual(entry.id === latest ? {} : { disabledReason: latestTurn.earlierReplyReason });
      }
    }));
  });

  it("waits while a turn runs, and shows nothing on the running turn's answer", () => {
    const busy = { ...anyTurn, busyReason: FORK_WAIT_FOR_TURN_REASON };
    const earlier = { type: "message", id: "a1", role: "assistant", text: "x", turn: { id: "t1" } } as const;
    const running = { type: "message", id: "a2", role: "assistant", text: "y", turn: { id: "t2" } } as const;
    expect(turnForkControlFor(earlier, busy, { latestAnswerId: "a2", activeTurnId: "t2" }))
      .toEqual({ disabledReason: FORK_WAIT_FOR_TURN_REASON });
    expect(turnForkControlFor(running, busy, { latestAnswerId: "a2", activeTurnId: "t2" })).toBeUndefined();
    expect(turnForkControlFor(earlier, undefined, {})).toBeUndefined();
    // An earlier reply with no turn has nothing to end the fork at.
    const unbound = { type: "message", id: "a0", role: "assistant", text: "z" } as const;
    expect(turnForkControlFor(unbound, anyTurn, { latestAnswerId: "a2" }))
      .toEqual({ disabledReason: FORK_REPLY_WITHOUT_TURN_REASON });
  });
});

describe("resolveTurnForkAvailability", () => {
  const base = { backend: "acp:gemini" as const, providerLabel: "Gemini", threadBusy: false };

  it.each([
    { name: "no fork", capabilities: { forkThread: false }, expected: undefined },
    { name: "no capabilities", capabilities: undefined, expected: undefined },
    {
      name: "ACP tip fork",
      capabilities: { forkThread: true, threadForkFromTurn: { scope: "latest-turn" as const } },
      expected: { scope: "latest-turn", earlierReplyReason: "Gemini can fork only from its latest reply" },
    },
    {
      name: "any turn",
      capabilities: { forkThread: true, threadForkFromTurn: { scope: "any-turn" as const } },
      expected: { scope: "any-turn", earlierReplyReason: "Gemini can fork only from its latest reply" },
    },
  ])("reads $name", ({ capabilities, expected }) => {
    expect(resolveTurnForkAvailability({ ...base, capabilities })).toEqual(expected);
  });

  it("names what to update when the owner or Codex predates mid-thread fork", () => {
    expect(resolveTurnForkAvailability({
      ...base, capabilities: { forkThread: true }, peerOwnerLabel: "studio-mac",
    })).toEqual({ scope: "latest-turn", earlierReplyReason: "Update PwrAgent on studio-mac to fork from an earlier reply" });
    expect(resolveTurnForkAvailability({
      ...base, backend: "codex", capabilities: { forkThread: true, threadForkFromTurn: { scope: "latest-turn" } },
    })?.earlierReplyReason).toBe("Update Codex to fork from an earlier reply");
    expect(resolveTurnForkAvailability({
      ...base, threadBusy: true, capabilities: { forkThread: true, threadForkFromTurn: { scope: "any-turn" } },
    })?.busyReason).toBe(FORK_WAIT_FOR_TURN_REASON);
  });
});
