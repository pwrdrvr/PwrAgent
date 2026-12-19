import { randomUUID } from "node:crypto";
import type { AppServerThreadMessage, AppServerThreadMessageEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  PwrAgentThreadInspectionContext,
  PwrAgentThreadInspectionResponse,
  ReadThreadToolArgs,
  ThreadReadResult,
} from "@pwragent/shared/contracts/thread-tools";
import { readThreadMessagePage, threadInspectionFailure } from "./thread-inspection-summaries";

// Bound both retained UTF-16 text and per-cursor metadata. A cache miss
// must never silently append a newer version to an older prefix.
const MAX_UNITS = 8 * 1024 * 1024;
const MAX_CURSORS = 128;
const LIFETIME_MS = 5 * 60_000;

type Snapshot = {
  caller: PwrAgentThreadInspectionContext;
  read: ThreadReadResult;
  message: AppServerThreadMessage;
  timeline?: Pick<AppServerThreadMessageEntry, "phase" | "turn">;
  expiry: NodeJS.Timeout;
};

export class ThreadMessageCursors {
  private readonly snapshots = new Map<string, Snapshot>();
  private units = 0;

  private drop(id: string): void {
    const snapshot = this.snapshots.get(id);
    if (!snapshot) return;
    this.snapshots.delete(id);
    clearTimeout(snapshot.expiry);
    this.units -= snapshot.message.text.length;
  }

  forRead(caller: PwrAgentThreadInspectionContext, read: ThreadReadResult) {
    // Don't evict a cursor from this same response. Oversized messages
    // still support live offset reads and export.
    let remaining = MAX_UNITS;
    let count = 0;
    return (item: AppServerThreadMessage, entry?: AppServerThreadMessageEntry): string | undefined => {
      if (item.text.length > remaining || count >= MAX_CURSORS) return undefined;
      count++;
      remaining -= item.text.length;
      while (this.units + item.text.length > MAX_UNITS || this.snapshots.size >= MAX_CURSORS) {
        this.drop(this.snapshots.keys().next().value!);
      }
      const id = randomUUID();
      // Keep only the selected text and its routing metadata. In particular,
      // don't retain the replay, attachment parts, or the invoking request.
      const {
        backend, threadId, instanceId, instanceLabel, tokenMiserEnabled, title,
        threadUrl, threadLink, limit, before, maxCharsPerEntry, pagination, status, evaluation,
      } = read;
      this.snapshots.set(id, {
        caller: { backend: caller.backend, threadId: caller.threadId, turnId: caller.turnId },
        read: {
          backend, threadId, instanceId, instanceLabel, tokenMiserEnabled, title,
          threadUrl, threadLink, limit, before, maxCharsPerEntry, pagination, status, evaluation,
        },
        message: { id: item.id, role: item.role, origin: item.origin, text: item.text, createdAt: item.createdAt },
        timeline: entry ? { phase: entry.phase, turn: entry.turn } : undefined,
        expiry: setTimeout(this.drop.bind(this), LIFETIME_MS, id).unref(),
      });
      this.units += item.text.length;
      return id;
    };
  }

  resume(
    caller: PwrAgentThreadInspectionContext,
    args: ReadThreadToolArgs,
    maxCharsPerEntry: number,
  ): PwrAgentThreadInspectionResponse {
    const id = args.textCursor;
    const snapshot = id && this.snapshots.get(id);
    if (!snapshot || snapshot.caller.backend !== caller.backend || snapshot.caller.threadId !== caller.threadId
      || snapshot.caller.turnId !== caller.turnId || snapshot.read.backend !== args.backend
      || snapshot.read.threadId !== args.threadId.trim() || snapshot.read.instanceId !== args.instanceId?.trim()
      || snapshot.message.id !== args.itemId) {
      return threadInspectionFailure("not_found", "Text cursor expired or mismatched. Restart the message from offset zero.");
    }
    const { message, read, timeline } = snapshot;
    const { status, evaluation, ...base } = read;
    if (args.includeEvaluation === true && !evaluation) {
      return threadInspectionFailure("invalid_arguments",
        "Restart with includeEvaluation=true to capture accounting with the original message.");
    }
    return readThreadMessagePage(
      {
        ...base,
        maxCharsPerEntry,
        ...(args.includeStatus !== false && status ? { status } : {}),
        ...(args.includeEvaluation === true ? { evaluation } : {}),
      },
      timeline ? { messages: [], entries: [{ type: "message", ...message, ...timeline }] } : { messages: [message], entries: [] },
      message.id, args, () => id,
    );
  }
}
