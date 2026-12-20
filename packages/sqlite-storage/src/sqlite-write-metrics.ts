import { recorder, recordingGeneration, watchRecorder, type Outcome } from "@pwragent/shared/app-observability";
import fs from "node:fs";
import path from "node:path";
import type BetterSqlite3 from "better-sqlite3";
import { SqliteWalSampler, type SqliteWalWrites } from "./sqlite-wal-sampler.js";

/**
 * Opt-in accounting for how much a process makes sqlite write.
 *
 * This exists because PR #1406 shipped a bug nothing could see: tool
 * accounting ran one implicit transaction per streamed 8 KiB command-output
 * chunk, costing 3,693 commits and 58 MB of WAL growth for a single `find /`.
 * The suite passed either way, because every test over that path uses a mocked
 * overlay store — no sqlite is involved, so no assertion could have noticed.
 *
 * What does exercise the real write path is the app: the E2E harness boots
 * Electron against a real `state.db` under a temp `PWRAGENT_HOME`. So the
 * instrumentation lives here, on the database, rather than in a vitest helper
 * — it then covers the E2E app process, dev runs, and the tests that do use a
 * real store, all from one place.
 *
 * Logical counters keep test budgets deterministic. WAL counters measure
 * committed frames and can differ even for identical logical workloads.
 */

export type SqliteTableWriteMetrics = {
  commits: number;
  rowsChanged: number;
  statements: number;
  table: string;
};

export type SqliteWriteMetricsSnapshot = SqliteWriteDelta & {
  label: string;
};

/**
 * **Dev-only.** `rejectDevOnlyEnvVarsInProduction()` in `index.ts` clears this
 * on packaged builds before any consumer reads it, so a shipped app never
 * wraps its database in instrumentation.
 */
export const SQLITE_WRITE_METRICS_ENV = "PWRAGENT_DEV_SQLITE_WRITE_METRICS";

/** Run-scoped JSONL sink that `report-sqlite-writes.mjs` ranks. */
export const SQLITE_WRITE_METRICS_FILE_ENV =
  "PWRAGENT_DEV_SQLITE_WRITE_METRICS_FILE";

const WRITE_STATEMENT = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;
const TABLE_NAME =
  /^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+["'`[]?(\w+)/i;

// The physical sampler also observes statement forms that don't participate
// in the legacy logical budgets. Strip leading comments for this purpose only.
const SQL_PREFIX = /^(?:\s|;|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;
const WITH_STATEMENT = /^WITH\b/i;
const PRAGMA_STATEMENT = /^PRAGMA\b/i;
const TRANSACTION_END = /^(?:COMMIT|END|RELEASE|ROLLBACK)\b/i;

class SqliteWriteMetricsCollector {
  private commits = 0;
  private preparedDmlAttempts = 0;
  private rowsChanged = 0;
  private statements = 0;
  private walBytes = 0;
  private walCommits = 0;
  private walFrames = 0;
  private walSampleErrors = 0;
  private readonly tables = new Map<string, SqliteTableWriteMetrics>();
  revision = 0;

  record(changes: number, committed: boolean, name: string): void {
    this.revision++;
    this.statements++;
    this.rowsChanged += changes;
    const table = this.tables.get(name) ?? {
      commits: 0,
      rowsChanged: 0,
      statements: 0,
      table: name,
    };
    table.statements++;
    table.rowsChanged += changes;
    if (committed) {
      this.commits++;
      table.commits++;
    }
    this.tables.set(name, table);
  }

  recordExplicitCommit(): void {
    this.revision++;
    this.commits++;
  }

  recordDmlAttempt(): void {
    this.revision++;
    this.preparedDmlAttempts++;
  }

  recordWal(writes: SqliteWalWrites): void {
    if (writes.walFrames === 0) return;
    this.revision++;
    this.walBytes += writes.walBytes;
    this.walCommits += writes.walCommits;
    this.walFrames += writes.walFrames;
  }

  recordWalSampleError(): void {
    this.revision++;
    this.walSampleErrors++;
  }

  snapshot(label: string): SqliteWriteMetricsSnapshot {
    return {
      commits: this.commits,
      label,
      preparedDmlAttempts: this.preparedDmlAttempts,
      rowsChanged: this.rowsChanged,
      statements: this.statements,
      tables: [...this.tables.values()].map((table) => ({ ...table })).sort(
        (left, right) => right.commits - left.commits,
      ),
      walBytes: this.walBytes,
      walCommits: this.walCommits,
      walFrames: this.walFrames,
      walSampleErrors: this.walSampleErrors,
    };
  }

  reset(): void {
    this.commits = 0;
    this.preparedDmlAttempts = 0;
    this.rowsChanged = 0;
    this.statements = 0;
    this.walBytes = 0;
    this.walCommits = 0;
    this.walFrames = 0;
    this.walSampleErrors = 0;
    this.tables.clear();
  }
}

/**
 * One collector per process, shared by every attached database. A process
 * opens several (the profile db, a federation fixture's, a test's temp dirs),
 * and the question being asked is always "how much did this run write", not
 * "which file did it land in".
 */
let collector: SqliteWriteMetricsCollector | undefined;
const attached = new WeakMap<BetterSqlite3.Database, (path: string) => void>();
const sampledFiles = new Map<string, {
  sampler: SqliteWalSampler;
  connections: number;
  baselined: boolean;
  pendingMultiple: boolean;
}>();

function attachWalSampler(
  db: BetterSqlite3.Database,
  dbPath: string,
  active: SqliteWriteMetricsCollector,
): (mode?: "single" | "multiple") => void {
  if (db.memory || db.readonly || !dbPath) return () => {};

  // NOOP reports SQLite's own committed end mark without backfilling the
  // database. The pinned SQLite in better-sqlite3 supports this mode.
  let readEndMark: BetterSqlite3.Statement<[], { busy: number; log: number }>;
  try {
    readEndMark = db.prepare("PRAGMA main.wal_checkpoint(NOOP)");
  } catch {
    active.recordWalSampleError();
    return () => {};
  }

  const walPath = `${path.resolve(dbPath)}-wal`;
  const file = sampledFiles.get(walPath) ?? {
    sampler: new SqliteWalSampler(walPath),
    connections: 0,
    baselined: false,
    pendingMultiple: false,
  };
  sampledFiles.set(walPath, file);
  file.connections++;
  const sample = (mode: "baseline" | "single" | "multiple") => {
    try {
      const status = readEndMark.get();
      if (!status || status.busy !== 0) throw new Error("SQLite WAL end mark unavailable");
      active.recordWal(file.sampler.observe(status.log, file.baselined ? mode : "baseline"));
      file.baselined = true;
      if (mode !== "baseline") file.pendingMultiple = false;
    } catch {
      // Profiling must never alter the SQL result or surface its own errors.
      active.recordWalSampleError();
      if (mode !== "baseline") file.pendingMultiple = true;
    }
  };
  // A peer may attach before the connection that ran an exec batch can
  // sample it. Keep the shared cursor until those commits are counted.
  if (!file.pendingMultiple) sample("baseline");

  const originalClose = db.close.bind(db);
  db.close = (() => {
    const wasOpen = db.open;
    const result = originalClose();
    if (wasOpen && --file.connections === 0) sampledFiles.delete(walPath);
    return result;
  }) as typeof db.close;

  return (mode = "single") => {
    if (!db.open) return;
    // A batch can commit writes before leaving a transaction open. Keep
    // scanning for multiple commit markers until this WAL is sampled.
    if (mode === "multiple") file.pendingMultiple = true;
    if (!db.inTransaction) sample(file.pendingMultiple ? "multiple" : "single");
  };
}

function failed(error: unknown): Outcome {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^SQLITE_(BUSY|LOCKED)/.test(code) ? "busy" : "error";
}

// Runtime observation shares the budget wrappers but never enables the WAL sampler.
export function attachSqliteWriteMetrics(params: {
  db: BetterSqlite3.Database;
  dbPath: string;
  budgets?: boolean;
}): void {
  const { db, dbPath } = params;
  const enableBudgets = attached.get(db);
  if (enableBudgets) {
    if (params.budgets !== false) enableBudgets(dbPath);
    return;
  }
  let active: SqliteWriteMetricsCollector | undefined;
  let sampleWal: ReturnType<typeof attachWalSampler> | undefined;
  let totalChanges: BetterSqlite3.Statement | undefined;
  const originalPrepare = db.prepare.bind(db);
  const originalTransaction = db.transaction.bind(db);
  const originalExec = db.exec.bind(db);
  const originalPragma = db.pragma.bind(db);
  let writeStatements = 0;

  const measuredExec = ((source: string) => {
    try {
      return originalExec(source);
    } finally {
      // Even an exec that throws can have committed earlier statements.
      sampleWal?.("multiple");
    }
  }) as typeof db.exec;

  const measuredPragma = ((source, options) => {
    try {
      if (!recorder || !/^(?:main\.)?wal_checkpoint\b/i.test(source)) return originalPragma(source, options);
      const start = performance.now();
      try {
        const result = originalPragma(source, options);
        recorder.recordOperation("sqlite.checkpoint", performance.now() - start,
          Array.isArray(result) && result[0]?.busy ? "busy" : "ok");
        return result;
      } catch (error) {
        recorder.recordOperation("sqlite.checkpoint", performance.now() - start, failed(error));
        throw error;
      }
    } finally {
      sampleWal?.("multiple");
    }
  }) as typeof db.pragma;

  const measuredPrepare = ((source: string) => {
    const statement = originalPrepare(source);
    const sql = source.replace(SQL_PREFIX, "");
    const pragma = PRAGMA_STATEMENT.test(sql);
    const legacyDml = WRITE_STATEMENT.test(source);
    const readOnly = statement.readonly;
    // SQLite's WITH prefix can lead a SELECT or DML. The native statement
    // flag distinguishes them without tokenizing CTE bodies.
    const dml = WRITE_STATEMENT.test(sql) || (WITH_STATEMENT.test(sql) && !readOnly);

    // A few PRAGMAs act at prepare time. Transaction control statements can
    // commit even though sqlite3_stmt_readonly() describes them as read-only.
    if (pragma) sampleWal?.("multiple");
    if (readOnly && !pragma && !dml && !TRANSACTION_END.test(sql)) return statement;

    if (!active && !dml) return statement;
    const table = active && legacyDml ? TABLE_NAME.exec(source)?.[1] ?? "unknown" : "";
    const sampleStatement = () => sampleWal?.(pragma ? "multiple" : "single");
    const countAttempt = () => {
      if (dml) active?.recordDmlAttempt();
    };

    // Classify before execution. A constraint error can itself end the
    // transaction, and an implicit write includes the whole statement.
    const writeKind = (): "sqlite.write" | "sqlite.write.implicit" | undefined => {
      if (!recorder || !dml) return;
      return db.inTransaction ? "sqlite.write" : "sqlite.write.implicit";
    };
    const observeResult = (kind: ReturnType<typeof writeKind>, start: number, outcome: Outcome) => {
      if (kind) recorder?.recordOperation(kind, performance.now() - start, outcome);
      sampleStatement();
    };
    const originalRun = statement.run.bind(statement);
    statement.run = function (...args: unknown[]) {
      if (!active && !recorder) return Reflect.apply(originalRun, statement, args);
      const kind = writeKind();
      const start = kind ? performance.now() : 0;
      countAttempt();
      let outcome: Outcome = "ok";
      try {
        const result = Reflect.apply(originalRun, statement, args);
        if (active && legacyDml) {
          writeStatements++;
          active.record(result.changes, !db.inTransaction, table);
        }
        return result;
      } catch (error) {
        outcome = failed(error);
        throw error;
      } finally {
        observeResult(kind, start, outcome);
      }
    };

    if (!active && !statement.reader) return statement;
    const afterStatement = <Result>(execute: (...args: unknown[]) => Result) =>
      (...args: unknown[]): Result => {
        if (!active && !recorder) return execute(...args);
        countAttempt();
        const kind = writeKind();
        const start = kind ? performance.now() : 0;
        let outcome: Outcome = "ok";
        try {
          return execute(...args);
        } catch (error) {
          outcome = failed(error);
          throw error;
        } finally {
          observeResult(kind, start, outcome);
        }
      };
    statement.get = afterStatement(statement.get.bind(statement));
    statement.all = afterStatement(statement.all.bind(statement));

    const originalIterate = statement.iterate.bind(statement);
    statement.iterate = (...args: unknown[]) => {
      if (!active && !recorder) return originalIterate(...args);
      countAttempt();
      const kind = writeKind();
      const start = kind ? performance.now() : 0;
      const generation = recordingGeneration;
      let iterator: ReturnType<typeof originalIterate>;
      try {
        iterator = originalIterate(...args);
      } catch (error) {
        observeResult(kind, start, failed(error));
        throw error;
      }
      // SQLite finishes RETURNING on exhaustion, early close or failure.
      let finished = false;
      const complete = (outcome: Outcome) => {
        if (finished) return;
        finished = true;
        observeResult(generation === recordingGeneration ? kind : undefined, start, outcome);
      };
      const next = iterator.next.bind(iterator);
      iterator.next = () => {
        try {
          const result = next();
          if (result.done) complete("ok");
          return result;
        } catch (error) {
          complete(failed(error));
          throw error;
        }
      };
      const finish = iterator.return?.bind(iterator);
      if (finish) {
        iterator.return = () => {
          try {
            const result = finish();
            complete("ok");
            return result;
          } catch (error) {
            complete(failed(error));
            throw error;
          }
        };
      }
      return iterator;
    };
    return statement;
  }) as typeof db.prepare;

  // Only the transaction factory must be installed before recording starts:
  // callers cache its return value and can invoke it after the runtime switch.
  // Keep native statement preparation and pragmas when neither sink needs them.
  const syncMethods = () => {
    if (!db.open) return;
    if (active || recorder) {
      db.prepare = measuredPrepare;
      db.pragma = measuredPragma;
    } else {
      if (db.prepare === measuredPrepare) Reflect.deleteProperty(db, "prepare");
      if (db.pragma === measuredPragma) Reflect.deleteProperty(db, "pragma");
    }
  };
  const startBudgets = (path: string) => {
    if (active) return;
    active = collector ??= new SqliteWriteMetricsCollector();
    registerProcessExitFlush();
    totalChanges = originalPrepare("SELECT total_changes() AS changes");
    sampleWal = attachWalSampler(db, path, active);
    db.exec = measuredExec;
    syncMethods();
  };
  attached.set(db, startBudgets);
  if (params.budgets !== false) startBudgets(dbPath);
  else {
    watchRecorder(syncMethods);
    syncMethods();
  }

  // `transaction()` hands back a callable that also carries .default /
  // .deferred / .immediate / .exclusive variants. They are NOT enumerable, so
  // copying them with Object.assign silently loses them and every
  // `tx.immediate(...)` caller dies with "is not a function" — which is how
  // `pr-auto-dispatch.test.ts` caught the first version of this. Wrap each
  // variant explicitly instead.
  db.transaction = ((fn: (...args: unknown[]) => unknown) => {
    let entry: number | undefined;
    let exit = 0;
    let callbackError: unknown;
    let needsRollback = false;
    let phase: "sqlite.begin" | "sqlite.rollback" | "sqlite.commit" = "sqlite.begin";
    const wrapped = originalTransaction(function (this: unknown, ...args: unknown[]) {
      if (entry === undefined) return Reflect.apply(fn, this, args);
      phase = "sqlite.rollback";
      recorder?.recordOperation("sqlite.begin", performance.now() - entry, "ok");
      entry = undefined;
      const callbackStart = performance.now();
      try {
        const value = Reflect.apply(fn, this, args);
        phase = "sqlite.commit";
        return value;
      } catch (error) {
        recorder?.recordOperation("sqlite.callback", performance.now() - callbackStart, failed(error));
        callbackError = error;
        needsRollback = db.inTransaction;
        throw error;
      } finally {
        exit = performance.now();
      }
    }) as unknown as Record<string, unknown>;
    const countTransaction = (transactionFn: (...args: unknown[]) => unknown) =>
      function (this: unknown, ...args: unknown[]) {
        if (!active && !recorder) return Reflect.apply(transactionFn, this, args);
        const nested = db.inTransaction;
        const before = writeStatements;
        const beforeChanges = (totalChanges?.get() as { changes: number } | undefined)?.changes;
        const sink = !nested && recorder;
        if (sink) {
          entry = performance.now();
          phase = "sqlite.begin";
        }
        try {
          const result = Reflect.apply(transactionFn, this, args);
          if (sink) sink.recordOperation("sqlite.commit", performance.now() - exit, "ok");
          if (active && totalChanges && !nested && (writeStatements !== before
            || (totalChanges.get() as { changes: number }).changes !== beforeChanges)) {
            active.recordExplicitCommit();
          }
          return result;
        } catch (error) {
          if (sink && phase === "sqlite.rollback") {
            // better-sqlite3 rethrows the original callback error after a
            // successful undo. Only a failed undo replaces that exception.
            const elapsed = performance.now() - exit;
            if (needsRollback) {
              sink.recordOperation("sqlite.rollback", elapsed, Object.is(error, callbackError) ? "ok" : failed(error));
            }
          } else if (sink) {
            sink.recordOperation(phase, performance.now() - (entry ?? exit), failed(error));
          }
          throw error;
        } finally {
          if (sink) {
            entry = undefined;
            callbackError = undefined;
          }
          if (!nested) sampleWal?.();
        }
      };
    const counted = countTransaction(
      wrapped as unknown as (...args: unknown[]) => unknown,
    ) as unknown as Record<string, unknown>;
    for (const variant of ["default", "deferred", "immediate", "exclusive"]) {
      const original = wrapped[variant];
      if (typeof original === "function") {
        Object.defineProperty(counted, variant, {
          configurable: true,
          value: countTransaction(original as (...args: unknown[]) => unknown),
          writable: true,
        });
      }
    }
    return counted;
  }) as unknown as typeof db.transaction;
}

export type SqliteWriteDelta = SqliteWalWrites & {
  /** Legacy logical write transactions, retained for deterministic budgets. */
  commits: number;
  preparedDmlAttempts: number;
  rowsChanged: number;
  statements: number;
  tables: SqliteTableWriteMetrics[];
  walSampleErrors: number;
};

/**
 * Measure only what `run` does.
 *
 * This is the seam that separates a scenario's cost from the cost of getting
 * ready to run it. Opening a database, applying migrations, and seeding rows
 * all happen outside the callback and are excluded by construction — no
 * classifying of writes after the fact, no guessing which INSERT was "setup".
 * A budget written against this therefore tracks the feature, and stays put
 * when a test's fixtures grow.
 */
export async function measureSqliteWrites<T>(
  run: () => T | Promise<T>,
): Promise<{ result: T; writes: SqliteWriteDelta }> {
  const before = collector?.snapshot("");
  const result = await run();
  const after = collector?.snapshot("");
  return { result, writes: diffSnapshots(before, after) };
}

function diffSnapshots(
  before: SqliteWriteMetricsSnapshot | undefined,
  after: SqliteWriteMetricsSnapshot | undefined,
): SqliteWriteDelta {
  if (!after) {
    return {
      commits: 0, preparedDmlAttempts: 0, rowsChanged: 0, statements: 0, tables: [],
      walBytes: 0, walCommits: 0, walFrames: 0, walSampleErrors: 0,
    };
  }
  const baseline = new Map(
    (before?.tables ?? []).map((table) => [table.table, table]),
  );
  const tables: SqliteTableWriteMetrics[] = [];
  for (const table of after.tables) {
    const start = baseline.get(table.table);
    const delta = {
      commits: table.commits - (start?.commits ?? 0),
      rowsChanged: table.rowsChanged - (start?.rowsChanged ?? 0),
      statements: table.statements - (start?.statements ?? 0),
      table: table.table,
    };
    if (delta.statements > 0) {
      tables.push(delta);
    }
  }
  return {
    commits: after.commits - (before?.commits ?? 0),
    preparedDmlAttempts: after.preparedDmlAttempts - (before?.preparedDmlAttempts ?? 0),
    rowsChanged: after.rowsChanged - (before?.rowsChanged ?? 0),
    statements: after.statements - (before?.statements ?? 0),
    tables: tables.sort((left, right) => right.commits - left.commits),
    walBytes: after.walBytes - (before?.walBytes ?? 0),
    walCommits: after.walCommits - (before?.walCommits ?? 0),
    walFrames: after.walFrames - (before?.walFrames ?? 0),
    walSampleErrors: after.walSampleErrors - (before?.walSampleErrors ?? 0),
  };
}

export function isSqliteWriteMetricsEnabled(): boolean {
  const enabled = process.env[SQLITE_WRITE_METRICS_ENV];
  return Boolean(enabled && enabled !== "0");
}

export function readSqliteWriteMetrics(
  label = "current",
): SqliteWriteMetricsSnapshot | undefined {
  return collector?.snapshot(label);
}

export function resetSqliteWriteMetrics(): void {
  collector?.reset();
}

/**
 * Append the current totals as one JSON line. The vitest setup and the E2E
 * harness both point `PWRAGENT_DEV_SQLITE_WRITE_METRICS_FILE` at a run-scoped
 * file so `report-sqlite-writes.mjs` can rank whatever produced it.
 */
let flushedRevision = 0;
let exitFlushRegistered = false;

export function flushSqliteWriteMetrics(label: string): void {
  const target = process.env[SQLITE_WRITE_METRICS_FILE_ENV];
  const snapshot = collector?.snapshot(label);
  if (!target || !snapshot || !(snapshot.statements || snapshot.commits
    || snapshot.preparedDmlAttempts || snapshot.walCommits || snapshot.walSampleErrors)) {
    return;
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.appendFileSync(target, `${JSON.stringify(snapshot)}\n`);
    flushedRevision = collector?.revision ?? 0;
  } catch {
    // Instrumentation must never fail a run it is only observing.
  }
}

/**
 * The app never calls `flushSqliteWriteMetrics` itself — it has no idea when a
 * "run" ends — so a process that opened an instrumented database writes its
 * totals out as it exits. This is what makes an E2E run report at all: the
 * Electron main process is the thing doing the writing, and Playwright's
 * teardown only sees the file it leaves behind.
 *
 * `appendFileSync` is safe in an `exit` handler; async work there would not
 * run. A process killed with SIGKILL reports nothing, which is the honest
 * outcome — nothing can be flushed from a process that is already gone.
 */
function registerProcessExitFlush(): void {
  if (exitFlushRegistered) {
    return;
  }
  exitFlushRegistered = true;
  process.once("exit", () => {
    // Vitest can explicitly flush. Skip if no more work was recorded.
    if (!collector || collector.revision === flushedRevision) return;
    flushSqliteWriteMetrics(resolveProcessLabel());
  });
}

function resolveProcessLabel(): string {
  const fixture = process.env.PWRAGENT_REPLAY_FIXTURE_PATH;
  if (fixture) {
    // One spec drives one replay fixture, so its directory names the run
    // better than a pid does.
    return `fixture:${path.basename(path.dirname(fixture))}`;
  }
  return `pid:${process.pid}`;
}
