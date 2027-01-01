import { createHash } from "node:crypto";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { decodeRealtime } from "@pwragent/federation/pwf3-streams/realtime-io";
import { record } from "@pwragent/federation/pwf3-navigation/wire";
import { decodeNativeRequest, encodeNativeResponse } from "@pwragent/federation/pwf3-transport/native-rpc";
import { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import { eventFields, subscriptionReset } from "@pwragent/federation/pwf3-transport/subscriptions";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import { Pwf3ConnectVersion, WireErrorCode as E, type DetCbor, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { phoneGit, phoneMerge, phoneOperations, phoneRouteVersion, phoneTerminal } from "@pwragent/shared/contracts/pwf3-phone";
import { threadAuthority } from "./pwf3-thread-authority";
import {
  PeerRole, phoneService, route as routeSchema, validatePwf3Request, type ThreadKey,
} from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import type { OwnerContext } from "../app-server/pwf3-domain-dispatch";
import { refusal, refusalCode, type ConnectCaller } from "./connect-threads";
import { ConnectSettingsRefusal } from "./connect-thread-settings";
import type { DomainServer } from "./pwf3-domain-command-rpc";
import { StreamRelay } from "./pwf3-stream-relay";

type Input = Extract<ReturnType<typeof decodeRealtime>, { frameType: 1 | 2 | 4 }>;
type Actor = {
  session: Session;
  caller: string;
  server: NativeSubscriptionServer;
  allowed: Map<bigint, () => boolean>;
  gitAuthority?: OwnerContext["threadAuthority"];
};

function value<T>(result: Pwf3IpcResult<T>) {
  if (!result.ok) throw refusal(result.error.code);
  return result.value;
}

// This namespace is neither a peer nor a backend user. The attesting gateway
// is part of the identity, including across reconnects and receipt lookups.
function principal(receipts: string) {
  return "phone:" + createHash("sha256").update(receipts).digest("hex");
}

export function viewerService(method: unknown, params: DetCbor | undefined) {
  return (method === "relay.pty" || method === "domain.read" || method === "command.dispatch" || method === "command.receipt")
    && !!phoneService(method, params);
}

/** Only verified Connect ingress or an authenticated, single gateway
 * attestation can construct one of these calls. Reuse the actual owner
 * dispatcher and receipt store. No virtual peer, inherited desktop role or
 * arbitrary delegation of an owner's other operations. */
export class ConnectOperations {
  private readonly actors = new Map<string, Actor>();
  private readonly issued = new WeakMap<NonNullable<OwnerContext["currentAccess"]>, string>();
  private readonly reservations = new WeakMap<Session, Map<number, () => void>>();

  constructor(private readonly port: {
    owner?: DomainServer["owner"];
    streams: StreamRelay;
    shells(): boolean;
    input(session: Session, viewer: string, event: Input): void;
  }) {}

  authorized(context: OwnerContext) {
    return !!context.currentAccess && this.issued.get(context.currentAccess) === context.authenticatedOrigin && !!context.currentAccess();
  }

  private actor(session: Session, identity: ConnectCaller, device: string): Actor {
    const viewer = principal(identity.receipts);
    const prior = this.actors.get(viewer);
    if (prior) {
      if (prior.session !== session) throw refusal(E.ERR_CONFLICT);
      return prior;
    }
    if (this.actors.size >= 128) throw refusal(E.ERR_OVERLOADED_BUSY);
    const allowed = new Map<bigint, () => boolean>();
    const server = new NativeSubscriptionServer({
      localId: identity.owner,
      authorize: (link, path, target) => {
        const required = target.topic === "terminal" ? phoneTerminal : target.topic === "git" ? phoneGit : undefined;
        if (session !== link || path[0] !== device || path.length !== (session.authenticatedConnectIngress ? 1 : 2)
          || target.owner !== identity.owner || !required || !allowed.get(required)?.()) return;
        return { caller: "phone:" + device, grants: required };
      },
    });
    const actor = { session, caller: "phone:" + device, server, allowed };
    this.actors.set(viewer, actor);
    session.signal.addEventListener("abort", () => this.actors.delete(viewer), { once: true });
    return actor;
  }

  terminal(viewer: string) {
    const actor = this.actors.get(viewer);
    return actor?.allowed.get(phoneTerminal)?.() ? actor.session : undefined;
  }

  source(viewer: string) { return this.actors.get(viewer); }

  refresh() {
    for (const { session, server } of this.actors.values()) {
      if (session.authenticatedConnectIngress) StreamRelay.refresh(session);
      server.refresh();
    }
  }

  async subscribe(frame: Pwf3Frame, signal: AbortSignal, session: Session, receipts: string) {
    const params = eventFields(frame);
    const actor = this.actors.get(principal(receipts));
    const required = params.get(2) === "git" ? phoneGit : phoneTerminal;
    if (!actor || actor.session !== session || !actor.allowed.get(required)?.()) {
      if (!signal.aborted) session.send(subscriptionReset(Number(params.get(1)), E.ERR_SCOPE_DENIED));
      return true;
    }
    return actor.server.handle(frame, signal, session);
  }

  async bytes(session: Session, frame: Pwf3Frame) {
    const viewer = await this.port.streams.forward(session, frame);
    if (!viewer) return;
    try {
      const event = decodeRealtime(frame);
      if (event.frameType === 1 || event.frameType === 2) this.input(session, viewer, event);
    } catch {
      this.port.streams.stop(session, frame.streamId);
    }
  }

  input(session: Session, viewer: string, event: Input) {
    const id = event.streamId;
    const streams = this.port.streams;
    if (this.terminal(viewer) !== session || !streams.owns(session, id, viewer)) return streams.stop(session, id);
    try {
      this.port.input(session, viewer, event);
    } catch {
      streams.stop(session, id);
    }
  }

  relay(phone: Session, streamId: number, gatewayViewer: string, owner: Session, allowed: () => boolean) {
    return this.port.streams.phonePty(phone, streamId, gatewayViewer, allowed, owner);
  }

  private reserve(session: Session, id: number, viewer: string, allowed: () => boolean) {
    const binding = this.port.streams.phonePty(session, id, viewer, allowed);
    const pending = this.reservations.get(session) ?? new Map<number, () => void>();
    this.reservations.set(session, pending);
    // A lost setup reply must not reserve a slot for the session lifetime.
    const timeout = setTimeout(() => binding.stop(), 30000);
    timeout.unref?.();
    const clear = () => {
      clearTimeout(timeout);
      binding.signal.removeEventListener("abort", clear);
      pending.delete(id);
    };
    pending.set(id, clear);
    binding.signal.addEventListener("abort", clear, { once: true });
    return { ownerLinkStreamId: binding.id };
  }

  claim(session: Session, id: number, viewer: string) {
    const clear = this.reservations.get(session)?.get(id);
    if (!clear || !this.port.streams.owns(session, id, viewer)) throw refusal(E.ERR_SCOPE_DENIED);
    clear();
  }

  async request(session: Session, identity: ConnectCaller, method: string, params: DetCbor, route: DetCbor | undefined,
    signal: AbortSignal, budget: number, visible: (thread: ThreadKey) => Promise<unknown>,
    decides: () => boolean = () => false) {
    const owner = this.port.owner;
    if (!owner) throw refusal(E.ERR_PROFILE_UNSUPPORTED);
    const call = value(decodeNativeRequest(session, "incoming", method, params, route));
    if (route === undefined ? !session.authenticatedConnectIngress : call.connect !== "owner") throw refusal(E.ERR_SCOPE_DENIED);
    const device = route === undefined ? session.peer : decodeValue(routeSchema, route).path[0];
    const required = phoneService(method, params);
    if (required === undefined) throw refusal(E.ERR_SCOPE_DENIED);
    const tag = (method === "command.dispatch" || method === "command.receipt") && record(params).get(1);
    const settings = tag === "thread.model" || tag === "execution.set";
    const decision = required === 15n && !settings;
    if (!device || (!decision && !settings && required !== phoneTerminal && required !== phoneMerge && required !== phoneGit)) {
      throw refusal(E.ERR_SCOPE_DENIED);
    }
    const viewer = principal(identity.receipts);
    const allows = () => !session.signal.aborted && identity.allows(required) && (required !== phoneTerminal || this.port.shells())
      && (settings ? identity.settingsAllowed?.() === true
        && phoneRouteVersion(session.features, session.profiles) >= Pwf3ConnectVersion.threadSettings
        : decision ? phoneRouteVersion(session.features, session.profiles) >= Pwf3ConnectVersion.viewer
        : (phoneOperations(required, session.features, session.profiles) | 7n) === required);
    const deadline = performance.now() + budget;
    signal.throwIfAborted();
    if (!allows()) throw refusal(E.ERR_SCOPE_DENIED);
    const actor = this.actor(session, identity, device);
    actor.allowed.set(required, allows);
    const caps: FederationCapability[] = settings ? ["thread_navigation", "thread_detail", "turn_control"]
      : decision ? ["thread_navigation", "thread_detail", "turn_control", "operator_questions"]
      : required === phoneTerminal ? ["remote_pty"]
      : required === phoneGit ? ["thread_navigation", "thread_detail"]
        : ["thread_navigation", "thread_detail", "turn_control", "thread_git_actions_v1", "thread_pull_request_merge_v1"];
    const deviceAuthority = threadAuthority(session.peer, required, { actor: device });
    // A selected Git view or inbox item can belong to an ordinary thread.
    // A stamped thread still requires its original device. Neither the phone
    // nor its gateway can claim another principal's work or change the stamp.
    const authority: OwnerContext["threadAuthority"] = settings || decision || required === phoneMerge || required === phoneGit ? {
      creationOrigin: deviceAuthority.creationOrigin,
      allows(origins) {
        const selected = [...origins()];
        return selected.length === 1 && (selected[0] === undefined || deviceAuthority.allows(() => selected));
      },
    } : undefined;
    if (required === phoneGit) actor.gitAuthority = authority;
    const currentAccess = () => this.actors.get(viewer) === actor && allows()
      ? { caps: decision && (session.authenticatedConnectIngress || decides()) ? [...caps, "pending_request_control" as const] : caps,
        grants: required, threadAuthority: authority } : undefined;
    this.issued.set(currentAccess, viewer);
    const context: OwnerContext = {
      role: PeerRole.client, authenticatedOrigin: viewer, currentAccess, grants: required,
      signal, monotonicDeadline: deadline, route: [viewer],
      ...(settings && { phoneSettings: true }),
    };
    const check = () => {
      signal.throwIfAborted();
      if (!currentAccess()) throw refusal(E.ERR_SCOPE_DENIED);
    };
    let answer: unknown;
    if (method === "relay.pty") {
      answer = this.reserve(session, Number(record(params).get(1)), viewer, allows);
    } else if (method === "domain.read") {
      const query = validatePwf3Request(method, params);
      if ((query.tag === "git.workingState" || query.tag === "git.diff") && "selected" in query.selector) {
        await visible(query.selector.thread);
      } else if (query.tag === "git.review") {
        if (query.selector.target.owner !== identity.owner) throw refusal(E.ERR_SCOPE_DENIED);
        await visible(query.selector.target.thread);
      } else if (query.tag === "git.preflight" && "gitThread" in query.selector && query.selector.proposal) {
        await visible(query.selector.gitThread);
      } else if (query.tag === "pty.list") {
        if (!query.selector.thread || query.selector.background) throw refusal(E.ERR_SCOPE_DENIED);
        await visible(query.selector.thread);
      } else if (query.tag !== "pty.snapshot" && query.tag !== "pty.state") throw refusal(E.ERR_SCOPE_DENIED);
      check();
      answer = await owner.read(query, context, signal);
    } else if (method === "command.dispatch" || method === "command.receipt") {
      const request = validatePwf3Request(method, params);
      if (request.owner !== identity.owner || request.callerScope !== undefined
        || ("owner" in request.target && request.target.owner !== identity.owner)) throw refusal(E.ERR_SCOPE_DENIED);
      if (decision) {
        if (request.tag !== "operator.respond" || request.target.operatorAction !== "decide"
          || ("typedInput" in request && request.typedInput.kind !== "decide")
          || (request.target.itemKind === "request" && !session.authenticatedConnectIngress && !decides())) {
          throw refusal(E.ERR_SCOPE_DENIED);
        }
        await visible(request.target.thread);
        check();
      } else if (settings) {
        if (request.tag !== "thread.model" && request.tag !== "execution.set") throw refusal(E.ERR_SCOPE_DENIED);
        if ("typedInput" in request) {
          if (!request.typedInput.phoneSettings) throw refusal(E.ERR_SCOPE_DENIED);
          if (request.tag === "thread.model" && (request.typedInput.backend !== request.target.backend
            || !request.typedInput.modelOptions
            || Object.keys(request.typedInput.modelOptions).some(key => key !== "model" && key !== "reasoningEffort"))) {
            throw refusal(E.ERR_SCOPE_DENIED);
          }
          if (request.tag === "execution.set" && (request.typedInput.acpMode || !request.typedInput.modeDetails)) throw refusal(E.ERR_SCOPE_DENIED);
        }
        await visible(request.target);
        check();
      } else if (request.tag === "git.merge") {
        if ("typedInput" in request && request.typedInput.rememberMethod !== undefined) throw refusal(E.ERR_SCOPE_DENIED);
        await visible(request.target.gitThread);
        check();
      }
      // Only the verified direct session can attest the pairing host. A
      // delegated request must address the desktop itself.
      const caller = route === undefined ? { ...context, pairedCommandHost: session.localId } : context;
      if ("typedInput" in request) {
        if (request.tag === "pty.open") {
          const { thread, dirId, resumeSessionId, streamId } = request.typedInput;
          if (!thread || dirId !== undefined || resumeSessionId !== undefined || !streamId) throw refusal(E.ERR_SCOPE_DENIED);
          await visible(thread);
        } else if (request.tag === "pty.close") {
          if ("backgroundThread" in request.typedInput) throw refusal(E.ERR_SCOPE_DENIED);
        } else if (!decision && !settings && request.tag !== "pty.reattach" && request.tag !== "pty.detach" && request.tag !== "git.merge") {
          throw refusal(E.ERR_SCOPE_DENIED);
        }
        check();
        try { answer = await owner.dispatch(request, caller); }
        catch (error) {
          check();
          if (settings && error instanceof Error) throw new ConnectSettingsRefusal(refusalCode(error), error.message);
          throw error;
        }
      } else answer = await owner.receipt(request, caller);
    } else throw refusal(E.ERR_SCOPE_DENIED);
    check();
    return value(encodeNativeResponse(call, answer, false));
  }
}
