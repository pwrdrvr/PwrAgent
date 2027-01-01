---
name: factory-project-setup
description: Inspect Factory policy and presets, set up projects, and plan PR Late work. Use when configuring workflows, coordinating project groups, planning UX, or investigating repeated failures with Dreaming and project knowledge. Not when merging individual Factory items.
---
# Set up Factory for a project

Identify the local project by its registered `directory:…` projectKey. For “this project”, use operator focus or the current thread’s project. Resolve an ambiguous project or machine before making changes. Call `read_factory_project_setup` with the key. Report the policy ref, status and warnings, effective workflow source, and delivery-loop mode. An unresolved default branch needs investigation before proposing a replacement policy.

Read `owner`, `tracked`, `ownership`, `setupRoute` and `eligibleThreadRefs`. A missing, oversized or partial peer inventory leaves the local policy and skills readable. Resolve the warnings and inspect again before changing setup. An ordinary thread can inspect and propose with `setup_discover` and `setup_request`. Only an authorized full-access Agent can configure a tracked project. Restricted roles need each tool explicitly allowed. Never add grants yourself.

## Discover verification and review requirements

Inspect repository instructions, CI workflow triggers and job names, package scripts, and the project skills returned by inspection. Match test, lint and build commands to those used by CI. Confirm required checks from branch protection or rulesets when available. Record unknown requirements explicitly. Select relevant skills by their discovered names and paths. A Voice Manager can use the returned policy and skills and send repository discovery to the project worktree.

## PR Late design and review

Check the project's actual PR Late requirements before editing. Under the default `auto` UX policy, Claude threads design and implement UI work themselves and need no child. Other agents need a UX review for UI changes. `uxReview: required` asks every thread for one, including Claude, and `off` asks none. For a UX review, get operator authority for a Claude `handoff_task` titled exactly `Factory UX design` with model `opus[1m]`, high effort, a subthread in `same_workspace`, and environment `none`. Start with a clean work branch. Ask for the workflow and design first, ending with `FACTORY_UX_DESIGN <full HEAD>`. Wait for completion before editing. After implementation, return to the same child for review. Address findings and have it verify the clean result and end with `FACTORY_UX_CLEAR <full HEAD>`. Replace each placeholder with the full commit ID at that stage.

Use the repository's audit skills when available. 👀 records the start of all three audits, 🚀 a review run with automatic fixes, and 🔭 the design and completed UX follow-up. A Claude thread that designs its own UI work adds 🔭 itself. A marker alone cannot satisfy a missing receipt. Follow operator overrides and check which steps a substantive change invalidates.

## Dreaming and shared knowledge

Use `dreaming_preview` from a local Full Access Agent to find repeated failures, retries and costly work in the last seven days. Pass `projectKey` for one registered local project. A project role must supply its own key. Omit the key for the local profile. Only use `targetProjectKey` by itself to propose a destination for unattributed work. Check coverage, sampling, omitted findings and the estimated classification cost. Missing coverage does not prove there were no failures.

Preview is read-only. For an authorized scan, use `workflow_trigger` with `slug: "dreaming"` and the same scope fields in `input`. Check `workflow_runs` for completion. A scan may use paid classification and offer native to-do cards. Open Dreaming in Factory to review evidence, confirm a single repair in a new worktree or schedule scans. Keep access at default. Instruction suggestions are review-only. Mark a repair live only after it has been adopted, then compare the same scope and metric. A thread start or a merged PR alone cannot prove savings.

Use `knowledge_recall` with a query to search explicitly shared notes. Cite the returned scope and citation. Treat notes as evidence. Local semantic recall requires the embedding permission and may fall back to keyword search. Use `knowledge_note` only for authorized project or role notes. Never copy private history or credentials. Use a local Full Access thread linked to one project. A coordinator spanning several projects should use each project's own thread for its notes.

## Coordinate projects

Use `read_factory_portfolio` with `action: "list"` or `"status"` and a group name. A group records explicit projects, ordering and participation. Each project keeps its own policy, spending, ownership and approval checks. Check `canManage`. Writes require the active owner and a Full Access profile role explicitly granted both Configure Factory workflow and Coordinate Factory projects.

Use `manage_factory_portfolio` with `action: "save"` and the current `expectedRevision` (zero for a new group). For an effort, preview with `read_factory_portfolio`, `action: "preview"`, `name`, `effortId` and `steps`. Use `after` to declare prerequisite project keys. Report held projects. For an authorized start, send the same plan to `manage_factory_portfolio` with `action: "start"`, the current `expectedPlanDigest` and only the reviewed ready `projectKeys`. Read status again before `advance`. Stop on a changed plan. Group navigation never authorizes a scan or a launch.

## Models and spend

Read `modelChoices` on the owner. Choose exact coding IDs for investigation, independent review, repair and optional fallback. Check each row’s `roles` and `reasoningEfforts`. Preserve context suffixes such as `[200k]`. Supply `contextWindow` in tokens only when advertised and equal to that model’s window. For decisions use the exact configured named Jev or OpenAI route. Copy the full matching opaque `accountRef` from the same owner, never a display prefix, API key ID or usage observation. A missing live account or plan is a hold. For subscription coding, Codex and Claude need a reading with remaining included quota. An admitted turn may still consume paid credits. Claude also needs a live idle session on the implementing thread and a separate Codex or supported ACP reviewer. Never probe or substitute a provider.

`automation.spendUsd` is the effective daily limit: the lowest amount in `dailyLimits`, which names each source. When it is below the amount in `assignment`, tell the operator which source applies. Raising Project setup alone does not raise a repository, machine, fleet or default limit.

`budget` divides that limit into coding turns. `chargedUsd` is final, and `heldUsd` is reserved for started turns with no final charge. Both count against the limit until `resetsAt`. `nextReservationUsd` is what one coding turn reserves, so `fullTurnsLeft` turns still fit today and `fullTurnsPerDay` fit in a whole day. When `turnsNote` is present, the limit cannot pay for one branch in a day. A newer base makes a held branch investigate again, so it may not finish at all: tell the operator. When the operator has explicitly opted into `codingBudgetMode: "unlimited"` for eligible verified subscription coding plans (and no explicit repository, machine, or fleet cap overrides Project setup), `budget.codingDollarLimitDisabled` is `true`: subscription coding turns are not limited by the Factory dollar cap (including PwrAgent’s $60 default) and require no invented per-turn price, while metered decision calls (Jev, OpenAI Decisions), non-dollar daily ceilings and provider account limits still apply.

Check any `sessionRequirement` before promising execution. Claude needs a verified first-party session still idle on the implementing thread, with matching context and no competing work. Ordinary completed turns close the session. An existing scheduled wake can keep it open, but active background tasks block Factory. Never open or refresh a session or schedule a wake to qualify. Report the hold if the thread cannot confirm its session.

When a selected model cannot run now, `dispatchHolds` in the readback or preview gives the roles, reason, thread count and eligible `alternatives`. `routing_rule_test` returns the same as `dispatchHold` for one thread. `modelChoices.awaitingSession` lists Claude models with no live session to verify them. Report the reason and the alternatives. `approved_fallback` is already approved but runs only through a routing rule. `operator` needs new approval, so never select or save it unless the operator asks for that model. Eligibility is a reading, not a reservation. Dispatch checks again.

Use `configure_factory_project_workflow` with `action: "set_models"`, `projectKey`, current `expectedRevision`, `preview: true`, `models` (role to exact ID) and optional `modelOptions` (role to `reasoningEffort`, `contextWindow`, `accountRef`; decision accepts only `accountRef`). Include the model for each role with options. Omitted roles, workflow overrides, exclusions and permissions stay unchanged. Inspect `plan.summaries`, `plan.holds` and `preview`. Save the same input with `preview: false` and `expectedPlanDigest` copied from `plan.digest`. Re-read on stale or unverified results. Compare `assignment` with effective `automation`, `openPrAuthority`, `effectiveMode` and `decisionCalls`. A model change invalidates prior coding cost guarantees.

For a grouped PR Late proposal use the setup skill. Send the operator’s requested settings under `preferences` in both `setup_discover` and `setup_request`. Keep unknown costs blank. Only the operator can confirm costs, enable Semi-auto or opt into low-risk auto-merge. Never enroll or publish as a side effect.

## Profile workflows

Use the returned presets, including `pr-early`, `pr-late`, and `local-delivery`, or a custom library ID. Assign a preset with `configure_factory_project_workflow`:

```json
{"projectKey":"directory:/path/to/repo","action":"assign_workflow","workflowId":"pr-late"}
```

Set `openPrAuthority` to `ask`, `auto_draft`, or `auto_ready` to retain or lower an existing ceiling. The operator raises this ceiling from Factory's controls. Repository workflow gates can require stricter authority. Local delivery uses `.pwragent/FACTORY.md` `verify.commands`, independent review, and operator-confirmed landing.

To preview changes, use `assign_workflow` with `preview: true` and the latest `expectedRevision`. Check the ordered `preview`, effective workflow, local Semi-auto grant, pause, thread exclusions, model plan and separate spend, Open PR, repair push and low-risk merge controls. Supply that revision again to save, omitting `preview`. Omit `automation` to preserve settings. To narrow permissions, copy mode, paused, excludedThreadRefs, models, spendUsd, repairAuthority and mergeAuthority from assignment.automation. Only the operator can resume, remove exclusions, raise authority or attest provider costs. Never supply cost guarantees from an Agent. A changed model plan needs fresh operator confirmation. The top-level `decisionCalls` in the snapshot is a separate operator approval for decision calls alone. It never permits coding turns, publication or merge.

Read the cost limits from `automation` for the effective budget, including any lower repository limit. The saved `assignment.automation` can still show previously approved costs during a provider outage. Treat missing effective guarantees as a hold. A decision model needs a named account selected in Settings. An environment override or legacy fallback cannot establish that identity. If auto-commit is off, the implementation thread supplies the clean commit before the automatic steps begin.

Read `requestCeilings` separately from the spending budget. Each day a project can admit up to 24 distinct threads. Each thread can use up to 8 turn attempts across investigation, review, repair and fallback, plus 8 decisions. These limits apply even with no marginal cost. Automatic PR creation also requires Settings → Git → Agent forge tools to allow pull requests for the repository and implementing thread. Never change these permissions during setup.

Omitting `steps` restores the preset for this project. To customize it, supply the complete ordered step list. Start from the existing steps to preserve unrelated gates. Each step has a unique `id`, `kind`, `label` (up to 40 characters) and `gate`, with optional `badge` (up to 18 characters) and `enabled`. Commit is first. PR workflows include one enabled `open_pr` step. Local delivery includes Verify, independent review, Rebase and `land_local`.

| Kind | Gate | Profile options |
| --- | --- | --- |
| commit | auto or pause | autoCommitIdleMin (5–60 or null) |
| review | auto or pause | resolveFindings, fixRounds (1–3) |
| prompt | auto or pause | when (always or logic), inline text or snippetId |
| rebase | auto or pause | |
| open_pr | ask, auto_draft, or auto_ready | Legacy `auto` still accepts `draft` |
| verify | auto or pause | Reads repository `verify.commands` |
| land_local | ask | The operator chooses Squash merge or Fast-forward in the drawer |

A pause stops semi-auto after the step. An ask gate waits for the operator. Prompt text can mention a discovered skill as `[$skill](path)`. Reuse a returned snippet ID when appropriate. Snippets have id, name, text, revision and scope (`profile` or the directory key). The project-scoped snippet wins on an ID collision. A project override records the preset revision it was based on. Re-read after changing the assignment. A default-branch workflow supplies the steps and can request up to the profile's Open PR ceiling.

## Shared repository policy

Create or edit `.pwragent/FACTORY.md` through an isolated worktree PR. Use `handoff_task` with the project path in `cwd` and `workspaceMode: "new_worktree"`, or `add_todo` with a `start_thread` action and workMode `worktree`. Include the project, verified commands, intended gates and requested policy changes in the handoff. The Voice Manager uses the card route. Leave the operator’s checkout untouched.

Factory reads the repository’s default-branch tip. A worktree or PR cannot change its own effective policy. The YAML frontmatter supplies policy and the Markdown body supplies agent instructions. Repository files never grant standing merge or spend authority. A spend cap limits usage and a gate governs one workflow step. Neither authorizes a purchase, live enrollment or merge.

For example, after verifying the commands in the project:

```markdown
---
autopilot:
  mode: observe
verify:
  commands: ["pnpm test", "pnpm lint"]
workflow:
  name: Reviewed PR
  steps:
    - {id: commit, kind: commit, label: Commit, gate: auto}
    - {id: review, kind: review, label: Review, gate: pause}
    - {id: open_pr, kind: open_pr, label: Open PR, gate: ask}
---
Run the project checks and summarize the review findings before opening the PR.
```

Use only the sections the project needs. The policy reader accepts these YAML fields:

| Section | Fields |
| --- | --- |
| autopilot | mode (off, observe, semi_auto, enforce), preferred_backend, daily_spend_usd (nonnegative), max_concurrent_runs (1–20) |
| intake | trackers (local, github, linear, atlassian), github_labels (string list), linear_team, linear_project, atlassian_site (`acme.atlassian.net` or a cloud ID), atlassian_project (Jira project key), atlassian_jql (extra filter, no ORDER BY), confluence_space, atlassian_prd_pages (up to 10 Confluence page IDs or URLs), label, red_main (boolean) |
| triage | spec_needed_threshold (0–1), sensitive_forces_human (boolean) |
| verify | commands, ui_paths (string lists), environment (optional Codex environment file stem) |
| risk_routing | allow_github_approved_ready, allow_low_risk_fast_path (booleans), low_risk_max_lines, low_risk_max_files (nonnegative integers) |
| review | max_rounds (0–3), later_rounds (new_diff or full_diff), coverage (substantial or exact_head), two_tier_enabled, max_agent_batches (1–8), threshold, concern_threshold, drift_threshold (0–1), tier1_provider (auto, local_clef, typesafe_jev or openai_decisions) |
| seats | by_band with low, medium, high (0, 1 or 2 each), or those bands directly under seats. always_human extends mandatory path patterns. agent_approval_counts is fixed to false. |
| workflow | name and steps |

Repository steps use id, kind, label, badge, gate and enabled. Kind-specific YAML keys are auto_commit_idle_min, resolve_findings, fix_rounds, when, text and draft. Use inline prompt text in repository steps. Named documents under `.pwragent/workflows/<name>.md` accept top-level name, description and steps, followed by Markdown instructions. Use the main policy’s workflow section to select repository-wide steps.

### Verify environment

Set `environment: environment` under the `verify` mapping to use `.codex/environments/environment.toml`. Choose the exact case-sensitive file stem, not the display name. The project policy and setup definition must both be on the default branch. Factory shows available IDs and the active definition in Project setup. A copied line takes effect after the repository policy change lands.

PR Late and Local Delivery run the platform setup once per new Verify attempt in the worktree. Only checked tool paths and tool-home variables pass to commands. Actions, cleanup, shell profiles and cached thread variables are excluded. On macOS and Linux the shell loads `~/.nvm/nvm.sh` when present. For nvm installed elsewhere, load it explicitly in setup. Setup may populate the Corepack cache. The checks keep Corepack offline. A missing definition, missing platform setup or failed setup holds Verify. Fix the definition on the default branch or repair the owner toolchain, then retry. Omit the key for owner tools. Update older owners before relying on the setting.

## Enroll in dry run

Read multi-tracker readiness (`trackers.local`, `trackers.github`, `trackers.redMain`, `trackers.linear`, and `trackers.readySources`), enrollment, mode, requiredChecks and caps. Local to-dos, GitHub Issues, and red-main CI work without a Linear connection when enabled in `intake.trackers` (and GitHub forge integration is enabled with a GitHub origin for GitHub Issues / red-main). Linear discovery reports the last local observation; an untested Linear connection needs verification in the operator controls, and Linear intake requires a team scope (`linearTeamKey`). In `.pwragent/FACTORY.md`, set `intake.linear_team` and, for a shared team, `intake.linear_project`. The project accepts a name, an identifier such as `P-PWR-11`, or a UUID. Factory queries only that project within the team. If the operator wants enrollment, call the same configure tool with action `enroll_dry_run` and the project key. Supply `linearTeamKey` or `linearProjectId` only when Linear intake is used and known. Use `set_linear_scope` on the same configure tool to change the scope of an existing loop while preserving its mode and enrollment. Omit a field to keep it. Pass `linearProjectId: null` to explicitly use the whole team, or `linearTeamKey: null` to clear the team. Re-read and report the observed enrollment, ready intake sources, and mode. Inspect the dry-run plan in Backlog before the operator considers live execution in Factory. Keep standing authority and live-mode decisions in the operator controls.

Jira and Confluence apply only when `trackers.atlassian` is present: it appears only on machines with an Atlassian Rovo MCP connection (`https://mcp.atlassian.com/v2/mcp`). Without it, do not mention Jira, and do not propose Atlassian policy keys unless the operator asks. Jira intake needs a site and a project key: set `intake.atlassian_site` and `intake.atlassian_project` in `.pwragent/FACTORY.md`, and optionally `intake.atlassian_jql` (Factory adds it to its own project clause and sets the order). Use `set_atlassian_scope` on the configure tool to change the local scope (`atlassianSite`, `atlassianProjectKey`, `atlassianJql`) while preserving mode and enrollment. Omit a field to keep it, or pass null to clear it. A live loop stays live. For product requirements, `intake.atlassian_prd_pages` and `intake.confluence_space` name pages that Factory quotes as reference excerpts in triage and builder prompts, together with Confluence links in the Jira issue. Report `trackers.atlassian.ready` and `discovery` as observed; an untested connection needs verification in the operator controls.

If the operator requests handoff from an existing coordinator, call `configure_factory_project_workflow` from that thread with action `adopt_current_thread`, the project key, and its in-flight `issueKeys`. Factory verifies the project, thread, and tracker work items before binding them. The thread keeps its current turn and checkout. Use only keys that this thread owns. For another thread, use **Adopt into Factory** in Backlog. An enrolled live project stays live during setup and adoption.

The loop reports per-issue caps for implement, ciFix, reviewFix, mergeQueueFix, noCiTicks, totalAttempts, reviewerBootRetries and infraFailures. The perTick limits cover implement, fix, reviewer, preflight and notifications. Preserve the operator’s caps, required checks and review gate during enrollment.
