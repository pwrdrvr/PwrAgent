import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { historyPieceSize } from "@pwragent/shared/contracts/pwf3-history-window";
import type { VerifiedWindow } from "./history";

/** The pieces of one message before its tail that a first screen can add. */
export const historyScreenReads = 2;

// A newest message is cut on a fixed grid, so its last piece can be a single
// byte. Read the pieces before it, with the owner's own continuation, until
// the screen holds one whole piece of that message or reaches its start.
// Every other gap stays explicit. A block of multibyte text can also end in
// a short piece, and the piece before that one is always nearly whole.
export async function fillHistoryScreen(head: VerifiedWindow,
  earlier: (before: string) => Promise<VerifiedWindow>): Promise<VerifiedWindow> {
  let screen = head, bytes = 0;
  for (let reads = 0; reads < historyScreenReads; reads++) {
    const [first] = screen.entries;
    if (!screen.before || first?.type !== "message" || !first.partial) break;
    bytes += first.bytes;
    if (bytes >= historyPieceSize) break;
    let page: VerifiedWindow;
    try {
      page = await earlier(screen.before);
    } catch (error) {
      // The verified head stands without its context. Never hide a refusal.
      if (error instanceof Error && "code" in error && error.code === E.ERR_SCOPE_DENIED) throw error;
      break;
    }
    const last = page.entries.at(-1);
    if (last?.type !== "message" || !last.trailingBytes || last.id !== first.id || last.turnId !== first.turnId
      || last.rootTurnId !== first.rootTurnId) break;
    const { before: _before, ...rest } = screen;
    screen = { ...rest, membership: screen.membership + "." + page.membership,
      entries: [...page.entries, ...screen.entries], ...(page.before && { before: page.before }) };
  }
  return screen;
}
