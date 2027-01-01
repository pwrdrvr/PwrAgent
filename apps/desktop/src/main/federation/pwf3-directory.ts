import type { DirectoryRow } from "@pwragent/owner-core/owner-directory";
import { isCelestialIconId } from "@pwragent/shared/contracts/celestial";
import {
  isFederationCapability,
  sanitizeFederationBuildInfo,
  sanitizeFederationHostInfo,
  type FederationCapability,
  type FederationPeerSummary,
} from "@pwragent/shared/contracts/federation";
import type { PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";

function defined<T extends object>(value: T) {
  for (const [key, field] of Object.entries(value)) if (field === undefined) Reflect.deleteProperty(value, key);
  return value;
}

const entriesWithBuild = new WeakMap<DirectoryRow, PeerDirectoryEntry>();
const entriesWithoutBuild = new WeakMap<DirectoryRow, PeerDirectoryEntry>();

export function nativeEntry(
  row: DirectoryRow,
  options?: { includeHostBuild?: boolean },
): PeerDirectoryEntry {
  const includeHostBuild = options?.includeHostBuild === true;
  const cache = includeHostBuild ? entriesWithBuild : entriesWithoutBuild;
  const cached = cache.get(row);
  if (cached) return cached;
  const { peer, features, profiles } = row;
  const { role, status, capabilities, permissionRole, protocolVersion, navigationQueryProtocol, resourceCheckoutProtocol,
    endpoint, profileName, celestialIcon, notes, receiverPermissions, host, lastConnectedAt, lastActivityAt,
    revokedAt, unavailableReason } = peer;
  const sanitizedBuild = includeHostBuild
    ? sanitizeFederationBuildInfo(host?.build)
    : undefined;
  const entry = {
    peerId: peer.id, displayName: peer.label, domainProfiles: profiles, coreFeatures: features,
    statusFlags: status === "connected" ? 1 : 0,
    desktop: defined({
      routeRevision: row.routeRevision,
      role, status, capabilities, permissionRole, protocolVersion, navigationQueryProtocol, resourceCheckoutProtocol,
      endpoint, profileName, celestialIcon, notes, receiverPermissions: receiverPermissions && defined({ ...receiverPermissions }), lastConnectedAt, lastActivityAt,
      revokedAt, unavailableReason,
      host: host && defined({
        ...host,
        build: sanitizedBuild && defined({ ...sanitizedBuild }),
        codexSandbox: host.codexSandbox && defined({ ...host.codexSandbox }),
        outpost: host.outpost && defined({ ...host.outpost, retainUntil: host.outpost.retainUntil ?? undefined }),
      }),
    }),
  };
  cache.set(row, entry);
  return entry;
}

export function directorySummary(row: PeerDirectoryEntry): FederationPeerSummary {
  const meta = row.desktop;
  if (!meta || (meta.status === "connected") !== !!(row.statusFlags & 1)) throw new Error("Invalid directory row");
  const { host, celestialIcon, routeRevision: _route, ...fields } = meta;
  return {
    ...fields, id: row.peerId, label: row.displayName,
    capabilities: meta.capabilities.filter(isFederationCapability),
    celestialIcon: isCelestialIconId(celestialIcon) ? celestialIcon : undefined,
    host: host && sanitizeFederationHostInfo({
      ...host,
      outpost: host.outpost && { ...host.outpost, retainUntil: host.outpost.retainUntil ?? null },
    }),
  };
}

// A PWF3 migration freezes the original capability list. The direct peer's
// current self row can establish Factory wire support under an existing Factory
// grant. Never import permissions (including Factory v2) from the directory.
export function factoryPeerCapabilities(
  peer: string,
  saved: readonly FederationCapability[],
  self: Pick<PeerDirectoryEntry, "peerId" | "desktop" | "statusFlags"> | undefined,
): readonly FederationCapability[] {
  if (!saved.includes("factory_federation_v2")
    || self?.peerId !== peer || !(self.statusFlags & 1) || self.desktop?.status !== "connected"
    || self.desktop.permissionRole === "contained" || self.desktop.revokedAt !== undefined) return saved;
  const advertised = self.desktop.capabilities;
  const wire = (["factory_federation_v3", "factory_verify_retry"] as const)
    .filter(cap => !saved.includes(cap) && advertised.includes(cap));
  return wire.length ? [...saved, ...wire] : saved;
}
