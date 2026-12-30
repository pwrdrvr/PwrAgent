import { createHash } from "node:crypto";
import { connectOrigin } from "@pwragent/federation/connect";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { AppServerThreadMessage, AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";
import type { DetCbor } from "@pwragent/shared/contracts/pwf3";
import type { ReplayCursor } from "@pwragent/shared/contracts/pwf3-registry";
import { boundedText } from "./connect-inventory";

type Message = Pick<AppServerThreadMessage, "id" | "role" | "text"> & {
  kind?: NonNullable<AppServerThreadMessage["origin"]>["kind"];
  images?: number;
  pictures?: HistoryPicture[];
  at?: number;
  steps?: StepCount;
};

/** How much a turn did before a message. A window keeps no label, path or output. */
export type StepCount = { count: number; failed?: number; start?: number; end?: number };
export type HistoryMarks = { at(message: AppServerThreadMessage): number | undefined; steps(id: string): StepCount | undefined };

/** A picture as a window keeps it. The owner alone knows which file it names. */
export type HistoryPicture = { ref: Uint8Array; width?: number; height?: number; alt?: string };
/** The pictures of the replayed messages, and how a page carries them. */
export type HistoryPictures = {
  named?: ReadonlyMap<string, HistoryPicture[]>;
  rows(pictures: HistoryPicture[]): { rows: Map<number, DetCbor>[]; bytes: number };
};

type Seek = { index: number; id: string; end: number };
type Window = {
  cursor: ReplayCursor;
  // Newest first. Continue by index, without copying the remaining prefix.
  messages: Message[];
  next?: HistoryPosition;
};

export type HistoryPosition = {
  before?: string;
  // Provider cursors address turns. A phone may still be inside a turn.
  within?: { limit: number; seek: Seek };
  cache?: { window: Window; index: number };
};

function previous(replay: AppServerThreadReplay) {
  return replay.pagination.hasPreviousPage ? replay.pagination.previousCursor : undefined;
}

// Even with three UTF-8 bytes per code unit and ten pairs of 512-byte
// identities the portable window fits in 64 KiB, including routing fields.
export const historyUnits = 16000;
const units = historyUnits;

function startOfPart(text: string, end: number) {
  // Stable boundaries from the beginning keep IDs stable as a turn grows.
  let start = Math.floor((end - 1) / units) * units;
  if (start <= 0) return 0;
  const last = text.charCodeAt(start - 1);
  if (last >= 0xd800 && last <= 0xdbff) start--;
  return start;
}

function partId(id: string, start: number) {
  // A provider ID can itself exceed the portable identity field. Also
  // escape IDs in the generated namespace to prevent colliding with a part.
  if (!start && id && !id.startsWith("part-") && Buffer.byteLength(id) <= 512 && !/[\uD800-\uDFFF]/u.test(id)) return id;
  return "part-" + start + "-" + createHash("sha256").update(id, "utf16le").digest("hex");
}

/** The ID that a phone sees on the first part of a message, where its pictures are. */
export const firstPartId = (id: string) => partId(id, 0);

// Only keep portable fields. Copy a short slice of a giant string so that
// a retained substring cannot keep the entire provider response alive.
function snapshot(replay: AppServerThreadReplay, position: HistoryPosition | undefined, limit: number,
  capture: ReplayCursor, named?: HistoryPictures["named"], marks?: HistoryMarks): Window | undefined {
  const cursor = previous(replay);
  if (replay.pagination.hasPreviousPage && (!cursor || cursor === position?.before || Buffer.byteLength(cursor) > 16384)) return;
  const { messages } = replay;
  const within = position?.within;
  const seek = within?.seek;
  let index = seek?.index ?? messages.length - 1;
  if (seek && (!messages[index] || partId(messages[index].id, 0) !== seek.id)) {
    index = messages.findLastIndex(message => partId(message.id, 0) === seek.id);
  }
  if (seek && (index < 0 || messages[index]!.text.length < seek.end)) return;
  const rows: Message[] = [];
  let remaining = 512 * 1024;
  let end = seek?.end ?? messages[index]?.text.length ?? 0;
  while (index >= 0) {
    const message = messages[index]!;
    const start = startOfPart(message.text, end);
    const id = partId(message.id, start);
    const pictures = start ? undefined : named?.get(message.id);
    remaining -= end - start + id.length;
    for (const { alt = "" } of pictures ?? []) remaining -= 64 + alt.length;
    if (remaining < 0 || rows.length >= 2048) {
      return { cursor: capture, messages: rows, next: {
        before: position?.before,
        within: { limit: within?.limit ?? limit, seek: { index, id: partId(message.id, 0), end } },
      } };
    }
    const text = message.text.slice(start, end);
    rows.push({
      id, role: message.role, kind: message.origin?.kind,
      text: text.length === message.text.length ? text : Buffer.from(text, "utf16le").toString("utf16le"),
      images: start ? undefined : message.parts?.reduce((count, part) => count + Number(part.type === "image"), 0),
      pictures, at: marks?.at(message), steps: start ? undefined : marks?.steps(message.id),
    });
    if (start) end = start;
    else end = messages[--index]?.text.length ?? 0;
  }
  return { cursor: capture, messages: rows, next: cursor ? { before: cursor } : undefined };
}

function turn(message: Message, counted: boolean, pictures: Map<number, DetCbor>[] | undefined) {
  const { id } = message;
  const items = [];
  // Each independently readable part has its own UTF-8 segment offsets.
  let at = 0, offset = 0;
  do {
    const text = boundedText(message.text.slice(at), 10000);
    const item = tuple(id, message.role, text, connectOrigin(message.kind) ?? "local", offset);
    if (counted && !at && message.images) item.set(6, Math.min(255, message.images));
    if (pictures?.length && !at) item.set(6, pictures);
    if (!at && message.at !== undefined) item.set(7, message.at);
    if (!at && message.steps) item.set(8, tuple(message.steps.count, message.steps.failed, message.steps.start, message.steps.end));
    items.push(item);
    at += text.length;
    offset += Buffer.byteLength(text);
  } while (at < message.text.length);
  return tuple(id, items);
}

export function historyPage(replay: AppServerThreadReplay | undefined, position: HistoryPosition | undefined,
  limit: number, counted: boolean, capture: ReplayCursor, pictures?: HistoryPictures, marks?: HistoryMarks, reserve = 0) {
  const window = position?.cache?.window ?? (replay && snapshot(replay, position, limit, capture, pictures?.named, marks));
  if (!window) return;
  let index = position?.cache?.index ?? 0;
  const turns = [];
  let left = units - reserve;
  while (index < window.messages.length && turns.length < limit) {
    const message = window.messages[index]!;
    const shown = message.pictures && pictures?.rows(message.pictures);
    // A unit of text can take three bytes, and the budget allows for that.
    const size = message.text.length + Math.ceil((shown?.bytes ?? 0) / 3);
    if (turns.length && size > left) break;
    turns.push(turn(message, counted, shown?.rows));
    left -= size;
    index++;
  }
  turns.reverse();
  const next = index < window.messages.length ? { cache: { window, index } } : window.next;
  // A provider page containing only tool activity can still lead to text.
  const anchor = window.messages[index - 1]?.id
    ?? (window.next?.before ? createHash("sha256").update(window.next.before).digest("hex") : undefined);
  return { turns, next, anchor, cursor: window.cursor, left: left + reserve };
}
