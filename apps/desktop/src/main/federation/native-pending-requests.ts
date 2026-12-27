import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FederationThreadSelection } from "@pwragent/shared/contracts/federation";
import { OPERATOR_REQUEST_BATCH_SIZE, type OperatorServerRequest } from "@pwragent/shared/contracts/operator-requests";
import { PeerCalls, type RunLater } from "../app-server/thread-dependency-operator-requests";
import type { QueueRead, QueueReply } from "./federation-operator-questions";
import { readParts } from "./federation-operator-requests";

type ThreadRef = Extract<FederationThreadSelection, { kind: "threads" }>["threads"][number];
type Pending = Pick<OperatorServerRequest, "backend" | "notification">;
const requestKey = ({ backend, notification: { params } }: Pending) => JSON.stringify([backend, params.threadId, params.requestId]);
const threadKey = (backend: string, threadId: string) => JSON.stringify([backend, threadId]);

/**
 * A native owner says that a thread's requests changed and never what they
 * ask. A chat shows the request itself, as a legacy owner sent it. This reads
 * the followed threads' requests after each such change and hands on what is
 * new and what ended. One read per owner is out at a time, and changes during
 * it share the next one.
 */
export class NativePendingRequests {
  private readonly calls: PeerCalls;
  /** What each owner's followed threads were last seen to wait for. */
  private readonly shown = new Map<string, Map<string, Pending>>();
  /** The threads that the last `followedChanged` saw. */
  private readonly followed = new Map<string, string>();

  constructor(private readonly options: {
    /** The threads whose requests a chat follows on this owner. */
    followed: (owner: string) => readonly ThreadRef[];
    read: (owner: string, query: QueueRead) => Promise<QueueReply<OperatorServerRequest[]>>;
    connected: (owner: string) => boolean;
    emit: (owner: string, event: Pick<AgentEvent, "backend" | "notification">) => void;
    later?: RunLater;
  }) {
    this.calls = new PeerCalls({
      connected: options.connected, later: options.later,
      call: (owner, wanted) => this.refresh(owner, wanted),
    });
  }

  /** Without a thread, any request of this owner can have changed. */
  changed(owner: string, thread?: { backend: string; threadId: string }): void {
    const followed = this.options.followed(owner);
    if (followed.length && (!thread || followed.some(({ backend, threadId }) => backend === thread.backend && threadId === thread.threadId))) {
      void this.calls.request(owner);
    }
  }

  /**
   * A chat started or stopped following threads. The feed can be open already
   * for another reader, so nothing else reads what a new thread waits for.
   */
  followedChanged(owner: string): void {
    const threads = this.options.followed(owner).map(({ backend, threadId }) => threadKey(backend, threadId)).sort();
    const key = JSON.stringify(threads);
    if (key === (this.followed.get(owner) ?? "[]")) return;
    if (threads.length) this.followed.set(owner, key);
    else this.followed.delete(owner);
    // A read that is out covers the threads of before.
    this.calls.forget(owner);
    const shown = this.shown.get(owner);
    for (const [request, { backend, notification }] of shown ?? []) {
      if (!threads.includes(threadKey(backend, notification.params.threadId))) shown!.delete(request);
    }
    if (!shown?.size) this.shown.delete(owner);
    if (threads.length && this.options.connected(owner)) void this.calls.request(owner);
  }

  /** The link ended. What was shown stays, so the next link can report its end. */
  disconnected(owner: string): void {
    this.calls.forget(owner);
  }

  private async refresh(owner: string, wanted: () => boolean): Promise<boolean> {
    const threads = this.options.followed(owner);
    const reads: QueueRead[] = [];
    for (let i = 0; i < threads.length; i += OPERATOR_REQUEST_BATCH_SIZE) {
      const [first, ...batchThreads] = threads.slice(i, i + OPERATOR_REQUEST_BATCH_SIZE);
      reads.push(batchThreads.length ? { ...first!, batchThreads } : first!);
    }
    const parts = await Promise.all(reads.map((query) => readParts<OperatorServerRequest[]>(query, (each) => this.options.read(owner, each))));
    if (!wanted()) return true;
    const read = new Set(threads.map(({ backend, threadId }) => threadKey(backend, threadId)));
    const pending = new Map(parts.flat(2).filter(({ backend, notification }) => read.has(threadKey(backend, notification.params.threadId)))
      .map((request) => [requestKey(request), request] as const));
    const before = this.shown.get(owner);
    if (pending.size) this.shown.set(owner, pending);
    else this.shown.delete(owner);
    for (const [key, { backend, notification }] of before ?? []) {
      const { threadId, requestId } = notification.params;
      if (pending.has(key) || !read.has(threadKey(backend, threadId))) continue;
      this.options.emit(owner, { backend, notification: { method: "serverRequest/resolved", params: { threadId, requestId } } as AgentEvent["notification"] });
    }
    for (const [key, { backend, notification }] of pending) {
      if (!before?.has(key)) this.options.emit(owner, { backend, notification: notification as AgentEvent["notification"] });
    }
    return true;
  }
}
