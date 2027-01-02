import { randomBytes } from "node:crypto";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ReplayCursor, ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";

// Live streaming deltas and non-transcript metadata updates cannot
// invalidate a slow provider snapshot read. Active turns already bypass
// the history cache and settle via item/completed or turn/completed.
const nonTranscriptHistoryCursorMethods: ReadonlySet<string> = new Set([
  "item/agentMessage/delta",
  "item/commandExecution/outputDelta",
  "item/commandExecution/terminalInteraction",
  "item/fileChange/outputDelta",
  "item/fileChange/patchUpdated",
  "item/reasoning/textDelta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded",
  "item/plan/delta",
  "item/mcpToolCall/progress",
  "turn/diff/updated",
  "turn/plan/updated",
  "turn/safetyBuffering/updated",
  "thread/tokenUsage/updated",
  "thread/contextWindow/updated",
  "thread/pricing/updated",
  "thread/toolAccounting/updated",
  "navigation/thread/seen",
  "thread/todos/changed",
  "thread/todoDetails/changed",
  "thread/todos/delta",
  "thread/operatorRequests/changed",
  "thread/operatorRequestDetails/changed",
  "thread/operatorQuestions/changed",
  "thread/turnQueue/updated",
  "thread/turnQueue/reordered",
  "thread/pullRequests/updated",
  "thread/prWatches/updated",
  "thread/prAutoDispatch/updated",
  "thread/prAutoDispatch/pendingUpdated",
  "thread/pin/added",
  "thread/pin/removed",
  "thread/pin/reordered",
  "thread/settled/updated",
  "thread/snooze/updated",
  "thread/parent/set",
  "thread/parent/cleared",
  "thread/subthreadOrder/updated",
  "thread/subthreadsCollapsed/updated",
  "thread/lock/updated",
  "thread/subAgentActivity/updated",
  "thread/backgroundTasks/updated",
  "thread/sessionWakes/updated",
  "thread/taskMonitorWakeGuard/updated",
  "thread/subAgentFailures/dismissed",
]);

// These advance the cursor but never change a row of any turn.
const stateMethods: ReadonlySet<string> = new Set([
  "thread/status/changed", "serverRequest/resolved", "navigation/invalidated", "thread/goal/updated",
]);

// The turn an event names, unless it reports a turn starting, ending or being
// rerouted. Such an event can change which turn is the latest.
function changedTurn({ method, params }: AgentEvent["notification"]) {
  return !method.startsWith("turn/") && "turnId" in params && typeof params.turnId === "string" ? params.turnId : undefined;
}

type Entry = { epoch: bigint; seq: bigint; earlier: bigint; beforeCursor: bigint; barrier: bigint; completing?: string };

/**
 * Numbers every change to each thread's transcript, and remembers the last one
 * that was not confined to the running turn. A viewer that keeps the earlier
 * turns compares that number instead of rereading them. A change that names no
 * turn counts as one to an earlier turn, which costs a reread at most.
 */
export function createHistoryJournal(activeTurn: (thread: { backend: AppServerBackendKind; threadId: string }) => string | undefined) {
  // Bound idle journal metadata. An evicted thread gets a fresh epoch so
  // a still-retained page or gap token can never alias the replacement.
  const entries = new Map<string, Entry>();
  const key = (backend: string, id: string) => JSON.stringify([backend, id]);
  function entry({ backend, threadId }: ThreadKey) {
    const id = key(backend, threadId);
    const value = entries.get(id) ?? {
      epoch: randomBytes(8).readBigUInt64BE(),
      seq: 0n,
      earlier: 0n,
      beforeCursor: 0n,
      barrier: 0n,
    };
    entries.delete(id);
    if (entries.size >= 512) entries.delete(entries.keys().next().value!);
    entries.set(id, value);
    return value;
  }
  return {
    cursor(thread: ThreadKey): ReplayCursor {
      const { epoch, seq } = entry(thread);
      return { epoch, seq };
    },
    // Only a live head, never an anchor, may finish across a run of
    // completed items. A different writer or a replacement epoch breaks it.
    completionsOnly(thread: ThreadKey, since: ReplayCursor, turn: string) {
      const value = entry(thread);
      return value.epoch === since.epoch && value.seq > since.seq && value.barrier <= since.seq && value.completing === turn;
    },
    earlierRevision(thread: ThreadKey): ReplayCursor {
      const { epoch, earlier } = entry(thread);
      return { epoch, seq: earlier };
    },
    /**
     * Revision for historical `thread.window` `before` cursors. Advances on
     * rewinds, earlier-turn edits, and unscoped mutations, but stays stable
     * across normal head turn progression (`turn/started`, active-turn
     * completions, and terminal turn transitions) so previously displayed
     * history can still page older turns after sending a new message.
     */
    beforeCursorRevision(thread: ThreadKey): ReplayCursor {
      const { epoch, beforeCursor } = entry(thread);
      return { epoch, seq: beforeCursor };
    },
    record(backend: AppServerBackendKind, notification: AgentEvent["notification"]) {
      const { method, params } = notification;
      if (nonTranscriptHistoryCursorMethods.has(method)) return;
      if (!("threadId" in params) || typeof params.threadId !== "string") return;
      const current = entries.get(key(backend, params.threadId));
      if (!current) return;
      const active = activeTurn({ backend, threadId: params.threadId });
      const turn = changedTurn(notification);
      if (active && (method === "thread/subAgents/updated" || (method === "item/started" && (turn ?? active) === active))) return;
      current.seq++;
      const completion = active && turn === active && method === "item/completed"
        && params.item && typeof params.item === "object" && "id" in params.item && typeof params.item.id === "string";
      if (!completion || (current.completing && current.completing !== turn)) current.barrier = current.seq;
      current.completing = completion ? turn : undefined;
      if (stateMethods.has(method)) return;
      if (!active || turn !== active) current.earlier = current.seq;
      const headTurnLifecycle =
        method === "turn/started"
        || method === "turn/completed"
        || method === "turn/failed"
        || method === "turn/cancelled";
      if (!headTurnLifecycle && (!active || turn !== active)) {
        current.beforeCursor = current.seq;
      }
    },
  };
}
