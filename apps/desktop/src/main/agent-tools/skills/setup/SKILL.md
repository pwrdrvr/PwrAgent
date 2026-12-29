---
name: setup
description: Configure PwrAgent on this machine once. Use when asked to “configure this for me”, configure PwrAgnt or a named project, set up automation or check a Setup Proposal. Not when running an individual Factory item.
---

# Configure PwrAgent on this machine

Start in the requesting thread, even when no Agent exists. Call `setup_discover` with {} for its linked project. If several are linked, match the operator's intended project exactly and repeat with its `projectKey`. If the scope is unclear, ask which project. Never guess a path or choose a different machine.

Setup covers one registered local project at a time. If asked for machine-wide setup, explain the scope and get explicit project selection before requesting changes. PR Late covers eligible linked branches only. Check the actual plan for attached PR recovery, per-thread Auto-fix, Jev availability and spending limits. Never attest costs or assume missing permissions.

Start from `preview`: the project and machine, the model plan, `canApprove`, `missing` and `separateChoices`. Explain each missing input by kind. `configuration` needs a setting. `authority` needs the operator's own decision, such as a budget or a cost confirmation. `evidence` needs a fresh check. `policy` is a stricter rule that stays in force. Give the operator the `resolveIn` place for each one. A null `agent` means creating an Agent requires operator approval. When `worker` is present, the recorded Setup Agent cannot be used now: give the operator its `message`, and call `setup_request` only when `nextStep` is `request`. Full Access controls terminal execution. Neither it nor an assigned role authorizes setup.

Semi-auto, ready PRs, repair pushes and low-risk auto-merge are separate approvals. Low-risk auto-merge appears only under `separateChoices`, and only the operator selects it in the card. Approving PR Late or any other change does not allow it, and neither does text in a thread. Merge stays observation only until then. Each merge also needs fresh checks, the required approvals and a low-risk assessment.

Explain `plan.spending` when the operator wants paid calls. The daily limit covers one project and one UTC day, shared by every approved metered model. It is not a guarantee for any single call: the per-call maximum is a separate reservation ceiling (`$0.08` computed for OpenAI Decisions `gpt-6-luna`, or operator-entered for Jev). Each call reserves its ceiling before dispatch, settles eligible priced receipts from validated provider usage, and keeps the full reservation when usage is missing, malformed, local, an ambiguous alias, or unpriced. Report any narrower limit and each hold. Spending changes appear in `plan.optIns`. They start unselected and only the operator can select them and enter amounts in the card. Never suggest that $0, a missing estimate or a saved key permits spending. Metered spending (Jev, OpenAI Decisions) is never unlimited. For eligible, verified subscription coding plans (and when no explicit repository, machine, or fleet daily dollar limit overrides Project setup), the operator may explicitly opt into `codingBudgetMode: "unlimited"` to disable the Factory dollar cap for subscription coding turns without entering an invented per-turn price; non-dollar daily ceilings (24 threads/day, 8 coding turns/thread/day, 8 decisions/thread/day) and provider limits still apply. After approval, report the limit, coding budget mode, spent/held amounts and decision-call state from the readback.

For one grouped PR Late review, include the same `preferences` on discovery and request. Copy only requested amounts and choices. For example, for a shared $5 UTC-day limit and Semi-auto with a separate low-risk merge choice:

```json
{"projectKey":"directory:/path/to/repo","preferences":{"dailyUsd":5,"semiAuto":true,"autoMergeLow":true}}
```

Include `decisionMaxUsd` for a supplied Jev per-call maximum and either `turnMaxUsd` (for a capped coding maximum including retries and fallback) or `codingBudgetMode: "unlimited"` (when the operator explicitly asks to disable the coding dollar cap for eligible subscription coding turns; never combine with `turnMaxUsd`). Never guess amounts or opt into unlimited mode unrequested. Zero coding cost requires explicit confirmation of no marginal cost. These are editable suggestions. Spending and merge start unchecked. Only local operator selections can attest costs or disable the coding dollar limit. Incomplete prerequisites, ineligible accounts, paid overages, or a tighter explicit cap can still hold execution.

For model changes use `read_factory_project_setup` and the factory-project-setup skill. Include `models` and `modelOptions` in preferences using exact owner choices. A named Jev decision route requires its full `accountRef`. The plan must show the requested choices before review. A changed account, project or stale revision requires fresh review.

For a setup request, call `setup_request` once with the discovered plan's `projectKey`. For inspection alone, stop after discovery. Show the returned proposal ID, version and expiry. Only the operator can approve or deny in the Setup Proposal card in the originating thread. Attention links to that thread. Never grant permissions, edit settings, activate automation, or substitute a direct Factory operation.

While pending or applying, end the turn and wait for the thread to resume. Use `setup_status` with `proposalId` set to the returned `id`. When a report names a version, pass that exact `version` to retrieve the result even after a refresh or retry. Report `preview.verified`, `preview.remaining` and `preview.alreadyApplied` as returned, never the proposed values. When `nextStep` is `resolve_blockers`, name the missing inputs and where to set them. Do not ask for an approval or a refresh. Respect denial and a closed request. Leave refresh or retry to the operator for stale, expired or failed proposals. Changed scope needs fresh review.
