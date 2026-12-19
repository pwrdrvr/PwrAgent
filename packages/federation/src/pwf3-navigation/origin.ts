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
  /**
   * End-to-end originating peer ID when distinct from `session.peer`
   * (e.g. a relayed request). Prevents a relayed restricted peer from
   * matching or stamping the relay hop's identity.
   */
  readonly actor?: string;
}

function hasOriginField(value: object) {
  if ("link_origin" in value || "linkOriginId" in value) return true;
  const nested = "request" in value ? (value as { request?: unknown }).request : undefined;
  return Boolean(nested && typeof nested === "object" && ("link_origin" in nested || "linkOriginId" in nested));
}

function hasUnfencedAccess(session: Session, authority?: OriginAuthority) {
  const scopes = session.receiveScopes;
  const isDirectPeer = !authority?.actor || authority.actor === session.peer;
  if (isDirectPeer && (scopes & Pwf3GrantScope.SCOPE_PEER_ADMIN)) return true;
  return authority?.fullThreadAccess === true && Boolean(scopes & Pwf3GrantScope.SCOPE_THREAD_OPERATE);
}

export function stampOrigin<T extends object>(session: Session, thread: T, authority?: OriginAuthority): T & Origin {
  const actor = authority?.actor ?? session.peer;
  if (!session.peer || !actor || hasOriginField(thread)) {
    throw new Error("Expected a new thread and authenticated peer");
  }
  return Object.defineProperty(thread, "link_origin", {
    value: hasUnfencedAccess(session, authority) ? undefined : actor,
    enumerable: true, writable: false, configurable: false,
  });
}

// Check against the owner's stored origin, never a field from a mutation request.
export function guardMutation(session: Session, thread: Origin, patch: object, authority?: OriginAuthority) {
  const actor = authority?.actor ?? session.peer;
  if (!session.peer || !actor || hasOriginField(patch)
    || (!hasUnfencedAccess(session, authority) && thread.link_origin !== actor)) {
    throw Object.assign(new Error("Thread origin mismatch"), { code: WireErrorCode.ERR_LINK_ORIGIN_FENCED });
  }
}

export function guardMutations(
  session: Session,
  origins: () => Iterable<string | undefined>,
  patch: object,
  authority?: OriginAuthority,
) {
  const actor = authority?.actor ?? session.peer;
  if (!session.peer || !actor || hasOriginField(patch)) {
    throw Object.assign(new Error("Thread origin mismatch"), { code: WireErrorCode.ERR_LINK_ORIGIN_FENCED });
  }
  if (hasUnfencedAccess(session, authority)) return;
  let checked = false;
  for (const origin of origins()) {
    checked = true;
    if (origin !== actor) {
      throw Object.assign(new Error("Thread origin mismatch"), { code: WireErrorCode.ERR_LINK_ORIGIN_FENCED });
    }
  }
  if (!checked) {
    throw Object.assign(new Error("Thread origin mismatch"), { code: WireErrorCode.ERR_LINK_ORIGIN_FENCED });
  }
}
