import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createEmptyThreadContinuationRecord,
  recordContinuationHandledPr,
  setContinuationLoopEnabled,
} from "@pwragent/shared/factory-continuation";
import { SqliteFactoryThreadContinuationStore } from "@pwragent/sqlite-storage/factory-thread-continuation-store";
import { SqliteFactoryWorkflowRunStore } from "@pwragent/sqlite-storage/factory-workflow-run-store";
import {
  measureSqliteWrites,
  resetSqliteWriteMetrics,
  SQLITE_WRITE_METRICS_ENV,
} from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { StateDb } from "@pwragent/sqlite-storage/state-db";

const NOW = 1_795_000_000_000;
const HEAD_MERGED = "a".repeat(40);
const REPO_KEY = "github.com/pwrdrvr/pwragent";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("SqliteFactoryThreadContinuationStore persistence & write discipline", () => {
  it("preserves continuation state separately from FactoryWorkflowRun with 0 commits on reads/no-ops and 1 commit on transition", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-continuation-db-"));
    tempDirs.push(tmpDir);
    const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    const db = StateDb.open(path.join(tmpDir, "state.db"));
    resetSqliteWriteMetrics();
    try {
      const workflowStore = new SqliteFactoryWorkflowRunStore(db);
      const continuationStore = new SqliteFactoryThreadContinuationStore(db);

      // Wave 1 workflow run exists and is cleared when PR #42 opens.
      workflowStore.upsert({
        backend: "codex",
        threadId: "thr-multi",
        workflowId: "pr-late",
        done: [{ stepId: "review", headOid: HEAD_MERGED, badge: "Reviewed", at: NOW - 10_000 }],
        resumedGates: [],
        updatedAt: NOW - 10_000,
      });

      const initial = setContinuationLoopEnabled(
        createEmptyThreadContinuationRecord("codex", "thr-multi", NOW - 5_000),
        true,
        NOW - 5_000,
      );
      const firstWrite = await measureSqliteWrites(() => continuationStore.upsert(initial));
      expect(firstWrite.result.changed).toBe(true);
      expect(firstWrite.writes.commits).toBe(1);

      // Clearing single-branch FactoryWorkflowRun on PR open MUST NOT affect continuation ledger.
      expect(workflowStore.delete("codex", "thr-multi")).toBe(true);
      expect(workflowStore.get("codex", "thr-multi")).toBeUndefined();

      // Reads and identical upserts perform ZERO SQLite commits.
      const readAndNoop = await measureSqliteWrites(() => {
        const fetched = continuationStore.get("codex", "thr-multi");
        const listed = continuationStore.list(100);
        const noop = continuationStore.upsert({ ...initial, updatedAt: NOW });
        return { fetched, listed, noop };
      });
      expect(readAndNoop.result.fetched?.loopEnabled).toBe(true);
      expect(readAndNoop.result.listed).toHaveLength(1);
      expect(readAndNoop.result.noop.changed).toBe(false);
      expect(readAndNoop.writes.commits).toBe(0);

      // Recording Wave 1 PR #42 dispatched costs 1 commit and survives independently across waves.
      const wave1 = recordContinuationHandledPr(
        initial,
        { prKey: `${REPO_KEY}#42`, prNumber: 42, status: "dispatched", at: NOW, turnId: "turn-w2" },
        NOW,
      );
      const waveWrite = await measureSqliteWrites(() => continuationStore.upsert(wave1));
      expect(waveWrite.result.changed).toBe(true);
      expect(waveWrite.writes.commits).toBe(1);
      expect(continuationStore.get("codex", "thr-multi")?.waveCount).toBe(1);
    } finally {
      db.close();
      if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
      else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    }
  });
});
