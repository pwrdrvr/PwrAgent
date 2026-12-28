# Sharing Factory review decisions across processes

**Recommendation.** Acquire a short SQLite lease for the exact decision immediately before sending a model request. Check ownership again when publishing the result. With two cold owners this saved one of two requests for one extra commit. A single owner pays the extra commit too. This is a design experiment against [PR #5934](https://github.com/pwrdrvr/PwrAgent/pull/5934) at `5bb4ffa374`. The shipped runtime, profile schema, review rules and write budgets are unchanged.

## Reproduction and cost

[The probe](probe.mjs) starts independent Node processes, each with its own real Factory runtime and connection to one temporary WAL database. The Git delta, transcript and model are in memory. The parent holds every answer until each contender has either dispatched or returned. On the original path two processes submit identical inputs. The first reply covers the head, the second disagrees, and both readers end up showing the stored answer. The disagreement costs an extra call even when the board stays stable.

[FactoryReviewCoverageRuntime](../../apps/desktop/src/main/factory/factory-review-coverage-runtime.ts) coalesces jobs in its own maps. After the last cache miss, resolving a provider, waiting for a slot and asking are all asynchronous. The check in `remember` and the conditional [verdict upsert](../../packages/sqlite-storage/src/factory-review-coverage-store.ts) happen after that cost. Rechecking just before dispatch narrows the race but both processes can still miss.

| Simultaneous cold writers | Current asks | Prototype asks | Saved | Current commits | Prototype commits |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 1 | 1 | 0 | 1 | 2 |
| 2 | 2 | 1 | 50% | 1 | 2 |
| 4 | 4 | 1 | 75% | 1 | 2 |

For one fresh PR in these runs, the original path wrote one row in one statement and 8,272 WAL bytes. The experiment wrote three row changes in three statements and 16,512 WAL bytes. The two commits were claim insertion, then verdict insertion and claim deletion together. Live followers, warm readers, strict-mode rejections and fleet reads made zero writes. Reclaiming abandoned claims can add one bounded delete to the next acquisition transaction. A failed model attempt leaves its claim to expire and produced only the claim commit.

I summed process-local `measureSqliteWrites` logical deltas around evaluation, excluding database setup. I measured one shared WAL file after an isolated truncate checkpoint per case, with connections still open. Each sample includes one 32-byte header. The incremental two 4,120-byte frames are **8,240 bytes per successful cold decision** here. At one per minute for 24 hours that is 11.87 MB/day extra (23.78 MB/day total in this fixture). Actual page layout, updates and checkpoints change bytes. Counts exclude provider accounting, transcript storage, and other profile activity. These are controlled overlaps, not an estimate of how often real owners collide. At 100 cold decisions/day with ten two-owner collisions, expect ten saved calls and about 0.824 MB/day extra under these assumptions.

## Scaling and ordering audit

I compared the prototype at `415dbd5ac` with the revised probe. The local sweep used independent cold runtimes on four connections to one temporary database. Each reader supplied one, two or four status turns. I counted reads at the transcript port and calls at the fake provider. The table shows the four-turn case. The call counts held at all three transcript sizes.

| Cold readers | Calls with delayed provider setup, before → after | Calls with repeated 1 ms clock rollbacks, before → after | Transcript turns read during ordinary refresh, before → after |
| ---: | ---: | ---: | ---: |
| 2 | 2 → 1 | 2 → 1 | 12 → 8 |
| 4 | 4 → 1 | 4 → 1 | 20 → 16 |
| 8 | 8 → 1 | 8 → 1 | 36 → 32 |

- **Provider delay.** I held each resolver except the last for longer than a lease. Previously each process acquired before resolution, then dispatched even after losing ownership. The probe now checks for an existing claim before provider setup and acquires immediately before the external call. Provider setup can still overlap.
- **Clock skew.** I held the answers and moved the shared clock back one millisecond per reader. Previously each jump freed the previous claim. The probe now reserves a slightly future-dated claim while disallowing publication before issuance. A rollback of at most one term can therefore extend the wait to two terms if the clock then advances normally.
- **Evidence ordering.** A read-only preflight followed by a writable evaluation read the winner's transcript twice and assigned it a later start. When I delayed an older transcript until after a newer rejection, the old approval replaced that rejection. A single evaluation now reads each transcript once and checks its original start before dispatch.
- **Equal clocks.** A delayed approval could displace a different key's rejection when two processes started in the same tick. The experiment uses the original shared clock sample for both admission and publication. An equal timestamp keeps the first stored result. A different key stays pending and can retry after its claim expires. The replay includes an unrelated prior read that advances only one process's local timestamp.

## Proposed integration

1. **Keep the current gates first.** Evaluate the exact-head requirement, findings, running state, history availability, sensitive paths and deterministic passes as today. Look up the durable verdict only for the fully resolved evidence. Derive the claim ID from SHA-256 of the serialized pair of canonical PR key and the existing final cache key. This carries review anchor, current head, effective merge base, policy and evaluator versions, normalized interdiff and substantive turns. A cursor advance alone has no identity here. Never persist prompts, transcripts or diffs in the claim.
2. **Admit a writer.** Reuse local in-flight coalescing. Resolve a usable port and get a local model slot first. Recheck for a matching verdict and a live claim, using ordinary reads. On a miss use a short immediate transaction to repeat both checks under the writer reservation. Return a matching verdict, yield to a live owner, or insert a claim with a fresh random 128-bit token and issue time. Sample the clock inside the transaction. After a cache miss, check the PR's stored `judged_at` before inserting a claim. If it is at least as recent as the evaluation start or current time, return pending without writing or asking. Commit before dispatch. Release the local slot immediately on contention. Keep the current four-call local limit.
3. **Bound the work.** The experiment uses a profile table with a 32-byte primary key, token and issuance time, capped at 64 entries. Reclaim expired grants and grants more than one term in the future on demand inside acquisition. Check capacity under the same transaction. Never evict live work to admit a new result. Saturation returns pending. No heartbeat, extra lock file, timer writes or transaction held across a model call. The proposed 30-second term allows ten seconds beyond the current 20-second model timeout. Treat both numbers and the table cap as sizing choices to validate.
4. **Publish atomically.** Under a second immediate transaction require the same key and token and an age in [0, 30 seconds). Keep the first answer for a key. Replace a different key only for a strictly later evaluation start, ignoring process-local tie breakers. Delete the owned claim only when the store accepts the row. If a newer decision won during dispatch, leave the losing key's claim to expire on its original deadline so the next read cannot immediately repeat the call. If the token expired, a newer verdict prevailed, or the transaction failed, discard the candidate before populating memory or notifying consumers. Read the durable winner for this exact key or stay pending. Never grant coverage based on a lease. A new head or substantive evidence gets its own key and may start while the old ask is blocked.
5. **Let followers read.** A read-only fleet request can reconstruct evidence and read an exact stored verdict. It never enters acquisition, cleans up, starts a provider, or takes over after expiry. A writable follower without a result returns pending within its current caller budget. For production, coalesce one local wait per key, bounded to 64 waits and at most eight read-only checks over one term, with increasing delays and jitter. Release caller and provider slots while waiting. Notify existing subscribers once on a durable result or expiry. At expiry re-evaluate current evidence on demand before competing again. Drop excess waits to normal refresh. Avoid a pending-notification loop. Handle database contention and I/O failure as uncertainty, never permission to dispatch without a claim. Keep synchronous SQLite lock waits off the desktop event loop or use a dedicated short-timeout connection. Do not alter the profile connection's global timeout.

## Recovery and limits

- Process death after acquisition leaves one expiring row. Death inside publication rolls back both changes or commits both. A stale owner can neither install a verdict nor clear its successor. A backwards jump of more than one term can cause early reclamation. A forward jump can cause early recovery. The token protects publication even if the old process resumes.
- A clock rollback after publication can leave a durable verdict dated in the future. Matching evidence remains readable. Different evidence for that PR stays pending until the clock catches up, even if this takes longer than a lease. Each read returns promptly. The probe published at 130,000 ms, then tried a changed head from two other processes at 100,000 ms. Previously both owners called the model and the store rejected both answers. With the admission check they made zero calls and zero writes. At 130,001 ms the changed head could publish again.
- Exactly-once provider execution is impossible to infer from SQLite after an ambiguous external call. A crash after sending, an ignored abort, suspend or a clock jump can cost a second ask. Repeated losses may repeat that cost. The guarantee is one admitted owner per live generation and fenced publication. The existing single verdict row per PR also allows a later miss after different evidence replaces it.
- Keep unavailable answers out of the verdict table. Retain the runtime's existing local failure backoff. Another owner may retry after expiry. A coordinated rollout requires compatible owners on one profile. Older binaries ignore the claim table.
- The prototype captures the final evidence key during lookup in a private runtime, wraps its model port and returns only the fenced publication. Production would also need to guard the shared memory cache against losing candidates. The probe returns pending immediately to followers and exercises explicit later reads. Background notification timing, busy handling, migrations and real provider behavior remain integration work. Before shipping, budget the new production store path separately, including saturated, failing and read-only cases.

## Verification and replay

The probe also exercises a killed child, takeover at the exact expiry boundary, an old reply arriving during takeover, clock rollback, full capacity, model failure, an injected rollback between verdict insert and lease cleanup, strict mode with warm coverage, concurrent WAL reading during an unrelated write reservation, changed evidence and changed head. Removing just the ownership-token comparison in a local mutation caused the resumed owner to return `decision_model_covered` while its successor was still deciding. The unmodified probe returned pending and subsequently read the successor's rejection.

Each ordering scenario starts beyond the previous scenario's clock range. A new runtime shares the process's last evaluation timestamp, so the probe also checks the stored millisecond of the changed head and the subsequent repair. The original schedule stored 130,000 ms for the head scheduled at 100,001 ms.

A local scheduler sweep (seed 5935, 500 schedules) varied arrival, Git, transcript failures, provider resolution, model replies, result observation and forward and backward clock changes with two to four writers plus fleet and strict readers. Each cohort made one external call. The original implementation failed the transcript budget on the first schedule (shrink path `0:0:0:0:0`). The bulk generator stays outside CI.

Run from the repository root with the pinned Node version and a [four-CPU checkout](../local-cpu-checkout.md). The probe creates and removes its own temporary state. No credentials or provider configuration are needed.

```sh
GOMAXPROCS=4 node_modules/.bin/esbuild docs/eval-factory-review-coordination/probe.mjs \
  --platform=node --format=esm --bundle --external:better-sqlite3 \
  --banner:js='import {createRequire} from "node:module"; const require = createRequire(import.meta.url);' \
  --outfile=apps/desktop/.local/cold.mjs
node apps/desktop/.local/cold.mjs
```

Append `--red` to the Node invocation to assert the desired bound against the original runtime. It fails at two owners with two calls instead of one. The normal run checks both the baseline and the prototype on this revision.
