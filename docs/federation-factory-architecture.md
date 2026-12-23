# Federated Factory Architecture

This document specifies how PwrAgent **Factory** observes and drives pre-PR threads, local managed reviews, and workflow steps across connected Federation peers without introducing a single-machine bottleneck or split-brain Autopilot.

## 1. Current Single-Machine Gaps

Today, Factory mixes a few Federation-aware surfaces (to-do cards, linked-thread pills on open PRs, and PR follow-up replies) with strictly single-machine pre-PR and review machinery:

1. **Pre-PR remote threads are dropped by path matching:** `collectFactoryLocalItems` (`apps/desktop/src/main/factory/factory-local-threads.ts`) and `isFactoryLocalThread` (`packages/shared/src/factory-workflow.ts`) filter threads by exact `directory:/abs/path` equality against local tracked keys instead of canonical `repositoryKey` (`github.com/owner/repo`). Any checkout-path difference on a peer drops its threads.
2. **Viewer-side guessing replaces real peer state:** Even when a remote thread matches, `collectFactoryLocalItems` skips `HEAD` OID lookup for remote paths, hardcodes `isLiveReviewRunning` to `false`, and reads `thread_reviews` and `factory_workflow_runs` only from the viewer's local SQLite database.
3. **Remote events never refresh pre-PR items:** `FactoryWindow.tsx` gates every `scheduleLocalRefresh()` behind `!isRemote`, and `federation-runtime.ts` suppresses `factory/*` event broadcasts.
4. **Remote pre-PR actions throw unconditionally:** Both `advanceFactoryLocalStep` and `openFactoryLocalPullRequest` reject any item with `item.peer` set (*"Advance or open its workflow on that host"*).
5. **Open-PR managed reviews are local-only:** `collectFactoryLocalPrStates` (`apps/desktop/src/main/factory/factory-local-pr-state.ts`) computes `managedReview` and `reviewCoverage` only over local `pairedSummaries`, ignoring `federatedSummaries`. A `/review` completed on a peer never unlocks `Ready to land` or surfaces open findings in `Needs you` on another viewer.

## 2. Architecture Principles

These rules reconcile PwrAgent's Federation ownership model with multi-worker lessons learned in systems like Gas Town (`polecat-self-managed-completion`, `factory-worker-api`, and singleton `Refinery` separation):

1. **Owner-authoritative, viewer-aggregated:** Each owning instance (e.g., M2 Max, laptop, Outpost) owns its threads, worktrees, Git objects, `thread_reviews`, and `factory_workflow_runs`. It computes structured Factory projections locally and executes every thread-scoped workflow step locally. Viewers aggregate `local + connected peers` per canonical `repositoryKey` and forward explicit user actions to the owning peer.
2. **Self-managed owner settlement (no central completion bottleneck):** `settleFactoryWorkflowRun` runs locally on the owning peer when a turn or managed review finishes. Viewers never sit in the completion critical path.
3. **Structured projections, fail-closed:** Viewers never infer a peer's `HEAD` OID, review status, or workflow progress from cached sidebar summaries. If a peer is offline or lacks the Factory federation capability, the viewer degrades safely without fabricating clearance.
4. **Single workflow source of truth per thread:** Every thread's pre-PR plan is resolved by its **owning peer** (`.pwragent/factory.toml` on the repo's default branch first, then the owner's profile workflow assignment). Viewers display the owner's resolved plan so viewer and owner never split-brain on step IDs or settlement.
5. **Bounded `O(peers)` reads, zero read-path SQLite writes:** Peer queries are batched once per connected peer per Factory refresh — never per thread or per PR. Read RPCs perform zero SQLite writes.
6. **Single-owner dispatch:** Thread-scoped execution has a unique owner (`instanceId`) per thread. The singleton Refinery coordinates repo-level dispatch and unowned PR intake. Operators initiate landing from the exact-head decision surface.

```mermaid
flowchart LR
  subgraph Viewer["Viewer Mac (FactoryWindow)"]
    UI["Queue & Board UI"]
    Agg["Viewer Factory Aggregator\n(merge local + O(peers) RPCs)"]
    UI --> Agg
  end

  subgraph Local["Local Owner"]
    LItems["collectFactoryLocalItems"]
    LPr["collectFactoryLocalPrStates"]
  end

  subgraph Peer["Owning Peer (e.g. M2 Max)"]
    PItems["collectFactoryLocalItems\n(local git HEAD, reviews, runs)"]
    PPr["collectFactoryLocalPrStates\n(local reviews & coverage)"]
    PExec["advanceFactoryLocalStep /\nopenFactoryLocalPullRequest"]
    PSettle["settleFactoryWorkflowRun\n(local turn/review hooks)"]
  end

  Agg --> LItems
  Agg --> LPr
  Agg -- "factory.readPeerLocalItems\n(batched by repoKeys)" --> PItems
  Agg -- "factory.readPeerPrStates\n(batched by repo + PR heads)" --> PPr
  UI -- "factory.advanceLocalStep /\nfactory.openLocalPullRequest" --> PExec
  PExec --> PSettle
  PSettle -. "existing thread/review/git\nFederation events" .-> UI
```

## 3. Scope Boundaries

### In scope (this architecture)
* Aggregating connected peers' pre-PR threads and open-PR managed reviews into **locally tracked Factory projects** matched by canonical `repositoryKey` (`github.com/owner/repo`, via `packages/shared/src/factory-federation.ts`).
* **Remote-only Factory projects (`factory_federation_v2`):** Discovering and tracking peer-only GitHub repositories (`repo:github.com/owner/name`, `remoteOnly: true`, `path: ""`) without requiring a local checkout on the viewing machine.
* Including all eligible peer threads for a matched repo using the same rule as local threads (`isFactoryLocalThread`: non-archived, non-settled, no open PR, and either actively running or having uncommitted/unpushed git changes — whether or not mounted in the viewer's Sidebar).
* Executing all pre-PR step actions remotely on the owning peer (`commit`, `commit_only`, `review`, `prompt`, `rebase`, `abort_rebase`, `open_pr`, `open_pr_now`, `skip`, `continue_gate`, `continue_without_fixing`, `hold`, `release_hold`).
* **Cross-machine Semi-auto policy management (`factory_federation_v2`):** Inspecting and toggling profile-local Autopilot/Semi-auto mode (`off` | `observe` | `semi_auto`) on connected peers for a canonical repository. Each peer runs Semi-auto strictly for its own locally owned threads.
* **Singleton per-repo Refinery host authority (`factory_federation_v2`):** Fenced per-repository Refinery assignment (`auto` | `pinned` | `disabled`, with monotonic `epoch`, two-phase demote-first handoff, reconnect catch-up, and fail-closed partition guards) so repo-level dispatch and unowned PR triage never run multi-master across peers.
* Live refresh on remote thread/git/review/PR events and clear peer host attribution (`M2 Max`) in Queue, Board, and `FactoryLocalDrawer`.
* Resetting/scoping stale pre-PR workflow run state cleanly across successive PRs on the same long-lived thread so multi-PR audit threads re-enter Pre-PR cleanly after a PR merges.

### Shared projects (`factory_federation_v3`)
Enrolment, one shared workflow and budget, availability, placement and dispatch at most once are described in [One Factory project on several machines](factory-fleet.md).

### Explicitly deferred (follow-ups)
* **Multi-PR post-merge continuation (child thread):** Detecting when a merged PR's owning thread has remaining plan/to-do waves and surfacing or dispatching the next chunk (built on top of the owner-side RPCs and clean wave-reset seam defined here).

## 4. Federation Protocol & Capabilities

### Capability Advertisement
Add additive capabilities `factory_federation_v1` and `factory_federation_v2` to `FEDERATION_CAPABILITIES` in `packages/shared/src/contracts/federation.ts`.

* Existing pairings advertise `factory_federation_v1` and `factory_federation_v2` automatically on reconnect (no re-enrollment required).
* Viewers query only connected peers advertising the required capability (`factory_federation_v1` for pre-PR/PR state & step execution; `factory_federation_v2` for remote-only project discovery, peer Semi-auto policy control, and Refinery assignment sync) plus the required read/write capability below.
* Older peers degrade safely without `method_not_found` noise.

### Peer RPC Contract

All methods follow the `FEDERATION_BACKEND_METHODS` / `federation-backend-bridge.ts` conventions: wire payloads strip any viewer routing field (`instanceId` / `federationTarget`), owner handlers reject recursive remote targeting, and contained/read-only peers are denied all Factory backend methods (`"deny"` in `FEDERATION_BACKEND_CONTAINED_DECISIONS`).

| Method | Capability | Grant | Contained Policy | Owner Behavior |
| --- | --- | --- | --- | --- |
| `backend.readFactoryPeerLocalItems` | `factory_federation_v1` | `thread_navigation` | `deny` | Resolves owner project directories whose canonical `repositoryKey` matches `repositoryKeys[]`, runs `collectFactoryLocalItems` locally (real `HEAD` OID, local `ThreadReview`s, local `FactoryWorkflowRun`s), and returns bounded `FactoryPeerLocalItemsResponse`. |
| `backend.readFactoryPeerPrStates` | `factory_federation_v1` | `thread_navigation` | `deny` | Accepts `{ repository: { host, owner, name }, pullRequests: [{ number, headOid, baseOid }] }` (capped at `FACTORY_PROJECT_PAGE_LIMIT = 25`). Runs `collectFactoryLocalPrStates` locally over the owner's linked threads, live reviews, `thread_reviews`, and review-coverage evaluator (zero GitHub API calls). |
| `backend.advanceFactoryLocalStep` | `factory_federation_v1` | `turn_control` | `deny` | Runs `advanceFactoryLocalStep` on the owner's local thread and worktree using the owner's resolved `ownerProjectKey` (never trusts a viewer filesystem path). |
| `backend.openFactoryLocalPullRequest` | `factory_federation_v1` | `turn_control` | `deny` | Runs `openFactoryLocalPullRequest` on the owner's local worktree, pushing and creating the PR via the owner's Git/GitHub auth, and attaches the PR to the owner's thread. |
| `backend.listFactoryPeerProjects` | `factory_federation_v2` | `thread_navigation` | `deny` | Returns the peer's own local GitHub-origin projects (zero recursive peer fanout, zero SQLite writes, capped at `FACTORY_PEER_PROJECTS_LIMIT = 100`) so viewers can discover and track remote-only repos (`repo:github.com/owner/name`). |
| `backend.readFactoryPeerPolicies` | `factory_federation_v2` | `thread_navigation` | `deny` | Returns effective + profile-local Autopilot mode and Refinery authority state for matched local checkouts of `repositoryKeys[]` (zero SQLite writes). |
| `backend.setFactoryPeerAutopilotMode` | `factory_federation_v2` | `turn_control` | `deny` | Sets profile-local `autopilotMode` (`off` \| `observe` \| `semi_auto`; never `enforce`) on the owner's trusted local project matching canonical `repositoryKey`. Peer runs Semi-auto only for its own locally owned threads. |
| `backend.syncFactoryRefineryAssignment` | `factory_federation_v2` | `turn_control` | `deny` | Reconciles a fenced `FactoryRefineryAssignment` (`repositoryKey`, `mode`, `hostInstanceId`, monotonic `epoch`) via a commutative/idempotent join-semilattice, persists higher epochs to `[[factory.refinery]]` in `config.toml` (zero SQLite writes), and immediately demotes this host if superseded. |

### Singleton Per-Repo Refinery Authority (`packages/owner-core/src/factory-refinery.ts`)

Separates **thread-owned Semi-auto** (safe to run concurrently per host because every thread has a unique `instanceId`) from **repo-level Refinery authority** (delivery-loop dispatch, headless inventory and revert sync, and unowned PR triage). The operator owns landing. The delivery loop can still disarm previously authorized auto-merge when the head or its proofs change:

1. **Modes:**
   * `"disabled"`: 0 hosts authorized.
   * `"pinned"` (`hostInstanceId`, `epoch`): at most 1 host (`hostInstanceId`) is authorized. Offline pinned hosts never trigger silent takeover; operators reassign via a higher-epoch pin.
   * `"auto"`: authorized strictly when THIS host is eligible, EVERY known/potential repo peer is connected and supports `factory_federation_v2`, and THIS host is the unique minimum under `(isAlwaysOn DESC, instanceId ASC)` (always-on Outposts win over interactive desktops). Under any network partition or offline peer, `"auto"` fails closed to `"standby"` so non-transitive partitions can never cause multi-master split-brain.
2. **Two-Phase Demote-First Handoff:** Reassigning Refinery bumps `epoch = max(knownEpochs) + 1`, syncs all non-target connected peers first (demote phase), then promotes the target host. Reconnecting peers receive local `[[factory.refinery]]` assignments automatically and step down immediately when a higher epoch exists.
3. **Zero SQLite Writes:** Refinery assignments persist in `[[factory.refinery]]` inside `config.toml` only on explicit assignment or higher-epoch sync (`0` SQLite commits, `0` timer writes).

### Project Key Remapping (Viewer ↔ Owner)
Filesystem paths differ across machines (`directory:/Users/alice/PwrAgnt` vs `directory:/Users/m2max/PwrAgnt`), so:

1. **Read direction (Owner → Viewer):**
   * Each peer matches requested canonical `repositoryKeys` against its own local projects (launchpads + known directories with confirmed GitHub origin).
   * The peer returns each `FactoryLocalItem` tagged with `repositoryKey` and `ownerProjectKey` (its own `directory:...` key).
   * The viewer stamps `peer: { instanceId, instanceLabel, status: "connected" }`, rewrites `threadRef` to include `instanceId`, rewrites `key` to `thread:${instanceId}:${backend}:${threadId}`, and maps `projectKey` / `projectLabel` to the **viewer's** matching tracked project so `FactoryWindow` buckets it into the right project automatically.
2. **Write direction (Viewer → Owner):**
   * `FactoryAdvanceLocalStepRequestPayload` and `FactoryOpenLocalPrRequestPayload` carry optional `instanceId` and `ownerProjectKey` (or the owner resolves the thread's own project directly from `(backend, threadId)` and verifies canonical `repositoryKey` match).
   * **Security invariant:** The owner never executes Git operations on an arbitrary path supplied by a viewer; it resolves the thread's checkout exclusively from its own trusted thread registry.

## 5. Merging Local & Peer Open-PR Review State

When the viewer calls `collectFactoryLocalPrStates` for a tracked project's open PR page:

1. Compute local PR states as today.
2. In parallel, fan out **one** `backend.readFactoryPeerPrStates` RPC per connected peer that advertises `factory_federation_v1` (bounded by a short peer timeout, e.g., 4s, so a slow or disconnecting peer never stalls Factory).
3. Merge local + peer `FactoryLocalPullRequestState` per PR number with a pure, deterministic, **fail-closed** combiner (`mergeFactoryPullRequestStates` in `packages/owner-core` or `apps/desktop/src/main/factory/factory-local-pr-state.ts`):
   * `threads`: deduplicate by `threadRef`, sort by `compareThreadSummaries`, hide superseded settled threads when an unsettled thread exists, cap at `MAX_THREADS_PER_PR`.
   * `agentRunning`: logical OR across sources (`any thread.running || managedReview === "running"`).
   * `managedReview` & `openReviewFindings` (fail-closed precedence):
     1. `"running"` if any source reports a live review running.
     2. `"open_findings"` if any source reports open findings at current head (summing/preserving open count so blockers are never masked by another host's clean review).
     3. `"settled"` if any source reports a settled/covered review at current head (`reviewCoverage.verdict === "covered"` or `managedReview === "settled"`).
     4. Otherwise `undefined`, retaining the most informative `needs_review` coverage verdict if present.
   * `snoozed` / `settled`: derived from the merged `threads` list using `summarizeFactoryLocalPrState` so mutual-exclusion invariants with `agentRunning` hold identically across local and federated inputs.

## 6. Event-Driven Refresh & Invalidations

To keep Factory fresh without polling storms:

* **Existing remote events:** Remove the `!isRemote` suppression in `FactoryWindow.tsx` for `thread/pullRequests/updated`, `thread/lock/updated`, `thread/settled/updated`, `thread/snooze/updated`, `thread/archived`, `thread/unarchived`, `thread/closed`, `turn/started`, `turn/completed`, `thread/name/updated`, `thread/started`, and `thread/gitWorkingState/updated` (debounced through the existing coalesced refresh timer).
* **Review & workflow invalidations:** When a peer updates a managed review (`thread/reviews/updated` or existing `thread/todos/changed` markers) or settles a `FactoryWorkflowRun`, emit a lightweight navigation-class invalidation marker (carrying only `repositoryKey` / `backend` / `threadId`, no content) so subscribed viewers debounce-refresh their Factory view.
* **Peer connect / disconnect:** Refresh Factory pre-PR items and PR state when a peer's connection status changes so newly connected peers appear promptly and offline peers fail closed cleanly.

## 7. Multi-PR / Long-Running Thread Seam

Long-running audit threads produce multiple sequential PRs on the same thread (e.g., Wave 1 → merge → Wave 2 → merge → Wave 3).

* `threadHasOpenPr` already treats `merged` and `closed` PRs as non-open, so a thread automatically re-enters Factory Pre-PR once its previous PR merges and new local work starts.
* To avoid Wave 1's completed workflow badges (`Reviewed`, `Rebased`) and log entries bleeding into Wave 2 as stale warnings, `openFactoryLocalPullRequest` (and `reconcileSettledWorkflowRun` when a thread begins a new branch after a prior PR) should cleanly reset/archive the previous branch's `FactoryWorkflowRun` once a PR is opened.
* Keeping `FactoryWorkflowRun` scoped strictly to the *current* pre-PR branch preserves a clean separation for the child thread's **Multi-PR Continuation** feature (which will watch PR merges and surface/trigger the next chunk on the thread's plan/to-do list).

## 8. Scaling, SQLite, & Security Budgets

* **RPC Fanout Budget:** At most `1` `readFactoryPeerLocalItems` RPC per connected peer per pre-PR refresh and `1` `readFactoryPeerPrStates` RPC per connected peer per PR-page read (`O(P)` where `P` = connected peers). Zero per-thread or per-PR RPCs.
* **Payload Ceilings:** Respect `FEDERATION_COLLECTION_PAGE_BYTES` (256 KiB); cap returned items per peer (e.g., 100 items, bounded finding titles & log tails) and reject oversized payloads cleanly.
* **SQLite Write Budget:** Zero SQLite writes on any read RPC (`readFactoryPeerLocalItems`, `readFactoryPeerPrStates`). Mutations write only on the owning peer through the existing `FactoryWorkflowRunStorage` and `ThreadReviewStorage` paths.
* **Boundary & Parity Discipline:**
  * Exhaustive policy mapping for all new Federation methods in `federation-backend-methods.ts` and `federation-backend-bridge.ts`.
  * Strict validation of incoming wire payloads on the owner (reject invalid backend/threadId/repo/override values and strip/reject recursive targets).
  * Differential parity tests verifying that local vs. federated execution produces identical `FactoryLocalItem` dispositions, PR review-coverage verdicts, and fail-closed merge outcomes.

## 9. Implementation Plan

1. **Shared Contracts & Capability:** Add `factory_federation_v1` capability, peer RPC request/response types, `repositoryKey`/`ownerProjectKey`/`instanceId` routing fields, and pure `mergeFactoryPullRequestStates` combiner in `packages/shared` + `packages/federation`.
2. **Owner-Side Peer Handlers:** Implement canonical `repositoryKey` project resolution, `readFactoryPeerLocalItems`, `readFactoryPeerPrStates`, and remote-callable `advanceFactoryLocalStep` / `openFactoryLocalPullRequest` in `apps/desktop/src/main/factory/` + `federation-backend-bridge.ts` + `desktop-app-server-service.ts` (including clean `FactoryWorkflowRun` reset on PR open for multi-PR waves).
3. **Viewer Aggregation & Remote Dispatch:** Update `readFactoryLocalItems`, `collectFactoryLocalPrStates`, `advanceFactoryLocalStep`, and `openFactoryLocalPullRequest` on the viewer to fan out `O(peers)` reads, remap project keys, merge PR review coverage fail-closed, and dispatch remote actions to the owning peer with graceful fallback for offline/older peers.
4. **Live Refresh & UI Attribution:** Unblock remote refresh events in `FactoryWindow.tsx`, wire peer connect/disconnect + review/workflow invalidations, generalize `Pre-PR · local` labeling when remote items are present, and verify host badges and action feedback in `FactoryQueueView.tsx` and `FactoryLocalDrawer.tsx`.
5. **Property, Parity, & Integration Verification:** Add property/oracle tests for fail-closed PR review merging and cross-machine path-to-repo remapping, differential local-vs-federated parity tests, capability/containment policy tests, and run `pnpm lint:oxlint`, `pnpm lint:oxlint:typed`, `pnpm lint:boundaries`, `pnpm typecheck`, and targeted Vitest suites.

## 10. Pull Request Import Scope

Factory shows an open pull request as an item only when it is **imported**. One pure rule decides this for the owner's projection, the remote lookup, and Autopilot's `sync_inventory`: `factoryPrImportDecision` in `packages/shared/src/factory-projection.ts`.

| Pull request | `linked` (default) | `mine` | `all` |
| --- | --- | --- | --- |
| Attached to a local or federated PwrAgent thread | imported | imported | imported |
| Imported explicitly by the operator | imported | imported | imported |
| Opened by the authenticated GitHub viewer | remote | imported | imported |
| Opened by a teammate, or author not comparable with a known viewer | remote | remote | imported |
| Opened by a bot | remote | remote | imported |

* **Policy.** `prImport` is a profile-local, per-project setting (`pr_import` in `[[factory.projects]]`). A repository's `.pwragent/FACTORY.md` never sets it. `mine` suits a busy public repository where the operator still wants every PR they opened; `all` suits a solo or operator-owned repository.
* **Remote PRs.** Open PRs that are not imported are listed in the projection's bounded `remotePullRequests` and in the Remote pull requests sheet. Nothing persists them: no `FactoryRun`, no To-do card.
* **Explicit import.** The sheet's Import runs `attach_pr` with `imported: true`, which stamps `source.importedAt` on the `manual_pr` run. Imported runs are never pruned by scope, even when a stale inventory still reports the PR as remote. The owner refuses an import whose URL does not name the project's repository.
* **Lookup.** `searchFactoryRemotePullRequests` reads a PR by number or URL, or runs a GitHub search fixed to `repo:<owner>/<name> is:pr is:open`. Typed qualifiers are stripped so text cannot widen that scope. It never writes.
* **Busy repositories.** The project read adds the viewer's own open PRs (`author:@me` search) and up to `FACTORY_PINNED_PR_LIMIT` imported or thread-linked PRs read by number, in the same GraphQL request as the newest-open page. A pinned PR that no longer exists is a tolerated `NOT_FOUND`; one that has merged or closed is reported as terminal, never imported.
* **Cleanup.** Autopilot prunes zero-spend, thread-free, non-imported `manual_pr` runs for remote PRs and withdraws their Factory notices; paused, taken-over, spending, queued, and gated runs stay.
