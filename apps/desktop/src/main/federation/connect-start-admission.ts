import { createHash, randomUUID } from "node:crypto";
import type { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { connectDevice } from "@pwragent/federation/pwf3-transport/connect-route";
import { body, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import { Pwf3ConnectVersion, Pwf3ProfileId, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { voiceStart, type VoiceStart } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import type { DashboardGateway } from "./connect-dashboard";

export function launchOperation(caller: import("@pwragent/shared/contracts/federation-tools").PwrAgentFederationContext) {
  return caller.turnId && caller.callId
    ? "create-instance-thread:" + createHash("sha256").update(JSON.stringify([
        caller.backend, caller.threadId, caller.turnId, caller.callId,
      ])).digest("hex")
    : undefined;
}

export interface PhoneStart {
  ref: VoiceStart;
  check(): void;
  admit(): Promise<void>;
}

export class PhoneStartRefused extends CommandError {
  constructor() { super(E.ERR_SCOPE_DENIED, "This phone can’t start work on that computer now."); }
}

export function denyStart(): never {
  throw new PhoneStartRefused();
}

export function destinationRef(id: string, revision: bigint, destination: string) {
  return createHash("sha256").update(JSON.stringify([id, String(revision), destination])).digest();
}

export function supportsStart(session: Session) {
  return !session.signal.aborted && (session.profiles?.get(Pwf3ProfileId.CONNECT) ?? 0) >= Pwf3ConnectVersion.admission;
}

type OwnerPort = {
  session(gateway: string): Session | undefined;
  grant(session: Session, gateway: string, device: string): boolean;
  ask(session: Session, params: DetCbor): Promise<boolean>;
};

/** One per runtime. No timer, persistent credential, or grant survives the issuing operation. */
export class ConnectStartAdmissions {
  private readonly pending = new Map<string, { ref: VoiceStart; session?: Session; check(): void }>();
  owner?: OwnerPort;

  issue(ref: Omit<VoiceStart, "token">, session: Session | undefined, live: () => void) {
    if (this.pending.size >= 64) denyStart();
    const token = randomUUID();
    const until = performance.now() + 120_000;
    const check = () => {
      if (!this.pending.has(token) || performance.now() >= until) denyStart();
      live();
    };
    const entry = { ref: { ...ref, token }, session, check };
    this.pending.set(token, entry);
    const close = () => { this.pending.delete(token); };
    const expiry = setTimeout(close, 120_000);
    expiry.unref();
    return {
      start: this.bind(entry.ref, ref.source, check),
      close: () => { clearTimeout(expiry); close(); },
    };
  }

  private consume(ref: VoiceStart, session?: Session) {
    const entry = this.pending.get(ref.token);
    if (!entry || entry.session !== session || entry.ref.gateway !== ref.gateway || entry.ref.destination !== ref.destination
      || entry.ref.source !== ref.source || entry.ref.device !== ref.device || entry.ref.operation !== ref.operation) return false;
    try {
      entry.check();
      return true;
    } catch {
      return false;
    } finally {
      this.pending.delete(ref.token);
    }
  }

  accept(session: Session, request: VoiceStart, authenticatedDestination = session.peer) {
    return supportsStart(session) && request.destination === authenticatedDestination && request.gateway === session.localId
      && this.consume(request, session);
  }

  handle(frame: Pwf3Frame, session: Session) {
    if (frame.lane !== 2 || frame.frameType !== 1) return false;
    const envelope = body(frame.payload);
    if (envelope.get(1) !== "connect.admitStart") return false;
    const allowed = !envelope.has(5) && this.accept(session, decodeValue(voiceStart, envelope.get(3)!));
    session.send({ lane: 2, flags: 0, streamId: frame.streamId, frameType: 2, payload: fields(allowed) });
    return true;
  }

  /** The desktop principal must still pass its ordinary placement and origin checks. */
  bind(ref: VoiceStart, source: string, check: () => void): PhoneStart {
    if (ref.source !== source || !connectDevice.test(ref.device)) denyStart();
    const owner = this.owner;
    const session = owner?.session(ref.gateway);
    const admit = async () => {
      check();
      if (ref.gateway === ref.destination) {
        if (!this.consume(ref)) denyStart();
        return;
      }
      if (!owner || !session) denyStart();
      const authorized = () => session.localId === ref.destination && supportsStart(session)
        && owner.session(ref.gateway) === session && owner.grant(session, ref.gateway, ref.device);
      if (!authorized() || !await owner.ask(session, encodeValue(voiceStart, ref))) denyStart();
      check();
      if (!authorized()) denyStart();
    };
    return { ref, check, admit: async () => {
      try { await admit(); }
      catch { denyStart(); }
    } };
  }
}

const admissions = new WeakMap<ConnectBridge, ConnectStartAdmissions>();
export function startsFor(bridge: ConnectBridge) {
  let starts = admissions.get(bridge);
  if (!starts) admissions.set(bridge, starts = new ConnectStartAdmissions());
  return starts;
}

/** Voice runs on the gateway. Only the desktop link needs the new revision.
 * Always use the exact phone-attested route, including for the fresh manage probe. */
export function startRoute(gateway: DashboardGateway, phone: Session, destination: string) {
  const local = gateway.local();
  if (!local || !phone.peer || !phone.authenticatedConnectIngress) denyStart();
  const device = phone.peer;
  const resolve = () => {
    phone.refresh();
    if (phone.signal.aborted || gateway.local() !== local || (phone.scopes & 15n) !== 15n) denyStart();
    if (destination === local) return;
    const link = gateway.threads?.(phone, destination);
    if (!link || typeof link === "string" || !supportsStart(link.session) || (link.grant & 15) !== 15) denyStart();
    return link;
  };
  const link = resolve();
  const check = () => {
    if (resolve()?.session !== link?.session) denyStart();
  };
  const request = async (method: string, params: DetCbor) => {
    check();
    if (!link) denyStart();
    const result = await link.call(method, params, 20_000, AbortSignal.any([phone.signal, AbortSignal.timeout(20_000)]), {
      destination, path: [device, local], delegatedCaller: "phone:" + device, effectiveScopeMask: 15n,
    });
    check();
    return result;
  };
  return { check, request, session: link?.session, local, device, verify: async () => {
    if (!link) return;
    const result = await request("connect.checkStart", tuple(destination));
    if (!result.ok || result.value !== true) denyStart();
  } };
}
