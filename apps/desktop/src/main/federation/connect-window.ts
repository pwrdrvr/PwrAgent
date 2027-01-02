import type { TailCandidate, TailRow } from "@pwragent/owner-core/history-tail";
import { findLocalNavigationThread } from "@pwragent/owner-core/navigation-query-projection";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3CoreFeature, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { windowRequest, windowReply } from "@pwragent/shared/contracts/pwf3-history-window";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import type { ConnectFeed } from "./connect-feed";
import type { LiveText } from "./connect-live";
import { refusal, type ConnectCaller, type ConnectThreadOwner } from "./connect-threads";
import { withAcpReplayReadScope } from "../diagnostics/acp-replay-diagnostics";
import { readOwnerWindow } from "./pwf3-owner-window";

// A page and the subscription that follows it share one committed prefix.
// Writers can start before the provider has published their first row.
// Keep each earlier writer immediately before the next observed one.
function joinWriters(rows: readonly TailRow[], writers: readonly LiveText[], committed: ReadonlyMap<string, number>) {
  if (!writers.length) return rows;
  const result: TailCandidate[] = [...rows];
  let next: string | undefined;
  for (const writer of writers) {
    const thinking = writer.kind === "thinking";
    const liveEnd = committed.get(writer.id);
    if (thinking && result.some(row => row.type === "message" && row.origin === "thinking")) continue;
    const index = thinking ? -1 : rows.findLastIndex(row => row.id === writer.item);
    const prior = rows[index];
    if (prior) {
      if (prior.type !== "message" || prior.length > writer.text.length) continue;
      const position = result.indexOf(prior);
      if (position >= 0) result[position] = { ...prior, id: writer.id, text: writer.text, liveEnd };
    } else {
      const at = next ? result.findLastIndex(row => row.id === next) : -1;
      result.splice(at < 0 ? result.length : at, 0, {
        type: "message", role: "assistant", text: writer.text, id: writer.id, liveEnd,
        turnId: writer.id, status: "in_progress", ...(thinking && { origin: "thinking" }),
      });
    }
    next = writer.id;
  }
  return result;
}

export async function readPhoneWindow(owner: ConnectThreadOwner, params: DetCbor, feed: ConnectFeed,
  caller: ConnectCaller, session: Session, signal: AbortSignal, send: (wire: DetCbor) => void) {
  if (!owner.windows || !(session.features & Pwf3CoreFeature.CORE_HISTORY_WINDOW)) throw refusal(E.ERR_PROFILE_UNSUPPORTED);
  const request = decodeValue(windowRequest, params);
  if (request.screen !== "compact" || request.cursorOnly || !caller.allows(3n)) throw refusal(E.ERR_SCOPE_DENIED);
  const { thread } = request;
  const head = !request.before && !request.at;
  const key = JSON.stringify([thread.backend, thread.threadId]);
  const visible = async () => {
    const index = await owner.index(signal);
    signal.throwIfAborted();
    const selected = findLocalNavigationThread(index, thread.backend, thread.threadId);
    if (!selected || !caller.allows(3n) || session.signal.aborted) throw refusal(E.ERR_SCOPE_DENIED);
    return selected;
  };
  let selected = await visible();
  if (!head && feed.thread !== key) throw refusal(E.ERR_CURSOR_EXPIRED);
  const capture = head ? feed.select(thread, true, signal) : feed.log.current;
  const progress = head ? owner.live?.beginWindow(thread) : undefined;
  try {
    const current = () => feed.thread === key && (feed.log.current.epoch === capture.epoch
      || (feed.holds(signal) && progress?.progressed()));
    let writers: readonly LiveText[] = [];
    const result = await withAcpReplayReadScope(
      { caller: "connect-window", resource: "window" },
      () => readOwnerWindow(owner.windows!, request, signal, {
        session: session.signal,
        async revalidate() { selected = await visible(); },
        current: () => !caller.allows(3n) ? undefined : {
          subject: caller.receipts, generation: String(session.receiveScopes), projection: "text",
          revision: current() ? String(capture.epoch) : "expired",
        },
        join(rows) {
          const committed = new Map<string, number>();
          writers = owner.live?.read(key, committed).texts ?? [];
          const now = feed.log.current;
          // Never stamp an old answer with a newer epoch. Following its original
          // cut yields a reset and a fresh screen, just like paged history.
          const snapshot = now.epoch === capture.epoch ? now : capture;
          // Arm only the current producer before SUB_OPEN can arrive.
          if (head && now.epoch === capture.epoch) feed.follow(new Set(), writers.find(writer => writer.kind === "thinking")?.id);
          return { entries: joinWriters(rows, writers, committed), cut: String(snapshot.epoch) + "/" + snapshot.seq,
            snapshot, working: selected.threadStatus === "active" };
        },
      }),
      { overrideCaller: true },
    );
    signal.throwIfAborted();
    if (!caller.allows(3n) || session.signal.aborted) throw refusal(E.ERR_SCOPE_DENIED);
    if (!current()) {
      // A changed revision may stop the tail before its visibility callback.
      // If access was also withdrawn the saved screen must still be retired.
      await visible();
      throw refusal(E.ERR_CURSOR_EXPIRED);
    }
    if (!result.ok) throw refusal(result.error.code);
    const page = result.value;
    send(encodeValue(windowReply, page));
    if (head && feed.log.current.epoch === capture.epoch) {
      const missing = new Set<string>();
      for (const writer of writers) {
        if (!page.entries.some(row => row.id === writer.id && row.type === "message" && (!row.partial || row.liveEnd))) {
          missing.add(writer.id);
        }
      }
      feed.follow(missing, writers.find(writer => writer.kind === "thinking")?.id);
    }
  } finally {
    progress?.release();
  }
}
