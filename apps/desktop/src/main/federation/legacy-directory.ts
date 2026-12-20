import { randomUUID } from "node:crypto";
import { FEDERATION_PROTOCOL_VERSION, type FederationPeerSummary, type FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import type { FederationRouterConnection } from "./federation-router";
import { FederationReplacementReceiver, replacementPages, type FederationReplacementPage } from "./federation-replacement-pages";
import type { DirectoryEngine } from "./federation-coordinator";

export const directoryPage = "federation.peerDirectoryPage";
export const directoryDelta = "federation.peerDirectoryDelta";

type Delta = { epoch: string; base: number; seq: number; upserts: FederationPeerSummary[]; removes: string[] };

// The hello requests a snapshot and ordered changes for this socket. An
// older peer only knows replacement pages. Never send both representations.
export function legacyDirectory(local: string, connection: FederationRouterConnection): DirectoryEngine {
  let epoch = randomUUID();
  let seq = 0;
  function send(method: string, params: unknown) {
    connection.sendEnvelope({
      id: "federation-peers:" + randomUUID(), kind: "notification", method, params,
      protocolVersion: FEDERATION_PROTOCOL_VERSION, sourceInstanceId: local,
      targetInstanceId: connection.peerId, createdAt: Date.now(),
    });
  }
  return {
    publish(change, snapshot) {
      if (!connection.peerDirectoryPaging) {
        if (change.initial) connection.sendEnvelope({
          id: "federation-peers:" + randomUUID(), kind: "error",
          error: { code: "navigation_upgrade_required",
            message: "Upgrade this PwrAgent peer and its gateways: bounded peer-directory paging is required." },
          protocolVersion: FEDERATION_PROTOCOL_VERSION, sourceInstanceId: local,
          targetInstanceId: connection.peerId, createdAt: Date.now(),
        });
        return;
      }
      if (!connection.peerDirectoryDelta || change.initial) {
        epoch = randomUUID();
        seq = 0;
        for (const page of replacementPages(Array.from(snapshot(), row => row.peer))) {
          send(directoryPage, connection.peerDirectoryDelta ? { ...page, generation: epoch } : page);
        }
        return;
      }
      // Match the legacy page budget, including space for the envelope.
      const parts = [...change.upserts.map(row => row.peer), ...change.removes];
      for (const page of replacementPages(parts)) {
        const delta: Delta = { epoch, base: seq, seq: ++seq, upserts: [], removes: [] };
        for (const item of page.entries) {
          if (typeof item === "string") delta.removes.push(item);
          else delta.upserts.push(item);
        }
        send(directoryDelta, delta);
      }
    },
  };
}

export class LegacyDirectoryReceiver {
  private readonly receiver = new FederationReplacementReceiver<FederationPeerSummary>();
  private epoch?: string;
  private seq = 0;

  receive(envelope: Extract<FederationProtocolEnvelope, { kind: "notification" }>, connection?: FederationRouterConnection) {
    if (envelope.method === directoryPage) {
      const page = envelope.params as FederationReplacementPage<FederationPeerSummary>;
      const peers = this.receiver.accept(page);
      if (!peers) return;
      this.epoch = page.generation;
      this.seq = 0;
      return { peers };
    }
    if (envelope.method !== directoryDelta || !connection?.peerDirectoryDelta) return;
    const delta = envelope.params as Delta;
    if (!this.epoch || delta?.epoch !== this.epoch || !Number.isSafeInteger(delta.base)
      || delta.base < 0 || !Number.isSafeInteger(delta.seq) || delta.seq !== delta.base + 1 || !Array.isArray(delta.upserts) || !Array.isArray(delta.removes)
      || delta.upserts.length + delta.removes.length > 100
      || !delta.removes.every(id => typeof id === "string") || !delta.upserts.every(row => typeof row?.id === "string")
      || new Set([...delta.removes, ...delta.upserts.map(row => row.id)]).size !== delta.upserts.length + delta.removes.length
      || Buffer.byteLength(JSON.stringify(delta)) > 256 * 1024 || delta.base > this.seq) {
      // No legacy replay RPC. Reopening the ordered interest obtains a
      // new snapshot and cannot reuse a binding with a missing prefix.
      connection.disconnectSlowReader?.();
      return;
    }
    if (delta.seq <= this.seq) return;
    this.seq = delta.seq;
    return { peers: delta.upserts, removes: delta.removes };
  }
}
