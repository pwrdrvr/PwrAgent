import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadInboxState } from "@pwragent/shared/contracts/navigation";
import type { TranscriptRenderItem } from "./transcript-render-items";

/**
 * The "New" line: where a thread's unread work starts in its transcript.
 *
 * A thread is unread while its `updatedAt` is newer than its seen watermark
 * (`inbox.lastSeenUpdatedAt`, see `deriveInboxState`). The line goes above
 * the first transcript row that happened after that watermark.
 *
 * The watermark is read once, when the operator opens a thread that is
 * unread, and held for the rest of that visit. A reply writes the read while
 * the thread is still open, and another window or peer can read it too;
 * holding the opening watermark is what keeps the line where it was. Nothing
 * here writes: the line is a reading of state the owner already keeps.
 */

/** When a row happened, in epoch ms, if the transcript knows. */
export function entryTime(entry: AppServerThreadEntry): number | undefined {
  const timed: { createdAt?: number; startedAtMs?: number; completedAtMs?: number } = entry;
  const own = timed.createdAt ?? timed.startedAtMs ?? timed.completedAtMs;
  if (typeof own === "number") return own;
  // Rows without their own time take their turn's: a prompt opens its turn,
  // and everything after it in the turn was settled when the turn ended.
  const turn = entry.turn;
  const isPrompt = entry.type === "message" && entry.role === "user";
  const fallback = isPrompt ? turn?.startedAt : turn?.completedAt ?? turn?.startedAt;
  return typeof fallback === "number" ? fallback : undefined;
}

export function transcriptItemTime(item: TranscriptRenderItem): number | undefined {
  if (item.type === "entry") return entryTime(item.entry);
  if (item.type === "turnArtifacts") return item.turn?.completedAt ?? item.turn?.startedAt;
  for (const entry of item.entries) {
    const time = entryTime(entry);
    if (time !== undefined) return time;
  }
  return undefined;
}

/**
 * The row the "New" line sits above, or undefined for none.
 *
 * It is the first row newer than the watermark that has a row at or before
 * the watermark above it. With no seen row loaded, the line is not drawn:
 * when every loaded row is new, the boundary is in history not yet loaded
 * (it appears once that page arrives), or the whole thread is new, and a
 * line above the first row would say nothing. Rows with no known time are
 * neither seen nor new.
 */
export function findUnreadBoundaryIndex(
  items: readonly TranscriptRenderItem[],
  watermark: number | undefined,
): number | undefined {
  return scanUnreadBoundary(items, watermark).index;
}

/**
 * The boundary search so far. Once found the boundary never moves on an
 * append (it is the first match), and an unfinished search continues from
 * where it stopped, so a streamed append reads only the new rows.
 */
export type UnreadBoundaryScan = {
  readonly watermark: number | undefined;
  readonly length: number;
  readonly sawSeen: boolean;
  readonly index?: number;
};

export function scanUnreadBoundary(
  items: readonly TranscriptRenderItem[],
  watermark: number | undefined,
  prior?: UnreadBoundaryScan,
): UnreadBoundaryScan {
  if (watermark === undefined || !Number.isFinite(watermark)) {
    return { watermark, length: items.length, sawSeen: false };
  }
  const resume = prior?.watermark === watermark ? prior : undefined;
  if (resume?.index !== undefined) return { ...resume, length: items.length };
  let sawSeen = resume?.sawSeen ?? false;
  for (let index = resume?.length ?? 0; index < items.length; index++) {
    const time = transcriptItemTime(items[index]!);
    if (time === undefined) continue;
    if (time <= watermark) {
      sawSeen = true;
    } else if (sawSeen) {
      return { watermark, length: items.length, sawSeen, index };
    }
  }
  return { watermark, length: items.length, sawSeen };
}

/** The watermark a visit starts from: only an unread thread has one. */
export function openingUnreadWatermark(inbox: ThreadInboxState | undefined): number | undefined {
  if (!inbox?.inInbox || inbox.reason !== "updated-since-seen") return undefined;
  return inbox.lastSeenUpdatedAt;
}

export type UnreadVisit = {
  threadKey?: string;
  /** False until the visit has seen the thread's summary once. */
  captured: boolean;
  watermark?: number;
};

export type UnreadVisitInput = {
  threadKey: string | undefined;
  inbox: ThreadInboxState | undefined;
  /** Threads the operator explicitly marked read since the last input. */
  markedRead?: ReadonlySet<string>;
};

export const NO_UNREAD_VISIT: UnreadVisit = { captured: false };

/**
 * One step of a visit.
 *
 * - Opening another thread starts a new visit, read from its summary.
 * - A visit opened before its summary arrived reads the first summary.
 * - Later summaries change nothing: a reply's read, a read from another
 *   window or peer, Mark Unread, and new work arriving while the operator
 *   watches all leave the line.
 * - An explicit Mark Read of the open thread removes it, including one of
 *   a project it is linked to (`useUnreadVisitWatermark` matches those).
 */
export function advanceUnreadVisit(visit: UnreadVisit, input: UnreadVisitInput): UnreadVisit {
  if (input.threadKey !== visit.threadKey) {
    if (input.threadKey === undefined) return NO_UNREAD_VISIT;
    const watermark = openingUnreadWatermark(input.inbox);
    return {
      threadKey: input.threadKey,
      captured: input.inbox !== undefined,
      ...(watermark !== undefined ? { watermark } : {}),
    };
  }
  if (visit.threadKey !== undefined && input.markedRead?.has(visit.threadKey)) {
    return visit.watermark === undefined && visit.captured ? visit : { threadKey: visit.threadKey, captured: true };
  }
  if (!visit.captured && input.inbox !== undefined) {
    const watermark = openingUnreadWatermark(input.inbox);
    return {
      threadKey: visit.threadKey,
      captured: true,
      ...(watermark !== undefined ? { watermark } : {}),
    };
  }
  return visit;
}
