# Factory script and graph contracts

The owner registers stock scripts and graphs alongside user definitions. Scripts are single-run workers. Graphs own step checkpoints, cancellation, cost reservations and transitions. The owner keeps the lease and publication authority for automatic conflict resolution. A graph cannot create a checkout or acquire push permission by naming a merge tool.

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

These are opt-in Agent workflows. A full-access Agent can invoke `workflow_trigger` with the following slugs and inputs. For scheduled detection, bind `pr-event-watch` in Automations with a PR number and one event per binding. Disable overlapping CI Auto-fix or post-merge continuation routes when using the starters alone.

| Event | Graph | Inputs | Outcome |
| --- | --- | --- | --- |
| ci | pr-ci-failure | number, headSha | Current failures, risk and recent base match |
| comment, review, inline | pr-review-screen | number, kind, commentId | Safe category or withheld |
| merged | pr-merged-continuation | number, continuation | Advisory proposal after a verified merge, or no action |

The watcher reads bounded Forge pages. Feedback is screened one changed item per invocation. All authors receive the same safety check. The starter accepts only identifiers at the graph boundary and emits a closed set of categories. It never sends comment text to an executing worker. CI comparison samples twelve runs per branch and up to three failed runs with two jobs each. A five-minute owner cache shares branch history and job details across worktrees. The verdict cache keys on project, repository, signatures, baseline, prompt and inference settings. CI evidence is advisory. A base match cannot clear a check, trigger a retry, or authorize a push.

To adapt CI, copy the graph under a fresh ID and slug and replace its evidence node. An adapter can use an authorized Jenkins MCP tool through `ctx.tools.call_mcp_tool`. Return `{active:false}` for stale evidence. Otherwise supply `{active:true, repository, branch, current, baseline}`. Each sample has `sampled`, `failed` and bounded `signatures` with job, step and message. Do not embed credentials or raw logs in definitions. Pin each replacement to the revision from `script_get`. Republish with `workflow_upsert` or `workflow_patch_node` and point a copy of the watcher at the new slug.

A graph script defaults to deterministic execution. An explicit `inference: "bounded"` requires a pinned revision and reserves $0.10 for at most one data-only helper or single decision. Use native graph actions for agent turns or batched decisions. `workflow_runs` returns recent summaries. A specific run ID adds step history and, for merged PRs, the advisory proposal. Successful stock event summaries queue up to two receipts per accepted non-compact turn within a rolling 5,000-byte budget per thread per five minutes. A failed workflow or withheld comment never launches an automatic follow-up.
