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
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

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
  it("preserves continuation state separately from FactoryWorkflowRun and matches its checked-in SQLite write budget", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-continuation-db-"));
    tempDirs.push(tmpDir);
    const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    const db = StateDb.open(path.join(tmpDir, "state.db"));
    resetSqliteWriteMetrics();
    try {
      const workflowStore = new SqliteFactoryWorkflowRunStore(db);
      const continuationStore = new SqliteFactoryThreadContinuationStore(db);

      // Setup outside measurement: seed and clear a single-branch workflow run to
      // verify factory_thread_continuations is isolated from factory_workflow_runs.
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
      const wave1 = recordContinuationHandledPr(
        initial,
        { prKey: `${REPO_KEY}#42`, prNumber: 42, status: "dispatched", at: NOW, turnId: "turn-w2" },
        NOW,
      );
      const wave2Dismissed = recordContinuationHandledPr(
        wave1,
        { prKey: `${REPO_KEY}#43`, prNumber: 43, status: "dismissed", at: NOW + 1_000 },
        NOW + 1_000,
      );

      const { writes } = await measureSqliteWrites(() => {
        // 0 commits: reads on empty table.
        expect(continuationStore.get("codex", "thr-multi")).toBeUndefined();
        expect(continuationStore.list(100)).toEqual([]);

        // 1 commit: initial opt-in loop toggle.
        expect(continuationStore.upsert(initial).changed).toBe(true);

        // 0 commits: reads and identical no-op upsert.
        expect(continuationStore.get("codex", "thr-multi")?.loopEnabled).toBe(true);
        expect(continuationStore.list(100)).toHaveLength(1);
        expect(continuationStore.upsert({ ...initial, updatedAt: NOW }).changed).toBe(false);

        // 1 commit: Wave 1 PR #42 dispatched.
        expect(continuationStore.upsert(wave1).changed).toBe(true);
        // 0 commits: duplicate Wave 1 upsert is a no-op.
        expect(continuationStore.upsert({ ...wave1, updatedAt: NOW + 500 }).changed).toBe(false);

        // 1 commit: Wave 2 PR #43 dismissed.
        expect(continuationStore.upsert(wave2Dismissed).changed).toBe(true);

        // 0 commits: reads after writes.
        const loaded = continuationStore.get("codex", "thr-multi");
        expect(loaded?.waveCount).toBe(1);
        expect(loaded?.handledPrs).toHaveLength(2);
      });

      expect(writes.commits).toBe(3);
      expectSqliteWriteBudget({
        scenario: "factory-thread-continuation-lifecycle",
        note: "Three commits across opt-in loop toggle, Wave 1 dispatch, and Wave 2 dismiss; zero commits on reads and duplicate no-op upserts.",
        writes,
      });

      // Clearing single-branch FactoryWorkflowRun on PR open MUST NOT affect continuation ledger.
      expect(workflowStore.delete("codex", "thr-multi")).toBe(true);
      expect(workflowStore.get("codex", "thr-multi")).toBeUndefined();
      expect(continuationStore.get("codex", "thr-multi")?.waveCount).toBe(1);
    } finally {
      db.close();
      if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
      else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    }
  });
});
