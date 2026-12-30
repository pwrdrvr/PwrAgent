# Federation thread services

## Scope and trust

An agent may **declare** a service running on its own machine with
`advertise_service`, inspect its declarations with `list_services`, and withdraw
one with `remove_service`. These are ordinary discoverable PwrAgent tools. Tool
context supplies the backend and thread; arguments cannot select another owner
or thread. Declaration only creates an in-memory record. It opens no socket,
changes no firewall, enrolls nobody, and grants no tunnel lease.

The desktop's thread Services rows show owner instance, literal loopback address,
port, protocol, expiry, and active local mapping. An explicit **Connect** creates
a viewer-bound lease and a listener on `127.0.0.1`, with an OS-assigned port.
**Open** separately opens that exact generated HTTP(S) URL. **Disconnect** closes
the listener, sockets, and lease. **Remove** revokes the declaration and every
lease. Clicking a loopback link in the thread does the same in one step; see
[Links](#links). Neither agent tools nor automatic reconnect can activate
forwarding.

Federation currently trusts enrolled instances as the same operator
(`federation-policy.ts`), not individual remote users. The new protocol preserves
that boundary: a trusted peer can request a lease, but only for an advertised
service. It is not a cryptographic proof of a UI click. The desktop exposes lease
creation only through user IPC, never an agent tool. Future multi-user Federation
must add principal/thread ACLs before claiming isolation between remote users.

## Advertisement and lifecycle

Records contain owner instance ID, owner runtime session UUID, backend, thread ID,
service UUID, literal target (`127.0.0.1` or `::1`), unprivileged port, name,
description, requested protocol (`http`, `https`, `tcp`), creation and expiry.
No hostname, URL, credentials, arbitrary metadata blob, or caller-asserted owner
is accepted. Exact literals avoid DNS and rebinding. The declaration is the
owner-side target allowlist; tunnel requests carry IDs, never destinations.

Declarations expire (one hour by default, at most 24 hours), disappear on process
exit, and are removed when their thread is no longer present. Re-advertising the
same endpoint renews it. This first slice binds to the PwrAgent runtime session,
not a guessed OS PID: it cannot detect port reuse by another process. Services
should be removed when stopped; expiry bounds forgotten declarations. A refused
TCP connection fails visibly. A restart requires another declaration.

Viewer leases expire without renewal. Peer/route loss closes active forwards;
reconnect requires a fresh click. Closing or reloading the viewing window releases
that window's forwards. Showing another thread does not, since a browser tab may
still be using one. Other windows have independent leases. Removing
a service or expiring it destroys every socket using it. No state is persisted;
new SQLite commits and projected WAL cost are zero (0 MB/day).

## Links

A loopback link (`http://127.0.0.1:43117/`) in a thread names a port on the
machine that runs the thread. When the viewer is another machine, a click on it
in the transcript, terminal, or an HTML preview forwards the port and opens the
link through the forward (`open_link`, `thread-links.tsx`). The agent does not
need to declare anything. Path, query, and fragment are kept.

1. The viewer sends `services.v1.declare_link` with the scheme, host, and port.
   The owner requires Allow port forwarding, and either an existing declaration
   for the port, a server the thread runs on it (see
   [Discovered servers](#discovered-servers)), or a loopback URL with that port in
   its own transcript or terminals for the thread. User messages do not count, because a peer can send
   one. The transcript search reads at most ten pages, and only on a click.
2. The owner then checks that something answers on the port. The order matters:
   a refusal in step 1 does not reveal what listens on the machine.
3. An owner that predates links answers `method_not_found`. The viewer then uses
   an existing declaration, or asks for an update.
4. `localhost` tries `127.0.0.1`, then `::1`, where some dev servers listen alone.

A declaration made this way expires an hour after its last live forward, and at
the declaration limit an unused one gives way. One the agent made keeps the
agent's name and expiry, even when the agent makes it during the click. A peer that shares this machine's
`machineId`, and is not an Outpost, shares its loopback, so the link opens as
written. When a link cannot be forwarded, the thread says why and offers **Open
Here Anyway**, for example for a tunnel the operator runs.

Several links to one server share one forward per window, also across threads:
that forward already holds the server's port number here. A link checks that the
owner still honors a forward before it uses it, and otherwise connects again. A window's
forwards outlive a thread switch, so at the limit of 16 a new link ends the
forward that a link opened and that has gone unused the longest. It never ends
one with an open connection, or one from **Forward Port**.

Every forward listens on the service's own port number when nothing on the
viewer answers there on `127.0.0.1` or `::1`, so sign-in callbacks, allowed
origins, and hot reload keep working. Otherwise the system assigns a port. The
check connects instead of binding: macOS lets `127.0.0.1` bind over a server on
all interfaces, which would hide the operator's own server.

## Discovered servers

A thread also shows the servers it runs without a link or a declaration. The
rows sit with its services under **Ports**. A click on a row's port opens it like a
link, through a forward when the thread runs elsewhere, and **Stop Server** ends it
(`thread-servers.ts`, `ThreadPorts.tsx`).

**Short-lived servers.** Tests and helpers listen for a moment on whatever port the
system picks. The owner marks a server `shortLived` while its process is under a
minute old and its port is in the system's dynamic range: 49152 and up on macOS and
Windows, `ip_local_port_range` on Linux. Marked servers fold under **Short-lived**,
do not count, and never make Ports appear. A declared or linked port is never
folded. Older owners send no mark, and all of their servers are listed.

**Workers.** A server that forks, or restarts itself when a file changes, hands its
listening socket to child processes, and each of them shows up as a listener on the
same port. On macOS and Linux the owner lists only the topmost one. Stop Server ends
that one first, then any worker it left holding the port, and reports success only
once a new scan finds none of them there. Windows tells no process's parent, so there
each one is listed.

**Attribution.** A listener belongs to a thread only when its process says so.
Nothing is guessed from working directories or port numbers.

| Started by | Evidence in the process environment |
| --- | --- |
| Claude | `PWRAGENT_BACKEND` and `PWRAGENT_THREAD_ID` |
| Codex | `CODEX_THREAD_ID`, which Codex sets on each command |
| ACP agent, through PwrAgent's client terminals | `PWRAGENT_BACKEND` and `PWRAGENT_THREAD_ID` |
| Integrated or remote terminal | `PWRAGENT_BACKEND` and `PWRAGENT_THREAD_ID` |

macOS hides the environment of system binaries, so a parent's is the fallback.
On Windows no command shows another process's environment. The helper that ships
with PwrAgent reads it from the process's memory, as `psutil` does, and returns only
the variables above and the two below (`native/windows-thread-servers.cs`). A
process it cannot read names no thread: another user's, an elevated one, or one
with an environment over 1 MB.

An ACP agent that runs commands itself, in one process for several threads,
leaves no evidence, and its servers are not listed. A link to one still opens.

**Hidden listeners.** Ports below 1024, Federation's own ports, other addresses
than loopback and all interfaces, and the agent CLIs and stdio MCP servers that
share PwrAgent's process group.

Windows has no process groups. Only Claude's CLI carries its thread's names, so
PwrAgent also gives it `PWRAGENT_AGENT_CLI`. A process with that variable counts
only with `CLAUDE_CODE_CHILD_SESSION=1`, which Claude Code sets on its commands and
hooks, and not on its MCP servers. Claude Code before 2.1.172 does not set it, so
its servers are not listed on Windows.

**Why Windows does not use parent processes.** Measured on `windows-latest` with
Codex 0.179.0, Claude Code 2.1.354, and a server started by `npm run dev`:

| Evidence | Result |
| --- | --- |
| Parent process IDs with creation times | Lost under Git Bash, which Claude uses: every `npm run dev` there ends at a parent that has exited. PowerShell and `cmd` keep the chain |
| Codex's `thread/backgroundTerminals/list` | `osPid` is `null`. One app-server runs every thread's commands, so its children do not say which thread they serve |
| A job object per command | Found every server, at 50 to 60 ms per command. Codex and Claude start their own commands, so it cannot cover them |
| The listener's own environment | Named the thread for every server that Codex and Claude started, also where the parent had exited |

**Cost.** The owner looks only while a viewer shows the thread in a visible window.
All viewers and threads share one scan, at most every ten seconds.

| Owner | Work per scan |
| --- | --- |
| macOS | One `lsof`, about 50 ms. One `ps`, about 75 ms and 1 MB for 911 processes, only when an unfamiliar process listens |
| Linux and Outposts | Reads `/proc`. Starts no process |
| Windows | One helper start, about 42 ms for 42 listeners in 10 processes it can read, and 54 ms for 82 in 50. It returns the listeners and their processes together |

At most six scans per minute, and none with no viewer. Opening or stopping
needs a fresh scan, and requests that arrive together share one. A failed scan
keeps the last list. It writes nothing to SQLite. A viewer waits 1.5 seconds for
the servers, then shows the declared ports and adds the servers when they arrive.

**Permission.** Another machine needs the owner's Allow port forwarding to list,
forward, or stop a server. Without it the list is empty and starts no scan. The
machine's own operator always sees them and can stop them.

**Stop Server** names the process ID and start time from the listing. The owner
scans again and signals only if the same process, with the same start time,
still listens on that port for that thread. Otherwise nothing is signalled. When
the owner cannot check that a live process stopped listening, it says so. On
Windows the helper checks the start time and ends the process through one open
handle, because Windows soon gives a free process ID to another process. Windows
has no `SIGTERM`, so there the server ends at once, without its own cleanup. The
helper therefore also ends the processes it started: under `uvicorn --reload`, a
child would otherwise keep serving the port.

## Wire protocol v1

Additive `service_forward_v1` capability gates `services.v1.*` RPCs.
Protocol support is separate from owner permission: **Settings → Federation →
Capabilities → Allow port forwarding** writes `federation.allow_port_forwarding`,
off when absent or malformed. The owner checks it before and after lease creation
and on every open, renewal, and exchange. Declarations and discovery remain
available while disabled. Changing the setting restarts Federation and closes
active forwards and remote terminals; enabling it never restores forwards.
The owner also reaps revoked leases and sockets without waiting for client traffic.
Peer permission summaries expose `portForwarding` separately from protocol support. Unknown/old
owners show an upgrade-required state. No change to the Federation envelope,
gateway, Noise, enrollment, or global protocol version is needed. Every hop must
understand/grant the capability. Existing router origin checks accept only a
direct authenticated source or the configured trusted upstream gateway. Gateway
relays preserve origin and target; leases and streams bind to that origin and
the exact service/thread. Gateway trust remains transitive, not independently
signed or encrypted end-to-end between sibling clients. Existing transport TLS
and optional per-hop Noise apply; payloads must never enter diagnostic captures.

| RPC | Purpose |
| --- | --- |
| `list` | Bounded inventory for one backend/thread |
| `lease` | Explicit per-service activation; returns an opaque viewer-bound lease |
| `renew` | Keep an existing lease alive; cannot change its service or target |
| `release` | Revoke lease and all its streams |
| `open` | Connect a TCP stream to the lease's fixed loopback endpoint |
| `exchange` | Ordered bidirectional bounded data + independent FIN bits |
| `close` | Cancel one stream |
| `remove` | Withdraw a declaration in the selected thread |
| `declare_link` | Declare the port of a loopback link the thread shows; older owners answer `method_not_found` |
| `list_servers` | Servers the thread runs; older owners answer `method_not_found` |
| `stop_server` | Stop one of them, after the owner checks that it is the same process |

Use one outstanding exchange per stream, a 16 KiB raw-byte quantum per direction,
strict canonical base64 validation, monotonically increasing sequence numbers,
bounded streams/leases globally and per peer, and bounded idle leases/streams.
Each direction has independent one-quantum credit: `receive` in requests and
`writable` in responses. A pending socket write withholds that direction's next
credit while the opposite direction can still drain. This avoids full-duplex
write deadlocks. Non-flowing socket reads propagate backpressure. An idle exchange
waits briefly for readable data; a busy exchange yields between quanta, with an
aggregate owner scheduler limiting throughput so service traffic cannot enqueue
unbounded frames ahead of agent events. Byte counters measure decoded TCP bytes,
separately from existing Federation wire-byte accounting. There is no per-chunk
database write. FIN is distinct from cancellation; each direction may half-close.
Failed/ambiguous exchanges close the stream instead of replaying bytes.

This favors correctness and reviewable integration over bulk throughput. WAN
throughput is limited to roughly one quantum per round trip per stream. Peers
that both support v2 use it instead; v1 remains for mixed-version pairs.

## Wire protocol v2

Additive `service_forward_v2` changes only the data path. Inventory, leases,
renewal, and release stay on v1, and the same permission, lease, peer, and
literal-loopback checks apply. Every hop must grant the capability: an owner
without it answers `services.v2.open` with `method_not_found`, a hop without it
with `capability_denied`, and the forward falls back to v1 for that socket and
every later one.

| Message | Kind | Purpose |
| --- | --- | --- |
| `services.v2.open` | request | Connect a stream under a viewer-chosen id; exchange initial windows and frame sizes |
| `services.v2.renew` | request | Renew the lease and name its live streams |
| `service_data` | binary envelope | Up to one frame of raw bytes, a per-direction sequence number, and an optional FIN |
| `services.v2.window` | notification | Grant the sender more credit |
| `services.v2.close` | notification | Stop the stream, with an optional error |

Flow control follows SSH channel windows. Each direction has its own credit.
The receiver advertises a window at open (4 MiB by default) and sends
`services.v2.window` as its local socket drains, once a quarter of the window
has flushed. The sender may have the whole window in flight across many frames
of at most 64 KiB, so per-stream throughput is about window / RTT rather than
one chunk per round trip. The owner pushes service output as it arrives; no one
polls. Data beyond the granted window, a sequence gap, data after FIN, a frame
larger than the agreed frame size, or a frame without binary data closes the
stream.

Data frames are not JSON. A `service_data` envelope uses the transport's binary
envelope frame, the one turn attachments use for `blob_chunk`: the `PWRBLOB1`
magic, a 4-byte header length, the envelope as JSON without `data`, then the
bytes raw. The header is about 300 bytes per frame of up to 64 KiB, and tunnel
bytes are never base64 encoded or parsed. Gateways decode and re-encode each
frame, so the router only accepts and relays `service_data` from a connection
that grants `service_forward_v2`; a build that predates it decodes the frame to
nothing, and no stream opens through it in the first place.

Each side bounds its receive memory: granted but unflushed bytes across all
streams stay within one budget (32 MiB by default). A stream that cannot reach
its window waits in line and is topped up in turn as others drain. Backpressure
comes only from these windows, local socket writes, and transport capacity:
data frames wait for the WebSocket to drain below its high-water mark, and
credit and close frames never wait. There is no timer or rate cap. Instead a
per-peer scheduler sends one frame per ready stream in turn and yields to the
event loop after each, so control traffic interleaves with bulk transfers.

The viewer names the stream, so frames that race the open result still land.
Frames are one-way and arrive in order on the same path; a FIN followed by
`close` without an error still flushes the receiver's pending writes, and any
other `close` resets the stream. The owner reaps streams that neither carry
frames nor appear in a renewal for 30 seconds, and closes every stream with its
reason when a lease is released or forwarding is disabled.

## Links on the iPhone

The iPhone app speaks PWF3 CONNECT over unary calls and feeds. It has no TCP
lane, and `services.v1.*` belongs to the older protocol, so it cannot hold a
forward itself. CONNECT v8 adds one method, `connect.link`, that carries the
connections of one page ([specification](../rfc/pwragent-federation-protocol-v3.md)).
The gateway acts as the viewer for the phone (`connect-links.ts`):

- For its own thread it makes the `declare_link` checks, takes a lease, and
  connects to the port.
- For another computer's thread it sends `services.v1.declare_link` to that owner
  and uses the desktop forwarder. That owner's Allow port forwarding decides, and
  its refusal reaches the phone in the same words.

The phone needs send access. It may have two links open, each with eight live
connections. Both sides pause a stream that the other cannot drain. The gateway
releases the lease when the page closes, the phone disconnects or is revoked, or
45 seconds pass without a request. **Ports** shows the lease as **iPhone**.

On the phone, a listener on `127.0.0.1` takes the server's own port when it can,
and a separate web view without stored data loads the page through it. The
bundled client numbers a connection when the page first sends on it, because
WebKit opens spare ones and uses them in any order. The title names the computer
only while the page comes from that listener, and any other site by its host.

## Familiar port-forwarding terminology

The UI uses **Ports**, **Forward Port**, **Stop Forwarding**, and **Open in Browser**,
following the terminology of the [VS Code Ports workflow](https://code.visualstudio.com/docs/remote/ssh#_forwarding-a-port-creating-ssh-tunnel).
A forwarded row names its local address. An advertisement is a separate
step and opens no listener; the agent tool names retain that distinction.
This is terminology and workflow alignment, not VS Code protocol interoperability.
Unlike VS Code’s optional restored forwards and configurable local port, v1 always
requires a fresh user action. It takes the service's port when free, or assigns one. It provides
no public URL or Microsoft dev-tunnel visibility modes.

## Browser and other protocols

The tunnel is byte-transparent TCP. HTTP Upgrade/WebSockets and relative-path
HMR work without parsing or header rewriting. HTTPS is TLS pass-through: the
application terminates TLS and its certificate must match the local URL; PwrAgent
does not issue certificates or disable validation. Raw TCP is supported, UDP and
Unix sockets are not. Raw TCP has no browser Open action.

The browser sees `127.0.0.1:<local-port>`, or `localhost` when a link says so and
the port did not change. Host, Origin, cookies, redirects,
absolute asset URLs, and CORS rules are unchanged bytes. Apps must accept/configure
that origin; hardcoded owner ports/hostnames and HMR URLs are not automatically
rewritten. Secure cookies still require HTTPS; domain cookies for the owner's
hostname will not become local cookies. Localhost cookies are not port-isolated.
Use benign development data and separate browser profiles when isolation matters.
Local listeners are reachable by local processes, as with other loopback dev
servers; they are not a local multi-user authorization boundary.

## Verification and applicability

Unit/integration coverage will drive real loopback HTTP and WebSocket fixtures
through owner/viewer services and authenticated Federation routing, including a
gateway hop, blocked endpoints, wrong peer/thread, expiry/removal, half-close,
limits, cancellation, backpressure and disconnect. UI tests use contrived data.
Cross-machine validation may use only existing enrolled peers, never public CI
runners; report separately if an existing peer cannot run the branch.

Mobile can reuse discovery and permission concepts. A mobile viewer needs a
platform-specific loopback listener and foreground lifetime support; otherwise
it can display declarations without offering Connect. No cloud/public URL is
implied, and mobile implementation is not a day-one dependency.


## Implementation and reproduction

Implemented in `federation-services.ts` (owner),
`federation-service-forwarder.ts` (viewer), the existing Federation tool catalog,
`ipc/federation-services.ts`, and `ThreadServices.tsx`. The runtime's local
identity supplies the owner; a remote window keeps its selected thread's source
instance rather than using the viewer's host. Window-scoped watch IDs prevent an
in-flight Connect from creating a listener after navigation or window teardown.
Inventory polling re-registers the same watch idempotently: a runtime restart
restores discovery in mounted viewers, but never reconnects their forwards.
Thread checks use complete provider inventory rather than the navigation cache.
Lookup failures preserve advertisements and leases until their normal expiry;
confirmed absence or archival revokes them.

Start the checked-in fake-data HTTP/WebSocket demo on the owning instance:

```sh
pnpm --filter @pwragent/desktop exec node scripts/federation-service-demo.mjs 3000
```

It serves only inline invented data, never files, and updates a WebSocket counter
every second. Alternatively use an app bound to `127.0.0.1` or `::1`. Ask its
thread to call the normal tool:

```json
{"port":3000,"name":"Development preview","protocol":"http","ttlSeconds":3600}
```

That is `advertise_service` input. `list_services` takes `{}`;
`remove_service` takes `{"serviceId":"<returned-id>"}`. From a compatible
remote desktop, first enable **Allow port forwarding** on the owner. Select the
thread, open **Ports**, and click the port to forward and open it, or choose
**Forward Port** in the row's menu to forward it alone. **Stop Forwarding** closes
only this viewer’s forward. **Remove Advertisement** withdraws the declaration for
every viewer. A local owner opens the port as it is, without a redundant tunnel.
Open is available only for HTTP(S). Closing the window disconnects its forwards. Removal revokes all viewers.

**Ports** is a button in the thread header, or a tab in the sidebar once the
operator chooses **Move to sidebar** (`[ui] thread_ports_dock`). It is never in both,
and never on a new thread. It appears when the thread has a declaration or a server
that is not short-lived, and stays until the operator leaves the thread. The badge
counts servers, not ports: a process with two ports is one row. A live forward, in
either direction, fills the badge.

The inventory response carries the owner permission (`forwarding`), so a blocked
owner's rows are read-only under one notice. On the owner, the response also names
peers that hold a lease (`inbound`, from in-memory lease state), and the row reads
**In use by** them. When this machine blocks forwarding, a notice links to
Federation settings. A thread without services returns before permissions or peers
are read.

Use these repository-root verification commands with disposable fixture state:

```sh
pnpm test apps/desktop/src/main/__tests__/federation-services.test.ts apps/desktop/src/main/__tests__/federation-services-transport.test.ts
pnpm test apps/desktop/src/renderer/src/features/federation/__tests__/ThreadPorts.test.tsx
pnpm test:desktop-e2e e2e/federation-services.spec.ts
```

The last command is a headed desktop test and must run through the repository's
PwrSuiteLab workflow on macOS. It uses a real authenticated in-process gateway,
real HTTP and WebSocket fixture, real Electron preload/IPC/runtime and renderer,
and writes `services-available.png` / `services-connected.png` under test results.
All thread and app contents are contrived. Fixtures enroll ephemeral identities
in private loopback test state only; they never join the operator's federation.

Observed automated coverage includes direct and relayed HTTP, unchanged Host,
Origin and Set-Cookie headers, WS messages, IPv6 literal loopback, TLS pass-through
with successful explicit CA trust and failed ordinary untrusted-cert validation,
TCP half-close, a 512 KiB upload/download alongside control RPCs, wrong origin,
missing capability, wrong peer and thread, frame limits, peer stream limits,
expiry, removal, refused/stopped target, late lease cancellation, listener closure,
window scoping, tool context validation, and explicit UI actions. The signed
transport test uses two Noise-encrypted clients through a third gateway and
checks that diagnostics contain no HTTP/WS body bytes.

### Measured throughput

`federation-services-throughput.test.ts` measures the forwarder, RPC endpoint,
routers, and owner in process, optionally with an artificial round trip, and
through a real gateway with two Noise-encrypted clients. It is skipped unless
`PWRAGENT_SERVICE_TUNNEL_BENCH=1`. On an 8-vCPU Linux sandbox, one TCP stream
of random bytes unless marked text, one direction:

| Path | v1 | v2 |
| --- | --- | --- |
| In process, no delay | 3.9 MiB/s | 1,270–1,320 MiB/s at 0.8 ms CPU per MiB |
| In process, 20 / 50 / 200 ms RTT | 0.70 / 0.30 / 0.078 MiB/s | 184–191 / 78 / 15–20 MiB/s |
| Real gateway, Noise and brotli | 3.9 MiB/s at 121 ms CPU per MiB | 97–123 MiB/s at 9–11 ms CPU per MiB |
| Real gateway, Noise without brotli | 3.9 MiB/s at 110 ms CPU per MiB | 145–162 MiB/s at 6–8 ms CPU per MiB |
| Real gateway, Noise and brotli, text | | 61–90 MiB/s at 12–22 ms CPU per MiB |

The gateway rows run owner, gateway, and viewer in one process, so each MiB
pays framing and Noise on two hops. With base64 inside JSON notifications the
same v2 windows reached 38 MiB/s with brotli and 62–72 MiB/s without: JSON and
base64 cost about 6 ms of CPU per MiB to encode and decode, where the binary frame costs
0.4–0.8 ms. In process the link has no bandwidth limit, so compressing text
(to about 0.15 of its size) only costs CPU here; on a slower link it sends
about a seventh of the bytes. Before brotli compresses a frame of 32 KiB or
more it compresses the frame's last 4 KiB, and skips the rest when that sample
does not shrink, which cut brotli's share of main-thread time for random data
from 22% to 9–12%.

### Deliberate v1 limits

- One quantum per direction per RPC; round-trip latency limits throughput. The
  owner globally schedules one exchange at least 4 ms apart (approximately
  4 MiB/s of raw data per direction), with 32 owner streams, 8 streams per
  authenticated peer, 64 leases, 16 leases per peer, 16 local forwards, and
  64 advertisements. Socket write stalls time out after 10 seconds. Independent
  directional credits keep a stalled writer from preventing opposite-direction
  progress. This does not replace global Federation scheduling for other traffic.
- Leases last 30 seconds and renew every 10 seconds; inactive owner streams reap
  after 30 seconds without exchange. Idle healthy WebSockets remain usable.
  Advertisements reap every second; thread availability is rechecked at most
  every 10 seconds. Viewer inventory refreshes every 3 seconds. Silent link loss
  therefore has bounded cleanup rather than an instantaneous disconnect signal.
- No OS process identity verification: a different process reusing the same port
  during an advertisement's lifetime is indistinguishable. No service restart
  replay, URL/header rewriting, public URL, UDP, automatic local port selection
  matching the owner, or certificate issuance.
- Known Federation listener ports are rejected. A discovered server is listed,
  never forwarded, until an operator asks for it. Local processes can access an active local listener. Application
  authentication and browser-origin protections still belong to the app.
- All enrolled peers share the same operator trust domain. Service names and
  descriptions are visible to trusted viewers of the thread; never put secrets
  there. Per-user roles and thread ACLs are a future Federation-level dependency.
- Live cross-machine validation requires compatible builds on owner, viewer,
  and relay. The existing enrolled peers inspected during development did not
  advertise `service_forward_v1`; no live peer was restarted, reenrolled, or
  given wider network access to make that test pass.


The local validation run passed 171 tests across the service, signed transport,
Federation runtime, tools, and renderer suites. The initial headed lab request
was refused with `e2e_display_busy`; no UI screenshot or live cross-machine pass
is claimed by those tests. The subsequent lab status also reported less than
0.5 GB of guest free space. The checked-in headed repro remains available when
the shared lab can stage and run it.
