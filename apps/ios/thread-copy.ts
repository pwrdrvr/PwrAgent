import type { Picture } from "./pictures";
import type { StepCount } from "./steps";

/** One message as its owner sent it. Never changed in place: an edit is a new Row. */
export type Row = {
  readonly key: string;
  readonly role: string;
  readonly origin?: string;
  readonly text: string;
  /** A saved copy, and an owner before CONNECT v13, only count them. */
  readonly images?: number | readonly Picture[];
  /** When it was sent, and what the turn did before it. */
  readonly at?: number;
  readonly steps?: StepCount;
  /** Messages can be missing between the row above and this one. */
  readonly gap?: true;
};
type Cursor = string | Uint8Array;
/** Thinking is shown only while it is written. The step that it becomes holds it. */
const lasts = ({ origin }: Row) => origin !== "thinking";

/**
 * What this iPhone holds of one thread, oldest first. Rows from `fresh` down
 * came from the owner on this connection and are exact. Rows above it are a
 * saved copy: their order is right, but the owner may have changed them since.
 *
 * Pages join by message ID. Wherever two rows are not known to be neighbours,
 * the lower one carries `gap`, so a wrong order is never shown as a right one.
 */
export class ThreadCopy {
  rows: readonly Row[] = [];
  fresh = 0;
  /** Reads the page above `fresh`. Absent at the start of the thread, or offline. */
  next?: Cursor;
  /** `next` came from an older page. The owner keeps that place while its newest page moves. */
  private paged = false;
  /** The owner has messages above the first row. */
  earlier = false;

  /** Show a saved copy. Nothing in it is confirmed yet. */
  restore(rows: readonly Row[], earlier: boolean) {
    this.rows = rows;
    this.earlier = earlier;
    this.disconnect();
  }

  /** What was exact a moment ago is a saved copy now. Every row stays. */
  disconnect() {
    this.rows = this.lasting();
    this.fresh = this.rows.length;
    this.next = undefined;
    this.paged = false;
  }

  /**
   * Install the owner's newest page. It is exact from its first row to the end.
   * Keeps about `most` rows above it, for a thread that stays open for days.
   */
  head(page: readonly Row[], next: Cursor | undefined, most = Infinity) {
    const { fresh } = this, rows = this.lasting();
    if (!next) return this.set(page.map(plain), 0, undefined, false);
    // The thread has only unshown activity here. Older pages hold the text.
    if (!page.length) return this.set(rows, rows.length, next, true);
    const { kept, gap } = above(rows, page);
    const long = kept.length > most * 2;
    if (long) kept.splice(0, kept.length - most);
    // Rows above an exact match, read on this connection, are still a
    // contiguous part of this read. Keep them and their own continuation.
    const complete = !this.next && !this.earlier;
    const contiguous = (complete || this.paged && !!this.next) && !long && kept.length > fresh && !gap;
    this.set([...kept, ...mark(page, gap)], contiguous ? fresh : kept.length,
      contiguous ? this.next : next, contiguous ? this.earlier : true);
    this.paged &&= contiguous;
  }

  /** Install the page above `fresh`. It is exact and ends where `fresh` starts. */
  older(page: readonly Row[], next: Cursor | undefined) {
    this.paged = true;
    const below = this.rows.slice(this.fresh), saved = this.rows.slice(0, this.fresh);
    const known = new Set(below.map(row => row.key));
    // Pages can overlap. The newer page has the newer text.
    const added = page.filter(row => !known.has(row.key));
    if (!added.length && next) {
      this.next = next;
      return;
    }
    // The start of the thread has nothing above it.
    const { kept, gap } = next ? above(saved, added) : { kept: [], gap: false };
    // What this page ends with is the neighbour of the row below it.
    const rows = added.length ? [...kept, ...mark(added, gap), ...mark(below, false)] : mark(below, false);
    this.set(rows, kept.length, next, !!next);
  }

  /** The continuation expired. Rows above the newest page need another read. */
  expire() { this.next = undefined; }

  append(row: Row) { this.rows = [...this.lasting(), row]; }

  /** The messages that stay. Thinking is always the newest row, so `fresh` holds without it. */
  lasting() { return this.rows.every(lasts) ? this.rows : this.rows.filter(lasts); }

  /** Add text to a message. Returns the changed row. */
  grow(key: string, text: string) {
    const at = this.rows.findLastIndex(row => row.key === key);
    if (at < 0) return;
    const previous = this.rows[at]!;
    const row = { ...previous, text: previous.text + text };
    const prior = measured.get(previous);
    if (prior !== undefined) {
      // Separately encoded surrogate halves each cost three bytes.
      // Joining the pair changes that to four.
      const pair = (previous.text.charCodeAt(previous.text.length - 1) & 0xfc00) === 0xd800
        && (text.charCodeAt(0) & 0xfc00) === 0xdc00;
      measured.set(row, prior + byteLength(text) - (pair ? 2 : 0));
    }
    this.rows = this.rows.with(at, row);
    return row;
  }

  private set(rows: readonly Row[], fresh: number, next: Cursor | undefined, earlier: boolean) {
    // A row that did not change keeps its identity, so its node and its saved
    // copy are left alone.
    const old = new Map(this.rows.map(row => [row.key, row]));
    this.rows = rows.map(row => {
      const prior = old.get(row.key);
      return prior && same(prior, row) ? prior : row;
    });
    this.fresh = fresh;
    this.next = next;
    this.earlier = earlier;
  }
}

/** Bounds of one saved thread. Reading on brings back what is above them. */
export const mostRows = 500;
const mostText = 2 * 1024 * 1024;
/** Pages to read by itself to reach the saved copy. After that the person asks. */
export const gapPages = 10;

/** How many messages of a saved copy to draw at once, before and after the first paint. */
export const firstRows = 30, moreRows = 40;

const measured = new WeakMap<Row, number>();
const encoder = new TextEncoder();

function byteLength(text: string) {
  // No need to allocate an encoded copy for an oversized row.
  return text.length > mostText ? mostText + 1 : encoder.encode(text).length;
}

function textBytes(row: Row) {
  let bytes = measured.get(row);
  if (bytes === undefined) {
    bytes = byteLength(row.text);
    measured.set(row, bytes);
  }
  return bytes;
}

/** The newest rows that fit, and whether there were more. */
export function newest(rows: readonly Row[]) {
  let at = rows.length, size = 0;
  while (at > 0 && rows.length - at < mostRows && (size += textBytes(rows[at - 1]!)) <= mostText) at--;
  return { rows: at ? rows.slice(at) : rows, more: at > 0 };
}

/**
 * The older rows that stay above a page: those before the first one it also has.
 * They are its neighbours only if that one is also the first row of the page.
 * Otherwise the owner has rows there that this iPhone has not seen.
 */
function above(rows: readonly Row[], page: readonly Row[]) {
  const keys = new Set(page.map(row => row.key));
  const at = rows.findIndex(row => keys.has(row.key));
  const kept = rows.slice(0, at < 0 ? rows.length : at);
  return { kept, gap: kept.length > 0 && (rows[at]?.key !== page[0]?.key || !!rows[at]?.gap) };
}

function plain({ gap: _gap, ...row }: Row): Row { return row; }

/** Say whether anything can be missing above the first of these rows. */
function mark([first, ...rest]: readonly Row[], gap: boolean): Row[] {
  return first ? [gap ? { ...first, gap: true } : plain(first), ...rest] : [];
}

/** Whether two rows show the same message. Its time and steps are drawn around it. */
export function sameMessage(a: Row, b: Row) {
  return a.key === b.key && a.role === b.role && a.origin === b.origin && a.text === b.text && sameImages(a.images, b.images);
}

function same(a: Row, b: Row) {
  return sameMessage(a, b) && a.gap === b.gap && a.at === b.at
    && (a.steps === b.steps || !!a.steps && !!b.steps && a.steps.count === b.steps.count && a.steps.failed === b.steps.failed
      && a.steps.start === b.steps.start && a.steps.end === b.steps.end);
}

function sameImages(a: Row["images"], b: Row["images"]) {
  return a === b || typeof a === "object" && typeof b === "object"
    && a.length === b.length && a.every((picture, i) => picture.key === b[i]!.key);
}

const stored = new WeakMap<Row, Row>();
/** A row as SQLite keeps it. The same row gives the same object, which is then not written again. */
export function storable(row: Row): Row {
  if (typeof row.images !== "object") return row;
  let copy = stored.get(row);
  if (!copy) stored.set(row, copy = { ...row, images: row.images.length });
  return copy;
}
