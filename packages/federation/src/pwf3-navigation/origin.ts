import { Pwf3GrantScope, WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import type { Session } from "../pwf3-transport/session";

type Origin = { readonly link_origin?: string };

export interface OriginAuthority {
  /**
   * True when the owner's policy grants this authenticated peer unfenced
   * desktop thread authority (e.g. a trusted `role: "full"` desktop peer
   * with `SCOPE_THREAD_OPERATE`), without conferring host-admin `SCOPE_PEER_ADMIN`.
   */
  readonly fullThreadAccess?: boolean;
}

function hasUnfencedAccess(session: Session, authority?: OriginAuthority) {
  const scopes = session.receiveScopes;
  if (scopes & Pwf3GrantScope.SCOPE_PEER_ADMIN) return true;
  return authority?.fullThreadAccess === true && Boolean(scopes & Pwf3GrantScope.SCOPE_THREAD_OPERATE);
}

export function stampOrigin<T extends object>(session: Session, thread: T, authority?: OriginAuthority): T & Origin {
  if (!session.peer || "link_origin" in thread || "linkOriginId" in thread) {
    throw new Error("Expected a new thread and authenticated peer");
  }
  return Object.defineProperty(thread, "link_origin", {
    value: hasUnfencedAccess(session, authority) ? undefined : session.peer,
    enumerable: true, writable: false, configurable: false,
  });
}

// Check against the owner's stored origin, never a field from a mutation request.
export function guardMutation(session: Session, thread: Origin, patch: object, authority?: OriginAuthority) {
  if (!session.peer || "link_origin" in patch || "linkOriginId" in patch
    || (!hasUnfencedAccess(session, authority) && thread.link_origin !== session.peer)) {
    throw Object.assign(new Error("Thread origin mismatch"), { code: WireErrorCode.ERR_LINK_ORIGIN_FENCED });
  }
}
