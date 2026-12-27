import { ReadError, todoReopenDispatch, type openViewer } from "../../packages/federation/relay/viewer";
import { wireRetryable } from "../../packages/shared/src/contracts/pwf3";
import { dropToasts, keepToast } from "./toast";
import { failureText, outdated } from "./todo-actions";
import type { ConnectTodo } from "./todos";

type Viewer = Awaited<ReturnType<typeof openViewer>>;

export type UndoPort = {
  /** The link to the card's computer as it is now. None while it is away, or when it cannot take a dismissal back. */
  link(): Viewer | undefined;
  /** The card is open again, or can be. */
  changed(todo: ConnectTodo): void;
};

/** How long Undo is offered. The desktop's 4 seconds are for a pointer that is already there. */
export const undoMs = 6000;
/** Words to read before the button. */
const readMs = 10_000;

/**
 * Offer to take back a dismissal, on whatever screen is open. `made` is the
 * version of the card that the dismissal made. The computer takes back only
 * that one, so an Undo never undoes what someone did since.
 */
export function offerUndo(todo: ConnectTodo, made: number, hostLabel: string, port: UndoPort, focus = false) {
  const { host, remote, id, title } = todo;
  // A tap that is sent again after a lost answer is the same request.
  const request = { id: crypto.randomUUID(), created: Date.now() };
  let busy = false;

  async function undo() {
    if (busy) return;
    busy = true;
    line.say("Putting it back · " + title);
    try {
      const viewer = port.link();
      if (!viewer) return failed(hostLabel + " isn’t connected. Try again when it reconnects.", true);
      await viewer.read("command.dispatch", await todoReopenDispatch(remote ?? host.id, { id: todo.threadId, backend: todo.backend },
        request.id, request.created, id, made), remote);
      line.end("Back in your to-dos · " + title);
    } catch (error) {
      const stale = outdated(error), again = !(error instanceof ReadError) || (!stale && !!(wireRetryable as Record<number, boolean>)[error.code]);
      failed(failureText(error, hostLabel), again);
      // It said no, and nothing about the card is different.
      if (!again && !stale) return;
    } finally {
      busy = false;
    }
    // It can have happened although the answer says nothing of it.
    port.changed(todo);
  }

  function failed(why: string, again: boolean) {
    line.say("Not undone · " + title, { why, warn: true, ms: readMs, ...(again && { action: { label: "Try again", run } }) });
  }

  const run = () => void undo();
  const line = keepToast("Dismissed · " + title, {
    key: JSON.stringify([host.id, remote, id]), ms: undoMs, focus, action: { label: "Undo", run },
  });
}

/** Nothing on a computer that this phone no longer knows can be taken back. */
export const forgetOffers = (host: string) => dropToasts(key => JSON.parse(key)[0] === host);
