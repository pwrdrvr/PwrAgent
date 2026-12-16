# Alternative managed directory experiment

The desktop now uses [personal Connect for iPhone](../../../apps/iphone/README.md).
It reuses an owner-managed Cloudflare Access gateway and requires no Worker,
Durable Object or shared tunnel account. Do not deploy this experiment to
enable phone pairing.

This directory retains a separate **read-only browser experiment** for comparing
centralized account discovery and user-owned endpoints. Its control plane
uses Cloudflare Access, a Worker and one Durable Object per account. The owner
adapter in `scripts/connect-workerd.test.ts` exercises the hosted flow with
synthetic data. The desktop has no switch to use this control plane.
The installed iPhone app shares the portable PWF3 implementation in `viewer.ts`
and uses native key storage and owner approval.

## Boundary and wire contract

1. Cloudflare Access authenticates the site and the experimental owner's OAuth exchange.
   The Worker checks the signed Access assertion against the team's JWKS,
   issuer, application audience, user identity and validity window. It names a
   SQLite-backed Durable Object by SHA-256 of issuer, a zero byte and subject.
   The browser echoes this account on mutations so switching accounts fails closed.
2. The owner registers a fresh Ed25519 public key using the access token.
   It saves only the account, host ID and encrypted private key in its profile.
   Authenticated start, grant lookup and unlink calls sign the action, account,
   host, timestamp and applicable loopback port. The service owns the zone and
   generates the address. Provisioning reconciles an interrupted allocation by
   exact resource name and destination. Only the host receives its tunnel token.
3. A supervised cloudflared process dials out. Its ingress accepts only
   `/v3/fed/ws` for this computer and returns 404 elsewhere. The separate
   loopback listener requires exactly `pwragent-fed.v3`. The phone uses an
   IndexedDB-backed non-extractable key and pins the computer key on first use.
   PWF3 authenticates the computer and device with its X25519 and Ed25519
   handshake. The owner checks the currently authorized key and signs as the
   selected computer. Route hops are refused.
4. The session grants at most navigation and transcript reads. It uses
   profiles 1 and 2 at version 1 and RPC cancellation. The viewer uses
   `collection.read` for THREAD_LIST, and subscribes to an invalidation feed.
   List field 17 carries the backend identifier. The opt-in `thread.readPage`
   extension accepts fields 1 thread ID, 2 backend and optional 3 prior cursor.
   Result field 1 contains message tuples of ID, role, text and optional origin
   kind. Field 2 is the optional older cursor. Field 4 carries the current
   title. The browser has no send grant. The owner checks local membership before and after
   the read. It requests ten turns in view-only mode and preserves automatic archive.
5. The viewer renews its grant every minute while a computer is open. Grants
   expire within two minutes or at Access assertion expiry, whichever comes first.
   The owner refreshes on upgrade and every 30 seconds with sessions, coalesces
   lookups, and drops sessions on grant failure. Revocation denies that key
   permanently. An attacker who still controls the account could register a
   different key. Revoke compromised account sessions at the identity provider too.

TLS terminates at Cloudflare. **Noise is absent on this path.** PWF3 record
encryption terminates in the viewer and owner. The edge observes addresses,
hostnames, timing, sizes and handshake metadata. The Worker serves the viewer,
sees account identity and provisioning requests, and is trusted for key
distribution and device authorization. A compromised service could change
the web client or authorize another device. This does not protect against a
malicious operator. The directory stores host labels, IDs, public keys, DNS
and tunnel identifiers, timestamps, deletion state and device labels, keys,
expiry and revocation state. It has no transcripts, OAuth refresh tokens,
provider credentials, model invocation or execution. Treat platform logs and
Access audit history separately from application storage.

The owner caps connections at 32, sessions at 16 and concurrent reads at eight.
Records are at most 65,559 bytes with a 256 KiB RPC payload ceiling. The browser
bounds queued records, applies receive credit, limits reads to ten seconds and
uses capped reconnect delays. Reconnection repeats authentication, subscription
and snapshot reads. Oversized pages fail explicitly. The preview caps each
account at ten hosts and 64 device records including tombstones.

### Why the Worker is small

The original branch forwarded legacy WebSockets and explored hibernation.
The new path keeps **all** WebSocket traffic on Cloudflare Tunnel and the
owner. There are no idle Worker sockets or server-side transcript buffers.
The object services short HTTPS requests and alarms. Deterministic CBOR values,
the signing contract and identity validation are portable. Node crypto, Buffer,
zlib, ws, timers, profile leases, backend registry, files and SQLite adapters stay
on the owner. The browser uses WebCrypto and the shared CBOR codec. Hosting
Outpost itself in workerd would require replacing those adapters and moving
owner policy and data into a new trust boundary.

## Local proof

From the repository root use the worktree's own pnpm install, Node 24, OpenSSL,
Playwright Chromium and an isolated Miniflare install. The script accepts an
absolute path in `CONNECT_MINIFLARE`. It accepts Miniflare 4 options and the
v5 compatibility converter. Local verification used 5.20261001.0-alpha.

```sh
mkdir -p .local
pnpm exec esbuild scripts/connect-workerd.test.ts --bundle --platform=node --format=cjs --outfile=.local/connect-workerd.cjs
CONNECT_MINIFLARE=/absolute/path/to/node_modules/miniflare node --test .local/connect-workerd.cjs
pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 \
  apps/desktop/src/main/__tests__/connect-service.test.ts \
  apps/desktop/src/main/__tests__/connect-reads.oracle.test.ts \
  apps/desktop/src/renderer/src/features/settings/__tests__/ConnectSetup.test.tsx
```

The test bundles the production browser code. It uses real workerd and durable
storage, Chromium at 360 px, a local TLS proxy, a real PWF3 owner and synthetic
thread data. It substitutes Cloudflare management APIs and signed test identities.
It covers wrong issuer and audience, cross-account requests, lost tunnel create
responses, old subprotocol refusal, list paging, a fragmented 70 KB message,
older messages, invalidation, process restart, revocation and deletion. The
native viewer oracle also requests all scopes and checks denied operations.
Never deploy the test fixture.

## Isolated deployment checklist

- Choose a fresh service name, a console hostname and a separate delegated tunnel
  zone with proxied single-label hostnames and TLS. Use the same console
  origin in the isolated test owner and the Worker.
- Protect the console with a [self-hosted Access application and Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/).
  Allow only the test identities. Enable dynamic registration and loopback
  redirects on 127.0.0.1. The signed `/host/*` endpoints need a more specific
  Access bypass rule for that path only. Apply rate limits at the edge to these
  paths and the tunnel upgrade. The tunnel hostnames never receive console cookies.
- Copy `wrangler.jsonc` to an untracked sibling file and set the name, console
  custom-domain route, account, zone, tunnel domain, Access team slug and audience.
  Use a new Durable Object namespace. Keep workers.dev and preview URLs disabled.
  Store a scoped [Tunnel and DNS API token](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel-api/)
  as a Worker secret. Restrict DNS edits to the test zone.
- From the root, with an authorized Wrangler profile, run the following only
  for that isolated configuration.

```sh
pnpm exec esbuild packages/federation/relay/browser.ts --bundle --platform=browser --format=esm --outfile=packages/federation/relay/public/app.js
cd packages/federation/relay
wrangler deploy --dry-run -c wrangler.isolated.jsonc
wrangler secret put TUNNEL_API_TOKEN -c wrangler.isolated.jsonc
wrangler deploy -c wrangler.isolated.jsonc
```

Verify unauthenticated requests cannot access the site. Confirm an authenticated
directory read before linking, then verify DNS resolution from a second network
and test transcript reads. A green connector alone only confirms tunnel readiness.
If the directory is unavailable, check the Access audience, issuer, and Worker
and Durable Object deployment. If the computer is unavailable, check its lease,
key storage, DNS, ingress and local connector. Unlink before teardown. Check
the tunnel and CNAME are gone, then remove only the test app, path policy,
Worker, custom domain and test credentials. Deletion alarms need a running
Worker to complete retries.

## Managed directory measurements on 2026-12-16

Every run used synthetic data. Requests count client calls to the Worker.
Duration is the sum of wall time to response headers at the client, including
network and local tooling. Storage is the UTF-8 length of the account record
serialized to JSON, excluding SQLite overhead. None of these numbers measure
billed CPU, Durable Object GB-seconds, physical storage or invoice cost.
The Cloudflare analytics query returned no samples for the disposable Worker.

| Scenario | Requests | Aggregate time | Directory bytes |
| --- | ---: | ---: | ---: |
| Local workerd, linked owner idle for 1.1 seconds | 0 | 0 ms | 287 |
| Local workerd, browser load through event refresh | 7 | 18 ms | 384 |
| Hosted Worker and Durable Object, linked owner idle for 10 seconds | 0 | 0 ms | 302 |
| Hosted directory, local TLS to owner, browser load through ten extra refreshes | 7 | 881 ms | 399 |

The active sample includes HTML, CSS, JavaScript, identity, directory,
activation and grant lookup. The last three call the Durable Object.
It excludes setup, measurement probes, restart and cleanup. Transcript refreshes
made no Worker requests. The idle window had no viewer. An open viewer renews
once per minute, and the host checks grants every 30 seconds with active sessions.
The local profile lease test measured two commits and 20,600 WAL bytes across
link, ten reconnects and unlink, or 0.0206 MB/day at one cycle a day.

The hosted test used a temporary signing key, synthetic issuer and simulated
provisioning. The real Chromium client used a loopback TLS proxy to a Node owner.
It read two pages, received an invalidation, reconnected after an owner restart
and disconnected 29.1 seconds after revocation. Sign-in through the identity
provider and public WebSocket latency remain unverified. Separately, a real
managed tunnel accepted the exact ingress and reported four healthy connections.
The available Wrangler identity could not administer DNS or create the Access
application. Quick Tunnel hostnames failed DNS resolution. The disposable
Workers and managed tunnel were deleted and their absence verified.
