import { decideThreadAuthority, type ThreadAuthority } from "@pwragent/owner-core/thread-origin";
import { Pwf3GrantScope, WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import type { Session } from "@pwragent/federation/pwf3-transport/session";

interface OriginAuthority {
  actor?: string;
  fullThreadAccess?: boolean;
  inheritedOrigin?: string;
  delegatedCaller?: string;
}

export function deviceCallerNamespace(actor: string) {
  return actor.startsWith("device-") ? "phone:" + actor : undefined;
}

export function threadAuthority(peer: string | undefined, grants: bigint, authority?: OriginAuthority) {
  if (!peer) throw new Error("Expected authenticated peer");
  const actor = authority?.actor ?? peer;
  // An enrolled device already has its own authenticated principal. Its
  // receipt namespace must not change the key of existing origin records.
  const device = deviceCallerNamespace(actor);
  const delegatedCaller = authority?.delegatedCaller;
  return decideThreadAuthority({
    actor, inheritedOrigin: authority?.inheritedOrigin,
    delegatedCaller: device === delegatedCaller ? undefined : delegatedCaller,
    directAdmin: !device && actor === peer && Boolean(grants & Pwf3GrantScope.SCOPE_PEER_ADMIN),
    canOperate: Boolean(grants & Pwf3GrantScope.SCOPE_THREAD_OPERATE),
    fullThreadAccess: !device && authority?.fullThreadAccess === true,
  });
}

export function hasOriginField(value: object) {
  if ("link_origin" in value || "linkOriginId" in value) return true;
  const nested = "request" in value ? value.request : undefined;
  return Boolean(nested && typeof nested === "object" && ("link_origin" in nested || "linkOriginId" in nested));
}

export function guardOrigins(authority: ThreadAuthority, origins: () => Iterable<string | undefined>) {
  if (!authority.allows(origins)) {
    throw Object.assign(new Error("Thread origin mismatch"), { code: WireErrorCode.ERR_LINK_ORIGIN_FENCED });
  }
}

export function stampOrigin<T extends object>(session: Session, thread: T, authority?: OriginAuthority): T & { readonly link_origin?: string } {
  if (hasOriginField(thread)) throw new Error("Expected a new thread");
  return Object.defineProperty(thread, "link_origin", {
    value: threadAuthority(session.peer, session.receiveScopes, authority).creationOrigin,
    enumerable: true, writable: false, configurable: false,
  });
}

export function guardMutation(session: Session, thread: { readonly link_origin?: string }, patch: object, authority?: OriginAuthority) {
  if (!session.peer || authority?.actor === "" || hasOriginField(patch)) {
    throw Object.assign(new Error("Thread origin mismatch"), { code: WireErrorCode.ERR_LINK_ORIGIN_FENCED });
  }
  guardOrigins(threadAuthority(session.peer, session.receiveScopes, authority), () => [thread.link_origin]);
}
