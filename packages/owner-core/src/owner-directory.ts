import { isDeepStrictEqual } from "node:util";
import type { FederationPeerRole, FederationPeerSummary } from "@pwragent/shared/contracts/federation";

export interface DirectoryRow {
  peer: FederationPeerSummary;
  features: bigint;
  profiles: ReadonlyMap<number, number>;
  // A change of route can change visibility without changing the displayed row.
  via?: string;
  source?: string;
  carrier?: number;
  routeRevision?: string;
}

export interface DirectoryChange {
  upserts: readonly DirectoryRow[];
  removes: readonly string[];
  initial: boolean;
}

export interface DirectorySink {
  principal: string;
  binding: object;
  // A recipient can change encoding on the same authenticated connection.
  projection?: string;
  visible(row: DirectoryRow): boolean;
  deliver(change: DirectoryChange, snapshot: () => IterableIterator<DirectoryRow>): void;
  failed(error: unknown): void;
}

interface View {
  binding: object;
  projection?: string;
  rows: Map<string, DirectoryRow>;
}

// Only the owning runtime supplies route and grant decisions. Subscribers
// share immutable rows, never another principal's membership or cursor.
export class OwnerDirectory {
  private readonly views = new Map<string, View>();
  private readonly inventory = new Map<string, DirectoryRow>();
  private timer?: ReturnType<typeof setTimeout>;
  private dirty?: Set<string>;
  private needsRefresh = false;

  // Point reads, local listings and outgoing projections must use exactly
  // the same precedence for direct links, enrollment and discovery hints.
  resolve(id: string, stored: FederationPeerSummary | undefined, advertised: FederationPeerSummary | undefined,
    direct: {
      capabilities: readonly FederationPeerSummary["capabilities"][number][];
      navigationQueryProtocol?: 2;
      resourceCheckoutProtocol?: 2;
    } | undefined,
    context: {
      self: boolean;
      label(): string;
      role(): FederationPeerSummary["role"];
      live(): boolean;
      version?: number;
      connectedAt?: number;
    }): FederationPeerSummary | undefined {
    if (!direct && !stored && !advertised) return undefined;
    const strictestRole = (
      left?: FederationPeerRole,
      right?: FederationPeerRole,
    ): FederationPeerRole | undefined =>
      left === "contained" || right === "contained" ? "contained" : left ?? right;

    if (direct) {
      const existing = stored ?? advertised;
      const liveSelf =
        advertised && context.self
          ? advertised
          : undefined;
      return {
        id,
        label: liveSelf?.label || existing?.label || context.label(),
        role: existing?.role ?? context.role(),
        permissionRole: existing?.permissionRole,
        status: "connected",
        capabilities: [...direct.capabilities],
        resourceCheckoutProtocol: direct.resourceCheckoutProtocol,
        navigationQueryProtocol: direct.navigationQueryProtocol,
        protocolVersion: context.version ?? existing?.protocolVersion,
        endpoint: existing?.endpoint,
        profileName: liveSelf?.profileName ?? existing?.profileName,
        notes: liveSelf?.notes ?? existing?.notes,
        host: liveSelf?.host ?? existing?.host,
        receiverPermissions: liveSelf?.receiverPermissions ?? existing?.receiverPermissions,
        lastConnectedAt: context.connectedAt ?? existing?.lastConnectedAt,
        lastActivityAt: existing?.lastActivityAt,
        revokedAt: existing?.revokedAt,
        unavailableReason: existing?.unavailableReason,
        canRevoke: Boolean(stored),
      };
    }

    if (stored && (stored.status === "revoked" || stored.revokedAt !== undefined)) {
      return {
        ...stored,
        status: "revoked",
        permissionRole: strictestRole(stored.permissionRole, advertised?.permissionRole),
        navigationQueryProtocol: undefined,
        resourceCheckoutProtocol: undefined,
        canRevoke: true,
      };
    }

    if (advertised && stored) {
      // A live relayed route takes precedence over a stale offline direct
      // enrollment while preserving local revocation ownership and never
      // widening containment. When the advertisement is not connected or its
      // relay route is no longer live in the router, keep the stored peer's
      // metadata with a non-connected status.
      const live =
        advertised.status === "connected"
        && context.live();
      if (!live) {
        return {
          ...stored,
          status: advertised.status === "revoked" ? "revoked" : "disconnected",
          permissionRole: strictestRole(stored.permissionRole, advertised.permissionRole),
          navigationQueryProtocol: undefined,
          resourceCheckoutProtocol: undefined,
          unavailableReason: advertised.unavailableReason ?? stored.unavailableReason,
          canRevoke: true,
        };
      }
      return {
        ...stored,
        ...advertised,
        status: "connected",
        label: advertised.label || stored.label,
        profileName: advertised.profileName ?? stored.profileName,
        permissionRole: strictestRole(stored.permissionRole, advertised.permissionRole),
        capabilities: [...advertised.capabilities],
        navigationQueryProtocol: advertised.navigationQueryProtocol,
        resourceCheckoutProtocol: advertised.resourceCheckoutProtocol,
        protocolVersion: advertised.protocolVersion ?? stored.protocolVersion,
        endpoint: advertised.endpoint ?? stored.endpoint,
        notes: advertised.notes ?? stored.notes,
        host: advertised.host ?? stored.host,
        receiverPermissions: advertised.receiverPermissions ?? stored.receiverPermissions,
        lastConnectedAt: advertised.lastConnectedAt ?? stored.lastConnectedAt,
        lastActivityAt: advertised.lastActivityAt ?? stored.lastActivityAt,
        celestialIcon: advertised.celestialIcon ?? stored.celestialIcon,
        canRevoke: true,
      };
    }

    if (advertised) {
      if (advertised.status !== "connected" || !context.live()) {
        return {
          ...advertised,
          status: advertised.status === "connected" ? "disconnected" : advertised.status,
          capabilities: [],
          navigationQueryProtocol: undefined,
          resourceCheckoutProtocol: undefined,
          canRevoke: false,
        };
      }
      return {
        ...advertised,
        canRevoke: false,
      };
    }

    return {
      ...stored!,
      status: stored!.status === "connected" ? "disconnected" : stored!.status,
      navigationQueryProtocol: undefined,
      resourceCheckoutProtocol: undefined,
      canRevoke: true,
    };
  }

  snapshot(visible: (peer: FederationPeerSummary) => boolean) {
    return Array.from(this.inventory.values()).filter(row => visible(row.peer));
  }

  invalidate(read: (ids?: ReadonlySet<string>) => Iterable<DirectoryRow>, subscribers: () => Iterable<DirectorySink>,
    keys: Iterable<string> | undefined, onError: (error: unknown) => void) {
    if (!this.timer && this.inventory.size && !this.needsRefresh) this.dirty = new Set();
    if (!keys) this.dirty = undefined;
    else if (this.dirty) for (const id of keys) this.dirty.add(id);
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      const dirty = this.dirty;
      this.dirty = undefined;
      let candidates: DirectoryRow[];
      let sinks: DirectorySink[];
      try {
        candidates = [...read(dirty)];
        sinks = [...subscribers()];
      } catch (error) {
        // Never expose a partially read inventory. The next invalidation
        // has to cover these keys even if it concerns a different peer.
        this.needsRefresh = true;
        onError(error);
        return;
      }
      this.needsRefresh = false;
      const next = this.inventory;
      const removed = new Set(dirty ?? next.keys());
      const changed = new Set<string>();
      const content = new Set<string>();
      for (const row of candidates) {
        const id = row.peer.id;
        removed.delete(id);
        const prior = next.get(id);
        if (prior && isDeepStrictEqual(row, prior)) continue;
        next.set(id, row);
        changed.add(id);
        if (!prior || prior.routeRevision !== row.routeRevision || prior.features !== row.features
          || !isDeepStrictEqual(prior.profiles, row.profiles) || !isDeepStrictEqual(prior.peer, row.peer)) content.add(id);
      }
      for (const id of removed) if (next.delete(id)) changed.add(id);
      const stale = new Set(this.views.keys());
      for (const sink of sinks) {
        const id = sink.principal;
        stale.delete(id);
        const previous = this.views.get(id);
        const initial = previous?.binding !== sink.binding;
        const reproject = !initial && previous.projection !== sink.projection;
        const rows = initial ? new Map<string, DirectoryRow>() : previous.rows;
        const upserts: DirectoryRow[] = [];
        const removes: string[] = [];
        try {
          // Keep the old membership so withdrawals in this same batch are
          // delivered alongside the updated encoding of retained entries.
          const keys = reproject ? new Set([...rows.keys(), ...changed]) : initial ? next.keys() : changed;
          for (const key of keys) {
            const row = next.get(key);
            if (row && sink.visible(row)) {
              const old = rows.get(key);
              rows.set(key, row);
              if (!old || reproject || content.has(key)) upserts.push(row);
            } else if (rows.delete(key)) removes.push(key);
          }
          this.views.set(id, { binding: sink.binding, projection: sink.projection, rows });
          if (initial || upserts.length || removes.length) {
            sink.deliver({ initial, upserts, removes }, () => rows.values());
          }
        } catch (error) {
          this.views.delete(id);
          sink.failed(error);
        }
      }
      for (const id of stale) this.views.delete(id);
    }, 100);
  }

  forget(principal: string) {
    this.views.delete(principal);
  }

  dispose() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.dirty = undefined;
    this.inventory.clear();
    this.views.clear();
  }
}
