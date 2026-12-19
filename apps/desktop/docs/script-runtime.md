# Script runtime

The owner installs script tools in the unified PwrAgent catalog for Agent threads. The production path starts in `ScriptService` and uses the same catalog, caller identity, and per-call permission handler as MCP. The owner reads the first workspace root from the thread. Threads without a directory get a private cursor scope.

## Authoring contract

`script_upsert` takes `slug`, `source`, and optional manifest fields. Pass `scope: "agent"` to publish privately. Unscoped upsert and deletion remain profile operations and require unrestricted Full Access. The owner computes the version and SHA-256 digest. Each source exports one default function taking the frozen `ScriptContext` from `@pwragent/shared/scripts`. The module subset has no imports. Await every call. Input schemas must have an object root. A return value with `status: "no_op"` completes quietly and still counts toward automation run limits.

```js
export default async function(ctx) {
  const { todos } = await ctx.tools.list_todos({ status: "open" });
  const count = todos.length;
  if (await ctx.kv.get("count") === count) return { status: "no_op" };
  await ctx.kv.set("count", count);
  return { count };
}
```

This example requires `{"tools":["list_todos"],"kv":true}`. Test it with `script_test` using `mockTools: { list_todos: { todos: [] } }`. A test accepts a slug or inline source and capabilities. The fixture has empty, disposable KV. Missing stubs fail the call. `mockDecisions` maps decision IDs or `classify` to responses. `mockPrompt` supplies the optional agent answer.

The host delegates single and bulk calls to `decisions_invoke`. For multiple questions and datasets pass `{ definition: { provider, questions }, inputs }` to `ctx.decisions.classify`. File and background options are excluded. The optional agent helper accepts one prompt per run. Only backends with tool-free structured generation are eligible. The host checks the requested project, runs the helper in isolation and bounds returned UTF-8 bytes by the requested token count. Provider generation may exceed the returned-answer budget.

## Persistence and dispatch

The profile database owns manifests. Each profile has immutable source files under `script-revisions/`. Legacy manifests can still read verified `scripts/<slug>.mjs` files under the root. An existing unmanaged file cannot be replaced by registration. A repository file under `.pwragent/scripts/` can declare metadata in a single leading line such as `// @pwragent {"capabilities":{"kv":true}}`. Discovery reads files without executing them. Select a [scope](../../../docs/script-registry.md) when more than one source matches.

`DesktopAutomationService.create` accepts a top-level `executionMode: "script"`, `scriptSlug` and `scriptInput`. An empty task prompt is sufficient. An optional `scriptScope` selects the source. The owner pins the resolved scope and manifest digest. A changed script requires an explicit update with its slug or scope. The scheduler claims a lane and applies the configured gate before it selects the runner. Submission returns the admitted run while that lane remains claimed. Completion publishes a run update and passes the redacted result to configured output actions. SQLite stores only receipt metadata. A quiet completion suppresses the result.

With the KV capability, `await ctx.kv.digest(value)` returns the SHA-256 hex digest of the JSON serialization, including field order. It uses one script call and stores nothing. The PR preflight stores a digest per target URL and a separate digest for the unfiltered query. The CI classifier remembers the latest successful attempt per decision ID.

One transaction commits the last value of each changed key with the run summary and prunes history to 100 entries per project and slug. The built-in stale to-do sweeper also scopes its cursor and history by Agent thread because each thread owns its own cards. Failed and timed-out runs drop staged changes. Tool effects already accepted by other services cannot be rolled back. The direct caller receives redacted logs and results. History stores counts, duration, status and identity only. Zero frontier cost excludes any separately metered decisions and downstream work started by tools.

## Declared actions and object methods

A managed publication can opt into service dispatch with a `services` manifest.
The service contract replaces the ordinary script entry point for live calls.
Leave the top-level input schema empty. The owner validates each method's
arguments and returned value with the bounded decision schema validator.
Use object inputs and object or string outputs. KV and nested scripts are
unavailable to service scripts. A stateless action receives `{action,args}`
as `ctx.input` and returns `{value}`.

```json
{
  "services": {
    "objectVersion": 1,
    "actions": [{
      "name": "add",
      "expose": ["mcp", "workflow", "api"],
      "inputSchema": { "type": "object", "properties": { "delta": { "type": "integer" } }, "required": ["delta"], "additionalProperties": false },
      "outputSchema": { "type": "object", "properties": { "count": { "type": "integer" } }, "required": ["count"] }
    }]
  }
}
```

```js
export default function(ctx) {
  const { action, object, args } = ctx.input;
  if (action === "$migrate") return { state: { count: object.state.count ?? 0 } };
  const count = (object.state.count ?? 0) + args.delta;
  return { value: { count }, state: { count } };
}
```

Omit `expose` for owner-only calls. The owner still checks the Agent and role.
For MCP, `script_action_list` takes a slug and managed scope. Supply the
returned revision, slug, scope, action name, args and optional key to
`script_action_call`. A pinned workflow script node supplies the same
`{action,args,key?}` in its input. The workflow receives the value directly.
Migration and invocation share one workflow inference allowance. A skipped
prompt template suppresses the step and leaves the stored version and state
unchanged. A migration keeps its own receipt but earns no extra turn credit.
Regular script tools, connector grants, quarantine and workflow spend checks
apply on these paths. A changed or retired head invalidates the pin.

With `objectVersion`, each method needs a key. Keys belong to one Agent,
workspace, managed scope and slug. The first call receives empty state.
On a version increase, the owner first dispatches `$migrate` with the old
`object.version`, old state and target `args.version`. Return `{state}`.
A downgrade fails. The owner commits state and receipts together only after
successful validation, preserving the previous state on failure. Each call
can supply up to 32,000 bytes of arguments and return up to 32 KiB of state.
Keep state free of credentials. Runner redaction applies to state and values.
Calls queue per key within the owner. A second owner sharing the profile
receives a busy error during an active lease. External tool effects already
accepted before a failure cannot be undone.

Local endpoint creation requires the action's `api` exposure plus an explicit
owner request for an unrestricted Full Access Agent. Each bearer authorizes
one revision, action and optional object key. Send only the args object as
JSON via POST to the returned IPv4 loopback URL. The owner supplies the
binding and returns `{value}`. The token is returned once on creation or
rotation. Only its digest persists. Rotation, disablement, deletion,
publication replacement, retirement and object destruction revoke the prior
token. After restart the owner binds the stored port if available. A bind
failure leaves that listener unavailable.
