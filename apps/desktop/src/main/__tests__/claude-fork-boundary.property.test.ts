import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { claudeForkCut } from "../claude/claude-fork-boundary";

/**
 * A Claude transcript as the backend writes it: each turn opens with its
 * prompt, may hold steers (user messages inside the turn) and answers, and
 * a turnless notice may follow it. The oracle groups entries by the turn
 * they belong to and keeps a prefix of turns; the cut must agree.
 */
type TurnShape = { steers: number; answers: number; notice: boolean };

const turnShape = fc.record({
  steers: fc.integer({ min: 0, max: 2 }),
  answers: fc.integer({ min: 0, max: 3 }),
  notice: fc.boolean(),
});

function buildTranscript(turns: readonly TurnShape[]) {
  const entries: AppServerThreadEntry[] = [];
  const owner: number[] = [];
  turns.forEach((shape, turnIndex) => {
    const turn = { id: `turn-${turnIndex}` };
    const push = (entry: AppServerThreadEntry) => {
      entries.push(entry);
      owner.push(turnIndex);
    };
    push({ type: "message", id: `user:turn-${turnIndex}`, role: "user", text: "prompt", turn });
    for (let index = 0; index < Math.max(shape.answers, shape.steers); index += 1) {
      if (index < shape.answers) {
        push({ type: "message", id: `answer-${turnIndex}-${index}`, role: "assistant", text: "answer", turn });
      }
      if (index < shape.steers) {
        push({ type: "message", id: `user:steer-${turnIndex}-${index}`, role: "user", text: "steer", turn });
      }
    }
    if (shape.notice) {
      push({ type: "activity", id: `notice-${turnIndex}`, title: "notice", details: [] } as unknown as AppServerThreadEntry);
    }
  });
  return { entries, owner };
}

function keptByOracle(entries: AppServerThreadEntry[], owner: number[], keepThrough: number) {
  return entries.filter((_, index) => owner[index]! <= keepThrough).map((entry) => entry.id);
}

describe("claudeForkCut", () => {
  it("a fork through a turn keeps exactly that turn and every earlier one", () => {
    fc.assert(fc.property(
      fc.array(turnShape, { minLength: 1, maxLength: 6 }),
      fc.nat(),
      (turns, pick) => {
        const { entries, owner } = buildTranscript(turns);
        const through = pick % turns.length;
        const cut = claudeForkCut(entries, { lastTurnId: `turn-${through}` });
        const kept = entries.slice(0, cut?.index ?? entries.length).map((entry) => entry.id);
        expect(kept).toEqual(keptByOracle(entries, owner, through));
        // Claude resumes before the next turn's prompt, never a steer.
        expect(cut?.prompt.id).toBe(through + 1 < turns.length ? `user:turn-${through + 1}` : undefined);
      },
    ));
  });

  it("a fork before a turn keeps every earlier turn and resumes before its prompt", () => {
    fc.assert(fc.property(
      fc.array(turnShape, { minLength: 1, maxLength: 6 }),
      fc.nat(),
      (turns, pick) => {
        const { entries, owner } = buildTranscript(turns);
        const before = pick % turns.length;
        const cut = claudeForkCut(entries, { beforeTurnId: `turn-${before}` });
        expect(cut).toBeDefined();
        expect(entries.slice(0, cut!.index).map((entry) => entry.id))
          .toEqual(keptByOracle(entries, owner, before - 1));
        expect(cut!.prompt.id).toBe(`user:turn-${before}`);
      },
    ));
  });

  it("keeps everything without a boundary, and refuses an unknown turn or both boundaries", () => {
    const { entries } = buildTranscript([{ steers: 1, answers: 1, notice: false }]);
    expect(claudeForkCut(entries, {})).toBeUndefined();
    expect(claudeForkCut(entries, { lastTurnId: "  " })).toBeUndefined();
    expect(() => claudeForkCut(entries, { lastTurnId: "turn-9" })).toThrow("does not have the turn");
    expect(() => claudeForkCut(entries, { beforeTurnId: "turn-9" })).toThrow("does not have the turn");
    expect(() => claudeForkCut(entries, { lastTurnId: "turn-0", beforeTurnId: "turn-0" }))
      .toThrow("both at a turn and before one");
  });
});
