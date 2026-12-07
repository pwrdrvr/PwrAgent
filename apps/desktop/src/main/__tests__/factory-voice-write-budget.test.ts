import { EventEmitter } from "node:events";
import { rm } from "node:fs/promises";
import type { WebContents } from "electron";
import { afterEach, expect, it } from "vitest";
import { FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { createFactoryConditionalMergeCoordinator } from "../factory/factory-conditional-merge-coordinator";
import {
  publishOperatorFocus,
  readOperatorFocus,
  recordOperatorWindowFocus,
  resetOperatorFocusRegistry,
} from "../shell/native-voice/operator-focus-registry";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, openInMemoryStateDb } from "./sqlite-test-utils";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_SHA = "1".repeat(40);
const REPO = "northwind-labs/Aster";
const PROJECT_KEY = "directory:/example/aster";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  resetOperatorFocusRegistry();
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

it("adds zero SQLite commits from 100 Factory focus publishes and reads", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const db = openInMemoryStateDb();
  cleanups.push(() => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
  });

  const webContents = Object.assign(new EventEmitter(), {
    id: 77,
    isDestroyed: () => false,
  }) as unknown as WebContents;

  const { writes } = await measureSqliteWrites(() => {
    recordOperatorWindowFocus(webContents, "factory");
    for (let i = 0; i < 100; i += 1) {
      publishOperatorFocus({
        webContents,
        focus: {
          view: "factory",
          factory: {
            projectKey: PROJECT_KEY,
            repository: REPO,
            mode: i % 2 === 0 ? "board" : "walkthrough",
            focusedPr: {
              number: 10 + (i % 5),
              headSha: HEAD_A,
              baseSha: BASE_SHA,
              title: `PR #${10 + (i % 5)}`,
            },
            queuePrNumbers: [10, 11, 12, 13, 14],
          },
        },
        now: 1_790_000_000_000 + i,
      });
      const current = readOperatorFocus();
      expect(current?.focus.view).toBe("factory");
    }
  });

  expectSqliteWriteBudget({
    scenario: "factory-voice-focus-publish-reads",
    writes,
    note: "100 Factory OperatorFocusSnapshot publishes and reads stay in memory with zero SQLite commits (0 MB/day added WAL)",
  });
  expect(writes.commits).toBe(0);
});

it("keeps durable conditional merge gate writes bounded with zero commits on unchanged pending observations", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("pwragent-factory-voice-budget-");
  const db = StateDb.open(dbPath);
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryAutopilotStore(db);
  let clock = 1_790_000_000_000;
  const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
  const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });

  // Setup: attach PR run outside measurement.
  engine.attachOrUpdateManualPr({
    projectKey: PROJECT_KEY,
    repository: REPO,
    repositoryId: "repo-A",
    prNumber: 42,
    url: `https://github.com/${REPO}/pull/42`,
    title: "Refactor voice routing",
    headOid: HEAD_A,
    baseOid: BASE_SHA,
    draft: false,
    changedFiles: ["apps/desktop/src/main/factory/voice.ts"],
    policy,
  });

  let ciState: "pending" | "failed" = "pending";
  const coordinator = createFactoryConditionalMergeCoordinator(engine, {
    now: () => ++clock,
    readPolicy: async () => policy,
    readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
    readLiveObservation: async () => ({
      lifecycle: "open",
      draft: false,
      headOid: HEAD_B,
      checksHeadOid: HEAD_B,
      checksState: ciState,
      mergeableState: "clean",
      independentReviewCoversHead: true,
      openReviewBlockers: 0,
      changedFiles: ["apps/desktop/src/main/factory/voice.ts"],
      assessmentImpact: "limited",
      riskBand: "low",
      filledHumanSeats: 0,
    }),
    mergePullRequest: async () => ({ merged: true, summary: "merged" }),
    raiseDecisionTodo: async () => ({ todoId: "todo-1" }),
  });

  const { writes } = await measureSqliteWrites(async () => {
    // 1. Arm conditional merge gate (1 commit).
    await coordinator.armGate({
      projectKey: PROJECT_KEY,
      repository: REPO,
      prNumber: 42,
      prUrl: `https://github.com/${REPO}/pull/42`,
      prTitle: "Refactor voice routing",
      initialHeadOid: HEAD_A,
      threadRef: "pwragent://thread/thread-42?backend=codex",
      threadBackend: "codex",
      threadId: "thread-42",
      turnId: "turn-1",
      method: "squash",
      instructions: "Run MBT and scaling",
      requestedSkills: ["$model-based-bug-hunt", "$pwragent-scaling-audit"],
    });

    // 2. Turn completes -> moves to waiting_review_and_ci and observes pending CI (1 commit).
    await coordinator.observeTurnEvent({
      backend: "codex",
      threadId: "thread-42",
      turnId: "turn-1",
      status: "completed",
    });

    // 3. 5 unchanged pending CI observations -> 0 commits!
    for (let i = 0; i < 5; i += 1) {
      await coordinator.observePrEvent({ prNumber: 42 });
    }

    // 4. CI fails -> aborts once and records Decision card id (1 commit).
    ciState = "failed";
    await coordinator.observePrEvent({ prNumber: 42 });

    // 5. Subsequent events after abort -> 0 commits!
    await coordinator.observePrEvent({ prNumber: 42 });
  });

  expectSqliteWriteBudget({
    scenario: "factory-conditional-merge-gate-lifecycle",
    writes,
    note: "Arming conditional merge gate, turn completion, 5 unchanged pending observations (0 commits), and CI-failure abort with Decision card",
  });
});
