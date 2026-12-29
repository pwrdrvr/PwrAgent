import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import {
  historyClaimLimit, historyDisplaySlot, historyPieceSize, validWindowReply, windowBounds,
  type WindowAddress, type WindowClaim, type WindowMessage, type WindowPiece,
  type WindowReply, type WindowRequest,
} from "@pwragent/shared/contracts/pwf3-history-window";

const windowClock = {
  now: () => performance.now(),
  jitter: () => Math.random(),
  pause: (delay: number, signal: AbortSignal) => new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    signal.addEventListener("abort", finish, { once: true });
  }),
};

/** Keep the same authorized position, including a point read or earlier
 * page. The selection owns the deadline and retry count across rereads. */
export async function requestHistoryWindow(port: {
  readonly deadline: number;
  readonly retries: { used: number };
  readonly signal: AbortSignal;
  current(): boolean;
  stopped(code: E): Error;
  read(budget: number, repeated: boolean): Promise<WindowReply>;
}, clock = windowClock) {
  const { signal, retries, deadline } = port;
  const first = retries.used;
  for (;;) {
    if (signal.aborted) throw port.stopped(E.ERR_CANCELLED);
    if (!port.current()) throw port.stopped(E.ERR_CURSOR_EXPIRED);
    const budget = Math.ceil(deadline - clock.now());
    if (budget <= 0) throw port.stopped(E.ERR_DEADLINE_EXCEEDED);
    try {
      return await port.read(budget, retries.used !== first);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== E.ERR_OVERLOADED_BUSY
        || !("retryable" in error) || error.retryable !== true || retries.used >= 3) throw error;
      if (signal.aborted) throw port.stopped(E.ERR_CANCELLED);
      if (!port.current()) throw port.stopped(E.ERR_CURSOR_EXPIRED);
      const hint = "retry_after_ms" in error && typeof error.retry_after_ms === "number" ? error.retry_after_ms : 0;
      const delay = Math.ceil(Math.max(hint, 250 * 2 ** retries.used) * (1 + clock.jitter() / 2));
      if (delay >= deadline - clock.now()) throw error;
      retries.used++;
      await clock.pause(delay, signal);
    }
  }
}

export interface HistoryIdentity {
  // Non-secret identifiers supplied by the authenticated connection adapter.
  profile: string;
  viewer: string;
  owner: string;
  grants: string;
}
export type SavedText = Readonly<{ key: string; role: string; text: string; origin?: string }>;
export type HistoryFocus = WindowAddress & { key?: string };
type Piece = WindowClaim & { text: string; address?: WindowAddress };
type Location = { membership: string; keys: string[] };
type Inventory = {
  scope: HistoryIdentity;
  generation: number;
  bytes: number;
  pieces: Map<string, Piece>;
  recent: string[];
  pages: Map<string, Location>;
  positions: Map<string, string>;
};
export type VerifiedEntry = Exclude<WindowPiece, WindowMessage> | (WindowMessage & { text: string });
export type VerifiedWindow = Omit<WindowReply, "entries"> & { entries: VerifiedEntry[] };

const encoder = new TextEncoder();
// Each view keeps its own limits. Together the views share what four full
// ones could hold, so the store never grows past its earlier ceiling.
const viewSlots = 4, viewPieces = 2048, viewPages = 256, viewPositions = 128;

export async function historyDigest(text: string) {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function retain<T>(map: Map<string, T>, key: string, value: T, max: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value!);
}

function remember(inventory: Inventory, item: Piece, max: number) {
  const { pieces } = inventory;
  inventory.bytes -= pieces.get(item.key)?.bytes ?? 0;
  pieces.delete(item.key);
  pieces.set(item.key, item);
  inventory.bytes += item.bytes;
  while (inventory.bytes > max || pieces.size > viewPieces) {
    const oldest = pieces.keys().next().value!;
    inventory.bytes -= pieces.get(oldest)!.bytes;
    pieces.delete(oldest);
  }
}

// Only the owner's already displayed messages can seed a reopened view.
// No author, draft, path, attachment, continuation or saved database key
// crosses the transport. Verify actual surviving bytes again on each cold use.
async function savedPiece(row: SavedText): Promise<Piece | undefined> {
  const { key: id, text, role, origin } = row;
  if (origin === "thinking" || (role !== "assistant" && role !== "user")
    || typeof text !== "string" || !text || text.length > historyPieceSize || /[\uD800-\uDFFF]/u.test(text)
    || typeof id !== "string" || !id || id.length > 512) return;
  const bytes = encoder.encode(text).length;
  if (bytes > historyPieceSize) return;
  const earlier = /^pwf3:piece:([A-Za-z0-9_-]{43})$/.exec(id)?.[1];
  const [key, digest] = await Promise.all([earlier ?? historyDigest(historyDisplaySlot(id, role)), historyDigest(text)]);
  return { key, digest, bytes, text, ...(!earlier && { display: true as const }) };
}

function coverage(inventory: Inventory, location: string, focus?: HistoryFocus) {
  const previous = inventory.pages.get(location);
  const claims = new Map<string, Piece>();
  const offer = (key: string) => {
    const piece = inventory.pieces.get(key);
    if (piece && claims.size < historyClaimLimit) claims.set(key, piece);
  };
  // Visit only this seam and the last committed viewport. Never enumerate
  // the inventory. Guesses about overlap do not establish membership.
  if (focus?.key) offer(focus.key);
  previous?.keys.forEach(offer);
  // A growing last item can displace the former head into the very
  // first gap. Keep a bounded set of neighbours even across a rewind.
  if (!focus) inventory.recent.forEach(offer);
  return { previous, claims };
}

function edge(item: WindowPiece) {
  return JSON.stringify([item.turnId, item.id, item.type === "message" ? item.key : item.type]);
}

// One in-memory store per authenticated client. Its disposable bytes are
// never a transcript baseline. A new owner read must prove each membership
// and fragment, even on the very same route. The adapter supplies the live
// path and grant predicate, checked again after WebCrypto and before commit.
export class ViewerHistory {
  private readonly inventories = new Map<string, Inventory>();

  constructor(private readonly perViewBytes = 2 * 1024 * 1024) {}

  clear() { this.inventories.clear(); }

  // A stream replacement retires work in progress. A fresh authorized
  // read can still revalidate the bytes we already received.
  interrupt(owner: string) {
    for (const view of this.inventories.values()) if (view.scope.owner === owner) view.generation++;
  }

  retire(revoked: (scope: Readonly<HistoryIdentity>) => boolean) {
    for (const [key, view] of this.inventories) if (revoked(view.scope)) this.inventories.delete(key);
  }

  pressure() {
    let bytes = 0, pieces = 0, pages = 0, positions = 0;
    for (const entry of this.inventories.values()) {
      bytes += entry.bytes;
      pieces += entry.pieces.size;
      pages += entry.pages.size;
      positions += entry.positions.size;
    }
    return { bytes, pieces, pages, positions, views: this.inventories.size };
  }

  // Reuse depends on the bytes held, not on how many threads are open or
  // subscribed. A view is charged its text or one piece, whichever is
  // larger, which also bounds the number of views. The view being read
  // never leaves, and it always fits beside the three opened most recently
  // before it. The least recently opened leave first, and a read still in
  // flight on one of them expires as it did before.
  private admit(reading: Inventory) {
    const floor = Math.min(historyPieceSize, this.perViewBytes);
    let { bytes, pieces, pages, positions } = this.pressure();
    for (const view of this.inventories.values()) bytes += Math.max(floor - view.bytes, 0);
    for (const [key, view] of this.inventories) {
      if (bytes <= viewSlots * this.perViewBytes && pieces <= viewSlots * viewPieces
        && pages <= viewSlots * viewPages && positions <= viewSlots * viewPositions) return;
      if (view === reading) continue;
      this.inventories.delete(key);
      bytes -= Math.max(view.bytes, floor);
      pieces -= view.pieces.size;
      pages -= view.pages.size;
      positions -= view.positions.size;
    }
  }

  private scope(
    identity: HistoryIdentity,
    thread: WindowRequest["thread"],
    screen: WindowRequest["screen"],
    summaries = false,
  ) {
    return JSON.stringify([1, identity.profile, identity.viewer, identity.owner, identity.grants,
      screen, summaries ? 1 : 0, thread.backend, thread.threadId]);
  }

  focus(
    identity: HistoryIdentity,
    thread: WindowRequest["thread"],
    screen: WindowRequest["screen"],
    key: string,
    summaries = false,
  ) {
    const address = this.inventories.get(this.scope(identity, thread, screen, summaries))?.pieces.get(key)?.address;
    return address && { ...address, key };
  }

  prepare(
    identity: HistoryIdentity,
    thread: WindowRequest["thread"],
    screen: WindowRequest["screen"],
    before: string | undefined,
    authorized: () => boolean,
    focus?: HistoryFocus,
    options?: { summaries?: boolean },
  ) {
    if (before && focus) throw new Error("Conflicting history locations");
    if (!authorized()) throw new Error("Retired history route");
    const summaries = Boolean(options?.summaries && screen === "wide");
    const key = this.scope(identity, thread, screen, summaries);
    const inventory: Inventory = this.inventories.get(key) ?? {
      scope: { ...identity }, generation: 0, pieces: new Map(), pages: new Map(), positions: new Map(), bytes: 0, recent: [],
    };
    this.inventories.delete(key);
    this.inventories.set(key, inventory);
    this.admit(inventory);
    const generation = before || focus ? inventory.generation : ++inventory.generation;
    const current = () => this.inventories.get(key) === inventory && inventory.generation === generation && authorized();
    // A point validation owns its own membership and has no live cut.
    // Project only the logical address, even when given an entire UI row.
    const at = focus && { turnId: focus.turnId, id: focus.id, ...(focus.rootTurnId && { rootTurnId: focus.rootTurnId }) };
    const location = at ? "point:" + JSON.stringify(at) : before ? inventory.positions.get(before) : "live";
    const { previous, claims } = coverage(inventory, location ?? "", focus);
    const request: WindowRequest = {
      thread, screen, ...(at && { at }), ...(before && { before }), ...(previous && { known: previous.membership }),
      ...(claims.size && { coverage: Array.from(claims.values(), ({ key, digest, bytes }) => ({ key, digest, bytes })) }),
      ...(summaries && { summaries: true as const }),
    };
    return {
      request, current,
      // Add only hints next to the requested gap. Nothing enters the
      // shared cache until this generation receives a matching owner page.
      restore: async (rows: readonly SavedText[]) => {
        const end = rows.length;
        const count = Math.min(windowBounds(screen).items, historyClaimLimit - claims.size);
        if (!count || !current()) return;
        const pieces = await Promise.all(rows.slice(Math.max(0, end - count)).map(savedPiece));
        if (!current()) return;
        for (const piece of pieces) if (piece && !claims.has(piece.key)) claims.set(piece.key, piece);
        if (claims.size) request.coverage = Array.from(claims.values(), ({ key, digest, bytes, display }) =>
          ({ key, digest, bytes, ...(display && { display }) }));
      },
      verify: async (reply: WindowReply) => {
        if (!current() || !validWindowReply(request, reply)) throw new Error("Stale or inconsistent history response");
        const entries = await Promise.all(reply.entries.map(async (item): Promise<VerifiedEntry> => {
          if (item.type !== "message") return item;
          const prior = item.kept ? claims.get(item.savedKey ?? item.key) : undefined;
          if (item.savedKey && item.savedKey !== await historyDigest(historyDisplaySlot(item.id, item.role))) {
            throw new Error("Wrong saved history slot");
          }
          const text = (prior?.text ?? "") + (item.body ?? "");
          if (prior?.digest !== item.digest || item.body) {
            if (encoder.encode(text).length !== item.bytes || await historyDigest(text) !== item.digest) {
              throw new Error("Unverified history fragment");
            }
          }
          return { ...item, text };
        }));
        const page: VerifiedWindow = { ...reply, entries };
        let committed = false;
        return { page, commit: () => {
          if (committed || !current()) return false;
          committed = true;
          const keys: string[] = [];
          for (const item of entries) {
            if (item.type !== "message" || !item.bytes) continue;
            const { key, text, bytes, digest } = item;
            const { id, turnId, rootTurnId } = item;
            const address = item.trailingBytes ? undefined : { id, turnId, ...(rootTurnId && { rootTurnId }) };
            remember(inventory, { key, text, bytes, digest, address }, this.perViewBytes);
            keys.push(key);
          }
          inventory.recent = Array.from(new Set([...keys, ...inventory.recent])).slice(0, historyClaimLimit);
          if (location) retain(inventory.pages, location, { membership: reply.membership, keys }, viewPages);
          // Handles live only on this connection. They select claim hints,
          // never permission to serve a page or to advance the live cursor.
          if (reply.before) retain(inventory.positions, reply.before, edge(entries[0]!), viewPositions);
          this.admit(inventory);
          return true;
        } };
      },
    };
  }
}
