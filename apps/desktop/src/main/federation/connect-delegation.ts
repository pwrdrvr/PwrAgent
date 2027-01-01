import { encodeCbor, failure } from "@pwragent/federation/pwf3/cbor";
import { encodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { decodeNativeRequest } from "@pwragent/federation/pwf3-transport/native-rpc";
import { CollectionRpc, connectOwnerRead } from "@pwragent/federation/pwf3-navigation/rpc";
import { body, record, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { connectActionsVersion, connectCallVersion, connectDevice, connectGrants } from "@pwragent/federation/pwf3-transport/connect-route";
import type { NavigationQueryIndex as Inventory } from "@pwragent/owner-core/navigation-query-projection";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { eventFields, subscriptionReset } from "@pwragent/federation/pwf3-transport/subscriptions";
import { Pwf3CollectionId as Id, Pwf3ConnectVersion, Pwf3FrameType, Pwf3PeerRole, Pwf3ProfileId, WireErrorCode as E, wireRetryable, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { phoneGit, phoneTerminal } from "@pwragent/shared/contracts/pwf3-phone";
import { isResourceMethod, route as routeSchema, voiceStart } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, type Infer } from "@pwragent/shared/contracts/pwf3-schema";
import { placementReply } from "./connect-placement";
import { ownerSummaries } from "./connect-inventory";
import { createCollectionService } from "../app-server/pwf3-collection-service";
import { ConnectActions, deniedSources, type ConnectActionsPort } from "./connect-actions";
import { ConnectSettingsRefusal, readConnectThreadSettings } from "./connect-thread-settings";
import { viewerService, type ConnectOperations } from "./connect-operations";
import { viewerCommand } from "./viewer-command";
import { ConnectFeed, ConnectReaders } from "./connect-feed";
import { readPhoneWindow } from "./connect-window";
import { ConnectImages, ImageRefusal } from "./connect-images";
import { ConnectInbox, InboxRefusal } from "./connect-inbox";
import { ConnectPictures } from "./connect-pictures";
import { imageDestination, readConnectHistory, readConnectPicture, readsConnectFile, refusal, refusalCode, type ConnectCaller, type ConnectThreadOwner } from "./connect-threads";
import { deviceCallerNamespace } from "./pwf3-thread-authority";

type Route = Infer<typeof routeSchema>;

const maxFeeds = 16;
const maxActive = 8;

function connectVersion(session: Session) {
  return session.profiles?.get(Pwf3ProfileId.CONNECT) ?? 0;
}

/** Whether a route names a phone as its origin. Such a route belongs here alone. */
function originates(value: DetCbor | undefined) {
  if (!(value instanceof Map)) return false;
  const path = value.get(2);
  return Array.isArray(path) && typeof path[0] === "string" && path[0].startsWith("device-");
}

/**
 * The owner side of §11.3.2 access. The principal is the authenticated gateway
 * and the phone it attests, together. It reaches exactly what a phone paired
 * with this computer reaches: messages, their change feed, replies, to-dos,
 * new threads and live review checks. Every other operation a phone
 * origin names is refused.
 */
export class ConnectDelegation {
  private readonly feeds = new Map<Session, Map<string, ConnectFeed>>();
  private readonly readers = new ConnectReaders();
  private readonly changed = new Set<string>();
  private all = false;
  private pending?: NodeJS.Timeout;
  private active = 0;
  private readonly actions: ConnectActions;
  private readonly images?: ConnectImages;
  private readonly pictures?: ConnectPictures;
  private readonly inbox?: ConnectInbox;
  private readonly stopLive?: () => void;
  private readonly summaries = createCollectionService();

  constructor(private readonly port: {
    transit?: import("./connect-phone-transit").ConnectPhoneTransit;
    starts?: import("./connect-start-admission").ConnectStartAdmissions;
    threads: ConnectThreadOwner & ConnectActionsPort;
    resources?(): import("./pwf3-resource-rpc").ResourceRpc;
    operations?(): ConnectOperations;
    /** This owner's live policy for the gateway link, before its wire grants. */
    grant(session: Session): number;
    relayGrant?(session: Session, gateway: string, device: string): number;
    /** Whether that policy also lets the gateway answer requests. */
    decides(session: Session): boolean;
  }) {
    this.actions = new ConnectActions(port.threads, (...thread) => this.invalidate(...thread));
    this.stopLive = port.threads.live?.follow(this.readers);
    if (port.threads.images) this.images = new ConnectImages(port.threads.images);
    if (port.threads.pictures) this.pictures = new ConnectPictures(port.threads.pictures);
    const { inbox, todos } = port.threads;
    if (inbox && todos) this.inbox = new ConnectInbox(inbox, todos, signal => port.threads.index(signal));
  }

  private admit(session: Session, route: Route) {
    const [phone, gateway] = route.path;
    const caller = connectDevice.test(phone!) ? deviceCallerNamespace(phone!) : undefined;
    const relayed = route.path.length === 3;
    if (!caller || !gateway || (!relayed && route.path.length !== 2) || route.path.at(-1) !== session.peer || route.destination !== session.localId
      || route.delegatedCaller !== caller) return;
    return { caller, gateway, relayed, grants: () => {
      if (session.signal.aborted || !session.sessionBindingId
        || (session.peerRole !== Pwf3PeerRole.gateway && session.peerRole !== Pwf3PeerRole.dual)
        || connectVersion(session) < 5) return 0n;
      if (relayed) return BigInt(this.port.relayGrant?.(session, gateway, phone!) ?? 0) & route.effectiveScopeMask;
      const link = BigInt(this.port.grant(session)) & session.receiveScopes & session.peerReceiveScopes;
      return (connectVersion(session) >= connectActionsVersion ? connectGrants(link) : link & 7n) & route.effectiveScopeMask;
    } };
  }

  private feed(session: Session, caller: string, thread: readonly [string, string]) {
    let feeds = this.feeds.get(session);
    if (!feeds) {
      const created = feeds = new Map<string, ConnectFeed>();
      this.feeds.set(session, created);
      session.signal.addEventListener("abort", () => {
        for (const feed of created.values()) feed.close();
        this.feeds.delete(session);
      }, { once: true });
    }
    const key = JSON.stringify([caller, ...thread]);
    const feed = feeds.get(key) ?? new ConnectFeed(session, { caller, authorize: (link, path, { topic, scope }) => {
      // Rebuild the route from the authenticated path. The server compares
      // its attested caller and applies its scope mask to these grants.
      const admitted = link === session && topic === "thread" && this.admit(session, {
        destination: session.localId, path: [...path], effectiveScopeMask: 7n, delegatedCaller: caller,
      });
      if (!admitted) return;
      const { backend, threadId } = scope as { backend: string; threadId: string };
      return { caller, grants: backend === thread[0] && threadId === thread[1] ? admitted.grants() : 0n };
    } }, this.readers);
    feeds.delete(key);
    feeds.set(key, feed);
    if (feeds.size > maxFeeds) {
      const [oldest, evicted] = feeds.entries().next().value!;
      feeds.delete(oldest);
      evicted.close();
    }
    return feed;
  }

  /** Returns false only for frames that name no phone origin. */
  async handle(frame: Pwf3Frame, signal: AbortSignal, session: Session) {
    if (frame.lane === 3) return this.subscribe(frame, signal, session);
    if (frame.lane !== 2 || frame.frameType !== 1) return false;
    const envelope = body(frame.payload);
    const deliver = (frameType: 2 | 3, payload: Uint8Array) => {
      if (!signal.aborted) session.send({ lane: 2, streamId: frame.streamId, flags: 0, frameType, payload: Buffer.from(payload) });
    };
    if (envelope.get(1) === "connect.admitStart") {
      const { starts, transit } = this.port;
      const params = envelope.get(3)!;
      const allowed = !signal.aborted && !envelope.has(5) && starts && (transit
        ? await transit.reverse(session, starts, params, signal)
        : starts.accept(session, decodeValue(voiceStart, params)));
      deliver(2, fields(allowed === true));
      return true;
    }
    if (!originates(envelope.get(5))) return false;
    if (await this.port.transit?.handle(frame, signal, session, envelope)) return true;
    if (this.active >= maxActive) {
      deliver(3, encodeWireError({ code: E.ERR_OVERLOADED_BUSY, retryable: true }));
      return true;
    }
    this.active++;
    let selection: ConnectFeed | undefined;
    let reply = deliver;
    try {
      const method = envelope.get(1);
      const route = decodeValue(routeSchema, envelope.get(5)!);
      const relayed = route.path.length === 3;
      const version = relayed ? Pwf3ConnectVersion.phoneRelay : connectCallVersion(method, envelope.get(3));
      const principal = this.admit(session, route);
      if (relayed) {
        const checked = typeof method === "string" && decodeNativeRequest(session, "incoming", method, envelope.get(3)!, envelope.get(5));
        if (!checked || !checked.ok || checked.value.connect !== "owner" || !principal || (principal.grants() & 3n) !== 3n) {
          throw refusal(E.ERR_PEER_OFFLINE);
        }
        if (method === "connect.phoneGrant") {
          reply(2, fields(tuple(Number(principal.grants()))));
          return true;
        }
      }
      if (!principal || !version || connectVersion(session) < version) throw refusal(E.ERR_SCOPE_DENIED);
      if (relayed) {
        reply = (type, payload) => {
          if ((principal.grants() & route.effectiveScopeMask) === route.effectiveScopeMask) deliver(type, payload);
          else {
            // A command may already have committed when the grant was withdrawn.
            const code = method === "command.dispatch" ? E.ERR_PEER_DISCONNECTED : E.ERR_PEER_OFFLINE;
            deliver(3, encodeWireError({ code, retryable: wireRetryable[code] }));
          }
        };
      }
      const caller: ConnectCaller = {
        // CONNECT 29's single authenticated gateway attests its explicit
        // device policy. The owner independently checks its live link rights.
        settingsAllowed: () => !relayed && connectVersion(session) >= Pwf3ConnectVersion.threadSettings && principal.grants() === 15n,
        settingsWritable: () => !relayed && !session.signal.aborted && connectVersion(session) >= Pwf3ConnectVersion.threadSettings
          && (BigInt(this.port.grant(session)) & session.receiveScopes & session.peerReceiveScopes & 7n) === 7n,
        owner: session.localId, origin: principal.gateway,
        bindStart: ref => {
          if (!this.port.starts || ref.gateway !== principal.gateway || "phone:" + ref.device !== principal.caller) throw refusal(E.ERR_SCOPE_DENIED);
          return this.port.starts.bind(ref, session.localId, () => {
            if (signal.aborted || !caller.allows(15n)) throw refusal(E.ERR_SCOPE_DENIED);
          });
        },
        // Another gateway cannot read or occupy this one's receipts, even
        // when it attests the same phone.
        receipts: principal.caller + "@" + principal.gateway,
        // ProductionPolicy pushes link narrowing to every live session. The
        // grant itself is read again here, on each step that uses it.
        allows: mask => (principal.grants() & mask) === mask,
      };
      if (method === "connect.checkStart") {
        reply(2, fields(record(envelope.get(3)).get(1) === session.localId && caller.allows(15n)));
        return true;
      }
      if (method === "collection.read") return await this.read(frame, envelope, signal, session, caller, relayed);
      if (method === "connect.settings") {
        if (relayed) throw refusal(E.ERR_SCOPE_DENIED);
        reply(2, fields(await readConnectThreadSettings(this.port.threads, envelope.get(3)!, caller, signal)));
        return true;
      }
      if (viewerService(method, envelope.get(3)) && typeof method === "string") {
        const operations = this.port.operations?.();
        if (!operations) throw refusal(E.ERR_PROFILE_UNSUPPORTED);
        const result = await operations.request(session, caller, method, envelope.get(3)!, envelope.get(5), signal,
          Number(envelope.get(2)), imageDestination(this.port.threads, signal), () => this.port.decides(session));
        reply(2, fields(result));
        return true;
      }
      if (isResourceMethod(method)) {
        const resources = this.port.resources?.();
        if (!resources) throw refusal(E.ERR_PROFILE_UNSUPPORTED);
        reply(2, fields(await resources.phoneRequest(session, caller, method, envelope.get(3)!, envelope.get(5), signal,
          imageDestination(this.port.threads, signal))));
        return true;
      }
      if (method === "connect.placement") {
        reply(2, fields(await placementReply(this.port.threads.placement?.read, caller, signal)));
        return true;
      }
      if (method === "connect.image") {
        const params = envelope.get(3)!, reads = readsConnectFile(params);
        if (reads ? !this.pictures : !this.images) throw refusal(E.ERR_SCOPE_DENIED);
        reply(2, fields(reads ? await readConnectPicture(this.port.threads, this.pictures!, params, caller, signal)
          : await this.images!.call(params, caller, imageDestination(this.port.threads, signal))));
        return true;
      }
      if (method === "connect.inbox") {
        if (!this.inbox) throw refusal(E.ERR_SCOPE_DENIED);
        reply(2, fields(await this.inbox.call(envelope.get(3)!, { ...caller, decides: () => !relayed && this.port.decides(session) }, signal)));
        return true;
      }
      const args = record(envelope.get(3));

      if (method === "thread.history" || method === "thread.window") {
        if (!caller.allows(3n)) throw refusal(E.ERR_SCOPE_DENIED);
        const target = record(args.get(1));
        const feed = selection = this.feed(session, principal.caller, [String(target.get(2)), String(target.get(1))]);
        if (method === "thread.window") {
          await readPhoneWindow(this.port.threads, args, feed, caller, session, signal, page => reply(2, fields(page)));
        } else {
          await readConnectHistory(this.port.threads, args, feed, caller, signal, page => reply(2, fields(page)), this.pictures);
        }
      } else if (method === "command.dispatch" || method === "command.receipt") {
        const answer = await viewerCommand({ ingress: "delegated", threads: this.port.threads,
          actions: this.actions, images: this.images, resources: this.port.resources?.() },
          caller, session, signal, method, args);
        if (answer.refused) {
          const { code, message } = answer.refused;
          reply(3, encodeWireError({ code, retryable: wireRetryable[code], ...(message && { message }) }));
        } else reply(2, fields(answer.receipt));
      } else throw refusal(E.ERR_SCOPE_DENIED);
    } catch (error) {
      selection?.abandon(signal);
      const code = refusalCode(error);
      reply(3, encodeWireError({ code, retryable: wireRetryable[code], ...((error instanceof ImageRefusal || error instanceof InboxRefusal || error instanceof ConnectSettingsRefusal) && { message: error.message }) }));
    } finally {
      this.active--;
    }
    return true;
  }

  /** What a gateway's dashboard counts here, as its phones may read it. */
  waiting(session: Session, index: Inventory) {
    return this.inbox?.summary(index, this.port.decides(session));
  }

  // The admitted principal replaces the route. From here the read is the one
  // a phone paired with this computer makes.
  private read(frame: Pwf3Frame, envelope: ReturnType<typeof body>, signal: AbortSignal, session: Session, caller: ConnectCaller, relayed: boolean) {
    const direct = new Map(envelope);
    direct.delete(5);
    const rpc = new CollectionRpc(() => { throw new Error("Incoming phone read"); }, () => relayed && caller.allows(3n) ? 3 : 0);
    return rpc.handle(session, { ...frame, payload: encodeCbor(direct) }, signal, async (request, abort, page) => {
      if (!caller.allows(3n)) return failure(E.ERR_SCOPE_DENIED);
      if (relayed && connectOwnerRead(request)) {
        const index = await this.port.threads.index(abort);
        if (!caller.allows(3n)) return failure(E.ERR_PEER_OFFLINE);
        return this.summaries.read(caller.receipts + "/" + session.sessionBindingId!.toString("hex"), request,
          { ...deniedSources, [Id.THREAD_LIST]: () => ownerSummaries(index) });
      }
      if (request.collection_id === Id.PROJECT_DIRS) return this.actions.projects(caller, request, abort, page);
      if (request.collection_id === Id.THREAD_TODOS) return this.actions.todos(caller, request, abort, page);
      return relayed ? failure(E.ERR_PEER_OFFLINE) : this.actions.review(caller, request, abort, page);
    });
  }

  private async subscribe(frame: Pwf3Frame, signal: AbortSignal, session: Session) {
    if (frame.frameType !== Pwf3FrameType.EventStream.SUB_OPEN) return false;
    const params = eventFields(frame);
    if (!originates(params.get(5))) return false;
    const refuse = (code: E) => {
      if (!signal.aborted) session.send(subscriptionReset(Number(params.get(1)), code));
      return true;
    };
    const principal = this.admit(session, decodeValue(routeSchema, params.get(5)!));
    if (principal?.relayed) return refuse(E.ERR_SCOPE_DENIED);
    if (principal && (params.get(2) === "terminal" || params.get(2) === "git")) {
      const required = params.get(2) === "git" ? phoneGit : phoneTerminal;
      if ((principal.grants() & required) !== required) return refuse(E.ERR_SCOPE_DENIED);
      const operations = this.port.operations?.();
      if (!operations) return refuse(E.ERR_PROFILE_UNSUPPORTED);
      return operations.subscribe(frame, signal, session, principal.caller + "@" + session.peer);
    }
    if (!principal || params.get(2) !== "thread" || (principal.grants() & 3n) !== 3n) return refuse(E.ERR_SCOPE_DENIED);
    const thread = record(params.get(3));
    const key = JSON.stringify([principal.caller, String(thread.get(2)), String(thread.get(1))]);
    // Only an authorized history read installs a feed. A missing one asks
    // the phone to read again, which repeats the target check.
    const feed = this.feeds.get(session)?.get(key);
    if (!feed) return refuse(E.ERR_CURSOR_EXPIRED);
    await feed.server.handle(frame, signal, session);
    return true;
  }

  /** Coalesce owner changes. Phones reread one page per reset. */
  invalidate(backend?: string, threadId?: string) {
    if (!this.feeds.size) return;
    if (backend && threadId && this.changed.size < 64) this.changed.add(JSON.stringify([backend, threadId]));
    else this.all = true;
    this.pending ??= setTimeout(() => {
      this.pending = undefined;
      const { all } = this;
      const changed = new Set(this.changed);
      this.changed.clear();
      this.all = false;
      this.readers.invalidate(all ? undefined : changed);
    }, 300).unref();
  }

  /** Owner policy or a link grant changed. Drop feeds that lost authority. */
  refresh() {
    for (const [session, feeds] of this.feeds) {
      for (const feed of feeds.values()) feed.server.refresh();
      const grants = BigInt(this.port.grant(session)) & session.receiveScopes & session.peerReceiveScopes;
      if ((grants & 3n) === 3n) continue;
      // Restored access starts a new lifetime, without old page anchors.
      for (const feed of feeds.values()) feed.close(E.ERR_SCOPE_DENIED);
      feeds.clear();
    }
  }

  dispose() {
    clearTimeout(this.pending);
    this.stopLive?.();
    this.images?.dispose();
    this.pictures?.dispose();
    for (const feeds of this.feeds.values()) for (const feed of feeds.values()) feed.close();
    this.feeds.clear();
  }
}
