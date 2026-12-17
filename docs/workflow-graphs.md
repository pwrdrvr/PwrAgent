# Workflow graphs

The workflow catalog is separate from Factory's existing presets. It runs on the owner of an Agent thread. Publishing, patching, triggering, retrying and cancelling require Full Access. The owner rechecks the caller before each action. Tool calls still need permission for the underlying tool.

## Author a graph

Use `workflow_list` and `workflow_get` to inspect the starters. Copy a starter under a new ID and slug at version 1. Check the graph with `workflow_validate`, then pass the same `{ graph }` to `workflow_upsert`. Each update must supply the next version. To replace one node, pass `{ slug, version, node }` to `workflow_patch_node` with the current version and the complete replacement node. A stale edit fails.

A graph starts at its first node. Every port has one edge to another node or a named exit. The entry cannot be a destination. Each node must be reachable and have a path to an exit.

```json
{
  "id": "check-delivery",
  "slug": "check-delivery",
  "version": 1,
  "inputs": { "url": "string" },
  "limits": { "maxIterations": 2, "maxStepsPerRun": 12 },
  "nodes": [
    { "id": "ci", "type": "wait", "when": "ci_passed", "prUrl": "$input.url", "timeoutMs": 3600000 },
    { "id": "ask", "type": "approval", "message": "Accept this delivery?", "timeoutMs": 3600000 }
  ],
  "edges": [
    { "from": "ci", "port": "ok", "to": "ask" },
    { "from": "ask", "port": "approved", "exit": "accepted" },
    { "from": "ask", "port": "rejected", "exit": "rejected" }
  ]
}
```

### Setup and triggers

A definition can declare a `setup` object. Keys name durable parameters. Each field
has a label and a type. String limits count characters, number and integer limits
are inclusive, and choice options are distinct strings. Reference types
`agentRef`, `scriptRef` and `apiKeyRef` carry opaque identifiers only. Neither
setup nor a graph grants Git access or resolves credentials. Keep credentials out
of definitions, setup and trigger payloads.

```json
{
  "setup": {
    "enabled": { "type": "boolean", "label": "Inspect changes", "default": false },
    "limit": { "type": "integer", "label": "Batch size", "required": true, "min": 1, "max": 30 },
    "lane": { "type": "choice", "label": "Lane", "choices": ["fast", "deep"], "default": "fast" }
  }
}
```

Use `$setup.limit` in an argument or template variable and `setup.enabled` in a
match path. The root checkpoint freezes effective parameters and run inputs.
Retries reuse them. Nested workflow frames use their own pinned defaults. Map
parent setup into a child’s declared inputs through `args`.

`workflow_setup` accepts `slug`, definition `version` and `action`. Read first,
then include the returned setup `revision` on edits. The revision belongs to
the profile, backend, thread ID and workflow slug. Renaming an Agent keeps its
private setup. The owner checks the current Agent designation and Full Access
on setup reads, writes and dispatch. The desktop uses the same service in
Automations → Workflows.

| Action | Effect |
| --- | --- |
| read | Returns schema, overrides, effective values, missing fields, revision history, binding and availability. |
| validate, preview | Apply proposed `values` by key without writing. A null value removes an override. |
| patch | Commit validated values at the latest definition version. Missing required fields block the write. |
| bind | Replace the single automatic binding. Set `enabled` to false to pause. |
| reset | Clear overrides and remove the binding. |

For a schedule, pass `binding: {kind: "schedule", enabled: true, schedule: {kind: "interval", every: 15, unit: "minutes"}, input: {...}}`.
The existing automation scheduler also supports weekly and weekday schedules.
The owner coalesces missed windows and advances the due time with the first
run checkpoint. For a one-shot local completion use `{kind: "turn_completed",
turnId, enabled: true, input: {...}}`. Only successful events observed in this
Agent while its owner is online qualify. Duplicate observers compete for the
same admission. A new definition cannot silently change a bound graph. Pause
the earlier binding or replace it explicitly.

Use `workflow_versions` to list versions and `workflow_copy` with `slug`,
`version`, `newSlug` and `newId` to publish an independent copy. Script nodes
may include `pin: {revision, scope, version, sourceHash}` using the SHA-256
revision from `script_get`. Only revision is required in a pin. Owners without
pin support reject pinned dispatch. The setup response reports that capability.

### Run inputs

Call `workflow_trigger` with `{ slug, version, input }`. Omitting the version selects the latest. Inputs are required and typed as string, number, boolean, object or array. In action arguments and template variables, a whole string such as `$input.url`, `$nodes.review.findings` or `$item.id` substitutes a value. Paths use own properties and decimal array indexes. The latest successful visit supplies each node's output.

| Node | Behavior and ports |
| --- | --- |
| script | Runs a registered BB-2 slug with args. Scripts declaring decisions or agent prompts are refused. Success and no-op use ok. |
| tool | Calls a named owner tool with args. The managed start_review action takes a base branch and queues behind active work. Supply prUrl, headSha and baseRefName together for a pinned PR review. An empty findings list requires an explicit correct verdict. Success uses ok. |
| decision | Pass a registered decisionId or name and input or inputs in args. The result path selects one of the listed ports. For example, answers.0.choice selects a single classification and state selects a batch outcome. |
| match | Compare path to a literal value with eq, ne, lt, lte, gt or gte. Ports are true and false. Missing fields fail the step. |
| foreach | Resolve items from a path and apply action to at most 256 elements with concurrency 1 through 16. Join in input order. Each success carries port and value. Failure policy fail drains all workers then fails the step. Policy collect emits failed markers and takes partial if any failed, otherwise ok. |
| agent_turn | Render a saved template with vars, then run a headless turn using backend, model, reasoningEffort and role. The workflow caller tag goes through turn routing. Completion uses ok. |
| wait | Use ci_passed, ci_failed or pr_merged for an attached PR, turn_completed with a pinned turnId, or timer with delayMs. The owner evaluates Continue After evidence on registration, restart and relevant events. With workspaceHead enabled, ci_passed requires a clean matching checkout and returns prUrl, headSha and baseRefName. Pin those fields on a later wait to confirm the same target. Success uses ok. |
| approval | Requests an operator decision with approved and rejected ports. Missing or cancelled decisions fail closed. Setting authority to factory also requires the local Factory lease and project grant before and after approval. |
| sub_workflow | Pin slug and version and pass args as inputs. The ok output includes the child's exit. No more than eight frames can be active. Recursive calls fail. |

## Limits and recovery

The engine counts each closing edge on the active path against maxIterations. The run step budget includes each fan-out item and child step. Parent deadlines bound child deadlines. A fan-out reserves its entire cost before dispatch. Cost is accounted in integer microdollars using $0.001 per decision input, the declared costUsd reservation per agent turn, and zero for other nodes. The optional maxCostUsd stops dispatch above this accounting budget. Provider charges can differ from reservations.

Use `workflow_runs` for this thread's last 100 runs or pass a runId for its last 100 step summaries. Pass the runId to `workflow_cancel` to interrupt a live run. On restart, the owner reattaches waits and asks again for unresolved approvals with the original deadline. It fails an interrupted action whose effect is uncertain. `workflow_retry` starts at entry with the original graph version and inputs. Check earlier effects before retrying.

Profile files under `workflow-graphs/` hold definitions, inputs, outputs and checkpoint data. SQLite holds version pointers, run summaries and step metadata. Superseded node outputs and child payloads are removed after the replacement checkpoint commits. If a checkpoint is unreadable, recovery marks that run failed and continues with other runs. Treat the files as private project data.

## Starter prerequisites

- **pr-ready-to-merge** takes prUrl for an attached GitHub.com PR in a local workspace supported by managed PR review. It requires a clean, pushed branch with a known base and a project BB-2 script called workflow-verify. Register that script to invoke your targeted test or model-based test tool and throw on failure. After a repair, CI must pass on the local head before another review. After a clean review it checks the same head and base again against the attachment, checkout and CI before returning ready_to_merge. It never merges.
- **ci-red-triage-and-fix** takes a numeric runId and jobId and a decisionId. The registered decision must accept the bounded job log and return a first choice of flake or bug. A flake uses the forge rerun tool without an agent turn.
- **factory-issue-delivery** takes issue text and an existing PR URL. It gates work on Factory authority and operator approval, runs a builder and the PR preparation graph, then waits for the merge.
