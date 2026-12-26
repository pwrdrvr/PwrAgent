import type { CelestialIconId } from "@pwragent/shared/contracts/celestial";
import type {
  FederationActiveConnection,
  FederationActivitySeries,
  FederationHealthStatus,
} from "@pwragent/shared/contracts/federation";
import {
  formatFederationPeerDisplayLabelParts,
  formatFederationPeerShortDisplayLabel,
} from "@pwragent/shared/contracts/federation";
import { CelestialIcon } from "../../icons";
import { InstanceGlyph } from "../federation/InstanceGlyph";
import { formatTrafficBytes } from "./format-traffic-bytes";
import {
  federationCarrierTag,
  federationRttLabel,
  federationTransportDetail,
  federationTransportTag,
  federationTransportTone,
  federationViaLabel,
  isPwrDrvrConnectEndpoint,
  type FederationTransportTag,
} from "./federation-transport";

export type FederationInstanceChipModel = {
  instanceId: string;
  /** The full `host / profile` when a profile is shown, else the full host: tooltips, sorting. */
  label: string;
  /** The machine part the face draws: the federation's short name when it has one. */
  host: string;
  /** The full machine label, present only when `host` is a short name standing in for it. */
  fullHost?: string;
  /** Present for a non-default profile. */
  profileName?: string;
  icon?: CelestialIconId;
  /** Undefined for an instance the directory knows but nothing reaches. */
  transport?: FederationTransportTag;
  /** For `Via gateway`: the short name of the instance that relays, when it is known. */
  viaHost?: string;
  online: boolean;
  connection?: FederationActiveConnection;
};

/**
 * Every instance this one can see, not every socket: a client reaches a
 * dozen peers through one gateway connection, and those name that gateway.
 * Ordered online first, then by label, and never by traffic, so a chip does
 * not move under the pointer between two polls.
 */
export function federationInstanceChips(health: FederationHealthStatus): FederationInstanceChipModel[] {
  const serving = health.enabled && !health.leaseHolder;
  const connections = serving ? health.activeConnections ?? [] : [];
  // One pass to index the sockets: a gateway holds one per client, and a
  // per-peer scan made each poll quadratic in the size of the federation.
  // The first socket for a peer wins, as a scan from the front would pick.
  const connectionByPeer = new Map<string, FederationActiveConnection>();
  for (const connection of connections) {
    if (!connectionByPeer.has(connection.peerId)) connectionByPeer.set(connection.peerId, connection);
  }
  const peerById = new Map(health.peers.map((peer) => [peer.id, peer]));
  const chips: FederationInstanceChipModel[] = health.peers
    .filter((peer) => peer.id !== health.instanceId)
    .map((peer) => {
      const connection = connectionByPeer.get(peer.id);
      const online = serving && (Boolean(connection) || peer.status === "connected");
      const parts = formatFederationPeerDisplayLabelParts(peer);
      const via = online && !connection && peer.viaPeerId ? peerById.get(peer.viaPeerId) : undefined;
      return {
        instanceId: peer.id,
        label: parts.profileName ? `${parts.label} / ${parts.profileName}` : parts.label,
        host: parts.shortLabel ?? parts.label,
        ...(parts.shortLabel ? { fullHost: parts.label } : {}),
        profileName: parts.profileName,
        icon: peer.celestialIcon,
        transport: connection ? federationTransportTag(connection) : online ? "Via gateway" : undefined,
        ...(via ? { viaHost: formatFederationPeerShortDisplayLabel(via) } : {}),
        online,
        connection,
      };
    });
  const listed = new Set(chips.map((chip) => chip.instanceId));
  for (const connection of connectionByPeer.values()) {
    if (listed.has(connection.peerId)) continue;
    listed.add(connection.peerId);
    chips.push({
      instanceId: connection.peerId,
      label: connection.peerId,
      host: connection.peerId,
      transport: federationTransportTag(connection),
      online: true,
      connection,
    });
  }
  return chips.sort((a, b) => Number(b.online) - Number(a.online) || a.label.localeCompare(b.label));
}

/** The text on a chip's face: the short name, then the profile when one shows. */
export function federationChipFaceLabel(chip: FederationInstanceChipModel): string {
  return chip.profileName ? `${chip.host} / ${chip.profileName}` : chip.host;
}

/** The words on a chip's route badge: the route, then what carries it when this instance holds the link. */
export function federationChipRoute(chip: FederationInstanceChipModel): string | undefined {
  if (chip.transport === "Via gateway" && chip.viaHost) return `Via ${chip.viaHost}`;
  const carrier = chip.connection && federationCarrierTag(chip.connection);
  return chip.transport && carrier ? `${chip.transport} · ${carrier}` : chip.transport;
}

/**
 * A chip's accessible name. It starts with the face text and transport, so
 * voice control can say what it sees (WCAG 2.5.3), and then names the full
 * machine label a short name stands in for.
 */
export function federationChipName(chip: FederationInstanceChipModel): string {
  const transport = federationChipRoute(chip);
  const face = `${federationChipFaceLabel(chip)}${transport ? ` ${transport}` : ""}`;
  return chip.fullHost ? `${face} (${chip.fullHost})` : face;
}

function connectionLine(connection: FederationActiveConnection): string | undefined {
  if (connection.direction === "outgoing") {
    if (isPwrDrvrConnectEndpoint(connection.endpoint)) return "Found through PwrDrvr Connect";
    // A session on another carrier left the socket this URL opened.
    if (connection.path && connection.endpoint) return `Found through ${connection.endpoint}`;
    return connection.endpoint ?? "Endpoint unavailable";
  }
  if (connection.via === "cloudflare-tunnel") {
    return connection.reportedClientAddress
      ? `Client ${connection.reportedClientAddress} (reported by Cloudflare)`
      : "Through the Cloudflare Tunnel";
  }
  const via = federationViaLabel(connection.via);
  if (via) return `Through ${via}`;
  return connection.remoteAddress ? `${connection.remoteAddress} → ${connection.localAddress ?? "Unknown"}` : undefined;
}

export function federationChipTooltip(
  chip: FederationInstanceChipModel,
  minute: FederationActivitySeries["windows"]["1m"] | undefined,
  action?: string,
): string {
  const head = [
    chip.label,
    federationChipRoute(chip) ?? "Offline",
    chip.connection && federationRttLabel(chip.connection),
    chip.connection?.direction,
  ].filter(Boolean).join(" · ");
  return [
    head,
    chip.transport ? federationTransportDetail(chip.transport) : undefined,
    minute ? `↑ ${formatTrafficBytes(minute.sent.wireBytes)} ↓ ${formatTrafficBytes(minute.received.wireBytes)} this minute` : undefined,
    chip.connection ? connectionLine(chip.connection) : undefined,
    action,
  ].filter(Boolean).join("\n");
}

/** How an instance is reached: the words, and a dot whose colour repeats their meaning. */
export function FederationRouteBadge({ transport, label = transport }: {
  transport: FederationTransportTag;
  label?: string;
}) {
  const via = transport === "Via gateway" ? " federation-route--via" : "";
  return <span className={`federation-route federation-route--${federationTransportTone(transport)}${via}`}>
    <span aria-hidden="true" className="federation-route__dot" />
    <span className="federation-route__label">{label}</span>
  </span>;
}

/** Glyph, label, route badge and offline dot: what every Federation chip shows. */
export function FederationChipFace({ chip }: { chip: FederationInstanceChipModel }) {
  return <>
    {chip.icon ? <CelestialIcon icon={chip.icon} size={12} />
      : <InstanceGlyph instanceId={chip.instanceId} size={12} />}
    <span className="federation-chip__label">{federationChipFaceLabel(chip)}</span>{" "}
    {chip.transport ? <FederationRouteBadge transport={chip.transport} label={federationChipRoute(chip)} /> : null}
    {chip.online ? null : <span className="federation-chip__offline" aria-label="Offline" />}
  </>;
}
