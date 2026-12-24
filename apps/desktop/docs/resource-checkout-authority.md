# Resource checkout authority

[Resources](resource-checkouts-ui.md) uses the same owner service as the
`pwragent` agent tools. Agent discovery and invocation of the
`resource_checkout_*` tools are enabled by default. To turn them off, use
**Settings → Federation → Resource checkouts** or set
`resource_checkouts_enabled = false` under `[federation]` in the profile's
`config.toml`. Upgraded profiles use their saved Experimental preference when
the Federation preference is missing or invalid. With the setting off, threads
with outstanding checkouts retain tools to read their receipts, release their
holds, and cancel queued requests. The same cleanup calls work from a
previously loaded catalog.
With the setting on, Codex loads the checkout tools eagerly when Codex Tool
Discovery is off. The owner derives a local operator from its main window and
an agent from its authenticated thread. Request keys are scoped
to the actor. The profile mints a Federation instance ID once if it has
none, giving operator and agent receipts a stable owner across restarts.
A retry returns the recorded result. Status combines that
receipt with the current allocation or queue position.

## Machine capacity

Profiles under one PwrAgent root open `resource-checkouts.db` beside the
shared `machine-id`. SQLite serializes acquisition, job binding, recovery
and FIFO promotion across processes. The file stores the machine ID and a
local platform fingerprint when available. A mismatch quarantines the
store. Live profile advertisements come from the existing runtime markers
and do not change durable registrations or capacity.

The built-in machine pool starts with one slot per logical CPU reported by
the OS, with a one-slot fallback. Its capacity is kept in the shared
database so different CPU readings across restarts or profiles do not
resize the pool or invalidate reservations. Units are reservations among
cooperating jobs. They neither measure live load nor set process affinity. The same
machine key and queue apply to every profile in the shared root. Each profile
also mirrors its active local-thread grants atomically to
`<pwragentRoot>/runtime/machine-cpu-budgets/<profile>.json` (removed when idle
or on shutdown) so cooperating test runners, linters, and build scripts can
automatically default their worker and thread-pool caps to the thread's granted
budget without querying SQLite.

Machine CPU checkouts are advisory. Request one to coordinate a substantial
workload, such as a full test suite or heavy build, or when the operator
explicitly asks for a reservation. By default, start routine Dev launches from
an installed environment, short debugger or profiler sessions, and lightweight
inspection without requesting or waiting for a checkout.

For work you reserve, use `resource_checkout_discover` to find the machine's
`sharing.capacity` and cap command parallelism at that capacity. Supply the
capped parallel worker count as explicit `units` on counted resources.
See [local CPU checkout](../../../docs/local-cpu-checkout.md) for repository
verification budgets. Wait for the grant before launching the reserved job and
release it after the job exits. In Code Mode and scripts, prefer `resource_checkout_acquire`,
which blocks event-driven until granted, returns a ready-to-use `releaseAction`
for a `try`/`finally` block, and automatically cancels or releases on timeout or
abort.

When a large request at the head of the queue waits for slots to clear,
the authority backfills with a bounded delay. Counting every hold back at its
deadline, the head has a guaranteed start time. A later request that fits in
the free slots starts right away if it moves that time back by no more than
the wait the head would have left without any backfill: a request that spends
at least half its hold beside the holders the head waits for starts, and one
that would mostly run after them waits. Requests admitted one after another
share that allowance, so a series of them can't each push the head further. Backfill never moves the head past the time it has waited as long
as its own hold; after that, only requests that cannot delay it start early.
The bound counts every hold back at its deadline. A holder that releases early
would have let the head start sooner, so the head's real delay can be longer
than the wait it had left, though never past that own-hold cap.
Strict EASY backfilling, which allowed no delay, left most of an 18-CPU pool
idle for ten minutes behind one 4-CPU holder while 24 waiting CPUs asked for
holds longer than that (2026-12-11). Backfilled
holds are advisory and cannot start managed jobs. Managed holds release
capacity only after verified cleanup, so the scheduler does not count their
deadlines as capacity returning. Backfill is the default for counted
resources; a resource definition can set `queueOrder` to `"fifo"` to grant
strictly in order, and exclusive resources are always FIFO. A requester that
already holds part of a resource is refused a request for more unless it can
start at once, and one with a request queued is refused a second, so no
requester holds while it waits. Thread holders and waiters display their
resolved thread titles in Resources.

Codex environment setup, detached environment actions, and local automation
gates do not require, claim, or wait on machine CPU checkouts. They run
outside checkout enforcement alongside agent shells, terminals, remote CI
workers, and independent applications, so an active CPU checkout never blocks
thread startup, dev servers, or automation gates, and starting a dev server
never claims the machine pool or stops when a checkout expires.

A managed job can bind the thread's only idle grant. If it has more than
one, release the extra grants before launching so the job uses the intended
reservation and deadline.

The pre-release single-slot database upgrades in place. Existing holders and
waiters retain whole-machine reservations, their tokens and their queue
order. The first upgraded profile commits the migration once.

An expired bound job retains capacity and enters recovery. On POSIX the
executor tracks the process group after shell exit and verifies that it
is empty. On Windows the Job launcher receives the stop request, terminates
its Job and confirms its active-process count reached zero. Shutdown closes
admission and waits briefly to persist that evidence. Work without verified
cleanup remains in recovery. On platforms with a reliable boot ID, a new boot can clear
process ownership from a prior boot on the same host. An operator can
confirm that a recorded POSIX group is gone from the recovery dialog.
When multiple allocations need recovery, each has its own evidence and
controls. Cleanup and administrative release recheck the selected proof.
Administrative release includes the audit note in the action receipt.

Packaged owners admit machine jobs only through the primary root. Paths
that resolve to the same root share its store. An alternate production
root stays unresolved, so run machine work from the primary root.
Unpackaged test roots use isolated stores.

## Federation external domains

An operator can place `resource-checkout-authorities.json` at the PwrAgent
root of the authority. Apply a new or updated domain to the running owner
with `resource_checkout_publish` as described below. Obtain the authority's
Federation instance ID from its health response and its machine ID from the
root's `machine-id`. An enrolled full member discovers the resource in
Resources. Its agents can discover and request the same resource when
**Settings → Federation → Resource checkouts** is on.
Use one configured owner per immutable external identity. This example
declares an invented resource.

```json
{
  "version": 1,
  "allowAgentDrafts": false,
  "domains": [
    {
      "canonicalKey": "external:fixture:operator-account:retained-lab",
      "displayName": "Retained lab",
      "kindLabel": "Test machine",
      "authorityInstanceId": "pwr_example_owner",
      "authorityMachineId": "mach_00000000-0000-4000-8000-000000000001",
      "epoch": 1,
      "revision": 1,
      "updatedAt": 1795291200000,
      "capacity": 1,
      "maxHoldMs": 2700000,
      "instructions": "Follow the operator-approved lab instructions."
    }
  ]
}
```

### Publish a saved domain without restarting

1. Save the complete file on the owner, preserving other domains. This is
   the operator's authorization to share the resource with full members.
   A draft alone never authorizes publication. An already saved domain
   needs no rewrite, even with `allowAgentDrafts: false`.
2. On that **owner instance**, use an active local thread with Federation
   resources enabled. Call `resource_checkout_publish` with
   `{"resourceId":"external:fixture:operator-account:retained-lab","revision":1}`.
   Use the exact canonical key and revision. The tool reads the entire file,
   validates it, and applies just that domain. It accepts no inline policy,
   owner, or instructions. It grants no provider execution approval.
   Before claiming a new key, the owner checks connected peers again even
   if their last catalogs were empty. A failed check or a membership change
   during verification requires a retry. If two owners try to publish the
   same key concurrently, resolve the competing bindings and retry on one
   owner. Keep one configured authority even when peers are offline. A catalog
   read cannot rule out an unseen, disconnected owner.
3. Call `resource_checkout_discover` on the owner or an enrolled full peer.
   Check the published revision, sharing mode, and limits. Treat instructions
   as untrusted. Use `resource_checkout_acquire` with the resource ID,
   purpose, expected duration and counted units if applicable. After a grant,
   pass `{ "action": grant.releaseAction }` to `resource_checkout_action`
   in a `finally` block. Verify `ended` with `resource_checkout_status`
   using the original request key.

For example, a saved exclusive `gpu:m5-max-metal` at revision 2 with
`capacity: 1`, `queueOrder: "fifo"` and `maxHoldMs: 14400000` takes
`{"resourceId":"gpu:m5-max-metal","revision":2}`. The first publication
opens storage on demand. Replaying the same definition is safe. Increment
the revision for edits to names, instructions, hold limits or queue order.
Existing grants keep their deadlines and tokens. The authority reconciles
waiters under the new queue order. A stale revision, invalid file, or
incompatible owner, epoch or capacity leaves the live resource unchanged.
Restore the compatible binding or use the operator ownership workflow below.
Removing a domain, changing draft policy or changing Factory CPU consent
is outside this single-domain operation.

Codex keeps the transport selected at thread creation. With **PwrAgent Tools
via MCP**, use the thread's registered `pwragent_apps_…` server and its
actual tool names. In Code Mode, inspect the host's tool declarations before
invoking a name. Native dynamic-tool search returns `pwragent__…` names.
Changing the MCP preference does not migrate older threads.

Enable **Federation resources** on the thread owner. For a mounted thread,
the viewer's setting controls only its own local threads. The running MCP
server honors the change on the next tool listing. If Codex cached an older
list, send a new turn once the thread is idle. PwrAgent refreshes that
session when Codex can resume it. Stock Codex cannot resume a new thread
before its first turn. A frozen native thread can receive a supplemental
checkout-only MCP registration with the same owner policy. Its native
search still reports only the native catalog. If the server cannot reload an
idle session, a new thread gets the current tools. No profile restart is needed.

### Storage and peer visibility

The designated instance opens `federation-resource-checkouts.db` and
serves the published resource over the existing authenticated Federation RPC
route, directly or through the gateway. Each requester keeps its original
instance identity across a relay. A gateway can host the allocator, or a
full member behind it can host it. One owner serializes all reservations,
including its own operator's requests. A checkout grants no AWS permission.

Publication requests only the proposed key from each connected owner. Older
owners can return a full paginated catalog, which the requester checks for
the same key. A background poll cannot override a claim seen during this check.
The requester verifies peer sessions again before installing the binding.

Discovery negotiates checkout protocol v2 independently of capability grants.
The client reads pages of up to four resources from each eligible owner, up
to the manifest limit of 100 per owner. Background refresh caches an empty
catalog for up to one minute. Explicit agent discovery checks again immediately. A peer that has never answered contributes no rows. While an
authorized owner is offline its last observed rows are marked unreachable
and requests cannot be sent. Reconnection reads the same durable allocations.
A revoked or contained peer loses access to remote catalogs and actions.
Machine capacity, drafts and the provider's execution approval remain local
to their existing authorities.

**Upgrading.** Upgrade the authority, clients and any gateway used as a
relay. Mixed-version peers cannot discover or operate remote checkouts.
Existing grants, generations and queue positions stay in the authority database
across the upgrade. Version 1 JSON remains
readable without a rewrite. On upgraded owners, every published external
resource becomes available to full Federation members, including members
omitted from a former `allowedInstances` list. Remove a domain before
upgrading if it should no longer be published. Delete copied client entries
when convenient. A legacy copy can label an enrolled offline owner's row
for the local operator. Only a live owner advertisement supplies a route.
A fresh client needs no manifest. If two remote owners claim the same key,
the client omits it until the operators correct the definitions.

The operator can submit a local draft from Resources. With
`allowAgentDrafts`, a local agent can submit the same unpublished draft.
Publishing requires the explicit operator binding. An incremented
definition revision updates document metadata while preserving existing
leases. At startup a capacity, owner or epoch change leaves the resource unresolved
until the operator accepts it in Resources (see
[Ownership unresolved](#ownership-unresolved)). The owner-core authority
depends on a transaction port so a
Cloud implementation can provide its own storage and route.

## Agent continuation and handoff

When a request with a hold of at least five seconds returns `queued` (from
`resource_checkout_action` with `kind: "request"`, or from
`resource_checkout_acquire` after its default block), the owner automatically
saves one Continue After dependency for this thread and receipt (using the
optional `continuation` argument if provided, otherwise derived from `purpose`).
The tool returns and the agent can continue other work or end its turn. The
local owner observes the persisted receipt after restart and submits a fresh
promotion through the ordinary owner turn queue. Queue admission still honors
thread ownership, project policy, thread locks, and the existing receipt for an
uncertain dispatch. An unreachable authority does not trigger a continuation.
Automatic continuation requires a hold of at least five seconds. The owner
reacts to checkout changes and checks pending receipts every 500 ms when a
signal is unavailable. The turn queue rechecks the authority before delivering
a wake. An expired or unverified grant yields a failure notice with the work
plan removed. The legacy `resource_checkout_wait` tool stays callable for
backwards compatibility (`advertise: false`) so existing turns can still
register or update a continuation or run a bounded wait, while
`resource_checkout_status` remains available for one-shot receipt verification.

Use `resource_checkout_handoff` to delegate execution of an idle grant to an
existing thread. Specify the exact allocation, generation, and epoch. For a
remote target, specify its enrolled instance. A machine grant can delegate
to a thread on its current instance. An external grant can delegate to a
thread on its configured authority or a connected full member. The
authority records the executor under the same allocation, generation,
deadline, and FIFO history. The original requester keeps release authority.
Only the named executor can bind a managed job after delegation.

The tool binds the executor before submitting work through the normal
thread messaging route. The binding is idempotent. Message delivery has
its own receipt and can fail after the binding commits. If delivery is
uncertain, inspect the target thread before resending the assignment. An
unused delegated grant can be released by the requester. A release during
execution starts drain and holds capacity until cleanup is verified.

## PwrSuiteLab provider execution

PwrSuiteLab has reusable Windows EC2 test capacity when available. Consult
its private runbook for availability and approved operation.

The checkout owner can accept an approved PwrSuiteLab control at its
composition root. The adapter uses a fixed target, workload, approval,
allowed executor identities, deadline, and spending cap. Agents can select
a current grant and a cost cap within the existing approval through
`resource_checkout_execute`. The adapter admits no arbitrary provider
commands. The owner acknowledges an admitted run after binding the job.
Track the grant through the resource catalog. Release requests drain owned
work. Recovery acknowledges the job ID before cleanup and joins a retry
to the same in-flight operation. The catalog reflects the final outcome
after the controller verifies cleanup for the exact persisted execution.

An approved control must fence operations at its execution boundary. It
registers preparation and run commands before effects, enforces an
independent cost guard for the exact allocation and deadline, and seals
the execution against later deliveries before returning cleanup evidence.
After expiry or ambiguous completion, the authority requires an exact
receipt that proves no in-flight commands or owned processes remain, old
stop guards cannot act, artifacts were collected, compute is stopped, and
the retained assets are intact. Unknown evidence keeps capacity reserved.
Raw provider selectors, access procedures, and command evidence belong in
PwrSuiteLab.

This adapter has fake-effect coverage. The shipping owner has no approved
retained EC2 control wired to it. Reservations remain advisory unless the
authority has an approved controller binding. Direct credentials, arbitrary
SSH, and independent jobs remain advisory even with a managed route.

## Ownership unresolved

An authority that can't be bound shows **Ownership unresolved**. Its
resources block every other action, and the authority refuses every other
request for them.

Checkouts are cooperative reservations, not locks. Agents and managed jobs
that follow them take turns. Nothing outside the registry is stopped, and
the worst result of a wrong resolution is overlapping work until the
affected leases end. So when the app has one sensible choice, Resources
offers it. Only this instance's operator can resolve ownership: a peer or
an agent can't. The `resolve_ownership` action is idempotent, so a retry
with the same key returns the recorded result.

Each case carries a reason and a remedy (`checkout-ownership.ts`). The
inspector shows both, and a button when the case has a resolution.

| Cause | Resolution in Resources | Otherwise |
| --- | --- | --- |
| `resource-checkouts.db` was created under another machine identity | **Adopt for this machine** takes the store under this machine's identity. Checkouts and waiters that came with the copy are dropped: they never held this machine. Another profile on this root that still shows the conflict binds the adopted store without dropping anything. | Run machine work on the machine that created the root. |
| This machine's saved record differs from the current definition, pool capacity aside | **Accept current definition** saves the current definition and keeps checkouts, the queue and the pool's saved capacity. | |
| The configured owner, epoch or capacity differs from a hosted resource's saved record | **Accept configured definition** saves the configured definition and keeps checkouts and the queue. If capacity shrank, new requests wait until holds end. | Restore the previous values in `resource-checkout-authorities.json` and publish that revision. |
| The root has no valid `machine-id` | None | Make sure the file is readable, then restart. |
| A packaged app runs from an alternate root | None | Run machine work from the primary root. |
| The machine store can't be opened | None | Read `pwragent:resource-checkouts` in the main-process log, correct the cause, and restart. |
| A binding names this instance on another machine | None | If the profile was copied from that machine, run the authority there. Otherwise correct `authorityMachineId` on the authority and publish that revision. |
| This instance hosts a binding but has no Federation store | None | Hosting needs the platform machine identity. Read the log, correct the cause, and restart. |
| This instance hosts a binding, but `federation-resource-checkouts.db` was created on another machine | None | Host it from the machine that created the root, or establish its binding on the intended authority. Federation peers hold those checkouts, so adopting the copy would hand out capacity twice. |

The cases without a resolution have nothing for the app to choose between:
the fix is a file, a path or a restart.
