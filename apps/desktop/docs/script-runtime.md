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
