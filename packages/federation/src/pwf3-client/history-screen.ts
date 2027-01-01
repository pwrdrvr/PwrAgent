import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { historyPieceSize, windowBounds, type WindowRequest } from "@pwragent/shared/contracts/pwf3-history-window";
import type { VerifiedWindow } from "./history";

/** The continuations that a first screen can add to its newest page. */
export const historyScreenReads = 2;
const ended = new Set<unknown>([E.ERR_SCOPE_DENIED, E.ERR_PEER_DISCONNECTED, E.ERR_CANCELLED, E.ERR_PROTOCOL_VIOLATION]);

// A message is cut on a fixed grid, so the last piece of the newest one can
// be a single byte. While the screen starts inside a message and holds less
// than one piece of text, read the owner's own continuation. A block of
// multibyte text can also end in a short piece, and the piece before that
// one is always nearly whole, so two reads suffice. Every other gap stays
// explicit. The owner charges these reads to the same screen budget.
export async function fillHistoryScreen(head: VerifiedWindow, size: WindowRequest["screen"],
  earlier: (before: string) => Promise<VerifiedWindow>): Promise<VerifiedWindow> {
  const bounds = windowBounds(size);
  let screen = head;
  for (let reads = 0; reads < historyScreenReads; reads++) {
    const [first] = screen.entries;
    if (!screen.before || first?.type !== "message" || !first.partial) break;
    const sent = screen.entries.reduce((sum, item) => sum + (item.type === "message" ? item.bytes : 0), 0);
    if (sent >= historyPieceSize || screen.entries.length >= bounds.items) break;
    let page: VerifiedWindow;
    try {
      page = await earlier(screen.before);
    } catch (error) {
      // The read itself is over. Its caller acts on the reason: it rereads
      // on a new link and never hides a refusal or an unverifiable reply.
      if (error instanceof Error && "code" in error && ended.has(error.code)) throw error;
      // The owner cannot give this piece now. The verified head stands.
      break;
    }
    const last = page.entries.at(-1);
    if (last?.type !== "message" || !last.trailingBytes || last.id !== first.id || last.turnId !== first.turnId
      || last.rootTurnId !== first.rootTurnId) break;
    screen = joinEarlier(screen, page);
  }
  return screen;
}

function joinEarlier({ before: _before, ...later }: VerifiedWindow, page: VerifiedWindow): VerifiedWindow {
  return { ...later, membership: later.membership + "." + page.membership,
    entries: [...page.entries, ...later.entries], ...(page.before && { before: page.before }) };
}

/** Prompts that satisfy one request for earlier history. */
export const earlierHistoryPrompts = 5;
/** The owner windows that one request for earlier history can join. */
export const earlierHistoryWindows = 12;

// One window holds at most 16 items, every tool call is an item, and a Codex
// owner also ends a window at each turn. So one window is a single exchange
// or a fraction of one. The display folds tool rows into a group that is
// already on screen, or omits them, and the reader sees nothing happen.
// Continue from the owner's own cursor until the page holds a few prompts.
// The item limit bounds long turns, the window limit bounds tiny ones, and
// the caller's clock bounds a slow owner.
export async function fillEarlierHistory(first: VerifiedWindow, size: WindowRequest["screen"], limit: number,
  earlier: (before: string) => Promise<VerifiedWindow>, hasTime: () => boolean): Promise<VerifiedWindow> {
  const { items } = windowBounds(size);
  let history = first;
  for (let windows = 1; windows < earlierHistoryWindows; windows++) {
    if (!history.before || history.entries.length + items > limit || !hasTime()) break;
    const prompts = new Set(history.entries.flatMap(item => item.type === "message" && item.role === "user" ? [item.id] : []));
    if (prompts.size >= earlierHistoryPrompts) break;
    try {
      history = joinEarlier(history, await earlier(history.before));
    } catch (error) {
      if (error instanceof Error && "code" in error && ended.has(error.code)) throw error;
      // Keep the verified windows and their cursor. The next request retries.
      break;
    }
  }
  return history;
}
