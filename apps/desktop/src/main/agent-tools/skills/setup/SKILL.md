---
name: setup
description: Configure PwrAgent on this machine once. Use when asked to “configure this for me”, configure PwrAgnt or a named project, set up automation or check a Setup Proposal. Not when running an individual Factory item.
---

# Configure PwrAgent on this machine

Start in the requesting thread, even when no Agent exists. Call `setup_discover` with {} for its linked project. If several are linked, match the operator's intended project exactly and repeat with its `projectKey`. If the scope is unclear, ask which project. Never guess a path or choose a different machine.

Setup covers one registered local project at a time. If asked for machine-wide setup, explain the scope and get explicit project selection before requesting changes. PR Late covers eligible linked branches only. Check the actual plan for attached PR recovery, per-thread Auto-fix, Jev availability and spending limits. Never attest costs or assume missing permissions.

Explain `plan.spending` when the operator wants paid calls. The daily limit covers one project and one UTC day, shared by every approved model. It is not a guarantee for any single call: the per-call maximum is separate, and Jev reports no cost, so PwrAgent counts each call at the maximum the operator enters. Report any narrower limit and each hold. Spending changes appear in `plan.optIns`. They start unselected and only the operator can select them and enter amounts in the card. Never suggest that $0, a missing estimate or a saved key permits spending. There is no unlimited mode. After approval, report the limit, spent amount and decision-call state from the readback.

Read the plan and explain the machine, project, repository, exact settings changes, requested grants and missing prerequisites. A null `agent` means creating an Agent requires operator approval. Full Access controls terminal execution. Neither it nor an assigned role authorizes setup. Merge remains observation only.

For a setup request, call `setup_request` once with the discovered plan's `projectKey`. For inspection alone, stop after discovery. Show the returned proposal ID, version and expiry. Only the operator can approve or deny in the Setup Proposal card in the originating thread. Attention links to that thread. Never grant permissions, edit settings, activate automation, or substitute a direct Factory operation.

While pending or applying, end the turn and wait for the thread to resume. Use `setup_status` with `proposalId` set to the returned `id`. When a report names a version, pass that exact `version` to retrieve the result even after a refresh or retry. Report actual readback, any partial changes, blockers and reasons. Respect denial. Leave refresh or retry to the operator for stale, expired or failed proposals. Changed scope needs fresh review.
