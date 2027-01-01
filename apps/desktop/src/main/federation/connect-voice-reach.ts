import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { OwnerThreads } from "@pwragent/federation/pwf3-transport/connect-bridge";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { prepareCommand } from "@pwragent/federation/pwf3-client/commands";
import { messageCommand, messageDecision } from "@pwragent/federation/pwf3-client/messages";
import { bindDecision, decideOperator, type ViewerInboxCall } from "@pwragent/federation/pwf3-client/operator";
import { Pwf3CollectionId, Pwf3ConnectVersion, Pwf3ProfileId, PWF3_CONNECT_NAVIGATION_VERSION, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { phoneMerge, phoneRouteVersion } from "@pwragent/shared/contracts/pwf3-phone";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { commandSchemas, turnCommand, voiceStart, connectFactoryBoardRow, connectFactoryMetadata, decodeInboxReply, encodeInboxCall, validatePwf3Response, type InboxCall, type InboxReply } from "@pwragent/shared/contracts/pwf3-registry";
import type { PhoneBoard } from "../native-voice/phone-factory";
import { UnansweredError, type PhoneReach } from "../native-voice/phone-voice-call";
import { prepareVoiceMerge, supportsVoiceMerge, VoiceMergeNotSent } from "./connect-voice-merge";
import { denyStart, destinationRef, startRoute, supportsStart, type ConnectStartAdmissions } from "./connect-start-admission";
import { actionRefusal, type ConnectActions } from "./connect-actions";
import type { DashboardGateway } from "./connect-dashboard";
import type { ConnectInbox } from "./connect-inbox";
import { phonePlacement } from "./connect-placement";
import type { ConnectRelay } from "./connect-relay";
import type { ConnectCaller, ConnectThreadOwner } from "./connect-threads";

const BUDGET_MS = 20_000;
// Allow the same time for owner checks and the write as a desktop merge.
const MERGE_MS = 180_000;
/** How long an owner's answer about this phone stands, and how long it may take. */
const SHARES_MS = 10_000, SHARES_WAIT_MS = 5_000;

/** Why another computer refused, when it gave no sentence of its own. */
function refused(code: E): string {
  return code === E.ERR_PEER_OFFLINE || code === E.ERR_PEER_DISCONNECTED ? "That computer is not connected."
    : code === E.ERR_SCOPE_DENIED ? "That computer doesn’t allow this from the phone, or it needs a newer PwrAgent."
      : code === E.ERR_CONFLICT ? "This request changed. Review it again before you answer."
      : code === E.ERR_RESOURCE_NOT_FOUND ? "This was already answered, or its thread stopped waiting."
        : code === E.ERR_DEADLINE_EXCEEDED ? "That computer took too long to answer." : "That computer refused.";
}

/**
 * What one phone's voice call reaches. It uses the calls that the phone's own
 * screens make, with the phone's own grants, so voice can do nothing that a
 * tap could not.
 */
export function phoneReach({ session, mergeCompatible, gateway, inbox, relay, starts, actions, caller, name, placement, localCommand }: {
  session: () => Session;
  mergeCompatible: () => boolean;
  starts?: ConnectStartAdmissions;
  placement?: ConnectThreadOwner["placement"];
  gateway: DashboardGateway;
  inbox: ConnectInbox;
  relay: ConnectRelay;
  actions: ConnectActions;
  caller: (session: Session) => ConnectCaller;
  name: () => string;
  localCommand: (phone: Session, method: string, params: DetCbor, signal: AbortSignal, budget: number) => Promise<DetCbor>;
}): PhoneReach {
  const remote = async (owner: string, method: string, params: DetCbor, signal = AbortSignal.timeout(BUDGET_MS)) => {
    const result = await relay.request(session(), owner, method, params, signal, BUDGET_MS);
    if (!result.ok) {
      const { code } = result.error, text = ("message" in result.error && result.error.message) || refused(code);
      throw code === E.ERR_DEADLINE_EXCEEDED || code === E.ERR_PEER_DISCONNECTED ? new UnansweredError(text) : new Error(text);
    }
    return result.value;
  };
  async function request(owner: string | undefined, call: ViewerInboxCall, readSignal?: AbortSignal) {
    const phone = session();
    const send = async (command: InboxCall) => {
      if (command.tag === "item" && owner && starts) {
        const link = gateway.threads?.(phone, owner);
        if (link && typeof link !== "string" && supportsStart(link.session) && (link.grant & 15) === 15) {
          const route = startRoute(gateway, phone, owner);
          const response = await route.request("connect.inbox", encodeInboxCall({ ...command, identifyStart: true }));
          if (response.ok) return decodeInboxReply("item", response.value);
          // A reader can still inspect the plain card without permission to run it.
          if (response.error.code !== E.ERR_SCOPE_DENIED) throw new Error(refused(response.error.code));
        }
      }
      const params = encodeInboxCall(command.tag === "item" && !owner && caller(phone).allows(15n)
        ? { ...command, identifyStart: true } : command);
      const signal = command.tag === "list" && readSignal
        ? AbortSignal.any([phone.signal, readSignal]) : AbortSignal.timeout(BUDGET_MS);
      const reply = owner === undefined
        ? await inbox.call(params, { ...caller(phone), decides: () => true }, signal)
        : await remote(owner, "connect.inbox", params, signal);
      return decodeInboxReply(command.tag, reply);
    };
    if (call.tag !== "decide") return send(call);
    const { attempt, item, answer } = call;
    const native = phone.authenticatedConnectIngress && phoneRouteVersion(phone.features, phone.profiles) >= Pwf3ConnectVersion.viewer
      && (owner === undefined || (gateway.version?.(phone, owner) ?? 0) >= Pwf3ConnectVersion.viewer);
    const peer = owner ?? phone.localId;
    if (!peer || !bindDecision(attempt, JSON.stringify([phone.localId, phone.peer]), owner, native)) throw new UnansweredError(refused(E.ERR_CONFLICT));
    if (!native) return send({ ...answer, tag: "decide", requestId: attempt.id });
    const schemas = commandSchemas("operator.respond");
    const run = async (method: "command.dispatch" | "command.receipt", params: DetCbor) => {
      if (phone.signal.aborted || session() !== phone) throw new UnansweredError(refused(E.ERR_PEER_DISCONNECTED));
      const result = owner === undefined
        ? await localCommand(phone, method, params, AbortSignal.timeout(BUDGET_MS), BUDGET_MS)
        : await remote(owner, method, params);
      return validatePwf3Response(method, params, result);
    };
    return decideOperator({
      peer, command: input => run("command.dispatch", encodeValue(schemas.dispatch, input)),
      receipt: key => {
        if (key.tag !== "operator.respond") throw new Error("Unexpected receipt");
        return run("command.receipt", encodeValue(schemas.lookup, key));
      },
    }, attempt, item, answer, code => code === E.ERR_DEADLINE_EXCEEDED ? new UnansweredError(refused(code)) : new Error(refused(code)));
  }
  function sameOwner(phone: Session, owner: string, route: OwnerThreads | "denied" | "offline" | undefined) {
    if (typeof route !== "object" || route.session.signal.aborted) return false;
    const live = gateway.threads?.(phone, owner);
    if (typeof live !== "object" || live.session !== route.session || live.via !== route.via || (live.grant & 3) !== 3) return false;
    // A sibling can reconnect behind the same first hop. Only the original
    // verified path can vouch for an answer that has already arrived.
    return !route.via || ((route.currentGrant?.() ?? 0) & 3) === 3;
  }
  function supportsBoard(phone: Session) {
    return phone.authenticatedConnectIngress
      && phoneRouteVersion(phone.features, phone.profiles) >= Pwf3ConnectVersion.factoryBoard
      && (phone.profiles?.get(Pwf3ProfileId.NAVIGATION) ?? 0) >= PWF3_CONNECT_NAVIGATION_VERSION
      && (phone.profiles?.get(Pwf3ProfileId.THREAD_TODOS) ?? 0) >= 1;
  }
  async function factory(owner: string | undefined, signal: AbortSignal): Promise<PhoneBoard> {
    const phone = session();
    const actor = caller(phone);
    if (!actor.allows(3n)) return { status: "denied" };
    if (!supportsBoard(phone)) return { status: "update" };
    const current = () => !phone.signal.aborted && session() === phone && actor.allows(3n) && !!supportsBoard(phone);
    const abort = AbortSignal.any([phone.signal, signal]);
    if (owner === undefined) {
      const { rows, total } = await actions.board(actor, abort);
      return { status: "ok", rows: rows.map(row => decodeValue(connectFactoryBoardRow, row)), total, current };
    }
    const route = gateway.threads?.(phone, owner);
    if (!route || route === "offline") return { status: "offline" };
    if (route === "denied" || (route.grant & 3) !== 3) return { status: "denied" };
    if (route.version < Pwf3ConnectVersion.factoryBoard) return { status: "update" };
    const request = tuple(Pwf3CollectionId.THREAD_TODOS, tuple("feed", "connect-factory-board"), undefined, 200);
    const result = await relay.request(phone, owner, "collection.read", request, abort, 4_000);
    if (!result.ok) {
      const code = result.error.code;
      if (code === E.ERR_PEER_DISCONNECTED || code === E.ERR_PEER_OFFLINE) return { status: "offline" };
      if (code === E.ERR_PROFILE_UNSUPPORTED) return { status: "update" };
      return { status: code === E.ERR_SCOPE_DENIED ? "denied" : "unavailable" };
    }
    const raw = result.value;
    if (!(raw instanceof Map)) return { status: "unavailable" };
    const entries = raw.get(6);
    if (!Array.isArray(entries) || entries.length > 100) return { status: "unavailable" };
    const { total } = decodeValue(connectFactoryMetadata, raw.get(10));
    if (total < entries.length) return { status: "unavailable" };
    return { status: "ok", rows: entries.map(row => decodeValue(connectFactoryBoardRow, row)), total,
      current: () => current() && sameOwner(phone, owner, route) };
  }
  const shares = new Map<string, { until: number; answer: Promise<boolean> }>();
  return {
    placement: (owner, signal) => phonePlacement(session, gateway, caller, placement, owner, signal),
    local: () => gateway.local(),
    factory: supportsBoard(session()) ? factory : undefined,
    startDestination: (owner, detail) => {
      const { todo: card, startDestination } = detail;
      if (!owner) return inbox.startDestination(card, gateway.local());
      if (!startDestination) return;
      const phone = session();
      // Never send the gateway a list of candidate IDs, or reveal an unlisted destination to the phone.
      const ids = [gateway.local(), ...gateway.access?.(phone, true).keys() ?? []];
      const matches = ids.filter(id => destinationRef(card.id, card.updatedAtMs, id).equals(startDestination));
      return matches.length === 1 ? matches[0] : undefined;
    },
    supportsStart: id => {
      if (id === gateway.local()) return true;
      const link = gateway.threads?.(session(), id);
      return !!link && typeof link !== "string" && supportsStart(link.session);
    },
    canStart: async id => {
      const phone = session();
      await startRoute(gateway, phone, id).verify();
      return session() === phone;
    },
    prepareStart: (id, owner, operation, live, fullLaunch) => {
      if (!starts) denyStart();
      const phone = session();
      const destination = startRoute(gateway, phone, id);
      const source = owner && owner !== id ? startRoute(gateway, phone, owner) : undefined;
      return starts.issue({ gateway: destination.local, device: destination.device, source: owner ?? destination.local,
        destination: id, operation }, destination.session, () => {
        if (phone !== session()) denyStart();
        source?.check();
        destination.check();
        live();
      }, fullLaunch);
    },
    candidates: () => [{ label: name() }, ...[...gateway.labels?.() ?? []].map(([owner, label]) => ({ owner, label }))],
    sendSibling: async (owner, target, prompt, join, key, current) => {
      const phone = session(), gatewayId = gateway.local(), device = phone.peer;
      const link = gateway.threads?.(phone, owner);
      if (!gatewayId || !device || !link || typeof link === "string" || !link.via || (link.grant & 7) !== 7
        || join && link.version < Pwf3ConnectVersion.steer) throw new Error(refused(E.ERR_PEER_OFFLINE));
      // Preserve a steering request's identity in the owner's durable phone
      // receipt namespace, which requires a UUID even for opaque tool IDs.
      let requestId: string = randomUUID();
      if (key) {
        const digest = createHash("sha256").update(JSON.stringify(["voice-steer", owner, target, key])).digest("hex");
        requestId = [digest.slice(0, 8), digest.slice(8, 12), "4" + digest.slice(13, 16),
          "8" + digest.slice(17, 20), digest.slice(20, 32)].join("-");
      }
      const command = await prepareCommand(messageCommand({ owner, target, requestId, createdAtMs: BigInt(Date.now()) },
        { input: prompt }, join ? { kind: "join" } : { kind: "submit", busy: "queue" }));
      const params = encodeValue(turnCommand.dispatch, command);
      if (!current() || phone !== session() || ((link.currentGrant?.() ?? 0) & 7) !== 7) throw new Error(refused(E.ERR_PEER_OFFLINE));
      // Exactly one submission. The owner rechecks this pairing through
      // replyConnect's current callback at durable admission.
      const unknown = "Delivery is unconfirmed. Check the thread when parked. Do not send another copy.";
      const result = await link.call("command.dispatch", params, BUDGET_MS,
        AbortSignal.any([phone.signal, AbortSignal.timeout(BUDGET_MS)]), {
          destination: owner, path: [device, gatewayId], effectiveScopeMask: 7n, delegatedCaller: "phone:" + device,
        }).catch(() => undefined);
      if (!result?.ok || !current()) throw new UnansweredError(unknown);
      const receipt = validatePwf3Response("command.dispatch", params, result.value);
      if (receipt.tag !== "turn.start" || !Buffer.from(receipt.payloadHash).equals(command.payloadHash)) throw new UnansweredError(unknown);
      const { kind } = messageDecision(receipt);
      if (kind === "unknown") throw new UnansweredError(unknown);
      if (kind === "cancelled" || kind === "failed") throw new Error("The computer reported that delivery " + kind + ".");
      return kind;
    },
    computers: () => [{ label: name() }, ...[...gateway.labels?.() ?? []].flatMap(([owner, label]) =>
      typeof gateway.threads?.(session(), owner) === "object" ? [{ owner, label }] : [])],
    discover: gateway.discover && (async (owner, incomplete) => {
      const phone = session();
      return await gateway.discover!(phone, owner, incomplete) && session() === phone;
    }),
    pin: owner => {
      const phone = session();
      const route = gateway.threads?.(phone, owner);
      if (!route || typeof route === "string" || !route.via) return;
      return () => session() === phone && !!route.currentGrant?.();
    },
    access: owner => {
      const phone = session();
      // Nobody holds the phone's rights while its connection is gone.
      if (phone.signal.aborted) return 0;
      phone.refresh();
      if (owner === undefined) return Number(phone.scopes & 15n);
      const threads = gateway.threads?.(phone, owner) ?? "offline";
      return threads === "offline" ? "offline" : threads === "denied" ? 0 : threads.grant;
    },
    shares: (owner, discovered) => {
      const active = session();
      const route = gateway.threads?.(active, owner);
      // A grant from a sibling belongs to one authenticated path. Never
      // reuse the direct-link summary cache across a path change.
      if (typeof route === "object" && route.via) {
        return discovered ? Promise.resolve(true) : gateway.discover?.(active, owner) ?? Promise.resolve(false);
      }
      const known = shares.get(owner);
      if (known && known.until > performance.now()) return known.answer;
      // The phone's own list asks the same question. Each computer answers for itself.
      const answer = (async () => {
        const phone = session();
        const read = gateway.summaryReader ? gateway.summaryReader(phone, owner) : gateway.owners(phone)?.get(owner);
        return !!read && (await read(phone, 1, undefined, AbortSignal.timeout(SHARES_WAIT_MS))).ok;
      })().catch(() => false);
      const entry = { until: performance.now() + SHARES_MS, answer };
      shares.set(owner, entry);
      // Only a yes stands. A computer that was busy gets asked again.
      void answer.then(yes => { if (!yes && shares.get(owner) === entry) shares.delete(owner); });
      return answer;
    },
    inboxCurrent: owner => {
      const phone = session();
      const route = owner === undefined ? undefined : gateway.threads?.(phone, owner);
      return () => {
        if (session() !== phone || phone.signal.aborted) return false;
        return owner === undefined || sameOwner(phone, owner, route);
      };
    },
    inbox: async <K extends ViewerInboxCall["tag"]>(owner: string | undefined, call: Extract<ViewerInboxCall, { tag: K }>, signal?: AbortSignal) =>
      await request(owner, call, signal) as InboxReply<K>,
    prepareMerge: async (owner, target, signal, card) => {
      const phone = session(), peer = owner ?? phone.localId;
      if (!peer || !phone.authenticatedConnectIngress || !mergeCompatible()) return;
      const ownerCompatible = () => {
        if (owner === undefined) return true;
        // The end-to-end version is the minimum of both legs. Only the
        // desktop session tells us what the owner itself negotiated.
        const link = gateway.threads?.(phone, owner);
        return !!link && typeof link !== "string" && !link.via && supportsVoiceMerge(link.session.profiles);
      };
      if (!ownerCompatible()) return;
      return prepareVoiceMerge(peer, target, card, async (method, params) => {
        // A replacement line can only learn the outcome of this exact command.
        const lookup = method === "command.receipt";
        // Cancellation drops the relay's reply immediately, even when the
        // owner is finishing a write. Give it and the phone one brief grace
        // period before the only lookup. No session or receipt means unknown.
        if (lookup && owner && (signal.aborted || phone.signal.aborted)) await delay(1_500);
        const current = session();
        current.refresh();
        const required = phoneMerge | 15n;
        if ((!lookup && (current !== phone || signal.aborted)) || !current.authenticatedConnectIngress
          || current.peer !== phone.peer || current.localId !== phone.localId || current.signal.aborted || (current.scopes & required) !== required) {
          throw new VoiceMergeNotSent("This phone can’t approve that merge now.");
        }
        const budget = method === "command.dispatch" ? MERGE_MS : BUDGET_MS;
        const active = AbortSignal.any([current.signal, AbortSignal.timeout(budget), ...lookup ? [] : [signal]]);
        if (owner === undefined) return localCommand(current, method, params, active, budget);
        // The link may have changed while the person heard the code.
        if (method === "command.dispatch" && !ownerCompatible()) {
          throw new VoiceMergeNotSent("That computer can’t confirm a spoken merge.");
        }
        const result = await relay.request(current, owner, method, params, active, budget);
        if (!result.ok) throw new Error(refused(result.error.code));
        return result.value;
      });
    },
    todo: async (owner, { todo }, action, as, phoneStart) => {
      const card = todo!.todo;
      const id = owner ?? session().localId;
      const revision = Buffer.alloc(16);
      revision.writeBigUInt64BE(card.updatedAtMs);
      const type = card.action?.type;
      const tag = action === "done" ? "todo.resolve" : "todo.action";
      const start = action === "run" && type === "start_thread"
        ? tuple("default", "daybreakBlue", todo!.promptHash, card.action!.executionMode ?? "inherit", card.action!.nativeAccessMode ?? "none") : undefined;
      if (action === "run" && !type) throw new Error("This card has no action to run.");
      const input = action === "done" ? tuple(card.id, revision) : tuple(card.id, revision, type, start, phoneStart && encodeValue(voiceStart, phoneStart.ref));
      const target = tuple("thread", tuple(card.threadId, card.backend));
      const hash = createHash("sha256").update(encodeCbor(tuple(tag, id, undefined, undefined, undefined, target, input))).digest();
      const args = tuple(tag, id, as.id, as.at, hash, target, input);
      if (!phoneStart) {
        if (owner === undefined) await actions.command(tag, true, args, caller(session()));
        else await remote(owner, "command.dispatch", args);
        return;
      }
      phoneStart.check();
      const phone = session();
      if (!owner) {
        try {
          await actions.command(tag, true, args, { ...caller(phone), bindStart: () => phoneStart });
        } catch (error) {
          if (actionRefusal(error).code !== E.ERR_INTERNAL) throw error;
          throw new UnansweredError("Check the start on that computer when parked.");
        }
        return;
      }
      const route = startRoute(gateway, phone, owner);
      const response = await route.request("command.dispatch", args, 120_000).catch(() => undefined);
      if (response?.ok) return;
      if (response && new Set<E>([E.ERR_SCOPE_DENIED, E.ERR_CONFLICT, E.ERR_INVALID_REQUEST, E.ERR_RESOURCE_NOT_FOUND]).has(response.error.code)) {
        throw new Error(("message" in response.error && response.error.message) || refused(response.error.code));
      }
      // A receipt can confirm either success or a terminal refusal. A missing
      // receipt, a disconnect or lost permission cannot establish non-execution.
      const receipt = await route.request("command.receipt", tuple(tag, id, as.id, target)).catch(() => undefined);
      if (receipt?.ok) return;
      if (receipt && (receipt.error.code === E.ERR_CONFLICT || receipt.error.code === E.ERR_INVALID_REQUEST)) {
        throw new Error(("message" in receipt.error && receipt.error.message) || refused(receipt.error.code));
      }
      throw new UnansweredError("Check the start on that computer when parked.");
    },
  };
}
