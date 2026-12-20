# Factory script and graph contracts

The owner registers stock scripts and graphs alongside user definitions. Scripts are single-run workers. Graphs own step checkpoints, cancellation, cost reservations and transitions. The owner keeps the lease and publication authority for automatic conflict resolution. A graph cannot create a checkout or acquire push permission by naming a merge tool.

The [verification map](factory-verification.md) links each script and graph contract to its owner, renderer and native desktop checks.

## Developing a script

Use `script_sdk` to enumerate callable names, then `script_sdk({tool})` for the current schema. Declare exact names in `capabilities.tools`. A declaration only narrows access. The owner checks the caller, tool policy, automation profile and connector scope at runtime. Test a script with `script_test` and fixture replies before publishing through `script_upsert`.

The public TypeScript interface is `ScriptContext` in `packages/shared/src/scripts.ts`. Script source is JavaScript with a single exported function. This example needs `routing_rule_test`, `prompt_template_render`, `handoff_task` and `get_thread_status`.

```js
export default async function(ctx) {
  const selection = { selector: "project-review", role: "reviewer" };
  const preview = await ctx.agent.select({ ...selection, stepKind: "handoff" });
  if (preview.diagnostics.length) throw Error("Review the routing rules");
  const child = await ctx.agent.start({
    ...selection, template: "review-patch", vars: { number: ctx.input.number },
    workspaceMode: "new_worktree",
  });
  return { child, status: await ctx.agent.status(child) };
}
```

The status read is a snapshot. A child runs independently. Use the platform dependency tools for durable continuations. A handoff's `continueAfter` governs when the child starts. It does not make the parent wait. A bounded `ctx.agent.prompt` is a data-only inference with no child, inherited conversation or execution tools. Choose literal `task` or `prompt`, or pass `template` and `vars`. The owner derives project and input provenance. Named routing rules match selector, provenance, requested backend, model and role. The script and workflow callers use the same router as the rule editor.

Use `ctx.decisions.available()`, `invoke`, `invokeBatch` or `classify` with the decisions capability. A registered decision and a Markdown prompt are distinct definitions. `ctx.prompts` calls the same list, get, preview, render, upsert and delete tools as an Agent. A global personal stock override wins across projects. Deleting that override restores the stock template. A repository cannot replace a stock template. `ctx.embeddings.embed` requires an authorized embedding MCP tool and its current connection ID, schema revision, tool name and arguments.

## Forge event adapters

The desktop and MCP use the same owner for definitions, setup, validation and run history. In Automations → Workflows, select a local Full Access Agent and use a stock template directly or copy it to edit the graph. Copies begin at version 1 with no inherited activation. Setup belongs to the selected Agent. An Agent needs its own grants for each referenced tool, connector and project.

| Forge event | Template | Inputs supplied by the owner | Outcome |
| --- | --- | --- | --- |
| merge-conflict | pr-merge-conflict-resolution | prKey, headSha, baseRefName, baseSha | Lease-protected rebase or escalation |
| ci-failure | pr-ci-failure | number, headSha | Current failures, repair risk and comparison with recent base builds |
| pr-review | pr-review-screen | number, kind, commentId | Screened category or withheld |
| pr-merged | pr-merged-continuation | number, continuation from setup | Advisory proposal after a verified merge, or no action |

For chat-driven setup, inspect `workflow_list`, `workflow_get`, `workflow_setup` with `action: "read"` and `routing_rule_list`. To edit the graph, use `workflow_copy` with a fresh ID and slug, then `workflow_patch_node` for a single node or `workflow_upsert` for structural changes. Publishing a version leaves the prior binding active until explicitly replaced. Preview the new graph with the revision returned by setup and then send the same arguments with `action: "bind"`. Read back the saved revision. This example assumes a new copy whose setup revision is zero.

```json
{
  "slug": "team-ci",
  "version": 1,
  "action": "preview",
  "revision": 0,
  "values": { "template": "team.review", "selector": "team/ci" },
  "binding": {
    "kind": "forge",
    "enabled": true,
    "event": "ci-failure",
    "scope": "except",
    "projects": ["/work/archive"],
    "input": {}
  }
}
```

When declaring setup fields in a custom graph, use a string with `format: "prompt"` for a saved prompt name or `format: "selector"` for a routing selector. Preview and bind validate the same name syntax as the runtime. To check availability and routing for a particular Agent and project, use `prompt_template_preview` and `routing_rule_test`.

Use the exact directory paths reported by the project list. A profile can have one default per event, either `all` with an empty project list or `except` with exclusions. An `only` binding wins on the listed projects. Competing bindings at the same priority are rejected. A binding supplies static input only. The owner supplies declared event fields and rechecks the selection at admission. To pause a binding, read its current revision and bind with `enabled: false`. For a new version, setup carries matching saved keys forward on explicit upgrade. Supply a patch to change values or `null` to restore a field default.

Background polling and a primary PR attachment are required. CI and merge repair also require Auto-fix PR on the owning thread and project eligibility. A bound CI triage replaces the automatic repair wake for that head. A base match cannot clear a check, trigger a retry or authorize a push. Only a live merge-conflict binding can enable a graph with owner-only merge stages. Only PR review events supply `commentId`, and only merged PR bindings accept `continuation` as an event input. It defers CI from the conflicting head and keeps checkout, lease checks and publication in the owner. If the rebase fails the owner can escalate to the PR thread. A verified push queues a receipt without waking it.

`pr-event-watch` is a separate scheduled script for an individual PR. Avoid overlapping scheduled and native triggers. Native feedback collection reads bounded pages and passes identifiers to the screen. The script fetches the comment in its own scope. Every author goes through screening. Only closed categories can reach a thread. The lookup window covers ten pages per source, up to 200 conversation comments or reviews and 100 discussions with the first 20 comments per discussion. GitLab approvals without a stable ID are excluded.

The scheduled watcher and CI evidence script read up to ten check pages of 20 entries each. An invalid continuation or an eleventh page fails the read and preserves the watcher cursor. CI comparison samples twelve runs per branch and up to three failed runs with two jobs each. The owner shares recent branch history and job details across worktrees. To use another build system, replace the evidence node on a copy. An adapter can use an authorized Jenkins connector through `ctx.tools.call_mcp_tool`. Return `{active:false}` for stale evidence. Otherwise supply `{active:true, repository, branch, current, baseline}`. Each sample has `sampled`, `failed` and bounded `signatures` with job, step and message. Keep credentials and raw logs out of definitions. Pin each replacement to the revision from `script_get`.

## Execution and recovery

Workflow scripts wait in arrival order when all eight script workers are busy. Cancelling a step also cancels its wait. Forge worker turns hold a background provider slot on the selected backend until the turn ends.

A graph script defaults to deterministic execution. An explicit `inference: "bounded"` requires a pinned revision and reserves $0.10 for at most one data-only helper or single decision. Use native graph actions for agent turns or batched decisions. Reservations limit admission. The ledger reports measured usage when available. The run inspector distinguishes the requested selector and model from the actual routed model.

`workflow_runs` returns recent summaries. A specific run ID adds step history and, for merged PRs, the advisory proposal. Request the proposal from the Agent that ran the workflow. When a different thread owns the PR, its receipt links to that Agent. The owner can queue up to two receipts per accepted non-compact turn within a rolling 5,000-byte budget per thread per five minutes. Withheld feedback stays silent.

`workflow_retry` defaults to `from: "entry"` and can repeat prior effects. When `failedStepRetry` is available, use `from: "failed_step"` to preserve completed steps, the original graph versions, setup, and the remaining run budget. The owner rejects uncertain effects and retries of owner-only merge stages. Inspect the run and live PR state before taking manual action.
