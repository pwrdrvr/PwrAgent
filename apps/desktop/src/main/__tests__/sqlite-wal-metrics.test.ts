import fs, { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { expect, it, vi } from "vitest";
import {
  attachSqliteWriteMetrics,
  flushSqliteWriteMetrics,
  measureSqliteWrites,
  resetSqliteWriteMetrics,
  SQLITE_WRITE_METRICS_ENV,
  SQLITE_WRITE_METRICS_FILE_ENV,
} from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";

function openFixture() {
  const directory = mkdtempSync(path.join(tmpdir(), "pwragent-wal-metrics-"));
  const dbPath = path.join(directory, "state.db");
  const db = new BetterSqlite3(dbPath);
  db.pragma("page_size = 1024");
  db.pragma("auto_vacuum = INCREMENTAL");
  db.pragma("journal_mode = WAL");
  db.pragma("wal_autocheckpoint = 0");
  db.pragma("synchronous = NORMAL");
  db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, payload BLOB)");
  attachSqliteWriteMetrics({ db, dbPath });
  return {
    db,
    directory,
    walPath: `${dbPath}-wal`,
    close() {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

// Independent disk oracle. Check each rolling checksum including the page
// payload, and stop at stale tail bytes or a partial frame after a WAL reset.
function readWal(walPath: string) {
  const wal = readFileSync(walPath);
  if (wal.length === 0) return { bytes: 0, commits: 0, frames: 0, salts: "" };
  const magic = wal.readUInt32BE(0);
  expect([0x377f0682, 0x377f0683]).toContain(magic);
  const word = magic === 0x377f0682
    ? (offset: number) => wal.readUInt32LE(offset)
    : (offset: number) => wal.readUInt32BE(offset);
  let first = 0;
  let second = 0;
  const checksum = (start: number, end: number) => {
    for (let offset = start; offset < end; offset += 8) {
      first = (first + word(offset) + second) >>> 0;
      second = (second + word(offset + 4) + first) >>> 0;
    }
  };
  checksum(0, 24);
  expect([first, second]).toEqual([wal.readUInt32BE(24), wal.readUInt32BE(28)]);
  const pageSize = wal.readUInt32BE(8);
  const frameSize = pageSize + 24;
  const salts = wal.toString("hex", 16, 24);
  let commits = 0;
  let frames = 0;
  for (let offset = 32; offset + frameSize <= wal.length; offset += frameSize) {
    if (wal.toString("hex", offset + 8, offset + 16) !== salts) break;
    checksum(offset, offset + 8);
    checksum(offset + 24, offset + frameSize);
    if (first !== wal.readUInt32BE(offset + 16) || second !== wal.readUInt32BE(offset + 20)) break;
    if (wal.readUInt32BE(offset + 4) === 0) continue;
    commits++;
    frames = (offset - 32) / frameSize + 1;
  }
  return { bytes: frames ? 32 + frames * frameSize : 0, commits, frames, salts };
}

it("matches committed WAL frames through growth, checkpoint reuse and truncation", async () => {
  const { db, walPath, close } = openFixture();
  try {
    const insert = db.prepare("INSERT INTO entries VALUES (?, zeroblob(?))");
    const before = readWal(walPath);
    const growth = await measureSqliteWrites(() => insert.run(1, 32768));
    const grown = readWal(walPath);
    expect(grown.salts).toBe(before.salts);
    expect(growth.writes).toMatchObject({
      commits: 1, preparedDmlAttempts: 1, walCommits: 1,
      walFrames: grown.frames - before.frames, walBytes: grown.bytes - before.bytes,
    });

    expect(db.pragma("wal_checkpoint(NOOP)")).toEqual([{
      busy: 0, log: grown.frames, checkpointed: 0,
    }]);
    resetSqliteWriteMetrics();
    const size = statSync(walPath).size;
    for (const mode of ["PASSIVE", "RESTART", "TRUNCATE"] as const) {
      const checkpoint = await measureSqliteWrites(() => db.pragma(`wal_checkpoint(${mode})`));
      expect(checkpoint.writes).toMatchObject({ walCommits: 0, walFrames: 0, walBytes: 0 });
      const previous = readWal(walPath);
      const reused = await measureSqliteWrites(() => insert.run(null, 0));
      const current = readWal(walPath);
      expect(current.salts).not.toBe(previous.salts);
      if (mode !== "TRUNCATE") expect(statSync(walPath).size).toBe(size);
      expect(reused.writes).toMatchObject({
        walCommits: current.commits, walFrames: current.frames, walBytes: current.bytes,
        walSampleErrors: 0,
      });
    }

    // Auto-checkpoint at one frame. Both inserts reuse the WAL in separate
    // calls and each must contribute the full size of its generation.
    db.pragma("wal_autocheckpoint = 1");
    const first = await measureSqliteWrites(() => insert.run(null, 0));
    const autoCheckpointed = readWal(walPath);
    const second = await measureSqliteWrites(() => insert.run(null, 0));
    const autoReused = readWal(walPath);
    expect(first.writes.walCommits).toBe(1);
    expect(autoReused.salts).not.toBe(autoCheckpointed.salts);
    expect(second.writes).toMatchObject({ walCommits: 1, walBytes: autoReused.bytes });
  } finally {
    close();
  }
});

it("separates failed, empty and rolled-back DML from WAL commits", async () => {
  const { db, walPath, close } = openFixture();
  try {
    const insert = db.prepare("INSERT INTO entries VALUES (?, NULL)");
    insert.run(1);
    db.pragma("cache_size = 8");
    const spill = db.prepare("INSERT INTO entries VALUES (2, zeroblob(65536))");
    const before = readWal(walPath);
    const beforeSize = statSync(walPath).size;
    const { writes } = await measureSqliteWrites(() => {
      expect(() => insert.run(1)).toThrow(/UNIQUE/);
      db.prepare("UPDATE entries SET payload = NULL WHERE id = 99").run();
      expect(() => db.transaction(() => {
        spill.run();
        throw new Error("rollback");
      })()).toThrow("rollback");
      db.transaction(() => db.prepare("SELECT * FROM entries").all())();
    });
    expect(statSync(walPath).size).toBeGreaterThan(beforeSize);
    expect(readWal(walPath)).toEqual(before);
    expect(writes).toMatchObject({
      commits: 1, statements: 2, rowsChanged: 1, preparedDmlAttempts: 3,
      walCommits: 0, walFrames: 0, walBytes: 0, walSampleErrors: 0,
    });
    const committed = await measureSqliteWrites(() => insert.run(2));
    const after = readWal(walPath);
    expect(committed.writes).toMatchObject({
      walCommits: 1, walFrames: after.frames - before.frames, walBytes: after.bytes - before.bytes,
    });
  } finally {
    close();
  }
});

it("counts raw SQL, RETURNING and incremental vacuum against the WAL oracle", async () => {
  const { db, directory, walPath, close } = openFixture();
  const reportPath = path.join(directory, "metrics.jsonl");
  try {
    db.exec("INSERT INTO entries VALUES (1, zeroblob(65536))");
    db.exec("DELETE FROM entries");
    expect(db.pragma("freelist_count", { simple: true })).toBeGreaterThan(0);

    const before = readWal(walPath);
    const { writes } = await measureSqliteWrites(() => {
      expect(() => db.exec("BEGIN; INSERT INTO entries VALUES (2, NULL); COMMIT; "
        + "INSERT INTO entries VALUES (3, NULL); INSERT INTO entries VALUES (3, NULL);"))
        .toThrow(/UNIQUE/);
      expect(db.prepare("WITH input(id) AS (VALUES (4)) "
        + "INSERT INTO entries SELECT id, NULL FROM input RETURNING id").get()).toEqual({ id: 4 });
      const returned = db.prepare("/* fixture */ INSERT INTO entries VALUES (5, NULL) RETURNING id").iterate();
      expect(returned.next().value).toEqual({ id: 5 });
      returned.return?.();
    });
    const after = readWal(walPath);
    expect(after.commits - before.commits).toBe(4);
    expect(writes).toMatchObject({
      commits: 0, statements: 0, preparedDmlAttempts: 2,
      walCommits: 4, walFrames: after.frames - before.frames, walBytes: after.bytes - before.bytes,
    });

    resetSqliteWriteMetrics();
    const vacuum = await measureSqliteWrites(() => db.pragma("incremental_vacuum(2)"));
    const reclaimed = readWal(walPath);
    expect(reclaimed.commits - after.commits).toBe(1);
    expect(vacuum.writes).toMatchObject({
      commits: 0, preparedDmlAttempts: 0, statements: 0,
      walCommits: 1, walFrames: reclaimed.frames - after.frames, walBytes: reclaimed.bytes - after.bytes,
      walSampleErrors: 0,
    });

    vi.stubEnv(SQLITE_WRITE_METRICS_FILE_ENV, reportPath);
    flushSqliteWriteMetrics("vacuum");
    expect(JSON.parse(readFileSync(reportPath, "utf8"))).toMatchObject({
      label: "vacuum", walCommits: 1, walBytes: reclaimed.bytes - after.bytes,
    });
  } finally {
    vi.unstubAllEnvs();
    close();
  }
});

it.each([
  { settlement: "COMMIT", walCommits: 3 },
  { settlement: "ROLLBACK", walCommits: 2 },
])("counts pending exec commits after a prepared $settlement", async ({ settlement, walCommits }) => {
  const { db, walPath, close } = openFixture();
  try {
    const before = readWal(walPath);
    const end = db.prepare(settlement);
    const { writes } = await measureSqliteWrites(() => {
      db.exec("INSERT INTO entries VALUES (1, NULL); INSERT INTO entries VALUES (2, NULL); "
        + "BEGIN; INSERT INTO entries VALUES (3, NULL);");
      expect(db.inTransaction).toBe(true);
      end.run();
    });
    const after = readWal(walPath);
    expect(after.commits - before.commits).toBe(walCommits);
    expect(writes).toMatchObject({
      walCommits, walFrames: after.frames - before.frames, walBytes: after.bytes - before.bytes,
      walSampleErrors: 0,
    });
  } finally {
    close();
  }
});

it("keeps pending WAL commits when another connection attaches to the same file", async () => {
  const { db, walPath, close } = openFixture();
  const peer = new BetterSqlite3(db.name);
  try {
    const before = readWal(walPath);
    const { writes } = await measureSqliteWrites(() => {
      db.exec("INSERT INTO entries VALUES (1, NULL); BEGIN; INSERT INTO entries VALUES (2, NULL);");

      const read = vi.spyOn(fs, "readSync");
      try {
        attachSqliteWriteMetrics({ db: peer, dbPath: db.name });
        expect.soft(read.mock.calls).toHaveLength(0);
      } finally {
        read.mockRestore();
      }

      db.prepare("COMMIT").run();
    });
    const after = readWal(walPath);
    expect(after.commits - before.commits).toBe(2);
    expect(writes).toMatchObject({
      walCommits: 2, walFrames: after.frames - before.frames, walBytes: after.bytes - before.bytes,
      walSampleErrors: 0,
    });
  } finally {
    peer.close();
    close();
  }
});

it("treats a bare carriage return as part of a SQLite line comment", async () => {
  const { db, close } = openFixture();
  try {
    const insert = db.prepare("-- fixture\rstill a comment\nINSERT INTO entries VALUES (1, NULL)");
    const select = db.prepare("-- fixture\rUPDATE entries\r\nSELECT id FROM entries");
    const inserted = await measureSqliteWrites(() => insert.run());
    const selected = await measureSqliteWrites(() => select.get());
    expect(selected.result).toEqual({ id: 1 });
    expect([inserted.writes.preparedDmlAttempts, selected.writes.preparedDmlAttempts]).toEqual([1, 0]);
  } finally {
    close();
  }
});

it("leaves the real profile storage methods untouched with metrics disabled", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "pwragent-wal-disabled-"));
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "0");
  try {
    const db = StateDb.open(path.join(directory, "state.db"));
    try {
      expect(Object.hasOwn(db.raw, "prepare")).toBe(false);
      expect(Object.hasOwn(db.raw, "exec")).toBe(false);
      const { writes } = await measureSqliteWrites(() => db.setMeta("instrumentation-test", "value"));
      expect(db.getMeta("instrumentation-test")).toBe("value");
      expect(writes).toMatchObject({
        commits: 0, preparedDmlAttempts: 0, walBytes: 0, walCommits: 0, walSampleErrors: 0,
      });
    } finally {
      db.close();
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("counts a late budget attachment exactly once on an initially uninstrumented profile", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "0");
  try {
    const db = StateDb.open(":memory:");
    try {
      const connection = { db: db.raw, dbPath: db.raw.name };
      attachSqliteWriteMetrics(connection);
      attachSqliteWriteMetrics(connection);
      const { writes } = await measureSqliteWrites(() =>
        db.raw.transaction(() => db.setMeta("late-budget", "value")).immediate());
      expect(writes.commits).toBe(1);
    } finally {
      db.close();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
