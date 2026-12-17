import { Pwf3FrameType, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { close, getPwf3Operation, reset, type Operation } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue, SchemaError } from "@pwragent/shared/contracts/pwf3-schema";
import { encodeCbor } from "../pwf3/cbor";
import type { Pwf3Frame } from "../pwf3/codec";
import { authorizeNative } from "./native-rpc";
import type { Session } from "./session";

const { SUB_OPEN, SUB_ACK, EVENT_BATCH, SUB_CLOSE, SUB_RESET } = Pwf3FrameType.EventStream;
type Feed = { operation: Operation; task: AbortController };

export function subscriptionReset(subId: number, reasonCode: E): Pwf3Frame {
  // No authoritative snapshot is available here. This is diagnostic only.
  const current = { epoch: 0n, seq: 0n };
  return { lane: 3, frameType: SUB_RESET, streamId: 0, flags: 0,
    payload: encodeCbor(encodeValue(reset, { subId, current, reasonCode })) };
}

// IDs belong to subscribers. Both ends can independently open the same ID.
// Profiles and roles are immutable on the link. Only grants can narrow.
export class NativeSubscriptions {
  private readonly published = new Map<number, Feed>();
  private readonly watched = new Map<number, Feed>();

  revoke(local: boolean, lost: bigint) {
    const feeds = local ? this.published : this.watched;
    for (const [id, feed] of feeds) {
      if (!(feed.operation.requiredGrantScopes & lost)) continue;
      feeds.delete(id);
      feed.task.abort();
    }
  }

  close() {
    for (const feeds of [this.published, this.watched]) {
      for (const feed of feeds.values()) feed.task.abort();
      feeds.clear();
    }
  }

  // undefined delegates numeric inventory feeds to EventStream. null drops
  // late native data after close, reset or revocation.
  admit(session: Session, sending: boolean, type: number, id: number, map: Map<number, DetCbor>,
    supportsNative?: (method: string) => boolean) {
    const local = (type === SUB_OPEN || type === SUB_CLOSE) !== sending;
    const feeds = local ? this.published : this.watched;
    const topic = map.get(2);
    let feed = feeds.get(id);
    if (type === SUB_OPEN) {
      if (typeof topic !== "string") return;
      const method = topic === "thread" ? "thread.subscribe" : "events.subscribe";
      const denied = authorizeNative(session, sending ? "outgoing" : "incoming", method, map);
      if (denied) return { error: denied };
      if (local && supportsNative && !supportsNative(method)) return { error: E.ERR_PROFILE_UNSUPPORTED };
      if (feed) return { error: E.ERR_INVALID_REQUEST };
      if (feeds.size >= 4096) return { error: E.ERR_OVERLOADED_BUSY };
      const operation = getPwf3Operation(method, topic)!.resolve(map);
      feed = { operation, task: new AbortController() };
      feeds.set(id, feed);
    } else if (!feed) {
      if (type === EVENT_BATCH && map.has(6)) return null;
      if (topic instanceof Map && (type === SUB_ACK || type === SUB_RESET)) {
        if (!sending || type !== SUB_RESET) return null;
        decodeValue(reset, map);
        return { required: 0n, signal: session.signal };
      }
      return;
    } else if (type === SUB_CLOSE || type === SUB_RESET) {
      if (type === SUB_CLOSE) decodeValue(close, map);
      else decodeValue(reset, map);
      feeds.delete(id);
      feed.task.abort();
      return { required: 0n, signal: session.signal };
    } else if (type === SUB_ACK) {
      decodeValue(feed.operation.responseSchema, map);
    } else {
      try {
        decodeValue(feed.operation.streamItemSchema!, map);
      } catch (error) {
        if (!(error instanceof SchemaError)) throw error;
        return { invalidBatch: true } as const;
      }
    }
    return { required: feed.operation.requiredGrantScopes, signal: feed.task.signal };
  }
}
