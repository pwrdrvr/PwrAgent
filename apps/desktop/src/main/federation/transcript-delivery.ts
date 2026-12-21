import type { FederationRouterConnection } from "@pwragent/federation/federation-router";
import type { FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";

// Both legacy carriers implement the queue hooks. Keep a bounded number
// of unsent frames per interest, including at the forwarding gateway.
// Once full, expose a sequence gap even if the producer falls silent. The
// receiver retires that epoch and requests a fresh baseline. A v1 reader
// without sequence numbers can only recover via the reconnect handshake.
export class TranscriptDelivery {
  private readonly pending = new Set<string>();
  private gap?: string;
  private retired = false;

  constructor(private readonly connection: FederationRouterConnection) {}

  close() {
    this.retired = true;
    for (const id of this.pending) this.connection.cancelEnvelope?.(id);
    this.pending.clear();
  }

  send(envelope: FederationProtocolEnvelope, sequenced: boolean, allowed: () => boolean) {
    if (this.retired || this.gap || !allowed()) return;
    if (this.pending.size >= 64) {
      if (!sequenced) {
        this.close();
        this.connection.disconnectSlowReader?.();
        return;
      }
      this.gap = [...this.pending].at(-1);
      return;
    }
    const { id } = envelope;
    this.connection.sendEnvelope(envelope, {
      onQueued: () => { this.pending.add(id); },
      beforeWrite: frame => {
        this.pending.delete(id);
        if (this.retired || (this.gap && this.gap !== id)) return;
        this.gap = undefined;
        return allowed() ? frame : undefined;
      },
      onSendError: () => {
        this.pending.delete(id);
        if (this.gap === id) this.gap = undefined;
      },
    });
  }
}
