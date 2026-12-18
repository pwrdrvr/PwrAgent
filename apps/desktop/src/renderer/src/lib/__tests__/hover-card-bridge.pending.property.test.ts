import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { HoverCardBridge, type BridgedHoverCard } from "../hover-card-bridge";

/*
 * The two questions a card asks the bridge about the cards it would
 * replace, driven over arbitrary sequences of showing, hiding, pinning,
 * waiting and pointer moves against the real bridge on a fake clock:
 *
 * - `headsForOther(card)` is about another card: never the card itself, a
 *   pinned card, or none. When it says the pointer is heading for another
 *   card, `enterTrigger` agrees and gives the full hover delay, not the swap
 *   rest, so the card that waited and the card that asks again judge the
 *   path alike.
 * - `dismissPending()` drops only a card waiting out its delay: it never
 *   hides the visible card, hides a waiting one exactly once, and a later
 *   card showing does not hide the dropped one again.
 */

const GRACE = 300;
const DELAY = 250;
const REST = 150;
const CARDS = 3;
const CARD_RECT = { left: 500, right: 700, top: 0, bottom: 1000 };

type Op =
  | { kind: "show"; card: number }
  | { kind: "selfHide"; card: number }
  | { kind: "pin"; card: number; pinned: boolean }
  | { kind: "delaying"; card: number }
  | { kind: "dismissPending" }
  | { kind: "leave"; card: number }
  | { kind: "move"; aimed: boolean }
  | { kind: "advance"; ms: number };

const cardArb = fc.nat(CARDS - 1);
const opArb: fc.Arbitrary<Op> = fc.oneof(
  cardArb.map((card) => ({ kind: "show" as const, card })),
  cardArb.map((card) => ({ kind: "selfHide" as const, card })),
  fc.record({ kind: fc.constant("pin" as const), card: cardArb, pinned: fc.boolean() }),
  cardArb.map((card) => ({ kind: "delaying" as const, card })),
  fc.constant({ kind: "dismissPending" as const }),
  cardArb.map((card) => ({ kind: "leave" as const, card })),
  fc.boolean().map((aimed) => ({ kind: "move" as const, aimed })),
  fc.integer({ min: 1, max: 400 }).map((ms) => ({ kind: "advance" as const, ms })),
);

function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => now,
    timers: {
      set: (run: () => void, ms: number) => {
        const id = nextId++;
        pending.set(id, { at: now + ms, run });
        return id;
      },
      clear: (id: number) => {
        pending.delete(id);
      },
      now: () => now,
    },
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const due = [...pending.entries()]
          .filter(([, timer]) => timer.at <= until)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        now = due[1].at;
        due[1].run();
      }
      now = until;
    },
  };
}

function replay(ops: Op[]): void {
  const clock = fakeTimers();
  const bridge = new HoverCardBridge(GRACE, clock.timers, REST);
  const visible = new Set<number>();
  const pinned = new Set<number>();
  const hides = Array.from({ length: CARDS }, () => 0);
  const cards: BridgedHoverCard[] = Array.from({ length: CARDS }, (_, index) => ({
    hide: () => {
      hides[index]! += 1;
      visible.delete(index);
      pinned.delete(index);
    },
    isPinned: () => pinned.has(index),
    getRect: () => (visible.has(index) ? CARD_RECT : undefined),
  }));
  // The card waiting out its delay, as the bridge was told.
  let waiting: number | undefined;
  for (const [step, op] of ops.entries()) {
    switch (op.kind) {
      case "show": {
        // Only a change of visible card completes or cancels the pending
        // delay. A repeated notification or a show refused by a pin leaves it.
        const changesVisibleCard = !visible.has(op.card) && pinned.size === 0;
        visible.add(op.card);
        bridge.shown(cards[op.card]!);
        if (changesVisibleCard) waiting = undefined;
        break;
      }
      case "selfHide":
        visible.delete(op.card);
        pinned.delete(op.card);
        bridge.hidden(cards[op.card]!);
        break;
      case "pin":
        if (visible.has(op.card) && op.pinned) pinned.add(op.card);
        else pinned.delete(op.card);
        break;
      case "delaying":
        // Any card may say it waits, the visible one included.
        bridge.delaying(cards[op.card]!);
        waiting = op.card;
        break;
      case "dismissPending": {
        const shownBefore = [...visible];
        const before = [...hides];
        bridge.dismissPending();
        // The visible card stays; only the waiting one is dropped, once.
        for (const index of shownBefore) {
          expect({ step, card: index, hides: hides[index] }).toEqual({ step, card: index, hides: before[index] });
        }
        for (let index = 0; index < CARDS; index += 1) {
          const dropped = index === waiting && !shownBefore.includes(index) ? 1 : 0;
          expect({ step, card: index, extraHides: hides[index]! - before[index]! })
            .toEqual({ step, card: index, extraHides: dropped });
        }
        waiting = undefined;
        // Another card showing now does not drop it again.
        break;
      }
      case "leave":
        if (visible.has(op.card)) bridge.leaveTrigger(cards[op.card]!);
        break;
      case "move": {
        const at = clock.now();
        const path = op.aimed
          ? [{ x: 100, y: 300 }, { x: 110, y: 300 }, { x: 120, y: 300 }]
          : [{ x: 100, y: 300 }, { x: 100, y: 310 }, { x: 100, y: 320 }];
        path.forEach((point, index) => bridge.pointerMoved(point, at - 2 + index));
        break;
      }
      case "advance":
        clock.advance(op.ms);
    }
    // At most one card is up.
    expect({ step, visible: visible.size <= 1 }).toEqual({ step, visible: true });
    for (let index = 0; index < CARDS; index += 1) {
      const card = cards[index]!;
      if (!bridge.headsForOther(card)) continue;
      const other = [...visible].find((shown) => shown !== index);
      // About a visible, unpinned card other than this one...
      expect({ step, card: index, other, otherPinned: other !== undefined && pinned.has(other) })
        .toEqual({ step, card: index, other: expect.any(Number), otherPinned: false });
      // ...and `enterTrigger` judges the path alike: the full delay.
      if (!visible.has(index)) {
        expect({ step, card: index, wait: bridge.enterTrigger(card, undefined, DELAY) })
          .toEqual({ step, card: index, wait: DELAY });
      }
    }
  }
}

describe("HoverCardBridge pending and heading", () => {
  it("answers headsForOther and dismissPending by their rules for any sequence", () => {
    fc.assert(fc.property(fc.array(opArb, { maxLength: 60 }), replay), {
      // Pure and in memory (about 100ms for 300 runs). The visible-card
      // guard in dismissPending needs a waiting card that is also the one
      // shown, which five runs rarely reach.
      numRuns: 300,
    });
  });

  // The guard a mutant without it fails: the waiting card is the one up.
  it("never drops the visible card on dismissPending", () => {
    replay([
      { kind: "show", card: 0 },
      { kind: "delaying", card: 0 },
      { kind: "dismissPending" },
    ]);
  });

  // v1.6.15 macOS lane 3, seed 631030489, path "127:13:2:6:9:8".
  it("consumes the pending delay when that card first shows", () => {
    replay([
      { kind: "delaying", card: 0 },
      { kind: "show", card: 0 },
      { kind: "selfHide", card: 0 },
      { kind: "dismissPending" },
    ]);
  });

  // v1.6.15 macOS lane 3 retry, seed -456456274, path "175:2:6:14".
  it("preserves the pending delay when the visible card reports shown again", () => {
    replay([
      { kind: "show", card: 2 },
      { kind: "delaying", card: 0 },
      { kind: "show", card: 2 },
      { kind: "dismissPending" },
    ]);
  });

  it("preserves the pending delay when the pinned card refuses a different card", () => {
    replay([
      { kind: "show", card: 2 },
      { kind: "pin", card: 2, pinned: true },
      { kind: "delaying", card: 0 },
      { kind: "show", card: 1 },
      { kind: "dismissPending" },
    ]);
  });
});
