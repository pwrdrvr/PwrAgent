# Federation over Native QUIC

Two peers that already have a Federation v3 session can move it to a direct
QUIC connection over UDP. It is off by default, and no release includes the
program it needs. This page is the contract between PwrAgent and that program,
and the state of the feature. The [rollout guide](federation-v3-rollout.md)
covers v3 itself, which does not depend on QUIC.

## How a connection moves

1. The peers connect over WebSocket, SSH or the
   [shared relay](#shared-relay) and authenticate as usual. If both opted in,
   they select feature bit 9, `CORE_CARRIER_UPGRADE`.
2. The dialing side starts a `pwr-link` process and so does the other side.
   Their setup messages, including network addresses, travel inside the
   encrypted session as Control frame `0x0C CARRIER_SIGNAL`. A relay or proxy
   cannot read them.
3. When the QUIC link is up, the dialer waits until the session is idle. It
   then proves its identity on the new link.
4. The other side waits until its end is idle too, checks the pins again and
   answers. From then on it queues new work on the old session, in both
   directions, and starts none of it.
5. Its application attaches the new session and closes the old one, as for any
   reconnect. The dialer takes the new session after the old one has closed, so
   a reply that was still on its way is not lost.

A request is never sent again by the switch. The session is not idle while a
terminal, tunnel or transfer is open, or while a request has no reply yet.
After 5 minutes without an idle moment the attempt ends and is tried later.

A request issued between steps 4 and 5 fails like one issued during a
reconnect, but it never ran. If the switch fails instead, the queued work runs
on the first session.

Any failure before step 5 leaves the first session as it was. If QUIC is lost
later, the client reconnects over its normal route. Replay and receipts then
decide the outcome of anything that was in flight, as they do today. A failed
attempt, or a link that lasted under 10 minutes, delays the next attempt from
1 minute up to 30 minutes.

## Security

- TLS 1.3 encrypts the link between the two peers. Each `pwr-link` process
  accepts only the one-time certificate key that the peer sent through the
  authenticated session.
- That is not the peer's identity. Each side also signs the TLS exporter
  (`EXPORTER-pwragent-fed-v3`, empty context, 32 bytes) with its pinned
  Ed25519 key. The signatures cover both identities, the features, profiles and
  scopes, and the server's covers a hash of the client's HELLO. A proof is
  therefore useless on any other connection.
- There is no second encryption layer inside QUIC. A WebSocket keeps its inner
  encryption, because a proxy can terminate its TLS. Tailscale, if the path
  uses it, still adds its own encryption.
- `pwr-link` uses the X25519 key exchange. So does the encryption that PwrAgent
  offers over WebSocket today. A session that negotiated post-quantum keys is
  never moved.
- Revoking a peer closes a QUIC session too, including during the switch.

## Frames on QUIC

There are five bidirectional streams, one for each PWF3 lane. The frames are
the same as on WebSocket. A lost packet delays only its own lane, so frames on
different lanes can arrive out of order. Each frame therefore starts with the
order it depends on:

| Field | Size | Meaning |
| --- | --- | --- |
| Mask | 1 byte | Bit `n - 1` is set if a count for lane `n` follows |
| Counts | 6 bytes each, big-endian | Frames sent on that lane before this one |

The receiver holds a frame until it has delivered that many frames of each
named lane. A sender names a lane only if its count changed since the previous
frame on the same lane.

| Frame | Follows lanes |
| --- | --- |
| Control `GRANT_RENEW` and `CLOSE` | 2, 3, 4, 5 |
| Other Control frames | None |
| RPC | 1, and also 3 and 4 for an embedded legacy message |
| Events, realtime, bulk | 1, 2 |

`WINDOW_UPDATE`, `PING` and `PONG` are not counted. `HELLO` and `HELLO_ACK`
have no prefix.

## Shared relay

`openRelay` in `packages/federation/src/pwf3-transport/shared-relay.ts` runs
the same encrypted session through the session relay of the PwrApps Connect
service (contract version 1). It then moves to QUIC in the same way, with the
service's STUN and TURN servers. Without a direct path it stays on the relay.

- The service pairs devices. It does not grant Federation rights: the peer must
  still match a local pin.
- The service ends a session that exceeds its rate, so each side limits itself
  to 45% of it. At the default of 4 MB/s, one direction gets about 1.8 MB/s.
- The relay socket stays open after the move. If a device is revoked at the
  service, the QUIC session closes. It also closes within a minute if the
  service stops answering, because a revocation could not arrive then.

The peer's first request can arrive together with its handshake. The calling
side gets no frames until it calls `release()`, once its handlers are installed.

### In the desktop

`direct_connections` turns on both parts of this feature. It is off by default,
and the default service, `https://connect.pwrapps.dev`, is for testing only.

| Key under `[federation]` | Meaning |
| --- | --- |
| `direct_connections` | Use `pwr-link` from an installed Dormer, and PwrDrvr Connect after a sign-in |
| `pwrdrvr_connect_route` | `"fallback"` (default) tries PwrDrvr Connect after the configured endpoints. `"first"` tries it before them |
| `pwrdrvr_connect_origin` | Another service address, such as a local test service. Only in the file |

- It is one more route between computers that are already paired. It cannot
  pair, and it needs a finished v3 migration because the relay cannot carry the
  legacy protocol.
- The client looks for the directory entry whose Federation identity is its
  pinned gateway key. The gateway answers only identities of active members and
  declines everyone else.
- An offer that the gateway does not answer within 30 seconds counts as failed,
  so the other routes get their turn.
- The list of computers in Settings is read while someone looks at it. The
  service's request limit is shared by all computers behind one address.
- The device key and the refresh token are in `state/pwrdrvr-connect.enc`,
  encrypted by the system's secure storage. Access tokens stay in memory.
  An account that this computer cannot decrypt counts as signed out. Its file
  stays until the next sign-in replaces it.
- Links that start over a direct WebSocket use Cloudflare's STUN server, but
  only while this computer is signed in.

The switch, the account and the route order are in **Settings → Experimental →
Direct connections**. The section shows only where Dormer is installed, or while
this computer is still signed in. It never changes the account when another
PwrAgent process runs Federation for the profile.

## Try it on macOS

Use two test profiles or machines, never a production profile.

PwrAgent finds `pwr-link` in an installed Dormer that has the `dormer pwr-link`
command. It looks in `/Applications` and `~/Applications` on macOS, at
`/usr/bin/dormer` on Linux, and at `%LOCALAPPDATA%\Dormer\current\dormer.exe` on
Windows, and uses the first one that has the command. Turn on **Direct
connections** in Settings → Experimental to use it. To use your own build
instead:

1. Build `pwr-link` from the Dormer repository with
   `cargo build --release --locked -p pwr-link`.
2. On both sides, with v3 turned on, add the absolute path under `[federation]`
   in `config.toml` and restart Federation:

   ```toml
   quic_link_path = "/absolute/path/to/pwr-link"
   ```

3. Read `get_federation_telemetry`. `pwf3Carrier` changes from `websocket` to
   `quic`, and `pwf3Path` shows the path kind and round trip.

To go back, remove the key on either side and restart Federation. Nothing else
is stored. The log line `federation stays on WebSocket` gives the reason when
an attempt fails. Logs and telemetry never include addresses.

Without a PwrDrvr Connect sign-in the desktop passes no STUN or TURN servers. A
direct link then needs a LAN, a Tailscale network or another route on which one
side is reachable.

## Measurements

One Apple silicon Mac, both ends in one Node process, release `pwr-link` at
Dormer `1fcd0d5`, loopback, four alternating rounds. The table shows the
range. There was no packet loss or distance, which is the case where QUIC has
the least to offer.

| | WebSocket v3 | QUIC |
| --- | --- | --- |
| Small call, median | 0.11 to 0.13 ms | 0.11 to 0.12 ms |
| Small call, 99th percentile | 0.19 to 0.28 ms | 0.17 to 0.19 ms |
| CPU for a small call, both ends | 131 to 190 µs | 171 to 209 µs |
| Bytes for a small call | 335 | 389 to 406 |
| 120 KB calls, throughput | 183 to 201 MB/s | 124 to 137 MB/s |
| CPU for 1 MB, both ends | 10 to 12 ms | 23 to 28 ms |
| Extra bytes on large calls | 0.2% | 3.5% |

Bytes exclude IP, TCP and UDP headers. CPU for QUIC includes both `pwr-link`
processes. QUIC is not faster on a good local path and costs more CPU. The
reasons to use it are a direct path where the alternative is a relay, and lanes
that do not wait for each other after a loss. The second is tested only in a
simulated network, not measured.

## What is left

| Gap | Effect |
| --- | --- |
| Some new UDP sockets on the test Mac get no traffic between its own LAN addresses, so 2 to 6 of 24 same-machine attempts found no path. Plain Python sockets do the same | The session stays on WebSocket and a later attempt uses new sockets. The cause is not proven |
| Not run between two machines, through a NAT, over TURN, or on Linux or Windows | No claim about those |
| `pwr-link` is not packaged with PwrAgent | It needs an installed Dormer, or a build |
| The PwrDrvr Connect sign-in has run only against a fake service in tests | No claim about the live service |
| Dormer on Windows is found by its documented install path, but no Windows install was tried | Use `quic_link_path` if it is not found |

### Shipping `pwr-link`

It is a separate program with a line protocol, so it does not depend on the
Electron or Node ABI. The desktop app and the headless Outpost can start the
same binary.

| Platform | Needed before release |
| --- | --- |
| macOS | arm64 and x64 builds signed and notarized with the app, plus a check of the Local Network permission |
| Linux | x64 and arm64 builds in the desktop packages and the Outpost image. A container without a network stays on its existing route |
| Windows | A signed build and a run of the TCP loopback variant of the local socket |
| All | License notices for its Rust dependencies, and a pinned build hash |

If the file is missing or does not start, Federation stays on WebSocket.
