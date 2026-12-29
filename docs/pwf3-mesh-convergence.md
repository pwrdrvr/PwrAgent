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

A later hop never forwards the received mark. It can generate a fresh mark
after recognizing the source against a live route. This mark also requires
the existing ranked binding for that source, including its random nonce.
On the outward arm the sender supplies the binding. On the return arm it
uses the announcement from the next relay. Knowing only a candidate ID
no longer suffices. A route replacement makes the new binding a mismatch.
An ordinary client gets only the unmarked revision.

Each new marked binding tests at most four candidates from each of two
advertising neighbors and eight entries from the local binding cache. On
a miss the latter batch rotates to the back of the cache. Route selection
and subscriber order are independent of the cache. Without a match, the
hop sends the ordinary rank. No per-destination search runs on unmarked
routes or on an unchanged binding.

Withdrawal and reachability are separate. On AB, BC, CD, DA with B treating
revisions as opaque, B can keep A as its route to D while D selects C for
B. The receiver correctly refuses an origin on the unexpected arm. One
reproduction used weights 4, 8, 1 and 2 in alphabetical order. The all-modern
six-node ring with artificial character-code weights also has an exact
tie between A + F and C + D. Neither result relaxes the origin check.
Arbitrary cycles with opaque relays, incomplete binding visibility or
asymmetric permissions have no convergence guarantee. A future negotiated
transit policy could restrict older peers to acyclic branches. No such
restriction is enabled here.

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

With an opaque B, AB, BC, CD, DA and leaf BX, the first-hop-only mark
was still circulating after 24 rounds (74 packets, 99 row edits). With
the new binding check this trace completed in 30 packets and 55 edits,
including setup. When D had 4, 8, 16, 32 or 64 additional direct peers
before the ring connected, the withdrawal alone cost 9, 13, 21, 37 or
69 row edits and the same number of packets. All five traces reached the
idle check after three delivery rounds. A six-relay ring with the same
extra peers took five rounds and 13, 17, 25, 41 or 73 row edits. These
counts concern withdrawal only. They do not assert that an opaque relay
can use every live path.
