import { expect, it, vi } from "vitest";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { journeyOwner } from "./helpers/factory-journey-owner";
import { journeyRepository, journeySetup } from "./helpers/factory-journey-project";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const sequence = ["commit", "investigate", "review", "rebase", "verify", "open_pr"];

it("keeps local settings readable on partial inventory without admitting a coding thread or an elevated Agent write", async () => {
  const { dbPath, tempDir } = createTempStateDb("launch-agent-");
  const db = StateDb.open(dbPath);
  const setup = journeySetup(tempDir, "directory:/orchard", "a".repeat(40), ["first", "second"], db);
  try {
    setup.state.complete = false;
    expect(await setup.agentRead()).toMatchObject({ ok: true, data: {
      tracked: true, ownership: { complete: false }, setupRoute: { canConfigure: false },
    } });
    expect(await setup.assign("ask")).toMatchObject({ ok: false, error: { code: "policy_blocked" } });
    setup.state.complete = true;
    setup.state.authorized = false;
    expect(await setup.assign("ask")).toMatchObject({ ok: false, error: { code: "policy_blocked" } });
    setup.state.authorized = true;
    expect(await setup.assign("ask")).toMatchObject({ ok: true });
    const saved = await setup.read();
    expect(saved.workflow.steps.map(step => step.id)).toEqual(sequence);
    expect(saved.workflow.steps[2]).toMatchObject({ kind: "review", resolveFindings: true, fixRounds: 2 });
    expect(saved.workflow.steps.at(-1)?.gate).toBe("ask");
    expect(await setup.assign("auto_ready")).toMatchObject({ ok: false, error: { code: "policy_blocked" } });
    expect(await setup.agentRead()).toMatchObject({ ok: true, data: { workflow: saved.workflow, revision: saved.revision } });
  } finally {
    setup.dispose();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it.each(["publish", "stop"])("runs the saved project policy through signed linked branches and owner restart (%s)", async mode => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("launch-owner-");
  const topics = ["north", "south"];
  let db = StateDb.open(dbPath);
  let setup: ReturnType<typeof journeySetup> | undefined;
  let runtime: ReturnType<ReturnType<typeof journeyOwner>["start"]> | undefined;
  try {
    const project = journeyRepository(tempDir, topics);
    const { projectKey, branches, base } = project;
    expect(new Set(branches.map(branch => branch.head)).size).toBe(topics.length);
    setup = journeySetup(tempDir, projectKey, base, topics, db);
    expect(await setup.assign("ask")).toMatchObject({ ok: true });
    const saved = await setup.enable(mode === "stop" ? 0 : 0.5);
    expect(saved.plan.holds).toEqual([]);
    expect(saved.workflow.steps.map(step => step.id)).toEqual(sequence);
    expect(saved.eligibleThreadRefs).toEqual(setup.refs);
    const fixture = journeyOwner(project, setup, mode === "publish"
      ? { loseResponse: "south" } : { exhausted: "south", failCheck: "north" });
    const { controls, events, pulls, observed } = fixture;
    runtime = fixture.start(db);
    const totals = { commits: 0, rowsChanged: 0, statements: 0, walBytes: 0 };
    const wake = async () => {
      const { writes } = await measureSqliteWrites(() => runtime!.wake());
      expect(writes.walSampleErrors).toBe(0);
      totals.commits += writes.commits;
      totals.rowsChanged += writes.rowsChanged;
      totals.statements += writes.statements;
      totals.walBytes += writes.walBytes;
    };
    const restart = async () => {
      runtime!.dispose();
      setup!.dispose();
      db.close();
      db = StateDb.open(dbPath);
      setup!.reopen(db);
      expect(await setup!.agentRead()).toMatchObject({ ok: true, data: {
        workflow: saved.workflow, revision: saved.revision, openPrAuthority: "auto_ready",
      } });
      runtime = fixture.start(db);
    };
    await restart();
    await wake();
    controls.busy = false;
    setup.state.complete = false;
    await wake();
    setup.state.complete = true;
    setup.state.accountId = "different-account";
    await wake();
    expect(events).toEqual([]);
    expect(totals.commits).toBe(0);
    setup.state.accountId = "test-account";
    await wake();
    expect(events.slice().sort()).toEqual(["north:investigate", "south:investigate"]);
    await restart();
    for (let index = 0; index < 5; index++) {
      await wake();
      if (pulls.size === 2 && observed.length === 1) await restart();
    }
    expectSqliteWriteBudget({
      scenario: "factory-launch-branches-" + mode, writes: totals,
      note: mode === "publish"
        ? "Two linked branches with three admissions each, signed repairs, verification and one lost publication reply."
        : "One failed verification and one exhausted two-round review on two linked branches.",
    });
    const history = (topic: string) => runtime!.store.get("codex", topic)!;
    expect(history("north").running).toBeUndefined();
    expect(history("south").running).toBeUndefined();
    // A repair rechecks the investigation on the new commit. It must not erase
    // the original turn, independent reviewer or earlier charged rounds.
    for (const topic of topics) {
      const attempts = history(topic).log?.flatMap(row => row.attempt ? [row.attempt] : []) ?? [];
      const expected = mode === "stop" && topic === "south"
        ? ["investigation", "review", "repair", "repair"] : ["investigation", "review", "repair"];
      expect(attempts.map(attempt => attempt.role)).toEqual(expected);
      expect(new Set(attempts.map(attempt => attempt.turnId)).size).toBe(expected.length);
      for (const attempt of attempts) expect(attempt).toMatchObject({
        model: "gpt-6.1-terra", reasoningEffort: "medium", reservedUsd: mode === "stop" ? 0 : 0.5,
      });
      if (process.env.FACTORY_LAUNCH_METRICS === "1") {
        const run = history(topic);
        const branch = branches.find(row => row.threadId === topic)!;
        const commits = project.git(branch.worktreePath, "log", "--reverse", "--format=%H %G?", base + "..HEAD").split("\n");
        console.info(JSON.stringify({
          fixture: "linked", mode, topic, base, commits, attempts, stoppedAt: run.failed?.stepId,
          events: events.filter(event => event.startsWith(topic + ":")),
          steps: run.done.map(({ stepId, headOid, reviewedHeadOid, reviewId, verification, prNumber }) =>
            ({ stepId, headOid, reviewedHeadOid, reviewId, checks: verification?.commands, prNumber })),
        }));
      }
    }
    if (mode === "stop") {
      expect(history("north").failed?.stepId).toBe("verify");
      expect(history("south").failed).toMatchObject({ stepId: "review", reason: expect.stringContaining("2/2") });
      expect(events.filter(event => event === "south:repair")).toHaveLength(2);
      expect(events.some(event => event.endsWith(":push"))).toBe(false);
      expect(pulls.size).toBe(0);
      expect(observed).toEqual([]);
      return;
    }
    expect(pulls.size, JSON.stringify(topics.map(topic => history(topic).failed))).toBe(2);
    expect(observed).toHaveLength(2);
    expect(new Set(observed.map(receipt => receipt.headOid)).size).toBe(topics.length);
    for (const { threadId, head, worktreePath } of branches) {
      expect(events.filter(event => event.startsWith(threadId + ":")).map(event => event.slice(threadId.length + 1)))
        .toEqual(["investigate", "review", "repair", "fetch", "test", "lint", "typecheck", "lint:boundaries", "build",
          "push", "create", "attach", "observe"]);
      expect(project.git(worktreePath, "log", "--format=%G?", base + "..HEAD")).toBe("G\nG\nG");
      expect(project.git(project.remote, "rev-parse", "refs/heads/" + threadId)).toBe(head);
      expect(observed.find(record => record.threadId === threadId)).toMatchObject({
        projectKey, baseOid: base, headOid: head, reviewedHeadOid: head, repository: "sample/orchard",
      });
      expect(history(threadId).done.map(row => row.stepId)).toEqual(sequence.slice(1));
      for (const entry of history(threadId).done) expect(entry).toMatchObject({ headOid: head, baseOid: base });
    }
    // Six admitted provider attempts, each with an unsettled 50-cent test reservation.
    expect(await runtime.authority.readRiskAutomation(projectKey, setup.refs[0]!)).toMatchObject({
      dailySpendUsd: 10, spendUsd: 7,
    });
  } finally {
    runtime?.dispose();
    setup?.dispose();
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
}, 90_000);
