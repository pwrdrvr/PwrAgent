# PwrAgent Federation Operator Guide

PwrAgent federation connects multiple PwrAgent profiles through an authenticated
WebSocket control plane. A gateway accepts connections, clients connect to that
gateway, and the gateway relays authorized traffic between clients.

Federation is disabled by default. The first supported remote posture is a
loopback gateway listener published through Cloudflare Tunnel. Direct
localhost/LAN WebSocket URLs use the same PwrAgent enrollment and peer
authentication.

[PwrAgent Connect for iPhone](../apps/ios/README.md) reuses the owner's
Cloudflare Access gateway with Managed OAuth. Scan a QR code, sign in on
the phone and approve the device on the computer for reading or reading and
sending. Only local threads are available. This PWF3-only route leaves ad hoc
Federation, desktop invites and the peer roster unchanged.

To try the newer wire protocol on a few machines, or to go back, see
[Federation Protocol v3 Rollout](federation-v3-rollout.md).

## Security Boundaries

Federation uses two independent admission layers:

1. Cloudflare can restrict which traffic reaches the tunnel hostname with IP,
   Access service-token, or mTLS policy.
2. PwrAgent always requires an enrolled instance identity and a signed
   challenge. Cloudflare headers or certificates never replace PwrAgent peer
   authentication.

Each PwrAgent profile owns an Ed25519 identity key in encrypted desktop secret
storage. Enrollment invites are short-lived and single-use. The gateway stores
the enrolled public identity, while the client pins the gateway public identity
from the invite. Revocation closes the active gateway connection and blocks
reconnects with that identity.

Keep the gateway listener on `127.0.0.1` when using `cloudflared`. Do not expose
the listener port through a router or host firewall.

## Local Dogfood Setup

Build the desktop app once, then launch isolated profiles:

```sh
pnpm --filter @pwragent/desktop build
PWRAGENT_PROFILE=gateway pnpm --filter @pwragent/desktop preview
PWRAGENT_PROFILE=laptop pnpm --filter @pwragent/desktop preview
```

On the gateway profile, open Settings -> Federation and set:

- Mode: `gateway`
- Listen host: `127.0.0.1`
- Listen port: `47830`
- Public URL: `ws://127.0.0.1:47830`

Save, generate an invite, and import it on the laptop profile. The imported
profile switches to client mode and connects immediately.

Both profiles should list the other instance as Connected. Open the remote
instance from either profile. A client can also open the gateway or another
connected client; sibling traffic is relayed by the gateway.

## Cloudflare Tunnel

Cloudflare Tunnel supports WebSockets and connects to the origin without an
inbound public port. See Cloudflare's
[Tunnel overview](https://developers.cloudflare.com/tunnel/) and
[Tunnel WebSocket support](https://developers.cloudflare.com/cloudflare-one/faq/cloudflare-tunnels-faq/).

Create a named tunnel and DNS route:

```sh
cloudflared tunnel login
cloudflared tunnel create pwragent-federation
cloudflared tunnel route dns pwragent-federation pwragent.example.com
```

Use a `cloudflared` configuration like:

```yaml
tunnel: YOUR_TUNNEL_ID
credentials-file: /absolute/path/to/YOUR_TUNNEL_ID.json

ingress:
  - hostname: pwragent.example.com
    service: http://127.0.0.1:47830
  - service: http_status:404
```

Start the tunnel:

```sh
cloudflared tunnel run pwragent-federation
```

On the gateway, keep the listener at `127.0.0.1:47830` and set Public URL to
`wss://pwragent.example.com`. Generate new invites after changing the public
URL because the URL is embedded in each invite.

### Source IP Restriction

An IP allow rule at Cloudflare is a useful outer gate while the gateway is at a
stable location. Verify the rule against the hostname before relying on it and
remove or change it deliberately when the connecting laptop moves networks.
PwrAgent enrollment remains mandatory whether or not the IP rule is active.

### Guided Cloudflare Access setup

Settings -> Federation -> Cloudflare Access walks a gateway through six
numbered steps: choose how clients get in, connect a scoped API token, install
`cloudflared`, create the protected endpoint, validate it, and share client
setup files. Account ID, Zone ID, hostname, and the sign-in allowlist can be
saved as a draft at any point; the API token is held only in memory. Creating
the endpoint saves the federation listener as `127.0.0.1:<port>` (and changes
`client` mode to `dual`) before anything is created in Cloudflare, and the
DNS record is published only after the Access policy has been read back.

PwrAgent runs `cloudflared` with `--no-autoupdate`, so the install step
compares the installed version with Cloudflare's latest GitHub release (checked
at most once a day) and names a newer one. Update it the way it was installed
(`brew upgrade cloudflared` for Homebrew), then stop and start the connector:
the running process keeps the old binary until it restarts.

The three admission choices:

| Choice | Cloudflare plan | Client credential |
|---|---|---|
| Service token (default) | Any Zero Trust plan, including Free | One Access service token per client, inside its setup file |
| Sign in with an identity | Any Zero Trust plan; Managed OAuth is Cloudflare Beta | None; each person signs in with an allowed email |
| Client certificate (mTLS) | Contract (Enterprise) only; refused on Free | One certificate per client from a PwrAgent-generated CA |

A client imports the encrypted `.pwrcf` file under "Connect this client". The
file's enrollment invite expires after 1, 4, 8, or 24 hours, chosen when it
is saved.

A client's service token lasts 90 days, and nothing extends it on its own: a
computer cannot renew its own token, and PwrAgent keeps no Cloudflare account
authorization to do it unattended. From 14 days before a token lapses, the
gateway shows a notice naming the computer (or itself, for its validation
token), and **Renew token** appears beside that computer under
"Add a computer or manage clients". Renewing needs a connected Cloudflare
account and restarts the 90 days with the same ID and secret, so the computer
needs no new setup file. It runs the audit first, so a computer the policy does
not admit is not renewed. A revoked client cannot be renewed. The audit names
each lapsed client but does not fail the gateway for it. Certificates cannot be
renewed; issue a new setup file.

Access checks a credential only when a connection opens, so removing it from
the policy alone would leave an open session running. Revoking an issued
client therefore also revokes the federation peer that enrolled with its
setup file, which closes that session; an invite nobody has used yet is
retired instead. A client issued before PwrAgent recorded which invite went
with it has no known peer, and the revoke says so: revoke its peer under
Federation Instances to end a session that is already open.

On a client, "Connect this client" leads with the connection through the
Cloudflare endpoint, in the same terms as Federation health, and folds the
import steps away once a setup file has been imported. An import reports
whether the connection came up. When Cloudflare refuses the client's service
token or certificate, the error says so, rather than calling the gateway
unreachable. That refusal, like a sign-in that is required, belongs to the
Cloudflare path alone: a client with other endpoints tries them next, and
reports it only if none connects. When the Cloudflare endpoint is the only
path, the client stops redialing. Signing in, importing a setup file, or
changing settings starts it again. On the gateway,
a peer that arrived through the tunnel is listed as "via Cloudflare Tunnel",
with the client address Cloudflare reports, instead of as the connector's
loopback socket.

Creating the endpoint uses the saved federation listener port, not an unsaved
edit in Configuration. If Create fails before recording anything, the
listener mode and address it changed are put back. The hostname is checked against existing Access
applications and DNS records before anything is created, and Connect suggests
the first of `federation.<zone>`, `federation-2.<zone>`, and so on that is
free; a second profile in the same account commonly holds the first.

A creation that stops partway lists what it has made in Cloudflare so far.
Resume finishes with those resources. If the listener port changed in the
meantime, Resume points the tunnel at the new port. Start over deletes exactly
those resources and clears the setup record. A published endpoint offers
Remove endpoint, which deletes the DNS record first, then the tunnel, the
Access application, and the credentials the setup issued. Both ask for
confirmation and delete only resources the setup recorded. After a failure a
retry picks up where the last attempt stopped, and a resource already deleted
by hand counts as gone.

A gateway bound to a specific address refuses a port that another process
holds on every interface. On macOS such a bind succeeds and silently takes the
other listener's loopback traffic, including a Cloudflare tunnel aimed at it.
The endpoint audit also fails when the tunnel's recorded port is not the port
the gateway is listening on.

### Cloudflare Access sign-in

The sign-in choice enables
[Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)
on the Access application, with dynamic client registration limited to
`127.0.0.1` redirects, and adds two policies: an allow policy naming the
permitted emails, and a Service Auth policy admitting only the gateway's own
validation token so endpoint validation can run with no person present. The
audit fails if any third policy, an https redirect URI, or a changed email
list appears.

The validation token lasts 90 days. With a Cloudflare account connected,
**Check now** extends it once it is within 14 days of expiry, and the audit
reports it once it has lapsed. Extending keeps the token's ID and secret, so nothing is paired again.
Computers that sign in do not use this token, but PwrAgent Connect does: the
iPhone route opens only after a live check with it. If the token has lapsed
when Connect starts, Settings offers **Renew and reconnect**. The token can
also be refreshed in Cloudflare Zero Trust under **Service credentials**, even
after it has lapsed. While a phone is paired and its route is closed, Connect
checks for such a repair every 5 minutes and after **Check now**; choose
**Retry Connect** to check at once.

A client signs in in the system browser (authorization code with PKCE S256 and
an RFC 8707 resource indicator) and stores the grant encrypted under the
profile's `state/`. Before each connection it refreshes the 15-minute access
token and sends it as `Authorization: Bearer`, and while connected it
refreshes again a minute before each token expires, because Access checks the
token only at the WebSocket upgrade. A refused refresh — the two-week grant
lapsed, or the person was removed from the allowlist — closes the connection
and puts the client in a sign-in-required state that Federation health reports
as rejected; Settings -> Federation -> Cloudflare Access offers Sign in. A
modified client could ignore that, so revoke the peer to end its session at
once. Config key: `federation.cloudflare_access_oauth_enabled`.

A new hostname can fail validation for a while on a computer that looked it
up before it existed, because the "not found" answer is cached for the zone's
negative TTL (30 minutes by default). Validation and sign-in discovery say so,
rather than reporting a missing feature.

The Access application's session duration is 15 minutes. On an application
with an identity policy, Access accepts its own session cookie in place of a
sign-in until that duration ends (24 hours by default), so the audit checks
it; endpoint validation does not replay the cookie on this gate.

If a login method refuses the person (GitHub reporting an email that is not
on the allowlist, for example), Access continues with an ordinary login for
the application and the browser never returns to PwrAgent. "Open the sign-in
page again" sends the browser back to the same waiting sign-in.

### Cloudflare Access Service Token

Cloudflare Access service tokens use the
`CF-Access-Client-Id` and `CF-Access-Client-Secret` headers. Configure a
Self-hosted Access application and a Service Auth policy for the federation
hostname. Cloudflare documents the current flow in
[Service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)
and [Access policies](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/).

The guided setup above issues these. To enter them by hand, on every client
profile, before importing its federation invite:

1. Open Settings -> Federation -> Cloudflare Access -> Enter Cloudflare
   credentials manually.
2. Enable Access service auth.
3. Enter the Access client ID and client secret.
4. Select Save edge policy.
5. Import the federation invite.

PwrAgent stores both values in encrypted desktop secret storage and sends them
only in the WebSocket upgrade request. If either value is missing while the
mode is enabled, the connector fails closed with a Settings diagnostic.

### Cloudflare Access mTLS

Cloudflare Access can enforce a Service Auth policy with a Valid Certificate or
Common Name selector. Its current setup and certificate requirements are in
[Cloudflare Access mTLS](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/mutual-tls-authentication/).
Access mTLS requires a Contract (Enterprise) Zero Trust plan: on a Free plan
the certificate authority upload is refused as "maximum number of certificates
has been reached" with none stored. This is distinct from zone-level client
certificates in the SSL/TLS product.

Issue each client a certificate and private key from the CA associated with the
federation hostname. On the client profile, before importing its invite:

1. Open Settings -> Federation -> Cloudflare Access -> Enter Cloudflare
   credentials manually.
2. Enable mTLS.
3. Paste the PEM client certificate and matching PEM private key.
4. Select Save edge policy.
5. Import the federation invite.

The private key stays in encrypted desktop secret storage. PwrAgent supplies
the certificate and key only during the TLS handshake. Missing certificate
material causes a closed failure before a WebSocket is opened.

Access service tokens and mTLS can be enabled together when the Access policy
requires both.

## Remote Operation

A remote window routes its navigation, thread reads, prompt submission,
steering, interruption, compaction, approvals, model and execution settings,
environment selection/actions, environment action stop, reviews, forks,
scheduled-action list/create/update/cancel/send-now, launchpad materialization,
and workspace handoff to the selected instance. The owning instance persists,
times, and dispatches scheduled work. Backend events and environment setup
output stream back with the source instance identity.

Live backend events are subscription-driven. Opening a remote workspace
subscribes that window to its owning instance and closing it unsubscribes.
Star Map and messaging establish their own narrower, instance-scoped
subscriptions only while those features need them. Merely connecting or
enrolling a peer does not opt it into transcript, approval, scheduler, PR, or
error event traffic. Environment setup output remains a targeted response to
the operation that started it rather than a broadcast stream.

Transcript subscriptions can request `eventStream: { protocol: 1,
subscriptionId }`. The owner acknowledges with `backend.eventStream` and a
new epoch before sending numbered `backend.event` notifications. Gateways
preserve the negotiation, acknowledgement, and sequence. The viewer catches
up after acknowledgement, including when an idle owner has a pending prompt,
and resubscribes on a sequence gap. Normal navigation timestamp
changes do not trigger transcript reads for mounted remote threads, whether
idle or active. A final item already delivered before an empty turn-completed
event satisfies completion without another snapshot. A recovery that arrives during an
older read remains pending until a read started after recovery completes.
Reselecting a cached remote thread also triggers window-local catch-up: another
window can keep the aggregate subscription alive while this window misses events.

On reconnect, authentication refreshes connection capabilities and the gateway
broadcasts a fresh peer directory and replays retained viewer subscriptions.
Stream negotiation lives in those subscriptions, not cached discovery metadata.
Remote idle status does not arm a delayed transcript read: it may precede the
terminal event or briefly lag turn admission. Epoch and sequence recovery own
remote catch-up.
The client keeps post-authentication frames queued until its runtime installs
the authenticated connection and restores subscription state, so an immediate
gateway replay cannot be discarded as coming from an unknown connection.

Within a negotiated stream, pricing, tool-accounting, and subagent notifications
send a full baseline followed by smaller patches. Stable record identities keep
array reordering from resending the intervening history. The receiver reconstructs the
existing backend notification before publishing it to the renderer. Baselines
are volatile, limited to 32 records and 4 MiB per stream, and never persisted.
A missing baseline triggers resubscription. Peers and gateways that do not
forward the negotiation retain the original full-notification format;
connection status changes still trigger viewer catch-up.

Selected configuration reads revalidate a separate canonical baseline; streamed
presentation changes cannot authorize actions. History pages survive configuration
invalidations when their collection revision is unchanged. A streamed collection
that matches the owner’s content hash does not need to be downloaded again.

Global thread search fans out metadata queries to connected peers. Remote
results carry their instance label and open directly in a window scoped to that
instance.

Messaging thread browse includes connected remote threads with an instance
label. Selecting one persists its full federated identity, so prompts, steering,
interrupts, compaction, settings changes, approvals, status reads, and streamed
events continue to route to the owning instance. Messaging schedule creation
and management use the same federated identity and require the peer's
`scheduled_actions` capability. A disconnected remote binding remains stored
and reports unavailable thread state rather than rebinding to a same-named
local thread.

Disconnected or revoked peers remain visible for diagnosis, but Open is
disabled. PwrAgent does not fall back to local execution when a remote target
is unavailable.

Remote filesystem paths describe the remote machine. Do not assume a path is
present on the machine displaying the remote window.

## Diagnostics And Revocation

Settings -> Federation shows:

- local mode, listener, public URL, and connector status
- peer role, status, protocol version, negotiated capabilities, and activity
- recent connection attempts, accepts, rejects, disconnects, relays, and errors
- redacted failure details without invites, private keys, or raw credentials

Select Revoke next to a peer to close its active gateway connection and prevent
that identity from reconnecting. Re-enrollment requires a fresh invite and a
new instance identity.

Common failures:

- `unknown_peer`: the client identity was never enrolled or local state was
  replaced; generate and import a new invite.
- `revoked_peer`: the gateway has revoked this identity.
- `bad_signature`: the stored private key does not match the enrolled public
  identity.
- HTTP `401` or `403` before a PwrAgent audit event: Cloudflare rejected the
  WebSocket upgrade. Check IP, Access token, or mTLS policy.
- Missing Cloudflare credential error: enable the edge mode only after storing
  all required fields.

## Threat Model

The design protects against arbitrary Internet clients reaching a tunnel,
unenrolled PwrAgent instances, replay of used enrollment invites, reconnect by
revoked identities, and accidental routing of remote commands to the local
profile.

It does not protect against a compromised enrolled machine, an attacker who can
use that profile's unlocked desktop secret storage, or commands explicitly
approved on a remote coding-agent thread. Treat every enrolled peer as able to
exercise the capabilities shown in Settings and revoke peers that are lost or
retired.

Peer-authored metadata — instance labels, purpose notes, thread titles, and
host facts (OS, hostname, CPU/RAM/disk figures) — flows into local agent
context through the federation tool catalog and federated search. An enrolled
peer can therefore place text in front of your agents; this is accepted under
the same trusted-operator boundary, and host facts are self-reported hints,
not verified measurements.

## Agent Access to Federation

In-thread agents get a `federation` tool catalog (`list_federation_instances`,
`list_instance_projects`, `create_instance_thread`,
`search_federation_threads`, `list_attention_threads`, `push_instance_file`) that composes the same capability-gated RPCs the
UI uses. Thread placement also checks the calling agent's access ceiling and
the original messaging actor's grants when applicable. Instances
describe themselves to peers with the Settings → Federation "Instance name"
and "Purpose notes" fields, so agents can route work by what each machine is
for. Operators can steer routing and thread-startup defaults with
[`~/.pwragent/AGENTS.md`](agent-operator-preferences.md).

`list_attention_threads` reads the Attention lens from each owner, this
instance and every connected peer with `thread_navigation`, the same query the
sidebar makes. Each row says whether a turn is running, the thread is unread,
or it waits on the operator. A peer that fails is listed under `failures` and
does not fail the call.

`list_instance_projects` also lists the instance's available backends with
their exact model IDs and default model, read with the same `listBackends`
call the composer's model picker uses. An agent asked for "Grok 4.7" can then
pass `backend` and `model` to `create_instance_thread` without guessing. If
the instance cannot list its backends, the projects still return and
`backendsError` says why.

Use `create_instance_thread` from the requesting thread with the exact instance
and project keys. A project default above the calling thread's access ceiling
requires an operator launch, even when the agent omits `executionMode`.

### Operator-reviewed starts across machines

A thread can propose a start with `add_todo`, `action.type=start_thread`
and the requested `action.executionMode`. For a specific destination, pass
`instanceId` and the exact key from that instance’s `list_instance_projects`
as `project`. The card stays in the requesting thread. The owner resolves
the pair when recording the proposal and again at Start. A different project
with the same name cannot replace it. If the destination reports conflicting
repository identities for the same checkout key, Start stops before sending
the prompt. Model and effort edits use the destination’s provider catalog. To change a fixed destination, use
a new card key. Director’s private worker still uses its own project-owned
approval flow.

A fixed destination changes only where the thread starts. The card still
inherits the requesting thread’s provider, model, effort and access unless it
names its own, as a card without `instanceId` does. The project’s own default
provider never replaces them. A provider the destination lacks falls back to
one it offers, and inherited access it lacks is lowered to Default Access.
Only Director’s project-owned proposals have no thread to inherit from, and
start at the access they name.

Omit `instanceId` for a card whose operator chooses the machine. The
destination matches the selected project by repository identity, with a
path or name fallback when identity is missing. To run a helper without a
repository, choose **Scratch** from the project menu below the card title.
The card shows **New Scratch folder** and keeps the selected machine.
Scratch maps only to that machine’s workspace. A
missing repository never causes an automatic switch to Scratch.

The operator reviews access on the card. The desktop confirms Full Access
and checks that the reviewed mode still matches the stored action. Under
[THREADS_CORE v6](rfc/pwragent-federation-protocol-v3.md), every hop must
support Full Access. The launchpad carries `auto` plus `fullAccess: true`.
The operator-started card travels in `messageOrigin.threadTodo`, even when
the viewer cannot supply a local source thread. The destination restores
operator approval for the launch. An autonomous agent still has its own
access ceiling. Delegated callers and destinations whose policy excludes
Full Access cannot use this route to raise access.

A saved project row can outlive its folder. The destination checks its
filesystem when offering the card’s environments and again before admitting
a PWFv3 launch with a checkout path. After restoring a missing folder,
use **Check again** to refresh the card without starting a thread.
A missing checkout at launch returns
`ERR_RESOURCE_NOT_FOUND` before creation. A prior request still resolves
against its original receipt if the folder moves later. After a lost reply
or uncertain effect, check the destination before starting again. The
viewer never resubmits the command automatically.

For a card with a selectable destination, Start reads the source project
by key, falling back to a path lookup for older aliases. Scratch skips
this lookup. Start checks all destination pages before sending the prompt
and reuses the first available backend catalog for that launch. A broken
cursor or a repeated project key stops the launch. Refresh the card and
check the destination again.

If the destination creates a thread but setup or its first turn fails,
the tray keeps the error and **Open thread** together. Open the existing
thread to inspect the failure.

### Messaging and environment selection

Messaging placement requires `federation.remote_control` with the applicable
inspection or thread creation grant. Full Access creation also checks the
original messaging actor's Full Access permission and warning policy. A peer
must allow messaging routing to receive delegated input carrying that actor's
provenance. Providers without retained-source support can authorize placement
from a live local messaging turn. The child starts as an agent turn with no
inbound messaging event or transferable actor. If the original messaging owner
is unavailable or cannot confirm placement authorization, the launch is refused.

`create_instance_thread` and `handoff_task` accept an `environment`: an id or
name from the project's `.codex/environments/*.toml`, or `none`. The owning
instance resolves it against its own copy of the project, as
`codexEnvironmentSelector` on `materializeDirectoryLaunchpad`, and rejects an
unknown one before preparing a workspace. The tool also writes the value into
the draft's `codexEnvironmentId`, so an owner that predates the selector still
applies an environment named by id. Omitted, a child in the caller's own
project on the same instance inherits the caller's environment. Otherwise a
`create_instance_thread` child keeps its project's preset, and a
cross-project `handoff_task` child has none. Each result has an `environment` field that
names the environment and its setup outcome, including a failed setup.

A remote viewer's composer sends starts and steers to the thread's owner,
including when a third instance owns a thread mounted in the displayed inventory. These requests opt out of mounting launches
in the sending machine's main window. Both peers must support the opt-out.
For other federated starts and steers the owner remembers the authenticated
sender per turn, including input admitted from the queue. An ungrouped
launch can be mounted on those senders. A grouped launch stays with its
parent owner, including when the parent needs a mount for a cross-owner child.
Input sent from another instance's thread counts as that instance's input.
Turns started on the owner itself, by its operator, an automation or
messaging, mount nothing elsewhere. The mount is best effort and never fails
the tool call. A to-do card's **Start thread** follows the same rule in the
window that ran it: a thread started on a peer is mounted into this machine's
main window, unless a remote viewer window already shows that peer's threads.

Prefer `steer_thread` for cross-thread guidance. Both it and the default
`send_message_to_thread` delivery admit each message as its own queue entry at
the recipient. Messages from agents, monitors and PwrAgent that wait together
go out as one delivery, each under a line naming its sender and receipt time:
one steer into an active turn when supported, otherwise one follow-up turn.
Messages admitted after a delivery is claimed go out in a later one. Edits hold
the entire recipient FIFO until the replacement and queue notifications finish.
Sender replacement changes only that sender's entry and preserves the other
messages and queue position. Use `delivery: "new_turn"` for a distinct
follow-up. Explicit model or execution overrides also retain separate turns.

`mark_project_read` accepts the exact `projectKey` from `list_instance_projects`
and an optional `instanceId`. Omit the instance for a local project, or specify
its owning peer. It uses the same guarded directory action as the sidebar:
resolve complete owner membership, mark unread members across all backends in
one SQLite transaction, then emit one navigation update. Its `projectRead`
result reports `changedCount`, the instance, and the project key. It does not
archive threads or stop turns. Listing limits do not limit this action.

`list_attention_threads` remains a bounded listing, with `truncated` reporting
incomplete results. Its returned row counts are not complete per-project unread
totals. A project mark-read request should use the bulk action directly instead
of enumerating those rows.

Discovered PwrAgent tools are callable in Code Mode by their returned
`codeModeName`, including deferred tools. Prefer a bulk operation; for several
projects, loop over `tools.pwragent__mark_project_read` in one cell and print a
compact aggregate. Live external MCP tools use the fixed `call_mcp_tool` gateway
with identities and schemas from `search_mcp_tools` in the same way.

The general `send_message_to_thread` tool also routes transparently across
federation. Remote create and search results carry cross-instance links and an
`instanceId`; newer tool definitions pass that owner directly. PwrAgent also
stores the `(instanceId, backend, threadId)` routing metadata in its own profile
database, so older active threads that call the original tool shape can still
resolve a previously created or discovered remote thread after a restart. A
known owner is checked for connectivity before dispatch, producing a structured
`peer_unavailable` result instead of trying the UUID against the local backend.
When no durable owner is known, compatibility fallback still resolves the exact
thread ID across connected peers. Exact UUID queries passed to
`search_federation_threads` use the same ownership lookup instead of relying on
fuzzy thread-list filtering.

The `read_thread`, `get_thread_status`, `mutate_thread`, and
`attach_thread_here` tools use the same local-first routing for exact thread
IDs. Callers may pass `instanceId` to route directly to a known owner, but it is
not required: after a local miss, PwrAgent checks durable ownership metadata
and then connected peers. This compatibility fallback also lets already-running
agent threads use remote routing before their persisted tool schema includes
the newer fields. Set `includeRemote: false` on these tools or
`send_message_to_thread` when an operation must stay local.

`search_threads` also includes metadata matches from connected Federation
instances by default, while preserving its richer local transcript, semantic,
Agent, model, and directory filters as local-only capabilities. Set
`contentMode: "metadata"` for title or routing lookups to skip local transcript
reads. Pass `instanceId` to search one connected instance, or `includeRemote: false` for a
strictly local search. Supported backend, project, archive, and update-time
filters run on each instance before the global page limit; merged local and
remote pages report the combined total and whether more matches were truncated.
Remote transcript reads require `thread_detail`, remote
mutations require `turn_control`, remote messaging attachments require
`messaging_route`, and all exact-thread ownership resolution requires
`thread_navigation`.

Once a messaging surface is attached to a remote thread, its status card and
subsequent backend-driven refreshes read navigation state from that owning
instance. The gateway must not render a remote binding from its local thread
snapshot or silently fall back to a same-shaped local thread.

### Receiver permissions and push files

Protocol support and receiver permission are separate. `remote_pty` and
`file_push` identify supported protocols; `receiverPermissions` on peer summaries
and instance descriptors advertises `{ remoteShells, filePush }`. It travels with
peer metadata during enrollment/reconnect and gateway directory broadcasts.
Absence means an older peer has not advertised a policy. Push senders require an
explicit `filePush: true`; existing remote-shell callers remain compatible with
older peers. The owner enforces its current settings even if a caller ignores or
has a stale advertisement. Disabling receipt does not disable sending or relay.

`allow_remote_shells` defaults to true to preserve existing behavior;
`allow_file_push` defaults to false. The optional `file_push_directory` selects
an absolute receiver-owned folder; blank uses Electron's native Downloads path.
Saving these settings restarts Federation, closes remote terminals, and cleans
up active file transfers. These controls cover direct remote terminals and file
pushes; enrolled peers with turn-control access can still ask agents to run work.

`push_instance_file` accepts a remote `instanceId`, absolute local `sourcePath`,
and optional plain `name`. The sender uses acknowledged `file.push.begin`,
`file.push.chunk`, `file.push.finish`, and `file.push.cancel` RPCs, all gated by
`file_push`. Each transfer belongs to its authenticated end-to-end sender,
including through a gateway. Chunks are at most 256 KiB; files are at most
512 MiB, with four concurrent incoming transfers per receiver. No transfer
writes to SQLite. Memory is bounded by chunk size, not file size.

The receiver stages files privately in the destination filesystem, checks the
size and SHA-256, and publishes with an atomic no-overwrite link. Name collisions
receive a numeric suffix. Paths, reserved names, and control characters in names
are rejected. Received files are never opened or executed. Cancel, validation
failure, idle expiry after one minute, and normal shutdown remove staging files.
A process crash can leave a hidden `.pwragent-transfer-*` staging directory;
these incomplete files are never published. Transfers do not resume across
reconnects, and a lost final response can leave a completed file whose result the
sender did not receive. Retrying can therefore create a suffixed duplicate.

### Temporary frame diagnostics

Federation Activity and the Federation status popup expose a 60-second detailed
traffic capture. The deadline belongs to the local main process, so closing
the surface does not cancel it and an inactive renderer cannot prolong it.
Capture logs every envelope at info level with physical peer, logical endpoints,
method, request/thread identifiers, and encoded/uncompressed byte counts.
Response methods are correlated with their requests. Thread-read and accounting
sizes are included without payload contents. The setting is not persisted or
relayed to peers. Outside the capture window, the 200,000-byte large-frame
threshold remains in effect.
