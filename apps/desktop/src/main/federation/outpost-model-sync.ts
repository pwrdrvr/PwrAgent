import type { FederationRouter } from "@pwragent/federation/federation-router";
import type { OutpostModelProxyStatusEntry } from "@pwragent/shared/outpost-model-proxy";

export const OUTPOST_SYNC_METHOD = "federation.outpostModels.replace.v1";
export const OUTPOST_SYNC_CAPABILITY = "outpost_model_sync_v1";
export type ProxyDeclaration = { id: string; name: string; port: number; placeholder: string };
const conflict = "A local provider uses this ID. Rename it or choose another proxy ID.";
const failure = "The Outpost could not save the provider list. Check its config and provider limit.";
type SyncResult = "synced" | { conflicts: string[] };
type SyncState = {
  status: SyncStatus;
  sending?: boolean;
  next?: ProxyDeclaration[];
  time?: number;
  conflicts?: Set<string>;
  reason?: string;
};
type SyncStatus = NonNullable<OutpostModelProxyStatusEntry["provisioning"]>;

export function registerOutpostModelSync(router: FederationRouter, options: {
  pinnedGatewayOnOutpost: () => string | undefined;
  replace: (gateway: string, declarations: unknown) => Promise<SyncResult>;
}): void {
  router.registerHandler(OUTPOST_SYNC_METHOD, async (envelope, source) => {
    const gateway = options.pinnedGatewayOnOutpost();
    if (!gateway || source !== gateway || envelope.sourceInstanceId !== gateway) {
      throw new Error("Only this Outpost's enrolled gateway can configure model proxies.");
    }
    try {
      const status = await options.replace(gateway, envelope.params);
      return status === "synced" ? status : { ...status, reason: conflict };
    } catch {
      // Validation and TOML errors can contain input. Never echo them to the wire.
      return { status: "failed", reason: failure };
    }
  });
}

// RPC latency cannot hold up local route revocation. Each peer receives complete
// snapshots, in order, coalescing superseded edits while an acknowledgement is pending.
export class OutpostModelSync {
  private readonly states = new Map<string, SyncState>();

  constructor(
    private readonly send: (peer: string, rows: ProxyDeclaration[]) => Promise<unknown>,
    private readonly changed: () => void,
  ) {}

  status(peer: string): SyncStatus | undefined {
    return this.states.get(peer)?.status;
  }

  snapshot(peer: string, proxyId?: string) {
    const state = this.states.get(peer);
    if (proxyId && state?.conflicts?.has(proxyId)) {
      return { provisioning: "conflict" as const, provisioningError: conflict };
    }
    return {
      provisioning: state?.status,
      provisionedAt: state?.time,
      provisioningError: state?.reason,
    };
  }

  reset(): void {
    this.states.clear();
  }

  update(peer: string, rows: ProxyDeclaration[] | "offline" | "manual"): void {
    if (typeof rows === "string") {
      this.states.set(peer, { status: rows });
      return;
    }
    const state: SyncState = this.states.get(peer) ?? { status: "pending" };
    this.states.set(peer, state);
    state.next = rows;
    state.status = "pending";
    state.reason = undefined;
    state.time = undefined;
    state.conflicts = undefined;
    if (state.sending) return;
    state.sending = true;
    const drain = async () => {
      while (state.next && this.states.get(peer) === state) {
        const pending = state.next;
        state.next = undefined;
        const reply = await this.send(peer, pending).catch(() => "failed");
        if (this.states.get(peer) !== state) return;
        if (state.next) continue;
        // Display only protocol-defined messages, never arbitrary peer text or errors.
        const reason = reply && typeof reply === "object" && "reason" in reply ? reply.reason : undefined;
        if (reason === conflict && reply && typeof reply === "object" && "conflicts" in reply
          && Array.isArray(reply.conflicts) && reply.conflicts.every((id) => typeof id === "string")) {
          state.conflicts = new Set(reply.conflicts);
        }
        state.status = reply === "synced" || state.conflicts ? "synced" : "failed";
        state.time = state.status === "synced" ? Date.now() : undefined;
        state.reason = reason === failure ? reason : undefined;
      }
      state.sending = false;
      this.changed();
    };
    void drain();
  }
}
