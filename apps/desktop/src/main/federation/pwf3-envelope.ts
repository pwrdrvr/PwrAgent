import { PWF3_THREADS_CORE, Pwf3GrantScope } from "@pwragent/shared/contracts/pwf3";
import type { FederationCapability, FederationProtocolEnvelope as Envelope } from "@pwragent/shared/contracts/federation";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { body, record, tuple, uint } from "@pwragent/federation/pwf3-navigation/wire";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { streamRpcItems } from "@pwragent/federation/pwf3-streams/bulk-blob";
import { federationEnvelopeCodec as codec, type FederationClientWebSocketClient } from "./federation-transport";
import { carriesThreadFiles, ThreadFileGrantLost } from "./federation-router";
import { carrierLabel, recordEnvelopeMethod, selectPwf3Method } from "./pwf3-telemetry";
import type { CarrierConfig } from "./pwf3-carrier-host";

type Callbacks = Parameters<NonNullable<CarrierConfig["adaptClient"]>>[1];
const limit = 32 * 1024 * 1024;
const chunk = 128 * 1024;

class Parts {
  private readonly chunks: Buffer[] = [];
  size = 0;

  append(index: number, value: unknown) {
    if (index !== this.chunks.length || !(value instanceof Uint8Array) || !value.length
      || this.size + value.length > limit || index >= 512) throw new Error("Invalid federation fragment");
    this.chunks.push(Buffer.from(value));
    this.size += value.length;
  }

  decode() {
    const envelope = codec.decodeEnvelope(Buffer.concat(this.chunks, this.size));
    if (!envelope) throw new Error("Invalid federation envelope");
    return envelope;
  }
}

interface Pending {
  resolve(): void;
  reject(error: Error): void;
  result?: Parts;
}

/**
 * Requests that crossed one link in either direction and have no reply yet.
 * A caller can give up without telling the link, so each entry also expires
 * after the caller's own time limit. Clocks of the two machines may differ:
 * only the length of the limit is used.
 */
export class OpenRequests {
  private readonly expiry = new Map<string, number>();

  constructor(private readonly now = () => performance.now()) {}

  track(envelope: Envelope) {
    if (envelope.kind === "request") {
      const { id, deadlineAt, createdAt } = envelope;
      const limitMs = deadlineAt === undefined ? 60000 : Math.max(0, deadlineAt - createdAt);
      this.expiry.delete(id);
      this.expiry.set(id, this.now() + (Number.isFinite(limitMs) ? limitMs : 60000));
      if (this.expiry.size > 4096) this.expiry.delete(this.expiry.keys().next().value!);
    } else if ((envelope.kind === "response" || envelope.kind === "error") && envelope.requestId) {
      this.expiry.delete(envelope.requestId);
    }
  }

  get active() {
    const now = this.now();
    for (const [id, expires] of this.expiry) {
      if (expires > now) return true;
      this.expiry.delete(id);
    }
    return false;
  }
}

// A transport ACK confirms receipt only. Application responses still travel
// through the authenticated router and retain their original request IDs.
export class EnvelopeLink {
  private readonly pending = new Map<number, Pending>();
  private readonly reads = new Map<string, (bytes: Buffer) => Promise<void>>();
  private partial = new Parts();
  private receiving = false;
  private queued: { envelope: Envelope; size: number }[] = [];
  private buffered = 0;
  private outgoing = Promise.resolve();
  private count = 0;
  private readonly open = new OpenRequests();
  readonly client: FederationClientWebSocketClient;

  constructor(private readonly session: Session, capabilities: FederationCapability[], private readonly callbacks: Callbacks,
    resourceCheckoutProtocol?: 2, private readonly localInstanceId?: string) {
    const signal = session.signal;
    signal.addEventListener("abort", () => {
      for (const item of this.pending.values()) item.reject(new Error("Federation session closed"));
      this.pending.clear();
      this.reads.clear();
      this.queued = [];
    }, { once: true });
    const allowsThreadFiles = (scopes: bigint) => !signal.aborted
      && capabilities.includes("turn_input_blobs")
      && (session.profiles?.get(PWF3_THREADS_CORE) ?? 0) >= 2
      && Boolean(scopes & Pwf3GrantScope.SCOPE_BLOB_WRITE);
    const pwf3ThreadFiles = {
      canReceive: () => allowsThreadFiles(session.receiveScopes),
      canSend: () => allowsThreadFiles(session.peerReceiveScopes),
    };
    const send: FederationClientWebSocketClient["sendEnvelope"] = (envelope, hooks) => {
      void enqueue(envelope, hooks).catch(error => {
        hooks?.onSendError?.(error);
        if (!(error instanceof ThreadFileGrantLost)) session.close();
      });
    };
    const enqueue = (envelope: Envelope, hooks?: Parameters<typeof send>[1]) => {
      if (this.count >= 1024 || signal.aborted) return Promise.reject(new Error("Federation link unavailable"));
      this.count++;
      hooks?.onQueued?.();
      const written = this.outgoing.then(async () => {
        signal.throwIfAborted();
        const next = hooks?.beforeWrite ? hooks.beforeWrite(envelope) : envelope;
        if (!next) return;
        // GRANT_RENEW can arrive after routing but before this queue drains.
        if (carriesThreadFiles(next) && !pwf3ThreadFiles.canSend()) {
          throw new ThreadFileGrantLost("Thread attachments require PWF3 THREADS_CORE v2 with blob write.");
        }
        return { acknowledged: await this.transmit(next) };
      });
      // The next envelope waits only for this one to reach the carrier. Its
      // acknowledgement takes a round trip, so waiting for that would limit
      // the link to one envelope per round trip.
      const work = written.then(async sent => {
        if (!sent) return;
        await sent.acknowledged();
        hooks?.onDispatched?.();
      }).finally(() => { this.count--; });
      this.outgoing = written.then(() => {}, () => {});
      void work.catch((error) => {
        if (!(error instanceof ThreadFileGrantLost)) session.close();
      });
      return work;
    };
    this.client = {
      pwf3ThreadFiles,
      streamBarrier: true, capabilities, resourceCheckoutProtocol, navigationQueryProtocol: 2, peerDirectoryPaging: true,
      sessionId: "federation-session:" + Buffer.from(session.sessionBindingId!).toString("hex"),
      close: () => session.close(), sendEnvelope: send, sendEnvelopeWithBackpressure: envelope => enqueue(envelope),
      startReceiving: () => {
        if (this.receiving || signal.aborted) return;
        this.receiving = true;
        for (const item of this.queued.splice(0)) this.deliver(item.envelope, item.size);
        this.buffered = 0;
      },
    };
  }

  /** Work the frame layer cannot see: it acknowledges a request before the reply exists. */
  get busy() {
    return this.count > 0 || this.queued.length > 0 || this.open.active;
  }

  deliver(envelope: Envelope, size: number) {
    if (this.session.signal.aborted) return;
    if (!this.receiving) {
      if ((this.buffered += size) > limit || this.queued.length >= 512) throw new Error("Federation receive queue full");
      this.queued.push({ envelope, size });
      return;
    }
    this.open.track(envelope);
    this.callbacks.onEnvelopeTransfer?.({ direction: "received", envelope, byteCount: size, dataByteCount: size });
    recordEnvelopeMethod(this.session, envelope, "received", this.localInstanceId);
    this.callbacks.onEnvelope?.(envelope);
  }

  private async transmit(envelope: Envelope) {
    if (envelope.kind === "blob_chunk") throw new ThreadFileGrantLost("Use a native resource for attachments.");
    const bytes = codec.encodeEnvelope(envelope);
    if (bytes.length > limit) throw new Error("Federation envelope too large");
    this.open.track(envelope);
    const respond = (envelope.kind === "response" || envelope.kind === "error") && envelope.requestId
      ? this.reads.get(envelope.requestId) : undefined;
    const route = envelope.hopCount || (envelope.targetInstanceId && envelope.targetInstanceId !== this.session.peer)
      ? "routed" : "direct";
    const acknowledgements: Promise<void>[] = [];
    if (respond) await respond(bytes);
    else {
      const read = envelope.kind === "request" && envelope.method === "backend.readThread";
      for (let offset = 0; offset < bytes.length; offset += chunk) {
        const last = offset + chunk >= bytes.length;
        const id = this.session.allocateRpcId();
        const streaming = read && last;
        let release!: () => void;
        const written = new Promise<void>(resolve => { release = resolve; });
        const ack = new Promise<void>((resolve, reject) => {
          this.pending.set(id, { resolve, reject, result: streaming ? new Parts() : undefined });
          const method = streaming ? "backend.readThread" : "federation.envelope";
          selectPwf3Method(method, route, carrierLabel(this.session));
          this.session.request(id, method, 60000,
            tuple(offset / chunk, bytes.subarray(offset, offset + chunk), last), this.session.signal,
            undefined, release);
        });
        // A read may itself issue requests in the opposite direction.
        if (streaming) void ack.catch(() => this.session.close());
        else acknowledgements.push(ack);
        void ack.catch(() => {});
        // Push the next frame after this one leaves the mux. Two queued frames
        // could swap if only the smaller one fits the remaining credit. A
        // refused or expired request settles its ACK without ever being sent.
        await Promise.race([written, ack]);
      }
    }
    return async () => {
      await Promise.all(acknowledgements);
      this.sent(envelope, bytes.length);
    };
  }

  sent(envelope: Envelope, size: number) {
    recordEnvelopeMethod(this.session, envelope, "sent");
    this.callbacks.onEnvelopeTransfer?.({ direction: "sent", envelope, byteCount: size, dataByteCount: size });
  }

  async handle(frame: Pwf3Frame, signal: AbortSignal) {
    const { streamId, frameType, payload } = frame;
    if (frameType !== 1) {
      const pending = this.pending.get(streamId);
      if (!pending) return false;
      if (frameType === 5 && pending.result) {
        const item = body(payload);
        pending.result.append(uint(item.get(1)), item.get(2));
        return true;
      }
      this.pending.delete(streamId);
      if (frameType !== 2) pending.reject(new Error("Federation RPC rejected"));
      else {
        if (pending.result) this.deliver(pending.result.decode(), pending.result.size);
        pending.resolve();
      }
      return true;
    }
    const rpc = body(payload);
    const method = rpc.get(1);
    if (method !== "federation.envelope" && method !== "backend.readThread") return false;
    const part = record(rpc.get(3));
    const parts = this.partial;
    parts.append(uint(part.get(1)), part.get(2));
    if (part.get(3) === true) {
      this.partial = new Parts();
      const envelope = parts.decode();
      if (envelope.kind === "request" && envelope.method === "backend.readThread" && method !== envelope.method) {
        throw new Error("Expected registered thread stream");
      }
      if (envelope.kind === "blob_chunk") throw new Error("Use bulk transfer for attachments");
      if (method === "backend.readThread") {
        if (envelope.kind !== "request" || envelope.method !== method || this.reads.has(envelope.id)) {
          throw new Error("Invalid thread read");
        }
        await new Promise<void>((resolve, reject) => {
          const cancel = () => resolve();
          signal.addEventListener("abort", cancel, { once: true });
          this.reads.set(envelope.id, async bytes => {
            try {
              await streamRpcItems(streamId, bytes, item => this.session.sendStream(item), signal);
              resolve();
            } catch (error) {
              reject(error);
              throw error;
            }
          });
          this.deliver(envelope, parts.size);
        }).finally(() => this.reads.delete(envelope.id));
      } else this.deliver(envelope, parts.size);
    }
    if (!signal.aborted) this.session.send({ lane: 2, frameType: 2, streamId, flags: 0, payload: fields(true) });
    return true;
  }
}
