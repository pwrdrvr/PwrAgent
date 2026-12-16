import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { TranscriptRenderItem } from "./transcript-render-items";

/**
 * The turn outline: one mark per operator prompt in the transcript, for the
 * rail on the transcript's left edge (`TranscriptTurnOutline`).
 *
 * Everything here is pure so the rules can be checked without a DOM: which
 * rows start a turn, what state each turn shows, which turn the reader is in,
 * how many marks the rail draws, and where the rail sits for a pane width.
 */

export type TurnOutlineStatus = "running" | "approval" | "failed";

export type TurnOutlineItem = {
  /** Index of the turn's prompt row in the transcript's row list. */
  rowIndex: number;
  /** The prompt row's DOM id (`TranscriptWindowRow.id`). */
  rowId: string;
  entryId: string;
  turnId?: string;
  preview: string;
  /**
   * The start of the turn's answer: its latest final assistant message, for
   * the rail's preview card. Left out of a live turn, whose answer is still
   * streaming and would rebuild the outline on every delta.
   */
  reply?: string;
  /** Epoch ms the prompt was sent, when the transcript knows it. */
  time?: number;
  status?: TurnOutlineStatus;
};

export type TurnOutlineRow = { id: string; turnId?: string };

export type TurnOutlineOptions = {
  activeTurnId?: string;
  /** Turns the thread recorded as failed (`ThreadTurnFailure.turnId`). */
  failedTurnIds?: ReadonlySet<string>;
  /** An approval, questionnaire or MCP prompt waits on the operator. */
  waitingOnOperator?: boolean;
};

/** The outline shows only when there is somewhere to jump to. */
export const TURN_OUTLINE_MIN_TURNS = 2;
/** The rail never draws more marks than this; more turns share a mark. */
export const TURN_OUTLINE_MAX_TICKS = 80;
export const TURN_OUTLINE_PREVIEW_CHARS = 140;
export const TURN_OUTLINE_REPLY_CHARS = 280;
/**
 * Threads up to this many turns, each with its own mark, preview the mark
 * under the pointer. Longer ones open the list, which filters past this many.
 */
export const TURN_OUTLINE_PREVIEW_MAX_TURNS = 20;

/**
 * The narrowest pane whose left gutter beside the chat column holds the rail:
 * `--chat-column-max` (940px) plus the scroller's 16px/12px padding leaves
 * 52px on the left at this width, room for the rail's 8px inset, its 24px
 * button and a margin.
 */
export const TURN_OUTLINE_MIN_PANE_PX = 1040;
/**
 * Below the gutter's width the rail still shows, and the scroller's left
 * padding grows to make room for it (`data-placement="inset"`), so no row
 * runs under it. Below this width nothing renders: a rail and its list would
 * take too much of the transcript.
 */
export const TURN_OUTLINE_INSET_MIN_PX = 512;

export type TurnOutlinePlacement = "gutter" | "inset" | "hidden";

export function turnOutlinePlacement(width: number): TurnOutlinePlacement {
  if (width >= TURN_OUTLINE_MIN_PANE_PX) return "gutter";
  return width >= TURN_OUTLINE_INSET_MIN_PX ? "inset" : "hidden";
}

export function isOperatorPrompt(entry: AppServerThreadEntry): boolean {
  return entry.type === "message" && entry.role === "user";
}

/** One line of a prompt: its first non-empty line, whitespace collapsed. */
export function turnPreviewText(entry: AppServerThreadEntry): string {
  if (entry.type !== "message") return "";
  const text = entry.text || entry.parts?.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") || "";
  const line = text.split("\n").map(part => part.replace(/\s+/g, " ").trim()).find(Boolean);
  if (line) {
    return line.length > TURN_OUTLINE_PREVIEW_CHARS
      ? `${line.slice(0, TURN_OUTLINE_PREVIEW_CHARS - 1).trimEnd()}…`
      : line;
  }
  const parts = entry.parts ?? [];
  if (parts.some(part => part.type === "image")) return "Image";
  return parts.length ? "Attachment" : "Empty message";
}

/** The start of an answer: whitespace collapsed, Markdown marks dropped, capped. */
export function turnReplyText(text: string): string {
  const flat = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#>*_`|[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > TURN_OUTLINE_REPLY_CHARS
    ? `${flat.slice(0, TURN_OUTLINE_REPLY_CHARS - 1).trimEnd()}…`
    : flat;
}

function finalAnswerText(entry: AppServerThreadEntry): string | undefined {
  if (entry.type !== "message" || entry.role !== "assistant" || entry.phase !== "final") return undefined;
  const reply = turnReplyText(entry.text);
  return reply || undefined;
}

function entryTurnFailed(entry: AppServerThreadEntry): boolean {
  return entry.turn?.status === "failed";
}

/**
 * The turns in a transcript, in row order. A turn starts at each operator
 * prompt and runs until the next one, so a failure recorded on any row of
 * that span (or in the thread's failure log) marks the turn.
 *
 * The running turn is the one whose id matches `activeTurnId`. A prompt
 * without turn metadata cannot be matched, so a live turn whose prompt is not
 * identified falls to the last turn: a turn in progress is always the newest.
 * An operator prompt waiting on an approval belongs to that same turn.
 */
export function buildTurnOutline(
  items: readonly TranscriptRenderItem[],
  rows: readonly TurnOutlineRow[],
  options: TurnOutlineOptions = {},
): TurnOutlineItem[] {
  return finalizeTurnOutline(scanTurnOutline(items, rows), options);
}

/**
 * The turns found in the rows scanned so far, before any live state. A scan
 * of an appended transcript continues from the scan of its prefix, so a
 * streamed append reads only the new rows, never the history above them.
 */
export type TurnOutlineScan = {
  readonly turns: readonly TurnOutlineItem[];
  /** Whether a row in each turn's span so far failed. */
  readonly failed: readonly boolean[];
  /** How many rows were scanned. */
  readonly length: number;
};

export function scanTurnOutline(
  items: readonly TranscriptRenderItem[],
  rows: readonly TurnOutlineRow[],
  prior?: TurnOutlineScan,
): TurnOutlineScan {
  // Copy on write: an earlier render's scan shares these arrays, and most
  // appends (tool calls, commentary, streamed rows) change no turn, so they
  // keep both and the outline downstream skips its pass over every turn.
  let turns = (prior?.turns ?? []) as TurnOutlineItem[];
  let failed = (prior?.failed ?? []) as boolean[];
  let owned = !prior;
  const own = () => {
    if (owned) return;
    turns = turns.slice();
    failed = failed.slice();
    owned = true;
  };
  const count = Math.min(items.length, rows.length);
  for (let index = prior?.length ?? 0; index < count; index++) {
    const item = items[index]!;
    if (item.type === "entry" && isOperatorPrompt(item.entry)) {
      const { entry } = item;
      const turnId = entry.turn?.id ?? rows[index]!.turnId;
      const time = entry.type === "message"
        ? entry.createdAt ?? entry.startedAtMs ?? entry.turn?.startedAt
        : undefined;
      own();
      turns.push({
        rowIndex: index,
        rowId: rows[index]!.id,
        entryId: entry.id,
        ...(turnId ? { turnId } : {}),
        preview: turnPreviewText(entry),
        ...(typeof time === "number" ? { time } : {}),
      });
      failed.push(entryTurnFailed(entry));
      continue;
    }
    if (turns.length === 0) continue;
    const last = turns.length - 1;
    const entries = item.type === "entry" ? [item.entry] : item.type === "workPhaseGroup" ? item.entries : [];
    for (const entry of entries) {
      const reply = finalAnswerText(entry);
      // A new object: an earlier render's scan shares the old one.
      if (reply !== undefined && reply !== turns[last]!.reply) {
        own();
        turns[last] = { ...turns[last]!, reply };
      }
    }
    if (failed[last]) continue;
    if (entries.some(entryTurnFailed) || (item.type === "turnArtifacts" && item.turn?.status === "failed")) {
      own();
      failed[last] = true;
    }
  }
  return { turns, failed, length: Math.max(count, prior?.length ?? 0) };
}

/** The scanned turns with their live, approval and failure state. */
export function finalizeTurnOutline(
  scan: Pick<TurnOutlineScan, "turns" | "failed">,
  options: TurnOutlineOptions = {},
): TurnOutlineItem[] {
  const { turns } = scan;
  if (turns.length === 0) return [];
  let live = -1;
  if (options.activeTurnId) {
    live = turns.findLastIndex(turn => turn.turnId === options.activeTurnId);
    if (live < 0) live = turns.length - 1;
  } else if (options.waitingOnOperator) {
    live = turns.length - 1;
  }
  return turns.map((turn, index) => {
    const failed = scan.failed[index]
      || (turn.turnId !== undefined && options.failedTurnIds?.has(turn.turnId) === true);
    const status: TurnOutlineStatus | undefined =
      index === live && options.waitingOnOperator
        ? "approval"
        : index === live && options.activeTurnId
          ? "running"
          : failed
            ? "failed"
            : undefined;
    if (index === live && turn.reply !== undefined) {
      const settled: TurnOutlineItem = { ...turn };
      delete settled.reply;
      return status ? { ...settled, status } : settled;
    }
    return status ? { ...turn, status } : turn;
  });
}

/**
 * The turn a previous/next step lands on. Next is the turn after the one in
 * view. Previous returns to the start of the turn in view when the reader is
 * below its prompt, and to the turn before when already at that prompt.
 */
export function stepTurnIndex(params: {
  current: number | undefined;
  count: number;
  direction: "previous" | "next";
  /** The current turn's prompt sits above the landing inset. */
  promptAbove: boolean;
}): number | undefined {
  const { current, count, direction, promptAbove } = params;
  if (count === 0) return undefined;
  if (current === undefined) return direction === "next" ? 0 : undefined;
  if (direction === "next") return current + 1 < count ? current + 1 : undefined;
  if (promptAbove) return current;
  return current > 0 ? current - 1 : undefined;
}

/** Indices of the turns whose prompt or answer contains every word of `query`. */
export function filterTurns(turns: readonly Pick<TurnOutlineItem, "preview" | "reply">[], query: string): number[] {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const indices: number[] = [];
  turns.forEach((turn, index) => {
    const haystack = `${turn.preview} ${turn.reply ?? ""}`.toLocaleLowerCase();
    if (words.every(word => haystack.includes(word))) indices.push(index);
  });
  return indices;
}

function sameTurn(left: TurnOutlineItem, right: TurnOutlineItem): boolean {
  return left.rowIndex === right.rowIndex
    && left.rowId === right.rowId
    && left.entryId === right.entryId
    && left.turnId === right.turnId
    && left.preview === right.preview
    && left.reply === right.reply
    && left.time === right.time
    && left.status === right.status;
}

/**
 * The previous outline when nothing a reader can see changed. A streamed
 * delta rebuilds the transcript's rows several times a second, and the
 * outline must not re-render the rail for each one.
 */
export function stabilizeTurnOutline(
  previous: readonly TurnOutlineItem[] | undefined,
  next: TurnOutlineItem[],
): readonly TurnOutlineItem[] {
  if (!previous || previous.length !== next.length) return next;
  for (let index = 0; index < next.length; index++) {
    if (!sameTurn(previous[index]!, next[index]!)) return next;
  }
  return previous;
}

/**
 * The turn the reader is in: the last turn whose prompt row is at or above
 * the row under the reading line. Above the first prompt the first turn is
 * current, and a reader at the bottom is always in the newest turn, whose
 * prompt can sit above a reply taller than the pane.
 *
 * `turnRowIndices` is ascending (outline order).
 */
export function selectCurrentTurn(
  turnRowIndices: readonly number[],
  readingRowIndex: number | undefined,
  atBottom: boolean,
): number | undefined {
  if (turnRowIndices.length === 0) return undefined;
  if (atBottom || readingRowIndex === undefined) {
    return atBottom ? turnRowIndices.length - 1 : undefined;
  }
  let low = 0;
  let high = turnRowIndices.length - 1;
  let found = 0;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (turnRowIndices[middle]! <= readingRowIndex) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

export type MeasuredRow = { index: number; top: number; bottom: number };

/**
 * The row under the reading line, from the rows that are mounted (in row
 * order). A line in the gap between two rows belongs to the row below it;
 * a line past every mounted row belongs to the last one above it.
 */
export function rowAtReadingLine(rows: readonly MeasuredRow[], line: number): number | undefined {
  let above: number | undefined;
  for (const row of rows) {
    if (row.bottom <= row.top) continue;
    if (line < row.bottom) return row.index;
    above = row.index;
  }
  return above;
}

export type TurnOutlineTick = {
  /** The turn a click on this mark jumps to. */
  turn: number;
  /** First and last turn the mark stands for. */
  first: number;
  last: number;
  status?: TurnOutlineStatus;
  current: boolean;
};

const STATUS_WEIGHT: Record<TurnOutlineStatus, number> = { failed: 3, approval: 2, running: 1 };

/**
 * The rail's marks. Up to `maxTicks` turns each get a mark. Past that, turns
 * share marks in equal runs, and a mark shows its loudest state: failed, then
 * approval, then running. The mark holding the current turn shows as current
 * and jumps to it; any other mark jumps to its loudest turn, else its first.
 */
export function bucketTurnTicks(
  turns: readonly Pick<TurnOutlineItem, "status">[],
  current: number | undefined,
  maxTicks = TURN_OUTLINE_MAX_TICKS,
): TurnOutlineTick[] {
  const ticks: TurnOutlineTick[] = [];
  const total = turns.length;
  if (total === 0) return ticks;
  const count = Math.min(total, Math.max(1, Math.floor(maxTicks)));
  for (let tick = 0; tick < count; tick++) {
    const first = Math.floor((tick * total) / count);
    const last = Math.floor(((tick + 1) * total) / count) - 1;
    let loudest: number | undefined;
    for (let turn = first; turn <= last; turn++) {
      const status = turns[turn]!.status;
      if (status && (loudest === undefined || STATUS_WEIGHT[status] > STATUS_WEIGHT[turns[loudest]!.status!])) {
        loudest = turn;
      }
    }
    const holdsCurrent = current !== undefined && current >= first && current <= last;
    ticks.push({
      turn: holdsCurrent ? current : loudest ?? first,
      first,
      last,
      ...(loudest !== undefined ? { status: turns[loudest]!.status } : {}),
      current: holdsCurrent,
    });
  }
  return ticks;
}

/** The mark nearest a pointer's offset along the rail, as a 0..1 fraction. */
export function tickAtFraction(tickCount: number, fraction: number): number {
  if (tickCount <= 0) return -1;
  const clamped = Math.min(1, Math.max(0, Number.isFinite(fraction) ? fraction : 0));
  return Math.min(tickCount - 1, Math.floor(clamped * tickCount));
}
