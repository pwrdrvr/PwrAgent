# One Factory project on several machines

Read this before changing Factory placement, enrolment, availability, project budgets, dispatch between machines or work for outside contributors. For the peer read and step protocol, see [Factory over Federation](federation-factory-architecture.md).

## Who decides what

| Question | Decided by | Where |
| --- | --- | --- |
| May other instances manage this machine's Factory? | The machine's own operator, once per machine | `[factory.enrollment]`, `factory-fleet-owner.ts` |
| Which machines share the project, with which grants and daily budget? | Any manager that the owners enrolled | `[[factory.fleet]]`, joined by revision |
| Which machine starts new work? | One coordinator per repository, by epoch | `[[factory.refinery]]`, `factory-refinery.ts` |
| Does this machine accept new work now? | The machine itself | `[factory.availability]`, `factory-availability.ts` |
| May a turn run on this worktree? | The worktree's owner, at every step | `factory-launch-authority.ts` |

A manager can only ask. The owner applies the intersection of the shared grants and its own enrolment, and reports each missing grant with a reason. An enrolment names its managers, grants and spending limit. It reuses model costs that its operator already confirmed for another project on the same machine. Spending limits, decision calls and automatic low-risk merging are not shared grants: the first two come from the enrolment and budget share, and the last stays with the operator of each machine.

`factory_federation_v3` adds `backend.readFactoryPeerStatus` (`thread_navigation`), `backend.dispatchFactoryPeerThread` and `backend.configureFactoryPeer` (both `turn_control`). Contained callers are denied all three.

## Rules

1. **Matching.** A project is one canonical `repositoryKey`. Each owner uses its own registered checkout and never a path from the caller.
2. **Reach.** Every known peer is shown as `ready`, `disconnected`, `stale`, `denied`, `unsupported` or `no_checkout`. Reach says whether the peer answers. Availability says whether it accepts work.
3. **Placement.** `selectFactoryPlacementHost` drops machines that fail isolation, membership, availability or capacity. It ranks the rest by free memory and load. Instances with the same `machineId` count once. Every refusal has a block reason, and an operator can pin a machine or take work over.
4. **Members.** New ordinary work goes only to enrolled members. Machines leave a project together: if one of them does not answer, nothing changes until it does or the operator removes it anyway. A machine that already holds an item's thread may finish it.
5. **Delivery.** The sender stores an intent before it sends, and the receiver stores a receipt before it starts. A lost answer is settled with the same key. The item waits as `dispatch_unconfirmed` until then.
6. **Handover.** Work holders record which machine has an item's thread. They can only make a coordinator wait. They never start work. A record is withdrawn only by the coordinator that made it, after proof that the item never started there. A coordinator that runs the item later takes the record over.
7. **Budget.** The coordinator divides the daily budget into shares. A machine without a share holds paid work. A raise waits until every other machine has confirmed its lower share. Money already spent is never divided again.
8. **Absent machines.** An offline machine with known project threads keeps the branches and pull requests those threads had when last seen, whether or not it belongs to a shared project. Local work on those branches or pull requests waits; owner-local setup, routing previews and work on other branches continue. An offline thread without an identifiable machine, or a connected peer whose inventory is denied, timed out or incomplete, still leaves ownership unconfirmed.
9. **Outside work.** An issue or pull request whose author is not a repository owner, member or collaborator (or not in the configured owner logins) goes only to an isolated Outpost. Without one it is held. Its text is fenced in prompts and gives no authority. Outposts receive no workflow, budget or merge authority. Enrolment and shared workflows can be changed only by an operator, not by an Agent.
10. **Merges.** Only the coordinator decides a merge.

PR Late does not go through placement. Each owner runs it on its own branches, also while the coordinator is offline.

## Known limits

- **Setup.** Enrolment needs one project with confirmed costs on that machine. Nobody receives a share until every peer known to have the repository has answered once.
- **Budget.**
  - Days are UTC, so clock differences matter around midnight.
  - Shares are equal. A small budget can fall below one turn's maximum, which is shown as a hold. A lower owner limit is not given to the others.
  - Spending by another checkout on the first day is reported but not deducted.
  - Each machine reports the cost that its own caps compare. See [daily cost](#daily-cost).
  - A member that ends its enrolment stops raises until it is removed from the project. Removing an unreachable member accepts that it may still spend its share until it reconnects or the day ends.
- **Handover.**
  - Read-only runs may repeat.
  - A coordinator does not know about a placement made while it was disconnected until it hears from a machine that does.
  - If the app stops between starting a local thread and saving the item, that thread is not linked to the item.
  - Receipts and work holders are kept for 90 days.
- **Moved checkouts.** A machine keeps the managed checkout it first chose. If that folder is gone and spent nothing that UTC day, the next change to the project's workflow, or removing the machine and adding it back, picks another checkout there.
- **Absent machines.** A branch that an absent member created after it was last seen is unknown to the others. Publication then relies on a leased push and on reusing an existing pull request.
- **Older versions.** Peers without v3 cannot settle a lost answer. A machine that never enrolled relies on the `turn_control` grant alone and does not itself refuse a Factory dispatch.
- **Conditions.** A metered connection is detected only for an iPhone hotspot. Set it by hand for other hotspots. Headless hosts report no battery.
- **Outside work in projects that are not shared.** The Outpost requirement stays a project setting that is off by default. The prompt fence always applies.
- **Trusting an outside issue.** A shared project has no switch for this. An operator reads the issue and creates their own.

## Tests

[`factory-fleet-journey.integration.test.ts`](../apps/desktop/src/main/__tests__/factory-fleet-journey.integration.test.ts) runs the full journey on an M4, an M2, an M5 and an Outpost. Each has its own database, `config.toml` and checkout. They are connected by the real Federation router, grants and request validation. Agent backends, GitHub, machine load and the clock are stand-ins. The PR Late case uses real Git worktrees and signed commits. See the [verification map](../apps/desktop/docs/factory-verification.md#shared-projects).

## Daily cost

`readOwnerFactoryCost` ([factory-cost.ts](../apps/desktop/src/main/factory/factory-cost.ts)) is the only reading of what Factory has used for a project in a UTC day. Autopilot's cap, the launch ledger, setup readback, fleet reports, the title bar and the policy panel all use it. Do not add a second total.

- **Counted.** Launch charges reserved that day, at their final amount or in full while no final charge is confirmed. The list price of turns on threads that Factory started (`run.threads`), by the day the turn started. Dated costs that a run reports, such as review triage.
- **Never counted.** A linked thread (`run.linkedThread`). It is an operator's own work, and its lifetime list price appears only as a labeled estimate.
- **Once each.** Several runs can share a thread, and the ledger can hold a turn on a thread that Autopilot also uses. A thread's own usage wins over the costs its runs report, which count only when it has none. The ledger's charge pays only for turns that start after it was reserved, on its own day or within five minutes of it, so a reservation always takes its whole amount from what is left.
- **Derived, not stored.** The cost is computed from dated records on each read. Do not store a running total on a run. Versions up to 1.6.43 did, and an imported PR brought its thread's whole history into the day it was imported. The stored `spendUsd` of those runs is ignored.
- **Limit.** The lowest of Project setup, the repository's `autopilot.daily_spend_usd`, this machine's `daily_spend_usd` and the fleet share applies. Without a repository or machine value, PwrAgent's $60 default applies, so $500 in Project setup alone still stops at $60. The settings are read again at each use, and the repository's value is the newest policy read.
- **Refusals and holds.** A refused reservation reserves nothing and carries the amounts it compared (`FactoryDailyLimitReached.refusal`). `factoryDailyLimitRefusalReason` writes them into the hold note: what was needed, what was left, the limit and its source, then the advice. A workflow run keeps `FACTORY_RUN_NOTE_MAX_LENGTH` characters of a note, so write a reason to fit it instead of letting the store cut it. A hold note names the step that was refused. New commits or a newer base can return the plan to an earlier step while the hold lasts, so show the held step and the next step separately (`factoryLocalHold`, `disposeLocalThread`).
- **A hold against the current budget.** The note is evidence of the moment it was refused. Never show its amounts, limit or advice as current. `factoryBudgetHold` ([factory-budget-hold.ts](../packages/shared/src/factory-budget-hold.ts)) compares the hold with the owner's live budget and setup, and gives the text for the Queue, the drawer, `read_factory_state`, the phone and voice. The refusal follows as dated history. A higher limit never ends a hold: it ends at 00:00 UTC or with **Resume for this thread** on the owner, which only clears it and lets every limit, grant and approval be checked again. Resume is not offered for an excluded thread, a paused project or a merged branch. The Queue shows the short `headline`, which leads with whether the budget has room. A budget read before the refusal, on another UTC day or for a peer's branch is unknown, not current. An operator's pause is not a budget hold and keeps its own words.
- **Turns.** `factoryBudgetOutlook` divides the day for setup and queue readback: charged, held, left, what the next coding turn reserves, the whole turns that still fit and when the day resets. It reads the same cost and limits as the cap and admits nothing. A held amount is never shown as a charge, and it is released only when a final charge is confirmed.
- **Subscription unlimited coding (opt-in).** An operator may explicitly enable `codingBudgetMode: "unlimited"` (`coding_budget_mode = "unlimited"` in `config.toml`) for a project whose coding roles (investigation, review, repair, and any configured fallback) all run on verified, fixed-tier coding subscriptions without active paid overages, when no explicit repository, machine, or fleet daily dollar limit is set. Codex and Claude need a usage reading with quota remaining in the shared windows and any applicable model windows. Claude also needs a verified extra usage reading. A running turn can still use paid credits if the provider allows them. Eligible subscription coding turns bypass the Factory dollar cap (including PwrAgent’s $60 default) without requiring an invented per-turn dollar maximum. Metered calls (Jev, OpenAI Decisions), non-subscription accounts, paid fallbacks, paid overages, paused/zero spending states, and non-dollar daily ceilings (`threadsPerProjectDay`, `turnsPerThreadDay`, `decisionsPerThreadDay`) still apply; changing models, accounts, or plans invalidates the confirmation, and adding an explicit repository, machine, or fleet cap immediately holds unlimited coding dispatch. The option is reversible by switching back to capped mode and confirming a per-turn maximum.
