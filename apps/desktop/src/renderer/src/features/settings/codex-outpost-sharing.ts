import {
  isOutpostDiagnosticPeer,
  outpostProxyPeers,
  suggestOutpostModelProxyId,
  type OutpostModelProxyConfig,
} from "@pwragent/shared/outpost-model-proxy";
import type { FederationPeerSummary } from "@pwragent/shared/contracts/federation";

// visiblePeers marks directory-only siblings as non-revocable. They can
// retain an existing manual grant, but are not enrolled on this gateway.
export function selectableOutposts(peers: readonly FederationPeerSummary[], gatewayId?: string) {
  return peers.filter((peer) => peer.canRevoke && peer.id !== gatewayId
    && peer.host?.outpost?.kind === "outpost" && peer.status !== "revoked" && !peer.revokedAt);
}

/** Outposts visible in Federation that are not directly enrolled on this host (siblings or legacy peers). */
export function unselectableOutposts(peers: readonly FederationPeerSummary[], gatewayId?: string) {
  const selectableIds = new Set(selectableOutposts(peers, gatewayId).map((peer) => peer.id));
  return peers.filter((peer) =>
    peer.id !== gatewayId && !selectableIds.has(peer.id) && isOutpostDiagnosticPeer(peer));
}

export type OutpostSharing = { mode: "off" | "selected" | "all"; ids: string[] };

export function readSharing(proxy?: OutpostModelProxyConfig): OutpostSharing {
  return {
    mode: !proxy || proxy.enabled === false ? "off" : proxy.allOutposts ? "all" : "selected",
    ids: proxy ? outpostProxyPeers(proxy) : [],
  };
}

export function updateSharing(
  proxies: readonly OutpostModelProxyConfig[],
  provider: { id: string; name: string },
  sharing: OutpostSharing,
): OutpostModelProxyConfig[] {
  const previous = proxies.find((proxy) => proxy.codexProviderId === provider.id);
  if (sharing.mode === "off") return proxies.filter((proxy) => proxy.codexProviderId !== provider.id);
  if (sharing.mode === "selected" && !sharing.ids.length) throw new Error("Select at least one Outpost.");
  const listener = previous ?? proxies.find((proxy) => proxy.codexProviderId);
  const next: OutpostModelProxyConfig = {
    id: previous?.id ?? suggestOutpostModelProxyId(provider.id, new Set(proxies.map((proxy) => proxy.id))),
    name: previous?.name ?? provider.name,
    codexProviderId: provider.id,
    upstreamUrl: "",
    listenHost: listener?.listenHost,
    listenPort: listener?.listenPort,
    authorizedPeerId: sharing.mode === "all" ? "" : sharing.ids[0]!,
    ...(sharing.mode === "all" ? { allOutposts: true } : { additionalPeerIds: sharing.ids.slice(1) }),
  };
  return previous ? proxies.map((proxy) => proxy === previous ? next : proxy) : [...proxies, next];
}
