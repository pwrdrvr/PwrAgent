# Owner-wide federated content search

```text
Status:    Implemented as search.threads (#5780, v1.6.38). See Outcome.
Contract:  pwragent-federation-protocol-v3.md §8.2
Baseline:  344592112f (measured), Linear PWR-922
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

#5731 replaced the walk with the owner's full search (`backend.searchThreadContent`)
through embedded legacy. That bridge was due for removal, and without an owner-wide
selector native sessions would then have had no path that matches the owner's answer.
Falling back to the walk is not acceptable, because it silently returns a different set
of threads.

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
`search.content`, which rechecks every hit and the terminal reply. Before #5731, the
owner's full search checked authorization only at admission. A viewer that lost
`thread_detail` or its route during the search still received every result. #5731 made
the handler recheck the detail grant before it replies and fail closed. A cancel
request stops owner reads within a few transcripts, and so does closing the session
that carried the search. A revoked grant has no signal of its own, so owner reads
still run to the end of the candidate window before the refusal.

## Outcome

`search.threads` implements the separate-operation form of this proposal. #5780 added
it, and v1.6.38 was the first release to carry it. The contract is in
[RFC §8.2](pwragent-federation-protocol-v3.md). Two points differ from the original
proposal:

- It needs NAVIGATION v2 and THREADS_CORE v5, not a new NAVIGATION version.
- An unnegotiated request gets `ERR_PROFILE_UNSUPPORTED`, the registry's usual refusal
  for a missing profile, not `ERR_INVALID_REQUEST`. The refusal still comes before the
  owner lists any thread.

#5780 also removed embedded legacy from native sessions, so there is no fallback for an
older owner. A viewer connected natively to an owner or gateway before v1.6.38 reports
that it needs an update. The standalone legacy connection keeps
`backend.searchThreadContent`, and owners keep serving `search.content`.

`pwf3-content-search-parity.test.ts` gates the operation, direct and through a gateway.
It compares every result field and the rank order with the owner's `ThreadSearchService`
called directly. It also asserts one request per owner and at most *L* stream items per
hop, and covers revocation, session close and the unnegotiated cases.
