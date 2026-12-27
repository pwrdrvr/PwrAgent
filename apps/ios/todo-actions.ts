import { ReadError } from "../../packages/federation/relay/viewer";
import { WireErrorCode } from "../../packages/shared/src/contracts/pwf3";
import type { ConnectTodo } from "./todos";

/** What a card says and does beyond what its computer sent. */
export type TodoState = {
  /** The card this describes, as its computer last sent it. */
  updatedAt: number;
  /** A command is on its way. It outlives the card that sent it. */
  busy: boolean;
  confirming: boolean;
  message: string;
  failed: boolean;
  /** This card is answered for. Its computer has not said so yet. */
  settled: boolean;
  /** The message explains a card that is about to change. It stays through that change. */
  carry: boolean;
  /** The ID of each command that has no confirmed outcome, by what it asks. */
  requests: Map<string, string>;
  /** Draws every card that shows this. */
  views: Set<{ node: HTMLElement; draw(): void }>;
};

const states = new Map<string, TodoState>();
let sweepAt = 256, sweeping = false;
const keyOf = ({ host, remote, id }: ConnectTodo) => JSON.stringify([host.id, remote, id]);

/**
 * The one state of a to-do, on every screen that shows it. A list draws its
 * cards again whenever any card or thread changes. A question, an error or a
 * command in flight must not go with the old card, or a second tap would send
 * the command again under another ID.
 */
export function todoState(todo: ConnectTodo): TodoState {
  const key = keyOf(todo);
  let state = states.get(key);
  if (!state) {
    // The cards of a list are drawn first and shown together. Only then does a
    // card that is not on the page have no use for its state.
    if (states.size >= sweepAt && !sweeping) {
      sweeping = true;
      queueMicrotask(sweep);
    }
    states.set(key, state = { updatedAt: todo.updatedAt, busy: false, confirming: false, message: "", failed: false, settled: false, carry: false,
      requests: new Map(), views: new Set() });
  }
  // A list that was drawn again has let go of its old cards.
  letGo(state.views);
  if (todo.updatedAt > state.updatedAt) {
    // Another version is another question. An answer to the old one still counts.
    state.updatedAt = todo.updatedAt;
    state.confirming = state.settled = false;
    if (!state.busy) {
      if (!state.carry) state.message = "";
      state.carry = false;
      state.requests.clear();
    }
  }
  return state;
}

/** Forget what no card on screen shows, unless the same command could then be sent again. */
function sweep() {
  sweeping = false;
  for (const [key, { busy, settled, requests, views }] of states) {
    letGo(views);
    if (!busy && !settled && !requests.size && !views.size) states.delete(key);
  }
  // What is left is in use. Look again only after as many more have come.
  sweepAt = Math.max(256, states.size * 2);
}

function letGo(views: TodoState["views"]) {
  for (const view of views) if (!view.node.isConnected) views.delete(view);
}

export function drawTodo(state: TodoState) {
  for (const view of state.views) {
    if (view.node.isConnected) view.draw();
    else state.views.delete(view);
  }
}

/** The ID to send with. The same request keeps it until its computer has answered. */
export function requestId(state: TodoState, asks: string) {
  let id = state.requests.get(asks);
  if (!id) state.requests.set(asks, id = crypto.randomUUID());
  return id;
}

/** A refusal that says the card itself is out of date, rather than what went wrong. */
export const outdated = (error: unknown) => error instanceof ReadError
  && (error.code === WireErrorCode.ERR_CONFLICT || error.code === WireErrorCode.ERR_RESOURCE_NOT_FOUND);
