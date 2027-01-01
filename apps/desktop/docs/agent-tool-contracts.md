# Agent Tool Contract Guidance

Moved from [apps/desktop/src/main/agent-tools/AGENTS.md](../src/main/agent-tools/AGENTS.md),
which keeps a summary and says when to read this document. Relative links
were updated for this location.

PwrAgent dynamic tools are service contracts for existing Agent turns. Treat
the advertised namespace, name, input schema, argument semantics, and response
shape as backwards-compatible API surfaces.

- Do not add a new required input field to an existing dynamic tool. Existing
  threads may call the tool using the schema they were given before the update.
- Do not remove a response field that an existing Agent turn may read. Additive
  response fields are preferred when exposing new state.
- Do not change the meaning of an existing field. Introduce a new field or a
  new tool when semantics need to diverge.
- Do not reorder ordinal parameters if a tool accepts array or tuple-like input.
- Keep compatibility facades for renamed tools or namespaces. Mark them
  `advertise: false` when they should remain callable for old turns but should
  not be shown to new turns.
- Envelope metadata such as `threadId`, `turnId`, and `callId` may be forwarded
  through `AgentToolCallContext`, but must not become required tool input.

## Thread-bound MCP

The existing loopback HTTP and stdio endpoints support both `initialize` and
[MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning).
Clients using 2026-07-28 can start with `server/discover` or call a method
directly. Include `io.modelcontextprotocol/protocolVersion` and
`io.modelcontextprotocol/clientCapabilities` in `params._meta` on every request.
Keep the existing registration and Codex `threadId` checks. A tool call still
requires a single active turn and the caller's normal permissions.

For [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http),
POST one request with matching `MCP-Protocol-Version` and `Mcp-Method` headers.
Mirror the tool name or resource URI in `Mcp-Name` for `tools/call` or
`resources/read`. The stdio relay supplies these headers itself. The server
returns private, zero-TTL catalogs because the authorized tools and bundled
Skills can change between requests. When discovery offers the Skills extension,
use `skills/list` or `skills/get` for the manifest and `resources/read` for bytes.

Seven mutations require a stable call ID for admission or receipts. They are
`create_instance_thread`, `handoff_task`, `move_thread_workspace`, `research_assign`,
`research_start`, `research_update` and `start_review`.

- **2026-07-28** allows JSON-RPC IDs to be reused after a reply. For retry
  deduplication on these mutations, give each operation a unique nonblank string
  of up to 256 Unicode code points in
  `params._meta["com.pwrdrvr.pwragent/idempotencyKey"]` or the tool's top-level
  `idempotencyKey` argument. Clients that only control the arguments can use the
  field advertised by `tools/list`. For example, a `handoff_task` arguments
  object can be
  `{"task":"Inspect the mobile layout","idempotencyKey":"mobile-layout-1"}`.
  Put the key alongside `instanceId` and `projectKey` for `create_instance_thread`
  or alongside `target` for `start_review`. For calls through
  `call_pwragent_tool`, put the argument inside the target's `arguments` object.
  If both forms are present, their values must match. The server removes the
  argument before authorizing and dispatching the target tool. Clients that omit
  the optional key still pass schema validation and receive a fresh call ID
  without retry deduplication; malformed or conflicting keys are still rejected.
  Retry with the same arguments and key on the same registration, thread and
  turn. A new request ID is fine. Choose a new key for each independent call,
  even when its arguments are identical. There is no MCP session header.
  For `create_instance_thread`, the sending handler binds the operation to
  the normalized launch arguments and caller attribution before routing.
  Changing the prompt or destination on a retry returns `invalid_arguments`.
  After dispatch, even a lost reply retains that binding in memory for 24 hours
  for a local launch or seven days for a remote command. Changing a thread's
  display title does not change its identity. Matching retries still require
  permission, including a live grant for phone requests.
  The metadata key is optional for `send_message_to_thread`, which does not
  expose the argument. If operator policy
  redirects the message to a To-do card, a keyed retry updates the same open card.
  Each unkeyed send is independent. Direct delivery has no deduplication
  guarantee.
- **Earlier MCP versions** use the negotiated `Mcp-Session-Id` on HTTP or the
  existing stdio session. Reuse that session and the original JSON-RPC ID
  within the same turn to preserve the call identity.
- **Codex dynamic tools** supply their own call IDs.

### Codex Code Mode retries

The 256-character retry rule applies only to the seven mutations listed above.
For those tools, check `tools/list` for `idempotencyKey` and pass it alongside
the other arguments in the single object that Code Mode forwards. Use the
tool names returned by tool search, including any connector prefix.

```js
const child = { task: "Check the parser tests", idempotencyKey: "parser-check-1" };
await tools.handoff_task(child);
// If the reply was lost in this turn, retry with the same child object.

await tools.start_review({
  target: { type: "uncommittedChanges" },
  idempotencyKey: "parser-review-1",
});
```

Code Mode does not forward a second metadata argument. An `_meta` property
inside the tool input fails schema validation. The Codex MCP server removes
only `idempotencyKey` before checking permissions and validating the operation.
It uses the same receipt identity as the envelope key. If both are present,
they must match exactly. Keep the tool, arguments, registration, thread and
turn unchanged on retry. A new key does not override tool-specific limits
such as one managed review per turn.

Other tools define their own use of `idempotencyKey`. For example,
`resource_checkout_status` looks up an existing receipt using the original
request's `resourceId` and `idempotencyKey`. Checkout keys are limited to
160 characters.

## Frozen Legacy Dynamic Namespaces

Codex persists dynamic tool definitions when a thread is created. PwrAgent
replaces the parent catalog before later turns only when the runtime advertises
the negotiated `dynamicToolsResumeField` capability. Older clients retain their
persisted definitions. Returning a new schema from search does not register an
unknown native tool on those clients.

- New threads receive only the unified `pwragent` dynamic namespace. Add new
  tools there through the agent-tool catalog so both dynamic-tool and MCP
  dispatch expose the same contract.
- Deprecated namespaces are compatibility-only for threads that already have
  their definitions persisted. They are never advertised to new threads and
  cannot discover additive tool changes.
- Keep the deprecated `pwragent_task_monitors` namespace frozen at its historical
  operations: `create_monitor_delegation`, `inject_progress`, and
  `complete_monitoring`. Do not add new operations or schemas to it; retain only
  the dispatch needed for those existing threads.

Native checkout search intersects current policy with the declarations for the
turn. A pre-upgrade capability list omitted checkout names, so a frozen thread
with such a list can still discover the historical checkout operations,
including cleanup, subject to live policy. It cannot discover publication.
New records mark checkout coverage explicitly, even for an empty catalog.
For a Codex-initiated continuation, search uses the last known declarations
for that thread in this process. Without a record, it omits checkout tools.

When checkout access expands, a Codex thread with fixed native declarations
can receive the missing capability over a thread-bound owner MCP registration.
Its scope covers checkout tools and, only for a messaging Agent already
eligible for the placement bridge, the existing placement tools. Listing
and dispatch both enforce that scope. The original transport stays fixed.
The owner compares the last MCP listing with current policy before requesting
an idle session reload. Existing registrations check policy on every call.

## Live MCP Gateway Tools

- `search_mcp_tools` and `call_mcp_tool` are fixed contracts. External tool names
  are arguments to the invocation tool, never dynamically invented host names.
- Resolve selection from the trusted calling thread on every operation. Never
  accept a thread, profile, endpoint URL, or credential from tool arguments.
- Keep source-specific approval, current-schema validation and cancellation in
  the shared gateway service. Do not cache approval for the generic wrapper.
- Preserve exact search schemas with authenticated Token Miser delivery. Do not
  exempt arbitrary upstream output by tool name or marker text alone.
- Attribute the existing invocation to its original connection and tool. Do not
  emit a duplicate tool event or add per-call persistence for discovery.

## Assigned tasks and lineage

`assigned_agent_dispatch` uses the same owner queue as a workflow step with
`target: { agent: "lead" }`. Each successful call returns a backend, thread,
turn and answer. Keep the turn ID when linking back to work on a singleton.
Several unrelated dispatches can share a thread.

`task_lineage_get` reads the calling thread. An optional `turnId` narrows the
root to that turn. The owner never accepts a replacement thread or backend.
The desktop can also show the caller path and recent turns on the local
machine. Caller breadcrumbs contribute no tasks or spend to a focused view.

The default display budget is 100 tasks. `limit` accepts integers from 1 to
1,000. Failed and running tasks take priority, and connecting branches can
exceed the display budget. `truncated` means the response omits rows.
`partial` means the ledger lacks a price or cannot attribute a charge.
Both flags are independent. Counts and integer microdollar totals cover
the full selected scope. A run summary counts the tasks attributed to
that run within this scope. Its costs already contribute to the tree total.

## Turn input source

`get_current_turn_input_source` takes no arguments and returns one `source`
value for the calling turn. The owner assigns `desktop` or `federation` at
composer admission and recognizes `messaging` from the inbound route.
`automation` and `agent` describe continuations and other non-operator work.
Combined inputs with different known sources return `mixed`. Missing evidence
returns `unknown`, including a combined input with an unattributed member.
Federated agent and automation claims require a sender thread attributed to the
authenticated peer. Federated messaging claims use the authorized messaging route.
Steering an active turn leaves its starting source intact.

The tool describes the sending surface and conveys no physical presence or
permission. It returns no peer, actor, or conversation identifiers. The owner
tracks the source in memory for a running turn. Queued prompts keep admission
source in their queue entry and any existing restart checkpoint.
Codex threads with a fixed older catalog receive the tool when the runtime can
refresh their catalog or when a new thread receives the current catalog.

## Script tools

`script_sdk({})` lists live operations for the calling Agent. The owner checks
advertisement and authorization again for each invocation. A detail lookup
such as `script_sdk({tool: "get_ci_job"})` returns the registered input schema,
required capability, output information and effective caller mode. Unknown
and denied lookups both return `available: false`. Looking up a name never
executes that operation.

Discovery resolves a read-only permission snapshot for one request. A retained
actor on a peer requires one bounded projection from the messaging owner.
After the reply, the SDK checks the active turn, Agent designation, current
mode and messaging actor before returning definitions. If the owner cannot
provide a projection, the SDK omits those tools. Catalog queries do
not record denials for tools the caller did not invoke. A real call checks
the current grants again, including argument-specific restrictions.

Pass `tools` to request a standalone TypeScript declaration for up to 16
exact names. For example, request `["get_forge_status", "prompt_template_preview",
"decisions_invoke", "handoff_task", "get_thread_status"]`. The returned
`definitions` text exports `ScriptContext` for author tooling. Input bounds and
patterns remain runtime checks. The script worker takes JavaScript with no
imports. Use `script_test` with mocks, then `script_upsert` to publish source
and its capabilities without editing the checkout.

- Declare owner operations by exact name in `capabilities.tools`. Use
  `ctx.tools.NAME(args)` or `ctx.tools.call(name, args)`. The prompt preview
  result includes `text`, `missing` and `errors`.
- `decisions_list` is a discovery operation. Use a returned `decisionId`
  with `ctx.decisions.invoke` or `invokeBatch`. For inline definitions use
  `ctx.decisions.classify({definition, inputs})`. All three invoke through
  `decisions_invoke` with the separate `decisions: true` capability.
- `routing_rule_test` previews a route. `agentPrompt: true` allows one bounded
  `ctx.agent.prompt` text answer. Neither creates a child. Raw
  `ctx.agent.start` calls `handoff_task` and a new call can start another
  child. Check for `redirectedToTodo` before using a thread handle.
- Declare `scripts: true` to call `ctx.scripts.run({slug, revision, input})`.
  Use the SHA-256 revision returned by `script_get`. The nested QuickJS run
  records its parent run ID. It may use only Forge reads declared by both
  scripts and authorized at execution. It cannot write cursors, delegate or
  spend on inference. The tree shares eight nested calls and cancellation.
- For a durable delegation declare `workflow_task_start`, `workflow_task_get`
  and `workflow_task_cancel` in tools. Use
  `ctx.tools.workflow_task_start({stepId:"review", task:"Review PR 7", timeoutMs:60000})`.
  The owner checks the handoff grant and waits for the exact turn using
  Continue After. Check `status` before reading `output`. A redirect returns
  `redirectedToTodo` and a to-do ID without a child. Set
  `waitForCompletion:false` to return a handle after admission. Pass
  `{taskId}` to get or cancel. The caller's Agent thread owns the handle.
  Within a single Agent turn the same step ID and request reuse one task.
  A new turn starts a separate run.
- In graphs use `agent_turn` with the same optional wait flag. Workflow
  scripts cannot delegate. The engine identifies each action by run, step,
  one-based iteration and zero-based item position. It writes a claim
  before dispatch, joins a known turn on recovery and reuses journaled
  success or failure. Journaled inline turns opt into persistent worker
  sessions. On recovery the owner reads up to 32 pages of 100 entries in
  view-only mode to find the exact answer. If it cannot verify the outcome
  or dispatch may have reached a worker without an admission receipt,
  inspect the worker before starting new work. An unknown
  outcome never authorizes automatic resubmission. Cancel a detached task
  separately from its workflow. Only successful completion credits a
  detached worker. An interrupt request cannot undo effects the worker
  already performed. Duplicate graph result files are removed after their
  consuming checkpoint commits. Standalone answers remain available for
  same-turn replay.
- Discover a connected tool as the Agent with `search_mcp_tools`. Declare
  both `call_mcp_tool` and `mcp__<connectionId>__<toolName>` in the manifest.
  The second entry is a grant only. For each tool add one object to
  `capabilities.connectorGrants` containing `connectionId`, `toolName` and
  `schemaRevision`. Use the search result's **`scriptSchemaRevision`** in
  that last field. Pass the same three fields and `arguments` to
  `ctx.tools.call_mcp_tool`. A restricted role must allow both tool entries
  and script execution. The manifest can only narrow those permissions.
- `script_get` reads the verified manifest. Workflow connector calls require
  an exact script revision pin. `workflow_setup` and the desktop Setup tab
  show pinned tools and Agent selection without connecting to the server.
  Child nodes use `slug@version/node`. Inspection marks partial results
  when a child is missing or the search exceeds eight levels, 32 graph
  versions or 128 pinned nodes. Deselecting the connection revokes it for
  the thread. Re-selecting it still requires
  the same schema, role and approval. Review any changed definition, then
  publish a new script revision and update the workflow pin.
- Start the workflow via `workflow_trigger` in a live Agent turn. Desktop
  Run, timers and event delivery cannot supply that authority. A fresh
  Agent turn after restart can use the same pin. The gateway validates
  the current session and asks for approval under the current policy.
  A missing or stale grant returns `CAPABILITY_DENIED` before dispatch.
  Direct unpinned legacy scripts can still supply the current session's
  `schemaRevision`. Ordinary gateway calls continue to require that value.
  Fixture calls enforce the same pin requirement as `script_run` without
  contacting a connector. Changing approval preferences or defaults for new
  threads preserves the pin. Changing the target or tool definition does not.
