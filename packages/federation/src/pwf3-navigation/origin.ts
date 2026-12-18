import { Pwf3GrantScope, WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import type { Session } from "../pwf3-transport/session";

type Origin = { readonly link_origin?: string };

export function stampOrigin<T extends object>(session: Session, thread: T): T & Origin {
  if (!session.peer || "link_origin" in thread) throw new Error("Expected a new thread and authenticated peer");
  return Object.defineProperty(thread, "link_origin", {
    value: session.scopes & Pwf3GrantScope.SCOPE_PEER_ADMIN ? undefined : session.peer,
    enumerable: true, writable: false, configurable: false,
  });
}

// Check against the owner's stored origin, never a field from a mutation request.
export function guardMutation(session: Session, thread: Origin, patch: object) {
  if (!session.peer || "link_origin" in patch
    || (thread.link_origin !== undefined ? thread.link_origin !== session.peer
      : !(session.scopes & Pwf3GrantScope.SCOPE_PEER_ADMIN))) {
    throw Object.assign(new Error("Thread origin mismatch"), { code: WireErrorCode.ERR_LINK_ORIGIN_FENCED });
  }
}
