import { Pwf3CollectionId as Id, WireErrorCode as E, type CollectionRead, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { check, encodeCbor } from "../pwf3/cbor";
import type { Session } from "../pwf3-transport/session";
import type { Pwf3Frame } from "../pwf3/codec";
import { denied } from "./policy";
import { body, collection, seq, string, tuple, uint } from "./wire";

type Snapshot<T> = { state: T; rangeRev: Uint8Array; resumeSeq: bigint };
export interface Subscription<T> {
  current: Snapshot<T>;
  apply(draft: T, events: readonly DetCbor[], strings: readonly string[]): Promise<Pick<Snapshot<T>, "state" | "rangeRev">>;
  reset(reason: number): void;
}

function legacyFeed(request: CollectionRead) {
  if (request.collection_id === Id.PEER_DIRECTORY) return false;
  if (request.collection_id !== Id.THREAD_LIST || !(request.scope_params instanceof Map)) return true;
  const kind = request.scope_params.get(1);
  return kind !== "gateway" && kind !== "connect-owner";
}

type Feed = { request: CollectionRead; current: bigint };

export class EventStream {
  private readonly feeds = new Map<number, Feed>();
  private readonly views = new Map<number, {
    ack: boolean;
    reset(reason: number): void;
    commit(base: bigint, next: bigint, events: DetCbor[], strings: string[], signal: AbortSignal): Promise<boolean>;
  }>();

  constructor(private readonly session: Session, private readonly latest: (request: CollectionRead, signal: AbortSignal) => Promise<bigint>) {}

  private send(frameType: number, ...values: (DetCbor | undefined)[]) {
    this.session.send({ lane: 3, streamId: 0, flags: 0, frameType, payload: encodeCbor(tuple(...values)) },
      frameType === 1 ? this.feeds.get(uint(values[0]))?.request.collection_id : undefined);
  }

  open<T>(id: number, request: CollectionRead, slot: Subscription<T>) {
    check(legacyFeed(request));
    check(!this.views.has(uint(id)) && !this.feeds.has(id) && !denied(this.session, request.collection_id, this.session.peerReceiveScopes));
    const view = {
      ack: false, reset: (reason: number) => slot.reset(reason),
      commit: async (base: bigint, next: bigint, events: DetCbor[], strings: string[], signal: AbortSignal) => {
        const prior = slot.current;
        if (prior.resumeSeq !== base || next <= base) return false;
        const update = await slot.apply(structuredClone(prior.state), events, strings);
        if (signal.aborted || slot.current !== prior || this.views.get(id) !== view
          || update.rangeRev.length !== 32 || denied(this.session, request.collection_id, this.session.peerReceiveScopes)) return false;
        slot.current = { state: update.state, rangeRev: new Uint8Array(update.rangeRev), resumeSeq: next };
        return true;
      },
    };
    this.views.set(id, view);
    this.send(2, id, request.collection_id, request.scope_params, slot.current.resumeSeq);
  }

  close(id: number) {
    if (this.views.delete(id) || this.feeds.delete(id)) this.send(4, id);
  }

  publishCollection(collectionId: number, next: bigint, events: DetCbor[]) {
    if (collectionId === Id.PEER_DIRECTORY) return;
    for (const [id, feed] of this.feeds) {
      if (feed.request.collection_id === collectionId && feed.current < next) this.publish(id, next, events);
    }
  }

  publish(id: number, next: bigint, events: DetCbor[], strings?: string[]) {
    const feed = this.feeds.get(id);
    if (!feed) return;
    check(seq(next) > feed.current);
    const code = denied(this.session, feed.request.collection_id, this.session.receiveScopes);
    if (code) {
      this.feeds.delete(id);
      this.send(5, id, feed.current, code);
      return;
    }
    this.send(1, id, feed.current, next, events, strings);
    feed.current = next;
  }

  async handle(frame: Pwf3Frame, signal: AbortSignal) {
    const m = body(frame.payload);
    const id = uint(m.get(1));
    const view = this.views.get(id);
    if (frame.frameType === 2) {
      check(!view && !this.feeds.has(id) && m.has(3));
      const request = { collection_id: collection(m.get(2)), scope_params: m.get(3)! };
      if (!legacyFeed(request)) return this.send(5, id, 0, E.ERR_INVALID_REQUEST);
      const code = denied(this.session, request.collection_id, this.session.receiveScopes);
      if (code || this.feeds.size >= 4096) return this.send(5, id, 0, code ?? E.ERR_OVERLOADED_BUSY);
      let current: bigint;
      try {
        current = await this.latest(request, signal);
      } catch {
        return this.send(5, id, 0, E.ERR_SCOPE_DENIED);
      }
      if (signal.aborted || denied(this.session, request.collection_id, this.session.receiveScopes)) return;
      if (m.has(4) && seq(m.get(4)) !== current) return this.send(5, id, current, E.ERR_CURSOR_EXPIRED);
      this.feeds.set(id, { request, current });
      return this.send(3, id, current);
    }
    if (frame.frameType === 4) this.feeds.delete(id);
    if (!view) return;
    if (frame.frameType === 3) {
      seq(m.get(2));
      view.ack = true;
      return;
    }
    if (frame.frameType === 1) {
      const events = m.get(4);
      const table = m.get(5) ?? [];
      check(Array.isArray(events) && Array.isArray(table));
      try {
        if (view.ack && await view.commit(seq(m.get(2)), seq(m.get(3)), events, table.map(string), signal)) return;
      } catch {
        // A failed reducer leaves the entire prior snapshot intact.
      }
      if (this.views.get(id) !== view) return;
      this.send(4, id, E.ERR_CURSOR_EXPIRED);
    }
    this.views.delete(id);
    view.reset(frame.frameType === 5 ? uint(m.get(3), 65535) : E.ERR_CURSOR_EXPIRED);
  }
}
