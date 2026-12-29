# PWF3 desktop mesh convergence

The desktop accepts one active authenticated connection per peer. The convergence
tests drive those connections directly. An undirected link in the harness means
both endpoints accepted it. This does not add a discovery mechanism or let a
profile dial several upstream gateways. A configured gateway identity stays
pinned to its own link. A contained member cannot supply a directory, local
revocation wins, and carrier separation and legacy echo checks still apply.

## Selection and withdrawal

Direct connections win. For competing live native advertisements with recognized
ranks, prefer the shorter path, then the smaller sum of intermediate relay
weights. A relay chooses a random 96-bit weight once per runtime. Addition is
exact, preserves order along a shared prefix and gives both directions the same
cost. This matters because a relay authenticates the origin against its selected
reverse hop. Exact ties use the local neighbor ID, independent of arrival order.
A weight collision never means a peer has been visited. Arbitrary longer paths
with identical sums have no guarantee of symmetric tie resolution.

The existing opaque desktop route revision carries the optional rank and a fresh
128-bit nonce for each changed link or upstream binding. Replaying unchanged
rows keeps the binding. With mixed offers, the existing fallback policy picks
the incumbent or the first eligible source. If that choice has a rank, all
ranked offers compete, including those seen before an opaque offer. The rank
grants no authority. Native forwarding independently checks session,
path, scopes and origin. A relay can use an eight-link route locally but withholds
it from further directory publication, including checkout readers. With modern
relays every reflection increases distance until it disappears. Under eventual
FIFO delivery on each stable session a spanning tree would discard useful
alternates without improving this bound.

## One opaque arm

An old relay may replace a revision with an unrelated opaque value. Its neighbor
counts at least one link behind it. For a full desktop relay recipient on the
native directory port, the first modern hop can also mark the opaque source.
That source is a live direct peer already visible to the recipient. The mark is
a 96-bit SHA-256 prefix over the JSON array of the fresh nonce in hex,
destination ID and source ID. It only suppresses exporting that destination back
to the matching source. It never suppresses a direct connection. Transit and
ordinary views have separate encoding caches. A relay role change republishes
the affected recipient's retained rows and any concurrent withdrawals.

A recipient who knows a candidate ID can test it offline for this destination
and binding. The salt changes with the binding. No raw hop ID is added. The mark stays in memory on the encrypted
desktop directory path and is absent from portable projections, legacy output,
storage and telemetry.

A second modern hop drops the mark because the next view might hide the
participant. A single opaque hop in a triangle is covered. Arbitrary longer
cycles through opaque relays, multiple opaque relays and asymmetric permissions
are outside the convergence guarantee. A future fail-closed design could
require negotiated path support for cyclic transit and retain older peers on
acyclic branches. No such policy is enabled here.

## Evidence

[The deterministic harness](../apps/desktop/src/main/__tests__/pwf3-mesh-convergence.property.test.ts)
uses a breadth-first graph oracle, runtime membership and route selection,
OwnerDirectory batching, native CBOR deltas and delayed per-link queues.
It separately traces encrypted Session subscription opens and event batches
through the native application on both arms of a diamond. The viewer explicitly
resumes after rerouting. No real sockets, user data or live grants are involved.

For 1, 2 and 4 leaves, these are cumulative directory packets and delivered row
edits, including setup. The base at `88ddebade3da` was still sending at the
24-round cutoff in every case. The fixed counts include a forced unchanged
republish with zero additional packets.

| Withdrawal | Base packets | Fixed packets | Base rows | Fixed rows | Drain ticks including idle check |
| --- | --- | --- | --- | --- | --- |
| Delayed triangle, A → B → C → A | 38 / 40 / 44 | 21 / 23 / 27 | 47 / 76 / 134 | 30 / 42 / 66 | 8 |
| Settled triangle, opaque B loses leaves | 68 / 71 / 77 | 21 / 24 / 30 | 83 / 152 / 302 | 36 / 58 / 114 | 3 |

The counters bound these schedules. They do not bound arbitrary churn or
wall-clock convergence. Initial full directories still fan out to each eligible
neighbor. A withdrawal need only update the affected rows.
