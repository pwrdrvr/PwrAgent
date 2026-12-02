import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  EMPTY_UNDO_TOAST_QUEUE,
  reduceUndoToastQueue,
  type UndoToastQueue,
  type UndoToastQueueAction,
} from "../thread-undo-toast-queue";

// Operations as the undo hook issues them. Pushed ids are always fresh, as
// the hook's counter makes them. A remove may name an id that already left
// (a countdown that ends after its action was undone), so stale removes are
// generated on purpose, and so are out-of-range selections.
type Op =
  | { type: "push" }
  | { type: "remove"; pick: number; stale: boolean }
  | { type: "select"; index: number }
  | { type: "clear" };

const opArbitrary: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.constant({ type: "push" as const }) },
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant("remove" as const),
      pick: fc.nat({ max: 50 }),
      stale: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("select" as const), index: fc.integer({ min: -1, max: 8 }) }) },
  { weight: 1, arbitrary: fc.constant({ type: "clear" as const }) },
);

describe("reduceUndoToastQueue", () => {
  it("keeps one card that follows the newest action and hands off to the next older one", () => {
    fc.assert(
      fc.property(fc.array(opArbitrary, { minLength: 1, maxLength: 40, size: "max" }), (ops) => {
        let queue: UndoToastQueue = EMPTY_UNDO_TOAST_QUEUE;
        // The model: offered actions, newest first, and every id ever pushed.
        let offered: string[] = [];
        const pushed: string[] = [];
        for (const op of ops) {
          let action: UndoToastQueueAction;
          if (op.type === "push") {
            const id = `a${pushed.length}`;
            pushed.push(id);
            action = { type: "push", id };
          } else if (op.type === "remove") {
            const pool = op.stale ? pushed : offered;
            const id = pool[op.pick % Math.max(1, pool.length)];
            if (id === undefined) continue;
            action = { type: "remove", id };
          } else if (op.type === "select") {
            action = { type: "select", index: op.index };
          } else {
            action = { type: "clear" };
          }

          const before = queue;
          queue = reduceUndoToastQueue(queue, action);

          if (action.type === "push") {
            offered = [action.id, ...offered];
            // A new action takes the card at once, at full length.
            expect(queue.shownId).toBe(action.id);
            expect(queue.revealed).toBe(false);
          } else if (action.type === "remove") {
            const at = offered.indexOf(action.id);
            offered = offered.filter((id) => id !== action.id);
            if (at < 0 || before.shownId !== action.id) {
              // Removing an action the card is not showing never moves it.
              expect(queue.shownId).toBe(before.shownId);
              expect(queue.revealed).toBe(before.revealed);
            } else if (offered.length > 0) {
              // The next older action takes the card; with none, the nearest newer.
              expect(queue.shownId).toBe(offered[Math.min(at, offered.length - 1)]);
              expect(queue.revealed).toBe(true);
            }
          } else if (action.type === "select") {
            const target = offered[action.index];
            expect(queue.shownId).toBe(target ?? before.shownId);
            if (target !== undefined && target !== before.shownId) expect(queue.revealed).toBe(false);
          } else {
            offered = [];
          }

          expect(queue.ids).toEqual(offered);
          // Exactly one card while anything is offered, none after.
          if (offered.length === 0) expect(queue.shownId).toBeUndefined();
          else expect(offered).toContain(queue.shownId);
        }
      }),
    );
  });

  it("hands the card to the newer action when the oldest one leaves", () => {
    let queue = reduceUndoToastQueue(EMPTY_UNDO_TOAST_QUEUE, { type: "push", id: "a" });
    queue = reduceUndoToastQueue(queue, { type: "push", id: "b" });
    queue = reduceUndoToastQueue(queue, { type: "select", index: 1 });
    queue = reduceUndoToastQueue(queue, { type: "remove", id: "a" });
    expect(queue).toEqual({ ids: ["b"], shownId: "b", revealed: true });
  });
});
