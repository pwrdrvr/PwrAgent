import type { FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";

export type FederationEnvelopeSendResult = "dispatched" | "queued" | "dropped";

export type FederationEnvelopeSendCallbacks = {
  /**
   * Invoked synchronously if the envelope is buffered in the local outbound
   * send queue instead of being written to the wire immediately.
   */
  onQueued?: () => void;
  /**
   * Invoked right before the envelope is encoded, encrypted, and written to the
   * wire. Return a finalized envelope (for example with a wire-time
   * `deadlineAt`), or `undefined` to skip sending an already-abandoned frame.
   */
  beforeWrite?: (
    envelope: FederationProtocolEnvelope,
  ) => FederationProtocolEnvelope | undefined;
  /** Invoked once the envelope has been handed to the underlying wire socket. */
  onDispatched?: () => void;
  /** Invoked if a queued envelope fails while waiting to flush onto the wire. */
  onSendError?: (error: Error) => void;
};

export type FederationOutboundQueueSocket = {
  readyState: number;
  bufferedAmount: number;
};

const WEBSOCKET_OPEN = 1;

type QueueEntry = {
  envelope: FederationProtocolEnvelope;
  callbacks?: FederationEnvelopeSendCallbacks;
};

/**
 * Per-connection outbound envelope queue that buffers unsent envelopes in FIFO
 * order BEFORE Noise encryption and `socket.send()` when the underlying socket
 * is backed up. Because queued envelopes have not yet advanced the Noise nonce
 * or entered the kernel socket buffer, abandoned requests can be dropped in
 * O(1) and wire deadlines can be stamped at actual dispatch time.
 */
export class FederationOutboundQueue {
  private readonly queue = new Set<QueueEntry>();
  private readonly byId = new Map<string, Set<QueueEntry>>();
  private draining = false;
  private closed = false;

  constructor(
    private readonly socket: FederationOutboundQueueSocket,
    private readonly writeFrame: (envelope: FederationProtocolEnvelope) => void,
    private readonly waitForCapacity: () => Promise<void>,
  ) {}

  get size(): number {
    return this.queue.size;
  }

  send(
    envelope: FederationProtocolEnvelope,
    callbacks?: FederationEnvelopeSendCallbacks,
  ): FederationEnvelopeSendResult {
    if (this.closed || this.socket.readyState !== WEBSOCKET_OPEN) {
      callbacks?.onSendError?.(
        new Error("Federation connection closed while sending."),
      );
      return "dropped";
    }
    if (
      this.queue.size === 0
      && !this.draining
      && this.socket.bufferedAmount === 0
    ) {
      const finalized = callbacks?.beforeWrite
        ? callbacks.beforeWrite(envelope)
        : envelope;
      if (!finalized) {
        return "dropped";
      }
      this.writeFrame(finalized);
      callbacks?.onDispatched?.();
      return "dispatched";
    }

    const entry: QueueEntry = { envelope, callbacks };
    this.queue.add(entry);
    let bucket = this.byId.get(envelope.id);
    if (!bucket) {
      bucket = new Set();
      this.byId.set(envelope.id, bucket);
    }
    bucket.add(entry);
    callbacks?.onQueued?.();
    this.scheduleDrain();
    return "queued";
  }

  /**
   * Remove any unsent envelope matching `envelopeId` before it is encrypted or
   * written to the wire. Returns `true` if at least one queued entry was
   * dropped.
   */
  cancel(envelopeId: string): boolean {
    const bucket = this.byId.get(envelopeId);
    if (!bucket || bucket.size === 0) return false;
    this.byId.delete(envelopeId);
    for (const entry of bucket) {
      this.queue.delete(entry);
    }
    return true;
  }

  dispose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    const remaining = [...this.queue];
    this.queue.clear();
    this.byId.clear();
    if (!error) return;
    for (const entry of remaining) {
      entry.callbacks?.onSendError?.(error);
    }
  }

  private removeEntry(entry: QueueEntry): void {
    this.queue.delete(entry);
    const bucket = this.byId.get(entry.envelope.id);
    if (bucket) {
      bucket.delete(entry);
      if (bucket.size === 0) {
        this.byId.delete(entry.envelope.id);
      }
    }
  }

  private scheduleDrain(): void {
    if (this.draining || this.closed || this.queue.size === 0) return;
    this.draining = true;
    void this.drain();
  }

  private async drain(): Promise<void> {
    // Keep a live cursor across capacity waits. New sends append in FIFO
    // order and cancellation removes entries before the cursor reaches them.
    const entries = this.queue.values();
    try {
      while (!this.closed && this.queue.size > 0) {
        if (this.socket.readyState !== WEBSOCKET_OPEN) {
          this.dispose(new Error("Federation connection closed while sending."));
          return;
        }
        if (this.socket.bufferedAmount > 0) {
          await this.waitForCapacity();
          continue;
        }
        const entry = entries.next().value;
        if (!entry) break;
        this.removeEntry(entry);
        let finalized: FederationProtocolEnvelope | undefined = entry.envelope;
        try {
          if (entry.callbacks?.beforeWrite) {
            finalized = entry.callbacks.beforeWrite(entry.envelope);
          }
          if (!finalized) continue;
          this.writeFrame(finalized);
          entry.callbacks?.onDispatched?.();
        } catch (error) {
          entry.callbacks?.onSendError?.(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
    } finally {
      this.draining = false;
      if (!this.closed && this.queue.size > 0) {
        this.scheduleDrain();
      }
    }
  }
}
