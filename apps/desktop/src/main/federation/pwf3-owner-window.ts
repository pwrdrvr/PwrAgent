import { failure } from "@pwragent/federation/pwf3/cbor";
import type { TailRow } from "@pwragent/owner-core/history-tail";
import type { OwnerTailIndex, HistoryWindowScope } from "@pwragent/owner-core/history-tail-index";
import { projectHistoryWindow } from "@pwragent/owner-core/history-window";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { WireErrorCode as E, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { windowBounds, type WindowRequest, type WindowReply } from "@pwragent/shared/contracts/pwf3-history-window";
import type { ReplayCursor } from "@pwragent/shared/contracts/pwf3-registry";
import { countHistory, timeHistory } from "./pwf3-telemetry";

type Join = NonNullable<HistoryWindowScope["join"]>;
type LiveCut = { snapshot: ReplayCursor; working?: boolean };
export type WindowAuthority = Omit<HistoryWindowScope, "join"> & {
  join(entries: readonly TailRow[]): NonNullable<ReturnType<Join>> & LiveCut;
};

const refusals = {
  denied: E.ERR_SCOPE_DENIED, offline: E.ERR_BACKEND_UNAVAILABLE, busy: E.ERR_OVERLOADED_BUSY,
  changed: E.ERR_CURSOR_EXPIRED, unsupported: E.ERR_PROFILE_UNSUPPORTED,
};

// Both ingress adapters supply their own grant and producer, never a raw
// provider position or a caller-selected authorization projection.
export async function readOwnerWindow(windows: OwnerTailIndex, request: WindowRequest, signal: AbortSignal,
  scope: WindowAuthority): Promise<Pwf3IpcResult<WindowReply>> {
  const { backend, threadId } = request.thread;
  if (!isAppServerBackendKind(backend)) return failure(E.ERR_INVALID_REQUEST);
  const { items, bytes } = windowBounds(request.screen);
  const head = !request.before && !request.at;
  const grant = scope.current();
  if (!grant || scope.session.aborted) return failure(E.ERR_SCOPE_DENIED);
  let live: LiveCut | undefined;
  const position = { backend, threadId, signal, bytes, items, before: request.before, at: request.at };
  const page = await timeHistory("window", () => windows.open(position, {
    session: scope.session, current: () => scope.current(), revalidate: scope.revalidate,
    join(rows) {
      const joined = scope.join(rows);
      if (head) live = { snapshot: { ...joined.snapshot }, ...(joined.working !== undefined && { working: joined.working }) };
      return joined;
    },
  }));
  signal.throwIfAborted();
  const current = scope.current();
  if (scope.session.aborted || !current || grant.subject !== current.subject || grant.generation !== current.generation
    || grant.projection !== current.projection) return failure(E.ERR_SCOPE_DENIED);
  if (page.kind !== "page") return failure(refusals[page.reason]);
  if (current.revision !== page.revision || (head && !live)) return failure(E.ERR_CURSOR_EXPIRED);
  const reply = projectHistoryWindow(request, page, live);
  countHistory(`window.${page.source}`);
  if (request.cursorOnly) countHistory("window.cut");
  else {
    countHistory(head ? "window.latest" : request.at ? "window.point" : "window.earlier");
    countHistory(`window.${reply.kind}`);
    countHistory(head ? "head.pages" : "earlier.pages");
    for (const item of reply.entries) if (item.type === "message") {
      const kept = item.kept ?? 0;
      countHistory("window.kept", kept);
      countHistory(head ? "head.textBytes" : "earlier.textBytes", item.bytes - kept);
    }
  }
  return { ok: true, value: reply };
}
