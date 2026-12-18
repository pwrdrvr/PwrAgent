import { createHash, type Hash } from "node:crypto";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import type { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import { ReplayLog } from "@pwragent/federation/pwf3-transport/replay-log";
import { openParams } from "@pwragent/federation/pwf3-transport/subscriptions";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { Pwf3CollectionId as Id, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type {
  collections, collectionResponse, Lookup, Receipt, ReplayCursor, ThreadKey,
} from "@pwragent/shared/contracts/pwf3-registry";
import type { Infer } from "@pwragent/shared/contracts/pwf3-schema";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { QueryResult } from "../app-server/pwf3-domain-dispatch";
import { historySegments, type HistoryWindow } from "../app-server/pwf3-history-projection";
import { getMainLogger } from "../log";
import type { FederationPtyExitParams } from "./federation-pty-service";

type Collection = typeof Id.THREAD_LIST | typeof Id.PROJECT_DIRS | typeof Id.THREAD_TODOS;
type CollectionScope<K extends Collection> = {
  collectionId: K;
  scope: Infer<(typeof collections)[K]["scope"]>;
  pageLimit?: number;
  cursor?: Uint8Array;
  anchor?: K extends typeof Id.THREAD_LIST ? ThreadKey : string;
};
type Page<K extends Collection> = Infer<ReturnType<typeof collectionResponse<Infer<(typeof collections)[K]["item"]>>>>;
type Terminal = { sessionId: string; lease: string };
type Research = QueryResult<"research.readItem">;
type Target =
  | { topic: "thread"; scope: ThreadKey }
  | { topic: "collection"; scope: CollectionScope<Collection> }
  | { topic: "research"; scope: { runId: string } }
  | { topic: "terminal"; scope: Terminal }
  | { topic: "command"; scope: Lookup };

interface Options {
  owner: string;
  server: Pick<NativeSubscriptionServer, "register">;
  // Optional owner bus. The index below visits only viewers that registered
  // the specific projection changed by an owner-local notification.
  registry?: Pick<DesktopBackendRegistry, "onEvent">;
  // Include exact interest, thread visibility, caller namespace and live leases.
  authorized: (viewer: string, target: Target) => boolean;
}

function key(viewer: string, target: Target) {
  const { topic, scope } = target;
  if (topic === "thread") {
    return JSON.stringify([viewer, topic, scope.backend, scope.threadId]);
  }
  const encoded = openParams({ subId: 0, topic, scope, resume: { epoch: 0n, seq: 0n } });
  return JSON.stringify([viewer, topic, encodeCbor(encoded.get(3)!).toString("base64")]);
}

// Register interest at the producer. There is no traversal of connections,
// threads or even other projections of the same collection on publication.
export function createDesktopEventPublisher({ owner, server, authorized, registry }: Options) {
  type Feed = { close(): void; emit(value: unknown): void };
  const feeds = new Map<string, Feed>();
  const liveStreams = new Set<() => void>();
  let disposed = false;

  const interests = new Map<string, Map<string, Set<Feed>>>();
  function index(topic: string, viewer: string, feed: Feed) {
    let viewers = interests.get(topic);
    if (!viewers) interests.set(topic, viewers = new Map());
    let bucket = viewers.get(viewer);
    if (!bucket) viewers.set(viewer, bucket = new Set());
    bucket.add(feed);
    return () => {
      bucket.delete(feed);
      if (!bucket.size) viewers.delete(viewer);
      if (!viewers.size) interests.delete(topic);
    };
  }
  function threadKey(domain: string, t: ThreadKey) {
    return JSON.stringify([domain, t.backend, t.threadId]);
  }
  function dependency(target: Target) {
    if (target.topic === "thread") return threadKey("thread", target.scope);
    if (target.topic !== "collection") return;
    const { collectionId, scope } = target.scope;
    if (collectionId === Id.THREAD_TODOS && scope.kind === "thread") return threadKey("todo", scope.thread);
    if (collectionId === Id.THREAD_LIST && scope.kind === "exact") return threadKey("row", scope.selector);
    if (collectionId === Id.PROJECT_DIRS && scope.kind === "roots") return "roots";
  }

  function install<T>(viewer: string, interest: Target, signal: AbortSignal,
    source: Pick<ReplayLog<unknown, unknown>, "current" | "follow">, emit: (value: T) => void) {
    signal.throwIfAborted();
    if (disposed) throw new Error("Desktop publisher is closed");
    const target = structuredClone(interest);
    if (!viewer || viewer === owner || !authorized(viewer, target)) throw new CommandError(E.ERR_SCOPE_DENIED);
    const id = key(viewer, target);
    if (feeds.has(id)) throw new Error("Duplicate desktop subscription");
    const unregister = server.register(viewer, { ...target, owner }, {
      get current() { return source.current; },
      follow(after, abort, ack, deliver, expired) {
        if (disposed || abort.aborted || !authorized(viewer, target)) return expired(source.current);
        const end = () => expired(source.current);
        liveStreams.add(end);
        abort.addEventListener("abort", () => liveStreams.delete(end), { once: true });
        return source.follow(after, abort, ack, update => {
          if (!authorized(viewer, target)) return close();
          return deliver(update);
        }, expired);
      },
    });
    const topic = dependency(target);
    function close() {
      if (feeds.get(id)?.close !== close) return;
      signal.removeEventListener("abort", close);
      if (unindex) unindex();
      feeds.delete(id);
      unregister();
    }
    const feed: Feed = { close, emit(value) {
      if (feeds.get(id) !== feed) return;
      try {
        if (!authorized(viewer, target)) return close();
        emit(value as T);
      } catch (error) {
        // A failed projection cannot leave a replayable gap.
        close();
        throw error;
      }
    } };
    feeds.set(id, feed);
    const unindex = topic && index(topic, viewer, feed);
    signal.addEventListener("abort", close, { once: true });
    return { close, cursor: () => source.current };
  }

  type Change = AgentEvent | HistoryWindow["turns"][number] | "operator" | "notifications" | "thread";
  function thread(viewer: string, scope: ThreadKey, signal: AbortSignal) {
    const log = new ReplayLog<HistoryWindow["turns"][number], null>(null, () => null, 128);
    const offsets = new Map<string, number>();
    let active: string | undefined;
    let streamed: Hash | undefined;
    function reset() {
      offsets.clear();
      active = undefined;
      streamed = undefined;
      log.rotate();
    }
    return install<Change>(viewer, { topic: "thread", scope }, signal, log, change => {
      // These domains have no transcript payload. Expire only this view and
      // let its owner read refresh the corresponding sensitive snapshots.
      if (typeof change === "string") return log.rotate();
      if ("items" in change) {
        const { turnId, gapAfterOffset } = change;
        const items = historySegments(change.items);
        if (!items.length) log.append({ turnId, items: [], gapAfterOffset });
        for (const item of items) {
          log.append({ turnId, items: [item], ...(item === items.at(-1) && { gapAfterOffset }) });
        }
        return;
      }
      const { notification } = change;
      switch (notification.method) {
        case "turn/started": {
          const { turn } = notification.params;
          if (!turn || typeof turn !== "object" || !("id" in turn) || typeof turn.id !== "string") return reset();
          if (active === turn.id) return;
          active = turn.id;
          offsets.clear();
          streamed = createHash("sha256");
          log.append({ turnId: active, items: [] });
          return;
        }
        case "item/agentMessage/delta": {
          const { itemId, delta, turnId = active } = notification.params;
          if (typeof itemId !== "string" || typeof delta !== "string" || !turnId || turnId !== active) return reset();
          // History keeps the first segment at an offset. An empty segment
          // would shadow the next real text at that same byte position.
          if (!delta) return;
          streamed?.update(delta);
          const offset = offsets.get(itemId) ?? 0;
          offsets.set(itemId, offset + Buffer.byteLength(delta));
          for (const item of historySegments([{ itemId, offset, content: delta, role: "assistant", origin: "message" }])) {
            log.append({ turnId, items: [item] });
          }
          return;
        }
        case "turn/completed": {
          if (!notification.params.turnId) return reset();
          if (active && notification.params.turnId !== active) return;
          // A recovered answer has no canonical item ID here. If the text
          // differs, recover it from history instead of inventing an ID.
          const { turn } = notification.params;
          if (!turn || typeof turn !== "object" || !("output" in turn) || !Array.isArray(turn.output)) return reset();
          let final: Hash | undefined;
          for (const part of turn.output) {
            if (typeof part?.text !== "string") return reset();
            if (part.text) (final ??= createHash("sha256")).update(part.text);
          }
          if (final && (!streamed || !streamed.digest().equals(final.digest()))) return reset();
          offsets.clear();
          active = undefined;
          streamed = undefined;
          log.append({ turnId: notification.params.turnId, items: [] });
          return;
        }
        case "turn/failed":
        case "turn/cancelled":
          if (active && notification.params.turnId && notification.params.turnId !== active) return;
          return reset();
        case "thread/rewound":
          return reset();
        default:
          // Metadata and completed items require a snapshot, but the
          // current turn can continue without another start notification.
          log.rotate();
      }
    });
  }

  function publishThread(viewer: string, scope: ThreadKey, value: Change) {
    feeds.get(key(viewer, { topic: "thread", scope }))?.emit(value);
  }

  function agent(event: AgentEvent, viewer?: string) {
    if (event.federationLocalOnly || event.federationTarget) return;
    const { method, params } = event.notification;
    function notify(topic: string) {
      const viewers = interests.get(topic);
      if (!viewers) return;
      // Freeze the recipients before a projection can close or replace a feed.
      const recipients = viewer === undefined
        ? Array.from(viewers.values()).flatMap(bucket => [...bucket])
        : [...(viewers.get(viewer) ?? [])];
      for (const feed of recipients) {
        try {
          feed.emit(event);
        } catch (error) {
          if (viewer !== undefined) throw error;
          // The failed projection has closed. Keep the owner bus running
          // without logging viewer data or the underlying read error.
          getMainLogger("pwragent:pwf3").warn("Closed a failed desktop subscription", { method });
        }
      }
    }
    if (method === "navigation/directorySet/changed" || method === "navigation/directory/removed") {
      notify("roots");
      return;
    }
    if (!("threadId" in params) || typeof params.threadId !== "string"
      || ("federationTarget" in params && params.federationTarget)
      || ("backend" in params && params.backend && params.backend !== event.backend)) return;
    const t = { backend: event.backend, threadId: params.threadId };
    switch (method) {
      case "thread/todos/changed":
      case "thread/todoDetails/changed":
        return notify(threadKey("todo", t));
      case "navigation/thread/seen":
      case "thread/turnQueue/updated":
      case "thread/turnQueue/reordered":
        return notify(threadKey("row", t));
      case "thread/rewound":
      case "thread/operatorRequests/changed":
      case "thread/operatorRequestDetails/changed":
      case "thread/operatorQuestions/changed":
      case "turn/started":
      case "turn/completed":
      case "turn/failed":
      case "turn/cancelled":
      case "thread/name/updated":
      case "thread/status/changed":
      case "thread/archived":
      case "thread/reactions/updated":
        notify(threadKey("row", t));
        break;
      case "item/agentMessage/delta":
      case "item/transientMessage/updated":
      case "item/completed":
      case "agentNotifications/updated":
        break;
      default:
        return;
    }
    if (viewer !== undefined) publishThread(viewer, t, event);
    else notify(threadKey("thread", t));
  }
  const unsubscribe = registry?.onEvent(event => agent(event));

  return {
    thread,
    transcript(viewer: string, scope: ThreadKey, turn: HistoryWindow["turns"][number]) {
      publishThread(viewer, scope, turn);
    },
    changed(viewer: string, scope: ThreadKey, domain: "operator" | "notifications" | "thread") {
      publishThread(viewer, scope, domain);
    },
    agent(viewer: string, event: AgentEvent) {
      agent(event, viewer);
    },
    terminal(viewer: string, scope: Terminal, signal: AbortSignal) {
      const log = new ReplayLog<QueryResult<"pty.state">["typedState"], null>(null, () => null, 1);
      return install<FederationPtyExitParams>(viewer, { topic: "terminal", scope }, signal, log, ({ sessionId, exitCode }) =>
        log.append({ sessionId, state: "exit", ...(exitCode !== null && exitCode >= 0 ? { exitCode } : {}) }));
    },
    exit(viewer: string, lease: string, event: FederationPtyExitParams) {
      feeds.get(key(viewer, { topic: "terminal", scope: { sessionId: event.sessionId, lease } }))?.emit(event);
    },
    research(viewer: string, runId: string, signal: AbortSignal) {
      const log = new ReplayLog<Research, null>(null, () => null, 64);
      return install<Research>(viewer, { topic: "research", scope: { runId } }, signal, log, event => log.append(event));
    },
    researchItem(viewer: string, item: Research) {
      feeds.get(key(viewer, { topic: "research", scope: { runId: item.runId } }))?.emit(item);
    },
    // The same viewer-filtered projection supplies Lane 2 and each refresh.
    // Never accept a page from the event producer, which may see other rows.
    collection<K extends Collection>(viewer: string, scope: CollectionScope<K>, signal: AbortSignal,
      read: (viewer: string, request: CollectionScope<K>, snapshot: ReplayCursor) => Page<K>) {
      const projection = structuredClone(scope);
      const log = new ReplayLog<Page<K>, null>(null, () => null, 4);
      return install(viewer, { topic: "collection", scope }, signal, log, () => {
        const { epoch, seq } = log.current;
        const snapshot = { epoch, seq: seq + 1n };
        log.append({ ...read(viewer, projection, snapshot), snapshot });
      });
    },
    collectionChanged(viewer: string, request: CollectionScope<Collection>) {
      feeds.get(key(viewer, { topic: "collection", scope: request }))?.emit(undefined);
    },
    // Factory and checkout have command subscriptions only. Re-read the
    // authenticated receipt instead of broadcasting a project or machine.
    command(viewer: string, lookup: Lookup, signal: AbortSignal, read: (viewer: string, lookup: Lookup) => Receipt) {
      signal.throwIfAborted();
      if (!viewer || viewer === owner || lookup.owner !== owner || !authorized(viewer, { topic: "command", scope: lookup })) {
        throw new CommandError(E.ERR_SCOPE_DENIED);
      }
      const request = structuredClone(lookup);
      const initial = { ...read(viewer, request).snapshot };
      // ReplayLog starts at zero. Translate both directions to preserve the
      // durable cursor when interest starts after command admission.
      const log = new ReplayLog<Receipt, null>(null, () => null, 8, initial.epoch);
      const cursor = ({ epoch, seq }: ReplayCursor) => ({ epoch, seq: seq + initial.seq });
      const source: Pick<ReplayLog<Receipt>, "current" | "follow"> = {
        get current() { return cursor(log.current); },
        follow(after, abort, ack, deliver, expired) {
          log.follow({ epoch: after.epoch, seq: after.seq - initial.seq }, abort,
            head => ack(cursor(head)), update => deliver({ ...update, ...cursor(update) }),
            head => expired(cursor(head)));
        },
      };
      const feed = install(viewer, { topic: "command", scope: request }, signal, source, () => {
        const receipt = read(viewer, request);
        const { epoch, seq } = source.current;
        if (receipt.snapshot.epoch !== epoch || receipt.snapshot.seq > seq + 1n) return feed.close();
        if (receipt.snapshot.seq === seq + 1n) log.append(receipt);
      });
      return feed;
    },
    commandChanged(viewer: string, request: Lookup) {
      feeds.get(key(viewer, { topic: "command", scope: request }))?.emit(undefined);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe?.();
      // Unregister refreshes every remaining stream on the server. End our
      // followers first so shutdown does not reauthorize each pair of feeds.
      for (const end of liveStreams) end();
      liveStreams.clear();
      for (const feed of feeds.values()) feed.close();
    },
  };
}
