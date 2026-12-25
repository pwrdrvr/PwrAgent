# Proposal: owner-wide federated content search

```text
Status:    Proposal. No wire change. Companion to pwragent-federation-protocol-v3.md §8.2
Baseline:  344592112f (measured), Linear PWR-922
Must land: before PWR-767 removes embedded legacy in 1.7.0
```

## Problem

`search.content` accepts a thread scope or a project scope and matches one literal
substring. It has no owner-wide selector and returns no metadata matches. Through
344592112f, a viewer on a native session read one inventory page of up to 200 threads,
then awaited one thread-scope `search.content` per thread until it had `limit` results.
That walk returned a different answer from the owner's full search (`ThreadSearchService`,
which legacy, embedded and local search share) in these cases:

- titles and other metadata matches, which the owner merges in every content mode the
  search panel uses
- more than one term, quoted phrases and `OR`/`|` alternatives
- inline `@project`, `is:` and `has:` tokens, explicit thread filters and archived threads
- truncation, when one thread had `limit` or more hits

A viewer now sends every content search on a native session to the owner's full search
(`backend.searchThreadContent`) through embedded legacy. Owners keep serving
`search.content` for 1.6.x viewers that still walk it.

PWR-767 deletes that bridge. Without a negotiated owner-wide selector, remote content
search on native sessions would have no path that matches the owner's answer. After
the deletion it must report that the owner needs an update. It must not fall back to
the walk, because the walk silently returns a different set of threads.

## Measured case

Real PWF3 sessions in one process (`helpers/pwf3-desktop-network.ts`), direct and
through one gateway. Each owner has *n* threads. *L* is the result limit. Counts are
lane-2 RPC requests and stream items summed over every hop.

| Workload | Walk (344592112f) | Owner full search |
|---|---|---|
| No hits, n = 50 / 100 / 200 / 400, direct | 51 / 101 / 201 / 201 RPCs, 50–200 owner reads | 1 RPC, 50 owner reads |
| No hits, n = 200, routed | 402 RPCs, 61.6 KB | 1 owner request |
| Every thread dense, L = 40, routed | 82 RPCs, 3,200 stream items, 2,467 KB | 1 owner request, 40 reads, 31 KB |
| 1 thread in 25 matches, n = 200 | 8 results, 201 RPCs, 200 reads | 2 results, 50 reads (candidate window) |
| n = 400 | truncated after the first 200 inventory rows | 50 candidates, `truncated: false` |
| 1 / 2 / 4 owners, no hits, n = 200, mixed routes | 201 / 603 / 1,206 RPCs | 1 request per owner |

The walk was sequential. It answered only after the last per-thread call, so the time
to first result was `(1 + min(n, 200)) × hops × RTT`. Its wider transcript coverage
came from a different algorithm, not from parity. The owner's 50-candidate window and
its `truncated: false` answer are tracked separately. The owner now reports threads
outside that window, and unread older pages of long threads, as one `provider_content`
entry with reason `not_indexed` in `unavailableScopes`. `truncated` still means only
that the limit cut the results.

Cancellation was swept at six cut points in a 200-thread walk, direct and routed. Each
stopped with zero further requests and owner reads. Revocation behaved the same on
`search.content`, which rechecks every hit and the terminal reply. Before this change,
the owner's full search checked authorization only at admission. A viewer that lost
`thread_detail` or its route during the search still received every result. The
handler now rechecks the detail grant before it replies and fails closed. A cancel
request stops owner reads within a few transcripts, and so does closing the session
that carried the search. A revoked grant has no signal of its own, so owner reads
still run to the end of the candidate window before the refusal.

## Proposal

Register an owner scope for content search, for example
`search.content {1: {kind: "owner", backend?}, 2: query, 3: limit}`, or a separate
`search.threads` operation that carries the portable fields of `ThreadSearchRequest`.

- The owner enumerates the same authorized inventory that `THREAD_LIST` serves this
  viewer and applies every filter before ranking and limiting. It must not reveal a
  thread that the inventory would hide.
- The owner uses the same `ThreadSearchService` semantics, including metadata matches.
- Stream one item per thread in rank order, each with title, timestamps and project.
  End with RPC_OK carrying the count and `truncated`. Never truncate silently.
- Recheck authorization on every item and on the terminal reply, and propagate
  RPC_CANCEL through every hop to stop owner reads, as `search.content` does.

Budget: one RPC per owner and at most *L* stream items. Owner reads stay within the
owner's candidate window.

## Compatibility plan

1. Negotiate it as a new NAVIGATION profile version or core feature bit. Do not
   change existing wire IDs, the `search.content` thread and project scopes, or
   negotiation defaults.
2. A viewer sends the owner scope only when every hop negotiated it. Otherwise it
   keeps the owner's full search through embedded legacy while that bridge exists.
3. An owner that receives the scope without negotiation returns `ERR_INVALID_REQUEST`
   without enumerating its inventory.
4. After PWR-767 a viewer that cannot negotiate the scope reports that the owner needs
   an update.
5. Gate the change with `pwf3-content-search-parity.test.ts`, extended to the new
   scope. It should compare results with the owner's full search over the same
   inventory, direct and routed, assert the request and stream-item budget, and keep
   the revocation case.
