import type { OwnerThreads } from "@pwragent/federation/pwf3-transport/connect-bridge";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { phoneRouteVersion } from "@pwragent/shared/contracts/pwf3-phone";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { placementReport, type PlacementReport } from "@pwragent/shared/contracts/pwf3-phone-placement";
import { connectCallVersion } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import type { PlacementReading } from "../native-voice/phone-voice-call";
import type { DashboardGateway } from "./connect-dashboard";
import { refusal, type ConnectCaller, type ConnectThreadOwner } from "./connect-threads";
import { deviceCallerNamespace } from "./pwf3-thread-authority";

const manage = 15n;

/** Both paths answer for the same live phone principal. Never return the raw
 * source object even on the local path. */
export async function placementReply(read: ((signal: AbortSignal) => Promise<PlacementReport>) | undefined, caller: ConnectCaller, signal: AbortSignal) {
  if (!caller.allows(manage)) throw refusal(E.ERR_SCOPE_DENIED);
  if (!read) throw refusal(E.ERR_PROFILE_UNSUPPORTED);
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
  caller: (phone: Session) => ConnectCaller, source: ConnectThreadOwner["placement"],
  owner: string | undefined, signal: AbortSignal): Promise<PlacementReading | undefined> {
  const phone = session();
  const active = caller(phone);
  const current = () => session() === phone && !phone.signal.aborted && phone.authenticatedConnectIngress && active.allows(manage);
  if (signal.aborted || !current()) return;
  if (owner === undefined) {
    if (!source) return;
    const reply = await placementReply(source.read, active, signal);
    const report = decodeValue(placementReport, reply);
    if (signal.aborted || report.sampledAt > Date.now()) return;
    return () => {
      if (!current()) return;
      try {
        const { sharePhoneCapacity, sharePhoneConnection } = source.consent();
        if (sharePhoneCapacity !== true) {
          delete report.cpu;
          delete report.availability;
        }
        if (sharePhoneConnection !== true) delete report.connection;
        return report;
      } catch { return; }
    };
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
  const bound = AbortSignal.any([signal, phone.signal]);
  const target = { destination: owner, path: [device, local], effectiveScopeMask: manage, delegatedCaller };
  const answer = await link.call(method, params, 2_500, bound, target);
  if (bound.aborted || !stillAllowed()) return;
  if (!answer.ok) {
    if (answer.error.code === E.ERR_SCOPE_DENIED) return () => "refused";
    return;
  }
  const report = decodeValue(placementReport, answer.value);
  // A slow sibling must never make a future-dated sample valid.
  if (report.sampledAt > Date.now()) return;
  if (!via) return () => stillAllowed() ? report : undefined;

  // The saved relay grant is a display ceiling. After the other samples
  // arrive, ask this exact destination again without joining or occupying
  // a shared discovery slot. Never disclose an unconfirmed response.
  let status: "allowed" | "refused" | undefined;
  const read: PlacementReading = () => {
    if (status === "refused") return "refused";
    if (status === "allowed" && stillAllowed()) return report;
  };
  read.confirm = async remainingMs => {
    if (bound.aborted || !stillAllowed()) return;
    const grant = await link.call("connect.phoneGrant", new Map(), remainingMs, bound, target);
    if (bound.aborted) return;
    if (!grant.ok) {
      if (grant.error.code === E.ERR_SCOPE_DENIED || grant.error.code === E.ERR_PEER_OFFLINE) status = "refused";
      return;
    }
    if (!(grant.value instanceof Map)) return;
    status = grant.value.get(1) === 15 ? "allowed" : "refused";
  };
  return read;
}
