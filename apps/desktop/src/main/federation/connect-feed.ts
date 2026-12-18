import { randomUUID } from "node:crypto";
import { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import { ReplayLog } from "@pwragent/federation/pwf3-transport/replay-log";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3CollectionId } from "@pwragent/shared/contracts/pwf3";

// The navigation index reports changed keys, not replayable provider edits.
// Rotate the projection when it changes. SUB_RESET forces a bounded reread
// even when the change raced the initial read and SUB_OPEN.
export class ConnectFeed {
  readonly server: NativeSubscriptionServer;
  readonly log = new ReplayLog<unknown, unknown>(null, () => null, 1);
  thread?: string;
  private remove?: () => void;
  private earlier?: { key: string; anchor: string; cursor: string };

  // A provider continuation may exceed the native 512-byte turn ID.
  // Retain only the open thread's next page, never the entire scrollback.
  anchor(key: string, cursor?: string) {
    if (!cursor || this.thread !== key) return undefined;
    if (Buffer.byteLength(cursor) > 16384) throw new RangeError("History continuation too large");
    const anchor = "connect:" + randomUUID();
    this.earlier = { key, anchor, cursor };
    return anchor;
  }

  resolve(key: string, anchor: string) {
    if (!anchor.startsWith("connect:")) return anchor;
    return this.earlier?.key === key && this.earlier.anchor === anchor ? this.earlier.cursor : undefined;
  }

  constructor(private readonly session: Session) {
    this.server = new NativeSubscriptionServer({
      localId: session.localId,
      authorize: (link, path) => link === session && link.peer && path.length === 1 && path[0] === link.peer
        ? { caller: link.peer, grants: link.receiveScopes } : undefined,
    });
  }

  select(thread?: { threadId: string; backend: string }) {
    const key = thread && JSON.stringify([thread.backend, thread.threadId]);
    if (!this.remove || key !== this.thread) {
      this.remove?.();
      this.thread = key;
      this.earlier = undefined;
      this.log.rotate();
      this.remove = this.server.register(this.session.peer!, {
        owner: this.session.localId, topic: thread ? "thread" : "collection",
        scope: thread ?? {
          collectionId: Pwf3CollectionId.THREAD_LIST, pageLimit: 50,
          scope: { kind: "lens", projection: "compact", selector: { lensId: "inventory" } },
        },
      }, this.log);
    }
    return this.log.current;
  }
}
