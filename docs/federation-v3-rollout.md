# Federation Protocol v3 Rollout

Federation protocol v3 (PWF3) is off by default. This page covers turning it
on for a few machines, watching it, and going back. It applies to the
WebSocket and SSH carriers. Moving a session to
[native QUIC](federation-quic-carrier.md) is a separate opt-in. The wire design is in the
[protocol RFC](rfc/pwragent-federation-protocol-v3.md).

## Turn it on

1. Update the gateway and the first client to the same release. Other clients
   can stay on older releases.
2. Turn on **Settings → Federation → Use Federation protocol v3** on the
   gateway, then on that one client. This writes `protocol_mode = "auto"`
   under `[federation]` and restarts Federation connections.
3. Check the link as described below. Use it for a day before adding a client.

Turning it on at the gateway does not change clients that still use legacy.

## What each failure does

| Failure | Result |
| --- | --- |
| The gateway does not offer v3 | The client stays on legacy. |
| The migration request times out or is refused, or the key store is locked | The client keeps its legacy link and asks again on its next connection. |
| The first v3 connection cannot reach a v3 listener | The client reconnects over legacy. |
| The gateway's migration proof does not verify | The client closes the link and stays offline until Federation restarts. This can mean another machine is answering for the gateway. |
| v3 is unavailable after a migration has completed | The client does not fall back by itself. Status reports `native_unavailable` with refusal `migration_pinned`. |

The last row prevents a network attacker from forcing the older protocol. An
operator can still choose legacy, as described next.

## Go back

Turn the setting off on the affected client, or set
`protocol_mode = "force_legacy"` in its `config.toml`. The client reconnects
over legacy. The migration record is kept, so turning the setting on again
does not repeat the migration. Status reports `explicit_legacy_override` while
a migrated client uses legacy.

To move the whole Federation back, change the clients first and the gateway
last. A migrated client that still requires v3 goes offline if the gateway
stops offering it.

## Watch it

**Settings → Federation → Gateway protocol** shows the protocol in use on this
client and offers a button to return to legacy when v3 is blocked.

`get_federation_telemetry` reports each peer without message content:

- `protocol` is `pwf3`, `legacy`, or `relayed` for a peer reached through the
  gateway.
- `refusalsTotal` and the `subResets` counts should stay near zero on a steady
  link. A rising count is a reason to go back.
- `connectedAt` should stay put. If it keeps moving, the link is being closed
  and reopened.
- A v3 session carries native operations only. Unsupported operations return
  an error. A standalone legacy connection still uses its own protocol at
  `/`. The native listener remains at `/v3/fed/ws`.

Peer administration requires an explicit local `native_peer_admins` entry
under `[federation]` and a full peer. A v5 member can declare containment and
receive its assigned role over a direct link with that grant. Relays cannot
make these declarations for other members. A declaration can narrow local
permissions. Only the local operator can widen them.

For charts, turn on OTLP export. The app log records
`PWF3 migration was not completed` when a client stays on legacy.

## What still blocks wider use

| Gap | Effect | Blocks |
| --- | --- | --- |
| No soak on real machines at the current release | Tests use synthetic peers and loopback links | Changing the default |
| Native dispatch coverage exceeds verified owner behavior | A registered operation can still lack a host service or reject a request variant. Verify each required workflow on the intended owner before migration. | Wider rollout |
| Tests run current code in different modes, not old release binaries | Compatibility with older releases is not proven end to end | Changing the default |
| The mobile dashboard shows summaries and has no delegated remote control (PWR-905) | A phone cannot act as a full remote client | Mobile remote control only |
