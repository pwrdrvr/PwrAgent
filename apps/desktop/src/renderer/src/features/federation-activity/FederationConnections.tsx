import type { FederationHealthStatus } from "@pwragent/shared/contracts/federation";
import { formatFederationPeerDisplayLabel } from "@pwragent/shared/contracts/federation";
import { FederationRouteBadge } from "./FederationInstanceChips";
import {
  federationCarrierLabel,
  federationRttLabel,
  federationTransportTag,
  federationViaLabel,
  isPwrDrvrConnectEndpoint,
} from "./federation-transport";

/**
 * Only authenticated local transports belong here, not relayed directory peers.
 * `collapsible` folds the socket list behind a one-line summary so it cannot
 * push the Federation Activity charts below the fold.
 */
export function FederationConnections({ health, collapsible = false }: {
  health: FederationHealthStatus;
  collapsible?: boolean;
}) {
  const connections = health.enabled && !health.leaseHolder ? health.activeConnections ?? [] : [];
  const peers = new Map(health.peers.map(peer => [peer.id, peer]));
  const list = connections.length === 0 ? null : <ul aria-label="Active federation connections">
    {connections.map((connection) => {
      const peer = peers.get(connection.peerId);
      const { path } = connection;
      const carrier = federationCarrierLabel(connection);
      const rtt = federationRttLabel(connection);
      const viaConnect = connection.direction === "outgoing" && isPwrDrvrConnectEndpoint(connection.endpoint);
      // The relay's own name already says PwrDrvr Connect.
      const route = viaConnect && path?.kind !== "connect-relay"
        ? carrier ? `${carrier} (via PwrDrvr Connect)` : "PwrDrvr Connect" : carrier;
      const summary = [connection.direction === "outgoing" ? "Outgoing" : "Incoming", route, rtt].filter(Boolean).join(" · ");
      return <li key={`${connection.direction}:${connection.peerId}`}>
        <div className="federation-connections__head">
          <span>{peer ? formatFederationPeerDisplayLabel(peer) : connection.peerId}</span>
          <FederationRouteBadge transport={federationTransportTag(connection)} />
          {connection.protocol ? <span className="federation-connections__protocol">
            {connection.protocol === "pwf3" ? "PWF3" : "Legacy"}</span> : null}
        </div>
        {connection.direction === "outgoing" ? <>
          <p>{summary}</p>
          {viaConnect ? null : <p>Endpoint: <code>{connection.endpoint ?? "Unavailable"}</code></p>}
        </>
          // No socket of ours carries this session, so it has no address to show.
          : path ? <p>{summary}</p>
          : connection.via === "cloudflare-tunnel" ? <>
            {/* The remote socket is this computer's own cloudflared, which read as a local peer. */}
            <p>{summary} · via Cloudflare Tunnel{connection.reportedClientAddress
              ? <> · client <code>{connection.reportedClientAddress}</code> (reported by Cloudflare)</> : null}</p>
            <p>Local socket: <code>{connection.localAddress ?? "Unavailable"}</code></p>
          </> : connection.via ? <>
            {/* tailscaled proxies over loopback too; its socket is not the peer's. */}
            <p>{summary} · via {federationViaLabel(connection.via)}</p>
            <p>Local socket: <code>{connection.localAddress ?? "Unavailable"}</code></p>
          </> : <>
            <p>{summary} · Remote socket: <code>{connection.remoteAddress ?? "Unavailable"}</code></p>
            <p>Local socket: <code>{connection.localAddress ?? "Unavailable"}</code></p>
          </>}
      </li>;
    })}
  </ul>;
  const proxyNote = connections.some((connection) => connection.direction === "incoming" && !connection.via && !connection.path)
    ? <p>Socket addresses show this hop; incoming tunnels or proxies may appear as the remote.</p> : null;
  if (collapsible) {
    return <details className="federation-connections federation-connections--collapsible">
      <summary><strong>Active connections</strong>{" · "}
        {connections.length === 0 ? <span>Not connected</span> : <span>{connections.length}</span>}</summary>
      {list}
      {proxyNote}
    </details>;
  }
  return <div className="federation-connections">
    <strong>Active connections</strong>
    {list ?? <p>Not connected</p>}
    {proxyNote}
  </div>;
}
