import { TranscriptWindow } from "./pwf3-transcript-window";
import { OwnerTranscripts } from "@pwragent/owner-core/owner-transcripts";
import { Pwf3Engine } from "./pwf3-thread-engine";
import { createHash, type Hash } from "node:crypto";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import type { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import { ReplayLog } from "@pwragent/federation/pwf3-transport/replay-log";
import { openParams } from "@pwragent/federation/pwf3-transport/subscriptions";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { OperatorRequestsChangedEvent } from "@pwragent/shared/contracts/operator-requests";
import { Pwf3CollectionId as Id, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import {
  lifecycle, ownerEvent, type OwnerEvent, subscriptionChanges, type collections, type collectionResponse, type Lookup, type Receipt,
  type ReplayCursor, type SubscriptionChange, type ThreadKey,
} from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue, type Infer } from "@pwragent/shared/contracts/pwf3-schema";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { QueryResult } from "../app-server/pwf3-domain-dispatch";
import { historySegments, type HistorySnapshot, type HistoryWindow } from "../app-server/pwf3-history-projection";
import type { TailRow } from "@pwragent/owner-core/history-tail";
import { getMainLogger } from "../log";
import type { OwnerQueueEvents } from "../owner-queue-services";
import type { FederationPtyExitParams } from "./federation-pty-service";
import { starMapIntakeEvent } from "./pwf3-star-map-feed";
import { SubAgentActivityFeed } from "./pwf3-sub-agent-activity-feed";
import { ThreadListFeed } from "./pwf3-thread-list-feed";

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
type Inbox = "operator" | "notifications";
export type ChangeTarget =
  | { topic: "git"; scope: { thread: ThreadKey; owner: string; selected: true }; path: string }
  | { topic: "owner"; scope: { owner: string; interest: OwnerEvent["interest"] } }
  | { topic: "shutdown" | "update"; scope: { owner: string } }
  | { topic: Inbox; scope: { owner: string }; thread?: ThreadKey }
  | { topic: "factory"; scope: { owner: string; projectKey: string } }
  | { topic: "checkout"; scope: { owner: string; resourceId: string } };
type Target =
  | ChangeTarget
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
  transcripts?: OwnerTranscripts;
  // The queue also publishes threadless changes to pending requests and seen marks.
  queueEvents?: Pick<OwnerQueueEvents, "on" | "off">;
  // Include exact interest, thread visibility, caller namespace and live leases.
  // For inbox changes, check target.thread visibility when present without
  // requiring a live transcript. This runs on publication and again on replay.
  authorized: (viewer: string, target: Target) => boolean;
  /** Coalescing window for non-terminal mid-turn SUB_RESET rotations (default 750ms; 0 disables). */
  midTurnRotateCoalesceMs?: number;
  /** The first viewer opened this interest, or its last one left. */
  interestWatched?: (interest: OwnerEvent["interest"], watched: boolean) => void;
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
export function createDesktopEventPublisher({
  owner, server, authorized, registry, queueEvents, transcripts = registry && new OwnerTranscripts(registry),
  midTurnRotateCoalesceMs = 750, interestWatched,
}: Options) {
  type Capture = {
    lifetime: AbortSignal;
    stopped: AbortController;
    users: number;
    opened: boolean;
    gitPath?: string;
    expire?: ReturnType<typeof setTimeout>;
    cursor(): ReplayCursor;
  };
  type Feed = { capture?: Capture; deny(): void; close(): void; emit(value: unknown): void };
  const feeds = new Map<string, Feed>();
  let gitFeeds = 0;
  let disposed = false;

  const checkoutScopes = new Map<string, number>();
  const factoryScopes = new Map<string, number>();
  const interests = new Map<string, Map<string, Set<Feed>>>();
  function index(topic: string, viewer: string, feed: Feed) {
    let viewers = interests.get(topic);
    if (!viewers) {
      interests.set(topic, viewers = new Map());
      if (topic.startsWith("owner:")) interestWatched?.(topic.slice(6) as OwnerEvent["interest"], true);
    }
    let bucket = viewers.get(viewer);
    if (!bucket) viewers.set(viewer, bucket = new Set());
    bucket.add(feed);
    return () => {
      bucket.delete(feed);
      if (!bucket.size) viewers.delete(viewer);
      if (!viewers.size && interests.delete(topic) && topic.startsWith("owner:")) {
        interestWatched?.(topic.slice(6) as OwnerEvent["interest"], false);
      }
    };
  }
  function threadKey(domain: string, t: ThreadKey) {
    return JSON.stringify([domain, t.backend, t.threadId]);
  }
  function changeKey(topic: "factory" | "checkout", id: string) {
    return JSON.stringify([topic, id]);
  }
  function dependency(target: Target) {
    if (target.topic === "owner") return "owner:" + target.scope.interest;
    if (target.topic === "thread") return threadKey("thread", target.scope);
    if (target.topic === "git") return threadKey("git", target.scope.thread);
    if (target.topic === "operator" || target.topic === "notifications"
      || target.topic === "shutdown" || target.topic === "update") return target.topic;
    if (target.topic === "factory") return changeKey(target.topic, target.scope.projectKey);
    if (target.topic === "checkout") return changeKey(target.topic, target.scope.resourceId);
    if (target.topic !== "collection") return;
    const { collectionId, scope } = target.scope;
    if (collectionId === Id.THREAD_TODOS && scope.kind === "thread") return threadKey("todo", scope.thread);
    if (collectionId === Id.THREAD_LIST && scope.kind === "exact") return threadKey("row", scope.selector);
    if (collectionId === Id.PROJECT_DIRS && scope.kind === "roots") return "roots";
  }

  function install<T, U = unknown>(viewer: string, interest: Target, signal: AbortSignal,
    source: Pick<ReplayLog<U, unknown>, "current" | "follow">, emit: (value: T) => void,
    visible?: (event: U) => boolean, onClose?: () => void) {
    signal.throwIfAborted();
    if (disposed) throw new Error("Desktop publisher is closed");
    const target = structuredClone(interest);
    if (!viewer || viewer === owner || !authorized(viewer, target)) throw new CommandError(E.ERR_SCOPE_DENIED);
    const id = key(viewer, target);
    if (feeds.has(id)) throw new Error("Duplicate desktop subscription");
    const unregister = server.register<U>(viewer, { ...target, owner }, {
      get current() { return source.current; },
      authorized(event) {
        return !disposed && authorized(viewer, target)
          && (event === undefined || !visible || visible(event));
      },
      follow(after, abort, ack, deliver, expired) {
        const capture = feed.capture;
        if (capture && !abort.aborted) {
          capture.users++;
          clearTimeout(capture.expire);
          abort.addEventListener("abort", () => {
            // The owner rebuilds its index for this watch alone, so it ends
            // with its last viewer instead of waiting for one to resume.
            if (!--capture.users && (target.topic === "git" || (target.topic === "owner" && target.scope.interest === "directory_set"))) close();
          }, { once: true });
        }
        return source.follow(after, abort, ack, deliver, expired);
      },
    });
    const topic = dependency(target);
    function close() {
      detach(E.ERR_CURSOR_EXPIRED);
    }
    function detach(reason: typeof E.ERR_SCOPE_DENIED | typeof E.ERR_CURSOR_EXPIRED) {
      if (feeds.get(id)?.close !== close) return;
      signal.removeEventListener("abort", close);
      onClose?.();
      if (unindex) unindex();
      if (unindexPath) {
        unindexPath();
        gitFeeds--;
      }
      if (target.topic === "thread") transcripts?.forget(target.scope.backend, target.scope.threadId);
      if (target.topic === "factory") {
        const { projectKey } = target.scope;
        const remaining = factoryScopes.get(projectKey)! - 1;
        if (remaining) factoryScopes.set(projectKey, remaining);
        else factoryScopes.delete(projectKey);
      }
      if (target.topic === "checkout") {
        const { resourceId } = target.scope;
        const remaining = checkoutScopes.get(resourceId)! - 1;
        if (remaining) checkoutScopes.set(resourceId, remaining);
        else checkoutScopes.delete(resourceId);
      }
      feeds.delete(id);
      if (feed.capture) {
        clearTimeout(feed.capture.expire);
        const group = captures.get(viewer);
        group?.delete(id);
        if (!group?.size) captures.delete(viewer);
        feed.capture.stopped.abort(new CommandError(reason));
      }
      unregister(reason);
    }
    const feed: Feed = { close, deny: () => detach(E.ERR_SCOPE_DENIED), emit(value) {
      if (feeds.get(id) !== feed) return;
      try {
        if (!authorized(viewer, target)) return detach(E.ERR_SCOPE_DENIED);
      } catch {
        return detach(E.ERR_SCOPE_DENIED);
      }
      try {
        emit(value as T);
      } catch (error) {
        // A failed projection cannot leave a replayable gap.
        close();
        throw error;
      }
    } };
    if (target.topic === "checkout") {
      const { resourceId } = target.scope;
      checkoutScopes.set(resourceId, (checkoutScopes.get(resourceId) ?? 0) + 1);
    }
    if (target.topic === "factory") {
      const { projectKey } = target.scope;
      factoryScopes.set(projectKey, (factoryScopes.get(projectKey) ?? 0) + 1);
    }
    feeds.set(id, feed);
    const unindex = topic && index(topic, viewer, feed);
    const unindexPath = target.topic === "git" ? index("git:" + target.path, viewer, feed) : undefined;
    if (unindexPath) gitFeeds++;
    signal.addEventListener("abort", close, { once: true });
    return { close, cursor: () => source.current };
  }

  type Change = AgentEvent | HistoryWindow["turns"][number] | "operator" | "notifications" | "thread";
  function thread(viewer: string, scope: ThreadKey, signal: AbortSignal, initialTurn?: string, lifecycle = true) {
    const log = new ReplayLog<import("@pwragent/shared/contracts/pwf3-registry").ThreadEvent, null>(null, () => null, 128);
    const window = new TranscriptWindow();
    let active = initialTurn;
    let streamed: Hash | undefined;
    let ended: string | undefined;
    let lastMidTurnRotateAt: number | undefined;
    let pendingMidTurnRotate = false;
    let finishing: { readers: number; completions: number; published: boolean; epoch: bigint } | undefined;
    let pendingMidTurnTimer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const admitted = "pending:" + scope.threadId;
    const compactAdmitted = "pending:compact:" + scope.threadId;
    function isPlaceholder(turnId: string | undefined): boolean {
      return turnId === admitted || turnId === compactAdmitted;
    }
    function clearPendingMidTurnRotate() {
      if (pendingMidTurnTimer !== undefined) {
        clearTimeout(pendingMidTurnTimer);
        pendingMidTurnTimer = undefined;
      }
      pendingMidTurnRotate = false;
      finishing = undefined;
    }
    function rotateImmediate() {
      clearPendingMidTurnRotate();
      lastMidTurnRotateAt = undefined;
      log.rotate();
    }
    function rotateMidTurn() {
      if (!active || midTurnRotateCoalesceMs <= 0) {
        rotateImmediate();
        return;
      }
      const now = Date.now();
      const elapsed = lastMidTurnRotateAt === undefined ? Infinity : now - lastMidTurnRotateAt;
      // Rotate immediately on leading edge, after the window expires, or if
      // the wall clock jumped backward (elapsed < 0).
      if (elapsed >= midTurnRotateCoalesceMs || elapsed < 0) {
        clearPendingMidTurnRotate();
        lastMidTurnRotateAt = now;
        log.rotate();
        return;
      }
      pendingMidTurnRotate = true;
      if (pendingMidTurnTimer === undefined) scheduleRotation(midTurnRotateCoalesceMs - elapsed);
    }
    function scheduleRotation(delay: number) {
      pendingMidTurnTimer = setTimeout(() => {
        pendingMidTurnTimer = undefined;
        if (closed || disposed || signal.aborted || !pendingMidTurnRotate) return;
        const group = finishing;
        if (group && !group.published) return;
        pendingMidTurnRotate = false;
        lastMidTurnRotateAt = Date.now();
        log.rotate();
        // Later readers cannot postpone this refresh indefinitely. Only
        // this scheduled rotation can carry a still-running cut across it.
        if (group && group === finishing) {
          group.epoch = log.current.epoch;
          group.published = false;
          if (!group.readers) finishing = undefined;
        }
      }, Math.max(1, delay));
    }
    // A read that already lost one race gets one provider cut. Completions
    // still update the journal and text offsets. Coalesce the invalidation
    // *after* that cut so followers must fetch the remaining tool rows.
    // A replacement, rewind or turn end still invalidates synchronously.
    function finishRead(turn: string) {
      if (closed || disposed || signal.aborted || ended === turn) return;
      // The registry may have admitted this writer before turn/started.
      active ??= turn;
      if (active !== turn) return;
      const group = finishing ??= { readers: 0, completions: 0, published: false, epoch: log.current.epoch };
      const before = group.completions;
      group.readers++;
      return {
        get epoch() { return group.epoch; },
        release() {
          if (finishing !== group || closed || disposed || signal.aborted) return;
          group.readers--;
          if (before !== group.completions) pendingMidTurnRotate = true;
          if (!pendingMidTurnRotate) {
            if (!group.readers) finishing = undefined;
            return;
          }
          if (group.published) return;
          group.published = true;
          if (pendingMidTurnTimer !== undefined) clearTimeout(pendingMidTurnTimer);
          scheduleRotation(midTurnRotateCoalesceMs);
        },
      };
    }
    function start(turnId: string) {
      const rotate = pendingMidTurnRotate;
      clearPendingMidTurnRotate();
      lastMidTurnRotateAt = undefined;
      active = turnId;
      window.clear(true);
      streamed = createHash("sha256");
      if (rotate) log.rotate();
      log.append({ turnId, items: [], ...(lifecycle && { status: "inProgress" as const }) });
    }
    // The owner records a provider's start before it reports it. The turn's
    // first text does not wait for that, and proves the start as well.
    function replaces(turnId: string | undefined): turnId is string {
      return isPlaceholder(active) && !!turnId && turnId !== active && turnId !== ended;
    }
    function arrived(turnId: string | undefined) {
      if (replaces(turnId)) start(turnId);
    }
    // Every admission reuses the placeholder, so its end says nothing about
    // the next one.
    function end(turnId: string) {
      if (!isPlaceholder(turnId)) ended = turnId;
    }
    function reset() {
      clearPendingMidTurnRotate();
      lastMidTurnRotateAt = undefined;
      window.clear();
      active = undefined;
      streamed = undefined;
      log.rotate();
    }
    const registration = install<Change>(viewer, { topic: "thread", scope }, signal, log, change => {
      // These domains have no transcript payload. Expire only this view and
      // let its owner read refresh the corresponding sensitive snapshots.
      if (typeof change === "string") return rotateImmediate();
      if ("items" in change) {
        const { turnId, gapAfterOffset } = change;
        const items = historySegments(change.items);
        const gap = gapAfterOffset === undefined ? {} : { gapAfterOffset };
        if (!items.length) log.append({ turnId, items: [], ...gap });
        for (const item of items) {
          log.append({ turnId, items: [item], ...(item === items.at(-1) && gap) });
        }
        return;
      }
      const { notification } = change;
      switch (notification.method) {
        case "turn/started": {
          const { turn } = notification.params;
          if (!turn || typeof turn !== "object" || !("id" in turn) || typeof turn.id !== "string") return reset();
          // A short turn can end before its start is reported. A feed that
          // joined mid-turn can also have committed offsets without a hash
          // of the whole turn. Never rewind them on a delayed start.
          if (turn.id === ended || (active === turn.id && (streamed || window.hasCommittedOffsets))) return;
          start(turn.id);
          return;
        }
        case "item/agentMessage/delta": {
          const { itemId, delta, turnId: reportedTurnId } = notification.params;
          // History keeps the first segment at an offset. An empty segment
          // would shadow the next real text at that same byte position.
          if (typeof itemId === "string" && typeof delta === "string" && !delta) return;
          // A provider can stream its first delta before turn/started arrives,
          // including on an idle feed whose admission did not emit pending:<id>.
          if (!active && typeof itemId === "string" && typeof delta === "string"
            && typeof reportedTurnId === "string" && reportedTurnId
            && !isPlaceholder(reportedTurnId) && reportedTurnId !== ended) {
            start(reportedTurnId);
          } else {
            arrived(reportedTurnId ?? undefined);
          }
          const turnId = reportedTurnId ?? active;
          if (active && turnId && turnId !== active) return;
          if (!active && turnId && turnId === ended) return;
          if (typeof itemId !== "string" || typeof delta !== "string" || !turnId || turnId !== active) return reset();
          streamed?.update(delta);
          const offset = window.append(itemId, delta);
          for (const item of historySegments([{ itemId, offset, content: delta, role: "assistant", origin: "message" }])) {
            log.append({ turnId, items: [item] });
          }
          return;
        }
        case "item/completed": {
          const { item, turnId } = notification.params;
          arrived(turnId ?? undefined);
          if (active && turnId && turnId !== active) {
            // A row of an earlier turn changed, so followers reread it. Repeated
            // text of a turn that is over changes nothing, but a row the owner
            // wrote itself, such as a delivery receipt, has a new status.
            if (!item || typeof item !== "object" || !("type" in item) || item.type !== "agentMessage"
              || ("origin" in item && item.origin)) rotateMidTurn();
            return;
          }
          // A full item can establish a missing prefix even while the
          // provider is behind. Never substitute a tool's output for text.
          if (!item || typeof item !== "object" || !("id" in item) || typeof item.id !== "string") return reset();
          const text = "type" in item && item.type === "agentMessage"
            && "text" in item && typeof item.text === "string" ? item.text : undefined;
          // A streamed answer that completes as exactly its streamed prefix
          // plus a remainder stays live: followers apply the remainder at its
          // byte offset instead of rereading the transcript.
          const live = active && (turnId ?? active) === active ? active : undefined;
          const rest = live && text !== undefined ? window.finish(item.id, text) : undefined;
          if (live && rest) {
            if (!rest.text) return;
            streamed?.update(rest.text);
            for (const segment of historySegments([{ itemId: item.id, offset: rest.offset, content: rest.text, role: "assistant", origin: "message" }])) {
              log.append({ turnId: live, items: [segment] });
            }
            return;
          }
          window.complete(item.id, text);
          if (finishing && active && active === turnId) {
            finishing.completions++;
            pendingMidTurnRotate = true;
            return;
          }
          if (text !== undefined) return rotateImmediate();
          return rotateMidTurn();
        }
        case "turn/completed": {
          const { turn } = notification.params;
          if (!turn || typeof turn !== "object") return reset();
          const turnId = notification.params.turnId ?? ("id" in turn && typeof turn.id === "string" ? turn.id : undefined);
          if (!turnId) return reset();
          // A repeated end never settles the turn admitted after it.
          if (turnId === ended) return;
          // A queued admission can complete before a provider start arrives.
          // Never let another completion replace a concrete active turn.
          const pending = isPlaceholder(active);
          if (active && turnId !== active && !pending) return;
          end(turnId);
          const status = "status" in turn ? turn.status : undefined;
          if ("output" in turn && Array.isArray(turn.output)) {
            // A recovered answer has no canonical item ID. Recover any
            // differing final text from history instead of inventing an ID.
            let final: Hash | undefined;
            for (const part of turn.output) {
              if (typeof part?.text !== "string") return reset();
              if (part.text) (final ??= createHash("sha256")).update(part.text);
            }
            if (final && (!streamed || !streamed.digest().equals(final.digest()))) return reset();
          } else if (status !== "interrupted" && status !== "failed" && status !== "completed") return reset();
          // Flush any coalesced mid-turn tool/metadata completions at turn end
          // so the viewer never misses completed tool rows.
          if (pendingMidTurnRotate) return reset();
          clearPendingMidTurnRotate();
          lastMidTurnRotateAt = undefined;
          window.clear();
          active = undefined;
          streamed = undefined;
          log.append({ turnId, items: [], ...(lifecycle && {
            status: status === "failed" || status === "interrupted" ? status : "completed" as const,
          }) });
          return;
        }
        case "turn/failed":
        case "turn/cancelled": {
          const { turnId } = notification.params;
          if (turnId && (turnId === ended || (active && turnId !== active && !isPlaceholder(active)))) return;
          if (turnId) end(turnId);
          return reset();
        }
        case "thread/rewound":
          return reset();
        case "thread/status/changed": {
          const status = notification.params.status;
          const statusType = typeof status === "object" && status !== null && "type" in status
            ? status.type
            : undefined;
          const reportedActive = statusType === "active";
          const reportedIdle = statusType === "idle" || statusType === "notLoaded" || statusType === "systemError";
          // A status echo that already matches this feed's active-turn state
          // adds no transcript data; avoid spurious ERR_CURSOR_EXPIRED resets.
          if ((reportedActive && active) || (reportedIdle && !active)) return;
          if (active) rotateMidTurn();
          else rotateImmediate();
          return;
        }
        default:
          // Metadata and completed items require a snapshot, but the
          // current turn can continue without another start notification.
          if (active) rotateMidTurn();
          else rotateImmediate();
      }
    }, undefined, () => {
      closed = true;
      clearPendingMidTurnRotate();
    });
    function writer(turnId?: string) {
      const dirty = transcripts?.stream.pendingText(scope.backend, scope.threadId);
      const liveTurnId = turnId && turnId !== ended ? turnId : undefined;
      active ??= dirty?.turnId ?? liveTurnId;
      // Text that waits to replace the placeholder is not committed yet.
      const current = replaces(dirty?.turnId) ? dirty?.turnId : active;
      return { current, pending: dirty?.turnId && dirty.turnId !== current ? undefined : dirty };
    }
    return {
      ...registration,
      finishRead,
      join(rows: readonly TailRow[], turnId?: string) {
        const { current, pending } = writer(turnId);
        const snapshot = log.current;
        return { entries: current ? window.join(rows, current, pending) : rows, snapshot, working: !!current,
          cut: String(snapshot.epoch) + "/" + snapshot.seq };
      },
      capture(view: HistorySnapshot, turnId?: string, provisional = false) {
        const { current, pending } = writer(turnId);
        return window.capture(view, log.current, current, pending, provisional);
      },
    };
  }

  function publishThread(viewer: string, scope: ThreadKey, value: Change) {
    feeds.get(key(viewer, { topic: "thread", scope }))?.emit(value);
  }

  function publish(viewer: string | undefined, topic: string, value: unknown) {
    const viewers = interests.get(topic);
    if (!viewers) return;
    // Freeze the recipients before a projection can close or replace a feed.
    const recipients = viewer === undefined
      ? Array.from(viewers.values()).flatMap(bucket => [...bucket])
      : [...(viewers.get(viewer) ?? [])];
    for (const feed of recipients) {
      try {
        feed.emit(value);
      } catch (error) {
        if (viewer !== undefined) throw error;
        // The failed projection has closed. Keep the owner bus running
        // without logging viewer data or the underlying read error.
        getMainLogger("pwragent:pwf3").warn("Closed a failed desktop subscription");
      }
    }
  }

  function changes(viewer: string, target: ChangeTarget, signal: AbortSignal, explicit = true) {
    type Marker = OwnerEvent | SubscriptionChange[keyof SubscriptionChange] | Infer<typeof lifecycle>;
    const log = new ReplayLog<Marker, null>(null, () => null, 64);
    const visible = (event: Marker) => target.topic === "git"
      ? "thread" in event && event.thread?.backend === target.scope.thread.backend && event.thread?.threadId === target.scope.thread.threadId
      : !("thread" in event) || !event.thread
      || ((target.topic === "operator" || target.topic === "notifications")
        && authorized(viewer, { ...target, thread: event.thread }));
    const registered = install<Marker, Marker>(viewer, target, signal, log, value => {
      const event: Marker = target.topic === "git" ? { owner, kind: "updated", thread: target.scope.thread } : value;
      if (!visible(event)) return;
      // Validate before committing a cursor, including while disconnected.
      const schema = target.topic === "owner" ? ownerEvent : target.topic === "shutdown" || target.topic === "update" ? lifecycle : subscriptionChanges[target.topic];
      encodeValue<Marker>(schema, event);
      log.append(event);
    }, visible);
    // An explicitly registered source stays pinned until its owner closes it.
    const feed = feeds.get(key(viewer, target))!;
    feed.capture = {
      lifetime: signal, stopped: new AbortController(), users: explicit ? 1 : 0, opened: explicit, cursor: registered.cursor,
    };
    return registered;
  }

  // Keep idle logs across the gap between Lane 2 and SUB_OPEN. A read or
  // active follower pins its exact viewer/scope until it releases the log.
  const captures = new Map<string, Map<string, Feed>>();
  async function capture<T>(viewer: string, target: ChangeTarget, lifetime: AbortSignal,
    signal: AbortSignal, read: () => Promise<T>) {
    signal.throwIfAborted();
    lifetime.throwIfAborted();
    if (target.scope.owner !== owner) throw new CommandError(E.ERR_SCOPE_DENIED);
    const id = key(viewer, target);
    let feed = feeds.get(id);
    if (!authorized(viewer, target)) {
      feed?.deny();
      throw new CommandError(E.ERR_SCOPE_DENIED);
    }
    if (feed?.capture && (feed.capture.lifetime !== lifetime || (target.topic === "git" && feed.capture.gitPath !== target.path))) {
      feed.close();
      feed = undefined;
    }
    const group = captures.get(viewer) ?? new Map<string, Feed>();
    if (!feed) {
      if (group.size >= 32) {
        const idle = [...group.values()].find(entry => !entry.capture?.users);
        if (!idle) throw new CommandError(E.ERR_OVERLOADED_BUSY);
        idle.close();
      }
      changes(viewer, target, lifetime, false);
      feed = feeds.get(id)!;
      if (target.topic === "git") feed.capture!.gitPath = target.path;
    }
    const handle = feed.capture;
    if (!handle) throw new CommandError(E.ERR_CONFLICT);
    group.delete(id);
    group.set(id, feed);
    captures.set(viewer, group);
    handle.users++;
    const snapshot = handle.cursor();
    // A port may keep working after cancellation. Release just this read's
    // pin even if the port never replies, and observe any late rejection.
    const stop = AbortSignal.any([signal, handle.stopped.signal]);
    const cancelled = Promise.withResolvers<never>();
    const cancel = () => cancelled.reject(stop.reason);
    try {
      const pending = read();
      if (stop.aborted) cancel();
      else stop.addEventListener("abort", cancel, { once: true });
      const state = await Promise.race([pending, cancelled.promise]);
      stop.throwIfAborted();
      if (!authorized(viewer, target)) {
        feed.deny();
        throw new CommandError(E.ERR_SCOPE_DENIED);
      }
      const typedState = structuredClone(state);
      const after = handle.cursor();
      // Git publishes only invalidations. Retain the pre-read cursor so a
      // racing change is replayed and forces one more read before display.
      // A projection with actual deltas still requires a stable snapshot.
      if (feeds.get(id) !== feed || snapshot.epoch !== after.epoch || (target.topic !== "git" && snapshot.seq !== after.seq)) {
        throw new CommandError(E.ERR_CURSOR_EXPIRED);
      }
      handle.opened = true;
      return { typedState, snapshot };
    } finally {
      stop.removeEventListener("abort", cancel);
      if (!--handle.users) {
        if (!handle.opened) feed.close();
        else if (target.topic === "git") {
          // Bound the read-to-subscribe gap even for viewers that disappear
          // on a surviving gateway connection before sending SUB_OPEN.
          clearTimeout(handle.expire);
          const pending = feed;
          handle.expire = setTimeout(() => { if (!handle.users) pending.close(); }, 15000);
          handle.expire.unref?.();
        }
      }
    }
  }

  function operatorChanged(viewer: string | undefined, kind: SubscriptionChange["operator"]["kind"], thread?: ThreadKey) {
    publish(viewer, "operator", { owner, kind, ...(thread && { thread }) });
  }
  function queueChanged({ reason, backend, threadId, federationTarget }: OperatorRequestsChangedEvent) {
    if (federationTarget) return;
    if (backend === undefined && threadId === undefined) return operatorChanged(undefined, reason);
    if (backend && threadId) operatorChanged(undefined, reason, { backend, threadId });
  }
  function notificationsChanged(viewer: string | undefined, thread?: ThreadKey) {
    publish(viewer, "owner:agent_notifications", { interest: "agent_notifications" });
    publish(viewer, "notifications", { owner, kind: "updated", ...(thread && { thread }) });
  }
  function setupProposalsChanged(viewer: string | undefined) {
    publish(viewer, "owner:setup_proposals", { interest: "setup_proposals" });
  }
  function factoryChanged(viewer: string | undefined, projectKey: string, kind: SubscriptionChange["factory"]["kind"]) {
    publish(viewer, changeKey("factory", projectKey), { owner, projectKey, kind });
  }
  function checkoutChanged(viewer: string | undefined, resourceId: string, kind: SubscriptionChange["checkout"]["kind"]) {
    publish(viewer, changeKey("checkout", resourceId), { owner, resourceId, kind });
  }

  const threadList = new ThreadListFeed(marker => publish(undefined, "owner:thread_list", marker), () => interests.has("owner:thread_list"));

  const subAgents = new SubAgentActivityFeed(marker => publish(undefined, "owner:sub_agent_activity", marker),
    () => interests.has("owner:sub_agent_activity"));

  // Coalesce the producer before visiting its observers. A worktree event
  // never walks the thread list, network or other checkout subscriptions.
  const dirty = new Set<string>();
  function invalidate(topic: string) {
    if (!interests.has(topic) || dirty.has(topic)) return;
    dirty.add(topic);
    queueMicrotask(() => {
      if (dirty.delete(topic) && !disposed) publish(undefined, topic, undefined);
    });
  }
  function gitChanged({ backend, federationTarget, federationLocalOnly, notification }: AgentEvent) {
    if (!gitFeeds || federationTarget || federationLocalOnly) return;
    const { method, params } = notification;
    if (method === "navigation/threadGitWorkingState/updated" && typeof params.worktreePath === "string") {
      invalidate("git:" + params.worktreePath);
    }
    if (method === "navigation/threadDirectories/updated" && Array.isArray(params.threadIds)) {
      for (const threadId of params.threadIds) if (typeof threadId === "string") invalidate(threadKey("git", { backend, threadId }));
    }
    if (method === "thread/pullRequests/updated" || method === "turn/completed" || method === "turn/failed"
      || method === "turn/cancelled") {
      if (typeof params.threadId === "string") invalidate(threadKey("git", { backend, threadId: params.threadId }));
    }
  }

  function agent(event: AgentEvent, viewer?: string) {
    if (event.federationLocalOnly || event.federationTarget) return;
    threadList.push(event);
    subAgents.push(event);
    const intake = starMapIntakeEvent(event);
    if (intake) return publish(viewer, "owner:star_map", intake);
    const { method, params } = event.notification;
    if (method === "thread/scheduledAction/updated"
      || method === "navigation/invalidated" && params.sourceMethod === "thread/scheduledAction/updated") {
      publish(viewer, "owner:scheduled_actions", { interest: "scheduled_actions" });
    }
    if (method === "thread/dependencies/updated"
      || method === "navigation/invalidated" && params.sourceMethod === "thread/dependencies/updated") {
      publish(viewer, "owner:thread_dependencies", { interest: "thread_dependencies" });
    }
    const notify = (topic: string) => publish(viewer, topic, event);
    if (("federationTarget" in params && params.federationTarget)
      || ("backend" in params && params.backend && params.backend !== event.backend)) return;
    if (method === "factory/reviewCoverage/updated") {
      if (typeof params.projectKey === "string") factoryChanged(viewer, params.projectKey, "prStates");
      return;
    }
    const t = "threadId" in params && typeof params.threadId === "string"
      ? { backend: event.backend, threadId: params.threadId } : undefined;
    if (method === "thread/operatorRequests/changed" || method === "thread/operatorRequestDetails/changed") {
      const { reason } = params;
      if (reason !== "requests" && reason !== "questions" && reason !== "seen") return;
      // When the queue is connected, the registry echo only refreshes the row.
      if (viewer !== undefined || !queueEvents) operatorChanged(viewer, reason, t);
    } else if (method === "thread/operatorQuestions/changed") {
      if (viewer !== undefined || !queueEvents) operatorChanged(viewer, "questions", t);
    } else if (method === "agentNotifications/updated") {
      return notificationsChanged(viewer, t);
    } else if (method === "setupProposals/updated") {
      setupProposalsChanged(viewer);
      if (t) notify(threadKey("row", t));
      return;
    }
    if (method === "navigation/invalidated" && params.sourceMethod === "setup/approval") {
      if (t) notify(threadKey("row", t));
      return;
    }
    if (method === "navigation/directorySet/changed" || method === "navigation/directory/removed") {
      if (method === "navigation/directorySet/changed") publish(viewer, "owner:directory_set", { interest: "directory_set" });
      notify("roots");
      return;
    }
    if (!t) return;
    switch (method) {
      case "thread/todos/changed":
      case "thread/todoDetails/changed":
        return notify(threadKey("todo", t));
      case "thread/dependencies/updated":
      case "navigation/thread/seen":
      case "thread/parent/set":
      case "thread/parent/cleared":
      case "thread/turnQueue/updated":
      case "thread/turnQueue/reordered":
        return notify(threadKey("row", t));
      case "thread/operatorRequests/changed":
      case "thread/operatorRequestDetails/changed":
      case "thread/operatorQuestions/changed":
        // Inbox changes affect the navigation row, never transcript history.
        return notify(threadKey("row", t));
      case "thread/name/updated":
      case "thread/reactions/updated":
        // Row metadata changes affect navigation, never transcript history.
        return notify(threadKey("row", t));
      case "thread/rewound":
      case "turn/started":
      case "turn/completed":
      case "turn/failed":
      case "turn/cancelled":
      case "thread/status/changed":
      case "thread/archived":
        notify(threadKey("row", t));
        break;
      case "item/agentMessage/delta":
      case "item/transientMessage/updated":
      case "item/completed":
        break;
      default:
        return;
    }
    if (viewer !== undefined) publishThread(viewer, t, event);
    else notify(threadKey("thread", t));
  }
  const unsubscribe = transcripts && transcripts.subscribe(
    Pwf3Engine.transcript((backend, threadId) => interests.has(threadKey("thread", { backend, threadId })),
      event => agent(event)));
  queueEvents?.on("operatorRequestsChanged", queueChanged);

  return {
    thread,
    gitChanged,
    transcript(viewer: string, scope: ThreadKey, turn: HistoryWindow["turns"][number]) {
      publishThread(viewer, scope, turn);
    },
    changed(viewer: string, scope: ThreadKey, domain: "operator" | "notifications" | "thread") {
      if (domain === "operator") operatorChanged(viewer, "requests", scope);
      if (domain === "notifications") notificationsChanged(viewer, scope);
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
    capture,
    ownerChanged(value: OwnerEvent) {
      publish(undefined, "owner:" + value.interest, value);
    },
    lifecycleChanged(topic: "shutdown" | "update", state: Infer<typeof lifecycle>) {
      publish(undefined, topic, state);
    },
    visible(viewer: string, target: ChangeTarget) {
      return target.scope.owner === owner && authorized(viewer, target);
    },
    operator(viewer: string, signal: AbortSignal) {
      return changes(viewer, { topic: "operator", scope: { owner } }, signal);
    },
    notifications(viewer: string, signal: AbortSignal) {
      return changes(viewer, { topic: "notifications", scope: { owner } }, signal);
    },
    factory(viewer: string, projectKey: string, signal: AbortSignal) {
      return changes(viewer, { topic: "factory", scope: { owner, projectKey } }, signal);
    },
    checkout(viewer: string, resourceId: string, signal: AbortSignal) {
      return changes(viewer, { topic: "checkout", scope: { owner, resourceId } }, signal);
    },
    // An owner bus change reaches all authorized viewers of that exact
    // projection. A viewer-specific change must supply its caller namespace.
    operatorChanged,
    notificationsChanged,
    factoryChanged,
    factoryRevision(kind: "items" | "policies") {
      // Workflow runs are keyed by thread and settings revisions span projects.
      // Send only invalidations to active, authorized project scopes.
      for (const key of [...factoryScopes.keys()]) factoryChanged(undefined, key, kind);
    },
    checkoutChanged,
    checkoutRevision() {
      // The authority emits a catalog revision. Invalidate only live
      // projections, with no resource data in the marker.
      for (const id of checkoutScopes.keys()) checkoutChanged(undefined, id, "status");
    },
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
      threadList.dispose();
      subAgents.dispose();
      queueEvents?.off("operatorRequestsChanged", queueChanged);
      unsubscribe?.();
      for (const feed of feeds.values()) feed.close();
    },
  };
}

type SubscribeRevision = (listener: () => void) => () => void;
export function observeFactoryRevisions(items: SubscribeRevision, policies: SubscribeRevision,
  notify: (kind: "items" | "policies") => void) {
  const stopItems = items(() => notify("items"));
  const stopPolicies = policies(() => notify("policies"));
  return () => { stopItems(); stopPolicies(); };
}
