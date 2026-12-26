import { createHash } from "node:crypto";
import { connectOrigin } from "@pwragent/federation/connect";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { AppServerThreadMessage, AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";
import { boundedText } from "./connect-inventory";

type Message = Pick<AppServerThreadMessage, "id" | "role" | "text"> & {
  kind?: NonNullable<AppServerThreadMessage["origin"]>["kind"];
  images?: number;
};

type Window = {
  messages: Message[];
  previous?: string;
};

export type HistoryPosition = {
  before?: string;
  // Provider cursors address turns. A phone may still be inside a turn.
  within?: {
    id: string;
    index: number;
    end: number;
    limit: number;
    window?: Window;
  };
};

function project(message: AppServerThreadMessage): Message {
  const { id, role, text } = message;
  return { id, role, text, kind: message.origin?.kind,
    images: message.parts?.reduce((count, part) => count + Number(part.type === "image"), 0) };
}

// Keep a bounded snapshot per continuation, never provider entries, image
// data or tool results. For larger windows re-seek by identity on demand.
function snapshot(replay: AppServerThreadReplay): Window | undefined {
  if (replay.messages.length > 2048) return;
  let remaining = 512 * 1024;
  for (const row of replay.messages) {
    remaining -= row.text.length + row.id.length;
    if (remaining < 0) return;
  }
  return { messages: replay.messages.map(project), previous: previous(replay) };
}

function previous(replay: AppServerThreadReplay) {
  return replay.pagination.hasPreviousPage ? replay.pagination.previousCursor : undefined;
}

// Even with three UTF-8 bytes per code unit and ten pairs of 512-byte
// identities the portable window fits in 64 KiB, including routing fields.
const units = 16000;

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

function turn(message: Message, start: number, end: number, counted: boolean) {
  const id = partId(message.id, start);
  const items = [];
  // Each independently readable part has its own UTF-8 segment offsets.
  let at = start, offset = 0;
  do {
    const text = boundedText(message.text.slice(at, end), 10000);
    const item = tuple(id, message.role, text, connectOrigin(message.kind) ?? "local", offset);
    if (counted && !at && message.images) item.set(6, Math.min(255, message.images));
    items.push(item);
    at += text.length;
    offset += Buffer.byteLength(text);
  } while (at < end);
  return tuple(id, items);
}

export function historyPage(replay: AppServerThreadReplay | undefined, position: HistoryPosition | undefined,
  limit: number, counted: boolean) {
  const within = position?.within;
  const window = within?.window;
  const messages = window?.messages ?? replay!.messages;
  const previousCursor = window ? window.previous : previous(replay!);
  if (previousCursor && (previousCursor === position?.before || Buffer.byteLength(previousCursor) > 16384)) return;
  if (replay?.pagination.hasPreviousPage && !previousCursor) return;
  let index = within?.index ?? messages.length - 1;
  if (within && messages[index]?.id !== within.id) index = messages.findLastIndex(row => row.id === within.id);
  if (within && (index < 0 || messages[index]!.text.length < within.end)) return;
  let end = within?.end ?? messages[index]?.text.length ?? 0;
  const turns = [];
  let left = units;
  while (index >= 0 && turns.length < limit) {
    const message = window ? window.messages[index]! : project(replay!.messages[index]!);
    const start = startOfPart(message.text, end);
    if (turns.length && end - start > left) break;
    turns.push(turn(message, start, end, counted));
    left -= end - start;
    if (start) {
      end = start;
      break;
    }
    end = messages[--index]?.text.length ?? 0;
  }
  turns.reverse();
  const next: HistoryPosition | undefined = index >= 0 ? {
    before: position?.before,
    within: { id: messages[index]!.id, index, end, limit: within?.limit ?? limit, window: window ?? snapshot(replay!) },
  } : previousCursor ? { before: previousCursor } : undefined;
  // A provider page containing only tool activity can still lead to text.
  const anchor = turns[0]?.get(1) as string | undefined
    ?? (previousCursor ? createHash("sha256").update(previousCursor).digest("hex") : undefined);
  return { turns, next, anchor };
}
