import { randomUUID } from "node:crypto";
import { chargeScreen, selectTail, tailDigest, type OwnerHistoryTail, type TailCandidate, type TailPosition, type TailRequest, type TailResult, type TailRow } from "./history-tail";

type Page = Extract<TailResult, { kind: "page" }>;
type Refusal = Exclude<TailResult, Page>;

export type HistoryWindowRequest = Omit<TailRequest, "before"> & { readonly before?: string };

// Only the owner host can supply a grant, never the requesting viewer. A
// subject includes the authenticated end peer even on a multiplexed route.
export interface HistoryWindowScope {
  readonly session: AbortSignal;
  // Reacquire asynchronous inventory grants before sampling the producer.
  // The synchronous grant below must still hold across both reads.
  revalidate?(): Promise<void>;
  // Join a viewer's committed live text after the passive read. Subsequent
  // provider pages never seed a producer or advance the applied live cut.
  join?(rows: readonly TailRow[]): { entries: readonly TailCandidate[]; cut: string } | undefined;
  current(): {
    readonly subject: string;
    readonly generation: string;
    readonly projection: "text" | "transcript";
    readonly revision: string;
    /** Optional revision for stored `before` cursors; defaults to `revision`. */
    readonly cursorRevision?: string;
  } | undefined;
}

export type IndexedTailRow = TailRow & { readonly bodyDigest?: string };
export type IndexedTailPage = {
  readonly kind: "page";
  readonly source: Page["source"];
  readonly revision: string;
  readonly entries: readonly IndexedTailRow[];
  readonly before?: string;
  readonly textBytes: number;
};
type WindowResult = IndexedTailPage | Refusal;

type Projections<T> = { text: T; transcript: T };
type Piece = Projections<IndexedTailRow> & { metadata: string; cost: number; position?: TailPosition };

function address(backend: string, threadId: string, row: { turnId: string; rootTurnId?: string; id: string }, start?: number) {
  return JSON.stringify([backend, threadId, row.turnId, row.rootTurnId, row.id, start]);
}
type OverlayPosition = { page: TailPosition; cut: string };
type Cursor = { scope: string; position?: TailPosition; overlay?: OverlayPosition; expires: number; cost: number };

const maxPieces = 256;
const maxPieceStorage = 1024 * 1024;
const maxCursors = 128;
const maxPositionBytes = 8192;
const maxCursorStorage = 512 * 1024;
export const DEFAULT_HISTORY_CURSOR_LIFETIME_MS = 15 * 60_000;

function oldestKey(map: Map<string, unknown>): string {
  return map.keys().next().value!;
}

// A disposable owner index. Never serve a cached body on a journal number
// alone. Revalidate the bounded source slice on each new flight, reusing
// identical pieces across appends, late metadata updates and viewer scopes.
// Frozen rows have no provider cursor, paths, retained handles or grant.
export class OwnerTailIndex {
  private readonly windows = new WeakMap<Page, Projections<readonly IndexedTailRow[]>>();
  private readonly pieces = new Map<string, Piece>();
  private readonly sessions = new WeakMap<AbortSignal, number>();
  private readonly cursors = new Map<string, Cursor>();
  private nextSession = 0;
  private pieceBytes = 0;
  private cursorBytes = 0;
  private materialized = 0;
  private hashedBytes = 0;

  constructor(
    private readonly source: OwnerHistoryTail,
    private readonly now = () => performance.now(),
    private readonly cursorLifetimeMs = DEFAULT_HISTORY_CURSOR_LIFETIME_MS,
  ) {}

  pressure() {
    return {
      pieces: this.pieces.size, pieceBytes: this.pieceBytes, cursors: this.cursors.size, cursorBytes: this.cursorBytes,
      materialized: this.materialized, hashedBytes: this.hashedBytes,
    };
  }

  async open(request: HistoryWindowRequest, scope: HistoryWindowScope): Promise<WindowResult> {
    const { backend, threadId, before, at, bytes, items } = request;
    if (at && before) return { kind: "unavailable", reason: "changed" };
    const signal = AbortSignal.any([scope.session, request.signal]);
    signal.throwIfAborted();
    const grant = scope.current();
    if (!grant) return { kind: "unavailable", reason: "denied" };
    let session = this.sessions.get(scope.session);
    if (!session) this.sessions.set(scope.session, session = ++this.nextSession);
    const { subject, generation, projection, revision, cursorRevision } = grant;
    const binding = tailDigest(JSON.stringify([
      session, subject, generation, projection, backend, threadId, cursorRevision ?? revision,
    ]));
    const cursor = before !== undefined ? this.cursors.get(before) : undefined;
    if (before !== undefined && (!cursor || cursor.scope !== binding || cursor.expires <= this.now())) {
      return { kind: "unavailable", reason: "changed" };
    }
    const current = () => {
      const latest = scope.current();
      return latest && latest.subject === subject && latest.generation === generation && latest.projection === projection
        ? latest.revision : undefined;
    };
    // A replacement just before admission must not read a successor cut
    // with a position from the old one.
    const position = at ? this.pieces.get(address(backend, threadId, at))?.position : cursor?.position;
    let page = await this.source.read({ backend, threadId, items: at ? 1 : items, bytes, before: position, at, signal },
      () => current() === revision ? revision : undefined);
    signal.throwIfAborted();
    if (scope.revalidate && page.kind === "page") {
      await scope.revalidate();
      signal.throwIfAborted();
    }
    const cut = current();
    if (cut === undefined) return { kind: "unavailable", reason: "denied" };
    if (cut !== revision) return { kind: "unavailable", reason: "changed" };
    if (page.kind !== "page") return page;
    if (at) {
      const [item] = page.entries;
      if (page.entries.length !== 1 || !item || item.id !== at.id || item.turnId !== at.turnId
        || item.rootTurnId !== at.rootTurnId || item.trailingBytes) return { kind: "unavailable", reason: "changed" };
    }
    let overlay: OverlayPosition | undefined;
    if ((!at && !before) || cursor?.overlay) {
      const joined = scope.join?.(page.entries);
      if (cursor?.overlay && cursor.overlay.cut !== joined?.cut) return { kind: "unavailable", reason: "changed" };
      if (joined && joined.entries !== page.entries) {
        const prior = cursor?.overlay?.page;
        const end = prior?.index ?? joined.entries.length;
        if (end > joined.entries.length) return { kind: "unavailable", reason: "changed" };
        // A committed writer may precede its first provider row or cause
        // visible provider rows to spill. Page those rows before consuming
        // the provider continuation. Keep only a position, never live text.
        const part = selectTail({ backend, threadId, items, bytes, signal, before: prior }, {
          source: page.source, length: end, at: i => joined.entries[end - i - 1],
          before: i => i < end ? { index: end - i } : undefined,
        });
        if (part.kind !== "page") return part;
        if (part.before) overlay = { page: part.before, cut: joined.cut };
        const head = page.entries[0];
        const first = part.entries[0];
        // A provider's giant first item may itself already be a suffix.
        const entries = head?.start && first?.turnId === head.turnId && first.id === head.id
          && joined.entries[0] === head && !overlay ? [head, ...part.entries.slice(1)] : part.entries;
        page = { ...part, entries, before: before ? page.before : chargeScreen(page.before, entries) };
      }
    }
    const token = (overlay || page.before) && this.remember(binding, overlay ? undefined : page.before, overlay);
    if ((overlay || page.before) && !token) return { kind: "unavailable", reason: "unsupported" };
    let windows = this.windows.get(page);
    if (!windows) {
      const positions = page.positions;
      const rows = page.entries.map((row, i) => this.index(backend, threadId, row, positions?.[i]));
      windows = {
        transcript: Object.freeze(rows.map(piece => piece.transcript)),
        text: Object.freeze(rows.map(piece => piece.text)),
      };
      this.windows.set(page, windows);
    }
    return Object.freeze({ kind: "page", source: page.source, revision, entries: windows[projection],
      textBytes: page.textBytes, ...(token && { before: token }) });
  }

  private index(backend: string, threadId: string, row: TailRow, position?: TailPosition): Piece {
    const key = address(backend, threadId, row, row.trailingBytes ? row.start : undefined);
    // Charge even a provider's opaque pagination token against the existing
    // owner cap. Oversized hints are disposable, never viewer credentials.
    if (position && ((position.page?.length ?? 0) > maxPositionBytes || (position.items?.length ?? 0) > maxPositionBytes
      || Buffer.byteLength(JSON.stringify(position)) > maxPositionBytes)) position = undefined;
    const prior = this.pieces.get(key);
    const sameBody = prior?.transcript.type === "message" && row.type === "message" && prior.transcript.text === row.text;
    const metadata = JSON.stringify([row.type === "message" ? { ...row, text: undefined } : row, position]);
    if (prior) {
      this.pieces.delete(key);
      if (prior.metadata === metadata && (sameBody || row.type === "deferred")) {
        this.pieces.set(key, prior);
        return prior;
      }
      this.pieceBytes -= prior.cost;
    }
    let transcript: IndexedTailRow = row;
    let text: IndexedTailRow = row;
    if (row.type === "message") {
      const bodyDigest = sameBody ? prior.transcript.bodyDigest : tailDigest(row.text);
      if (!sameBody) this.hashedBytes += row.bytes;
      transcript = Object.freeze({ ...row, bodyDigest });
      const { attachments: _attachments, messageOrigin: _messageOrigin, ...display } = transcript;
      text = row.attachments || row.messageOrigin ? Object.freeze(display) : transcript;
    }
    const cost = Buffer.byteLength(key) + Buffer.byteLength(metadata) + row.bytes;
    const piece = { metadata, cost, text, transcript, position };
    this.materialized++;
    this.pieces.set(key, piece);
    this.pieceBytes += cost;
    while (this.pieces.size > maxPieces || this.pieceBytes > maxPieceStorage) {
      const oldest = oldestKey(this.pieces);
      this.pieceBytes -= this.pieces.get(oldest)!.cost;
      this.pieces.delete(oldest);
    }
    return piece;
  }

  private remember(scope: string, position?: TailPosition, overlay?: OverlayPosition): string | undefined {
    // Cursors can contain machine-local details. A random short handle is
    // the only thing a viewer can present. No session or transcript is held.
    if ((position?.page?.length ?? 0) > maxPositionBytes || (position?.items?.length ?? 0) > maxPositionBytes) return;
    const cost = Buffer.byteLength(JSON.stringify([position, overlay]));
    if (cost > maxPositionBytes) return;
    const token = randomUUID();
    const now = this.now();
    this.cursors.set(token, { scope, position, overlay, expires: now + this.cursorLifetimeMs, cost });
    this.cursorBytes += cost;
    while (this.cursors.size) {
      const oldest = oldestKey(this.cursors);
      const entry = this.cursors.get(oldest)!;
      if (this.cursors.size <= maxCursors && this.cursorBytes <= maxCursorStorage && entry.expires > now) break;
      this.cursorBytes -= entry.cost;
      this.cursors.delete(oldest);
    }
    return token;
  }
}
