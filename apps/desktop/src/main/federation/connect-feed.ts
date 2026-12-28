import { liveAuthor } from "./connect-activity";
import type { HistoryPosition } from "./connect-history";
import type { LivePiece, LiveSink } from "./connect-live";
import { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import { ReplayLog } from "@pwragent/federation/pwf3-transport/replay-log";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { SubscriptionPolicy } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import { Pwf3CollectionId } from "@pwragent/shared/contracts/pwf3";

/** Index by provider and thread. A delta visits only the phones that asked
 * for that transcript, independent of the number of other open links. */
export class ConnectReaders implements LiveSink {
  private readonly readers = new Map<string, Set<ConnectFeed>>();

  join(key: string, feed: ConnectFeed) {
    const readers = this.readers.get(key) ?? new Set<ConnectFeed>();
    readers.add(feed);
    this.readers.set(key, readers);
    return () => {
      if (readers.delete(feed) && !readers.size) this.readers.delete(key);
    };
  }

  interested(key: string) { return this.readers.has(key); }

  deliver(key: string, piece: LivePiece) {
    this.readers.get(key)?.forEach(feed => feed.push(piece));
  }

  stepped(key: string) {
    this.readers.get(key)?.forEach(feed => feed.stepped());
  }

  invalidate(changed?: ReadonlySet<string>) {
    for (const key of changed ?? this.readers.keys()) this.readers.get(key)?.forEach(feed => feed.log.rotate());
  }
}

// The navigation index reports changed keys, not replayable provider edits.
// Rotate the projection when it changes. SUB_RESET forces a bounded reread
// even when the change raced the initial read and SUB_OPEN.
export class ConnectFeed {
  readonly server: NativeSubscriptionServer;
  readonly log = new ReplayLog<unknown, unknown>(null, () => null, 64);
  thread?: string;
  /** Set once a page has shown this phone what a turn does. */
  private live = false;
  /** Live rows the page could not hold. The next page brings their text. */
  private missing?: ReadonlySet<string>;
  /** The phone removes its previous thinking row on any fresh row. */
  private thinking?: string;
  // Which provider page held the steps before each message it showed.
  private readonly steps = new Map<string, { before?: string; limit: number }>();
  private remove?: ReturnType<NativeSubscriptionServer["register"]>;
  // Retain the reader's older anchor across live refreshes of the head.
  private head?: { anchor: string; cursor: HistoryPosition };
  private earlier?: { anchor: string; cursor: HistoryPosition };

  // Only a returned turn ID can select the previous page. The provider's
  // continuation stays local, scoped to this session and the open thread.
  sendPage(key: string, paging: boolean, anchor: string | undefined, cursor: HistoryPosition | undefined,
    send: (anchor?: string) => void) {
    if (this.thread !== key) return send();
    if (cursor && (!anchor || Buffer.byteLength(cursor.before ?? "") > 16384)) throw new RangeError("Invalid history continuation");
    // The combined frame can exceed the budget even if each message fits.
    // Commit the new continuation only after encoding and sending succeeds.
    const next = anchor && cursor ? { anchor, cursor } : undefined;
    send(next?.anchor);
    if (paging) {
      this.earlier = next;
      this.head = undefined;
    } else {
      this.head = next;
      if (!next) this.earlier = undefined;
    }
  }

  resolve(key: string, anchor: string) {
    if (key !== this.thread) return;
    if (this.head?.anchor === anchor) return this.head.cursor;
    return this.earlier?.anchor === anchor ? this.earlier.cursor : undefined;
  }

  /** The newest page now shows a running turn as far as `missing` allows. */
  follow(missing: ReadonlySet<string>, thinking?: string) {
    this.live = true;
    this.missing = missing;
    this.thinking = thinking;
  }

  push({ id, kind, offset, added }: LivePiece) {
    if (!this.live || this.missing?.has(id)) return;
    if (offset === 0) this.thinking = kind === "thinking" ? id : undefined;
    else if (kind === "thinking" && id !== this.thinking) return;
    const { role, origin } = liveAuthor[kind];
    this.log.append({ turnId: id, items: [{ itemId: id, role, origin, content: added, offset }] });
  }

  /** Ask a phone that shows the steps of this thread to read them again. */
  stepped() {
    if (this.live) this.log.rotate();
  }

  listSteps(ids: Iterable<string>, page: { before?: string; limit: number }) {
    for (const id of ids) {
      this.steps.delete(id);
      this.steps.set(id, page);
      if (this.steps.size > 4096) this.steps.delete(this.steps.keys().next().value!);
    }
  }

  stepsPage(key: string, id: string) { return key === this.thread ? this.steps.get(id) : undefined; }

  // Capture pushes from the authorized head read through SUB_OPEN. An old
  // SUB_CLOSE may race a refresh for the very same thread. The refresh owns
  // a separate pending claim, so it cannot lose the bytes after its cut.
  private pending?: { signal?: AbortSignal; release(): void };
  private leave?: () => void;
  private readonly followers = new Set<AbortSignal>();

  private reserve(key: string, signal?: AbortSignal) {
    if (!this.readers) return;
    this.pending?.release();
    this.leave ??= this.readers.join(key, this);
    const expire = () => {
      if (this.pending?.release !== release) return;
      release();
      this.idle();
    };
    const timer = setTimeout(expire, 30000).unref();
    const release = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", expire);
      this.pending = undefined;
    };
    this.pending = { signal, release };
    signal?.addEventListener("abort", expire, { once: true });
  }

  holds(signal: AbortSignal) {
    return this.pending?.signal === signal && !signal.aborted;
  }

  abandon(signal: AbortSignal) {
    if (this.pending?.signal !== signal) return;
    this.pending.release();
    this.idle();
  }

  private idle() {
    if (this.followers.size || this.pending || !this.leave) return;
    this.leave();
    this.leave = undefined;
    this.live = false;
    this.thinking = this.missing = undefined;
    // An expired claim no longer has continuous coverage. A late opener
    // must take a new snapshot. Drop any retained live text at once.
    this.log.rotate();
  }

  private source() {
    const { log } = this;
    const follow: typeof log.follow = (after, signal, ...callbacks) => {
      if (this.leave && !signal.aborted && after.epoch === log.current.epoch) {
        this.pending?.release();
        this.followers.add(signal);
        signal.addEventListener("abort", () => {
          this.followers.delete(signal);
          this.idle();
        }, { once: true });
      }
      log.follow(after, signal, ...callbacks);
    };
    return { get current() { return log.current; }, follow };
  }

  // A direct phone owns its session. A routed phone shares a gateway link,
  // so its feed is bound to the caller that link attested instead.
  constructor(private readonly session: Session, private readonly routed?: {
    caller: string;
    authorize: SubscriptionPolicy["authorize"];
  }, private readonly readers?: ConnectReaders) {
    this.server = new NativeSubscriptionServer({
      localId: session.localId,
      authorize: routed?.authorize ?? ((link, path) => link === session && link.peer && path.length === 1 && path[0] === link.peer
        ? { caller: link.peer, grants: link.receiveScopes } : undefined),
    });
  }

  close(reason?: Parameters<NonNullable<typeof this.remove>>[0]) {
    this.pending?.release();
    this.leave?.();
    this.leave = undefined;
    this.remove?.(reason);
    this.remove = undefined;
    this.thread = undefined;
    this.log.rotate();
    this.head = undefined;
    this.earlier = undefined;
    this.forget();
  }

  private forget() {
    this.live = false;
    this.missing = undefined;
    this.thinking = undefined;
    this.steps.clear();
  }

  select(thread?: { threadId: string; backend: string }, head = true, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const key = thread && JSON.stringify([thread.backend, thread.threadId]);
    if (!this.remove || key !== this.thread) {
      this.close();
      this.thread = key;
      this.remove = this.server.register(this.routed?.caller ?? this.session.peer!, {
        owner: this.session.localId, topic: thread ? "thread" : "collection",
        scope: thread ?? {
          collectionId: Pwf3CollectionId.THREAD_LIST, pageLimit: 50,
          scope: { kind: "lens", projection: "summary", selector: { lensId: "inventory" } },
        },
      }, thread && this.readers ? this.source() : this.log);
    }
    if (key && head) this.reserve(key, signal);
    return this.log.current;
  }
}
