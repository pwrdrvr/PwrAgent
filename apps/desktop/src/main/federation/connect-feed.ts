import type { HistoryPosition } from "./connect-history";
import { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import { ReplayLog } from "@pwragent/federation/pwf3-transport/replay-log";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { SubscriptionPolicy } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import { Pwf3CollectionId } from "@pwragent/shared/contracts/pwf3";

// The navigation index reports changed keys, not replayable provider edits.
// Rotate the projection when it changes. SUB_RESET forces a bounded reread
// even when the change raced the initial read and SUB_OPEN.
export class ConnectFeed {
  readonly server: NativeSubscriptionServer;
  readonly log = new ReplayLog<unknown, unknown>(null, () => null, 1);
  thread?: string;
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

  // A direct phone owns its session. A routed phone shares a gateway link,
  // so its feed is bound to the caller that link attested instead.
  constructor(private readonly session: Session, private readonly routed?: {
    caller: string;
    authorize: SubscriptionPolicy["authorize"];
  }) {
    this.server = new NativeSubscriptionServer({
      localId: session.localId,
      authorize: routed?.authorize ?? ((link, path) => link === session && link.peer && path.length === 1 && path[0] === link.peer
        ? { caller: link.peer, grants: link.receiveScopes } : undefined),
    });
  }

  close(reason?: Parameters<NonNullable<typeof this.remove>>[0]) {
    this.remove?.(reason);
    this.remove = undefined;
    this.head = undefined;
    this.earlier = undefined;
  }

  select(thread?: { threadId: string; backend: string }) {
    const key = thread && JSON.stringify([thread.backend, thread.threadId]);
    if (!this.remove || key !== this.thread) {
      this.remove?.();
      this.thread = key;
      this.head = undefined;
      this.earlier = undefined;
      this.log.rotate();
      this.remove = this.server.register(this.routed?.caller ?? this.session.peer!, {
        owner: this.session.localId, topic: thread ? "thread" : "collection",
        scope: thread ?? {
          collectionId: Pwf3CollectionId.THREAD_LIST, pageLimit: 50,
          scope: { kind: "lens", projection: "summary", selector: { lensId: "inventory" } },
        },
      }, this.log);
    }
    return this.log.current;
  }
}
