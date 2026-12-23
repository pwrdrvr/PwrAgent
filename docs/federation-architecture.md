# PwrAgent Instance Federation

For desktop and headless owner wiring, see the [Phase 2 capability map and verification results](federation-owner-capabilities.md).

PwrAgent instance federation lets one profile act as a gateway for other
PwrAgent instances. The first implementation is shaped around a local gateway
listener exposed through a stable Cloudflare Tunnel endpoint, with client
instances connecting back over WebSocket.

The Node-only [headless outpost](../packages/pwragent/README.md) uses the same
transport, identity proofs, enrollment and router through `@pwragent/federation`.
Desktop wrappers inject desktop logging and storage; the outpost supplies
private identity files and a bounded Codex backend. It can consume an invite
over a laptop-initiated SSH reverse forward without Cloudflare or Tailscale.
Its capability advertisement describes its smaller implemented surface.
Tunnel presence is independent of peer identity and running work. Federation
does not replicate its owner-local transcript onto the gateway for recovery
after loss of the outpost disk.

## PwrAgent Connect

[Connect for iPhone](../apps/ios/README.md) uses `/v3/fed/ws` on
the owner's existing Federation gateway after testing Access enforcement.
The phone signs in with Managed OAuth before opening its WebSocket. The
gateway independently verifies the Access JWT on every upgrade. The signed
app pins the computer from a QR code. The owner approves the phone's
signed key on a matching code. Only the endpoints
hold PWF3 traffic keys. An approved phone can list local threads and read
pages. A separate grant enables durable text replies and receipt lookups.
No request can be forwarded to another owner. This path needs no hosted
account directory. The [workerd experiment](../packages/federation/relay/README.md)
tests a separate, read-only alternative.

### Cloudflare account authorization

Gateway setup uses the [Cloudflare API authorization code flow](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/)
with S256 PKCE. Desktop builds include the registered PwrAgent client ID by
default, including for reauthorization and iPhone repair. Distributors can
override the ID by registering a desktop client with token
authentication method `none`, redirect `http://127.0.0.1:47839/callback` and the
seven required scopes below. Set `PWRAGENT_CLOUDFLARE_SETUP_CLIENT_ID` to its
public client ID when building the desktop. No client secret belongs in
the build. Private registrations serve members of the registering account.
Distribution to other accounts requires Cloudflare's public visibility
and a verified client domain. A distributor using a different registration
should verify its loopback redirect and scopes on an isolated gateway.

| Scope | Use |
| --- | --- |
| `zone.read` | Discover active domains and verify the selected account |
| `dns.write` | Check for conflicts and publish the proxied CNAME |
| `zone-access.read` | Reject competing zone applications |
| `argotunnel.write` | Create and configure the tunnel |
| `access.write` | Create the whole-host application and two policies |
| `access-org.read` | Obtain the issuer for assertion verification |
| `access-service-token.write` | Mint the gateway validator |

Cloudflare labels both the account and zone permissions “Access: Apps and
Policies”. Select **Read** on the zone and **Edit** on the account. Verify
the IDs on the registered client. Selecting both on the zone registers
`zone-access.write` and Cloudflare rejects the requested `access.write`
with `invalid_scope` before displaying consent.

Check Cloudflare's [catalog mirror](https://github.com/cloudflare/mcp/blob/82d1414046dd7f934a91b75dd0dfd3eb797a3456/src/auth/derived-oauth-scopes.json)
against the [authenticated catalog](https://developers.cloudflare.com/api/iam/oauth-scopes/methods/list/)
when registering. The main process owns state, verifier and bearer. Setup
requests no offline access. Disconnect drops the in-memory authorization.
The optional manual path uses an [account token template](https://developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template/).
Group IDs distinguish zone and account Access permissions. The template uses
the combined Access organization, identity provider and group read permission.
Account token creation requires API Token Provisioning or Super Administrator.
Both routes discover zones with the same read-only requests. The preview
cannot prove write permissions. Provisioning repeats conflict checks, audits
the live Access application before DNS and records partial work for resume.

The first DNS publication saves a two-minute deadline with the DNS record ID.
During that window the connector can start, but startup, status refreshes,
validation and iPhone sign-in discovery must not resolve the new hostname.
The OS can cache an early negative answer even after the upstream resolver
has the new address. Settings shows the
remaining time and runs admission checks at the deadline while authorized.
Resuming a setup with an existing DNS record never restarts the wait.
The administration grant never goes to a phone or into the gateway record.

### Desktop pairing through Connect

An active sign-in gateway can issue a five-minute, single-use CPace v2
code with contained access. The invitation inside the exchange carries the
gateway identity and Noise pins and only the gateway’s public WSS origin.
The listener and advertised routes for other peers stay unchanged.

The joining desktop confirms the hostname and signs in to that host’s
Cloudflare Access application with Managed OAuth. Its main process stages
the grant for that window and sends the bearer only to the confirmed HTTPS
pairing route, without following redirects. It checks the decrypted
invitation against the same origin before saving the grant and installing
the client configuration. The subsequent authenticated WSS enrollment
consumes the invitation. Claiming the code alone does not establish a peer.

The gateway needs no Cloudflare administration grant to issue the code.
Service-token and mTLS gateways still export encrypted setup files for
their per-client credentials. Older sign-in files remain importable.

## Trust Model

- Cloudflare Tunnel is a reachability and edge-filtering layer. It can restrict
  source IPs, enforce Cloudflare Access, and optionally require Cloudflare-managed
  client certificates before traffic reaches the local gateway port.
- PwrAgent still authenticates peers inside the federation protocol. Each
  instance owns an Ed25519 identity key stored through the desktop secret store.
  Enrollment pins the accepted peer public key, and later handshakes must prove
  possession of the matching private key. The invite also carries the gateway
  public key so a client verifies the gateway's signed challenge before it
  installs the connection.
- Enrollment tokens are one-time bootstrap material. The sqlite store keeps an
  HMAC of the invite token, not the token itself.
- Diagnostics and renderer IPC must not expose private keys, client certificate
  private keys, Cloudflare Access secrets, enrollment tokens, or pinned peer key
  material.

## Modes

- `disabled`: no federation listener or outbound federation connection.
- `gateway`: listens locally and accepts enrolled client peers.
- `client`: connects to the configured gateway URL.
- `dual`: listens as a gateway and can also connect through another gateway.

The current settings contract stores these under `[federation]` in the active
profile config:

- `mode`
- `listen_host`
- `listen_port`
- `public_url`
- `gateway_url`
- `cloudflare_mtls_enabled`
- `cloudflare_access_service_auth_enabled`
- `cloudflare_access_oauth_enabled`

Secrets are stored separately under the desktop secret-store names defined by
`DesktopSettingsSecretName`.

## Transport And Routing

The federation transport is a bidirectional WebSocket protocol. Envelopes carry
protocol version, source instance, optional target instance, request IDs, and
deadlines. Gateways may relay envelopes when a client targets another enrolled
instance.

The RPC surface maps navigation and thread reads plus the remote operation
surface used by desktop windows and messaging. It includes thread creation,
fork/review, turn start/steer/interrupt/compact, pending-request submission,
scheduled-action list/create/update/cancel/send-now, model and execution
settings, environment actions, environment setup progress, workspace handoff,
and explicit directory Git-status and thread PR refreshes. Directory refresh
requests carry owner-known directory keys rather than viewer-resolved paths.
PR refresh requests likewise carry only owner-known backend and thread IDs plus
refresh intent. The target instance resolves filesystem paths and branches from
its maintained state, then runs Git or `gh` locally. Scheduled operations
require the dedicated `scheduled_actions` capability rather than inheriting
broad turn control. Capability checks remain attached to every method, so an
older or restricted peer fails closed instead of silently executing locally.

Remote project management uses `remote_project_management_v1` and requires an
owner-side grant for the authenticated viewer. Set
`remote_project_manager_ids = ["<viewer instance ID>"]` in the owner's
`[federation]` profile table. Desktop owners also set
`remote_project_roots = ["/absolute/canonical/projects"]`. Outposts use the
workspace passed to `serve --workspace`. Roots default to empty on desktop and
the grant defaults to empty on every host. The owner runs HTTPS clones with
its bundled Git and its own Git credential helpers. It stages each clone in a
private directory and reserves the destination without replacing an existing
folder. The remote checkout leaves Git LFS content as pointers. Fetch large
files on the owner when needed. Contained callers cannot use these methods.

Transcript images stay behind the renderer-safe `pwragent-image://` protocol.
For a remote thread, the viewer rewrites owner-local image URLs to identify the
owning instance and lazily fetches the validated bytes with
`backend.readTranscriptImage`. That RPC requires `thread_detail`; the owner
applies the same allowed-root checks as a local file fetch, accepts only signed
PwrSnap media from its fixed loopback origin, and enforces image type and size
limits before returning bytes.

An inline frame loads `?preview=1` on that URL, which sends `preview: true` in
the RPC. The owner replies with a copy of a large PNG or JPEG scaled to twice
the largest inline frame and marks it `preview: true`. It replies with the
original, unmarked, for small images, animations, EXIF-rotated photos, long
strips, and other formats. Owners that predate the field always do. Opening
the lightbox and Copy Image request the original, and fall back to the preview
when the peer cannot send it. The owner decodes each image once for all viewers,
one image at a time, because decoding blocks its main thread.

The scheduled-action RPC surface is part of federation protocol v1 while the
protocol remains under development. Peers must authorize `scheduled_actions`
explicitly; `turn_control` does not imply scheduler access.

### Coordinated quit

Peers negotiate `shutdown_notice` within protocol v1. A normal interactive quit
with any connected peer opens the existing quit countdown even when no local
work is running or the active-work confirmation preference is off. The dialog
announces its actual deadline (including time added for listed work). Pausing
the countdown or choosing Wait for Work sends a null deadline; closing the
dialog (its close button or Esc) sends cancellation and resumes dispatch.
Quit Now commits shutdown immediately.

`federation/shutdown` notifications carry a shutdown ID, monotonic revision,
`scheduled` / `cancelled` / `exiting` state, `quit` reason, and deadline. They
travel only between authenticated direct neighbors, outside thread event
subscriptions. A gateway's notice describes loss of access through that gateway,
not termination of work on every relayed machine. Legacy peers receive ordinary
transport closure. A peer connecting during the countdown receives the current
notice. There are no acknowledgment waits.

During the notice period the router rejects new requests (including relay
requests); requests already executing can finish and response/event traffic
continues. The announcing instance also pauses automation dispatch. Receiving
instances reject new requests through the departing peer. Cancel restores
request admission. Clients display a local countdown based on the announced
remaining duration so clock skew does not change it, and clear the notice on
cancellation or connection turnover. The state and countdown are in memory;
there are no per-tick network messages or SQLite writes.

Notices precede renderer teardown, tunnel shutdown, and the bounded shutdown
barrier. Signals and update installation retain their immediate path and send
an `exiting` notice without a countdown. Final gateway socket closure uses
WebSocket code 1001. Crash/kill cannot promise advance notice. Normal reconnect
backoff still applies after disconnect; a notice does not disable reconnection.

### Remote PTY

- Remote PTY control uses a dedicated `remote_pty` capability and never falls
  through to local spawning.
- The owner resolves the shell and working directory from its thread state, not
  from viewer input.
- The owner pauses output at the high-water mark until acknowledgements reduce
  queued bytes.
- Remote PTY sessions reap after a bounded disconnect or closure grace period,
  while owner shutdown reaps them immediately.
- Every remote PTY open and close records the requesting instance in owner
  audit activity.

Navigation snapshot transfer is negotiated independently from navigation
access. A peer that advertises `navigation_snapshot_deltas` may receive a full
baseline followed by revision-based sparse deltas or unchanged responses from
`backend.getNavigationSnapshot`; the request carries the transport protocol
and prior revision. The owner maintains one bounded revision history for its
canonical navigation collection. Backend, filter, refresh mode, and viewer
lens do not create additional histories; clients project those locally. A
request selects either the whole collection or an explicit set of thread
identities, and that selector filters the baseline and changes without creating
owner-side client state. A revision older than the shared history receives a
new filtered baseline, matching Kubernetes-style list/watch recovery. Peers
that do not advertise the capability retain the protocol-v1 full-snapshot
contract.

### Event subscriptions

An authenticated connection does not subscribe a peer to backend events.
Live events use the separately negotiated `event_subscriptions` capability and
replace-style subscriptions scoped by all three of:

- subscriber instance
- owning/source instance
- event class (`navigation`, `transcript`, `pending_requests`,
  `scheduled_actions`, or `star_map`)
- thread selection (`all` or an explicit identity set)

Remote workspace windows subscribe to their fixed owning instance for only the
classes supported by that peer. The Star Map subscribes while mounted to
`navigation`, `scheduled_actions`, and `star_map` for its connected visible
instances; it does not request transcript or pending-request traffic.
Messaging subscribes only to the exact remote threads referenced by active
federated bindings and clears that desired state when messaging stops. Multiple
sparse consumers are unioned. If a full remote workspace is also open, its
`all` selection dominates until that window closes, after which the aggregate
falls back to the remaining sparse set.

Subscriptions are desired state, not additive commands. Retargeting or closing
a consumer replaces its old set (an empty set is unsubscribe). The subscriber
replays its aggregate desired set after reconnect. A gateway records relayed
subscription routes, forwards events only to the named downstream subscriber,
and removes or replays routes as downstream subscribers or source peers
disconnect and reconnect. Owners likewise clear session-scoped incoming
subscriptions when their authenticated next hop disconnects.

Backend-event envelopes are targeted. Receivers drop an event unless its source
instance and class match local desired state, and they accept a claimed source
different from the authenticated peer only when that peer is their configured
upstream gateway. This keeps one instance's stream out of unrelated local and
remote windows.

Mixed-version behavior is fail-closed on upgraded senders: a peer that does not
advertise `event_subscriptions` receives no live events from a new owner.
Upgraded receivers also discard unsolicited events from older senders. An old
sender can still put legacy broadcast traffic on a connection until it is
upgraded, so the no-unsolicited-network-traffic guarantee requires upgraded
software on the producing side (and on a relaying gateway, when present).

Peer-directory and celestial-icon LWW snapshots remain federation control-plane
state. They exchange when a connection or assignment changes, then settle; they
do not enable or carry the backend-event stream described above.

## On-Demand Load And Transfer Diagnostics

- Load is sampled on demand by the owning instance and is not gossiped through
  peer-directory state.
- The `thread_navigation` capability authorizes read-only load queries.
- Timeouts and RPC errors omit `load` instead of failing instance discovery.
- Consumers deduplicate instances sharing `machineId` before aggregating
  capacity.
- Wire-transfer counters are process-local diagnostics for directly connected
  peers and reset on application restart.

## Diagnostics

`federation:get-health` returns a sanitized health snapshot for settings and
support tooling. `federation:get-diagnostics` adds bounded, redacted session
audit events:

- configured role and enabled status
- local listener URL when enabled
- public Cloudflare/Tunnel URL when configured
- enrolled peers, including revoked peers, without pinned public key material

UI surfaces should treat this as operator-visible status, not as an authority
for making authorization decisions.

## MVP Dogfood Flow

Build once, then run two isolated profiles from the same checkout:

```sh
pnpm --filter @pwragent/desktop build
PWRAGENT_PROFILE=gateway pnpm --filter @pwragent/desktop preview
PWRAGENT_PROFILE=client pnpm --filter @pwragent/desktop preview
```

In the gateway profile, open Settings -> Federation:

1. Set mode to `gateway`.
2. Keep `listen_host` as `127.0.0.1`.
3. Set a local test port, for example `8765`.
4. Set Public URL to `ws://127.0.0.1:8765` for local testing, or to the
   Cloudflare Tunnel `wss://...` endpoint for remote testing.
5. Save federation settings.
6. Generate an invite.

In the client profile, open Settings -> Federation:

1. Paste the invite into Import invite.
2. Import it. The client switches to `client` mode and stores the gateway URL.
3. Refresh health on both profiles.

Back in the gateway profile:

1. Confirm the client appears under Federation Instances.
2. Click Open next to the client.
3. The new window is scoped to the client instance for thread list, thread read,
   skill list, and prompt submission.

In a client profile:

1. Refresh Settings -> Federation after connecting.
2. Confirm the gateway and any sibling clients appear under Federation
   Instances.
3. Click Open next to the gateway to work against the gateway, or next to a
   sibling client to route through the gateway.

Remote backend events and environment setup progress stream back into the
matching remote window. Remote navigation includes the target instance's
directories and launchpads, so new threads, forks, and reviews execute on the
remote machine as well as operations on existing threads.

See `docs/federation.md` for direct-mode and Cloudflare Tunnel setup, Access
service-token and mTLS credential handling, diagnostics, and revocation.
