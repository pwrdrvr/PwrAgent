# Upstream MCP over Streamable HTTP

The desktop and headless owner share the connection gateway. For a remote URL,
the gateway sends `server/discover` on the first connection with
[2026-07-28 metadata and headers](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http).
The Settings URL probe uses the same discovery code. The local command
[switch](mcp-stdio-connections.md#opt-in-discovery-and-events) applies only to
stdio. IPC, hosted GitHub, Boat and the bundled relays keep their existing
transport selection.

## Selecting a protocol

- A compatible discovery result selects one POST per operation. There is
  no session ID, background GET, event resumption or session DELETE.
- A response from an older endpoint, such as a missing-session HTTP 400
  or a JSON-RPC unknown-method reply over HTTP 200 or 422, selects
  the SDK's `initialize` handshake. This uses the original discovery
  deadline, endpoint and credential resolver. Legacy session management,
  server requests and notifications stay with the SDK.
- An unsupported-version error can select an explicitly advertised common
  older version. A modern protocol error with no common version, a header
  mismatch, a missing capability or a modern HTTP 404 with `-32601` stops
  discovery. Settings distinguishes these rejections from a network
  failure. An authentication challenge stays in the existing auth path.
  Throttling and server errors never trigger a legacy retry.
- Discovery is the only operation that can select another transport. A
  failed tool call, an interrupted stream or an invalid result cannot
  cause the transport to replay a call.

## Dispatch and isolation

`mcp-modern-transport.ts` adapts modern discovery, tools, result validation,
Skills and explicit Events reads to the existing SDK and bridge. It serves
the same downstream handshake as the stdio adapter. A server advertising
Events adds `pwragent_events_list` and `pwragent_events_poll`. No reads
start until a caller asks for one. This client does not advertise support
for subscriptions or multi-round input requests.

`mcp-modern-http.ts` sends each request through the connection's normal
static-header or OAuth path. Credentials remain scoped to the configured
origin. User headers cannot override the computed protocol, routing or
content headers. A redirect that would change a routed POST to a GET is
rejected. The normal connection selection, backend context grants,
tool policy, approval revision and timeout checks still apply.

The gateway builds `Mcp-Method` and `Mcp-Name` from the request. A server
can also use [`x-mcp-header`](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#x-mcp-header)
to mirror specific argument values into `Mcp-Param-*` headers visible to
HTTP intermediaries. A malformed annotation excludes only that definition.
`mcp-http-routing.ts` compiles literal property paths with shared prefixes.
The gateway checks them against the approved definition before dispatch.
Changed routes or a server's `HeaderMismatch` evict the cached selection.
The caller must search again to see the current definition before retrying.

When HTTP listings overlap, only the latest read can return new pages
and publish their routes. A partial refresh keeps earlier routes for tools
on pages it has yet to reach. The final page retires removed tools.
OAuth renewal invalidates private routes and any cached catalog containing
a private page, even before its TTL expires. Omitted cache scope defaults
to private. A fully public listing can survive renewal within the same
connection and grant.

`mcp-http-response.ts` reads JSON or server-sent events incrementally. A
POST owns its reply. Only the tool call's own progress token can reach
its handler. Each response, including intermediate frames, has a 10 MiB budget.
Receipt of a final reply closes the reader even if the server keeps the
connection open. Cancellation aborts only the matching POST. Closing the
client cancels all outstanding requests.

## Verification

The `mcp-modern-http`, `mcp-modern-http-native` and `mcp-http-routing` desktop-main suites exercise
the gateway, protocol selection, authentication, redirects, catalog
changes, result and progress isolation, and cancellation. The
`mcp-modern-stdio` suite covers the shared SDK adaptation and local
command fallback.
