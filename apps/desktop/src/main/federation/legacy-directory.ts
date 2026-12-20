import { randomUUID } from "node:crypto";
import { FEDERATION_PROTOCOL_VERSION, type FederationPeerSummary, type FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import type { FederationRouterConnection } from "./federation-router";
import { FederationReplacementReceiver, replacementPages, STAGING_TTL_MS, type FederationReplacementPage } from "./federation-replacement-pages";
import type { DirectoryRow } from "@pwragent/owner-core/owner-directory";
import type { DirectoryEngine } from "./federation-coordinator";

export const directoryPage = "federation.peerDirectoryPage";
export const directoryDelta = "federation.peerDirectoryDelta";

export type LegacyPeer = FederationPeerSummary & { routeRevision?: string };

function entry(row: DirectoryRow): LegacyPeer {
  return row.routeRevision ? { ...row.peer, routeRevision: row.routeRevision } : row.peer;
}

type Delta = { epoch: string; base: number; seq: number; upserts: LegacyPeer[]; removes: string[] };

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
        for (const page of replacementPages(Array.from(snapshot(), row => connection.peerDirectoryDelta ? entry(row) : row.peer))) {
          send(directoryPage, connection.peerDirectoryDelta ? { ...page, generation: epoch } : page);
        }
        return;
      }
      // Match the legacy page budget, including space for the envelope.
      const parts = [...change.upserts.map(entry), ...change.removes];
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
  readonly pages = new FederationReplacementReceiver<LegacyPeer>();
  private epoch?: string;
  private seq = 0;

  receive(envelope: Extract<FederationProtocolEnvelope, { kind: "notification" }>, connection?: FederationRouterConnection) {
    if (envelope.method === directoryPage) {
      const page = envelope.params as FederationReplacementPage<LegacyPeer>;
      const peers = this.pages.accept(page);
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

// Keep cursor state for every source. Only incomplete snapshots consume
// a staging slot, with a deadline fixed by the first page of a generation.
export class LegacyDirectoryReceivers {
  private readonly receivers = new Map<string, LegacyDirectoryReceiver>();
  private readonly staging = new Map<string, ReturnType<typeof setTimeout>>();

  private release(source: string) {
    clearTimeout(this.staging.get(source));
    this.staging.delete(source);
    this.receivers.get(source)?.pages.discardPending();
  }

  delete(source: string) {
    this.release(source);
    this.receivers.delete(source);
  }

  clear() {
    for (const source of this.staging.keys()) this.release(source);
    this.receivers.clear();
  }

  receive(source: string, envelope: Extract<FederationProtocolEnvelope, { kind: "notification" }>,
    connection?: FederationRouterConnection) {
    let receiver = this.receivers.get(source);
    if (!receiver) {
      receiver = new LegacyDirectoryReceiver();
      this.receivers.set(source, receiver);
    }
    const before = receiver.pages.pendingGeneration;
    try {
      return receiver.receive(envelope, connection);
    } finally {
      const after = receiver.pages.pendingGeneration;
      if (before !== after) {
        clearTimeout(this.staging.get(source));
        this.staging.delete(source);
        if (after !== undefined) {
          if (this.staging.size >= 4) this.release(this.staging.keys().next().value!);
          this.staging.set(source, setTimeout(() => this.release(source), STAGING_TTL_MS));
        }
      }
    }
  }
}
