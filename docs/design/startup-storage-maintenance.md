# Startup storage maintenance

Implementation following the operator's review of
[the real-copy investigation](archived-thread-retention.md). The
[SQLite write-volume report](../../apps/desktop/docs/sqlite-write-volume.md#large-profile-startup-reclamation)
records the follow-up measurement on an isolated profile.

## Product behavior

- The setup wizard takes priority. New databases, incomplete onboarding, and
  databases below 100 MiB skip maintenance. Eligible profiles check at startup
  at most once in 24 hours, including unsuccessful or cancelled attempts.
- The current application default is off. First use shows an unchecked option
  to remove archived tool inspection history after seven days. Only changing
  the checkbox saves an explicit override, including toggling on and back off.
  Optimize, cancellation, failures and successful completion preserve an unset
  override. Untouched profiles follow `STORAGE_HISTORY_DEFAULT` on later
  versions; explicit true/false choices take precedence. Subsequent attempts
  run automatically with the effective value; a future true default also
  enables automatic maintenance on first use. “Not now” skips the attempt.
  Existing expiry policies and compaction do not require history removal.
- Hovering or keyboard focus keeps the window open until Close, including
  interaction during the four-second completion grace period. Startup waits for
  the job, not dismissal. The retained window can change the next run's
  preference while the rest of the app runs.
- Progress reports discovery, eligible-thread progress, compaction, recovered
  bytes, cancellation and deferral. Stop kills the isolated worker; committed
  slices remain, and SQLite recovers any interrupted transaction. Remaining work
  is reconsidered at a later eligible startup.
- Retention preserves thread restoration metadata, relationships, worktree
  snapshots, settings, drafts, usage/accounting, search and routing records.
  The optional history sweep covers local tool invocation, alert and analysis
  records, Token Miser objects for the archived backend, and Codex Code Mode
  observations. Token Miser ownership follows the recorded backend, then the
  capture backend, with Codex as the legacy default. A conflicting thread ID
  or a helper charge without a matching usage line prevents object deletion.
  Existing expiry policies continue to apply independently.

## Live collection

Routine tool starts, streamed output and completions no longer populate
`thread_tool_invocations`. Live detectors keep counters and a bounded polling
window in memory. Polling samples reset on restart. The incident explorer
still retains flagged cases and alerts. Explicit **Analyze history** scans
still populate inspection records on request. The removed experimental
tracking preference has no effect on any of these paths.

## One-time retirement of routine tool history

The first admitted database maintenance run after the writer change retires
obsolete routine calls from older versions. This runs in the startup worker
on the existing size and time schedule. It applies to active and archived
threads independently of the archived-history checkbox. Rollout-only runs
skip it. A successful pass, including one with no eligible calls, records
`legacyToolHistoryRetired` in the existing maintenance record. Subsequent
runs skip the scan even when previously recent calls age past seven days.

Only completed or failed live calls below both the current and default warning
thresholds are candidates. Keep truncated, noisy and explicit findings.
Keep entire turns with recent activity (seven days), incomplete items,
ambiguous item IDs, alerts, legacy replay gates or existing turn summaries.
Keep explicitly analyzed threads. For mixed turns, save the later-call counts
for survivors using the same timestamp and invocation-ID ordering as the
incident reader. Historical replay summaries precede live procedure summaries
so they do not displace recent Dreaming evidence.

The worker checks for other live owners under the SQLite writer lock and
requires free space for three database images before processing history.
The one-time transaction includes selection, replay counts, deletion, the
receipt and incremental reclamation of newly freed pages. This intentionally
exceeds the recurring sweep's slice limits to avoid re-writing pages over
many transactions. Interruption rolls the transaction back. Once committed,
the normal checkpoint path can finish a pending shrink without repeating
the migration. No persisted candidate list or per-batch heartbeat is needed.

## Eligibility and ownership

Schema 65 adds an empty `thread_storage_retention` table. There is no historical
backfill, table scan, index rebuild or VACUUM in this migration. Positive archive
events record a receipt; unarchive events remove it. Fresh provider listings
reconcile receipts in the worker. A trustworthy provider archive timestamp can
establish age or move a receipt forward after rearchive. Without one, age begins
at first positive observation. Absence or a disconnected provider never means
deletion. A positive active observation wins over a conflicting archived result.

Retention discovery starts settings discovery and awaits Codex executable
readiness before listing threads. It uses the strict `archive-cleanup` caller
reason, so provider failures reach the maintenance error screen instead of
being interpreted as empty archives. Other startup discovery probes may finish
in the background.

The combined provider listing now forwards `forceRefresh` to its Codex child
request; otherwise a fresh outer request could reuse stale inner results.
No Codex-owned files are accessed.

Admission checks existing profile runtime markers and registered live process
IDs. A transactional metadata claim prevents two maintenance workers from
owning the same profile. A 250 ms read-only ownership check stops work if another
instance appears. There is no heartbeat write or new database lock file.
Archive/unarchive events interrupt maintenance before updating the receipt.
Old writers keep their tables and Token Miser generation fences; an already
running old instance causes deferral. This is conservative process detection,
not a cooperative lock enforced by old binaries: a newly arriving old process
can contend briefly until detected. SQLite still serializes writers, and the
worker uses a 100 ms busy timeout and aborts rather than waiting indefinitely.

For providers without archive timestamps, continuity depends on observed
lifecycle events. An external unarchive/rearchive entirely while PwrAgent is
offline cannot be reconstructed from an unchanged timestamp-free archive
listing. The UI therefore explicitly describes the first-confirmation rule.

## Archived Token Miser cards

Removing a settled Token Miser object leaves its completed card in
`thread_sub_agents`. The monitor ID links the card to the usage line and
`parentTurnId` groups it under the parent turn. Pricing uses the card's
`tokenMiserAccounting` and the totals maintained by SQLite triggers when
the original object is gone. Even an unpriced card contributes to the gate
count. The restored Sub-agents panel uses the task, message, helper identity,
model, usage, timing and completion fields.

Token Miser creates each card already complete. Orphan recovery only checks
unfinished work, so new gate cards omit the process and registry owner IDs.
Older cards keep those IDs until the ledger needs to replace the card for
an accounting or parent-turn change. There is no archive-time rewrite.

On a disposable copy, 53,236 successful cards on 1,108 threads had archive
receipts at least seven days old and no matching object. Of those cards,
52,967 carried pricing data. Stripping both owner IDs reduced the JSON by
7.06 MiB but wrote 106.3 MiB of WAL and freed zero pages. Even inserting
the smaller cards into a fresh copy of the table in rowid order saved only
60 pages of 4 KiB each. The experiment used stored receipts to measure the
cohort. They do not replace fresh archive discovery for actual cleanup.

## Work and disk bounds

Existing Antigravity rollouts have a one-time, automatic pass through this
worker, independent of the database size, daily database check, and history
removal preference. It streams a replacement beside each rollout, preserving
the transcript and keeping the same visible diff windows as an ordinary read.
It replaces a file only when it shrank and kept the same identity and version
since the read began. The final swap serializes with app runtime registration
and defers behind another live instance. A later startup can resume after
cancellation or limited disk space. Unreadable or malformed records keep their
original files, and archive snapshots are kept in place.

`storage-maintenance-worker.ts` runs in an Electron utility process. Each delete
transaction touches one thread and one artifact family, with at most 128 indexed
candidate rows and 256 KiB of logical content plus a fixed row allowance. This
is deliberately below the discussed 10–20-thread ceiling. Statements enumerate
their columns explicitly; schema changes must keep byte accounting current.
Individual oversized records are retained. For Token Miser gates, the worker
advances its cursor past oversized records and gates whose helper charges are
still unsettled. These rows count against the candidate limit. For other
artifact families, a window containing only oversized rows ends that family
for this run.

After an 8 ms transaction or 1 MiB observed WAL growth, the worker halves its
row limit, down to one. It yields five milliseconds between slices. These are
adaptive targets, not guaranteed page/latency limits: indexes, secure-delete,
cache spill and a single record can still exceed a target. If the WAL exceeds
64 MiB, checkpointing either catches up or the job defers behind a pinned reader.
No progress heartbeat is persisted. Atomic, idempotent deletion is the resume
record; the daily attempt and completion markers are stored separately.

Normal expiry runs off main during maintenance. The ordinary hourly GC remains
on main, with an initial sweep deferred to the next timer turn independently of
optional maintenance admission. This preserves expiry for small profiles and
sessions shorter than an hour. Closing the database cancels the pending sweep.
Incremental vacuum is capped at 256 pages; no full rewrite or auto-vacuum
conversion runs in this sweep. Its existing expiry transaction is unchanged.

Reclamation runs after the retention and ordinary expiry sweeps. An
incremental-auto-vacuum database with free pages reclaims up to 32 MiB of
freelist pages per admitted run. Each transaction requests up to 1 MiB of
freelist pages, with a five-millisecond yield between transactions. SQLite can
also remove pointer-map pages as the file shrinks. Before each slice, the worker
checks for at least 8 MiB of free disk space to accommodate WAL frames for
relocated pages and their bookkeeping. If it runs low, it checkpoints any
committed reclamation and defers the remaining slices. A pinned checkpoint
prevents reporting successful reclamation.

An older database without auto-vacuum is eligible for one full rebuild when
its freelist spans at least 64 MiB and at least 10% of the database. The rebuild
enables incremental auto-vacuum for later runs and retains the existing free
disk check of three times the larger of the logical and on-disk sizes before
cleanup. Below the threshold, SQLite can reuse the free pages for later writes. An empty freelist skips
reclamation once the database file reflects the logical size. If the file is
still larger, the worker retries the truncating checkpoint. SQLite performs
all page movement and index rebuilding. Cancellation terminates the worker and keeps
committed changes.

## Validation and repeatable checks

Checked-in regression coverage:

- Admission, daily throttling, seven-day boundary and rearchive reset.
- Restoration and unknown-thread preservation, byte/row slicing, oversized
  records, reopen/resume, live owner exclusion and deferred startup GC.
- Hover retention, completion grace period, editable completed preference,
  cancellation, application quit, a newly arriving profile instance, and IPC
  sender validation.
- Fresh combined-provider listing and existing StateDb creation/migration tests.

The feature has commit budgets in `sqlite-write-budgets.json` and direct WAL
frame budgets in `storage-maintenance-page-budgets.json`. On the synthetic
128 × 1 KiB object fixture, deletion plus its retention fence writes 29 frames
on 29 pages, one commit, 119,512 frame bytes. Incremental reclamation on that
fixture writes one 4,120-byte frame in one transaction. The old full rebuild
wrote 255 frames on the same fixture. Direct frame measurement occurs before
checkpointing because the generic instrumentation samples only prepared DML
and transaction-wrapper WAL growth.
An explicit on/off preference pair writes 12,360 bytes in two commits, with
no writes for repeated identical choices (about **0.0124 MB** per pair).
Daily admission/completion writes 12,360 bytes in two commits, about
**0.0124 MB/day**. The independent initial-expiry fixture removes one expired
browse session in one commit / 12,360 bytes; ten equivalent startups per day
project **0.124 MB/day**, with actual cost depending on expired data and page
layout. One archive/repeat-observation/restore cycle writes 16,480
bytes. At 100 cycles per day that is **1.65 MB/day**. Deletion, reclamation and
checkpoint I/O depend on page layout and are measured separately.

```sh
pnpm test apps/desktop/src/main/__tests__/storage-maintenance.test.ts apps/desktop/src/main/__tests__/storage-maintenance-window.test.ts apps/desktop/src/main/__tests__/state-db.test.ts apps/desktop/src/main/__tests__/state-db-creation.test.ts
pnpm test apps/desktop/src/main/__tests__/backend-registry.test.ts -t 'propagates an authoritative refresh'
pnpm test:sqlite-writes
pnpm typecheck
pnpm lint:eslint
pnpm lint:sql
pnpm lint:codex-storage
pnpm lint:colors
pnpm lint:boundaries
pnpm build
```

A local windowless Electron integration run executed the built utility process
on an entirely synthetic 107,941,888-byte database. It removed 200 eligible old
objects, preserved 200 each for recent/restored/unknown threads and all four
overlays, compacted to 2,297,856 bytes, and passed integrity checking. An immediate
second invocation deferred with no repeat cleanup. These figures are synthetic
validation, not expected operator savings. A headless Chromium check of the built
screen verified layout, hover, opt-in and preference changes after completion.
No live-profile mutation or headed desktop E2E was used for these checks.

The latest full SQLite write survey passed 14,518 tests and hit 12 timeouts
across 11 suites (nine tests skipped). All 11 affected suites plus the two
storage-maintenance suites then passed with normal timeouts and concurrency:
13 files / 1,139 tests passed, one skipped. The preference suites cover leaving
the checkbox untouched, explicit on/off overrides, job bookkeeping, cancellation,
discovery failure and a simulated future default change. Build, workspace typecheck, ESLint (zero
errors; existing warnings), SQL, Codex-storage boundary, renderer-color and
dependency-boundary checks passed. A real utility-process stop followed by a
simulated later eligible attempt also passed integrity and completed successfully
on the synthetic database.
