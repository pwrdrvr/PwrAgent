import { expect, it } from "vitest";
import { SqliteFactoryWorkflowRunStore } from "@pwragent/sqlite-storage/factory-workflow-run-store";
import { ThreadTodoStore } from "@pwragent/sqlite-storage/thread-todo-store";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { reserveFactoryLaunchControl } from "../factory/factory-launch-controls";
import { createFactoryAutomaticScheduler } from "../factory-automatic-scheduler";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { launchActivity } from "../factory/factory-launch-activity";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

it("claims one running turn across two WAL connections, replay and a restart with tied timestamps", async () => {
  const previous = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("factory-owner-admission-");
  const db = StateDb.open(dbPath);
  const peer = StateDb.open(dbPath);
  try {
    const { ports, events, errors, item } = automaticFixture();
    const first = new SqliteFactoryWorkflowRunStore(db);
    const second = new SqliteFactoryWorkflowRunStore(peer);
    ports.store = first;
    const complete = ports.owner.advance;
    let settle = false;
    ports.owner.advance = async (input) => {
      if (settle) return complete(input);
      events.push(input);
      return { status: "running", turnId: "one" };
    };
    const { writes } = await measureSqliteWrites(async () => {
      const owner = createFactoryAutomaticScheduler(ports);
      owner.request();
      await owner.drain();
      const claimed = item().run!;
      expect(claimed.running?.turnId).toBe("one");
      expect(second.compareAndSet(undefined, claimed)).toBe(false);
      owner.dispose();
      ports.store = second;
      const restart = createFactoryAutomaticScheduler(ports);
      restart.request();
      await restart.drain();
      expect(events.map((event) => event.resume)).toEqual([false, true]);
      expect(events[1]?.claimId).toBe(events[0]?.claimId);
      settle = true;
      restart.request();
      await restart.drain();
      expect(first.compareAndSet(claimed, { ...claimed, heldUntil: 999 })).toBe(false);
      expect(item().run?.done.map((entry) => entry.stepId)).toEqual(["investigate", "review", "rebase", "verify", "open_pr"]);
      expect(errors).toEqual([]);
    });
    expect(writes.walSampleErrors).toBe(0);
    expectSqliteWriteBudget({
      scenario: "factory-launch-owner",
      note: "Five claim and completion pairs plus one turn ID. Duplicate observations and stale competing writes cost zero.",
      writes,
    });
  } finally {
    db.close();
    peer.close();
    if (previous === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = previous;
    removeTempStateDbDir(tempDir);
  }
});

it("writes one passive owner notice for a failed launch across duplicate delivery and restart", async () => {
  const previous = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("factory-failure-");
  const db = StateDb.open(dbPath);
  try {
    const { ports, identity, errors, item } = automaticFixture();
    const todos = new ThreadTodoService({ store: new ThreadTodoStore(db) });
    ports.store = new SqliteFactoryWorkflowRunStore(db);
    const complete = ports.owner.advance;
    const diagnostic = "fatal: cannot inspect /private/checkout/secret-name";
    ports.owner.advance = async input => input.step.kind === "review"
      ? { status: "blocked", reason: diagnostic } : complete(input);
    ports.notifyFailure = notice => {
      todos.raiseFactoryNotice(notice);
      todos.raiseFactoryNotice(notice);
    };
    const { writes } = await measureSqliteWrites(async () => {
      const owner = createFactoryAutomaticScheduler(ports);
      owner.request();
      await owner.drain();
      owner.dispose();
      const restart = createFactoryAutomaticScheduler(ports);
      restart.request();
      await restart.drain();
      restart.dispose();
    });
    expect(errors).toEqual([]);
    const cards = todos.list({ status: "open" });
    expect(cards).toHaveLength(1);
    expect(item().run?.failed?.reason).toBe(diagnostic);
    expect(cards[0]).toMatchObject({ ...identity, detail: expect.stringContaining("Review could not finish.") });
    expect(JSON.stringify(cards)).not.toContain("secret-name");
    expect(cards[0]?.action).toBeUndefined();
    expectSqliteWriteBudget({
      scenario: "factory-launch-failure-notice",
      note: "Investigation and review claim/settlement pairs plus one owner notice. Duplicate delivery and restart write nothing.",
      writes,
    });
  } finally {
    db.close();
    if (previous === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = previous;
    removeTempStateDbDir(tempDir);
  }
});

it("retires a superseded verifier once at a new Commit gate, including duplicate wakes", async () => {
  const previous = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("factory-verifier-pause-");
  const db = StateDb.open(dbPath);
  try {
    const { ports, setup, git, item, identity, projectKey, errors } = automaticFixture();
    ports.store = new SqliteFactoryWorkflowRunStore(db);
    setup.workflow.steps.find((step) => step.id === "commit")!.gate = "pause";
    const complete = ports.owner.advance;
    ports.owner.advance = async (input) => input.step.kind === "verify" ? { status: "running" } : complete(input);
    const owner = createFactoryAutomaticScheduler(ports);
    await owner.approve({ ...identity, projectKey, stepId: "commit", override: "continue_gate",
      approval: { headOid: item().headOid!, baseOid: git.baseTipCommit!, policyKey: item().policyKey! } });
    await owner.drain();
    expect(item().run?.running?.stepId).toBe("verify");
    git.baseTipCommit = "f".repeat(40);
    const { writes } = await measureSqliteWrites(async () => {
      owner.request();
      await owner.drain();
      owner.request();
      await owner.drain();
    });
    owner.dispose();
    expect(errors).toEqual([]);
    expect(item().run?.running).toBeUndefined();
    expect(item().disposition.pausedAfter?.step.id).toBe("commit");
    expect(writes.walSampleErrors).toBe(0);
    expectSqliteWriteBudget({
      scenario: "factory-launch-verifier-pause",
      note: "Retire a verifier after the base changes at a scoped Commit pause. A repeated wake is read-only.",
      writes,
    });
  } finally {
    db.close();
    if (previous === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = previous;
    removeTempStateDbDir(tempDir);
  }
});

it("reserves Commit before Git, carries a concurrent hold through settlement and rejects another initiator", async () => {
  const previous = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("factory-control-");
  const db = StateDb.open(dbPath);
  const peer = StateDb.open(dbPath);
  try {
    const { ports, item, identity, projectKey, events } = automaticFixture();
    const first = new SqliteFactoryWorkflowRunStore(db);
    const second = new SqliteFactoryWorkflowRunStore(peer);
    ports.store = second;
    const request = { ...identity, projectKey, stepId: "commit", override: "commit_only" as const };
    const { writes } = await measureSqliteWrites(async () => {
      const original = item();
      const manual = reserveFactoryLaunchControl(original, request, first);
      expect(() => reserveFactoryLaunchControl(original, request, second)).toThrow("busy");
      const owner = createFactoryAutomaticScheduler(ports);
      owner.request();
      await owner.drain();
      expect(events).toHaveLength(0);
      const active = item().run!;
      expect(active.running?.manualActionId).toBeTruthy();
      const hold = reserveFactoryLaunchControl(item(), { ...request, override: "hold" }, second);
      hold.saveWorkflowRun({ ...active, heldUntil: 1000 });
      hold.finish();
      manual.saveWorkflowRun({ ...active, done: [{ stepId: "commit", at: 101, headOid: "actual" }] });
      manual.finish();
      expect(item().run).toMatchObject({ heldUntil: 1000, done: [{ headOid: "actual" }] });
      expect(item().run?.running).toBeUndefined();
    });
    expect(writes.walSampleErrors).toBe(0);
    expectSqliteWriteBudget({
      scenario: "factory-launch-manual-commit",
      note: "One Commit reservation, concurrent operator hold and settlement. Rejected competing initiators cost zero.",
      writes,
    });
  } finally {
    db.close();
    peer.close();
    if (previous === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = previous;
    removeTempStateDbDir(tempDir);
  }
});

it("writes reactions once per milestone, preserves unrelated reactions and rechecks equivalent work once", async () => {
  const previous = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("factory-milestones-");
  const db = StateDb.open(dbPath);
  try {
    const { ports, events, git, identity, errors } = automaticFixture("ask");
    const overlay = new SqliteOverlayStore(db);
    const markers = () => launchActivity(tempDir, request => overlay.mutateThreadReactions(request));
    ports.store = new SqliteFactoryWorkflowRunStore(db);
    ports.owner.reuse = async () => true;
    const owner = createFactoryAutomaticScheduler(ports);
    owner.request();
    await owner.drain();
    const target = events[0]!;
    await overlay.mutateThreadReactions({ ...identity, mutation: { action: "add", emojis: ["🔥"] } });
    const { writes } = await measureSqliteWrites(async () => {
      await markers().mark(target, "🔭", "clear");
      await markers().mark(target, "👀", "audit");
      await markers().mark(target, "🚀", "review");
      await markers().mark(target, "🚀", "review");
      git.baseTipCommit = "c".repeat(40);
      owner.request();
      await owner.drain();
      owner.request();
      await owner.drain();
      await markers().clear(target, ["👀", "🚀"]);
      await markers().clear(target, ["👀", "🚀"]);
    });
    owner.dispose();
    expect(errors).toEqual([]);
    expect((await overlay.getThreadOverlayState(identity))?.reactions).toEqual(["🔥", "🔭"]);
    expectSqliteWriteBudget({
      scenario: "factory-launch-milestones",
      note: "Three activity markers, one grouped invalidation and one equivalent range with fresh refresh and verification. Duplicate observations write nothing.",
      writes,
    });
  } finally {
    db.close();
    if (previous === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = previous;
    removeTempStateDbDir(tempDir);
  }
});

it("holds one paid claim across repeated observations until UX confirmation", async () => {
  const previous = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("factory-ux-wait-");
  const db = StateDb.open(dbPath);
  try {
    const { ports, item, errors } = automaticFixture("ask");
    ports.store = new SqliteFactoryWorkflowRunStore(db);
    const complete = ports.owner.advance;
    let ready = false;
    let starts = 0;
    ports.owner.advance = async input => {
      if (input.step.id !== "investigate" || ready) return complete(input);
      if (!input.resume) starts++;
      return { status: "running", turnId: "paid", ...(input.resume ? { uxHold: "Resume designer" } : {}) };
    };
    const owner = createFactoryAutomaticScheduler(ports);
    owner.request();
    await owner.drain();
    const claim = item().run?.running?.claim;
    const { writes } = await measureSqliteWrites(async () => {
      owner.request();
      await owner.drain();
      owner.request();
      await owner.drain();
      expect(item().disposition).toMatchObject({ lane: "needs_you", pill: "UX review", reasonLine: "Resume designer" });
      expect(item().run?.running).toMatchObject({ claim, uxHold: "Resume designer", turnId: "paid" });
    });
    ready = true;
    owner.request();
    await owner.drain();
    owner.dispose();
    expect(errors).toEqual([]);
    expect(starts).toBe(1);
    expect(item().run?.running).toBeUndefined();
    expectSqliteWriteBudget({
      scenario: "factory-launch-ux-hold",
      note: "Record one UX hold on a paid claim. Unchanged observations write nothing.",
      writes,
    });
  } finally {
    db.close();
    if (previous === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = previous;
    removeTempStateDbDir(tempDir);
  }
});

it("skips only a failed added prompt once and never turns the waiver into a successful turn", async () => {
  const previous = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("factory-skip-");
  const db = StateDb.open(dbPath);
  try {
    const { ports, setup, item, identity, projectKey, checkout } = automaticFixture();
    ports.store = new SqliteFactoryWorkflowRunStore(db);
    const extra = { kind: "prompt", id: "extra", text: "Check labels", label: "Labels", gate: "auto", enabled: true, badge: undefined } as const;
    setup.workflow.steps.splice(2, 0, extra);
    setup.workflow.source = "customized";
    setup.assignment.override = { basedOnRevision: 1, steps: setup.workflow.steps };
    const complete = ports.owner.advance;
    ports.owner.advance = async input => input.step.id === "extra"
      ? { status: "blocked", reason: "Unavailable model" } : complete(input);
    const scheduler = createFactoryAutomaticScheduler(ports);
    scheduler.request();
    await scheduler.drain();
    const before = item();
    expect(before.run?.failed?.stepId).toBe("extra");
    const request = { ...identity, projectKey, stepId: "extra", override: "skip" as const,
      approval: { headOid: before.headOid!, baseOid: before.git.baseTipCommit!, policyKey: before.policyKey! } };
    // Stop discovery after the operator decision to measure only the waiver.
    ports.discover = async () => item().run?.failed ? [item()] : [];
    const { writes } = await measureSqliteWrites(async () => {
      await expect(scheduler.approve(request)).resolves.toMatchObject({ action: "skipped" });
      await scheduler.drain();
      await expect(scheduler.approve(request)).rejects.toThrow("stale");
    });
    scheduler.dispose();
    expect(item().plan.find(entry => entry.step.id === "extra")?.status).toBe("skipped");
    expect(item().run?.done.some(row => row.stepId === "extra")).toBe(false);
    expect(item().run?.log?.at(-1)?.event).toBe("skipped");
    checkout.headOid = "d".repeat(40);
    expect(item().plan.find(entry => entry.step.id === "extra")?.status).not.toBe("skipped");
    expectSqliteWriteBudget({ scenario: "factory-operator-skip", note: "One range-bound prompt waiver. Replay writes nothing.", writes });
  } finally {
    db.close();
    if (previous === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = previous;
    removeTempStateDbDir(tempDir);
  }
});

it("never waives the current failed Investigate prompt even with a customized workflow and matching approval", async () => {
  const { ports, setup, item, identity, projectKey } = automaticFixture();
  setup.workflow.source = "customized";
  setup.assignment.override = { basedOnRevision: 1, steps: setup.workflow.steps };
  ports.owner.advance = async () => ({ status: "blocked", reason: "No eligible provider" });
  const scheduler = createFactoryAutomaticScheduler(ports);
  try {
    scheduler.request();
    await scheduler.drain();
    const before = item();
    expect(before.disposition.nextStep).toMatchObject({ status: "blocked", step: { id: "investigate" } });
    const approval = { headOid: before.headOid!, baseOid: before.git.baseTipCommit!, policyKey: before.policyKey! };
    expect(before.run?.failed).toMatchObject({ ...approval, stepId: "investigate" });
    await expect(scheduler.approve({ ...identity, projectKey, stepId: "investigate", approval, override: "skip" }))
      .rejects.toThrow("stale");
    expect(item().run).toEqual(before.run);
  } finally {
    scheduler.dispose();
  }
});
