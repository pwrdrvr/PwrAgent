import { createHash } from "node:crypto";
import { Pwf3CollectionId as Id, Pwf3ConnectVersion, Pwf3FrameType, Pwf3ProfileId, WireErrorCode as E, wireRetryable } from "@pwragent/shared/contracts/pwf3";
import { dashboardRemoteSlots } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { ConnectCatalog } from "./connect-catalog";
import { phoneRouteVersion } from "@pwragent/shared/contracts/pwf3-phone";
import { inventoryScope, project, threadRow, withInbox } from "./connect-inventory";
import { encodeCbor, failure } from "@pwragent/federation/pwf3/cbor";
import { encodeWireError } from "@pwragent/federation/pwf3/codec";
import { CollectionRpc } from "@pwragent/federation/pwf3-navigation/rpc";
import { ConnectActions, deniedSources, type ConnectActionsPort } from "./connect-actions";
import { viewerCommand } from "./viewer-command";
import { ConnectSettingsRefusal, readConnectThreadSettings } from "./connect-thread-settings";
import { ConnectDashboard, type DashboardGateway } from "./connect-dashboard";
import { DashboardStreams } from "./connect-dashboard-streams";
import { ConnectFeed, ConnectReaders } from "./connect-feed";
import { readPhoneWindow } from "./connect-window";
import { ConnectImages, ImageRefusal } from "./connect-images";
import { ConnectInbox, InboxRefusal } from "./connect-inbox";
import { ConnectPictures } from "./connect-pictures";
import { ConnectLinks, type ConnectLinksPort } from "./connect-links";
import { viewerService, type ConnectOperations } from "./connect-operations";
import { ConnectRelay } from "./connect-relay";
import { ConnectVoice, type ConnectVoicePort } from "./connect-voice";
import { phoneReach } from "./connect-voice-reach";
import { imageDestination, readConnectHistory, readConnectPicture, readsConnectFile, refusalCode, type ConnectCaller, type ConnectThreadOwner } from "./connect-threads";
import { body, record, string, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { connectCallVersion, isResourceMethod } from "@pwragent/shared/contracts/pwf3-registry";
import { connectInboxVersion } from "@pwragent/federation/pwf3-transport/connect-route";
import { fields, type Options, type Session } from "@pwragent/federation/pwf3-transport/session";
import { findLocalNavigationThread, type NavigationQueryIndex as Inventory } from "@pwragent/owner-core/navigation-query-projection";
import { createCollectionService, MAX_PWF3_PROJECTION_BYTES, projectCollection } from "../app-server/pwf3-collection-service";

interface Owner extends ConnectThreadOwner, ConnectActionsPort {
  settingsAllowed?(session: Session): boolean;
  ownerName?(): string;
  gateway?: DashboardGateway & { candidates?(): ReadonlyMap<string, string | undefined> };
  starts?: import("./connect-start-admission").ConnectStartAdmissions;
  operations?(): ConnectOperations | undefined;
  links?: ConnectLinksPort;
  resources?(): import("./pwf3-resource-rpc").ResourceRpc | undefined;
  voice?: ConnectVoicePort;
}

export class ConnectReads {
  private readonly projections = new WeakMap<object, ReturnType<typeof project>>();
  private readonly collections = createCollectionService();
  private readonly rpc = new CollectionRpc(() => { throw new Error("Owner cannot initiate viewer requests"); });
  private readonly feeds = new Map<Session, ConnectFeed>();
  private readonly readers = new ConnectReaders();
  private readonly actions: ConnectActions;
  private readonly settingsPolicy = new WeakMap<Session, boolean>();
  private sequence = 1n;
  private busy = 0;

  private readonly aggregate?: DashboardStreams;
  private readonly relay?: ConnectRelay;
  private readonly catalog?: ConnectCatalog;
  private readonly links?: ConnectLinks;
  private readonly images?: ConnectImages;
  private readonly pictures?: ConnectPictures;
  private readonly inbox?: ConnectInbox;
  private readonly stopLive?: () => void;
  private readonly voice?: ConnectVoice;

  get historyWindow() { return !!this.owner.windows; }
  get services() { return !!this.owner.resources?.(); }

  constructor(private readonly owner: Owner) {
    const { gateway } = owner;
    this.actions = new ConnectActions(owner, (backend, threadId) =>
      this.invalidate(backend && threadId ? new Set([JSON.stringify([backend, threadId])]) : undefined));
    if (gateway?.candidates && gateway.discover && gateway.summaryReader && gateway.listed && gateway.threads) {
      this.catalog = new ConnectCatalog({
        local: () => gateway.local(), candidates: () => gateway.candidates!(),
        dashboard(phone) {
          const direct = gateway.dashboard ? gateway.dashboard(phone)?.owners : gateway.owners(phone);
          if (direct && !direct.has(gateway.local())) return new Set([...direct.keys()].slice(0, dashboardRemoteSlots));
        },
        discover: (phone, id, incomplete, picker) => gateway.discover!(phone, id, incomplete, picker),
        summaryReader: (phone, id) => gateway.summaryReader!(phone, id),
        threads: (phone, id) => gateway.threads!(phone, id),
      });
    }
    if (gateway?.threads) this.relay = new ConnectRelay({
      admit: (phone, owner) => this.catalog?.admit(phone, owner),
      listed: gateway.listed, local: () => gateway.local(), threads: (phone, target) => gateway.threads!(phone, target), resources: () => owner.resources?.(),
      operations: () => owner.operations?.(),
      settingsAllowed: session => owner.settingsAllowed?.(session) === true,
    });
    this.stopLive = owner.live?.follow(this.readers);
    if (owner.images) this.images = new ConnectImages(owner.images);
    if (owner.pictures) this.pictures = new ConnectPictures(owner.pictures);
    if (owner.inbox && owner.todos) this.inbox = new ConnectInbox(owner.inbox, owner.todos, signal => this.inventory(signal));
    if (owner.links) this.links = new ConnectLinks(owner.links);
    const { inbox, relay } = this;
    if (owner.voice && gateway && inbox && relay) {
      this.voice = new ConnectVoice(owner.voice, (session, mergeCompatible) => phoneReach({
        session, mergeCompatible, gateway, inbox, relay, starts: owner.starts, actions: this.actions, caller: this.caller, name: () => owner.ownerName?.() ?? "This computer",
        placement: owner.placement,
        localCommand: async (phone, method, params, signal, budget) => {
          const operations = this.owner.operations?.();
          if (!operations) throw new Error("Owner unavailable");
          return operations.request(phone, this.caller(phone), method, params, undefined, signal, budget, imageDestination(this.owner, signal));
        },
      }));
    }
    if (owner.gateway) this.aggregate = new DashboardStreams(new ConnectDashboard(owner.gateway, async (session, cursor, signal, knownRev) => {
      const index = await this.inventory(signal);
      return this.collections.read("local:" + session.peer, {
        collection_id: Id.THREAD_LIST, scope_params: inventoryScope, cursor, page_limit: 50, known_rev: knownRev,
      }, { ...deniedSources, [Id.THREAD_LIST]: () => {
        const snapshot = this.dashboard(index, session);
        return (session.profiles?.get(13) ?? 0) >= connectInboxVersion && this.inbox
          ? withInbox(snapshot, this.inbox.summary(index, true)) : snapshot;
      } });
    }));
  }

  private async inventory(signal: AbortSignal) {
    const index = await this.owner.index(signal);
    signal.throwIfAborted();
    return index;
  }

  private readonly caller = (session: Session): ConnectCaller => ({
    settingsAllowed: () => !session.signal.aborted && this.owner.settingsAllowed?.(session) === true,
    settingsWritable: () => !session.signal.aborted && (session.scopes & 15n) === 15n && this.owner.settingsAllowed?.(session) === true,
    owner: session.localId, origin: session.peer, receipts: `phone:${session.peer}`,
    allows(mask) {
      session.refresh();
      // Closing a session retires the authority of delayed callbacks too.
      // Its last negotiated mask remains available for diagnostics.
      return !session.signal.aborted && !!session.peer && (session.scopes & mask) === mask;
    },
  });

  private dashboard(index: Inventory, session: Session) {
    let value = this.projections.get(index);
    if (!value) {
      value = project(index, this.sequence);
      if (value.backingBytes <= MAX_PWF3_PROJECTION_BYTES) this.projections.set(index, value);
    }
    // Keep one row projection across versions and renames. Bind the small
    // metadata overlay to the revision used for cursors and known-rev reads.
    if ((session.profiles?.get(1) ?? 0) < 3 || !this.owner.ownerName) return value;
    const metadata = tuple(index.coverage?.state ?? "complete", this.owner.ownerName());
    const revision = createHash("sha256").update(value.revision).update(encodeCbor(metadata)).digest();
    return { ...value, metadata, revision };
  }

  invalidateOwnerName() {
    this.aggregate?.invalidate();
    for (const [session, events] of this.feeds) {
      if (!events.thread && (session.profiles?.get(1) ?? 0) >= 3) events.log.rotate();
    }
  }

  invalidate(changed?: ReadonlySet<string>) {
    this.aggregate?.invalidate();
    this.sequence++;
    for (const [session, events] of this.feeds) {
      const thread = events.thread;
      if (thread && changed && !changed.has(thread)) continue;
      session.refresh();
      events.log.rotate();
    }
  }

  invalidateLabels() {
    this.catalog?.refresh(this.feeds.keys());
    this.aggregate?.relabel();
  }
  invalidateRemote(owner: string) { this.aggregate?.invalidate(owner); }
  refreshDashboard() {
    this.catalog?.refresh(this.feeds.keys());
    this.relay?.refresh();
    this.aggregate?.refresh();
  }
  refreshSettingsPolicy() {
    for (const session of this.feeds.keys()) {
      const allowed = this.owner.settingsAllowed?.(session) === true;
      // The policy has no grant bit. Retire the phone session when consent
      // narrows so forwarded in-flight calls lose their live authority too.
      if (this.settingsPolicy.get(session) && !allowed) session.close();
      else if (this.settingsPolicy.get(session) !== allowed) this.feeds.get(session)?.log.rotate();
      this.settingsPolicy.set(session, allowed);
    }
  }
  dispose() {
    this.catalog?.invalidate();
    this.aggregate?.dispose();
    this.links?.dispose();
    this.stopLive?.();
    for (const feed of this.feeds.values()) feed.close();
    this.feeds.clear();
    this.voice?.dispose();
    this.images?.dispose();
    this.pictures?.dispose();
  }

  closed = (session: Session) => {
    this.catalog?.close(session);
    this.feeds.get(session)?.close();
    this.feeds.delete(session);
    this.relay?.closed(session);
    this.aggregate?.closed(session);
  };

  handle: Options["handle"] = async (frame, signal, session) => {
    const { streamId } = frame;
    const refuse = (code: E, message?: string) => {
      if (!signal.aborted) session.send({ lane: 2, flags: 0, streamId, frameType: 3,
        payload: encodeWireError({ code, retryable: wireRetryable[code], ...(message ? { message } : {}) }) });
    };
    if (frame.lane === 4) {
      const operations = this.owner.operations?.();
      if (!operations) return session.close();
      return operations.bytes(session, frame);
    }
    if (frame.lane === 5) {
      const resources = this.owner.resources?.();
      if (!resources) return session.close();
      return resources.phoneBytes(session, frame, signal);
    }
    const envelope = body(frame.payload);
    let feed = this.feeds.get(session);
    if (!feed) {
      feed = new ConnectFeed(session, undefined, this.readers);
      this.feeds.set(session, feed);
      this.settingsPolicy.set(session, this.owner.settingsAllowed?.(session) === true);
    }
    if (frame.lane === 3) {
      if (this.aggregate && !envelope.has(5) && frame.frameType === Pwf3FrameType.EventStream.SUB_OPEN
        && envelope.get(2) === "dashboard") {
        return this.aggregate.open(frame, signal, session, feed.server);
      }
      if (envelope.has(5) && this.relay && frame.frameType === Pwf3FrameType.EventStream.SUB_OPEN) {
        return this.relay.open(frame, signal, session);
      }
      if (!envelope.has(5) && (envelope.get(2) === "terminal" || envelope.get(2) === "git") && frame.frameType === Pwf3FrameType.EventStream.SUB_OPEN) {
        const operations = this.owner.operations?.();
        if (operations) {
          await operations.subscribe(frame, signal, session, this.caller(session).receipts);
          return;
        }
      }
      if (envelope.has(5) || !await feed.server.handle(frame, signal, session)) session.close();
      return;
    }
    // A direct device pin never authorizes a caller of its own choosing.
    // The relay rebuilds every route from this session's verified identity.
    if (envelope.has(5)) return this.relay ? this.relay.handle(frame, signal, session) : refuse(E.ERR_SCOPE_DENIED);
    const method = envelope.get(1);
    // A page keeps one call waiting. It must not use up a slot for reads.
    if (method === "connect.link" && this.links) return this.links.handle(frame, signal, session);
    if (method === "connect.voice" && this.voice) return this.voice.handle(frame, signal, session);
    const service = viewerService(method, envelope.get(3));
    if (!service && method !== "collection.read" && method !== "thread.history" && method !== "thread.window" && method !== "connect.computers"
      && method !== "command.dispatch" && method !== "command.receipt"
      && method !== "connect.settings" && !(method === "connect.image" && (this.images || this.pictures))
      && !isResourceMethod(method) && !(method === "connect.inbox" && this.inbox)) return refuse(E.ERR_SCOPE_DENIED);
    if (this.busy >= 8) return refuse(E.ERR_OVERLOADED_BUSY);
    this.busy++;
    try {
      if (method === "connect.computers") {
        if ((session.profiles?.get(Pwf3ProfileId.CONNECT) ?? 0) < Pwf3ConnectVersion.computers) return refuse(E.ERR_PROFILE_UNSUPPORTED);
        const page = await this.catalog?.read(session, record(envelope.get(3)), signal).catch(() => undefined);
        if (!page) return refuse(E.ERR_PEER_OFFLINE);
        if (!signal.aborted) session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(page) });
        return;
      }
      const caller = this.caller(session);
      if (method === "connect.settings") {
        if (!session.authenticatedConnectIngress || (session.profiles?.get(Pwf3ProfileId.CONNECT) ?? 0) < Pwf3ConnectVersion.threadSettings) {
          return refuse(E.ERR_PROFILE_UNSUPPORTED);
        }
        const result = await readConnectThreadSettings(this.owner, envelope.get(3)!, caller, signal);
        if (!signal.aborted) session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(result) });
        return;
      }
      if (service && typeof method === "string") {
        const operations = this.owner.operations?.();
        if (!operations) return refuse(E.ERR_PROFILE_UNSUPPORTED);
        const result = await operations.request(session, caller, method, envelope.get(3)!, undefined, signal,
          Number(envelope.get(2)), imageDestination(this.owner, signal));
        if (!signal.aborted) session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(result) });
        return;
      }
      if (isResourceMethod(method)) {
        // The same restricted subset as a delegated call, even for a
        // gateway-local owner. A desktop resource type is not phone access.
        if (!connectCallVersion(method, envelope.get(3)!)) return refuse(E.ERR_SCOPE_DENIED);
        const resources = this.owner.resources?.();
        if (!resources) return refuse(E.ERR_PROFILE_UNSUPPORTED);
        const reply = await resources.phoneRequest(session, caller, method, envelope.get(3)!, undefined,
          signal, imageDestination(this.owner, signal));
        if (!signal.aborted) session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(reply) });
        return;
      }
      if (method === "thread.window") {
        if (!session.authenticatedConnectIngress) return refuse(E.ERR_SCOPE_DENIED);
        return await readPhoneWindow(this.owner, envelope.get(3)!, feed, caller, session, signal, page => {
          session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(page) });
        });
      }
      if (await this.rpc.handle(session, frame, signal, async (request, abort, page) => {
        const scope = request.scope_params;

        // Connect v5 launch targets (sanitized projects + Scratch + selectable backends).
        // CollectionRpc normalizes `tuple("roots")` to `null`.
        if (request.collection_id === Id.PROJECT_DIRS) {
          if ((scope !== null && !(scope instanceof Map && scope.get(1) === "roots"))
            || (session.scopes & 3n) !== 3n || (session.profiles?.get(1) ?? 0) < 5) {
            return failure(E.ERR_SCOPE_DENIED);
          }
          return this.actions.projects(caller, request, abort, page);
        }

        if (!(scope instanceof Map)) return failure(E.ERR_SCOPE_DENIED);

        // Connect v5 open To-do cards (global feed or single thread).
        // CollectionRpc unwraps `tuple("thread", threadKey)` to `threadKey`.
        if (request.collection_id === Id.THREAD_TODOS) {
          const feed = scope.get(1) === "feed" ? scope.get(2) : undefined;
          const required = feed === "connect-factory-board" ? Pwf3ConnectVersion.factoryBoard
            : feed === "connect-factory" || feed === "connect-dreaming" ? Pwf3ConnectVersion.factoryFeed : 0;
          if ((session.scopes & 3n) !== 3n || (session.profiles?.get(1) ?? 0) < 5
            || (required && (!session.authenticatedConnectIngress || (session.profiles?.get(13) ?? 0) < required))
            || (session.profiles?.get(3) ?? 0) < 1) {
            return failure(E.ERR_SCOPE_DENIED);
          }
          return this.actions.todos(caller, request, abort, page);
        }

        if (request.collection_id !== Id.THREAD_LIST) return failure(E.ERR_SCOPE_DENIED);
        if (scope.get(1) === "gateway") {
          if (!this.aggregate) return failure(E.ERR_SCOPE_DENIED);
          return this.aggregate.read(session, request, abort, page);
        }
        const exact = scope.get(1) === "exact" && (scope.get(2) === "summary" || scope.get(2) === "compact");
        if (!exact && !encodeCbor(scope).equals(encodeCbor(inventoryScope))) return failure(E.ERR_SCOPE_DENIED);
        if (exact && scope.has(4)) {
          if (!session.peer?.startsWith("device-") || (session.profiles?.get(1) ?? 0) < 4) return failure(E.ERR_SCOPE_DENIED);
          return this.actions.review(caller, request, abort, page);
        }
        // A one-shot selection must not invalidate the active list or transcript.
        const cursor = exact ? undefined : feed.select();
        const index = await this.inventory(abort);
        let snapshot: ReturnType<typeof project>;
        if (exact) {
          const key = record(scope.get(3));
          const thread = findLocalNavigationThread(index, string(key.get(2)), string(key.get(1)));
          if (!thread) return failure(E.ERR_SCOPE_DENIED);
          const row = threadRow(thread, index, index.evaluatedAt ?? Date.now(), scope.get(2) === "compact" ? "compact" : "exact");
          snapshot = projectCollection([row], this.sequence);
        } else snapshot = this.dashboard(index, session);
        session.refresh();
        abort.throwIfAborted();
        return this.collections.read("connect:" + session.peer, request, {
          ...deniedSources, [Id.THREAD_LIST]: () => ({
            ...snapshot, ...(cursor ?? { epoch: Buffer.from(snapshot.revision).readBigUInt64BE(), seq: 0n }),
          }),
        }, page, true);
      })) return;
      if (method === "connect.image") {
        const params = envelope.get(3)!, reads = readsConnectFile(params);
        if (reads ? !this.pictures : !this.images) return refuse(E.ERR_SCOPE_DENIED);
        const reply = reads ? await readConnectPicture(this.owner, this.pictures!, params, caller, signal)
          : await this.images!.call(params, caller, imageDestination(this.owner, signal));
        if (!signal.aborted) session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(reply) });
        return;
      }
      if (method === "connect.inbox") {
        // Select the compatibility adapter at the authenticated ingress.
        // A current route must not let the sender opt out of durable receipts.
        if (record(envelope.get(3)).get(1) === "decide"
          && phoneRouteVersion(session.features, session.profiles) >= Pwf3ConnectVersion.viewer) {
          return refuse(E.ERR_PROFILE_UNSUPPORTED);
        }
        const reply = await this.inbox!.call(envelope.get(3)!, { ...caller, decides: () => true }, signal);
        if (!signal.aborted) session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(reply) });
        return;
      }
      const args = record(envelope.get(3));
      if (method === "command.dispatch" || method === "command.receipt") {
        const answer = await viewerCommand({ ingress: "paired", threads: this.owner, actions: this.actions,
          images: this.images, resources: this.owner.resources?.() },
          caller, session, signal, method, args);
        if (answer.refused) return refuse(answer.refused.code, answer.refused.message);
        if (!signal.aborted) session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(answer.receipt) });
        return;
      }
      await readConnectHistory(this.owner, args, feed, caller, signal, page => {
        session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(page) });
      }, this.pictures);
    } catch (error) {
      feed.abandon(signal);
      refuse(refusalCode(error), error instanceof ImageRefusal || error instanceof InboxRefusal || error instanceof ConnectSettingsRefusal ? error.message : undefined);
    } finally {
      this.busy--;
    }
  };
}
