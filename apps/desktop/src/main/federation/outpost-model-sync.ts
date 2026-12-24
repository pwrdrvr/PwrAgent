import { isDeepStrictEqual } from "node:util";
import type { FederationRouter } from "@pwragent/federation/federation-router";
import type { ModelProviderHarness } from "@pwragent/shared/codex-model-providers";
import type {
  OutpostModelProxyProvisioningReason,
  OutpostModelProxyStatusEntry,
} from "@pwragent/shared/outpost-model-proxy";

export const OUTPOST_SYNC_METHOD = "federation.outpostModels.replace.v1";
export const OUTPOST_SYNC_CAPABILITY = "outpost_model_sync_v1";
export type ProxyDeclaration = {
  id: string;
  name: string;
  port: number;
  placeholder: string;
  models?: string[];
  discoverModels?: boolean;
  contextWindowCap?: number;
  harnesses?: ModelProviderHarness[];
  local?: boolean;
};
const conflict = "Codex reserves this ID or a manual [[models.codex.providers]] entry already uses it on the Outpost. Remove the manual entry on the Outpost or choose another proxy ID.";
const failure = "The Outpost could not save the provider list. Check its config and provider limit.";
type SyncResult = "synced" | { conflicts: string[] };
type SyncState = {
  status: SyncStatus;
  connection?: object;
  requested?: ProxyDeclaration[];
  requestedIds?: Set<string>;
  forceNext?: boolean;
  force?: boolean;
  sending?: boolean;
  next?: ProxyDeclaration[];
  time?: number;
  conflicts?: Set<string>;
  reason?: string;
  provisioningReason?: OutpostModelProxyProvisioningReason;
};
type SyncStatus = NonNullable<OutpostModelProxyStatusEntry["provisioning"]>;

export function registerOutpostModelSync(router: FederationRouter, options: {
  pinnedGatewayOnOutpost: () => string | undefined;
  replace: (gateway: string, declarations: unknown) => Promise<SyncResult>;
}) {
  async function sync(origin: string, source: string | undefined, input: unknown) {
    const gateway = options.pinnedGatewayOnOutpost();
    if (!gateway || source !== gateway || origin !== gateway) {
      throw new Error("Only this Outpost's enrolled gateway can configure model proxies.");
    }
    try {
      const status = await options.replace(gateway, input);
      return status === "synced" ? status : { ...status, reason: conflict };
    } catch {
      // Validation and TOML errors can contain input. Never echo them to the wire.
      return { status: "failed" as const, reason: failure };
    }
  }
  router.registerHandler(OUTPOST_SYNC_METHOD, (envelope, source) =>
    sync(envelope.sourceInstanceId, source, envelope.params));
  return sync;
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
    if (proxyId && state?.requestedIds && !state.requestedIds.has(proxyId)) return {};
    if (proxyId && state?.conflicts?.has(proxyId)) {
      return { provisioning: "conflict" as const, provisioningError: conflict };
    }
    return {
      provisioning: state?.status,
      ...(state?.provisioningReason ? { provisioningReason: state.provisioningReason } : {}),
      provisionedAt: state?.time,
      provisioningError: state?.reason,
    };
  }

  reset(): void {
    this.states.clear();
  }

  retry(): void {
    for (const state of this.states.values()) state.force = true;
  }

  update(
    peer: string,
    rows: ProxyDeclaration[] | "offline" | "manual",
    connection?: object,
    manualReason?: OutpostModelProxyProvisioningReason,
  ): void {
    if (typeof rows === "string") {
      this.states.set(peer, {
        status: rows,
        ...(rows === "manual" && manualReason ? { provisioningReason: manualReason } : {}),
      });
      return;
    }
    const previous = this.states.get(peer);
    // A replacement connection must get a complete snapshot, even when empty.
    // A late reply on the old connection must not settle the new request.
    const state: SyncState = previous && previous.connection === connection
      ? previous : { status: "pending", connection };
    // An identical pending or acknowledged snapshot needs no duplicate send.
    // A failed attempt must be eligible on the next reconcile.
    if (!state.force && state.status !== "failed" && isDeepStrictEqual(state.requested, rows)) return;
    this.states.set(peer, state);
    state.forceNext ||= state.force;
    state.force = false;
    state.requested = rows;
    state.requestedIds = new Set(rows.map((row) => row.id));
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
        state.forceNext = false;
        const reply = await this.send(peer, pending).catch(() => "failed");
        if (this.states.get(peer) !== state) return;
        if (state.next) {
          // An edit undone before the acknowledgement needs no second write.
          // Preserve explicit replays and retry a failed delivery.
          if (reply !== "synced" || state.forceNext || !isDeepStrictEqual(pending, state.next)) continue;
          state.next = undefined;
        }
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
