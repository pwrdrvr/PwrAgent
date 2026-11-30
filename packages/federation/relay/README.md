# Hosted Federation relay

The HTTPS Worker can forward the native protocol to an existing gateway
or serve scoped, read-only federation through a per-federation Durable Object.
The read-only endpoint is `wss://<relay-host>/federation/<federation>` and
accepts outbound connections from owners and viewers.

## Preserve native Federation operations

Use `wss://<relay-host>/native/<name>` when an existing federation needs to
keep its native gateway, peer roster, authorization rules, and full RPC
protocol. Set `RELAY_NATIVE_ORIGINS` to a JSON map from route names to the
existing gateways' HTTPS upgrade URLs, such as
`{"team":"https://gateway.example.com/"}`. An existing Cloudflare Tunnel can
provide that HTTPS ingress without opening a port on the gateway machine.
Validate the upstream directly before changing clients. On an existing client,
set the forwarding URL as a gateway endpoint and keep its current key pins.
For new peers, advertise that URL from the native gateway and issue the usual
native invite. The direct URL can remain a fallback for the same pinned
gateway.

The Worker returns the upstream upgrade to Cloudflare without accepting the
WebSocket in application code. Noise runs between the client and its real
gateway. The Worker does not create peer records, negotiate capabilities,
inspect frames, or impose the read-only relay's frame and lifetime limits.
The native gateway still controls thread mutation, approvals, terminals,
transfers, and any other RPC it grants. Transport verification covers binary
frames up to 4 MiB, 80 MiB per connection, and real native Noise enrollment,
thread creation and turn submission, discovery, a verified 9 MiB file push,
PTY input and output, reconnect, and revocation. That evidence supports the native
protocol path, with individual workflows and production network behavior
still to be verified on the intended deployment.

The public route only takes WebSocket upgrades. It uses the operator-configured
destination and does not follow redirects. Explicit Cloudflare Access service
token headers can cross to that destination. Browser Access cookies and
bearer tokens are not forwarded. If your current setup depends on browser
Access sign-in, client mTLS, or source-IP admission, keep the direct endpoint
until the equivalent admission policy is configured and verified on the
public hostname. Native forwarding uses the existing gateway's invites. The
OAuth-enrolled read-only route below uses its own issuer and membership.

### Native route measurements

The hosted comparison used the same disposable Outpost gateway and Cloudflare
Tunnel for both routes. One viewer dialed the tunnel directly and the other
dialed through the Worker. After eight warm-up reads per route, 40 alternating
reads per route returned identical transcript messages. Remote thread creation
and revocation also passed. The temporary Worker and tunnel were removed.

| Workload | Direct p50 / p95 | Worker p50 / p95 |
| --- | ---: | ---: |
| Hosted transcript page | 15.9 / 17.9 ms | 16.3 / 26.8 ms |
| Local binary echo, 1 KiB | 0.12 / 0.30 ms | 0.25 / 0.28 ms |
| Local binary echo, 512 KiB | 1.77 / 2.18 ms | 7.08 / 7.24 ms |
| Local binary echo, 4 MiB | 12.88 / 14.21 ms | 24.74 / 34.36 ms |

The local comparison used a plain loopback origin for the direct connection
and WSS with workerd for forwarding. Its tail includes the TLS and proxy hop.
The hosted figures represent a small warm read workload on one gateway.
Multi-region latency and sustained concurrent terminal and transfer load still
need production-representative evidence.

## Identity and transport

A PwrApps-hosted customer console can own signup, tenant membership, device
management, and OAuth. A public client signs in using Authorization Code with
PKCE and requests an access token for the exact HTTPS federation resource. It
sends the bearer in a **POST** to that resource with
`?action=invite&scope=read`. The Worker introspects it through the private
`RELAY_OAUTH` service binding. The response contains a short-lived, single-use
PwrAgent invite and the gateway's pinned Ed25519 public key. A native app can
consume the ticket immediately in the same flow. The pilot also supports
importing the invite into desktop or running `pwragent federation-join` on an
Outpost. The OAuth access token stays out of the invite and WebSocket.

| Membership scope | Admission | Originates |
| --- | --- | --- |
| `owner` | `federation:enroll:owner` | Replies and subscribed navigation events |
| `browse` | `federation:enroll:browse` | Thread discovery and navigation subscriptions |
| `read` | `federation:enroll:read` | Browse plus paged transcript reads |

`federation:manage` authorizes member listing, status, and peer revocation within that federation.
The relay independently checks the exact resource, federation, scope, expiration,
and active state returned by the console. It issues the native ticket only after
that check. In this slice a deployment allowlist admits known federation IDs.
Customer self-service provisioning of that allowlist, the console app, its
OAuth service implementation, and native OAuth UI are integration work. The
relay ships the service-binding consumer. PwrApps' existing app-builder MCP
tokens have a different audience and grant vocabulary.

On the WebSocket, the peer verifies the pinned gateway key and signed fresh
challenge, and the gateway verifies the device's Ed25519 proof. The relay pins
the device key when it atomically consumes the ticket. Further connections prove
possession of the pinned device key. Reconnect keeps the original scope even if
the client retries enrollment after losing the acceptance. OAuth logout or
revoking an OAuth grant prevents new ticket exchanges. The console must also
revoke the enrolled device by instance ID to end its WebSocket access.

This hosted transport uses **WSS with TLS terminating at Cloudflare**. Noise
continues to apply to ad hoc Federation. The hosted invite explicitly selects
`hosted-wss` and pins one endpoint. Clients refuse a plaintext or alternate
path and withhold ad hoc Cloudflare Access credentials on the hosted path. The
relay reads routing metadata, enrollment frames, thread results, and event
payloads while delivering them. Cloudflare and the relay operator are inside
the trust boundary.

SQLite stores the relay's signing identity, unconsumed ticket digests with
expiry and scope, and member IDs, public-key pins, scopes, containment, and
revocation flags. Live WebSocket attachments carry labels, negotiated
capabilities, bounded subscription selections, request correlation IDs and
deadlines, and traffic counters through hibernation. Attachments disappear on
socket close. Provider credentials, execution, and authoritative transcript
storage stay on the owners. The relay has no transcript database, payload log,
or offline delivery queue.

## Protocol coverage

The relay uses Federation v1 signed challenge and acceptance, native envelopes,
the bounded peer directory page, and the existing method capability table.
Discovery uses `backend.getNavigationQueryPage`,
`backend.searchNavigationThreads`, and `backend.resolveThread`. The event
slice forwards targeted `navigation/invalidated` notifications for active
subscriptions. A viewer reads transcript content with `backend.readThread`
and follows the owner's opaque previous cursor. Specify a turn limit of at
most 50 for transcript pages. The relay forces view-only reads.

Each request is checked against the authenticated source, exact target,
membership scope, negotiated capabilities on both lanes, and deadline.
Replies must match a pending request and the responding owner's current
session. The receiver still applies its native Federation checks. Revocation
closes a live socket immediately and leaves a durable tombstone. A contained
owner can serve reads and events, and cannot originate reads through the relay.
PTY, workspace transfer, binary streams, turn control, and other execution
methods are outside this slice.

The limits are 12 live peers and 12 incomplete handshakes per federation, 64
pinned IDs including tombstones, 32 outstanding invites, and a 10-second
handshake deadline. Each viewer can have 16 reads in flight and each read is
bounded by its caller deadline and 30 seconds. The relay refuses work when
the in-flight budget is full and reports an owner disconnect to pending
callers. Frames are capped at 8 KiB during auth and 512 KiB thereafter, after
the platform receives the WebSocket message. Compression is disabled at the
Federation layer. The relay queues no payloads in application memory. It closes
on send-buffer pressure where the runtime exposes it and enforces 8 MiB per
direction and 2,000 inbound messages per socket as hard bounds even without a
drain signal. Reconnect starts a new budget and replays desired subscriptions,
and paged reads reconcile any events missed during disconnection.

## Why deploy the gateway slice

| Existing component | workerd assessment |
| --- | --- |
| Federation contracts, capability matrix, proof serialization | Reused directly |
| Ed25519 proof and native invite encoding | Reused via `nodejs_compat` |
| Generic Federation router | Its envelope and capability model is portable. The relay uses a smaller router to constrain methods, correlate replies across hibernation, and enforce tenant-local routes. |
| Node WebSocket listener, frame reader, keepalive, and registry | Replaced by Worker HTTPS upgrade, Durable Object hibernation callbacks and attachments, and platform WebSocket ping handling |
| Native Noise and Brotli | Ad hoc paths still use their existing negotiation. Hosted WSS uses TLS and omits Brotli. An earlier local probe also found workerd's Node-compatible X25519 derivation failed, while Web Crypto worked. |
| Outpost owner composition | Keep on Node. It includes OS profile locks, local SQLite, filesystem and secret adapters, provider subprocesses, and execution facilities. Hosting the whole owner would bring those dependencies and the wrong authority boundary. |

PwrApps informs the stable resource endpoint and short-lived scoped credentials.
T3 Connect provides another reference for account-linked environments, device
approval, and a short-lived pairing credential. Its ordinary WebSockets travel
directly to a managed environment endpoint, while this relay switches traffic
inside a tenant Durable Object. [T3 Connect architecture](https://github.com/pingdotgg/t3code/blob/b3b67b31860d4527f851668e1eb3466d4f7e4765/docs/internals/06_t3-connect.md)

## Run locally

Install the repository's dependencies. Use Node 24, OpenSSL, and a current
Wrangler 4 CLI. From the repository root run:

```sh
mkdir -p .local
pnpm exec esbuild packages/federation/relay/workerd.test.ts --bundle \
  --platform=node --format=cjs --outfile=.local/federation-relay-workerd.test.cjs
RELAY_WRANGLER="$(command -v wrangler)" node --test .local/federation-relay-workerd.test.cjs
```

For the two-Outpost run, build the local package first. This uses two fresh
PwrAgent roots and a repository-owned App Server fixture for the owner data.

```sh
node packages/pwragent/scripts/build.mjs --no-sourcemap
RELAY_TEST_OUTPOSTS=1 RELAY_WRANGLER="$(command -v wrangler)" \
  node --test .local/federation-relay-workerd.test.cjs
```

The test adds a generated loopback TLS certificate to the trust stores of its
isolated processes. The suite exercises native clients, a refused execution request, tenant
isolation, the OAuth service binding, the device pin, revocation, paging,
presence, subscription replacement, oversized frames, idle hibernation, and
a restart.

## Deploy an isolated proof

1. Confirm the test account and a fresh Worker name and hostname. Copy
   `wrangler.jsonc` alongside the original, use a unique name and dedicated
   HTTPS route, and set `RELAY_ORIGIN` to that exact origin. Keep the SQLite
   class migration. The repository config disables public workers.dev and
   preview URLs. For an Internet-facing pilot, apply edge upgrade rate limits.
   The object bounds pending handshakes per federation, shared by all IPs.
2. For a console-backed test, set `RELAY_TENANTS` to a comma-separated list of
   test IDs and add a private service binding named `RELAY_OAUTH` to the
   approved console authorization service. Its `POST /introspect` accepts the
   bearer header and JSON `{resource,federation}`. It checks the live PwrApps
   grant and replies with `{active,resource,federation,scope,exp}`. Use an
   RFC 7662 space-separated scope and Unix seconds for `exp`.
3. For a standalone transport proof, the alternative operator secret
   `RELAY_ADMINS` is a JSON object mapping each test federation ID to the
   SHA-256 hex digest of a distinct random 32-byte base64url token. Install it
   with `wrangler secret put RELAY_ADMINS --config <test-config>`. Keep the
   unhashed tokens private. Omit this binding from a console deployment.
4. Deploy with `wrangler deploy --config <test-config>`. Use authenticated
   POSTs to `https://<approved-host>/federation/<test-id>?action=invite&scope=owner`
   and `?action=invite&scope=read`. Give each invite to a separate disposable
   instance. The viewer browses the owner's thread, watches a change, and reads
   two pages. A browse-only viewer trying `backend.readThread` receives
   `capability_denied`.
5. Keep both peers idle across the hibernation interval. Compare authenticated
   `?action=status` snapshots and confirm both peers are online after the boot
   ID changes. Then redeploy the isolated Worker and verify both instances
   rejoin with the same public keys. List IDs with `?action=members` and use
   `?action=revoke&peer=<instance-id>`
   to verify close code 4002 and a refused reconnect. Remove the test deployment
   and secrets after capturing the metrics. Remove the binding and deploy a
   `deleted_classes` migration before deleting the disposable Worker to clear
   the test namespace and its stored identities.

## Usage evidence

| Scenario | Local workerd | Hosted |
| --- | --- | --- |
| Two peers idle for 16 seconds | Zero Worker requests, DO HTTP requests, and application messages between probes. A new boot ID retained both sockets. SQLite held two member rows and 28,672 bytes. | Over 20 seconds, zero Worker requests or application messages between probes. Both peers survived hibernation. SQLite held 28,672 bytes. |
| Discovery and two transcript pages | Six incoming DO messages and six forwards, zero transport HTTP requests. The final fixture run took 85 ms wall time including its two status probes. SQLite size and row counts stayed constant. | Six incoming DO messages and six forwards. Zero transport HTTP requests. The batch took 232 ms including its probes. SQLite stayed at 28,672 bytes. |
| One targeted RPC at 2, 4, and 8 online peers | Two inputs and two forwards at each size, with zero unrelated deliveries. Presence replacements are bounded by 12 peers and run only on membership transitions. | The hosted proof used two peers. |

The approved disposable workers.dev proof ran on November 28, 2026. Two
Outposts using the test App Server discovered an owner thread, received a
navigation event, and read different transcript pages. A separate native peer
pair confirmed execution refusal, sockets surviving hibernation, reconnect
with the pinned key, and rejection after revocation. Enrollment used the
standalone operator secret for this proof.

Cloudflare Analytics reported two Worker fetches and 1.344 ms total CPU during
the active sample's rounded one-second interval. Those fetches were the status
probes. The inner idle window returned no Worker fetches. The DO analytics
datasets returned no samples for the test namespace, so the DO message counts
and SQLite size above come from the relay's probes. Hosted DO GB-seconds and
SQLite billing row counts remain unverified.

The local harness reports wall-clock time for the workload. For a
hosted run, capture Worker requests/CPU, DO invocations by HTTP and WebSocket,
DO duration in GB-seconds, and DO SQLite rows read/written and stored bytes
for separate idle and active windows. Exclude status probes and enrollments or
report them separately. On the current Cloudflare meter, incoming application
frames count at 20:1 for billing, so the six-frame batch is 0.3 DO request
equivalents before aggregation. Outgoing frames and protocol pings add none.
For the hosted run, use the namespace metrics in the Cloudflare dashboard and
its billing usage view. Idle hibernate-eligible time contributes no duration. [Cloudflare DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [Namespace metrics](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/)
