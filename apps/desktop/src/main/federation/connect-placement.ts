import type { OwnerThreads } from "@pwragent/federation/pwf3-transport/connect-bridge";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { phoneRouteVersion } from "@pwragent/shared/contracts/pwf3-phone";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { placementReport, type PlacementReport } from "@pwragent/shared/contracts/pwf3-phone-placement";
import { connectCallVersion } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import type { DashboardGateway } from "./connect-dashboard";
import { refusal, type ConnectCaller, type ConnectThreadOwner } from "./connect-threads";
import { deviceCallerNamespace } from "./pwf3-thread-authority";

const manage = 15n;

/** Both paths answer for the same live phone principal. Never return the raw
 * source object even on the local path. */
export async function placementReply(read: ConnectThreadOwner["placement"], caller: ConnectCaller, signal: AbortSignal) {
  if (!read || !caller.allows(manage)) throw refusal(E.ERR_SCOPE_DENIED);
  const report = await read(signal);
  if (signal.aborted || !caller.allows(manage)) throw refusal(E.ERR_SCOPE_DENIED);
  return encodeValue(placementReport, report);
}

// A direct session identifies its owner. One transit session can carry
// several independent grants and routes, each with a shorter lifetime.
function supports(link: OwnerThreads, floor: number) {
  const version = phoneRouteVersion(link.session.features, link.session.profiles);
  return !link.session.signal.aborted && version >= floor && (link.grant & 15) === 15
    && link.currentGrant?.() === link.grant
    && (link.ownerVersion ?? version) >= floor
    && (link.via === undefined || (!!link.routeRevision && link.ownerVersion !== undefined));
}

export async function phonePlacement(session: () => Session, gateway: DashboardGateway,
  caller: (phone: Session) => ConnectCaller, read: ConnectThreadOwner["placement"],
  owner: string | undefined, signal: AbortSignal): Promise<(() => PlacementReport | undefined) | undefined> {
  const phone = session();
  const active = caller(phone);
  const current = () => session() === phone && !phone.signal.aborted && phone.authenticatedConnectIngress && active.allows(manage);
  if (signal.aborted || !current()) return;
  if (owner === undefined) {
    if (!read) return;
    const reply = await placementReply(read, active, signal);
    return () => current() ? decodeValue(placementReport, reply) : undefined;
  }
  // This is a read by the gateway on behalf of its own voice session.
  // There is no new operation for an older phone to encode or negotiate.
  const device = phone.peer;
  const delegatedCaller = device && deviceCallerNamespace(device);
  const local = gateway.local();
  const method = "connect.placement";
  const params = new Map();
  const floor = connectCallVersion(method, params);
  const link = gateway.threads?.(phone, owner);
  if (!device || !delegatedCaller || !local || !floor || !link || typeof link === "string" || !supports(link, floor)) return;
  const { session: hop, via, routeRevision, grant } = link;
  if (hop.localId !== local || hop.peer !== (via ?? owner)) return;
  const stillAllowed = () => {
    if (!current() || phone.peer !== device || gateway.local() !== local) return false;
    const live = gateway.threads?.(phone, owner);
    // A new handle with identical rights cannot prove the original grant
    // survived. On direct links a bridge refresh invalidates that proof,
    // even for unrelated changes. Leave this sample unknown until the next read.
    return !!live && typeof live !== "string" && live.session === hop
      && hop.localId === local && hop.peer === (via ?? owner)
      && live.via === via && live.routeRevision === routeRevision && live.grant === grant
      && supports(live, floor) && supports(link, floor);
  };
  const answer = await link.call(method, params, 2_500, AbortSignal.any([signal, phone.signal]), {
    destination: owner, path: [device, local], effectiveScopeMask: manage, delegatedCaller,
  });
  if (!answer.ok || signal.aborted || !stillAllowed()) return;
  // The transit can keep the same session while the owner revokes the
  // phone. Rediscover that owner only, then recheck the original handle.
  if (via && (!await gateway.discover?.(phone, owner) || signal.aborted || !stillAllowed())) return;
  const report = decodeValue(placementReport, answer.value);
  // The last owner might answer long after the first. Check the binding
  // once more at the synchronous join, just before ranking and disclosure.
  return () => stillAllowed() ? report : undefined;
}
