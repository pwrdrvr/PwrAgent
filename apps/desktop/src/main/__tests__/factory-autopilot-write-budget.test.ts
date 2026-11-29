import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

it("keeps Factory Autopilot run lifecycle writes bounded with zero writes on unchanged polls", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryAutopilotStore(db);
  let clock = 1_790_000_000_000;
  const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
  const policy = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: "a".repeat(40),
    found: true,
  });

  const projectKey = "directory:/example/aster";
  const headOid = "1".repeat(40);
  const baseOid = "2".repeat(40);

  const { writes } = await measureSqliteWrites(() => {
    // 1. Attach manual PR (1 commit for run + initial observe entry).
    const attached = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 412,
      title: "Fix queue retry",
      url: "https://github.com/northwind-labs/Aster/pull/412",
      policy,
      headOid,
      baseOid,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });

    // 2. Repeated unchanged polls write nothing (0 commits).
    for (let i = 0; i < 5; i += 1) {
      engine.attachOrUpdateManualPr({
        projectKey,
        repository: "northwind-labs/Aster",
        repositoryId: "repo-A",
        prNumber: 412,
        title: "Fix queue retry",
        url: "https://github.com/northwind-labs/Aster/pull/412",
        policy,
        headOid,
        baseOid,
        draft: false,
        firstParty: true,
        lifecycle: "open",
        checksState: "passed",
      });
    }

    // 3. Pause, resume, take over (3 commits total; duplicate take over writes nothing).
    engine.applyEvent(projectKey, attached.run.id, { kind: "pause", at: ++clock });
    engine.applyEvent(projectKey, attached.run.id, { kind: "resume", at: ++clock });
    engine.applyEvent(projectKey, attached.run.id, { kind: "take_over", actor: "operator", at: ++clock });
    engine.applyEvent(projectKey, attached.run.id, { kind: "take_over", actor: "operator", at: ++clock });
  });

  expect(writes.commits).toBe(4);
  expectSqliteWriteBudget({
    scenario: "factory-autopilot-lifecycle",
    note: "One commit on initial PR attach (with observe entry), zero commits on repeated unchanged polls and duplicate controls, one commit each for pause, resume, and take over.",
    writes,
  });
});
