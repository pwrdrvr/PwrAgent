import { ReadError } from "../../packages/federation/relay/viewer";
import { WireErrorCode, type DetCbor } from "../../packages/shared/src/contracts/pwf3";
import { refusalText, type ConnectTodo } from "./todos";

/** What a card says and does beyond what its computer sent. */
export type TodoState = {
  /** The card this describes, as its computer last sent it. */
  todo: ConnectTodo;
  /** The exact snapshot that asked. A redraw of the same revision can keep it. */
  confirming?: ConnectTodo;
  sending?: string;
  pruning?: boolean;
  /** A command is on its way. It outlives the card that sent it. */
  busy: boolean;
  message: string;
  failed: boolean;
  /** This card is answered for. Its computer has not said so yet. */
  settled: boolean;
  /** The message explains a card that is about to change. It stays through that change. */
  carry: boolean;
  /** The identity and original timestamp of each command that has no confirmed outcome, by what it asks. */
  requests: Map<string, { id: string; created: number }>;
  /** Draws every card that shows this. */
  views: Set<{ node: HTMLElement; draw(): void }>;
};

const states = new Map<string, TodoState>();
// A closed card may still turn up in an older list. Keep just the revision
// after its last view leaves, without retaining the host or prompt.
const settledThrough = new Map<string, number>();
let sweepAt = 256, sweeping = false;
const keyOf = ({ host, remote, id }: ConnectTodo) => JSON.stringify([host.id, host.device, remote, id]);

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
    const through = settledThrough.get(key);
    const settled = through !== undefined && todo.updatedAt <= through;
    state = { todo, busy: false, message: settled ? "Already resolved" : "", failed: false, settled, carry: false,
      requests: new Map(), views: new Set() };
    if (settled) return state;
    settledThrough.delete(key);
    states.set(key, state);
  }
  // Lists build their replacement nodes before attaching them. Prune once
  // after the batch, not once per mount (which also drops sibling views).
  if (!state.pruning) {
    state.pruning = true;
    queueMicrotask(() => {
      state.pruning = false;
      letGo(state.views);
    });
  }
  const current = state.todo;
  // The inbox supplies a whole prompt where the list only has a preview.
  // A redraw of that preview must not erase the whole prompt's question.
  if (todo.updatedAt === current.updatedAt && todo.action?.type === "start_thread" && !todo.action.promptHash
    && current.action?.type === "start_thread" && current.action.promptHash) {
    const whole = { ...todo.action, prompt: current.action.prompt, promptHash: current.action.promptHash };
    if (JSON.stringify(whole) === JSON.stringify(current.action)) todo = { ...todo, action: current.action };
  }
  if (todo.updatedAt > current.updatedAt || (!state.settled && todo.updatedAt === current.updatedAt && changed(current, todo))) {
    replaceTodo(state, todo);
    drawTodo(state);
  }
  return state;
}

/** A revision normally fixes all of these. Running status and the action
 * available to this viewer can change independently of the checklist. */
function changed(a: ConnectTodo, b: ConnectTodo) {
  return a !== b && (a.running !== b.running || a.threadId !== b.threadId || a.backend !== b.backend
    || JSON.stringify(a.action) !== JSON.stringify(b.action) || JSON.stringify(a.items) !== JSON.stringify(b.items));
}

export function replaceTodo(state: TodoState, todo: ConnectTodo) {
  if (todo.updatedAt > state.todo.updatedAt) state.requests.clear();
  state.todo = todo;
  state.confirming = undefined;
  state.sending = undefined;
  state.settled = false;
  if (!state.carry) state.message = "";
  state.carry = false;
}

/** Forget what no card on screen shows, unless the same command could then be sent again. */
function sweep() {
  sweeping = false;
  for (const [key, { todo, busy, settled, requests, views }] of states) {
    letGo(views);
    if (busy || views.size) continue;
    if (settled) settledThrough.set(key, todo.updatedAt);
    if (settled || !requests.size) states.delete(key);
  }
  // What is left is in use. Look again only after as many more have come.
  sweepAt = Math.max(256, states.size * 2);
}

function letGo(views: TodoState["views"]) {
  for (const view of views) if (!view.node.isConnected) views.delete(view);
}

export function drawTodo(state: TodoState) {
  for (const view of state.views) {
    if (state.pruning || view.node.isConnected) view.draw();
    else state.views.delete(view);
  }
}

/** A retry cannot renew the owner's recovery window, even after a redraw. */
export function todoRequest(state: TodoState, asks: string) {
  let request = state.requests.get(asks);
  if (!request) {
    request = { id: crypto.randomUUID(), created: Date.now() };
    state.requests.set(asks, request);
  }
  return request;
}

/** Why a command has no good answer, in words. The same request can always be sent again. */
export function failureText(error: unknown, name: string) {
  const unheard = !(error instanceof ReadError) || error.code === WireErrorCode.ERR_PEER_DISCONNECTED || error.code === WireErrorCode.ERR_DEADLINE_EXCEEDED;
  return unheard && !(error instanceof ReadError && error.detail)
    // The same ID runs once at most, and never on a card that has changed.
    ? name + " didn’t confirm this. It is safe to try again. It won’t run twice."
    : refusalText(error, name) ?? name + " couldn’t do this. Try again.";
}

/** The version of the card that a command made, from its receipt. */
export function madeRevision(receipt: ReadonlyMap<number, DetCbor>) {
  const result = receipt.get(9), revision = result instanceof Map ? result.get(1) : undefined;
  if (revision instanceof Uint8Array && revision.length === 16) {
    return Number(new DataView(revision.buffer, revision.byteOffset).getBigUint64(0));
  }
}

/** A refusal that says the card itself is out of date, rather than what went wrong. */
export const outdated = (error: unknown) => error instanceof ReadError
  && (error.code === WireErrorCode.ERR_CONFLICT || error.code === WireErrorCode.ERR_RESOURCE_NOT_FOUND);
