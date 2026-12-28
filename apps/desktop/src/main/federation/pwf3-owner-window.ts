import { failure } from "@pwragent/federation/pwf3/cbor";
import type { TailRow } from "@pwragent/owner-core/history-tail";
import type { OwnerTailIndex, HistoryWindowScope } from "@pwragent/owner-core/history-tail-index";
import { projectHistoryWindow } from "@pwragent/owner-core/history-window";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { WireErrorCode as E, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { windowBounds, type WindowRequest, type WindowReply } from "@pwragent/shared/contracts/pwf3-history-window";
import type { ReplayCursor } from "@pwragent/shared/contracts/pwf3-registry";
import { countHistory } from "./pwf3-telemetry";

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
  const grant = scope.current();
  if (!grant || scope.session.aborted) return failure(E.ERR_SCOPE_DENIED);
  let live: LiveCut | undefined;
  const page = await windows.open({ backend, threadId, signal, bytes, items, before: request.before }, {
    session: scope.session, current: () => scope.current(), revalidate: scope.revalidate,
    join(rows) {
      const joined = scope.join(rows);
      if (!request.before) live = { snapshot: { ...joined.snapshot }, ...(joined.working !== undefined && { working: joined.working }) };
      return joined;
    },
  });
  signal.throwIfAborted();
  const current = scope.current();
  if (scope.session.aborted || !current || grant.subject !== current.subject || grant.generation !== current.generation
    || grant.projection !== current.projection) return failure(E.ERR_SCOPE_DENIED);
  if (page.kind !== "page") return failure(refusals[page.reason]);
  if (current.revision !== page.revision || (!request.before && !live)) return failure(E.ERR_CURSOR_EXPIRED);
  const reply = projectHistoryWindow(request, page, live);
  countHistory(`window.${page.source}`);
  if (request.cursorOnly) countHistory("window.cut");
  else {
    countHistory(request.before ? "window.earlier" : "window.latest");
    countHistory(`window.${reply.kind}`);
    countHistory(request.before ? "earlier.pages" : "head.pages");
    for (const item of reply.entries) if (item.type === "message") {
      const kept = item.kept ?? 0;
      countHistory("window.kept", kept);
      countHistory(request.before ? "earlier.textBytes" : "head.textBytes", item.bytes - kept);
    }
  }
  return { ok: true, value: reply };
}
