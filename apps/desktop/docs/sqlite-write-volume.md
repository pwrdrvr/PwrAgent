# Sqlite Write-Volume Instrumentation

Moved from [apps/desktop/AGENTS.md](../AGENTS.md), which keeps a summary and
says when to read this document. Relative links were updated for this location.

## Sqlite Write-Volume Instrumentation

PR #1406 fixed tool accounting running one implicit transaction per streamed
8 KiB command-output chunk: **3,693 commits and 58 MB of WAL growth** for a
single `find /`, to persist about nineteen integer counters. The whole suite
passed either way. It had to be found by hand.

A suite that mocks the overlay store cannot observe SQLite writes. The collector
attaches to real test databases and live development stores after schema
setup, including the desktop E2E database under a temporary `PWRAGENT_HOME`.
The implementation lives in
[`packages/sqlite-storage/src/sqlite-write-metrics.ts`](../../../packages/sqlite-storage/src/sqlite-write-metrics.ts).

### Reading the counters

| Field | What it measures |
|---|---|
| `preparedDmlAttempts` | Calls to `.run()`, `.get()`, `.all()`, or `.iterate()` on a prepared statement running INSERT, UPDATE, DELETE or REPLACE, including a leading comment or CTE. Includes execution errors, zero-row matches and work later rolled back. Preparing a statement alone adds zero. |
| `commits`, `statements`, `rowsChanged`, `tables` | The existing logical budget counters. A successful matching `.run()` contributes a statement and its returned row count, including inside a transaction that later rolls back. Autocommit runs contribute one logical commit even when no rows match. A successful outer `db.transaction()` contributes one when its wrapped statements or SQLite's `total_changes()` indicate write activity. |
| `walCommits`, `walFrames`, `walBytes` | SQLite commits that reached the WAL, the frames through their commit markers, and their encoded bytes. A frame contributes one page plus its 24-byte header. Each newly observed WAL generation with a commit contributes its 32-byte header. |
| `walSampleErrors` | Failed end-mark or WAL-header reads. A nonzero count indicates that the physical figures may be incomplete. |

SQLite's `wal_checkpoint(NOOP)` provides the current committed end mark
without copying pages into the main database. The collector checks the WAL
header, salts and commit frame at that end mark. A batch can contain several
commits, so the collector steps through its new frame headers. Following a
checkpoint, SQLite can reuse the same file with a new set of salts. Reused
frames count even when the file stays the same size. Stale tail frames and
uncommitted cache spill do not contribute. The real-storage tests check the
figures against an independent WAL reader that validates rolling checksums
over both frame headers and payloads.
[SQLite WAL file format](https://sqlite.org/fileformat2.html#walformat)
[SQLite checkpoint modes](https://sqlite.org/c3ref/wal_checkpoint_v2.html)

### Measurement limits

- Use a dedicated profile and avoid other writers to the measured files. WAL
  observations are per file and can include writes by another process between
  samples. The collector samples the main database of each instrumented
  connection. SQLite `ATTACH` databases, rollback journals and memory-only
  databases are outside the WAL figures.
- The sampling boundaries are prepared statement execution, completed
  write iterators, `db.transaction()`, `db.exec()` and `db.pragma()`.
  When an `exec()` batch leaves a transaction open, the collector counts the
  batch's commit markers at the next successful sample, typically after
  `COMMIT` or `ROLLBACK`. Attaching another connection to the same path
  preserves the pending sample.
  Prepared DML attempts exclude opaque `exec()` batches and failed prepares.
  The WAL figures include observable commits from `exec()` and maintenance such as
  `incremental_vacuum` and `optimize`. An `exec()` batch that checkpoints
  and rewrites earlier commits, or auto-checkpoints and reuses the WAL
  several times, can hide earlier generations between samples. Use separate
  calls for checkpoint and write operations when measuring them.
- WAL byte totals describe committed frame bytes. Main-file checkpoint
  writes, cache-spill rewrites, filesystem allocation and fsync traffic
  are outside that measure. Durability on power loss follows SQLite's
  `synchronous` setting and the filesystem. Batch commit counts assume
  the stock SQLite VFS, which uses powersafe overwrite by default.
  A custom VFS that repeats commit frames for sector padding can inflate
  batch commit counts.
- Setup and migrations happen before attachment. To exclude workload setup,
  place it outside the callback passed to `measureSqliteWrites`.

### Running it

```bash
pnpm test:sqlite-writes                       # whole suite, then the ranking
pnpm test:sqlite-writes apps/desktop/src/main/__tests__/state-db.test.ts
```

Desktop E2E enables metrics by default and prints the ranking at teardown in
the run log (`e2e.log` on the lab guest). Set
`PWRAGENT_DEV_SQLITE_WRITE_METRICS=0` to opt out. Unpackaged development runs
can enable the same collector with `PWRAGENT_DEV_SQLITE_WRITE_METRICS=1` and
set `PWRAGENT_DEV_SQLITE_WRITE_METRICS_FILE` for JSONL output. Packaged
desktop startup clears these variables before it opens storage.

### Things that will bite you

- **Attach after migrations, not before.** Schema migrations commit once per
  version on a fresh database. A suite that opens a temp db per test would
  otherwise rank whichever file opened the most databases as the heaviest
  writer — the first version of this reported 164 commits for 16 statements.
- **Instrumentation must be invisible to the code it measures.**
  better-sqlite3 hangs `.default` / `.deferred` / `.immediate` / `.exclusive`
  off the callable `transaction()` returns, and they are **not enumerable**.
  Copying with `Object.assign` drops them and every `tx.immediate(...)` caller
  dies with "is not a function"; `pr-auto-dispatch.test.ts` is what caught it.
- **A zero is not a clean bill of health.** A test file that mocks its store
  reports zero writes no matter what it does in production. Read the ranking
  as "of the code that touched real sqlite, here is the order", never as
  coverage.

### Known baselines

These historical measurements used the original collector's logical commit
counts and WAL file growth. The current report labels those fields separately
when it reads an older JSONL file.

| Path | Cost |
|---|---|
| Streamed command output, per-chunk (pre-#1406) | 3,693 commits / 58 MB WAL for one `find /` |
| Streamed command output, coalesced (today) | 34 commits / 0.54 MB for the same command |
| Environment action output, row rewritten per 500 ms snapshot (former) | 122 commits / 2.9 MB for one minute of output |
| Environment action output, in memory until a run boundary (today) | 2 commits / 74 KB per run, whatever its length |
| Former 10-second runtime lease heartbeats | 720 commits / 2.7 MB per hour (~65 MB/day) |
| PID-owned messaging + federation leases, idle hour | 0 commits / 0 MB WAL |
| PID-owned lease lifecycle (register, acquire/release both, exit) | 6 commits / ~93 KB WAL |
| PID-owned dead-owner observation + takeover, both leases | 5 commits / ~72 KB WAL |
| Whole vitest suite | 51 sources / ~3,000 commits / ~27 MB WAL |
| One replay E2E spec | ~28 commits across two Electron processes |

The former idle figure came from two 10-second sqlite renewal loops. Runtime
leases now register one process identity and verify its PID, instance ID, and
start time against the existing profile runtime marker only when a challenger
tries to acquire messaging or federation. A confirmed dead-owner observation
is persisted and becomes reclaimable after one minute, even if the PID is
reused in the meantime. Holding either lease adds no sqlite timer and no idle
sqlite writes. A process that is alive but hung retains ownership while its
profile marker remains fresh; this deliberately favors preventing dual owners
over preempting a possibly healthy process.

### Transcript accounting indexes

The original [usage flush budget](../src/main/__tests__/thread-usage-flush-write-budget.test.ts)
measured 24 single-line storage flushes after seeding a 256-turn ledger.
Each measured turn is inserted and then updated by three more observations.
The control drops the three transcript accounting indexes. Both runs made
24 commits per scenario.

| Turn row | Control WAL bytes | Indexed WAL bytes | Indexed MB/day | Added MB/day |
| --- | ---: | ---: | ---: | ---: |
| Priced root | 1,446,120 | 1,433,760 | 215.06 | −1.85 |
| Unpriced root | 1,454,360 | 1,557,360 | 233.60 | 15.45 |
| Priced child | 1,536,760 | 1,635,640 | 245.35 | 14.83 |
| Unpriced child | 1,516,160 | 1,911,680 | 286.75 | 59.33 |

The projection assumes one continuously active thread flushing once per second
for one hour per day. It multiplies measured bytes per flush by 3,600 and uses
decimal MB. The priced root row is outside all three partial indexes. Its
three-frame difference reflects SQLite page layout in this sample. An
unpriced child turn row can enter all three indexes.

### Live usage flushes on Dec 1, 2026

A 30-minute M5 Max capture of packaged 1.6.0-prerelease.5 observed 4,824 WAL
commits and 51 recycles. At least 203 MiB of WAL frames and 39.7 MiB of sampled
checkpoint page copies accompanied 3.28 MiB of database growth. Usage lines,
turns and their indexes dominated the repeatedly checkpointed pages.
Antigravity rollouts grew 0.91 MiB. Startup maintenance had already
reclaimed 158.6 MiB before the capture began.

The matched replay sends synthetic Antigravity-style billing notifications
through the owner to real SQLite. It seeds 128 settled turns outside the
measurement and disables WAL auto-checkpointing so each phase's frame bytes
and commit markers survive for inspection. The repeated scenario delivers
each report three times in separate flush windows.

| Workload | 1.5.2 WAL commits / statements / MiB | 1.6.0-prerelease.5 | Updated code |
| --- | ---: | ---: | ---: |
| 24 model calls in six turns | 30 / 54 / 1.505 | 30 / 54 / 1.615 | 30 / 54 / 0.695 |
| Same calls, with 48 duplicate reports | 78 / 150 / 4.381 | 78 / 150 / 4.664 | 30 / 102 / 0.727 |
| 240 tool-output chunks in 24 flush windows | 26 / 26 / 0.413 | 26 / 26 / 0.413 | 26 / 26 / 0.413 |
| 30-minute idle usage and tool drain | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 |

Of the prerelease's 1,693,320 active billing frame bytes, 1,240,120
belonged to usage lines and their indexes, 346,080 to usage turns and their
indexes, and 98,880 to pricing summaries. The updated code wrote 498,520,
123,600 and 98,880 bytes to those groups, respectively. Each version
executed 24 line statements and 30 turn statements, including six terminal
writes. The summary trigger's pages are visible in the WAL attribution.
Observed WAL growth also includes the 32-byte file header.
One empty hourly expiry sweep executed 16 write statements and produced
zero WAL frames on all three builds.

Changed billing updates now leave stable usage-line keys and unchanged turn
metadata out of the write. An exact repeat produces zero WAL frames when the
aggregate and its pricing summary are current. When turn metadata changes
without a billing change, the same transaction refreshes the usage line's
timestamp so startup repair sees the recent observation. The new peak-context
fixture wrote one commit, two statements, and 20.6 KB of WAL. At one such
observation per second for one hour each day, the full operation projects
about 74 MB/day. The generic instrumentation still counts an exact repeat's
attempted turn upsert as a transaction. The real-storage budget checks the WAL directly
to distinguish that attempt from a durable commit. At one model call per
second for one active hour per day with the measured turn mix, the changing
usage path projects about **109 MB/day** of WAL, down from **254 MB/day**.
The workload controls compare versions and the patch. They do not estimate
the share of each feature in the packaged capture.

Usage checkpoints join that same transaction. When an update to a usage line
falls in a later 5-minute step than the line's previous update, one row keeps
the totals being replaced. The `usage-checkpoints-long-turn` budget measures
120 flushes over 20 minutes: no added commit, five added rows, and 20.6 KB of
added WAL, about 4.1 KB a row. A line adds at most 12 rows an hour, and an idle
or repeated reading adds none. Ten turns reporting for eight hours a day
project 960 rows, or about **4 MB/day**.

The existing Codex cadence runner provided a second control with 20,000
seeded usage rows and five samples per case. During the active phase, median
WAL bytes for 600 changing samples fell from 3,971,712 to 1,516,192, a **62%**
reduction. Median bytes for 600 repeated samples fell from 3,971,712 to
82,432, a **98%** reduction. With ten changing turns, median bytes fell from
4,243,632 to 1,788,112, a **58%** reduction. The corresponding
1.5.2 medians were 3,724,512, 3,724,512 and 3,996,432 bytes. The idle phase
made zero writes.

### Large-profile startup reclamation

A generated 1.14 GiB incremental-auto-vacuum profile held about 49,500
synthetic 24 KB gate records. Retention removed 6,650 eligible archived
records and preserved the others. The delete phase made 670 prepared write
statements and 666 WAL commits, wrote 24.9 MiB of frames, and left 156.1 MiB
of freelist pages. Its separate truncating checkpoint copied about 1.53 MiB
of distinct pages. Both paths passed SQLite integrity checking with all
42,850 retained records and the archived records removed.

| Reclamation phase | WAL commits | WAL frames (MiB) | Checkpoint page copies (MiB) | Database shrink (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Prerelease policy, full rebuild after retention | 2 | 1,015.1 | 1,009.2 | 156.49 |
| Prerelease policy, full rebuild the next day | 1 | 1,015.1 | 1,009.2 | 0 |
| Updated policy, first daily pass | 32 | 33.3 | 32.1 | 32.04 |
| Updated policy, total across five daily passes | 157 | 162.1 | 156.5 | 156.26 |
| Updated policy, sixth pass with no freelist pages | 0 | 0 | 0 | 0 |

The bounded policy cut cumulative frame bytes by **84%** and checkpoint page
copies by **84.5%** to recover nearly the same disk space on this layout.
Under backlog, the first pass cost about 34.9 MB WAL plus 33.6 MB of
checkpoint copies for one admitted day. The old rebuild cost about 1,064 MB
WAL plus 1,058 MB of copies every admitted day, including days with no pages
to reclaim. These are SQLite frame and page-copy counts. They exclude temporary
VACUUM scratch I/O and filesystem or device write amplification.

### Antigravity compaction accounting

The [ACP compaction budget](../src/main/__tests__/thread-acp-compaction-write-budget.test.ts)
compares three completed turns with the same billed usage and cost. The
measured scenarios add ordinary fill and one compact request. The no-shrink
scenario flushes billing before completion, as does its control.

| Scenario | Control commits | Measured commits | Control WAL bytes | Measured WAL bytes |
| --- | ---: | ---: | ---: | ---: |
| Steered, shrink verified | 3 | 3 | 218,360 | 243,080 |
| Idle, no shrink on first fill | 6 | 6 | 230,720 | 238,960 |
| Idle, shrink verified by a fresh owner | 3 | 3 | 218,360 | 148,320 |

Streamed fill, cached replays, duplicate terminal events, and time spent
waiting add zero commits. Confirmation and its marker share the next ordinary
turn's completion transaction. WAL bytes depend on page layout and the
checkpoint at reopen. Using the largest observed increase, 24,720 bytes per
compaction at ten compactions per day projects about 0.247 MB of additional
WAL per day.

The completion lookup reuses the live root billing index. Idle compaction
seeks the latest completed ACP root turn with a recorded fill in a partial
index. An in-memory probe varied target turns and unrelated billed lines
independently from 1,000 to 4,000. Completion held at 85 SQLite VM steps and
idle baseline lookup at 89. Before indexing, the largest tested cases took
25,078 and 68,077 steps respectively.

A separate file-backed run settled 64, 128, and 256 ordinary ACP turns with
and without the idle baseline index. Each turn made one existing commit in
both configurations. The index added about 4.1–4.6 KB of WAL per turn in
these runs, or about 0.46 MB/day at 100 ordinary ACP turns. It also adds one
4,120-byte frame to the maintenance fixture's VACUUM.

An unbilled cancellation makes one terminal commit (8,240 WAL bytes) when
its ordinary fill retires a pending compaction. When billing has already
flushed, a stop followed by provider failure makes two terminal commits
(12,360 WAL bytes). The stop commits timing immediately, and settlement
commits context. The control without a fill makes one commit (4,120 WAL
bytes). Each case adds about 0.082 MB of WAL per day at ten occurrences per
day.

### Write budgets

[`src/main/__tests__/fixtures/sqlite-write-budgets.json`](../src/main/__tests__/fixtures/sqlite-write-budgets.json)
records what each measured scenario costs, and
`sqlite-write-metrics.test.ts` fails when one moves:

```
sqlite write budget "streamed-command-output" changed.
  budget:   2 commits, 2 statements, 2 rows (~36 KB WAL)
  measured: 501 commits, 501 statements, 501 rows (~2820 KB WAL)
```

That is the pre-#1406 write pattern being caught automatically. Note the
budget: **2 commits for 501 streamed events**, because commits must not scale
with events.

**Setup is excluded by construction.** `measureSqliteWrites(fn)` measures only
what the callback does, so opening the database, applying migrations, and
seeding fixtures all sit outside it. A budget therefore tracks the feature and
stays put when a test grows more setup — no classifying writes after the fact,
no arguing about which INSERT was "arrange".

**Budgets assert the deterministic logical counters.** Logical commits,
successful DML runs and rows changed follow the code path. `observedWalBytes`
is a diagnostic sample because page fill and checkpoint timing can affect it.
The budget flags a previously observable WAL measurement that returns zero
bytes. The WAL oracle verifies exact bytes separately against the frames
written by its fixture.

Deviation fails in **both** directions. An increase is the regression this
exists to catch; a decrease means the budget has gone stale and would stop
catching anything, so lowering it is a deliberate act.

### Adding a budget

Any new write path that fires per command, per turn, per item, per streamed
event, or on a timer gets one. Wrap the feature — not its setup — and name the
scenario:

```ts
const { writes } = await measureSqliteWrites(async () => {
  // drive the feature
});
expectSqliteWriteBudget({
  note: "what one unit of work is, in words",
  scenario: "my-feature",
  writes,
});
```

Then record it with `UPDATE_SQLITE_WRITE_BUDGETS=1 pnpm test <file>` and commit
the JSON. Re-record the same way when a change moves a number **on purpose**,
and say why in the commit message — the point of the file is that a write-cost
change shows up as a reviewable line in a diff instead of never showing up at
all.

Before recording, do the projection: writes/second × how long a real session
runs → MB/day. If it looks excessive, raise it rather than baking it in. A
budget is a record of what a path costs, not permission for it to cost that.
