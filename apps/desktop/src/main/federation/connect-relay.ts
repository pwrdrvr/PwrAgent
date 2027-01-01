import { failure } from "@pwragent/federation/pwf3/cbor";
import { encodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { body, record, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { connectCallVersion } from "@pwragent/federation/pwf3-transport/connect-route";
import { decodeNativeRequest, decodeNativeResponse } from "@pwragent/federation/pwf3-transport/native-rpc";
import { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3ConnectVersion, WireErrorCode as E, wireRetryable, type DetCbor, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { isResourceMethod, phoneService, route as routeSchema } from "@pwragent/shared/contracts/pwf3-registry";
import { phoneGit, phoneMerge, phoneTerminal } from "@pwragent/shared/contracts/pwf3-phone";
import { threadSettingsSnapshot } from "@pwragent/shared/contracts/pwf3-thread-settings";
import type { ConnectOperations } from "./connect-operations";
import { deviceCallerNamespace } from "./pwf3-thread-authority";

// Slots are separate from the local reads and counted per owner. A stalled
// computer must never keep any phone from reading threads anywhere else.
const maxRelayed = 8;

/**
 * The gateway side of §11.3.2 access to other owners. Forward typed calls from a
 * verified phone to one directly connected owner. The owner authorizes the
 * attested phone again. A call is attempted once and never replayed.
 */
export class ConnectRelay {
  private readonly servers = new Map<Session, NativeSubscriptionServer>();
  private readonly active = new Map<string, number>();

  constructor(private readonly port: {
    local(): string; threads: ConnectBridge["ownerThreads"]; listed?: ConnectBridge["listed"];
    admit?(phone: Session, owner: string): (() => boolean) | undefined;
    resources?(): import("./pwf3-resource-rpc").ResourceRpc | undefined;
    operations?(): ConnectOperations | undefined;
    settingsAllowed?(phone: Session): boolean;
  }) {}

  private live(phone: Session, owner: string, voice = false) {
    phone.refresh();
    if (!voice && this.port.listed && !this.port.listed(phone, owner)) return "offline";
    return this.port.threads(phone, owner);
  }

  async handle(frame: Pwf3Frame, signal: AbortSignal, phone: Session) {
    const { streamId } = frame;
    const started = performance.now();
    let result: Pwf3IpcResult<DetCbor>;
    try {
      result = await this.forward(body(frame.payload), signal, phone, started);
    } catch {
      result = failure(E.ERR_INVALID_REQUEST);
    }
    if (signal.aborted) return;
    phone.send({ lane: 2, flags: 0, streamId, frameType: result.ok ? 2 : 3,
      payload: result.ok ? fields(result.value) : encodeWireError({ ...result.error, retryable: wireRetryable[result.error.code] }) });
  }

  /** One call for this phone that starts here, such as from its voice call. It passes every check of a call the phone sent. */
  request(phone: Session, owner: string, method: string, params: DetCbor, signal: AbortSignal, budget: number) {
    const required = phoneService(method, params) === phoneMerge ? phoneMerge
      : method === "command.dispatch" || method === "command.receipt"
      || (params instanceof Map && params.get(1) === "decide") ? 15n : 3n;
    if (!phone.peer) return Promise.resolve(failure(E.ERR_SCOPE_DENIED));
    const route = encodeValue(routeSchema, { destination: owner, path: [phone.peer], effectiveScopeMask: required });
    return this.forward(new Map<number, DetCbor>([[1, method], [2, budget], [3, params], [5, route]]), signal, phone, performance.now(), true);
  }

  private async forward(envelope: ReturnType<typeof body>, signal: AbortSignal, phone: Session,
    started: number, voice = false): Promise<Pwf3IpcResult<DetCbor>> {
    const method = envelope.get(1);
    const params = envelope.get(3)!;
    const version = connectCallVersion(method, params);
    const settingsWrite = (method === "command.dispatch" || method === "command.receipt") && params instanceof Map
      && (params.get(1) === "thread.model" || params.get(1) === "execution.set");
    if (settingsWrite && this.port.settingsAllowed?.(phone) !== true) return failure(E.ERR_SCOPE_DENIED);
    const caller = phone.peer && deviceCallerNamespace(phone.peer);
    const local = this.port.local();
    if (typeof method !== "string" || !version || !caller || !local) return failure(E.ERR_SCOPE_DENIED);
    const route = decodeValue(routeSchema, envelope.get(5)!);
    // The phone names a destination and a ceiling, never who it is.
    if (route.path.length !== 1 || route.path[0] !== phone.peer || route.delegatedCaller !== undefined
      || route.destination === local) return failure(E.ERR_SCOPE_DENIED);
    // A command names the same owner as its route.
    if (method.startsWith("command.") && !(params instanceof Map && params.get(2) === route.destination)) {
      return failure(E.ERR_SCOPE_DENIED);
    }
    const call = decodeNativeRequest(phone, "incoming", method, params, envelope.get(5));
    if (!call.ok) return call;
    phone.refresh();
    const listed = voice || !this.port.listed || this.port.listed(phone, route.destination);
    const selected = !listed && version <= Pwf3ConnectVersion.factoryFeed && !(call.value.operation.requiredGrantScopes & ~15n)
      ? this.port.admit?.(phone, route.destination) : undefined;
    if (!listed && !selected) return failure(E.ERR_PEER_OFFLINE);
    const owner = this.port.threads(phone, route.destination);
    if (owner === "offline") return failure(E.ERR_PEER_OFFLINE);
    // An older owner refuses what its build does not serve to phones.
    if (owner === "denied" || owner.version < version
      || (method === "connect.image" && owner.via !== undefined)) return failure(E.ERR_SCOPE_DENIED);
    // Only the gateway sees the versions on both legs. Preserve old phones
    // reaching new owners and new phones reaching old owners.
    if (method === "connect.inbox" && record(params).get(1) === "decide" && owner.version >= Pwf3ConnectVersion.viewer) {
      return failure(E.ERR_PROFILE_UNSUPPORTED);
    }
    const required = call.value.operation.requiredGrantScopes;
    const mask = BigInt(owner.grant) & route.effectiveScopeMask & phone.receiveScopes;
    if ((mask & required) !== required) return failure(E.ERR_SCOPE_DENIED);
    const budget = Number(envelope.get(2)) - Math.ceil(performance.now() - started);
    if (!(budget > 0)) return failure(E.ERR_DEADLINE_EXCEEDED);
    const { destination } = route;
    const active = this.active.get(destination) ?? 0;
    if (active >= maxRelayed) return failure(E.ERR_OVERLOADED_BUSY);
    this.active.set(destination, active + 1);
    try {
      let currentGrant = owner.currentGrant;
      const currentOwner = () => {
        phone.refresh();
        if (settingsWrite && this.port.settingsAllowed?.(phone) !== true) return E.ERR_SCOPE_DENIED;
        if (selected && !selected()) return E.ERR_PEER_OFFLINE;
        const grant = currentGrant?.();
        if (grant !== undefined) {
          if ((grant & 3) !== 3 || (BigInt(grant) & phone.receiveScopes & required) !== required) return E.ERR_SCOPE_DENIED;
          return;
        }
        const live = selected ? this.port.threads(phone, destination) : this.live(phone, destination, voice);
        if (live === "offline" || (typeof live !== "string" && live.session !== owner.session)) return E.ERR_PEER_DISCONNECTED;
        if (live === "denied" || (BigInt(live.grant) & phone.receiveScopes & required) !== required) return E.ERR_SCOPE_DENIED;
        currentGrant = live.currentGrant;
      };
      if (method === "relay.pty") {
        const operations = this.port.operations?.();
        if (!operations) return failure(E.ERR_PROFILE_UNSUPPORTED);
        const binding = operations.relay(phone, Number(record(params).get(1)), caller, owner.session, () => !currentOwner());
        let bound = false;
        try {
          const result = await owner.call(method, tuple(binding.id), budget, AbortSignal.any([signal, binding.signal]), {
            destination, path: [phone.peer!, local], effectiveScopeMask: mask, delegatedCaller: caller,
          });
          const stale = currentOwner();
          if (stale || signal.aborted || binding.signal.aborted) return failure(stale ?? E.ERR_CANCELLED);
          if (!result.ok) return result;
          if (record(result.value).get(1) !== binding.id) return failure(E.ERR_PROTOCOL_VIOLATION);
          bound = true;
          return result;
        } finally {
          if (!bound) binding.stop();
        }
      }
      const reply: Pwf3IpcResult<DetCbor> = isResourceMethod(method)
        ? await this.port.resources?.()?.forwardPhone(phone, owner.session, call.value, {
          target: destination, path: [phone.peer!], effectiveScopeMask: mask, delegatedCaller: caller,
        }, signal, budget, () => {
          const code = currentOwner();
          if (code) throw Object.assign(new Error("Owner link changed"), { code });
        }) ?? failure(E.ERR_PROFILE_UNSUPPORTED)
        : await owner.call(method, params, budget, signal, {
          destination, path: [phone.peer!, local], effectiveScopeMask: mask, delegatedCaller: caller,
        });
      // The link or a grant can change while the owner works. A
      // stale authorization delivers nothing, including a refusal's detail.
      const stale = currentOwner();
      if (stale && owner.via && method === "command.dispatch") return failure(E.ERR_PEER_DISCONNECTED);
      if (stale) return failure(owner.via && stale === E.ERR_SCOPE_DENIED ? E.ERR_PEER_OFFLINE : stale);
      if (!reply.ok) {
        const { code, message } = reply.error;
        // An authorized owner explains why it refused an action.
        const refusal = failure(code);
        return message === undefined || (method !== "command.dispatch" && method !== "connect.image" && method !== "connect.inbox") ? refusal : { ok: false, error: { ...refusal.error, message } };
      }
      let value = reply.value;
      if (method === "connect.settings" && (this.port.settingsAllowed?.(phone) !== true || (phone.scopes & 15n) !== 15n)) {
        const snapshot = decodeValue(threadSettingsSnapshot, reply.value);
        value = encodeValue(threadSettingsSnapshot, { ...snapshot, writable: false,
          reason: (phone.scopes & 15n) !== 15n ? "This iPhone is paired as read only."
            : "Allow thread settings for this iPhone on the paired computer to change these settings." });
      }
      // The link checked this against the same contract. Check it again as
      // this phone negotiated it before passing it on unchanged.
      const checked = decodeNativeResponse(call.value, value, false);
      return checked.ok ? { ok: true, value } : checked;
    } finally {
      const left = this.active.get(destination)! - 1;
      if (left) this.active.set(destination, left);
      else this.active.delete(destination);
    }
  }

  async open(frame: Pwf3Frame, signal: AbortSignal, phone: Session) {
    let server = this.servers.get(phone);
    if (!server) {
      const caller = deviceCallerNamespace(phone.peer!);
      const local = this.port.local();
      if (!caller || !local) return phone.close();
      // One server per phone session: next hops depend on who is asking.
      server = new NativeSubscriptionServer({
        localId: local,
        authorize: (session, path, { owner, topic }) => {
          if (session !== phone || path.length !== 1 || path[0] !== phone.peer) return;
          const required = topic === "terminal" ? phoneTerminal : topic === "git" ? phoneGit : topic === "thread" ? 3n : 0n;
          const target = required && owner !== local ? this.live(phone, owner) : "denied";
          return { caller, grants: target === "denied" ? 0n : target === "offline" ? 3n : BigInt(target.grant) & required };
        },
        routes: owner => {
          const target = this.live(phone, owner);
          return typeof target === "string" ? [] : [target.session];
        },
      });
      this.servers.set(phone, server);
    }
    await server.handle(frame, signal, phone);
  }

  refresh() {
    for (const server of this.servers.values()) server.refresh();
  }

  closed(phone: Session) {
    this.servers.delete(phone);
  }
}
