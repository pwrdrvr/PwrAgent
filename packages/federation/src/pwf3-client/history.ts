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
  head: Set<string>;
  extend?: { before: string; prior: readonly string[] };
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
const emptyTotals = () => ({ reserved: 0, pieces: 0, pages: 0, positions: 0 });

export async function historyDigest(text: string) {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function retain<T>(map: Map<string, T>, key: string, value: T, max: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value!);
}

function remember(inventory: Inventory, item: Piece) {
  const { pieces } = inventory;
  inventory.bytes -= pieces.get(item.key)?.bytes ?? 0;
  pieces.delete(item.key);
  pieces.set(item.key, item);
  inventory.bytes += item.bytes;
}

// Prefer an older page to the last verified first screen. Missing pieces
// simply stop producing claims. Their old membership alone proves nothing.
function trim(view: Inventory, bytes: number, pieces: number, keepHead: boolean) {
  if (view.bytes <= bytes && view.pieces.size <= pieces) return;
  for (const [key, piece] of view.pieces) {
    if (keepHead && view.head.has(key)) continue;
    view.bytes -= piece.bytes;
    view.pieces.delete(key);
    if (view.bytes <= bytes && view.pieces.size <= pieces) break;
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

function coverage(inventory: Inventory, location: string, firstScreen: boolean, focus?: HistoryFocus) {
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
  // Page hints can expire long before the first screen's text does.
  // Only offer surviving pieces, never infer membership from the keys.
  if (firstScreen) {
    inventory.head.forEach(offer);
    inventory.extend?.prior.forEach(offer);
  }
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
  private totals = emptyTotals();

  constructor(private readonly perViewBytes = 2 * 1024 * 1024) {
    if (!Number.isSafeInteger(perViewBytes) || perViewBytes < 1) throw new RangeError("Invalid history budget");
  }

  clear() {
    this.inventories.clear();
    this.totals = emptyTotals();
  }

  // A stream replacement retires work in progress. A fresh authorized
  // read can still revalidate the bytes we already received.
  interrupt(owner: string) {
    for (const view of this.inventories.values()) if (view.scope.owner === owner) view.generation++;
  }

  retire(revoked: (scope: Readonly<HistoryIdentity>) => boolean) {
    for (const [key, view] of this.inventories) if (revoked(view.scope)) {
      this.account(view, -1);
      this.inventories.delete(key);
    }
  }

  // A diagnostic recount independent of admission's running totals.
  pressure() {
    let bytes = 0, pieces = 0, pages = 0, positions = 0;
    for (const view of this.inventories.values()) {
      bytes += view.bytes;
      pieces += view.pieces.size;
      pages += view.pages.size;
      positions += view.positions.size;
    }
    return { bytes, pieces, pages, positions, views: this.inventories.size };
  }

  // Reads within the shared limits account only the changed view. Charge
  // even an unanswered open one piece to bound the number of inventories.
  private account(view: Inventory, delta: 1 | -1) {
    const floor = Math.min(historyPieceSize, this.perViewBytes);
    this.totals.reserved += delta * Math.max(floor, view.bytes);
    this.totals.pieces += delta * view.pieces.size;
    this.totals.pages += delta * view.pages.size;
    this.totals.positions += delta * view.positions.size;
  }

  // Always leave room for the current reader and its three most recent
  // neighbours. Share a byte deficit among deep histories outside those
  // four. Evicting the entire oldest view turns one extra thread in a
  // sequential scan into a cold download of every thread on each pass.
  private admit(reading: Inventory) {
    const total = this.totals;
    const bytes = viewSlots * this.perViewBytes, pieces = viewSlots * viewPieces;
    const positions = viewSlots * viewPositions, pages = viewSlots * viewPages;
    // Retire hints independently of the text. A fresh owner cursor can
    // replace a prior one on every reopen even when no text changed.
    if (total.positions > positions || total.pages > pages) {
      for (const view of this.inventories.values()) {
        if (view === reading) continue;
        while (total.positions > positions && view.positions.size) {
          view.positions.delete(view.positions.keys().next().value!);
          total.positions--;
        }
        if (total.pages > pages) {
          for (const key of view.pages.keys()) {
            if (key === "live") continue;
            view.pages.delete(key);
            if (--total.pages <= pages) break;
          }
        }
        if (total.positions <= positions && total.pages <= pages) break;
      }
    }
    if (total.reserved <= bytes && total.pieces <= pieces) return;
    const floor = Math.min(historyPieceSize, this.perViewBytes);
    if (this.inventories.size * floor <= bytes) {
      const cold: Inventory[] = [];
      for (const view of this.inventories.values()) {
        if (cold.length >= this.inventories.size - viewSlots) break;
        if (view !== reading) cold.push(view);
      }
      cold.sort(total.reserved > bytes ? (a, b) => b.bytes - a.bytes : (a, b) => b.pieces.size - a.pieces.size);
      for (const view of cold) {
        if (total.reserved <= bytes && total.pieces <= pieces) break;
        const target = Math.max(floor, view.bytes - (total.reserved - bytes));
        const count = view.pieces.size - (total.pieces - pieces);
        this.account(view, -1);
        trim(view, target, count, true);
        this.account(view, 1);
      }
    }
    if (total.reserved <= bytes && total.pieces <= pieces) return;
    for (const [key, view] of this.inventories) {
      if (view === reading) continue;
      this.account(view, -1);
      this.inventories.delete(key);
      if (total.reserved <= bytes && total.pieces <= pieces) break;
    }
  }

  private scope(
    identity: HistoryIdentity,
    thread: WindowRequest["thread"],
    screen: WindowRequest["screen"],
    summaries = false,
    messageOrigins = false,
  ) {
    return JSON.stringify([1, identity.profile, identity.viewer, identity.owner, identity.grants,
      screen, summaries ? 1 : 0, messageOrigins ? 1 : 0, thread.backend, thread.threadId]);
  }

  focus(
    identity: HistoryIdentity,
    thread: WindowRequest["thread"],
    screen: WindowRequest["screen"],
    key: string,
    options?: boolean | { summaries?: boolean; messageOrigins?: boolean },
  ) {
    const summaries = typeof options === "boolean" ? options : Boolean(options?.summaries && screen === "wide");
    const messageOrigins = typeof options === "boolean" ? false : Boolean(options?.messageOrigins && screen === "wide");
    const address = this.inventories.get(this.scope(identity, thread, screen, summaries, messageOrigins))?.pieces.get(key)?.address;
    return address && { ...address, key };
  }

  prepare(
    identity: HistoryIdentity,
    thread: WindowRequest["thread"],
    screen: WindowRequest["screen"],
    before: string | undefined,
    authorized: () => boolean,
    focus?: HistoryFocus,
    options?: { summaries?: boolean; messageOrigins?: boolean },
  ) {
    if (before && focus) throw new Error("Conflicting history locations");
    if (!authorized()) throw new Error("Retired history route");
    const summaries = Boolean(options?.summaries && screen === "wide");
    const messageOrigins = Boolean(options?.messageOrigins && screen === "wide");
    const key = this.scope(identity, thread, screen, summaries, messageOrigins);
    const inventory: Inventory = this.inventories.get(key) ?? {
      scope: { ...identity }, generation: 0, pieces: new Map(), head: new Set(),
      pages: new Map(), positions: new Map(), bytes: 0, recent: [],
    };
    if (!this.inventories.delete(key)) this.account(inventory, 1);
    this.inventories.set(key, inventory);
    this.admit(inventory);
    const generation = before || focus ? inventory.generation : ++inventory.generation;
    const current = () => this.inventories.get(key) === inventory && inventory.generation === generation && authorized();
    // A point validation owns its own membership and has no live cut.
    // Project only the logical address, even when given an entire UI row.
    const at = focus && { turnId: focus.turnId, id: focus.id, ...(focus.rootTurnId && { rootTurnId: focus.rootTurnId }) };
    const location = at ? "point:" + JSON.stringify(at) : before ? inventory.positions.get(before) : "live";
    const firstScreen = location === "live" || (!!before && before === inventory.extend?.before);
    const { previous, claims } = coverage(inventory, location ?? "", firstScreen, focus);
    const request: WindowRequest = {
      thread, screen, ...(at && { at }), ...(before && { before }), ...(previous && { known: previous.membership }),
      ...(claims.size && { coverage: Array.from(claims.values(), ({ key, digest, bytes }) => ({ key, digest, bytes })) }),
      ...(summaries && { summaries: true as const }),
      ...(messageOrigins && { messageOrigins: true as const }),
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
          this.account(inventory, -1);
          const keys: string[] = [];
          for (const item of entries) {
            if (item.type !== "message" || !item.bytes) continue;
            const { key, text, bytes, digest } = item;
            const { id, turnId, rootTurnId } = item;
            const address = item.trailingBytes ? undefined : { id, turnId, ...(rootTurnId && { rootTurnId }) };
            remember(inventory, { key, text, bytes, digest, address });
            keys.push(key);
          }
          if (location === "live" || (before && before === inventory.extend?.before)) {
            // A short live tail replaces head before its continuation is
            // read. Carry the old screen's keys across just those seams.
            const prior = inventory.head;
            if (location === "live") inventory.head = new Set();
            for (const key of keys) inventory.head.add(key);
            const first = entries[0];
            let size = 0;
            for (const key of inventory.head) size += inventory.pieces.get(key)?.bytes ?? 0;
            const { items } = windowBounds(screen);
            inventory.extend = reply.before && first?.type === "message" && first.partial && size < historyPieceSize
              && inventory.head.size < items ? {
                before: reply.before,
                prior: location === "live"
                  ? Array.from(new Set([...prior, ...(inventory.extend?.prior ?? [])])).slice(0, historyClaimLimit)
                  : inventory.extend?.prior ?? [],
              } : undefined;
          }
          trim(inventory, this.perViewBytes, viewPieces, true);
          trim(inventory, this.perViewBytes, viewPieces, false);
          inventory.recent = Array.from(new Set([...keys, ...inventory.recent])).slice(0, historyClaimLimit);
          if (location) retain(inventory.pages, location, { membership: reply.membership, keys }, viewPages);
          // Handles live only on this connection. They select claim hints,
          // never permission to serve a page or to advance the live cursor.
          if (reply.before) retain(inventory.positions, reply.before, edge(entries[0]!), viewPositions);
          this.account(inventory, 1);
          this.admit(inventory);
          return true;
        } };
      },
    };
  }
}
