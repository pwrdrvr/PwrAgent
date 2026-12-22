# Proposal: owner-wide federated content search

```text
Status:    Proposal. No wire change. Companion to pwragent-federation-protocol-v3.md §8.2
Baseline:  344592112f (measured), Linear PWR-922
Must land: before PWR-767 removes embedded legacy in 1.7.0
```

## Problem

`search.content` accepts a thread scope or a project scope and matches one literal
substring. A viewer that searches a whole owner has no single selector. On a native
session `DesktopRemoteBackend.searchThreadContent` reads one inventory page of up to
200 threads, then awaits one thread-scope `search.content` per thread until it has
`limit` results. A single-word query with no other filter uses this native walk.
Every other query goes to the owner's full search (`backend.searchThreadContent`)
through embedded legacy: more than one term, quoted phrases, `OR`/`|` alternatives,
inline `@project`, `is:` and `has:` tokens, thread filters, archived threads, models,
directories and dates. The owner's full search is the legacy and local
`ThreadSearchService`.

PWR-767 deletes that bridge. Without a negotiated owner-wide selector, those queries
would need to fail visibly after the deletion. They must not fall back to the
literal walk, because it silently returns fewer threads.

## Measured case

Real PWF3 sessions in one process (`helpers/pwf3-desktop-network.ts`), direct and
through one gateway. Each owner has *n* threads. *L* is the result limit. Counts are
lane-2 RPC requests and stream items summed over every hop.

| Workload | Native walk | Owner full search |
|---|---|---|
| No hits, n = 50 / 100 / 200 / 400, direct | 51 / 101 / 201 / 201 RPCs, 50–200 owner reads | 1 RPC, 50 owner reads |
| No hits, n = 200, routed | 402 RPCs, 61.6 KB | 1 RPC |
| n = 400 | truncated after the first 200 inventory rows | 50 candidates, `truncated: false` |
| 1 thread in 25 matches, n = 200 | 8 results, 201 RPCs | 2 results (50-candidate window) |
| Every thread dense, L = 40, routed, before this change | 3,200 stream items, 2,467 KB | 1 RPC, 40 KB response |
| Every thread dense, L = 40, routed, after this change | 80 stream items, 95 KB | unchanged |
| 1 / 2 / 4 owners, no hits, n = 200, mixed routes | 201 / 603 / 1,206 RPCs, 200 / 400 / 800 reads | 1 RPC per owner |

The native walk is sequential. It answers only after the last per-thread call, so the
time to first result is `(1 + min(n, 200)) × hops × RTT`. Owner reads cannot fall
below one transcript capture per candidate thread. The RPC count and round trips can.

Cancellation and revocation were swept at six cut points in a 200-thread walk, direct
and routed. Each stopped with zero further `search.content` requests and zero further
owner reads, and rejected the whole search without returning partial results.

## Proposal

Register an owner scope for content search, for example
`search.content {1: {kind: "owner", backend?}, 2: query, 3: limit}`, or a separate
`search.threads` operation that carries the portable fields of `ThreadSearchRequest`.

- The owner enumerates the same authorized inventory that `THREAD_LIST` serves this
  viewer and applies every filter before ranking and limiting. It must not reveal a
  thread that the inventory would hide.
- The owner applies `ThreadSearchService` term semantics, not substring semantics.
- Stream one item per thread in rank order, each with title, timestamps and project.
  End with RPC_OK carrying the count and `truncated`. Never truncate silently.
- Propagate RPC_CANCEL through every hop and stop owner reads, as `search.content`
  does now.

Budget: one RPC per owner and at most *L* stream items. Owner reads stay within the
owner's candidate window.

## Compatibility plan

1. Negotiate it as a new NAVIGATION profile version or core feature bit. Do not
   change existing wire IDs, the `search.content` thread and project scopes, or
   negotiation defaults.
2. A viewer sends the owner scope only when the session negotiated it on every hop.
   Otherwise it keeps the 1.6.x behavior: a native walk for one word and the owner's
   full search through embedded legacy for everything else.
3. An owner that receives the scope without negotiation returns `ERR_INVALID_REQUEST`
   without enumerating its inventory.
4. After PWR-767 a viewer that cannot negotiate the scope reports the owner as needing
   an update for queries that the walk cannot represent.
5. Gate the change with `pwf3-content-search-parity.test.ts`, extended to the new
   scope. It should compare results with the owner's full search over the same
   inventory, direct and routed, and assert the RPC and stream-item budget.
