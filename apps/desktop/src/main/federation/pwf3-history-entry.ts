import { CborSizeError, decodeCbor, encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { desktopEntry } from "@pwragent/shared/contracts/pwf3-history-entry";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import type { HistorySegment } from "../app-server/pwf3-history-projection";

// Text occupies the low half of the item's byte offsets and is still
// reconciled by TranscriptWindow. Metadata occupies the high half. Keep
// image locations as slots only. Media travels via authorized ResourceRefs.
const base = 0x80000000;
const chunk = 32768;
const maxEntry = 16 * 1024 * 1024;

function invalid(): never {
  throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
}

function mapLeaves(value: DetCbor, visit: (leaf: DetCbor) => DetCbor): DetCbor {
  if (value instanceof Map) {
    const copy = new Map<number, DetCbor>();
    for (const [key, child] of value) copy.set(key, mapLeaves(child, visit));
    return copy;
  }
  if (Array.isArray(value)) return value.map(child => mapLeaves(child, visit));
  return visit(value);
}

// Keep the order of the existing image selectors. Browser Use
// screenshots follow ordinary slots so older selectors remain valid.
export function replayImages(entry: AppServerThreadEntry) {
  if (entry.type === "message") return entry.parts?.filter(part => part.type === "image") ?? [];
  if (entry.type !== "activity") return [];
  const screenshots = [entry.browserUse, ...entry.details.map(detail => detail.browserUse)]
    .flatMap(use => use?.screenshotUrl ? [{ url: use.screenshotUrl }] : []);
  return [...entry.details.flatMap(detail => detail.images ?? []), ...screenshots];
}

// Traverse the same occurrences as replayImages, independent of object
// property order. Two occurrences can share a transfer but never a slot.
function mapImageSlots(entry: AppServerThreadEntry, map: (url: string, slot: number) => string | undefined) {
  const slots = entry.type === "message" ? entry.parts?.filter(part => part.type === "image")
    : entry.type === "activity" ? entry.details.flatMap(detail => detail.images ?? []) : [];
  let next = 0;
  for (const image of slots ?? []) {
    image.url = map(image.url, next++) ?? "";
    if (!image.url) image.unavailableReason ??= "Image unavailable";
  }
  if (entry.type === "activity") {
    for (const use of [entry.browserUse, ...entry.details.map(detail => detail.browserUse)]) {
      if (use?.screenshotUrl) use.screenshotUrl = map(use.screenshotUrl, next++);
    }
  }
  return next;
}

export function validateImageSlots(entry: AppServerThreadEntry) {
  return mapImageSlots(entry, (name, slot) => {
    if (name !== String(slot)) invalid();
    return name;
  });
}

export function installImages(entry: AppServerThreadEntry, images: Map<number, string>) {
  mapImageSlots(entry, (name, slot) => {
    if (name !== String(slot)) invalid();
    return images.get(slot);
  });
}

// A length-prefixed canonical record followed by its long UTF-8 fields in
// field order. Four-byte byte strings in the record are lengths, never
// offsets or references into another entry. No frame limit is relaxed.
export function entrySegments(entry: AppServerThreadEntry): HistorySegment[] {
  function clean(value: unknown, depth = 0): unknown {
    if (depth > 64) invalid();
    if (Array.isArray(value)) return value.map(child => clean(child, depth + 1));
    if (!value || typeof value !== "object") return value;
    const image = "type" in value && value.type === "image";
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === "__proto__") invalid();
      if (child === undefined || (image && key === "sourceUrl")) continue;
      if ((image && key === "url") || key === "screenshotUrl") result[key] = child ? "slot" : "";
      else result[key] = clean(child, depth + 1);
    }
    return result;
  }
  const fields: Buffer[] = [];
  let length = 4;
  const copy = clean(entry.type === "message" ? { ...entry, text: "" } : entry) as AppServerThreadEntry;
  mapImageSlots(copy, (_, slot) => String(slot));
  const metadata = desktopEntry.parse(copy, "encode", []).wire;
  const record = mapLeaves(metadata, value => {
    if (typeof value !== "string" || value.length <= 1024) return value;
    const bytes = Buffer.from(value);
    length += bytes.length;
    if (length > maxEntry) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
    fields.push(bytes);
    const count = Buffer.alloc(4);
    count.writeUInt32BE(bytes.length);
    return count;
  });
  let header: Uint8Array;
  try {
    header = encodeCbor(record);
  } catch (error) {
    if (error instanceof CborSizeError) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
    throw error;
  }
  if (length + header.length > maxEntry) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(header.length);
  const data = Buffer.concat([size, header, ...fields]);
  const pieces: HistorySegment[] = [];
  for (let start = 0; start < data.length; start += chunk) {
    pieces.push({ itemId: entry.id, role: "tool", origin: "desktop", offset: base + start,
      content: "", entry: data.subarray(start, start + chunk) });
  }
  return pieces;
}

export function decodeEntry(turnId: string, pieces: HistorySegment[]): AppServerThreadEntry {
  let length = 0;
  const parts = pieces.map(piece => {
    if (!piece.entry || piece.offset !== base + length || piece.role !== "tool" || piece.origin !== "desktop"
      || piece.content !== "" || piece.itemId !== pieces[0]!.itemId) invalid();
    length += piece.entry.length;
    if (length > maxEntry) invalid();
    return piece.entry;
  });
  if (length < 4) invalid();
  const data = Buffer.concat(parts);
  let start = 4 + data.readUInt32BE();
  if (start > length) invalid();
  const header = decodeCbor(data.subarray(4, start));
  if (!header.ok) invalid();
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const record = mapLeaves(header.value, value => {
    if (!(value instanceof Uint8Array)) return value;
    if (value.length !== 4) invalid();
    const end = start + Buffer.from(value).readUInt32BE();
    if (end > length) invalid();
    const text = utf8.decode(data.subarray(start, end));
    start = end;
    return text;
  });
  const entry = decodeValue(desktopEntry, record);
  if (start !== length || entry.id !== pieces[0]!.itemId || (entry.turn && entry.turn.id !== turnId)) invalid();
  return entry;
}
