import {
  historyClaimLimit, validWindowReply, type WindowClaim, type WindowMessage, type WindowPiece,
  type WindowReply, type WindowRequest,
} from "@pwragent/shared/contracts/pwf3-history-window";

export interface HistoryIdentity {
  // Non-secret identifiers supplied by the authenticated connection adapter.
  profile: string;
  viewer: string;
  owner: string;
  grants: string;
}
type Piece = WindowClaim & { text: string };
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
  while (inventory.bytes > max || pieces.size > 2048) {
    const oldest = pieces.keys().next().value!;
    inventory.bytes -= pieces.get(oldest)!.bytes;
    pieces.delete(oldest);
  }
}

function coverage(inventory: Inventory, location: string) {
  const previous = inventory.pages.get(location);
  const claims = new Map<string, Piece>();
  const offer = (key: string) => {
    const piece = inventory.pieces.get(key);
    if (piece && claims.size < historyClaimLimit) claims.set(key, piece);
  };
  // Visit only this seam and the last committed viewport. Never enumerate
  // the inventory. Guesses about overlap do not establish membership.
  previous?.keys.forEach(offer);
  // A growing last item can displace the former head into the very
  // first gap. Keep a bounded set of neighbours even across a rewind.
  inventory.recent.forEach(offer);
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

  retire(revoked: (scope: Readonly<HistoryIdentity>) => boolean) {
    for (const [key, view] of this.inventories) if (revoked(view.scope)) this.inventories.delete(key);
  }

  pressure() {
    let bytes = 0, pieces = 0, pages = 0;
    for (const entry of this.inventories.values()) {
      bytes += entry.bytes;
      pieces += entry.pieces.size;
      pages += entry.pages.size;
    }
    return { bytes, pieces, pages, views: this.inventories.size };
  }

  prepare(identity: HistoryIdentity, thread: WindowRequest["thread"], screen: WindowRequest["screen"],
    before: string | undefined, authorized: () => boolean) {
    if (!authorized()) throw new Error("Retired history route");
    const key = JSON.stringify([1, identity.profile, identity.viewer, identity.owner, identity.grants,
      screen, thread.backend, thread.threadId]);
    const inventory: Inventory = this.inventories.get(key) ?? {
      scope: { ...identity }, generation: 0, pieces: new Map(), pages: new Map(), positions: new Map(), bytes: 0, recent: [],
    };
    retain(this.inventories, key, inventory, 4);
    const generation = before ? inventory.generation : ++inventory.generation;
    const current = () => this.inventories.get(key) === inventory && inventory.generation === generation && authorized();
    const location = before ? inventory.positions.get(before) : "live";
    const { previous, claims } = coverage(inventory, location ?? "");
    const request: WindowRequest = {
      thread, screen, ...(before && { before }), ...(previous && { known: previous.membership }),
      ...(claims.size && { coverage: Array.from(claims.values(), ({ key, digest, bytes }) => ({ key, digest, bytes })) }),
    };
    return {
      request, current,
      verify: async (reply: WindowReply) => {
        if (!current() || !validWindowReply(request, reply)) throw new Error("Stale or inconsistent history response");
        const entries = await Promise.all(reply.entries.map(async (item): Promise<VerifiedEntry> => {
          if (item.type !== "message") return item;
          const prior = item.kept ? claims.get(item.key) : undefined;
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
            remember(inventory, { key, text, bytes, digest }, this.perViewBytes);
            keys.push(key);
          }
          inventory.recent = Array.from(new Set([...keys, ...inventory.recent])).slice(0, historyClaimLimit);
          if (location) retain(inventory.pages, location, { membership: reply.membership, keys }, 256);
          // Handles live only on this connection. They select claim hints,
          // never permission to serve a page or to advance the live cursor.
          if (reply.before) retain(inventory.positions, reply.before, edge(entries[0]!), 128);
          return true;
        } };
      },
    };
  }
}
