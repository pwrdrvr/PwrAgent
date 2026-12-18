/**
 * Which undoable thread actions still offer an Undo card, and which one the
 * card shows. Undo actions share one card: a burst of settles must not grow
 * a column of toasts down the window.
 *
 * - `ids` runs newest first, so "1 of N" is the action Cmd+Z undoes next.
 * - A new action takes the card at once.
 * - When the shown action leaves (its countdown ends, it is closed or undone,
 *   or the undo history drops it) the next older action takes the card for a
 *   shorter countdown; with none older, the nearest newer one does.
 * - Leaving the card never forgets the action: Cmd+Z still undoes it.
 */
export type UndoToastQueue = {
  readonly ids: readonly string[];
  readonly shownId?: string;
  /** The shown action reached the card because the one before it left. */
  readonly revealed: boolean;
};

export type UndoToastQueueAction =
  | { type: "push"; id: string }
  | { type: "remove"; id: string }
  | { type: "select"; index: number }
  | { type: "clear" };

export const EMPTY_UNDO_TOAST_QUEUE: UndoToastQueue = { ids: [], revealed: false };

/** How long an action that reached the card by succession stays on it. */
export const UNDO_TOAST_REVEAL_MS = 4_000;

export function reduceUndoToastQueue(
  queue: UndoToastQueue,
  action: UndoToastQueueAction,
): UndoToastQueue {
  switch (action.type) {
    case "push":
      return {
        ids: [action.id, ...queue.ids.filter((id) => id !== action.id)],
        shownId: action.id,
        revealed: false,
      };
    case "remove": {
      const index = queue.ids.indexOf(action.id);
      if (index < 0) return queue;
      const ids = queue.ids.filter((id) => id !== action.id);
      if (queue.shownId !== action.id) return { ...queue, ids };
      const shownId = ids[Math.min(index, ids.length - 1)];
      return shownId === undefined
        ? EMPTY_UNDO_TOAST_QUEUE
        : { ids, shownId, revealed: true };
    }
    case "select": {
      const shownId = queue.ids[action.index];
      if (shownId === undefined || shownId === queue.shownId) return queue;
      return { ...queue, shownId, revealed: false };
    }
    case "clear":
      return queue.ids.length === 0 ? queue : EMPTY_UNDO_TOAST_QUEUE;
  }
}
